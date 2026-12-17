import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { saveConfig } from "../config/store";
import { ingest } from "./ingest";
import { comparePush, processReceipt, readPushOrder, replayReceipt } from "./process";
import { executionIdFor } from "./ids";
import { routeRun } from "./routing";
import { compileConfig } from "../config/compile";
import { normalizeGitHubEvent } from "../github/events";
import { HUB_REPLY_MARKER, rejectionNotice } from "./replies";
import type { InvocationRejection } from "../github/invocation";
import type { GitHubPullRequestDetails } from "../github/types";

interface HubYamlOptions {
  candidates?: string[];
  routingDefault?: string;
  autoEnabled?: boolean;
  startupTimeout?: string;
  includeReview?: boolean;
  triggerName?: string;
  on?: string;
  filters?: Record<string, unknown>;
  debounce?: string;
  reviewDedup?: boolean;
}

function hubYaml(options: HubYamlOptions = {}): string {
  const candidates = options.candidates ?? ["linux", "win"];
  const triggers: Record<string, unknown>[] = [
    {
      name: options.triggerName ?? "fix",
      on: options.on ?? "github.issue_comment_created",
      max_runtime: "2h",
      filters: options.filters ?? { pattern: "@forge", from_users: ["me"] },
      ...(options.debounce !== undefined ? { debounce: options.debounce } : {}),
      ...(options.reviewDedup === true ? { review_dedup: true } : {}),
      routing: {
        input: "device",
        label_prefix: "device:",
        candidates,
        default: options.routingDefault ?? candidates[0] ?? "linux",
        auto: { enabled: options.autoEnabled ?? true, min_confidence: 0.6 },
      },
      steps: [
        {
          id: "fix",
          environment: "${{ routing.environment }}",
          max_runtime: "2h",
          idle_timeout: "20m",
          startup_timeout: options.startupTimeout ?? "30m",
          agent: { provider: "claude", model: "sonnet" },
          prompt: [{ text: "Fix it" }],
          github: { permissions: { contents: "write", issues: "write" } },
        },
      ],
    },
  ];
  if (options.includeReview === true) {
    triggers.push({
      name: "review",
      on: "github.pull_request_created",
      max_runtime: "1h",
      review_dedup: true,
      filters: { from_users: ["me"] },
      steps: [
        {
          id: "review",
          environment: "linux",
          max_runtime: "30m",
          idle_timeout: "10m",
          startup_timeout: "30m",
          agent: { provider: "claude", mode: "plan" },
          prompt: [{ text: "Review it" }],
        },
      ],
    });
  }
  return stringify({
    repo: "owner/repo",
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: "/home/me/src/repo",
        profile: "Ubuntu, main dev machine",
      },
      {
        name: "win",
        kind: "daemon",
        daemon: "win-box",
        cwd: "D:\\src\\repo",
        profile: "Windows 11, MSVC and PowerShell",
      },
    ],
    triggers,
  });
}

function seedConfig(ctx: TestContext, yaml: string = hubYaml()): void {
  const result = saveConfig(ctx, { yaml, author: "me", baseVersion: null });
  if (!result.ok) throw new Error(`seed config failed: ${JSON.stringify(result)}`);
}

function seedDaemon(ctx: TestContext, slug: string, id: string, connected: boolean): void {
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, name, permissions, credential_verifier, status, " +
      "generation, max_concurrent, connected, created_at) VALUES (?, ?, ?, ?, ?, 'active', 1, 1, ?, ?)",
    id,
    slug,
    slug,
    JSON.stringify(["hub.execute"]),
    `verifier-${slug}`,
    connected ? 1 : 0,
    ctx.now(),
  );
  if (connected) ctx.fakes.sockets.setConnected(id);
}

function seedBothDaemons(ctx: TestContext, connected: boolean): void {
  seedDaemon(ctx, "linux-box", "daemon-linux", connected);
  seedDaemon(ctx, "win-box", "daemon-win", connected);
}

interface IssueCommentOptions {
  body?: string;
  sender?: string;
  labels?: string[];
  repo?: string;
  issueNumber?: number;
  commentId?: number;
}

function issueCommentPayload(options: IssueCommentOptions = {}): Record<string, unknown> {
  const sender = options.sender ?? "me";
  return {
    action: "created",
    installation: { id: 42 },
    repository: { id: 123, full_name: options.repo ?? "owner/repo" },
    sender: { login: sender, type: "User" },
    issue: {
      number: options.issueNumber ?? 7,
      title: "Path bug",
      body: "Something is broken",
      html_url: "https://github.test/owner/repo/issues/7",
      user: { login: "me" },
      labels: (options.labels ?? []).map((name) => ({ name })),
    },
    comment: {
      id: options.commentId ?? 99,
      body: options.body ?? "@forge fix it",
      html_url: "https://github.test/owner/repo/issues/7#issuecomment-99",
      user: { login: sender },
    },
  };
}

function pullRequestPayload(headSha: string): Record<string, unknown> {
  return {
    action: "opened",
    installation: { id: 42 },
    repository: { id: 123, full_name: "owner/repo" },
    sender: { login: "me", type: "User" },
    pull_request: {
      number: 5,
      title: "Add thing",
      body: "PR body",
      html_url: "https://github.test/owner/repo/pull/5",
      user: { login: "me" },
      draft: false,
      head: { sha: headSha, ref: "feat" },
      labels: [],
    },
  };
}

interface ReceiptRow {
  id: string;
  status: string;
  drop_reason: string | null;
}

function receiptByDelivery(ctx: TestContext, deliveryId: string): ReceiptRow {
  const row = ctx.sql.one<ReceiptRow>(
    "SELECT id, status, drop_reason FROM receipts WHERE delivery_id = ?",
    deliveryId,
  );
  if (row === undefined) throw new Error(`no receipt for ${deliveryId}`);
  return row;
}

function freshReceipt(ctx: TestContext, deliveryId: string): ReceiptRow {
  return receiptByDelivery(ctx, deliveryId);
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
  return freshReceipt(ctx, deliveryId);
}

function count(ctx: TestContext, table: string): number {
  return ctx.sql.one<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)?.c ?? 0;
}

interface RunRow {
  id: string;
  trigger_name: string;
  status: string;
  prompt: string;
  inputs: string;
  context: string;
  config_version: number;
  startup_deadline_at: number | null;
  queued_notice_sent: number;
}

function onlyRun(ctx: TestContext): RunRow {
  const row = ctx.sql.one<RunRow>(
    "SELECT id, trigger_name, status, prompt, inputs, context, config_version, startup_deadline_at, queued_notice_sent " +
      "FROM trigger_runs ORDER BY created_at ASC LIMIT 1",
  );
  if (row === undefined) throw new Error("expected a trigger run");
  return row;
}

interface DecisionRow {
  source: string;
  environment: string;
  daemon_slug: string;
  confidence: number | null;
  reason: string | null;
  model: string | null;
}

function decisionFor(ctx: TestContext, runId: string): DecisionRow {
  const row = ctx.sql.one<DecisionRow>(
    "SELECT source, environment, daemon_slug, confidence, reason, model FROM routing_decisions WHERE run_id = ?",
    runId,
  );
  if (row === undefined) throw new Error("expected a routing decision");
  return row;
}

function githubCalls(ctx: TestContext, method: string): unknown[][] {
  return ctx.fakes.github.calls.filter((call) => call.method === method).map((call) => call.args);
}

function commentBodies(ctx: TestContext): string[] {
  return githubCalls(ctx, "createComment").map((args) => String(args[3]));
}

describe("processReceipt: happy path and drops", () => {
  it("creates run, decision, step_runs and wakeup, and posts 👀", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, true);

    const receipt = await ingestAndProcess(
      ctx,
      "d-1",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=win fix the path" }),
    );
    expect(receipt.status).toBe("processed");
    expect(count(ctx, "pending_work")).toBe(0);

    const run = onlyRun(ctx);
    expect(run).toMatchObject({ trigger_name: "fix", status: "accepted", config_version: 1 });
    // Prompt is the full raw comment, wake word included.
    expect(run.prompt).toBe("@forge device=win fix the path");
    expect(JSON.parse(run.inputs) as Record<string, unknown>).toEqual({ device: "win" });
    const context = JSON.parse(run.context) as Record<string, unknown>;
    expect(context).toMatchObject({
      repo: "owner/repo",
      number: 7,
      title: "Path bug",
      actor: "me",
      isPullRequest: false,
    });
    expect(String(context["contextText"])).toContain("Path bug");
    expect(run.startup_deadline_at).toBe(ctx.now() + 30 * 60_000);

    expect(decisionFor(ctx, run.id)).toMatchObject({
      source: "explicit",
      environment: "win",
      daemon_slug: "win-box",
    });

    const step = ctx.sql.one<{ id: string; execution_id: string; status: string }>(
      "SELECT id, execution_id, status FROM step_runs WHERE run_id = ?",
      run.id,
    );
    expect(step?.status).toBe("pending");
    expect(step?.execution_id).toBe(await executionIdFor(run.id, 1, "fix", step!.id));

    const wakeup = ctx.sql.one<{ waiting_for_daemon_id: string | null; available_at: number }>(
      "SELECT waiting_for_daemon_id, available_at FROM wakeups WHERE run_id = ?",
      run.id,
    );
    expect(wakeup).toMatchObject({
      waiting_for_daemon_id: "daemon-win",
      available_at: ctx.now(),
    });

    const reactions = githubCalls(ctx, "addReaction");
    expect(reactions).toHaveLength(1);
    expect(reactions[0]).toEqual([42, "owner/repo", { kind: "comment", id: 99 }, "eyes"]);
    // Explicit routing posts no routing notice, and process never dispatches.
    expect(commentBodies(ctx)).toEqual([]);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([]);
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
  });

  it("keeps the whole comment as prompt, including text before a contains wake word and the signature", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx, hubYaml({ filters: { contains: "!ask", from_users: ["me"] } }));
    seedBothDaemons(ctx, true);

    const body = "背景：请看 README 和路由代码\n!ask device=win 帮我查一下\n\n-- 来自手机";
    const receipt = await ingestAndProcess(
      ctx,
      "d-contains",
      "issue_comment",
      issueCommentPayload({ body }),
    );
    expect(receipt.status).toBe("processed");

    const run = onlyRun(ctx);
    expect(run.prompt).toBe(body);
    expect(JSON.parse(run.inputs) as Record<string, unknown>).toEqual({ device: "win" });
    expect(decisionFor(ctx, run.id)).toMatchObject({ environment: "win", daemon_slug: "win-box" });
  });

  it("drops hub_reply, no_project, and no_match receipts", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);

    const hubReply = await ingestAndProcess(
      ctx,
      "d-hub",
      "issue_comment",
      issueCommentPayload({ body: `@forge fix it ${HUB_REPLY_MARKER}` }),
    );
    expect(hubReply).toMatchObject({ status: "dropped", drop_reason: "hub_reply" });

    const noProject = await ingestAndProcess(
      ctx,
      "d-np",
      "issue_comment",
      issueCommentPayload({ repo: "other/repo" }),
    );
    expect(noProject).toMatchObject({ status: "dropped", drop_reason: "no_project" });

    const noMatch = await ingestAndProcess(
      ctx,
      "d-nm",
      "issue_comment",
      issueCommentPayload({ body: "just chatting, no mention" }),
    );
    expect(noMatch).toMatchObject({ status: "dropped", drop_reason: "no_match" });

    expect(count(ctx, "trigger_runs")).toBe(0);
    expect(count(ctx, "pending_work")).toBe(0);
  });

  it("default-denies a sender outside from_users", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    const receipt = await ingestAndProcess(
      ctx,
      "d-stranger",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it", sender: "stranger" }),
    );
    expect(receipt).toMatchObject({ status: "dropped", drop_reason: "no_match" });
    expect(count(ctx, "trigger_runs")).toBe(0);
  });

  it("device=foo posts a rejection listing the choices and creates no run", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    const receipt = await ingestAndProcess(
      ctx,
      "d-foo",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=foo fix it" }),
    );
    expect(receipt.status).toBe("dropped");
    expect(count(ctx, "trigger_runs")).toBe(0);

    const bodies = commentBodies(ctx);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("input device must be one of the declared choices");
    expect(bodies[0]).toContain("linux");
    expect(bodies[0]).toContain("win");
    expect(bodies[0]).toContain("⚙️ System notice");
    expect(bodies[0]!.endsWith(HUB_REPLY_MARKER)).toBe(true);
    expect(githubCalls(ctx, "addReaction")).toHaveLength(0);
  });
});

describe("processReceipt: routing chain", () => {
  it("routes by device: label before AI", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "linux", confidence: 0.99, reason: "ai", model: "fake" },
    });
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    await ingestAndProcess(
      ctx,
      "d-label",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it", labels: ["device:win"] }),
    );
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
    expect(decisionFor(ctx, onlyRun(ctx).id)).toMatchObject({
      source: "label",
      environment: "win",
      daemon_slug: "win-box",
    });
    expect(commentBodies(ctx)).toEqual([]);
  });

  it("single candidate never calls AI", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
    });
    seedConfig(ctx, hubYaml({ candidates: ["linux"] }));
    seedBothDaemons(ctx, true);
    await ingestAndProcess(
      ctx,
      "d-single",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it" }),
    );
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
    expect(decisionFor(ctx, onlyRun(ctx).id)).toMatchObject({
      source: "single",
      environment: "linux",
      daemon_slug: "linux-box",
    });
  });

  it("AI path picks win and posts a reroutable routing notice", async () => {
    const ctx = makeTestContext({
      classifierResult: {
        device: "win",
        confidence: 0.9,
        reason: "PowerShell mentioned",
        model: "fake-model",
      },
    });
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    await ingestAndProcess(
      ctx,
      "d-ai",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix the PowerShell path issue" }),
    );

    expect(ctx.fakes.classifier.inputs).toHaveLength(1);
    const classifyInput = ctx.fakes.classifier.inputs[0]!;
    expect(classifyInput.candidates.map((c) => c.name)).toEqual(["linux", "win"]);
    expect(classifyInput.candidates.map((c) => c.queueDepth)).toEqual([0, 0]);
    expect(classifyInput.title).toBe("Path bug");

    expect(decisionFor(ctx, onlyRun(ctx).id)).toMatchObject({
      source: "ai",
      environment: "win",
      daemon_slug: "win-box",
      confidence: 0.9,
      model: "fake-model",
    });

    const bodies = commentBodies(ctx);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("win");
    expect(bodies[0]).toContain("PowerShell mentioned");
    expect(bodies[0]).toContain("0.9");
    expect(bodies[0]).toContain("device=<name>");
    expect(bodies[0]).toContain("⚙️ System notice");
    expect(bodies[0]!.endsWith(HUB_REPLY_MARKER)).toBe(true);
  });

  it("AI low confidence falls back to the default device", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.3, reason: "weak signal", model: "fake" },
    });
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    await ingestAndProcess(
      ctx,
      "d-ai-low",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it" }),
    );
    const decision = decisionFor(ctx, onlyRun(ctx).id);
    expect(decision).toMatchObject({
      source: "default",
      environment: "linux",
      daemon_slug: "linux-box",
      confidence: 0.3,
    });
    expect(decision.reason).toContain("fallback");
    expect(commentBodies(ctx)).toHaveLength(1);
    expect(commentBodies(ctx)[0]).toContain("default");
  });

  it("AI unsure falls back to the default device", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "unsure", confidence: 0, reason: "no signal", model: "fake" },
    });
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    await ingestAndProcess(
      ctx,
      "d-ai-unsure",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it" }),
    );
    expect(decisionFor(ctx, onlyRun(ctx).id)).toMatchObject({
      source: "default",
      environment: "linux",
    });
    expect(ctx.fakes.classifier.inputs).toHaveLength(1);
  });

  it("all candidates offline go to the default without calling AI", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
    });
    seedConfig(ctx);
    seedBothDaemons(ctx, false);
    await ingestAndProcess(
      ctx,
      "d-offline",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix the PowerShell thing" }),
    );
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
    expect(decisionFor(ctx, onlyRun(ctx).id)).toMatchObject({
      source: "default",
      environment: "linux",
      daemon_slug: "linux-box",
    });
  });

  it("reprocessing and replaying reuse the decision: AI once, one run, one notice set", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.9, reason: "PowerShell", model: "fake" },
    });
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    const receipt = await ingestAndProcess(
      ctx,
      "d-replay",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix the PowerShell thing" }),
    );
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(ctx.fakes.classifier.inputs).toHaveLength(1);

    // Direct reprocess.
    await processReceipt(ctx, receipt.id);
    // Panel-style replay: re-queue pending work, then process again.
    expect(replayReceipt(ctx, receipt.id)).toBe(true);
    expect(count(ctx, "pending_work")).toBe(1);
    await processReceipt(ctx, receipt.id);

    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(count(ctx, "step_runs")).toBe(1);
    expect(count(ctx, "routing_decisions")).toBe(1);
    expect(count(ctx, "wakeups")).toBe(1);
    expect(ctx.fakes.classifier.inputs).toHaveLength(1);
    expect(githubCalls(ctx, "addReaction")).toHaveLength(1);
    expect(commentBodies(ctx)).toHaveLength(1);
    expect(freshReceipt(ctx, "d-replay").status).toBe("processed");
  });
});

describe("processReceipt: explicit reroute cancels a never-dispatched run (R1)", () => {
  interface FullRunRow {
    id: string;
    status: string;
    error: string | null;
    comment_id: number | null;
    item_number: number | null;
  }

  function runByCommentId(ctx: TestContext, commentId: number): FullRunRow {
    const row = ctx.sql.one<FullRunRow>(
      "SELECT id, status, error, comment_id, item_number FROM trigger_runs WHERE comment_id = ?",
      commentId,
    );
    if (row === undefined) throw new Error(`no run for comment ${commentId}`);
    return row;
  }

  function wakeupFor(
    ctx: TestContext,
    runId: string,
  ): { waiting_for_daemon_id: string | null } | undefined {
    return ctx.sql.one<{ waiting_for_daemon_id: string | null }>(
      "SELECT waiting_for_daemon_id FROM wakeups WHERE run_id = ?",
      runId,
    );
  }

  it("offline-queued run is superseded by a later device=win comment", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, false); // every candidate offline -> run queues on the default

    await ingestAndProcess(
      ctx,
      "d-reroute-1",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it", commentId: 99 }),
    );
    const oldRun = runByCommentId(ctx, 99);
    expect(oldRun.status).toBe("accepted");
    expect(wakeupFor(ctx, oldRun.id)).toMatchObject({ waiting_for_daemon_id: "daemon-linux" });
    expect(count(ctx, "executions")).toBe(0);

    // Reroute: explicit device=win on the same issue, same trigger.
    await ingestAndProcess(
      ctx,
      "d-reroute-2",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=win fix it", commentId: 100 }),
    );

    const oldAfter = runByCommentId(ctx, 99);
    expect(oldAfter.status).toBe("rejected");
    expect(oldAfter.error).toBe("superseded by reroute");
    expect(wakeupFor(ctx, oldAfter.id)).toBeUndefined();

    const newRun = runByCommentId(ctx, 100);
    expect(newRun.status).toBe("accepted");
    expect(newRun.item_number).toBe(7);
    expect(decisionFor(ctx, newRun.id)).toMatchObject({
      source: "explicit",
      environment: "win",
      daemon_slug: "win-box",
    });
    expect(wakeupFor(ctx, newRun.id)).toMatchObject({ waiting_for_daemon_id: "daemon-win" });
    expect(count(ctx, "trigger_runs")).toBe(2);

    // Exactly one notice: the cancellation, with the hub reply marker.
    const bodies = commentBodies(ctx);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("cancelled");
    expect(bodies[0]).toContain("rerouted as requested");
    expect(bodies[0]!.endsWith(HUB_REPLY_MARKER)).toBe(true);

    // Reaction lifecycle for the superseded (rejected) run: its 👀 (first
    // fake reaction id, 1000, on comment 99) is deleted and replaced 👎.
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, 1000],
    ]);
    expect(githubCalls(ctx, "addReaction").filter((args) => args[3] === "-1")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, "-1"],
    ]);
    expect(runByCommentId(ctx, 99)).toMatchObject({ status: "rejected" });
    const superseded = ctx.sql.one<{ reaction_content: string | null }>(
      "SELECT reaction_content FROM trigger_runs WHERE comment_id = 99",
    );
    expect(superseded?.reaction_content).toBe("-1");
    expect(
      ctx.sql.one<{ status: string }>(
        "SELECT status FROM pending_notifications WHERE run_id = ? AND type = 'terminal_reaction'",
        oldAfter.id,
      )?.status,
    ).toBe("delivered");
  });

  it("a repeat explicit comment for the SAME device is a separate queued task, not a reroute", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, false);

    await ingestAndProcess(
      ctx,
      "d-same-1",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=linux first task", commentId: 301 }),
    );
    await ingestAndProcess(
      ctx,
      "d-same-2",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=linux second task", commentId: 302 }),
    );

    expect(runByCommentId(ctx, 301).status).toBe("accepted");
    expect(runByCommentId(ctx, 302).status).toBe("accepted");
    expect(count(ctx, "trigger_runs")).toBe(2);
    expect(count(ctx, "wakeups")).toBe(2);
    expect(commentBodies(ctx).some((body) => body.includes("cancelled"))).toBe(false);
  });

  it("a run that was already dispatched (has an execution row) is not cancelled", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, true);

    await ingestAndProcess(
      ctx,
      "d-dispatched-1",
      "issue_comment",
      issueCommentPayload({ body: "@forge fix it", commentId: 201 }),
    );
    const oldRun = runByCommentId(ctx, 201);
    expect(oldRun.status).toBe("accepted");
    const step = ctx.sql.one<{ id: string }>(
      "SELECT id FROM step_runs WHERE run_id = ?",
      oldRun.id,
    );
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
        "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-old', ?, ?, 'daemon-linux', 'pending', '{}', 'hash-old', ?, ?, ?)",
      oldRun.id,
      step!.id,
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );

    await ingestAndProcess(
      ctx,
      "d-dispatched-2",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=win fix it", commentId: 202 }),
    );

    const oldAfter = runByCommentId(ctx, 201);
    expect(oldAfter.status).toBe("accepted");
    expect(oldAfter.error).toBeNull();
    expect(wakeupFor(ctx, oldAfter.id)).not.toBeUndefined();

    const newRun = runByCommentId(ctx, 202);
    expect(newRun.status).toBe("accepted");
    expect(count(ctx, "trigger_runs")).toBe(2);
    // No cancellation notice was posted for the dispatched run.
    expect(commentBodies(ctx).some((body) => body.includes("cancelled"))).toBe(false);
  });

  it("a pull_request_review_comment matches a PR-comment trigger and 👀 uses review_comment (R5/R10)", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx, hubYaml({ on: "github.pull_request_comment_created" }));
    seedBothDaemons(ctx, true);

    const receipt = await ingestAndProcess(ctx, "d-review-comment", "pull_request_review_comment", {
      action: "created",
      installation: { id: 42 },
      repository: { id: 123, full_name: "owner/repo" },
      sender: { login: "me", type: "User" },
      pull_request: {
        number: 12,
        title: "Add thing",
        body: "PR body",
        html_url: "https://github.test/owner/repo/pull/12",
        user: { login: "me" },
        labels: [],
      },
      comment: {
        id: 555,
        body: "@forge device=win fix it",
        html_url: "https://github.test/owner/repo/pull/12#discussion_r555",
        user: { login: "me" },
      },
    });

    expect(receipt.status).toBe("processed");
    const run = onlyRun(ctx);
    expect(run.trigger_name).toBe("fix");
    expect(decisionFor(ctx, run.id)).toMatchObject({
      source: "explicit",
      environment: "win",
      daemon_slug: "win-box",
    });
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "review_comment", id: 555 }, "eyes"],
    ]);
  });
});

describe("routeRun direct", () => {
  it("reuses a stored decision without calling AI", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
    });
    seedBothDaemons(ctx, true);
    ctx.sql.run(
      "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
        "VALUES ('run-existing', 'label', 'win', 'win-box', NULL, NULL, NULL, ?)",
      ctx.now(),
    );
    const compiled = compileConfig(hubYaml());
    if (!compiled.ok) throw new Error("compile failed");
    const event = normalizeGitHubEvent("issue_comment", "d-1", issueCommentPayload(), ctx.now);
    if (event === undefined) throw new Error("event missing");
    const decision = await routeRun(ctx, {
      runId: "run-existing",
      config: compiled.config,
      trigger: compiled.config.triggers[0]!,
      inputs: {},
      event,
    });
    expect(decision).toEqual({ source: "label", environment: "win", daemonSlug: "win-box" });
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
  });

  it("tolerates PR file-listing failures and still consults AI", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.9, reason: "windows files", model: "fake" },
    });
    seedBothDaemons(ctx, true);
    ctx.fakes.github.listPullRequestFiles = async (): Promise<string[]> => {
      throw new Error("files unavailable");
    };
    const compiled = compileConfig(hubYaml());
    if (!compiled.ok) throw new Error("compile failed");
    const event = normalizeGitHubEvent("pull_request", "d-2", pullRequestPayload("abc"), ctx.now);
    if (event === undefined) throw new Error("event missing");
    const decision = await routeRun(ctx, {
      config: compiled.config,
      trigger: compiled.config.triggers[0]!,
      inputs: {},
      event,
    });
    expect(decision).toMatchObject({ source: "ai", environment: "win" });
    expect(ctx.fakes.classifier.inputs).toHaveLength(1);
    expect(ctx.fakes.classifier.inputs[0]?.files).toEqual([]);
  });
});

describe("processReceipt: review dedup", () => {
  it("the same PR head SHA twice creates exactly one run", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx, hubYaml({ includeReview: true }));
    seedDaemon(ctx, "linux-box", "daemon-linux", true);

    await ingestAndProcess(ctx, "pr-1", "pull_request", pullRequestPayload("abc123"));
    const second = await ingestAndProcess(
      ctx,
      "pr-2",
      "pull_request",
      pullRequestPayload("abc123"),
    );

    expect(count(ctx, "trigger_runs")).toBe(1);
    const run = onlyRun(ctx);
    expect(run.trigger_name).toBe("review");
    expect(decisionFor(ctx, run.id)).toMatchObject({
      source: "single",
      environment: "linux",
    });
    expect(second.status).toBe("processed");

    // A new head SHA is a new review.
    await ingestAndProcess(ctx, "pr-3", "pull_request", pullRequestPayload("def456"));
    expect(count(ctx, "trigger_runs")).toBe(2);
  });
});

describe("replies resilience", () => {
  it("rejectionNotice logs and never throws when GitHub fails", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.createComment = async (): Promise<never> => {
      throw new Error("github down");
    };
    const rejection: InvocationRejection = {
      code: "invalid_choice",
      inputName: "device",
      value: "foo",
      choices: ["linux", "win"],
    };
    await expect(
      rejectionNotice(ctx, {
        installationId: 42,
        repo: "owner/repo",
        issueNumber: 7,
        rejection,
      }),
    ).resolves.toBeUndefined();
    expect(ctx.fakes.logs.some((entry) => entry.event === "reply_comment_failed")).toBe(true);
  });
});

describe("processReceipt: github sync gating (Fix 2b/2c)", () => {
  it("drops a disabled repository with repo_disabled and creates no run", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 123, 'owner/repo', 0)",
    );

    const receipt = await ingestAndProcess(
      ctx,
      "d-disabled",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=win fix it" }),
    );

    expect(receipt).toMatchObject({ status: "dropped", drop_reason: "repo_disabled" });
    expect(count(ctx, "trigger_runs")).toBe(0);
    expect(count(ctx, "pending_work")).toBe(0);
    expect(githubCalls(ctx, "addReaction")).toHaveLength(0);
  });

  it("allows the event when the repository row is enabled", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedBothDaemons(ctx, true);
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 123, 'owner/repo', 1)",
    );

    const receipt = await ingestAndProcess(
      ctx,
      "d-enabled",
      "issue_comment",
      issueCommentPayload({ body: "@forge device=win fix it" }),
    );

    expect(receipt.status).toBe("processed");
    expect(count(ctx, "trigger_runs")).toBe(1);
  });

  it("installation events schedule a sync and drop with installation_event, without matching", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);

    for (const [deliveryId, eventName] of [
      ["d-inst", "installation"],
      ["d-inst-repos", "installation_repositories"],
    ] as const) {
      const receipt = await ingestAndProcess(ctx, deliveryId, eventName, {
        action: "created",
        installation: { id: 42 },
        // Deliberately no repository object: handled before normalize.
      });
      expect(receipt).toMatchObject({ status: "dropped", drop_reason: "installation_event" });
      const meta = ctx.sql.one<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'next_github_sync_at'",
      );
      expect(Number(meta?.value)).toBe(ctx.now());
    }
    expect(count(ctx, "trigger_runs")).toBe(0);
    expect(count(ctx, "pending_work")).toBe(0);
  });
});

// --- github.pull_request_ci_failed (issue #31) -------------------------------------------

const CI_HEAD_SHA = "12098e5387a5f4a5d00000000000000000000000";

interface CiYamlOptions {
  filters?: Record<string, unknown>;
}

function ciYaml(options: CiYamlOptions = {}): string {
  return stringify({
    repo: "owner/repo",
    environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
    triggers: [
      {
        name: "ci-analysis",
        on: "github.pull_request_ci_failed",
        max_runtime: "1h",
        filters: options.filters ?? {
          author_associations: ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"],
          workflows: ["CI"],
        },
        steps: [
          {
            id: "analyze",
            environment: "linux",
            max_runtime: "30m",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "plan" },
            continuation: { mode: "conversation" },
            prompt: [
              {
                text:
                  "Analyze ${{ event.workflow_name }} run ${{ event.workflow_run_id }} " +
                  "(${{ event.workflow_run_url }}, attempt ${{ event.workflow_run_attempt }}) " +
                  "for PR #${{ event.number }} at ${{ event.head_sha }}",
              },
            ],
            github: { permissions: { actions: "read", pull_requests: "read" } },
          },
        ],
      },
    ],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ciPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const runOverrides = isRecord(overrides["workflow_run"])
    ? (overrides["workflow_run"] as Record<string, unknown>)
    : {};
  const rest = Object.fromEntries(
    Object.entries(overrides).filter(([key]) => key !== "workflow_run"),
  );
  return {
    action: "completed",
    installation: { id: 42 },
    repository: { id: 123, full_name: "owner/repo" },
    sender: { login: "rerunner", type: "User" },
    ...rest,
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
      ...runOverrides,
    },
  };
}

function ciPrDetails(overrides: Partial<GitHubPullRequestDetails> = {}): GitHubPullRequestDetails {
  const merged: GitHubPullRequestDetails = {
    number: 590,
    title: "Fix the analyzer",
    body: "PR body",
    htmlUrl: "https://github.test/owner/repo/pull/590",
    authorLogin: "forker",
    authorAssociation: "CONTRIBUTOR",
    draft: false,
    state: "open",
    headSha: CI_HEAD_SHA,
    headRef: "feature",
    headRepoFullName: "forker/repo",
    raw: {},
    ...overrides,
  };
  return {
    ...merged,
    raw: {
      number: merged.number,
      title: merged.title,
      body: merged.body,
      html_url: merged.htmlUrl,
      user: { login: merged.authorLogin, type: "User" },
      author_association: merged.authorAssociation,
      draft: merged.draft,
      state: merged.state,
      labels: [],
      head: {
        ref: merged.headRef,
        sha: merged.headSha,
        repo: { full_name: merged.headRepoFullName },
      },
      ...overrides.raw,
    },
  };
}

function seedCiConfig(ctx: TestContext, options: CiYamlOptions = {}): void {
  seedConfig(ctx, ciYaml(options));
}

async function processCi(
  ctx: TestContext,
  deliveryId: string,
  payload: Record<string, unknown> = ciPayload(),
) {
  return await ingestAndProcess(ctx, deliveryId, "workflow_run", payload);
}

describe("processReceipt: pull_request_ci_failed", () => {
  it("associates a fork PR by reverse lookup and accepts once with PR-author context", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx, { filters: { from_users: ["forker"], workflows: ["CI"] } });
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];

    const receipt = await processCi(ctx, "ci-fork-1");

    expect(receipt).toMatchObject({ status: "processed", drop_reason: null });
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(
      ctx.fakes.github.calls.filter((call) => call.method === "listOpenPullRequestsByHead")[0]
        ?.args,
    ).toEqual([42, "owner/repo", "forker", "feature"]);

    const run = onlyRun(ctx);
    expect(run.trigger_name).toBe("ci-analysis");
    expect(run.prompt).toBe("Fix the analyzer\nPR body");
    const context = JSON.parse(run.context) as Record<string, unknown>;
    expect(context).toMatchObject({
      repo: "owner/repo",
      number: 590,
      title: "Fix the analyzer",
      actor: "forker",
      headSha: CI_HEAD_SHA,
      workflowName: "CI",
      workflowRunId: 987654321,
      workflowRunUrl: "https://github.test/owner/repo/actions/runs/987654321",
      workflowRunAttempt: 1,
      isPullRequest: true,
    });
    expect(String(context["contextText"])).toContain("Workflow: CI");
    expect(String(context["contextText"])).toContain("Attempt: 1");
    const keyed = ctx.sql.one<{ review_key: string | null; item_number: number | null }>(
      "SELECT review_key, item_number FROM trigger_runs WHERE id = ?",
      run.id,
    );
    expect(keyed?.item_number).toBe(590);
    expect(keyed?.review_key).toBe(
      `owner/repo#590@${CI_HEAD_SHA}#ci:${encodeURIComponent("id:123456")}#ci-analysis`,
    );
    // 👀 falls back to the PR itself: there is no triggering comment to react to.
    expect(githubCalls(ctx, "addReaction")).toEqual([
      [42, "owner/repo", { kind: "issue", number: 590 }, "eyes"],
    ]);
  });

  it("reverse-looks-up same-repository PRs when pull_requests is empty", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx, { filters: { author_associations: ["MEMBER"], workflows: ["CI"] } });
    ctx.fakes.github.results.pullRequests = [
      ciPrDetails({
        authorLogin: "me",
        authorAssociation: "MEMBER",
        headRepoFullName: "owner/repo",
      }),
    ];
    const payload = ciPayload({
      workflow_run: {
        head_repository: { full_name: "owner/repo", owner: { login: "owner" } },
        pull_requests: [],
      },
    });

    const receipt = await processCi(ctx, "ci-same-repo-reverse", payload);

    expect(receipt.status).toBe("processed");
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(githubCalls(ctx, "listOpenPullRequestsByHead")).toEqual([
      [42, "owner/repo", "owner", "feature"],
    ]);
    expect(githubCalls(ctx, "getPullRequest")).toEqual([]);
  });

  it("uses a non-empty same-repository pull_requests association", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    ctx.fakes.github.results.pullRequests = [
      ciPrDetails({
        authorLogin: "me",
        authorAssociation: "MEMBER",
        headRepoFullName: "owner/repo",
      }),
    ];
    const payload = ciPayload({
      workflow_run: {
        head_repository: { full_name: "owner/repo", owner: { login: "owner" } },
        pull_requests: [
          {
            number: 590,
            head: {
              ref: "feature",
              sha: CI_HEAD_SHA,
              repo: { id: 123, name: "repo" },
            },
          },
        ],
      },
    });

    const receipt = await processCi(ctx, "ci-same-repo", payload);

    expect(receipt.status).toBe("processed");
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(githubCalls(ctx, "getPullRequest")).toEqual([[42, "owner/repo", 590]]);
    expect(githubCalls(ctx, "listOpenPullRequestsByHead")).toEqual([]);
  });

  it("does not trigger for success/cancelled/skipped or non-PR workflows", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["success", { workflow_run: { conclusion: "success" } }, "ci_conclusion_ignored"],
      ["cancelled", { workflow_run: { conclusion: "cancelled" } }, "ci_conclusion_ignored"],
      ["skipped", { workflow_run: { conclusion: "skipped" } }, "ci_conclusion_ignored"],
      ["push", { workflow_run: { event: "push" } }, "ci_not_pull_request"],
    ];
    for (const [name, overrides, reason] of cases) {
      const receipt = await processCi(ctx, `ci-ignore-${name}`, ciPayload(overrides));
      expect(receipt).toMatchObject({ status: "dropped", drop_reason: reason });
    }
    expect(count(ctx, "trigger_runs")).toBe(0);
    expect(ctx.fakes.github.calls).toEqual([]);
  });

  it("accepts timed_out failures", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];

    const receipt = await processCi(
      ctx,
      "ci-timed-out",
      ciPayload({ workflow_run: { conclusion: "timed_out" } }),
    );

    expect(receipt.status).toBe("processed");
    expect(count(ctx, "trigger_runs")).toBe(1);
  });

  it("does not call GitHub or match when the workflow name is filtered out", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx, {
      filters: { author_associations: ["CONTRIBUTOR"], workflows: ["Lint"] },
    });

    const receipt = await processCi(ctx, "ci-wrong-workflow");

    expect(receipt).toMatchObject({ status: "dropped", drop_reason: "no_match" });
    expect(ctx.fakes.github.calls).toEqual([]);
    expect(count(ctx, "trigger_runs")).toBe(0);
  });

  it("dedups rerun failures for the same PR, head SHA and workflow across deliveries", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];

    const first = await processCi(ctx, "ci-first");
    const second = await processCi(
      ctx,
      "ci-rerun",
      ciPayload({ workflow_run: { id: 987654999, run_attempt: 2 } }),
    );

    expect(first.status).toBe("processed");
    expect(second.status).toBe("processed");
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(githubCalls(ctx, "addReaction")).toHaveLength(1);
    // Both receipts converge; only the first produced a run.
    expect(
      ctx.sql.all<{ status: string }>("SELECT status FROM receipts ORDER BY received_at ASC"),
    ).toEqual([{ status: "processed" }, { status: "processed" }]);
  });

  it("allows independent failing workflows on the same PR commit", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx, {
      filters: { author_associations: ["CONTRIBUTOR"] },
    });
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];

    await processCi(ctx, "ci-workflow-one");
    await processCi(
      ctx,
      "ci-workflow-two",
      ciPayload({
        workflow_run: {
          id: 987654777,
          name: "Lint",
          workflow_id: 654321,
          path: ".github/workflows/lint.yml",
        },
      }),
    );

    expect(count(ctx, "trigger_runs")).toBe(2);
    const keys = ctx.sql.all<{ review_key: string | null }>(
      "SELECT review_key FROM trigger_runs ORDER BY created_at ASC, id ASC",
    );
    expect(new Set(keys.map((row) => row.review_key)).size).toBe(2);
  });

  it("analyzes a new head SHA even after the same workflow was analyzed for an older commit", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];
    await processCi(ctx, "ci-old-sha");
    expect(count(ctx, "trigger_runs")).toBe(1);

    const newSha = "2f85d4b0cde0c50c65c6498c7691a8f87d67a0ba";
    ctx.fakes.github.results.pullRequests = [ciPrDetails({ headSha: newSha })];
    const second = await processCi(
      ctx,
      "ci-new-sha",
      ciPayload({ workflow_run: { id: 987654888, head_sha: newSha } }),
    );

    expect(second.status).toBe("processed");
    expect(count(ctx, "trigger_runs")).toBe(2);
  });

  it("retries transient PR lookup failures instead of permanently dropping the receipt", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    const originalLookup = ctx.fakes.github.listOpenPullRequestsByHead.bind(ctx.fakes.github);
    ctx.fakes.github.listOpenPullRequestsByHead = async () => {
      throw new Error("temporary GitHub API failure");
    };

    const first = ingest(ctx, {
      deliveryId: "ci-api-retry",
      eventName: "workflow_run",
      signatureHash: "sig-ci-api-retry",
      payload: ciPayload(),
    });
    expect(first.status).toBe("accepted");
    const receiptId = receiptByDelivery(ctx, "ci-api-retry").id;
    await processReceipt(ctx, receiptId);

    expect(receiptByDelivery(ctx, "ci-api-retry")).toMatchObject({
      status: "received",
      drop_reason: null,
    });
    expect(count(ctx, "pending_work")).toBe(1);
    expect(count(ctx, "trigger_runs")).toBe(0);

    ctx.fakes.github.listOpenPullRequestsByHead = originalLookup;
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];
    await processReceipt(ctx, receiptId);

    expect(receiptByDelivery(ctx, "ci-api-retry")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(count(ctx, "pending_work")).toBe(0);
  });

  it("drops a stale failure when the PR head has moved on", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    ctx.fakes.github.results.pullRequests = [
      ciPrDetails({ headSha: "57335b9100000000000000000000000000000000" }),
    ];

    const receipt = await processCi(ctx, "ci-stale");

    expect(receipt).toMatchObject({ status: "dropped", drop_reason: "ci_pr_head_moved" });
    expect(count(ctx, "trigger_runs")).toBe(0);
  });

  it("drops explicit reasons when no PR or multiple PRs are found", async () => {
    const notFoundCtx = makeTestContext();
    seedCiConfig(notFoundCtx);
    const notFound = await processCi(notFoundCtx, "ci-no-pr");
    expect(notFound).toMatchObject({ status: "dropped", drop_reason: "ci_pr_not_found" });

    const ambiguousCtx = makeTestContext();
    seedCiConfig(ambiguousCtx);
    ambiguousCtx.fakes.github.results.pullRequests = [ciPrDetails(), ciPrDetails({ number: 591 })];
    const ambiguous = await processCi(ambiguousCtx, "ci-many-prs");
    expect(ambiguous).toMatchObject({ status: "dropped", drop_reason: "ci_pr_ambiguous" });
  });

  it("judges authorization by the PR author, not the workflow_run sender", async () => {
    const deniedCtx = makeTestContext();
    seedCiConfig(deniedCtx, { filters: { from_users: ["maintainer"], workflows: ["CI"] } });
    deniedCtx.fakes.github.results.pullRequests = [ciPrDetails()];
    const denied = await processCi(deniedCtx, "ci-denied-author");
    expect(denied).toMatchObject({ status: "dropped", drop_reason: "no_match" });
    expect(count(deniedCtx, "trigger_runs")).toBe(0);

    const allowedCtx = makeTestContext();
    seedCiConfig(allowedCtx, { filters: { from_users: ["forker"], workflows: ["CI"] } });
    allowedCtx.fakes.github.results.pullRequests = [ciPrDetails()];
    const allowed = await processCi(allowedCtx, "ci-allowed-author");
    // The webhook sender is "rerunner" in the fixture; acceptance proves the
    // resolver substituted the PR author before from_users was evaluated.
    expect(allowed.status).toBe("processed");
    expect(count(allowedCtx, "trigger_runs")).toBe(1);
  });

  it("duplicate webhook delivery ids are ingested once", async () => {
    const ctx = makeTestContext();
    seedCiConfig(ctx);
    ctx.fakes.github.results.pullRequests = [ciPrDetails()];
    const payload = ciPayload();
    const first = ingest(ctx, {
      deliveryId: "ci-dup",
      eventName: "workflow_run",
      signatureHash: "sig-ci-dup",
      payload,
    });
    const second = ingest(ctx, {
      deliveryId: "ci-dup",
      eventName: "workflow_run",
      signatureHash: "sig-ci-dup",
      payload,
    });
    expect(first.status).toBe("accepted");
    expect(second.status).toBe("duplicate");
    await processReceipt(ctx, receiptByDelivery(ctx, "ci-dup").id);
    expect(count(ctx, "trigger_runs")).toBe(1);
    expect(count(ctx, "receipts")).toBe(1);
  });
});

describe("comparePush and readPushOrder (issue #32)", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);

  it("same head is duplicate; differing updated_at decides newer/stale", () => {
    expect(
      comparePush({ updatedAt: 2, before: a, head: b }, { updatedAt: 1, before: c, head: b }),
    ).toBe("duplicate");
    expect(
      comparePush({ updatedAt: 2, before: b, head: c }, { updatedAt: 1, before: a, head: b }),
    ).toBe("newer");
    expect(
      comparePush({ updatedAt: 1, before: b, head: c }, { updatedAt: 2, before: a, head: b }),
    ).toBe("stale");
  });

  it("equal/missing updated_at uses force-push chain then arrival order", () => {
    // old A->C, new B->A: new.head === old.before and new.before !== old.head -> stale
    expect(
      comparePush({ updatedAt: null, before: b, head: a }, { updatedAt: null, before: a, head: c }),
    ).toBe("stale");
    // old B->A, new A->B (reverse chain from arrival order) -> newer
    expect(
      comparePush({ updatedAt: null, before: a, head: b }, { updatedAt: null, before: b, head: a }),
    ).toBe("newer");
    // unrelated pushes with missing times -> arrival order newer
    expect(
      comparePush({ updatedAt: null, before: b, head: c }, { updatedAt: null, before: a, head: b }),
    ).toBe("newer");
  });

  it("accepts column-name aliases and validates untrusted payload values", () => {
    expect(
      comparePush(
        { push_updated_at: 5, push_before_sha: a, push_head_sha: b },
        { push_updated_at: 4, push_before_sha: c, push_head_sha: b },
      ),
    ).toBe("duplicate");
    const parsed = readPushOrder({
      before: "NOT-A-SHA",
      after: "C".repeat(40),
      pull_request: { updated_at: "2026-01-02T03:04:05.000Z" },
    });
    expect(parsed).toEqual({
      updatedAt: Date.parse("2026-01-02T03:04:05.000Z"),
      before: null,
      head: "c".repeat(40),
    });
    expect(
      readPushOrder({
        before: a,
        after: "x".repeat(64),
        pull_request: { updated_at: "not-a-time" },
      }),
    ).toEqual({ updatedAt: null, before: a, head: null });
    expect(readPushOrder("not-an-object")).toEqual({ updatedAt: null, before: null, head: null });
  });
});

describe("processReceipt: debounce trigger accept (issue #32)", () => {
  function pushPayload(
    headSha: string,
    beforeSha: string,
    updatedAtMs: number,
    prNumber = 5,
  ): Record<string, unknown> {
    return {
      action: "synchronize",
      installation: { id: 42 },
      repository: { id: 123, full_name: "owner/repo" },
      sender: { login: "me", type: "User" },
      before: beforeSha,
      after: headSha,
      pull_request: {
        number: prNumber,
        title: "Add thing",
        body: "PR body",
        html_url: `https://github.test/owner/repo/pull/${prNumber}`,
        user: { login: "me" },
        draft: false,
        head: { sha: headSha, ref: "feat" },
        updated_at: new Date(updatedAtMs).toISOString(),
        labels: [],
      },
    };
  }

  const shaA = "1".repeat(40);
  const shaB = "2".repeat(40);
  const shaC = "3".repeat(40);
  const base = 1_700_000_000_000;

  function seedDebounce(ctx: TestContext, extra: Partial<HubYamlOptions> = {}): void {
    seedConfig(
      ctx,
      hubYaml({
        triggerName: "pushed",
        on: "github.pull_request_synchronized",
        filters: { from_users: ["me"] },
        candidates: ["linux"],
        debounce: "30s",
        ...extra,
      }),
    );
  }

  function runs(ctx: TestContext) {
    return ctx.sql.all<{
      id: string;
      status: string | null;
      error: string | null;
      review_key: string | null;
      debounce_until: number | null;
      debounce_started_at: number | null;
      push_updated_at: number | null;
      push_before_sha: string | null;
      push_head_sha: string | null;
      reaction_id: number | null;
      reaction_content: string | null;
      startup_deadline_at: number | null;
      deadline_at: number | null;
    }>(
      "SELECT id, status, error, review_key, debounce_until, debounce_started_at, push_updated_at, " +
        "push_before_sha, push_head_sha, reaction_id, reaction_content, startup_deadline_at, deadline_at " +
        "FROM trigger_runs ORDER BY created_at ASC, rowid ASC",
    );
  }

  it("stores debounce/push state, sets wakeup/deadlines from debounce_until, and does not dispatch", async () => {
    const ctx = makeTestContext();
    seedDebounce(ctx);
    const receipt = await ingestAndProcess(
      ctx,
      "d-deb-1",
      "pull_request",
      pushPayload(shaB, shaA, base),
    );
    expect(receipt).toMatchObject({ status: "processed", drop_reason: null });
    const [run] = runs(ctx);
    expect(run).toMatchObject({
      status: "accepted",
      error: null,
      debounce_started_at: ctx.now(),
      debounce_until: ctx.now() + 30_000,
      push_updated_at: base,
      push_before_sha: shaA,
      push_head_sha: shaB,
      reaction_content: "eyes",
    });
    expect(run?.startup_deadline_at).toBe(ctx.now() + 30_000 + 30 * 60_000);
    expect(run?.deadline_at).toBe(ctx.now() + 30_000 + 2 * 3_600_000);
    const wakeup = ctx.sql.one<{ available_at: number }>(
      "SELECT available_at FROM wakeups WHERE run_id = ?",
      run!.id,
    );
    expect(wakeup?.available_at).toBe(ctx.now() + 30_000);
    expect(ctx.fakes.dispatcher.tryDispatchCalls).toEqual([]);
    expect(commentBodies(ctx)).toEqual([]);
  });

  it("a newer push supersedes the undispatched sibling, inherits start, shares 👀, and resets the timer", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx);
    await ingestAndProcess(ctx, "d-p1", "pull_request", pushPayload(shaB, shaA, base));
    const first = runs(ctx)[0]!;
    const firstReaction = first.reaction_id;

    ctx.clock.advance(5_000);
    await ingestAndProcess(ctx, "d-p2", "pull_request", pushPayload(shaC, shaB, base + 5_000));
    const all = runs(ctx);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({
      id: first.id,
      status: "cancelled",
      error: "superseded_by_newer_push",
      reaction_id: null,
      reaction_content: null,
    });
    expect(all[1]).toMatchObject({
      status: "accepted",
      debounce_started_at: base,
      debounce_until: base + 5_000 + 30_000,
      push_head_sha: shaC,
      reaction_id: firstReaction,
      reaction_content: "eyes",
    });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", first.id)).toBeUndefined();
    expect(
      ctx.sql.one<{ status: string }>("SELECT status FROM step_runs WHERE run_id = ?", first.id)
        ?.status,
    ).toBe("cancelled");
    // Same shared PR reaction id: no duplicate 👀 add, no delete, no comment/👎.
    expect(githubCalls(ctx, "addReaction")).toHaveLength(1);
    expect(githubCalls(ctx, "deleteReaction")).toEqual([]);
    expect(commentBodies(ctx)).toEqual([]);
    expect(ctx.sql.one("SELECT 1 FROM pending_notifications LIMIT 1")).toBeUndefined();
  });

  it("caps the inherited waiting time at 15 minutes from the first push", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx, { debounce: "10m" });
    await ingestAndProcess(ctx, "d-cap-1", "pull_request", pushPayload(shaB, shaA, base));
    ctx.clock.set(base + 9 * 60_000);
    await ingestAndProcess(
      ctx,
      "d-cap-2",
      "pull_request",
      pushPayload(shaC, shaB, base + 9 * 60_000),
    );
    ctx.clock.set(base + 14 * 60_000);
    await ingestAndProcess(
      ctx,
      "d-cap-3",
      "pull_request",
      pushPayload("4".repeat(40), shaC, base + 14 * 60_000),
    );
    const live = runs(ctx).filter((run) => run.status === "accepted");
    expect(live).toHaveLength(1);
    expect(live[0]?.debounce_started_at).toBe(base);
    expect(live[0]?.debounce_until).toBe(base + 15 * 60_000);
  });

  it("duplicate same-head push does not create a run or change the timer; receipt is like dedup skip", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx);
    await ingestAndProcess(ctx, "d-dup-1", "pull_request", pushPayload(shaB, shaA, base));
    const first = runs(ctx)[0]!;
    ctx.clock.advance(10_000);
    const dupReceipt = await ingestAndProcess(ctx, "d-dup-2", "pull_request", {
      ...pushPayload(shaB, shaA, base),
      after: shaB,
    });
    expect(dupReceipt).toMatchObject({ status: "processed", drop_reason: null });
    const all = runs(ctx);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      id: first.id,
      status: "accepted",
      debounce_until: first.debounce_until,
    });
    const wakeup = ctx.sql.one<{ available_at: number }>(
      "SELECT available_at FROM wakeups WHERE run_id = ?",
      first.id,
    );
    expect(wakeup?.available_at).toBe(first.debounce_until);
    expect(githubCalls(ctx, "addReaction")).toHaveLength(1);
  });

  it("stale out-of-order old push is dropped with stale_push while waiting and after dispatch", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx);
    await ingestAndProcess(ctx, "d-new", "pull_request", pushPayload(shaB, shaA, base + 10_000));

    ctx.clock.advance(1_000);
    const staleWhileWaiting = await ingestAndProcess(
      ctx,
      "d-old-1",
      "pull_request",
      pushPayload(shaA, "0".repeat(40), base),
    );
    expect(staleWhileWaiting).toMatchObject({ status: "dropped", drop_reason: "stale_push" });
    expect(runs(ctx)).toHaveLength(1);

    // Simulate the newer run already dispatched (execution row exists).
    const newer = runs(ctx)[0]!;
    const step = ctx.sql.one<{ id: string }>("SELECT id FROM step_runs WHERE run_id = ?", newer.id);
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
        "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-deb', ?, ?, 'daemon-linux', 'running', '{}', 'hash', ?, ?, ?)",
      newer.id,
      step!.id,
      base + 3_600_000,
      ctx.now(),
      ctx.now(),
    );
    const staleAfterDispatch = await ingestAndProcess(
      ctx,
      "d-old-2",
      "pull_request",
      pushPayload(shaA, "0".repeat(40), base),
    );
    expect(staleAfterDispatch).toMatchObject({ status: "dropped", drop_reason: "stale_push" });
    expect(runs(ctx)).toHaveLength(1);
  });

  it("validates invalid SHAs/time as missing and still accepts the debounce run", async () => {
    const ctx = makeTestContext();
    seedDebounce(ctx);
    await ingestAndProcess(ctx, "d-invalid", "pull_request", {
      action: "synchronize",
      installation: { id: 42 },
      repository: { id: 123, full_name: "owner/repo" },
      sender: { login: "me", type: "User" },
      before: "bad",
      after: "also-bad",
      pull_request: {
        number: 5,
        title: "Add thing",
        body: "body",
        html_url: "https://github.test/owner/repo/pull/5",
        user: { login: "me" },
        head: { sha: "not-validated-head" },
        updated_at: "garbage",
        labels: [],
      },
    });
    const [run] = runs(ctx);
    expect(run).toMatchObject({
      push_updated_at: null,
      push_before_sha: null,
      push_head_sha: null,
      debounce_until: ctx.now() + 30_000,
    });
  });

  it("force-push back to an already reviewed commit with review_dedup supersedes siblings without a new run and clears 👀", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx, { reviewDedup: true });
    // First A run finishes (terminal with review_key preserved).
    await ingestAndProcess(ctx, "d-fpa-1", "pull_request", pushPayload(shaA, "0".repeat(40), base));
    const runA = runs(ctx)[0]!;
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", runA.id);
    ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", runA.id);
    // Newer B run waits undispatched.
    ctx.clock.advance(5_000);
    await ingestAndProcess(ctx, "d-fpb", "pull_request", pushPayload(shaB, shaA, base + 5_000));
    const runB = runs(ctx).find((run) => run.push_head_sha === shaB)!;
    expect(runB.status).toBe("accepted");
    // Force-push back to A: review_dedup hit on terminal A; B still superseded.
    ctx.clock.advance(5_000);
    const back = await ingestAndProcess(
      ctx,
      "d-fpa-2",
      "pull_request",
      pushPayload(shaA, shaB, base + 10_000),
    );
    expect(back).toMatchObject({ status: "processed", drop_reason: null });
    const all = runs(ctx);
    expect(all.filter((run) => run.push_head_sha === shaA)).toHaveLength(1);
    const bAfter = all.find((run) => run.id === runB.id)!;
    expect(bAfter).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_push",
      review_key: null,
    });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", runB.id)).toBeUndefined();
    // B was superseded with no new run and no other live run -> 👀 cleared.
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, "owner/repo", { kind: "issue", number: 5 }, runB.reaction_id],
    ]);
    expect(commentBodies(ctx)).toEqual([]);
  });

  it("review_key of an undispatched sibling being superseded does not count as a review_dedup hit", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx, { reviewDedup: true });
    // A (review_key A) -> B supersedes A and clears its key -> back to A.
    await ingestAndProcess(ctx, "d-sib-1", "pull_request", pushPayload(shaA, "0".repeat(40), base));
    ctx.clock.advance(1_000);
    await ingestAndProcess(ctx, "d-sib-2", "pull_request", pushPayload(shaB, shaA, base + 1_000));
    ctx.clock.advance(1_000);
    await ingestAndProcess(ctx, "d-sib-3", "pull_request", pushPayload(shaA, shaB, base + 2_000));
    const all = runs(ctx).filter((run) => run.status === "accepted");
    expect(all).toHaveLength(1);
    expect(all[0]?.push_head_sha).toBe(shaA);
    expect(runs(ctx)).toHaveLength(3);
    expect(runs(ctx).filter((run) => run.status === "cancelled")).toHaveLength(2);
  });

  it("force-push back without review_dedup creates a new run", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx, { reviewDedup: false });
    await ingestAndProcess(ctx, "d-fp-1", "pull_request", pushPayload(shaA, "0".repeat(40), base));
    const runA = runs(ctx)[0]!;
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", runA.id);
    ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", runA.id);
    ctx.clock.advance(5_000);
    await ingestAndProcess(ctx, "d-fp-2", "pull_request", pushPayload(shaB, shaA, base + 5_000));
    ctx.clock.advance(5_000);
    await ingestAndProcess(ctx, "d-fp-3", "pull_request", pushPayload(shaA, shaB, base + 10_000));
    const aRuns = runs(ctx).filter((run) => run.push_head_sha === shaA);
    expect(aRuns).toHaveLength(2);
    expect(aRuns[1]?.status).toBe("accepted");
  });

  it("replay of the same receipt does not restart the timer or revive a superseded run", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx);
    const firstReceipt = await ingestAndProcess(
      ctx,
      "d-rep-1",
      "pull_request",
      pushPayload(shaB, shaA, base),
    );
    const first = runs(ctx)[0]!;
    ctx.clock.advance(5_000);
    await ingestAndProcess(ctx, "d-rep-2", "pull_request", pushPayload(shaC, shaB, base + 5_000));
    const second = runs(ctx).find((run) => run.push_head_sha === shaC)!;
    // Replay the superseded receipt: no new run, no wakeup for cancelled run, timer unchanged.
    const firstReceiptId = ctx.sql.one<{ id: string }>(
      "SELECT id FROM receipts WHERE delivery_id = 'd-rep-1'",
    )!.id;
    await processReceipt(ctx, firstReceiptId);
    expect(runs(ctx).find((run) => run.id === first.id)).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_push",
    });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", first.id)).toBeUndefined();
    expect(runs(ctx).find((run) => run.id === second.id)?.debounce_until).toBe(
      second.debounce_until,
    );
    // Replay the winning receipt: wakeup/timer unchanged.
    const secondReceiptId = ctx.sql.one<{ id: string }>(
      "SELECT id FROM receipts WHERE delivery_id = 'd-rep-2'",
    )!.id;
    ctx.clock.advance(3_000);
    await processReceipt(ctx, secondReceiptId);
    expect(runs(ctx).find((run) => run.id === second.id)?.debounce_until).toBe(
      second.debounce_until,
    );
    expect(
      ctx.sql.one<{ available_at: number }>(
        "SELECT available_at FROM wakeups WHERE run_id = ?",
        second.id,
      )?.available_at,
    ).toBe(second.debounce_until);
    expect(firstReceipt.status).toBe("processed");
  });

  it("concurrent processing of one receipt without usable SHAs never supersedes its own run", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedDebounce(ctx);
    const payload = { ...pushPayload(shaA, shaB, base), before: "bad", after: "bad" };
    ingest(ctx, {
      deliveryId: "d-race",
      eventName: "pull_request",
      signatureHash: "sig-d-race",
      payload,
    });
    const receiptId = receiptByDelivery(ctx, "d-race").id;
    await Promise.all([processReceipt(ctx, receiptId), processReceipt(ctx, receiptId)]);
    expect(runs(ctx)).toHaveLength(1);
    expect(runs(ctx)[0]).toMatchObject({ status: "accepted", error: null });
    expect(count(ctx, "wakeups")).toBe(1);
    expect(freshReceipt(ctx, "d-race").status).toBe("processed");
  });

  it("different PRs and triggers keep independent debounce chains", async () => {
    const ctx = makeTestContext({ startTime: base });
    seedConfig(
      ctx,
      stringify({
        repo: "owner/repo",
        environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
        triggers: [
          {
            name: "t1",
            on: "github.pull_request_synchronized",
            max_runtime: "1h",
            filters: { from_users: ["me"] },
            debounce: "30s",
            steps: [
              {
                id: "s",
                environment: "linux",
                max_runtime: "1h",
                idle_timeout: "10m",
                agent: { provider: "claude" },
                prompt: [{ text: "t1 ${{ event.head_sha }}" }],
              },
            ],
          },
          {
            name: "t2",
            on: "github.pull_request_synchronized",
            max_runtime: "1h",
            filters: { from_users: ["me"] },
            debounce: "20s",
            steps: [
              {
                id: "s",
                environment: "linux",
                max_runtime: "1h",
                idle_timeout: "10m",
                agent: { provider: "claude" },
                prompt: [{ text: "t2 ${{ event.head_sha }}" }],
              },
            ],
          },
        ],
      }),
    );
    await ingestAndProcess(ctx, "d-m1", "pull_request", pushPayload(shaB, shaA, base, 5));
    ctx.clock.advance(4_000);
    await ingestAndProcess(ctx, "d-m2", "pull_request", pushPayload(shaB, shaA, base + 4_000, 6));
    ctx.clock.advance(4_000);
    await ingestAndProcess(ctx, "d-m3", "pull_request", pushPayload(shaC, shaB, base + 8_000, 5));

    const rows = ctx.sql.all<{
      trigger_name: string;
      item_number: number;
      status: string;
      push_head_sha: string;
      debounce_until: number;
    }>(
      "SELECT trigger_name, item_number, status, push_head_sha, debounce_until FROM trigger_runs ORDER BY trigger_name, item_number, rowid",
    );
    // PR 5 has t1 cancelled old + t1 new and t2 old cancelled + t2 new; PR 6 untouched.
    expect(rows.filter((r) => r.item_number === 5 && r.trigger_name === "t1")).toHaveLength(2);
    expect(rows.filter((r) => r.item_number === 5 && r.trigger_name === "t2")).toHaveLength(2);
    expect(rows.filter((r) => r.item_number === 6 && r.trigger_name === "t1")).toHaveLength(1);
    expect(rows.filter((r) => r.item_number === 6 && r.trigger_name === "t2")).toHaveLength(1);
    expect(rows.filter((r) => r.status === "accepted")).toHaveLength(4);
    const t2pr5 = rows.find(
      (r) => r.trigger_name === "t2" && r.item_number === 5 && r.status === "accepted",
    )!;
    expect(t2pr5.debounce_until).toBe(base + 8_000 + 20_000);
    const pr6 = rows.find((r) => r.item_number === 6 && r.trigger_name === "t1")!;
    expect(pr6.debounce_until).toBe(base + 4_000 + 30_000);
  });
});
