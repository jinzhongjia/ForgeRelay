import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { saveConfig } from "../config/store";
import { ingest } from "./ingest";
import { processReceipt, replayReceipt } from "./process";
import { executionIdFor } from "./ids";
import { routeRun } from "./routing";
import { compileConfig } from "../config/compile";
import { normalizeGitHubEvent } from "../github/events";
import { HUB_REPLY_MARKER, rejectionNotice } from "./replies";
import type { InvocationRejection } from "../github/invocation";

interface HubYamlOptions {
  candidates?: string[];
  routingDefault?: string;
  autoEnabled?: boolean;
  startupTimeout?: string;
  includeReview?: boolean;
  triggerName?: string;
  on?: string;
  filters?: Record<string, unknown>;
}

function hubYaml(options: HubYamlOptions = {}): string {
  const candidates = options.candidates ?? ["linux", "win"];
  const triggers: Record<string, unknown>[] = [
    {
      name: options.triggerName ?? "fix",
      on: options.on ?? "github.issue_comment_created",
      max_runtime: "2h",
      filters: options.filters ?? { pattern: "@forge", from_users: ["me"] },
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

function seedDaemon(
  ctx: TestContext,
  slug: string,
  id: string,
  connected: boolean,
): void {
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
  return ctx.fakes.github.calls
    .filter((call) => call.method === method)
    .map((call) => call.args);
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
    expect(step?.execution_id).toBe(
      await executionIdFor(run.id, 1, "fix", step!.id),
    );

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
    expect(reactions[0]).toEqual([
      42,
      "owner/repo",
      { kind: "comment", id: 99 },
      "eyes",
    ]);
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
    const receipt = await ingestAndProcess(ctx, "d-contains", "issue_comment", issueCommentPayload({ body }));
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
    expect(bodies[0]).toContain("⚙️ 系统通知");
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
    expect(bodies[0]).toContain("⚙️ 系统通知");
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
    expect(commentBodies(ctx)[0]).toContain("默认");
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

  function wakeupFor(ctx: TestContext, runId: string): { waiting_for_daemon_id: string | null } | undefined {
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
    expect(bodies[0]).toContain("已取消");
    expect(bodies[0]!.endsWith(HUB_REPLY_MARKER)).toBe(true);

    // Reaction lifecycle for the superseded (rejected) run: its 👀 (first
    // fake reaction id, 1000, on comment 99) is deleted and replaced 👎.
    expect(githubCalls(ctx, "deleteReaction")).toEqual([
      [42, "owner/repo", { kind: "comment", id: 99 }, 1000],
    ]);
    expect(
      githubCalls(ctx, "addReaction").filter((args) => args[3] === "-1"),
    ).toEqual([[42, "owner/repo", { kind: "comment", id: 99 }, "-1"]]);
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
    expect(
      ctx.fakes.logs.some((entry) => entry.event === "reply_comment_failed"),
    ).toBe(true);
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
