import type { Sql } from "../db/sql";

// Pending TOTP secret for the two-step TOTP reset (docs/auth-plan.md §4
// spirit): POST /account/totp/reset/start verifies the current factors
// and stores a NEW secret here (encrypted at rest with the same
// pepper-derived AES-GCM helper as the active secret in `accounts`),
// returning the plaintext once for enrollment. The active secret keeps
// working until POST /account/totp/reset/confirm verifies a code from
// the pending secret and atomically swaps it in — if the owner never
// confirms (or the pending row expires after 10 minutes), the old
// authenticator is untouched and they cannot be locked out by an
// abandoned reset. One pending row per account; starting again replaces
// it. Expired rows are deleted on read (and by cleanup below).

export const PENDING_TOTP_TTL_MS = 10 * 60 * 1000;

export interface PendingTotpRow {
  account_id: string;
  secret_ciphertext: string;
  expires_at: number;
  created_at: number;
}

/** Store (or replace) the account's pending secret. Returns its expiry. */
export function putPendingTotp(
  sql: Sql,
  input: { accountId: string; secretCiphertext: string; nowMs: number },
): number {
  const expiresAt = input.nowMs + PENDING_TOTP_TTL_MS;
  sql.run(
    "INSERT INTO pending_totp (account_id, secret_ciphertext, expires_at, created_at) " +
      "VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(account_id) DO UPDATE SET secret_ciphertext = excluded.secret_ciphertext, " +
      "expires_at = excluded.expires_at, created_at = excluded.created_at",
    input.accountId,
    input.secretCiphertext,
    expiresAt,
    input.nowMs,
  );
  return expiresAt;
}

/**
 * The account's pending row when present and unexpired. An expired row
 * is deleted (cleanup) and reported as absent, so confirm can never
 * accept a stale pending secret.
 */
export function getPendingTotp(
  sql: Sql,
  accountId: string,
  nowMs: number,
): PendingTotpRow | undefined {
  const row = sql.one<PendingTotpRow>(
    "SELECT * FROM pending_totp WHERE account_id = ?",
    accountId,
  );
  if (row === undefined) return undefined;
  if (nowMs >= row.expires_at) {
    sql.run("DELETE FROM pending_totp WHERE account_id = ?", accountId);
    return undefined;
  }
  return row;
}

export function clearPendingTotp(sql: Sql, accountId: string): void {
  sql.run("DELETE FROM pending_totp WHERE account_id = ?", accountId);
}

/** Delete every expired pending row (single-account system; cheap). */
export function cleanupExpiredPendingTotp(sql: Sql, nowMs: number): void {
  sql.run("DELETE FROM pending_totp WHERE expires_at <= ?", nowMs);
}
