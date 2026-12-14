import type { HubContext } from "./context";
import type { RoutingDecision } from "./routing";
import {
  formatInvocationRejection,
  type InvocationRejection,
} from "../github/invocation";

// GitHub feedback (design §3.5, plan §7). Every comment ends with the hidden
// marker; process.ts drops events whose text contains it before matching, so
// the hub's own comments can never retrigger a trigger (loop guard, §4.3).
// All functions swallow/log failures and never throw: a failed reaction or
// comment must not fail receipt processing.

export const HUB_REPLY_MARKER = "<!-- forge:reply -->";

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

function withMarker(body: string): string {
  return `${body.trimEnd()}\n\n${HUB_REPLY_MARKER}`;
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
      withMarker(body),
    );
  } catch (error) {
    logFailure(ctx, "reply_comment_failed", error);
  }
}

/** 👀 on the triggering comment when there is one, else on the issue/PR. */
export async function acknowledge(ctx: HubContext, target: ReplyTarget): Promise<void> {
  try {
    if (target.commentId !== null && target.commentId !== undefined) {
      await ctx.github.addReaction(
        target.installationId,
        target.repo,
        target.commentKind === "review_comment"
          ? { kind: "review_comment", id: target.commentId }
          : { kind: "comment", id: target.commentId },
        "eyes",
      );
      return;
    }
    if (target.issueNumber === null || target.issueNumber === undefined) {
      ctx.log("warn", "reply_skipped_no_issue_number", { repo: target.repo });
      return;
    }
    await ctx.github.addReaction(
      target.installationId,
      target.repo,
      { kind: "issue", number: target.issueNumber },
      "eyes",
    );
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
