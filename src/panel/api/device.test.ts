import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../../test/helpers";
import {
  auditRows,
  expectAuditAndLogsClean,
  makeAuthDeps,
  makeClient,
  makeStubServices,
  readBody,
  runSetupFlow,
  totpFor,
  wrongTotpFor,
  type AuthClient,
} from "../../../test/auth-panel";
import { createDeviceAuthorization, formatUserCode } from "../../auth/device";
import { createApiKey } from "../../auth/apikeys";
import type { PanelDeps } from "../services";

// Panel device approval (spec §3 + §5): session + CSRF + fresh TOTP are
// all required; lookup/approve/deny share a 10/min per-account bucket;
// user codes never appear in audit rows or logs.

interface Setup {
  ctx: TestContext;
  client: AuthClient;
  cookie: string;
  secret: string;
  accountId: string;
}

async function setupPanel(): Promise<Setup> {
  const ctx = makeTestContext();
  const deps: PanelDeps = makeAuthDeps(ctx, makeStubServices(ctx));
  const client = makeClient(ctx, deps);
  const { secret, sessionCookie, accountId } = await runSetupFlow(client, ctx);
  return { ctx, client, cookie: sessionCookie, secret, accountId };
}

async function issueDevice(
  ctx: TestContext,
  overrides: { clientName?: string; scopes?: string[]; ip?: string | null } = {},
): Promise<{ userCode: string; deviceCode: string; id: string }> {
  const created = await createDeviceAuthorization(ctx.sql, {
    pepper: ctx.secrets.pepper,
    nowMs: ctx.now(),
    uuid: () => ctx.uuid(),
    randomBytes: (n) => ctx.randomBytes(n),
    clientName: overrides.clientName ?? "test-agent",
    scopes: overrides.scopes ?? ["config:read", "config:write"],
    clientIp: overrides.ip === undefined ? "203.0.113.77" : overrides.ip,
  });
  expect(created.kind).toBe("created");
  if (created.kind !== "created") throw new Error("device creation failed");
  return {
    userCode: formatUserCode(created.userCode),
    deviceCode: created.deviceCode,
    id: created.row.id,
  };
}

function rowById(ctx: TestContext, id: string) {
  return ctx.sql.one<{
    status: string;
    account_id: string | null;
    decided_at: number | null;
    token_lifetime_seconds: number | null;
  }>(
    "SELECT status, account_id, decided_at, token_lifetime_seconds FROM device_authorizations WHERE id = ?",
    id,
  );
}

describe("panel device approval: auth gates", () => {
  it("anonymous lookup/approve/deny are all 401 (never reachable without a session)", async () => {
    const { ctx, client } = await setupPanel();
    const { userCode } = await issueDevice(ctx);
    for (const path of [
      "/panel/api/device/lookup",
      "/panel/api/device/approve",
      "/panel/api/device/deny",
    ]) {
      const res = await client.post(path, { userCode, totpCode: "123456" });
      expect(res.status, path).toBe(401);
      await readBody(res, `device-anon:${path}`);
    }
    expect(
      rowById(ctx, ctx.sql.one<{ id: string }>("SELECT id FROM device_authorizations")!.id)?.status,
    ).toBe("pending");
  });

  it("a Bearer debug API key gets 401 on device endpoints (panel API is session-only)", async () => {
    const { ctx, client } = await setupPanel();
    const { userCode } = await issueDevice(ctx);
    const created = await createApiKey(ctx.sql, {
      accountId: ctx.sql.one<{ id: string }>("SELECT id FROM accounts LIMIT 1")!.id,
      name: "debug-pull",
      expiresInSeconds: 2_592_000,
      nowMs: ctx.now(),
      pepper: ctx.secrets.pepper,
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    const res = await client.post(
      "/panel/api/device/lookup",
      { userCode },
      { headers: { authorization: `Bearer ${created.key}` } },
    );
    expect(res.status).toBe(401);
    await readBody(res, "device-apikey-lookup");
  });

  it("session without the CSRF header is 403 csrf_failed and nothing changes", async () => {
    const { ctx, client, cookie } = await setupPanel();
    const { userCode, id } = await issueDevice(ctx);
    const res = await client.post(
      "/panel/api/device/approve",
      { userCode, totpCode: "123456" },
      { cookie, csrf: false },
    );
    expect(res.status).toBe(403);
    const body = (await readBody<any>(res, "device-csrf")).json;
    expect(body.error.code).toBe("csrf_failed");
    expect(rowById(ctx, id)?.status).toBe("pending");
  });
});

describe("panel device approval: lookup", () => {
  it("returns client info for a pending code in any typed format, leaking no hashes/codes", async () => {
    const { ctx, client, cookie } = await setupPanel();
    const { userCode, deviceCode } = await issueDevice(ctx);
    const variants = [
      userCode,
      userCode.toLowerCase(),
      userCode.replace("-", ""),
      ` ${userCode.replace("-", " ")} `,
    ];
    for (const variant of variants) {
      const res = await client.post("/panel/api/device/lookup", { userCode: variant }, { cookie });
      expect(res.status, variant).toBe(200);
      const body = (await readBody<any>(res, "device-lookup")).json;
      expect(body.clientName).toBe("test-agent");
      expect(body.scopes).toEqual(["config:read", "config:write"]);
      expect(body.clientIp).toBe("203.0.113.77");
      expect(typeof body.createdAt).toBe("number");
      expect(body.expiresAt - body.createdAt).toBe(600_000);
      expect(Object.keys(body).sort()).toEqual([
        "clientIp",
        "clientName",
        "createdAt",
        "expiresAt",
        "scopes",
      ]);
      const text = JSON.stringify(body);
      expect(text).not.toContain(deviceCode);
      expect(text).not.toContain(userCode);
      expect(text).not.toContain(userCode.replace("-", ""));
    }
  });

  it("400 invalid_user_code for malformed codes; 404 not_found for unknown/expired/settled codes", async () => {
    const { ctx, client, cookie } = await setupPanel();
    const { userCode, id } = await issueDevice(ctx);

    const malformed = await client.post(
      "/panel/api/device/lookup",
      { userCode: "ABCD-EFGH" },
      { cookie },
    );
    expect(malformed.status).toBe(400);
    expect((await readBody<any>(malformed, "device-lookup-bad")).json.error.code).toBe(
      "invalid_user_code",
    );

    const unknown = await client.post(
      "/panel/api/device/lookup",
      { userCode: "BCDF-GHJK" },
      { cookie },
    );
    expect(unknown.status).toBe(404);
    expect((await readBody<any>(unknown, "device-lookup-unknown")).json.error.code).toBe(
      "not_found",
    );

    // Expired pending row is invisible (and swept).
    ctx.clock.advance(601_000);
    const expired = await client.post("/panel/api/device/lookup", { userCode }, { cookie });
    expect(expired.status).toBe(404);
    await readBody(expired, "device-lookup-expired");
    expect(rowById(ctx, id)).toBeUndefined();
  });
});

describe("panel device approval: approve/deny", () => {
  it("wrong TOTP -> 401 invalid_totp, row stays pending, failure audited without codes", async () => {
    const { ctx, client, cookie, secret } = await setupPanel();
    const { userCode, id } = await issueDevice(ctx);
    const wrong = await wrongTotpFor(secret, ctx.now());
    const res = await client.post(
      "/panel/api/device/approve",
      { userCode, totpCode: wrong },
      { cookie },
    );
    expect(res.status).toBe(401);
    expect((await readBody<any>(res, "device-approve-wrong")).json.error.code).toBe("invalid_totp");
    expect(rowById(ctx, id)?.status).toBe("pending");
    const failures = auditRows(ctx).filter((r) => r.action === "device.approve_failure");
    expect(failures).toHaveLength(1);
    // NB: the 6-digit wrong code itself is not substring-checked — such
    // strings false-positive inside uuids/timestamps (see test harness).
    expectAuditAndLogsClean(ctx, [userCode, userCode.replace("-", "")]);
  });

  it("correct TOTP approves (account + decided_at set, audited); replayed TOTP is then rejected", async () => {
    const { ctx, client, cookie, secret, accountId } = await setupPanel();
    const first = await issueDevice(ctx, { clientName: "agent-one" });
    // Fresh window: setup/finish already consumed the code at epoch time.
    ctx.clock.advance(30_000);
    const code = await totpFor(secret, ctx.now());
    const res = await client.post(
      "/panel/api/device/approve",
      { userCode: first.userCode, totpCode: code },
      { cookie },
    );
    expect(res.status).toBe(200);
    expect((await readBody<any>(res, "device-approve-ok")).json).toEqual({ ok: true });
    const approved = rowById(ctx, first.id);
    expect(approved?.status).toBe("approved");
    expect(approved?.account_id).toBe(accountId);
    expect(approved?.decided_at).toBe(ctx.now());
    expect(approved?.token_lifetime_seconds).toBe(604_800);

    const audits = auditRows(ctx).filter((r) => r.action === "device.approve");
    expect(audits).toHaveLength(1);
    const detail = JSON.parse(String(audits[0]?.detail)) as Record<string, unknown>;
    expect(detail.clientName).toBe("agent-one");
    expect(detail.scopes).toEqual(["config:read", "config:write"]);
    expect(detail.tokenLifetimeSeconds).toBe(604_800);
    expect(typeof detail.ip).toBe("string");
    // (The 6-digit TOTP code is not substring-checked: it false-positives
    // inside uuids/timestamps — see test/auth-panel readBody note.)
    expectAuditAndLogsClean(ctx, [
      first.userCode,
      first.userCode.replace("-", ""),
      first.deviceCode,
    ]);

    // Lookup after approval -> 404 (no longer pending).
    const lookup = await client.post(
      "/panel/api/device/lookup",
      { userCode: first.userCode },
      { cookie },
    );
    expect(lookup.status).toBe(404);
    await readBody(lookup, "device-lookup-approved");

    // The same TOTP code can never approve a second device (replay).
    const second = await issueDevice(ctx, { clientName: "agent-two" });
    const replay = await client.post(
      "/panel/api/device/approve",
      { userCode: second.userCode, totpCode: code },
      { cookie },
    );
    expect(replay.status).toBe(401);
    expect((await readBody<any>(replay, "device-approve-replay")).json.error.code).toBe(
      "invalid_totp",
    );
    expect(rowById(ctx, second.id)?.status).toBe("pending");
  });

  it("stores every allowed device lifetime and audits it; rejects 90d and other invalid values before consuming TOTP", async () => {
    for (const lifetime of [3_600, 28_800, 86_400, 604_800, 2_592_000]) {
      const { ctx, client, cookie, secret, accountId } = await setupPanel();
      const issued = await issueDevice(ctx, { clientName: `agent-${lifetime}` });
      ctx.clock.advance(30_000);
      const res = await client.post(
        "/panel/api/device/approve",
        {
          userCode: issued.userCode,
          totpCode: await totpFor(secret, ctx.now()),
          expiresInSeconds: lifetime,
        },
        { cookie },
      );
      expect(res.status, `lifetime ${lifetime}`).toBe(200);
      await readBody(res, `device-approve-lifetime-${lifetime}`);
      const approved = rowById(ctx, issued.id);
      expect(approved?.status).toBe("approved");
      expect(approved?.account_id).toBe(accountId);
      expect(approved?.token_lifetime_seconds).toBe(lifetime);
      const audits = auditRows(ctx).filter((r) => r.action === "device.approve");
      const detail = JSON.parse(String(audits[0]?.detail)) as Record<string, unknown>;
      expect(detail.tokenLifetimeSeconds).toBe(lifetime);
    }

    const { ctx, client, cookie, secret } = await setupPanel();
    const issued = await issueDevice(ctx, { clientName: "agent-invalid" });
    ctx.clock.advance(30_000);
    const code = await totpFor(secret, ctx.now());
    const invalidPayloads: unknown[] = [
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: 7_776_000 },
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: 0 },
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: -3_600 },
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: 3_601 },
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: 3_600.5 },
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: "3600" },
      { userCode: issued.userCode, totpCode: code, expiresInDays: 7 },
    ];
    for (const payload of invalidPayloads) {
      const res = await client.post("/panel/api/device/approve", payload, { cookie });
      expect(res.status, JSON.stringify(payload)).toBe(400);
      const body = (await readBody<any>(res, "device-approve-invalid-lifetime")).json;
      expect(body.error.code).toBe("validation_failed");
      expect(rowById(ctx, issued.id)?.status).toBe("pending");
      expect(rowById(ctx, issued.id)?.token_lifetime_seconds).toBeNull();
    }
    // Invalid lifetimes are rejected before TOTP verification, so the same
    // fresh code still approves the request afterwards.
    const ok = await client.post(
      "/panel/api/device/approve",
      { userCode: issued.userCode, totpCode: code, expiresInSeconds: 3_600 },
      { cookie },
    );
    expect(ok.status).toBe(200);
    await readBody(ok, "device-approve-after-invalid");
    expect(rowById(ctx, issued.id)?.token_lifetime_seconds).toBe(3_600);
  });

  it("deny settles the row without TOTP; later lookup/approve are 404", async () => {
    const { ctx, client, cookie } = await setupPanel();
    const { userCode, id } = await issueDevice(ctx, { clientName: "agent-deny" });
    const res = await client.post("/panel/api/device/deny", { userCode }, { cookie });
    expect(res.status).toBe(200);
    expect((await readBody<any>(res, "device-deny-ok")).json).toEqual({ ok: true });
    const denied = rowById(ctx, id);
    expect(denied?.status).toBe("denied");
    expect(denied?.decided_at).toBe(ctx.now());
    expect(denied?.account_id).toBeNull();
    const audits = auditRows(ctx).filter((r) => r.action === "device.deny");
    expect(audits).toHaveLength(1);
    expect(String(audits[0]?.detail)).toContain("agent-deny");
    expectAuditAndLogsClean(ctx, [userCode, userCode.replace("-", "")]);

    const lookup = await client.post("/panel/api/device/lookup", { userCode }, { cookie });
    expect(lookup.status).toBe(404);
    await readBody(lookup, "device-lookup-denied");
    const approve = await client.post(
      "/panel/api/device/approve",
      { userCode, totpCode: "000000" },
      { cookie },
    );
    expect(approve.status).toBe(404);
    await readBody(approve, "device-approve-denied");
  });

  it("lookup/approve/deny share a 10/min per-account rate limit", async () => {
    const { ctx, client, cookie } = await setupPanel();
    const { userCode } = await issueDevice(ctx);
    for (let i = 0; i < 10; i += 1) {
      const res = await client.post("/panel/api/device/lookup", { userCode }, { cookie });
      expect(res.status, `lookup ${i + 1}`).toBe(200);
      await readBody(res, "device-ratelimit");
    }
    const over = await client.post("/panel/api/device/lookup", { userCode }, { cookie });
    expect(over.status).toBe(429);
    await readBody(over, "device-ratelimit-429");
    const deny = await client.post("/panel/api/device/deny", { userCode }, { cookie });
    expect(deny.status).toBe(429);
    await readBody(deny, "device-ratelimit-deny");
  });
});
