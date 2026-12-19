import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  ARCHIVE_AGENT_FINISH_GRACE_MS,
  ARCHIVE_BACKOFF_BASE_MS,
  ARCHIVE_BACKOFF_MAX_MS,
  ARCHIVE_MAX_AGE_MS,
  ARCHIVE_MAX_ATTEMPTS,
  ARCHIVE_RETRY_DELAY_MS,
  ARCHIVE_RPC_KIND,
  archiveRetryDelayMs,
  markArchiveDueOnIdle,
  nextArchiveTimerAt,
  planWorkspaceArchive,
  prepareWorkspaceArchivesForConnect,
  processWorkspaceArchives,
  recordArchiveResponse,
  type ArchiveSender,
} from "./archive";

const FUTURE = 4_102_444_800_000;

function seedRun(ctx: TestContext, options: { runId?: string; status?: string } = {}): string {
  const runId = options.runId ?? "run-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
      "deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', ?, 'owner/repo', 42, 7, 99, 'comment', '{}', 'do it', '{}', ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    options.status ?? "running",
    FUTURE,
    now,
    now,
  );
  return runId;
}

function seedExecution(
  ctx: TestContext,
  options: {
    executionId?: string;
    runId?: string;
    status?: string;
    workspaceId?: string | null;
    agentSessionId?: string | null;
    agentId?: string | null;
    daemonId?: string;
    autoArchive?: boolean;
    updatedAt?: number;
  } = {},
): string {
  const executionId = options.executionId ?? "exec-1";
  const runId = options.runId ?? "run-1";
  const now = ctx.now();
  const updatedAt = options.updatedAt ?? now;
  const intent: Record<string, unknown> = {};
  if (options.autoArchive !== undefined) intent["autoArchive"] = options.autoArchive;
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, " +
      "agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'hash', ?, ?, ?)",
    executionId,
    runId,
    `step-${executionId}`,
    options.daemonId ?? "daemon-1",
    options.status ?? "running",
    options.agentId ?? null,
    options.workspaceId === undefined ? `ws-${executionId}` : options.workspaceId,
    options.agentSessionId ?? null,
    JSON.stringify(intent),
    FUTURE,
    now,
    updatedAt,
  );
  return executionId;
}

function planInput(ctx: TestContext, executionId: string) {
  const row = ctx.sql.one<{
    id: string;
    agent_session_id: string | null;
    workspace_id: string | null;
    launch_intent: string;
  }>(
    "SELECT id, agent_session_id, workspace_id, launch_intent FROM executions WHERE id = ?",
    executionId,
  );
  if (row === undefined) throw new Error(`missing execution ${executionId}`);
  return {
    id: row.id,
    agentSessionId: row.agent_session_id,
    workspaceId: row.workspace_id,
    launchIntent: JSON.parse(row.launch_intent) as Record<string, unknown>,
  };
}

function archiveRow(
  ctx: TestContext,
  executionId: string,
): {
  archive_state: string | null;
  archive_due_at: number | null;
  archive_attempts: number;
} {
  const row = ctx.sql.one<{
    archive_state: string | null;
    archive_due_at: number | null;
    archive_attempts: number;
  }>(
    "SELECT archive_state, archive_due_at, archive_attempts FROM executions WHERE id = ?",
    executionId,
  );
  if (row === undefined) throw new Error(`missing execution ${executionId}`);
  return row;
}

function recordingSender(ctx: TestContext) {
  const calls: Array<{ daemonId: string; workspaceId: string; executionId: string }> = [];
  const send: ArchiveSender = (_ctx, daemonId, workspaceId, executionId) => {
    calls.push({ daemonId, workspaceId, executionId });
    const requestId = ctx.uuid();
    ctx.sql.run(
      "INSERT INTO pending_rpcs (request_id, daemon_id, generation, kind, execution_id, payload, status, response, deadline_at, created_at) " +
        "VALUES (?, ?, 1, ?, ?, ?, 'sent', NULL, ?, ?)",
      requestId,
      daemonId,
      ARCHIVE_RPC_KIND,
      executionId,
      JSON.stringify({ type: "archive_workspace_request", workspaceId, requestId }),
      ctx.now() + 30_000,
      ctx.now(),
    );
    return requestId;
  };
  return { calls, send };
}

describe("workspace auto-archive", () => {
  it("does nothing for steps without auto_archive (false or omitted)", () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    const omitted = seedExecution(ctx, { executionId: "exec-omitted" });
    const disabled = seedExecution(ctx, {
      executionId: "exec-disabled",
      autoArchive: false,
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    expect(planWorkspaceArchive(ctx, planInput(ctx, omitted))).toBeNull();
    expect(planWorkspaceArchive(ctx, planInput(ctx, disabled))).toBeNull();
    processWorkspaceArchives(ctx, send);

    expect(calls).toHaveLength(0);
    expect(archiveRow(ctx, omitted).archive_state).toBeNull();
    expect(archiveRow(ctx, disabled).archive_state).toBeNull();
  });

  it("sends exactly one archive_workspace_request after the run is terminal and marks done on ack", () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, { autoArchive: true, workspaceId: "ws-1" });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    expect(planWorkspaceArchive(ctx, planInput(ctx, executionId))).toBe("pending");
    expect(archiveRow(ctx, executionId)).toEqual({
      archive_state: "pending",
      archive_due_at: ctx.now(),
      archive_attempts: 0,
    });

    // Run still active (e.g. a later step): the archive is not sent yet.
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);
    expect(nextArchiveTimerAt(ctx)).toBeNull();

    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", runId);
    expect(nextArchiveTimerAt(ctx)).toBe(ctx.now());
    processWorkspaceArchives(ctx, send);
    expect(calls).toEqual([{ daemonId: "daemon-1", workspaceId: "ws-1", executionId }]);
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "sent",
      archive_attempts: 1,
    });

    // Repeated sweeps while the request is in flight / after the answer do
    // not send again (DO eviction, timers, reconnect replays).
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);

    const pending = ctx.sql.one<{ request_id: string }>(
      "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = ?",
      executionId,
      ARCHIVE_RPC_KIND,
    );
    if (pending === undefined) throw new Error("archive pending_rpcs row missing");
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'answered' WHERE request_id = ?",
      pending.request_id,
    );
    recordArchiveResponse(ctx, executionId, { ok: true }, "daemon-1");
    expect(archiveRow(ctx, executionId)).toEqual({
      archive_state: "done",
      archive_due_at: null,
      archive_attempts: 1,
    });
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);
  });

  it("archives failed executions too (upstream deriveHubAction behaviour)", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { status: "failed" });
    const executionId = seedExecution(ctx, {
      status: "failed",
      autoArchive: true,
      workspaceId: "ws-failed",
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    expect(planWorkspaceArchive(ctx, planInput(ctx, executionId))).toBe("pending");
    processWorkspaceArchives(ctx, send);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.workspaceId).toBe("ws-failed");
  });

  it("skips archive when there is no workspace", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { status: "failed" });
    const executionId = seedExecution(ctx, {
      status: "failed",
      autoArchive: true,
      workspaceId: null,
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    expect(planWorkspaceArchive(ctx, planInput(ctx, executionId))).toBe("skipped");
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);
    expect(archiveRow(ctx, executionId).archive_state).toBe("skipped");
  });

  it("waits for the last active turn of a continuation session, even when that turn does not archive", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1" });
    seedRun(ctx, { runId: "run-2" });
    const first = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
      autoArchive: true,
    });
    seedExecution(ctx, {
      executionId: "exec-2",
      runId: "run-2",
      status: "running",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
      autoArchive: false,
    });
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = 'run-1'");
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    // First turn ends while turn 2 is still active: owed but held (due NULL).
    expect(planWorkspaceArchive(ctx, planInput(ctx, first))).toBe("pending");
    expect(archiveRow(ctx, first)).toEqual({
      archive_state: "pending",
      archive_due_at: null,
      archive_attempts: 0,
    });
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);

    // Turn 2 ends without auto_archive: the session is quiet, so the
    // earlier turn's pending archive is woken and sent once.
    ctx.sql.run("UPDATE executions SET status = 'succeeded' WHERE id = 'exec-2'");
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = 'run-2'");
    expect(planWorkspaceArchive(ctx, planInput(ctx, "exec-2"))).toBeNull();
    expect(archiveRow(ctx, first).archive_due_at).toBe(ctx.now());
    processWorkspaceArchives(ctx, send);
    expect(calls).toEqual([{ daemonId: "daemon-1", workspaceId: "ws-shared", executionId: first }]);
  });

  it("collapses several auto_archive turns of one session into one pending archive", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1" });
    seedRun(ctx, { runId: "run-2" });
    seedRun(ctx, { runId: "run-3" });
    const first = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
      autoArchive: true,
    });
    const second = seedExecution(ctx, {
      executionId: "exec-2",
      runId: "run-2",
      status: "running",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
      autoArchive: true,
    });
    seedExecution(ctx, {
      executionId: "exec-3",
      runId: "run-3",
      status: "running",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
      autoArchive: true,
    });
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = 'run-1'");
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    planWorkspaceArchive(ctx, planInput(ctx, first));
    // Turn 2 ends while turn 3 is active: it becomes the owner; turn 1 is covered.
    ctx.sql.run("UPDATE executions SET status = 'succeeded' WHERE id = 'exec-2'");
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = 'run-2'");
    planWorkspaceArchive(ctx, planInput(ctx, second));
    expect(archiveRow(ctx, first).archive_state).toBe("skipped");
    expect(archiveRow(ctx, second)).toMatchObject({
      archive_state: "pending",
      archive_due_at: null,
    });

    // Turn 3 ends: it owns the single archive request.
    ctx.sql.run("UPDATE executions SET status = 'succeeded' WHERE id = 'exec-3'");
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = 'run-3'");
    const third = "exec-3";
    planWorkspaceArchive(ctx, planInput(ctx, third));
    processWorkspaceArchives(ctx, send);
    expect(calls).toEqual([{ daemonId: "daemon-1", workspaceId: "ws-shared", executionId: third }]);
  });

  it("postpones a pending archive when a new turn starts before it was sent", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const first = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
      autoArchive: true,
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    planWorkspaceArchive(ctx, planInput(ctx, first));
    // A new turn becomes active before the sweep sends the overdue request.
    seedExecution(ctx, {
      executionId: "exec-2",
      runId: "run-1",
      status: "running",
      agentSessionId: "session-1",
      workspaceId: "ws-shared",
    });
    processWorkspaceArchives(ctx, send);

    expect(calls).toHaveLength(0);
    expect(archiveRow(ctx, first)).toMatchObject({
      archive_state: "pending",
      archive_due_at: null,
    });
  });

  it("defers agent-reported completions until idle or the grace period", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      agentId: "agent-1",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    planWorkspaceArchive(ctx, planInput(ctx, executionId), { agentReported: true });
    expect(archiveRow(ctx, executionId).archive_due_at).toBe(
      ctx.now() + ARCHIVE_AGENT_FINISH_GRACE_MS,
    );
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);
    expect(nextArchiveTimerAt(ctx)).toBe(ctx.now() + ARCHIVE_AGENT_FINISH_GRACE_MS);

    expect(markArchiveDueOnIdle(ctx, "daemon-1", "agent-1")).toBe(true);
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);
  });

  it("backs off after three unanswered sends instead of failing, then grows and caps the delay", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);

    // The first attempts keep the old short cadence (immediate resend after
    // the in-flight RPC is lost).
    for (let attempt = 1; attempt < ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
        executionId,
        ARCHIVE_RPC_KIND,
      );
      processWorkspaceArchives(ctx, send);
      expect(calls).toHaveLength(attempt + 1);
      expect(archiveRow(ctx, executionId).archive_state).toBe("sent");
    }

    // The third unanswered send goes back to pending with the 5-minute
    // backoff, not failed.
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
      executionId,
      ARCHIVE_RPC_KIND,
    );
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS);
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "pending",
      archive_attempts: ARCHIVE_MAX_ATTEMPTS,
      archive_due_at: ctx.now() + ARCHIVE_BACKOFF_BASE_MS,
    });
    expect(ctx.fakes.logs.some((entry) => entry.event === "execution.archive_gave_up")).toBe(false);
    expect(nextArchiveTimerAt(ctx)).toBe(ctx.now() + ARCHIVE_BACKOFF_BASE_MS);

    // Non-connect sweeps respect the backoff.
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS);

    // Attempt 4: after the 5-minute backoff the delay doubles to 10 minutes.
    ctx.clock.advance(ARCHIVE_BACKOFF_BASE_MS - 1);
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(3);
    ctx.clock.advance(1);
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(4);
    expect(archiveRow(ctx, executionId).archive_state).toBe("sent");
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
      executionId,
      ARCHIVE_RPC_KIND,
    );
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(4);
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "pending",
      archive_attempts: 4,
      archive_due_at: ctx.now() + 2 * ARCHIVE_BACKOFF_BASE_MS,
    });
  });

  it("cap: the retry delay doubles to 60 minutes and stays finite for large attempt counts", () => {
    expect(archiveRetryDelayMs(0)).toBe(ARCHIVE_RETRY_DELAY_MS);
    expect(archiveRetryDelayMs(1)).toBe(ARCHIVE_RETRY_DELAY_MS);
    expect(archiveRetryDelayMs(2)).toBe(ARCHIVE_RETRY_DELAY_MS);
    expect(archiveRetryDelayMs(3)).toBe(ARCHIVE_BACKOFF_BASE_MS);
    expect(archiveRetryDelayMs(4)).toBe(10 * 60_000);
    expect(archiveRetryDelayMs(5)).toBe(20 * 60_000);
    expect(archiveRetryDelayMs(6)).toBe(40 * 60_000);
    expect(archiveRetryDelayMs(7)).toBe(ARCHIVE_BACKOFF_MAX_MS);
    expect(archiveRetryDelayMs(8)).toBe(ARCHIVE_BACKOFF_MAX_MS);
    expect(archiveRetryDelayMs(1_000_000)).toBe(ARCHIVE_BACKOFF_MAX_MS);
    expect(archiveRetryDelayMs(Number.MAX_SAFE_INTEGER)).toBe(ARCHIVE_BACKOFF_MAX_MS);
    expect(Number.isFinite(archiveRetryDelayMs(Number.POSITIVE_INFINITY))).toBe(true);
  });

  it("a send returning null after the attempt limit also backs off with the same delay", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    const offline: ArchiveSender = () => null;
    for (let attempt = 1; attempt <= ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
      processWorkspaceArchives(ctx, offline);
      if (attempt < ARCHIVE_MAX_ATTEMPTS) ctx.clock.advance(ARCHIVE_RETRY_DELAY_MS);
    }
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "pending",
      archive_attempts: ARCHIVE_MAX_ATTEMPTS,
      archive_due_at: ctx.now() + ARCHIVE_BACKOFF_BASE_MS,
    });
    expect(nextArchiveTimerAt(ctx)).toBe(ctx.now() + ARCHIVE_BACKOFF_BASE_MS);
  });

  it("a fresh session makes backed-off pending rows due immediately and sends exactly one RPC", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    processWorkspaceArchives(ctx, send);
    for (let attempt = 1; attempt <= ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
        executionId,
        ARCHIVE_RPC_KIND,
      );
      processWorkspaceArchives(ctx, send);
    }
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS);
    expect(archiveRow(ctx, executionId).archive_state).toBe("pending");

    // Still inside the backoff window: a normal sweep does not send, but the
    // fresh-session hook makes it due now and the next sweep sends once.
    ctx.clock.advance(60_000);
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS);
    prepareWorkspaceArchivesForConnect(ctx, "daemon-1");
    expect(archiveRow(ctx, executionId).archive_due_at).toBe(ctx.now());
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS + 1);
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "sent",
      archive_attempts: ARCHIVE_MAX_ATTEMPTS + 1,
    });

    // Re-sweeping / preparing again while the RPC is in flight never sends a
    // duplicate.
    prepareWorkspaceArchivesForConnect(ctx, "daemon-1");
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS + 1);
  });

  it("fresh-session reconnect does not rush an agent-reported grace period row", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(ctx, planInput(ctx, executionId), { agentReported: true });
    const graceDue = ctx.now() + ARCHIVE_AGENT_FINISH_GRACE_MS;
    prepareWorkspaceArchivesForConnect(ctx, "daemon-1");
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "pending",
      archive_due_at: graceDue,
      archive_attempts: 0,
    });
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);
    expect(nextArchiveTimerAt(ctx)).toBe(graceDue);

    ctx.clock.advance(ARCHIVE_AGENT_FINISH_GRACE_MS);
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);
  });

  it("resends a sent archive whose RPC was lost at/over the attempt limit on reconnect", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);
    // Simulate a request lost at the limit.
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
      executionId,
      ARCHIVE_RPC_KIND,
    );
    ctx.sql.run(
      "UPDATE executions SET archive_attempts = ? WHERE id = ?",
      ARCHIVE_MAX_ATTEMPTS,
      executionId,
    );

    // A non-connect sweep backs off...
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(1);
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "pending",
      archive_due_at: ctx.now() + ARCHIVE_BACKOFF_BASE_MS,
    });

    // ...but the reconnect path resends once whatever the attempt count.
    prepareWorkspaceArchivesForConnect(ctx, "daemon-1");
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(2);
    expect(archiveRow(ctx, executionId)).toMatchObject({
      archive_state: "sent",
      archive_attempts: ARCHIVE_MAX_ATTEMPTS + 1,
    });
  });

  it("gives up after 7 days, online and offline, and never sends an expired row", () => {
    const online = makeTestContext();
    seedRun(online, { runId: "run-1", status: "succeeded" });
    const onlineExec = seedExecution(online, {
      executionId: "exec-online",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
      updatedAt: online.now() - ARCHIVE_MAX_AGE_MS - 1,
    });
    const onlineSender = recordingSender(online);
    online.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(online, planInput(online, onlineExec));
    processWorkspaceArchives(online, onlineSender.send);
    expect(onlineSender.calls).toHaveLength(0);
    expect(archiveRow(online, onlineExec)).toMatchObject({
      archive_state: "failed",
      archive_due_at: null,
    });
    expect(online.fakes.logs.some((entry) => entry.event === "execution.archive_gave_up")).toBe(
      true,
    );

    // Offline owed row (due NULL, attempts > 0) also expires instead of
    // staying owed forever, and is never sent.
    const offline = makeTestContext();
    seedRun(offline, { runId: "run-1", status: "succeeded" });
    const offlineExec = seedExecution(offline, {
      executionId: "exec-offline",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
      updatedAt: offline.now() - ARCHIVE_MAX_AGE_MS - 1,
    });
    planWorkspaceArchive(offline, planInput(offline, offlineExec));
    offline.sql.run(
      "UPDATE executions SET archive_due_at = NULL, archive_attempts = 2 WHERE id = ?",
      offlineExec,
    );
    const offlineSender = recordingSender(offline);
    processWorkspaceArchives(offline, offlineSender.send);
    expect(offlineSender.calls).toHaveLength(0);
    expect(archiveRow(offline, offlineExec)).toMatchObject({
      archive_state: "failed",
      archive_due_at: null,
    });
    expect(offline.fakes.logs.some((entry) => entry.event === "execution.archive_gave_up")).toBe(
      true,
    );
  });

  it("uses the terminal timestamp even when a late update bumps executions.updated_at", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const terminalAt = ctx.now() - ARCHIVE_MAX_AGE_MS - 1;
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
      updatedAt: ctx.now(),
    });
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('step-exec-1', 'run-1', 0, 'fix', ?, 'succeeded', ?, ?)",
      executionId,
      terminalAt,
      terminalAt,
    );
    const { calls, send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);
    expect(archiveRow(ctx, executionId).archive_state).toBe("failed");
  });

  it("schedules backoff and expiry without leaving a due row that makes the alarm spin", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { calls, send } = recordingSender(ctx);
    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    // Offline: the due row becomes due NULL; the alarm is scheduled for the
    // 7-day expiry, never in the past.
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(0);
    expect(archiveRow(ctx, executionId).archive_due_at).toBeNull();
    const timer = nextArchiveTimerAt(ctx);
    expect(timer).toBe(ctx.now() + ARCHIVE_MAX_AGE_MS);
    expect(timer).not.toBeNull();
    expect(timer as number).toBeGreaterThan(ctx.now());

    // A continuation session still active also clears the due time.
    const activeCtx = makeTestContext();
    seedRun(activeCtx, { runId: "run-1", status: "succeeded" });
    const first = seedExecution(activeCtx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-shared",
      agentSessionId: "session-1",
    });
    activeCtx.fakes.sockets.setConnected("daemon-1", 1);
    const activeSender = recordingSender(activeCtx);
    planWorkspaceArchive(activeCtx, planInput(activeCtx, first));
    seedExecution(activeCtx, {
      executionId: "exec-2",
      runId: "run-1",
      status: "running",
      workspaceId: "ws-shared",
      agentSessionId: "session-1",
    });
    processWorkspaceArchives(activeCtx, activeSender.send);
    expect(activeSender.calls).toHaveLength(0);
    expect(archiveRow(activeCtx, first).archive_due_at).toBeNull();
    expect(nextArchiveTimerAt(activeCtx)).toBeGreaterThan(activeCtx.now());
  });

  it("holds for an offline daemon without burning an attempt, then retries with a delay on send failure", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const offline: ArchiveSender = () => null;
    planWorkspaceArchive(ctx, planInput(ctx, executionId));

    processWorkspaceArchives(ctx, offline);
    expect(archiveRow(ctx, executionId)).toEqual({
      archive_state: "pending",
      archive_due_at: null,
      archive_attempts: 0,
    });

    // Connected now, but the transport send race fails once: pending with a
    // delayed retry and one attempt recorded.
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    processWorkspaceArchives(ctx, offline);
    expect(archiveRow(ctx, executionId)).toEqual({
      archive_state: "pending",
      archive_due_at: ctx.now() + ARCHIVE_RETRY_DELAY_MS,
      archive_attempts: 1,
    });
    expect(nextArchiveTimerAt(ctx)).toBe(ctx.now() + ARCHIVE_RETRY_DELAY_MS);
  });

  it("warns and marks failed on daemon rejection without throwing", () => {
    const ctx = makeTestContext();
    seedRun(ctx, { runId: "run-1", status: "succeeded" });
    const executionId = seedExecution(ctx, {
      executionId: "exec-1",
      runId: "run-1",
      status: "succeeded",
      autoArchive: true,
      workspaceId: "ws-1",
    });
    const { send } = recordingSender(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    planWorkspaceArchive(ctx, planInput(ctx, executionId));
    processWorkspaceArchives(ctx, send);

    expect(() =>
      recordArchiveResponse(ctx, executionId, { ok: false, error: "rpc_error" }, "daemon-1"),
    ).not.toThrow();
    expect(archiveRow(ctx, executionId).archive_state).toBe("failed");
    expect(ctx.fakes.logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "execution.archive_failed",
        fields: expect.objectContaining({ executionId, error: "rpc_error" }),
      }),
    );
  });
});
