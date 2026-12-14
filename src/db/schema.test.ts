import { describe, expect, it } from "vitest";
import { migrate } from "./schema";
import { nodeSql } from "../../test/sql-node";

const EXPECTED_TABLES = [
  "audit_log",
  "config_revisions",
  "daemons",
  "delivery_checks",
  "enrollment_tokens",
  "executions",
  "github_installations",
  "github_repositories",
  "installation_token_cache",
  "meta",
  "pairing_keys",
  "pending_rpcs",
  "pending_work",
  "projects",
  "receipts",
  "routing_decisions",
  "step_runs",
  "token_leases",
  "trigger_runs",
  "wakeups",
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
  it("migrate() is idempotent and records schema_version = 3 (v2+v3 columns)", () => {
    const sql = nodeSql();
    migrate(sql);
    migrate(sql);
    migrate(sql);

    const meta = sql.one<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'schema_version'",
    );
    expect(meta?.value).toBe("3");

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
    expect(ghCols).toContain("permissions");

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
    expect(indexes.map((row) => row.name)).toContain(
      "idx_wakeups_waiting_for_daemon_id",
    );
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
});
