import type { HubContext } from "./context";
import type { ReactionTarget } from "../github/types";
import { formatHubComment, hubNotificationMarker, type HubCommentKind } from "./comment-format";
import { githubLocaleOf } from "../i18n/preferences";

// Durable terminal notifications (issue #21; upstream PR #252 adapted to the
// DO SQLite scheduler). A terminal run transition and its notification rows
// are written in one SQL transaction. Delivery is at-least-once: comments are
// de-duplicated by a per-notification hidden marker, while GitHub reaction
// creation is idempotent for the same user/content/target (HTTP 200 means the
// reaction already existed). A compare-and-swap claim lease makes a DO
// eviction in the middle of an API call recoverable: read-only scans may
// overlap, but every mutating call must first revalidate/extend the lease.

export const NOTIFICATION_MAX_ATTEMPTS = 8;
export const NOTIFICATION_BASE_DELAY_MS = 15_000;
export const NOTIFICATION_MAX_DELAY_MS = 15 * 60_000;
export const NOTIFICATION_CLAIM_LEASE_MS = 30_000;
export const MAX_NOTIFICATIONS_PER_CALL = 20;

export type PendingNotificationType = "final_comment" | "terminal_reaction";
type NotificationStatus = "pending" | "delivered" | "abandoned";

export interface PendingNotificationRow {
  id: string;
  run_id: string;
  type: PendingNotificationType;
  payload: string;
  attempts: number;
  next_attempt_at: number;
  lease_expires_at: number | null;
  status: NotificationStatus;
  last_error: string | null;
  abandon_reason: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
  abandoned_at: number | null;
}

interface FinalCommentPayload {
  kind: HubCommentKind;
  /** Fully formatted comment, including the loop guard and notification marker. */
  body: string;
}

interface TerminalReactionPayload {
  content: "+1" | "-1";
}

type NotificationPayload =
  | { type: "final_comment"; value: FinalCommentPayload }
  | { type: "terminal_reaction"; value: TerminalReactionPayload };

interface RunNotificationTargetRow {
  id: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  comment_id: number | null;
  comment_kind: string | null;
  reaction_id: number | null;
  reaction_content: string | null;
}

export interface TerminalCommentInput {
  body: string;
  kind: HubCommentKind;
  executionId?: string;
}

export interface TerminalNotificationInput {
  comment?: TerminalCommentInput;
  reaction?: "+1" | "-1";
}

function insertNotification(
  ctx: HubContext,
  row: {
    id: string;
    runId: string;
    type: PendingNotificationType;
    payload: string;
    at: number;
  },
): void {
  ctx.sql.run(
    "INSERT INTO pending_notifications (id, run_id, type, payload, attempts, next_attempt_at, " +
      "lease_expires_at, status, last_error, abandon_reason, created_at, updated_at, delivered_at, abandoned_at) " +
      "VALUES (?, ?, ?, ?, 0, ?, NULL, 'pending', NULL, NULL, ?, ?, NULL, NULL) " +
      "ON CONFLICT(run_id, type) DO NOTHING",
    row.id,
    row.runId,
    row.type,
    row.payload,
    row.at,
    row.at,
    row.at,
  );
}

/**
 * Persist the terminal notification tasks for a run. This function is
 * synchronous by design and MUST be called inside the same SQL transaction
 * that makes the run terminal; the unique (run_id, type) key makes a repeated
 * terminal transition a no-op. No GitHub calls happen here.
 */
export function enqueueTerminalNotifications(
  ctx: HubContext,
  runId: string,
  input: TerminalNotificationInput,
): void {
  const run = ctx.sql.one<{
    item_number: number | null;
    comment_id: number | null;
  }>("SELECT item_number, comment_id FROM trigger_runs WHERE id = ?", runId);
  if (run === undefined) return;
  const now = ctx.now();

  if (input.comment !== undefined && run.item_number !== null) {
    const id = ctx.uuid();
    const body = formatHubComment(
      input.comment.body,
      {
        kind: input.comment.kind,
        runId,
        ...(input.comment.executionId !== undefined
          ? { executionId: input.comment.executionId }
          : {}),
        publicUrl: ctx.publicUrl,
        notificationId: id,
      },
      githubLocaleOf(ctx.sql),
    );
    const payload: FinalCommentPayload = { kind: input.comment.kind, body };
    insertNotification(ctx, {
      id,
      runId,
      type: "final_comment",
      payload: JSON.stringify(payload),
      at: now,
    });
  }

  // The reaction target is the triggering comment when present, otherwise the
  // issue/PR item. A row with neither can never be reacted to.
  if (input.reaction !== undefined && (run.item_number !== null || run.comment_id !== null)) {
    const id = ctx.uuid();
    const payload: TerminalReactionPayload = { content: input.reaction };
    insertNotification(ctx, {
      id,
      runId,
      type: "terminal_reaction",
      payload: JSON.stringify(payload),
      at: now,
    });
  }
}

/** Half of the exponential delay is fixed and half is jittered. */
export function notificationBackoffWithJitterMs(attempts: number, randomUnit: number): number {
  const attempt = Math.max(1, Math.floor(attempts));
  const exponential = Math.min(
    NOTIFICATION_MAX_DELAY_MS,
    NOTIFICATION_BASE_DELAY_MS * 2 ** (attempt - 1),
  );
  const unit = Math.min(1, Math.max(0, randomUnit));
  const jittered = Math.floor(exponential / 2 + unit * (exponential / 2));
  return Math.min(exponential, jittered);
}

export interface NotificationFailureAssessment {
  retryable: boolean;
  kind: string;
  retryAfterMs: number;
}

class PermanentNotificationError extends Error {
  readonly notificationReason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "PermanentNotificationError";
    this.notificationReason = reason;
  }
}

class NotificationLeaseLostError extends Error {
  constructor() {
    super("notification claim lease was lost before a mutating GitHub call");
    this.name = "NotificationLeaseLostError";
  }
}

interface NotificationLease {
  current: number;
}

function objectProperty(error: unknown, property: string): unknown {
  if (error === null || typeof error !== "object") return undefined;
  return Reflect.get(error, property);
}

function numericProperty(error: unknown, property: string): number | undefined {
  const value = objectProperty(error, property);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringProperty(error: unknown, property: string): string | undefined {
  const value = objectProperty(error, property);
  return typeof value === "string" && value !== "" ? value : undefined;
}

function statusOf(error: unknown): number | undefined {
  return numericProperty(error, "status") ?? numericProperty(error, "statusCode");
}

function retryAfterMsFor(error: unknown, nowMs: number): number {
  const values: number[] = [];
  const retryAfterAt = numericProperty(error, "retryAfterAt");
  if (retryAfterAt !== undefined) values.push(retryAfterAt - nowMs);
  const retryAtMs = numericProperty(error, "retryAtMs");
  if (retryAtMs !== undefined) values.push(retryAtMs - nowMs);
  const resetAt = numericProperty(error, "rateLimitResetAt");
  if (resetAt !== undefined) values.push(resetAt - nowMs);
  const retryAfterMs = numericProperty(error, "retryAfterMs");
  if (retryAfterMs !== undefined) values.push(retryAfterMs);
  if (values.length === 0) return 0;
  return Math.max(0, Math.ceil(Math.max(...values)));
}

/**
 * Classify a delivery failure. Unknown/internal failures are deliberately
 * retryable: they may be a transport failure that did not expose a useful
 * type. Client-side 4xx failures (except rate limits and timeouts) are
 * permanent because repeating the same request unchanged cannot succeed.
 */
export function classifyNotificationError(
  error: unknown,
  nowMs: number,
): NotificationFailureAssessment {
  const explicitPermanent = stringProperty(error, "notificationReason");
  if (explicitPermanent !== undefined) {
    return { retryable: false, kind: explicitPermanent, retryAfterMs: 0 };
  }

  const status = statusOf(error);
  if (status !== undefined && status >= 400) {
    const rateLimited = objectProperty(error, "rateLimited") === true || status === 429;
    if (rateLimited) {
      return {
        retryable: true,
        kind: "rate_limited",
        retryAfterMs: retryAfterMsFor(error, nowMs),
      };
    }
    if (status === 408) {
      return { retryable: true, kind: "timeout", retryAfterMs: retryAfterMsFor(error, nowMs) };
    }
    if (status >= 500) {
      return { retryable: true, kind: "upstream_5xx", retryAfterMs: retryAfterMsFor(error, nowMs) };
    }
    const kind =
      status === 401
        ? "authentication"
        : status === 403
          ? "forbidden"
          : status === 404 || status === 410
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 400 || status === 422
                ? "validation"
                : "client_error";
    return { retryable: false, kind, retryAfterMs: 0 };
  }

  const name = error instanceof Error ? error.name : stringProperty(error, "name");
  const code =
    stringProperty(error, "code") ??
    stringProperty(objectProperty(error, "cause"), "code") ??
    stringProperty(objectProperty(objectProperty(error, "cause"), "cause"), "code");
  if (name === "NotificationLeaseLostError") {
    return { retryable: true, kind: "lease_lost", retryAfterMs: 0 };
  }
  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT"
  ) {
    return { retryable: true, kind: "timeout", retryAfterMs: retryAfterMsFor(error, nowMs) };
  }
  if (
    error instanceof TypeError ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "UND_ERR_SOCKET"
  ) {
    return { retryable: true, kind: "network", retryAfterMs: retryAfterMsFor(error, nowMs) };
  }
  return { retryable: true, kind: "internal", retryAfterMs: retryAfterMsFor(error, nowMs) };
}

export type NotificationRetryDecision =
  { abandon: true; reason: string } | { abandon: false; retryAt: number };

/**
 * Upstream terminal-notification policy (PR #252), with randomness injected:
 * eight started attempts at most; 15s doubling to 15m, half-jittered; a
 * provider-specified retry time wins when it is later than the backoff.
 */
export function nextNotificationRetryAt(
  error: unknown,
  attempts: number,
  nowMs: number,
  randomUnit: number,
): NotificationRetryDecision {
  const advice = classifyNotificationError(error, nowMs);
  if (!advice.retryable) return { abandon: true, reason: advice.kind };
  if (attempts >= NOTIFICATION_MAX_ATTEMPTS) return { abandon: true, reason: "max_attempts" };
  const delayMs = Math.max(
    advice.retryAfterMs,
    notificationBackoffWithJitterMs(attempts, randomUnit),
  );
  return { abandon: false, retryAt: nowMs + delayMs };
}

function parsePayload(row: PendingNotificationRow): NotificationPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    throw new PermanentNotificationError("invalid_payload", "notification payload is not JSON");
  }
  if (row.type === "final_comment") {
    const value = parsed as Partial<FinalCommentPayload> | null;
    if (
      value !== null &&
      typeof value === "object" &&
      typeof value.body === "string" &&
      typeof value.kind === "string"
    ) {
      return { type: "final_comment", value: value as FinalCommentPayload };
    }
  } else if (row.type === "terminal_reaction") {
    const value = parsed as Partial<TerminalReactionPayload> | null;
    if (
      value !== null &&
      typeof value === "object" &&
      (value.content === "+1" || value.content === "-1")
    ) {
      return { type: "terminal_reaction", value: value as TerminalReactionPayload };
    }
  }
  throw new PermanentNotificationError("invalid_payload", "notification payload shape is invalid");
}

function loadRunTarget(ctx: HubContext, runId: string): RunNotificationTargetRow | undefined {
  return ctx.sql.one<RunNotificationTargetRow>(
    "SELECT id, repo_full_name, installation_id, item_number, comment_id, comment_kind, " +
      "reaction_id, reaction_content FROM trigger_runs WHERE id = ?",
    runId,
  );
}

function reactionTargetForRun(run: RunNotificationTargetRow): ReactionTarget | null {
  if (run.comment_id !== null) {
    return run.comment_kind === "review_comment"
      ? { kind: "review_comment", id: run.comment_id }
      : { kind: "comment", id: run.comment_id };
  }
  if (run.item_number === null) return null;
  return { kind: "issue", number: run.item_number };
}

export interface ReactionSharingRow {
  installation_id: number;
  repo_full_name: string;
  item_number: number | null;
  comment_id: number | null;
  comment_kind: string | null;
}

/**
 * Issue #32: PR runs react on the PR itself, so multiple non-terminal runs
 * of the same target can share the one 👀 reaction. True when another live
 * run (accepted/queued/running) on the same GitHub reaction target still has
 * 👀 recorded. Callers must not delete that shared reaction while true.
 */
export function anotherLiveRunNeedsEyes(
  ctx: HubContext,
  runId: string,
  run: ReactionSharingRow,
  reactionId: number | null = null,
): boolean {
  // Only PR/issue item reactions are shared (comment reactions stay
  // per-comment/per-run, preserving existing behavior).
  if (run.comment_id !== null || run.item_number === null) return false;
  const row =
    reactionId === null
      ? ctx.sql.one<{ id: string }>(
          "SELECT id FROM trigger_runs WHERE id != ? AND status IN ('accepted', 'queued', 'running') " +
            "AND installation_id = ? AND repo_full_name = ? AND comment_id IS NULL AND item_number = ? " +
            "AND reaction_content = 'eyes' LIMIT 1",
          runId,
          run.installation_id,
          run.repo_full_name,
          run.item_number,
        )
      : ctx.sql.one<{ id: string }>(
          "SELECT id FROM trigger_runs WHERE id != ? AND status IN ('accepted', 'queued', 'running') " +
            "AND installation_id = ? AND repo_full_name = ? AND comment_id IS NULL AND item_number = ? " +
            "AND reaction_content = 'eyes' AND reaction_id = ? LIMIT 1",
          runId,
          run.installation_id,
          run.repo_full_name,
          run.item_number,
          reactionId,
        );
  return row !== undefined;
}

type DeliveryMutation = () => void;

const NO_MUTATION: DeliveryMutation = () => {};

/**
 * Compare-and-swap revalidation immediately before a mutating GitHub call.
 * Read-only work (for example comment scanning) may outlive the original
 * lease and may overlap with another scanner. A writer must win this atomic
 * refresh first; the loser stops before mutating. Each refresh is 30s, while
 * every low-level GitHub fetch has a 10s abort timeout (token mint plus one
 * API call therefore fits with margin), so a mutating call that respects the
 * client timeout cannot still be in flight after its winner's lease expires.
 */
function refreshNotificationLease(
  ctx: HubContext,
  row: PendingNotificationRow,
  lease: NotificationLease,
): void {
  const now = ctx.now();
  const nextLease = now + NOTIFICATION_CLAIM_LEASE_MS;
  const refreshed = ctx.sql.run(
    "UPDATE pending_notifications SET lease_expires_at = ?, updated_at = ? " +
      "WHERE id = ? AND status = 'pending' AND lease_expires_at = ?",
    nextLease,
    now,
    row.id,
    lease.current,
  );
  if (refreshed.changes === 0) throw new NotificationLeaseLostError();
  lease.current = nextLease;
}

async function deliverFinalComment(
  ctx: HubContext,
  row: PendingNotificationRow,
  payload: FinalCommentPayload,
  attempts: number,
  lease: NotificationLease,
): Promise<DeliveryMutation> {
  const run = loadRunTarget(ctx, row.run_id);
  if (run === undefined) {
    throw new PermanentNotificationError("missing_run", "notification run no longer exists");
  }
  if (run.item_number === null) {
    throw new PermanentNotificationError("missing_target", "run has no issue/PR number");
  }

  // A retry can mean "the comment was created but the response was lost".
  // Before creating it again, scan the issue for this notification's unique
  // hidden marker. Only a comment authored by this App's bot login counts —
  // users can copy the marker text, but they cannot author as that login.
  if (attempts > 1) {
    const botLogin = (await ctx.github.getAppBotLogin()).toLowerCase();
    const comments = await ctx.github.listIssueComments(
      run.installation_id,
      run.repo_full_name,
      run.item_number,
    );
    const marker = hubNotificationMarker(row.id);
    const alreadyDelivered = comments.some(
      (comment) =>
        comment.authorLogin !== null &&
        comment.authorLogin.toLowerCase() === botLogin &&
        comment.authorType === "Bot" &&
        comment.body.includes(marker),
    );
    if (alreadyDelivered) {
      // The scan itself is read-only and may have outlived the first lease;
      // revalidate before committing the deduplicated delivery decision.
      refreshNotificationLease(ctx, row, lease);
      return NO_MUTATION;
    }
  }

  refreshNotificationLease(ctx, row, lease);
  await ctx.github.createComment(
    run.installation_id,
    run.repo_full_name,
    run.item_number,
    payload.body,
  );
  return NO_MUTATION;
}

function reactionIdOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function deliverTerminalReaction(
  ctx: HubContext,
  row: PendingNotificationRow,
  payload: TerminalReactionPayload,
  lease: NotificationLease,
): Promise<DeliveryMutation> {
  const run = loadRunTarget(ctx, row.run_id);
  if (run === undefined) {
    throw new PermanentNotificationError("missing_run", "notification run no longer exists");
  }
  const target = reactionTargetForRun(run);
  if (target === null) {
    throw new PermanentNotificationError("missing_target", "run has no reaction target");
  }
  if (
    (run.reaction_content === "+1" || run.reaction_content === "-1") &&
    run.reaction_content !== payload.content
  ) {
    throw new PermanentNotificationError(
      "state_conflict",
      "run already carries a different terminal reaction",
    );
  }

  // Add the terminal reaction first so the trigger is never left with no
  // visible outcome reaction while a retry is pending. Do this even when the
  // local row already records the same content: that record may come from a
  // legacy claim-first write, and only a successful remote add/delete pair
  // proves the desired state. GitHub makes the add idempotent for the same
  // app/content/target (HTTP 200 means it already exists), so a response lost
  // after a successful add cannot duplicate it. Then delete the accepted-run
  // 👀; a 404 there is success inside the client because the desired state is
  // already reached.
  refreshNotificationLease(ctx, row, lease);
  const newReactionId = reactionIdOrNull(
    await ctx.github.addReaction(run.installation_id, run.repo_full_name, target, payload.content),
  );
  const previousReactionId = reactionIdOrNull(run.reaction_id);
  if (
    previousReactionId !== null &&
    (run.reaction_content === "eyes" || previousReactionId !== newReactionId) &&
    !anotherLiveRunNeedsEyes(ctx, row.run_id, run, previousReactionId)
  ) {
    // In the normal path this is the accepted-run 👀. In a legacy claim-first
    // row the content can already say +1/-1 while the id still belongs to 👀;
    // the id mismatch is the only local evidence, so delete it rather than
    // trusting the legacy content marker. When the ids match, the stored id
    // is the terminal reaction itself and must not be deleted. Issue #32:
    // another live run on the same shared PR target may still need 👀.
    refreshNotificationLease(ctx, row, lease);
    await ctx.github.deleteReaction(
      run.installation_id,
      run.repo_full_name,
      target,
      previousReactionId,
    );
  }
  const deliveredAt = ctx.now();
  return () => {
    ctx.sql.run(
      "UPDATE trigger_runs SET reaction_id = ?, reaction_content = ?, updated_at = ? " +
        "WHERE id = ? AND (reaction_content IS NULL OR reaction_content = 'eyes' OR reaction_content = ?)",
      newReactionId,
      payload.content,
      deliveredAt,
      row.run_id,
      payload.content,
    );
  };
}

function commitDelivery(
  ctx: HubContext,
  row: PendingNotificationRow,
  mutate: DeliveryMutation,
  lease: NotificationLease,
): void {
  const now = ctx.now();
  ctx.sql.transaction(() => {
    mutate();
    const updated = ctx.sql.run(
      "UPDATE pending_notifications SET status = 'delivered', lease_expires_at = NULL, " +
        "last_error = NULL, delivered_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' " +
        "AND lease_expires_at = ? AND lease_expires_at > ?",
      now,
      now,
      row.id,
      lease.current,
      now,
    );
    if (updated.changes === 0) {
      throw new Error("notification is no longer pending");
    }
  });
  ctx.log("info", "notification_delivered", {
    notificationId: row.id,
    runId: row.run_id,
    type: row.type,
    attempts: row.attempts + 1,
  });
}

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\bBearer\s+\S+\b/giu, "Bearer [redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gu, "[redacted-token]")
    .replace(/([?&](?:access_token|token|secret|private_key|password)=)[^&\s]+/giu, "$1[redacted]")
    .slice(0, 300);
}

function abandonNotification(
  ctx: HubContext,
  row: PendingNotificationRow,
  reason: string,
  error: unknown | null,
  attempts: number,
  lease?: NotificationLease,
): boolean {
  const now = ctx.now();
  const baseSql =
    "UPDATE pending_notifications SET status = 'abandoned', lease_expires_at = NULL, " +
    "abandon_reason = ?, last_error = ?, abandoned_at = ?, updated_at = ? " +
    "WHERE id = ? AND status = 'pending'";
  const updated =
    lease === undefined
      ? ctx.sql.run(
          baseSql,
          reason,
          error === null ? null : sanitizeErrorMessage(error),
          now,
          now,
          row.id,
        )
      : ctx.sql.run(
          `${baseSql} AND lease_expires_at = ?`,
          reason,
          error === null ? null : sanitizeErrorMessage(error),
          now,
          now,
          row.id,
          lease.current,
        );
  if (updated.changes === 0) return false;
  ctx.log(reason === "max_attempts" ? "error" : "warn", "notification_abandoned", {
    notificationId: row.id,
    runId: row.run_id,
    type: row.type,
    attempts,
    reason,
    ...(error === null ? {} : { error: sanitizeErrorMessage(error) }),
  });
  return true;
}

function randomUnit(ctx: HubContext): number {
  const bytes = ctx.randomBytes(4);
  const value =
    (bytes[0] ?? 0) * 0x1_000_000 +
    ((bytes[1] ?? 0) << 16) +
    ((bytes[2] ?? 0) << 8) +
    (bytes[3] ?? 0);
  return value / 0x1_0000_0000;
}

function settleFailedAttempt(
  ctx: HubContext,
  row: PendingNotificationRow,
  error: unknown,
  attempts: number,
  lease: NotificationLease,
): void {
  const now = ctx.now();
  const decision = nextNotificationRetryAt(error, attempts, now, randomUnit(ctx));
  if (decision.abandon) {
    abandonNotification(ctx, row, decision.reason, error, attempts, lease);
    return;
  }
  const assessment = classifyNotificationError(error, now);
  const settled = ctx.sql.run(
    "UPDATE pending_notifications SET next_attempt_at = ?, lease_expires_at = NULL, " +
      "last_error = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND lease_expires_at = ?",
    decision.retryAt,
    sanitizeErrorMessage(error),
    now,
    row.id,
    lease.current,
  );
  if (settled.changes === 0) return;
  ctx.log("warn", "notification_retry_scheduled", {
    notificationId: row.id,
    runId: row.run_id,
    type: row.type,
    attempts,
    nextAttemptAt: decision.retryAt,
    failureKind: assessment.kind,
    ...(statusOf(error) !== undefined ? { status: statusOf(error) } : {}),
    error: sanitizeErrorMessage(error),
  });
}

async function processNotification(ctx: HubContext, row: PendingNotificationRow): Promise<void> {
  const now = ctx.now();
  if (row.attempts >= NOTIFICATION_MAX_ATTEMPTS) {
    // A row can reach this state only when its eighth claimed attempt was
    // interrupted before the failure could be settled. Do not start a ninth
    // delivery; conservatively bound the retry loop.
    abandonNotification(ctx, row, "max_attempts", null, row.attempts);
    return;
  }

  const leaseExpiresAt = now + NOTIFICATION_CLAIM_LEASE_MS;
  const claimed = ctx.sql.run(
    "UPDATE pending_notifications SET attempts = attempts + 1, lease_expires_at = ?, updated_at = ? " +
      "WHERE id = ? AND status = 'pending' AND next_attempt_at <= ? " +
      "AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
    leaseExpiresAt,
    now,
    row.id,
    now,
    now,
  );
  if (claimed.changes === 0) return;
  const attempts = row.attempts + 1;
  const lease: NotificationLease = { current: leaseExpiresAt };

  try {
    const parsed = parsePayload(row);
    const mutate =
      parsed.type === "final_comment"
        ? await deliverFinalComment(ctx, row, parsed.value, attempts, lease)
        : await deliverTerminalReaction(ctx, row, parsed.value, lease);
    commitDelivery(ctx, row, mutate, lease);
  } catch (error) {
    settleFailedAttempt(ctx, row, error, attempts, lease);
  }
}

/** Process due terminal notifications. Individual failures are settled in SQL and never thrown. */
export async function processDueNotifications(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  let rows: PendingNotificationRow[];
  try {
    rows = ctx.sql.all<PendingNotificationRow>(
      "SELECT id, run_id, type, payload, attempts, next_attempt_at, lease_expires_at, status, " +
        "last_error, abandon_reason, created_at, updated_at, delivered_at, abandoned_at " +
        "FROM pending_notifications WHERE status = 'pending' AND next_attempt_at <= ? " +
        "AND (lease_expires_at IS NULL OR lease_expires_at <= ?) " +
        "ORDER BY next_attempt_at ASC, " +
        "CASE type WHEN 'final_comment' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT ?",
      now,
      now,
      MAX_NOTIFICATIONS_PER_CALL,
    );
  } catch (error) {
    // First delivery is explicitly best-effort at every call site: even a
    // bookkeeping/query failure must not change an already-terminal run.
    // Durable rows remain pending and the next alarm/cron pass retries.
    ctx.log("error", "notification_scan_failed", { error: sanitizeErrorMessage(error) });
    return;
  }
  for (const row of rows) {
    try {
      await processNotification(ctx, row);
    } catch (error) {
      // settleFailedAttempt normally absorbs delivery errors. A failure here is
      // in the bookkeeping itself; the lease expires and the alarm retries.
      ctx.log("error", "notification_processing_failed", {
        notificationId: row.id,
        runId: row.run_id,
        type: row.type,
        error: sanitizeErrorMessage(error),
      });
    }
  }
}

/** Earliest time a pending notification can need work (its lease or retry time). */
export function nextNotificationAlarmAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ at: number | null }>(
    "SELECT MIN(COALESCE(lease_expires_at, next_attempt_at)) AS at " +
      "FROM pending_notifications WHERE status = 'pending'",
  );
  return row?.at ?? null;
}
