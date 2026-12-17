import { SCHEMA_VERSION } from "../../db/schema";
import { parseSentPrompt } from "../../executions/prompt";
import { clientIp, checkRateLimit } from "../../auth/ratelimit";
import { audit } from "../../hub/audit";
import { ApiError, jsonResponse, notFound, type PanelApiContext } from "./http";
import { rateLimitedError } from "./auth";
import type { DebugSnapshotResponse, DebugTablesResponse } from "./types";

// Debug export (docs/auth-plan.md §6): a read-only, column-allowlisted
// snapshot pulled locally with a session or a `debug:read` API key
// (GET only, 60/min per key — enforced by the router + check here).
//
// Security model: ONE declarative allowlist map below. A table not in the
// map is never exported (404 here, invisible in /tables), and a column
// not listed for its table is never selected — new columns stay unexported
// until someone deliberately adds them. Exported rows are re-filtered to
// the allowlist after SQL as defense in depth. `executions.launch_intent`
// is exported with its `env` object removed.

/** Tables that must never be exported (auth material, live tokens, secrets). */
export const DEBUG_NEVER_TABLES: ReadonlySet<string> = new Set([
  "accounts",
  "recovery_codes",
  "sessions",
  "mfa_challenges",
  "api_keys",
  "rate_limits",
  "pending_setup",
  "pending_totp",
  "agent_sessions",
  "device_authorizations",
  "enrollment_tokens",
  "pairing_keys",
  "token_leases",
  "installation_token_cache",
  // v12 inbound webhooks: secret verifier and the idempotency ledger
  // (internal state; the public endpoint list is a panel endpoint).
  "trigger_webhooks",
  "webhook_requests",
]);

/**
 * The single declarative column allowlist: table -> exported columns.
 * Deliberately excluded (never list them here): daemons.credential_verifier,
 * daemons.idempotency_key, daemons.machine_id, executions.completion_token_hash,
 * executions.launch_intent.env, pending_rpcs.payload, receipts.signature_hash,
 * trigger_runs.review_key.
 */
export const DEBUG_EXPORT_COLUMNS: Record<string, readonly string[]> = {
  meta: ["key", "value"],
  receipts: [
    "id",
    "delivery_id",
    "event_name",
    "action",
    "installation_id",
    "repository_id",
    "repository_full_name",
    "sender_login",
    "payload",
    "status",
    "drop_reason",
    "received_at",
    "processed_at",
  ],
  pending_work: ["receipt_id", "available_at", "attempts", "last_error"],
  // Terminal-notification state is operator-visible for diagnosis. Payloads
  // are the comments already destined for the issue/PR or a reaction content
  // string; delivery errors are sanitized before storage. No credentials.
  pending_notifications: [
    "id",
    "run_id",
    "type",
    "payload",
    "attempts",
    "next_attempt_at",
    "lease_expires_at",
    "status",
    "last_error",
    "abandon_reason",
    "created_at",
    "updated_at",
    "delivered_at",
    "abandoned_at",
  ],
  projects: ["id", "repo_full_name", "active_version", "created_at"],
  config_revisions: [
    "project_id",
    "version",
    "yaml",
    "compiled",
    "author",
    "note",
    "base_version",
    "created_at",
  ],
  trigger_runs: [
    "id",
    "receipt_id",
    "project_id",
    "config_version",
    "trigger_name",
    "status",
    "repo_full_name",
    "installation_id",
    "item_number",
    "comment_id",
    "inputs",
    "prompt",
    "context",
    "error",
    "queued_notice_sent",
    "startup_deadline_at",
    "deadline_at",
    "created_at",
    "updated_at",
  ],
  routing_decisions: [
    "run_id",
    "source",
    "environment",
    "daemon_slug",
    "confidence",
    "reason",
    "model",
    "created_at",
  ],
  step_runs: [
    "id",
    "run_id",
    "ordinal",
    "step_id",
    "execution_id",
    "status",
    "reason",
    "created_at",
    "updated_at",
  ],
  wakeups: ["run_id", "available_at", "waiting_for_daemon_id"],
  executions: [
    "id",
    "run_id",
    "step_run_id",
    "daemon_id",
    "status",
    "agent_id",
    "workspace_id",
    "launch_intent",
    "startup_deadline_at",
    "idle_deadline_at",
    "hard_deadline_at",
    "last_activity_at",
    "summary",
    "output",
    "error",
    "prompt_partials",
    "sent_prompt",
    "created_at",
    "updated_at",
  ],
  // Operator-authored prompt content, like config_revisions.yaml: exported.
  prompt_partials: ["path", "content", "content_hash", "version", "updated_at", "updated_by"],
  prompt_partial_revisions: [
    "path",
    "version",
    "content",
    "content_hash",
    "created_at",
    "created_by",
    "deleted",
  ],
  pending_rpcs: [
    "request_id",
    "daemon_id",
    "generation",
    "kind",
    "execution_id",
    "status",
    "response",
    "deadline_at",
    "created_at",
  ],
  daemons: [
    "id",
    "slug",
    "name",
    "hostname",
    "platform",
    "version",
    "permissions",
    "status",
    "generation",
    "max_concurrent",
    "connected",
    "last_seen_at",
    "created_at",
  ],
  github_installations: [
    "installation_id",
    "account_login",
    "suspended",
    "updated_at",
    "permissions",
    "events",
  ],
  github_repositories: ["installation_id", "repository_id", "full_name", "enabled"],
  delivery_checks: ["delivery_guid", "checked_at"],
  audit_log: ["id", "at", "actor", "action", "target", "detail"],
  // v23 scheduled trigger state: recurrence/check identity hashes, next/last
  // occurrence times, result/reason/warning codes and last run id. The
  // baseline stores only a canonical change hash; no raw repo content/token.
  trigger_schedules: [
    "project_id",
    "trigger_name",
    "recurrence_key",
    "next_at",
    "check_key",
    "baseline_hash",
    "baseline_scheduled_at",
    "checking_token",
    "checking_until",
    "last_checked_at",
    "last_scheduled_at",
    "last_result",
    "last_reason",
    "last_warning",
    "last_run_id",
    "updated_at",
  ],
  // v23 occurrence provenance for scheduled runs; no secrets.
  schedule_runs: [
    "run_id",
    "project_id",
    "trigger_name",
    "scheduled_at",
    "check_key",
    "candidate_hash",
  ],
  // v20 at-most-once CI rerun ledger: ids/status only, never any token.
  ci_reruns: [
    "id",
    "repo_full_name",
    "head_sha",
    "workflow_key",
    "workflow_run_id",
    "run_id",
    "execution_id",
    "status",
    "created_at",
    "updated_at",
  ],
};

/** Meta keys that may be exported: schema version, sync status, next-run times. */
export const DEBUG_META_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  "schema_version",
  "last_github_sync_at",
  "last_github_sync_result",
  "next_github_sync_at",
  "next_reconcile_at",
  "next_retention_at",
]);

export const DEBUG_LIMIT_DEFAULT = 100;
export const DEBUG_LIMIT_MAX = 1000;
export const DEBUG_RATE_LIMIT_PER_MIN = 60;

function metaKeyFilter(): string {
  const keys = [...DEBUG_META_KEY_ALLOWLIST];
  return `key IN (${keys.map(() => "?").join(", ")})`;
}

function exportableColumns(table: string): readonly string[] | undefined {
  if (DEBUG_NEVER_TABLES.has(table)) return undefined;
  return DEBUG_EXPORT_COLUMNS[table];
}

function rowCountFor(ac: PanelApiContext, table: string): number {
  if (table === "meta") {
    const row = ac.ctx.sql.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM meta WHERE ${metaKeyFilter()}`,
      ...[...DEBUG_META_KEY_ALLOWLIST],
    );
    return row?.n ?? 0;
  }
  const row = ac.ctx.sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`);
  return row?.n ?? 0;
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw === "") return DEBUG_LIMIT_DEFAULT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > DEBUG_LIMIT_MAX) {
    throw new ApiError(
      400,
      "validation_failed",
      `limit must be an integer between 1 and ${DEBUG_LIMIT_MAX}`,
    );
  }
  return value;
}

function encodeCursor(offset: number): string {
  return encodeCursorText(JSON.stringify({ offset }));
}

function parseCursor(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  try {
    const parsed = JSON.parse(decodeCursorText(raw)) as { offset?: unknown };
    if (
      typeof parsed?.offset !== "number" ||
      !Number.isInteger(parsed.offset) ||
      parsed.offset < 0
    ) {
      throw new Error("bad cursor");
    }
    return parsed.offset;
  } catch {
    throw new ApiError(400, "invalid_cursor", "cursor is invalid");
  }
}

// Cursor transport is plain base64url of a tiny JSON offset (opaque to
// clients; integrity is irrelevant — a tampered offset only changes which
// page of already-authorized data is returned).
function encodeCursorText(text: string): string {
  // Workers-safe base64url without Buffer/Node globals.
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursorText(encoded: string): string {
  const standard = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Re-emit executions.sent_prompt as exactly `{prefix, step, suffix}` strings
 * (same defense-in-depth shape as launch_intent; unparseable values become
 * null, extra fields are dropped).
 */
function sanitizeSentPrompt(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const parsed = parseSentPrompt(value);
  if (parsed === null) return null;
  return JSON.stringify({ prefix: parsed.prefix, step: parsed.step, suffix: parsed.suffix });
}

/** Strip executions.launch_intent.env (step env values can carry credentials). */
function sanitizeLaunchIntent(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = { ...(parsed as Record<string, unknown>) };
      delete record["env"];
      return JSON.stringify(record);
    }
    return value;
  } catch {
    return null;
  }
}

function actorOf(ac: PanelApiContext): string {
  return ac.username;
}

function enforceDebugRateLimit(ac: PanelApiContext): void {
  const key =
    ac.principal.kind === "apikey"
      ? `debug:apikey:${ac.principal.apiKeyId}`
      : `debug:session:${ac.principal.kind === "session" ? ac.principal.accountId : "anonymous"}`;
  const decision = checkRateLimit(ac.ctx.sql, key, DEBUG_RATE_LIMIT_PER_MIN, 60_000, ac.ctx.now());
  if (decision.limited) throw rateLimitedError(decision.retryAfterSeconds);
}

export function handleDebugTables(ac: PanelApiContext): Response {
  enforceDebugRateLimit(ac);
  const tables = Object.keys(DEBUG_EXPORT_COLUMNS)
    .sort()
    .map((name) => ({
      name,
      rowCount: rowCountFor(ac, name),
      columns: [...(DEBUG_EXPORT_COLUMNS[name] as readonly string[])],
    }));
  audit(ac.ctx, actorOf(ac), "debug.export", "tables", {
    ip: clientIp(ac.request),
    via: ac.principal.kind,
    ...(ac.principal.kind === "apikey" ? { prefix: ac.principal.prefix } : {}),
  });
  const body: DebugTablesResponse = { schemaVersion: SCHEMA_VERSION, tables };
  return jsonResponse(body);
}

export function handleDebugSnapshot(ac: PanelApiContext): Response {
  const table = ac.url.searchParams.get("table") ?? "";
  const columns = exportableColumns(table);
  if (columns === undefined) throw notFound("table not found");
  enforceDebugRateLimit(ac);
  const limit = parseLimit(ac.url.searchParams.get("limit"));
  const offset = parseCursor(ac.url.searchParams.get("cursor"));

  const columnList = columns.map((column) => `"${column}"`).join(", ");
  const where = table === "meta" ? ` WHERE ${metaKeyFilter()}` : "";
  const bindings: (string | number)[] = table === "meta" ? [...DEBUG_META_KEY_ALLOWLIST] : [];
  const rows = ac.ctx.sql.all<Record<string, unknown>>(
    `SELECT ${columnList} FROM "${table}"${where} ORDER BY rowid ASC LIMIT ? OFFSET ?`,
    ...bindings,
    limit + 1,
    offset,
  );
  const page = rows.slice(0, limit).map((row) => {
    const out: Record<string, unknown> = {};
    for (const column of columns) {
      const value = row[column] ?? null;
      out[column] =
        table === "executions" && column === "launch_intent"
          ? sanitizeLaunchIntent(value)
          : table === "executions" && column === "sent_prompt"
            ? sanitizeSentPrompt(value)
            : value;
    }
    return out;
  });
  const nextCursor = rows.length > limit ? encodeCursor(offset + limit) : null;
  audit(ac.ctx, actorOf(ac), "debug.export", table, {
    ip: clientIp(ac.request),
    via: ac.principal.kind,
    ...(ac.principal.kind === "apikey" ? { prefix: ac.principal.prefix } : {}),
    rows: page.length,
    limit,
  });
  const body: DebugSnapshotResponse = {
    table,
    columns: [...columns],
    rows: page,
    nextCursor,
  };
  return jsonResponse(body);
}
