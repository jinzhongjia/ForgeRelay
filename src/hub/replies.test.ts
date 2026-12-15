import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { GitHubApiError } from "../github/app-auth";
import {
  MAX_REACTION_ATTEMPTS,
  acknowledge,
  nextReactionRetryAt,
  reactToRunOutcome,
  retryDueReactions,
} from "./replies";

function seedRun(
  ctx: TestContext,
  options: {
    runId?: string;
    commentId?: number | null;
    commentKind?: string | null;
    itemNumber?: number | null;
  } = {},
): string {
  const runId = options.runId ?? "run-1";
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
      "deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', 'accepted', 'owner/repo', 42, ?, ?, ?, '{}', 'p', '{}', ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    options.itemNumber === undefined ? 7 : options.itemNumber,
    options.commentId === undefined ? 99 : options.commentId,
    options.commentKind === undefined ? "comment" : options.commentKind,
    now + 3_600_000,
    now,
    now,
  );
  return runId;
}

function reactionState(ctx: TestContext, runId: string): {
  reaction_id: number | null;
  reaction_content: string | null;
} {
  const row = ctx.sql.one<{
    reaction_id: number | null;
    reaction_content: string | null;
  }>("SELECT reaction_id, reaction_content FROM trigger_runs WHERE id = ?", runId);
  if (row === undefined) throw new Error(`run ${runId} missing`);
  return row;
}

describe("acknowledge (eyes) reaction persistence", () => {
  it("stores the 👀 reaction id and content on the run row", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);

    const id = await acknowledge(
      ctx,
      { installationId: 42, repo: "owner/repo", issueNumber: 7, commentId: 99 },
      runId,
    );

    expect(id).toBe(1000);
    expect(reactionState(ctx, runId)).toEqual({
      reaction_id: 1000,
      reaction_content: "eyes",
    });
    expect(
      ctx.fakes.github.calls.filter((call) => call.method === "addReaction"),
    ).toEqual([
      {
        method: "addReaction",
        args: [42, "owner/repo", { kind: "comment", id: 99 }, "eyes"],
      },
    ]);
  });

  it("uses the review-comment endpoint for review comments", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { commentId: 77, commentKind: "review_comment" });

    await acknowledge(
      ctx,
      {
        installationId: 42,
        repo: "owner/repo",
        issueNumber: 7,
        commentId: 77,
        commentKind: "review_comment",
      },
      runId,
    );

    expect(ctx.fakes.github.calls).toEqual([
      {
        method: "addReaction",
        args: [42, "owner/repo", { kind: "review_comment", id: 77 }, "eyes"],
      },
    ]);
  });

  it("reaction failures are swallowed and leave the run row untouched", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    ctx.fakes.github.addReaction = async () => {
      throw new Error("github down");
    };

    await expect(
      acknowledge(
        ctx,
        { installationId: 42, repo: "owner/repo", issueNumber: 7, commentId: 99 },
        runId,
      ),
    ).resolves.toBeNull();

    expect(reactionState(ctx, runId)).toEqual({
      reaction_id: null,
      reaction_content: null,
    });
    expect(ctx.fakes.logs.some((entry) => entry.event === "reply_reaction_failed")).toBe(
      true,
    );
  });
});

describe("reactToRunOutcome", () => {
  it("deletes the stored 👀 on the review-comment endpoint and adds the outcome", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { commentId: 77, commentKind: "review_comment" });
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = 900, reaction_content = 'eyes' WHERE id = ?",
      runId,
    );

    await reactToRunOutcome(ctx, runId, "-1");

    expect(ctx.fakes.github.calls).toEqual([
      {
        method: "deleteReaction",
        args: [42, "owner/repo", { kind: "review_comment", id: 77 }, 900],
      },
      {
        method: "addReaction",
        args: [42, "owner/repo", { kind: "review_comment", id: 77 }, "-1"],
      },
    ]);
    expect(reactionState(ctx, runId)).toEqual({
      reaction_id: 1000,
      reaction_content: "-1",
    });
  });

  it("falls back to the issue reaction when the run has no comment", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { commentId: null, commentKind: null });
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = 900, reaction_content = 'eyes' WHERE id = ?",
      runId,
    );

    await reactToRunOutcome(ctx, runId, "+1");

    expect(ctx.fakes.github.calls).toEqual([
      {
        method: "deleteReaction",
        args: [42, "owner/repo", { kind: "issue", number: 7 }, 900],
      },
      {
        method: "addReaction",
        args: [42, "owner/repo", { kind: "issue", number: 7 }, "+1"],
      },
    ]);
  });

  it("is a no-op for missing runs and runs without any reaction target", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { commentId: null, commentKind: null, itemNumber: null });

    await reactToRunOutcome(ctx, "missing-run", "+1");
    await reactToRunOutcome(ctx, runId, "-1");

    expect(ctx.fakes.github.calls).toEqual([]);
  });
});

describe("terminal reaction retry (429 / transient errors)", () => {
  function retryState(ctx: TestContext, runId: string): {
    reaction_id: number | null;
    reaction_content: string | null;
    reaction_attempts: number;
    reaction_retry_at: number | null;
  } {
    const row = ctx.sql.one<{
      reaction_id: number | null;
      reaction_content: string | null;
      reaction_attempts: number;
      reaction_retry_at: number | null;
    }>(
      "SELECT reaction_id, reaction_content, reaction_attempts, reaction_retry_at FROM trigger_runs WHERE id = ?",
      runId,
    );
    if (row === undefined) throw new Error("missing run");
    return row;
  }

  function seedEyes(ctx: TestContext): string {
    const runId = seedRun(ctx);
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = 900, reaction_content = 'eyes' WHERE id = ?",
      runId,
    );
    return runId;
  }

  it("honours Retry-After on 429, retries once due, and never duplicates", async () => {
    const ctx = makeTestContext();
    const runId = seedEyes(ctx);
    const realAdd = ctx.github.addReaction.bind(ctx.github);
    let failures = 1;
    ctx.github.addReaction = async (...args) => {
      if (failures > 0) {
        failures -= 1;
        throw new GitHubApiError(429, "rate limited", { retryAfter: "120" });
      }
      return realAdd(...args);
    };

    await reactToRunOutcome(ctx, runId, "+1");
    const start = ctx.now();
    expect(retryState(ctx, runId)).toEqual({
      reaction_id: null,
      reaction_content: "+1",
      reaction_attempts: 1,
      reaction_retry_at: start + 120_000,
    });
    expect(nextReactionRetryAt(ctx)).toBe(start + 120_000);

    // Not yet due: nothing happens; a repeated terminal path is a no-op.
    await retryDueReactions(ctx);
    await reactToRunOutcome(ctx, runId, "+1");
    await reactToRunOutcome(ctx, runId, "-1");
    expect(ctx.fakes.github.calls.map((c) => c.method)).toEqual(["deleteReaction"]);

    ctx.clock.advance(120_000);
    await retryDueReactions(ctx);
    expect(ctx.fakes.github.calls.map((c) => c.method)).toEqual([
      "deleteReaction",
      "addReaction",
    ]);
    expect(retryState(ctx, runId)).toEqual({
      reaction_id: 1000,
      reaction_content: "+1",
      reaction_attempts: 2,
      reaction_retry_at: null,
    });
    expect(nextReactionRetryAt(ctx)).toBeNull();

    ctx.clock.advance(3_600_000);
    await retryDueReactions(ctx);
    await reactToRunOutcome(ctx, runId, "+1");
    expect(ctx.fakes.github.calls).toHaveLength(2);
  });

  it("gives up after MAX_REACTION_ATTEMPTS transient failures and logs it", async () => {
    const ctx = makeTestContext();
    const runId = seedEyes(ctx);
    let adds = 0;
    ctx.github.addReaction = async () => {
      adds += 1;
      throw new GitHubApiError(503, "unavailable");
    };

    await reactToRunOutcome(ctx, runId, "-1");
    for (let i = 0; i < 10; i += 1) {
      ctx.clock.advance(3_600_000);
      await retryDueReactions(ctx);
    }

    expect(adds).toBe(MAX_REACTION_ATTEMPTS);
    expect(retryState(ctx, runId)).toMatchObject({
      reaction_content: "-1",
      reaction_attempts: MAX_REACTION_ATTEMPTS,
      reaction_retry_at: null,
    });
    expect(ctx.fakes.logs.some((l) => l.event === "reply_reaction_gave_up")).toBe(true);
  });

  it("uses exponential backoff when no Retry-After is sent (network error)", async () => {
    const ctx = makeTestContext();
    const runId = seedEyes(ctx);
    ctx.github.addReaction = async () => {
      throw new TypeError("fetch failed");
    };
    await reactToRunOutcome(ctx, runId, "-1");
    expect(retryState(ctx, runId).reaction_retry_at).toBe(ctx.now() + 30_000);
    ctx.clock.advance(30_000);
    await retryDueReactions(ctx);
    expect(retryState(ctx, runId).reaction_retry_at).toBe(ctx.now() + 60_000);
  });

  it("does not retry permanent errors (422) or missing targets (404 -> null)", async () => {
    const ctx = makeTestContext();
    const a = seedEyes(ctx);
    ctx.github.addReaction = async () => {
      throw new GitHubApiError(422, "unprocessable");
    };
    await reactToRunOutcome(ctx, a, "+1");
    expect(retryState(ctx, a)).toMatchObject({ reaction_attempts: 1, reaction_retry_at: null });

    const b = seedRun(ctx, { runId: "run-2" });
    ctx.github.addReaction = async () => null;
    await reactToRunOutcome(ctx, b, "+1");
    expect(retryState(ctx, b)).toMatchObject({
      reaction_id: null,
      reaction_content: "+1",
      reaction_retry_at: null,
    });
    expect(ctx.fakes.logs.some((l) => l.event === "reply_reaction_retry_scheduled")).toBe(false);
  });

  it("a failed 👀 delete does not block the terminal reaction", async () => {
    const ctx = makeTestContext();
    const runId = seedEyes(ctx);
    ctx.github.deleteReaction = async () => {
      throw new GitHubApiError(500, "boom");
    };
    await reactToRunOutcome(ctx, runId, "+1");
    expect(retryState(ctx, runId)).toMatchObject({ reaction_id: 1000, reaction_retry_at: null });
  });
});
