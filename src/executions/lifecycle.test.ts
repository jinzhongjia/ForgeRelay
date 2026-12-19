import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { reactToRunOutcome } from "../hub/replies";
import { writeI18nPreferences } from "../i18n/preferences";
import { createLease, runLeaseRevocations } from "./leases";
import {
  ACTIVITY_WINDOW_MS,
  DEADLINE_EXTENSION_MS,
  SUPERSEDED_REASON,
  expireDueExecutions,
  expireRunDeadlines,
  failExecution,
  finishExecution,
  getExecution,
  handleAgentStream,
  handleAgentUpdate,
  recordExecutionActivity,
  succeedExecution,
  tryExtendExecutionDeadline,
} from "./lifecycle";

// Reaction lifecycle (upstream provider.ts ported, per-run here): the 👀
// stored at accept time is deleted at the run's terminal state and replaced
// with 👍 (succeeded) or 👎 (every non-success terminal outcome). These tests
// seed runs that already carry an 👀 reaction (id 900) on comment 99.

const FUTURE = 4_102_444_800_000; // far-future epoch ms (2100)

function seedRun(
  ctx: TestContext,
  options: {
    runId?: string;
    status?: string;
    deadlineAt?: number;
    reactionId?: number | null;
    reactionContent?: string | null;
    commentKind?: string | null;
  } = {},
): string {
  const runId = options.runId ?? "run-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
      "reaction_id, reaction_content, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', ?, 'owner/repo', 42, 7, 99, ?, '{}', 'do it', '{}', ?, ?, ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    options.status ?? "running",
    options.commentKind ?? "comment",
    options.reactionId === undefined ? 900 : options.reactionId,
    options.reactionContent === undefined ? "eyes" : options.reactionContent,
    options.deadlineAt ?? FUTURE,
    now,
    now,
  );
  return runId;
}

function seedExecution(
  ctx: TestContext,
  runId: string,
  options: {
    executionId?: string;
    stepId?: string;
    ordinal?: number;
    hardDeadlineAt?: number;
    status?: string;
    startupDeadlineAt?: number | null;
    idleDeadlineAt?: number | null;
    lastActivityAt?: number | null;
    createdAt?: number;
  } = {},
): string {
  const executionId = options.executionId ?? "exec-1";
  const stepRunId = options.stepId ?? "step-1";
  const now = ctx.now();
  const createdAt = options.createdAt ?? now;
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'running', ?, ?)",
    stepRunId,
    runId,
    options.ordinal ?? 0,
    "fix",
    executionId,
    createdAt,
    createdAt,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
      "completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, last_activity_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'daemon-1', ?, '{}', 'hash', ?, ?, ?, ?, ?, ?)",
    executionId,
    runId,
    stepRunId,
    options.status ?? "running",
    options.startupDeadlineAt ?? null,
    options.idleDeadlineAt ?? null,
    options.hardDeadlineAt ?? FUTURE,
    options.lastActivityAt ?? null,
    createdAt,
    createdAt,
  );
  return executionId;
}

function reactionState(
  ctx: TestContext,
  runId: string,
): {
  status: string;
  reaction_id: number | null;
  reaction_content: string | null;
} {
  const row = ctx.sql.one<{
    status: string;
    reaction_id: number | null;
    reaction_content: string | null;
  }>("SELECT status, reaction_id, reaction_content FROM trigger_runs WHERE id = ?", runId);
  if (row === undefined) throw new Error(`run ${runId} missing`);
  return row;
}

function githubCalls(ctx: TestContext, method: string): unknown[][] {
  return ctx.fakes.github.calls.filter((call) => call.method === method).map((call) => call.args);
}

function commentBodies(ctx: TestContext): string[] {
  return ctx.fakes.github.calls
    .filter((call) => call.method === "createComment")
    .map((call) => String(call.args[3]));
}

describe("reaction lifecycle on run terminal states", () => {
  it("success deletes the stored 👀 and adds 👍, storing the new reaction id", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);

    await succeedExecution(ctx, executionId, "All fixed");

    expect(reactionState(ctx, runId)).toEqual({
      status: "succeeded",
      reaction_id: 1000,
      reaction_content: "+1",
    });
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, 900],
    ]);
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "+1"],
    ]);
    // The completion comment is unchanged.
    expect(commentBodies(ctx)).toHaveLength(1);
    expect(commentBodies(ctx)[0]).toContain("All fixed");
  });

  it("failure deletes the stored 👀 and adds 👎", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);

    await failExecution(ctx, executionId, "boom");

    expect(reactionState(ctx, runId)).toEqual({
      status: "failed",
      reaction_id: 1000,
      reaction_content: "-1",
    });
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, 900],
    ]);
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "-1"],
    ]);
    expect(commentBodies(ctx)).toHaveLength(1);
    expect(commentBodies(ctx)[0]).toContain("Execution failed");
  });

  it("localizes Hub-authored terminal wrappers while preserving agent-authored summaries", async () => {
    const ctx = makeTestContext();
    writeI18nPreferences(ctx.sql, { panelPreference: "system", githubLocale: "zh-CN" });
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);

    await failExecution(ctx, executionId, "boom", "无法复现");

    const body = commentBodies(ctx)[0] ?? "";
    expect(body).toContain("执行失败：无法复现");
    expect(body).toContain("🤖 ForgeRelay · ❌ 执行失败");
  });

  it("localizes fallback completion text and machine timeout reasons", async () => {
    const ctx = makeTestContext();
    writeI18nPreferences(ctx.sql, { panelPreference: "system", githubLocale: "zh-CN" });
    const successRun = seedRun(ctx, { runId: "run-success" });
    const successExecution = seedExecution(ctx, successRun, {
      executionId: "exec-success",
      stepId: "step-success",
    });
    await succeedExecution(ctx, successExecution, null);
    expect(commentBodies(ctx)[0]?.startsWith("已完成。")).toBe(true);

    seedRun(ctx, { runId: "run-timeout", deadlineAt: ctx.now() - 1 });
    await expireRunDeadlines(ctx);
    const timeoutBody = commentBodies(ctx).at(-1) ?? "";
    expect(timeoutBody).toContain("执行失败：运行超时");
  });

  it("is idempotent when terminal handling repeats", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);

    await succeedExecution(ctx, executionId, "done");
    // Every repeated terminal entry point must be a no-op for reactions.
    await succeedExecution(ctx, executionId, "done again");
    await failExecution(ctx, executionId, "late failure");
    await reactToRunOutcome(ctx, runId, "+1");
    await reactToRunOutcome(ctx, runId, "-1");

    expect(reactionState(ctx, runId).reaction_content).toBe("+1");
    expect(githubCalls(ctx, "deleteReaction")).toHaveLength(1);
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "+1"],
    ]);
  });

  it("does not react 👍 while a later step is still pending (per-run deviation)", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const first = seedExecution(ctx, runId, { executionId: "exec-1", stepId: "step-1" });
    const second = seedExecution(ctx, runId, {
      executionId: "exec-2",
      stepId: "step-2",
      ordinal: 1,
    });
    // The second step is pending dispatch, not running yet.
    ctx.sql.run("UPDATE step_runs SET status = 'pending' WHERE id = 'step-2'");

    await succeedExecution(ctx, first, "step one done");

    // Run is still running: 👀 stays, no terminal reaction, no comment.
    expect(reactionState(ctx, runId)).toEqual({
      status: "running",
      reaction_id: 900,
      reaction_content: "eyes",
    });
    expect(githubCalls(ctx, "deleteReaction")).toEqual([]);
    expect(githubCalls(ctx, "addReaction")).toEqual([]);
    expect(commentBodies(ctx)).toEqual([]);

    await succeedExecution(ctx, second, "step two done");

    expect(reactionState(ctx, runId).reaction_content).toBe("+1");
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "+1"],
    ]);
  });

  it("run-deadline timeout deletes 👀 and adds 👎 exactly once", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { deadlineAt: ctx.now() - 1 });
    // Issue #29: the live execution is INACTIVE (last activity outside
    // the 30 min window), so the run deadline still times it out.
    seedExecution(ctx, runId, { lastActivityAt: ctx.now() - ACTIVITY_WINDOW_MS - 1 });

    await expireRunDeadlines(ctx);
    await expireRunDeadlines(ctx);

    expect(reactionState(ctx, runId)).toEqual({
      status: "timed_out",
      reaction_id: 1000,
      reaction_content: "-1",
    });
    const execution = ctx.sql.one<{ status: string; error: string | null }>(
      "SELECT status, error FROM executions WHERE id = 'exec-1'",
    );
    expect(execution).toEqual({ status: "failed", error: "run_timeout" });
    expect(githubCalls(ctx, "deleteReaction")).toHaveLength(1);
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "-1"],
    ]);
    // Failure comment still posted exactly once.
    expect(commentBodies(ctx)).toHaveLength(1);
  });

  it("execution hard-deadline timeout deletes 👀 and adds 👎", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    // Issue #29: inactive execution (activity outside the window) still
    // fails at the hard deadline; a live socket keeps step_hard_timeout.
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: ctx.now() - 1,
      lastActivityAt: ctx.now() - ACTIVITY_WINDOW_MS - 1,
    });

    await expireDueExecutions(ctx);

    expect(reactionState(ctx, runId)).toEqual({
      status: "failed",
      reaction_id: 1000,
      reaction_content: "-1",
    });
    const execution = ctx.sql.one<{ error: string | null }>(
      "SELECT error FROM executions WHERE id = ?",
      executionId,
    );
    expect(execution?.error).toBe("step_hard_timeout");
  });

  it("reaction API errors never change the run outcome and stay retryable", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    ctx.fakes.github.deleteReaction = async () => {
      throw new Error("delete boom");
    };
    ctx.fakes.github.addReaction = async () => {
      throw new Error("add boom");
    };

    await succeedExecution(ctx, executionId, "still succeeded");

    // Unlike the pre-#21 claim-first behaviour, +1 is not recorded before the
    // GitHub API succeeds; the accepted-run 👀 remains while retry is pending.
    expect(reactionState(ctx, runId)).toEqual({
      status: "succeeded",
      reaction_id: 900,
      reaction_content: "eyes",
    });
    expect(
      ctx.sql.one<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM pending_notifications WHERE run_id = ? AND type = 'terminal_reaction'",
        runId,
      ),
    ).toEqual({ status: "pending", attempts: 1 });
    const execution = ctx.sql.one<{ status: string }>(
      "SELECT status FROM executions WHERE id = ?",
      executionId,
    );
    expect(execution?.status).toBe("succeeded");
    // Completion comment unaffected by the reaction failure.
    expect(commentBodies(ctx)).toHaveLength(1);
    expect(commentBodies(ctx)[0]).toContain("still succeeded");
    expect(ctx.fakes.logs.some((entry) => entry.event === "notification_retry_scheduled")).toBe(
      true,
    );
  });

  it("finish_execution supersedes other live turns in the same session without failure comments or 👎", async () => {
    const ctx = makeTestContext();
    const run1 = seedRun(ctx, { runId: "run-1", reactionId: 900 });
    const exec1 = seedExecution(ctx, run1, { executionId: "exec-1", stepId: "step-1" });
    const run2 = seedRun(ctx, { runId: "run-2", reactionId: 901 });
    const exec2 = seedExecution(ctx, run2, { executionId: "exec-2", stepId: "step-2" });
    ctx.sql.run(
      "UPDATE executions SET agent_session_id = 'session-1', agent_id = 'agent-1' WHERE id IN ('exec-1', 'exec-2')",
    );

    await finishExecution(ctx, exec1, "succeeded", "first done");

    expect(reactionState(ctx, run1)).toEqual({
      status: "succeeded",
      reaction_id: 1000,
      reaction_content: "+1",
    });
    // The superseded sibling is cancelled, not failed, and its 👀 is
    // removed without adding 👎 or posting a failure comment.
    expect(reactionState(ctx, run2)).toEqual({
      status: "cancelled",
      reaction_id: null,
      reaction_content: null,
    });
    expect(ctx.sql.one("SELECT status, error FROM executions WHERE id = ?", exec2)).toEqual({
      status: "cancelled",
      error: SUPERSEDED_REASON,
    });
    expect(ctx.sql.one("SELECT status FROM step_runs WHERE id = 'step-2'")).toEqual({
      status: "cancelled",
    });
    expect(
      ctx.sql.one("SELECT id FROM pending_notifications WHERE run_id = ?", run2),
    ).toBeUndefined();
    expect(commentBodies(ctx)).toHaveLength(1);
    expect(commentBodies(ctx)[0]).toContain("first done");
    expect(githubCalls(ctx, "deleteReaction")).toEqual(
      expect.arrayContaining([
        [42, "owner/repo", { kind: "comment", id: 99 }, 900],
        [42, "owner/repo", { kind: "comment", id: 99 }, 901],
      ]),
    );
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "+1"],
    ]);
  });

  it("a run without a stored 👀 still gets the terminal reaction (no delete)", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { reactionId: null, reactionContent: null });
    const executionId = seedExecution(ctx, runId);

    await failExecution(ctx, executionId, "boom");

    expect(githubCalls(ctx, "deleteReaction")).toEqual([]);
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "-1"],
    ]);
    expect(reactionState(ctx, runId).reaction_content).toBe("-1");
  });
});

// --- Issue #29: automatic deadline extension while the agent is active ---

function execState(
  ctx: TestContext,
  executionId: string,
): {
  status: string;
  error: string | null;
  hard_deadline_at: number;
  last_activity_at: number | null;
} {
  const found = ctx.sql.one<{
    status: string;
    error: string | null;
    hard_deadline_at: number;
    last_activity_at: number | null;
  }>(
    "SELECT status, error, hard_deadline_at, last_activity_at FROM executions WHERE id = ?",
    executionId,
  );
  if (found === undefined) throw new Error(`execution ${executionId} missing`);
  return found;
}

function runDeadlineAt(ctx: TestContext, runId: string): number {
  const row = ctx.sql.one<{ deadline_at: number }>(
    "SELECT deadline_at FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (row === undefined) throw new Error(`run ${runId} missing`);
  return row.deadline_at;
}

describe("issue #29 automatic deadline extension", () => {
  it("active execution is extended repeatedly, far beyond the original run deadline", async () => {
    const ctx = makeTestContext();
    const t0 = ctx.now();
    const runId = seedRun(ctx, { deadlineAt: t0 + 60_000 });
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: t0 + 10_000,
      lastActivityAt: t0,
    });

    ctx.clock.advance(11_000);
    await expireDueExecutions(ctx);
    expect(execState(ctx, executionId).status).toBe("running");
    expect(execState(ctx, executionId).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);
    expect(runDeadlineAt(ctx, runId)).toBeGreaterThanOrEqual(ctx.now() + DEADLINE_EXTENSION_MS);
    const extendedLogs = ctx.fakes.logs.filter((l) => l.event === "execution.deadline_extended");
    expect(extendedLogs).toHaveLength(1);
    expect(extendedLogs[0]?.fields).toMatchObject({
      executionId,
      runId,
      previousHardDeadlineAt: t0 + 10_000,
      newHardDeadlineAt: ctx.now() + DEADLINE_EXTENSION_MS,
    });

    // Repeated cycles, each with fresh activity, keep extending with no cap.
    for (let i = 0; i < 3; i += 1) {
      ctx.clock.advance(DEADLINE_EXTENSION_MS + 1_000);
      ctx.sql.run(
        "UPDATE executions SET last_activity_at = ? WHERE id = ?",
        ctx.now(),
        executionId,
      );
      await expireDueExecutions(ctx);
      expect(execState(ctx, executionId).status).toBe("running");
      expect(execState(ctx, executionId).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);
    }
    expect(execState(ctx, executionId).hard_deadline_at).toBeGreaterThan(t0 + 60_000);
    expect(runDeadlineAt(ctx, runId)).toBeGreaterThanOrEqual(
      execState(ctx, executionId).hard_deadline_at,
    );
    expect(reactionState(ctx, runId).status).toBe("running");
  });

  it("boundary: activity exactly at the window still extends", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: ctx.now() - 1,
      lastActivityAt: ctx.now() - ACTIVITY_WINDOW_MS,
    });
    await expireDueExecutions(ctx);
    expect(execState(ctx, executionId).status).toBe("running");
    expect(execState(ctx, executionId).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);
  });

  it("idle armed in the future at the hard deadline: extended, then idle_timeout later", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: ctx.now() - 1,
      idleDeadlineAt: ctx.now() + 5 * 60_000,
      lastActivityAt: ctx.now() - 60 * 60_000,
    });
    await expireDueExecutions(ctx);
    // Extended (not hard-failed): the idle timer decides.
    expect(execState(ctx, executionId).status).toBe("running");
    expect(execState(ctx, executionId).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);

    ctx.clock.advance(5 * 60_000 + 1);
    await expireDueExecutions(ctx);
    expect(execState(ctx, executionId).status).toBe("failed");
    expect(execState(ctx, executionId).error).toBe("step_idle_timeout");
  });

  it("startup timeout is unchanged (wins over extension even when active)", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const hard = ctx.now() + 60_000;
    const executionId = seedExecution(ctx, runId, {
      status: "spawning",
      startupDeadlineAt: ctx.now() - 1,
      hardDeadlineAt: hard,
      lastActivityAt: ctx.now(),
    });
    await expireDueExecutions(ctx);
    expect(execState(ctx, executionId).status).toBe("failed");
    expect(execState(ctx, executionId).error).toBe("startup_timeout");
    expect(execState(ctx, executionId).hard_deadline_at).toBe(hard);
  });

  it("run deadline with an active execution does not time out (either sweep order)", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { deadlineAt: ctx.now() - 1 });
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: ctx.now() - 1,
      lastActivityAt: ctx.now() - 60_000,
    });
    // expireRunDeadlines ALONE (no prior expireDueExecutions) must extend
    // first via the shared predicate instead of timing the run out.
    await expireRunDeadlines(ctx);
    expect(reactionState(ctx, runId).status).toBe("running");
    expect(execState(ctx, executionId).status).toBe("running");
    expect(execState(ctx, executionId).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);
    expect(runDeadlineAt(ctx, runId)).toBeGreaterThanOrEqual(ctx.now() + DEADLINE_EXTENSION_MS);

    // Repeated alarms must not extend twice.
    await expireDueExecutions(ctx);
    await expireRunDeadlines(ctx);
    expect(execState(ctx, executionId).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);
    expect(ctx.fakes.logs.filter((l) => l.event === "execution.deadline_extended")).toHaveLength(1);
    expect(reactionState(ctx, runId).status).toBe("running");
  });

  it("inactive > 30 min fails with step_hard_timeout at the hard deadline", async () => {
    const ctx = makeTestContext();
    ctx.fakes.sockets.setConnected("daemon-1", 1);
    const runId = seedRun(ctx);
    const hard = ctx.now() - 1;
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: hard,
      lastActivityAt: ctx.now() - ACTIVITY_WINDOW_MS - 1,
    });
    await expireDueExecutions(ctx);
    const after = execState(ctx, executionId);
    expect(after.status).toBe("failed");
    expect(after.error).toBe("step_hard_timeout");
    // Not extended: the deadline stays where it was.
    expect(after.hard_deadline_at).toBe(hard);
    expect(ctx.fakes.logs.filter((l) => l.event === "execution.deadline_extended")).toEqual([]);
  });

  it("hard timeout reports device_offline without a live socket and step_hard_timeout with one, localized, and releases leases", async () => {
    const cases = [
      {
        locale: "en" as const,
        online: false,
        code: "device_offline",
        text: "device went offline before the task finished",
      },
      {
        locale: "zh-CN" as const,
        online: false,
        code: "device_offline",
        text: "设备离线，任务未完成",
      },
      {
        locale: "en" as const,
        online: true,
        code: "step_hard_timeout",
        text: "step timed out: the agent stopped responding (the device may be offline or asleep)",
      },
      {
        locale: "zh-CN" as const,
        online: true,
        code: "step_hard_timeout",
        text: "步骤超时：agent 没有响应（设备可能离线或休眠）",
      },
    ];
    for (const entry of cases) {
      const ctx = makeTestContext();
      writeI18nPreferences(ctx.sql, { panelPreference: "system", githubLocale: entry.locale });
      if (entry.online) ctx.fakes.sockets.setConnected("daemon-1", 1);
      const runId = seedRun(ctx);
      const executionId = seedExecution(ctx, runId, {
        hardDeadlineAt: ctx.now() - 1,
        lastActivityAt: ctx.now() - ACTIVITY_WINDOW_MS - 1,
      });
      await createLease(ctx, executionId, 42, "lease-token", ctx.now() + 3_600_000);

      await expireDueExecutions(ctx);

      expect(execState(ctx, executionId)).toMatchObject({ status: "failed", error: entry.code });
      expect(commentBodies(ctx)[0] ?? "").toContain(entry.text);
      expect(
        ctx.sql.one<{ revoking: number }>(
          "SELECT revoking FROM token_leases WHERE execution_id = ?",
          executionId,
        ),
      ).toEqual({ revoking: 1 });
      await runLeaseRevocations(ctx);
      expect(
        ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = ?", executionId),
      ).toBeUndefined();
      expect(githubCalls(ctx, "revokeToken")).toEqual([["lease-token"]]);
    }
  });

  it("run deadline with no live execution still times out", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { deadlineAt: ctx.now() - 1 });
    await expireRunDeadlines(ctx);
    expect(reactionState(ctx, runId)).toEqual({
      status: "timed_out",
      reaction_id: 1000,
      reaction_content: "-1",
    });
  });

  it("run deadline with only an inactive execution still times out", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { deadlineAt: ctx.now() - 1 });
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: ctx.now() + 3_600_000,
      lastActivityAt: ctx.now() - ACTIVITY_WINDOW_MS - 1,
    });
    await expireRunDeadlines(ctx);
    expect(reactionState(ctx, runId).status).toBe("timed_out");
    expect(execState(ctx, executionId)).toMatchObject({ status: "failed", error: "run_timeout" });
    expect(ctx.fakes.logs.filter((l) => l.event === "execution.deadline_extended")).toEqual([]);
  });

  it("NULL last_activity_at falls back to created_at as the baseline", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const recent = seedExecution(ctx, runId, {
      executionId: "exec-recent",
      stepId: "step-recent",
      hardDeadlineAt: ctx.now() - 1,
      lastActivityAt: null,
      createdAt: ctx.now(),
    });
    await expireDueExecutions(ctx);
    expect(execState(ctx, recent).status).toBe("running");
    expect(execState(ctx, recent).hard_deadline_at).toBe(ctx.now() + DEADLINE_EXTENSION_MS);

    const run2 = seedRun(ctx, { runId: "run-null-old" });
    const old = seedExecution(ctx, run2, {
      executionId: "exec-old",
      stepId: "step-old",
      hardDeadlineAt: ctx.now() - 1,
      lastActivityAt: null,
      createdAt: ctx.now() - ACTIVITY_WINDOW_MS - 1,
    });
    await expireDueExecutions(ctx);
    const after = execState(ctx, old);
    expect(after.status).toBe("failed");
    expect(after.error).toBe("device_offline");
  });

  it("activity throttle: many events write at most once per minute", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId, { lastActivityAt: null });
    const t0 = ctx.now();
    for (let i = 0; i < 10; i += 1) recordExecutionActivity(ctx, executionId);
    expect(execState(ctx, executionId).last_activity_at).toBe(t0);
    ctx.clock.advance(30_000);
    recordExecutionActivity(ctx, executionId);
    expect(execState(ctx, executionId).last_activity_at).toBe(t0);
    ctx.clock.advance(30_000);
    recordExecutionActivity(ctx, executionId);
    expect(execState(ctx, executionId).last_activity_at).toBe(t0 + 60_000);
    ctx.clock.advance(59_000);
    recordExecutionActivity(ctx, executionId);
    expect(execState(ctx, executionId).last_activity_at).toBe(t0 + 60_000);
  });

  it("idle updates are not activity; running updates and stream events are", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId, { status: "spawning", lastActivityAt: null });
    const t0 = ctx.now();

    await handleAgentUpdate(ctx, executionId, { id: "agent-1", status: "idle" });
    expect(execState(ctx, executionId).last_activity_at).toBeNull();

    await handleAgentUpdate(ctx, executionId, { id: "agent-1", status: "running" });
    expect(execState(ctx, executionId).last_activity_at).toBe(t0);

    ctx.clock.advance(61_000);
    await handleAgentStream(ctx, executionId, "agent-1", { type: "timeline" });
    expect(execState(ctx, executionId).last_activity_at).toBe(t0 + 61_000);
    expect(getExecution(ctx, executionId)?.status).toBe("running");
  });

  it("terminal race: finish wins — extension never revives a terminal execution", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const hard = ctx.now() - 1;
    const executionId = seedExecution(ctx, runId, {
      hardDeadlineAt: hard,
      lastActivityAt: ctx.now(),
    });
    await succeedExecution(ctx, executionId, "done first");

    expect(tryExtendExecutionDeadline(ctx, executionId)).toBe(false);
    await expireDueExecutions(ctx);
    ctx.clock.advance(61_000);
    recordExecutionActivity(ctx, executionId);
    const after = execState(ctx, executionId);
    expect(after.status).toBe("succeeded");
    expect(after.hard_deadline_at).toBe(hard);
    expect(after.last_activity_at).toBe(ctx.now() - 61_000);

    // Cancelled (e.g. superseded) is terminal too: never extended/stamped.
    const run2 = seedRun(ctx, { runId: "run-2" });
    const cancelledId = seedExecution(ctx, run2, {
      executionId: "exec-2",
      stepId: "step-2",
      status: "cancelled",
      hardDeadlineAt: hard,
      lastActivityAt: ctx.now(),
    });
    expect(tryExtendExecutionDeadline(ctx, cancelledId)).toBe(false);
    await expireDueExecutions(ctx);
    ctx.clock.advance(61_000);
    recordExecutionActivity(ctx, cancelledId);
    expect(execState(ctx, cancelledId)).toMatchObject({
      status: "cancelled",
      hard_deadline_at: hard,
    });
    expect(execState(ctx, cancelledId).last_activity_at).toBe(ctx.now() - 61_000);
  });
});

describe("closed or failed agent state", () => {
  const CREATE_RPC =
    "INSERT INTO pending_rpcs (request_id, daemon_id, generation, kind, execution_id, payload, status, deadline_at, created_at) " +
    "VALUES ('r-1', 'daemon-1', 1, 'create_agent', ?, '{}', 'answered', 0, 0)";

  it.each(["closed", "error"])(
    "%s before the prompt of a continued execution belongs to the earlier turn",
    async (status) => {
      const ctx = makeTestContext();
      const executionId = seedExecution(ctx, seedRun(ctx), { status: "spawning" });
      await handleAgentUpdate(ctx, executionId, { id: "agent-1", status });
      expect(getExecution(ctx, executionId)?.status).toBe("spawning");

      // Once the prompt was sent the agent holds this turn.
      ctx.sql.run(
        "UPDATE executions SET launch_intent = ? WHERE id = ?",
        '{"_promptSent":true}',
        executionId,
      );
      await handleAgentUpdate(ctx, executionId, { id: "agent-1", status });
      expect(getExecution(ctx, executionId)).toMatchObject({
        status: "failed",
        error: "agent_interrupted",
      });
    },
  );

  it("fails an execution whose own newly created agent closes before the prompt", async () => {
    const ctx = makeTestContext();
    const executionId = seedExecution(ctx, seedRun(ctx), { status: "spawning" });
    ctx.sql.run(CREATE_RPC, executionId);
    await handleAgentUpdate(ctx, executionId, { id: "agent-1", status: "closed" });
    expect(getExecution(ctx, executionId)).toMatchObject({
      status: "failed",
      error: "agent_interrupted",
    });
  });
});
