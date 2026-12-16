import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { reactToRunOutcome } from "../hub/replies";
import {
  SUPERSEDED_REASON,
  expireDueExecutions,
  expireRunDeadlines,
  failExecution,
  finishExecution,
  succeedExecution,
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
  } = {},
): string {
  const executionId = options.executionId ?? "exec-1";
  const stepRunId = options.stepId ?? "step-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'running', ?, ?)",
    stepRunId,
    runId,
    options.ordinal ?? 0,
    "fix",
    executionId,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
      "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'daemon-1', 'running', '{}', 'hash', ?, ?, ?)",
    executionId,
    runId,
    stepRunId,
    options.hardDeadlineAt ?? FUTURE,
    now,
    now,
  );
  return executionId;
}

function reactionState(ctx: TestContext, runId: string): {
  status: string;
  reaction_id: number | null;
  reaction_content: string | null;
} {
  const row = ctx.sql.one<{
    status: string;
    reaction_id: number | null;
    reaction_content: string | null;
  }>(
    "SELECT status, reaction_id, reaction_content FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (row === undefined) throw new Error(`run ${runId} missing`);
  return row;
}

function githubCalls(ctx: TestContext, method: string): unknown[][] {
  return ctx.fakes.github.calls
    .filter((call) => call.method === method)
    .map((call) => call.args);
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
    seedExecution(ctx, runId);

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
    const executionId = seedExecution(ctx, runId, { hardDeadlineAt: ctx.now() - 1 });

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
    expect(
      ctx.fakes.logs.some((entry) => entry.event === "notification_retry_scheduled"),
    ).toBe(true);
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
    expect(
      ctx.sql.one("SELECT status, error FROM executions WHERE id = ?", exec2),
    ).toEqual({ status: "cancelled", error: SUPERSEDED_REASON });
    expect(
      ctx.sql.one("SELECT status FROM step_runs WHERE id = 'step-2'"),
    ).toEqual({ status: "cancelled" });
    expect(ctx.sql.one("SELECT id FROM pending_notifications WHERE run_id = ?", run2)).toBeUndefined();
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
