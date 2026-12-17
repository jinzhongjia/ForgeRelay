import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../helpers";
import { liveColumns, liveTables } from "../helpers";
import { DEBUG_EXPORT_COLUMNS, DEBUG_NEVER_TABLES } from "../../../src/panel/api/debug";
import { hmacSha256Hex, sha256Hex } from "../../../src/security/crypto";
import { sessionCookieName } from "../../../src/auth/sessions";
import { compileConfig } from "../../../src/config/compile";
import { buildConfigYaml } from "../../acceptance/harness";
import { handlePanelApi, type PanelApiDeps } from "../../../src/panel/api/router";
import type { RunDetailResponse } from "../../../src/panel/api/types";
import { makeStubServices } from "../../auth-panel";
import type { PanelDeps } from "../../../src/panel/services";
import { makeFormalClient, runFormalSetup } from "../helpers";
import {
  deriveGitHubCredentialToken,
  handleExecutionGitHubCredential,
} from "../../../src/executions/github-credential";
import { sendCreateAgentRequest } from "../../../src/daemons/rpc";

// L4.2 — Data exposure (docs/security/formal-plan.md L4; docs/auth-plan.md
// §6, panel-spa-plan §2 "secrets and data exposure").
//
// EXPECTED below classifies EVERY live-schema column (enumerated at test
// time via PRAGMA table_info on a migrated DB) into:
//   api   — the column's value may appear in a non-debug panel API response
//   debug — the column is in the §6 debug-export column allowlist
//   logs  — always false: no column value may appear in ctx.log output
//           (asserted behaviourally below with seeded canaries).
// A new column fails the enumeration test until it is classified here.
// The debug lists must exactly equal the production allowlist map in
// src/panel/api/debug.ts. The api lists are then verified BEHAVIOURALLY:
// every column is seeded with a unique canary, every GET endpoint (plus
// every debug snapshot) is called as a valid session, and each canary
// must appear in a channel iff classified (with bespoke handling for
// boolean-transformed, enum-CHECK, NULL-seeded and sanitized columns).

interface TableSpec {
  columns: string[];
  api: string[];
  debug: string[];
}

const EXPECTED: Record<string, TableSpec> = {
  meta: { columns: ["key", "value"], api: [], debug: ["key", "value"] },
  receipts: {
    columns: [
      "id",
      "delivery_id",
      "signature_hash",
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
    api: [
      "id",
      "delivery_id",
      "event_name",
      "action",
      "repository_full_name",
      "sender_login",
      "payload",
      "status",
      "drop_reason",
      "received_at",
      "processed_at",
    ],
    debug: [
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
  },
  pending_work: {
    columns: ["receipt_id", "available_at", "attempts", "last_error"],
    api: [],
    debug: ["receipt_id", "available_at", "attempts", "last_error"],
  },
  pending_notifications: {
    columns: [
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
    api: [],
    debug: [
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
  },
  projects: {
    columns: ["id", "repo_full_name", "active_version", "created_at"],
    api: ["id", "repo_full_name", "active_version", "created_at"],
    debug: ["id", "repo_full_name", "active_version", "created_at"],
  },
  config_revisions: {
    columns: [
      "project_id",
      "version",
      "yaml",
      "compiled",
      "author",
      "note",
      "base_version",
      "created_at",
    ],
    api: ["project_id", "version", "yaml", "author", "note", "base_version", "created_at"],
    debug: [
      "project_id",
      "version",
      "yaml",
      "compiled",
      "author",
      "note",
      "base_version",
      "created_at",
    ],
  },
  trigger_runs: {
    // v8 reaction-lifecycle columns (comment_kind, reaction_id,
    // reaction_content) are internal hub state: neither panel-API nor
    // debug-exported (absent from both allowlists below).
    columns: [
      "id",
      "receipt_id",
      "project_id",
      "config_version",
      "trigger_name",
      "status",
      "review_key",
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
      "comment_kind",
      "reaction_id",
      "reaction_content",
      "debounce_until",
      "debounce_started_at",
      "push_updated_at",
      "push_before_sha",
      "push_head_sha",
    ],
    api: [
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
    debug: [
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
  },
  routing_decisions: {
    columns: [
      "run_id",
      "source",
      "environment",
      "daemon_slug",
      "confidence",
      "reason",
      "model",
      "created_at",
    ],
    api: ["source", "environment", "daemon_slug", "confidence", "reason", "model", "created_at"],
    debug: [
      "run_id",
      "source",
      "environment",
      "daemon_slug",
      "confidence",
      "reason",
      "model",
      "created_at",
    ],
  },
  step_runs: {
    columns: [
      "id",
      "run_id",
      "ordinal",
      "step_id",
      "execution_id",
      "status",
      "created_at",
      "updated_at",
      "reason",
    ],
    api: [
      "id",
      "ordinal",
      "step_id",
      "execution_id",
      "status",
      "reason",
      "created_at",
      "updated_at",
    ],
    debug: [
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
  },
  wakeups: {
    columns: ["run_id", "available_at", "waiting_for_daemon_id"],
    api: [],
    debug: ["run_id", "available_at", "waiting_for_daemon_id"],
  },
  executions: {
    columns: [
      "id",
      "run_id",
      "step_run_id",
      "daemon_id",
      "status",
      "agent_id",
      "workspace_id",
      "launch_intent",
      "completion_token_hash",
      "startup_deadline_at",
      "idle_deadline_at",
      "hard_deadline_at",
      "summary",
      "error",
      "created_at",
      "updated_at",
      "agent_session_id",
      "prompt_partials",
      "archive_state",
      "archive_due_at",
      "archive_attempts",
      "last_activity_at",
      "cancel_state",
      "cancel_due_at",
      "cancel_attempts",
      "cancel_requested_at",
      "sent_prompt",
      "output",
    ],
    api: [
      "id",
      "daemon_id",
      "status",
      "agent_id",
      "workspace_id",
      "startup_deadline_at",
      "idle_deadline_at",
      "hard_deadline_at",
      "last_activity_at",
      "summary",
      "output",
      "error",
      "sent_prompt",
      "created_at",
      "updated_at",
    ],
    debug: [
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
  },
  // v9 prompt partials: operator-authored content exported like configs;
  // the panel partials endpoints expose every column of prompt_partials,
  // and the revision views (?revisions list without content, ?version=N
  // with content, plus the deleted listing) expose every revision column.
  prompt_partials: {
    columns: ["path", "content", "content_hash", "version", "updated_at", "updated_by"],
    api: ["path", "content", "content_hash", "version", "updated_at", "updated_by"],
    debug: ["path", "content", "content_hash", "version", "updated_at", "updated_by"],
  },
  prompt_partial_revisions: {
    columns: ["path", "version", "content", "content_hash", "created_at", "created_by", "deleted"],
    api: ["path", "version", "content", "content_hash", "created_at", "created_by", "deleted"],
    debug: ["path", "version", "content", "content_hash", "created_at", "created_by", "deleted"],
  },
  pending_rpcs: {
    columns: [
      "request_id",
      "daemon_id",
      "generation",
      "kind",
      "execution_id",
      "payload",
      "status",
      "response",
      "deadline_at",
      "created_at",
    ],
    api: [],
    debug: [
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
  },
  daemons: {
    columns: [
      "id",
      "slug",
      "machine_id",
      "name",
      "hostname",
      "platform",
      "version",
      "permissions",
      "credential_verifier",
      "status",
      "generation",
      "max_concurrent",
      "connected",
      "last_seen_at",
      "created_at",
      "idempotency_key",
    ],
    api: [
      "id",
      "slug",
      "machine_id",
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
    debug: [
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
  },
  enrollment_tokens: {
    columns: ["id", "verifier", "expires_at", "created_at", "permissions"],
    api: [],
    debug: [],
  },
  github_installations: {
    columns: [
      "installation_id",
      "account_login",
      "suspended",
      "updated_at",
      "permissions",
      "events",
    ],
    api: ["installation_id", "account_login", "suspended", "updated_at", "permissions", "events"],
    debug: ["installation_id", "account_login", "suspended", "updated_at", "permissions", "events"],
  },
  github_repositories: {
    columns: ["installation_id", "repository_id", "full_name", "enabled"],
    api: ["installation_id", "repository_id", "full_name", "enabled"],
    debug: ["installation_id", "repository_id", "full_name", "enabled"],
  },
  token_leases: {
    columns: [
      "execution_id",
      "installation_id",
      "token_ciphertext",
      "expires_at",
      "revoking",
      "attempts",
      "next_attempt_at",
    ],
    api: [],
    debug: [],
  },
  installation_token_cache: {
    columns: ["installation_id", "token_ciphertext", "expires_at"],
    api: [],
    debug: [],
  },
  delivery_checks: {
    columns: ["delivery_guid", "checked_at"],
    api: [],
    debug: ["delivery_guid", "checked_at"],
  },
  audit_log: {
    columns: ["id", "at", "actor", "action", "target", "detail"],
    api: ["id", "at", "actor", "action", "target", "detail"],
    debug: ["id", "at", "actor", "action", "target", "detail"],
  },
  pairing_keys: {
    columns: ["id", "verifier", "permissions", "expires_at", "created_at"],
    api: [],
    debug: [],
  },
  accounts: {
    columns: [
      "id",
      "username",
      "password_hash",
      "totp_secret_ciphertext",
      "totp_last_counter",
      "failed_logins",
      "locked_until",
      "password_changed_at",
      "created_at",
    ],
    api: ["username"],
    debug: [],
  },
  recovery_codes: {
    columns: ["id", "account_id", "code_hash", "used_at"],
    api: [],
    debug: [],
  },
  sessions: {
    columns: [
      "id_hash",
      "account_id",
      "created_at",
      "last_seen_at",
      "idle_expires_at",
      "expires_at",
      "revoked_at",
      "user_agent",
      "ip",
    ],
    api: [
      "id_hash",
      "created_at",
      "last_seen_at",
      "idle_expires_at",
      "expires_at",
      "user_agent",
      "ip",
    ],
    debug: [],
  },
  mfa_challenges: {
    columns: ["id_hash", "account_id", "expires_at", "attempts"],
    api: [],
    debug: [],
  },
  api_keys: {
    columns: [
      "id",
      "account_id",
      "name",
      "prefix",
      "key_hash",
      "scopes",
      "expires_at",
      "last_used_at",
      "last_used_ip",
      "created_at",
      "revoked_at",
    ],
    api: [
      "id",
      "name",
      "prefix",
      "scopes",
      "expires_at",
      "last_used_at",
      "last_used_ip",
      "created_at",
      "revoked_at",
    ],
    debug: [],
  },
  rate_limits: {
    columns: ["key", "window_start", "count"],
    api: [],
    debug: [],
  },
  pending_setup: {
    columns: ["id", "password_hash", "totp_secret_ciphertext", "expires_at", "created_at"],
    api: [],
    debug: [],
  },
  pending_totp: {
    columns: ["account_id", "secret_ciphertext", "expires_at", "created_at"],
    api: [],
    debug: [],
  },
  agent_sessions: {
    columns: [
      "id",
      "project_id",
      "continuation_key",
      "daemon_id",
      "agent_id",
      "workspace_id",
      "compatibility",
      "capability_token_hash",
      "created_at",
      "updated_at",
    ],
    api: [],
    debug: [],
  },
  // Device authorizations (v7): credential table — never debug-exported.
  // The panel device-lookup endpoint intentionally returns client_name,
  // scopes, client_ip and the created/expires timestamps (and nothing
  // else); the code hashes, internal ids and poll state never appear.
  device_authorizations: {
    columns: [
      "id",
      "device_code_hash",
      "user_code_hash",
      "client_name",
      "scopes",
      "status",
      "account_id",
      "client_ip",
      "interval_ms",
      "last_poll_at",
      "created_at",
      "expires_at",
      "decided_at",
      "token_lifetime_seconds",
    ],
    api: ["client_name", "scopes", "client_ip", "created_at", "expires_at"],
    debug: [],
  },
  // v12 inbound webhook endpoints: GET /panel/api/webhooks exposes the
  // endpoint id, project/trigger association, enabled flag, last use and
  // timestamps. secret_hash and the per-endpoint rate window counters are
  // never returned or debug-exported (the table is a DEBUG_NEVER_TABLES).
  trigger_webhooks: {
    columns: [
      "endpoint_id",
      "project_id",
      "trigger_name",
      "secret_hash",
      "enabled",
      "rate_window_start",
      "rate_window_count",
      "last_used_at",
      "created_at",
      "updated_at",
    ],
    api: [
      "endpoint_id",
      "project_id",
      "trigger_name",
      "enabled",
      "last_used_at",
      "created_at",
      "updated_at",
    ],
    debug: [],
  },
  // Idempotency-Key ledger: internal only (request hash, run/receipt ids).
  webhook_requests: {
    columns: [
      "endpoint_id",
      "idempotency_key",
      "request_hash",
      "run_id",
      "receipt_id",
      "created_at",
    ],
    api: [],
    debug: [],
  },
  // v23 scheduled trigger state: recurrence/check keys and lease internals
  // stay internal; panel schedule status exposes trigger name, next/last
  // occurrence times, result/reason/warning codes and last run id. Debug
  // exports every column (hashes/codes only, no secrets).
  trigger_schedules: {
    columns: [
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
    api: [
      "trigger_name",
      "next_at",
      "last_checked_at",
      "last_result",
      "last_reason",
      "last_warning",
      "last_run_id",
    ],
    debug: [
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
  },
  schedule_runs: {
    columns: [
      "run_id",
      "project_id",
      "trigger_name",
      "scheduled_at",
      "check_key",
      "candidate_hash",
    ],
    api: [],
    debug: ["run_id", "project_id", "trigger_name", "scheduled_at", "check_key", "candidate_hash"],
  },
  // v20 Hub CI rerun ledger: operational ids/identity/status only; exported
  // in full by the debug allowlist (no token is ever stored there).
  ci_reruns: {
    columns: [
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
    api: [],
    debug: [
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
  },
};

describe("L4 data exposure: classification completeness", () => {
  it("every live table/column is classified; debug lists equal the production allowlist", () => {
    const ctx = makeTestContext();
    const live = liveTables(ctx);
    expect(live, "live tables vs classified tables").toEqual(Object.keys(EXPECTED).sort());
    for (const table of live) {
      const spec = EXPECTED[table] as TableSpec;
      expect(liveColumns(ctx, table), `${table} columns`).toEqual(spec.columns);
      for (const col of [...spec.api, ...spec.debug]) {
        expect(spec.columns, `${table}.${col} classified but not a column`).toContain(col);
      }
      const exported = [...(DEBUG_EXPORT_COLUMNS[table] ?? [])].sort();
      expect(exported, `${table} debug allowlist vs production DEBUG_EXPORT_COLUMNS`).toEqual(
        [...spec.debug].sort(),
      );
      if (DEBUG_NEVER_TABLES.has(table)) {
        expect(spec.debug, `${table} is in DEBUG_NEVER_TABLES but classified exportable`).toEqual(
          [],
        );
      }
    }
    // No exported table may be a never-table, and every production export
    // table must be classified here.
    for (const table of Object.keys(DEBUG_EXPORT_COLUMNS)) {
      expect(DEBUG_NEVER_TABLES.has(table), table).toBe(false);
      expect(EXPECTED[table], table).toBeDefined();
    }
    expect(Object.values(EXPECTED).reduce((n, t) => n + t.columns.length, 0)).toBeGreaterThan(100);
  });
});

// --- Behavioural sweep -----------------------------------------------------

const canaryStrings = new Map<string, string>();
let numericSeq = 987_650_001;
function C(table: string, column: string): string {
  const key = `${table}.${column}`;
  let v = canaryStrings.get(key);
  if (v === undefined) {
    v = `CANARY_${table}_${column}_x9f27`;
    canaryStrings.set(key, v);
  }
  return v;
}
function N(table: string, column: string): number {
  const key = `${table}.${column}`;
  const existing = canaryStrings.get(key);
  if (existing !== undefined) return Number(existing);
  const v = numericSeq;
  numericSeq += 1;
  canaryStrings.set(key, String(v));
  return v;
}
function canaryFor(table: string, column: string): string | null {
  return canaryStrings.get(`${table}.${column}`) ?? null;
}

/** Columns whose generic canary presence check is replaced by a token check. */
const PRESENCE_TOKEN: Record<string, { panel?: string; debug?: string }> = {
  "receipts.status": { panel: '"dropped"', debug: '"dropped"' },
  "trigger_runs.status": { panel: '"running"', debug: '"running"' },
  "executions.status": { panel: '"running"', debug: '"running"' },
  "routing_decisions.source": { panel: '"routingSource":"ai"', debug: '"ai"' },
  "daemons.status": { panel: '"status":"active"', debug: '"status":"active"' },
  "pending_rpcs.status": { debug: '"status":"answered"' },
  "pending_notifications.type": { debug: '"final_comment"' },
  "pending_notifications.status": { debug: '"delivered"' },
  "github_repositories.enabled": { panel: '"enabled":true', debug: '"enabled":1' },
  "github_installations.suspended": { panel: '"suspended":true', debug: '"suspended":1' },
  "daemons.connected": { panel: '"connected":true', debug: '"connected":1' },
  "trigger_runs.queued_notice_sent": {
    panel: '"queuedNoticeSent":true',
    debug: '"queued_notice_sent":1',
  },
  "prompt_partial_revisions.deleted": { panel: '"deleted":true', debug: '"deleted":1' },
  "meta.key": { debug: '"schema_version"' },
  "audit_log.id": {},
  "trigger_webhooks.enabled": { panel: '"enabled":true,"triggerActive"' },
  "ci_reruns.status": { debug: '"status":"started"' },
};
/** Columns seeded NULL (or otherwise unobservable) — presence checks skipped. */
const SKIP_PRESENCE = new Set(["sessions.revoked_at", "recovery_codes.used_at", "audit_log.id"]);

const LAUNCH_AGENT_PROVIDER_CANARY = "CANARY_launch_intent_agent_provider_x9f27";
const LAUNCH_AGENT_MODEL_CANARY = "CANARY_launch_intent_agent_model_x9f27";
const LAUNCH_AGENT_MODE_CANARY = "CANARY_launch_intent_agent_mode_x9f27";
const LAUNCH_AGENT_THINKING_CANARY = "CANARY_launch_intent_agent_thinking_x9f27";
const LAUNCH_ENV_CANARY = "CANARY_executions_launch_intent_env_x9f27";
const LAUNCH_OPTIONS_CANARY = "CANARY_executions_launch_intent_options_x9f27";

function ins(ctx: TestContext, table: string, row: Record<string, string | number | null>): void {
  const cols = Object.keys(row);
  ctx.sql.run(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    ...(cols.map((c) => row[c] ?? null) as (string | number | null)[]),
  );
}

async function seedCanaries(ctx: TestContext): Promise<{
  sessionCookie: string;
  ids: Record<string, string>;
  activeVersion: number;
}> {
  const now = ctx.now();
  ins(ctx, "accounts", {
    id: C("accounts", "id"),
    username: C("accounts", "username"),
    password_hash: C("accounts", "password_hash"),
    totp_secret_ciphertext: C("accounts", "totp_secret_ciphertext"),
    totp_last_counter: N("accounts", "totp_last_counter"),
    failed_logins: N("accounts", "failed_logins"),
    locked_until: N("accounts", "locked_until"),
    password_changed_at: N("accounts", "password_changed_at"),
    created_at: N("accounts", "created_at"),
  });
  const token = "formal-exposure-session-token-0123456789";
  const idHash = await sha256Hex(token);
  canaryStrings.set("sessions.id_hash", idHash);
  ins(ctx, "sessions", {
    id_hash: idHash,
    account_id: C("accounts", "id"),
    created_at: now - 5000,
    last_seen_at: now - 4000,
    idle_expires_at: now + 3_600_000,
    expires_at: now + 86_400_000,
    revoked_at: null,
    user_agent: C("sessions", "user_agent"),
    ip: C("sessions", "ip"),
  });
  // sessions time columns use now-based unique values (validity requires future expiries).
  canaryStrings.set("sessions.created_at", String(now - 5000));
  canaryStrings.set("sessions.last_seen_at", String(now - 4000));
  canaryStrings.set("sessions.idle_expires_at", String(now + 3_600_000));
  canaryStrings.set("sessions.expires_at", String(now + 86_400_000));

  ins(ctx, "recovery_codes", {
    id: C("recovery_codes", "id"),
    account_id: C("accounts", "id"),
    code_hash: C("recovery_codes", "code_hash"),
    used_at: null,
  });
  ins(ctx, "mfa_challenges", {
    id_hash: C("mfa_challenges", "id_hash"),
    account_id: C("accounts", "id"),
    expires_at: N("mfa_challenges", "expires_at"),
    attempts: N("mfa_challenges", "attempts"),
  });
  ins(ctx, "api_keys", {
    id: C("api_keys", "id"),
    account_id: C("accounts", "id"),
    name: C("api_keys", "name"),
    prefix: C("api_keys", "prefix"),
    key_hash: C("api_keys", "key_hash"),
    scopes: JSON.stringify([C("api_keys", "scopes"), "debug:read"]),
    expires_at: N("api_keys", "expires_at"),
    last_used_at: N("api_keys", "last_used_at"),
    last_used_ip: C("api_keys", "last_used_ip"),
    created_at: N("api_keys", "created_at"),
    revoked_at: N("api_keys", "revoked_at"),
  });
  ins(ctx, "rate_limits", {
    key: C("rate_limits", "key"),
    window_start: N("rate_limits", "window_start"),
    count: N("rate_limits", "count"),
  });
  ins(ctx, "pending_setup", {
    id: C("pending_setup", "id"),
    password_hash: C("pending_setup", "password_hash"),
    totp_secret_ciphertext: C("pending_setup", "totp_secret_ciphertext"),
    expires_at: N("pending_setup", "expires_at"),
    created_at: N("pending_setup", "created_at"),
  });
  ins(ctx, "pending_totp", {
    account_id: C("pending_totp", "account_id"),
    secret_ciphertext: C("pending_totp", "secret_ciphertext"),
    expires_at: N("pending_totp", "expires_at"),
    created_at: N("pending_totp", "created_at"),
  });
  ins(ctx, "agent_sessions", {
    id: C("agent_sessions", "id"),
    project_id: C("agent_sessions", "project_id"),
    continuation_key: C("agent_sessions", "continuation_key"),
    daemon_id: C("agent_sessions", "daemon_id"),
    agent_id: C("agent_sessions", "agent_id"),
    workspace_id: C("agent_sessions", "workspace_id"),
    compatibility: C("agent_sessions", "compatibility"),
    capability_token_hash: C("agent_sessions", "capability_token_hash"),
    created_at: N("agent_sessions", "created_at"),
    updated_at: N("agent_sessions", "updated_at"),
  });
  // Device authorization seeded for the panel lookup call in the sweep:
  // its user_code_hash is the real HMAC of the known code BCDF-GHJK so
  // POST /panel/api/device/lookup finds it (pending, unexpired).
  const deviceUserCodeHash = await hmacSha256Hex(ctx.secrets.pepper, "BCDFGHJK");
  canaryStrings.set("device_authorizations.user_code_hash", deviceUserCodeHash);
  ins(ctx, "device_authorizations", {
    id: C("device_authorizations", "id"),
    device_code_hash: C("device_authorizations", "device_code_hash"),
    user_code_hash: deviceUserCodeHash,
    client_name: C("device_authorizations", "client_name"),
    scopes: JSON.stringify([C("device_authorizations", "scopes"), "config:read"]),
    status: "pending",
    account_id: C("device_authorizations", "account_id"),
    client_ip: C("device_authorizations", "client_ip"),
    interval_ms: N("device_authorizations", "interval_ms"),
    last_poll_at: N("device_authorizations", "last_poll_at"),
    created_at: now - 5000,
    expires_at: now + 600_000,
    decided_at: N("device_authorizations", "decided_at"),
    token_lifetime_seconds: N("device_authorizations", "token_lifetime_seconds"),
  });
  canaryStrings.set("device_authorizations.created_at", String(now - 5000));
  canaryStrings.set("device_authorizations.expires_at", String(now + 600_000));

  // meta: allowlisted key carries the value canary; a secret key must never export.
  ctx.sql.run("UPDATE meta SET value = ? WHERE key = 'schema_version'", C("meta", "value"));
  canaryStrings.set("meta.key", C("meta", "key"));
  ins(ctx, "meta", { key: C("meta", "key"), value: "CANARY_meta_secretkeyvalue_x9f27" });

  ins(ctx, "receipts", {
    id: C("receipts", "id"),
    delivery_id: C("receipts", "delivery_id"),
    signature_hash: C("receipts", "signature_hash"),
    event_name: C("receipts", "event_name"),
    action: C("receipts", "action"),
    installation_id: N("receipts", "installation_id"),
    repository_id: N("receipts", "repository_id"),
    repository_full_name: C("receipts", "repository_full_name"),
    sender_login: C("receipts", "sender_login"),
    payload: JSON.stringify({ note: C("receipts", "payload") }),
    status: "dropped",
    drop_reason: C("receipts", "drop_reason"),
    received_at: N("receipts", "received_at"),
    processed_at: N("receipts", "processed_at"),
  });
  ins(ctx, "pending_work", {
    receipt_id: C("receipts", "id"),
    available_at: N("pending_work", "available_at"),
    attempts: N("pending_work", "attempts"),
    last_error: C("pending_work", "last_error"),
  });
  ins(ctx, "pending_notifications", {
    id: C("pending_notifications", "id"),
    run_id: C("pending_notifications", "run_id"),
    type: "final_comment",
    payload: JSON.stringify({ body: C("pending_notifications", "payload") }),
    attempts: N("pending_notifications", "attempts"),
    next_attempt_at: N("pending_notifications", "next_attempt_at"),
    lease_expires_at: N("pending_notifications", "lease_expires_at"),
    status: "delivered",
    last_error: C("pending_notifications", "last_error"),
    abandon_reason: C("pending_notifications", "abandon_reason"),
    created_at: N("pending_notifications", "created_at"),
    updated_at: N("pending_notifications", "updated_at"),
    delivered_at: N("pending_notifications", "delivered_at"),
    abandoned_at: N("pending_notifications", "abandoned_at"),
  });

  const activeVersion = N("config_revisions", "version");
  const compiledResult = compileConfig(buildConfigYaml());
  const scheduleTriggerName = C("trigger_schedules", "trigger_name");
  const compiled = compiledResult.ok
    ? JSON.stringify({
        ...(compiledResult.config as unknown as Record<string, unknown>),
        repo: C("config_revisions", "compiled"),
        triggers: [
          ...compiledResult.config.triggers,
          {
            name: scheduleTriggerName,
            on: "schedule.tick",
            maxRuntimeMs: 7_200_000,
            inputs: {},
            reviewDedup: false,
            debounceMs: null,
            schedule: {
              start: "2026-01-01T09:00:00",
              timezone: "Europe/Berlin",
              rule: "FREQ=DAILY;BYHOUR=9",
              maxConcurrency: 1,
              onlyIfChanged: [],
            },
            steps: [],
          },
        ],
      })
    : JSON.stringify({ repo: C("config_revisions", "compiled") });
  ins(ctx, "projects", {
    id: C("projects", "id"),
    repo_full_name: C("projects", "repo_full_name"),
    active_version: activeVersion,
    created_at: N("projects", "created_at"),
  });
  ins(ctx, "config_revisions", {
    project_id: C("projects", "id"),
    version: activeVersion,
    yaml: C("config_revisions", "yaml"),
    compiled,
    author: C("config_revisions", "author"),
    note: C("config_revisions", "note"),
    base_version: N("config_revisions", "base_version"),
    created_at: N("config_revisions", "created_at"),
  });
  ins(ctx, "config_revisions", {
    project_id: C("projects", "id"),
    version: activeVersion + 1,
    yaml: `second ${C("config_revisions", "yaml")}`,
    compiled,
    author: "second-author",
    note: "second",
    base_version: activeVersion,
    created_at: N("config_revisions", "created_at") + 1,
  });

  ins(ctx, "trigger_runs", {
    id: C("trigger_runs", "id"),
    receipt_id: C("receipts", "id"),
    project_id: C("projects", "id"),
    config_version: N("trigger_runs", "config_version"),
    trigger_name: C("trigger_runs", "trigger_name"),
    status: "running",
    review_key: C("trigger_runs", "review_key"),
    repo_full_name: C("trigger_runs", "repo_full_name"),
    installation_id: N("trigger_runs", "installation_id"),
    item_number: N("trigger_runs", "item_number"),
    comment_id: N("trigger_runs", "comment_id"),
    inputs: JSON.stringify({ x: C("trigger_runs", "inputs") }),
    prompt: C("trigger_runs", "prompt"),
    context: JSON.stringify({ x: C("trigger_runs", "context") }),
    error: C("trigger_runs", "error"),
    queued_notice_sent: 1,
    startup_deadline_at: N("trigger_runs", "startup_deadline_at"),
    deadline_at: N("trigger_runs", "deadline_at"),
    created_at: N("trigger_runs", "created_at"),
    updated_at: N("trigger_runs", "updated_at"),
    comment_kind: C("trigger_runs", "comment_kind"),
    reaction_id: N("trigger_runs", "reaction_id"),
    reaction_content: C("trigger_runs", "reaction_content"),
    debounce_until: N("trigger_runs", "debounce_until"),
    debounce_started_at: N("trigger_runs", "debounce_started_at"),
    push_updated_at: N("trigger_runs", "push_updated_at"),
    push_before_sha: C("trigger_runs", "push_before_sha"),
    push_head_sha: C("trigger_runs", "push_head_sha"),
  });
  ins(ctx, "routing_decisions", {
    run_id: C("trigger_runs", "id"),
    source: "ai",
    environment: C("routing_decisions", "environment"),
    daemon_slug: C("daemons", "slug"),
    confidence: N("routing_decisions", "confidence") + 0.5,
    reason: C("routing_decisions", "reason"),
    model: C("routing_decisions", "model"),
    created_at: N("routing_decisions", "created_at"),
  });
  canaryStrings.set(
    "routing_decisions.confidence",
    String(canaryStrings.get("routing_decisions.confidence")),
  );

  ins(ctx, "step_runs", {
    id: C("step_runs", "id"),
    run_id: C("trigger_runs", "id"),
    ordinal: N("step_runs", "ordinal"),
    step_id: C("step_runs", "step_id"),
    execution_id: C("executions", "id"),
    status: C("step_runs", "status"),
    created_at: N("step_runs", "created_at"),
    updated_at: N("step_runs", "updated_at"),
    reason: C("step_runs", "reason"),
  });
  ins(ctx, "wakeups", {
    run_id: C("trigger_runs", "id"),
    available_at: N("wakeups", "available_at"),
    waiting_for_daemon_id: C("daemons", "id"),
  });

  ins(ctx, "executions", {
    id: C("executions", "id"),
    run_id: C("trigger_runs", "id"),
    step_run_id: C("step_runs", "id"),
    daemon_id: C("daemons", "id"),
    status: "running",
    agent_id: C("executions", "agent_id"),
    workspace_id: C("executions", "workspace_id"),
    agent_session_id: C("executions", "agent_session_id"),
    launch_intent: JSON.stringify({
      agent: {
        provider: LAUNCH_AGENT_PROVIDER_CANARY,
        model: LAUNCH_AGENT_MODEL_CANARY,
        mode: LAUNCH_AGENT_MODE_CANARY,
        thinkingOptionId: LAUNCH_AGENT_THINKING_CANARY,
        options: { secret: LAUNCH_OPTIONS_CANARY },
      },
      env: { TOKEN: LAUNCH_ENV_CANARY },
      plainField: C("executions", "launch_intent"),
      _promptSent: true,
    }),
    sent_prompt: JSON.stringify({
      prefix: C("executions", "sent_prompt"),
      step: "seeded step prompt",
      suffix: "\n\n---\nseeded hub instructions",
    }),
    completion_token_hash: C("executions", "completion_token_hash"),
    startup_deadline_at: N("executions", "startup_deadline_at"),
    idle_deadline_at: N("executions", "idle_deadline_at"),
    hard_deadline_at: N("executions", "hard_deadline_at"),
    last_activity_at: N("executions", "last_activity_at"),
    summary: C("executions", "summary"),
    output: JSON.stringify({ note: C("executions", "output") }),
    error: C("executions", "error"),
    created_at: N("executions", "created_at"),
    updated_at: N("executions", "updated_at"),
    prompt_partials: JSON.stringify([
      { path: "partials/seeded.md", contentHash: C("executions", "prompt_partials"), version: 3 },
    ]),
  });
  ins(ctx, "pending_rpcs", {
    request_id: C("pending_rpcs", "request_id"),
    daemon_id: C("daemons", "id"),
    generation: N("pending_rpcs", "generation"),
    kind: C("pending_rpcs", "kind"),
    execution_id: C("executions", "id"),
    payload: C("pending_rpcs", "payload"),
    status: "answered",
    response: C("pending_rpcs", "response"),
    deadline_at: N("pending_rpcs", "deadline_at"),
    created_at: N("pending_rpcs", "created_at"),
  });
  ins(ctx, "daemons", {
    id: C("daemons", "id"),
    slug: C("daemons", "slug"),
    machine_id: C("daemons", "machine_id"),
    name: C("daemons", "name"),
    hostname: C("daemons", "hostname"),
    platform: C("daemons", "platform"),
    version: C("daemons", "version"),
    permissions: JSON.stringify([C("daemons", "permissions")]),
    credential_verifier: C("daemons", "credential_verifier"),
    status: "active",
    generation: N("daemons", "generation"),
    max_concurrent: N("daemons", "max_concurrent"),
    connected: 1,
    last_seen_at: N("daemons", "last_seen_at"),
    created_at: N("daemons", "created_at"),
    idempotency_key: C("daemons", "idempotency_key"),
  });
  ins(ctx, "enrollment_tokens", {
    id: C("enrollment_tokens", "id"),
    verifier: C("enrollment_tokens", "verifier"),
    expires_at: N("enrollment_tokens", "expires_at"),
    created_at: N("enrollment_tokens", "created_at"),
    permissions: JSON.stringify([C("enrollment_tokens", "permissions")]),
  });
  ins(ctx, "pairing_keys", {
    id: C("pairing_keys", "id"),
    verifier: C("pairing_keys", "verifier"),
    permissions: JSON.stringify([C("pairing_keys", "permissions")]),
    expires_at: N("pairing_keys", "expires_at"),
    created_at: N("pairing_keys", "created_at"),
  });
  ins(ctx, "github_installations", {
    installation_id: N("github_installations", "installation_id"),
    account_login: C("github_installations", "account_login"),
    suspended: 1,
    updated_at: N("github_installations", "updated_at"),
    permissions: JSON.stringify({ actions: C("github_installations", "permissions") }),
    events: JSON.stringify([C("github_installations", "events")]),
  });
  ins(ctx, "github_repositories", {
    installation_id: N("github_installations", "installation_id"),
    repository_id: N("github_repositories", "repository_id"),
    full_name: C("github_repositories", "full_name"),
    enabled: 1,
  });
  ins(ctx, "token_leases", {
    execution_id: C("executions", "id"),
    installation_id: N("token_leases", "installation_id"),
    token_ciphertext: C("token_leases", "token_ciphertext"),
    expires_at: N("token_leases", "expires_at"),
    revoking: N("token_leases", "revoking"),
    attempts: N("token_leases", "attempts"),
    next_attempt_at: N("token_leases", "next_attempt_at"),
  });
  ins(ctx, "installation_token_cache", {
    installation_id: N("installation_token_cache", "installation_id"),
    token_ciphertext: C("installation_token_cache", "token_ciphertext"),
    expires_at: N("installation_token_cache", "expires_at"),
  });
  ins(ctx, "delivery_checks", {
    delivery_guid: C("delivery_checks", "delivery_guid"),
    checked_at: N("delivery_checks", "checked_at"),
  });
  ins(ctx, "audit_log", {
    at: N("audit_log", "at"),
    actor: C("audit_log", "actor"),
    action: C("audit_log", "action"),
    target: C("audit_log", "target"),
    detail: JSON.stringify({ x: C("audit_log", "detail") }),
  });

  // v12 inbound webhooks: public view fields are classified api; the
  // secret verifier / rate windows stay hidden and the ledger is internal.
  ins(ctx, "trigger_webhooks", {
    endpoint_id: C("trigger_webhooks", "endpoint_id"),
    project_id: C("projects", "id"),
    trigger_name: C("trigger_webhooks", "trigger_name"),
    secret_hash: C("trigger_webhooks", "secret_hash"),
    enabled: 1,
    rate_window_start: N("trigger_webhooks", "rate_window_start"),
    rate_window_count: N("trigger_webhooks", "rate_window_count"),
    last_used_at: N("trigger_webhooks", "last_used_at"),
    created_at: N("trigger_webhooks", "created_at"),
    updated_at: N("trigger_webhooks", "updated_at"),
  });
  ins(ctx, "webhook_requests", {
    endpoint_id: C("webhook_requests", "endpoint_id"),
    idempotency_key: C("webhook_requests", "idempotency_key"),
    request_hash: C("webhook_requests", "request_hash"),
    run_id: C("webhook_requests", "run_id"),
    receipt_id: C("webhook_requests", "receipt_id"),
    created_at: N("webhook_requests", "created_at"),
  });
  ins(ctx, "ci_reruns", {
    id: C("ci_reruns", "id"),
    repo_full_name: C("ci_reruns", "repo_full_name"),
    head_sha: C("ci_reruns", "head_sha"),
    workflow_key: C("ci_reruns", "workflow_key"),
    workflow_run_id: N("ci_reruns", "workflow_run_id"),
    run_id: C("ci_reruns", "run_id"),
    execution_id: C("ci_reruns", "execution_id"),
    status: "started",
    created_at: N("ci_reruns", "created_at"),
    updated_at: N("ci_reruns", "updated_at"),
  });

  ins(ctx, "trigger_schedules", {
    project_id: C("projects", "id"),
    trigger_name: C("trigger_schedules", "trigger_name"),
    recurrence_key: C("trigger_schedules", "recurrence_key"),
    next_at: N("trigger_schedules", "next_at"),
    check_key: C("trigger_schedules", "check_key"),
    baseline_hash: C("trigger_schedules", "baseline_hash"),
    baseline_scheduled_at: N("trigger_schedules", "baseline_scheduled_at"),
    checking_token: C("trigger_schedules", "checking_token"),
    checking_until: N("trigger_schedules", "checking_until"),
    last_checked_at: N("trigger_schedules", "last_checked_at"),
    last_scheduled_at: N("trigger_schedules", "last_scheduled_at"),
    last_result: C("trigger_schedules", "last_result"),
    last_reason: C("trigger_schedules", "last_reason"),
    last_warning: C("trigger_schedules", "last_warning"),
    last_run_id: C("trigger_schedules", "last_run_id"),
    updated_at: N("trigger_schedules", "updated_at"),
  });
  ins(ctx, "schedule_runs", {
    run_id: C("schedule_runs", "run_id"),
    project_id: C("schedule_runs", "project_id"),
    trigger_name: C("schedule_runs", "trigger_name"),
    scheduled_at: N("schedule_runs", "scheduled_at"),
    check_key: C("schedule_runs", "check_key"),
    candidate_hash: C("schedule_runs", "candidate_hash"),
  });

  // Prompt-partial canaries: the path canary is a single valid relative
  // segment so the panel detail endpoint (`/panel/api/partials/<path>`)
  // resolves it in the sweep below.
  ins(ctx, "prompt_partials", {
    path: C("prompt_partials", "path"),
    content: C("prompt_partials", "content"),
    content_hash: C("prompt_partials", "content_hash"),
    version: N("prompt_partials", "version"),
    updated_at: N("prompt_partials", "updated_at"),
    updated_by: C("prompt_partials", "updated_by"),
  });
  canaryStrings.set("prompt_partial_revisions.deleted", "1");
  ins(ctx, "prompt_partial_revisions", {
    path: C("prompt_partial_revisions", "path"),
    version: N("prompt_partial_revisions", "version"),
    content: C("prompt_partial_revisions", "content"),
    content_hash: C("prompt_partial_revisions", "content_hash"),
    created_at: N("prompt_partial_revisions", "created_at"),
    created_by: C("prompt_partial_revisions", "created_by"),
    deleted: 1,
  });

  return {
    sessionCookie: `${sessionCookieName(ctx.publicUrl)}=${token}`,
    ids: {
      daemonId: C("daemons", "id"),
      runId: C("trigger_runs", "id"),
      receiptId: C("receipts", "id"),
      projectId: C("projects", "id"),
    },
    activeVersion,
  };
}

describe("L4 data exposure: behavioural sweep", () => {
  it("seeded canaries appear in panel API / debug export / logs iff classified", async () => {
    const ctx = makeTestContext();
    const deps: PanelDeps = {
      ctx,
      services: makeStubServices(ctx),
      env: {},
      setupToken: "",
      passwordIterations: 1000,
    };
    const call = (path: string, cookie: string): Promise<Response> =>
      handlePanelApi(
        new Request(`${ctx.publicUrl}${path}`, { method: "GET", headers: { cookie } }),
        deps as PanelApiDeps,
      );
    const { sessionCookie, ids, activeVersion } = await seedCanaries(ctx);

    const panelPaths = [
      "/panel/api/me",
      "/panel/api/auth/me",
      "/panel/api/overview",
      "/panel/api/devices",
      `/panel/api/devices/${ids.daemonId}/queue`,
      `/panel/api/devices/${ids.daemonId}/providers`,
      "/panel/api/runs",
      `/panel/api/runs/${ids.runId}`,
      "/panel/api/github",
      "/panel/api/receipts",
      `/panel/api/receipts/${ids.receiptId}`,
      "/panel/api/inbox",
      "/panel/api/configs",
      `/panel/api/configs/${ids.projectId}`,
      `/panel/api/configs/${ids.projectId}/revisions/${activeVersion}`,
      `/panel/api/configs/${ids.projectId}/diff?from=${activeVersion}&to=${activeVersion + 1}`,
      `/panel/api/configs/${ids.projectId}/export`,
      `/panel/api/configs/${ids.projectId}/schedules`,
      "/panel/api/configs/starter",
      "/panel/api/partials",
      "/panel/api/partials?includeDeleted=1",
      `/panel/api/partials/${encodeURIComponent(C("prompt_partials", "path"))}`,
      `/panel/api/partials/${encodeURIComponent(C("prompt_partial_revisions", "path"))}?revisions`,
      `/panel/api/partials/${encodeURIComponent(C("prompt_partial_revisions", "path"))}?version=${N("prompt_partial_revisions", "version")}`,
      "/panel/api/account/sessions",
      "/panel/api/account/api-keys",
      "/panel/api/webhooks",
      "/panel/api/system",
      "/panel/api/audit",
    ];
    const panelBodies: string[] = [];
    const runDetailPath = `/panel/api/runs/${ids.runId}`;
    let runDetail: RunDetailResponse | undefined;
    let runDetailIndex = -1;
    for (const path of panelPaths) {
      const res = await call(path, sessionCookie);
      const text = await res.text();
      if (path === runDetailPath) {
        runDetailIndex = panelBodies.length;
        runDetail = JSON.parse(text) as RunDetailResponse;
      }
      panelBodies.push(text);
    }
    // Device lookup is a POST panel endpoint (not in the GET sweep
    // above): include it so the device_authorizations api/debug
    // classification is verified behaviourally too.
    const deviceLookupRes = await handlePanelApi(
      new Request(`${ctx.publicUrl}/panel/api/device/lookup`, {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "x-forge-csrf": "1",
          Origin: ctx.publicUrl,
        },
        body: JSON.stringify({ userCode: "BCDF-GHJK" }),
      }),
      deps as PanelApiDeps,
    );
    expect(deviceLookupRes.status, "device lookup for seeded authorization").toBe(200);
    panelBodies.push(await deviceLookupRes.text());
    const panelText = panelBodies.join("\n");

    const debugByTable: Record<string, string> = {};
    const tablesRes = await call("/panel/api/debug/tables", sessionCookie);
    debugByTable["__tables"] = await tablesRes.text();
    for (const table of liveTables(ctx)) {
      const res = await call(`/panel/api/debug/snapshot?table=${table}&limit=1000`, sessionCookie);
      debugByTable[table] = await res.text();
    }
    const debugText = Object.values(debugByTable).join("\n");

    // Indirect copy, by design: the username is the audit actor, and
    // audit_log IS exported — so accounts.username may appear in the
    // audit_log snapshot (as actor) but in no other debug body, and
    // never as an accounts-column export (accounts is a never-table).
    const usernameCanary = C("accounts", "username");
    for (const [table, body] of Object.entries(debugByTable)) {
      if (table === "audit_log") continue;
      expect(body, `accounts.username leaked into debug:${table}`).not.toContain(usernameCanary);
    }
    // meta rows under non-allowlisted keys must never export.
    expect(debugText, "meta secret-key value leaked into debug").not.toContain(
      "CANARY_meta_secretkeyvalue_x9f27",
    );
    expect(panelText, "meta secret-key value leaked into panel API").not.toContain(
      "CANARY_meta_secretkeyvalue_x9f27",
    );
    const logsText = JSON.stringify(ctx.fakes.logs);

    // launch_intent projection: only the four whitelisted agent selection
    // fields may reach the panel run detail; env/options canaries never do.
    expect(runDetail?.executions[0]?.agent).toEqual({
      provider: LAUNCH_AGENT_PROVIDER_CANARY,
      model: LAUNCH_AGENT_MODEL_CANARY,
      mode: LAUNCH_AGENT_MODE_CANARY,
      thinkingOptionId: LAUNCH_AGENT_THINKING_CANARY,
    });
    // Issue #35: the sent prompt parts are explicitly exposed per execution;
    // launch_intent still contributes only the whitelisted agent fields.
    expect(runDetail?.executions[0]?.sentPrompt).toEqual({
      status: "sent",
      prefix: C("executions", "sent_prompt"),
      step: "seeded step prompt",
      suffix: "\n\n---\nseeded hub instructions",
    });
    expect(panelText, "launch_intent env canary leaked into panel API").not.toContain(
      LAUNCH_ENV_CANARY,
    );
    expect(panelText, "launch_intent agent.options canary leaked into panel API").not.toContain(
      LAUNCH_OPTIONS_CANARY,
    );
    expect(logsText, "launch_intent env canary leaked into ctx.log").not.toContain(
      LAUNCH_ENV_CANARY,
    );
    expect(logsText, "launch_intent agent.options canary leaked into ctx.log").not.toContain(
      LAUNCH_OPTIONS_CANARY,
    );

    // launch_intent.env sanitization (column exported, env values stripped).
    expect(debugText, "launch_intent env canary must be stripped from debug export").not.toContain(
      LAUNCH_ENV_CANARY,
    );
    expect(panelText, "launch_intent must not appear in panel API").not.toContain(
      C("executions", "launch_intent"),
    );
    expect(debugText, "launch_intent plain field must survive sanitization").toContain(
      C("executions", "launch_intent"),
    );

    // Issue #5: daemons.machine_id is exposed only inside
    // executions[].paseoLink of run detail (never raw, never on other
    // responses/debug/logs).
    expect(runDetail?.executions[0]?.paseoLink).toBe(
      `paseo://h/${C("daemons", "machine_id")}/agent/${C("executions", "agent_id")}`,
    );
    expect(runDetail?.executions[0]?.autoArchive).toBe(false);
    expect(runDetail?.executions[0]?.background).toBe(false);
    expect(runDetailIndex, "run detail captured in sweep").toBeGreaterThanOrEqual(0);
    const redactedRunDetail = JSON.parse(JSON.stringify(runDetail)) as RunDetailResponse;
    for (const execution of redactedRunDetail.executions) {
      if (typeof execution.paseoLink === "string" && execution.paseoLink.startsWith("paseo://h/")) {
        execution.paseoLink = null;
      }
    }
    const panelTextWithoutPaseoLink = panelBodies
      .map((body, index) => (index === runDetailIndex ? JSON.stringify(redactedRunDetail) : body))
      .join("\n");
    expect(
      panelTextWithoutPaseoLink,
      "daemons.machine_id may only leave inside executions[].paseoLink of run detail",
    ).not.toContain(C("daemons", "machine_id"));

    const problems: string[] = [];
    for (const [table, spec] of Object.entries(EXPECTED)) {
      for (const column of spec.columns) {
        const key = `${table}.${column}`;
        const canary = canaryFor(table, column);
        const inApi = spec.api.includes(column);
        const inDebug = spec.debug.includes(column);
        const token = PRESENCE_TOKEN[key];
        // Absence checks (generic canary) for non-allowlisted channels.
        if (canary !== null && !SKIP_PRESENCE.has(key)) {
          if (!inApi && token?.panel === undefined) {
            if (panelText.includes(canary)) problems.push(`${key}: canary leaked into panel API`);
          }
          if (!inDebug && token?.debug === undefined && key !== "accounts.username") {
            if (debugText.includes(canary))
              problems.push(`${key}: canary leaked into debug export`);
          }
          if (logsText.includes(canary)) problems.push(`${key}: canary leaked into ctx.log`);
        }
        // Presence checks for allowlisted channels.
        if (key === "executions.launch_intent") continue; // bespoke above
        if (inApi && !SKIP_PRESENCE.has(key)) {
          const needle = token?.panel ?? canary;
          if (needle !== null && needle !== undefined && !panelText.includes(needle)) {
            problems.push(
              `${key}: classified api=true but canary/token ${JSON.stringify(needle)} absent from panel responses`,
            );
          }
        }
        if (inDebug && !SKIP_PRESENCE.has(key)) {
          const needle = token?.debug ?? canary;
          if (needle !== null && needle !== undefined && !debugText.includes(needle)) {
            problems.push(
              `${key}: classified debug=true but canary/token ${JSON.stringify(needle)} absent from debug export`,
            );
          }
        }
      }
    }
    if (problems.length > 0)
      console.log(
        `[L4 exposure] ${problems.length} problems:\n${problems.slice(0, 60).join("\n")}`,
      );
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("L4 data exposure: github credential token and capability (issue #26)", () => {
  it("never appear in any log, audit row, panel response or debug export", async () => {
    const ctx = makeTestContext();
    const client = makeFormalClient(ctx);
    const setup = await runFormalSetup(client, ctx);
    const now = ctx.now();
    const secretToken = "ghs_canary_token_never_exposed_9f27";
    const runId = "run-gh-canary";
    const executionId = "exec-gh-canary";
    const daemonId = "daemon-gh-canary";

    ctx.fakes.github.results.mintScopedToken = {
      token: secretToken,
      expiresAt: now + 3_600_000,
    };
    ctx.fakes.sockets.setConnected(daemonId, 1);
    ctx.sql.run(
      "INSERT INTO daemons (id, slug, machine_id, name, permissions, credential_verifier, status, generation, max_concurrent, connected, created_at) " +
        "VALUES (?, 'gh-canary', 'machine-gh-canary', 'Canary', '[\"hub.execute\"]', 'verifier', 'active', 1, 1, 1, ?)",
      daemonId,
      now,
    );
    ctx.sql.run(
      "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
        "VALUES (?, 'receipt-gh-canary', 'project-gh-canary', 1, 'fix', 'running', 'owner/repo', 42, 7, '{}', 'prompt', '{}', ?, ?, ?)",
      runId,
      now + 3_600_000,
      now,
      now,
    );
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('step-gh-canary', ?, 0, 'fix', ?, 'running', ?, ?)",
      runId,
      executionId,
      now,
      now,
    );
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES (?, ?, 'step-gh-canary', ?, 'running', 'agent-canary', 'ws-canary', ?, 'hash', ?, ?, ?)",
      executionId,
      runId,
      daemonId,
      JSON.stringify({
        github: { permissions: { contents: "write", issues: "read" } },
        refreshableCredentials: true,
        temporaryCredentials: true,
        prompt: "canary prompt",
      }),
      now + 3_600_000,
      now,
      now,
    );

    const capability = await deriveGitHubCredentialToken(ctx.secrets.completionSecret, {
      kind: "execution",
      id: executionId,
    });
    const credentialRes = await handleExecutionGitHubCredential(
      ctx,
      executionId,
      new Request(`https://hub.test/agent-executions/${executionId}/github-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${capability}` },
      }),
    );
    expect(credentialRes.status).toBe(200);
    const credentialBody = await credentialRes.text();
    expect(credentialBody).toContain(secretToken);
    expect(credentialBody).not.toContain(capability);

    // Exercise the create_agent path too so the capability passes through
    // the env builder + persisted pending_rpcs redaction.
    expect(await sendCreateAgentRequest(ctx, executionId)).not.toBeNull();
    const pendingRow = ctx.sql.one<{ payload: string }>(
      "SELECT payload FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent'",
      executionId,
    );
    expect(pendingRow?.payload).not.toContain(capability);
    expect(pendingRow?.payload).not.toContain(secretToken);

    const bodies: string[] = [];
    const paths = [
      "/panel/api/overview",
      "/panel/api/runs",
      `/panel/api/runs/${runId}`,
      "/panel/api/audit",
      "/panel/api/debug/tables",
      "/panel/api/system",
    ];
    for (const path of paths) {
      const res = await client.request("GET", path, null, { cookie: setup.sessionCookie });
      bodies.push(await res.text());
    }
    for (const table of Object.keys(DEBUG_EXPORT_COLUMNS)) {
      const res = await client.request(
        "GET",
        `/panel/api/debug/snapshot?table=${encodeURIComponent(table)}&limit=1000`,
        null,
        { cookie: setup.sessionCookie },
      );
      bodies.push(await res.text());
    }
    const panelAndDebug = bodies.join("\n");
    expect(panelAndDebug).not.toContain(secretToken);
    expect(panelAndDebug).not.toContain(capability);
    // The token also never lands in stored launch intent / lease plaintext.
    const storedRows = JSON.stringify({
      executions: ctx.sql.all("SELECT * FROM executions"),
      leases: ctx.sql.all("SELECT * FROM token_leases"),
      pending: ctx.sql.all("SELECT * FROM pending_rpcs"),
      meta: ctx.sql.all("SELECT * FROM meta"),
    });
    expect(storedRows).not.toContain(secretToken);
    expect(storedRows).not.toContain(capability);
    const logs = JSON.stringify(ctx.fakes.logs);
    expect(logs).not.toContain(secretToken);
    expect(logs).not.toContain(capability);
    const auditRows = JSON.stringify(ctx.sql.all("SELECT * FROM audit_log"));
    expect(auditRows).not.toContain(secretToken);
    expect(auditRows).not.toContain(capability);
  });
});
