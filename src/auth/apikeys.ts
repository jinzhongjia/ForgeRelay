import { base64urlEncode, hmacSha256Hex } from "../security/crypto";
import type { Sql } from "../db/sql";

// Per-account API keys (docs/auth-plan.md §3): `frk_` + 32 random bytes
// base64url, stored as HMAC-SHA256(pepper, key). `prefix` (first 12
// chars) is display-only. Scopes are a fixed enum — initially only
// `debug:read` — and expiry is required (1–90 days, default 30). Keys are
// shown once at creation and accepted ONLY as Authorization: Bearer on
// GET /panel/api/debug/* (enforced by the API router).

export const API_KEY_PREFIX = "frk_";
export const API_KEY_TOKEN_BYTES = 32;
export const API_KEY_PREFIX_CHARS = 12;
export const API_KEY_SCOPES = ["debug:read"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const API_KEY_DEFAULT_EXPIRY_DAYS = 30;
export const API_KEY_MIN_EXPIRY_DAYS = 1;
export const API_KEY_MAX_EXPIRY_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ApiKeyRow {
  id: string;
  account_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  scopes: string;
  expires_at: number;
  last_used_at: number | null;
  last_used_ip: string | null;
  created_at: number;
  revoked_at: number | null;
}

export function parseScopes(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export function isApiKeyScope(scope: string): scope is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(scope);
}

export interface CreatedApiKey {
  /** Full secret key — returned exactly once, never stored or logged. */
  key: string;
  row: ApiKeyRow;
}

export async function createApiKey(
  sql: Sql,
  input: {
    accountId: string;
    name: string;
    expiresInDays: number;
    nowMs: number;
    pepper: string;
    uuid: () => string;
    randomBytes?: (n: number) => Uint8Array;
  },
): Promise<CreatedApiKey> {
  const bytes =
    input.randomBytes !== undefined
      ? input.randomBytes(API_KEY_TOKEN_BYTES)
      : crypto.getRandomValues(new Uint8Array(API_KEY_TOKEN_BYTES));
  const key = `${API_KEY_PREFIX}${base64urlEncode(bytes)}`;
  const keyHash = await hmacSha256Hex(input.pepper, key);
  const row: ApiKeyRow = {
    id: input.uuid(),
    account_id: input.accountId,
    name: input.name,
    prefix: key.slice(0, API_KEY_PREFIX_CHARS),
    key_hash: keyHash,
    scopes: JSON.stringify([...API_KEY_SCOPES]),
    expires_at: input.nowMs + input.expiresInDays * DAY_MS,
    last_used_at: null,
    last_used_ip: null,
    created_at: input.nowMs,
    revoked_at: null,
  };
  sql.run(
    "INSERT INTO api_keys (id, account_id, name, prefix, key_hash, scopes, expires_at, last_used_at, last_used_ip, created_at, revoked_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.id,
    row.account_id,
    row.name,
    row.prefix,
    row.key_hash,
    row.scopes,
    row.expires_at,
    row.last_used_at,
    row.last_used_ip,
    row.created_at,
    row.revoked_at,
  );
  return { key, row };
}

export function listApiKeys(sql: Sql, accountId: string): ApiKeyRow[] {
  return sql.all<ApiKeyRow>(
    "SELECT * FROM api_keys WHERE account_id = ? ORDER BY created_at DESC",
    accountId,
  );
}

export function getApiKey(sql: Sql, id: string, accountId: string): ApiKeyRow | undefined {
  return sql.one<ApiKeyRow>(
    "SELECT * FROM api_keys WHERE id = ? AND account_id = ?",
    id,
    accountId,
  );
}

export function revokeApiKey(sql: Sql, id: string, accountId: string, nowMs: number): boolean {
  const existing = getApiKey(sql, id, accountId);
  if (existing === undefined || existing.revoked_at !== null) return false;
  sql.run("UPDATE api_keys SET revoked_at = ? WHERE id = ?", nowMs, id);
  return true;
}

/**
 * Authenticate a presented `frk_…` key. Returns the row only when the key
 * exists, is unrevoked and unexpired; records last_used_at/ip on success.
 * The stored value compared is HMAC(pepper, key) — the raw key never
 * touches the database.
 */
export async function authenticateApiKey(
  sql: Sql,
  pepper: string,
  presented: string,
  nowMs: number,
  ip: string,
): Promise<ApiKeyRow | undefined> {
  if (!presented.startsWith(API_KEY_PREFIX)) return undefined;
  const hash = await hmacSha256Hex(pepper, presented);
  const row = sql.one<ApiKeyRow>("SELECT * FROM api_keys WHERE key_hash = ?", hash);
  if (row === undefined) return undefined;
  if (row.revoked_at !== null || nowMs >= row.expires_at) return undefined;
  sql.run(
    "UPDATE api_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ?",
    nowMs,
    ip,
    row.id,
  );
  return { ...row, last_used_at: nowMs, last_used_ip: ip };
}
