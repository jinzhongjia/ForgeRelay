import { DEFAULT_LOCALE, type SupportedLocale } from "../i18n/core/locales";
import { translateGitHubMessage } from "../i18n/github/format";

// Single source of truth for Hub-posted GitHub comments (design §3.5).
// Every comment carries the hidden marker that process.ts uses for the
// bot-loop guard, preceded by a visible status footer so GitHub readers can
// tell final answers, in-progress replies, failures, and system notices apart.

export const HUB_REPLY_MARKER = "<!-- forge:reply -->";
export const HUB_NOTIFICATION_MARKER_PREFIX = "<!-- forge:notification:";

export type HubCommentKind = "completed" | "failed" | "in_progress" | "notice";

const KIND_LABEL_KEYS = {
  completed: "github.footer.completed",
  failed: "github.footer.failed",
  in_progress: "github.footer.inProgress",
  notice: "github.footer.notice",
} as const;

export interface HubCommentMeta {
  kind: HubCommentKind;
  runId?: string;
  executionId?: string;
  publicUrl?: string;
  /** Durable terminal-notification id; embedded as its own hidden marker. */
  notificationId?: string;
}

/** Hidden per-notification marker used for retry de-duplication. */
export function hubNotificationMarker(notificationId: string): string {
  return `${HUB_NOTIFICATION_MARKER_PREFIX}${notificationId} -->`;
}

function panelBaseUrl(publicUrl: string | undefined): string | null {
  if (publicUrl === undefined) return null;
  const base = publicUrl.trim().replace(/\/+$/u, "");
  return /^https?:\/\//iu.test(base) ? base : null;
}

function runReference(meta: HubCommentMeta, locale: SupportedLocale): string | null {
  if (meta.runId !== undefined && meta.runId !== "") {
    const short = meta.runId.slice(0, 8);
    const label = translateGitHubMessage(locale, "github.reference.run", { id: short });
    const base = panelBaseUrl(meta.publicUrl);
    if (base === null) return label;
    return `[${label}](${base}/panel/activity/${encodeURIComponent(meta.runId)})`;
  }
  if (meta.executionId !== undefined && meta.executionId !== "") {
    return translateGitHubMessage(locale, "github.reference.execution", {
      id: meta.executionId.slice(0, 8),
    });
  }
  return null;
}

/**
 * Append the visible ForgeRelay status footer and the hidden loop-guard marker.
 * Any trailing marker already present in the body is removed first so the
 * canonical footer is the only thing the Hub adds.
 */
export function formatHubComment(
  body: string,
  meta: HubCommentMeta,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  let text = body.trimEnd();
  if (text.endsWith(HUB_REPLY_MARKER)) {
    text = text.slice(0, -HUB_REPLY_MARKER.length).trimEnd();
  }
  const reference = runReference(meta, locale);
  const label = translateGitHubMessage(locale, KIND_LABEL_KEYS[meta.kind]);
  const footer = `🤖 ForgeRelay · ${label}${reference === null ? "" : ` · ${reference}`}`;
  const lead = text.length > 0 ? `${text}\n\n---\n\n` : "";
  const notification =
    meta.notificationId === undefined ? "" : `${hubNotificationMarker(meta.notificationId)}\n`;
  return `${lead}${footer}\n\n${notification}${HUB_REPLY_MARKER}`;
}
