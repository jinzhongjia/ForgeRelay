import { base64urlEncode, randomToken, sha256Hex } from "../security/crypto";
import type { Sql } from "../db/sql";

// Sessions (docs/auth-plan.md §3): 32 random bytes base64url, stored only
// as SHA-256. Idle timeout 12 h (sliding, `last_seen_at` updated at most
// once per minute), absolute 7 days from creation.
//
// Cookies (§3 + task note): prod names carry the `__Host-` prefix with
// Secure; HttpOnly; SameSite=Strict; Path=/ and no Domain. ONLY for local
// http development (PUBLIC_URL starting with http://127.0.0.1 or
// http://localhost) the same names are used WITHOUT `__Host-`/Secure —
// decided by PUBLIC_URL at cookie-build/parse time, never by a request
// header. __Host- requires Secure, which http://127.0.0.1 cannot provide.

export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_MIN_MS = 60_000;
export const SESSION_TOKEN_BYTES = 32;

export const SESSION_COOKIE = "forge_session";
export const MFA_COOKIE = "forge_mfa";

export function isLocalHttpPublicUrl(publicUrl: string): boolean {
  try {
    const url = new URL(publicUrl);
    return (
      url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function cookieName(base: string, publicUrl: string): string {
  return isLocalHttpPublicUrl(publicUrl) ? base : `__Host-${base}`;
}

export function sessionCookieName(publicUrl: string): string {
  return cookieName(SESSION_COOKIE, publicUrl);
}

export function mfaCookieName(publicUrl: string): string {
  return cookieName(MFA_COOKIE, publicUrl);
}

function buildCookie(
  name: string,
  value: string,
  publicUrl: string,
  maxAgeSeconds: number,
): string {
  const local = isLocalHttpPublicUrl(publicUrl);
  const parts = [`${name}=${value}`];
  if (!local) parts.push("Secure");
  parts.push(
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  );
  return parts.join("; ");
}

export function buildSessionCookie(token: string, publicUrl: string): string {
  return buildCookie(sessionCookieName(publicUrl), token, publicUrl, SESSION_ABSOLUTE_MS / 1000);
}

export function buildMfaCookie(token: string, publicUrl: string, ttlMs: number): string {
  return buildCookie(mfaCookieName(publicUrl), token, publicUrl, ttlMs / 1000);
}

export function clearSessionCookie(publicUrl: string): string {
  return buildCookie(sessionCookieName(publicUrl), "", publicUrl, 0);
}

export function clearMfaCookie(publicUrl: string): string {
  return buildCookie(mfaCookieName(publicUrl), "", publicUrl, 0);
}

/** Parse one cookie value from a request by (mode-dependent) name. */
export function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim() === name) {
      const value = trimmed.slice(eq + 1).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}

export function sessionTokenFromRequest(request: Request, publicUrl: string): string | null {
  return cookieValue(request, sessionCookieName(publicUrl));
}

export function mfaTokenFromRequest(request: Request, publicUrl: string): string | null {
  return cookieValue(request, mfaCookieName(publicUrl));
}

/** Storage key for a presented token: SHA-256 hex of the token string. */
export async function hashSessionToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export interface SessionRow {
  id_hash: string;
  account_id: string;
  created_at: number;
  last_seen_at: number;
  idle_expires_at: number;
  expires_at: number;
  revoked_at: number | null;
  user_agent: string | null;
  ip: string | null;
}

export function isSessionRowValid(row: SessionRow, nowMs: number): boolean {
  return row.revoked_at === null && nowMs < row.expires_at && nowMs < row.idle_expires_at;
}

export interface CreateSessionInput {
  accountId: string;
  nowMs: number;
  /** Injectable randomness; defaults to WebCrypto via randomToken helpers. */
  randomBytes?: (n: number) => Uint8Array;
  userAgent?: string | null;
  ip?: string | null;
}

export interface CreatedSession {
  token: string;
  idHash: string;
  expiresAt: number;
  idleExpiresAt: number;
}

export async function createSession(sql: Sql, input: CreateSessionInput): Promise<CreatedSession> {
  // randomToken() uses crypto.getRandomValues directly; when deterministic
  // test randomness is injected, draw the bytes through it instead.
  const token =
    input.randomBytes !== undefined
      ? base64urlEncode(input.randomBytes(SESSION_TOKEN_BYTES))
      : randomToken(SESSION_TOKEN_BYTES);
  const idHash = await hashSessionToken(token);
  const expiresAt = input.nowMs + SESSION_ABSOLUTE_MS;
  const idleExpiresAt = Math.min(input.nowMs + SESSION_IDLE_MS, expiresAt);
  sql.run(
    "INSERT INTO sessions (id_hash, account_id, created_at, last_seen_at, idle_expires_at, expires_at, revoked_at, user_agent, ip) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
    idHash,
    input.accountId,
    input.nowMs,
    input.nowMs,
    idleExpiresAt,
    expiresAt,
    input.userAgent ?? null,
    input.ip ?? null,
  );
  return { token, idHash, expiresAt, idleExpiresAt };
}

/** Look up a session by raw token and validate expiry/revocation (no sliding). */
export async function getSessionByToken(
  sql: Sql,
  token: string,
  nowMs: number,
): Promise<SessionRow | undefined> {
  const idHash = await hashSessionToken(token);
  const row = sql.one<SessionRow>("SELECT * FROM sessions WHERE id_hash = ?", idHash);
  if (row === undefined || !isSessionRowValid(row, nowMs)) return undefined;
  return row;
}

/**
 * Sliding idle refresh: at most once per minute, and never past the
 * absolute expiry. Returns the (possibly updated) row values.
 */
export function touchSession(sql: Sql, row: SessionRow, nowMs: number): SessionRow {
  if (nowMs - row.last_seen_at < SESSION_TOUCH_MIN_MS) return row;
  const idleExpiresAt = Math.min(nowMs + SESSION_IDLE_MS, row.expires_at);
  sql.run(
    "UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id_hash = ?",
    nowMs,
    idleExpiresAt,
    row.id_hash,
  );
  return { ...row, last_seen_at: nowMs, idle_expires_at: idleExpiresAt };
}

export function revokeSession(sql: Sql, idHash: string, nowMs: number): void {
  sql.run(
    "UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL",
    nowMs,
    idHash,
  );
}

/** Revoke every session of the account except `exceptIdHash`. Returns the count. */
export function revokeOtherSessions(
  sql: Sql,
  accountId: string,
  exceptIdHash: string | null,
  nowMs: number,
): number {
  if (exceptIdHash !== null) {
    const result = sql.run(
      "UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND id_hash != ?",
      nowMs,
      accountId,
      exceptIdHash,
    );
    return result.changes;
  }
  const result = sql.run(
    "UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL",
    nowMs,
    accountId,
  );
  return result.changes;
}

export function listSessions(sql: Sql, accountId: string, nowMs: number): SessionRow[] {
  return sql.all<SessionRow>(
    "SELECT * FROM sessions WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? AND idle_expires_at > ? ORDER BY created_at DESC",
    accountId,
    nowMs,
    nowMs,
  );
}

export function getSessionByIdHash(sql: Sql, idHash: string): SessionRow | undefined {
  return sql.one<SessionRow>("SELECT * FROM sessions WHERE id_hash = ?", idHash);
}
