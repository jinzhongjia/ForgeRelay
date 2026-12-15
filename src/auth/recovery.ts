import { hmacSha256Hex, timingSafeEqual } from "../security/crypto";
import type { Sql } from "../db/sql";

// Recovery codes (docs/auth-plan.md §3): 10 codes, each 10 random base32
// characters shown grouped as XXXXX-XXXXX, stored only as
// HMAC-SHA256(pepper, normalized code), single use.

export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_CHARS = 10;

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z2-7]/g, "");
}

export function hashRecoveryCode(pepper: string, code: string): Promise<string> {
  return hmacSha256Hex(pepper, normalizeRecoveryCode(code));
}

/**
 * Generate `count` fresh plaintext recovery codes. Callers show them once
 * and store only their HMACs (storeRecoveryCodes). 256 is divisible by the
 * 32-char alphabet, so byte % 32 is unbiased.
 */
export function generateRecoveryCodes(
  randomBytes: (n: number) => Uint8Array,
  count: number = RECOVERY_CODE_COUNT,
): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = randomBytes(RECOVERY_CHARS);
    let raw = "";
    for (const byte of bytes) raw += RECOVERY_ALPHABET[byte % 32];
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

export interface RecoveryCodeDeps {
  uuid: () => string;
  pepper: string;
}

/** Replace all of an account's codes with HMACs of `codes` (fresh rows). */
export async function storeRecoveryCodes(
  sql: Sql,
  deps: RecoveryCodeDeps,
  accountId: string,
  codes: string[],
): Promise<void> {
  sql.run("DELETE FROM recovery_codes WHERE account_id = ?", accountId);
  for (const code of codes) {
    sql.run(
      "INSERT INTO recovery_codes (id, account_id, code_hash, used_at) VALUES (?, ?, ?, NULL)",
      deps.uuid(),
      accountId,
      await hashRecoveryCode(deps.pepper, code),
    );
  }
}

export function deleteRecoveryCodes(sql: Sql, accountId: string): void {
  sql.run("DELETE FROM recovery_codes WHERE account_id = ?", accountId);
}

interface RecoveryRow {
  id: string;
  code_hash: string;
}

/**
 * Consume a recovery code: compares against every unused code for the
 * account in constant time and marks the match used. Returns true exactly
 * once per code. A malformed code (wrong normalized length) never matches.
 */
export async function consumeRecoveryCode(
  sql: Sql,
  pepper: string,
  accountId: string,
  presented: string,
  nowMs: number,
): Promise<boolean> {
  const normalized = normalizeRecoveryCode(presented);
  if (normalized.length !== RECOVERY_CHARS) return false;
  const candidate = await hashRecoveryCode(pepper, presented);
  const rows = sql.all<RecoveryRow>(
    "SELECT id, code_hash FROM recovery_codes WHERE account_id = ? AND used_at IS NULL",
    accountId,
  );
  let matchedId: string | null = null;
  for (const row of rows) {
    if (timingSafeEqual(row.code_hash, candidate)) matchedId = row.id;
  }
  if (matchedId === null) return false;
  sql.run("UPDATE recovery_codes SET used_at = ? WHERE id = ?", nowMs, matchedId);
  return true;
}
