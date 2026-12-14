import type { HubContext } from "../hub/context";
import { decryptToken, encryptToken } from "../security/crypto";

// GitHub installation-token leases (design §4.2/I10). Tokens are stored only
// AES-GCM-encrypted (HKDF key from secrets.pepper, see src/security/crypto.ts).
// Revocation ported from upstream execution-authority/index.ts, with the
// retry cadence specified for ForgeRelay: exponential backoff
// 30s * 2^(attempts-1) after each failed attempt, capped at 10 minutes;
// a lease whose expires_at has passed is simply deleted (the token is dead).

export const LEASE_RETRY_BASE_MS = 30_000;
export const LEASE_RETRY_MAX_MS = 10 * 60_000;

export interface TokenLease {
  executionId: string;
  installationId: number;
  tokenCiphertext: string;
  expiresAt: number;
  revoking: boolean;
  attempts: number;
  nextAttemptAt: number | null;
}

interface LeaseRow {
  execution_id: string;
  installation_id: number;
  token_ciphertext: string;
  expires_at: number;
  revoking: number;
  attempts: number;
  next_attempt_at: number | null;
}

function rowToLease(row: LeaseRow): TokenLease {
  return {
    executionId: row.execution_id,
    installationId: row.installation_id,
    tokenCiphertext: row.token_ciphertext,
    expiresAt: row.expires_at,
    revoking: row.revoking !== 0,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
  };
}

/** F2: lease encryption requires a configured pepper; fail closed. */
function assertPepperConfigured(ctx: HubContext): void {
  if (!ctx.secrets.pepper) {
    throw new Error("hub_secrets_unconfigured: pepper is empty");
  }
}

/** Encrypt and persist a freshly minted token before it enters an agent env. */
export async function createLease(
  ctx: HubContext,
  executionId: string,
  installationId: number,
  token: string,
  expiresAt: number,
): Promise<void> {
  assertPepperConfigured(ctx);
  const ciphertext = await encryptToken(ctx.secrets.pepper, token);
  ctx.sql.run(
    "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at, revoking, attempts, next_attempt_at) " +
      "VALUES (?, ?, ?, ?, 0, 0, NULL) " +
      "ON CONFLICT(execution_id) DO UPDATE SET installation_id = excluded.installation_id, " +
      "token_ciphertext = excluded.token_ciphertext, expires_at = excluded.expires_at, revoking = 0, attempts = 0, next_attempt_at = NULL",
    executionId,
    installationId,
    ciphertext,
    expiresAt,
  );
}

/** Alias. */
export const recordTokenLease = createLease;

export function getLease(ctx: HubContext, executionId: string): TokenLease | undefined {
  const row = ctx.sql.one<LeaseRow>(
    "SELECT execution_id, installation_id, token_ciphertext, expires_at, revoking, attempts, next_attempt_at " +
      "FROM token_leases WHERE execution_id = ?",
    executionId,
  );
  return row === undefined ? undefined : rowToLease(row);
}

export async function decryptLeaseToken(ctx: HubContext, lease: TokenLease): Promise<string> {
  assertPepperConfigured(ctx);
  return decryptToken(ctx.secrets.pepper, lease.tokenCiphertext);
}

/** Mark a lease revoking and due immediately (execution went terminal). */
export function releaseLease(ctx: HubContext, executionId: string): void {
  ctx.sql.run(
    "UPDATE token_leases SET revoking = 1, next_attempt_at = ? WHERE execution_id = ?",
    ctx.now(),
    executionId,
  );
}

/** Alias. */
export const releaseTokenLease = releaseLease;

export function deleteLease(ctx: HubContext, executionId: string): void {
  ctx.sql.run("DELETE FROM token_leases WHERE execution_id = ?", executionId);
}

function backoffMs(attemptsAfterFailure: number): number {
  const exponent = Math.max(0, attemptsAfterFailure - 1);
  return Math.min(LEASE_RETRY_MAX_MS, LEASE_RETRY_BASE_MS * 2 ** exponent);
}

/**
 * Attempt revocation for every lease that is revoking and due.
 * Success (or expiry) deletes the row; failure increments attempts and
 * schedules the next try with exponential backoff (never past expires_at).
 */
export async function runLeaseRevocations(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  const rows = ctx.sql.all<LeaseRow>(
    "SELECT execution_id, installation_id, token_ciphertext, expires_at, revoking, attempts, next_attempt_at " +
      "FROM token_leases WHERE revoking = 1 AND (next_attempt_at IS NULL OR next_attempt_at <= ?) " +
      "ORDER BY COALESCE(next_attempt_at, 0) ASC, execution_id ASC",
    now,
  );
  for (const row of rows) {
    const lease = rowToLease(row);
    if (now >= lease.expiresAt) {
      deleteLease(ctx, lease.executionId);
      continue;
    }
    let revoked = false;
    try {
      const token = await decryptLeaseToken(ctx, lease);
      await ctx.github.revokeToken(token);
      revoked = true;
    } catch (error) {
      ctx.log("warn", "token_lease.revoke_failed", {
        executionId: lease.executionId,
        attempts: lease.attempts + 1,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (revoked) {
      deleteLease(ctx, lease.executionId);
      continue;
    }
    const attempts = lease.attempts + 1;
    const nextAttemptAt = Math.min(lease.expiresAt, ctx.now() + backoffMs(attempts));
    ctx.sql.run(
      "UPDATE token_leases SET attempts = ?, next_attempt_at = ? WHERE execution_id = ?",
      attempts,
      nextAttemptAt,
      lease.executionId,
    );
  }
}

/** Alias. */
export const revokeDueLeases = runLeaseRevocations;
/** Alias. */
export const processLeaseRevocations = runLeaseRevocations;

/** Earliest time the next revocation attempt is due (for alarm scheduling). */
export function nextLeaseTimerAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(COALESCE(next_attempt_at, expires_at)) AS earliest FROM token_leases WHERE revoking = 1",
  );
  if (row === undefined || row.earliest === null) return null;
  return row.earliest;
}
