import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import {
  approveDeviceAuthorization,
  createDeviceAuthorization,
  denyDeviceAuthorization,
  DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS,
  DEVICE_TOKEN_EXPIRY_SECONDS,
  effectiveDeviceTokenLifetimeSeconds,
  evaluateDevicePoll,
  formatUserCode,
  generateDeviceCode,
  generateUserCode,
  getDeviceAuthorizationByUserCodeHash,
  hashUserCode,
  normalizeUserCode,
  parseDeviceScopes,
  sweepExpiredDeviceAuthorizations,
  validateClientName,
  USER_CODE_ALPHABET,
  type DeviceAuthorizationRow,
} from "./device";

// Pure device-code logic + storage (spec §1/§2): generation, formatting,
// normalization, scope validation, the poll state machine, hash-only
// storage, expiry sweep and the pending cap.

function row(overrides: Partial<DeviceAuthorizationRow> = {}): DeviceAuthorizationRow {
  return {
    id: "dev-1",
    device_code_hash: "a".repeat(64),
    user_code_hash: "b".repeat(64),
    client_name: "agent",
    scopes: '["config:read"]',
    status: "pending",
    account_id: null,
    client_ip: "203.0.113.1",
    interval_ms: 5_000,
    last_poll_at: null,
    created_at: 1_000,
    expires_at: 601_000,
    decided_at: null,
    token_lifetime_seconds: null,
    ...overrides,
  };
}

describe("user code generation and normalization", () => {
  it("generates 8 alphabet chars with rejection sampling (bytes >= 240 skipped)", () => {
    const bytes = [240, 255, 0, 1, 2, 3, 4, 5, 6, 7];
    let index = 0;
    const randomBytes = (n: number): Uint8Array => {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        out[i] = bytes[index] as number;
        index += 1;
      }
      return out;
    };
    const code = generateUserCode(randomBytes);
    expect(code).toHaveLength(8);
    expect(code).toBe(USER_CODE_ALPHABET.slice(0, 8));
    for (const ch of code) expect(USER_CODE_ALPHABET).toContain(ch);
    expect(formatUserCode(code)).toBe(`${code.slice(0, 4)}-${code.slice(4)}`);
  });

  it("normalizes case, spaces and dashes; rejects bad lengths and off-alphabet chars", () => {
    expect(normalizeUserCode("bcdf-ghjk")).toBe("BCDFGHJK");
    expect(normalizeUserCode(" BCDF GHJK ")).toBe("BCDFGHJK");
    expect(normalizeUserCode("BCDFGHJK")).toBe("BCDFGHJK");
    expect(normalizeUserCode("ABCD-EFGH")).toBeNull(); // A/E not in alphabet
    expect(normalizeUserCode("BCDFGHJ")).toBeNull(); // too short
    expect(normalizeUserCode("BCDFGHJKL")).toBeNull(); // too long
    expect(normalizeUserCode("BCDF-GHJ1")).toBeNull(); // digit
    expect(normalizeUserCode("")).toBeNull();
    expect(normalizeUserCode(null)).toBeNull();
    expect(normalizeUserCode(12345678)).toBeNull();
    expect(normalizeUserCode(undefined)).toBeNull();
  });

  it("device codes carry the frd_ prefix and 32 bytes of entropy", () => {
    const code = generateDeviceCode((n) => new Uint8Array(n).fill(7));
    expect(code.startsWith("frd_")).toBe(true);
    expect(code).toHaveLength(4 + 43);
    expect(code).not.toContain("=");
  });
});

describe("client name and scope validation", () => {
  it("trims and bounds client_name; rejects control chars", () => {
    expect(validateClientName("  Claude Code  ")).toBe("Claude Code");
    expect(validateClientName("x".repeat(64))).toHaveLength(64);
    expect(validateClientName("x".repeat(65))).toBeNull();
    expect(validateClientName("   ")).toBeNull();
    expect(validateClientName("bad\nname")).toBeNull();
    expect(validateClientName("bad\u0007name")).toBeNull();
    expect(validateClientName(42)).toBeNull();
    expect(validateClientName(null)).toBeNull();
  });

  it("only [config:read] and [config:read, config:write] are grantable", () => {
    expect(parseDeviceScopes(["config:read"])).toEqual(["config:read"]);
    expect(parseDeviceScopes(["config:write", "config:read"])).toEqual([
      "config:read",
      "config:write",
    ]);
    expect(parseDeviceScopes(["config:write"])).toBeNull();
    expect(parseDeviceScopes(["debug:read"])).toBeNull();
    expect(parseDeviceScopes(["config:read", "debug:read"])).toBeNull();
    expect(parseDeviceScopes(["config:read", "config:read"])).toBeNull();
    expect(parseDeviceScopes([])).toBeNull();
    expect(parseDeviceScopes(["config:read", "admin"])).toBeNull();
    expect(parseDeviceScopes("config:read")).toBeNull();
    expect(parseDeviceScopes(null)).toBeNull();
  });
});

describe("poll state machine", () => {
  const now = 100_000;

  it("unknown code -> invalid_grant, expired wins over every status", () => {
    expect(evaluateDevicePoll(undefined, now)).toEqual({ kind: "invalid_grant" });
    expect(evaluateDevicePoll(row({ expires_at: now }), now)).toEqual({ kind: "expired_token" });
    expect(evaluateDevicePoll(row({ expires_at: now - 1, status: "approved" }), now)).toEqual({
      kind: "expired_token",
    });
    expect(evaluateDevicePoll(row({ expires_at: now - 1, status: "denied" }), now)).toEqual({
      kind: "expired_token",
    });
  });

  it("denied -> access_denied, approved -> approved (before expiry)", () => {
    expect(evaluateDevicePoll(row({ status: "denied" }), now)).toEqual({ kind: "access_denied" });
    expect(evaluateDevicePoll(row({ status: "approved", account_id: "acct-1" }), now)).toEqual({
      kind: "approved",
    });
  });

  it("pending: first poll pending, too-soon poll slow_down (+5000ms), due poll pending again", () => {
    expect(evaluateDevicePoll(row(), now)).toEqual({
      kind: "authorization_pending",
      lastPollAt: now,
    });
    expect(evaluateDevicePoll(row({ last_poll_at: now }), now)).toEqual({
      kind: "slow_down",
      intervalMs: 10_000,
      lastPollAt: now,
    });
    expect(evaluateDevicePoll(row({ last_poll_at: now - 4_999 }), now).kind).toBe("slow_down");
    expect(evaluateDevicePoll(row({ last_poll_at: now - 5_000 }), now)).toEqual({
      kind: "authorization_pending",
      lastPollAt: now,
    });
    expect(
      evaluateDevicePoll(row({ interval_ms: 10_000, last_poll_at: now - 9_999 }), now).kind,
    ).toBe("slow_down");
  });
});

describe("device authorization storage", () => {
  it("stores only HMAC hashes — raw codes never touch the database", async () => {
    const ctx = makeTestContext();
    const created = await createDeviceAuthorization(ctx.sql, {
      pepper: ctx.secrets.pepper,
      nowMs: ctx.now(),
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
      clientName: "agent",
      scopes: ["config:read", "config:write"],
      clientIp: "203.0.113.9",
    });
    expect(created.kind).toBe("created");
    if (created.kind !== "created") return;
    expect(created.deviceCode.startsWith("frd_")).toBe(true);
    expect(created.userCode).toHaveLength(8);
    expect(formatUserCode(created.userCode)).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);

    const dump = JSON.stringify(ctx.sql.all("SELECT * FROM device_authorizations"));
    expect(dump).not.toContain(created.deviceCode);
    expect(dump).not.toContain(created.userCode);
    expect(dump).not.toContain(formatUserCode(created.userCode));
    expect(created.row.device_code_hash).toHaveLength(64);
    expect(created.row.expires_at).toBe(created.row.created_at + 600_000);
    expect(created.row.interval_ms).toBe(5_000);
    expect(created.row.status).toBe("pending");

    // Lookup by user-code hash finds the row; the raw code finds nothing.
    const hash = await hashUserCode(ctx.secrets.pepper, created.userCode);
    expect(getDeviceAuthorizationByUserCodeHash(ctx.sql, hash)?.id).toBe(created.row.id);
    expect(getDeviceAuthorizationByUserCodeHash(ctx.sql, created.userCode)).toBeUndefined();
  });

  it("approve/deny transition only from pending; sweep deletes expired rows", async () => {
    const ctx = makeTestContext();
    const created = await createDeviceAuthorization(ctx.sql, {
      pepper: ctx.secrets.pepper,
      nowMs: ctx.now(),
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
      clientName: "agent",
      scopes: ["config:read"],
      clientIp: null,
    });
    expect(created.kind).toBe("created");
    if (created.kind !== "created") return;

    expect(approveDeviceAuthorization(ctx.sql, created.row.id, "acct-1", ctx.now())).toBe(true);
    // Second transitions are refused (no longer pending).
    expect(approveDeviceAuthorization(ctx.sql, created.row.id, "acct-2", ctx.now())).toBe(false);
    expect(denyDeviceAuthorization(ctx.sql, created.row.id, ctx.now())).toBe(false);

    ctx.clock.advance(601_000);
    expect(sweepExpiredDeviceAuthorizations(ctx.sql, ctx.now())).toBe(1);
    expect(sweepExpiredDeviceAuthorizations(ctx.sql, ctx.now())).toBe(0);
    expect(
      ctx.sql.one("SELECT id FROM device_authorizations WHERE id = ?", created.row.id),
    ).toBeUndefined();
  });

  it("caps live pending rows at 20 (expired rows swept first do not count)", async () => {
    const ctx = makeTestContext();
    const now = ctx.now();
    ctx.sql.run(
      "INSERT INTO device_authorizations (id, device_code_hash, user_code_hash, client_name, scopes, status, interval_ms, created_at, expires_at) VALUES ('old', 'h-old', 'u-old', 'x', '[\"config:read\"]', 'pending', 5000, ?, ?)",
      now - 700_000,
      now - 1000,
    );
    for (let i = 0; i < 20; i += 1) {
      ctx.sql.run(
        "INSERT INTO device_authorizations (id, device_code_hash, user_code_hash, client_name, scopes, status, interval_ms, created_at, expires_at) VALUES (?, ?, ?, 'x', '[\"config:read\"]', 'pending', 5000, ?, ?)",
        `live-${i}`,
        `h-${i}`,
        `u-${i}`,
        now,
        now + 600_000,
      );
    }
    const created = await createDeviceAuthorization(ctx.sql, {
      pepper: ctx.secrets.pepper,
      nowMs: now,
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
      clientName: "agent",
      scopes: ["config:read"],
      clientIp: null,
    });
    expect(created.kind).toBe("too_many_pending");
    // The expired row was swept even though creation was refused.
    expect(ctx.sql.one("SELECT id FROM device_authorizations WHERE id = 'old'")).toBeUndefined();
  });
  it("approve stores the chosen lifetime; NULL/tampered lifetimes fall back to 7d", async () => {
    expect(DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS).toBe(604_800);
    expect([...DEVICE_TOKEN_EXPIRY_SECONDS]).toEqual([3_600, 28_800, 86_400, 604_800, 2_592_000]);
    const ctx = makeTestContext();
    for (const lifetime of DEVICE_TOKEN_EXPIRY_SECONDS) {
      const created = await createDeviceAuthorization(ctx.sql, {
        pepper: ctx.secrets.pepper,
        nowMs: ctx.now(),
        uuid: () => ctx.uuid(),
        randomBytes: (n) => ctx.randomBytes(n),
        clientName: "agent",
        scopes: ["config:read"],
        clientIp: null,
      });
      expect(created.kind).toBe("created");
      if (created.kind !== "created") return;
      expect(created.row.token_lifetime_seconds).toBeNull();
      expect(
        approveDeviceAuthorization(ctx.sql, created.row.id, "acct-1", ctx.now(), lifetime),
      ).toBe(true);
      expect(
        ctx.sql.one<{ token_lifetime_seconds: number }>(
          "SELECT token_lifetime_seconds FROM device_authorizations WHERE id = ?",
          created.row.id,
        )?.token_lifetime_seconds,
      ).toBe(lifetime);
    }
    for (const raw of [null, undefined, 0, -3_600, 3_601, 3_600.5, "3600", 7_776_000]) {
      expect(effectiveDeviceTokenLifetimeSeconds(raw), String(raw)).toBe(604_800);
    }
    expect(effectiveDeviceTokenLifetimeSeconds(3_600)).toBe(3_600);
  });
});
