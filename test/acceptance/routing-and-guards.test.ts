import { describe, expect, it } from "vitest";
import {
  BOT_LOGIN,
  TESTER,
  createHarness,
  issueCommentPayload,
  pullRequestPayload,
  type Harness,
} from "./harness";
import { HUB_REPLY_MARKER } from "../../src/hub/replies";
import { writeI18nPreferences } from "../../src/i18n/preferences";

async function deliverComment(
  h: Harness,
  deliveryId: string,
  overrides: Parameters<typeof issueCommentPayload>[0] = {},
): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload(overrides),
  });
  expect(result).toMatchObject({ ok: true });
}

async function deliverPullRequest(
  h: Harness,
  deliveryId: string,
  overrides: Parameters<typeof pullRequestPayload>[0] = {},
): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "pull_request",
    payload: pullRequestPayload(overrides),
  });
  expect(result).toMatchObject({ ok: true });
}

describe("Device assignment", () => {
  it("device=win -> win (explicit, no classifier call)", async () => {
    const h = await createHarness({
      classifierResult: { device: "linux", confidence: 0.99, reason: "ai", model: "fake" },
    });
    const linux = await h.connectDaemon("linux");
    const win = await h.connectDaemon("win");

    await deliverComment(h, "d-dev-win", { body: "@forge device=win fix the Windows path" });
    await h.tick();

    const run = h.onlyRun();
    expect(h.decisionFor(run.id)).toMatchObject({
      source: "explicit",
      environment: "win",
      daemon_slug: "win-box",
    });
    expect(h.fakes.classifier.inputs).toHaveLength(0);
    expect(h.framesOfType(win.daemonId, "create_agent_request")).toHaveLength(1);
    expect(h.framesOfType(linux.daemonId, "create_agent_request")).toHaveLength(0);
    const frame = h.expectFrame(win.daemonId, "create_agent_request");
    expect(String((frame["config"] as Record<string, unknown>)["cwd"])).toContain("D:");
  });

  it("device=foo -> rejection comment listing linux, win and no run", async () => {
    const h = await createHarness();
    await h.connectDaemon("linux");
    await h.connectDaemon("win");

    await deliverComment(h, "d-dev-foo", { body: "@forge device=foo fix it" });
    await h.tick();

    expect(h.count("trigger_runs")).toBe(0);
    expect(h.receiptByDelivery("d-dev-foo").status).toBe("dropped");
    const bodies = h.commentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("linux");
    expect(bodies[0]).toContain("win");
    expect(bodies[0]).toContain("Valid choices");
    expect(bodies[0]?.trimEnd().endsWith(HUB_REPLY_MARKER)).toBe(true);
    expect(h.githubCalls("addReaction")).toHaveLength(0);
    expect(h.fakes.classifier.inputs).toHaveLength(0);
    expect(h.count("executions")).toBe(0);
  });

  it("label device:linux -> linux (label source, no classifier call)", async () => {
    const h = await createHarness({
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
    });
    const linux = await h.connectDaemon("linux");
    const win = await h.connectDaemon("win");

    await deliverComment(h, "d-dev-label", {
      body: "@forge fix it",
      labels: ["device:linux"],
    });
    await h.tick();

    const run = h.onlyRun();
    expect(h.decisionFor(run.id)).toMatchObject({
      source: "label",
      environment: "linux",
      daemon_slug: "linux-box",
    });
    expect(h.fakes.classifier.inputs).toHaveLength(0);
    expect(h.framesOfType(linux.daemonId, "create_agent_request")).toHaveLength(1);
    expect(h.framesOfType(win.daemonId, "create_agent_request")).toHaveLength(0);
  });

  it("single-candidate config -> no classifier call", async () => {
    const h = await createHarness({
      candidates: ["linux"],
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
      connect: ["linux", "win"],
    });

    await deliverComment(h, "d-dev-single", { body: "@forge fix it" });
    await h.tick();

    const run = h.onlyRun();
    expect(h.decisionFor(run.id)).toMatchObject({
      source: "single",
      environment: "linux",
      daemon_slug: "linux-box",
    });
    expect(h.fakes.classifier.inputs).toHaveLength(0);
    const linuxId = h.daemonIdForSlug("linux");
    expect(h.framesOfType(linuxId, "create_agent_request")).toHaveLength(1);
  });

  it("classifier unsure -> default device + notice mentions fallback", async () => {
    const h = await createHarness({
      classifierResult: { device: "unsure", confidence: 0, reason: "no signal", model: "fake" },
    });
    await h.connectDaemon("linux");
    await h.connectDaemon("win");

    await deliverComment(h, "d-dev-unsure", { body: "@forge fix it" });
    await h.tick();

    const run = h.onlyRun();
    const decision = h.decisionFor(run.id);
    expect(decision).toMatchObject({ source: "default", environment: "linux" });
    expect(decision.reason).toContain("fallback");
    expect(h.fakes.classifier.inputs).toHaveLength(1);
    const bodies = h.commentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("fallback");
    expect(bodies[0]).toContain("default linux");
  });

  it("uses the GitHub locale for system notices while keeping the exact loop-guard marker", async () => {
    const h = await createHarness({
      classifierResult: { device: "unsure", confidence: 0, reason: "no signal", model: "fake" },
    });
    writeI18nPreferences(h.ctx.sql, { panelPreference: "system", githubLocale: "zh-CN" });
    await h.connectDaemon("linux");
    await h.connectDaemon("win");

    await deliverComment(h, "d-dev-zh-notice", { body: "@forge fix it" });
    await h.tick();

    const bodies = h.commentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("未能自动判断，使用默认设备 linux");
    expect(bodies[0]).toContain("🤖 ForgeRelay · ⚙️ 系统通知");
    expect(bodies[0]?.trimEnd().endsWith(HUB_REPLY_MARKER)).toBe(true);
    expect(bodies[0]?.split(HUB_REPLY_MARKER)).toHaveLength(2);
  });

  it("classifier timeout (throws) -> default device + notice mentions fallback", async () => {
    const h = await createHarness({
      classifierResult: { device: "win", confidence: 0.99, reason: "ai", model: "fake" },
    });
    await h.connectDaemon("linux");
    await h.connectDaemon("win");
    h.failNextClassifier("classifier timeout after 3s");

    await deliverComment(h, "d-dev-timeout", { body: "@forge fix the PowerShell thing" });
    await h.tick();

    const run = h.onlyRun();
    const decision = h.decisionFor(run.id);
    expect(decision).toMatchObject({ source: "default", environment: "linux" });
    expect(decision.reason).toContain("fallback");
    expect(decision.reason).toContain("classifier timeout");
    expect(h.fakes.classifier.inputs).toHaveLength(1);
    const bodies = h.commentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("fallback");
    expect(bodies[0]).toContain("Could not auto-select");
  });
});

describe("Loop guard", () => {
  it("a comment containing the hub reply marker is dropped, creating no run", async () => {
    const h = await createHarness();
    await h.connectDaemon("linux");

    await deliverComment(h, "d-loop-marker", {
      body: `@forge fix it ${HUB_REPLY_MARKER}`,
      sender: TESTER,
    });
    await h.tick();

    expect(h.count("trigger_runs")).toBe(0);
    expect(h.receiptByDelivery("d-loop-marker")).toMatchObject({
      status: "dropped",
      drop_reason: "hub_reply",
    });
    expect(h.githubCalls("addReaction")).toHaveLength(0);
    expect(h.commentBodies()).toHaveLength(0);
  });

  it("a bot comment mentioning @forge does not trigger the fix trigger", async () => {
    const h = await createHarness();
    await h.connectDaemon("linux");

    await deliverComment(h, "d-loop-bot-comment", {
      body: "@forge fix it",
      sender: BOT_LOGIN,
    });
    await h.tick();

    expect(h.count("trigger_runs")).toBe(0);
    expect(h.receiptByDelivery("d-loop-bot-comment")).toMatchObject({
      status: "dropped",
      drop_reason: "no_match",
    });
  });

  it("bot opens a PR -> only the review trigger fires", async () => {
    const h = await createHarness();

    await deliverPullRequest(h, "d-loop-bot-pr", { sender: BOT_LOGIN, headSha: "botsha1" });
    await h.tick();

    const runs = h.runs();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.trigger_name).toBe("review");
    expect(h.decisionFor(runs[0]!.id)).toMatchObject({
      environment: "linux",
      daemon_slug: "linux-box",
    });
  });

  it("the same PR head SHA twice -> one review run; a new SHA -> a new run", async () => {
    const h = await createHarness();

    await deliverPullRequest(h, "d-review-1", { sender: BOT_LOGIN, headSha: "same-sha" });
    await h.tick();
    expect(h.count("trigger_runs")).toBe(1);

    // A second, distinct delivery (different body, hence different
    // signature) for the same PR + head SHA: receipt dedup does not apply,
    // so this exercises review_dedup itself.
    await deliverPullRequest(h, "d-review-2", {
      sender: BOT_LOGIN,
      headSha: "same-sha",
      body: "PR description, updated delivery",
    });
    await h.tick();
    expect(h.count("trigger_runs")).toBe(1);
    expect(h.receiptByDelivery("d-review-2").status).toBe("processed");

    await deliverPullRequest(h, "d-review-3", { sender: BOT_LOGIN, headSha: "new-sha" });
    await h.tick();
    expect(h.count("trigger_runs")).toBe(2);
    expect(h.runs().every((run) => run.trigger_name === "review")).toBe(true);
  });
});
