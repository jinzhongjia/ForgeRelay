import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { saveConfig } from "../config/store";
import { ingest } from "./ingest";
import { processReceipt, replayReceipt } from "./process";
import { HUB_REPLY_MARKER } from "./replies";
import {
  isPullRequestCancellationPayload,
  isPullRequestClosedPayload,
  readClosedPullRequestTarget,
  readPullRequestCancelAction,
} from "../executions/pr-close";
import type { GitHubPullRequestDetails } from "../github/types";

const RUNNER = "me";
const REPO = "owner/repo";
const CI_HEAD_SHA = "12098e5387a5f4a5d00000000000000000000000";

function prYaml(repo = REPO, options: { reviewDedup?: boolean } = {}): string {
  return stringify({
    repo,
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: "/home/me/src/repo",
      },
      {
        name: "win",
        kind: "daemon",
        daemon: "win-box",
        cwd: "D:\\src\\repo",
      },
    ],
    triggers: [
      {
        name: "review",
        on: "github.pull_request_created",
        max_runtime: "1h",
        ...(options.reviewDedup === true ? { review_dedup: true } : {}),
        filters: { from_users: [RUNNER] },
        steps: [
          {
            id: "review",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            startup_timeout: "30m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Review PR #${{ event.number }}" }],
          },
        ],
      },
      {
        name: "ready",
        on: "github.pull_request_ready_for_review",
        max_runtime: "1h",
        review_dedup: true,
        filters: { from_users: [RUNNER] },
        steps: [
          {
            id: "ready",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            startup_timeout: "30m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Ready PR #${{ event.number }}" }],
          },
        ],
      },
      {
        name: "pushed",
        on: "github.pull_request_synchronized",
        max_runtime: "1h",
        debounce: "30s",
        filters: { from_users: [RUNNER] },
        steps: [
          {
            id: "pushed",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            startup_timeout: "30m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Push check PR #${{ event.number }}" }],
          },
        ],
      },
      {
        name: "fix",
        on: "github.pull_request_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: [RUNNER] },
        steps: [
          {
            id: "fix",
            environment: "linux",
            max_runtime: "2h",
            idle_timeout: "20m",
            startup_timeout: "30m",
            agent: { provider: "claude", model: "sonnet" },
            prompt: [{ text: "Fix: ${{ paseo.prompt }}" }],
            github: { permissions: { contents: "write", issues: "write" } },
          },
        ],
      },
      {
        name: "labeled",
        on: "github.pull_request_label_added",
        max_runtime: "1h",
        filters: { from_users: [RUNNER] },
        steps: [
          {
            id: "labeled",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            startup_timeout: "30m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Labeled PR #${{ event.number }}" }],
          },
        ],
      },
      {
        name: "ci-analysis",
        on: "github.pull_request_ci_failed",
        max_runtime: "1h",
        filters: { from_users: ["forker"], workflows: ["CI"] },
        steps: [
          {
            id: "analyze",
            environment: "linux",
            max_runtime: "30m",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Analyze CI for PR #${{ event.number }}" }],
            github: { permissions: { actions: "read", pull_requests: "read" } },
          },
        ],
      },
    ],
  });
}

function seedConfig(ctx: TestContext, repo = REPO, options: { reviewDedup?: boolean } = {}): void {
  const result = saveConfig(ctx, {
    yaml: prYaml(repo, options),
    author: RUNNER,
    baseVersion: null,
  });
  if (!result.ok) throw new Error(`seed config failed: ${JSON.stringify(result)}`);
}

function seedDaemons(ctx: TestContext): void {
  for (const [slug, id] of [
    ["linux-box", "daemon-linux"],
    ["win-box", "daemon-win"],
  ] as const) {
    ctx.sql.run(
      "INSERT INTO daemons (id, slug, name, permissions, credential_verifier, status, " +
        "generation, max_concurrent, connected, created_at) VALUES (?, ?, ?, ?, ?, 'active', 1, 1, 0, ?)",
      id,
      slug,
      slug,
      JSON.stringify(["hub.execute"]),
      `verifier-${slug}`,
      ctx.now(),
    );
  }
}

interface PrPayloadOptions {
  action?: string;
  number?: unknown;
  repo?: string;
  repoId?: number;
  sender?: string;
  title?: string;
  body?: string;
  headSha?: string;
  updatedAt?: string;
  merged?: boolean;
  draft?: boolean;
}

function prPayload(options: PrPayloadOptions = {}): Record<string, unknown> {
  const sender = options.sender ?? RUNNER;
  const number = options.number === undefined ? 5 : options.number;
  return {
    action: options.action ?? "opened",
    installation: { id: 42 },
    repository: { id: options.repoId ?? 123, full_name: options.repo ?? REPO },
    sender: { login: sender, type: "User" },
    ...operationBeforeAfter(options),
    pull_request: {
      number,
      title: options.title ?? "Add thing",
      body: options.body ?? "PR body",
      html_url: `https://github.test/${options.repo ?? REPO}/pull/${String(number)}`,
      user: { login: sender },
      draft: options.draft ?? false,
      head: { sha: options.headSha ?? "abc123", ref: "feat" },
      ...(options.updatedAt !== undefined ? { updated_at: options.updatedAt } : {}),
      ...(options.merged !== undefined ? { merged: options.merged } : {}),
      labels: [],
    },
  };
}

function operationBeforeAfter(options: PrPayloadOptions): Record<string, unknown> {
  if (options.action !== "synchronize") return {};
  return { before: "0".repeat(40), after: options.headSha ?? "1".repeat(40) };
}

function commentPayload(
  options: { issueNumber?: number; isPullRequest?: boolean; body?: string } = {},
) {
  return {
    action: "created",
    installation: { id: 42 },
    repository: { id: 123, full_name: REPO },
    sender: { login: RUNNER, type: "User" },
    issue: {
      number: options.issueNumber ?? 5,
      title: "PR",
      body: "PR body",
      html_url: `https://github.test/${REPO}/issues/${options.issueNumber ?? 5}`,
      user: { login: RUNNER },
      labels: [],
      ...(options.isPullRequest === true ? { pull_request: {} } : {}),
    },
    comment: {
      id: 99,
      body: options.body ?? "@forge fix it",
      html_url: `https://github.test/${REPO}/issues/${options.issueNumber ?? 5}#issuecomment-99`,
      user: { login: RUNNER },
    },
  };
}

function labelPayload(number: number, draft = false): Record<string, unknown> {
  return {
    ...prPayload({ action: "labeled", number, draft }),
    label: { name: "device:win" },
  };
}

interface ReceiptRow {
  id: string;
  delivery_id: string;
  status: string;
  drop_reason: string | null;
}

function receiptByDelivery(ctx: TestContext, deliveryId: string): ReceiptRow {
  const row = ctx.sql.one<ReceiptRow>(
    "SELECT id, delivery_id, status, drop_reason FROM receipts WHERE delivery_id = ?",
    deliveryId,
  );
  if (row === undefined) throw new Error(`no receipt for ${deliveryId}`);
  return row;
}

async function ingestAndProcess(
  ctx: TestContext,
  deliveryId: string,
  eventName: string,
  payload: Record<string, unknown>,
): Promise<ReceiptRow> {
  const result = ingest(ctx, {
    deliveryId,
    eventName,
    signatureHash: `sig-${deliveryId}`,
    payload,
  });
  expect(result.status).toBe("accepted");
  await processReceipt(ctx, receiptByDelivery(ctx, deliveryId).id);
  return receiptByDelivery(ctx, deliveryId);
}

function runBy(ctx: TestContext, itemNumber: number, repo = REPO) {
  return ctx.sql.one<{
    id: string;
    status: string;
    error: string | null;
    reaction_id: number | null;
    reaction_content: string | null;
  }>(
    "SELECT id, status, error, reaction_id, reaction_content FROM trigger_runs " +
      "WHERE repo_full_name = ? AND item_number = ? AND trigger_name = 'review'",
    repo,
    itemNumber,
  );
}

function runById(ctx: TestContext, id: string) {
  return ctx.sql.one<{
    id: string;
    status: string;
    error: string | null;
    reaction_id: number | null;
    reaction_content: string | null;
  }>("SELECT id, status, error, reaction_id, reaction_content FROM trigger_runs WHERE id = ?", id);
}

function githubCalls(ctx: TestContext, method: string): unknown[][] {
  return ctx.fakes.github.calls.filter((call) => call.method === method).map((call) => call.args);
}

function comments(ctx: TestContext): unknown[][] {
  return githubCalls(ctx, "createComment");
}

function auditRows(ctx: TestContext, action: string) {
  return ctx.sql.all<{ actor: string; target: string; detail: string | null }>(
    "SELECT actor, target, detail FROM audit_log WHERE action = ? ORDER BY id ASC",
    action,
  );
}

describe("PR closed payload parsing", () => {
  it("recognizes only closed actions and validates repo + positive integer PR number", () => {
    expect(isPullRequestClosedPayload(prPayload({ action: "closed", number: 5 }))).toBe(true);
    expect(isPullRequestClosedPayload(prPayload({ action: "reopened", number: 5 }))).toBe(false);
    expect(isPullRequestClosedPayload(null)).toBe(false);
    expect(readClosedPullRequestTarget(prPayload({ action: "closed", number: 5 }))).toEqual({
      repo: REPO,
      number: 5,
    });
    for (const number of [undefined, null, 0, -1, 1.5, "5"]) {
      expect(
        readClosedPullRequestTarget({
          ...prPayload({ action: "closed" }),
          pull_request: { number },
        }),
      ).toBeNull();
    }
    expect(
      readClosedPullRequestTarget({
        ...prPayload({ action: "closed" }),
        repository: {},
      }),
    ).toBeNull();
  });
});

describe("processReceipt: PR closed cancels automatic PR runs", () => {
  it.each([false, true])(
    "cancels a queued automatic PR run on close (merged=%s), removes 👀 and audits once without comment/-1",
    async (merged) => {
      const ctx = makeTestContext();
      seedConfig(ctx);
      seedDaemons(ctx);
      await ingestAndProcess(ctx, "d-open", "pull_request", prPayload({ action: "opened" }));
      const run = runBy(ctx, 5)!;
      expect(run.status).toBe("accepted");
      expect(run.reaction_content).toBe("eyes");

      const close = await ingestAndProcess(
        ctx,
        "d-close",
        "pull_request",
        prPayload({ action: "closed", merged }),
      );
      expect(close).toMatchObject({ status: "processed", drop_reason: null });
      expect(runById(ctx, run.id)).toMatchObject({
        status: "cancelled",
        error: "pull_request_closed",
        reaction_id: null,
        reaction_content: null,
      });
      expect(
        ctx.sql.one<{ status: string }>("SELECT status FROM step_runs WHERE run_id = ?", run.id),
      ).toEqual({ status: "cancelled" });
      expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", run.id)).toBeUndefined();
      expect(auditRows(ctx, "run.cancel_pr_closed")).toEqual([
        { actor: "github", target: run.id, detail: "{}" },
      ]);
      expect(githubCalls(ctx, "deleteReaction")).toEqual([
        [42, REPO, { kind: "issue", number: 5 }, run.reaction_id ?? 1000],
      ]);
      expect(comments(ctx)).toEqual([]);
      expect(githubCalls(ctx, "addReaction").filter((args) => args[3] === "-1")).toHaveLength(0);
      expect(ctx.sql.one("SELECT 1 FROM pending_notifications LIMIT 1")).toBeUndefined();
    },
  );

  it("ignores a close payload without a valid PR number and leaves runs untouched", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    await ingestAndProcess(ctx, "d-open", "pull_request", prPayload({ action: "opened" }));
    const run = runBy(ctx, 5)!;
    const invalid = await ingestAndProcess(ctx, "d-close-bad", "pull_request", {
      ...prPayload({ action: "closed" }),
      pull_request: { number: "5" },
    });
    expect(invalid).toMatchObject({ status: "dropped", drop_reason: "pull_request_closed" });
    expect(runById(ctx, run.id)).toMatchObject({ status: "accepted", error: null });
    expect(auditRows(ctx, "run.cancel_pr_closed")).toEqual([]);
    expect(githubCalls(ctx, "deleteReaction")).toEqual([]);
  });

  it("keeps explicit comment-mention and label-added runs on the same PR running", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    await ingestAndProcess(ctx, "d-open", "pull_request", prPayload({ action: "opened" }));
    await ingestAndProcess(
      ctx,
      "d-comment",
      "issue_comment",
      commentPayload({ issueNumber: 5, isPullRequest: true, body: "@forge explicit fix" }),
    );
    await ingestAndProcess(ctx, "d-label", "pull_request", labelPayload(5));
    const auto = runBy(ctx, 5)!;
    const commentRun = ctx.sql.one<{ id: string; status: string; error: string | null }>(
      "SELECT id, status, error FROM trigger_runs WHERE trigger_name = 'fix'",
    )!;
    const labelRun = ctx.sql.one<{ id: string; status: string; error: string | null }>(
      "SELECT id, status, error FROM trigger_runs WHERE trigger_name = 'labeled'",
    )!;

    const close = await ingestAndProcess(
      ctx,
      "d-close",
      "pull_request",
      prPayload({ action: "closed" }),
    );
    expect(close).toMatchObject({ status: "processed", drop_reason: null });
    expect(runById(ctx, auto.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(commentRun).toMatchObject({ status: "accepted", error: null });
    expect(labelRun).toMatchObject({ status: "accepted", error: null });
    expect(
      ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", commentRun.id),
    ).not.toBeUndefined();
    expect(
      ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", labelRun.id),
    ).not.toBeUndefined();
    expect(auditRows(ctx, "run.cancel_pr_closed")).toEqual([
      { actor: "github", target: auto.id, detail: "{}" },
    ]);
    // The label run shares the PR 👀, so the reaction stays for the live run.
    expect(githubCalls(ctx, "deleteReaction")).toEqual([]);
    expect(comments(ctx)).toEqual([]);
  });

  it("only affects the matching repo + PR: other PR, other repo and terminal runs stay untouched", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx, REPO);
    seedConfig(ctx, "other/repo");
    seedDaemons(ctx);
    await ingestAndProcess(ctx, "d-open-5", "pull_request", prPayload({ number: 5 }));
    await ingestAndProcess(ctx, "d-open-6", "pull_request", prPayload({ number: 6 }));
    await ingestAndProcess(ctx, "d-open-7", "pull_request", prPayload({ number: 7 }));
    await ingestAndProcess(
      ctx,
      "d-open-other",
      "pull_request",
      prPayload({ number: 5, repo: "other/repo", repoId: 456 }),
    );
    const run5 = runBy(ctx, 5)!;
    const run6 = runBy(ctx, 6)!;
    const run7 = runBy(ctx, 7)!;
    const otherRun = runBy(ctx, 5, "other/repo")!;
    // Make #7 terminal before the close.
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded', error = NULL WHERE id = ?", run7.id);

    const close = await ingestAndProcess(
      ctx,
      "d-close-5",
      "pull_request",
      prPayload({ number: 5, action: "closed" }),
    );
    expect(close).toMatchObject({ status: "processed", drop_reason: null });
    expect(runById(ctx, run5.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(runById(ctx, run6.id)).toMatchObject({ status: "accepted", error: null });
    expect(runById(ctx, otherRun.id)).toMatchObject({ status: "accepted", error: null });
    expect(runById(ctx, run7.id)).toMatchObject({ status: "succeeded", error: null });
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, REPO, { kind: "issue", number: 5 }, run5.reaction_id ?? 1000],
    ]);
    expect(auditRows(ctx, "run.cancel_pr_closed")).toEqual([
      { actor: "github", target: run5.id, detail: "{}" },
    ]);
  });

  it("cancels a debounce-waiting automatic run and removes its wakeup/step", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    await ingestAndProcess(
      ctx,
      "d-sync",
      "pull_request",
      prPayload({
        action: "synchronize",
        number: 5,
        headSha: "1".repeat(40),
        updatedAt: new Date(ctx.now()).toISOString(),
      }),
    );
    const run = ctx.sql.one<{
      id: string;
      status: string;
      debounce_until: number | null;
      reaction_id: number | null;
    }>(
      "SELECT id, status, debounce_until, reaction_id FROM trigger_runs WHERE trigger_name = 'pushed'",
    )!;
    expect(run.status).toBe("accepted");
    expect(run.debounce_until).toBe(ctx.now() + 30_000);

    await ingestAndProcess(
      ctx,
      "d-close",
      "pull_request",
      prPayload({ action: "closed", number: 5 }),
    );
    const cancelled = runById(ctx, run.id)!;
    expect(cancelled).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
      reaction_content: null,
    });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", run.id)).toBeUndefined();
    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM step_runs WHERE run_id = ?", run.id),
    ).toEqual({ status: "cancelled" });
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, REPO, { kind: "issue", number: 5 }, run.reaction_id ?? 1000],
    ]);
  });

  it("runs the close before repo-disable/loop guard, ignores invalid numbers and is idempotent across redelivery/replay/concurrency", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    await ingestAndProcess(ctx, "d-open", "pull_request", prPayload({ action: "opened" }));
    const run = runBy(ctx, 5)!;
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 123, ?, 0)",
      REPO,
    );

    // Two distinct close deliveries processed concurrently; PR body contains
    // the loop-guard marker and the repo is disabled, yet the close still runs.
    const closePayload = prPayload({
      action: "closed",
      number: 5,
      body: `closing ${HUB_REPLY_MARKER}`,
    });
    ingest(ctx, {
      deliveryId: "d-close-a",
      eventName: "pull_request",
      signatureHash: "sig-d-close-a",
      payload: closePayload,
    });
    ingest(ctx, {
      deliveryId: "d-close-b",
      eventName: "pull_request",
      signatureHash: "sig-d-close-b",
      payload: closePayload,
    });
    const receiptA = receiptByDelivery(ctx, "d-close-a");
    const receiptB = receiptByDelivery(ctx, "d-close-b");
    await Promise.all([processReceipt(ctx, receiptA.id), processReceipt(ctx, receiptB.id)]);

    const receipts = [receiptByDelivery(ctx, "d-close-a"), receiptByDelivery(ctx, "d-close-b")];
    expect(receipts.map((row) => row.status).sort()).toEqual(["dropped", "processed"]);
    expect(receipts.find((row) => row.status === "dropped")?.drop_reason).toBe(
      "pull_request_closed",
    );
    expect(runById(ctx, run.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(auditRows(ctx, "run.cancel_pr_closed")).toHaveLength(1);
    expect(githubCalls(ctx, "deleteReaction")).toHaveLength(1);
    expect(comments(ctx)).toEqual([]);

    // Panel replay and GitHub redelivery change nothing and do not double-cancel.
    const processedReceipt = receipts.find((row) => row.status === "processed")!;
    expect(replayReceipt(ctx, processedReceipt.id)).toBe(true);
    await processReceipt(ctx, processedReceipt.id);
    expect(receiptByDelivery(ctx, processedReceipt.delivery_id)).toMatchObject({
      status: "dropped",
      drop_reason: "pull_request_closed",
    });
    expect(
      ingest(ctx, {
        deliveryId: processedReceipt.delivery_id,
        eventName: "pull_request",
        payload: closePayload,
      }).status,
    ).toBe("duplicate");
    expect(auditRows(ctx, "run.cancel_pr_closed")).toHaveLength(1);
    expect(githubCalls(ctx, "deleteReaction")).toHaveLength(1);
    expect(ctx.sql.one("SELECT 1 FROM pending_work LIMIT 1")).toBeUndefined();
  });

  it("a run accepted after the close is not affected; reopening does nothing", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    const close = await ingestAndProcess(
      ctx,
      "d-close-empty",
      "pull_request",
      prPayload({ action: "closed", number: 5 }),
    );
    expect(close).toMatchObject({ status: "dropped", drop_reason: "pull_request_closed" });
    const reopened = await ingestAndProcess(
      ctx,
      "d-reopen",
      "pull_request",
      prPayload({ action: "reopened", number: 5 }),
    );
    expect(reopened).toMatchObject({ status: "dropped", drop_reason: "no_match" });
    expect(runBy(ctx, 5)).toBeUndefined();

    const late = await ingestAndProcess(
      ctx,
      "d-late-open",
      "pull_request",
      prPayload({ action: "opened", number: 5 }),
    );
    expect(late).toMatchObject({ status: "processed", drop_reason: null });
    expect(runBy(ctx, 5)).toMatchObject({ status: "accepted", error: null });
  });
});

function ciPayload(): Record<string, unknown> {
  return {
    action: "completed",
    installation: { id: 42 },
    repository: { id: 123, full_name: REPO },
    sender: { login: "rerunner", type: "User" },
    workflow_run: {
      id: 987654321,
      event: "pull_request",
      name: "CI",
      status: "completed",
      conclusion: "failure",
      head_branch: "feature",
      head_sha: CI_HEAD_SHA,
      html_url: "https://github.test/owner/repo/actions/runs/987654321",
      run_attempt: 1,
      run_number: 88,
      workflow_id: 123456,
      path: ".github/workflows/ci.yml",
      head_repository: {
        full_name: "forker/repo",
        owner: { login: "forker", type: "User" },
      },
      pull_requests: [],
    },
  };
}

function ciPrDetails(draft: boolean): GitHubPullRequestDetails {
  return {
    number: 590,
    title: "Fix the analyzer",
    body: "PR body",
    htmlUrl: "https://github.test/owner/repo/pull/590",
    authorLogin: "forker",
    authorAssociation: "CONTRIBUTOR",
    draft,
    state: "open",
    headSha: CI_HEAD_SHA,
    headRef: "feature",
    headRepoFullName: "forker/repo",
    raw: {
      number: 590,
      title: "Fix the analyzer",
      body: "PR body",
      html_url: "https://github.test/owner/repo/pull/590",
      user: { login: "forker", type: "User" },
      author_association: "CONTRIBUTOR",
      draft,
      state: "open",
      labels: [],
      head: {
        ref: "feature",
        sha: CI_HEAD_SHA,
        repo: { full_name: "forker/repo" },
      },
    },
  };
}

describe("processReceipt: draft pull requests and converted_to_draft", () => {
  it("drops draft opened and synchronize events with draft_pull_request and no side effects", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);

    const opened = await ingestAndProcess(
      ctx,
      "d-draft-open",
      "pull_request",
      prPayload({ action: "opened", number: 5, draft: true }),
    );
    expect(opened).toMatchObject({ status: "dropped", drop_reason: "draft_pull_request" });

    const synced = await ingestAndProcess(
      ctx,
      "d-draft-sync",
      "pull_request",
      prPayload({
        action: "synchronize",
        number: 5,
        draft: true,
        headSha: "2".repeat(40),
        updatedAt: new Date(ctx.now()).toISOString(),
      }),
    );
    expect(synced).toMatchObject({ status: "dropped", drop_reason: "draft_pull_request" });
    expect(ctx.sql.one<{ c: number }>("SELECT COUNT(*) AS c FROM trigger_runs")?.c ?? 0).toBe(0);
    expect(ctx.sql.one("SELECT 1 FROM wakeups LIMIT 1")).toBeUndefined();
    expect(ctx.fakes.github.calls).toEqual([]);
  });

  it("drops CI failure for a draft PR using the fetched draft flag", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    ctx.fakes.github.results.pullRequests = [ciPrDetails(true)];

    const receipt = await ingestAndProcess(ctx, "d-ci-draft", "workflow_run", ciPayload());

    expect(receipt).toMatchObject({ status: "dropped", drop_reason: "draft_pull_request" });
    expect(ctx.sql.one<{ c: number }>("SELECT COUNT(*) AS c FROM trigger_runs")?.c ?? 0).toBe(0);
    expect(githubCalls(ctx, "addReaction")).toEqual([]);
    expect(githubCalls(ctx, "createComment")).toEqual([]);
    expect(githubCalls(ctx, "deleteReaction")).toEqual([]);
  });

  it("ready_for_review runs pull_request_created triggers too, and review_dedup keeps one run per head SHA", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx, REPO, { reviewDedup: true });
    seedDaemons(ctx);

    const draftOpen = await ingestAndProcess(
      ctx,
      "d-draft-ready-open",
      "pull_request",
      prPayload({ action: "opened", number: 5, draft: true, headSha: "3".repeat(40) }),
    );
    expect(draftOpen).toMatchObject({ status: "dropped", drop_reason: "draft_pull_request" });
    expect(ctx.sql.one<{ c: number }>("SELECT COUNT(*) AS c FROM trigger_runs")?.c ?? 0).toBe(0);

    const ready = await ingestAndProcess(
      ctx,
      "d-ready-1",
      "pull_request",
      prPayload({ action: "ready_for_review", number: 5, draft: false, headSha: "3".repeat(40) }),
    );
    expect(ready).toMatchObject({ status: "processed", drop_reason: null });
    const triggerNames = ctx.sql
      .all<{ trigger_name: string }>("SELECT trigger_name FROM trigger_runs ORDER BY trigger_name")
      .map((row) => row.trigger_name);
    expect(triggerNames).toEqual(["ready", "review"]);
    expect(runBy(ctx, 5)).toMatchObject({ status: "accepted", error: null });

    const again = await ingestAndProcess(
      ctx,
      "d-ready-2",
      "pull_request",
      prPayload({
        action: "ready_for_review",
        number: 5,
        draft: false,
        headSha: "3".repeat(40),
        title: "Add the thing (edited)",
      }),
    );
    expect(again).toMatchObject({ status: "processed", drop_reason: null });
    expect(
      ctx.sql.all<{ trigger_name: string }>(
        "SELECT trigger_name FROM trigger_runs ORDER BY trigger_name",
      ),
    ).toHaveLength(2);

    // Non-draft opened still creates the normal review run.
    const normal = await ingestAndProcess(
      ctx,
      "d-normal-open",
      "pull_request",
      prPayload({ action: "opened", number: 6, draft: false, headSha: "4".repeat(40) }),
    );
    expect(normal).toMatchObject({ status: "processed", drop_reason: null });
    expect(runBy(ctx, 6)).toMatchObject({ status: "accepted", error: null });
  });

  it("explicit comment mentions and label-added triggers still run on draft PRs", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);

    await ingestAndProcess(
      ctx,
      "d-draft-open",
      "pull_request",
      prPayload({ action: "opened", number: 5, draft: true }),
    );
    const comment = await ingestAndProcess(
      ctx,
      "d-draft-comment",
      "issue_comment",
      commentPayload({ issueNumber: 5, isPullRequest: true, body: "@forge draft fix" }),
    );
    const label = await ingestAndProcess(
      ctx,
      "d-draft-label",
      "pull_request",
      labelPayload(5, true),
    );
    expect(comment).toMatchObject({ status: "processed", drop_reason: null });
    expect(label).toMatchObject({ status: "processed", drop_reason: null });
    expect(
      ctx.sql.one<{ status: string; error: string | null }>(
        "SELECT status, error FROM trigger_runs WHERE trigger_name = 'fix'",
      ),
    ).toEqual({ status: "accepted", error: null });
    expect(
      ctx.sql.one<{ status: string; error: string | null }>(
        "SELECT status, error FROM trigger_runs WHERE trigger_name = 'labeled'",
      ),
    ).toEqual({ status: "accepted", error: null });
  });

  it("converted_to_draft cancels an unfinished automatic run with pull_request_converted_to_draft and no comment/-1", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemons(ctx);
    expect(readPullRequestCancelAction({ action: "converted_to_draft" })).toBe(
      "converted_to_draft",
    );
    expect(isPullRequestCancellationPayload({ action: "converted_to_draft" })).toBe(true);

    await ingestAndProcess(
      ctx,
      "d-open",
      "pull_request",
      prPayload({ action: "opened", number: 5 }),
    );
    const run = runBy(ctx, 5)!;
    const receipt = await ingestAndProcess(
      ctx,
      "d-convert",
      "pull_request",
      prPayload({ action: "converted_to_draft", number: 5 }),
    );
    expect(receipt).toMatchObject({ status: "processed", drop_reason: null });
    expect(runById(ctx, run.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_converted_to_draft",
      reaction_content: null,
      reaction_id: null,
    });
    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM step_runs WHERE run_id = ?", run.id),
    ).toEqual({ status: "cancelled" });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", run.id)).toBeUndefined();
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, REPO, { kind: "issue", number: 5 }, run.reaction_id ?? 1000],
    ]);
    expect(comments(ctx)).toEqual([]);
    expect(githubCalls(ctx, "addReaction").filter((args) => args[3] === "-1")).toHaveLength(0);
    expect(auditRows(ctx, "run.cancel_pr_closed")).toEqual([
      { actor: "github", target: run.id, detail: "{}" },
    ]);

    const empty = await ingestAndProcess(
      ctx,
      "d-convert-empty",
      "pull_request",
      prPayload({ action: "converted_to_draft", number: 9 }),
    );
    expect(empty).toMatchObject({
      status: "dropped",
      drop_reason: "pull_request_converted_to_draft",
    });
  });
});
