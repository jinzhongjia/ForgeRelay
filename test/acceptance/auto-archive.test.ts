import { describe, expect, it } from "vitest";
import { buildConfigYaml, createHarness, issueCommentPayload, type Harness } from "./harness";
import { handleMcp, handleSessionMcp } from "../../src/executions/mcp";

/** The seeded acceptance config with `auto_archive: true` on the fix step. */
function configWithAutoArchive(options: {
  continuation?: Record<string, unknown>;
  autoArchive?: boolean;
}): string {
  const yaml = buildConfigYaml({
    includeReview: false,
    fixGithub: false,
    ...(options.continuation !== undefined ? { fixContinuation: options.continuation } : {}),
  });
  if (options.autoArchive === false) return yaml;
  return yaml.replace(
    "        startup_timeout: 30m\n",
    "        startup_timeout: 30m\n        auto_archive: true\n",
  );
}

async function deliver(h: Harness, deliveryId: string, body: string): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload({ body, issueNumber: 7 }),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
  await h.tick();
}

function mcpInfoFromCreateFrame(h: Harness, executionId: string): { url: string; token: string } {
  const frames = h.framesOfType("linux", "create_agent_request");
  // Non-continuation keys by executionId; continuation keys by sessionId.
  const createFrame = frames.find((frame) => frame["idempotencyKey"] === executionId) ?? frames[0];
  if (createFrame === undefined) throw new Error(`no create_agent frame for ${executionId}`);
  const config = createFrame["config"] as Record<string, unknown>;
  const hub = (config["mcpServers"] as Record<string, Record<string, unknown>>)["hub"]!;
  const headers = hub["headers"] as Record<string, string>;
  const auth = headers["Authorization"] ?? "";
  return {
    url: String(hub["url"]),
    token: auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : auth,
  };
}

async function finishStartedExecution(
  h: Harness,
  executionId: string,
  status: "succeeded" | "failed",
  summary: string,
): Promise<void> {
  // Session-scoped execution URLs carry the session id; non-continuation
  // execution URLs look like /agent-executions/<executionId>/mcp. A
  // continued turn has no create frame and uses the creating turn's session
  // MCP endpoint with its own executionId argument.
  const first = h.executions()[0]!;
  const info = mcpInfoFromCreateFrame(h, first.id);
  const sessionMatch = /\/agent-sessions\/([^/]+)\/mcp$/u.exec(info.url);
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "finish_execution",
      arguments: {
        ...(sessionMatch !== null ? { executionId } : {}),
        status,
        summary,
      },
    },
  });
  const response =
    sessionMatch !== null
      ? await handleSessionMcp(
          h.ctx,
          decodeURIComponent(sessionMatch[1]!),
          new Request(info.url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${info.token}`,
              "content-type": "application/json",
            },
            body,
          }),
        )
      : await handleMcp(
          h.ctx,
          executionId,
          new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${info.token}`,
              "content-type": "application/json",
            },
            body,
          }),
        );
  expect(response.status).toBe(200);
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

function archiveRequests(h: Harness): Array<Record<string, unknown>> {
  return h.framesOfType("linux", "archive_workspace_request");
}

function executionArchiveState(h: Harness, executionId: string): string | null {
  const row = h.ctx.sql.one<{ archive_state: string | null }>(
    "SELECT archive_state FROM executions WHERE id = ?",
    executionId,
  );
  return row?.archive_state ?? null;
}

describe("workspace auto-archive (issue #3)", () => {
  it("sends one archive_workspace_request after a succeeded execution and stays idempotent across eviction/replay", async () => {
    const h = await createHarness({ connect: ["linux"], yaml: configWithAutoArchive({}) });
    await deliver(h, "d-1", "@forge do it");
    const execution = h.executions()[0]!;
    await h.completeAgent("linux", execution.id, "agent-1");
    expect(h.runs()[0]?.status).toBe("succeeded");
    // Agent-reported completion archives once the agent goes idle.
    await h.sendAgentUpdate("linux", "agent-1", "idle");
    await h.tick();

    const requests = archiveRequests(h);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.["workspaceId"]).toBe("ws-agent-1");
    const requestId = String(requests[0]?.["requestId"]);
    const pending = h.ctx.sql.one<{ request_id: string }>(
      "SELECT request_id FROM pending_rpcs WHERE kind = 'archive_workspace' AND status = 'sent'",
    );
    expect(pending?.request_id).toBe(requestId);

    // DO eviction + repeated ticks while the request is in flight: no resend.
    h.evict();
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(1);

    await h.reply("linux", requestId, { error: null }, "archive_workspace_response");
    expect(executionArchiveState(h, execution.id)).toBe("done");
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(1);
  });

  it("archives failed executions as well", async () => {
    const h = await createHarness({ connect: ["linux"], yaml: configWithAutoArchive({}) });
    await deliver(h, "d-1", "@forge fail please");
    const execution = h.executions()[0]!;
    await h.replyCreateAgent("linux", execution.id, "agent-fail");
    await h.replyPrompt("linux", execution.id);
    await h.sendAgentUpdate("linux", "agent-fail", "running");
    await finishStartedExecution(h, execution.id, "failed", "failed");
    expect(h.runs()[0]?.status).toBe("failed");
    await h.sendAgentUpdate("linux", "agent-fail", "idle");
    await h.tick();

    expect(archiveRequests(h)).toHaveLength(1);
    expect(archiveRequests(h)[0]?.["workspaceId"]).toBe("ws-agent-fail");
  });

  it("archives when a run times out (run deadline sweep)", async () => {
    const h = await createHarness({ connect: ["linux"], yaml: configWithAutoArchive({}) });
    await deliver(h, "d-1", "@forge hang");
    const execution = h.executions()[0]!;
    await h.replyCreateAgent("linux", execution.id, "agent-hang");
    await h.replyPrompt("linux", execution.id);
    await h.sendAgentUpdate("linux", "agent-hang", "running");

    // Issue #29: the running update stamped activity — age it past the
    // 30 min window so the execution is inactive and the run deadline
    // sweep still times the run out (an active one would extend).
    h.advance(31 * 60_000);
    h.ctx.sql.run(
      "UPDATE trigger_runs SET deadline_at = ? WHERE id = ?",
      h.clock.now() - 1,
      execution.run_id,
    );
    await h.tick();

    expect(h.runs()[0]?.status).toBe("timed_out");
    expect(h.executions()[0]?.status).toBe("failed");
    expect(archiveRequests(h)).toHaveLength(1);
    expect(archiveRequests(h)[0]?.["workspaceId"]).toBe("ws-agent-hang");
  });

  it("does not archive when auto_archive is omitted/false", async () => {
    const h = await createHarness({
      connect: ["linux"],
      yaml: configWithAutoArchive({ autoArchive: false }),
    });
    await deliver(h, "d-1", "@forge no archive");
    const execution = h.executions()[0]!;
    await h.completeAgent("linux", execution.id, "agent-plain");
    await h.sendAgentUpdate("linux", "agent-plain", "idle");
    await h.tick();
    h.clock.advance(120_000);
    await h.tick();

    expect(h.runs()[0]?.status).toBe("succeeded");
    expect(archiveRequests(h)).toHaveLength(0);
    expect(executionArchiveState(h, execution.id)).toBeNull();
  });

  it("does not fail the run when an older daemon rejects archive_workspace_request", async () => {
    const h = await createHarness({ connect: ["linux"], yaml: configWithAutoArchive({}) });
    await deliver(h, "d-1", "@forge reject archive");
    const execution = h.executions()[0]!;
    await h.completeAgent("linux", execution.id, "agent-old");
    await h.sendAgentUpdate("linux", "agent-old", "idle");
    await h.tick();

    const requests = archiveRequests(h);
    expect(requests).toHaveLength(1);
    await h.reply(
      "linux",
      String(requests[0]?.["requestId"]),
      { error: "unknown request type: archive_workspace_request" },
      "rpc_error",
    );
    expect(h.runs()[0]?.status).toBe("succeeded");
    expect(h.executions()[0]?.status).toBe("succeeded");
    expect(executionArchiveState(h, execution.id)).toBe("failed");
    expect(h.fakes.logs.some((entry) => entry.event === "execution.archive_failed")).toBe(true);
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(1);
  });

  it("supersedes the older live turn of a continuation session and archives once when the newest finishes", async () => {
    const h = await createHarness({
      connect: ["linux"],
      yaml: configWithAutoArchive({ continuation: { mode: "conversation" } }),
    });
    await deliver(h, "d-1", "@forge first task");
    const first = h.executions()[0]!;
    await h.replyCreateAgent("linux", first.id, "agent-shared");
    await h.replyPrompt("linux", first.id);

    // Second turn arrives while the first is still active: steers the same
    // agent and cancels the superseded first turn (no archive planned for it).
    await deliver(h, "d-2", "@forge follow-up");
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);
    const second = h.executions()[1]!;
    expect(second.agent_id).toBe("agent-shared");
    expect(h.runs()[0]?.status).toBe("cancelled");
    expect(h.executionForRun(first.run_id)).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_message",
    });
    await answerWatch(h, second.id, "agent-shared");
    await h.replyPrompt("linux", second.id);

    await h.sendAgentUpdate("linux", "agent-shared", "idle");
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(0);
    expect(executionArchiveState(h, first.id)).toBeNull();

    // Last active turn finishes: one archive request for the shared workspace.
    await finishStartedExecution(h, second.id, "succeeded", "second done");
    await h.sendAgentUpdate("linux", "agent-shared", "idle");
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(1);
    expect(archiveRequests(h)[0]?.["workspaceId"]).toBe("ws-agent-shared");
    expect(executionArchiveState(h, second.id)).toBe("sent");

    await h.reply(
      "linux",
      String(archiveRequests(h)[0]?.["requestId"]),
      { error: null },
      "archive_workspace_response",
    );
    h.clock.advance(120_000);
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(1);
    expect(executionArchiveState(h, second.id)).toBe("done");
  });

  it("replays the dead-device incident: 3 unanswered sends back off, next-day session sends one RPC and completes", async () => {
    const h = await createHarness({ connect: ["linux"], yaml: configWithAutoArchive({}) });
    await deliver(h, "d-1", "@forge hang");
    const execution = h.executions()[0]!;
    await h.replyCreateAgent("linux", execution.id, "agent-dead");
    await h.replyPrompt("linux", execution.id);
    await h.sendAgentUpdate("linux", "agent-dead", "running");
    // Half-dead socket: the daemon row/socket still looks connected, but no
    // frame (including archive_workspace_request) is ever answered.
    h.advance(2 * 60 * 60_000 + 1_000);
    await h.tick();

    expect(h.runs()[0]?.status).toBe("failed");
    expect(h.executions()[0]?.error).toBe("step_hard_timeout");
    expect(archiveRequests(h)).toHaveLength(1);
    expect(executionArchiveState(h, execution.id)).toBe("sent");

    // Three unanswered sends at the 30 s RPC timeout cadence: after the
    // third timeout the archive backs off as pending, not failed.
    h.advance(30_001);
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(2);
    h.advance(30_001);
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(3);
    h.advance(30_001);
    await h.tick();
    expect(archiveRequests(h)).toHaveLength(3);
    expect(executionArchiveState(h, execution.id)).toBe("pending");
    expect(h.fakes.logs.some((entry) => entry.event === "execution.archive_gave_up")).toBe(false);

    // Next day the device boots with a fresh session generation: the owed
    // archive is resent exactly once, even though it is well past the backoff.
    h.advance(24 * 60 * 60_000);
    await h.connectDaemon("linux");
    expect(archiveRequests(h)).toHaveLength(4);
    const request = archiveRequests(h)[3]!;
    await h.reply(
      "linux",
      String(request["requestId"]),
      { error: null },
      "archive_workspace_response",
    );
    expect(executionArchiveState(h, execution.id)).toBe("done");
    expect(archiveRequests(h)).toHaveLength(4);

    const failureComments = h.commentBodies().filter((body) => body.includes("Execution failed"));
    expect(failureComments).toHaveLength(1);
  });
});
