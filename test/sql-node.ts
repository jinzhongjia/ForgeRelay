import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlValue } from "../src/db/sql";

// Sql adapter over node:sqlite for tests (Node 26). Same synchronous shape
// as the Durable Object adapter in src/db/sql.ts.

type NodeBinding = string | number | null | Uint8Array;

function toBinding(value: SqlValue): NodeBinding {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value;
}

function normalizeValue(value: unknown): SqlValue {
  if (value instanceof Uint8Array) {
    // BLOBs come back as Uint8Array; SqlValue represents them as ArrayBuffer.
    return value.buffer.slice(
      value.byteOffset,
      value.byteOffset + value.byteLength,
    ) as ArrayBuffer;
  }
  if (typeof value === "bigint") return Number(value);
  return value as SqlValue;
}

function normalizeRow(row: Record<string, unknown>): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = normalizeValue(value);
  }
  return out;
}

export function nodeSql(): Sql {
  const db = new DatabaseSync(":memory:");
  let depth = 0;

  const sql: Sql = {
    all<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T[] {
      const rows = db
        .prepare(query)
        .all(...bindings.map(toBinding)) as Record<string, unknown>[];
      return rows.map(normalizeRow) as unknown as T[];
    },

    one<T = Record<string, SqlValue>>(
      query: string,
      ...bindings: SqlValue[]
    ): T | undefined {
      const row = db
        .prepare(query)
        .get(...bindings.map(toBinding)) as Record<string, unknown> | undefined;
      if (row === undefined) return undefined;
      return normalizeRow(row) as unknown as T;
    },

    run(query: string, ...bindings: SqlValue[]): { changes: number } {
      const result = db.prepare(query).run(...bindings.map(toBinding));
      return { changes: Number(result.changes) };
    },

    script(scriptText: string): void {
      db.exec(scriptText);
    },

    transaction<T>(fn: () => T): T {
      if (depth === 0) {
        db.exec("BEGIN");
        depth += 1;
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        } finally {
          depth -= 1;
        }
      }
      // Nested transaction: SAVEPOINT so an inner failure cannot break the
      // outer transaction, and an inner success is not committed early.
      const savepoint = `sp_${depth}`;
      db.exec(`SAVEPOINT ${savepoint}`);
      depth += 1;
      try {
        const result = fn();
        db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        db.exec(`ROLLBACK TO ${savepoint}`);
        db.exec(`RELEASE ${savepoint}`);
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };

  return sql;
}
