import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { HubDO } from "./durable-object";

// R7: a constructor-time migrate() failure must not leave the DO serving
// against a broken schema. Entry points refuse (fetch -> 503
// hub_unavailable; ingest/reconcile/alarm/webSocketMessage -> rethrow)
// and retry migrate(), so clearing the transient fault recovers service.

interface FakeControl {
  failMigrate: boolean;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === "bigint") out[key] = Number(value);
    else if (value instanceof Uint8Array) {
      out[key] = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    } else out[key] = value;
  }
  return out;
}

function makeFakeState(control: FakeControl): unknown {
  const db = new DatabaseSync(":memory:");
  let depth = 0;

  const exec = (query: string, ...bindings: unknown[]): unknown => {
    if (
      control.failMigrate &&
      /(CREATE TABLE|CREATE INDEX|ALTER TABLE)/u.test(query)
    ) {
      throw new Error("transient migrate failure");
    }
    const args = bindings.map((binding) =>
      binding instanceof ArrayBuffer ? new Uint8Array(binding) : binding,
    );
    // node:sqlite prepare() silently takes the first statement of a
    // multi-statement script; route scripts (the migration) to exec().
    const statements = query.split(";").map((part) => part.trim()).filter(Boolean);
    if (args.length === 0 && statements.length > 1) {
      db.exec(query);
      return { toArray: () => [], rowsWritten: 0 };
    }
    let statement: ReturnType<typeof db.prepare>;
    try {
      statement = db.prepare(query);
    } catch {
      // Multi-statement migration script.
      db.exec(query);
      return { toArray: () => [], rowsWritten: 0 };
    }
    const head = query.trim().toUpperCase();
    if (head.startsWith("SELECT") || head.startsWith("WITH") || head.startsWith("PRAGMA")) {
      const rows = (
        statement.all as (...a: unknown[]) => Record<string, unknown>[]
      )(...args);
      return { toArray: () => rows.map(normalizeRow), rowsWritten: 0 };
    }
    const result = (
      statement.run as (...a: unknown[]) => { changes: number | bigint }
    )(...args);
    return { toArray: () => [], rowsWritten: Number(result.changes) };
  };

  const storage = {
    sql: { exec },
    transactionSync: (fn: () => unknown): unknown => {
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
      return fn();
    },
    setAlarm: async (): Promise<void> => undefined,
    deleteAlarm: async (): Promise<void> => undefined,
  };

  return {
    storage,
    blockConcurrencyWhile: (cb: () => Promise<void>): Promise<void> => cb(),
    getWebSockets: (): unknown[] => [],
    acceptWebSocket: (): void => undefined,
  };
}

describe("HubDO migrate gate (R7)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gates every entry point while migrate fails, then recovers on retry", async () => {
    const control: FakeControl = { failMigrate: true };
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    const hub = new HubDO(makeFakeState(control) as never, {} as never);

    // fetch -> 503 hub_unavailable (loudly logged, no routing attempted).
    const refused = await hub.fetch(new Request("https://hub.test/__nope"));
    expect(refused.status).toBe(503);
    await expect(refused.json()).resolves.toEqual({ error: "hub_unavailable" });
    expect(logs.some((line) => line.includes("hub.migrate_failed"))).toBe(true);
    expect(logs.some((line) => line.includes("hub.unavailable"))).toBe(true);

    // Non-HTTP entry points rethrow instead of touching the broken schema.
    await expect(hub.ingest({} as never)).rejects.toThrow("transient migrate failure");
    await expect(hub.reconcile()).rejects.toThrow("transient migrate failure");
    await expect(hub.alarm()).rejects.toThrow("transient migrate failure");
    await expect(hub.webSocketMessage({} as never, "hi")).rejects.toThrow(
      "transient migrate failure",
    );

    // Transient fault clears: the next entry point retries migrate(),
    // recovers, and serves normally again (unknown path -> 404 routing).
    control.failMigrate = false;
    const recovered = await hub.fetch(new Request("https://hub.test/__nope"));
    expect(recovered.status).toBe(404);
    expect(logs.some((line) => line.includes("hub.migrate_recovered"))).toBe(true);
  });

  it("serves normally when the constructor migrate succeeds", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = new HubDO(makeFakeState({ failMigrate: false }) as never, {} as never);
    const res = await hub.fetch(new Request("https://hub.test/__nope"));
    expect(res.status).toBe(404);
  });
});
