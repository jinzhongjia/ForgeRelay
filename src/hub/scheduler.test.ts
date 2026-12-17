import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { saveConfig } from "../config/store";
import { ingest } from "./ingest";
import { processReceipt } from "./process";
import { nextAlarmAt, runDue } from "./scheduler";
import { reconcileDeliveries } from "./reconcile";
import { runRetention } from "./retention";
import { HUB_REPLY_MARKER } from "./replies";

const DAY_MS = 24 * 60 * 60_000;

function hubYaml(startupTimeout = "30m"): string {
  return stringify({
    repo: "owner/repo",
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo", profile: "linux" },
      { name: "win", kind: "daemon", daemon: "win-box", cwd: "D:\\src\\repo", profile: "windows" },
    ],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: ["me"] },
        routing: {
          input: "device",
          label_prefix: "device:",
          candidates: ["linux", "win"],
          default: "linux",
          auto: { enabled: true, min_confidence: 0.6 },
        },
        steps: [
          {
            id: "fix",
            environment: "${{ routing.environment }}",
            max_runtime: "2h",
            idle_timeout: "20m",
            startup_timeout: startupTimeout,
            agent: { provider: "claude" },
            prompt: [{ text: "Fix it" }],
          },
        ],
      },
    ],
  });
}

function seedConfig(ctx: TestContext, yaml: string = hubYaml()): void {
  const result = saveConfig(ctx, { yaml, author: "me", baseVersion: null });
  if (!result.ok) throw new Error(`seed config failed: ${JSON.stringify(result)}`);
}

function seedDaemon(ctx: TestContext, slug: string, id: string): void {
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, name, permissions, credential_verifier, status, " +
      "generation, max_concurrent, connected, created_at) VALUES (?, ?, ?, ?, ?, 'active', 1, 1, 1, ?)",
    id,
    slug,
    slug,
    JSON.stringify(["hub.execute"]),
    `verifier-${slug}`,
    ctx.now(),
  );
  ctx.fakes.sockets.setConnected(id);
}

function issueCommentPayload(body = "@forge device=win fix it"): Record<string, unknown> {
  return {
    action: "created",
    installation: { id: 42 },
    repository: { id: 123, full_name: "owner/repo" },
    sender: { login: "me", type: "User" },
    issue: {
      number: 7,
      title: "Path bug",
      body: "broken",
      html_url: "https://github.test/owner/repo/issues/7",
      user: { login: "me" },
      labels: [],
    },
    comment: { id: 99, body, html_url: "https://github.test/x", user: { login: "me" } },
  };
}

async function processRun(ctx: TestContext, deliveryId = "d-1"): Promise<string> {
  ingest(ctx, {
    deliveryId,
    eventName: "issue_comment",
    signatureHash: `sig-${deliveryId}`,
    payload: issueCommentPayload(),
  });
  const receipt = ctx.sql.one<{ id: string }>(
    "SELECT id FROM receipts WHERE delivery_id = ?",
    deliveryId,
  );
  if (receipt === undefined) throw new Error("receipt missing");
  await processReceipt(ctx, receipt.id);
  const run = ctx.sql.one<{ id: string }>("SELECT id FROM trigger_runs LIMIT 1");
  if (run === undefined) throw new Error("run missing");
  return run.id;
}

function commentBodies(ctx: TestContext): string[] {
  return ctx.fakes.github.calls
    .filter((call) => call.method === "createComment")
    .map((call) => String(call.args[3]));
}

function setMeta(ctx: TestContext, key: string, at: number): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    String(at),
  );
}

function getMeta(ctx: TestContext, key: string): string | null {
  return (
    ctx.sql.one<{ value: string | null }>("SELECT value FROM meta WHERE key = ?", key)?.value ??
    null
  );
}

describe("scheduler: wakeup dispatch outcomes", () => {
  it("offline outcome posts the queued notice once across repeated ticks", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "linux-box", "daemon-linux");
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);
    ctx.fakes.dispatcher.outcome = "offline";

    await runDue(ctx);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([runId]);
    const queued = commentBodies(ctx).filter((body) => body.includes("queued"));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toContain("Device offline");
    expect(queued[0]).toContain("⚙️ System notice");
    expect(queued[0]!.endsWith(HUB_REPLY_MARKER)).toBe(true);

    const run = ctx.sql.one<{ queued_notice_sent: number }>(
      "SELECT queued_notice_sent FROM trigger_runs WHERE id = ?",
      runId,
    );
    expect(run?.queued_notice_sent).toBe(1);
    const wakeup = ctx.sql.one<{ available_at: number }>(
      "SELECT available_at FROM wakeups WHERE run_id = ?",
      runId,
    );
    expect(wakeup?.available_at).toBe(ctx.now() + 60_000);

    // Immediate re-tick: wakeup is not due yet, no new dispatch or notice.
    await runDue(ctx);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([runId]);
    expect(commentBodies(ctx).filter((b) => b.includes("queued"))).toHaveLength(1);

    // After the retry delay: dispatch is retried, notice is NOT reposted.
    ctx.clock.advance(60_000);
    await runDue(ctx);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([runId, runId]);
    expect(commentBodies(ctx).filter((b) => b.includes("queued"))).toHaveLength(1);
  });

  it("startup timeout times the run out, deletes the wakeup, and comments", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);

    ctx.clock.advance(31 * 60_000);
    await runDue(ctx);

    const run = ctx.sql.one<{ status: string; error: string | null }>(
      "SELECT status, error FROM trigger_runs WHERE id = ?",
      runId,
    );
    expect(run).toMatchObject({ status: "timed_out" });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", runId)).toBeUndefined();
    // Timeout preempts dispatch entirely.
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([]);

    const bodies = commentBodies(ctx).filter((body) => body.includes("Startup timed out"));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("Startup timed out");
    expect(bodies[0]!.endsWith(HUB_REPLY_MARKER)).toBe(true);

    // Terminal reaction: the 👀 stored at accept time (first fake reaction
    // id, 1000) is deleted and replaced with 👎.
    const reactions = ctx.fakes.github.calls.filter(
      (call) => call.method === "addReaction" || call.method === "deleteReaction",
    );
    expect(reactions).toEqual([
      { method: "addReaction", args: [42, "owner/repo", { kind: "comment", id: 99 }, "eyes"] },
      { method: "addReaction", args: [42, "owner/repo", { kind: "comment", id: 99 }, "-1"] },
      {
        method: "deleteReaction",
        args: [42, "owner/repo", { kind: "comment", id: 99 }, 1000],
      },
    ]);
    const reacted = ctx.sql.one<{ reaction_id: number | null; reaction_content: string | null }>(
      "SELECT reaction_id, reaction_content FROM trigger_runs WHERE id = ?",
      runId,
    );
    expect(reacted).toEqual({ reaction_id: 1001, reaction_content: "-1" });
  });

  it("startup-timeout comment survives a first GitHub failure and is retried by the alarm pass", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);
    const originalCreate = ctx.github.createComment;
    let failed = false;
    ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
      if (!failed) {
        failed = true;
        ctx.fakes.github.calls.push({
          method: "createComment",
          args: [installationId, repo, issueNumber, body],
        });
        throw new TypeError("temporary network failure");
      }
      return originalCreate(installationId, repo, issueNumber, body);
    };

    ctx.clock.advance(31 * 60_000);
    await runDue(ctx);

    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM trigger_runs WHERE id = ?", runId)
        ?.status,
    ).toBe("timed_out");
    const pending = ctx.sql.one<{ status: string; next_attempt_at: number }>(
      "SELECT status, next_attempt_at FROM pending_notifications WHERE run_id = ? AND type = 'final_comment'",
      runId,
    );
    expect(pending?.status).toBe("pending");
    expect(
      ctx.fakes.github.results.issueComments.some((comment) =>
        comment.body.includes("Startup timed out"),
      ),
    ).toBe(false);

    ctx.clock.set(pending!.next_attempt_at);
    await runDue(ctx);

    expect(
      ctx.sql.one<{ status: string }>(
        "SELECT status FROM pending_notifications WHERE run_id = ? AND type = 'final_comment'",
        runId,
      )?.status,
    ).toBe("delivered");
    const timeoutComments = ctx.fakes.github.results.issueComments.filter((comment) =>
      comment.body.includes("Startup timed out"),
    );
    expect(timeoutComments).toHaveLength(1);
  });

  it("processes due pending work on runDue", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    ingest(ctx, {
      deliveryId: "d-pending",
      eventName: "issue_comment",
      signatureHash: "sig-pending",
      payload: issueCommentPayload(),
    });
    ctx.fakes.dispatcher.outcome = "dispatched";
    await runDue(ctx);
    const run = ctx.sql.one<{ id: string }>("SELECT id FROM trigger_runs LIMIT 1");
    expect(run).toBeDefined();
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([run!.id]);
    expect(ctx.sql.one("SELECT receipt_id FROM pending_work")).toBeUndefined();
  });
});

describe("nextAlarmAt", () => {
  it("picks the minimum across all timers", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);
    const now = ctx.now();

    // Wakeup at +3s, startup deadline at +30m (from process).
    ctx.sql.run("UPDATE wakeups SET available_at = ? WHERE run_id = ?", now + 3_000, runId);
    // Pending work at +5s.
    ctx.sql.run(
      "INSERT INTO pending_work (receipt_id, available_at, attempts) VALUES ('receipt-x', ?, 0)",
      now + 5_000,
    );
    setMeta(ctx, "next_reconcile_at", now + 10_000);
    setMeta(ctx, "next_retention_at", now + 20_000);
    setMeta(ctx, "next_github_sync_at", now + 15_000);

    ctx.fakes.dispatcher.nextTimer = now + 1_000;
    expect(nextAlarmAt(ctx)).toBe(now + 1_000);

    ctx.fakes.dispatcher.nextTimer = null;
    expect(nextAlarmAt(ctx)).toBe(now + 3_000);

    // Startup deadline only: remove the earlier candidates.
    ctx.sql.run("DELETE FROM pending_work WHERE receipt_id = 'receipt-x'");
    ctx.sql.run("UPDATE wakeups SET available_at = ? WHERE run_id = ?", now + 40 * 60_000, runId);
    setMeta(ctx, "next_reconcile_at", now + 50 * 60_000);
    setMeta(ctx, "next_retention_at", now + 60 * 60_000);
    setMeta(ctx, "next_github_sync_at", now + 70 * 60_000);
    expect(nextAlarmAt(ctx)).toBe(now + 30 * 60_000);

    // GitHub sync participates in the minimum too.
    setMeta(ctx, "next_github_sync_at", now + 2_000);
    expect(nextAlarmAt(ctx)).toBe(now + 2_000);
  });

  it("includes pending notification retry and lease times in the alarm minimum", () => {
    const ctx = makeTestContext();
    const now = ctx.now();
    // Keep all periodic passes and dispatcher timers out of the way.
    setMeta(ctx, "next_reconcile_at", now + 10 * 60_000);
    setMeta(ctx, "next_retention_at", now + 10 * 60_000);
    setMeta(ctx, "next_github_sync_at", now + 10 * 60_000);
    ctx.fakes.dispatcher.nextTimer = null;

    ctx.sql.run(
      "INSERT INTO pending_notifications (id, run_id, type, payload, attempts, next_attempt_at, " +
        "status, created_at, updated_at) VALUES ('n-alarm', 'run-alarm', 'final_comment', '{}', " +
        "1, ?, 'pending', ?, ?)",
      now + 5_000,
      now,
      now,
    );
    expect(nextAlarmAt(ctx)).toBe(now + 5_000);

    // While an attempt is claimed, the lease is the recovery deadline.
    ctx.sql.run(
      "UPDATE pending_notifications SET lease_expires_at = ? WHERE id = 'n-alarm'",
      now + 2_000,
    );
    expect(nextAlarmAt(ctx)).toBe(now + 2_000);
  });
});

describe("runDue: github sync scheduling (Fix 2b)", () => {
  it("syncs when next_github_sync_at is missing, then not again until due", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.listInstallations = [{ id: 42, account: "owner", suspended: false }];
    ctx.fakes.github.results.listInstallationRepos = [{ id: 123, fullName: "owner/repo" }];
    // Keep the other periodic passes out of the way.
    setMeta(ctx, "next_reconcile_at", ctx.now() + 10 * 60_000);
    setMeta(ctx, "next_retention_at", ctx.now() + DAY_MS);

    await runDue(ctx);

    expect(
      ctx.sql.one("SELECT installation_id FROM github_installations WHERE installation_id = 42"),
    ).toBeDefined();
    expect(
      ctx.sql.one("SELECT repository_id FROM github_repositories WHERE repository_id = 123"),
    ).toBeDefined();
    expect(Number(getMeta(ctx, "next_github_sync_at"))).toBe(ctx.now() + DAY_MS);

    const listCalls = () =>
      ctx.fakes.github.calls.filter((call) => call.method === "listInstallations").length;
    expect(listCalls()).toBe(1);

    // Not due anymore: a second tick does not re-list.
    await runDue(ctx);
    expect(listCalls()).toBe(1);

    // Due again exactly at the deadline.
    ctx.clock.advance(DAY_MS);
    await runDue(ctx);
    expect(listCalls()).toBe(2);
  });
});

describe("reconcileDeliveries", () => {
  it("redelivers only unknown failed deliveries, exactly once", async () => {
    const ctx = makeTestContext();
    ingest(ctx, {
      deliveryId: "guid-known",
      eventName: "issue_comment",
      signatureHash: "sig-known",
      payload: issueCommentPayload(),
    });
    ctx.sql.run(
      "INSERT INTO delivery_checks (delivery_guid, checked_at) VALUES ('guid-checked', ?)",
      ctx.now(),
    );
    ctx.fakes.github.results.listFailedDeliveries = [
      {
        id: 11,
        guid: "guid-known",
        deliveredAt: ctx.now(),
        statusCode: 500,
        event: "issue_comment",
      },
      {
        id: 12,
        guid: "guid-unknown",
        deliveredAt: ctx.now(),
        statusCode: 500,
        event: "issue_comment",
      },
      { id: 13, guid: "guid-checked", deliveredAt: ctx.now(), statusCode: 503, event: "issues" },
    ];

    await reconcileDeliveries(ctx);
    const redeliveries = ctx.fakes.github.calls
      .filter((call) => call.method === "redeliver")
      .map((call) => call.args[0]);
    expect(redeliveries).toEqual([12]);
    expect(
      ctx.sql.one("SELECT delivery_guid FROM delivery_checks WHERE delivery_guid = 'guid-unknown'"),
    ).toBeDefined();
    // Asked GitHub for deliveries since 24h ago and re-armed the pass.
    const listCalls = ctx.fakes.github.calls.filter(
      (call) => call.method === "listFailedDeliveries",
    );
    expect(listCalls[0]!.args[0]).toBe(ctx.now() - DAY_MS);
    expect(Number(getMeta(ctx, "next_reconcile_at"))).toBe(ctx.now() + 10 * 60_000);

    await reconcileDeliveries(ctx);
    const again = ctx.fakes.github.calls
      .filter((call) => call.method === "redeliver")
      .map((call) => call.args[0]);
    expect(again).toEqual([12]);
  });
});

describe("runDue ordering (F14)", () => {
  it("runs dispatcher timers FIRST, before pending work and periodic passes", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    ingest(ctx, {
      deliveryId: "d-order",
      eventName: "issue_comment",
      signatureHash: "sig-order",
      payload: issueCommentPayload(),
    });

    await runDue(ctx);

    const methods = ctx.fakes.dispatcher.calls.map((call) => call.method);
    expect(methods[0]).toBe("runTimers");
    // Pending work was processed and its wakeup dispatched after timers.
    expect(methods).toContain("tryDispatch");
    expect(methods.indexOf("tryDispatch")).toBeGreaterThan(0);
  });
});

describe("runRetention", () => {
  function insertReceipt(ctx: TestContext, id: string, status: string, receivedAt: number): void {
    ctx.sql.run(
      "INSERT INTO receipts (id, delivery_id, signature_hash, event_name, payload, status, received_at) " +
        "VALUES (?, ?, ?, 'issue_comment', '{}', ?, ?)",
      id,
      `delivery-${id}`,
      `sig-${id}`,
      status,
      receivedAt,
    );
  }

  function insertRun(
    ctx: TestContext,
    id: string,
    receiptId: string,
    status: string,
    at: number,
  ): void {
    ctx.sql.run(
      "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
        "repo_full_name, installation_id, inputs, prompt, context, deadline_at, created_at, updated_at) " +
        "VALUES (?, ?, 'project-1', 1, 'fix', ?, 'owner/repo', 42, '{}', '', '{}', ?, ?, ?)",
      id,
      receiptId,
      status,
      at + DAY_MS,
      at,
      at,
    );
  }

  function insertNotification(
    ctx: TestContext,
    id: string,
    runId: string,
    type: "final_comment" | "terminal_reaction",
    status: "pending" | "delivered" | "abandoned",
    updatedAt: number,
  ): void {
    ctx.sql.run(
      "INSERT INTO pending_notifications (id, run_id, type, payload, attempts, next_attempt_at, " +
        "status, created_at, updated_at) VALUES (?, ?, ?, '{}', 1, ?, ?, ?, ?)",
      id,
      runId,
      type,
      updatedAt,
      status,
      updatedAt,
      updatedAt,
    );
  }

  it("deletes stale receipts, finished runs, checks and tokens per policy", async () => {
    const ctx = makeTestContext();
    const now = ctx.now();

    // Old processed receipt, unreferenced -> deleted.
    insertReceipt(ctx, "r-old", "processed", now - 8 * DAY_MS);
    // Recent processed receipt -> kept.
    insertReceipt(ctx, "r-recent", "processed", now - 1 * DAY_MS);
    // Old but still 'received' -> kept (not final).
    insertReceipt(ctx, "r-open", "received", now - 8 * DAY_MS);
    // Old processed receipt referenced by a recent run -> kept.
    insertReceipt(ctx, "r-referenced", "processed", now - 8 * DAY_MS);
    insertRun(ctx, "run-recent", "r-referenced", "succeeded", now - 1 * DAY_MS);
    // Finished run >90d with step + decision, and its old receipt -> deleted.
    insertReceipt(ctx, "r-oldrun", "processed", now - 91 * DAY_MS);
    insertRun(ctx, "run-old", "r-oldrun", "succeeded", now - 91 * DAY_MS);
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('step-old', 'run-old', 0, 'fix', 'exec-old', 'succeeded', ?, ?)",
      now - 91 * DAY_MS,
      now - 91 * DAY_MS,
    );
    ctx.sql.run(
      "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, created_at) " +
        "VALUES ('run-old', 'single', 'linux', 'linux-box', ?)",
      now - 91 * DAY_MS,
    );
    // Unfinished old run -> kept (not finished).
    insertRun(ctx, "run-stuck", "r-recent", "running", now - 91 * DAY_MS);
    // Terminal-notification retention (issue #21): delivered/abandoned rows
    // age out, rows of a deleted run go with it, and rows belonging to live
    // or unfinished runs are not collateral damage.
    insertNotification(
      ctx,
      "notification-old-delivered",
      "run-old",
      "final_comment",
      "delivered",
      now - 91 * DAY_MS,
    );
    insertNotification(
      ctx,
      "notification-old-abandoned",
      "run-old",
      "terminal_reaction",
      "abandoned",
      now - 91 * DAY_MS,
    );
    insertNotification(
      ctx,
      "notification-recent",
      "run-recent",
      "final_comment",
      "delivered",
      now - 1 * DAY_MS,
    );
    insertNotification(
      ctx,
      "notification-stuck",
      "run-stuck",
      "final_comment",
      "pending",
      now - 91 * DAY_MS,
    );

    ctx.sql.run(
      "INSERT INTO delivery_checks (delivery_guid, checked_at) VALUES ('old-check', ?)",
      now - 4 * DAY_MS,
    );
    ctx.sql.run(
      "INSERT INTO delivery_checks (delivery_guid, checked_at) VALUES ('new-check', ?)",
      now - 1 * DAY_MS,
    );
    ctx.sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, expires_at, created_at) VALUES ('tok-old', 'v-old', ?, ?)",
      now - 1,
      now - DAY_MS,
    );
    ctx.sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, expires_at, created_at) VALUES ('tok-new', 'v-new', ?, ?)",
      now + DAY_MS,
      now,
    );
    ctx.sql.run(
      "INSERT INTO ci_reruns (id, repo_full_name, head_sha, workflow_key, workflow_run_id, run_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('ci-rerun-old', 'owner/repo', 'a', 'id:1', 1, 'run-old', 'exec-old', 'started', ?, ?)",
      now - 91 * DAY_MS,
      now - 91 * DAY_MS,
    );
    ctx.sql.run(
      "INSERT INTO ci_reruns (id, repo_full_name, head_sha, workflow_key, workflow_run_id, run_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('ci-rerun-recent', 'owner/repo', 'b', 'id:1', 2, 'run-recent', 'exec-recent', 'started', ?, ?)",
      now - DAY_MS,
      now - DAY_MS,
    );

    await runRetention(ctx);

    const receiptIds = ctx.sql
      .all<{ id: string }>("SELECT id FROM receipts ORDER BY id ASC")
      .map((row) => row.id);
    expect(receiptIds).toEqual(["r-open", "r-recent", "r-referenced"]);

    const runIds = ctx.sql
      .all<{ id: string }>("SELECT id FROM trigger_runs ORDER BY id ASC")
      .map((row) => row.id);
    expect(runIds).toEqual(["run-recent", "run-stuck"]);
    expect(ctx.sql.one("SELECT id FROM step_runs WHERE run_id = 'run-old'")).toBeUndefined();
    expect(
      ctx.sql.one("SELECT run_id FROM routing_decisions WHERE run_id = 'run-old'"),
    ).toBeUndefined();
    expect(
      ctx.sql
        .all<{ id: string }>("SELECT id FROM pending_notifications ORDER BY id ASC")
        .map((row) => row.id),
    ).toEqual(["notification-recent", "notification-stuck"]);

    expect(
      ctx.sql.one("SELECT delivery_guid FROM delivery_checks WHERE delivery_guid = 'old-check'"),
    ).toBeUndefined();
    expect(
      ctx.sql.one("SELECT delivery_guid FROM delivery_checks WHERE delivery_guid = 'new-check'"),
    ).toBeDefined();
    expect(ctx.sql.one("SELECT id FROM enrollment_tokens WHERE id = 'tok-old'")).toBeUndefined();
    expect(ctx.sql.one("SELECT id FROM enrollment_tokens WHERE id = 'tok-new'")).toBeDefined();
    expect(ctx.sql.one("SELECT id FROM ci_reruns WHERE id = 'ci-rerun-old'")).toBeUndefined();
    expect(ctx.sql.one("SELECT id FROM ci_reruns WHERE id = 'ci-rerun-recent'")).toBeDefined();
    expect(Number(getMeta(ctx, "next_retention_at"))).toBe(now + DAY_MS);
  });

  it("F17: deletes executions/RPCs of deleted runs, old terminal RPCs, expired leases", async () => {
    const ctx = makeTestContext();
    const now = ctx.now();
    insertReceipt(ctx, "r-f17-old", "processed", now - 91 * DAY_MS);
    insertRun(ctx, "run-f17-old", "r-f17-old", "succeeded", now - 91 * DAY_MS);
    insertReceipt(ctx, "r-f17-recent", "processed", now - 1 * DAY_MS);
    insertRun(ctx, "run-f17-recent", "r-f17-recent", "running", now - 1 * DAY_MS);

    const insertExecution = (id: string, runId: string): void => {
      ctx.sql.run(
        "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
          "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
          "VALUES (?, ?, ?, 'daemon-1', 'succeeded', '{}', 'hash', ?, ?, ?)",
        id,
        runId,
        `step-${id}`,
        now,
        now,
        now,
      );
    };
    insertExecution("exec-f17-old", "run-f17-old");
    insertExecution("exec-f17-recent", "run-f17-recent");

    const insertRpc = (
      requestId: string,
      executionId: string | null,
      status: string,
      createdAt: number,
    ): void => {
      ctx.sql.run(
        "INSERT INTO pending_rpcs (request_id, daemon_id, generation, kind, execution_id, payload, " +
          "status, response, deadline_at, created_at) VALUES (?, 'daemon-1', 1, 'create_agent', ?, '{}', ?, NULL, ?, ?)",
        requestId,
        executionId,
        status,
        createdAt + DAY_MS,
        createdAt,
      );
    };
    // Belongs to a deleted run's execution -> deleted with the run.
    insertRpc("rpc-oldrun", "exec-f17-old", "sent", now - 91 * DAY_MS);
    // Terminal RPCs older than 7 days -> deleted.
    insertRpc("rpc-answered-old", "exec-f17-recent", "answered", now - 8 * DAY_MS);
    insertRpc("rpc-lost-old", null, "lost", now - 8 * DAY_MS);
    insertRpc("rpc-timeout-old", null, "timed_out", now - 8 * DAY_MS);
    // Kept: recent terminal RPC, and an old still-'sent' RPC (not terminal).
    insertRpc("rpc-answered-new", "exec-f17-recent", "answered", now - 1 * DAY_MS);
    insertRpc("rpc-sent-old", "exec-f17-recent", "sent", now - 8 * DAY_MS);
    // Kept: an old answered RPC of a live execution (proof of prompt delivery).
    insertExecution("exec-f17-live", "run-f17-recent");
    ctx.sql.run("UPDATE executions SET status = 'running' WHERE id = 'exec-f17-live'");
    insertRpc("rpc-live-old", "exec-f17-live", "answered", now - 8 * DAY_MS);

    ctx.sql.run(
      "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at) VALUES ('exec-f17-recent', 42, 'cipher-old', ?)",
      now - 1,
    );
    ctx.sql.run(
      "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at) VALUES ('exec-f17-old', 42, 'cipher-live', ?)",
      now + DAY_MS,
    );

    await runRetention(ctx);

    expect(ctx.sql.one("SELECT id FROM executions WHERE id = 'exec-f17-old'")).toBeUndefined();
    expect(ctx.sql.one("SELECT id FROM executions WHERE id = 'exec-f17-recent'")).toBeDefined();
    const rpcIds = ctx.sql
      .all<{ request_id: string }>("SELECT request_id FROM pending_rpcs ORDER BY request_id ASC")
      .map((row) => row.request_id);
    expect(rpcIds).toEqual(["rpc-answered-new", "rpc-live-old", "rpc-sent-old"]);
    // Expired lease deleted; the not-yet-expired lease is kept (F17 scope).
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-f17-recent'"),
    ).toBeUndefined();
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-f17-old'"),
    ).toBeDefined();
  });
});

describe("scheduler: debounce waiting runs (issue #32)", () => {
  it("does not move available_at or post the queued notice for a debouncing outcome", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "linux-box", "daemon-linux");
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);
    ctx.fakes.dispatcher.outcome = "debouncing";
    const availableAt = ctx.now();
    const before = ctx.sql.one<{ available_at: number }>(
      "SELECT available_at FROM wakeups WHERE run_id = ?",
      runId,
    );

    await runDue(ctx);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([runId]);
    expect(
      ctx.sql.one<{ available_at: number }>(
        "SELECT available_at FROM wakeups WHERE run_id = ?",
        runId,
      ),
    ).toEqual({ available_at: before?.available_at ?? availableAt });
    expect(commentBodies(ctx)).toEqual([]);
    expect(
      ctx.sql.one<{ queued_notice_sent: number }>(
        "SELECT queued_notice_sent FROM trigger_runs WHERE id = ?",
        runId,
      )?.queued_notice_sent,
    ).toBe(0);
  });

  it("does not spin the alarm when a waiting run has an earlier wakeup row than debounce_until", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);
    const now = ctx.now();
    const until = now + 30_000;
    ctx.sql.run("UPDATE wakeups SET available_at = ? WHERE run_id = ?", now, runId);
    ctx.sql.run(
      "UPDATE trigger_runs SET debounce_until = ?, startup_deadline_at = ?, deadline_at = ? WHERE id = ?",
      until,
      until + 30 * 60_000,
      until + 2 * 3_600_000,
      runId,
    );
    setMeta(ctx, "next_reconcile_at", until + 60_000);
    setMeta(ctx, "next_retention_at", until + 60_000);
    setMeta(ctx, "next_github_sync_at", until + 60_000);
    expect(nextAlarmAt(ctx)).toBe(until);
  });

  it("fires the single alarm at wakeups.available_at (debounce_until)", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "win-box", "daemon-win");
    const runId = await processRun(ctx);
    const now = ctx.now();
    const until = now + 30_000;
    ctx.sql.run("UPDATE wakeups SET available_at = ? WHERE run_id = ?", until, runId);
    ctx.sql.run(
      "UPDATE trigger_runs SET debounce_until = ?, startup_deadline_at = ?, deadline_at = ? WHERE id = ?",
      until,
      until + 30 * 60_000,
      until + 2 * 3_600_000,
      runId,
    );
    expect(nextAlarmAt(ctx)).toBeLessThanOrEqual(until);
    // At debounce_until the wakeup is due and dispatches.
    ctx.clock.set(until);
    await runDue(ctx);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([runId]);
  });
});
