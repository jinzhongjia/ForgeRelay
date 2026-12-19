import type { Sql } from "./sql";

// Schema v1 — every table from implementation plan §3 / design §5.
// Schema v2 (additive, ALTER TABLE only): enrollment_tokens.permissions
// (panel-approved permission set for a pairing code) and
// daemons.idempotency_key (enrollment replay key, F16).
// Schema v3 (additive): pairing_keys table (panel-issued one-time pairing
// keys exchanged for enrollment tokens by the real Paseo CLI) and
// github_installations.permissions (granted App permissions from sync).
// Schema v4 (additive, docs/auth-plan.md §2): own authentication replacing
// Cloudflare Access — accounts, recovery_codes, sessions, mfa_challenges,
// api_keys, rate_limits, plus the 10-minute pending_setup row used by the
// first-time setup flow (§4). Only hashes/ciphertexts are stored, never
// passwords, TOTP secrets in plaintext, recovery codes, or tokens.
// Schema v5 (additive): pending_totp — the 10-minute pending TOTP secret
// for the two-step TOTP reset (start → confirm). The ACTIVE secret in
// accounts stays in force until confirm swaps the pending one in, so a
// failed/abandoned enrollment can never lock the owner out. Ciphertext
// only, like the active secret.
// Schema v6 (additive): agent_sessions (conversation continuity) and
// executions.agent_session_id. Stores only a hash of the session-scoped
// MCP capability token, never the token itself.
// Schema v7 (additive): device_authorizations — RFC 8628-style device
// authorization rows for the agent config API. Only HMAC(pepper, …)
// hashes of the device/user codes are stored, never the raw codes; rows
// are single-use (deleted when the token is issued).
// Schema v8 (additive): trigger_runs reaction lifecycle — comment_kind
// (which reaction endpoint the triggering comment id belongs to),
// reaction_id (current GitHub reaction id) and reaction_content
// ('eyes' | '+1' | '-1'), so the 👀 posted at accept time can be deleted
// and replaced by 👍/👎 when the run reaches a terminal state (upstream
// provider.ts reaction lifecycle, per-run here). All nullable integers /
// text; existing runs simply have no stored reaction.
// Schema v9 (additive): global prompt partials — prompt_partials (current
// content per relative path, optimistic-concurrency version, content hash)
// and prompt_partial_revisions (append-only history incl. deletions), plus
// executions.prompt_partials (JSON TEXT audit of the partials a dispatch
// actually used: [{path, contentHash, version}]). Upstream stores partials
// in the repo; ForgeRelay stores them in the hub (design deviation) and
// reads them live at dispatch.
// Schema v10 (additive): workspace auto-archive bookkeeping on executions —
// archive_state (NULL = not applicable | 'pending' | 'sent' | 'done' |
// 'failed' | 'skipped'; pending also covers backed-off unanswered sends,
// failed is a daemon rejection or the 7-day max age since terminal),
// archive_due_at (epoch ms; earliest time the archive_workspace_request may
// be sent; NULL while offline/held) and archive_attempts (sends so far).
// Persisted so DO eviction / daemon reconnect never archives twice.
// Schema v11: widen the trigger_runs and executions status CHECKs with
// 'cancelled' (steering a live continuation supersedes older executions).
// Schema v12 (additive): inbound webhook triggers (`webhook.received`) —
// trigger_webhooks (one endpoint per project+trigger: random endpoint id,
// HMAC(pepper, secret) verifier ONLY, enabled flag, per-endpoint
// fixed-window rate-limit counters) and webhook_requests (the
// Idempotency-Key ledger: (endpoint, key) -> pre-assigned run id + the
// receipt that carries the body through the normal pending_work pipeline).
// The plaintext secret is never stored; it is shown once on create/rotate.
// Schema v13 (additive): executions.last_activity_at (nullable INTEGER
// epoch ms) — last time the agent showed activity (agent_update
// running/initializing, any agent_stream event, authenticated Hub MCP
// call), throttled to one write per minute. NULL baseline for deadline
// extension is COALESCE(last_activity_at, created_at). See
// src/executions/lifecycle.ts (issue #29).
// Schema v14 (additive): pending_notifications — durable terminal comment /
// reaction tasks with retry counts, next-attempt times, claim leases and
// delivered/abandoned outcomes. Notification rows contain no credentials.
// Schema v15 (additive): github_installations.events — the webhook events
// reported by GET /app/installations, used by the panel to show whether the
// App installation subscribes to Workflow run.
// Schema v16 (additive): per-execution agent-cancel bookkeeping — cancel_state
// (NULL = no stop cancel owed | 'pending' | 'sent' | 'done' | 'failed' |
// 'skipped'), cancel_due_at (epoch ms; earliest time a retry may be sent),
// cancel_attempts (sends/retries so far) and cancel_requested_at (epoch ms
// the panel stopped the run). Persisted so DO eviction/reconnect cannot lose
// a manual stop's interrupt (issue #25, src/executions/agent-cancel.ts).
// Schema v17 (additive, nullable): PR push debounce/ordering state on
// trigger_runs (issue #32) — debounce_until (epoch ms dispatch gate),
// debounce_started_at (first push of the burst), push_updated_at
// (pull_request.updated_at epoch ms), push_before_sha, push_head_sha (all
// validated 40/64-hex payload SHAs; invalid payload values are stored NULL).
// Schema v18 (additive, nullable): device_authorizations.token_lifetime_seconds
// — the human-chosen device-token lifetime (seconds, exact allowlist) stored
// on the authorization row when approved. NULL means a row approved before
// this migration (or a tampered value) and falls back to 7 days, never longer.
// Schema v19 (additive, nullable): executions.sent_prompt — JSON TEXT
// {prefix, step, suffix} of the exact agent prompt text composed for this
// execution (issue #35). Written once before the first send; resends reuse
// it byte-for-byte. NULL means never composed (not sent) or a pre-v19 row
// (reported as no_record, never regenerated for display).
// Schema v20 (additive, idempotent): ci_reruns — at-most-once ledger for the
// Hub `rerun_failed_ci` tool, keyed by lower-case (repo_full_name, head_sha,
// workflow_key). Holds no tokens; rows are removed/aged by status policy.
// Schema v21 (additive, idempotent): idx_trigger_runs_created_at_id on
// trigger_runs(created_at, id) so Activity's default list and filter
// queries walk the order index instead of a full table scan + temp sort.
// Schema v22 (additive, idempotent, issue #23): executions.output (JSON
// TEXT, structured step output from finish_execution) and step_runs.reason
// (TEXT, condition_false for a skipped conditional step).
// Schema v23 (additive, idempotent, issue #8): scheduled triggers —
// trigger_schedules (per project+trigger recurrence state, next occurrence,
// change-check baseline/candidate lease, last check result/reason/warning and
// last run id; next_at NULL means exhausted) and schedule_runs (provenance
// linking a trigger_runs row to the occurrence that started it).
// All times are INTEGER epoch milliseconds; JSON columns are TEXT.
// migrate() is idempotent: CREATE TABLE/INDEX IF NOT EXISTS everywhere,
// and v2 columns are added only when PRAGMA shows them missing.

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  signature_hash TEXT UNIQUE,
  event_name TEXT NOT NULL,
  action TEXT,
  installation_id INTEGER,
  repository_id INTEGER,
  repository_full_name TEXT,
  sender_login TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('received','processed','dropped')),
  drop_reason TEXT,
  received_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE TABLE IF NOT EXISTS pending_work (
  receipt_id TEXT PRIMARY KEY,
  available_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  repo_full_name TEXT NOT NULL UNIQUE,
  active_version INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config_revisions (
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  yaml TEXT NOT NULL,
  compiled TEXT NOT NULL,
  author TEXT NOT NULL,
  note TEXT,
  base_version INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(project_id, version)
);

CREATE TABLE IF NOT EXISTS trigger_runs (
  id TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  config_version INTEGER NOT NULL,
  trigger_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('accepted','queued','running','succeeded','failed','timed_out','rejected','cancelled')),
  review_key TEXT UNIQUE,
  repo_full_name TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  item_number INTEGER,
  comment_id INTEGER,
  inputs TEXT NOT NULL,
  prompt TEXT NOT NULL,
  context TEXT NOT NULL,
  error TEXT,
  queued_notice_sent INTEGER NOT NULL DEFAULT 0,
  startup_deadline_at INTEGER,
  deadline_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(receipt_id, project_id, trigger_name)
);

CREATE TABLE IF NOT EXISTS routing_decisions (
  run_id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK(source IN ('explicit','label','single','ai','default')),
  environment TEXT NOT NULL,
  daemon_slug TEXT NOT NULL,
  confidence REAL,
  reason TEXT,
  model TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS step_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  execution_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(run_id, ordinal)
);

CREATE TABLE IF NOT EXISTS wakeups (
  run_id TEXT PRIMARY KEY,
  available_at INTEGER NOT NULL,
  waiting_for_daemon_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_wakeups_waiting_for_daemon_id
  ON wakeups(waiting_for_daemon_id);

CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_run_id TEXT NOT NULL,
  daemon_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','spawning','running','succeeded','failed','cancelled')),
  agent_id TEXT,
  workspace_id TEXT,
  launch_intent TEXT NOT NULL,
  completion_token_hash TEXT NOT NULL,
  startup_deadline_at INTEGER,
  idle_deadline_at INTEGER,
  hard_deadline_at INTEGER NOT NULL,
  summary TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_rpcs (
  request_id TEXT PRIMARY KEY,
  daemon_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  execution_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('sent','answered','timed_out','lost')),
  response TEXT,
  deadline_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daemons (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  machine_id TEXT UNIQUE,
  name TEXT NOT NULL,
  hostname TEXT,
  platform TEXT,
  version TEXT,
  permissions TEXT NOT NULL,
  credential_verifier TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','revoked')),
  generation INTEGER NOT NULL DEFAULT 0,
  max_concurrent INTEGER NOT NULL DEFAULT 1,
  connected INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  id TEXT PRIMARY KEY,
  verifier TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS github_installations (
  installation_id INTEGER PRIMARY KEY,
  account_login TEXT NOT NULL,
  suspended INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS github_repositories (
  installation_id INTEGER NOT NULL,
  repository_id INTEGER NOT NULL,
  full_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(installation_id, repository_id)
);

CREATE TABLE IF NOT EXISTS token_leases (
  execution_id TEXT PRIMARY KEY,
  installation_id INTEGER NOT NULL,
  token_ciphertext TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoking INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER
);

CREATE TABLE IF NOT EXISTS installation_token_cache (
  installation_id INTEGER PRIMARY KEY,
  token_ciphertext TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_checks (
  delivery_guid TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
`;

export const SCHEMA_VERSION = 23;

/** Column names of a table via PRAGMA (empty when the table is absent). */
function columnNames(sql: Sql, table: string): Set<string> {
  const rows = sql.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return new Set(rows.map((row) => row.name));
}

function tableSql(sql: Sql, table: string): string {
  return (
    sql.one<{ sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      table,
    )?.sql ?? ""
  );
}

/**
 * v2 migration (additive only, idempotent): pairing-code approved
 * permissions + daemon enrollment idempotency key. Existing enrollment
 * tokens gain the default ["hub.execute"] permission set; existing daemons
 * gain a NULL idempotency key (they can never replay, F16). The unique
 * index tolerates any number of NULLs (SQLite semantics).
 */
function migrateV2(sql: Sql): void {
  if (!columnNames(sql, "enrollment_tokens").has("permissions")) {
    sql.run(
      "ALTER TABLE enrollment_tokens ADD COLUMN permissions TEXT NOT NULL DEFAULT '[\"hub.execute\"]'",
    );
  }
  if (!columnNames(sql, "daemons").has("idempotency_key")) {
    sql.run("ALTER TABLE daemons ADD COLUMN idempotency_key TEXT");
  }
  sql.script(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_daemons_idempotency_key ON daemons(idempotency_key);",
  );
}

/**
 * v3 migration (additive only, idempotent): one-time pairing keys used by
 * the real `paseo hub connect --api-key` flow (exchanged for a normal
 * enrollment token at POST /api/v1/daemons/enrollment-tokens), plus the
 * granted-permissions JSON captured per GitHub installation at sync time
 * (permission preflight warnings on config save).
 */
function migrateV3(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS pairing_keys (" +
      "id TEXT PRIMARY KEY, " +
      "verifier TEXT NOT NULL UNIQUE, " +
      "permissions TEXT NOT NULL DEFAULT '[\"hub.execute\"]', " +
      "expires_at INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL" +
      ");",
  );
  if (!columnNames(sql, "github_installations").has("permissions")) {
    sql.run("ALTER TABLE github_installations ADD COLUMN permissions TEXT");
  }
}

/**
 * v4 migration (additive only, idempotent; docs/auth-plan.md §2): own
 * authentication tables. `accounts` holds the single operator account
 * (PBKDF2 password hash, AES-GCM-encrypted TOTP secret, lockout state);
 * `pending_setup` is the singleton 10-minute first-time-setup row (§4).
 * All credential columns store hashes/ciphertexts only.
 */
function migrateV4(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS accounts (" +
      "id TEXT PRIMARY KEY, " +
      "username TEXT UNIQUE NOT NULL, " +
      "password_hash TEXT NOT NULL, " +
      "totp_secret_ciphertext TEXT NOT NULL, " +
      "totp_last_counter INTEGER, " +
      "failed_logins INTEGER NOT NULL DEFAULT 0, " +
      "locked_until INTEGER, " +
      "password_changed_at INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL" +
      ");" +
      "CREATE TABLE IF NOT EXISTS recovery_codes (" +
      "id TEXT PRIMARY KEY, " +
      "account_id TEXT NOT NULL, " +
      "code_hash TEXT NOT NULL UNIQUE, " +
      "used_at INTEGER" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_recovery_codes_account ON recovery_codes(account_id);" +
      "CREATE TABLE IF NOT EXISTS sessions (" +
      "id_hash TEXT PRIMARY KEY, " +
      "account_id TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL, " +
      "last_seen_at INTEGER NOT NULL, " +
      "idle_expires_at INTEGER NOT NULL, " +
      "expires_at INTEGER NOT NULL, " +
      "revoked_at INTEGER, " +
      "user_agent TEXT, " +
      "ip TEXT" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);" +
      "CREATE TABLE IF NOT EXISTS mfa_challenges (" +
      "id_hash TEXT PRIMARY KEY, " +
      "account_id TEXT NOT NULL, " +
      "expires_at INTEGER NOT NULL, " +
      "attempts INTEGER NOT NULL DEFAULT 0" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_mfa_challenges_account ON mfa_challenges(account_id);" +
      "CREATE TABLE IF NOT EXISTS api_keys (" +
      "id TEXT PRIMARY KEY, " +
      "account_id TEXT NOT NULL, " +
      "name TEXT NOT NULL, " +
      "prefix TEXT NOT NULL, " +
      "key_hash TEXT NOT NULL UNIQUE, " +
      "scopes TEXT NOT NULL, " +
      "expires_at INTEGER NOT NULL, " +
      "last_used_at INTEGER, " +
      "last_used_ip TEXT, " +
      "created_at INTEGER NOT NULL, " +
      "revoked_at INTEGER" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_api_keys_account ON api_keys(account_id);" +
      "CREATE TABLE IF NOT EXISTS rate_limits (" +
      "key TEXT PRIMARY KEY, " +
      "window_start INTEGER NOT NULL, " +
      "count INTEGER NOT NULL" +
      ");" +
      "CREATE TABLE IF NOT EXISTS pending_setup (" +
      "id TEXT PRIMARY KEY, " +
      "password_hash TEXT NOT NULL, " +
      "totp_secret_ciphertext TEXT NOT NULL, " +
      "expires_at INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL" +
      ");",
  );
}

/**
 * v5 migration (additive only, idempotent): pending TOTP secret for the
 * two-step reset. One row per account (account_id PK); starting a reset
 * again replaces the row. Only the AES-GCM ciphertext is stored.
 */
function migrateV5(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS pending_totp (" +
      "account_id TEXT PRIMARY KEY, " +
      "secret_ciphertext TEXT NOT NULL, " +
      "expires_at INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL" +
      ");",
  );
}

/**
 * v6 migration (additive only, idempotent): conversation continuity
 * (executions.agent_session_id + agent_sessions). A session maps a
 * project-scoped continuation key to a Paseo agent/workspace and holds
 * the hash of its session-scoped MCP capability token (never the token).
 */
function migrateV6(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS agent_sessions (" +
      "id TEXT PRIMARY KEY, " +
      "project_id TEXT NOT NULL, " +
      "continuation_key TEXT NOT NULL, " +
      "daemon_id TEXT NOT NULL, " +
      "agent_id TEXT, " +
      "workspace_id TEXT, " +
      "compatibility TEXT NOT NULL, " +
      "capability_token_hash TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, " +
      "UNIQUE(project_id, continuation_key)" +
      ");",
  );
  sql.script("CREATE INDEX IF NOT EXISTS idx_agent_sessions_daemon ON agent_sessions(daemon_id);");
  if (!columnNames(sql, "executions").has("agent_session_id")) {
    sql.run("ALTER TABLE executions ADD COLUMN agent_session_id TEXT");
  }
  sql.script(
    "CREATE INDEX IF NOT EXISTS idx_executions_agent_session ON executions(agent_session_id);",
  );
}

/**
 * v7 migration (additive only, idempotent): device_authorizations for
 * the device authorization flow (agent config API). device_code_hash /
 * user_code_hash hold HMAC-SHA256(pepper, code) hex — the raw codes are
 * never stored. `status` is pending | approved | denied; a row is
 * deleted when its access token is issued (single use) and expired rows
 * are swept opportunistically / by retention.
 */
function migrateV7(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS device_authorizations (" +
      "id TEXT PRIMARY KEY, " +
      "device_code_hash TEXT NOT NULL UNIQUE, " +
      "user_code_hash TEXT NOT NULL UNIQUE, " +
      "client_name TEXT NOT NULL, " +
      "scopes TEXT NOT NULL, " +
      "status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'denied')), " +
      "account_id TEXT, " +
      "client_ip TEXT, " +
      "interval_ms INTEGER NOT NULL, " +
      "last_poll_at INTEGER, " +
      "created_at INTEGER NOT NULL, " +
      "expires_at INTEGER NOT NULL, " +
      "decided_at INTEGER" +
      ");",
  );
  sql.script(
    "CREATE INDEX IF NOT EXISTS idx_device_authorizations_expires_at ON device_authorizations(expires_at);",
  );
}

/**
 * v8 migration (additive only, idempotent): per-run GitHub reaction
 * lifecycle state on trigger_runs. `comment_kind` records which reaction
 * endpoint the triggering comment belongs to ('comment' | 'review_comment',
 * NULL for issue/PR-item reactions); `reaction_id` / `reaction_content`
 * track the currently posted reaction ('eyes' at accept time, replaced by
 * '+1' / '-1' at the run's terminal state). Integers/text only, nullable.
 */
function migrateV8(sql: Sql): void {
  if (!columnNames(sql, "trigger_runs").has("comment_kind")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN comment_kind TEXT");
  }
  if (!columnNames(sql, "trigger_runs").has("reaction_id")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN reaction_id INTEGER");
  }
  if (!columnNames(sql, "trigger_runs").has("reaction_content")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN reaction_content TEXT");
  }
}

/**
 * v9 migration (additive only, idempotent): the global prompt-partial
 * library. `prompt_partials` holds the current content per relative path
 * (version = optimistic-concurrency counter, content_hash = SHA-256 hex);
 * `prompt_partial_revisions` is append-only history including deletions
 * (a deletion writes the next version with deleted=1, so version numbers
 * stay monotonic across delete/recreate). `executions.prompt_partials`
 * records, as JSON TEXT, which partials (path/contentHash/version) a
 * dispatch used — never partial content, and never part of the
 * continuation compatibility fingerprint.
 */
function migrateV9(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS prompt_partials (" +
      "path TEXT PRIMARY KEY, " +
      "content TEXT NOT NULL, " +
      "content_hash TEXT NOT NULL, " +
      "version INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, " +
      "updated_by TEXT NOT NULL" +
      ");" +
      "CREATE TABLE IF NOT EXISTS prompt_partial_revisions (" +
      "path TEXT, " +
      "version INTEGER, " +
      "content TEXT, " +
      "content_hash TEXT, " +
      "created_at INTEGER, " +
      "created_by TEXT, " +
      "deleted INTEGER NOT NULL DEFAULT 0, " +
      "PRIMARY KEY(path, version)" +
      ");",
  );
  if (!columnNames(sql, "executions").has("prompt_partials")) {
    sql.run("ALTER TABLE executions ADD COLUMN prompt_partials TEXT");
  }
}

/**
 * v10 migration (additive only, idempotent): per-execution workspace
 * auto-archive state (see src/executions/archive.ts).
 */
function migrateV10(sql: Sql): void {
  const columns = columnNames(sql, "executions");
  if (!columns.has("archive_state")) {
    sql.run("ALTER TABLE executions ADD COLUMN archive_state TEXT");
  }
  if (!columns.has("archive_due_at")) {
    sql.run("ALTER TABLE executions ADD COLUMN archive_due_at INTEGER");
  }
  if (!columns.has("archive_attempts")) {
    sql.run("ALTER TABLE executions ADD COLUMN archive_attempts INTEGER NOT NULL DEFAULT 0");
  }
  sql.script(
    "CREATE INDEX IF NOT EXISTS idx_executions_archive_state ON executions(archive_state, archive_due_at);",
  );
}

/**
 * v11 migration (idempotent): widen trigger_runs/executions status CHECK
 * constraints with 'cancelled' for superseded continuation executions.
 * SQLite cannot alter a CHECK constraint in place, so pre-v11 tables are
 * rebuilt with explicit column lists and existing rows copied over.
 * Fresh databases already have the widened CHECK from SCHEMA_V1.
 */
function migrateV11(sql: Sql): void {
  if (!tableSql(sql, "trigger_runs").includes("'cancelled'")) {
    sql.transaction(() => {
      sql.script(
        "ALTER TABLE trigger_runs RENAME TO trigger_runs_v10;" +
          "CREATE TABLE trigger_runs (" +
          "id TEXT PRIMARY KEY, " +
          "receipt_id TEXT NOT NULL, " +
          "project_id TEXT NOT NULL, " +
          "config_version INTEGER NOT NULL, " +
          "trigger_name TEXT NOT NULL, " +
          "status TEXT NOT NULL CHECK(status IN ('accepted','queued','running','succeeded','failed','timed_out','rejected','cancelled')), " +
          "review_key TEXT UNIQUE, " +
          "repo_full_name TEXT NOT NULL, " +
          "installation_id INTEGER NOT NULL, " +
          "item_number INTEGER, " +
          "comment_id INTEGER, " +
          "inputs TEXT NOT NULL, " +
          "prompt TEXT NOT NULL, " +
          "context TEXT NOT NULL, " +
          "error TEXT, " +
          "queued_notice_sent INTEGER NOT NULL DEFAULT 0, " +
          "startup_deadline_at INTEGER, " +
          "deadline_at INTEGER NOT NULL, " +
          "created_at INTEGER NOT NULL, " +
          "updated_at INTEGER NOT NULL, " +
          "comment_kind TEXT, " +
          "reaction_id INTEGER, " +
          "reaction_content TEXT, " +
          "UNIQUE(receipt_id, project_id, trigger_name)" +
          ");" +
          "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
          "review_key, repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, " +
          "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at, " +
          "comment_kind, reaction_id, reaction_content) " +
          "SELECT id, receipt_id, project_id, config_version, trigger_name, status, review_key, " +
          "repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, " +
          "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at, " +
          "comment_kind, reaction_id, reaction_content FROM trigger_runs_v10;" +
          "DROP TABLE trigger_runs_v10;",
      );
    });
  }
  if (!tableSql(sql, "executions").includes("'cancelled'")) {
    sql.transaction(() => {
      sql.script(
        "ALTER TABLE executions RENAME TO executions_v10;" +
          "CREATE TABLE executions (" +
          "id TEXT PRIMARY KEY, " +
          "run_id TEXT NOT NULL, " +
          "step_run_id TEXT NOT NULL, " +
          "daemon_id TEXT NOT NULL, " +
          "status TEXT NOT NULL CHECK(status IN ('pending','spawning','running','succeeded','failed','cancelled')), " +
          "agent_id TEXT, " +
          "workspace_id TEXT, " +
          "launch_intent TEXT NOT NULL, " +
          "completion_token_hash TEXT NOT NULL, " +
          "startup_deadline_at INTEGER, " +
          "idle_deadline_at INTEGER, " +
          "hard_deadline_at INTEGER NOT NULL, " +
          "summary TEXT, " +
          "error TEXT, " +
          "created_at INTEGER NOT NULL, " +
          "updated_at INTEGER NOT NULL, " +
          "agent_session_id TEXT, " +
          "prompt_partials TEXT, " +
          "archive_state TEXT, " +
          "archive_due_at INTEGER, " +
          "archive_attempts INTEGER NOT NULL DEFAULT 0" +
          ");" +
          "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, " +
          "launch_intent, completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, " +
          "summary, error, created_at, updated_at, agent_session_id, prompt_partials, " +
          "archive_state, archive_due_at, archive_attempts) " +
          "SELECT id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, " +
          "completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, " +
          "summary, error, created_at, updated_at, agent_session_id, prompt_partials, " +
          "archive_state, archive_due_at, archive_attempts FROM executions_v10;" +
          "DROP TABLE executions_v10;" +
          "CREATE INDEX IF NOT EXISTS idx_executions_agent_session ON executions(agent_session_id);" +
          "CREATE INDEX IF NOT EXISTS idx_executions_archive_state ON executions(archive_state, archive_due_at);",
      );
    });
  }
}

/**
 * v12 migration (additive only, idempotent): inbound webhook endpoints and
 * the Idempotency-Key ledger (see header). `secret_hash` is
 * HMAC-SHA256(pepper, secret) hex — a verifier, never the secret.
 * `request_hash` is SHA-256 of the raw body, used to reject an
 * Idempotency-Key reused with a different body (409).
 */
function migrateV12(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS trigger_webhooks (" +
      "endpoint_id TEXT PRIMARY KEY, " +
      "project_id TEXT NOT NULL, " +
      "trigger_name TEXT NOT NULL, " +
      "secret_hash TEXT NOT NULL, " +
      "enabled INTEGER NOT NULL DEFAULT 1, " +
      "rate_window_start INTEGER NOT NULL DEFAULT 0, " +
      "rate_window_count INTEGER NOT NULL DEFAULT 0, " +
      "last_used_at INTEGER, " +
      "created_at INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, " +
      "UNIQUE(project_id, trigger_name)" +
      ");" +
      "CREATE TABLE IF NOT EXISTS webhook_requests (" +
      "endpoint_id TEXT NOT NULL, " +
      "idempotency_key TEXT NOT NULL, " +
      "request_hash TEXT NOT NULL, " +
      "run_id TEXT NOT NULL UNIQUE, " +
      "receipt_id TEXT NOT NULL UNIQUE, " +
      "created_at INTEGER NOT NULL, " +
      "PRIMARY KEY(endpoint_id, idempotency_key)" +
      ");",
  );
}

/**
 * v13 migration (additive only, idempotent): executions.last_activity_at
 * for automatic deadline extension (issue #29). Added via ALTER (never in
 * the SCHEMA_V1 CREATE) so a fresh DB and a migrated v12 DB end up with
 * identical column order, exactly like v6/v9/v10. Existing rows keep NULL;
 * readers use COALESCE(last_activity_at, created_at) as the baseline.
 */
function migrateV13(sql: Sql): void {
  if (!columnNames(sql, "executions").has("last_activity_at")) {
    sql.run("ALTER TABLE executions ADD COLUMN last_activity_at INTEGER");
  }
}

/**
 * v14 migration (additive only, idempotent): durable terminal-notification
 * tasks. One row per (run, type); `payload` is JSON TEXT (the formatted
 * comment body or the terminal reaction content), `attempts` counts started
 * delivery attempts, `next_attempt_at` is the earliest retry time and
 * `lease_expires_at` makes an interrupted in-flight attempt recoverable.
 * Terminal rows keep delivered_at/abandoned_at plus a non-secret reason.
 */
function migrateV14(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS pending_notifications (" +
      "id TEXT PRIMARY KEY, " +
      "run_id TEXT NOT NULL, " +
      "type TEXT NOT NULL CHECK(type IN ('final_comment', 'terminal_reaction')), " +
      "payload TEXT NOT NULL, " +
      "attempts INTEGER NOT NULL DEFAULT 0, " +
      "next_attempt_at INTEGER NOT NULL, " +
      "lease_expires_at INTEGER, " +
      "status TEXT NOT NULL CHECK(status IN ('pending', 'delivered', 'abandoned')), " +
      "last_error TEXT, " +
      "abandon_reason TEXT, " +
      "created_at INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, " +
      "delivered_at INTEGER, " +
      "abandoned_at INTEGER, " +
      "UNIQUE(run_id, type)" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_pending_notifications_due " +
      "ON pending_notifications(status, next_attempt_at);",
  );
}

/**
 * v15 migration (additive only, idempotent): webhook event subscriptions
 * reported per installation. NULL means the installation predates this
 * column and needs a GitHub re-sync; sync writes a JSON array of strings.
 */
function migrateV15(sql: Sql): void {
  if (!columnNames(sql, "github_installations").has("events")) {
    sql.run("ALTER TABLE github_installations ADD COLUMN events TEXT");
  }
}

/**
 * v16 migration (additive only, idempotent): agent-cancel bookkeeping for a
 * manual stop (issue #25). Existing rows keep NULL/0 (no cancel owed).
 */
function migrateV16(sql: Sql): void {
  const columns = columnNames(sql, "executions");
  if (!columns.has("cancel_state")) {
    sql.run("ALTER TABLE executions ADD COLUMN cancel_state TEXT");
  }
  if (!columns.has("cancel_due_at")) {
    sql.run("ALTER TABLE executions ADD COLUMN cancel_due_at INTEGER");
  }
  if (!columns.has("cancel_attempts")) {
    sql.run("ALTER TABLE executions ADD COLUMN cancel_attempts INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("cancel_requested_at")) {
    sql.run("ALTER TABLE executions ADD COLUMN cancel_requested_at INTEGER");
  }
  sql.script(
    "CREATE INDEX IF NOT EXISTS idx_executions_cancel_state ON executions(cancel_state, cancel_due_at);",
  );
}

/**
 * v17 migration (additive only, idempotent): PR push debounce timer and
 * ordering snapshots on trigger_runs (issue #32). Existing rows keep NULL
 * (not a debounce run / missing push ordering data).
 */
function migrateV17(sql: Sql): void {
  const columns = columnNames(sql, "trigger_runs");
  if (!columns.has("debounce_until")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN debounce_until INTEGER");
  }
  if (!columns.has("debounce_started_at")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN debounce_started_at INTEGER");
  }
  if (!columns.has("push_updated_at")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN push_updated_at INTEGER");
  }
  if (!columns.has("push_before_sha")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN push_before_sha TEXT");
  }
  if (!columns.has("push_head_sha")) {
    sql.run("ALTER TABLE trigger_runs ADD COLUMN push_head_sha TEXT");
  }
}

/**
 * v18 migration (additive only, idempotent): chosen device-token lifetime on
 * device_authorizations. Existing rows keep NULL (callers fall back to 7d).
 */
function migrateV18(sql: Sql): void {
  if (!columnNames(sql, "device_authorizations").has("token_lifetime_seconds")) {
    sql.run("ALTER TABLE device_authorizations ADD COLUMN token_lifetime_seconds INTEGER");
  }
}

/**
 * v19 migration (additive only, idempotent): exact composed agent prompt per
 * execution (issue #35). Existing rows keep NULL (no_record in the panel).
 */
function migrateV19(sql: Sql): void {
  if (!columnNames(sql, "executions").has("sent_prompt")) {
    sql.run("ALTER TABLE executions ADD COLUMN sent_prompt TEXT");
  }
}

/**
 * v20 migration (additive only, idempotent): Hub CI re-run ledger. The
 * unique key makes a repo/head/workflow eligible for at most one Hub
 * rerun_failed_ci POST; rows only hold ids, repo/workflow identity, the
 * status (requested/started/failed) and timestamps — never tokens.
 */
function migrateV20(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS ci_reruns (" +
      "id TEXT PRIMARY KEY, " +
      "repo_full_name TEXT NOT NULL, " +
      "head_sha TEXT NOT NULL, " +
      "workflow_key TEXT NOT NULL, " +
      "workflow_run_id INTEGER NOT NULL, " +
      "run_id TEXT NOT NULL, " +
      "execution_id TEXT NOT NULL, " +
      "status TEXT NOT NULL CHECK(status IN ('requested','started','failed')), " +
      "created_at INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, " +
      "UNIQUE(repo_full_name, head_sha, workflow_key)" +
      ");",
  );
}

/**
 * v21 migration (additive only, idempotent): cover Activity's
 * `(created_at DESC, id DESC)` pagination order on trigger_runs. The
 * left-joined routing/receipt lookups are by run id and the time/filter
 * predicates restrict this index range, so the default and time-filtered
 * lists no longer full-scan + sort (EXPLAIN QUERY PLAN in activity tests).
 */
function migrateV21(sql: Sql): void {
  sql.script(
    "CREATE INDEX IF NOT EXISTS idx_trigger_runs_created_at_id ON trigger_runs(created_at, id);",
  );
}

/**
 * v22 migration (additive only, idempotent, issue #23): structured step
 * output (`executions.output` JSON TEXT, validated against the frozen
 * `outputSchema`) and the skip reason on step runs (`step_runs.reason`,
 * `condition_false`). Existing rows keep NULL.
 */
function migrateV22(sql: Sql): void {
  if (!columnNames(sql, "executions").has("output")) {
    sql.run("ALTER TABLE executions ADD COLUMN output TEXT");
  }
  if (!columnNames(sql, "step_runs").has("reason")) {
    sql.run("ALTER TABLE step_runs ADD COLUMN reason TEXT");
  }
}

/**
 * v23 migration (additive only, idempotent, issue #8): scheduled trigger
 * state and occurrence provenance. `next_at` NULL means an exhausted rule;
 * baseline_hash stores only a versioned canonical change hash (never raw
 * repository contents). `checking_token`/`checking_until` are a short lease
 * claim while the GitHub change check runs outside any transaction.
 */
function migrateV23(sql: Sql): void {
  sql.script(
    "CREATE TABLE IF NOT EXISTS trigger_schedules (" +
      "project_id TEXT NOT NULL, " +
      "trigger_name TEXT NOT NULL, " +
      "recurrence_key TEXT NOT NULL, " +
      "next_at INTEGER, " +
      "check_key TEXT NOT NULL, " +
      "baseline_hash TEXT, " +
      "baseline_scheduled_at INTEGER, " +
      "checking_token TEXT, " +
      "checking_until INTEGER, " +
      "last_checked_at INTEGER, " +
      "last_scheduled_at INTEGER, " +
      "last_result TEXT, " +
      "last_reason TEXT, " +
      "last_warning TEXT, " +
      "last_run_id TEXT, " +
      "updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY(project_id, trigger_name)" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_trigger_schedules_next_at ON trigger_schedules(next_at);" +
      "CREATE TABLE IF NOT EXISTS schedule_runs (" +
      "run_id TEXT PRIMARY KEY, " +
      "project_id TEXT NOT NULL, " +
      "trigger_name TEXT NOT NULL, " +
      "scheduled_at INTEGER NOT NULL, " +
      "check_key TEXT NOT NULL, " +
      "candidate_hash TEXT" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_schedule_runs_project_trigger " +
      "ON schedule_runs(project_id, trigger_name);",
  );
}

export function migrate(sql: Sql): void {
  sql.script(SCHEMA_V1);
  migrateV2(sql);
  migrateV3(sql);
  migrateV4(sql);
  migrateV5(sql);
  migrateV6(sql);
  migrateV7(sql);
  migrateV8(sql);
  migrateV9(sql);
  migrateV10(sql);
  migrateV11(sql);
  migrateV12(sql);
  migrateV13(sql);
  migrateV14(sql);
  migrateV15(sql);
  migrateV16(sql);
  migrateV17(sql);
  migrateV18(sql);
  migrateV19(sql);
  migrateV20(sql);
  migrateV21(sql);
  migrateV22(sql);
  migrateV23(sql);
  sql.run(
    "INSERT INTO meta(key, value) VALUES ('schema_version', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    String(SCHEMA_VERSION),
  );
}
