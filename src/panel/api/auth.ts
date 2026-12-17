import { z } from "zod";
import {
  PBKDF2_ITERATIONS,
  dummyPasswordHash,
  hashPassword,
  secureCompareStrings,
  validatePasswordPolicy,
  verifyPassword,
} from "../../auth/password";
import { consumeRecoveryCode, generateRecoveryCodes, hashRecoveryCode } from "../../auth/recovery";
import {
  createMfaChallenge,
  deleteMfaChallenge,
  getMfaChallengeByToken,
  recordMfaFailure,
} from "../../auth/mfa";
import { clientIp, checkRateLimit, userAgentOf } from "../../auth/ratelimit";
import {
  ACCOUNT_USERNAME,
  PENDING_SETUP_TTL_MS,
  accountExists,
  clearPendingSetup,
  deleteAllAccountData,
  getAccount,
  getAccountById,
  getAccountByUsername,
  getPendingSetup,
  isAccountLocked,
  putPendingSetup,
  recordAuthFailure,
  resetAuthFailures,
  type AccountRow,
} from "../../auth/setup";
import {
  createSession,
  mfaTokenFromRequest,
  buildMfaCookie,
  buildSessionCookie,
  clearMfaCookie,
  clearSessionCookie,
} from "../../auth/sessions";
import { base32Decode, generateTotpSecret, otpauthUrl, verifyTotpCode } from "../../auth/totp";
import { encryptToken, decryptToken } from "../../security/crypto";
import { audit } from "../../hub/audit";
import { negotiateRequestLocale } from "../../i18n/core/locales";
import { i18nPreferenceSnapshot } from "../../i18n/preferences";
import { ApiError, authJsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
import type {
  BreakGlassResetResponse,
  LoginResponse,
  LogoutResponse,
  MeResponse,
  MfaResponse,
  SetupFinishResponse,
  SetupStartResponse,
} from "./types";

// Public authentication endpoints (docs/auth-plan.md §4/§5): setup, login,
// MFA, me, break-glass reset, logout. The router guarantees the CSRF gate
// has passed before any handler here runs; every error is generic so
// responses never reveal whether a username exists, and no handler ever
// logs, audits or returns a password, code, token or secret.

export const GENERIC_CREDENTIAL_MESSAGE = "Invalid username, password, or verification code";
const RATE_LIMITED_MESSAGE = "Too many requests; try again later";

export function invalidCredentials(): ApiError {
  return new ApiError(401, "invalid_credentials", GENERIC_CREDENTIAL_MESSAGE);
}

export function rateLimitedError(retryAfterSeconds: number): ApiError {
  return new ApiError(429, "rate_limited", RATE_LIMITED_MESSAGE, undefined, {
    "retry-after": String(Math.max(1, retryAfterSeconds)),
  });
}

export function pepperOf(ac: PanelApiContext): string {
  return ac.ctx.secrets.pepper;
}

export function passwordIterationsOf(ac: PanelApiContext): number {
  return ac.passwordIterations ?? PBKDF2_ITERATIONS;
}

/** Count one auth failure against the account lockout; audit a fresh lock. */
export function failAccountAuth(
  ac: PanelApiContext,
  account: AccountRow,
  ip: string,
  action: string,
): void {
  const result = recordAuthFailure(ac.ctx.sql, account, ac.ctx.now());
  audit(ac.ctx, account.username, action, account.id, { ip });
  if (result.justLocked) {
    audit(ac.ctx, account.username, "auth.lockout", account.id, {
      ip,
      failedLogins: result.failedLogins,
      lockedUntil: result.lockedUntil,
    });
    ac.ctx.log("warn", "auth.lockout", { ip, username: account.username });
  }
}

/**
 * Verify a TOTP code against the account secret (decrypting it) with
 * replay protection. On success the matched counter becomes the new
 * totp_last_counter. Used by every account-level TOTP check.
 */
export async function verifyAccountTotp(
  ac: PanelApiContext,
  account: AccountRow,
  code: string,
): Promise<boolean> {
  let secretBytes: Uint8Array;
  try {
    secretBytes = base32Decode(await decryptToken(pepperOf(ac), account.totp_secret_ciphertext));
  } catch {
    return false;
  }
  const matched = await verifyTotpCode(secretBytes, code, ac.ctx.now(), account.totp_last_counter);
  if (matched === null) return false;
  ac.ctx.sql.run("UPDATE accounts SET totp_last_counter = ? WHERE id = ?", matched, account.id);
  account.totp_last_counter = matched;
  return true;
}

/** Try a recovery code; on use, audit it (the caller audits the operation). */
export async function consumeAccountRecoveryCode(
  ac: PanelApiContext,
  account: AccountRow,
  presented: string,
  via: string,
): Promise<boolean> {
  const used = await consumeRecoveryCode(
    ac.ctx.sql,
    pepperOf(ac),
    account.id,
    presented,
    ac.ctx.now(),
  );
  if (used) {
    audit(ac.ctx, account.username, "auth.recovery.use", account.id, {
      via,
      ip: clientIp(ac.request),
    });
  }
  return used;
}

// --- Schemas -----------------------------------------------------------------

const setupStartSchema = z.strictObject({
  setupToken: z.string().min(1).max(1024),
  password: z.string().min(1).max(1024),
});

const setupFinishSchema = z.strictObject({
  code: z.string().min(1).max(64),
});

const loginSchema = z.strictObject({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(1024),
});

const mfaSchema = z.strictObject({
  code: z.string().min(1).max(64).optional(),
  recoveryCode: z.string().min(1).max(128).optional(),
});

const resetSchema = z.strictObject({
  setupToken: z.string().min(1).max(1024),
});

// --- GET /panel/api/auth/me (+ legacy /panel/api/me) ---------------------------

function localeSnapshot(ac: PanelApiContext) {
  return i18nPreferenceSnapshot(
    ac.ctx.sql,
    negotiateRequestLocale(
      ac.request.headers.get("x-forge-locale"),
      ac.request.headers.get("accept-language"),
    ),
  );
}

export function handleAuthMe(ac: PanelApiContext): Response {
  const setupRequired = !accountExists(ac.ctx.sql);
  if (ac.principal.kind === "session") {
    const body: MeResponse = {
      username: ac.principal.username,
      setupRequired: false,
      i18n: localeSnapshot(ac),
    };
    return authJsonResponse(body);
  }
  const body: MeResponse = { username: null, setupRequired, i18n: localeSnapshot(ac) };
  return authJsonResponse(body, { status: 401 });
}

/** Legacy `GET /panel/api/me`: session-only (router-enforced), new shape. */
export function handleLegacyMe(ac: PanelApiContext): Response {
  const body: MeResponse = {
    username: ac.principal.kind === "session" ? ac.principal.username : null,
    setupRequired: false,
    i18n: localeSnapshot(ac),
  };
  return authJsonResponse(body);
}

// --- First-time setup -----------------------------------------------------------

export async function handleSetupStart(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const now = ac.ctx.now();
  const ip = clientIp(ac.request);
  // 404 forever once an account exists (even with the right token), and
  // while SETUP_TOKEN is unset the endpoints simply do not exist.
  if (accountExists(ac.ctx.sql) || ac.setupToken === "") {
    throw notFound("setup is not available");
  }
  const rate = checkRateLimit(ac.ctx.sql, `setup:ip:${ip}`, 5, 60_000, now);
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);

  const input = parseWith(setupStartSchema, rawBody);
  const tokenOk = await secureCompareStrings(input.setupToken, ac.setupToken);
  if (!tokenOk) {
    audit(ac.ctx, "setup", "auth.setup.failure", null, { ip, reason: "bad_token" });
    ac.ctx.log("warn", "auth.setup_token_rejected", { ip });
    throw invalidCredentials();
  }
  const issues = validatePasswordPolicy(input.password, ACCOUNT_USERNAME);
  if (issues.length > 0) {
    throw new ApiError(400, "validation_failed", "Password does not meet the password policy", {
      issues,
    });
  }
  const passwordHash = await hashPassword(input.password, pepperOf(ac), {
    iterations: passwordIterationsOf(ac),
    randomBytes: (n) => ac.ctx.randomBytes(n),
  });
  const { base32 } = generateTotpSecret((n) => ac.ctx.randomBytes(n));
  const ciphertext = await encryptToken(pepperOf(ac), base32);
  putPendingSetup(ac.ctx.sql, {
    passwordHash,
    totpSecretCiphertext: ciphertext,
    nowMs: now,
  });
  audit(ac.ctx, "setup", "auth.setup.start", null, { ip, expiresAt: now + PENDING_SETUP_TTL_MS });
  const body: SetupStartResponse = {
    username: ACCOUNT_USERNAME,
    secret: base32,
    otpauthUrl: otpauthUrl(base32, ACCOUNT_USERNAME),
    expiresAt: now + PENDING_SETUP_TTL_MS,
  };
  return authJsonResponse(body);
}

export async function handleSetupFinish(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const now = ac.ctx.now();
  const ip = clientIp(ac.request);
  if (accountExists(ac.ctx.sql)) {
    throw notFound("setup is not available");
  }
  const rate = checkRateLimit(ac.ctx.sql, `setup:ip:${ip}`, 5, 60_000, now);
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);

  const input = parseWith(setupFinishSchema, rawBody);
  const pending = getPendingSetup(ac.ctx.sql, now);
  if (pending === undefined) {
    audit(ac.ctx, "setup", "auth.setup.failure", null, { ip, reason: "no_pending" });
    throw invalidCredentials();
  }
  let matched: number | null;
  try {
    const secretBytes = base32Decode(
      await decryptToken(pepperOf(ac), pending.totp_secret_ciphertext),
    );
    matched = await verifyTotpCode(secretBytes, input.code, now, null);
  } catch {
    matched = null;
  }
  if (matched === null) {
    audit(ac.ctx, "setup", "auth.setup.failure", null, { ip, reason: "bad_code" });
    ac.ctx.log("warn", "auth.setup_code_rejected", { ip });
    throw invalidCredentials();
  }
  const recoveryCodes = generateRecoveryCodes((n) => ac.ctx.randomBytes(n));
  const recoveryHashes: string[] = [];
  for (const code of recoveryCodes) {
    recoveryHashes.push(await hashRecoveryCode(pepperOf(ac), code));
  }
  const accountId = ac.ctx.uuid();
  ac.ctx.sql.transaction(() => {
    ac.ctx.sql.run(
      "INSERT INTO accounts (id, username, password_hash, totp_secret_ciphertext, totp_last_counter, failed_logins, locked_until, password_changed_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)",
      accountId,
      ACCOUNT_USERNAME,
      pending.password_hash,
      pending.totp_secret_ciphertext,
      matched,
      now,
      now,
    );
    for (const hash of recoveryHashes) {
      ac.ctx.sql.run(
        "INSERT INTO recovery_codes (id, account_id, code_hash, used_at) VALUES (?, ?, ?, NULL)",
        ac.ctx.uuid(),
        accountId,
        hash,
      );
    }
    clearPendingSetup(ac.ctx.sql);
  });
  const session = await createSession(ac.ctx.sql, {
    accountId,
    nowMs: now,
    randomBytes: (n) => ac.ctx.randomBytes(n),
    userAgent: userAgentOf(ac.request),
    ip,
  });
  audit(ac.ctx, ACCOUNT_USERNAME, "auth.setup", accountId, { ip });
  const body: SetupFinishResponse = { ok: true, username: ACCOUNT_USERNAME, recoveryCodes };
  return authJsonResponse(body, {
    cookies: [buildSessionCookie(session.token, ac.ctx.publicUrl)],
  });
}

// --- Login + MFA ------------------------------------------------------------------

export async function handleLogin(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const now = ac.ctx.now();
  const ip = clientIp(ac.request);
  const ipRate = checkRateLimit(ac.ctx.sql, `login:ip:${ip}`, 5, 60_000, now);
  if (ipRate.limited) throw rateLimitedError(ipRate.retryAfterSeconds);
  const globalRate = checkRateLimit(ac.ctx.sql, "login:global", 30, 60_000, now);
  if (globalRate.limited) throw rateLimitedError(globalRate.retryAfterSeconds);

  const input = parseWith(loginSchema, rawBody);
  const username = input.username.trim() || "unknown";
  const account = getAccountByUsername(ac.ctx.sql, username);
  if (account === undefined) {
    // Full dummy PBKDF2 path — no timing oracle for account existence.
    await verifyPassword(
      input.password,
      dummyPasswordHash(passwordIterationsOf(ac)),
      pepperOf(ac),
      passwordIterationsOf(ac),
    );
    audit(ac.ctx, username, "auth.login.failure", null, { ip, username });
    ac.ctx.log("warn", "auth.login.failure", { ip, username });
    throw invalidCredentials();
  }
  if (isAccountLocked(account, now)) {
    const retry = Math.max(1, Math.ceil(((account.locked_until as number) - now) / 1000));
    throw rateLimitedError(retry);
  }
  const verified = await verifyPassword(
    input.password,
    account.password_hash,
    pepperOf(ac),
    passwordIterationsOf(ac),
  );
  if (!verified.ok) {
    failAccountAuth(ac, account, ip, "auth.login.failure");
    ac.ctx.log("warn", "auth.login.failure", { ip, username });
    throw invalidCredentials();
  }
  if (verified.needsUpgrade) {
    const upgraded = await hashPassword(input.password, pepperOf(ac), {
      iterations: passwordIterationsOf(ac),
      randomBytes: (n) => ac.ctx.randomBytes(n),
    });
    ac.ctx.sql.run("UPDATE accounts SET password_hash = ? WHERE id = ?", upgraded, account.id);
  }
  resetAuthFailures(ac.ctx.sql, account.id);
  const challenge = await createMfaChallenge(ac.ctx.sql, {
    accountId: account.id,
    nowMs: now,
    randomBytes: (n) => ac.ctx.randomBytes(n),
  });
  ac.ctx.log("info", "auth.login.password_success", { ip, username: account.username });
  const body: LoginResponse = { ok: true, mfaRequired: true, username: account.username };
  return authJsonResponse(body, {
    cookies: [buildMfaCookie(challenge.token, ac.ctx.publicUrl, challenge.expiresAt - now)],
  });
}

export async function handleMfa(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const now = ac.ctx.now();
  const ip = clientIp(ac.request);
  const rate = checkRateLimit(ac.ctx.sql, `mfa:ip:${ip}`, 10, 60_000, now);
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);

  const input = parseWith(mfaSchema, rawBody);
  const hasCode = input.code !== undefined;
  const hasRecovery = input.recoveryCode !== undefined;
  if (hasCode === hasRecovery) {
    throw new ApiError(400, "validation_failed", "exactly one of code / recoveryCode is required", {
      issues: [{ path: ["code"], message: "provide exactly one of code or recoveryCode" }],
    });
  }
  const token = mfaTokenFromRequest(ac.request, ac.ctx.publicUrl);
  if (token === null) throw invalidCredentials();
  const challenge = await getMfaChallengeByToken(ac.ctx.sql, token, now);
  if (challenge === undefined) throw invalidCredentials();
  const account = getAccountById(ac.ctx.sql, challenge.account_id);
  if (account === undefined) {
    deleteMfaChallenge(ac.ctx.sql, challenge.id_hash);
    throw invalidCredentials();
  }
  if (isAccountLocked(account, now)) {
    const retry = Math.max(1, Math.ceil(((account.locked_until as number) - now) / 1000));
    throw rateLimitedError(retry);
  }

  let ok = false;
  let viaRecovery = false;
  if (hasCode) {
    ok = await verifyAccountTotp(ac, account, input.code as string);
  } else {
    viaRecovery = true;
    ok = await consumeAccountRecoveryCode(ac, account, input.recoveryCode as string, "mfa");
  }
  if (!ok) {
    recordMfaFailure(ac.ctx.sql, challenge.id_hash);
    failAccountAuth(ac, account, ip, "auth.mfa.failure");
    ac.ctx.log("warn", "auth.mfa.failure", { ip, username: account.username });
    throw invalidCredentials();
  }
  deleteMfaChallenge(ac.ctx.sql, challenge.id_hash);
  resetAuthFailures(ac.ctx.sql, account.id);
  // viaRecovery was already audited by consumeAccountRecoveryCode.
  void viaRecovery;
  const session = await createSession(ac.ctx.sql, {
    accountId: account.id,
    nowMs: now,
    randomBytes: (n) => ac.ctx.randomBytes(n),
    userAgent: userAgentOf(ac.request),
    ip,
  });
  audit(ac.ctx, account.username, "auth.login.success", account.id, { ip });
  const body: MfaResponse = { ok: true, username: account.username };
  return authJsonResponse(body, {
    cookies: [
      buildSessionCookie(session.token, ac.ctx.publicUrl),
      clearMfaCookie(ac.ctx.publicUrl),
    ],
  });
}

// --- Logout + break-glass -------------------------------------------------------

export function handleLogout(ac: PanelApiContext): Response {
  const now = ac.ctx.now();
  if (ac.principal.kind === "session") {
    ac.ctx.sql.run(
      "UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL",
      now,
      ac.principal.sessionIdHash,
    );
    audit(ac.ctx, ac.principal.username, "auth.logout", ac.principal.sessionIdHash, {
      ip: clientIp(ac.request),
    });
  }
  const body: LogoutResponse = { ok: true };
  return authJsonResponse(body, {
    cookies: [clearSessionCookie(ac.ctx.publicUrl), clearMfaCookie(ac.ctx.publicUrl)],
  });
}

export async function handleBreakGlassReset(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const now = ac.ctx.now();
  const ip = clientIp(ac.request);
  if (ac.setupToken === "") {
    throw notFound("reset is not available");
  }
  const rate = checkRateLimit(ac.ctx.sql, `setup:ip:${ip}`, 5, 60_000, now);
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);

  const input = parseWith(resetSchema, rawBody);
  const tokenOk = await secureCompareStrings(input.setupToken, ac.setupToken);
  if (!tokenOk) {
    audit(ac.ctx, "setup", "auth.breakglass.failure", null, { ip });
    ac.ctx.log("warn", "auth.breakglass_token_rejected", { ip });
    throw invalidCredentials();
  }
  const previous = getAccount(ac.ctx.sql);
  const actor = previous?.username ?? "setup";
  deleteAllAccountData(ac.ctx.sql);
  audit(ac.ctx, actor, "auth.breakglass_reset", previous?.id ?? null, { ip });
  ac.ctx.log("warn", "auth.breakglass_reset", { ip, hadAccount: previous !== undefined });
  const body: BreakGlassResetResponse = { ok: true, setupRequired: true };
  return authJsonResponse(body, {
    cookies: [clearSessionCookie(ac.ctx.publicUrl), clearMfaCookie(ac.ctx.publicUrl)],
  });
}
