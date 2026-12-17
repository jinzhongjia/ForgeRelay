import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  NOTIFICATION_CLAIM_LEASE_MS,
  NOTIFICATION_MAX_ATTEMPTS,
  classifyNotificationError,
  enqueueTerminalNotifications,
  nextNotificationAlarmAt,
  nextNotificationRetryAt,
  notificationBackoffWithJitterMs,
  processDueNotifications,
} from "./notifications";
import { hubNotificationMarker } from "./comment-format";
import type { SqlValue } from "../db/sql";
import { ACTIVITY_WINDOW_MS, expireRunDeadlines, succeedExecution } from "../executions/lifecycle";

// Durable terminal-notification delivery (issue #21). These tests use the
// recording GitHub fake as the remote issue state: createComment appends to
// results.issueComments only when the fake call succeeds, while a bespoke
// failure can emulate "mutation succeeded remotely but the response was lost".

const FUTURE = 4_102_444_800_000;

function seedRun(ctx: TestContext, runId = "run-1"): string {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
      "reaction_id, reaction_content, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', 'running', 'owner/repo', 42, 7, 99, 'comment', '{}', 'do it', '{}', 900, 'eyes', ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    FUTURE,
    now,
    now,
  );
  return runId;
}

function seedExecution(ctx: TestContext, runId: string, executionId = "exec-1"): string {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
      "VALUES ('step-1', ?, 0, 'fix', ?, 'running', ?, ?)",
    runId,
    executionId,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
      "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'step-1', 'daemon-1', 'running', '{}', 'hash', ?, ?, ?)",
    executionId,
    runId,
    FUTURE,
    now,
    now,
  );
  return executionId;
}

interface NotificationRow {
  id: string;
  type: string;
  attempts: number;
  next_attempt_at: number;
  lease_expires_at: number | null;
  status: string;
  last_error: string | null;
  abandon_reason: string | null;
}

function notification(
  ctx: TestContext,
  runId: string,
  type: "final_comment" | "terminal_reaction",
): NotificationRow {
  const row = ctx.sql.one<NotificationRow>(
    "SELECT id, type, attempts, next_attempt_at, lease_expires_at, status, last_error, abandon_reason " +
      "FROM pending_notifications WHERE run_id = ? AND type = ?",
    runId,
    type,
  );
  if (row === undefined) throw new Error(`missing ${type} notification`);
  return row;
}

function reactionState(
  ctx: TestContext,
  runId: string,
): {
  reaction_id: number | null;
  reaction_content: string | null;
} {
  const row = ctx.sql.one<{ reaction_id: number | null; reaction_content: string | null }>(
    "SELECT reaction_id, reaction_content FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (row === undefined) throw new Error("run missing");
  return row;
}

function githubCalls(ctx: TestContext, method: string): unknown[][] {
  return ctx.fakes.github.calls.filter((call) => call.method === method).map((call) => call.args);
}

function failCreateCommentOnce(ctx: TestContext, error: unknown): () => void {
  const original = ctx.github.createComment;
  let failed = false;
  ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
    if (!failed) {
      failed = true;
      ctx.fakes.github.calls.push({
        method: "createComment",
        args: [installationId, repo, issueNumber, body],
      });
      throw error;
    }
    return original(installationId, repo, issueNumber, body);
  };
  return () => {
    ctx.github.createComment = original;
  };
}

async function advanceToNextAttempt(ctx: TestContext, row: NotificationRow): Promise<void> {
  if (row.next_attempt_at > ctx.now()) ctx.clock.set(row.next_attempt_at);
  await processDueNotifications(ctx);
}

describe("terminal-notification retry policy", () => {
  it("uses half-jittered exponential backoff capped at fifteen minutes", () => {
    expect(notificationBackoffWithJitterMs(1, 0)).toBe(7_500);
    expect(notificationBackoffWithJitterMs(1, 1)).toBe(15_000);
    expect(notificationBackoffWithJitterMs(2, 0)).toBe(15_000);
    expect(notificationBackoffWithJitterMs(2, 1)).toBe(30_000);
    expect(notificationBackoffWithJitterMs(8, 0)).toBe(450_000);
    expect(notificationBackoffWithJitterMs(8, 1)).toBe(900_000);
    expect(notificationBackoffWithJitterMs(99, 1)).toBe(900_000);
  });

  it("classifies retryable, permanent and GitHub rate-limit failures", () => {
    const now = 1_700_000_000_000;
    expect(classifyNotificationError(new TypeError("fetch failed"), now)).toMatchObject({
      retryable: true,
      kind: "network",
    });
    expect(classifyNotificationError({ status: 503 }, now)).toMatchObject({
      retryable: true,
      kind: "upstream_5xx",
    });
    expect(classifyNotificationError({ status: 404 }, now)).toMatchObject({
      retryable: false,
      kind: "not_found",
    });
    expect(classifyNotificationError({ status: 403 }, now)).toMatchObject({
      retryable: false,
      kind: "forbidden",
    });
    expect(
      classifyNotificationError(
        { status: 403, rateLimited: true, retryAfterAt: now + 60_000 },
        now,
      ),
    ).toMatchObject({ retryable: true, kind: "rate_limited", retryAfterMs: 60_000 });
    expect(
      classifyNotificationError({ status: 429, rateLimitResetAt: now + 90_000 }, now),
    ).toMatchObject({ retryable: true, kind: "rate_limited", retryAfterMs: 90_000 });
  });

  it("honours retry-after over backoff and abandons permanent or eighth failures", () => {
    const now = 1_700_000_000_000;
    expect(nextNotificationRetryAt({ status: 429, retryAfterAt: now + 60_000 }, 1, now, 0)).toEqual(
      { abandon: false, retryAt: now + 60_000 },
    );
    expect(nextNotificationRetryAt({ status: 500 }, 1, now, 0)).toEqual({
      abandon: false,
      retryAt: now + 7_500,
    });
    expect(nextNotificationRetryAt({ status: 404 }, 1, now, 0)).toEqual({
      abandon: true,
      reason: "not_found",
    });
    expect(nextNotificationRetryAt({ status: 500 }, NOTIFICATION_MAX_ATTEMPTS, now, 0)).toEqual({
      abandon: true,
      reason: "max_attempts",
    });
  });
});

describe("durable terminal notifications", () => {
  it("keeps a failed first comment pending, then delivers exactly one visible comment after recovery", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const restore = failCreateCommentOnce(ctx, new TypeError("fetch failed"));

    await succeedExecution(ctx, executionId, "fixed");

    // The run outcome is already final and is not changed by the notification
    // failure. The reaction notification can still deliver independently.
    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM trigger_runs WHERE id = ?", runId)
        ?.status,
    ).toBe("succeeded");
    const pending = notification(ctx, runId, "final_comment");
    expect(pending).toMatchObject({ attempts: 1, status: "pending", lease_expires_at: null });
    expect(pending.next_attempt_at).toBeGreaterThan(ctx.now());
    expect(notification(ctx, runId, "terminal_reaction").status).toBe("delivered");
    expect(ctx.fakes.github.results.issueComments).toHaveLength(0);

    restore();
    await advanceToNextAttempt(ctx, pending);

    const delivered = notification(ctx, runId, "final_comment");
    expect(delivered.status).toBe("delivered");
    expect(githubCalls(ctx, "createComment")).toHaveLength(2);
    expect(ctx.fakes.github.results.issueComments).toHaveLength(1);
    expect(ctx.fakes.github.results.issueComments[0]!.body).toContain("fixed");
    expect(ctx.fakes.github.results.issueComments[0]!.body).toContain(
      hubNotificationMarker(delivered.id),
    );
  });

  it("does not repost when the first comment was created remotely but its response was lost", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    let first = true;
    ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
      ctx.fakes.github.calls.push({
        method: "createComment",
        args: [installationId, repo, issueNumber, body],
      });
      if (!first) throw new Error("retry must not create again");
      first = false;
      // Server-side success, client-side lost response.
      ctx.fakes.github.results.issueComments.push({
        id: 123,
        body: String(body),
        authorLogin: ctx.fakes.github.results.appBotLogin,
        authorType: "Bot",
      });
      throw new TypeError("response stream reset");
    };

    await succeedExecution(ctx, executionId, "fixed");
    const pending = notification(ctx, runId, "final_comment");
    expect(pending.status).toBe("pending");
    await advanceToNextAttempt(ctx, pending);

    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
    expect(ctx.fakes.github.results.issueComments).toHaveLength(1);
    expect(githubCalls(ctx, "listIssueComments").length).toBeGreaterThan(0);
  });

  it("does not commit a mutation that finishes after its lease, then dedupes the retry", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const original = ctx.github.createComment;
    ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
      const lease = notification(ctx, runId, "final_comment").lease_expires_at;
      expect(lease).not.toBeNull();
      // The client timeout policy should prevent this in production; if it
      // ever happens anyway, the post-mutation commit must not be accepted.
      ctx.clock.set((lease ?? ctx.now()) + 1);
      return original(installationId, repo, issueNumber, body);
    };

    await succeedExecution(ctx, executionId, "fixed");

    const pending = notification(ctx, runId, "final_comment");
    expect(pending).toMatchObject({ status: "pending", attempts: 1, lease_expires_at: null });
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
    expect(ctx.fakes.github.results.issueComments).toHaveLength(1);

    ctx.github.createComment = original;
    await advanceToNextAttempt(ctx, pending);

    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
    expect(ctx.fakes.github.results.issueComments).toHaveLength(1);
  });

  it("a read-only scanner that loses the lease never mutates or clobbers the winner", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const restore = failCreateCommentOnce(ctx, new TypeError("network down"));
    await succeedExecution(ctx, executionId, "fixed");
    restore();

    const pending = notification(ctx, runId, "final_comment");
    if (pending.next_attempt_at > ctx.now()) ctx.clock.set(pending.next_attempt_at);
    const originalList = ctx.github.listIssueComments;
    let competitorLease: number | null = null;
    ctx.github.listIssueComments = async (installationId, repo, issueNumber, max) => {
      if (competitorLease === null) {
        const current = notification(ctx, runId, "final_comment");
        expect(current.lease_expires_at).not.toBeNull();
        ctx.clock.set((current.lease_expires_at ?? ctx.now()) + 1);
        competitorLease = ctx.now() + NOTIFICATION_CLAIM_LEASE_MS;
        // A competing claimant can take the expired lease while this scan is
        // still read-only. The scan result is allowed to race; mutation is not.
        ctx.sql.run(
          "UPDATE pending_notifications SET attempts = attempts + 1, lease_expires_at = ?, updated_at = ? WHERE id = ?",
          competitorLease,
          ctx.now(),
          current.id,
        );
      }
      return originalList(installationId, repo, issueNumber, max);
    };

    await processDueNotifications(ctx);

    const row = notification(ctx, runId, "final_comment");
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
    expect(ctx.fakes.github.results.issueComments).toHaveLength(0);
    expect(row).toMatchObject({
      status: "pending",
      attempts: 3,
      lease_expires_at: competitorLease,
    });
  });

  it("ignores a copied notification marker unless this GitHub App authored the comment", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const restore = failCreateCommentOnce(ctx, new TypeError("network down"));
    await succeedExecution(ctx, executionId, "fixed");
    restore();

    const pending = notification(ctx, runId, "final_comment");
    ctx.fakes.github.results.issueComments.push({
      id: 55,
      body: `copied ${hubNotificationMarker(pending.id)}`,
      authorLogin: "evil-user",
      authorType: "User",
    });
    await advanceToNextAttempt(ctx, pending);

    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
    expect(githubCalls(ctx, "createComment")).toHaveLength(2);
    expect(ctx.fakes.github.results.issueComments).toHaveLength(2);
    expect(
      ctx.fakes.github.results.issueComments.filter(
        (comment) =>
          comment.authorLogin === ctx.fakes.github.results.appBotLogin &&
          comment.body.includes(hubNotificationMarker(pending.id)),
      ),
    ).toHaveLength(1);
  });

  it("ignores a copied marker when the matching login has a non-Bot author type", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const restore = failCreateCommentOnce(ctx, new TypeError("network down"));
    await succeedExecution(ctx, executionId, "fixed");
    restore();

    const pending = notification(ctx, runId, "final_comment");
    ctx.fakes.github.results.issueComments.push({
      id: 56,
      body: `copied ${hubNotificationMarker(pending.id)}`,
      authorLogin: ctx.fakes.github.results.appBotLogin.toUpperCase(),
      authorType: "User",
    });
    await advanceToNextAttempt(ctx, pending);

    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
    expect(githubCalls(ctx, "createComment")).toHaveLength(2);
    expect(
      ctx.fakes.github.results.issueComments.filter(
        (comment) =>
          comment.authorType === "Bot" && comment.body.includes(hubNotificationMarker(pending.id)),
      ),
    ).toHaveLength(1);
  });

  it("does not retry before a provider-specified retry-after time", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const retryAt = ctx.now() + 60_000;
    const restore = failCreateCommentOnce(
      ctx,
      Object.assign(new Error("API rate limit exceeded"), {
        status: 403,
        rateLimited: true,
        retryAfterAt: retryAt,
        retryAfterMs: 60_000,
      }),
    );

    await succeedExecution(ctx, executionId, "fixed");
    restore();
    const pending = notification(ctx, runId, "final_comment");
    expect(pending.next_attempt_at).toBe(retryAt);

    ctx.clock.advance(59_999);
    await processDueNotifications(ctx);
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
    expect(notification(ctx, runId, "final_comment").status).toBe("pending");

    ctx.clock.advance(1);
    await processDueNotifications(ctx);
    expect(githubCalls(ctx, "createComment")).toHaveLength(2);
    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
  });

  it("abandons retryable failures after the eighth attempt without a ninth API call", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
      ctx.fakes.github.calls.push({
        method: "createComment",
        args: [installationId, repo, issueNumber, body],
      });
      throw new TypeError("still offline");
    };

    await succeedExecution(ctx, executionId, "fixed");
    for (let attempt = 2; attempt <= NOTIFICATION_MAX_ATTEMPTS; attempt += 1) {
      await advanceToNextAttempt(ctx, notification(ctx, runId, "final_comment"));
      expect(notification(ctx, runId, "final_comment").attempts).toBe(attempt);
    }

    const abandoned = notification(ctx, runId, "final_comment");
    expect(abandoned).toMatchObject({
      attempts: NOTIFICATION_MAX_ATTEMPTS,
      status: "abandoned",
      abandon_reason: "max_attempts",
    });
    expect(githubCalls(ctx, "createComment")).toHaveLength(NOTIFICATION_MAX_ATTEMPTS);

    ctx.clock.advance(24 * 60 * 60_000);
    await processDueNotifications(ctx);
    expect(githubCalls(ctx, "createComment")).toHaveLength(NOTIFICATION_MAX_ATTEMPTS);
  });

  it("abandons permanent failures immediately and stores no credential material", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const secret = "ghp_notification_test_secret";
    ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
      ctx.fakes.github.calls.push({
        method: "createComment",
        args: [installationId, repo, issueNumber, body],
      });
      throw Object.assign(new Error(`Not Found; Bearer ${secret}`), { status: 404 });
    };

    await succeedExecution(ctx, executionId, "fixed");

    const row = notification(ctx, runId, "final_comment");
    expect(row).toMatchObject({
      attempts: 1,
      status: "abandoned",
      abandon_reason: "not_found",
    });
    expect(row.last_error).not.toContain(secret);
    expect(row.last_error).toContain("[redacted]");
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(secret);
    ctx.clock.advance(24 * 60 * 60_000);
    await processDueNotifications(ctx);
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
  });

  it("keeps 👀 when adding 👍 fails, then replaces it on the retry", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const original = ctx.github.addReaction;
    let failed = false;
    ctx.github.addReaction = async (installationId, repo, target, content) => {
      if (!failed && content === "+1") {
        failed = true;
        ctx.fakes.github.calls.push({
          method: "addReaction",
          args: [installationId, repo, target, content],
        });
        throw new TypeError("socket closed");
      }
      return original(installationId, repo, target, content);
    };

    await succeedExecution(ctx, executionId, "fixed");

    // The pre-existing bug was exactly the opposite state transition: do not
    // record +1 until the GitHub mutation has succeeded.
    expect(reactionState(ctx, runId)).toEqual({ reaction_id: 900, reaction_content: "eyes" });
    const pending = notification(ctx, runId, "terminal_reaction");
    expect(pending).toMatchObject({ attempts: 1, status: "pending" });
    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");

    await advanceToNextAttempt(ctx, pending);

    expect(notification(ctx, runId, "terminal_reaction").status).toBe("delivered");
    expect(reactionState(ctx, runId)).toEqual({ reaction_id: 1000, reaction_content: "+1" });
    expect(githubCalls(ctx, "deleteReaction").length).toBeGreaterThanOrEqual(1);
    expect(githubCalls(ctx, "addReaction").filter((args) => args[3] === "+1")).toHaveLength(2);
  });

  it("retries when 👍 was added but deleting 👀 failed, and ultimately removes 👀", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const originalAdd = ctx.github.addReaction;
    ctx.github.addReaction = async (installationId, repo, target, content) => {
      if (content === "+1") {
        // Model GitHub's idempotent same-user/content reaction endpoint: a
        // retry after a lost first mutation returns the existing reaction id.
        ctx.fakes.github.calls.push({
          method: "addReaction",
          args: [installationId, repo, target, content],
        });
        return 1000;
      }
      return originalAdd(installationId, repo, target, content);
    };
    const originalDelete = ctx.github.deleteReaction;
    let failed = false;
    ctx.github.deleteReaction = async (installationId, repo, target, reactionId) => {
      if (!failed) {
        failed = true;
        ctx.fakes.github.calls.push({
          method: "deleteReaction",
          args: [installationId, repo, target, reactionId],
        });
        throw new TypeError("delete response lost");
      }
      return originalDelete(installationId, repo, target, reactionId);
    };

    await succeedExecution(ctx, executionId, "fixed");

    expect(reactionState(ctx, runId)).toEqual({ reaction_id: 900, reaction_content: "eyes" });
    const pending = notification(ctx, runId, "terminal_reaction");
    expect(pending.status).toBe("pending");

    await advanceToNextAttempt(ctx, pending);

    expect(notification(ctx, runId, "terminal_reaction").status).toBe("delivered");
    expect(reactionState(ctx, runId)).toEqual({ reaction_id: 1000, reaction_content: "+1" });
    // Creation is retried because the hub cannot know which part of the first
    // attempt succeeded remotely; GitHub's same-user/content reaction endpoint
    // is idempotent, so this does not create a duplicate remote reaction.
    expect(githubCalls(ctx, "addReaction").filter((args) => args[3] === "+1")).toHaveLength(2);
    expect(githubCalls(ctx, "deleteReaction")).toHaveLength(2);
  });

  it("keeps a notification pending when the first-delivery scan itself fails", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    const originalAll = ctx.sql.all;
    let failScan = true;
    ctx.sql.all = ((sql: string, ...params: SqlValue[]) => {
      if (failScan && sql.includes("FROM pending_notifications")) {
        throw new Error("sqlite scan failed");
      }
      return originalAll(sql, ...params);
    }) as typeof ctx.sql.all;

    await succeedExecution(ctx, executionId, "fixed");

    expect(ctx.fakes.logs.some((entry) => entry.event === "notification_scan_failed")).toBe(true);
    expect(notification(ctx, runId, "final_comment")).toMatchObject({
      status: "pending",
      attempts: 0,
    });
    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM trigger_runs WHERE id = ?", runId),
    ).toEqual({ status: "succeeded" });

    failScan = false;
    ctx.sql.all = originalAll;
    await processDueNotifications(ctx);
    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
  });

  it("delivers a never-attempted notification after a post-commit DO restart", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    ctx.sql.transaction(() => {
      ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", runId);
      enqueueTerminalNotifications(ctx, runId, {
        comment: { body: "fixed", kind: "completed" },
        reaction: "+1",
      });
    });
    // Eviction happens here, before processDueNotifications has made any API
    // call. The committed rows are the only state needed after restart.
    expect(notification(ctx, runId, "final_comment").attempts).toBe(0);

    await processDueNotifications(ctx);

    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
    expect(notification(ctx, runId, "terminal_reaction").status).toBe("delivered");
    expect(ctx.fakes.github.results.issueComments).toHaveLength(1);
    expect(reactionState(ctx, runId)).toEqual({ reaction_id: 1000, reaction_content: "+1" });
  });

  it("recovers a claimed attempt only after its lease expires (DO restart semantics)", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    ctx.sql.transaction(() => {
      enqueueTerminalNotifications(ctx, runId, {
        comment: { body: "fixed", kind: "completed" },
      });
    });
    const before = notification(ctx, runId, "final_comment");
    const leaseAt = ctx.now() + NOTIFICATION_CLAIM_LEASE_MS;
    ctx.sql.run(
      "UPDATE pending_notifications SET attempts = 1, lease_expires_at = ? WHERE id = ?",
      leaseAt,
      before.id,
    );

    expect(nextNotificationAlarmAt(ctx)).toBe(leaseAt);
    ctx.clock.advance(NOTIFICATION_CLAIM_LEASE_MS - 1);
    await processDueNotifications(ctx);
    expect(githubCalls(ctx, "createComment")).toHaveLength(0);

    ctx.clock.advance(1);
    await processDueNotifications(ctx);
    expect(githubCalls(ctx, "createComment")).toHaveLength(1);
    expect(notification(ctx, runId, "final_comment")).toMatchObject({
      attempts: 2,
      status: "delivered",
    });
  });

  it("rolls back the notification row when the terminal-transition transaction rolls back", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    expect(() => {
      ctx.sql.transaction(() => {
        ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", runId);
        enqueueTerminalNotifications(ctx, runId, {
          comment: { body: "fixed", kind: "completed" },
          reaction: "+1",
        });
        throw new Error("terminal transition failed");
      });
    }).toThrow("terminal transition failed");

    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM trigger_runs WHERE id = ?", runId)
        ?.status,
    ).toBe("running");
    expect(
      ctx.sql.one("SELECT id FROM pending_notifications WHERE run_id = ?", runId),
    ).toBeUndefined();
  });

  it("run-timeout notification is atomic and retried through the durable queue", async () => {
    const ctx = makeTestContext();
    const runId = seedRun(ctx);
    const executionId = seedExecution(ctx, runId);
    ctx.sql.run(
      "UPDATE executions SET last_activity_at = ? WHERE id = ?",
      ctx.now() - ACTIVITY_WINDOW_MS - 1,
      executionId,
    );
    ctx.sql.run("UPDATE trigger_runs SET deadline_at = ? WHERE id = ?", ctx.now() - 1, runId);
    const restore = failCreateCommentOnce(ctx, new TypeError("GitHub unavailable"));

    await expireRunDeadlines(ctx);

    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM trigger_runs WHERE id = ?", runId)
        ?.status,
    ).toBe("timed_out");
    expect(notification(ctx, runId, "final_comment").status).toBe("pending");
    expect(notification(ctx, runId, "terminal_reaction").status).toBe("delivered");

    restore();
    await advanceToNextAttempt(ctx, notification(ctx, runId, "final_comment"));
    expect(notification(ctx, runId, "final_comment").status).toBe("delivered");
    expect(ctx.fakes.github.results.issueComments).toHaveLength(1);
    expect(ctx.fakes.github.results.issueComments[0]!.body).toContain("run timed out");
  });
});
