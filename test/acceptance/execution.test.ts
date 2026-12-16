import { describe, expect, it } from "vitest";
import {
  INSTALLATION_ID,
  LINUX_CWD,
  REPO,
  WIN_CWD,
  buildConfigYaml,
  createHarness,
  issueCommentPayload,
  type Harness,
} from "./harness";
import { handleMcp } from "../../src/executions/mcp";
import { HUB_REPLY_MARKER } from "../../src/hub/replies";
import { getActiveConfig, getRevision } from "../../src/config/store";

async function deliverComment(
  h: Harness,
  deliveryId: string,
  overrides: Parameters<typeof issueCommentPayload>[0] = {},
): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload(overrides),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
}

function runStatuses(h: Harness): string[] {
  return h.runs().map((run) => run.status);
}

describe("Concurrency", () => {
  it("max_concurrent 1: three comments to the same device -> one running, two queued; finishing the first dispatches the second", async () => {
    const h = await createHarness({ maxConcurrent: 1 });
    const linux = await h.connectDaemon("linux");

    await deliverComment(h, "d-conc-1", {
      body: "@forge device=linux first task",
      commentId: 101,
    });
    await h.tick();
    const [run1] = h.runs();
    if (run1 === undefined) throw new Error("run1 missing");
    const exec1 = h.executionForRun(run1.id);
    expect(runStatuses(h)).toEqual(["running"]);
    expect(h.framesOfType(linux.daemonId, "create_agent_request")).toHaveLength(1);

    h.advance(1_000);
    await deliverComment(h, "d-conc-2", {
      body: "@forge device=linux second task",
      commentId: 102,
    });
    await h.tick();
    const [, run2] = h.runs();
    if (run2 === undefined) throw new Error("run2 missing");
    expect(runStatuses(h)).toEqual(["running", "accepted"]);
    expect(
      h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", run2.id),
    ).toBeDefined();
    expect(h.count("executions")).toBe(1);
    expect(h.framesOfType(linux.daemonId, "create_agent_request")).toHaveLength(1);

    h.advance(1_000);
    await deliverComment(h, "d-conc-3", {
      body: "@forge device=linux third task",
      commentId: 103,
    });
    await h.tick();
    const [, , run3] = h.runs();
    if (run3 === undefined) throw new Error("run3 missing");
    expect(runStatuses(h)).toEqual(["running", "accepted", "accepted"]);
    expect(
      h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", run3.id),
    ).toBeDefined();
    expect(h.count("executions")).toBe(1);

    // Finish the first agent (running -> idle): the second run dispatches.
    await h.completeAgent(linux.daemonId, exec1.id, "agent-conc-1");
    expect(runStatuses(h)).toEqual(["succeeded", "running", "accepted"]);
    const exec2 = h.executionForRun(run2.id);
    expect(exec2.status).toBe("spawning");
    expect(h.framesOfType(linux.daemonId, "create_agent_request")).toHaveLength(2);
    expect(
      h
        .framesOfType(linux.daemonId, "create_agent_request")
        .map((frame) => frame["idempotencyKey"]),
    ).toEqual([exec1.id, exec2.id]);

    // Finish the second: the third dispatches in turn (FIFO by creation).
    await h.completeAgent(linux.daemonId, exec2.id, "agent-conc-2");
    expect(runStatuses(h)).toEqual(["succeeded", "succeeded", "running"]);
    const exec3 = h.executionForRun(run3.id);
    expect(exec3.status).toBe("spawning");
    expect(h.framesOfType(linux.daemonId, "create_agent_request")).toHaveLength(3);
    expect(h.count("executions")).toBe(3);
  });
});

describe("Config editing", () => {
  it("stale base_version -> conflict, and the active version does not move", async () => {
    const h = await createHarness();

    const stale = h.saveConfigYaml(buildConfigYaml({ linuxCwd: "/src/repo-v2" }), 999);
    expect(stale).toMatchObject({ ok: false, conflict: { currentVersion: 1 } });

    const staleZero = h.saveConfigYaml(buildConfigYaml({ linuxCwd: "/src/repo-v2" }), 0);
    expect(staleZero).toMatchObject({ ok: false, conflict: { currentVersion: 1 } });

    let active = getActiveConfig(h.ctx.sql, h.projectId);
    expect(active?.version).toBe(1);
    expect(active?.config.environments[0]?.cwd).toBe(LINUX_CWD);

    const saved = h.saveConfigYaml(buildConfigYaml({ linuxCwd: "/src/repo-v2" }), 1);
    expect(saved).toMatchObject({ ok: true, version: 2 });

    // A second tab still based on v1 is now stale.
    const late = h.saveConfigYaml(buildConfigYaml({ linuxCwd: "/src/repo-v3" }), 1);
    expect(late).toMatchObject({ ok: false, conflict: { currentVersion: 2 } });
    active = getActiveConfig(h.ctx.sql, h.projectId);
    expect(active?.version).toBe(2);
    expect(active?.config.environments[0]?.cwd).toBe("/src/repo-v2");
  });

  it("a run accepted before a config change keeps using its original config_version at dispatch", async () => {
    const h = await createHarness();
    // win-box stays offline while the run is accepted at v1.
    await deliverComment(h, "d-cfg-run", { body: "@forge device=win fix the path" });
    await h.tick();

    const run = h.onlyRun();
    expect(run.config_version).toBe(1);
    expect(run.status).toBe("accepted");
    expect(h.count("executions")).toBe(0);

    // Publish v2 with a different cwd/provider/prompt for win.
    const saved = h.saveConfigYaml(
      buildConfigYaml({
        winCwd: "D:\\src\\repo-v2",
        fixProvider: "claude-v2",
        fixPrompt: "V2 prompt: ${{ paseo.prompt }}",
      }),
      1,
    );
    expect(saved).toMatchObject({ ok: true, version: 2 });
    expect(getActiveConfig(h.ctx.sql, h.projectId)?.version).toBe(2);

    // The win daemon comes online; the queued run dispatches under v1.
    const win = await h.connectDaemon("win");
    expect(h.onlyRun().config_version).toBe(1);

    const frame = h.expectFrame(win.daemonId, "create_agent_request");
    const config = frame["config"] as Record<string, unknown>;
    expect(config["cwd"]).toBe(WIN_CWD);
    expect(config["provider"]).toBe("claude");

    const execution = h.executionForRun(run.id);
    const intent = JSON.parse(execution.launch_intent) as Record<string, unknown>;
    expect(String(intent["prompt"])).toContain("Handle:");
    expect(String(intent["prompt"])).not.toContain("V2 prompt");
    expect(intent["configVersion"]).toBe(1);
  });

  it("exported YAML re-imported compiles identically", async () => {
    const h = await createHarness();
    const before = getRevision(h.ctx.sql, h.projectId, 1);
    if (before === undefined) throw new Error("revision 1 missing");

    const saved = h.saveConfigYaml(before.yaml, 1);
    expect(saved).toMatchObject({ ok: true, version: 2 });

    const after = getRevision(h.ctx.sql, h.projectId, 2);
    if (after === undefined) throw new Error("revision 2 missing");
    expect(after.config).toEqual(before.config);
    expect(after.yaml).toBe(before.yaml);
  });
});

describe("Full happy path", () => {
  it("comment -> eyes -> routing -> create_agent_request -> agent running -> MCP finish_execution -> run succeeded with completion comment", async () => {
    const h = await createHarness();
    const linux = await h.connectDaemon("linux");

    await deliverComment(h, "d-happy", {
      body: "@forge device=linux fix the path bug",
      commentId: 99,
      issueNumber: 7,
    });
    await h.tick();

    // 👀 on the triggering comment, run accepted with an explicit decision.
    expect(h.githubCalls("addReaction")).toEqual([
      [INSTALLATION_ID, REPO, { kind: "comment", id: 99 }, "eyes"],
    ]);
    const run = h.onlyRun();
    expect(run.status).toBe("running");
    expect(h.decisionFor(run.id)).toMatchObject({
      source: "explicit",
      environment: "linux",
      daemon_slug: "linux-box",
    });

    // create_agent_request carries the rendered launch intent.
    const execution = h.executionForRun(run.id);
    const frame = h.expectFrame(linux.daemonId, "create_agent_request");
    expect(frame["type"]).toBe("create_agent_request");
    expect(frame["idempotencyKey"]).toBe(execution.id);
    const config = frame["config"] as Record<string, unknown>;
    expect(config["provider"]).toBe("claude");
    expect(config["cwd"]).toBe(LINUX_CWD);
    // F18: static upstream agent title; authored title goes to the workspace.
    expect(config["title"]).toBe("Hub agent");
    expect(frame["worktree"]).toEqual({ mode: "branch-off", newBranch: "forge/7" });
    const mcpServers = config["mcpServers"] as Record<string, Record<string, unknown>>;
    const hubMcp = mcpServers["hub"] as Record<string, unknown>;
    expect(String(hubMcp["url"])).toContain(`/agent-executions/${execution.id}/mcp`);
    const authHeader = String(
      (hubMcp["headers"] as Record<string, unknown>)["Authorization"],
    );
    expect(authHeader.startsWith("Bearer ")).toBe(true);
    const completionToken = authHeader.slice("Bearer ".length);
    const env = frame["env"] as Record<string, unknown>;
    expect(env["GH_TOKEN"]).toBe("test-installation-token");
    expect(env["GITHUB_TOKEN"]).toBe("test-installation-token");

    // Daemon creates the agent; the hub titles the workspace and runs the
    // F4 watch sequence before sending the rendered prompt.
    await h.replyCreateAgent(linux.daemonId, execution.id, "agent-happy");
    const titleFrame = h.expectFrame(linux.daemonId, "workspace.title.set.request");
    expect(titleFrame["workspaceId"]).toBe("ws-agent-happy");
    expect(titleFrame["title"]).toBe("Fix #7");
    expect(h.framesOfType(linux.daemonId, "fetch_agents_request")).toHaveLength(1);
    expect(h.framesOfType(linux.daemonId, "fetch_agent_request")).toHaveLength(1);
    const promptFrame = h.expectFrame(linux.daemonId, "send_agent_message_request");
    expect(promptFrame["agentId"]).toBe("agent-happy");
    expect(promptFrame["messageId"]).toBe(execution.id);
    expect(String(promptFrame["text"])).toContain("Handle:");
    expect(String(promptFrame["text"])).toContain("fix the path bug");
    expect(String(promptFrame["text"])).toContain(REPO);

    // Prompt ack + agent_update running move the execution to running.
    await h.replyPrompt(linux.daemonId, execution.id);
    expect(h.executionForRun(run.id).status).toBe("running");
    await h.sendAgentUpdate(linux.daemonId, "agent-happy", "running");
    expect(h.executionForRun(run.id).status).toBe("running");
    expect(h.onlyRun().status).toBe("running");

    // The agent finishes through the MCP endpoint with the completion token
    // taken from the create_agent frame itself.
    const mcpResponse = await handleMcp(
      h.ctx,
      execution.id,
      new Request(`https://hub.test/agent-executions/${execution.id}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${completionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "finish_execution",
            arguments: { status: "succeeded", summary: "Fixed the path bug" },
          },
        }),
      }),
    );
    expect(mcpResponse.status).toBe(200);
    const mcpBody = (await mcpResponse.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    expect(mcpBody.result?.content?.[0]?.text).toBe("Execution finished");

    expect(h.executionForRun(run.id)).toMatchObject({
      status: "succeeded",
      summary: "Fixed the path bug",
    });
    expect(h.onlyRun().status).toBe("succeeded");

    const bodies = h.commentBodies();
    const completion = bodies[bodies.length - 1];
    const stored = h.ctx.sql.one<{ payload: string }>(
      "SELECT payload FROM pending_notifications WHERE run_id = ? AND type = 'final_comment'",
      run.id,
    );
    expect(stored).toBeDefined();
    expect(completion).toBe((JSON.parse(stored!.payload) as { body: string }).body);
    expect(completion).toContain("Fixed the path bug");
    expect(completion?.trimEnd().endsWith(HUB_REPLY_MARKER)).toBe(true);

    // The terminal execution's lease is revoked on the next timer pass.
    await h.tick();
    expect(h.githubCalls("revokeToken")).toEqual([["test-installation-token"]]);
    expect(h.count("token_leases")).toBe(0);
  });
});
