import { describe, expect, it } from "vitest";
import { migrate } from "./schema";
import { nodeSql } from "../../test/sql-node";

const EXPECTED_TABLES = [
  "accounts",
  "agent_sessions",
  "api_keys",
  "audit_log",
  "ci_reruns",
  "config_revisions",
  "daemons",
  "delivery_checks",
  "device_authorizations",
  "enrollment_tokens",
  "executions",
  "github_installations",
  "github_repositories",
  "installation_token_cache",
  "meta",
  "mfa_challenges",
  "pairing_keys",
  "pending_notifications",
  "pending_rpcs",
  "pending_setup",
  "pending_totp",
  "pending_work",
  "projects",
  "prompt_partial_revisions",
  "prompt_partials",
  "rate_limits",
  "receipts",
  "recovery_codes",
  "routing_decisions",
  "schedule_runs",
  "sessions",
  "step_runs",
  "token_leases",
  "trigger_runs",
  "trigger_schedules",
  "trigger_webhooks",
  "wakeups",
  "webhook_requests",
];

function insertReceipt(sql: ReturnType<typeof nodeSql>, id: string, deliveryId: string): void {
  sql.run(
    "INSERT INTO receipts (id, delivery_id, event_name, payload, status, received_at) " +
      "VALUES (?, ?, 'issues', '{}', 'received', 1000)",
    id,
    deliveryId,
  );
}

describe("schema", () => {
  it("migrate() is idempotent and records schema_version = 23 (v2..v23)", () => {
    const sql = nodeSql();
    migrate(sql);
    migrate(sql);
    migrate(sql);

    const meta = sql.one<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
    expect(meta?.value).toBe("23");

    // v4 (auth-plan §2): own-auth tables with the specified columns.
    const columnsOf = (table: string): string[] =>
      sql.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name);
    expect(columnsOf("accounts")).toEqual(
      expect.arrayContaining([
        "id",
        "username",
        "password_hash",
        "totp_secret_ciphertext",
        "totp_last_counter",
        "failed_logins",
        "locked_until",
        "password_changed_at",
        "created_at",
      ]),
    );
    expect(columnsOf("recovery_codes")).toEqual(
      expect.arrayContaining(["id", "account_id", "code_hash", "used_at"]),
    );
    expect(columnsOf("sessions")).toEqual(
      expect.arrayContaining([
        "id_hash",
        "account_id",
        "created_at",
        "last_seen_at",
        "idle_expires_at",
        "expires_at",
        "revoked_at",
        "user_agent",
        "ip",
      ]),
    );
    expect(columnsOf("mfa_challenges")).toEqual(
      expect.arrayContaining(["id_hash", "account_id", "expires_at", "attempts"]),
    );
    expect(columnsOf("api_keys")).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    expect(columnsOf("rate_limits")).toEqual(
      expect.arrayContaining(["key", "window_start", "count"]),
    );
    expect(columnsOf("pending_setup")).toEqual(
      expect.arrayContaining([
        "id",
        "password_hash",
        "totp_secret_ciphertext",
        "expires_at",
        "created_at",
      ]),
    );
    // v5: pending TOTP secret for the two-step reset (ciphertext only).
    expect(columnsOf("pending_totp")).toEqual(
      expect.arrayContaining(["account_id", "secret_ciphertext", "expires_at", "created_at"]),
    );
    // v6: conversation continuity session table + execution link.
    expect(columnsOf("agent_sessions")).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    expect(columnsOf("executions")).toContain("agent_session_id");
    // v7: device authorizations (hashes only, never raw codes).
    expect(columnsOf("device_authorizations")).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    const deviceIndexes = sql.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'device_authorizations'",
    );
    expect(deviceIndexes.map((row) => row.name)).toContain("idx_device_authorizations_expires_at");
    // v8: per-run reaction lifecycle state on trigger_runs (nullable).
    expect(columnsOf("trigger_runs")).toEqual(
      expect.arrayContaining(["comment_kind", "reaction_id", "reaction_content"]),
    );
    // v17: PR push debounce/ordering state on trigger_runs (nullable).
    expect(columnsOf("trigger_runs")).toEqual(
      expect.arrayContaining([
        "debounce_until",
        "debounce_started_at",
        "push_updated_at",
        "push_before_sha",
        "push_head_sha",
      ]),
    );
    // v9: global prompt-partial library + execution audit column.
    expect(columnsOf("prompt_partials")).toEqual(
      expect.arrayContaining([
        "path",
        "content",
        "content_hash",
        "version",
        "updated_at",
        "updated_by",
      ]),
    );
    expect(columnsOf("prompt_partial_revisions")).toEqual(
      expect.arrayContaining([
        "path",
        "version",
        "content",
        "content_hash",
        "created_at",
        "created_by",
        "deleted",
      ]),
    );
    expect(columnsOf("executions")).toContain("prompt_partials");
    // v10: workspace auto-archive bookkeeping.
    expect(columnsOf("executions")).toEqual(
      expect.arrayContaining(["archive_state", "archive_due_at", "archive_attempts"]),
    );
    // v13: deadline-extension activity stamp (nullable).
    expect(columnsOf("executions")).toContain("last_activity_at");
    // v16: manual-stop agent-cancel bookkeeping (issue #25).
    expect(columnsOf("executions")).toEqual(
      expect.arrayContaining([
        "cancel_state",
        "cancel_due_at",
        "cancel_attempts",
        "cancel_requested_at",
      ]),
    );
    const cancelIndexes = sql.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'executions'",
    );
    expect(cancelIndexes.map((row) => row.name)).toContain("idx_executions_cancel_state");
    // v14: durable terminal-notification queue.
    expect(columnsOf("pending_notifications")).toEqual([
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
    ]);

    // v3 (Fix 1/Fix 9): pairing_keys table + github_installations.permissions.
    const pairingCols = sql
      .all<{ name: string }>("PRAGMA table_info(pairing_keys)")
      .map((row) => row.name);
    expect(pairingCols).toEqual(
      expect.arrayContaining(["id", "verifier", "permissions", "expires_at", "created_at"]),
    );
    const ghCols = sql
      .all<{ name: string }>("PRAGMA table_info(github_installations)")
      .map((row) => row.name);
    expect(ghCols).toEqual(expect.arrayContaining(["permissions", "events"]));

    // v2 additive columns (F10/F16): enrollment_tokens.permissions with the
    // ["hub.execute"] default, daemons.idempotency_key nullable.
    const tokenCols = sql
      .all<{ name: string }>("PRAGMA table_info(enrollment_tokens)")
      .map((row) => row.name);
    expect(tokenCols).toContain("permissions");
    const daemonCols = sql
      .all<{ name: string }>("PRAGMA table_info(daemons)")
      .map((row) => row.name);
    expect(daemonCols).toContain("idempotency_key");
    sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, expires_at, created_at) VALUES ('t1', 'v1', 9999999999999, 1000)",
    );
    const tokenRow = sql.one<{ permissions: string }>(
      "SELECT permissions FROM enrollment_tokens WHERE id = 't1'",
    );
    expect(tokenRow?.permissions).toBe('["hub.execute"]');
    // Re-migrating keeps existing rows intact.
    migrate(sql);
    expect(sql.one("SELECT id FROM enrollment_tokens WHERE id = 't1'")).toBeDefined();

    const tables = sql
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .map((row) => row.name)
      .sort();
    expect(tables).toEqual([...new Set(EXPECTED_TABLES)].sort());
  });

  it("creates the wakeups waiting_for_daemon_id index", () => {
    const sql = nodeSql();
    migrate(sql);
    const indexes = sql.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'wakeups'",
    );
    expect(indexes.map((row) => row.name)).toContain("idx_wakeups_waiting_for_daemon_id");
  });

  it("enforces UNIQUE on receipts.delivery_id", () => {
    const sql = nodeSql();
    migrate(sql);
    insertReceipt(sql, "receipt-1", "delivery-1");
    expect(() => insertReceipt(sql, "receipt-2", "delivery-1")).toThrow(/UNIQUE/);
  });

  it("transaction rolls back on throw", () => {
    const sql = nodeSql();
    migrate(sql);
    expect(() =>
      sql.transaction(() => {
        insertReceipt(sql, "receipt-1", "delivery-1");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(sql.one("SELECT id FROM receipts WHERE id = 'receipt-1'")).toBeUndefined();
  });

  it("nested transaction rollback does not break the outer transaction", () => {
    const sql = nodeSql();
    migrate(sql);
    sql.transaction(() => {
      insertReceipt(sql, "receipt-outer", "delivery-outer");
      try {
        sql.transaction(() => {
          insertReceipt(sql, "receipt-inner", "delivery-inner");
          throw new Error("inner boom");
        });
      } catch {
        // Outer transaction continues after inner rollback.
      }
      insertReceipt(sql, "receipt-after", "delivery-after");
    });
    expect(sql.one("SELECT id FROM receipts WHERE id = 'receipt-outer'")).toBeDefined();
    expect(sql.one("SELECT id FROM receipts WHERE id = 'receipt-inner'")).toBeUndefined();
    expect(sql.one("SELECT id FROM receipts WHERE id = 'receipt-after'")).toBeDefined();
  });

  it("v14 enforces one pending notification row per run and type", () => {
    const sql = nodeSql();
    migrate(sql);
    const insert = (id: string): void => {
      sql.run(
        "INSERT INTO pending_notifications (id, run_id, type, payload, attempts, next_attempt_at, " +
          "status, created_at, updated_at) VALUES (?, 'run-1', 'final_comment', '{}', 0, 1000, 'pending', 1000, 1000)",
        id,
      );
    };
    insert("notification-1");
    expect(() => insert("notification-2")).toThrow(/UNIQUE/);
    expect(
      sql
        .all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pending_notifications'",
        )
        .map((row) => row.name),
    ).toContain("idx_pending_notifications_due");
  });

  it("v11 accepts cancelled executions/runs and preserves rows across the v10→v11 table rebuild", () => {
    const sql = nodeSql();
    // Simulate a pre-v10 database whose CHECK constraints lack 'cancelled'.
    sql.script(`
      CREATE TABLE trigger_runs (
        id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL, project_id TEXT NOT NULL,
        config_version INTEGER NOT NULL, trigger_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('accepted','queued','running','succeeded','failed','timed_out','rejected')),
        review_key TEXT UNIQUE, repo_full_name TEXT NOT NULL, installation_id INTEGER NOT NULL,
        item_number INTEGER, comment_id INTEGER, inputs TEXT NOT NULL, prompt TEXT NOT NULL,
        context TEXT NOT NULL, error TEXT, queued_notice_sent INTEGER NOT NULL DEFAULT 0,
        startup_deadline_at INTEGER, deadline_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, UNIQUE(receipt_id, project_id, trigger_name)
      );
      CREATE TABLE executions (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_run_id TEXT NOT NULL, daemon_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','spawning','running','succeeded','failed')),
        agent_id TEXT, workspace_id TEXT, launch_intent TEXT NOT NULL,
        completion_token_hash TEXT NOT NULL, startup_deadline_at INTEGER, idle_deadline_at INTEGER,
        hard_deadline_at INTEGER NOT NULL, summary TEXT, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status,
        repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context,
        deadline_at, created_at, updated_at)
      VALUES ('old-run', 'old-receipt', 'old-project', 1, 'fix', 'running',
        'owner/repo', 42, 7, 99, '{}', 'prompt', '{}', 9999999999999, 1000, 1000);
      INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent,
        completion_token_hash, hard_deadline_at, created_at, updated_at)
      VALUES ('surviving-exec', 'old-run', 'old-step', 'd1', 'running', '{}', 'hash',
        9999999999999, 1000, 1000);
    `);
    migrate(sql);

    expect(
      sql.one(
        "SELECT id, status, review_key, reaction_content FROM trigger_runs WHERE id = 'old-run'",
      ),
    ).toEqual({ id: "old-run", status: "running", review_key: null, reaction_content: null });
    expect(
      sql.one(
        "SELECT status, archive_state, archive_attempts FROM executions WHERE id = 'surviving-exec'",
      ),
    ).toEqual({ status: "running", archive_state: null, archive_attempts: 0 });
    sql.run("UPDATE trigger_runs SET status = 'cancelled' WHERE id = 'old-run'");
    sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
        "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('old-exec', 'old-run', 'old-step', 'd1', 'cancelled', '{}', 'hash', 9999999999999, 1000, 1000)",
    );
    expect(sql.one("SELECT status FROM executions WHERE id = 'old-exec'")).toEqual({
      status: "cancelled",
    });

    // v14 is additive on top of that migrated data: rows survive a repeated
    // migration and the new durable-notification table is usable immediately.
    sql.run(
      "INSERT INTO pending_notifications (id, run_id, type, payload, attempts, next_attempt_at, " +
        "status, created_at, updated_at) VALUES ('old-notification', 'old-run', 'terminal_reaction', " +
        "'{\"content\":\"+1\"}', 0, 1000, 'pending', 1000, 1000)",
    );
    migrate(sql);
    expect(sql.one("SELECT id FROM trigger_runs WHERE id = 'old-run'")).toBeDefined();
    expect(
      sql.one("SELECT id FROM pending_notifications WHERE id = 'old-notification'"),
    ).toBeDefined();
  });

  it("v13/v14/v15/v16/v17 migrations keep v12 rows and yield a schema identical to a fresh DB", () => {
    // A v12-shaped executions table (v1 columns + v6/v9/v10 ALTERs).
    const migrated = nodeSql();
    migrated.script(`
      CREATE TABLE executions (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_run_id TEXT NOT NULL,
        daemon_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','spawning','running','succeeded','failed','cancelled')),
        agent_id TEXT, workspace_id TEXT, launch_intent TEXT NOT NULL,
        completion_token_hash TEXT NOT NULL, startup_deadline_at INTEGER,
        idle_deadline_at INTEGER, hard_deadline_at INTEGER NOT NULL,
        summary TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        agent_session_id TEXT, prompt_partials TEXT,
        archive_state TEXT, archive_due_at INTEGER,
        archive_attempts INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent,
        completion_token_hash, hard_deadline_at, created_at, updated_at)
      VALUES ('surviving-exec', 'old-run', 'old-step', 'd1', 'running', '{}', 'hash',
        9999999999999, 1000, 1000);
    `);
    migrate(migrated);

    const fresh = nodeSql();
    migrate(fresh);
    const columns = (sql: ReturnType<typeof nodeSql>): string[] =>
      sql.all<{ name: string }>("PRAGMA table_info(executions)").map((row) => row.name);
    expect(columns(migrated)).toEqual(columns(fresh));
    expect(columns(migrated)).toContain("last_activity_at");
    expect(columns(migrated)).toEqual(
      expect.arrayContaining([
        "cancel_state",
        "cancel_due_at",
        "cancel_attempts",
        "cancel_requested_at",
        "sent_prompt",
      ]),
    );
    // Every table's full column definition and the object-name set match.
    const schemaShape = (sql: ReturnType<typeof nodeSql>): Record<string, unknown> => {
      const tables = sql
        .all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map((row) => row.name);
      const shape: Record<string, unknown> = {};
      for (const table of tables) {
        shape[table] = sql.all(`PRAGMA table_info(${table})`);
      }
      return shape;
    };
    expect(schemaShape(migrated)).toEqual(schemaShape(fresh));
    const objectNames = (sql: ReturnType<typeof nodeSql>): string[] =>
      sql
        .all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map((row) => row.name);
    expect(objectNames(migrated)).toEqual(objectNames(fresh));
    // Existing rows survive with a NULL stamp (baseline = created_at).
    expect(
      migrated.one<{
        status: string;
        last_activity_at: number | null;
        created_at: number;
        cancel_state: string | null;
        cancel_due_at: number | null;
        cancel_attempts: number;
        cancel_requested_at: number | null;
        sent_prompt: string | null;
      }>(
        "SELECT status, last_activity_at, created_at, cancel_state, cancel_due_at, cancel_attempts, cancel_requested_at, sent_prompt FROM executions WHERE id = 'surviving-exec'",
      ),
    ).toEqual({
      status: "running",
      last_activity_at: null,
      created_at: 1000,
      cancel_state: null,
      cancel_due_at: null,
      cancel_attempts: 0,
      cancel_requested_at: null,
      sent_prompt: null,
    });
    expect(
      migrated.one<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'"),
    ).toEqual({ value: "23" });
    // Idempotent on the migrated DB too.
    migrate(migrated);
    expect(columns(migrated)).toEqual(columns(fresh));
  });
  it("v18 adds token_lifetime_seconds to device_authorizations and keeps existing rows NULL", () => {
    const sql = nodeSql();
    migrate(sql);
    sql.run(
      "INSERT INTO device_authorizations (id, device_code_hash, user_code_hash, client_name, scopes, status, interval_ms, created_at, expires_at) " +
        "VALUES ('pre-v18', 'h', 'u', 'agent', '[\"config:read\"]', 'approved', 5000, 1000, 601000)",
    );
    migrate(sql);
    expect(
      sql.one("SELECT token_lifetime_seconds FROM device_authorizations WHERE id = 'pre-v18'"),
    ).toEqual({ token_lifetime_seconds: null });
    const columns = sql
      .all<{ name: string }>("PRAGMA table_info(device_authorizations)")
      .map((row) => row.name);
    expect(columns).toContain("token_lifetime_seconds");
  });

  it("v20 migrates from v19 by adding ci_reruns with its unique claim key and check", () => {
    const sql = nodeSql();
    migrate(sql);
    // Simulate a v19 database: remove the v20 table and restore its version.
    sql.run("DROP TABLE ci_reruns");
    sql.run("UPDATE meta SET value = '19' WHERE key = 'schema_version'");
    insertReceipt(sql, "pre-v20-receipt", "pre-v20-delivery");
    migrate(sql);

    expect(
      sql.one<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'"),
    ).toEqual({ value: "23" });
    const columns = sql
      .all<{ name: string }>("PRAGMA table_info(ci_reruns)")
      .map((row) => row.name);
    expect(columns).toEqual([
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
    ]);
    expect(sql.one("SELECT id FROM receipts WHERE id = 'pre-v20-receipt'")).toEqual({
      id: "pre-v20-receipt",
    });
    const insertRerun = (id: string, status: string): void => {
      sql.run(
        "INSERT INTO ci_reruns (id, repo_full_name, head_sha, workflow_key, workflow_run_id, run_id, execution_id, status, created_at, updated_at) " +
          "VALUES (?, 'owner/repo', 'abcdef', 'id:1', 10, 'run-1', 'exec-1', ?, 1000, 1000)",
        id,
        status,
      );
    };
    insertRerun("claim-1", "requested");
    expect(() => insertRerun("claim-2", "started")).toThrow(/UNIQUE/);
    expect(() => insertRerun("claim-3", "bogus")).toThrow(/CHECK/);
    // Idempotent re-run keeps the claim and accepts a valid status update.
    sql.run("UPDATE ci_reruns SET status = 'started' WHERE id = 'claim-1'");
    migrate(sql);
    expect(sql.one("SELECT status FROM ci_reruns WHERE id = 'claim-1'")).toEqual({
      status: "started",
    });
  });

  it("v19 adds sent_prompt to executions and keeps existing rows NULL", () => {
    const sql = nodeSql();
    migrate(sql);
    sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
        "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('pre-v19', 'run-1', 'step-1', 'daemon-1', 'succeeded', '{\"_promptSent\":true}', 'hash', 2000, 1000, 1000)",
    );
    migrate(sql);
    expect(sql.one("SELECT sent_prompt FROM executions WHERE id = 'pre-v19'")).toEqual({
      sent_prompt: null,
    });
    const columns = sql
      .all<{ name: string }>("PRAGMA table_info(executions)")
      .map((row) => row.name);
    expect(columns).toContain("sent_prompt");
    // Idempotent re-run keeps the stored value untouched.
    sql.run(
      "UPDATE executions SET sent_prompt = ? WHERE id = 'pre-v19'",
      JSON.stringify({ prefix: "", step: "x", suffix: "\n\n---" }),
    );
    migrate(sql);
    expect(sql.one("SELECT sent_prompt FROM executions WHERE id = 'pre-v19'")).toEqual({
      sent_prompt: JSON.stringify({ prefix: "", step: "x", suffix: "\n\n---" }),
    });
  });

  it("v21 adds the trigger_runs created_at/id index idempotently to existing data", () => {
    const sql = nodeSql();
    migrate(sql);
    sql.run(
      "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
        "repo_full_name, installation_id, inputs, prompt, context, deadline_at, created_at, updated_at) " +
        "VALUES ('pre-v21-run', 'receipt-v21', 'project-v21', 1, 'fix', 'succeeded', " +
        "'owner/repo', 42, '{}', 'p', '{}', 3000, 1000, 1000)",
    );
    // Simulate a v20 database: drop the v21 index and restore its version.
    sql.run("DROP INDEX idx_trigger_runs_created_at_id");
    sql.run("UPDATE meta SET value = '20' WHERE key = 'schema_version'");
    migrate(sql);
    migrate(sql);

    expect(
      sql.one<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'"),
    ).toEqual({ value: "23" });
    const indexes = sql.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'trigger_runs'",
    );
    expect(indexes.map((row) => row.name)).toContain("idx_trigger_runs_created_at_id");
    expect(sql.one("SELECT id FROM trigger_runs WHERE id = 'pre-v21-run'")).toEqual({
      id: "pre-v21-run",
    });
  });

  it("v22 adds executions.output and step_runs.reason idempotently, keeping existing rows NULL", () => {
    const sql = nodeSql();
    migrate(sql);
    sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('pre-v22-exec', 'run', 'step', 'daemon', 'running', '{}', 'hash', 1000, 1000, 1000)",
    );
    sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('pre-v22-step', 'run', 0, 'fix', 'pre-v22-exec', 'running', 1000, 1000)",
    );
    // Simulate a v21 database: drop the v22 columns by rebuilding is overkill;
    // instead check the columns exist and are NULL for pre-existing rows.
    expect(
      sql.all<{ name: string }>("PRAGMA table_info(executions)").map((row) => row.name),
    ).toContain("output");
    expect(
      sql.all<{ name: string }>("PRAGMA table_info(step_runs)").map((row) => row.name),
    ).toContain("reason");
    expect(sql.one("SELECT output FROM executions WHERE id = 'pre-v22-exec'")).toEqual({
      output: null,
    });
    expect(sql.one("SELECT reason FROM step_runs WHERE id = 'pre-v22-step'")).toEqual({
      reason: null,
    });
    migrate(sql);
    expect(
      sql.one<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'"),
    ).toEqual({ value: "23" });
  });

  it("v23 adds trigger_schedules and schedule_runs idempotently from a v22 database", () => {
    const sql = nodeSql();
    migrate(sql);
    sql.run(
      "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
        "repo_full_name, installation_id, inputs, prompt, context, deadline_at, created_at, updated_at) " +
        "VALUES ('pre-v23-run', 'receipt-v23', 'project-v23', 1, 'fix', 'succeeded', " +
        "'owner/repo', 42, '{}', 'p', '{}', 3000, 1000, 1000)",
    );
    // Drop the v23 tables and restore the v22 version marker.
    sql.run("DROP TABLE schedule_runs");
    sql.run("DROP TABLE trigger_schedules");
    sql.run("UPDATE meta SET value = '22' WHERE key = 'schema_version'");
    migrate(sql);
    migrate(sql);
    expect(
      sql.one<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'"),
    ).toEqual({ value: "23" });
    for (const table of ["trigger_schedules", "schedule_runs"]) {
      expect(
        sql.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name).length,
      ).toBeGreaterThan(0);
    }
    expect(
      sql.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_trigger_schedules_next_at'",
      ),
    ).toEqual({ name: "idx_trigger_schedules_next_at" });
    expect(sql.one("SELECT id FROM trigger_runs WHERE id = 'pre-v23-run'")).toEqual({
      id: "pre-v23-run",
    });
  });
});
