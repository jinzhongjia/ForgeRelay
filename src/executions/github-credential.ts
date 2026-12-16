import type { HubContext } from "../hub/context";
import { timingSafeEqual } from "../security/crypto";
import { checkRateLimit } from "../auth/ratelimit";
import { deriveCompletionToken } from "./completion";
import {
  createLease,
  decryptLeaseToken,
  deleteLease,
  getLease,
  releaseLease,
  type TokenLease,
} from "./leases";
import { getExecution, isTerminalExecutionStatus, type ExecutionRecord } from "./lifecycle";
import { getAgentSessionById, listSessionExecutions } from "./sessions";

// On-demand GitHub credentials for agents (issue #26 phases 1+2):
// POST /agent-executions/{id}/github-credential and
// POST /agent-sessions/{id}/github-credential return a fresh, scoped App
// installation token in git credential format (`username=x-access-token`
// / `password=<token>`), so git/gh in the agent never has to rely on the
// 1-hour initial GH_TOKEN or on the device owner's personal credentials.
//
// Auth is a Bearer capability HMAC-derived from COMPLETION_SECRET under
// its own labels (`github-credential:execution:<id>` /
// `github-credential:session:<id>`) — the MCP completion capability is a
// different label and is NOT accepted here (and vice versa). Nothing is
// stored for the capability. Repository, installation and permissions
// come ONLY from server state (the run row + the execution's frozen
// launch intent); any request body is ignored entirely.
//
// Tokens are handed out only while the target execution is live and its
// run is live. A lease with >10 minutes left is reused (decrypted); a
// mint (or replacement) is lease-stored BEFORE the token is returned,
// liveness is re-checked after every await, and a token minted for an
// execution that finished meanwhile is revoked rather than handed out.
// Concurrent requests for one execution share a single mint (in-memory
// single flight). Logs carry ids and outcomes only — never tokens or
// capabilities.

export type GitHubCredentialScope =
  { kind: "execution"; id: string } | { kind: "session"; id: string };

export const GITHUB_CREDENTIAL_FRESH_MS = 10 * 60_000;
export const GITHUB_CREDENTIAL_RATE_LIMIT_PER_MIN = 30;

const RUN_LIVE_STATUSES = new Set(["accepted", "queued", "running"]);
const PERMISSION_LEVELS = new Set(["read", "write", "admin"]);

interface RunCredentialRow {
  id: string;
  status: string;
  repo_full_name: string;
  installation_id: number;
}

class CredentialMintError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = "CredentialMintError";
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Capability derive / verify (own labels; nothing stored)
// ---------------------------------------------------------------------------

function credentialLabel(scope: GitHubCredentialScope): string {
  return scope.kind === "session"
    ? `github-credential:session:${scope.id}`
    : `github-credential:execution:${scope.id}`;
}

export async function deriveGitHubCredentialToken(
  secret: string,
  scope: GitHubCredentialScope,
): Promise<string> {
  return deriveCompletionToken(secret, credentialLabel(scope));
}

export async function verifyGitHubCredentialToken(
  secret: string,
  scope: GitHubCredentialScope,
  token: string,
): Promise<boolean> {
  if (token === "" || !secret) return false;
  const expected = await deriveGitHubCredentialToken(secret, scope);
  return timingSafeEqual(token, expected);
}

export function githubCredentialPath(scope: GitHubCredentialScope): string {
  return scope.kind === "session"
    ? `/agent-sessions/${encodeURIComponent(scope.id)}/github-credential`
    : `/agent-executions/${encodeURIComponent(scope.id)}/github-credential`;
}

export function githubCredentialUrl(publicBaseUrl: string, scope: GitHubCredentialScope): string {
  const base = publicBaseUrl.replace(/\/+$/u, "");
  return `${base}${githubCredentialPath(scope)}`;
}

// ---------------------------------------------------------------------------
// Frozen github intent
// ---------------------------------------------------------------------------

export type InstallationPermissionLevel = "read" | "write";

/**
 * Single shared mapping from authored/frozen GitHub permission levels to
 * installation-token permissions, used both by the dispatcher at mint time
 * and by the credential endpoint: `read` -> `read`, everything else
 * (`write`, `admin`) -> `write`.
 */
export function toInstallationPermissions(
  permissions: Readonly<Record<string, string>>,
): Record<string, InstallationPermissionLevel> {
  const out: Record<string, InstallationPermissionLevel> = {};
  for (const [name, level] of Object.entries(permissions)) {
    out[name] = level === "read" ? "read" : "write";
  }
  return out;
}

/**
 * The execution's frozen `github.permissions` intent, or null when the
 * execution has no github block (or no readable non-empty permissions
 * object — an empty object must not request all installation permissions).
 */
export function githubPermissionsFromIntent(
  intent: Readonly<Record<string, unknown>>,
): Record<string, string> | null {
  const github = intent["github"];
  if (typeof github !== "object" || github === null || Array.isArray(github)) return null;
  const permissions = (github as Record<string, unknown>)["permissions"];
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
    return null;
  }
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(permissions as Record<string, unknown>)) {
    if (typeof level === "string" && PERMISSION_LEVELS.has(level)) out[name] = level;
  }
  // Empty permissions would ask GitHub for the installation's full default
  // permission set — fail closed instead (403 at the endpoint).
  return Object.keys(out).length === 0 ? null : out;
}

// ---------------------------------------------------------------------------
// Responses (every response is no-store; errors are generic)
// ---------------------------------------------------------------------------

function noStoreHeaders(extra?: Record<string, string>): Record<string, string> {
  return { "cache-control": "no-store", ...(extra ?? {}) };
}

function errorResponse(status: number, code: string, extra?: Record<string, string>): Response {
  return Response.json({ error: code }, { status, headers: noStoreHeaders(extra) });
}

function credentialResponse(token: string): Response {
  return new Response(`username=x-access-token\npassword=${token}\n`, {
    status: 200,
    headers: noStoreHeaders({ "content-type": "text/plain; charset=utf-8" }),
  });
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? undefined;
  if (header === undefined) return undefined;
  const match = /^Bearer ([^\s]+)$/u.exec(header);
  return match?.[1];
}

function logOutcome(
  ctx: HubContext,
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  // Ids and outcomes only — never tokens, capabilities or error bodies.
  ctx.log(level, event, fields);
}

// ---------------------------------------------------------------------------
// Target resolution + liveness
// ---------------------------------------------------------------------------

function runRow(ctx: HubContext, runId: string): RunCredentialRow | undefined {
  return ctx.sql.one<RunCredentialRow>(
    "SELECT id, status, repo_full_name, installation_id FROM trigger_runs WHERE id = ?",
    runId,
  );
}

function daemonIsLive(ctx: HubContext, daemonId: string): boolean {
  const row = ctx.sql.one<{ status: string }>("SELECT status FROM daemons WHERE id = ?", daemonId);
  return row?.status === "active";
}

function isLive(ctx: HubContext, execution: ExecutionRecord): boolean {
  if (isTerminalExecutionStatus(execution.status)) return false;
  const run = runRow(ctx, execution.runId);
  if (run === undefined || !RUN_LIVE_STATUSES.has(run.status)) return false;
  return daemonIsLive(ctx, execution.daemonId);
}

type TargetResult =
  | {
      ok: true;
      execution: ExecutionRecord;
      run: RunCredentialRow;
      permissions: Record<string, string>;
    }
  | { ok: false; status: number; code: string };

function resolveTarget(
  ctx: HubContext,
  scope: GitHubCredentialScope,
  scopedExecution: ExecutionRecord | undefined,
): TargetResult {
  let execution: ExecutionRecord | undefined;
  if (scope.kind === "execution") {
    execution = scopedExecution;
  } else {
    // Newest live (non-terminal, run live) execution in the session.
    const rows = listSessionExecutions(ctx, scope.id);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const candidate = getExecution(ctx, rows[i]!.id);
      if (candidate !== undefined && isLive(ctx, candidate)) {
        execution = candidate;
        break;
      }
    }
  }
  if (execution === undefined || !isLive(ctx, execution)) {
    return { ok: false, status: 409, code: "conflict" };
  }
  const permissions = githubPermissionsFromIntent(execution.launchIntent);
  if (permissions === null) {
    return { ok: false, status: 403, code: "forbidden" };
  }
  const run = runRow(ctx, execution.runId);
  if (run === undefined) return { ok: false, status: 409, code: "conflict" };
  return { ok: true, execution, run, permissions };
}

function stillLive(ctx: HubContext, executionId: string): boolean {
  const current = getExecution(ctx, executionId);
  return current !== undefined && isLive(ctx, current);
}

// ---------------------------------------------------------------------------
// Lease reuse across the execution and its session siblings
// ---------------------------------------------------------------------------

interface LeaseCandidate {
  lease: TokenLease;
  ownerExecutionId: string;
}

function findLeaseCandidate(
  ctx: HubContext,
  execution: ExecutionRecord,
): LeaseCandidate | undefined {
  const direct = getLease(ctx, execution.id);
  if (direct !== undefined) return { lease: direct, ownerExecutionId: execution.id };
  if (execution.agentSessionId === null) return undefined;
  // A steered/continued turn shares the creating execution's lease: look
  // at the session's executions newest-first for a held (non-revoking)
  // lease. Revoking rows are being killed — never hand those out.
  const rows = listSessionExecutions(ctx, execution.agentSessionId);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]!.id === execution.id) continue;
    const lease = getLease(ctx, rows[i]!.id);
    if (lease !== undefined && !lease.revoking) {
      return { lease, ownerExecutionId: rows[i]!.id };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Single-flight mint + store + revoke-old
// ---------------------------------------------------------------------------

const inFlightMints = new Map<string, Promise<string>>();

/** Test helper: drop all single-flight state. */
export function __resetGitHubCredentialFlightsForTests(): void {
  inFlightMints.clear();
}

async function revokeBestEffort(
  ctx: HubContext,
  token: string,
  fields: Record<string, unknown>,
  failureEvent: string,
): Promise<boolean> {
  try {
    await ctx.github.revokeToken(token);
    return true;
  } catch {
    logOutcome(ctx, "warn", failureEvent, { ...fields, outcome: "revoke_failed" });
    return false;
  }
}

interface MintParams {
  executionId: string;
  sessionId: string | null;
  installationId: number;
  repo: string;
  permissions: Record<string, InstallationPermissionLevel>;
}

function leaseToReplace(
  ctx: HubContext,
  params: MintParams,
): { ownerExecutionId: string; lease: TokenLease } | undefined {
  const direct = getLease(ctx, params.executionId);
  if (direct !== undefined) return { ownerExecutionId: params.executionId, lease: direct };
  if (params.sessionId === null) return undefined;
  const rows = listSessionExecutions(ctx, params.sessionId);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]!.id === params.executionId) continue;
    const lease = getLease(ctx, rows[i]!.id);
    if (lease !== undefined) return { ownerExecutionId: rows[i]!.id, lease };
  }
  return undefined;
}

async function mintAndStore(ctx: HubContext, params: MintParams): Promise<string> {
  const fields: Record<string, unknown> = {
    executionId: params.executionId,
    ...(params.sessionId !== null ? { sessionId: params.sessionId } : {}),
  };
  if (!stillLive(ctx, params.executionId)) {
    throw new CredentialMintError(409, "conflict");
  }
  // Token of the lease we are about to replace (this execution's own, or
  // a session sibling's held lease for a continued turn), to revoke
  // best-effort after the new lease is stored.
  const old = leaseToReplace(ctx, params);
  let oldToken: string | null = null;
  if (old !== undefined) {
    try {
      oldToken = await decryptLeaseToken(ctx, old.lease);
    } catch {
      logOutcome(ctx, "warn", "github_credential.old_lease_decrypt_failed", {
        ...fields,
        outcome: "old_lease_decrypt_failed",
      });
    }
  }
  if (!stillLive(ctx, params.executionId)) {
    throw new CredentialMintError(409, "conflict");
  }

  let minted: { token: string; expiresAt: number };
  try {
    minted = await ctx.github.mintScopedToken(params.installationId, [params.repo], {
      ...params.permissions,
    });
  } catch {
    logOutcome(ctx, "warn", "github_credential.mint_failed", {
      ...fields,
      outcome: "mint_failed",
    });
    throw new CredentialMintError(500, "internal_error");
  }

  // Re-check liveness + run/daemon state after the mint await: an
  // execution that finished meanwhile must never receive this token.
  if (!stillLive(ctx, params.executionId)) {
    await revokeBestEffort(ctx, minted.token, fields, "github_credential.revoke_failed");
    throw new CredentialMintError(409, "conflict");
  }

  try {
    await createLease(
      ctx,
      params.executionId,
      params.installationId,
      minted.token,
      minted.expiresAt,
    );
  } catch {
    logOutcome(ctx, "warn", "github_credential.store_failed", {
      ...fields,
      outcome: "store_failed",
    });
    await revokeBestEffort(ctx, minted.token, fields, "github_credential.revoke_failed");
    throw new CredentialMintError(500, "internal_error");
  }

  // createLease awaited (encryption): the execution may have finished
  // and its finalizer may already have run before this row existed.
  // Mark the fresh lease revoking so runLeaseRevocations still revokes
  // it, revoke immediately best-effort, and refuse to hand it out.
  if (!stillLive(ctx, params.executionId)) {
    releaseLease(ctx, params.executionId);
    const revoked = await revokeBestEffort(
      ctx,
      minted.token,
      fields,
      "github_credential.revoke_failed",
    );
    if (revoked) deleteLease(ctx, params.executionId);
    throw new CredentialMintError(409, "conflict");
  }

  if (old !== undefined && oldToken !== null && oldToken !== minted.token) {
    if (old.ownerExecutionId !== params.executionId) {
      // Replacing a session sibling's lease: release its row first so a
      // failed revoke is retried by runLeaseRevocations, then revoke.
      releaseLease(ctx, old.ownerExecutionId);
      const revoked = await revokeBestEffort(
        ctx,
        oldToken,
        fields,
        "github_credential.old_token_revoke_failed",
      );
      if (revoked) deleteLease(ctx, old.ownerExecutionId);
    } else {
      // Same-execution replacement: createLease overwrote the row; the old
      // token expires within 10 minutes if the best-effort revoke fails.
      await revokeBestEffort(ctx, oldToken, fields, "github_credential.old_token_revoke_failed");
    }
  }
  logOutcome(ctx, "info", "github_credential.issued", { ...fields, outcome: "minted" });
  return minted.token;
}

function mintSingleFlight(ctx: HubContext, params: MintParams): Promise<string> {
  const existing = inFlightMints.get(params.executionId);
  if (existing !== undefined) return existing;
  const flight = mintAndStore(ctx, params);
  inFlightMints.set(params.executionId, flight);
  const cleanup = (): void => {
    if (inFlightMints.get(params.executionId) === flight) {
      inFlightMints.delete(params.executionId);
    }
  };
  flight.then(cleanup, cleanup);
  return flight;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleGitHubCredential(
  ctx: HubContext,
  scope: GitHubCredentialScope,
  request: Request,
): Promise<Response> {
  const logFields: Record<string, unknown> = {
    scopeKind: scope.kind,
    targetId: scope.id,
  };
  try {
    if (request.method !== "POST") {
      logOutcome(ctx, "warn", "github_credential.rejected", {
        ...logFields,
        outcome: "method_not_allowed",
      });
      return errorResponse(405, "method_not_allowed", { allow: "POST" });
    }
    if (!ctx.secrets.completionSecret) {
      return errorResponse(503, "hub_secrets_unconfigured");
    }

    // Auth: unknown id and wrong capability are the same 401. The
    // expected capability is derived for the requested id either way.
    const token = bearerToken(request);
    const scopedExecution = scope.kind === "execution" ? getExecution(ctx, scope.id) : undefined;
    const scopedSession = scope.kind === "session" ? getAgentSessionById(ctx, scope.id) : undefined;
    const exists =
      scope.kind === "execution" ? scopedExecution !== undefined : scopedSession !== undefined;
    const authed =
      exists &&
      token !== undefined &&
      (await verifyGitHubCredentialToken(ctx.secrets.completionSecret, scope, token));
    if (!authed) {
      logOutcome(ctx, "warn", "github_credential.rejected", {
        ...logFields,
        outcome: "unauthorized",
      });
      return errorResponse(401, "unauthorized");
    }

    const rate = checkRateLimit(
      ctx.sql,
      `github-credential:${scope.kind}:${scope.id}`,
      GITHUB_CREDENTIAL_RATE_LIMIT_PER_MIN,
      60_000,
      ctx.now(),
    );
    if (rate.limited) {
      logOutcome(ctx, "warn", "github_credential.rejected", {
        ...logFields,
        outcome: "rate_limited",
      });
      return errorResponse(429, "rate_limited", {
        "retry-after": String(rate.retryAfterSeconds),
      });
    }

    const target = resolveTarget(ctx, scope, scopedExecution);
    if (!target.ok) {
      logOutcome(ctx, "warn", "github_credential.rejected", {
        ...logFields,
        executionId: target.status === 403 ? (scopedExecution?.id ?? null) : null,
        outcome: target.code,
      });
      return errorResponse(target.status, target.code);
    }
    const { execution, run, permissions } = target;
    const fields: Record<string, unknown> = {
      scopeKind: scope.kind,
      targetId: scope.id,
      executionId: execution.id,
      ...(execution.agentSessionId !== null ? { sessionId: execution.agentSessionId } : {}),
    };

    // Reuse a fresh lease (>10 min left) — the execution's own, or a
    // session sibling's held lease for steered/continued turns.
    const candidate = findLeaseCandidate(ctx, execution);
    if (
      candidate !== undefined &&
      !candidate.lease.revoking &&
      candidate.lease.expiresAt - ctx.now() > GITHUB_CREDENTIAL_FRESH_MS
    ) {
      try {
        const reused = await decryptLeaseToken(ctx, candidate.lease);
        if (stillLive(ctx, execution.id)) {
          logOutcome(ctx, "info", "github_credential.issued", {
            ...fields,
            outcome: "reused",
          });
          return credentialResponse(reused);
        }
      } catch {
        logOutcome(ctx, "warn", "github_credential.lease_decrypt_failed", {
          ...fields,
          outcome: "lease_decrypt_failed",
        });
      }
    }

    const tokenOut = await mintSingleFlight(ctx, {
      executionId: execution.id,
      sessionId: execution.agentSessionId,
      installationId: run.installation_id,
      repo: run.repo_full_name,
      permissions: toInstallationPermissions(permissions),
    });
    return credentialResponse(tokenOut);
  } catch (error) {
    if (error instanceof CredentialMintError) {
      logOutcome(ctx, "warn", "github_credential.rejected", {
        ...logFields,
        outcome: error.code,
      });
      return errorResponse(error.status, error.code);
    }
    logOutcome(ctx, "error", "github_credential.failed", {
      ...logFields,
      outcome: "failed",
    });
    return errorResponse(500, "internal_error");
  }
}

/** Execution-scoped credential endpoint handler. */
export async function handleExecutionGitHubCredential(
  ctx: HubContext,
  executionId: string,
  request: Request,
): Promise<Response> {
  return handleGitHubCredential(ctx, { kind: "execution", id: executionId }, request);
}

/** Session-scoped credential endpoint handler. */
export async function handleSessionGitHubCredential(
  ctx: HubContext,
  sessionId: string,
  request: Request,
): Promise<Response> {
  return handleGitHubCredential(ctx, { kind: "session", id: sessionId }, request);
}
