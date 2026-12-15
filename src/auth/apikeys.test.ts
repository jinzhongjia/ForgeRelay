import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import {
  API_KEY_SCOPES,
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
      expiresInDays: 30,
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
      expiresInDays: 30,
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
        expiresInDays: 30,
        nowMs: ctx.now(),
        pepper: ctx.secrets.pepper,
        uuid: () => ctx.uuid(),
        scopes: ["admin" as never],
      }),
    ).rejects.toThrow(/unknown api key scope/);
  });
});
