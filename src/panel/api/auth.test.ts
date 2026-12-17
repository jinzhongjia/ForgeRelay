import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../../test/helpers";
import { lockDurationMs } from "../../auth/setup";
import { hashPassword, parsePasswordHash } from "../../auth/password";
import { setCookieValues } from "./http";
import {
  TEST_NEW_PASSWORD,
  TEST_PASSWORD,
  TEST_SETUP_TOKEN,
  auditRows,
  cookieHeaderFor,
  expectAuditAndLogsClean,
  expectDbStoresOnlyHashes,
  expectNoSecrets,
  loginWithTotp,
  makeAuthDeps,
  makeClient,
  makeStubServices,
  readBody,
  registerSecret,
  registeredSecrets,
  responseRegistry,
  runSetupFlow,
  totpFor,
  wrongTotpFor,
  type AuthClient,
} from "../../../test/auth-panel";

// Own-auth integration suite (docs/auth-plan.md §4/§5): setup, login+MFA,
// recovery codes, lockout, rate limits, sessions, password change, TOTP
// reset, API keys, cookies, CSRF, break-glass — all through the real
// panel router with makeTestContext (compute TOTP codes in-test), plus
// the suite-wide secret-leak grep in the final test.

const USERNAME = "jinzhongjia";
const GENERIC = {
  error: {
    code: "invalid_credentials",
    message: "Invalid username, password, or verification code",
  },
};

function setupClient(ctx: TestContext, overrides: { setupToken?: string } = {}) {
  const services = makeStubServices(ctx);
  const deps = makeAuthDeps(ctx, services, overrides);
  const client = makeClient(ctx, deps);
  return { services, deps, client };
}

async function loginOnly(
  client: AuthClient,
  _ctx: TestContext,
  password: string = TEST_PASSWORD,
  options: Parameters<AuthClient["post"]>[2] = {},
): Promise<Response> {
  return client.post("/panel/api/auth/login", { username: USERNAME, password }, options);
}

/** POST totp/reset/start; on 200 register the one-time pending secret for the leak grep. */
async function startTotpReset(
  client: AuthClient,
  cookie: string,
  body: unknown,
  label: string,
  allowedSecrets: string[] = [],
): Promise<{ status: number; json: any; secret: string }> {
  const res = await client.post("/panel/api/account/totp/reset/start", body, { cookie });
  const { json } = await readBody<any>(res, label, allowedSecrets);
  let secret = "";
  if (res.status === 200) {
    secret = json.secret as string;
    registerSecret(secret);
    const entry = responseRegistry[responseRegistry.length - 1];
    entry?.allowed.add(secret);
    entry?.allowed.add(json.otpauthUrl as string);
  }
  return { status: res.status, json, secret };
}

async function confirmTotpReset(
  client: AuthClient,
  cookie: string,
  code: string,
  label: string,
): Promise<{ status: number; json: any }> {
  const res = await client.post("/panel/api/account/totp/reset/confirm", { code }, { cookie });
  const { json } = await readBody<any>(res, label);
  return { status: res.status, json };
}

describe("auth: first-time setup", () => {
  it("me reports setupRequired before setup; wrong token and weak password are rejected", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);

    const me = await client.get("/panel/api/auth/me");
    expect(me.status).toBe(401);
    expect((await readBody(me, "setup/me-anon")).json).toEqual({
      username: null,
      setupRequired: true,
      i18n: {
        panelPreference: "system",
        resolvedPanelLocale: "en",
        githubLocale: "en",
        availableLocales: ["en", "zh-CN"],
      },
    });

    const wrongToken = "wrong-setup-token-9876543210";
    registerSecret(wrongToken);
    const badToken = await client.post("/panel/api/auth/setup/start", {
      setupToken: wrongToken,
      password: TEST_PASSWORD,
    });
    expect(badToken.status).toBe(401);
    expect((await readBody(badToken, "setup/start-bad-token")).json).toEqual(GENERIC);
    expect(ctx.sql.one("SELECT id FROM accounts")).toBeUndefined();

    const weak = await client.post("/panel/api/auth/setup/start", {
      setupToken: TEST_SETUP_TOKEN,
      password: "password123456",
    });
    expect(weak.status).toBe(400);
    const weakBody = (await readBody(weak, "setup/start-weak")).json;
    expect(weakBody.error.code).toBe("validation_failed");
    expect(JSON.stringify(weakBody)).not.toContain("password123456");
    expect(ctx.sql.one("SELECT id FROM pending_setup")).toBeUndefined();

    const shorty = await client.post("/panel/api/auth/setup/start", {
      setupToken: TEST_SETUP_TOKEN,
      password: "abc123",
    });
    expect(shorty.status).toBe(400);
    await readBody(shorty, "setup/start-short");
  });

  it("start returns the TOTP secret once; finish with a wrong code fails, right code creates the account and returns 10 recovery codes once", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);

    const startRes = await client.post("/panel/api/auth/setup/start", {
      setupToken: TEST_SETUP_TOKEN,
      password: TEST_PASSWORD,
    });
    const start = await readBody<any>(startRes, "setup/start-ok");
    expect(startRes.status).toBe(200);
    const secret = start.json.secret as string;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(start.json.otpauthUrl).toContain(`secret=${secret}`);
    expect(start.json.username).toBe(USERNAME);
    registerSecret(secret);
    const startEntry = responseRegistry[responseRegistry.length - 1];
    startEntry?.allowed.add(secret);
    startEntry?.allowed.add(start.json.otpauthUrl as string);

    const pending = ctx.sql.one<{ totp_secret_ciphertext: string; password_hash: string }>(
      "SELECT * FROM pending_setup",
    );
    expect(pending).toBeDefined();
    expect(pending?.totp_secret_ciphertext).not.toContain(secret);
    expect(pending?.password_hash).toMatch(/^pbkdf2-sha256\$1000\$/);

    const wrong = await wrongTotpFor(secret, ctx.now());
    const badFinish = await client.post("/panel/api/auth/setup/finish", { code: wrong });
    expect(badFinish.status).toBe(401);
    expect((await readBody(badFinish, "setup/finish-wrong")).json).toEqual(GENERIC);
    expect(ctx.sql.one("SELECT id FROM accounts")).toBeUndefined();

    const code = await totpFor(secret, ctx.now());
    const finishRes = await client.post("/panel/api/auth/setup/finish", { code });
    const finish = await readBody<any>(finishRes, "setup/finish-ok", [
      code,
      ...((finishRes as unknown as { _codes?: string[] })._codes ?? []),
    ]);
    expect(finishRes.status).toBe(200);
    const codes = finish.json.recoveryCodes as string[];
    registerSecret(code);
    for (const c of codes) registerSecret(c);
    // Re-register this body as allowed for exactly its own codes.
    const entry = responseRegistry[responseRegistry.length - 1];
    for (const c of codes) entry?.allowed.add(c);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);

    const cookies = setCookieValues(finishRes);
    expect(cookies.some((c) => c.startsWith("__Host-forge_session="))).toBe(true);
    const sessionCookie = cookieHeaderFor(finishRes, ctx.publicUrl, "session");
    registerSecret(sessionCookie?.split("=")[1] ?? "");

    const account = ctx.sql.one<{ password_hash: string; username: string }>(
      "SELECT username, password_hash FROM accounts",
    );
    expect(account?.username).toBe(USERNAME);
    expect(account?.password_hash).toMatch(/^pbkdf2-sha256\$1000\$/);
    expect(ctx.sql.one("SELECT id FROM pending_setup")).toBeUndefined();
    const recoveryRows = ctx.sql.all<{ code_hash: string }>("SELECT code_hash FROM recovery_codes");
    expect(recoveryRows).toHaveLength(10);
    for (const row of recoveryRows) {
      expect(codes).not.toContain(row.code_hash);
    }
    expectDbStoresOnlyHashes(ctx, [TEST_PASSWORD, secret, TEST_SETUP_TOKEN, ...codes]);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, TEST_SETUP_TOKEN, ...codes]);

    const me = await client.get("/panel/api/auth/me", { cookie: sessionCookie as string });
    expect(me.status).toBe(200);
    expect((await readBody(me, "setup/me-authed")).json).toMatchObject({
      username: USERNAME,
      setupRequired: false,
    });
    expect(auditRows(ctx).some((r) => r.action === "auth.setup" && r.actor === USERNAME)).toBe(
      true,
    );
  });

  it("setup endpoints return 404 forever after the account exists, even with the correct token", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);

    const start = await client.post("/panel/api/auth/setup/start", {
      setupToken: TEST_SETUP_TOKEN,
      password: TEST_PASSWORD,
    });
    expect(start.status).toBe(404);
    await readBody(start, "setup/start-after");

    const code = await totpFor(secret, ctx.now());
    const finish = await client.post("/panel/api/auth/setup/finish", { code });
    expect(finish.status).toBe(404);
    await readBody(finish, "setup/finish-after");
    expect(ctx.sql.all("SELECT id FROM accounts")).toHaveLength(1);
  });
});

describe("auth: login + MFA", () => {
  it("wrong password and unknown username get the identical generic 401", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    await runSetupFlow(client, ctx);

    const wrongPw = await loginOnly(client, ctx, "not-the-password-42");
    expect(wrongPw.status).toBe(401);
    const wrongBody = (await readBody(wrongPw, "login/wrong-pw")).json;
    expect(wrongBody).toEqual(GENERIC);

    const unknown = await client.post("/panel/api/auth/login", {
      username: "nosuchuser",
      password: "not-the-password-42",
    });
    expect(unknown.status).toBe(401);
    expect((await readBody(unknown, "login/unknown")).json).toEqual(wrongBody);
  });

  it("password success sets only the MFA cookie; MFA success sets a session, clears MFA, and rejects replay", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);

    const loginRes = await loginOnly(client, ctx);
    expect(loginRes.status).toBe(200);
    expect((await readBody(loginRes, "login/ok")).json).toEqual({
      ok: true,
      mfaRequired: true,
      username: USERNAME,
    });
    const cookies = setCookieValues(loginRes);
    expect(cookies.some((c) => c.startsWith("__Host-forge_mfa="))).toBe(true);
    expect(cookieHeaderFor(loginRes, ctx.publicUrl, "session")).toBeNull();
    const mfaCookie = cookieHeaderFor(loginRes, ctx.publicUrl, "mfa") as string;
    registerSecret(mfaCookie.split("=")[1] ?? "");

    const noCookie = await client.post("/panel/api/auth/mfa", { code: "123456" });
    expect(noCookie.status).toBe(401);
    await readBody(noCookie, "mfa/no-cookie");

    const wrong = await wrongTotpFor(secret, ctx.now());
    const badMfa = await client.post("/panel/api/auth/mfa", { code: wrong }, { cookie: mfaCookie });
    expect(badMfa.status).toBe(401);
    expect((await readBody(badMfa, "mfa/wrong")).json).toEqual(GENERIC);

    const code = await totpFor(secret, ctx.now());
    const okRes = await client.post("/panel/api/auth/mfa", { code }, { cookie: mfaCookie });
    expect(okRes.status).toBe(200);
    await readBody(okRes, "mfa/ok");
    const setCookies = setCookieValues(okRes);
    expect(setCookies.some((c) => c.startsWith("__Host-forge_session="))).toBe(true);
    expect(
      setCookies.some((c) => c.startsWith("__Host-forge_mfa=") && c.includes("Max-Age=0")),
    ).toBe(true);
    const sessionCookie = cookieHeaderFor(okRes, ctx.publicUrl, "session") as string;
    registerSecret(sessionCookie.split("=")[1] ?? "");

    // Replay: a fresh challenge at the same instant cannot reuse the code.
    const login2 = await loginOnly(client, ctx);
    expect(login2.status).toBe(200);
    await readBody(login2, "login/second");
    const mfaCookie2 = cookieHeaderFor(login2, ctx.publicUrl, "mfa") as string;
    const replay = await client.post("/panel/api/auth/mfa", { code }, { cookie: mfaCookie2 });
    expect(replay.status).toBe(401);
    expect((await readBody(replay, "mfa/replay")).json).toEqual(GENERIC);

    const me = await client.get("/panel/api/auth/me", { cookie: sessionCookie });
    expect(me.status).toBe(200);
    await readBody(me, "login/me");
    expect(
      auditRows(ctx).some((r) => r.action === "auth.login.success" && r.actor === USERNAME),
    ).toBe(true);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, TEST_SETUP_TOKEN]);
  });

  it("a successful login upgrades a low-iteration stored hash to the target count", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    await runSetupFlow(client, ctx);
    const downgraded = await hashPassword(TEST_PASSWORD, ctx.secrets.pepper, {
      iterations: 500,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    ctx.sql.run("UPDATE accounts SET password_hash = ?", downgraded);
    expect(parsePasswordHash(downgraded)?.iterations).toBe(500);

    const login = await loginOnly(client, ctx);
    expect(login.status).toBe(200);
    await readBody(login, "login/upgrade");
    const stored = ctx.sql.one<{ password_hash: string }>("SELECT password_hash FROM accounts");
    expect(parsePasswordHash(stored?.password_hash ?? "")?.iterations).toBe(1000);
  });

  it("recovery codes are single-use at the MFA step", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { recoveryCodes } = await runSetupFlow(client, ctx);
    const recovery = recoveryCodes[0] as string;

    const login1 = await loginOnly(client, ctx);
    expect(login1.status).toBe(200);
    await readBody(login1, "recovery/login1");
    const mfa1 = cookieHeaderFor(login1, ctx.publicUrl, "mfa") as string;
    const use1 = await client.post(
      "/panel/api/auth/mfa",
      { recoveryCode: recovery },
      { cookie: mfa1 },
    );
    expect(use1.status).toBe(200);
    await readBody(use1, "recovery/use1");
    const usedRow = ctx.sql.one<{ used_at: number | null }>(
      "SELECT used_at FROM recovery_codes WHERE used_at IS NOT NULL",
    );
    expect(usedRow?.used_at).toBe(ctx.now());

    const login2 = await loginOnly(client, ctx);
    expect(login2.status).toBe(200);
    await readBody(login2, "recovery/login2");
    const mfa2 = cookieHeaderFor(login2, ctx.publicUrl, "mfa") as string;
    const use2 = await client.post(
      "/panel/api/auth/mfa",
      { recoveryCode: recovery },
      { cookie: mfa2 },
    );
    expect(use2.status).toBe(401);
    expect((await readBody(use2, "recovery/use2-rejected")).json).toEqual(GENERIC);
    expect(auditRows(ctx).some((r) => r.action === "auth.recovery.use")).toBe(true);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, recovery]);
  });
});

describe("auth: lockout", () => {
  it("schedule doubles from 1 minute and caps at 1 hour", () => {
    expect(lockDurationMs(0)).toBe(0);
    expect(lockDurationMs(9)).toBe(0);
    expect(lockDurationMs(10)).toBe(60_000);
    expect(lockDurationMs(11)).toBe(120_000);
    expect(lockDurationMs(12)).toBe(240_000);
    expect(lockDurationMs(15)).toBe(1_920_000);
    expect(lockDurationMs(16)).toBe(3_600_000);
    expect(lockDurationMs(40)).toBe(3_600_000);
  });

  it("10 consecutive password failures lock the account (429 even with the right password) until the lockout passes", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);
    const t0 = ctx.now();

    for (let i = 0; i < 10; i += 1) {
      const res = await loginOnly(client, ctx, "wrong-password-42", { ip: `203.0.113.${i + 1}` });
      expect(res.status, `attempt ${i + 1}`).toBe(401);
      await readBody(res, "lockout/failure");
    }
    const account = ctx.sql.one<{ failed_logins: number; locked_until: number | null }>(
      "SELECT failed_logins, locked_until FROM accounts",
    );
    expect(account?.failed_logins).toBe(10);
    expect(account?.locked_until).toBe(t0 + 60_000);
    expect(auditRows(ctx).some((r) => r.action === "auth.lockout")).toBe(true);

    const locked = await loginOnly(client, ctx, TEST_PASSWORD, { ip: "203.0.113.99" });
    expect(locked.status).toBe(429);
    expect((await readBody(locked, "lockout/locked")).json.error.code).toBe("rate_limited");

    ctx.clock.advance(61_000);
    const cookie = await loginWithTotp(client, ctx, secret);
    const me = await client.get("/panel/api/auth/me", { cookie });
    expect(me.status).toBe(200);
    await readBody(me, "lockout/after");
    const after = ctx.sql.one<{ failed_logins: number; locked_until: number | null }>(
      "SELECT failed_logins, locked_until FROM accounts",
    );
    expect(after?.failed_logins).toBe(0);
    expect(after?.locked_until).toBeNull();
  });
});

describe("auth: rate limits", () => {
  it("login is limited to 5/min per IP", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    await runSetupFlow(client, ctx);
    for (let i = 0; i < 5; i += 1) {
      const res = await loginOnly(client, ctx, "wrong-password-42", { ip: "198.51.100.9" });
      expect(res.status).toBe(401);
      await readBody(res, "rl/login-ip");
    }
    const sixth = await loginOnly(client, ctx, "wrong-password-42", { ip: "198.51.100.9" });
    expect(sixth.status).toBe(429);
    expect((await readBody(sixth, "rl/login-ip-429")).json.error.code).toBe("rate_limited");
    expect(sixth.headers.get("retry-after")).not.toBeNull();
    // A different IP is unaffected.
    const other = await loginOnly(client, ctx, "wrong-password-42", { ip: "198.51.100.10" });
    expect(other.status).toBe(401);
    await readBody(other, "rl/login-other-ip");
  });

  it("login is limited to 30/min globally across IPs", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    await runSetupFlow(client, ctx);
    for (let i = 0; i < 30; i += 1) {
      const res = await client.post(
        "/panel/api/auth/login",
        { username: "nosuchuser", password: "wrong-password-42" },
        { ip: `192.0.2.${i + 1}` },
      );
      expect(res.status).toBe(401);
      await readBody(res, "rl/login-global");
    }
    const over = await client.post(
      "/panel/api/auth/login",
      { username: "nosuchuser", password: "wrong-password-42" },
      { ip: "192.0.2.250" },
    );
    expect(over.status).toBe(429);
    await readBody(over, "rl/login-global-429");
  });

  it("MFA is limited to 10/min per IP", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);
    const ip = "198.51.100.77";
    for (let i = 0; i < 10; i += 1) {
      const login = await loginOnly(client, ctx, TEST_PASSWORD, { ip: `203.0.113.${i + 1}` });
      expect(login.status).toBe(200);
      await readBody(login, "rl/mfa-login");
      const mfaCookie = cookieHeaderFor(login, ctx.publicUrl, "mfa") as string;
      const wrong = await wrongTotpFor(secret, ctx.now());
      const res = await client.post(
        "/panel/api/auth/mfa",
        { code: wrong },
        { cookie: mfaCookie, ip },
      );
      expect(res.status).toBe(401);
      await readBody(res, "rl/mfa");
    }
    const login = await loginOnly(client, ctx, TEST_PASSWORD, { ip: "203.0.113.250" });
    expect(login.status).toBe(200);
    await readBody(login, "rl/mfa-login-11");
    const mfaCookie = cookieHeaderFor(login, ctx.publicUrl, "mfa") as string;
    const over = await client.post(
      "/panel/api/auth/mfa",
      { code: "000000" },
      { cookie: mfaCookie, ip },
    );
    expect(over.status).toBe(429);
    await readBody(over, "rl/mfa-429");
  });

  it("setup start is limited to 5/min per IP", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    for (let i = 0; i < 5; i += 1) {
      const res = await client.post(
        "/panel/api/auth/setup/start",
        { setupToken: "wrong-token-123456789", password: TEST_PASSWORD },
        { ip: "198.51.100.55" },
      );
      expect(res.status).toBe(401);
      await readBody(res, "rl/setup");
    }
    const sixth = await client.post(
      "/panel/api/auth/setup/start",
      { setupToken: TEST_SETUP_TOKEN, password: TEST_PASSWORD },
      { ip: "198.51.100.55" },
    );
    expect(sixth.status).toBe(429);
    await readBody(sixth, "rl/setup-429");
    expect(ctx.sql.one("SELECT id FROM pending_setup")).toBeUndefined();
  });
});

describe("auth: sessions & account", () => {
  it("updates panel and GitHub locale preferences and returns a negotiated snapshot", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { sessionCookie } = await runSetupFlow(client, ctx);

    const update = await client.post(
      "/panel/api/account/locale",
      { panelLocale: "zh-CN", githubLocale: "zh-CN" },
      { cookie: sessionCookie, headers: { "x-forge-locale": "zh-CN" } },
    );
    expect(update.status).toBe(200);
    const updated = (await readBody<any>(update, "account/locale-update")).json;
    expect(updated).toEqual({
      ok: true,
      i18n: {
        panelPreference: "zh-CN",
        githubLocale: "zh-CN",
        resolvedPanelLocale: "zh-CN",
        availableLocales: ["en", "zh-CN"],
      },
    });
    expect(auditRows(ctx).some((row) => row.action === "account.locale.update")).toBe(true);

    const me = await client.get("/panel/api/auth/me", {
      cookie: sessionCookie,
      headers: { "accept-language": "zh-TW,zh;q=0.8" },
    });
    expect(me.status).toBe(200);
    const meBody = (await readBody<any>(me, "account/locale-me")).json;
    expect(meBody.i18n).toMatchObject({
      panelPreference: "zh-CN",
      githubLocale: "zh-CN",
      resolvedPanelLocale: "zh-CN",
    });

    const systemUpdate = await client.post(
      "/panel/api/account/locale",
      { panelLocale: "system", githubLocale: "en" },
      { cookie: sessionCookie, headers: { "x-forge-locale": "zh-CN" } },
    );
    expect(systemUpdate.status).toBe(200);
    const systemBody = (await readBody<any>(systemUpdate, "account/locale-system")).json;
    expect(systemBody.i18n).toMatchObject({
      panelPreference: "system",
      githubLocale: "en",
      resolvedPanelLocale: "zh-CN",
    });

    const negotiated = await client.get("/panel/api/auth/me", {
      cookie: sessionCookie,
      headers: { "x-forge-locale": "../evil", "accept-language": "zh-CN,zh;q=0.8" },
    });
    expect(negotiated.status).toBe(200);
    const negotiatedBody = (await readBody<any>(negotiated, "account/locale-negotiated")).json;
    expect(negotiatedBody.i18n.resolvedPanelLocale).toBe("zh-CN");

    const invalid = await client.post(
      "/panel/api/account/locale",
      { panelLocale: "fr", githubLocale: "en" },
      { cookie: sessionCookie },
    );
    expect(invalid.status).toBe(400);
  });

  it("lists sessions, revokes one, revokes others, and logout revokes + clears cookies", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie: cookieA } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);
    const cookieB = await loginWithTotp(client, ctx, secret);

    const list = await client.get("/panel/api/account/sessions", { cookie: cookieB });
    expect(list.status).toBe(200);
    const listBody = (await readBody<any>(list, "account/sessions")).json;
    expect(listBody.sessions).toHaveLength(2);
    const current = listBody.sessions.find((s: any) => s.current);
    const other = listBody.sessions.find((s: any) => !s.current);
    expect(current).toBeDefined();
    expect(other).toBeDefined();
    expect(typeof current.createdAt).toBe("number");
    expect(
      listBody.sessions.every((s: any) => typeof s.id === "string" && s.id.length === 64),
    ).toBe(true);

    const revoke = await client.post(
      `/panel/api/account/sessions/${other.id}/revoke`,
      {},
      { cookie: cookieB },
    );
    expect(revoke.status).toBe(200);
    await readBody(revoke, "account/session-revoke");
    const meA = await client.get("/panel/api/me", { cookie: cookieA });
    expect(meA.status).toBe(401);
    await readBody(meA, "account/session-revoked-me");

    ctx.clock.advance(30_000);
    const cookieC = await loginWithTotp(client, ctx, secret);
    const revokeOthers = await client.post(
      "/panel/api/account/sessions/revoke-others",
      {},
      { cookie: cookieB },
    );
    expect(revokeOthers.status).toBe(200);
    expect((await readBody<any>(revokeOthers, "account/revoke-others")).json).toMatchObject({
      ok: true,
      revoked: 1,
    });
    const meC = await client.get("/panel/api/me", { cookie: cookieC });
    expect(meC.status).toBe(401);
    await readBody(meC, "account/revoke-others-me");
    const meB = await client.get("/panel/api/me", { cookie: cookieB });
    expect(meB.status).toBe(200);
    await readBody(meB, "account/current-still-valid");

    // Logout without CSRF is refused and does not revoke.
    const badLogout = await client.post(
      "/panel/api/auth/logout",
      {},
      { cookie: cookieB, csrf: false },
    );
    expect(badLogout.status).toBe(403);
    await readBody(badLogout, "account/logout-csrf");
    const meB2 = await client.get("/panel/api/me", { cookie: cookieB });
    expect(meB2.status).toBe(200);
    await readBody(meB2, "account/logout-csrf-me");

    const logout = await client.post("/panel/api/auth/logout", {}, { cookie: cookieB });
    expect(logout.status).toBe(200);
    await readBody(logout, "account/logout");
    expect(
      setCookieValues(logout).some(
        (c) => c.startsWith("__Host-forge_session=") && c.includes("Max-Age=0"),
      ),
    ).toBe(true);
    const meB3 = await client.get("/panel/api/me", { cookie: cookieB });
    expect(meB3.status).toBe(401);
    await readBody(meB3, "account/logout-me");
    const actions = auditRows(ctx).map((r) => r.action);
    expect(actions).toContain("auth.session.revoke");
    expect(actions).toContain("auth.session.revoke_others");
    expect(actions).toContain("auth.logout");
  });

  it("idle expiry: a session unused for over 12h is rejected", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { sessionCookie } = await runSetupFlow(client, ctx);
    ctx.clock.advance(12 * 60 * 60 * 1000 + 1000);
    const me = await client.get("/panel/api/auth/me", { cookie: sessionCookie });
    expect(me.status).toBe(401);
    expect((await readBody(me, "account/idle-expired")).json).toEqual({
      username: null,
      setupRequired: false,
      i18n: {
        panelPreference: "system",
        resolvedPanelLocale: "en",
        githubLocale: "en",
        availableLocales: ["en", "zh-CN"],
      },
    });
  });

  it("absolute expiry: sliding keeps a busy session alive until 7 days, then it dies", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { sessionCookie } = await runSetupFlow(client, ctx);
    for (let i = 1; i <= 27; i += 1) {
      ctx.clock.advance(6 * 60 * 60 * 1000);
      const me = await client.get("/panel/api/me", { cookie: sessionCookie });
      expect(me.status, `after ${i * 6}h`).toBe(200);
      await readBody(me, "account/absolute-alive");
    }
    ctx.clock.advance(6 * 60 * 60 * 1000);
    const me = await client.get("/panel/api/me", { cookie: sessionCookie });
    expect(me.status).toBe(401);
    await readBody(me, "account/absolute-expired");
  });

  it("password change requires current password + fresh TOTP and revokes other sessions", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie: cookieA } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);
    const cookieB = await loginWithTotp(client, ctx, secret);

    const wrongCurrent = await client.post(
      "/panel/api/account/password",
      {
        currentPassword: "nope-nope-nope",
        newPassword: TEST_NEW_PASSWORD,
        code: await totpFor(secret, ctx.now()),
      },
      { cookie: cookieB },
    );
    expect(wrongCurrent.status).toBe(401);
    await readBody(wrongCurrent, "pwchange/wrong-current");

    ctx.clock.advance(30_000);
    const wrongCode = await client.post(
      "/panel/api/account/password",
      {
        currentPassword: TEST_PASSWORD,
        newPassword: TEST_NEW_PASSWORD,
        code: await wrongTotpFor(secret, ctx.now()),
      },
      { cookie: cookieB },
    );
    expect(wrongCode.status).toBe(401);
    await readBody(wrongCode, "pwchange/wrong-code");

    const ok = await client.post(
      "/panel/api/account/password",
      {
        currentPassword: TEST_PASSWORD,
        newPassword: TEST_NEW_PASSWORD,
        code: await totpFor(secret, ctx.now()),
      },
      { cookie: cookieB },
    );
    expect(ok.status).toBe(200);
    await readBody(ok, "pwchange/ok");

    const meA = await client.get("/panel/api/me", { cookie: cookieA });
    expect(meA.status).toBe(401);
    await readBody(meA, "pwchange/other-revoked");
    const meB = await client.get("/panel/api/me", { cookie: cookieB });
    expect(meB.status).toBe(200);
    await readBody(meB, "pwchange/current-valid");

    const oldLogin = await loginOnly(client, ctx, TEST_PASSWORD);
    expect(oldLogin.status).toBe(401);
    await readBody(oldLogin, "pwchange/old-password");

    ctx.clock.advance(30_000);
    const newLogin = await client.post("/panel/api/auth/login", {
      username: USERNAME,
      password: TEST_NEW_PASSWORD,
    });
    expect(newLogin.status).toBe(200);
    await readBody(newLogin, "pwchange/new-login");
    expect(auditRows(ctx).some((r) => r.action === "auth.password.change")).toBe(true);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, TEST_NEW_PASSWORD]);
  });

  it("recovery-code regeneration requires TOTP; old codes die, new codes work once", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, recoveryCodes } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);
    const cookieB = await loginWithTotp(client, ctx, secret);

    const bad = await client.post(
      "/panel/api/account/recovery-codes/regenerate",
      { code: await wrongTotpFor(secret, ctx.now()) },
      { cookie: cookieB },
    );
    expect(bad.status).toBe(401);
    await readBody(bad, "recovery-regen/bad-code");

    ctx.clock.advance(30_000);
    const regen = await client.post(
      "/panel/api/account/recovery-codes/regenerate",
      { code: await totpFor(secret, ctx.now()) },
      { cookie: cookieB },
    );
    expect(regen.status).toBe(200);
    const fresh = (await readBody<any>(regen, "recovery-regen/ok", recoveryCodes)).json
      .recoveryCodes as string[];
    for (const c of [...recoveryCodes, ...fresh]) registerSecret(c);
    const entry = responseRegistry[responseRegistry.length - 1];
    for (const c of fresh) entry?.allowed.add(c);
    expect(fresh).toHaveLength(10);
    expect(fresh.some((c) => recoveryCodes.includes(c))).toBe(false);

    // Old code no longer works.
    const loginOld = await loginOnly(client, ctx);
    await readBody(loginOld, "recovery-regen/login-old");
    const mfaOld = cookieHeaderFor(loginOld, ctx.publicUrl, "mfa") as string;
    const tryOld = await client.post(
      "/panel/api/auth/mfa",
      { recoveryCode: recoveryCodes[0] },
      { cookie: mfaOld },
    );
    expect(tryOld.status).toBe(401);
    await readBody(tryOld, "recovery-regen/old-rejected");

    // New code works.
    const loginNew = await loginOnly(client, ctx);
    await readBody(loginNew, "recovery-regen/login-new");
    const mfaNew = cookieHeaderFor(loginNew, ctx.publicUrl, "mfa") as string;
    const tryNew = await client.post(
      "/panel/api/auth/mfa",
      { recoveryCode: fresh[0] },
      { cookie: mfaNew },
    );
    expect(tryNew.status).toBe(200);
    await readBody(tryNew, "recovery-regen/new-works");
    expect(auditRows(ctx).some((r) => r.action === "auth.recovery.regenerate")).toBe(true);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, ...fresh]);
  });

  it("two-step TOTP reset: pending until confirm (old secret + other sessions untouched), wrong confirm keeps old, confirm swaps + revokes others + replay fails, one-shot endpoint 404", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie: cookieA } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);
    const cookieB = await loginWithTotp(client, ctx, secret);
    const accountBefore = ctx.sql.one<{ totp_secret_ciphertext: string }>(
      "SELECT totp_secret_ciphertext FROM accounts",
    );
    const ciphertextBefore = accountBefore?.totp_secret_ciphertext;

    // The old one-shot endpoint is gone.
    const oneShot = await client.post(
      "/panel/api/account/totp/reset",
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      { cookie: cookieB },
    );
    expect(oneShot.status).toBe(404);
    await readBody(oneShot, "totp-reset/one-shot-404");

    ctx.clock.advance(30_000);
    const wrongPw = await startTotpReset(
      client,
      cookieB,
      { password: "nope-nope-nope", code: await totpFor(secret, ctx.now()) },
      "totp-reset/start-wrong-pw",
    );
    expect(wrongPw.status).toBe(401);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeUndefined();

    ctx.clock.advance(30_000);
    const started = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      "totp-reset/start-ok",
    );
    expect(started.status).toBe(200);
    const newSecret = started.secret;
    expect(started.json.username).toBe(USERNAME);
    expect(newSecret).not.toBe(secret);
    expect(newSecret).toMatch(/^[A-Z2-7]{32}$/);
    expect(started.json.otpauthUrl).toContain("otpauth://totp/ForgeRelay:");
    expect(started.json.otpauthUrl).toContain(`secret=${newSecret}`);
    expect(started.json.expiresAt).toBe(ctx.now() + 10 * 60_000);

    // Pending row: ciphertext only; the ACTIVE secret is unchanged.
    const pending = ctx.sql.one<{ secret_ciphertext: string; expires_at: number }>(
      "SELECT secret_ciphertext, expires_at FROM pending_totp",
    );
    expect(pending).toBeDefined();
    expect(pending?.secret_ciphertext).not.toContain(newSecret);
    expect(pending?.expires_at).toBe(ctx.now() + 10 * 60_000);
    expect(
      ctx.sql.one<{ totp_secret_ciphertext: string }>("SELECT totp_secret_ciphertext FROM accounts")
        ?.totp_secret_ciphertext,
    ).toBe(ciphertextBefore);
    expect(auditRows(ctx).some((r) => r.action === "auth.totp.reset_start")).toBe(true);
    expect(auditRows(ctx).some((r) => r.action === "auth.totp.reset")).toBe(false);
    expectDbStoresOnlyHashes(ctx, [TEST_PASSWORD, secret, newSecret]);

    // Until confirm: the old authenticator still logs in, and start
    // alone revokes NO session.
    const meA1 = await client.get("/panel/api/me", { cookie: cookieA });
    expect(meA1.status).toBe(200);
    await readBody(meA1, "totp-reset/other-valid-after-start");
    ctx.clock.advance(30_000);
    const cookieC = await loginWithTotp(client, ctx, secret);

    // Wrong confirm code: generic 401, counted toward lockout, and
    // neither the active secret nor the pending row changes.
    const wrongConfirm = await confirmTotpReset(
      client,
      cookieB,
      await wrongTotpFor(newSecret, ctx.now()),
      "totp-reset/confirm-wrong",
    );
    expect(wrongConfirm.status).toBe(401);
    expect(wrongConfirm.json).toEqual(GENERIC);
    expect(
      ctx.sql.one<{ failed_logins: number }>("SELECT failed_logins FROM accounts")?.failed_logins,
    ).toBe(1);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeDefined();
    expect(
      ctx.sql.one<{ totp_secret_ciphertext: string }>("SELECT totp_secret_ciphertext FROM accounts")
        ?.totp_secret_ciphertext,
    ).toBe(ciphertextBefore);

    // The old secret still works after the failed confirm.
    ctx.clock.advance(30_000);
    await loginWithTotp(client, ctx, secret);

    // Correct confirm from the NEW authenticator swaps atomically.
    const confirmCode = await totpFor(newSecret, ctx.now());
    const confirmed = await confirmTotpReset(client, cookieB, confirmCode, "totp-reset/confirm-ok");
    expect(confirmed.status).toBe(200);
    expect(confirmed.json).toEqual({ ok: true, username: USERNAME });
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeUndefined();
    const accountAfter = ctx.sql.one<{
      totp_secret_ciphertext: string;
      totp_last_counter: number | null;
    }>("SELECT totp_secret_ciphertext, totp_last_counter FROM accounts");
    expect(accountAfter?.totp_secret_ciphertext).not.toBe(ciphertextBefore);
    expect(accountAfter?.totp_secret_ciphertext).not.toContain(newSecret);
    // totp_last_counter is the confirm code's counter (replay anchor).
    expect(accountAfter?.totp_last_counter).toBe(Math.floor(ctx.now() / 30_000));
    expect(auditRows(ctx).some((r) => r.action === "auth.totp.reset")).toBe(true);

    // Confirm revoked all OTHER sessions; the confirming session lives.
    for (const [label, cookie] of [
      ["totp-reset/other-revoked-a", cookieA],
      ["totp-reset/other-revoked-c", cookieC],
    ] as const) {
      const me = await client.get("/panel/api/me", { cookie });
      expect(me.status).toBe(401);
      await readBody(me, label);
    }
    const meB = await client.get("/panel/api/me", { cookie: cookieB });
    expect(meB.status).toBe(200);
    await readBody(meB, "totp-reset/current-still-valid");

    // Replayed confirm code: a second confirm (pending gone) and a
    // login MFA attempt with the very same code both fail.
    const replayConfirm = await confirmTotpReset(
      client,
      cookieB,
      confirmCode,
      "totp-reset/confirm-replay",
    );
    expect(replayConfirm.status).toBe(401);
    const loginReplay = await loginOnly(client, ctx);
    await readBody(loginReplay, "totp-reset/login-replay");
    const mfaReplayCookie = cookieHeaderFor(loginReplay, ctx.publicUrl, "mfa") as string;
    const replayMfa = await client.post(
      "/panel/api/auth/mfa",
      { code: confirmCode },
      { cookie: mfaReplayCookie },
    );
    expect(replayMfa.status).toBe(401);
    await readBody(replayMfa, "totp-reset/mfa-replay-rejected");

    // Old secret is dead now; the new one works (fresh counter).
    ctx.clock.advance(30_000);
    const loginOld = await loginOnly(client, ctx);
    await readBody(loginOld, "totp-reset/login-old");
    const mfaOld = cookieHeaderFor(loginOld, ctx.publicUrl, "mfa") as string;
    const tryOld = await client.post(
      "/panel/api/auth/mfa",
      { code: await totpFor(secret, ctx.now()) },
      { cookie: mfaOld },
    );
    expect(tryOld.status).toBe(401);
    await readBody(tryOld, "totp-reset/old-code-rejected");

    const loginNew = await loginOnly(client, ctx);
    await readBody(loginNew, "totp-reset/login-new");
    const mfaNew = cookieHeaderFor(loginNew, ctx.publicUrl, "mfa") as string;
    const tryNew = await client.post(
      "/panel/api/auth/mfa",
      { code: await totpFor(newSecret, ctx.now()) },
      { cookie: mfaNew },
    );
    expect(tryNew.status).toBe(200);
    await readBody(tryNew, "totp-reset/new-code-works");

    // No secret (old/new TOTP secrets, passwords, confirm code) in audits or logs.
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, newSecret]);
    expect(JSON.stringify(auditRows(ctx))).not.toContain(`"${confirmCode}"`);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(confirmCode);
    expectDbStoresOnlyHashes(ctx, [TEST_PASSWORD, secret, newSecret]);
  });

  it("expired pending secret cannot be confirmed, is cleaned up, and the old secret keeps working", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie: cookieB } = await runSetupFlow(client, ctx);
    const ciphertextBefore = ctx.sql.one<{ totp_secret_ciphertext: string }>(
      "SELECT totp_secret_ciphertext FROM accounts",
    )?.totp_secret_ciphertext;

    ctx.clock.advance(30_000);
    const started = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      "totp-expired/start",
    );
    expect(started.status).toBe(200);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeDefined();

    ctx.clock.advance(10 * 60_000 + 1_000);
    const expired = await confirmTotpReset(
      client,
      cookieB,
      await totpFor(started.secret, ctx.now()),
      "totp-expired/confirm-after-expiry",
    );
    expect(expired.status).toBe(401);
    expect(expired.json).toEqual(GENERIC);
    // Expired row was cleaned up; the active secret never changed.
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeUndefined();
    expect(
      ctx.sql.one<{ totp_secret_ciphertext: string }>("SELECT totp_secret_ciphertext FROM accounts")
        ?.totp_secret_ciphertext,
    ).toBe(ciphertextBefore);

    // The old authenticator still logs in fine.
    const cookie = await loginWithTotp(client, ctx, secret);
    const me = await client.get("/panel/api/me", { cookie });
    expect(me.status).toBe(200);
    await readBody(me, "totp-expired/me");
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, started.secret]);
  });

  it("starting again replaces the pending secret (the first pending secret's code no longer confirms)", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie: cookieB } = await runSetupFlow(client, ctx);

    ctx.clock.advance(30_000);
    const first = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      "totp-replace/start1",
    );
    expect(first.status).toBe(200);
    const firstCiphertext = ctx.sql.one<{ secret_ciphertext: string }>(
      "SELECT secret_ciphertext FROM pending_totp",
    )?.secret_ciphertext;

    ctx.clock.advance(30_000);
    const second = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      "totp-replace/start2",
    );
    expect(second.status).toBe(200);
    expect(second.secret).not.toBe(first.secret);
    const secondCiphertext = ctx.sql.one<{ secret_ciphertext: string }>(
      "SELECT secret_ciphertext FROM pending_totp",
    )?.secret_ciphertext;
    expect(secondCiphertext).not.toBe(firstCiphertext);

    // The superseded pending secret's code does not confirm.
    const stale = await confirmTotpReset(
      client,
      cookieB,
      await totpFor(first.secret, ctx.now()),
      "totp-replace/confirm-stale",
    );
    expect(stale.status).toBe(401);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeDefined();

    ctx.clock.advance(30_000);
    const confirmed = await confirmTotpReset(
      client,
      cookieB,
      await totpFor(second.secret, ctx.now()),
      "totp-replace/confirm-second",
    );
    expect(confirmed.status).toBe(200);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, first.secret, second.secret]);
  });

  it("recovery code is consumed only on a successful start (wrong password / wrong code burn nothing; reuse after start fails)", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, recoveryCodes, sessionCookie: cookieB } = await runSetupFlow(client, ctx);
    const recovery = recoveryCodes[1] as string;
    const usedCount = () =>
      ctx.sql.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NOT NULL",
      )?.n;
    expect(usedCount()).toBe(0);

    ctx.clock.advance(30_000);
    // Wrong password + valid recovery code: nothing is consumed.
    const wrongPw = await startTotpReset(
      client,
      cookieB,
      { password: "nope-nope-nope", recoveryCode: recovery },
      "totp-recovery/wrong-pw",
      [recovery],
    );
    expect(wrongPw.status).toBe(401);
    expect(usedCount()).toBe(0);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeUndefined();

    // Correct password + wrong recovery code: still nothing consumed.
    const wrongRecovery = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, recoveryCode: "AAAAA-AAAAA" },
      "totp-recovery/wrong-recovery",
    );
    expect(wrongRecovery.status).toBe(401);
    expect(usedCount()).toBe(0);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeUndefined();

    // Correct password + valid recovery code: consumed exactly now,
    // at the successful start (and audited as a recovery-code use).
    const started = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, recoveryCode: recovery },
      "totp-recovery/start-ok",
      [recovery],
    );
    expect(started.status).toBe(200);
    expect(usedCount()).toBe(1);
    const usedRow = ctx.sql.one<{ used_at: number | null }>(
      "SELECT used_at FROM recovery_codes WHERE used_at IS NOT NULL",
    );
    expect(usedRow?.used_at).toBe(ctx.now());
    expect(auditRows(ctx).some((r) => r.action === "auth.recovery.use")).toBe(true);
    expect(auditRows(ctx).some((r) => r.action === "auth.totp.reset_start")).toBe(true);

    // Reusing the consumed recovery code fails and does not disturb
    // the pending secret staged by the successful start.
    const reuse = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, recoveryCode: recovery },
      "totp-recovery/reuse",
      [recovery],
    );
    expect(reuse.status).toBe(401);
    expect(usedCount()).toBe(1);
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeDefined();

    const confirmed = await confirmTotpReset(
      client,
      cookieB,
      await totpFor(started.secret, ctx.now()),
      "totp-recovery/confirm-ok",
    );
    expect(confirmed.status).toBe(200);
    expect(auditRows(ctx).some((r) => r.action === "auth.totp.reset")).toBe(true);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, started.secret, recovery]);
    expectDbStoresOnlyHashes(ctx, [TEST_PASSWORD, secret, started.secret, recovery]);
  });

  it("reset/start shares the login-factor lockout: 10 failures lock the account (429 even with correct factors)", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie: cookieB } = await runSetupFlow(client, ctx);
    const t0 = ctx.now();

    // Distinct IPs so the per-IP MFA bucket (10/min) does not mask the
    // account lockout, which is what is under test here.
    for (let i = 0; i < 10; i += 1) {
      const res = await client.post(
        "/panel/api/account/totp/reset/start",
        { password: `wrong-password-${i}`, code: "123456" },
        { cookie: cookieB, ip: `203.0.113.${i + 1}` },
      );
      expect(res.status, `attempt ${i + 1}`).toBe(401);
      await readBody(res, "totp-lockout/failure");
    }
    const account = ctx.sql.one<{ failed_logins: number; locked_until: number | null }>(
      "SELECT failed_logins, locked_until FROM accounts",
    );
    expect(account?.failed_logins).toBe(10);
    expect(account?.locked_until).toBe(t0 + 60_000);
    expect(auditRows(ctx).some((r) => r.action === "auth.lockout")).toBe(true);

    const locked = await client.post(
      "/panel/api/account/totp/reset/start",
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      { cookie: cookieB, ip: "203.0.113.99" },
    );
    expect(locked.status).toBe(429);
    expect((await readBody(locked, "totp-lockout/locked")).json.error.code).toBe("rate_limited");
    expect(ctx.sql.one("SELECT account_id FROM pending_totp")).toBeUndefined();

    ctx.clock.advance(61_000);
    const started = await startTotpReset(
      client,
      cookieB,
      { password: TEST_PASSWORD, code: await totpFor(secret, ctx.now()) },
      "totp-lockout/after",
    );
    expect(started.status).toBe(200);
    expectAuditAndLogsClean(ctx, [TEST_PASSWORD, secret, started.secret]);
  });
});

describe("auth: API keys", () => {
  it("create requires a fresh TOTP code, is shown once, stored hash-only, and scoped to debug GET", async () => {
    const ctx = makeTestContext();
    const { client, services } = setupClient(ctx);
    const { secret, sessionCookie } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);

    const bad = await client.post(
      "/panel/api/account/api-keys",
      { name: "debug-pull", code: await wrongTotpFor(secret, ctx.now()) },
      { cookie: sessionCookie },
    );
    expect(bad.status).toBe(401);
    await readBody(bad, "apikey/create-bad-code");
    expect(ctx.sql.all("SELECT id FROM api_keys")).toHaveLength(0);

    ctx.clock.advance(30_000);
    const createdRes = await client.post(
      "/panel/api/account/api-keys",
      { name: "debug-pull", code: await totpFor(secret, ctx.now()), expiresInSeconds: 604_800 },
      { cookie: sessionCookie, ip: "203.0.113.5" },
    );
    expect(createdRes.status).toBe(200);
    const created = (await readBody<any>(createdRes, "apikey/create-ok")).json;
    const key = created.apiKey as string;
    registerSecret(key);
    const createdEntry = responseRegistry[responseRegistry.length - 1];
    createdEntry?.allowed.add(key);
    expect(key.startsWith("frk_")).toBe(true);
    expect(key).toHaveLength(47);
    expect(created.prefix).toBe(key.slice(0, 12));
    expect(created.scopes).toEqual(["debug:read"]);
    expect(created.expiresAt).toBe(ctx.now() + 7 * 86_400_000);

    const row = ctx.sql.one<{ key_hash: string; prefix: string }>(
      "SELECT key_hash, prefix FROM api_keys WHERE id = ?",
      created.id,
    );
    expect(row?.key_hash).not.toBe(key);
    expect(row?.key_hash).toHaveLength(64);
    expect(row?.prefix).toBe(key.slice(0, 12));
    expectDbStoresOnlyHashes(ctx, [key, TEST_PASSWORD, secret]);

    const list = await client.get("/panel/api/account/api-keys", { cookie: sessionCookie });
    expect(list.status).toBe(200);
    const listText = (await readBody(list, "apikey/list")).text;
    expect(listText).not.toContain(key);
    expect(listText).toContain(created.prefix);

    // Debug GET with the key works and stamps last_used.
    ctx.clock.advance(5000);
    const debugRes = await client.get("/panel/api/debug/tables", {
      headers: { authorization: `Bearer ${key}` },
      ip: "203.0.113.9",
    });
    expect(debugRes.status).toBe(200);
    await readBody(debugRes, "apikey/debug-tables");
    const used = ctx.sql.one<{ last_used_at: number | null; last_used_ip: string | null }>(
      "SELECT last_used_at, last_used_ip FROM api_keys WHERE id = ?",
      created.id,
    );
    expect(used?.last_used_at).toBe(ctx.now());
    expect(used?.last_used_ip).toBe("203.0.113.9");

    // The key is rejected everywhere else: panel reads, account, mutations.
    for (const path of [
      "/panel/api/overview",
      "/panel/api/me",
      "/panel/api/account/api-keys",
      "/panel/api/account/sessions",
    ]) {
      const res = await client.get(path, { headers: { authorization: `Bearer ${key}` } });
      expect(res.status, path).toBe(401);
      await readBody(res, `apikey/rejected-get:${path}`);
    }
    const mutation = await client.post(
      "/panel/api/devices/pairing-keys",
      { execute: true },
      { headers: { authorization: `Bearer ${key}` } },
    );
    expect(mutation.status).toBe(401);
    await readBody(mutation, "apikey/rejected-mutation");
    expect(services.calls.createPairingKey).toBe(0);

    // Even alongside a valid session cookie, a Bearer API key on a
    // non-debug route is a hard 401 (no silent fallback to the session).
    const both = await client.get("/panel/api/overview", {
      cookie: sessionCookie,
      headers: { authorization: `Bearer ${key}` },
    });
    expect(both.status).toBe(401);
    await readBody(both, "apikey/rejected-with-cookie");

    const badKey = await client.get("/panel/api/debug/tables", {
      headers: { authorization: "Bearer frk_invalidinvalidinvalid" },
    });
    expect(badKey.status).toBe(401);
    await readBody(badKey, "apikey/bad-key");

    // Revoke, then the key is dead everywhere.
    const revoke = await client.post(
      `/panel/api/account/api-keys/${created.id}/revoke`,
      {},
      { cookie: sessionCookie },
    );
    expect(revoke.status).toBe(200);
    await readBody(revoke, "apikey/revoke");
    const afterRevoke = await client.get("/panel/api/debug/tables", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(afterRevoke.status).toBe(401);
    await readBody(afterRevoke, "apikey/after-revoke");

    const actions = auditRows(ctx);
    expect(actions.some((r) => r.action === "auth.apikey.create" && r.actor === USERNAME)).toBe(
      true,
    );
    expect(actions.some((r) => r.action === "auth.apikey.revoke")).toBe(true);
    expect(
      actions.some((r) => r.action === "debug.export" && r.actor === `apikey:${created.prefix}`),
    ).toBe(true);
    expectAuditAndLogsClean(ctx, [key, TEST_PASSWORD, secret]);
  });

  it("expired API keys are rejected on debug", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);
    const createdRes = await client.post(
      "/panel/api/account/api-keys",
      { name: "short-lived", code: await totpFor(secret, ctx.now()), expiresInSeconds: 86_400 },
      { cookie: sessionCookie },
    );
    expect(createdRes.status).toBe(200);
    const created = (await readBody<any>(createdRes, "apikey/expiry-create")).json;
    const key = created.apiKey as string;
    registerSecret(key);
    responseRegistry[responseRegistry.length - 1]?.allowed.add(key);

    const okRes = await client.get("/panel/api/debug/tables", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(okRes.status).toBe(200);
    await readBody(okRes, "apikey/expiry-ok");

    ctx.clock.advance(2 * 86_400_000);
    const expired = await client.get("/panel/api/debug/tables", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(expired.status).toBe(401);
    await readBody(expired, "apikey/expiry-rejected");
  });

  it("supports each allowed lifetime, defaults to 30d by omission, and rejects invalid values or the old field", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie } = await runSetupFlow(client, ctx);

    const create = async (
      label: string,
      extra: Record<string, unknown>,
    ): Promise<Record<string, unknown> | { status: number; body: any }> => {
      ctx.clock.advance(30_000);
      const res = await client.post(
        "/panel/api/account/api-keys",
        { name: label, code: await totpFor(secret, ctx.now()), ...extra },
        { cookie: sessionCookie },
      );
      const body = (await readBody<any>(res, `apikey/lifetime-${label}`)).json;
      if (res.status === 200 && typeof body.apiKey === "string") {
        registerSecret(body.apiKey);
        responseRegistry[responseRegistry.length - 1]?.allowed.add(body.apiKey);
      }
      return res.status === 200 ? body : { status: res.status, body };
    };

    const defaultKey = (await create("default", {})) as Record<string, unknown>;
    expect(defaultKey.expiresAt).toBe(ctx.now() + 2_592_000_000);

    for (const seconds of [3_600, 28_800, 86_400, 604_800, 2_592_000, 7_776_000]) {
      const created = (await create(`ok-${seconds}`, { expiresInSeconds: seconds })) as Record<
        string,
        unknown
      >;
      expect(created.expiresAt, `lifetime ${seconds}`).toBe(ctx.now() + seconds * 1000);
    }

    const countBefore = ctx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM api_keys")?.n ?? 0;
    const invalid: Record<string, unknown>[] = [
      { expiresInSeconds: 0 },
      { expiresInSeconds: -3_600 },
      { expiresInSeconds: 3_601 },
      { expiresInSeconds: 3_600.5 },
      { expiresInSeconds: "3600" },
      { expiresInDays: 7 },
    ];
    for (const extra of invalid) {
      ctx.clock.advance(30_000);
      const res = await client.post(
        "/panel/api/account/api-keys",
        { name: "invalid", code: await totpFor(secret, ctx.now()), ...extra },
        { cookie: sessionCookie },
      );
      expect(res.status, JSON.stringify(extra)).toBe(400);
      const body = (await readBody<any>(res, "apikey/lifetime-invalid")).json;
      expect(body.error.code).toBe("validation_failed");
    }
    expect(ctx.sql.one("SELECT COUNT(*) AS n FROM api_keys")).toMatchObject({ n: countBefore });
  });

  it("a 1h API key stops working exactly at expires_at", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, sessionCookie } = await runSetupFlow(client, ctx);
    ctx.clock.advance(30_000);
    const createdRes = await client.post(
      "/panel/api/account/api-keys",
      { name: "one-hour", code: await totpFor(secret, ctx.now()), expiresInSeconds: 3_600 },
      { cookie: sessionCookie },
    );
    expect(createdRes.status).toBe(200);
    const created = (await readBody<any>(createdRes, "apikey/one-hour-create")).json;
    const key = created.apiKey as string;
    registerSecret(key);
    responseRegistry[responseRegistry.length - 1]?.allowed.add(key);
    const expiresAt = ctx.now() + 3_600_000;
    expect(created.expiresAt).toBe(expiresAt);

    ctx.clock.set(expiresAt - 1);
    const before = await client.get("/panel/api/debug/tables", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(before.status).toBe(200);
    await readBody(before, "apikey/one-hour-before");

    ctx.clock.set(expiresAt);
    const atExpiry = await client.get("/panel/api/debug/tables", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(atExpiry.status).toBe(401);
    await readBody(atExpiry, "apikey/one-hour-at-expiry");
  });
});

describe("auth: cookies", () => {
  it("https: __Host- prefixed Secure HttpOnly SameSite=Strict Path=/ cookies, no Domain", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);

    const loginRes = await loginOnly(client, ctx);
    await readBody(loginRes, "cookies/login");
    const mfaSet = setCookieValues(loginRes).find((c) => c.includes("forge_mfa")) as string;
    expect(mfaSet.startsWith("__Host-forge_mfa=")).toBe(true);
    expect(mfaSet).toContain("Secure");
    expect(mfaSet).toContain("HttpOnly");
    expect(mfaSet).toContain("SameSite=Strict");
    expect(mfaSet).toContain("Path=/");
    expect(mfaSet).not.toContain("Domain=");

    const mfaCookie = cookieHeaderFor(loginRes, ctx.publicUrl, "mfa") as string;
    ctx.clock.advance(30_000);
    const mfaRes = await client.post(
      "/panel/api/auth/mfa",
      { code: await totpFor(secret, ctx.now()) },
      { cookie: mfaCookie },
    );
    await readBody(mfaRes, "cookies/mfa");
    const sessionSet = setCookieValues(mfaRes).find((c) => c.includes("forge_session")) as string;
    expect(sessionSet.startsWith("__Host-forge_session=")).toBe(true);
    expect(sessionSet).toContain("Secure");
    expect(sessionSet).not.toContain("Domain=");
  });

  it("local http PUBLIC_URL: same names without __Host-/Secure, decided by PUBLIC_URL not headers", async () => {
    const ctx = makeTestContext({ publicUrl: "http://127.0.0.1:8799" });
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);

    const loginRes = await loginOnly(client, ctx);
    await readBody(loginRes, "cookies/local-login");
    const mfaSet = setCookieValues(loginRes).find((c) => c.includes("forge_mfa")) as string;
    expect(mfaSet.startsWith("forge_mfa=")).toBe(true);
    expect(mfaSet.startsWith("__Host-")).toBe(false);
    expect(mfaSet).not.toContain("Secure");
    expect(mfaSet).toContain("HttpOnly");

    const mfaCookie = cookieHeaderFor(loginRes, ctx.publicUrl, "mfa") as string;
    expect(mfaCookie.startsWith("forge_mfa=")).toBe(true);
    ctx.clock.advance(30_000);
    // Even a request claiming https via headers stays on the local shape.
    const mfaRes = await client.post(
      "/panel/api/auth/mfa",
      { code: await totpFor(secret, ctx.now()) },
      { cookie: mfaCookie, headers: { "x-forwarded-proto": "https" } },
    );
    expect(mfaRes.status).toBe(200);
    await readBody(mfaRes, "cookies/local-mfa");
    const sessionSet = setCookieValues(mfaRes).find((c) => c.includes("forge_session")) as string;
    expect(sessionSet.startsWith("forge_session=")).toBe(true);
    expect(sessionSet).not.toContain("Secure");
  });
});

describe("auth: CSRF gate on auth mutations", () => {
  it("login/setup/mfa mutations without the CSRF header, with text bodies, or cross-origin are 403 with no side effects", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret } = await runSetupFlow(client, ctx);

    const cases: Array<[string, Parameters<AuthClient["post"]>[2]]> = [
      ["no-csrf", { csrf: false }],
      ["text-plain", { contentType: "text/plain" }],
      ["cross-origin", { origin: "https://evil.example" }],
    ];
    for (const [label, options] of cases) {
      const res = await loginOnly(client, ctx, TEST_PASSWORD, options);
      expect(res.status, label).toBe(403);
      expect((await readBody(res, `csrf/login-${label}`)).json.error.code).toBe("csrf_failed");
      expect(cookieHeaderFor(res, ctx.publicUrl, "mfa")).toBeNull();
    }
    expect(ctx.sql.all("SELECT id_hash FROM mfa_challenges")).toHaveLength(0);

    // A CSRF-rejected MFA attempt does not consume the challenge.
    const login = await loginOnly(client, ctx);
    await readBody(login, "csrf/login-ok");
    const mfaCookie = cookieHeaderFor(login, ctx.publicUrl, "mfa") as string;
    const blocked = await client.post(
      "/panel/api/auth/mfa",
      { code: await totpFor(secret, ctx.now()) },
      { cookie: mfaCookie, csrf: false },
    );
    expect(blocked.status).toBe(403);
    await readBody(blocked, "csrf/mfa-blocked");
    ctx.clock.advance(30_000);
    const allowed = await client.post(
      "/panel/api/auth/mfa",
      { code: await totpFor(secret, ctx.now()) },
      { cookie: mfaCookie },
    );
    expect(allowed.status).toBe(200);
    await readBody(allowed, "csrf/mfa-allowed");
  });

  it("setup mutations require CSRF too (no pending row on a 403)", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const res = await client.post(
      "/panel/api/auth/setup/start",
      { setupToken: TEST_SETUP_TOKEN, password: TEST_PASSWORD },
      { csrf: false },
    );
    expect(res.status).toBe(403);
    await readBody(res, "csrf/setup");
    expect(ctx.sql.one("SELECT id FROM pending_setup")).toBeUndefined();
  });
});

describe("auth: break-glass reset", () => {
  it("wrong token keeps the account; correct token wipes it and reopens setup; rate-limited along the way", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { sessionCookie } = await runSetupFlow(client, ctx);
    const ip = "198.51.100.200";

    for (let i = 0; i < 5; i += 1) {
      const bad = await client.post(
        "/panel/api/auth/reset",
        { setupToken: "wrong-breakglass-token-1" },
        { ip },
      );
      expect(bad.status).toBe(401);
      await readBody(bad, "breakglass/wrong");
    }
    const limited = await client.post(
      "/panel/api/auth/reset",
      { setupToken: "wrong-breakglass-token-1" },
      { ip },
    );
    expect(limited.status).toBe(429);
    await readBody(limited, "breakglass/rate-limited");

    const me = await client.get("/panel/api/me", { cookie: sessionCookie });
    expect(me.status).toBe(200);
    await readBody(me, "breakglass/still-alive");

    ctx.clock.advance(61_000);
    const reset = await client.post(
      "/panel/api/auth/reset",
      { setupToken: TEST_SETUP_TOKEN },
      { ip },
    );
    expect(reset.status).toBe(200);
    expect((await readBody(reset, "breakglass/ok")).json).toEqual({
      ok: true,
      setupRequired: true,
    });
    expect(ctx.sql.all("SELECT id FROM accounts")).toHaveLength(0);
    expect(ctx.sql.all("SELECT id_hash FROM sessions")).toHaveLength(0);
    expect(ctx.sql.all("SELECT id FROM api_keys")).toHaveLength(0);
    expect(
      auditRows(ctx).some((r) => r.action === "auth.breakglass_reset" && r.actor === USERNAME),
    ).toBe(true);

    const anon = await client.get("/panel/api/auth/me");
    expect(anon.status).toBe(401);
    expect((await readBody(anon, "breakglass/me-after")).json).toMatchObject({
      username: null,
      setupRequired: true,
    });

    // Setup runs again from scratch.
    const again = await runSetupFlow(client, ctx);
    expect(again.recoveryCodes).toHaveLength(10);
  });

  it("reset is disabled (404) when SETUP_TOKEN is unset", async () => {
    const ctx = makeTestContext();
    const { client } = setupClient(ctx, { setupToken: "" });
    const res = await client.post("/panel/api/auth/reset", { setupToken: TEST_SETUP_TOKEN });
    expect(res.status).toBe(404);
    await readBody(res, "breakglass/disabled");
  });
});

describe("auth: secret-leak grep (suite-wide)", () => {
  it("no registered secret appears in any other response body, audit row, log, or credential table", async () => {
    // A self-contained flow so this also passes when run alone.
    const ctx = makeTestContext();
    const { client } = setupClient(ctx);
    const { secret, recoveryCodes } = await runSetupFlow(client, ctx);
    const setupCode = await totpFor(secret, ctx.now());
    ctx.clock.advance(30_000);
    const sessionCookie = await loginWithTotp(client, ctx, secret);

    ctx.clock.advance(30_000);
    const createdRes = await client.post(
      "/panel/api/account/api-keys",
      { name: "grep-check", code: await totpFor(secret, ctx.now()) },
      { cookie: sessionCookie },
    );
    expect(createdRes.status).toBe(200);
    const created = (await readBody<any>(createdRes, "grep/apikey-create")).json;
    const key = created.apiKey as string;
    registerSecret(key);
    responseRegistry[responseRegistry.length - 1]?.allowed.add(key);

    for (const path of [
      "/panel/api/account/api-keys",
      "/panel/api/account/sessions",
      "/panel/api/debug/tables",
    ]) {
      const res = path.startsWith("/panel/api/debug")
        ? await client.get(path, { headers: { authorization: `Bearer ${key}` } })
        : await client.get(path, { cookie: sessionCookie });
      expect(res.status).toBe(200);
      await readBody(res, `grep/${path}`);
    }

    const longSecrets = [...registeredSecrets].filter((s) => s.length >= 8);
    expect(longSecrets.length).toBeGreaterThan(5);
    for (const entry of responseRegistry) {
      for (const secretValue of longSecrets) {
        // Allowed when this body may carry the secret itself, or a value
        // embedding it (the full `frk_…` key embeds its token bytes; the
        // deterministic test RNG reuses byte streams across contexts).
        const allowed =
          entry.allowed.has(secretValue) ||
          [...entry.allowed].some((value) => value.includes(secretValue));
        if (allowed) continue;
        expect(entry.text, `body ${entry.label} leaked a secret`).not.toContain(secretValue);
      }
    }
    expectAuditAndLogsClean(ctx, [...longSecrets, ...recoveryCodes]);
    expectDbStoresOnlyHashes(ctx, [...longSecrets, ...recoveryCodes]);
    // TOTP codes never appear as (quoted) audit/log values.
    expect(JSON.stringify(auditRows(ctx))).not.toContain(`"${setupCode}"`);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(setupCode);
    expectNoSecrets(JSON.stringify(auditRows(ctx)), [TEST_PASSWORD, TEST_SETUP_TOKEN], "audit");
  });
});
