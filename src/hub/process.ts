import type { HubContext } from "./context";
import { isRecord, normalizeGitHubEvent, readGitHubTriggerUrl } from "../github/events";
import {
  classifyGitHubEvent,
  isDraftBlockedEvent,
  type GitHubClassifiedEvent,
} from "../github/classification";
import { matchTriggers } from "../github/match";
import {
  PULL_REQUEST_CI_FAILED_EVENT,
  resolveWorkflowRunPullRequest,
  workflowRunStaticDropReason,
  workflowRunTriggerCouldMatch,
} from "../github/workflow-run";
import {
  matchesInputFilters,
  parseInvocation,
  readGitHubInvocationParserMessage,
  readGitHubMention,
  type InvocationInputDefinitions,
} from "../github/invocation";
import type { NormalizedGitHubEvent } from "../github/events";
import { getActiveConfig, getProjectByRepo } from "../config/store";
import type { CompiledTrigger } from "../config/compile";
import { executionIdFor } from "./ids";
import {
  routeRun,
  isFallbackDefault,
  existingDecisionForRun,
  type RoutingDecision,
} from "./routing";
import {
  HUB_REPLY_MARKER,
  acknowledge,
  clearRunReaction,
  rejectionNotice,
  routingNotice,
  supersededNotice,
} from "./replies";
import { enqueueTerminalNotifications, processDueNotifications } from "./notifications";
import { SCHEDULE_TICK_EVENT, WEBHOOK_RECEIVED_EVENT } from "../config/compile";
import { processWebhookReceipt } from "../webhooks/process";
import {
  PULL_REQUEST_CLOSED_REASON,
  PULL_REQUEST_CONVERTED_TO_DRAFT_REASON,
} from "../executions/lifecycle";
import {
  cancelAutomaticRunsForPullRequest,
  isPullRequestCancellationPayload,
  readPullRequestCancelAction,
  readPullRequestCancellationTarget,
} from "../executions/pr-close";

// Receipt processing (design §2.3, plan §7): classify → match → parse
// invocation → route → accept run in one transaction → reactions/notices.
// Scheduler dispatch is separate (process only creates the wakeup).
//
// Idempotency (design §9 I4/I5): every write after an `await` is conditional
// (INSERT … ON CONFLICT DO NOTHING, natural-key lookups), an existing run
// for (receipt, project, trigger) short-circuits routing so the AI is never
// called twice for one run, and reactions/notices are only posted for a run
// this call actually inserted. Calling processReceipt twice — or after
// replayReceipt re-queues the pending work — converges to the same state.
//
// trigger_runs.prompt stores the full raw triggering comment (wake word,
// prefix text and signature included), matching upstream. The invocation
// parser still reads declared key=value inputs and the wake-word filter is
// separate; only the stored/dispatched prompt keeps the entire message.

const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 60_000;
const MAX_ATTEMPTS = 8;
const DEBOUNCE_MAX_WAIT_MS = 15 * 60_000;
const HEX_SHA = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;

/** Push ordering snapshot used by comparePush (issue #32). */
export interface PushOrder {
  updatedAt: number | null;
  before: string | null;
  head: string | null;
}

/** Tolerant input shape for comparePush (accepts canonical + column/snake aliases). */
export type PushOrderInput = {
  updatedAt?: number | null;
  updated_at?: number | null;
  push_updated_at?: number | null;
  before?: string | null;
  beforeSha?: string | null;
  before_sha?: string | null;
  push_before_sha?: string | null;
  head?: string | null;
  headSha?: string | null;
  head_sha?: string | null;
  push_head_sha?: string | null;
};

function pickNumber(...values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
    if (value === null) return null;
  }
  return null;
}

function pickSha(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === "string") return value.toLowerCase();
    if (value === null) return null;
  }
  return null;
}

function normalizePush(input: PushOrderInput): PushOrder {
  return {
    updatedAt: pickNumber(input.updatedAt, input.updated_at, input.push_updated_at),
    before: pickSha(input.before, input.beforeSha, input.before_sha, input.push_before_sha),
    head: pickSha(input.head, input.headSha, input.head_sha, input.push_head_sha),
  };
}

/**
 * Order two PR pushes (issue #32). Pure function:
 *  - same head SHA as the latest sibling → duplicate;
 *  - differing push_updated_at (both present) decides newer/stale;
 *  - equal/missing updated_at: stale only when old.before === new.head and
 *    new.before !== old.head (new looks like the older force-push chain),
 *    otherwise newer by arrival order.
 */
export function comparePush(
  newPushInput: PushOrderInput,
  oldPushInput: PushOrderInput,
): "newer" | "stale" | "duplicate" {
  const newPush = normalizePush(newPushInput);
  const oldPush = normalizePush(oldPushInput);
  if (newPush.head !== null && oldPush.head !== null && newPush.head === oldPush.head) {
    return "duplicate";
  }
  if (
    newPush.updatedAt !== null &&
    oldPush.updatedAt !== null &&
    newPush.updatedAt !== oldPush.updatedAt
  ) {
    return newPush.updatedAt > oldPush.updatedAt ? "newer" : "stale";
  }
  if (
    oldPush.before !== null &&
    newPush.head !== null &&
    oldPush.before === newPush.head &&
    newPush.before !== oldPush.head
  ) {
    return "stale";
  }
  return "newer";
}

function readValidSha(value: unknown): string | null {
  if (typeof value !== "string" || !HEX_SHA.test(value)) return null;
  return value.toLowerCase();
}

/** Validate untrusted push ordering payload fields; invalid values become null. */
export function readPushOrder(payload: unknown): PushOrder {
  const top = isRecord(payload) ? payload : undefined;
  const pr = nestedRecord(payload, "pull_request");
  const rawUpdated = pr?.["updated_at"];
  let updatedAt: number | null = null;
  if (typeof rawUpdated === "string") {
    const parsed = Date.parse(rawUpdated);
    if (Number.isFinite(parsed)) updatedAt = Math.trunc(parsed);
  } else if (typeof rawUpdated === "number" && Number.isFinite(rawUpdated)) {
    updatedAt = Math.trunc(rawUpdated);
  }
  return {
    updatedAt,
    before: readValidSha(top?.["before"]),
    head: readValidSha(top?.["after"]),
  };
}

interface ReceiptRow {
  id: string;
  delivery_id: string;
  event_name: string;
  payload: string;
  status: string;
  repository_id: number | null;
}

interface RunRow {
  id: string;
  status: string;
  debounce_until: number | null;
}

interface SiblingRow {
  id: string;
  status: string;
  review_key: string | null;
  debounce_started_at: number | null;
  debounce_until: number | null;
  push_updated_at: number | null;
  push_before_sha: string | null;
  push_head_sha: string | null;
  reaction_id: number | null;
  reaction_content: string | null;
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
]);

function siblingPush(row: SiblingRow): PushOrder {
  return {
    updatedAt: row.push_updated_at,
    before: row.push_before_sha,
    head: row.push_head_sha,
  };
}

function loadDebounceSiblings(
  ctx: HubContext,
  projectId: string,
  triggerName: string,
  repo: string,
  itemNumber: number | null,
): SiblingRow[] {
  return ctx.sql.all<SiblingRow>(
    "SELECT id, status, review_key, debounce_started_at, debounce_until, push_updated_at, " +
      "push_before_sha, push_head_sha, reaction_id, reaction_content FROM trigger_runs " +
      "WHERE project_id = ? AND trigger_name = ? AND repo_full_name = ? AND item_number IS ? " +
      "AND debounce_started_at IS NOT NULL ORDER BY created_at ASC, rowid ASC",
    projectId,
    triggerName,
    repo,
    itemNumber,
  );
}

function latestSiblingByPushOrder(siblings: readonly SiblingRow[]): SiblingRow | undefined {
  let latest: SiblingRow | undefined;
  for (const sibling of siblings) {
    if (latest === undefined) {
      latest = sibling;
      continue;
    }
    const cmp = comparePush(siblingPush(sibling), siblingPush(latest));
    if (cmp === "newer" || cmp === "duplicate") latest = sibling;
  }
  return latest;
}

function isUndispatchedSibling(ctx: HubContext, row: SiblingRow): boolean {
  if (row.status !== "accepted" && row.status !== "queued") return false;
  const execution = ctx.sql.one<{ id: string }>(
    "SELECT id FROM executions WHERE run_id = ? LIMIT 1",
    row.id,
  );
  return execution === undefined;
}

function markReceipt(
  ctx: HubContext,
  receiptId: string,
  status: "processed" | "dropped",
  dropReason: string | null,
): void {
  ctx.sql.run(
    "UPDATE receipts SET status = ?, drop_reason = ?, processed_at = ? WHERE id = ?",
    status,
    dropReason,
    ctx.now(),
    receiptId,
  );
}

function setMeta(ctx: HubContext, key: string, value: string): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}

function deletePendingWork(ctx: HubContext, receiptId: string): void {
  ctx.sql.run("DELETE FROM pending_work WHERE receipt_id = ?", receiptId);
}

function dropReceipt(ctx: HubContext, receiptId: string, reason: string): void {
  markReceipt(ctx, receiptId, "dropped", reason);
  deletePendingWork(ctx, receiptId);
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const child = value[key];
  return isRecord(child) ? child : undefined;
}

function headShaFor(payload: unknown, classified: GitHubClassifiedEvent): string | null {
  if (classified.pullRequest?.headSha) return classified.pullRequest.headSha;
  const head = nestedRecord(nestedRecord(payload, "pull_request"), "head");
  const sha = head?.["sha"];
  if (typeof sha === "string" && sha.length > 0) return sha;
  // synchronized payloads also carry the pushed head at top-level `after`;
  // use it only as a validated fallback when pull_request.head.sha is absent.
  return readValidSha(isRecord(payload) ? payload["after"] : undefined);
}

function prNumberFor(payload: unknown, classified: GitHubClassifiedEvent): number | null {
  if (classified.item?.number !== null && classified.item?.number !== undefined) {
    return classified.item.number;
  }
  const pr = nestedRecord(payload, "pull_request");
  if (typeof pr?.["number"] === "number") return pr["number"];
  const issue = nestedRecord(payload, "issue");
  if (typeof issue?.["number"] === "number") return issue["number"];
  return null;
}

function reviewKeyFor(
  trigger: CompiledTrigger,
  event: NormalizedGitHubEvent,
  classified: GitHubClassifiedEvent,
): string | null {
  if (trigger.on === PULL_REQUEST_CI_FAILED_EVENT) {
    // PR CI dedup is inherent (unlike opt-in review_dedup): one analysis per
    // PR + head SHA + workflow + trigger. The workflow id/path/key prevents
    // independent failing workflows on the same commit from collapsing into
    // one another, while rerun attempts of the same workflow share the key.
    const workflowKey = classified.workflowRun?.workflowKey;
    const prNumber = prNumberFor(event.payload, classified);
    const headSha = headShaFor(event.payload, classified);
    if (
      workflowKey === null ||
      workflowKey === undefined ||
      prNumber === null ||
      headSha === null
    ) {
      return null;
    }
    return `${event.repo}#${prNumber}@${headSha}#ci:${encodeURIComponent(workflowKey)}#${trigger.name}`;
  }
  if (!trigger.reviewDedup) return null;
  const isPullRequest =
    classified.item?.type === "pull_request" ||
    nestedRecord(event.payload, "pull_request") !== undefined ||
    nestedRecord(nestedRecord(event.payload, "issue"), "pull_request") !== undefined;
  if (!isPullRequest) return null;
  const prNumber = prNumberFor(event.payload, classified);
  const headSha = headShaFor(event.payload, classified);
  if (prNumber === null || headSha === null) return null;
  return `${event.repo}#${prNumber}@${headSha}#${trigger.name}`;
}

function buildContext(
  event: NormalizedGitHubEvent,
  classified: GitHubClassifiedEvent,
): Record<string, unknown> {
  const item = classified.item;
  const body = item?.body ?? classified.text ?? "";
  const title = item?.title ?? "";
  const url = item?.url ?? readGitHubTriggerUrl(event.payload) ?? null;
  const lines: string[] = [];
  if (title.length > 0) lines.push(`Title: ${title}`);
  if (url !== null) lines.push(`URL: ${url}`);
  if (classified.labels.length > 0) lines.push(`Labels: ${classified.labels.join(", ")}`);
  if (classified.workflowRun !== null) {
    if (classified.workflowRun.name !== null)
      lines.push(`Workflow: ${classified.workflowRun.name}`);
    if (classified.workflowRun.runUrl !== null)
      lines.push(`Workflow run: ${classified.workflowRun.runUrl}`);
    if (classified.workflowRun.runId !== null)
      lines.push(`Run ID: ${classified.workflowRun.runId}`);
    if (classified.workflowRun.runAttempt !== null) {
      lines.push(`Attempt: ${classified.workflowRun.runAttempt}`);
    }
  }
  if (body.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(body);
  }
  return {
    repo: event.repo,
    number: item?.number ?? null,
    title,
    url,
    actor: classified.actor,
    headSha: headShaFor(event.payload, classified),
    workflowName: classified.workflowRun?.name ?? null,
    workflowRunId: classified.workflowRun?.runId ?? null,
    workflowRunUrl: classified.workflowRun?.runUrl ?? null,
    workflowRunAttempt: classified.workflowRun?.runAttempt ?? null,
    labels: [...classified.labels],
    body,
    isPullRequest: item?.type === "pull_request",
    contextText: lines.join("\n"),
  };
}

function invocationDefinitions(trigger: CompiledTrigger): InvocationInputDefinitions {
  const mutable: Record<string, InvocationInputDefinitions[string]> = {};
  for (const [name, input] of Object.entries(trigger.inputs)) {
    mutable[name] = {
      type: input.type,
      required: input.required,
      ...(input.default !== undefined ? { default: input.default } : {}),
      ...(input.choices !== undefined ? { choices: [...input.choices] } : {}),
    };
  }
  if (trigger.routing?.input !== undefined) {
    mutable[trigger.routing.input] = {
      type: "string",
      choices: [...trigger.routing.candidates],
    };
  }
  return Object.freeze(mutable) as InvocationInputDefinitions;
}

function daemonIdForSlug(ctx: HubContext, slug: string): string | null {
  const row = ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = ?", slug);
  return row?.id ?? null;
}

function handleProcessingError(ctx: HubContext, receiptId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const receipt = ctx.sql.one<{ id: string }>("SELECT id FROM receipts WHERE id = ?", receiptId);
    if (receipt === undefined) {
      ctx.log("warn", "process_receipt_missing", { receiptId, error: message });
      return;
    }
    const pending = ctx.sql.one<{ attempts: number }>(
      "SELECT attempts FROM pending_work WHERE receipt_id = ?",
      receiptId,
    );
    const attempts = (pending?.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      markReceipt(ctx, receiptId, "dropped", "error");
      deletePendingWork(ctx, receiptId);
      ctx.log("error", "process_receipt_gave_up", { receiptId, attempts, error: message });
      return;
    }
    // First retry waits 30s, doubling per attempt, capped at 30 minutes.
    const backoff = Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000);
    const availableAt = ctx.now() + backoff;
    ctx.sql.run(
      "INSERT INTO pending_work (receipt_id, available_at, attempts, last_error) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(receipt_id) DO UPDATE SET available_at = excluded.available_at, " +
        "attempts = excluded.attempts, last_error = excluded.last_error",
      receiptId,
      availableAt,
      attempts,
      message,
    );
    ctx.log("warn", "process_receipt_failed", { receiptId, attempts, error: message });
  } catch (secondary) {
    ctx.log("error", "process_receipt_error_handling_failed", {
      receiptId,
      error: secondary instanceof Error ? secondary.message : String(secondary),
    });
  }
}

/**
 * Re-queue pending work for an existing receipt (panel manual replay, design
 * §9 I2). Idempotency is guaranteed by the run/decision unique keys in
 * processReceipt, so replaying a processed receipt neither duplicates runs
 * nor re-calls the AI. Returns false when the receipt does not exist.
 */
export function replayReceipt(ctx: HubContext, receiptId: string): boolean {
  const receipt = ctx.sql.one<{ id: string; event_name: string }>(
    "SELECT id, event_name FROM receipts WHERE id = ?",
    receiptId,
  );
  if (receipt === undefined) {
    ctx.log("warn", "replay_receipt_missing", { receiptId });
    return false;
  }
  // Issue #8: schedule.tick receipts are owned by the Hub clock; replaying
  // one must never create or repeat a scheduled run.
  if (receipt.event_name === SCHEDULE_TICK_EVENT) {
    ctx.log("warn", "replay_receipt_schedule_tick_ignored", { receiptId });
    return false;
  }
  ctx.sql.run(
    "INSERT INTO pending_work (receipt_id, available_at, attempts, last_error) VALUES (?, ?, 0, NULL) " +
      "ON CONFLICT(receipt_id) DO UPDATE SET available_at = excluded.available_at, attempts = 0, last_error = NULL",
    receiptId,
    ctx.now(),
  );
  return true;
}

export async function processReceipt(ctx: HubContext, receiptId: string): Promise<void> {
  try {
    const receipt = ctx.sql.one<ReceiptRow>(
      "SELECT id, delivery_id, event_name, payload, status, repository_id FROM receipts WHERE id = ?",
      receiptId,
    );
    if (receipt === undefined) {
      ctx.log("warn", "process_receipt_missing", { receiptId });
      return;
    }
    const initialStatus = receipt.status;

    // Inbound webhook triggers (`webhook.received`, src/webhooks/inbound.ts):
    // the secret was authenticated and the receipt + idempotency ledger
    // committed at accept time; process it without GitHub event parsing or
    // any GitHub installation/token dependency.
    if (receipt.event_name === WEBHOOK_RECEIVED_EVENT) {
      await processWebhookReceipt(ctx, receiptId, receipt.payload);
      return;
    }

    // Issue #8: schedule.tick receipts exist only as provenance for runs
    // accepted by processDueSchedules. A forged GitHub delivery with
    // X-GitHub-Event: schedule.tick (or any manual requeue) must never create
    // or repeat a scheduled run.
    if (receipt.event_name === SCHEDULE_TICK_EVENT) {
      dropReceipt(ctx, receiptId, "schedule_tick_receipt");
      return;
    }

    // GitHub App installation changes (Fix 2b): schedule a sync on the next
    // alarm tick instead of trigger matching. Handled before normalize —
    // installation payloads may carry no repository at all.
    if (
      receipt.event_name === "installation" ||
      receipt.event_name === "installation_repositories"
    ) {
      setMeta(ctx, "next_github_sync_at", String(ctx.now()));
      dropReceipt(ctx, receiptId, "installation_event");
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(receipt.payload) as unknown;
    } catch {
      dropReceipt(ctx, receiptId, "invalid_event");
      return;
    }

    // A signed pull_request closed/merged or converted_to_draft delivery
    // stops automatic PR work for that repo + PR before the repo-enable
    // check, loop guard and trigger matching (a PR body carrying the reply
    // marker must not defeat the cancellation, and surviving states such as
    // disabled repos still stop old runs).
    if (receipt.event_name === "pull_request" && isPullRequestCancellationPayload(payload)) {
      const action = readPullRequestCancelAction(payload);
      const reason =
        action === "converted_to_draft"
          ? PULL_REQUEST_CONVERTED_TO_DRAFT_REASON
          : PULL_REQUEST_CLOSED_REASON;
      const target = readPullRequestCancellationTarget(payload);
      const cancelledCount =
        target === null ? 0 : await cancelAutomaticRunsForPullRequest(ctx, target, reason);
      if (cancelledCount > 0) {
        markReceipt(ctx, receiptId, "processed", null);
      } else {
        markReceipt(ctx, receiptId, "dropped", reason);
      }
      deletePendingWork(ctx, receiptId);
      return;
    }

    let event = normalizeGitHubEvent(receipt.event_name, receipt.delivery_id, payload, ctx.now);
    if (event === undefined) {
      dropReceipt(ctx, receiptId, "invalid_event");
      return;
    }

    if (event.type === "workflow_run") {
      const staticDropReason = workflowRunStaticDropReason(event.payload);
      if (staticDropReason !== null) {
        dropReceipt(ctx, receiptId, staticDropReason);
        return;
      }
    }

    let classified = classifyGitHubEvent(event);

    // Draft PRs create no run for automatic created/synchronized (and CI
    // failed after resolution below) events. Explicit comment/label triggers
    // are not blocked.
    if (isDraftBlockedEvent(classified)) {
      dropReceipt(ctx, receiptId, "draft_pull_request");
      return;
    }

    // Per-repository enable switch (Fix 2c, design §8 GitHub page): a known
    // repo that is disabled never reaches matching. No row -> allowed, so a
    // fresh deploy works before the first sync populates the table.
    const repoId = event.repositoryId ?? receipt.repository_id;
    if (repoId !== null && repoId !== undefined) {
      const disabled = ctx.sql.one<{ enabled: number }>(
        "SELECT enabled FROM github_repositories WHERE repository_id = ? AND enabled = 0 LIMIT 1",
        repoId,
      );
      if (disabled !== undefined) {
        dropReceipt(ctx, receiptId, "repo_disabled");
        return;
      }
    }

    // Loop guard (design §4.3): never act on our own comments.
    if (classified.text.includes(HUB_REPLY_MARKER)) {
      dropReceipt(ctx, receiptId, "hub_reply");
      return;
    }

    const project = getProjectByRepo(ctx.sql, event.repo);
    const active = project === undefined ? undefined : getActiveConfig(ctx.sql, project.id);
    if (project === undefined || active === undefined) {
      dropReceipt(ctx, receiptId, "no_project");
      return;
    }
    const config = active.config;

    if (event.type === "workflow_run") {
      // Do not spend a GitHub API call when no configured CI trigger can
      // match this workflow name; actor/label/text filters are evaluated
      // after resolution because they depend on PR data.
      const workflowPayload = event.payload;
      const couldMatch = config.triggers.some((trigger) =>
        workflowRunTriggerCouldMatch(trigger, workflowPayload),
      );
      if (!couldMatch) {
        dropReceipt(ctx, receiptId, "no_match");
        return;
      }
      const resolution = await resolveWorkflowRunPullRequest(ctx.github, event);
      if (resolution.status === "drop") {
        dropReceipt(ctx, receiptId, resolution.reason);
        return;
      }
      event = resolution.event;
      classified = classifyGitHubEvent(event);
      // CI draft flag comes from the PR the Hub fetched during resolution.
      if (isDraftBlockedEvent(classified)) {
        dropReceipt(ctx, receiptId, "draft_pull_request");
        return;
      }
      // The loop guard normally runs on the initial payload above. For CI
      // the PR title/body only becomes available after resolution, so apply
      // the same guard to the enriched text before any matching.
      if (classified.text.includes(HUB_REPLY_MARKER)) {
        dropReceipt(ctx, receiptId, "hub_reply");
        return;
      }
    }

    const matches = matchTriggers(config, event);
    if (matches.length === 0) {
      dropReceipt(ctx, receiptId, "no_match");
      return;
    }

    let anyAccepted = false;
    let anyDedupSkipped = false;
    let anyRejected = false;
    let anyStale = false;

    for (const match of matches) {
      const trigger = config.triggers.find((candidate) => candidate.name === match.trigger.name);
      if (trigger === undefined) continue;

      const parserMessage = readGitHubInvocationParserMessage(event, trigger.filters);
      const mention = readGitHubMention(event, trigger.filters);
      const invocation = parseInvocation(
        classified.text,
        invocationDefinitions(trigger),
        mention,
        parserMessage,
      );

      const target = {
        installationId: event.installationId,
        repo: event.repo,
        issueNumber: classified.item?.number ?? null,
        commentId: classified.commentId,
        commentKind: classified.commentKind,
      };

      if (invocation.status === "rejected") {
        anyRejected = true;
        // Only notify on the first processing pass; replays/reprocessing
        // must not spam duplicate rejection comments.
        if (initialStatus === "received") {
          const choices =
            invocation.rejection.code === "invalid_choice"
              ? invocation.rejection.choices
              : trigger.routing?.candidates;
          await rejectionNotice(ctx, {
            ...target,
            rejection: invocation.rejection,
            ...(choices !== undefined ? { choices: [...choices] } : {}),
          });
        }
        continue;
      }

      if (
        trigger.filters?.inputs !== undefined &&
        !matchesInputFilters(invocation.inputs, trigger.filters.inputs)
      ) {
        continue;
      }

      // Already accepted for this receipt? Reuse the stored decision and
      // skip every side effect (AI once, reactions/notices at most once).
      const existingRun = ctx.sql.one<RunRow>(
        "SELECT id, status, debounce_until FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
        receiptId,
        project.id,
        trigger.name,
      );
      if (existingRun !== undefined) {
        const existingDecision = existingDecisionForRun(ctx, existingRun.id);
        if (existingDecision !== undefined) {
          anyAccepted = true;
          continue;
        }
        // A superseded/cancelled run must never be revived by replay/repair
        // (issue #32 rule 6): no routing repair, no wakeup re-creation.
        if (TERMINAL_RUN_STATUSES.has(existingRun.status)) {
          anyAccepted = true;
          continue;
        }
        // Run without a decision should not occur (the accept transaction
        // writes both atomically). Repair it conditionally, without
        // re-posting notices, rather than calling the AI per attempt.
        const repaired: RoutingDecision = await routeRun(ctx, {
          runId: existingRun.id,
          receiptId,
          projectId: project.id,
          triggerName: trigger.name,
          config,
          trigger,
          inputs: invocation.inputs,
          event,
          classified,
        });
        const repairNow = ctx.now();
        const repairDaemonId = daemonIdForSlug(ctx, repaired.daemonSlug);
        ctx.sql.transaction(() => {
          // Re-check inside the transaction: a supersede may have run while
          // the repair route was awaited. Never revive a cancelled run or
          // re-create its wakeup; and never restart a debounce timer.
          const current = ctx.sql.one<RunRow>(
            "SELECT id, status, debounce_until FROM trigger_runs WHERE id = ?",
            existingRun.id,
          );
          if (current === undefined || TERMINAL_RUN_STATUSES.has(current.status)) return;
          ctx.sql.run(
            "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
            existingRun.id,
            repaired.source,
            repaired.environment,
            repaired.daemonSlug,
            repaired.confidence ?? null,
            repaired.reason ?? null,
            repaired.model ?? null,
            repairNow,
          );
          ctx.sql.run(
            "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
              "ON CONFLICT(run_id) DO NOTHING",
            existingRun.id,
            current.debounce_until ?? repairNow,
            repairDaemonId,
          );
        });
        anyAccepted = true;
        continue;
      }

      const reviewKey = reviewKeyFor(trigger, event, classified);
      const debounceMs = trigger.debounceMs ?? null;
      const isDebounce = debounceMs !== null && debounceMs > 0;
      if (!isDebounce && reviewKey !== null) {
        const deduped = ctx.sql.one<RunRow>(
          "SELECT id, status, debounce_until FROM trigger_runs WHERE review_key = ? LIMIT 1",
          reviewKey,
        );
        if (deduped !== undefined) {
          anyDedupSkipped = true;
          continue;
        }
      }

      // Route first (AI may be consulted here, once), then accept.
      const runId = ctx.uuid();
      const decision = await routeRun(ctx, {
        runId,
        receiptId,
        projectId: project.id,
        triggerName: trigger.name,
        config,
        trigger,
        inputs: invocation.inputs,
        event,
        classified,
      });

      const now = ctx.now();
      const stepRunIds = trigger.steps.map(() => ctx.uuid());
      // executionIdFor is async (WebCrypto): compute all ids BEFORE the
      // synchronous accept transaction.
      const executionIds: string[] = [];
      for (let index = 0; index < trigger.steps.length; index += 1) {
        executionIds.push(
          await executionIdFor(runId, active.version, trigger.name, stepRunIds[index]!),
        );
      }
      const waitingForDaemonId = daemonIdForSlug(ctx, decision.daemonSlug);
      const contextJson = JSON.stringify(buildContext(event, classified));
      const prompt = classified.text;

      if (isDebounce) {
        const push = readPushOrder(event.payload);
        const itemNumber = classified.item?.number ?? null;
        type DebounceOutcome =
          | { kind: "duplicate" }
          | { kind: "stale" }
          | { kind: "dedup"; clearReactionRunId: string | null }
          | { kind: "conflict" }
          | { kind: "inserted"; rerouteSuperseded: number };
        const outcomeRef: { value: DebounceOutcome | null } = { value: null };
        ctx.sql.transaction(() => {
          // A concurrent pass of the SAME receipt already accepted this run:
          // never supersede it with itself (the raced-run path below).
          const sameReceipt = ctx.sql.one<{ id: string }>(
            "SELECT id FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
            receiptId,
            project.id,
            trigger.name,
          );
          if (sameReceipt !== undefined) {
            outcomeRef.value = { kind: "conflict" };
            return;
          }
          // Re-read siblings inside the accept transaction: the routeRun
          // await above gave another receipt time to accept meanwhile.
          const siblings = loadDebounceSiblings(
            ctx,
            project.id,
            trigger.name,
            event.repo,
            itemNumber,
          );
          const latest = latestSiblingByPushOrder(siblings);
          if (latest !== undefined) {
            const cmp = comparePush(push, siblingPush(latest));
            // Duplicate rule applies only while the latest sibling is
            // undispatched or live; terminal siblings fall through to
            // review_dedup / run again.
            if (cmp === "duplicate" && !TERMINAL_RUN_STATUSES.has(latest.status)) {
              outcomeRef.value = { kind: "duplicate" };
              return;
            }
            if (cmp === "stale") {
              outcomeRef.value = { kind: "stale" };
              return;
            }
          }

          const undispatched = siblings.filter((sibling) => isUndispatchedSibling(ctx, sibling));
          let earliestStart: number | null = null;
          for (const old of undispatched) {
            if (old.debounce_started_at !== null) {
              earliestStart =
                earliestStart === null
                  ? old.debounce_started_at
                  : Math.min(earliestStart, old.debounce_started_at);
            }
            ctx.sql.run(
              "UPDATE trigger_runs SET status = 'cancelled', error = 'superseded_by_newer_push', " +
                "review_key = NULL, updated_at = ? WHERE id = ? AND status IN ('accepted', 'queued')",
              now,
              old.id,
            );
            ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", old.id);
            ctx.sql.run(
              "UPDATE step_runs SET status = 'cancelled', updated_at = ? WHERE run_id = ? " +
                "AND status NOT IN ('succeeded', 'failed', 'cancelled', 'skipped')",
              now,
              old.id,
            );
          }

          // Review dedup for debounce runs runs after superseding cleared
          // the review_key of undispatched siblings, so an undispatched
          // sibling being superseded never counts as a hit.
          if (reviewKey !== null) {
            const deduped = ctx.sql.one<RunRow>(
              "SELECT id, status, debounce_until FROM trigger_runs WHERE review_key = ? LIMIT 1",
              reviewKey,
            );
            if (deduped !== undefined) {
              const keeper =
                [...undispatched]
                  .reverse()
                  .find((old) => old.reaction_content === "eyes" && old.reaction_id !== null) ??
                null;
              for (const old of undispatched) {
                if (
                  old.id !== keeper?.id &&
                  (old.reaction_content !== null || old.reaction_id !== null)
                ) {
                  ctx.sql.run(
                    "UPDATE trigger_runs SET reaction_id = NULL, reaction_content = NULL WHERE id = ?",
                    old.id,
                  );
                }
              }
              outcomeRef.value = { kind: "dedup", clearReactionRunId: keeper?.id ?? null };
              return;
            }
          }

          // New run inherits the shared PR 👀 (if any) from a superseded
          // sibling; clearing the old row's metadata transfers ownership.
          const reactionSource =
            [...undispatched]
              .reverse()
              .find((old) => old.reaction_content === "eyes" && old.reaction_id !== null) ?? null;
          const debounceStartedAt = earliestStart ?? now;
          const debounceUntil = Math.max(
            now,
            Math.min(now + debounceMs, debounceStartedAt + DEBOUNCE_MAX_WAIT_MS),
          );
          const startupDeadlineAt =
            debounceUntil + (trigger.steps[0]?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
          const deadlineAt = debounceUntil + trigger.maxRuntimeMs;
          const runInsert = ctx.sql.run(
            "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
              "review_key, repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
              "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at, " +
              "reaction_id, reaction_content, debounce_until, debounce_started_at, push_updated_at, push_before_sha, push_head_sha) " +
              "VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
              "ON CONFLICT DO NOTHING",
            runId,
            receiptId,
            project.id,
            active.version,
            trigger.name,
            reviewKey,
            event.repo,
            event.installationId,
            itemNumber,
            classified.commentId,
            classified.commentKind,
            JSON.stringify(invocation.inputs),
            prompt,
            contextJson,
            startupDeadlineAt,
            deadlineAt,
            now,
            now,
            reactionSource?.reaction_id ?? null,
            reactionSource !== null ? "eyes" : null,
            debounceUntil,
            debounceStartedAt,
            push.updatedAt,
            push.before,
            push.head,
          );
          if (runInsert.changes === 0) {
            outcomeRef.value = { kind: "conflict" };
            return;
          }
          for (const old of undispatched) {
            if (old.reaction_content !== null || old.reaction_id !== null) {
              ctx.sql.run(
                "UPDATE trigger_runs SET reaction_id = NULL, reaction_content = NULL WHERE id = ?",
                old.id,
              );
            }
          }
          ctx.sql.run(
            "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
            runId,
            decision.source,
            decision.environment,
            decision.daemonSlug,
            decision.confidence ?? null,
            decision.reason ?? null,
            decision.model ?? null,
            now,
          );
          trigger.steps.forEach((_step, ordinal) => {
            ctx.sql.run(
              "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING",
              stepRunIds[ordinal]!,
              runId,
              ordinal,
              trigger.steps[ordinal]!.id,
              executionIds[ordinal]!,
              now,
              now,
            );
          });
          ctx.sql.run(
            "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
              "ON CONFLICT(run_id) DO NOTHING",
            runId,
            debounceUntil,
            waitingForDaemonId,
          );
          let rerouteSuperseded = 0;
          if (decision.source === "explicit") {
            const prior = ctx.sql.all<{ id: string }>(
              "SELECT r.id FROM trigger_runs r LEFT JOIN routing_decisions d ON d.run_id = r.id " +
                "WHERE r.repo_full_name = ? AND r.item_number IS ? " +
                "AND r.trigger_name = ? AND r.status IN ('accepted', 'queued') AND r.id != ? " +
                "AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.run_id = r.id) " +
                "AND (d.environment IS NULL OR d.environment != ? OR d.daemon_slug != ?)",
              event.repo,
              itemNumber,
              trigger.name,
              runId,
              decision.environment,
              decision.daemonSlug,
            );
            for (const old of prior) {
              ctx.sql.run(
                "UPDATE trigger_runs SET status = 'rejected', error = 'superseded by reroute', updated_at = ? WHERE id = ?",
                now,
                old.id,
              );
              ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", old.id);
              enqueueTerminalNotifications(ctx, old.id, { reaction: "-1" });
              rerouteSuperseded += 1;
            }
          }
          outcomeRef.value = { kind: "inserted", rerouteSuperseded };
        });

        const outcome: DebounceOutcome = outcomeRef.value ?? { kind: "conflict" };
        if (outcome.kind === "duplicate") {
          anyDedupSkipped = true;
          continue;
        }
        if (outcome.kind === "stale") {
          anyStale = true;
          continue;
        }
        if (outcome.kind === "dedup") {
          anyDedupSkipped = true;
          if (outcome.clearReactionRunId !== null) {
            await clearRunReaction(ctx, outcome.clearReactionRunId);
          }
          continue;
        }
        if (outcome.kind === "conflict") {
          const racedRun = ctx.sql.one<RunRow>(
            "SELECT id, status, debounce_until FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
            receiptId,
            project.id,
            trigger.name,
          );
          if (racedRun !== undefined) {
            anyAccepted = true;
          } else {
            anyDedupSkipped = true;
          }
          continue;
        }
        anyAccepted = true;
        await acknowledge(ctx, target, runId);
        if (decision.source === "ai" || isFallbackDefault(decision)) {
          await routingNotice(ctx, {
            ...target,
            decision,
            inputName: trigger.routing?.input ?? "device",
            mention: trigger.filters?.pattern ?? trigger.filters?.contains,
          });
        }
        if (outcome.rerouteSuperseded > 0) {
          await supersededNotice(ctx, target);
          await processDueNotifications(ctx);
        }
        continue;
      }

      const startupDeadlineAt =
        now + (trigger.steps[0]?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
      const deadlineAt = now + trigger.maxRuntimeMs;

      let supersededCount = 0;
      const inserted = ctx.sql.transaction((): boolean => {
        const runInsert = ctx.sql.run(
          "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
            "review_key, repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
            "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?) " +
            "ON CONFLICT DO NOTHING",
          runId,
          receiptId,
          project.id,
          active.version,
          trigger.name,
          reviewKey,
          event.repo,
          event.installationId,
          classified.item?.number ?? null,
          classified.commentId,
          classified.commentKind,
          JSON.stringify(invocation.inputs),
          prompt,
          contextJson,
          startupDeadlineAt,
          deadlineAt,
          now,
          now,
        );
        if (runInsert.changes === 0) return false;

        ctx.sql.run(
          "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
          runId,
          decision.source,
          decision.environment,
          decision.daemonSlug,
          decision.confidence ?? null,
          decision.reason ?? null,
          decision.model ?? null,
          now,
        );
        trigger.steps.forEach((_step, ordinal) => {
          ctx.sql.run(
            "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
              "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING",
            stepRunIds[ordinal]!,
            runId,
            ordinal,
            trigger.steps[ordinal]!.id,
            executionIds[ordinal]!,
            now,
            now,
          );
        });
        ctx.sql.run(
          "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
            "ON CONFLICT(run_id) DO NOTHING",
          runId,
          now,
          waitingForDaemonId,
        );
        // Reroute cancellation (design §3.2): an explicit reroute for this
        // item cancels earlier accepted/queued runs for the same
        // repo+item+trigger that were never dispatched (no executions row)
        // and were routed to a DIFFERENT device; dispatched runs are left
        // alone. Runs only after the new run's insert succeeded, and never
        // the new run itself. A repeat explicit comment naming the SAME
        // device is a separate queued task, not a reroute (§3.4 FIFO queue:
        // several explicit comments for one device queue up), so prior
        // same-device runs are kept.
        if (decision.source === "explicit") {
          const prior = ctx.sql.all<{ id: string }>(
            "SELECT r.id FROM trigger_runs r LEFT JOIN routing_decisions d ON d.run_id = r.id " +
              "WHERE r.repo_full_name = ? AND r.item_number IS ? " +
              "AND r.trigger_name = ? AND r.status IN ('accepted', 'queued') AND r.id != ? " +
              "AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.run_id = r.id) " +
              "AND (d.environment IS NULL OR d.environment != ? OR d.daemon_slug != ?)",
            event.repo,
            classified.item?.number ?? null,
            trigger.name,
            runId,
            decision.environment,
            decision.daemonSlug,
          );
          for (const old of prior) {
            ctx.sql.run(
              "UPDATE trigger_runs SET status = 'rejected', error = 'superseded by reroute', updated_at = ? WHERE id = ?",
              now,
              old.id,
            );
            ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", old.id);
            // The old run becomes terminal here, so its terminal reaction is
            // persisted in this same accept/cancel transaction (issue #21).
            enqueueTerminalNotifications(ctx, old.id, { reaction: "-1" });
            supersededCount += 1;
          }
        }
        return true;
      });

      if (!inserted) {
        // Conflict on (receipt, project, trigger) means a concurrent accept
        // won; a conflict with no such run is the review_dedup key — skip
        // silently either way (design §4.3/§9 I4).
        const racedRun = ctx.sql.one<RunRow>(
          "SELECT id, status, debounce_until FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
          receiptId,
          project.id,
          trigger.name,
        );
        if (racedRun !== undefined) {
          anyAccepted = true;
        } else {
          anyDedupSkipped = true;
        }
        continue;
      }

      anyAccepted = true;
      await acknowledge(ctx, target, runId);
      if (decision.source === "ai" || isFallbackDefault(decision)) {
        await routingNotice(ctx, {
          ...target,
          decision,
          inputName: trigger.routing?.input ?? "device",
          mention: trigger.filters?.pattern ?? trigger.filters?.contains,
        });
      }
      if (supersededCount > 0) {
        await supersededNotice(ctx, target);
        // Deliver the terminal reactions that were atomically enqueued with
        // the superseded runs above. Failures remain pending for the alarm.
        await processDueNotifications(ctx);
      }
    }

    if (anyAccepted || anyDedupSkipped) {
      markReceipt(ctx, receiptId, "processed", null);
    } else if (anyRejected) {
      markReceipt(ctx, receiptId, "dropped", "invocation_rejected");
    } else if (anyStale) {
      markReceipt(ctx, receiptId, "dropped", "stale_push");
    } else {
      markReceipt(ctx, receiptId, "dropped", "no_match");
    }
    deletePendingWork(ctx, receiptId);
  } catch (error) {
    handleProcessingError(ctx, receiptId, error);
  }
}
