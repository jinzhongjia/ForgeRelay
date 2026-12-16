import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import {
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  buildSessionCookie,
  clearSessionCookie,
  createSession,
  getSessionByToken,
  isLocalHttpPublicUrl,
  listSessions,
  mfaCookieName,
  revokeOtherSessions,
  sessionCookieName,
  touchSession,
} from "./sessions";
import {
  createMfaChallenge,
  getMfaChallengeByToken,
  recordMfaFailure,
  MFA_MAX_ATTEMPTS,
} from "./mfa";

const HTTPS = "https://hub.test";
const LOCAL = "http://127.0.0.1:8787";

describe("cookie naming/flags (decided by PUBLIC_URL only)", () => {
  it("https PUBLIC_URL -> __Host- names with Secure/HttpOnly/SameSite/Path and no Domain", () => {
    expect(sessionCookieName(HTTPS)).toBe("__Host-forge_session");
    expect(mfaCookieName(HTTPS)).toBe("__Host-forge_mfa");
    const cookie = buildSessionCookie("tok123", HTTPS);
    expect(cookie).toContain("__Host-forge_session=tok123");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain=");
    expect(clearSessionCookie(HTTPS)).toContain("Max-Age=0");
  });

  it("local http PUBLIC_URL -> same names without __Host-/Secure", () => {
    expect(isLocalHttpPublicUrl(LOCAL)).toBe(true);
    expect(isLocalHttpPublicUrl("http://localhost:8787")).toBe(true);
    expect(isLocalHttpPublicUrl(HTTPS)).toBe(false);
    expect(isLocalHttpPublicUrl("http://example.com")).toBe(false);
    expect(sessionCookieName(LOCAL)).toBe("forge_session");
    expect(mfaCookieName("http://localhost:5173")).toBe("forge_mfa");
    const cookie = buildSessionCookie("tok123", LOCAL);
    expect(cookie.startsWith("forge_session=tok123")).toBe(true);
    expect(cookie).not.toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
  });
});

describe("sessions", () => {
  it("creates, resolves, slides idle expiry at most once a minute, and expires absolutely", async () => {
    const ctx = makeTestContext();
    const t0 = ctx.now();
    const created = await createSession(ctx.sql, {
      accountId: "acct-1",
      nowMs: t0,
      randomBytes: (n) => ctx.randomBytes(n),
      userAgent: "test-agent",
      ip: "203.0.113.1",
    });
    expect(created.token).toHaveLength(43);
    const row = await getSessionByToken(ctx.sql, created.token, t0);
    expect(row?.account_id).toBe("acct-1");
    expect(row?.id_hash).toBe(created.idHash);
    expect(row?.id_hash).not.toBe(created.token);

    // Within a minute: no sliding update.
    const early = touchSession(ctx.sql, row!, t0 + 30_000);
    expect(early.last_seen_at).toBe(t0);
    // After a minute: slides, idle extends but never past absolute expiry.
    const slid = touchSession(ctx.sql, row!, t0 + 61_000);
    expect(slid.last_seen_at).toBe(t0 + 61_000);
    expect(slid.idle_expires_at).toBe(t0 + 61_000 + SESSION_IDLE_MS);

    // Idle expiry: valid just before the (slid) idle deadline, invalid at it.
    expect(await getSessionByToken(ctx.sql, created.token, slid.idle_expires_at - 1)).toBeDefined();
    expect(await getSessionByToken(ctx.sql, created.token, slid.idle_expires_at)).toBeUndefined();

    // Absolute expiry caps the slide: touch near the end, then expiry wins.
    const nearEnd = touchSession(ctx.sql, row!, t0 + SESSION_ABSOLUTE_MS - 1000);
    expect(nearEnd.idle_expires_at).toBe(t0 + SESSION_ABSOLUTE_MS);
    expect(
      await getSessionByToken(ctx.sql, created.token, t0 + SESSION_ABSOLUTE_MS),
    ).toBeUndefined();
  });

  it("revoke-others keeps the current session; list hides revoked/expired", async () => {
    const ctx = makeTestContext();
    const t0 = ctx.now();
    const a = await createSession(ctx.sql, {
      accountId: "acct-1",
      nowMs: t0,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    const b = await createSession(ctx.sql, {
      accountId: "acct-1",
      nowMs: t0 + 1000,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    const c = await createSession(ctx.sql, {
      accountId: "acct-2",
      nowMs: t0,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    expect(listSessions(ctx.sql, "acct-1", t0 + 2000)).toHaveLength(2);
    const revoked = revokeOtherSessions(ctx.sql, "acct-1", a.idHash, t0 + 2000);
    expect(revoked).toBe(1);
    expect(await getSessionByToken(ctx.sql, a.token, t0 + 3000)).toBeDefined();
    expect(await getSessionByToken(ctx.sql, b.token, t0 + 3000)).toBeUndefined();
    expect(await getSessionByToken(ctx.sql, c.token, t0 + 3000)).toBeDefined();
    expect(listSessions(ctx.sql, "acct-1", t0 + 3000)).toHaveLength(1);
  });
});

describe("mfa challenges", () => {
  it("expires after 5 minutes and exhausts after max attempts", async () => {
    const ctx = makeTestContext();
    const t0 = ctx.now();
    const challenge = await createMfaChallenge(ctx.sql, {
      accountId: "acct-1",
      nowMs: t0,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    const found = await getMfaChallengeByToken(ctx.sql, challenge.token, t0 + 60_000);
    expect(found?.account_id).toBe("acct-1");
    for (let i = 1; i < MFA_MAX_ATTEMPTS; i += 1) {
      expect(recordMfaFailure(ctx.sql, challenge.idHash)).toEqual({
        attempts: i,
        exhausted: false,
      });
    }
    expect(recordMfaFailure(ctx.sql, challenge.idHash).exhausted).toBe(true);
    expect(await getMfaChallengeByToken(ctx.sql, challenge.token, t0 + 61_000)).toBeUndefined();

    const second = await createMfaChallenge(ctx.sql, {
      accountId: "acct-1",
      nowMs: t0,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    expect(await getMfaChallengeByToken(ctx.sql, second.token, t0 + 5 * 60_000)).toBeUndefined();
  });
});
