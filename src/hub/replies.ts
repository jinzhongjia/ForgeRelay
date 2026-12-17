import type { HubContext } from "./context";
import type { ReactionTarget } from "../github/types";
import type { RoutingDecision } from "./routing";
import type { InvocationRejection } from "../github/invocation";
import {
  formatGitHubInvocationRejection,
  formatStartupTimeoutNotice,
  translateGitHubMessage,
} from "../i18n/github/format";
import { githubLocaleOf } from "../i18n/preferences";
import { HUB_REPLY_MARKER, formatHubComment } from "./comment-format";
import {
  anotherLiveRunNeedsEyes,
  enqueueTerminalNotifications,
  processDueNotifications,
} from "./notifications";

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
  locale = githubLocaleOf(ctx.sql),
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
      formatHubComment(body, { kind: "notice" }, locale),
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

/** Find an existing live run's 👀 id on the same target (issue #32 sharing). */
function sharedLiveEyesReactionId(
  ctx: HubContext,
  target: ReplyTarget,
  excludeRunId: string,
): number | null {
  // PR runs react on the PR itself (no comment target), so they share the
  // one 👀 reaction. Comment reactions stay per-comment.
  if (target.commentId !== null && target.commentId !== undefined) return null;
  if (target.issueNumber === null || target.issueNumber === undefined) return null;
  const row = ctx.sql.one<{ reaction_id: number | null }>(
    "SELECT reaction_id FROM trigger_runs WHERE id != ? AND status IN ('accepted', 'queued', 'running') " +
      "AND installation_id = ? AND repo_full_name = ? AND comment_id IS NULL AND item_number = ? " +
      "AND reaction_content = 'eyes' AND reaction_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
    excludeRunId,
    target.installationId,
    target.repo,
    target.issueNumber,
  );
  return reactionIdOrNull(row?.reaction_id);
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
    // Issue #32: when this run already carries a transferred/shared 👀, or
    // another live run on the same target already has one, reuse that
    // reaction id instead of posting a duplicate. PR runs share one 👀.
    if (runId !== undefined) {
      const current = ctx.sql.one<{
        reaction_id: number | null;
        reaction_content: string | null;
      }>("SELECT reaction_id, reaction_content FROM trigger_runs WHERE id = ?", runId);
      if (
        current?.reaction_content === "eyes" &&
        current.reaction_id !== null &&
        reactionIdOrNull(current.reaction_id) !== null
      ) {
        return current.reaction_id;
      }
      const existingId = sharedLiveEyesReactionId(ctx, target, runId);
      if (existingId !== null) {
        try {
          ctx.sql.run(
            "UPDATE trigger_runs SET reaction_id = ?, reaction_content = 'eyes', updated_at = ? " +
              "WHERE id = ? AND (reaction_content IS NULL OR reaction_content = 'eyes')",
            existingId,
            ctx.now(),
            runId,
          );
        } catch (error) {
          logFailure(ctx, "reply_reaction_persist_failed", error);
        }
        return existingId;
      }
    }
    const reactionId = reactionIdOrNull(
      await ctx.github.addReaction(target.installationId, target.repo, reactionTarget, "eyes"),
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
}

/**
 * Compatibility helper for terminal-state reactions. Production terminal
 * transitions enqueue their reaction in the transition transaction; this
 * helper exists for repair/legacy callers and simply enqueues the durable
 * task now, then processes due work. It never uses the old claim-first
 * `reaction_content` optimization, so an API failure remains retryable.
 */
export async function reactToRunOutcome(
  ctx: HubContext,
  runId: string,
  content: "+1" | "-1",
): Promise<void> {
  try {
    enqueueTerminalNotifications(ctx, runId, { reaction: content });
    await processDueNotifications(ctx);
  } catch (error) {
    logFailure(ctx, "reply_reaction_failed", error);
  }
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
      typeof ctx.github.deleteReaction === "function" &&
      !anotherLiveRunNeedsEyes(ctx, runId, run, previousReactionId)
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
  /** Wake word derived from the trigger filter (`@forge` by default). */
  mention?: string;
}

/**
 * Auto-routing notice. Callers invoke this only for `ai` decisions and for
 * `default` decisions reached after an AI fallback (design §3.5/§3.2:
 * transparent, reroutable); explicit/label/single decisions stay quiet.
 */
export async function routingNotice(ctx: HubContext, input: RoutingNoticeInput): Promise<void> {
  const { decision } = input;
  const locale = githubLocaleOf(ctx.sql);
  const inputName = input.inputName ?? "device";
  const deviceLabel = decision.daemonSlug
    ? `${decision.environment} (${decision.daemonSlug})`
    : decision.environment;
  const lines: string[] = [];
  if (decision.source === "ai") {
    lines.push(translateGitHubMessage(locale, "github.routing.auto", { device: deviceLabel }));
  } else {
    lines.push(translateGitHubMessage(locale, "github.routing.default", { device: deviceLabel }));
  }
  if (decision.reason !== undefined && decision.reason.length > 0) {
    lines.push(
      translateGitHubMessage(locale, "github.routing.reason", { reason: decision.reason }),
    );
  }
  if (decision.confidence !== undefined && decision.confidence !== null) {
    lines.push(
      translateGitHubMessage(locale, "github.routing.confidence", {
        confidence: decision.confidence,
      }),
    );
  }
  lines.push(
    translateGitHubMessage(locale, "github.routing.reroute", {
      mention: input.mention ?? "@forge",
      inputName,
    }),
  );
  await postComment(ctx, input, lines.join("\n"), locale);
}

/**
 * Reroute cancellation notice (design §3.2): posted once when an explicit
 * reroute (`device=...`) superseded an earlier still-queued run for the
 * same item. The caller guarantees the old run was rejected and its wakeup
 * deleted in the accept transaction before this is sent.
 */
export async function supersededNotice(ctx: HubContext, target: ReplyTarget): Promise<void> {
  const locale = githubLocaleOf(ctx.sql);
  await postComment(
    ctx,
    target,
    translateGitHubMessage(locale, "github.notice.superseded"),
    locale,
  );
}

export interface RejectionNoticeInput extends ReplyTarget {
  rejection: InvocationRejection;
  /** Valid choices to list beyond the rejection itself, when known. */
  choices?: readonly unknown[];
}

export async function rejectionNotice(ctx: HubContext, input: RejectionNoticeInput): Promise<void> {
  const locale = githubLocaleOf(ctx.sql);
  const reason = formatGitHubInvocationRejection(input.rejection, locale);
  const choices =
    input.rejection.code === "invalid_choice" ? input.rejection.choices : input.choices;
  const choiceText =
    choices !== undefined && choices.length > 0
      ? choices.map((choice) => String(choice)).join(", ")
      : undefined;
  const lines = [
    translateGitHubMessage(locale, "github.invocation.invalid", { reason }),
    ...(choiceText !== undefined
      ? [translateGitHubMessage(locale, "github.invocation.validChoices", { choices: choiceText })]
      : []),
  ];
  await postComment(ctx, input, lines.join("\n"), locale);
}

export interface QueuedNoticeInput extends ReplyTarget {
  environment?: string;
  daemonSlug?: string;
  device?: string;
}

export async function queuedNotice(ctx: HubContext, input: QueuedNoticeInput): Promise<void> {
  const locale = githubLocaleOf(ctx.sql);
  const device = input.daemonSlug ?? input.device ?? input.environment ?? "device";
  await postComment(
    ctx,
    input,
    translateGitHubMessage(locale, "github.device.queued", { device }),
    locale,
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
  const locale = githubLocaleOf(ctx.sql);
  const device = input.device ?? input.environment ?? input.daemonSlug ?? "unknown";
  const lines = [
    translateGitHubMessage(locale, "github.device.unknown", { device }),
    ...(input.choices !== undefined && input.choices.length > 0
      ? [
          translateGitHubMessage(locale, "github.device.validChoices", {
            choices: input.choices.join(", "),
          }),
        ]
      : []),
  ];
  await postComment(ctx, input, lines.join("\n"), locale);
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
  const locale = githubLocaleOf(ctx.sql);
  const device = input.daemonSlug ?? input.device ?? input.environment;
  await postComment(ctx, input, formatStartupTimeoutNotice(locale, device, input.reason), locale);
}
