import { translateForLocale, type TranslationKey } from "../i18n";

// The single status -> translation-key/color mapping used by every pill in
// the app (§4): localized labels, raw value carried in the title attribute
// by StatusPill. Unknown values fall back to the raw text with a neutral tone.

export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral";

export interface StatusMeta {
  labelKey: TranslationKey | null;
  tone: StatusTone;
}

export type TranslateStatus = (key: TranslationKey) => string;

function meta(labelKey: TranslationKey, tone: StatusTone): StatusMeta {
  return { labelKey, tone };
}

const STATUS_MAP: Readonly<Record<string, StatusMeta>> = {
  // Run lifecycle
  accepted: meta("status.accepted", "info"),
  queued: meta("status.queued", "warning"),
  running: meta("status.running", "info"),
  succeeded: meta("status.succeeded", "success"),
  success: meta("status.success", "success"),
  completed: meta("status.completed", "success"),
  ok: meta("status.ok", "success"),
  failed: meta("status.failed", "danger"),
  failure: meta("status.failure", "danger"),
  error: meta("status.error", "danger"),
  timed_out: meta("status.timed_out", "danger"),
  timeout: meta("status.timeout", "danger"),
  rejected: meta("status.rejected", "danger"),
  cancelled: meta("status.cancelled", "neutral"),
  canceled: meta("status.canceled", "neutral"),
  pending: meta("status.pending", "warning"),
  dispatched: meta("status.dispatched", "info"),
  routed: meta("status.routed", "info"),
  // Receipts / matching
  dropped: meta("status.dropped", "warning"),
  unmatched: meta("status.unmatched", "warning"),
  matched: meta("status.matched", "success"),
  not_matched: meta("status.not_matched", "warning"),
  // Receipt statuses share the run-status colors: received ≈ accepted
  // (info), processed ≈ succeeded (success), dropped ≈ queued-ish
  // attention state (warning).
  processed: meta("status.processed", "success"),
  received: meta("status.received", "info"),
  skipped: meta("status.skipped", "neutral"),
  draft: meta("status.draft", "neutral"),
  // Devices / enablement
  active: meta("status.active", "success"),
  enabled: meta("status.enabled", "success"),
  configured: meta("status.configured", "success"),
  disabled: meta("status.disabled", "neutral"),
  unconfigured: meta("status.unconfigured", "neutral"),
  connected: meta("status.connected", "success"),
  online: meta("status.online", "success"),
  offline: meta("status.offline", "neutral"),
  disconnected: meta("status.disconnected", "neutral"),
  suspended: meta("status.suspended", "warning"),
  revoked: meta("status.revoked", "danger"),
  // Health
  healthy: meta("status.healthy", "success"),
  degraded: meta("status.degraded", "warning"),
  unhealthy: meta("status.unhealthy", "danger"),
};

export function statusMeta(raw: string): StatusMeta {
  const key = raw.trim().toLowerCase();
  return STATUS_MAP[key] ?? { labelKey: null, tone: "neutral" };
}

export function localizedStatusLabel(
  metaValue: StatusMeta,
  raw: string,
  t: TranslateStatus,
): string {
  return metaValue.labelKey === null ? raw : t(metaValue.labelKey);
}

export function statusLabelFor(raw: string, t: TranslateStatus): string {
  return localizedStatusLabel(statusMeta(raw), raw, t);
}

export function statusToneFor(raw: string): StatusTone {
  return statusMeta(raw).tone;
}

// --- Routing sources (routing_decisions.source) --------------------------------

const ROUTING_SOURCE_MAP: Readonly<Record<string, StatusMeta>> = {
  explicit: meta("routingSource.explicit", "info"),
  label: meta("routingSource.label", "info"),
  single: meta("routingSource.single", "success"),
  ai: meta("routingSource.ai", "info"),
  default: meta("routingSource.default", "neutral"),
};

export function routingSourceMeta(raw: string): StatusMeta {
  return ROUTING_SOURCE_MAP[raw.trim().toLowerCase()] ?? { labelKey: null, tone: "neutral" };
}

export function routingSourceLabelFor(raw: string, t: TranslateStatus): string {
  return localizedStatusLabel(routingSourceMeta(raw), raw, t);
}

// --- Run/execution error codes ---------------------------------------------------
// Human labels for stored error codes; unknown codes render raw.

const ERROR_CODE_KEYS: Readonly<Record<string, TranslationKey>> = {
  stopped_by_user: "errorCode.stopped_by_user",
  pull_request_closed: "errorCode.pull_request_closed",
  pull_request_converted_to_draft: "errorCode.pull_request_converted_to_draft",
  superseded_by_newer_message: "errorCode.superseded_by_newer_message",
  superseded_by_newer_push: "errorCode.superseded_by_newer_push",
  cancelled_by_panel: "errorCode.cancelled_by_panel",
  run_timeout: "errorCode.run_timeout",
  startup_timeout: "errorCode.startup_timeout",
  device_offline: "errorCode.device_offline",
  step_hard_timeout: "errorCode.step_hard_timeout",
  step_idle_timeout: "errorCode.step_idle_timeout",
  agent_interrupted: "errorCode.agent_interrupted",
  agent_create_failed: "errorCode.agent_create_failed",
  agent_message_failed: "errorCode.agent_message_failed",
  workspace_restore_failed: "errorCode.workspace_restore_failed",
  workspace_recovery_failed: "errorCode.workspace_recovery_failed",
  github_token_mint_failed: "errorCode.github_token_mint_failed",
  github_token_lease_failed: "errorCode.github_token_lease_failed",
  condition_evaluation_failed: "errorCode.condition_evaluation_failed",
  step_output_unavailable: "errorCode.step_output_unavailable",
};

/** Known run/execution error codes for the Activity reason dropdown. */
export const RUN_ERROR_CODES: readonly string[] = Object.keys(ERROR_CODE_KEYS);

export function errorCodeLabelFor(
  raw: string,
  t: TranslateStatus = (key) => translateForLocale("zh-CN", key),
): string {
  const key = ERROR_CODE_KEYS[raw.trim().toLowerCase()];
  return key === undefined ? raw : t(key);
}

// --- Step skip/failure reasons (step_runs.reason) ------------------------------

const STEP_REASON_KEYS: Readonly<Record<string, TranslationKey>> = {
  condition_false: "stepReason.condition_false",
};

export function stepReasonLabelFor(
  raw: string,
  t: TranslateStatus = (key) => translateForLocale("zh-CN", key),
): string {
  const key = STEP_REASON_KEYS[raw.trim().toLowerCase()];
  return key === undefined ? raw : t(key);
}

// --- Receipt drop reasons (receipts.drop_reason) ---------------------------------

const DROP_REASON_MAP: Readonly<Record<string, StatusMeta>> = {
  no_match: meta("dropReason.no_match", "warning"),
  no_project: meta("dropReason.no_project", "warning"),
  hub_reply: meta("dropReason.hub_reply", "neutral"),
  repo_disabled: meta("dropReason.repo_disabled", "warning"),
  installation_event: meta("dropReason.installation_event", "neutral"),
  invocation_rejected: meta("dropReason.invocation_rejected", "danger"),
  invalid_event: meta("dropReason.invalid_event", "danger"),
  ci_action_ignored: meta("dropReason.ci_action_ignored", "neutral"),
  ci_not_pull_request: meta("dropReason.ci_not_pull_request", "neutral"),
  ci_conclusion_ignored: meta("dropReason.ci_conclusion_ignored", "neutral"),
  ci_payload_incomplete: meta("dropReason.ci_payload_incomplete", "danger"),
  ci_pr_not_found: meta("dropReason.ci_pr_not_found", "warning"),
  ci_pr_ambiguous: meta("dropReason.ci_pr_ambiguous", "warning"),
  ci_pr_head_moved: meta("dropReason.ci_pr_head_moved", "warning"),
  stale_push: meta("dropReason.stale_push", "neutral"),
  pull_request_closed: meta("dropReason.pull_request_closed", "neutral"),
  pull_request_converted_to_draft: meta("dropReason.pull_request_converted_to_draft", "neutral"),
  draft_pull_request: meta("dropReason.draft_pull_request", "neutral"),
  error: meta("dropReason.error", "danger"),
};

export function dropReasonMeta(raw: string): StatusMeta {
  return DROP_REASON_MAP[raw.trim().toLowerCase()] ?? { labelKey: null, tone: "neutral" };
}

export function dropReasonLabelFor(raw: string, t: TranslateStatus): string {
  return localizedStatusLabel(dropReasonMeta(raw), raw, t);
}

/** Known run statuses accepted by GET /panel/api/runs?status=. */
export const RUN_STATUSES = [
  "accepted",
  "queued",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
] as const;
