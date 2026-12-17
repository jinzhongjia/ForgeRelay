import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import {
  API_KEY_DEFAULT_EXPIRY_SECONDS,
  API_KEY_EXPIRY_SECONDS,
  API_KEY_SCOPES,
  authenticateApiKey,
  createApiKey,
  isApiKeyScope,
  parseScopes,
} from "./apikeys";

// Scope handling (spec §1): the scope enum gains the config scopes, but
// the default/account-page mint stays debug:read only — config scopes
// exist only when a caller explicitly grants them (device flow).

describe("api key scopes", () => {
  it("the enum is exactly debug:read + the two config scopes", () => {
    expect([...API_KEY_SCOPES]).toEqual(["debug:read", "config:read", "config:write"]);
    expect(isApiKeyScope("config:write")).toBe(true);
    expect(isApiKeyScope("admin")).toBe(false);
  });

  it("createApiKey defaults to debug:read only (account-page mint)", async () => {
    const ctx = makeTestContext();
    const created = await createApiKey(ctx.sql, {
      accountId: "acct-1",
      name: "debug-pull",
      expiresInSeconds: 2_592_000,
      nowMs: ctx.now(),
      pepper: ctx.secrets.pepper,
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    expect(parseScopes(created.row.scopes)).toEqual(["debug:read"]);
    expect(created.key.startsWith("frk_")).toBe(true);
    // Only the HMAC is stored.
    const dump = JSON.stringify(ctx.sql.all("SELECT * FROM api_keys"));
    expect(dump).not.toContain(created.key);
  });

  it("explicit device scopes are honored and deduplicated; unknown scopes throw", async () => {
    const ctx = makeTestContext();
    const created = await createApiKey(ctx.sql, {
      accountId: "acct-1",
      name: "device: agent",
      expiresInSeconds: 2_592_000,
      nowMs: ctx.now(),
      pepper: ctx.secrets.pepper,
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
      scopes: ["config:read", "config:write", "config:read"],
    });
    expect(parseScopes(created.row.scopes)).toEqual(["config:read", "config:write"]);

    await expect(
      createApiKey(ctx.sql, {
        accountId: "acct-1",
        name: "bad",
        expiresInSeconds: 2_592_000,
        nowMs: ctx.now(),
        pepper: ctx.secrets.pepper,
        uuid: () => ctx.uuid(),
        scopes: ["admin" as never],
      }),
    ).rejects.toThrow(/unknown api key scope/);
  });
  it("accepts every allowed lifetime exactly and expires at expires_at", async () => {
    const ctx = makeTestContext();
    expect([...API_KEY_EXPIRY_SECONDS]).toEqual([
      3_600, 28_800, 86_400, 604_800, 2_592_000, 7_776_000,
    ]);
    expect(API_KEY_DEFAULT_EXPIRY_SECONDS).toBe(2_592_000);
    for (const seconds of API_KEY_EXPIRY_SECONDS) {
      const now = ctx.now();
      const created = await createApiKey(ctx.sql, {
        accountId: "acct-1",
        name: `lifetime-${seconds}`,
        expiresInSeconds: seconds,
        nowMs: now,
        pepper: ctx.secrets.pepper,
        uuid: () => ctx.uuid(),
        randomBytes: (n) => ctx.randomBytes(n),
      });
      expect(created.row.expires_at, `lifetime ${seconds}`).toBe(now + seconds * 1000);
      expect(
        await authenticateApiKey(
          ctx.sql,
          ctx.secrets.pepper,
          created.key,
          created.row.expires_at - 1,
          "203.0.113.1",
        ),
        `just before expiry ${seconds}`,
      ).toBeDefined();
      expect(
        await authenticateApiKey(
          ctx.sql,
          ctx.secrets.pepper,
          created.key,
          created.row.expires_at,
          "203.0.113.1",
        ),
        `at expiry ${seconds}`,
      ).toBeUndefined();
    }
  });

  it("a 1h key stops working exactly at expires_at", async () => {
    const ctx = makeTestContext();
    const created = await createApiKey(ctx.sql, {
      accountId: "acct-1",
      name: "one-hour",
      expiresInSeconds: 3_600,
      nowMs: ctx.now(),
      pepper: ctx.secrets.pepper,
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    expect(
      await authenticateApiKey(
        ctx.sql,
        ctx.secrets.pepper,
        created.key,
        ctx.now() + 3_599_999,
        "ip",
      ),
    ).toBeDefined();
    expect(
      await authenticateApiKey(
        ctx.sql,
        ctx.secrets.pepper,
        created.key,
        ctx.now() + 3_600_000,
        "ip",
      ),
    ).toBeUndefined();
  });
});
