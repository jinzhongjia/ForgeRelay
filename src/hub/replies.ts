import type { HubContext } from "./context";
import type { ReactionTarget } from "../github/types";
import { githubRetryDelayMs, isRetryableGitHubError } from "../github/app-auth";
import type { RoutingDecision } from "./routing";
import {
  formatInvocationRejection,
  type InvocationRejection,
} from "../github/invocation";
import { HUB_REPLY_MARKER, formatHubComment } from "./comment-format";

// GitHub feedback (design §3.5, plan §7). Every comment ends with the hidden
// marker; process.ts drops events whose text contains it before matching, so
// the hub's own comments can never retrigger a trigger (loop guard, §4.3).
// All functions swallow/log failures and never throw: a failed reaction or
// comment must not fail receipt processing.

export { HUB_REPLY_MARKER };

export interface ReplyTarget {
  installationId: number;
  repo: string;
  issueNumber: number | null;
  commentId?: number | null;
  /**
   * Reaction endpoint kind for `commentId` (R10): `"review_comment"` for PR
   * review comments, `"comment"` (also the default when omitted, e.g. rows
   * rebuilt from trigger_runs) for issue/PR conversation comments.
   */
  commentKind?: "comment" | "review_comment" | null;
}

function logFailure(ctx: HubContext, event: string, error: unknown): void {
  ctx.log("warn", event, {
    error: error instanceof Error ? error.message : String(error),
  });
}

async function postComment(
  ctx: HubContext,
  target: ReplyTarget,
  body: string,
): Promise<void> {
  if (target.issueNumber === null || target.issueNumber === undefined) {
    ctx.log("warn", "reply_skipped_no_issue_number", { repo: target.repo });
    return;
  }
  try {
    await ctx.github.createComment(
      target.installationId,
      target.repo,
      target.issueNumber,
      formatHubComment(body, { kind: "notice" }),
    );
  } catch (error) {
    logFailure(ctx, "reply_comment_failed", error);
  }
}

/** Reaction endpoint target for a reply target (comment when present, else item). */
function reactionTargetFor(target: ReplyTarget): ReactionTarget | null {
  if (target.commentId !== null && target.commentId !== undefined) {
    return target.commentKind === "review_comment"
      ? { kind: "review_comment", id: target.commentId }
      : { kind: "comment", id: target.commentId };
  }
  if (target.issueNumber === null || target.issueNumber === undefined) return null;
  return { kind: "issue", number: target.issueNumber };
}

/** Normalize a client/fake reaction result (legacy fakes may return undefined). */
function reactionIdOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * 👀 on the triggering comment when there is one, else on the issue/PR.
 * When `runId` is given, the created reaction id (and content) is stored on
 * the run row so the terminal-state lifecycle (`reactToRunOutcome`) can
 * delete the 👀 and replace it with 👍/👎. Failures are logged and swallowed:
 * a failed reaction must never fail run processing.
 */
export async function acknowledge(
  ctx: HubContext,
  target: ReplyTarget,
  runId?: string,
): Promise<number | null> {
  try {
    const reactionTarget = reactionTargetFor(target);
    if (reactionTarget === null) {
      ctx.log("warn", "reply_skipped_no_issue_number", { repo: target.repo });
      return null;
    }
    const reactionId = reactionIdOrNull(
      await ctx.github.addReaction(
        target.installationId,
        target.repo,
        reactionTarget,
        "eyes",
      ),
    );
    if (runId !== undefined) {
      try {
        ctx.sql.run(
          "UPDATE trigger_runs SET reaction_id = ?, reaction_content = 'eyes', updated_at = ? " +
            "WHERE id = ? AND (reaction_content IS NULL OR reaction_content = 'eyes')",
          reactionId,
          ctx.now(),
          runId,
        );
      } catch (error) {
        logFailure(ctx, "reply_reaction_persist_failed", error);
      }
    }
    return reactionId;
  } catch (error) {
    logFailure(ctx, "reply_reaction_failed", error);
    return null;
  }
}

interface RunReactionRow {
  id: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  comment_id: number | null;
  comment_kind: string | null;
  reaction_id: number | null;
  reaction_content: string | null;
  reaction_attempts: number | null;
  reaction_retry_at: number | null;
}

/** Total terminal-reaction attempts before giving up on transient errors. */
export const MAX_REACTION_ATTEMPTS = 4;
/** Backoff base when GitHub sent no Retry-After (doubles per attempt). */
const REACTION_BACKOFF_BASE_MS = 30_000;
/** Upper bound for any single retry delay (also caps a huge Retry-After). */
const REACTION_MAX_DELAY_MS = 3_600_000;
/** Lease held while an attempt is in flight (crash -> retried after it). */
const REACTION_ATTEMPT_LEASE_MS = 5 * 60_000;
/** Due retries processed per scheduler pass. */
const MAX_REACTION_RETRIES_PER_CALL = 20;

function reactionRetryDelayMs(error: unknown, attempts: number, now: number): number {
  const asked = githubRetryDelayMs(error, now);
  const delay = asked ?? REACTION_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(REACTION_MAX_DELAY_MS, Math.max(1_000, delay));
}

/**
 * Terminal-state reaction for a run (upstream provider.ts
 * `reactToLifecycle` / `deletePreviousReaction`, ported): delete the stored
 * 👀 (when there is one) and post `content` ("+1" on success, "-1" on every
 * non-success terminal outcome), storing the new reaction id.
 *
 * Deviation from upstream (intentional): upstream reacts per agent
 * execution (completed / failed / machine terminated); ForgeRelay reacts
 * once, on the run's terminal state. A multi-step run therefore does not
 * show 👍 while later steps are still running — only the run's final
 * outcome is reflected. Callers invoke this when the run itself becomes
 * terminal (succeeded / failed / timed_out / rejected), not per step.
 * Cancelled (superseded) runs use clearRunReaction instead: no 👎.
 *
 * Idempotent: the terminal content is claimed atomically on the run row
 * (`reaction_content` NULL/'eyes' -> '+1'/'-1', `reaction_retry_at` = now)
 * before any GitHub call, so a run that already carries 👍/👎 never gets
 * duplicate reactions even if a terminal path runs twice (or concurrently).
 * The first attempt runs inline; transient failures (429 / rate-limited
 * 403 / 5xx / network) are retried by the scheduler honouring Retry-After
 * (upstream PR #252), up to MAX_REACTION_ATTEMPTS, then given up with a
 * warn log. A 404 target settles silently. Failures never change or block
 * the run outcome or its reply comment.
 */
export async function reactToRunOutcome(
  ctx: HubContext,
  runId: string,
  content: "+1" | "-1",
): Promise<void> {
  try {
    const run = ctx.sql.one<{ reaction_content: string | null }>(
      "SELECT reaction_content FROM trigger_runs WHERE id = ?",
      runId,
    );
    if (run === undefined) return;
    if (run.reaction_content === "+1" || run.reaction_content === "-1") return;

    const claimed = ctx.sql.run(
      "UPDATE trigger_runs SET reaction_content = ?, reaction_attempts = 0, " +
        "reaction_retry_at = ?, updated_at = ? " +
        "WHERE id = ? AND (reaction_content IS NULL OR reaction_content = 'eyes')",
      content,
      ctx.now(),
      ctx.now(),
      runId,
    );
    if (claimed.changes === 0) return;
    await attemptTerminalReaction(ctx, runId);
  } catch (error) {
    logFailure(ctx, "reply_reaction_failed", error);
  }
}

/**
 * Scheduler pass: re-attempt terminal reactions whose retry time is due.
 * Never throws.
 */
export async function retryDueReactions(ctx: HubContext): Promise<void> {
  let rows: { id: string }[];
  try {
    rows = ctx.sql.all<{ id: string }>(
      "SELECT id FROM trigger_runs WHERE reaction_retry_at IS NOT NULL AND reaction_retry_at <= ? " +
        "ORDER BY reaction_retry_at ASC LIMIT ?",
      ctx.now(),
      MAX_REACTION_RETRIES_PER_CALL,
    );
  } catch (error) {
    logFailure(ctx, "reply_reaction_retry_scan_failed", error);
    return;
  }
  for (const row of rows) {
    try {
      await attemptTerminalReaction(ctx, row.id);
    } catch (error) {
      logFailure(ctx, "reply_reaction_failed", error);
    }
  }
}

/** Earliest pending terminal-reaction retry (for the alarm), or null. */
export function nextReactionRetryAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ at: number | null }>(
    "SELECT MIN(reaction_retry_at) AS at FROM trigger_runs WHERE reaction_retry_at IS NOT NULL",
  );
  return row?.at ?? null;
}

function settleReaction(ctx: HubContext, runId: string, reactionId: number | null): void {
  ctx.sql.run(
    "UPDATE trigger_runs SET reaction_id = ?, reaction_retry_at = NULL, updated_at = ? WHERE id = ?",
    reactionId,
    ctx.now(),
    runId,
  );
}

/**
 * One attempt at the claimed terminal reaction. While `reaction_retry_at`
 * is set, `reaction_id` still holds the 👀 id (if any) to delete; it is
 * cleared after the first delete attempt (a failed delete never blocks the
 * terminal reaction) and replaced by the 👍/👎 id once that is created.
 */
async function attemptTerminalReaction(ctx: HubContext, runId: string): Promise<void> {
  const run = ctx.sql.one<RunReactionRow>(
    "SELECT id, repo_full_name, installation_id, item_number, comment_id, comment_kind, " +
      "reaction_id, reaction_content, reaction_attempts, reaction_retry_at " +
      "FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (run === undefined || run.reaction_retry_at === null) return;
  const content = run.reaction_content;
  if (content !== "+1" && content !== "-1") return;
  const now = ctx.now();
  if (run.reaction_retry_at > now) return;

  // Lease this attempt (and count it up front so crash loops stay bounded).
  const attempts = (run.reaction_attempts ?? 0) + 1;
  const leased = ctx.sql.run(
    "UPDATE trigger_runs SET reaction_attempts = ?, reaction_retry_at = ?, updated_at = ? " +
      "WHERE id = ? AND reaction_retry_at = ?",
    attempts,
    now + REACTION_ATTEMPT_LEASE_MS,
    now,
    runId,
    run.reaction_retry_at,
  );
  if (leased.changes === 0) return;

  const target = reactionTargetFor({
    installationId: run.installation_id,
    repo: run.repo_full_name,
    issueNumber: run.item_number,
    commentId: run.comment_id,
    commentKind: run.comment_kind === "review_comment" ? "review_comment" : "comment",
  });
  if (target === null) {
    settleReaction(ctx, runId, null);
    return;
  }

  const previousReactionId = reactionIdOrNull(run.reaction_id);
  if (previousReactionId !== null) {
    if (typeof ctx.github.deleteReaction === "function") {
      try {
        await ctx.github.deleteReaction(
          run.installation_id,
          run.repo_full_name,
          target,
          previousReactionId,
        );
      } catch (error) {
        logFailure(ctx, "reply_delete_reaction_failed", error);
      }
    }
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = NULL, updated_at = ? WHERE id = ?",
      ctx.now(),
      runId,
    );
  }

  let created: number | null;
  try {
    created = reactionIdOrNull(
      await ctx.github.addReaction(run.installation_id, run.repo_full_name, target, content),
    );
  } catch (error) {
    if (isRetryableGitHubError(error) && attempts < MAX_REACTION_ATTEMPTS) {
      const delayMs = reactionRetryDelayMs(error, attempts, ctx.now());
      ctx.sql.run(
        "UPDATE trigger_runs SET reaction_retry_at = ?, updated_at = ? WHERE id = ?",
        ctx.now() + delayMs,
        ctx.now(),
        runId,
      );
      ctx.log("warn", "reply_reaction_retry_scheduled", {
        runId,
        attempts,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    settleReaction(ctx, runId, null);
    ctx.log("warn", "reply_reaction_gave_up", {
      runId,
      attempts,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  // created === null: target gone / inaccessible (404) — settle, no retry.
  settleReaction(ctx, runId, created);
}

/**
 * Remove the stored 👀 from a superseded (cancelled) run without posting a
 * replacement reaction. Steering a live continuation cancels older runs;
 * they are not failures, so they must not get 👎 or a failure comment.
 * Idempotent and failure-swallowing like reactToRunOutcome.
 */
export async function clearRunReaction(ctx: HubContext, runId: string): Promise<void> {
  try {
    const run = ctx.sql.one<RunReactionRow>(
      "SELECT id, repo_full_name, installation_id, item_number, comment_id, " +
        "comment_kind, reaction_id, reaction_content FROM trigger_runs WHERE id = ?",
      runId,
    );
    if (run === undefined || run.reaction_content !== "eyes") return;
    const target = reactionTargetFor({
      installationId: run.installation_id,
      repo: run.repo_full_name,
      issueNumber: run.item_number,
      commentId: run.comment_id,
      commentKind: run.comment_kind === "review_comment" ? "review_comment" : "comment",
    });
    const claimed = ctx.sql.run(
      "UPDATE trigger_runs SET reaction_content = NULL, reaction_id = NULL, updated_at = ? " +
        "WHERE id = ? AND reaction_content = 'eyes'",
      ctx.now(),
      runId,
    );
    if (claimed.changes === 0) return;
    const previousReactionId = reactionIdOrNull(run.reaction_id);
    if (
      target !== null &&
      previousReactionId !== null &&
      typeof ctx.github.deleteReaction === "function"
    ) {
      try {
        await ctx.github.deleteReaction(
          run.installation_id,
          run.repo_full_name,
          target,
          previousReactionId,
        );
      } catch (error) {
        logFailure(ctx, "reply_delete_reaction_failed", error);
      }
    }
  } catch (error) {
    logFailure(ctx, "reply_reaction_failed", error);
  }
}

export interface RoutingNoticeInput extends ReplyTarget {
  decision: RoutingDecision;
  /** Routing input name for the reroute hint (`device` by default). */
  inputName?: string;
}

/**
 * Auto-routing notice. Callers invoke this only for `ai` decisions and for
 * `default` decisions reached after an AI fallback (design §3.5/§3.2:
 * transparent, reroutable); explicit/label/single decisions stay quiet.
 */
export async function routingNotice(
  ctx: HubContext,
  input: RoutingNoticeInput,
): Promise<void> {
  const { decision } = input;
  const inputName = input.inputName ?? "device";
  const deviceLabel = decision.daemonSlug
    ? `${decision.environment} (${decision.daemonSlug})`
    : decision.environment;
  const lines: string[] = [];
  if (decision.source === "ai") {
    lines.push(`已派发到 ${deviceLabel}（自动判断）。`);
    lines.push(`Dispatched to ${deviceLabel} (auto-selected).`);
  } else {
    lines.push(`未能自动判断，使用默认设备 ${deviceLabel}。`);
    lines.push(`Could not auto-select a device; using the default ${deviceLabel}.`);
  }
  if (decision.reason !== undefined && decision.reason.length > 0) {
    lines.push(`原因 / Reason: ${decision.reason}`);
  }
  if (decision.confidence !== undefined && decision.confidence !== null) {
    lines.push(`置信度 / Confidence: ${decision.confidence}`);
  }
  lines.push(
    `回复 \`@forge ${inputName}=<name>\` 改派设备。Reply \`@forge ${inputName}=<name>\` to reroute.`,
  );
  await postComment(ctx, input, lines.join("\n"));
}

/**
 * Reroute cancellation notice (design §3.2): posted once when an explicit
 * reroute (`device=...`) superseded an earlier still-queued run for the
 * same item. The caller guarantees the old run was rejected and its wakeup
 * deleted in the accept transaction before this is sent.
 */
export async function supersededNotice(ctx: HubContext, target: ReplyTarget): Promise<void> {
  await postComment(
    ctx,
    target,
    "之前的排队请求已取消，已按新的指定改派。\nThe earlier queued request was cancelled; rerouted as requested.",
  );
}

export interface RejectionNoticeInput extends ReplyTarget {
  rejection: InvocationRejection;
  /** Valid choices to list beyond the rejection itself, when known. */
  choices?: readonly unknown[];
}

export async function rejectionNotice(
  ctx: HubContext,
  input: RejectionNoticeInput,
): Promise<void> {
  const reason = formatInvocationRejection(input.rejection);
  const choices =
    input.rejection.code === "invalid_choice"
      ? input.rejection.choices
      : input.choices;
  const choiceText =
    choices !== undefined && choices.length > 0
      ? choices.map((choice) => String(choice)).join(", ")
      : undefined;
  const lines = [
    `⚠️ 参数无效 / Invalid invocation: ${reason}.`,
    ...(choiceText !== undefined ? [`合法取值 / Valid choices: ${choiceText}`] : []),
  ];
  await postComment(ctx, input, lines.join("\n"));
}

export interface QueuedNoticeInput extends ReplyTarget {
  environment?: string;
  daemonSlug?: string;
  device?: string;
}

export async function queuedNotice(
  ctx: HubContext,
  input: QueuedNoticeInput,
): Promise<void> {
  const device = input.daemonSlug ?? input.device ?? input.environment ?? "device";
  await postComment(
    ctx,
    input,
    `设备离线，已排队（${device}），上线后执行。\nDevice offline, queued (${device}); it will run when the device comes online.`,
  );
}

export interface UnknownDeviceNoticeInput extends ReplyTarget {
  device?: string;
  environment?: string;
  daemonSlug?: string;
  choices?: readonly string[];
}

export async function unknownDeviceNotice(
  ctx: HubContext,
  input: UnknownDeviceNoticeInput,
): Promise<void> {
  const device = input.device ?? input.environment ?? input.daemonSlug ?? "unknown";
  const lines = [
    `未知设备 / Unknown device: ${device}.`,
    ...(input.choices !== undefined && input.choices.length > 0
      ? [`合法取值 / Valid choices: ${input.choices.join(", ")}`]
      : []),
  ];
  await postComment(ctx, input, lines.join("\n"));
}

export interface StartupTimeoutNoticeInput extends ReplyTarget {
  environment?: string;
  daemonSlug?: string;
  device?: string;
  reason?: string;
}

export async function startupTimeoutNotice(
  ctx: HubContext,
  input: StartupTimeoutNoticeInput,
): Promise<void> {
  const device = input.daemonSlug ?? input.device ?? input.environment;
  const deviceText = device !== undefined ? `（${device}）` : "";
  const reasonText =
    input.reason !== undefined && input.reason.length > 0 ? ` ${input.reason}` : "";
  await postComment(
    ctx,
    input,
    `启动超时${deviceText}：设备未在时限内开始执行，已取消。${reasonText}\nStartup timed out${deviceText}: the device did not start in time; cancelled.${reasonText}`,
  );
}
