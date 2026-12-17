import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { stopRun } from "./stop";
import { recordCancelResponse } from "./agent-cancel";
import { ARCHIVE_RPC_KIND } from "./archive";

const FUTURE = 4_102_444_800_000;

function seedRun(
  ctx: TestContext,
  options: { id?: string; status?: string; error?: string | null } = {},
): string {
  const id = options.id ?? "run-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, comment_kind, reaction_id, reaction_content, " +
      "inputs, prompt, context, error, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', ?, 'owner/repo', 42, 7, 99, 'comment', 900, 'eyes', " +
      "'{}', 'do it', '{}', ?, ?, ?, ?)",
    id,
    `receipt-${id}`,
    options.status ?? "running",
    options.error ?? null,
    FUTURE,
    now,
    now,
  );
  return id;
}

function seedStep(
  ctx: TestContext,
  options: {
    id?: string;
    runId?: string;
    executionId?: string;
    ordinal?: number;
    status?: string;
  } = {},
): void {
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'fix', ?, ?, ?, ?)",
    options.id ?? "step-1",
    options.runId ?? "run-1",
    options.ordinal ?? 0,
    options.executionId ?? "exec-1",
    options.status ?? "running",
    ctx.now(),
    ctx.now(),
  );
}

function seedExecution(
  ctx: TestContext,
  options: {
    id?: string;
    runId?: string;
    stepId?: string;
    status?: string;
    agentId?: string | null;
    sessionId?: string | null;
    workspaceId?: string | null;
    autoArchive?: boolean;
    idleDeadlineAt?: number | null;
  } = {},
): string {
  const id = options.id ?? "exec-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, " +
      "agent_session_id, launch_intent, completion_token_hash, idle_deadline_at, hard_deadline_at, " +
      "created_at, updated_at) VALUES (?, ?, ?, 'daemon-1', ?, ?, ?, ?, ?, 'hash', ?, ?, ?, ?)",
    id,
    options.runId ?? "run-1",
    options.stepId ?? `step-${id}`,
    options.status ?? "running",
    options.agentId === undefined ? "agent-1" : options.agentId,
    options.workspaceId === undefined ? "ws-1" : options.workspaceId,
    options.sessionId ?? null,
    JSON.stringify({ autoArchive: options.autoArchive === true }),
    options.idleDeadlineAt === undefined ? now + 60_000 : options.idleDeadlineAt,
    FUTURE,
    now,
    now,
  );
  return id;
}

function frameTypes(ctx: TestContext, daemonId = "daemon-1"): string[] {
  return ctx.fakes.sockets.framesFor(daemonId).map((frame) => {
    const parsed = JSON.parse(frame) as { message?: { type?: string } };
    return parsed.message?.type ?? "";
  });
}

describe("stopRun (manual panel stop, issue #25)", () => {
  it("is idempotent: missing, terminal, and double-click stop change nothing", async () => {
    const ctx = makeTestContext();
    expect(await stopRun(ctx, "missing", "panel")).toBe(false);

    seedRun(ctx, { id: "run-done", status: "succeeded", error: null });
    expect(await stopRun(ctx, "run-done", "panel")).toBe(false);
    expect(ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = 'run-done'")).toEqual({
      status: "succeeded",
      error: null,
    });
    expect(ctx.sql.all("SELECT id FROM audit_log WHERE action = 'run.stop'")).toEqual([]);

    seedRun(ctx);
    seedStep(ctx);
    seedExecution(ctx);
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    expect(await stopRun(ctx, "run-1", "panel")).toBe(true);
    expect(await stopRun(ctx, "run-1", "panel")).toBe(false);
    expect(ctx.sql.all("SELECT id FROM pending_notifications WHERE run_id = 'run-1'")).toHaveLength(
      2,
    );
  });

  it("cancels the run, live executions, all non-terminal steps, clears idle deadlines/wakeups, audits and posts the localized stop comment with -1", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedStep(ctx, { id: "step-1", executionId: "exec-1", ordinal: 0, status: "running" });
    seedStep(ctx, { id: "step-2", executionId: "exec-2", ordinal: 1, status: "pending" });
    seedExecution(ctx);
    ctx.sql.run(
      "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES ('run-1', ?, 'daemon-1')",
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at, revoking, attempts) " +
        "VALUES ('exec-1', 42, 'ciphertext', ?, 0, 0)",
      FUTURE,
    );
    ctx.fakes.sockets.setConnected("daemon-1", 1);

    expect(await stopRun(ctx, "run-1", "panel")).toBe(true);

    expect(ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = 'run-1'")).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(
      ctx.sql.one(
        "SELECT status, error, summary, idle_deadline_at, cancel_state FROM executions WHERE id = 'exec-1'",
      ),
    ).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
      summary: null,
      idle_deadline_at: null,
      cancel_state: "sent",
    });
    expect(
      ctx.sql.all<{ id: string; status: string }>(
        "SELECT id, status FROM step_runs ORDER BY ordinal",
      ),
    ).toEqual([
      { id: "step-1", status: "cancelled" },
      { id: "step-2", status: "cancelled" },
    ]);
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = 'run-1'")).toBeUndefined();
    expect(ctx.sql.one("SELECT revoking FROM token_leases WHERE execution_id = 'exec-1'")).toEqual({
      revoking: 1,
    });
    const auditDetail = ctx.sql.one<{ actor: string; target: string }>(
      "SELECT actor, target FROM audit_log WHERE action = 'run.stop' ORDER BY id DESC LIMIT 1",
    );
    expect(auditDetail).toEqual({ actor: "panel", target: "run-1" });

    const comments = ctx.fakes.github.calls
      .filter((call) => call.method === "createComment")
      .map((call) => String(call.args[3]));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("Run stopped manually in the panel.");
    expect(
      ctx.fakes.github.calls.filter(
        (call) => call.method === "addReaction" && call.args[3] === "-1",
      ),
    ).toHaveLength(1);
    expect(frameTypes(ctx)).toContain("cancel_agent_request");
    // The fake dispatcher's onConnected call lets the daemon take queued work.
    expect(
      ctx.fakes.dispatcher.calls.some(
        (call) => call.method === "onConnected" && call.args[0] === "daemon-1",
      ),
    ).toBe(true);
  });

  it("stops a `running` run between steps even with no live execution", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedStep(ctx, { id: "step-1", executionId: "exec-1", ordinal: 0, status: "succeeded" });
    seedStep(ctx, { id: "step-2", executionId: "exec-2", ordinal: 1, status: "pending" });
    seedExecution(ctx, {
      id: "exec-1",
      stepId: "step-1",
      status: "succeeded",
      agentId: "agent-1",
    });
    ctx.sql.run(
      "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES ('run-1', ?, 'daemon-1')",
      ctx.now(),
    );
    expect(await stopRun(ctx, "run-1", "panel")).toBe(true);
    expect(ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = 'run-1'")).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
    });
    expect(ctx.sql.one("SELECT status FROM step_runs WHERE id = 'step-2'")).toEqual({
      status: "cancelled",
    });
    // Terminal prior execution is untouched and no cancel is owed.
    expect(ctx.sql.one("SELECT status, cancel_state FROM executions WHERE id = 'exec-1'")).toEqual({
      status: "succeeded",
      cancel_state: null,
    });
    expect(frameTypes(ctx)).not.toContain("cancel_agent_request");
  });

  it("keeps a continued session's token lease while another turn is active, releases it when last", async () => {
    const ctx = makeTestContext();
    seedRun(ctx);
    seedStep(ctx, { status: "running", executionId: "exec-1" });
    seedExecution(ctx, { id: "exec-1", sessionId: "session-1", agentId: "agent-1" });
    ctx.sql.run(
      "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at, revoking, attempts) " +
        "VALUES ('exec-1', 42, 'ct', ?, 0, 0)",
      FUTURE,
    );
    // Another live execution on the same session keeps the lease.
    seedRun(ctx, { id: "run-2" });
    seedExecution(ctx, {
      id: "exec-2",
      runId: "run-2",
      status: "running",
      sessionId: "session-1",
      agentId: "agent-1",
    });
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    expect(await stopRun(ctx, "run-1", "panel")).toBe(true);
    expect(ctx.sql.one("SELECT revoking FROM token_leases WHERE execution_id = 'exec-1'")).toEqual({
      revoking: 0,
    });

    // Now stop the last active turn of the session: lease is released.
    expect(await stopRun(ctx, "run-2", "panel")).toBe(true);
    expect(ctx.sql.one("SELECT revoking FROM token_leases WHERE execution_id = 'exec-1'")).toEqual({
      revoking: 1,
    });
  });

  it("archives immediately when no cancel is owed, and blocks archive while a stop's cancel is pending", async () => {
    const ctx = makeTestContext();
    // No agent id and no create_agent RPC: nothing to cancel -> no cancel owed.
    seedRun(ctx, { id: "run-plain" });
    seedStep(ctx, { id: "step-a", runId: "run-plain", executionId: "exec-a", status: "running" });
    seedExecution(ctx, {
      id: "exec-a",
      runId: "run-plain",
      stepId: "step-a",
      agentId: null,
      workspaceId: "ws-a",
      autoArchive: true,
    });
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    expect(await stopRun(ctx, "run-plain", "panel")).toBe(true);
    expect(
      ctx.sql.one(
        "SELECT cancel_state, archive_state, archive_due_at FROM executions WHERE id = 'exec-a'",
      ),
    ).toEqual({ cancel_state: "skipped", archive_state: "sent", archive_due_at: null });
    expect(frameTypes(ctx)).toContain("archive_workspace_request");

    // With an agent cancel owed, the archive waits until the cancel is final.
    const ctx2 = makeTestContext();
    seedRun(ctx2, { id: "run-cancel" });
    seedStep(ctx2, { id: "step-b", runId: "run-cancel", executionId: "exec-b", status: "running" });
    seedExecution(ctx2, {
      id: "exec-b",
      runId: "run-cancel",
      stepId: "step-b",
      agentId: "agent-b",
      workspaceId: "ws-b",
      autoArchive: true,
    });
    ctx2.fakes.sockets.setConnected("daemon-1", 1);
    expect(await stopRun(ctx2, "run-cancel", "panel")).toBe(true);
    expect(
      ctx2.sql.one(
        "SELECT cancel_state, archive_state, archive_due_at FROM executions WHERE id = 'exec-b'",
      ),
    ).toEqual({ cancel_state: "sent", archive_state: "pending", archive_due_at: null });
    expect(frameTypes(ctx2)).toEqual(["cancel_agent_request"]);

    // Cancel rejected is also final: archive becomes due/sent.
    recordCancelResponse(ctx2, "exec-b", { ok: false, error: "rpc_error" }, "daemon-1");
    const { runWorkspaceArchives } = await import("../daemons/rpc");
    runWorkspaceArchives(ctx2);
    expect(frameTypes(ctx2)).toContain("archive_workspace_request");
    const archiveRpc = ctx2.sql.one<{ kind: string }>(
      "SELECT kind FROM pending_rpcs WHERE execution_id = 'exec-b' AND kind = ?",
      ARCHIVE_RPC_KIND,
    );
    expect(archiveRpc?.kind).toBe(ARCHIVE_RPC_KIND);
  });
});
