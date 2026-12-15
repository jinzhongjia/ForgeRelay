import { base64urlEncode, randomToken, sha256Hex } from "../security/crypto";
import type { Sql } from "../db/sql";

// MFA challenges (docs/auth-plan.md §3): the step between password and
// TOTP. 5-minute lifetime, max 5 TOTP attempts per challenge; the token
// lives in the __Host-forge_mfa cookie and only its SHA-256 is stored.

export const MFA_TTL_MS = 5 * 60 * 1000;
export const MFA_MAX_ATTEMPTS = 5;
export const MFA_TOKEN_BYTES = 32;

export interface MfaChallengeRow {
  id_hash: string;
  account_id: string;
  expires_at: number;
  attempts: number;
}

export interface CreatedMfaChallenge {
  token: string;
  idHash: string;
  expiresAt: number;
}

export async function createMfaChallenge(
  sql: Sql,
  input: {
    accountId: string;
    nowMs: number;
    randomBytes?: (n: number) => Uint8Array;
  },
): Promise<CreatedMfaChallenge> {
  const token =
    input.randomBytes !== undefined
      ? base64urlEncode(input.randomBytes(MFA_TOKEN_BYTES))
      : randomToken(MFA_TOKEN_BYTES);
  const idHash = await sha256Hex(token);
  const expiresAt = input.nowMs + MFA_TTL_MS;
  // A fresh password login supersedes any earlier pending challenge.
  sql.run("DELETE FROM mfa_challenges WHERE account_id = ?", input.accountId);
  sql.run(
    "INSERT INTO mfa_challenges (id_hash, account_id, expires_at, attempts) VALUES (?, ?, ?, 0)",
    idHash,
    input.accountId,
    expiresAt,
  );
  return { token, idHash, expiresAt };
}

export async function getMfaChallengeByToken(
  sql: Sql,
  token: string,
  nowMs: number,
): Promise<MfaChallengeRow | undefined> {
  const idHash = await sha256Hex(token);
  const row = sql.one<MfaChallengeRow>(
    "SELECT * FROM mfa_challenges WHERE id_hash = ?",
    idHash,
  );
  if (row === undefined) return undefined;
  if (nowMs >= row.expires_at) {
    sql.run("DELETE FROM mfa_challenges WHERE id_hash = ?", row.id_hash);
    return undefined;
  }
  return row;
}

export function deleteMfaChallenge(sql: Sql, idHash: string): void {
  sql.run("DELETE FROM mfa_challenges WHERE id_hash = ?", idHash);
}

/**
 * Count a failed MFA attempt. Returns the new attempt count and whether
 * the challenge is now exhausted (deleted; the caller clears the cookie).
 */
export function recordMfaFailure(sql: Sql, idHash: string): { attempts: number; exhausted: boolean } {
  const row = sql.one<MfaChallengeRow>(
    "SELECT * FROM mfa_challenges WHERE id_hash = ?",
    idHash,
  );
  if (row === undefined) return { attempts: MFA_MAX_ATTEMPTS, exhausted: true };
  const attempts = row.attempts + 1;
  if (attempts >= MFA_MAX_ATTEMPTS) {
    sql.run("DELETE FROM mfa_challenges WHERE id_hash = ?", idHash);
    return { attempts, exhausted: true };
  }
  sql.run("UPDATE mfa_challenges SET attempts = ? WHERE id_hash = ?", attempts, idHash);
  return { attempts, exhausted: false };
}
