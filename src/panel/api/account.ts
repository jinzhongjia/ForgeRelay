import { z } from "zod";
import {
  API_KEY_DEFAULT_EXPIRY_SECONDS,
  API_KEY_EXPIRY_SECONDS,
  createApiKey,
  isAllowedApiKeyExpirySeconds,
  getApiKey,
  listApiKeys,
  parseScopes,
  revokeApiKey,
} from "../../auth/apikeys";
import { hashPassword, validatePasswordPolicy, verifyPassword } from "../../auth/password";
import { generateRecoveryCodes, hashRecoveryCode } from "../../auth/recovery";
import {
  cleanupExpiredPendingTotp,
  clearPendingTotp,
  getPendingTotp,
  putPendingTotp,
} from "../../auth/pending-totp";
import { checkRateLimit, clientIp } from "../../auth/ratelimit";
import {
  clearSessionCookie,
  getSessionByIdHash,
  listSessions,
  revokeOtherSessions,
  revokeSession,
} from "../../auth/sessions";
import { getAccountById, isAccountLocked, resetAuthFailures } from "../../auth/setup";
import { base32Decode, generateTotpSecret, otpauthUrl, verifyTotpCode } from "../../auth/totp";
import { decryptToken, encryptToken } from "../../security/crypto";
import { audit } from "../../hub/audit";
import { SUPPORTED_LOCALES, negotiateRequestLocale } from "../../i18n/core/locales";
import { i18nPreferenceSnapshot, writeI18nPreferences } from "../../i18n/preferences";
import {
  consumeAccountRecoveryCode,
  failAccountAuth,
  invalidCredentials,
  passwordIterationsOf,
  pepperOf,
  rateLimitedError,
  verifyAccountTotp,
} from "./auth";
import {
  ApiError,
  authJsonResponse,
  jsonResponse,
  notFound,
  parseWith,
  type PanelApiContext,
} from "./http";
import type {
  ApiKeyItem,
  ApiKeysResponse,
  ChangePasswordResponse,
  CreateApiKeyResponse,
  RegenerateRecoveryCodesResponse,
  RevokeApiKeyResponse,
  RevokeOtherSessionsResponse,
  RevokeSessionResponse,
  SessionItem,
  SessionsResponse,
  TotpResetConfirmResponse,
  TotpResetStartResponse,
  UpdateLocaleResponse,
} from "./types";

// Account endpoints (docs/auth-plan.md §4): everything here requires a
// session (the router enforces it) and the mutation CSRF gate. Sensitive
// operations additionally require a fresh TOTP code (replay-protected) or
// a recovery code, and every write is audited with the session username.

const emptySchema = z.strictObject({});

function requireSessionAccount(ac: PanelApiContext): { accountId: string; username: string } {
  if (ac.principal.kind !== "session") throw invalidCredentials();
  return { accountId: ac.principal.accountId, username: ac.principal.username };
}

function requireAccount(ac: PanelApiContext, accountId: string) {
  const account = getAccountById(ac.ctx.sql, accountId);
  if (account === undefined) throw notFound("account not found");
  return account;
}

// --- Locale preferences -----------------------------------------------------------

const updateLocaleSchema = z.strictObject({
  panelLocale: z.union([z.literal("system"), z.enum(SUPPORTED_LOCALES)]),
  githubLocale: z.enum(SUPPORTED_LOCALES),
});

export function handleUpdateLocale(ac: PanelApiContext, rawBody: unknown): Response {
  const { username } = requireSessionAccount(ac);
  const input = parseWith(updateLocaleSchema, rawBody);
  writeI18nPreferences(ac.ctx.sql, {
    panelPreference: input.panelLocale,
    githubLocale: input.githubLocale,
  });
  audit(ac.ctx, username, "account.locale.update", null, {
    ip: clientIp(ac.request),
    panelLocale: input.panelLocale,
    githubLocale: input.githubLocale,
  });
  const body: UpdateLocaleResponse = {
    ok: true,
    i18n: i18nPreferenceSnapshot(
      ac.ctx.sql,
      negotiateRequestLocale(
        ac.request.headers.get("x-forge-locale"),
        ac.request.headers.get("accept-language"),
      ),
    ),
  };
  return jsonResponse(body);
}

// --- Sessions -------------------------------------------------------------------

export function handleListSessions(ac: PanelApiContext): Response {
  const { accountId } = requireSessionAccount(ac);
  const now = ac.ctx.now();
  const currentIdHash = ac.principal.kind === "session" ? ac.principal.sessionIdHash : null;
  const sessions: SessionItem[] = listSessions(ac.ctx.sql, accountId, now).map((row) => ({
    id: row.id_hash,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    idleExpiresAt: row.idle_expires_at,
    expiresAt: row.expires_at,
    ip: row.ip,
    userAgent: row.user_agent,
    current: row.id_hash === currentIdHash,
  }));
  const body: SessionsResponse = { sessions };
  return jsonResponse(body);
}

export function handleRevokeSession(
  ac: PanelApiContext,
  sessionIdHash: string,
  rawBody: unknown,
): Response {
  const { accountId, username } = requireSessionAccount(ac);
  parseWith(emptySchema, rawBody);
  const row = getSessionByIdHash(ac.ctx.sql, sessionIdHash);
  if (row === undefined || row.account_id !== accountId || row.revoked_at !== null) {
    throw notFound("session not found");
  }
  revokeSession(ac.ctx.sql, sessionIdHash, ac.ctx.now());
  audit(ac.ctx, username, "auth.session.revoke", sessionIdHash, { ip: clientIp(ac.request) });
  const isCurrent = ac.principal.kind === "session" && ac.principal.sessionIdHash === sessionIdHash;
  const body: RevokeSessionResponse = { ok: true };
  return authJsonResponse(
    body,
    isCurrent ? { cookies: [clearSessionCookie(ac.ctx.publicUrl)] } : {},
  );
}

export function handleRevokeOtherSessions(ac: PanelApiContext, rawBody: unknown): Response {
  const { accountId, username } = requireSessionAccount(ac);
  parseWith(emptySchema, rawBody);
  const except = ac.principal.kind === "session" ? ac.principal.sessionIdHash : null;
  const revoked = revokeOtherSessions(ac.ctx.sql, accountId, except, ac.ctx.now());
  audit(ac.ctx, username, "auth.session.revoke_others", accountId, {
    ip: clientIp(ac.request),
    revoked,
  });
  const body: RevokeOtherSessionsResponse = { ok: true, revoked };
  return jsonResponse(body);
}

// --- Password change --------------------------------------------------------------

const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().min(1).max(1024),
  code: z.string().min(1).max(64),
});

export async function handleChangePassword(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(changePasswordSchema, rawBody);
  const ip = clientIp(ac.request);
  const account = requireAccount(ac, accountId);
  const verified = await verifyPassword(
    input.currentPassword,
    account.password_hash,
    pepperOf(ac),
    passwordIterationsOf(ac),
  );
  if (!verified.ok) {
    failAccountAuth(ac, account, ip, "auth.password.change_failure");
    throw invalidCredentials();
  }
  if (!(await verifyAccountTotp(ac, account, input.code))) {
    failAccountAuth(ac, requireAccount(ac, accountId), ip, "auth.password.change_failure");
    throw invalidCredentials();
  }
  const issues = validatePasswordPolicy(input.newPassword, account.username);
  if (issues.length > 0) {
    throw new ApiError(400, "validation_failed", "Password does not meet the password policy", {
      issues,
    });
  }
  const newHash = await hashPassword(input.newPassword, pepperOf(ac), {
    iterations: passwordIterationsOf(ac),
    randomBytes: (n) => ac.ctx.randomBytes(n),
  });
  const now = ac.ctx.now();
  ac.ctx.sql.run(
    "UPDATE accounts SET password_hash = ?, password_changed_at = ? WHERE id = ?",
    newHash,
    now,
    accountId,
  );
  const except = ac.principal.kind === "session" ? ac.principal.sessionIdHash : null;
  const revoked = revokeOtherSessions(ac.ctx.sql, accountId, except, now);
  resetAuthFailures(ac.ctx.sql, accountId);
  audit(ac.ctx, username, "auth.password.change", accountId, { ip, revokedSessions: revoked });
  const body: ChangePasswordResponse = { ok: true };
  return jsonResponse(body);
}

// --- Recovery codes ---------------------------------------------------------------

const regenerateSchema = z.strictObject({
  code: z.string().min(1).max(64),
});

export async function handleRegenerateRecoveryCodes(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(regenerateSchema, rawBody);
  const account = requireAccount(ac, accountId);
  if (!(await verifyAccountTotp(ac, account, input.code))) {
    failAccountAuth(
      ac,
      requireAccount(ac, accountId),
      clientIp(ac.request),
      "auth.recovery.regenerate_failure",
    );
    throw invalidCredentials();
  }
  const codes = generateRecoveryCodes((n) => ac.ctx.randomBytes(n));
  const hashes: string[] = [];
  for (const code of codes) hashes.push(await hashRecoveryCode(pepperOf(ac), code));
  ac.ctx.sql.transaction(() => {
    ac.ctx.sql.run("DELETE FROM recovery_codes WHERE account_id = ?", accountId);
    for (const hash of hashes) {
      ac.ctx.sql.run(
        "INSERT INTO recovery_codes (id, account_id, code_hash, used_at) VALUES (?, ?, ?, NULL)",
        ac.ctx.uuid(),
        accountId,
        hash,
      );
    }
  });
  resetAuthFailures(ac.ctx.sql, accountId);
  audit(ac.ctx, username, "auth.recovery.regenerate", accountId, { ip: clientIp(ac.request) });
  const body: RegenerateRecoveryCodesResponse = { recoveryCodes: codes };
  return jsonResponse(body);
}

// --- TOTP reset (two-step) --------------------------------------------------------
//
// The previous one-shot reset swapped the active secret immediately: an
// owner who failed to enroll the new secret was locked out of the old
// authenticator at once. Now:
//   start   — verify password + current TOTP (or a recovery code), then
//             store a PENDING secret (encrypted, 10-minute expiry, one
//             per account; starting again replaces it) and return it
//             once for enrollment. The ACTIVE secret is untouched, so
//             the old authenticator keeps working until confirm. A
//             recovery code is consumed only when every factor checks
//             out and the pending row is created — a wrong password (or
//             a wrong recovery code) never burns one.
//   confirm — verify a code minted from the PENDING secret (±1 window).
//             On success, atomically swap it in as the active secret
//             with totp_last_counter = the matched counter (so the
//             confirm code itself can never be replayed at login),
//             delete the pending row, revoke all OTHER sessions, and
//             audit `auth.totp.reset`. Wrong/expired/replayed confirms
//             leave the active secret exactly as it was.
// Both steps share the login-factor protections: the MFA per-IP rate
// limit bucket (`mfa:ip:…`, 10/min — so the reset endpoints cannot be
// used for TOTP guesses beyond the login MFA budget), the account
// lockout check up front, and lockout-counted failures via
// failAccountAuth. Expired pending rows are deleted on read.

const totpResetStartSchema = z.strictObject({
  password: z.string().min(1).max(1024),
  code: z.string().min(1).max(64).optional(),
  recoveryCode: z.string().min(1).max(128).optional(),
});

const totpResetConfirmSchema = z.strictObject({
  code: z.string().min(1).max(64),
});

/** Same per-IP budget as the login MFA step (shared bucket, see above). */
function checkTotpResetRateLimit(ac: PanelApiContext): void {
  const rate = checkRateLimit(
    ac.ctx.sql,
    `mfa:ip:${clientIp(ac.request)}`,
    10,
    60_000,
    ac.ctx.now(),
  );
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);
}

function throwIfAccountLocked(ac: PanelApiContext, accountId: string): void {
  const account = requireAccount(ac, accountId);
  if (isAccountLocked(account, ac.ctx.now())) {
    const retry = Math.max(1, Math.ceil(((account.locked_until as number) - ac.ctx.now()) / 1000));
    throw rateLimitedError(retry);
  }
}

export async function handleTotpResetStart(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(totpResetStartSchema, rawBody);
  const hasCode = input.code !== undefined;
  const hasRecovery = input.recoveryCode !== undefined;
  if (hasCode === hasRecovery) {
    throw new ApiError(400, "validation_failed", "exactly one of code / recoveryCode is required", {
      issues: [{ path: ["code"], message: "provide exactly one of code or recoveryCode" }],
    });
  }
  const ip = clientIp(ac.request);
  const now = ac.ctx.now();
  checkTotpResetRateLimit(ac);
  throwIfAccountLocked(ac, accountId);
  cleanupExpiredPendingTotp(ac.ctx.sql, now);
  const account = requireAccount(ac, accountId);
  const verified = await verifyPassword(
    input.password,
    account.password_hash,
    pepperOf(ac),
    passwordIterationsOf(ac),
  );
  if (!verified.ok) {
    // Recovery codes are deliberately NOT touched before this point, so
    // a wrong password can never burn one.
    failAccountAuth(ac, account, ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }
  // Generate + encrypt the pending secret BEFORE the second factor is
  // checked, so a recovery code is consumed only when the start is
  // actually about to succeed (its consumption is the last step before
  // the pending row is written).
  const { base32 } = generateTotpSecret((n) => ac.ctx.randomBytes(n));
  const ciphertext = await encryptToken(pepperOf(ac), base32);
  let ok: boolean;
  if (hasCode) {
    ok = await verifyAccountTotp(ac, account, input.code as string);
  } else {
    // consumeAccountRecoveryCode marks the code used (and audits
    // auth.recovery.use) only on a match.
    ok = await consumeAccountRecoveryCode(ac, account, input.recoveryCode as string, "totp_reset");
  }
  if (!ok) {
    failAccountAuth(ac, requireAccount(ac, accountId), ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }
  const expiresAt = putPendingTotp(ac.ctx.sql, {
    accountId,
    secretCiphertext: ciphertext,
    nowMs: now,
  });
  resetAuthFailures(ac.ctx.sql, accountId);
  audit(ac.ctx, username, "auth.totp.reset_start", accountId, { ip, expiresAt });
  const body: TotpResetStartResponse = {
    username: account.username,
    secret: base32,
    otpauthUrl: otpauthUrl(base32, account.username),
    expiresAt,
  };
  return jsonResponse(body);
}

export async function handleTotpResetConfirm(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(totpResetConfirmSchema, rawBody);
  const ip = clientIp(ac.request);
  const now = ac.ctx.now();
  checkTotpResetRateLimit(ac);
  throwIfAccountLocked(ac, accountId);
  const account = requireAccount(ac, accountId);

  // getPendingTotp deletes (cleans up) an expired row and reports it as
  // absent, so an expired pending secret can never be confirmed.
  const pending = getPendingTotp(ac.ctx.sql, accountId, now);
  if (pending === undefined) {
    failAccountAuth(ac, account, ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }
  let matched: number | null;
  try {
    const secretBytes = base32Decode(await decryptToken(pepperOf(ac), pending.secret_ciphertext));
    // ±1 window against the PENDING secret; replay protection comes
    // from setting totp_last_counter = matched on swap (below) plus
    // deleting the pending row, so this code can never be used again.
    matched = await verifyTotpCode(secretBytes, input.code, now, null);
  } catch {
    matched = null;
  }
  if (matched === null) {
    failAccountAuth(ac, requireAccount(ac, accountId), ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }

  // Atomic swap: re-check the pending row inside the transaction (a
  // concurrent confirm that already swapped it must not re-apply the
  // same code), promote ciphertext + matched counter, delete the
  // pending row, revoke every OTHER session, clear lockout state.
  const except = ac.principal.kind === "session" ? ac.principal.sessionIdHash : null;
  let revoked = 0;
  let swapped = false;
  ac.ctx.sql.transaction(() => {
    const still = getPendingTotp(ac.ctx.sql, accountId, now);
    if (still === undefined || still.secret_ciphertext !== pending.secret_ciphertext) return;
    ac.ctx.sql.run(
      "UPDATE accounts SET totp_secret_ciphertext = ?, totp_last_counter = ? WHERE id = ?",
      pending.secret_ciphertext,
      matched,
      accountId,
    );
    clearPendingTotp(ac.ctx.sql, accountId);
    revoked = revokeOtherSessions(ac.ctx.sql, accountId, except, now);
    resetAuthFailures(ac.ctx.sql, accountId);
    swapped = true;
  });
  if (!swapped) {
    failAccountAuth(ac, requireAccount(ac, accountId), ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }
  audit(ac.ctx, username, "auth.totp.reset", accountId, { ip, revokedSessions: revoked });
  const body: TotpResetConfirmResponse = { ok: true, username: account.username };
  return jsonResponse(body);
}

// --- API keys -----------------------------------------------------------------------

function toApiKeyItem(item: import("../../auth/apikeys").ApiKeyRow): ApiKeyItem {
  return {
    id: item.id,
    name: item.name,
    prefix: item.prefix,
    scopes: parseScopes(item.scopes),
    expiresAt: item.expires_at,
    lastUsedAt: item.last_used_at,
    lastUsedIp: item.last_used_ip,
    createdAt: item.created_at,
    revokedAt: item.revoked_at,
  };
}

export function handleListApiKeys(ac: PanelApiContext): Response {
  const { accountId } = requireSessionAccount(ac);
  const body: ApiKeysResponse = {
    apiKeys: listApiKeys(ac.ctx.sql, accountId).map(toApiKeyItem),
  };
  return jsonResponse(body);
}

const createApiKeySchema = z.strictObject({
  name: z.string().min(1).max(100),
  code: z.string().min(1).max(64),
  expiresInSeconds: z
    .number()
    .int()
    .refine(isAllowedApiKeyExpirySeconds, {
      message: `expiresInSeconds must be one of ${API_KEY_EXPIRY_SECONDS.join(", ")}`,
    })
    .optional(),
});

export async function handleCreateApiKey(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(createApiKeySchema, rawBody);
  const account = requireAccount(ac, accountId);
  if (!(await verifyAccountTotp(ac, account, input.code))) {
    failAccountAuth(
      ac,
      requireAccount(ac, accountId),
      clientIp(ac.request),
      "auth.apikey.create_failure",
    );
    throw invalidCredentials();
  }
  // Explicitly debug:read ONLY (spec §1): config:read/config:write keys
  // must never be minted from the account page — they exist only via the
  // human-approved device flow (POST /api/device/token).
  const created = await createApiKey(ac.ctx.sql, {
    accountId,
    name: input.name.trim(),
    expiresInSeconds: input.expiresInSeconds ?? API_KEY_DEFAULT_EXPIRY_SECONDS,
    nowMs: ac.ctx.now(),
    pepper: pepperOf(ac),
    uuid: () => ac.ctx.uuid(),
    randomBytes: (n) => ac.ctx.randomBytes(n),
    scopes: ["debug:read"],
  });
  resetAuthFailures(ac.ctx.sql, accountId);
  audit(ac.ctx, username, "auth.apikey.create", created.row.id, {
    ip: clientIp(ac.request),
    prefix: created.row.prefix,
    name: created.row.name,
    scopes: parseScopes(created.row.scopes),
    expiresAt: created.row.expires_at,
  });
  const body: CreateApiKeyResponse = {
    ok: true,
    apiKey: created.key,
    id: created.row.id,
    prefix: created.row.prefix,
    name: created.row.name,
    scopes: parseScopes(created.row.scopes),
    expiresAt: created.row.expires_at,
    createdAt: created.row.created_at,
  };
  return jsonResponse(body);
}

export function handleRevokeApiKey(
  ac: PanelApiContext,
  apiKeyId: string,
  rawBody: unknown,
): Response {
  const { accountId, username } = requireSessionAccount(ac);
  parseWith(emptySchema, rawBody);
  const existing = getApiKey(ac.ctx.sql, apiKeyId, accountId);
  if (existing === undefined) throw notFound("api key not found");
  if (!revokeApiKey(ac.ctx.sql, apiKeyId, accountId, ac.ctx.now())) {
    throw notFound("api key not found");
  }
  audit(ac.ctx, username, "auth.apikey.revoke", apiKeyId, {
    ip: clientIp(ac.request),
    prefix: existing.prefix,
  });
  const body: RevokeApiKeyResponse = { ok: true, id: apiKeyId };
  return jsonResponse(body);
}
