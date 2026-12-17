import { parseScopes } from "./apikeys";
import type { Sql } from "../db/sql";
import { base64urlEncode, hmacSha256Hex } from "../security/crypto";
import {
  DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS,
  DEVICE_TOKEN_EXPIRY_SECONDS,
  effectiveDeviceTokenLifetimeSeconds,
  isAllowedDeviceTokenExpirySeconds,
} from "./expiry";

export {
  DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS,
  DEVICE_TOKEN_EXPIRY_SECONDS,
  effectiveDeviceTokenLifetimeSeconds,
  isAllowedDeviceTokenExpirySeconds,
};

// Device authorization storage + pure logic (spec §1/§2, RFC 8628 style).
// An unenrolled agent calls POST /api/device/code, shows the user_code to
// the human, who approves it in the panel (TOTP-gated), and the agent
// polls POST /api/device/token for a scoped frk_ access token.
//
// Security invariants:
// - ONLY HMAC-SHA256(pepper, code) hashes are stored — never the raw
//   device_code or user_code, never logged, never audited.
// - The user_code alphabet excludes vowels/confusables and is sampled
//   uniformly via rejection sampling (no modulo bias).
// - Rows are single-use: deleted in the same transaction that issues
//   the access token. Expired rows are swept opportunistically here
//   and by retention (src/hub/retention.ts).

export const DEVICE_CODE_PREFIX = "frd_";
export const DEVICE_CODE_BYTES = 32;
export const DEVICE_AUTHORIZATION_TTL_MS = 600_000; // expires_in: 600
export const DEVICE_POLL_INTERVAL_MS = 5_000; // interval: 5
export const DEVICE_SLOW_DOWN_INCREMENT_MS = 5_000;
export const DEVICE_MAX_PENDING = 20;

export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const USER_CODE_LENGTH = 8;

export type DeviceAuthorizationStatus = "pending" | "approved" | "denied";

export interface DeviceAuthorizationRow {
  id: string;
  device_code_hash: string;
  user_code_hash: string;
  client_name: string;
  scopes: string;
  status: DeviceAuthorizationStatus;
  account_id: string | null;
  client_ip: string | null;
  interval_ms: number;
  last_poll_at: number | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  token_lifetime_seconds: number | null;
}

const DEVICE_COLUMNS =
  "id, device_code_hash, user_code_hash, client_name, scopes, status, " +
  "account_id, client_ip, interval_ms, last_poll_at, created_at, expires_at, decided_at, " +
  "token_lifetime_seconds";

// --- Pure helpers ---------------------------------------------------------------

/** `frd_` + 32 random bytes, base64url (43 chars). Returned exactly once. */
export function generateDeviceCode(randomBytes: (n: number) => Uint8Array): string {
  return `${DEVICE_CODE_PREFIX}${base64urlEncode(randomBytes(DEVICE_CODE_BYTES))}`;
}

/**
 * Uniformly sample one alphabet character per accepted byte. Bytes at or
 * above 240 (= 256 - 256 % 20) are rejected so `byte % 20` is unbiased.
 */
function sampleUserCodeChar(randomBytes: (n: number) => Uint8Array): string {
  const limit = 256 - (256 % USER_CODE_ALPHABET.length);
  for (;;) {
    const byte = randomBytes(1)[0] as number;
    if (byte < limit) return USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length] as string;
  }
}

/** 8-char normalized user code (no separator). */
export function generateUserCode(randomBytes: (n: number) => Uint8Array): string {
  let out = "";
  while (out.length < USER_CODE_LENGTH) out += sampleUserCodeChar(randomBytes);
  return out;
}

/** Display form of a normalized user code: `XXXX-XXXX`. */
export function formatUserCode(normalized: string): string {
  return normalized.length === USER_CODE_LENGTH
    ? `${normalized.slice(0, 4)}-${normalized.slice(4)}`
    : normalized;
}

/**
 * Normalize a user-typed code: uppercase, strip spaces and '-', then
 * require exactly 8 alphabet characters. Returns null for anything else
 * (callers answer 400 invalid_user_code). Never throws, never echoes.
 */
export function normalizeUserCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const normalized = input.toUpperCase().replace(/[\s-]/g, "");
  if (normalized.length !== USER_CODE_LENGTH) return null;
  for (const ch of normalized) {
    if (!USER_CODE_ALPHABET.includes(ch)) return null;
  }
  return normalized;
}

/**
 * Validate a client_name: trimmed length 1..64, printable only (no
 * control chars). Returns the trimmed name, or null when invalid.
 */
export function validateClientName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed.length < 1 || trimmed.length > 64) return null;
  // C0 controls, DEL and C1 controls are not printable.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) return null;
  return trimmed;
}

const DEVICE_SCOPES: readonly string[] = ["config:read", "config:write"];

/**
 * Validate requested device scopes. Only two sets are grantable through
 * the device flow: ["config:read"] and ["config:read","config:write"].
 * config:write without config:read, debug:read, unknown scopes and
 * duplicates are rejected. Returns the canonical-ordered scopes.
 */
export function parseDeviceScopes(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const seen = new Set<string>();
  for (const entry of input) {
    if (typeof entry !== "string" || !DEVICE_SCOPES.includes(entry)) return null;
    if (seen.has(entry)) return null;
    seen.add(entry);
  }
  if (!seen.has("config:read")) return null;
  return DEVICE_SCOPES.filter((scope) => seen.has(scope));
}

/** HMAC-SHA256(pepper, device_code) hex — the only stored form. */
export function hashDeviceCode(pepper: string, deviceCode: string): Promise<string> {
  return hmacSha256Hex(pepper, deviceCode);
}

/** HMAC-SHA256(pepper, normalized user code) hex — the only stored form. */
export function hashUserCode(pepper: string, normalizedUserCode: string): Promise<string> {
  return hmacSha256Hex(pepper, normalizedUserCode);
}

/** Parse the JSON scopes column of a stored row (fail-closed to []). */
export function deviceRowScopes(row: Pick<DeviceAuthorizationRow, "scopes">): string[] {
  return parseDeviceScopes(parseScopes(row.scopes)) ?? [];
}

// --- Poll state machine (pure) ----------------------------------------------------

/**
 * The outcome of one token poll against a row, and the row mutation the
 * caller must persist (inside its transaction):
 * - expired_token / access_denied: delete the row.
 * - slow_down: interval_ms += 5000 and last_poll_at = now.
 * - authorization_pending: last_poll_at = now.
 * - approved: issue the token, delete the row (handler's transaction).
 * Expiry wins over every status; a not-yet-due pending poll is slow_down.
 */
export type DevicePollDecision =
  | { kind: "invalid_grant" }
  | { kind: "expired_token" }
  | { kind: "access_denied" }
  | { kind: "slow_down"; intervalMs: number; lastPollAt: number }
  | { kind: "authorization_pending"; lastPollAt: number }
  | { kind: "approved" };

export function evaluateDevicePoll(
  row: DeviceAuthorizationRow | undefined,
  nowMs: number,
): DevicePollDecision {
  if (row === undefined) return { kind: "invalid_grant" };
  if (nowMs >= row.expires_at) return { kind: "expired_token" };
  if (row.status === "denied") return { kind: "access_denied" };
  if (row.status === "approved") return { kind: "approved" };
  if (row.last_poll_at !== null && nowMs - row.last_poll_at < row.interval_ms) {
    return {
      kind: "slow_down",
      intervalMs: row.interval_ms + DEVICE_SLOW_DOWN_INCREMENT_MS,
      lastPollAt: nowMs,
    };
  }
  return { kind: "authorization_pending", lastPollAt: nowMs };
}

// --- Storage ----------------------------------------------------------------------

export interface CreateDeviceAuthorizationInput {
  pepper: string;
  nowMs: number;
  uuid: () => string;
  randomBytes: (n: number) => Uint8Array;
  clientName: string;
  scopes: readonly string[];
  clientIp: string | null;
}

export type CreateDeviceAuthorizationResult =
  | {
      kind: "created";
      deviceCode: string;
      /** Normalized (8 chars, no separator). Format for display only. */
      userCode: string;
      row: DeviceAuthorizationRow;
    }
  | { kind: "too_many_pending" };

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|constraint/iu.test(message);
}

/** Delete every expired row; returns how many were removed. */
export function sweepExpiredDeviceAuthorizations(sql: Sql, nowMs: number): number {
  return sql.run("DELETE FROM device_authorizations WHERE expires_at <= ?", nowMs).changes;
}

/** Live (pending + unexpired) rows, after sweeping expired ones. */
export function countLivePendingDeviceAuthorizations(sql: Sql, nowMs: number): number {
  const row = sql.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM device_authorizations WHERE status = 'pending' AND expires_at > ?",
    nowMs,
  );
  return row?.n ?? 0;
}

/**
 * Create a pending authorization. Sweeps expired rows and enforces the
 * DEVICE_MAX_PENDING live-pending cap in the same transaction as the
 * insert. Hash collisions (astronomically unlikely) retry with fresh
 * codes a few times. Raw codes are returned exactly once, never stored.
 */
export async function createDeviceAuthorization(
  sql: Sql,
  input: CreateDeviceAuthorizationInput,
): Promise<CreateDeviceAuthorizationResult> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const deviceCode = generateDeviceCode(input.randomBytes);
    const userCode = generateUserCode(input.randomBytes);
    const row: DeviceAuthorizationRow = {
      id: input.uuid(),
      device_code_hash: await hashDeviceCode(input.pepper, deviceCode),
      user_code_hash: await hashUserCode(input.pepper, userCode),
      client_name: input.clientName,
      scopes: JSON.stringify([...input.scopes]),
      status: "pending",
      account_id: null,
      client_ip: input.clientIp,
      interval_ms: DEVICE_POLL_INTERVAL_MS,
      last_poll_at: null,
      created_at: input.nowMs,
      expires_at: input.nowMs + DEVICE_AUTHORIZATION_TTL_MS,
      decided_at: null,
      token_lifetime_seconds: null,
    };
    try {
      const outcome = sql.transaction((): "created" | "too_many_pending" => {
        sweepExpiredDeviceAuthorizations(sql, input.nowMs);
        if (countLivePendingDeviceAuthorizations(sql, input.nowMs) >= DEVICE_MAX_PENDING) {
          return "too_many_pending";
        }
        sql.run(
          `INSERT INTO device_authorizations (${DEVICE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row.id,
          row.device_code_hash,
          row.user_code_hash,
          row.client_name,
          row.scopes,
          row.status,
          row.account_id,
          row.client_ip,
          row.interval_ms,
          row.last_poll_at,
          row.created_at,
          row.expires_at,
          row.decided_at,
          row.token_lifetime_seconds,
        );
        return "created";
      });
      if (outcome === "too_many_pending") return { kind: "too_many_pending" };
      return { kind: "created", deviceCode, userCode, row };
    } catch (error) {
      if (isUniqueViolation(error) && attempt < 4) continue;
      throw error;
    }
  }
  // Unreachable: the loop either returns or rethrows.
  throw new Error("device authorization creation failed");
}

export function getDeviceAuthorizationByDeviceCodeHash(
  sql: Sql,
  deviceCodeHash: string,
): DeviceAuthorizationRow | undefined {
  return sql.one<DeviceAuthorizationRow>(
    `SELECT ${DEVICE_COLUMNS} FROM device_authorizations WHERE device_code_hash = ?`,
    deviceCodeHash,
  );
}

export function getDeviceAuthorizationById(
  sql: Sql,
  id: string,
): DeviceAuthorizationRow | undefined {
  return sql.one<DeviceAuthorizationRow>(
    `SELECT ${DEVICE_COLUMNS} FROM device_authorizations WHERE id = ?`,
    id,
  );
}

export function getDeviceAuthorizationByUserCodeHash(
  sql: Sql,
  userCodeHash: string,
): DeviceAuthorizationRow | undefined {
  return sql.one<DeviceAuthorizationRow>(
    `SELECT ${DEVICE_COLUMNS} FROM device_authorizations WHERE user_code_hash = ?`,
    userCodeHash,
  );
}

/**
 * The pending, unexpired row for a user-code hash (panel lookup/approve/
 * deny). Expired rows encountered are deleted; approved/denied rows are
 * invisible here (404 semantics for the panel).
 */
export function findPendingByUserCodeHash(
  sql: Sql,
  userCodeHash: string,
  nowMs: number,
): DeviceAuthorizationRow | undefined {
  const row = getDeviceAuthorizationByUserCodeHash(sql, userCodeHash);
  if (row === undefined) return undefined;
  if (nowMs >= row.expires_at) {
    sql.run("DELETE FROM device_authorizations WHERE id = ?", row.id);
    return undefined;
  }
  if (row.status !== "pending") return undefined;
  return row;
}

export function deleteDeviceAuthorization(sql: Sql, id: string): void {
  sql.run("DELETE FROM device_authorizations WHERE id = ?", id);
}

/** Persist a poll's timing update (pending / slow_down outcomes). */
export function recordDevicePoll(
  sql: Sql,
  id: string,
  patch: { intervalMs?: number; lastPollAt: number },
): void {
  if (patch.intervalMs !== undefined) {
    sql.run(
      "UPDATE device_authorizations SET interval_ms = ?, last_poll_at = ? WHERE id = ?",
      patch.intervalMs,
      patch.lastPollAt,
      id,
    );
  } else {
    sql.run("UPDATE device_authorizations SET last_poll_at = ? WHERE id = ?", patch.lastPollAt, id);
  }
}

/**
 * Mark a row approved for an account. Only a still-pending, unexpired
 * row transitions; returns false otherwise (the caller re-reads state).
 * Runs inside the caller's transaction when wrapped in one.
 */
export function approveDeviceAuthorization(
  sql: Sql,
  id: string,
  accountId: string,
  nowMs: number,
  tokenLifetimeSeconds: number = DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS,
): boolean {
  const result = sql.run(
    "UPDATE device_authorizations SET status = 'approved', account_id = ?, decided_at = ?, " +
      "token_lifetime_seconds = ? WHERE id = ? AND status = 'pending' AND expires_at > ?",
    accountId,
    nowMs,
    tokenLifetimeSeconds,
    id,
    nowMs,
  );
  return result.changes > 0;
}

/** Mark a row denied. Same transition guard as approveDeviceAuthorization. */
export function denyDeviceAuthorization(sql: Sql, id: string, nowMs: number): boolean {
  const result = sql.run(
    "UPDATE device_authorizations SET status = 'denied', decided_at = ? " +
      "WHERE id = ? AND status = 'pending' AND expires_at > ?",
    nowMs,
    id,
    nowMs,
  );
  return result.changes > 0;
}
