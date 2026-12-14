import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { saveConfig } from "../config/store";
import { simulate } from "./simulate";

function hubYaml(triggerName = "fix"): string {
  return stringify({
    repo: "owner/repo",
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo", profile: "linux" },
      { name: "win", kind: "daemon", daemon: "win-box", cwd: "D:\\src\\repo", profile: "windows" },
    ],
    triggers: [
      {
        name: triggerName,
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
            startup_timeout: "30m",
            agent: { provider: "claude" },
            prompt: [{ text: "Fix it" }],
          },
        ],
      },
      {
        name: "review",
        on: "github.pull_request_created",
        max_runtime: "1h",
        filters: { author_associations: ["OWNER", "MEMBER"] },
        steps: [
          {
            id: "review",
            environment: "linux",
            max_runtime: "30m",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Review it" }],
          },
        ],
      },
    ],
  });
}

function seedConfig(ctx: TestContext): void {
  const result = saveConfig(ctx, { yaml: hubYaml(), author: "me", baseVersion: null });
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

function issueCommentPayload(body = "@forge fix it"): Record<string, unknown> {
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

function count(ctx: TestContext, table: string): number {
  return ctx.sql.one<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)?.c ?? 0;
}

function snapshot(ctx: TestContext): Record<string, number> {
  return {
    receipts: count(ctx, "receipts"),
    pending_work: count(ctx, "pending_work"),
    trigger_runs: count(ctx, "trigger_runs"),
    routing_decisions: count(ctx, "routing_decisions"),
    step_runs: count(ctx, "step_runs"),
    wakeups: count(ctx, "wakeups"),
    config_revisions: count(ctx, "config_revisions"),
  };
}

describe("simulate", () => {
  it("makes no writes and calls no AI when callAi is false", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
    });
    seedConfig(ctx);
    seedDaemon(ctx, "linux-box", "daemon-linux");
    seedDaemon(ctx, "win-box", "daemon-win");
    const before = snapshot(ctx);

    const result = await simulate(ctx, {
      eventName: "issue_comment",
      payload: issueCommentPayload(),
      callAi: false,
    });

    expect(result.classification.semanticEvent).toBe("github.issue_comment_created");
    const fix = result.perTrigger.find((entry) => entry.name === "fix");
    expect(fix?.matched).toBe(true);
    expect(fix?.invocation?.status).toBe("accepted");
    expect(fix?.routing).toMatchObject({ source: "default", environment: "linux" });
    const review = result.perTrigger.find((entry) => entry.name === "review");
    expect(review?.matched).toBe(false);
    expect(review?.routing).toBeNull();

    expect(snapshot(ctx)).toEqual(before);
    expect(ctx.fakes.github.calls).toEqual([]);
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
  });

  it("calls AI only when callAi is true, still without writes", async () => {
    const ctx = makeTestContext({
      classifierResult: { device: "win", confidence: 0.95, reason: "windows", model: "fake" },
    });
    seedConfig(ctx);
    seedDaemon(ctx, "linux-box", "daemon-linux");
    seedDaemon(ctx, "win-box", "daemon-win");
    const before = snapshot(ctx);

    const result = await simulate(ctx, {
      eventName: "issue_comment",
      payload: issueCommentPayload("@forge fix the PowerShell thing"),
      callAi: true,
    });

    expect(ctx.fakes.classifier.inputs).toHaveLength(1);
    const fix = result.perTrigger.find((entry) => entry.name === "fix");
    expect(fix?.routing).toMatchObject({ source: "ai", environment: "win" });
    expect(snapshot(ctx)).toEqual(before);
    expect(
      ctx.fakes.github.calls.filter((call) => call.method === "createComment"),
    ).toEqual([]);
  });

  it("uses a draft yaml without saving it", async () => {
    const ctx = makeTestContext();
    // No active config at all: the draft alone drives the simulation.
    const before = snapshot(ctx);
    const result = await simulate(ctx, {
      eventName: "issue_comment",
      payload: issueCommentPayload("@forge device=win fix it"),
      yaml: hubYaml("fix-draft"),
      callAi: false,
    });
    expect(result.perTrigger.map((entry) => entry.name)).toEqual(["fix-draft", "review"]);
    expect(result.perTrigger[0]).toMatchObject({ matched: true });
    expect(result.perTrigger[0]?.routing).toMatchObject({
      source: "explicit",
      environment: "win",
      daemonSlug: "win-box",
    });
    expect(snapshot(ctx)).toEqual(before);
  });

  it("reports invalid draft yaml as errors with no writes", async () => {
    const ctx = makeTestContext();
    const before = snapshot(ctx);
    const result = await simulate(ctx, {
      eventName: "issue_comment",
      payload: issueCommentPayload(),
      yaml: "repo: [unclosed",
      callAi: true,
    });
    expect(result.perTrigger).toEqual([]);
    expect(result.errors?.length).toBeGreaterThan(0);
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
    expect(snapshot(ctx)).toEqual(before);
  });

  it("warns when an environment daemon slug is not an enrolled active daemon (Fix 6)", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "linux-box", "daemon-linux");
    // win-box is NOT enrolled in this context.
    const result = await simulate(ctx, {
      eventName: "issue_comment",
      payload: issueCommentPayload("@forge device=win fix it"),
      callAi: false,
    });
    const messages = (result.warnings ?? []).map((warning) => warning.message);
    expect(messages.some((message) => message.includes("win-box"))).toBe(true);
    expect(messages.some((message) => message.includes("linux-box"))).toBe(false);
  });

  it("shows invocation rejection for a bad device choice", async () => {
    const ctx = makeTestContext();
    seedConfig(ctx);
    seedDaemon(ctx, "linux-box", "daemon-linux");
    seedDaemon(ctx, "win-box", "daemon-win");
    const result = await simulate(ctx, {
      eventName: "github.issue_comment_created",
      payload: issueCommentPayload("@forge device=foo fix it"),
      callAi: true,
    });
    const fix = result.perTrigger.find((entry) => entry.name === "fix");
    expect(fix?.matched).toBe(true);
    expect(fix?.invocation?.status).toBe("rejected");
    expect(fix?.routing).toBeNull();
    expect(ctx.fakes.classifier.inputs).toHaveLength(0);
  });
});
