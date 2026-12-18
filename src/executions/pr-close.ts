import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import { clearRunReaction } from "../hub/replies";
import { getRevision } from "../config/store";
import { isRecord } from "../github/events";
import { PULL_REQUEST_CLOSED_REASON, PULL_REQUEST_CONVERTED_TO_DRAFT_REASON } from "./lifecycle";
import { cancelRunInTransaction, followUpCancelledExecutions } from "./stop";

// Automatic PR work stops when the PR is closed/merged or converted to draft
// (signed GitHub `pull_request` actions `closed` and `converted_to_draft`).
// Only runs whose pinned trigger is an automatic PR event are cancelled;
// explicit comment mentions, label events, issue events, inbound webhooks and
// schedules keep running. Nothing here posts a comment or 👎; each cancelled
// run's 👀 is removed after commit. All database transitions for one delivery
// commit in one transaction.

const AUTOMATIC_PR_TRIGGER_EVENTS: ReadonlySet<string> = new Set([
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.pull_request_ci_failed",
]);

export type PullRequestCancelAction = "closed" | "converted_to_draft";

export interface ClosedPullRequestTarget {
  repo: string;
  number: number;
}

/** True for a GitHub pull_request payload whose action is `closed` (merged or not). */
export function isPullRequestClosedPayload(payload: unknown): boolean {
  return isRecord(payload) && payload["action"] === "closed";
}

/** Read `closed` / `converted_to_draft` from the signed pull_request payload. */
export function readPullRequestCancelAction(payload: unknown): PullRequestCancelAction | null {
  if (!isRecord(payload)) return null;
  const action = payload["action"];
  return action === "closed" || action === "converted_to_draft" ? action : null;
}

/** True when the payload is a signed pull_request close or converted-to-draft action. */
export function isPullRequestCancellationPayload(payload: unknown): boolean {
  return readPullRequestCancelAction(payload) !== null;
}

/**
 * Read the repository full name and PR number from the signed payload.
 * Missing, non-string repo or non-positive/non-integer PR numbers yield null
 * and the delivery is ignored.
 */
export function readPullRequestCancellationTarget(
  payload: unknown,
): ClosedPullRequestTarget | null {
  if (!isPullRequestCancellationPayload(payload)) return null;
  const repository = isRecord(payload) ? payload["repository"] : undefined;
  const pullRequest = isRecord(payload) ? payload["pull_request"] : undefined;
  const repo = isRecord(repository) ? repository["full_name"] : undefined;
  const number = isRecord(pullRequest) ? pullRequest["number"] : undefined;
  if (typeof repo !== "string" || repo.length === 0) return null;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
  return { repo, number };
}

/** Closed-only compatibility helper (also used by existing tests). */
export function readClosedPullRequestTarget(payload: unknown): ClosedPullRequestTarget | null {
  return isPullRequestClosedPayload(payload) ? readPullRequestCancellationTarget(payload) : null;
}

interface CandidateRunRow {
  id: string;
  project_id: string;
  config_version: number;
  trigger_name: string;
  receipt_event_name: string | null;
  receipt_action: string | null;
}

function receiptLooksLikeAutomaticPrEvent(row: CandidateRunRow): boolean {
  if (row.receipt_event_name === "pull_request") {
    return (
      row.receipt_action === "opened" ||
      row.receipt_action === "ready_for_review" ||
      row.receipt_action === "synchronize"
    );
  }
  return row.receipt_event_name === "workflow_run" && row.receipt_action === "completed";
}

function triggerIsAutomaticPullRequestEvent(
  ctx: HubContext,
  row: CandidateRunRow,
  cache: Map<string, boolean>,
): boolean {
  const key = `${row.project_id}:${row.config_version}:${row.trigger_name}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const revision = getRevision(ctx.sql, row.project_id, row.config_version);
  const trigger = revision?.config.triggers.find((item) => item.name === row.trigger_name);
  // The pinned config is authoritative; the receipt fallback only covers a
  // missing revision (for example a directly seeded legacy row).
  const automatic =
    trigger !== undefined
      ? AUTOMATIC_PR_TRIGGER_EVENTS.has(trigger.on)
      : receiptLooksLikeAutomaticPrEvent(row);
  cache.set(key, automatic);
  return automatic;
}

/**
 * Cancel every unfinished automatic PR run for this repo + PR number in one
 * transaction, then remove their 👀 and run the shared post-cancel follow-up
 * (owed agent cancel, lease release, archive plan, next queued dispatch).
 * Returns the number of runs cancelled (0 on redelivery/replay/no match).
 */
export async function cancelAutomaticRunsForPullRequest(
  ctx: HubContext,
  target: ClosedPullRequestTarget,
  reason: string = PULL_REQUEST_CLOSED_REASON,
): Promise<number> {
  const cancelledRunIds: string[] = [];
  const cancelledExecutionIds: string[] = [];

  ctx.sql.transaction(() => {
    const rows = ctx.sql.all<CandidateRunRow>(
      "SELECT r.id, r.project_id, r.config_version, r.trigger_name, " +
        "rc.event_name AS receipt_event_name, rc.action AS receipt_action " +
        "FROM trigger_runs r LEFT JOIN receipts rc ON rc.id = r.receipt_id " +
        "WHERE r.repo_full_name = ? AND r.item_number = ? " +
        "AND r.status IN ('accepted', 'queued', 'running') ORDER BY r.created_at ASC, r.id ASC",
      target.repo,
      target.number,
    );
    const automaticCache = new Map<string, boolean>();
    for (const row of rows) {
      if (!triggerIsAutomaticPullRequestEvent(ctx, row, automaticCache)) continue;
      const cancellation = cancelRunInTransaction(ctx, row.id, reason, {
        preserveCreateAgent: true,
      });
      if (!cancellation.cancelled) continue;
      cancelledRunIds.push(row.id);
      cancelledExecutionIds.push(...cancellation.cancelledExecutionIds);
      audit(ctx, "github", "run.cancel_pr_closed", row.id, {});
    }
  });

  if (cancelledRunIds.length === 0) return 0;

  for (const runId of cancelledRunIds) {
    await clearRunReaction(ctx, runId);
  }
  await followUpCancelledExecutions(ctx, cancelledExecutionIds, {
    dispatchFailureEvent: "run.cancel_pr_closed_dispatch_failed",
  });
  return cancelledRunIds.length;
}

export async function cancelAutomaticRunsForClosedPullRequest(
  ctx: HubContext,
  target: ClosedPullRequestTarget,
): Promise<number> {
  return cancelAutomaticRunsForPullRequest(ctx, target, PULL_REQUEST_CLOSED_REASON);
}

// Keep the constant referenced by this module's exports for callers that
// handle both cancellation actions.
export { PULL_REQUEST_CLOSED_REASON, PULL_REQUEST_CONVERTED_TO_DRAFT_REASON };
