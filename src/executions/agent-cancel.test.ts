import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  CANCEL_MAX_AGE_MS,
  CANCEL_RETRY_DELAY_MS,
  CANCEL_RPC_KIND,
  isFinalCancelState,
  nextCancelTimerAt,
  processAgentCancels,
  recordCancelResponse,
  shouldSkipAgentCancel,
  type CancelSender,
} from "./agent-cancel";
import { sendCancelAgentRequest } from "../daemons/rpc";
import { createDispatcher } from "../daemons/dispatcher";
import { getExecution } from "./lifecycle";

const FUTURE = 4_102_444_800_000;

function seedRun(ctx: TestContext, status = "cancelled", error: string | null = "stopped_by_user") {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, error, " +
      "deadline_at, created_at, updated_at) VALUES ('run-1', 'receipt-1', 'project-1', 1, 'fix', ?, " +
      "'owner/repo', 42, 7, 99, '{}', 'do it', '{}', ?, ?, ?, ?)",
    status,
    error,
    FUTURE,
    now,
    now,
  );
}

function seedExecution(
  ctx: TestContext,
  options: {
    id?: string;
    status?: string;
    agentId?: string | null;
    sessionId?: string | null;
    createdAt?: number;
    cancelState?: string | null;
    cancelRequestedAt?: number | null;
    cancelDueAt?: number | null;
    workspaceId?: string | null;
  } = {},
): string {
  const id = options.id ?? "exec-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, " +
      "agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, summary, error, " +
      "created_at, updated_at, cancel_state, cancel_due_at, cancel_attempts, cancel_requested_at) " +
      "VALUES (?, 'run-1', ?, 'daemon-1', ?, ?, ?, ?, '{}', 'hash', ?, NULL, 'stopped_by_user', ?, ?, ?, ?, 0, ?)",
    id,
    `step-${id}`,
    options.status ?? "cancelled",
    options.agentId === undefined ? "agent-1" : options.agentId,
    options.workspaceId === undefined ? "ws-1" : options.workspaceId,
    options.sessionId ?? null,
    FUTURE,
    options.createdAt ?? now,
    now,
    options.cancelState === undefined ? "pending" : options.cancelState,
    options.cancelDueAt === undefined ? now : options.cancelDueAt,
    options.cancelRequestedAt === undefined ? now : options.cancelRequestedAt,
  );
  return id;
}

function cancelFrames(ctx: TestContext): Array<Record<string, unknown>> {
  return ctx.fakes.sockets
    .framesFor("daemon-1")
    .map((frame) => (JSON.parse(frame) as { message: Record<string, unknown> }).message)
    .filter((message) => message["type"] === "cancel_agent_request");
}

function cancelRow(ctx: TestContext, executionId = "exec-1") {
  const row = ctx.sql.one<{
    cancel_state: string | null;
    cancel_due_at: number | null;
    cancel_attempts: number;
    cancel_requested_at: number | null;
  }>(
    "SELECT cancel_state, cancel_due_at, cancel_attempts, cancel_requested_at FROM executions WHERE id = ?",
    executionId,
  );
  if (row === undefined) throw new Error("execution missing");
  return row;
}

describe("agent cancel (manual stop issue #25)", () => {
  it("sends one cancel_agent_request carrying only ids, then records done on ok without touching run/execution or posting a comment", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    const executionId = seedExecution(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    processAgentCancels(ctx, sendCancelAgentRequest);

    const frames = cancelFrames(ctx);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "cancel_agent_request", agentId: "agent-1" });
    expect(typeof frames[0]?.["requestId"]).toBe("string");
    expect(Object.keys(frames[0] ?? {}).sort()).toEqual(["agentId", "requestId", "type"]);
    expect(cancelRow(ctx)).toMatchObject({
      cancel_state: "sent",
      cancel_due_at: null,
      cancel_attempts: 1,
    });
    const rpc = ctx.sql.one<{ kind: string; status: string; payload: string }>(
      "SELECT kind, status, payload FROM pending_rpcs WHERE execution_id = ?",
      executionId,
    );
    expect(rpc?.kind).toBe(CANCEL_RPC_KIND);
    expect(rpc?.status).toBe("sent");
    expect(rpc?.payload).not.toContain("secret");

    // In flight: repeated sweeps do not send again; alarm only has the
    // 30-minute bound (never an immediate spin).
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelFrames(ctx)).toHaveLength(1);
    expect(nextCancelTimerAt(ctx)).toBe(ctx.now() + CANCEL_MAX_AGE_MS);

    recordCancelResponse(ctx, executionId, { ok: true }, "daemon-1");
    expect(isFinalCancelState(cancelRow(ctx).cancel_state)).toBe(true);
    expect(cancelRow(ctx).cancel_state).toBe("done");
    expect(getExecution(ctx, executionId)).toMatchObject({
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = 'run-1'")).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(ctx.fakes.github.calls.filter((call) => call.method === "createComment")).toEqual([]);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelFrames(ctx)).toHaveLength(1);
  });

  it("any error answer is final: failed + warn log, never posts a comment", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    const executionId = seedExecution(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);

    recordCancelResponse(ctx, executionId, { ok: false, error: "rpc_error" }, "daemon-1");
    expect(cancelRow(ctx).cancel_state).toBe("failed");
    expect(
      ctx.fakes.logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.event === "execution.cancel_failed" &&
          entry.fields?.error === "rpc_error",
      ),
    ).toBe(true);
    expect(ctx.fakes.github.calls.filter((call) => call.method === "createComment")).toEqual([]);
    expect(getExecution(ctx, executionId)?.status).toBe("cancelled");
  });

  it("skips permanently when the same session has a newer execution (live or finished) or another live execution", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    const t = ctx.now();
    // Finished newer turn in the same session.
    seedExecution(ctx, {
      id: "exec-1",
      sessionId: "session-1",
      createdAt: t,
      cancelDueAt: t,
    });
    seedExecution(ctx, {
      id: "exec-2",
      sessionId: "session-1",
      createdAt: t + 1,
      status: "succeeded",
      cancelState: null,
      agentId: "agent-1",
    });
    const stopped = getExecution(ctx, "exec-1")!;
    expect(shouldSkipAgentCancel(ctx, stopped)).toBe(true);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx, "exec-1").cancel_state).toBe("skipped");
    expect(cancelFrames(ctx)).toEqual([]);

    // Another live execution in the same session (even older).
    const ctx2 = makeTestContext();
    seedRun(ctx2);
    seedExecution(ctx2, {
      id: "exec-1",
      sessionId: "session-1",
      createdAt: t + 50,
      cancelDueAt: ctx2.now(),
    });
    seedExecution(ctx2, {
      id: "exec-2",
      sessionId: "session-1",
      createdAt: t,
      status: "running",
      cancelState: null,
      agentId: "agent-1",
    });
    ctx2.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx2, sendCancelAgentRequest);
    expect(cancelRow(ctx2, "exec-1").cancel_state).toBe("skipped");
    expect(cancelFrames(ctx2)).toEqual([]);
  });

  it("checks the skip rule again before a retry", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedExecution(ctx, { id: "exec-1", sessionId: "session-1", agentId: "agent-1" });
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx, "exec-1").cancel_state).toBe("sent");
    // Response lost on reconnect; meanwhile a newer turn starts.
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = 'exec-1' AND kind = ?",
      CANCEL_RPC_KIND,
    );
    seedExecution(ctx, {
      id: "exec-2",
      sessionId: "session-1",
      createdAt: ctx.now() + 1000,
      status: "running",
      cancelState: null,
      agentId: "agent-1",
    });
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx, "exec-1").cancel_state).toBe("skipped");
    expect(cancelFrames(ctx)).toHaveLength(1);
  });

  it("waits for reconnect without burning attempts or spinning, then sends", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedExecution(ctx);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx)).toMatchObject({
      cancel_state: "pending",
      cancel_due_at: null,
      cancel_attempts: 0,
    });
    expect(cancelFrames(ctx)).toEqual([]);
    // Only the 30-minute bound is armed while offline.
    expect(nextCancelTimerAt(ctx)).toBe(ctx.now() + CANCEL_MAX_AGE_MS);

    ctx.clock.advance(60_000);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx).cancel_state).toBe("sent");
    expect(cancelFrames(ctx)).toHaveLength(1);
  });

  it("gives up as failed after 5 attempts with a warn log", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedExecution(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    let attempts = 0;
    const failing: CancelSender = () => {
      attempts += 1;
      return null;
    };
    for (let i = 0; i < 5; i += 1) {
      processAgentCancels(ctx, failing);
      expect(cancelRow(ctx).cancel_attempts).toBe(i + 1);
      if (i < 4) {
        expect(cancelRow(ctx).cancel_state).toBe("pending");
        expect(cancelRow(ctx).cancel_due_at).toBe(ctx.now() + CANCEL_RETRY_DELAY_MS);
        ctx.clock.advance(CANCEL_RETRY_DELAY_MS);
      }
    }
    expect(attempts).toBe(5);
    expect(cancelRow(ctx).cancel_state).toBe("failed");
    expect(
      ctx.fakes.logs.some(
        (entry) => entry.level === "warn" && entry.event === "execution.cancel_gave_up",
      ),
    ).toBe(true);
  });

  it("gives up as failed after 30 minutes even while offline or waiting", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedExecution(ctx);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx).cancel_state).toBe("pending");
    ctx.clock.advance(CANCEL_MAX_AGE_MS);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelRow(ctx).cancel_state).toBe("failed");
    expect(cancelFrames(ctx)).toEqual([]);
    expect(
      ctx.fakes.logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.event === "execution.cancel_gave_up" &&
          entry.fields?.reason === "expired",
      ),
    ).toBe(true);
  });

  it("retries a timed-out/lost cancel RPC with the same agent id", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedExecution(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'timed_out' WHERE execution_id = 'exec-1' AND kind = ?",
      CANCEL_RPC_KIND,
    );
    processAgentCancels(ctx, sendCancelAgentRequest);
    expect(cancelFrames(ctx)).toHaveLength(2);
    expect(cancelRow(ctx)).toMatchObject({ cancel_state: "sent", cancel_attempts: 2 });
  });

  it("waits for a still-sent create_agent answer, then skips when the create is lost/timed-out (never resends create)", async () => {
    for (const createStatus of ["sent", "lost", "timed_out"] as const) {
      const ctx = makeTestContext();
      seedRun(ctx);
      const executionId = seedExecution(ctx, {
        agentId: null,
        cancelState: "pending",
        cancelDueAt: ctx.now(),
      });
      ctx.sql.run(
        "INSERT INTO pending_rpcs (request_id, daemon_id, generation, kind, execution_id, payload, status, deadline_at, created_at) " +
          "VALUES ('old-create', 'daemon-1', 1, 'create_agent', ?, ?, ?, ?, ?)",
        executionId,
        JSON.stringify({ type: "create_agent_request", idempotencyKey: executionId }),
        createStatus,
        ctx.now() + 30_000,
        ctx.now(),
      );
      ctx.fakes.sockets.setConnected("daemon-1", 1);
      processAgentCancels(ctx, sendCancelAgentRequest);
      const creates = ctx.sql.all(
        "SELECT request_id, kind FROM pending_rpcs WHERE kind = 'create_agent'",
      );
      expect(creates, createStatus).toHaveLength(1);
      expect(cancelFrames(ctx)).toEqual([]);
      if (createStatus === "sent") {
        expect(cancelRow(ctx)).toMatchObject({
          cancel_state: "pending",
          cancel_due_at: null,
          cancel_attempts: 0,
        });
      } else {
        expect(cancelRow(ctx).cancel_state).toBe("skipped");
      }
    }
  });

  it("bounds beat a future cancel_due_at: after runTimers nextCancelTimerAt is never <= now", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedExecution(ctx, {
      cancelState: "pending",
      cancelDueAt: ctx.now() + 10_000,
      cancelRequestedAt: ctx.now() - CANCEL_MAX_AGE_MS,
    });
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    await createDispatcher().runTimers(ctx);
    expect(cancelRow(ctx).cancel_state).toBe("failed");
    const timer = nextCancelTimerAt(ctx);
    expect(timer === null || timer > ctx.now()).toBe(true);
  });

  it("auto-archive waits for cancel to become final and wakes immediately after", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    const executionId = seedExecution(ctx, {
      workspaceId: "ws-1",
      cancelState: "pending",
      cancelDueAt: ctx.now(),
    });
    ctx.sql.run(
      "UPDATE executions SET archive_state = 'pending', archive_due_at = NULL, launch_intent = ? WHERE id = ?",
      JSON.stringify({ autoArchive: true }),
      executionId,
    );
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processAgentCancels(ctx, sendCancelAgentRequest);
    // Store archive of the cancelled execution is blocked (cancel sent, not final).
    const { processWorkspaceArchives, nextArchiveTimerAt } = await import("./archive");
    const archives: string[] = [];
    processWorkspaceArchives(ctx, (_c, _d, workspaceId, id) => {
      archives.push(`${workspaceId}:${id}`);
      return null;
    });
    expect(archives).toEqual([]);
    expect(nextArchiveTimerAt(ctx)).toBeNull();

    recordCancelResponse(ctx, executionId, { ok: true }, "daemon-1");
    expect(nextArchiveTimerAt(ctx)).not.toBeNull();
    processWorkspaceArchives(ctx, (_c, _d, workspaceId, id) => {
      archives.push(`${workspaceId}:${id}`);
      return null;
    });
    expect(archives).toEqual(["ws-1:exec-1"]);
  });
});
