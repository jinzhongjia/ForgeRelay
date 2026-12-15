import { z } from "zod";
import {
  API_KEY_DEFAULT_EXPIRY_DAYS,
  API_KEY_MAX_EXPIRY_DAYS,
  API_KEY_MIN_EXPIRY_DAYS,
  createApiKey,
  getApiKey,
  listApiKeys,
  parseScopes,
  revokeApiKey,
} from "../../auth/apikeys";
import { hashPassword, validatePasswordPolicy, verifyPassword } from "../../auth/password";
import { generateRecoveryCodes, hashRecoveryCode } from "../../auth/recovery";
import { clientIp } from "../../auth/ratelimit";
import {
  clearSessionCookie,
  getSessionByIdHash,
  listSessions,
  revokeOtherSessions,
  revokeSession,
} from "../../auth/sessions";
import { getAccountById, resetAuthFailures } from "../../auth/setup";
import { generateTotpSecret, otpauthUrl } from "../../auth/totp";
import { encryptToken } from "../../security/crypto";
import { audit } from "../../hub/audit";
import {
  consumeAccountRecoveryCode,
  failAccountAuth,
  invalidCredentials,
  passwordIterationsOf,
  pepperOf,
  verifyAccountTotp,
} from "./auth";
import { ApiError, authJsonResponse, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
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
  TotpResetResponse,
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
  const isCurrent =
    ac.principal.kind === "session" && ac.principal.sessionIdHash === sessionIdHash;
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

export async function handleChangePassword(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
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
    throw new ApiError(400, "validation_failed", "密码不符合策略", { issues });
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
    failAccountAuth(ac, requireAccount(ac, accountId), clientIp(ac.request), "auth.recovery.regenerate_failure");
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

// --- TOTP reset ---------------------------------------------------------------------

const totpResetSchema = z.strictObject({
  password: z.string().min(1).max(1024),
  code: z.string().min(1).max(64).optional(),
  recoveryCode: z.string().min(1).max(128).optional(),
});

export async function handleResetTotp(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(totpResetSchema, rawBody);
  const hasCode = input.code !== undefined;
  const hasRecovery = input.recoveryCode !== undefined;
  if (hasCode === hasRecovery) {
    throw new ApiError(400, "validation_failed", "exactly one of code / recoveryCode is required", {
      issues: [{ path: ["code"], message: "provide exactly one of code or recoveryCode" }],
    });
  }
  const ip = clientIp(ac.request);
  const account = requireAccount(ac, accountId);
  const verified = await verifyPassword(
    input.password,
    account.password_hash,
    pepperOf(ac),
    passwordIterationsOf(ac),
  );
  if (!verified.ok) {
    failAccountAuth(ac, account, ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }
  let ok: boolean;
  if (hasCode) {
    ok = await verifyAccountTotp(ac, account, input.code as string);
  } else {
    ok = await consumeAccountRecoveryCode(ac, account, input.recoveryCode as string, "totp_reset");
  }
  if (!ok) {
    failAccountAuth(ac, requireAccount(ac, accountId), ip, "auth.totp.reset_failure");
    throw invalidCredentials();
  }
  const { base32 } = generateTotpSecret((n) => ac.ctx.randomBytes(n));
  const ciphertext = await encryptToken(pepperOf(ac), base32);
  const now = ac.ctx.now();
  ac.ctx.sql.run(
    "UPDATE accounts SET totp_secret_ciphertext = ?, totp_last_counter = NULL WHERE id = ?",
    ciphertext,
    accountId,
  );
  // Hardening beyond the spec's minimum: a TOTP reset also signs out
  // every other session (the current one stays).
  const except = ac.principal.kind === "session" ? ac.principal.sessionIdHash : null;
  const revoked = revokeOtherSessions(ac.ctx.sql, accountId, except, now);
  resetAuthFailures(ac.ctx.sql, accountId);
  audit(ac.ctx, username, "auth.totp.reset", accountId, { ip, revokedSessions: revoked });
  const body: TotpResetResponse = {
    username: account.username,
    secret: base32,
    otpauthUrl: otpauthUrl(base32, account.username),
  };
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
  expiresInDays: z
    .number()
    .int()
    .min(API_KEY_MIN_EXPIRY_DAYS)
    .max(API_KEY_MAX_EXPIRY_DAYS)
    .optional(),
});

export async function handleCreateApiKey(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  const input = parseWith(createApiKeySchema, rawBody);
  const account = requireAccount(ac, accountId);
  if (!(await verifyAccountTotp(ac, account, input.code))) {
    failAccountAuth(ac, requireAccount(ac, accountId), clientIp(ac.request), "auth.apikey.create_failure");
    throw invalidCredentials();
  }
  const created = await createApiKey(ac.ctx.sql, {
    accountId,
    name: input.name.trim(),
    expiresInDays: input.expiresInDays ?? API_KEY_DEFAULT_EXPIRY_DAYS,
    nowMs: ac.ctx.now(),
    pepper: pepperOf(ac),
    uuid: () => ac.ctx.uuid(),
    randomBytes: (n) => ac.ctx.randomBytes(n),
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
