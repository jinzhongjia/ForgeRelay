import { describe, expect, it } from "vitest";
import { buildConfigYaml, createHarness, issueCommentPayload, type Harness } from "./harness";
import { stopRun } from "../../src/executions/stop";
import { handleMcp, handleSessionMcp } from "../../src/executions/mcp";
import { handleExecutionGitHubCredential } from "../../src/executions/github-credential";

function configWithAutoArchive(options: Parameters<typeof buildConfigYaml>[0] = {}): string {
  return buildConfigYaml({ includeReview: false, ...options }).replace(
    "        startup_timeout: 30m\n",
    "        startup_timeout: 30m\n        auto_archive: true\n",
  );
}

async function deliver(h: Harness, deliveryId: string, body: string): Promise<string> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload({ body, issueNumber: 7 }),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
  await h.tick();
  const runs = h.runs().filter((run) => run.receipt_id === h.receiptByDelivery(deliveryId).id);
  if (runs.length !== 1) throw new Error("run missing after deliver");
  return runs[0]!.id;
}

function createFrame(h: Harness, executionId: string): Record<string, unknown> {
  const frame = h
    .framesOfType("linux", "create_agent_request")
    .find((entry) => entry["idempotencyKey"] === executionId);
  if (frame === undefined) throw new Error("create frame missing");
  return frame;
}

function frameTypes(h: Harness, type: string): Array<Record<string, unknown>> {
  return h.framesOfType("linux", type);
}

async function answerWatch(h: Harness, executionId: string, agentId: string): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    let progressed = false;
    for (const kind of ["fetch_agents", "timeline_subscription", "fetch_agent"]) {
      let requestId: string;
      try {
        requestId = h.pendingRequestId(executionId, kind);
      } catch {
        continue;
      }
      await h.reply(
        "linux",
        requestId,
        {
          accepted: true,
          ...(kind === "fetch_agent"
            ? { agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" } }
            : {}),
        },
        `${kind}_response`,
      );
      progressed = true;
      break;
    }
    if (!progressed) return;
  }
}

async function finishSessionExecution(
  h: Harness,
  executionId: string,
  frame: Record<string, unknown>,
): Promise<void> {
  const config = frame["config"] as Record<string, unknown>;
  const hub = (config["mcpServers"] as Record<string, Record<string, unknown>>)["hub"]!;
  const url = String(hub["url"] ?? "");
  const authorization = String((hub["headers"] as Record<string, string>)["Authorization"] ?? "");
  const token = authorization.replace(/^Bearer /u, "");
  const match = /\/agent-sessions\/([^/]+)\/mcp$/u.exec(url);
  if (match === null) throw new Error(`not a session MCP url: ${url}`);
  const res = await handleSessionMcp(
    h.ctx,
    decodeURIComponent(match[1]!),
    new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: { executionId, status: "succeeded", summary: "fresh agent done" },
        },
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: { isError?: boolean } };
  expect(body.result?.isError).not.toBe(true);
}

describe("manual stop (issue #25)", () => {
  it("stops a running execution, sends cancel_agent, revokes its lease and dispatches the next queued run", async () => {
    const h = await createHarness({ connect: ["linux"], includeReview: false, maxConcurrent: 1 });
    const firstRunId = await deliver(h, "d-1", "@forge first task");
    const first = h.executionForRun(firstRunId);
    await h.replyCreateAgent("linux", first.id, "agent-1");
    await h.replyPrompt("linux", first.id);
    await h.sendAgentUpdate("linux", "agent-1", "running");

    // Queue a second run while the single slot is busy.
    const secondRunId = await deliver(h, "d-2", "@forge second task");
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);

    expect(await stopRun(h.ctx, firstRunId, "panel")).toBe(true);

    expect(
      h.ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = ?", firstRunId),
    ).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(
      h.ctx.sql.one(
        "SELECT status, error, summary, idle_deadline_at, cancel_state FROM executions WHERE id = ?",
        first.id,
      ),
    ).toMatchObject({
      status: "cancelled",
      error: "stopped_by_user",
      summary: null,
      idle_deadline_at: null,
    });
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM step_runs WHERE run_id = ?",
        firstRunId,
      ),
    ).toEqual({ status: "cancelled" });
    const cancels = frameTypes(h, "cancel_agent_request");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.["agentId"]).toBe("agent-1");
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM pending_rpcs WHERE execution_id = ? AND kind = 'cancel_agent'",
        first.id,
      ),
    ).toEqual({ status: "sent" });

    // The queued run was offered the freed slot on the same daemon.
    const second = h.executionForRun(secondRunId);
    expect(second.status).toBe("spawning");
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(2);

    // Any answer is final and never changes run/execution state or comments.
    const commentsBefore = h.commentBodies().length;
    await h.reply(
      "linux",
      h.pendingRequestId(first.id, "cancel_agent"),
      { error: "unknown request type: cancel_agent_request" },
      "rpc_error",
    );
    expect(h.ctx.sql.one("SELECT cancel_state FROM executions WHERE id = ?", first.id)).toEqual({
      cancel_state: "failed",
    });
    expect(h.runs().find((run) => run.id === firstRunId)).toMatchObject({
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(h.commentBodies().length).toBe(commentsBefore);
    expect(h.fakes.logs.some((log) => log.event === "execution.cancel_failed")).toBe(true);

    // Terminal notifications were posted + 👍 lease revoked on the next timer.
    expect(
      h.commentBodies().some((body) => body.includes("Run stopped manually in the panel.")),
    ).toBe(true);
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toHaveLength(1);
    await h.tick();
    expect(
      h.ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = ?", first.id),
    ).toBeUndefined();
  });

  it("keeps an in-flight create_agent answerable: attaches ids, sends no prompt, cancels then auto-archives", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      yaml: configWithAutoArchive({ fixContinuation: { mode: "conversation" } }),
    });
    const runId = await deliver(h, "d-1", "@forge creating");
    const execution = h.executionForRun(runId);
    expect(execution.status).toBe("spawning");
    const createId = h.pendingRequestId(execution.id, "create_agent");

    expect(await stopRun(h.ctx, runId, "panel")).toBe(true);
    // create_agent was not dropped as lost by supersede.
    expect(h.ctx.sql.one("SELECT status FROM pending_rpcs WHERE request_id = ?", createId)).toEqual(
      { status: "sent" },
    );

    // Late create answer: ids are stored on execution and session, no prompt.
    await h.reply(
      "linux",
      createId,
      {
        status: "agent_created",
        accepted: true,
        agent: { id: "agent-late", workspaceId: "ws-late", status: "idle" },
      },
      "status",
    );
    expect(
      h.ctx.sql.one(
        "SELECT agent_id, workspace_id, cancel_state, status, error FROM executions WHERE id = ?",
        execution.id,
      ),
    ).toEqual({
      agent_id: "agent-late",
      workspace_id: "ws-late",
      cancel_state: "sent",
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(h.ctx.sql.one("SELECT agent_id, workspace_id FROM agent_sessions LIMIT 1")).toEqual({
      agent_id: "agent-late",
      workspace_id: "ws-late",
    });
    expect(frameTypes(h, "send_agent_message_request")).toEqual([]);
    expect(frameTypes(h, "fetch_agents_request")).toEqual([]);
    const cancels = frameTypes(h, "cancel_agent_request");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.["agentId"]).toBe("agent-late");
    // Archive waits for the cancel to become final.
    expect(frameTypes(h, "archive_workspace_request")).toEqual([]);

    await h.reply(
      "linux",
      h.pendingRequestId(execution.id, "cancel_agent"),
      { error: null },
      "cancel_agent_response",
    );
    expect(h.ctx.sql.one("SELECT cancel_state FROM executions WHERE id = ?", execution.id)).toEqual(
      { cancel_state: "done" },
    );
    const archives = frameTypes(h, "archive_workspace_request");
    expect(archives).toHaveLength(1);
    expect(archives[0]?.["workspaceId"]).toBe("ws-late");
  });

  it.each(["lost", "timed_out"] as const)(
    "after stop with a %s create: no create_agent is resent, archive skips, and a new message creates a fresh agent with the full GitHub env",
    async (mode) => {
      const h = await createHarness({
        connect: ["linux"],
        includeReview: false,
        yaml: configWithAutoArchive({ fixContinuation: { mode: "conversation" } }),
      });
      const firstRunId = await deliver(h, "d-1", "@forge lost create");
      const first = h.executionForRun(firstRunId);
      expect(first.agent_id).toBeNull();
      expect(frameTypes(h, "create_agent_request")).toHaveLength(1);
      const firstCreate = frameTypes(h, "create_agent_request")[0]!;
      const firstKey = String(firstCreate["idempotencyKey"] ?? "");

      expect(await stopRun(h.ctx, firstRunId, "panel")).toBe(true);
      expect(
        h.ctx.sql.one(
          "SELECT cancel_state, cancel_due_at, archive_state, archive_due_at FROM executions WHERE id = ?",
          first.id,
        ),
      ).toEqual({
        cancel_state: "pending",
        cancel_due_at: null,
        archive_state: "pending",
        archive_due_at: null,
      });

      if (mode === "lost") {
        await h.disconnectDaemon("linux");
        expect(
          h.ctx.sql.one(
            "SELECT status FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent'",
            first.id,
          ),
        ).toEqual({ status: "lost" });
        await h.connectDaemon("linux");
        await h.tick();
      } else {
        h.advance(31_000);
        await h.tick();
        expect(
          h.ctx.sql.one(
            "SELECT status FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent'",
            first.id,
          ),
        ).toEqual({ status: "timed_out" });
        await h.tick();
        await h.connectDaemon("linux");
      }

      // No sweep or reconnect resends create_agent for the stopped run;
      // the cancel is skipped and the workspace-less owed archive is skipped.
      expect(frameTypes(h, "create_agent_request")).toHaveLength(1);
      expect(frameTypes(h, "cancel_agent_request")).toEqual([]);
      expect(frameTypes(h, "archive_workspace_request")).toEqual([]);
      expect(
        h.ctx.sql.one(
          "SELECT cancel_state, cancel_due_at, archive_state FROM executions WHERE id = ?",
          first.id,
        ),
      ).toEqual({ cancel_state: "skipped", cancel_due_at: null, archive_state: "skipped" });

      // A new message in the same conversation creates a fresh session and
      // sends create_agent with the full Hub GitHub env, then runs normally.
      const secondRunId = await deliver(h, "d-2", "@forge follow-up after stop");
      const second = h.executionForRun(secondRunId);
      const creates = frameTypes(h, "create_agent_request");
      expect(creates).toHaveLength(2);
      const secondCreate = creates[1]!;
      expect(String(secondCreate["idempotencyKey"] ?? "")).not.toBe(firstKey);
      const env = (secondCreate["env"] ?? {}) as Record<string, string>;
      expect(env["GH_TOKEN"]).toBe("test-installation-token");
      expect(env["GITHUB_TOKEN"]).toBe("test-installation-token");
      expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toContain("/agent-sessions/");
      expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toContain("/github-credential");
      expect(typeof env["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"]).toBe("string");
      expect(String(env["GIT_CONFIG_KEY_6"] ?? "")).toContain(
        "credential.https://github.com.helper",
      );

      await h.replyCreateAgent("linux", second.id, "agent-fresh");
      await h.replyPrompt("linux", second.id);
      await h.sendAgentUpdate("linux", "agent-fresh", "running");
      expect(h.executionForRun(secondRunId).status).toBe("running");
      await finishSessionExecution(h, second.id, secondCreate);
      expect(h.runs().find((run) => run.id === secondRunId)).toMatchObject({
        status: "succeeded",
        error: null,
      });
    },
  );

  it("a new message in the same conversation after a stop continues the session; late snapshots do not fail it and the owed cancel is skipped", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "conversation" },
    });
    const firstRunId = await deliver(h, "d-1", "@forge first turn");
    const first = h.executionForRun(firstRunId);
    await h.replyCreateAgent("linux", first.id, "agent-shared");
    await h.replyPrompt("linux", first.id);
    await h.sendAgentUpdate("linux", "agent-shared", "running");

    await h.disconnectDaemon("linux");
    expect(await stopRun(h.ctx, firstRunId, "panel")).toBe(true);
    expect(
      h.ctx.sql.one(
        "SELECT cancel_state, cancel_due_at, cancel_attempts FROM executions WHERE id = ?",
        first.id,
      ),
    ).toEqual({ cancel_state: "pending", cancel_due_at: null, cancel_attempts: 0 });

    // Follow-up in the same issue while the daemon is still offline.
    const secondRunId = await deliver(h, "d-2", "@forge second turn");
    expect(h.runs().find((run) => run.id === secondRunId)?.status).toBe("accepted");

    await h.connectDaemon("linux");
    const second = h.executionForRun(secondRunId);
    expect(second.agent_id).toBe("agent-shared");
    expect(second.status).toBe("spawning");
    // The stopped turn's owed cancel was skipped permanently; the shared
    // agent is not cancelled.
    expect(h.ctx.sql.one("SELECT cancel_state FROM executions WHERE id = ?", first.id)).toEqual({
      cancel_state: "skipped",
    });
    expect(frameTypes(h, "cancel_agent_request")).toEqual([]);
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);

    // A late "closed" snapshot from the cancelled turn belongs to the
    // earlier turn: the new turn is not failed.
    await h.sendAgentUpdate("linux", "agent-shared", "closed");
    expect(h.executionForRun(secondRunId)).toMatchObject({
      status: "spawning",
      error: null,
    });
    await answerWatch(h, second.id, "agent-shared");
    await h.replyPrompt("linux", second.id);
    expect(h.executionForRun(secondRunId).status).toBe("running");
    expect(h.runs().find((run) => run.id === secondRunId)?.status).toBe("running");
  });

  it("refuses finish_execution, reply and GitHub credential calls after stop like any terminal execution; late snapshots change nothing", async () => {
    const h = await createHarness({ connect: ["linux"], includeReview: false });
    const runId = await deliver(h, "d-1", "@forge stop me");
    const execution = h.executionForRun(runId);
    await h.replyCreateAgent("linux", execution.id, "agent-stop");
    await h.replyPrompt("linux", execution.id);
    await h.sendAgentUpdate("linux", "agent-stop", "running");

    const frame = createFrame(h, execution.id);
    const config = frame["config"] as Record<string, unknown>;
    const hubServer = (config["mcpServers"] as Record<string, Record<string, unknown>>)["hub"]!;
    const auth = ((hubServer["headers"] as Record<string, string>)["Authorization"] ?? "").replace(
      /^Bearer /u,
      "",
    );
    const env = (frame["env"] ?? {}) as Record<string, string>;

    expect(await stopRun(h.ctx, runId, "panel")).toBe(true);
    await h.reply(
      "linux",
      h.pendingRequestId(execution.id, "cancel_agent"),
      { error: null },
      "cancel_agent_response",
    );

    // Late agent snapshots (idle/closed/running) change nothing.
    for (const status of ["idle", "closed", "running"]) {
      await h.sendAgentUpdate("linux", "agent-stop", status);
    }
    expect(
      h.ctx.sql.one("SELECT status, error FROM executions WHERE id = ?", execution.id),
    ).toEqual({ status: "cancelled", error: "stopped_by_user" });

    for (const tool of ["finish_execution", "reply"]) {
      const args =
        tool === "finish_execution"
          ? { status: "succeeded", summary: "late" }
          : { body: "late reply" };
      const res = await handleMcp(
        h.ctx,
        execution.id,
        new Request(`https://hub.test/agent-executions/${execution.id}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: tool, arguments: args },
          }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0]?.text).toBe("Execution is not live");
    }
    expect(h.ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = ?", runId)).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
    });

    // On-demand GitHub credential endpoint refuses a terminal execution.
    const credPath = String(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"] ?? "").replace(
      h.ctx.publicUrl,
      "",
    );
    expect(credPath).toContain("/github-credential");
    const credRes = await handleExecutionGitHubCredential(
      h.ctx,
      execution.id,
      new Request(`${h.ctx.publicUrl}${credPath}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${String(env["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"] ?? "")}`,
        },
      }),
    );
    expect(credRes.status).toBe(409);
    expect(await credRes.json()).toEqual({ error: "conflict" });
  });
});
