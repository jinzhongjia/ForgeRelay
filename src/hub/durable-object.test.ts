import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  alarmAt: number | null;
  setAlarmCalls: number[];
  deleteAlarmCalls: number;
  getAlarmCalls: number;
  failSetAlarm: boolean;
  failDeleteAlarm: boolean;
  failGetAlarm: boolean;
  setAlarmHook?: () => Promise<void>;
}

function makeControl(overrides: Partial<FakeControl> = {}): FakeControl {
  return {
    failMigrate: false,
    alarmAt: null,
    setAlarmCalls: [],
    deleteAlarmCalls: 0,
    getAlarmCalls: 0,
    failSetAlarm: false,
    failDeleteAlarm: false,
    failGetAlarm: false,
    ...overrides,
  };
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

function makeFakeState(control: FakeControl) {
  const db = new DatabaseSync(":memory:");
  let depth = 0;

  const exec = (query: string, ...bindings: unknown[]): unknown => {
    if (control.failMigrate && /(CREATE TABLE|CREATE INDEX|ALTER TABLE)/u.test(query)) {
      throw new Error("transient migrate failure");
    }
    const args = bindings.map((binding) =>
      binding instanceof ArrayBuffer ? new Uint8Array(binding) : binding,
    );
    // node:sqlite prepare() silently takes the first statement of a
    // multi-statement script; route scripts (the migration) to exec().
    const statements = query
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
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
      const rows = (statement.all as (...a: unknown[]) => Record<string, unknown>[])(...args);
      return { toArray: () => rows.map(normalizeRow), rowsWritten: 0 };
    }
    const result = (statement.run as (...a: unknown[]) => { changes: number | bigint })(...args);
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
    setAlarm: async (at: number): Promise<void> => {
      control.setAlarmCalls.push(at);
      if (control.setAlarmHook !== undefined) await control.setAlarmHook();
      if (control.failSetAlarm) throw new Error("transient setAlarm failure");
      control.alarmAt = at;
    },
    deleteAlarm: async (): Promise<void> => {
      control.deleteAlarmCalls += 1;
      if (control.failDeleteAlarm) throw new Error("transient deleteAlarm failure");
      control.alarmAt = null;
    },
    getAlarm: async (): Promise<number | null> => {
      control.getAlarmCalls += 1;
      if (control.failGetAlarm) throw new Error("transient getAlarm failure");
      return control.alarmAt;
    },
  };

  return {
    storage,
    blockConcurrencyWhile: (cb: () => Promise<void>): Promise<void> => cb(),
    getWebSockets: (): unknown[] => [],
    acceptWebSocket: (): void => undefined,
  };
}

type FakeState = ReturnType<typeof makeFakeState>;

interface HubInternals {
  alarmWriteQueue: Promise<void>;
  alarmMemory: unknown;
  migrateError: unknown;
  armAlarm(): Promise<void>;
}

function internals(hub: HubDO): HubInternals {
  return hub as unknown as HubInternals;
}

async function flushAlarmWrites(hub: HubDO): Promise<void> {
  await internals(hub).alarmWriteQueue;
}

function seedNextAlarmAt(state: FakeState, at: number): void {
  for (const key of ["next_reconcile_at", "next_github_sync_at", "next_retention_at"]) {
    state.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      String(at),
    );
  }
}

function seedAttachedDaemon(state: FakeState, now: number): void {
  state.storage.sql.exec(
    "INSERT INTO daemons (" +
      "id, slug, name, permissions, credential_verifier, status, generation, " +
      "max_concurrent, connected, created_at" +
      ") VALUES ('daemon-1', 'daemon-1', 'Daemon 1', '[]', 'test-verifier', 'active', 1, 1, 1, ?)",
    now,
  );
}

function resetAlarmCounts(control: FakeControl): void {
  control.setAlarmCalls.length = 0;
  control.deleteAlarmCalls = 0;
  control.getAlarmCalls = 0;
}

function mockNow(start = 1_700_000_000_000): { value: number; advance(ms: number): void } {
  const clock = {
    value: start,
    advance(ms: number): void {
      clock.value += ms;
    },
  };
  vi.spyOn(Date, "now").mockImplementation(() => clock.value);
  return clock;
}

function makeHub(control: FakeControl): { hub: HubDO; state: FakeState } {
  const state = makeFakeState(control);
  const hub = new HubDO(state as never, {} as never);
  return { hub, state };
}

const unattachedWs = {
  deserializeAttachment: (): null => null,
};

const attachedWs = {
  deserializeAttachment: (): unknown => ({
    daemonId: "daemon-1",
    generation: 1,
    sessionProtocol: "session-v1",
  }),
};

async function sendFrame(hub: HubDO): Promise<void> {
  await hub.webSocketMessage(unattachedWs as never, "{}");
}

async function sendAgentStreamFrame(hub: HubDO): Promise<void> {
  await hub.webSocketMessage(
    attachedWs as never,
    JSON.stringify({
      type: "agent_stream",
      agentId: "agent-with-no-live-execution",
      event: { type: "timeline" },
    }),
  );
}

let logs: string[] = [];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HubDO migrate gate (R7)", () => {
  it("gates every entry point while migrate fails, then recovers on retry", async () => {
    const control = makeControl({ failMigrate: true });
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
    const hub = new HubDO(makeFakeState(makeControl()) as never, {} as never);
    const res = await hub.fetch(new Request("https://hub.test/__nope"));
    expect(res.status).toBe(404);
  });
});

describe("HubDO github credential routes (issue #26)", () => {
  it("routes both credential paths through the secrets gate and the endpoint auth", async () => {
    const control = makeControl();
    const hub = new HubDO(
      makeFakeState(control) as never,
      {
        PEPPER: "test-pepper",
        COMPLETION_SECRET: "test-completion-secret",
      } as never,
    );
    for (const path of [
      "/agent-executions/unknown-exec/github-credential",
      "/agent-sessions/unknown-sess/github-credential",
    ]) {
      const unauthorized = await hub.fetch(
        new Request(`https://hub.test${path}`, { method: "POST" }),
      );
      expect(unauthorized.status).toBe(401);
      expect(unauthorized.headers.get("cache-control")).toBe("no-store");
      await unauthorized.text();
      const methodNotAllowed = await hub.fetch(
        new Request(`https://hub.test${path}`, { method: "GET" }),
      );
      expect(methodNotAllowed.status).toBe(405);
      expect(methodNotAllowed.headers.get("cache-control")).toBe("no-store");
      await methodNotAllowed.text();
    }

    // Same secrets gate as the /mcp routes: unconfigured secrets -> 503.
    const unconfigured = new HubDO(makeFakeState(makeControl()) as never, {} as never);
    const gated = await unconfigured.fetch(
      new Request("https://hub.test/agent-sessions/s/github-credential", { method: "POST" }),
    );
    expect(gated.status).toBe(503);
    await expect(gated.json()).resolves.toEqual({ error: "hub_secrets_unconfigured" });
  });
});

describe("HubDO alarm write dedupe", () => {
  it("writes once for 100 frames when the trigger time does not change", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    seedNextAlarmAt(state, target);
    seedAttachedDaemon(state, clock.value);
    resetAlarmCounts(control);

    for (let i = 0; i < 100; i += 1) {
      await sendAgentStreamFrame(hub);
    }

    expect(control.setAlarmCalls).toEqual([target]);
    expect(control.alarmAt).toBe(target);
  });

  it("moves the alarm earlier for earlier work and still follows later targets", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    const earlier = clock.value + 30_000;
    seedNextAlarmAt(state, target);
    resetAlarmCounts(control);

    await sendFrame(hub);
    seedNextAlarmAt(state, earlier);
    await sendFrame(hub);
    seedNextAlarmAt(state, target);
    await sendFrame(hub);

    expect(control.setAlarmCalls).toEqual([target, earlier, target]);
    expect(control.alarmAt).toBe(target);
  });

  it("re-arms after the alarm fires even when the new target is identical", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    seedNextAlarmAt(state, target);
    resetAlarmCounts(control);
    await sendFrame(hub);

    // The runtime consumes a non-repeating alarm before invoking alarm().
    control.alarmAt = null;
    await hub.alarm();

    expect(control.setAlarmCalls).toEqual([target, target]);
    expect(control.alarmAt).toBe(target);
  });

  it("re-arms after alarm() fails migration even when the target is identical", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    seedNextAlarmAt(state, target);
    resetAlarmCounts(control);
    await sendFrame(hub);

    control.alarmAt = null;
    control.failMigrate = true;
    internals(hub).migrateError = new Error("transient migrate failure");
    await expect(hub.alarm()).rejects.toThrow("transient migrate failure");

    control.failMigrate = false;
    await sendFrame(hub);

    expect(control.setAlarmCalls).toEqual([target, target]);
    expect(control.alarmAt).toBe(target);
  });

  it("does not repeatedly move an already pending alarm for overdue work", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    seedNextAlarmAt(state, clock.value - 1_000);
    const firstTarget = clock.value + 50;
    // The constructor's bootstrap arm is already this same clamped target.
    expect(control.setAlarmCalls).toEqual([firstTarget]);

    for (let i = 0; i < 10; i += 1) {
      clock.advance(5);
      await sendFrame(hub);
    }

    expect(control.setAlarmCalls).toEqual([firstTarget]);
    expect(control.alarmAt).toBe(firstTarget);
  });

  it("reads back an existing alarm after DO reconstruction instead of writing again", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    seedNextAlarmAt(state, target);
    await sendFrame(hub);
    resetAlarmCounts(control);

    const rebuilt = new HubDO(state as never, {} as never);
    await flushAlarmWrites(rebuilt);

    expect(control.getAlarmCalls).toBeGreaterThan(0);
    expect(control.setAlarmCalls).toEqual([]);
    expect(control.alarmAt).toBe(target);
  });

  it("sets the alarm after DO reconstruction when storage has none", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    seedNextAlarmAt(state, target);
    await sendFrame(hub);
    control.alarmAt = null;
    resetAlarmCounts(control);

    const rebuilt = new HubDO(state as never, {} as never);
    await flushAlarmWrites(rebuilt);

    expect(control.setAlarmCalls).toEqual([target]);
    expect(control.alarmAt).toBe(target);
  });

  it("retries setAlarm after a write failure", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const target = clock.value + 60_000;
    seedNextAlarmAt(state, target);
    resetAlarmCounts(control);

    control.failSetAlarm = true;
    await sendFrame(hub);
    expect(control.setAlarmCalls).toEqual([target]);
    // The failed write must not destroy the previously armed bootstrap alarm.
    expect(control.alarmAt).toBe(clock.value + 50);

    control.failSetAlarm = false;
    await sendFrame(hub);
    expect(control.setAlarmCalls).toEqual([target, target]);
    expect(control.alarmAt).toBe(target);
  });

  it("serializes concurrent armAlarm calls and mirrors the last successful write", async () => {
    const clock = mockNow();
    const control = makeControl();
    const { hub, state } = makeHub(control);
    await flushAlarmWrites(hub);

    const firstTarget = clock.value + 60_000;
    const secondTarget = clock.value + 30_000;
    seedNextAlarmAt(state, firstTarget);
    resetAlarmCounts(control);

    let releaseFirst!: () => void;
    control.setAlarmHook = () => {
      control.setAlarmHook = undefined;
      return new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    };

    const first = internals(hub).armAlarm();
    await vi.waitFor(() => {
      expect(control.setAlarmCalls).toEqual([firstTarget]);
    });

    seedNextAlarmAt(state, secondTarget);
    const second = internals(hub).armAlarm();
    releaseFirst();
    await Promise.all([first, second]);

    expect(control.setAlarmCalls).toEqual([firstTarget, secondTarget]);
    expect(control.alarmAt).toBe(secondTarget);
    expect(internals(hub).alarmMemory).toEqual({ state: "set", at: secondTarget });
  });
});
