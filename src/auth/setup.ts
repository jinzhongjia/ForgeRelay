import type { Sql } from "../db/sql";

// Account + first-time setup + lockout (docs/auth-plan.md §4/§5).
//
// There is a single operator account, username `jinzhongjia` (owner
// decision). During the 10-minute setup window the password hash and the
// TOTP secret ciphertext live in the singleton `pending_setup` row; the
// plaintext TOTP secret is returned once by setup/start so the user can
// enroll it in an authenticator app. Once an account exists the setup
// endpoints answer 404 forever — only the break-glass reset (a fresh
// SETUP_TOKEN via POST /panel/api/auth/reset) reopens setup.

export const ACCOUNT_USERNAME = "jinzhongjia";

export const PENDING_SETUP_TTL_MS = 10 * 60 * 1000;
const PENDING_SETUP_ID = "singleton";

export interface AccountRow {
  id: string;
  username: string;
  password_hash: string;
  totp_secret_ciphertext: string;
  totp_last_counter: number | null;
  failed_logins: number;
  locked_until: number | null;
  password_changed_at: number;
  created_at: number;
}

export function getAccount(sql: Sql): AccountRow | undefined {
  return sql.one<AccountRow>("SELECT * FROM accounts ORDER BY created_at ASC LIMIT 1");
}

export function getAccountByUsername(sql: Sql, username: string): AccountRow | undefined {
  return sql.one<AccountRow>("SELECT * FROM accounts WHERE username = ?", username);
}

export function getAccountById(sql: Sql, id: string): AccountRow | undefined {
  return sql.one<AccountRow>("SELECT * FROM accounts WHERE id = ?", id);
}

export function accountExists(sql: Sql): boolean {
  return getAccount(sql) !== undefined;
}

// --- Pending setup --------------------------------------------------------

export interface PendingSetupRow {
  id: string;
  password_hash: string;
  totp_secret_ciphertext: string;
  expires_at: number;
  created_at: number;
}

export function putPendingSetup(
  sql: Sql,
  input: { passwordHash: string; totpSecretCiphertext: string; nowMs: number },
): void {
  sql.run(
    "INSERT INTO pending_setup (id, password_hash, totp_secret_ciphertext, expires_at, created_at) " +
      "VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, " +
      "totp_secret_ciphertext = excluded.totp_secret_ciphertext, expires_at = excluded.expires_at, created_at = excluded.created_at",
    PENDING_SETUP_ID,
    input.passwordHash,
    input.totpSecretCiphertext,
    input.nowMs + PENDING_SETUP_TTL_MS,
    input.nowMs,
  );
}

/** The pending row when present and unexpired (expired rows are deleted). */
export function getPendingSetup(sql: Sql, nowMs: number): PendingSetupRow | undefined {
  const row = sql.one<PendingSetupRow>(
    "SELECT * FROM pending_setup WHERE id = ?",
    PENDING_SETUP_ID,
  );
  if (row === undefined) return undefined;
  if (nowMs >= row.expires_at) {
    sql.run("DELETE FROM pending_setup WHERE id = ?", PENDING_SETUP_ID);
    return undefined;
  }
  return row;
}

export function clearPendingSetup(sql: Sql): void {
  sql.run("DELETE FROM pending_setup WHERE id = ?", PENDING_SETUP_ID);
}

// --- Lockout (§4): after 10 consecutive failures, 1 min doubling to 1 h ---

export const LOCKOUT_THRESHOLD = 10;
export const LOCKOUT_BASE_MS = 60_000;
export const LOCKOUT_MAX_MS = 60 * 60 * 1000;

export function lockDurationMs(failedLogins: number): number {
  if (failedLogins < LOCKOUT_THRESHOLD) return 0;
  const doubling = LOCKOUT_BASE_MS * 2 ** (failedLogins - LOCKOUT_THRESHOLD);
  return Math.min(doubling, LOCKOUT_MAX_MS);
}

export function isAccountLocked(account: Pick<AccountRow, "locked_until">, nowMs: number): boolean {
  return account.locked_until !== null && nowMs < account.locked_until;
}

export interface RecordFailureResult {
  failedLogins: number;
  lockedUntil: number | null;
  /** True only on the failure that newly engages the lock. */
  justLocked: boolean;
}

/**
 * Increment the consecutive-failure counter (password or TOTP failures)
 * and engage/extend the lockout per the doubling schedule. Callers audit
 * when `justLocked` is true.
 */
export function recordAuthFailure(
  sql: Sql,
  account: AccountRow,
  nowMs: number,
): RecordFailureResult {
  const failedLogins = account.failed_logins + 1;
  const duration = lockDurationMs(failedLogins);
  const lockedUntil = duration > 0 ? nowMs + duration : account.locked_until;
  const justLocked =
    duration > 0 && (account.locked_until === null || nowMs >= account.locked_until);
  sql.run(
    "UPDATE accounts SET failed_logins = ?, locked_until = ? WHERE id = ?",
    failedLogins,
    lockedUntil,
    account.id,
  );
  return { failedLogins, lockedUntil, justLocked };
}

/** Reset the failure counter + lock (on any successful authentication step). */
export function resetAuthFailures(sql: Sql, accountId: string): void {
  sql.run("UPDATE accounts SET failed_logins = 0, locked_until = NULL WHERE id = ?", accountId);
}

/** Break-glass support: wipe the account and every credential tied to it. */
export function deleteAllAccountData(sql: Sql): void {
  sql.transaction(() => {
    sql.run("DELETE FROM recovery_codes");
    sql.run("DELETE FROM mfa_challenges");
    sql.run("DELETE FROM sessions");
    sql.run("DELETE FROM api_keys");
    sql.run("DELETE FROM pending_totp");
    sql.run("DELETE FROM accounts");
    sql.run("DELETE FROM pending_setup");
  });
}
