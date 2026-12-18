import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import {
  INSTALLATION_ID,
  REPO,
  REPOSITORY_ID,
  TESTER,
  createHarness,
  issueCommentPayload,
  type Harness,
} from "./harness";
import { saveConfig } from "../../src/config/store";
import { replayReceipt } from "../../src/hub/process";
import { handleMcp } from "../../src/executions/mcp";
import { deriveCompletionToken } from "../../src/executions/completion";

function prYaml(repo = REPO): string {
  return stringify({
    repo,
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: "/home/me/src/repo",
      },
    ],
    triggers: [
      {
        name: "review",
        on: "github.pull_request_created",
        max_runtime: "1h",
        review_dedup: true,
        filters: { from_users: [TESTER] },
        steps: [
          {
            id: "review",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            startup_timeout: "30m",
            auto_archive: true,
            agent: { provider: "claude", mode: "plan" },
            title: "Review #${{ event.number }}",
            prompt: [{ text: "Review PR #${{ event.number }}" }],
            github: { permissions: { contents: "read", pull_requests: "read" } },
          },
        ],
      },
      {
        name: "pushed",
        on: "github.pull_request_synchronized",
        max_runtime: "1h",
        debounce: "30s",
        filters: { from_users: [TESTER] },
        steps: [
          {
            id: "pushed",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            startup_timeout: "30m",
            agent: { provider: "claude", mode: "plan" },
            prompt: [{ text: "Push PR #${{ event.number }} head ${{ event.head_sha }}" }],
            github: { permissions: { contents: "read", pull_requests: "read" } },
          },
        ],
      },
      {
        name: "fix",
        on: "github.pull_request_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: [TESTER] },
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
    ],
  });
}

interface PrOptions {
  action?: string;
  number?: number;
  repo?: string;
  repoId?: number;
  sender?: string;
  headSha?: string;
  updatedAt?: string;
  merged?: boolean;
  body?: string;
  draft?: boolean;
}

function prPayload(options: PrOptions = {}): Record<string, unknown> {
  const sender = options.sender ?? TESTER;
  const number = options.number ?? 5;
  const action = options.action ?? "opened";
  const headSha = options.headSha ?? "1".repeat(40);
  return {
    action,
    installation: { id: INSTALLATION_ID },
    repository: { id: options.repoId ?? REPOSITORY_ID, full_name: options.repo ?? REPO },
    sender: { login: sender, type: "User" },
    ...(action === "synchronize" ? { before: "0".repeat(40), after: headSha } : {}),
    pull_request: {
      number,
      title: "Add the thing",
      body: options.body ?? "PR description",
      html_url: `https://github.test/${options.repo ?? REPO}/pull/${number}`,
      user: { login: sender },
      draft: options.draft ?? false,
      head: { sha: headSha, ref: "feat/thing" },
      labels: [],
      ...(options.updatedAt !== undefined ? { updated_at: options.updatedAt } : {}),
      ...(options.merged !== undefined ? { merged: options.merged } : {}),
    },
  };
}

async function deliver(
  h: Harness,
  deliveryId: string,
  eventName: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const result = await h.deliverWebhook({ deliveryId, eventName, payload });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
}

async function deliverAndTick(
  h: Harness,
  deliveryId: string,
  eventName: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await deliver(h, deliveryId, eventName, payload);
  await h.tick();
}

function runById(h: Harness, id: string) {
  return h.runs().find((run) => run.id === id);
}

function auditCount(h: Harness, action: string): number {
  return (
    h.ctx.sql.one<{ c: number }>("SELECT COUNT(*) AS c FROM audit_log WHERE action = ?", action)
      ?.c ?? 0
  );
}

async function startRunning(h: Harness, executionId: string, agentId: string): Promise<void> {
  await h.replyCreateAgent("linux", executionId, agentId);
  await h.replyPrompt("linux", executionId);
  await h.sendAgentUpdate("linux", agentId, "running");
}

describe("acceptance: PR closed/merged stops automatic PR work", () => {
  it("merged close stops a running automatic run, cancels the agent, archives, dispatches explicit queued work, and ignores late finish", async () => {
    const h = await createHarness({
      yaml: prYaml(),
      connect: ["linux"],
      maxConcurrent: 1,
    });
    const linuxId = h.daemonIdForSlug("linux");
    await deliverAndTick(h, "d-open-5", "pull_request", prPayload({ number: 5 }));
    const autoRun = h.onlyRun();
    const autoExecution = h.executionForRun(autoRun.id);
    expect(autoExecution.status).toBe("spawning");
    await startRunning(h, autoExecution.id, "agent-review");

    // Explicit comment-mention run on the same PR queues behind the busy slot.
    await deliverAndTick(
      h,
      "d-explicit-5",
      "issue_comment",
      issueCommentPayload({
        body: "@forge explicit same pr",
        issueNumber: 5,
        isPullRequest: true,
        commentId: 501,
      }),
    );
    const explicitRun = h.runs().find((run) => run.trigger_name === "fix")!;
    expect(explicitRun.status).not.toBe("cancelled");
    expect(h.framesOfType(linuxId, "create_agent_request")).toHaveLength(1);

    const eyesReactionId = h.ctx.sql.one<{ reaction_id: number | null }>(
      "SELECT reaction_id FROM trigger_runs WHERE id = ?",
      autoRun.id,
    )?.reaction_id;
    await deliverAndTick(
      h,
      "d-close-merged",
      "pull_request",
      prPayload({ action: "closed", number: 5, merged: true }),
    );

    expect(h.receiptByDelivery("d-close-merged")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    expect(runById(h, autoRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(
      h.ctx.sql.one(
        "SELECT status, error, cancel_state, archive_state FROM executions WHERE id = ?",
        autoExecution.id,
      ),
    ).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
      cancel_state: "sent",
      archive_state: "pending",
    });
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM step_runs WHERE run_id = ?",
        autoRun.id,
      ),
    ).toEqual({ status: "cancelled" });
    expect(
      h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", autoRun.id),
    ).toBeUndefined();
    const cancels = h.framesOfType(linuxId, "cancel_agent_request");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.["agentId"]).toBe("agent-review");
    expect(h.framesOfType(linuxId, "archive_workspace_request")).toEqual([]);
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(1);
    expect(h.commentBodies()).toEqual([]);
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toHaveLength(0);
    expect(h.githubCalls("deleteReaction").some((args) => args[3] === eyesReactionId)).toBe(true);

    // Explicit run keeps running and was offered the freed slot.
    expect(runById(h, explicitRun.id)?.status).not.toBe("cancelled");
    expect(runById(h, explicitRun.id)?.error).toBeNull();
    const explicitExecution = h.executionForRun(explicitRun.id);
    expect(explicitExecution.status).toBe("spawning");
    expect(h.framesOfType(linuxId, "create_agent_request")).toHaveLength(2);

    // Once the owed cancel is acknowledged, the auto-archive proceeds.
    await h.reply(
      "linux",
      h.pendingRequestId(autoExecution.id, "cancel_agent"),
      { error: null },
      "cancel_agent_response",
    );
    const archives = h.framesOfType(linuxId, "archive_workspace_request");
    expect(archives).toHaveLength(1);
    expect(archives[0]?.["workspaceId"]).toBe("ws-agent-review");

    // Late agent updates and MCP finish change nothing and post nothing.
    for (const status of ["running", "idle", "closed"]) {
      await h.sendAgentUpdate("linux", "agent-review", status);
    }
    const token = await deriveCompletionToken(h.ctx.secrets.completionSecret, autoExecution.id);
    const res = await handleMcp(
      h.ctx,
      autoExecution.id,
      new Request(`https://hub.test/agent-executions/${autoExecution.id}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "finish_execution",
            arguments: { status: "succeeded", summary: "late finish" },
          },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { isError?: boolean } };
    expect(body.result?.isError).toBe(true);
    expect(runById(h, autoRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(
      h.ctx.sql.one("SELECT status, error FROM executions WHERE id = ?", autoExecution.id),
    ).toEqual({ status: "cancelled", error: "pull_request_closed" });
    expect(h.commentBodies()).toEqual([]);
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(1);
  });

  it("unmerged close cancels offline-waiting and debounce-waiting automatic runs without comments", async () => {
    const h = await createHarness({
      yaml: prYaml(),
      connect: [],
      includeReview: false,
    });
    await deliverAndTick(h, "d-offline-open", "pull_request", prPayload({ number: 5 }));
    const offlineRun = h.onlyRun();
    expect(offlineRun.status).toBe("accepted");
    const commentsBeforeClose = h.commentBodies().length;
    await deliverAndTick(
      h,
      "d-offline-close",
      "pull_request",
      prPayload({ action: "closed", number: 5, merged: false }),
    );
    expect(h.receiptByDelivery("d-offline-close")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    expect(runById(h, offlineRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(
      h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", offlineRun.id),
    ).toBeUndefined();
    expect(h.commentBodies().length).toBe(commentsBeforeClose);
    expect(h.githubCalls("deleteReaction")).toHaveLength(1);
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toHaveLength(0);

    const now = h.ctx.now();
    await deliverAndTick(
      h,
      "d-debounce-push",
      "pull_request",
      prPayload({
        action: "synchronize",
        number: 6,
        headSha: "2".repeat(40),
        updatedAt: new Date(now).toISOString(),
      }),
    );
    const debounceRun = h
      .runs()
      .find((run) => run.trigger_name === "pushed" && run.item_number === 6)!;
    expect(debounceRun.status).toBe("accepted");
    expect(
      h.ctx.sql.one("SELECT available_at FROM wakeups WHERE run_id = ?", debounceRun.id),
    ).toBeDefined();
    const commentsBeforeDebounceClose = h.commentBodies().length;
    await deliverAndTick(
      h,
      "d-debounce-close",
      "pull_request",
      prPayload({ action: "closed", number: 6 }),
    );
    expect(runById(h, debounceRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(
      h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", debounceRun.id),
    ).toBeUndefined();
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM step_runs WHERE run_id = ?",
        debounceRun.id,
      ),
    ).toEqual({ status: "cancelled" });
    expect(h.commentBodies().length).toBe(commentsBeforeDebounceClose);
    h.advance(40_000);
    await h.tick();
    expect(h.count("executions")).toBe(0);
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(2);
  });

  it("leaves explicit runs, other PRs and other repos untouched and clears only the closed PR's reaction", async () => {
    const h = await createHarness({
      yaml: prYaml(),
      connect: ["linux"],
      maxConcurrent: 4,
    });
    const other = saveConfig(h.ctx, {
      yaml: prYaml("other/repo"),
      author: TESTER,
      baseVersion: null,
    });
    expect(other.ok).toBe(true);

    await deliverAndTick(h, "d-pr5", "pull_request", prPayload({ number: 5 }));
    await deliverAndTick(h, "d-pr6", "pull_request", prPayload({ number: 6 }));
    await deliverAndTick(
      h,
      "d-other",
      "pull_request",
      prPayload({ number: 5, repo: "other/repo", repoId: 456 }),
    );
    await deliverAndTick(
      h,
      "d-explicit",
      "issue_comment",
      issueCommentPayload({
        body: "@forge keep going",
        issueNumber: 5,
        isPullRequest: true,
        commentId: 700,
      }),
    );

    const closedRun = h
      .runs()
      .find(
        (run) =>
          run.repo_full_name === REPO && run.item_number === 5 && run.trigger_name === "review",
      )!;
    const otherPrRun = h
      .runs()
      .find(
        (run) =>
          run.repo_full_name === REPO && run.item_number === 6 && run.trigger_name === "review",
      )!;
    const otherRepoRun = h
      .runs()
      .find((run) => run.repo_full_name === "other/repo" && run.item_number === 5)!;
    const explicitRun = h.runs().find((run) => run.trigger_name === "fix")!;
    const closedReaction = h.ctx.sql.one<{ reaction_id: number | null }>(
      "SELECT reaction_id FROM trigger_runs WHERE id = ?",
      closedRun.id,
    )?.reaction_id;

    await deliverAndTick(
      h,
      "d-close-5",
      "pull_request",
      prPayload({ action: "closed", number: 5 }),
    );

    expect(runById(h, closedRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    for (const id of [otherPrRun.id, otherRepoRun.id, explicitRun.id]) {
      expect(runById(h, id)?.status).not.toBe("cancelled");
      expect(runById(h, id)?.error).toBeNull();
    }
    const deleted = h.githubCalls("deleteReaction");
    expect(deleted).toEqual([
      [INSTALLATION_ID, REPO, { kind: "issue", number: 5 }, closedReaction],
    ]);
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(1);
    expect(h.commentBodies()).toEqual([]);
  });

  it("redelivery and panel replay are idempotent and never double-cancel, re-comment or audit twice", async () => {
    const h = await createHarness({ yaml: prYaml(), connect: ["linux"] });
    await deliverAndTick(h, "d-open", "pull_request", prPayload({ number: 5 }));
    const run = h.onlyRun();
    const closePayload = prPayload({ action: "closed", number: 5 });
    await deliverAndTick(h, "d-close", "pull_request", closePayload);
    expect(runById(h, run.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    const receiptId = h.receiptByDelivery("d-close").id;
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(1);
    expect(h.githubCalls("deleteReaction")).toHaveLength(1);

    // Panel replay of the processed close receipt.
    expect(replayReceipt(h.ctx, receiptId)).toBe(true);
    await h.tick();
    expect(h.receiptByDelivery("d-close")).toMatchObject({
      status: "dropped",
      drop_reason: "pull_request_closed",
    });

    // A fresh GitHub delivery for the same closed PR (different body/signature,
    // as a reconcile redelivery or later close update would be).
    await deliverAndTick(
      h,
      "d-close-again",
      "pull_request",
      prPayload({ action: "closed", number: 5, merged: true }),
    );
    expect(h.receiptByDelivery("d-close-again")).toMatchObject({
      status: "dropped",
      drop_reason: "pull_request_closed",
    });
    // Exact duplicate delivery id is ignored at ingest.
    const duplicate = await h.deliverWebhook({
      deliveryId: "d-close",
      eventName: "pull_request",
      payload: closePayload,
    });
    expect(duplicate).toMatchObject({ ok: true, status: "duplicate" });
    expect(runById(h, run.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_closed",
    });
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(1);
    expect(h.githubCalls("deleteReaction")).toHaveLength(1);
    expect(h.commentBodies()).toEqual([]);
  });

  it("draft open/push create nothing and no reactions, while an explicit mention on the draft still runs", async () => {
    const h = await createHarness({ yaml: prYaml(), connect: ["linux"] });
    await deliverAndTick(
      h,
      "d-draft-open",
      "pull_request",
      prPayload({ action: "opened", number: 5, draft: true }),
    );
    expect(h.receiptByDelivery("d-draft-open")).toMatchObject({
      status: "dropped",
      drop_reason: "draft_pull_request",
    });
    await deliverAndTick(
      h,
      "d-draft-push",
      "pull_request",
      prPayload({
        action: "synchronize",
        number: 5,
        draft: true,
        headSha: "2".repeat(40),
        updatedAt: new Date(h.ctx.now()).toISOString(),
      }),
    );
    expect(h.receiptByDelivery("d-draft-push")).toMatchObject({
      status: "dropped",
      drop_reason: "draft_pull_request",
    });
    expect(h.runs()).toEqual([]);
    expect(h.count("executions")).toBe(0);
    expect(
      ["addReaction", "createComment", "deleteReaction"].flatMap((method) => h.githubCalls(method)),
    ).toEqual([]);

    await deliverAndTick(
      h,
      "d-draft-mention",
      "issue_comment",
      issueCommentPayload({
        body: "@forge mention on draft",
        issueNumber: 5,
        isPullRequest: true,
        commentId: 801,
      }),
    );
    expect(h.receiptByDelivery("d-draft-mention")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    const explicit = h.runs().find((run) => run.trigger_name === "fix")!;
    expect(explicit).toBeDefined();
    expect(explicit.status).not.toBe("cancelled");
    expect(explicit.error).toBeNull();
  });

  it("ready_for_review runs the pull_request_created trigger once and dedups the same head SHA", async () => {
    const h = await createHarness({ yaml: prYaml(), connect: ["linux"] });
    const headSha = "7".repeat(40);
    await deliverAndTick(
      h,
      "d-draft-open",
      "pull_request",
      prPayload({ action: "opened", number: 7, draft: true, headSha }),
    );
    expect(h.receiptByDelivery("d-draft-open")).toMatchObject({
      status: "dropped",
      drop_reason: "draft_pull_request",
    });
    expect(h.runs()).toEqual([]);

    await deliverAndTick(
      h,
      "d-ready-1",
      "pull_request",
      prPayload({ action: "ready_for_review", number: 7, draft: false, headSha }),
    );
    expect(h.receiptByDelivery("d-ready-1")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    expect(h.runs()).toHaveLength(1);
    expect(h.onlyRun().trigger_name).toBe("review");

    await deliverAndTick(
      h,
      "d-ready-2",
      "pull_request",
      prPayload({
        action: "ready_for_review",
        number: 7,
        draft: false,
        headSha,
        body: "PR description updated",
      }),
    );
    expect(h.receiptByDelivery("d-ready-2")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    expect(h.runs()).toHaveLength(1);
    expect(h.count("executions")).toBe(1);
  });

  it("converted_to_draft cancels running and debounce-waiting automatic runs like close", async () => {
    const h = await createHarness({ yaml: prYaml(), connect: ["linux"], maxConcurrent: 1 });
    const linuxId = h.daemonIdForSlug("linux");
    await deliverAndTick(h, "d-open-8", "pull_request", prPayload({ number: 8 }));
    const reviewRun = h.onlyRun();
    const reviewExecution = h.executionForRun(reviewRun.id);
    await startRunning(h, reviewExecution.id, "agent-convert");

    await deliverAndTick(
      h,
      "d-push-8",
      "pull_request",
      prPayload({
        action: "synchronize",
        number: 8,
        headSha: "8".repeat(40),
        updatedAt: new Date(h.ctx.now()).toISOString(),
      }),
    );
    const pushRun = h.runs().find((run) => run.trigger_name === "pushed")!;
    expect(pushRun.status).toBe("accepted");

    await deliverAndTick(
      h,
      "d-convert-8",
      "pull_request",
      prPayload({ action: "converted_to_draft", number: 8 }),
    );
    expect(h.receiptByDelivery("d-convert-8")).toMatchObject({
      status: "processed",
      drop_reason: null,
    });
    expect(runById(h, reviewRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_converted_to_draft",
    });
    expect(runById(h, pushRun.id)).toMatchObject({
      status: "cancelled",
      error: "pull_request_converted_to_draft",
    });
    expect(
      h.ctx.sql.one(
        "SELECT status, error, cancel_state FROM executions WHERE id = ?",
        reviewExecution.id,
      ),
    ).toMatchObject({
      status: "cancelled",
      error: "pull_request_converted_to_draft",
      cancel_state: "sent",
    });
    expect(
      h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", pushRun.id),
    ).toBeUndefined();
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM step_runs WHERE run_id = ?",
        pushRun.id,
      ),
    ).toEqual({ status: "cancelled" });
    const cancels = h.framesOfType(linuxId, "cancel_agent_request");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.["agentId"]).toBe("agent-convert");
    expect(auditCount(h, "run.cancel_pr_closed")).toBe(2);
    expect(h.commentBodies()).toEqual([]);
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toHaveLength(0);
    expect(h.githubCalls("deleteReaction").length).toBeGreaterThanOrEqual(1);

    await h.reply(
      "linux",
      h.pendingRequestId(reviewExecution.id, "cancel_agent"),
      { error: null },
      "cancel_agent_response",
    );
    expect(h.framesOfType(linuxId, "archive_workspace_request")).toHaveLength(1);
  });
});
