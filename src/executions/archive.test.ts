import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  ARCHIVE_AGENT_FINISH_GRACE_MS,
  ARCHIVE_MAX_ATTEMPTS,
  ARCHIVE_RETRY_DELAY_MS,
  ARCHIVE_RPC_KIND,
  markArchiveDueOnIdle,
  nextArchiveTimerAt,
  planWorkspaceArchive,
  processWorkspaceArchives,
  recordArchiveResponse,
  type ArchiveSender,
} from "./archive";

const FUTURE = 4_102_444_800_000;

function seedRun(
  ctx: TestContext,
  options: { runId?: string; status?: string } = {},
): string {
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
  } = {},
): string {
  const executionId = options.executionId ?? "exec-1";
  const runId = options.runId ?? "run-1";
  const now = ctx.now();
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
    now,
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
    expect(calls).toEqual([
      { daemonId: "daemon-1", workspaceId: "ws-1", executionId },
    ]);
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
    expect(calls).toEqual([
      { daemonId: "daemon-1", workspaceId: "ws-shared", executionId: first },
    ]);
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
    expect(calls).toEqual([
      { daemonId: "daemon-1", workspaceId: "ws-shared", executionId: third },
    ]);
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

  it("retries lost requests up to the attempt limit and logs a warning on rejection", () => {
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

    // The response is lost on reconnect (pending RPC marked lost): the next
    // sweep retries, but the attempt counter bounds it.
    for (let attempt = 1; attempt < ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
        executionId,
        ARCHIVE_RPC_KIND,
      );
      processWorkspaceArchives(ctx, send);
      expect(calls).toHaveLength(attempt + 1);
    }
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND kind = ?",
      executionId,
      ARCHIVE_RPC_KIND,
    );
    processWorkspaceArchives(ctx, send);
    expect(calls).toHaveLength(ARCHIVE_MAX_ATTEMPTS);
    expect(archiveRow(ctx, executionId).archive_state).toBe("failed");
    expect(ctx.fakes.logs.some((entry) => entry.event === "execution.archive_gave_up")).toBe(true);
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
      recordArchiveResponse(
        ctx,
        executionId,
        { ok: false, error: "rpc_error" },
        "daemon-1",
      ),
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
