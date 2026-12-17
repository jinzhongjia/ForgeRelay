import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { parseScopes } from "../auth/apikeys";
import { handleDeviceRequest } from "./device";

// Public device endpoints (spec §2 + §5): code issuance shape/validation/
// rate limits/cap, and the token poll state machine — pending, slow_down,
// approved (exactly-once issuance), denied, expired, unknown — with the
// invariant that raw codes/tokens never reach storage, audit or logs.

function codeRequest(body: unknown, ip = "203.0.113.10"): Request {
  return new Request("https://hub.test/api/device/code", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function tokenRequest(deviceCode: string, ip = "203.0.113.10"): Request {
  return new Request("https://hub.test/api/device/token", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ device_code: deviceCode }),
  });
}

async function issueCode(
  ctx: TestContext,
  scopes: string[] = ["config:read", "config:write"],
  ip?: string,
): Promise<{ device_code: string; user_code: string }> {
  const res = await handleDeviceRequest(
    ctx,
    codeRequest({ client_name: "test-agent", scopes }, ip),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { device_code: string; user_code: string };
}

function seedAccount(ctx: TestContext): string {
  const id = ctx.uuid();
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO accounts (id, username, password_hash, totp_secret_ciphertext, totp_last_counter, failed_logins, locked_until, password_changed_at, created_at) VALUES (?, 'jinzhongjia', 'x', 'y', NULL, 0, NULL, ?, ?)",
    id,
    now,
    now,
  );
  return id;
}

function dumpSecrets(ctx: TestContext): string {
  const parts = [
    JSON.stringify(ctx.sql.all("SELECT * FROM device_authorizations")),
    JSON.stringify(ctx.sql.all("SELECT * FROM api_keys")),
    JSON.stringify(ctx.sql.all("SELECT * FROM audit_log")),
    JSON.stringify(ctx.fakes.logs),
  ];
  return parts.join("\n");
}

describe("POST /api/device/code", () => {
  it("issues frd_ device code + formatted user code, no verification_uri_complete", async () => {
    const ctx = makeTestContext();
    const res = await handleDeviceRequest(
      ctx,
      codeRequest({ client_name: "  Claude Code ", scopes: ["config:read"] }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "device_code",
      "expires_in",
      "interval",
      "user_code",
      "verification_uri",
    ]);
    expect(body.device_code).toMatch(/^frd_[A-Za-z0-9_-]{43}$/);
    expect(body.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(body.verification_uri).toBe("https://hub.test/panel/device");
    expect(body.expires_in).toBe(600);
    expect(body.interval).toBe(5);

    const rows = ctx.sql.all<Record<string, unknown>>("SELECT * FROM device_authorizations");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.client_name).toBe("Claude Code");
    expect(rows[0]?.status).toBe("pending");
    const dump = dumpSecrets(ctx);
    expect(dump).not.toContain(body.device_code as string);
    expect(dump).not.toContain(body.user_code as string);
    expect(dump).not.toContain((body.user_code as string).replace("-", ""));
  });

  it("rejects bad client names and ungrantable scopes with 400 invalid_request", async () => {
    const ctx = makeTestContext();
    const badBodies: unknown[] = [
      { client_name: "", scopes: ["config:read"] },
      { client_name: "   ", scopes: ["config:read"] },
      { client_name: "x".repeat(65), scopes: ["config:read"] },
      { client_name: "bad\nname", scopes: ["config:read"] },
      { client_name: "ok", scopes: ["config:write"] },
      { client_name: "ok", scopes: ["debug:read"] },
      { client_name: "ok", scopes: ["config:read", "debug:read"] },
      { client_name: "ok", scopes: [] },
      { client_name: "ok" },
      { scopes: ["config:read"] },
      { client_name: "ok", scopes: ["config:read"], extra: 1 },
    ];
    let i = 0;
    for (const body of badBodies) {
      i += 1;
      const res = await handleDeviceRequest(ctx, codeRequest(body, `203.0.113.${20 + i}`));
      expect(res.status, JSON.stringify(body)).toBe(400);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.error).toBe("invalid_request");
    }
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM device_authorizations")).toMatchObject({ n: 0 });
  });

  it("refuses any lifetime hint from the requesting client (strict schema)", async () => {
    const ctx = makeTestContext();
    const bodies: unknown[] = [
      { client_name: "ok", scopes: ["config:read"], expires_in: 604_800 },
      { client_name: "ok", scopes: ["config:read"], expiresInSeconds: 86_400 },
      { client_name: "ok", scopes: ["config:read"], token_lifetime_seconds: 28_800 },
    ];
    let i = 0;
    for (const body of bodies) {
      i += 1;
      const res = await handleDeviceRequest(ctx, codeRequest(body, `203.0.113.${80 + i}`));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("invalid_request");
    }
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM device_authorizations")).toMatchObject({ n: 0 });
  });

  it("requires JSON content type and enforces the 4 KiB body limit", async () => {
    const ctx = makeTestContext();
    const form = new Request("https://hub.test/api/device/code", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "client_name=x",
    });
    expect((await handleDeviceRequest(ctx, form)).status).toBe(400);

    const big = codeRequest(
      { client_name: "x".repeat(5000), scopes: ["config:read"] },
      "203.0.113.30",
    );
    const bigRes = await handleDeviceRequest(ctx, big);
    expect(bigRes.status).toBe(413);
    await bigRes.text();
  });

  it("rate-limits code issuance at 10/min per IP with retry-after", async () => {
    const ctx = makeTestContext();
    for (let i = 0; i < 10; i += 1) {
      const res = await handleDeviceRequest(
        ctx,
        codeRequest({ client_name: `agent-${i}`, scopes: ["config:read"] }, "203.0.113.40"),
      );
      expect(res.status, `request ${i + 1}`).toBe(200);
      await res.text();
    }
    const over = await handleDeviceRequest(
      ctx,
      codeRequest({ client_name: "agent-11", scopes: ["config:read"] }, "203.0.113.40"),
    );
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await over.json()) as Record<string, unknown>).error).toBe("rate_limited");
    // A different IP is unaffected.
    const other = await handleDeviceRequest(
      ctx,
      codeRequest({ client_name: "agent-other", scopes: ["config:read"] }, "203.0.113.41"),
    );
    expect(other.status).toBe(200);
    await other.text();
  });

  it("caps live pending authorizations at 20 with 429 too_many_pending", async () => {
    const ctx = makeTestContext();
    const now = ctx.now();
    for (let i = 0; i < 20; i += 1) {
      ctx.sql.run(
        "INSERT INTO device_authorizations (id, device_code_hash, user_code_hash, client_name, scopes, status, interval_ms, created_at, expires_at) VALUES (?, ?, ?, 'x', '[\"config:read\"]', 'pending', 5000, ?, ?)",
        `seed-${i}`,
        `h-${i}`,
        `u-${i}`,
        now,
        now + 600_000,
      );
    }
    const res = await handleDeviceRequest(
      ctx,
      codeRequest({ client_name: "agent", scopes: ["config:read"] }, "203.0.113.50"),
    );
    expect(res.status).toBe(429);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("too_many_pending");
  });
});

describe("POST /api/device/token poll", () => {
  it("pending -> slow_down (interval grows) -> pending again after the interval", async () => {
    const ctx = makeTestContext();
    const { device_code } = await issueCode(ctx);

    const first = await handleDeviceRequest(ctx, tokenRequest(device_code));
    expect(first.status).toBe(400);
    expect(((await first.json()) as Record<string, unknown>).error).toBe("authorization_pending");

    const second = await handleDeviceRequest(ctx, tokenRequest(device_code));
    expect(second.status).toBe(400);
    expect(((await second.json()) as Record<string, unknown>).error).toBe("slow_down");
    const mid = ctx.sql.one<{ interval_ms: number }>(
      "SELECT interval_ms FROM device_authorizations",
    );
    expect(mid?.interval_ms).toBe(10_000);

    // Immediately again: still too soon for the grown interval.
    const third = await handleDeviceRequest(ctx, tokenRequest(device_code));
    expect(((await third.json()) as Record<string, unknown>).error).toBe("slow_down");
    expect(
      ctx.sql.one<{ interval_ms: number }>("SELECT interval_ms FROM device_authorizations"),
    ).toMatchObject({ interval_ms: 15_000 });

    ctx.clock.advance(15_000);
    const due = await handleDeviceRequest(ctx, tokenRequest(device_code));
    expect(((await due.json()) as Record<string, unknown>).error).toBe("authorization_pending");
  });

  it("unknown device code -> 400 invalid_grant (RFC 8628 body)", async () => {
    const ctx = makeTestContext();
    const res = await handleDeviceRequest(ctx, tokenRequest(`frd_${"x".repeat(43)}`));
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("invalid_grant");
    expect(typeof body.error_description).toBe("string");
  });

  it("approved -> token issued exactly once; replay gets invalid_grant; nothing raw stored", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const { device_code, user_code } = await issueCode(ctx);
    ctx.sql.run(
      "UPDATE device_authorizations SET status = 'approved', account_id = ?, decided_at = ?",
      accountId,
      ctx.now(),
    );

    const res = await handleDeviceRequest(ctx, tokenRequest(device_code));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.access_token).toMatch(/^frk_[A-Za-z0-9_-]{43}$/);
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(604_800);
    expect(body.scope).toBe("config:read config:write");

    const keys = ctx.sql.all<{
      name: string;
      prefix: string;
      scopes: string;
      expires_at: number;
      account_id: string;
    }>("SELECT name, prefix, scopes, expires_at, account_id FROM api_keys");
    expect(keys).toHaveLength(1);
    expect(keys[0]?.name).toBe("device: test-agent");
    expect(keys[0]?.account_id).toBe(accountId);
    expect(parseScopes(keys[0]?.scopes ?? "[]")).toEqual(["config:read", "config:write"]);
    expect(keys[0]?.expires_at).toBe(ctx.now() + 604_800 * 1000);
    // Device row consumed in the same exchange.
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM device_authorizations")).toMatchObject({ n: 0 });

    const token = body.access_token as string;
    const prefix = keys[0]?.prefix as string;
    const auditRows = ctx.sql.all<{
      actor: string;
      action: string;
      target: string | null;
      detail: string | null;
    }>("SELECT actor, action, target, detail FROM audit_log WHERE action = 'device.token_issued'");
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.actor).toBe(`token:${prefix}`);
    expect(auditRows[0]?.detail).toContain(prefix);
    const detail = JSON.parse(String(auditRows[0]?.detail)) as Record<string, unknown>;
    expect(detail.expiresAt).toBe(keys[0]?.expires_at);
    const dump = dumpSecrets(ctx);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(device_code);
    expect(dump).not.toContain(user_code);
    expect(dump).not.toContain(user_code.replace("-", ""));

    // Replay: the same device_code can never mint a second token.
    const replay = await handleDeviceRequest(ctx, tokenRequest(device_code));
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as Record<string, unknown>).error).toBe("invalid_grant");
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM api_keys")).toMatchObject({ n: 1 });
  });

  it("denied -> access_denied and the row is deleted; approved-but-expired -> expired_token", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const denied = await issueCode(ctx, ["config:read"], "203.0.113.60");
    ctx.sql.run("UPDATE device_authorizations SET status = 'denied', decided_at = ?", ctx.now());
    const deniedRes = await handleDeviceRequest(
      ctx,
      tokenRequest(denied.device_code, "203.0.113.60"),
    );
    expect(deniedRes.status).toBe(400);
    expect(((await deniedRes.json()) as Record<string, unknown>).error).toBe("access_denied");
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM device_authorizations")).toMatchObject({ n: 0 });
    const again = await handleDeviceRequest(ctx, tokenRequest(denied.device_code, "203.0.113.60"));
    expect(((await again.json()) as Record<string, unknown>).error).toBe("invalid_grant");

    const late = await issueCode(ctx, ["config:read"], "203.0.113.61");
    ctx.sql.run("UPDATE device_authorizations SET status = 'approved', account_id = ?", accountId);
    ctx.clock.advance(601_000);
    const expiredRes = await handleDeviceRequest(
      ctx,
      tokenRequest(late.device_code, "203.0.113.61"),
    );
    expect(expiredRes.status).toBe(400);
    expect(((await expiredRes.json()) as Record<string, unknown>).error).toBe("expired_token");
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM device_authorizations")).toMatchObject({ n: 0 });
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM api_keys")).toMatchObject({ n: 0 });
  });

  it("uses the approved row lifetime for every allowed value (expires_in, expires_at, audit agree)", async () => {
    for (const lifetime of [3_600, 28_800, 86_400, 604_800, 2_592_000]) {
      const ctx = makeTestContext();
      const accountId = seedAccount(ctx);
      const { device_code } = await issueCode(
        ctx,
        ["config:read"],
        `203.0.113.${100 + (lifetime % 50)}`,
      );
      ctx.sql.run(
        "UPDATE device_authorizations SET status = 'approved', account_id = ?, decided_at = ?, token_lifetime_seconds = ?",
        accountId,
        ctx.now(),
        lifetime,
      );
      const res = await handleDeviceRequest(ctx, tokenRequest(device_code, "203.0.113.10"));
      expect(res.status, `lifetime ${lifetime}`).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.expires_in, `lifetime ${lifetime}`).toBe(lifetime);
      const key = ctx.sql.one<{ expires_at: number }>(
        "SELECT expires_at FROM api_keys WHERE account_id = ?",
        accountId,
      );
      expect(key?.expires_at, `stored expires_at ${lifetime}`).toBe(ctx.now() + lifetime * 1000);
      const audit = ctx.sql.one<{ detail: string }>(
        "SELECT detail FROM audit_log WHERE action = 'device.token_issued'",
      );
      const detail = JSON.parse(String(audit?.detail)) as Record<string, unknown>;
      expect(detail.expiresAt, `audit expiry ${lifetime}`).toBe(key?.expires_at);
      expect(detail.expiresInSeconds, `audit lifetime ${lifetime}`).toBe(lifetime);
    }
  });

  it("NULL or tampered row lifetimes fall back to 7 days, never longer", async () => {
    const tampered: Array<number | string | null> = [
      null,
      7_776_000,
      0,
      -3_600,
      3_601,
      3_600.5,
      "not-a-number",
    ];
    for (const raw of tampered) {
      const ctx = makeTestContext();
      const accountId = seedAccount(ctx);
      const { device_code } = await issueCode(
        ctx,
        ["config:read"],
        `203.0.113.${150 + tampered.indexOf(raw)}`,
      );
      ctx.sql.run(
        "UPDATE device_authorizations SET status = 'approved', account_id = ?, decided_at = ?, token_lifetime_seconds = ?",
        accountId,
        ctx.now(),
        raw,
      );
      const res = await handleDeviceRequest(ctx, tokenRequest(device_code, "203.0.113.10"));
      expect(res.status, `raw ${String(raw)}`).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.expires_in, `fallback ${String(raw)}`).toBe(604_800);
      const key = ctx.sql.one<{ expires_at: number }>(
        "SELECT expires_at FROM api_keys WHERE account_id = ?",
        accountId,
      );
      expect(key?.expires_at, `fallback expires_at ${String(raw)}`).toBe(
        ctx.now() + 604_800 * 1000,
      );
    }
  });

  it("a 1h device token stops working exactly at expires_at", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const { device_code } = await issueCode(ctx, ["config:read"], "203.0.113.190");
    ctx.sql.run(
      "UPDATE device_authorizations SET status = 'approved', account_id = ?, decided_at = ?, token_lifetime_seconds = 3600",
      accountId,
      ctx.now(),
    );
    const issuedAt = ctx.now();
    const res = await handleDeviceRequest(ctx, tokenRequest(device_code, "203.0.113.10"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.expires_in).toBe(3_600);
    const key = ctx.sql.one<{ expires_at: number }>(
      "SELECT expires_at FROM api_keys WHERE account_id = ?",
      accountId,
    );
    expect(key?.expires_at).toBe(issuedAt + 3_600_000);

    const { handleV1Request } = await import("./v1");
    const callWhoami = (nowMs: number) => {
      ctx.clock.set(nowMs);
      return handleV1Request(
        ctx,
        new Request("https://hub.test/api/v1/whoami", {
          headers: { authorization: `Bearer ${String(body.access_token)}` },
        }),
      );
    };
    expect((await callWhoami(issuedAt + 3_599_999)).status).toBe(200);
    expect((await callWhoami(issuedAt + 3_600_000)).status).toBe(401);
  });

  it("re-reads the row in the issuing transaction and never issues a stale lifetime", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const { device_code } = await issueCode(ctx, ["config:read"], "203.0.113.191");
    // Peek sees 30d, then the row is changed to 1h before the transaction body runs.
    ctx.sql.run(
      "UPDATE device_authorizations SET status = 'approved', account_id = ?, decided_at = ?, token_lifetime_seconds = ?",
      accountId,
      ctx.now(),
      2_592_000,
    );
    const baseSql = ctx.sql;
    let mutated = false;
    ctx.sql = {
      ...baseSql,
      transaction<T>(fn: () => T): T {
        if (!mutated) {
          mutated = true;
          baseSql.run("UPDATE device_authorizations SET token_lifetime_seconds = 3600");
        }
        return baseSql.transaction(fn);
      },
    };
    const res = await handleDeviceRequest(ctx, tokenRequest(device_code, "203.0.113.10"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.expires_in).toBe(3_600);
    const key = ctx.sql.one<{ expires_at: number }>(
      "SELECT expires_at FROM api_keys WHERE account_id = ?",
      accountId,
    );
    expect(key?.expires_at).toBe(ctx.now() + 3_600_000);
  });

  it("rate-limits token polls at 60/min per IP", async () => {
    const ctx = makeTestContext();
    for (let i = 0; i < 60; i += 1) {
      const res = await handleDeviceRequest(
        ctx,
        tokenRequest(`frd_${"y".repeat(43)}`, "203.0.113.70"),
      );
      expect(res.status, `poll ${i + 1}`).toBe(400);
      await res.text();
    }
    const over = await handleDeviceRequest(
      ctx,
      tokenRequest(`frd_${"y".repeat(43)}`, "203.0.113.70"),
    );
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    await over.text();
  });
});
