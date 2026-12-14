// Sql abstraction over Durable Object SQLite (plan §2).
// Implementations must provide synchronous, value-returning queries so core
// logic can run inside a single DO transaction (plan §2.1).

export type SqlValue = string | number | null | ArrayBuffer;

export interface Sql {
  all<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T[];
  one<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T | undefined;
  run(query: string, ...bindings: SqlValue[]): { changes: number };
  script(sql: string): void; // multi-statement, no bindings (migrations)
  transaction<T>(fn: () => T): T; // synchronous; DO: ctx.storage.transactionSync
}

export function doSql(storage: DurableObjectStorage): Sql {
  return {
    all<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T[] {
      return storage.sql.exec(query, ...bindings).toArray() as unknown as T[];
    },
    one<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T | undefined {
      const rows = storage.sql.exec(query, ...bindings).toArray() as unknown as T[];
      return rows[0];
    },
    run(query: string, ...bindings: SqlValue[]): { changes: number } {
      const cursor = storage.sql.exec(query, ...bindings);
      return { changes: cursor.rowsWritten };
    },
    script(sqlText: string): void {
      storage.sql.exec(sqlText);
    },
    transaction<T>(fn: () => T): T {
      return storage.transactionSync(fn);
    },
  };
}
