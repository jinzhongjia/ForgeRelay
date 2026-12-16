import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { acknowledge, reactToRunOutcome } from "./replies";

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
  it("adds the outcome on the review-comment endpoint and removes the stored 👀", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { commentId: 77, commentKind: "review_comment" });
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = 900, reaction_content = 'eyes' WHERE id = ?",
      runId,
    );

    await reactToRunOutcome(ctx, runId, "-1");

    expect(ctx.fakes.github.calls).toEqual([
      {
        method: "addReaction",
        args: [42, "owner/repo", { kind: "review_comment", id: 77 }, "-1"],
      },
      {
        method: "deleteReaction",
        args: [42, "owner/repo", { kind: "review_comment", id: 77 }, 900],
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
        method: "addReaction",
        args: [42, "owner/repo", { kind: "issue", number: 7 }, "+1"],
      },
      {
        method: "deleteReaction",
        args: [42, "owner/repo", { kind: "issue", number: 7 }, 900],
      },
    ]);
  });

  it("re-verifies and repairs a legacy claim-first terminal reaction remotely", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    // Pre-fix shape: the local row was marked +1 before the GitHub call, so a
    // failure could leave the stored 👀 id in place with no remote +1.
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = 900, reaction_content = '+1' WHERE id = ?",
      runId,
    );

    await reactToRunOutcome(ctx, runId, "+1");

    expect(ctx.fakes.github.calls).toEqual([
      {
        method: "addReaction",
        args: [42, "owner/repo", { kind: "comment", id: 99 }, "+1"],
      },
      {
        method: "deleteReaction",
        args: [42, "owner/repo", { kind: "comment", id: 99 }, 900],
      },
    ]);
    expect(reactionState(ctx, runId)).toEqual({
      reaction_id: 1000,
      reaction_content: "+1",
    });
  });

  it("is a no-op for missing runs and runs without any reaction target", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx, { commentId: null, commentKind: null, itemNumber: null });

    await reactToRunOutcome(ctx, "missing-run", "+1");
    await reactToRunOutcome(ctx, runId, "-1");

    expect(ctx.fakes.github.calls).toEqual([]);
  });
});
