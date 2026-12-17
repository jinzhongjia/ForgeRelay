import type { HubContext } from "../hub/context";
import type { ContinuationPolicy } from "../config/schema";
import { renderTemplate } from "../config/template";
import { deriveCompletionToken, hashCompletionToken } from "./completion";
import { sha256Hex } from "../security/crypto";

// Conversation continuity (ported from upstream agent-sessions/index.ts):
// a project-scoped continuation key maps to one Paseo agent/workspace.
// The session stores only the hash of its session-scoped MCP capability
// token; the token itself is re-derived from COMPLETION_SECRET when the
// agent is created. Sessions never store GitHub tokens.

export interface AgentSessionRecord {
  id: string;
  projectId: string;
  continuationKey: string;
  daemonId: string;
  agentId: string | null;
  workspaceId: string | null;
  compatibility: string;
  capabilityTokenHash: string;
  createdAt: number;
  updatedAt: number;
}

interface AgentSessionRow {
  id: string;
  project_id: string;
  continuation_key: string;
  daemon_id: string;
  agent_id: string | null;
  workspace_id: string | null;
  compatibility: string;
  capability_token_hash: string;
  created_at: number;
  updated_at: number;
}

const SESSION_COLUMNS =
  "id, project_id, continuation_key, daemon_id, agent_id, workspace_id, compatibility, " +
  "capability_token_hash, created_at, updated_at";

function rowToSession(row: AgentSessionRow): AgentSessionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    continuationKey: row.continuation_key,
    daemonId: row.daemon_id,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    compatibility: row.compatibility,
    capabilityTokenHash: row.capability_token_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getAgentSessionById(
  ctx: HubContext,
  sessionId: string,
): AgentSessionRecord | undefined {
  const row = ctx.sql.one<AgentSessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE id = ?`,
    sessionId,
  );
  return row === undefined ? undefined : rowToSession(row);
}

export function getAgentSessionByKey(
  ctx: HubContext,
  projectId: string,
  continuationKey: string,
): AgentSessionRecord | undefined {
  const row = ctx.sql.one<AgentSessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE project_id = ? AND continuation_key = ?`,
    projectId,
    continuationKey,
  );
  return row === undefined ? undefined : rowToSession(row);
}

export interface NewAgentSession {
  id: string;
  projectId: string;
  continuationKey: string;
  daemonId: string;
  compatibility: string;
  capabilityTokenHash: string;
}

export function createAgentSession(ctx: HubContext, input: NewAgentSession): void {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO agent_sessions (id, project_id, continuation_key, daemon_id, agent_id, workspace_id, " +
      "compatibility, capability_token_hash, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)",
    input.id,
    input.projectId,
    input.continuationKey,
    input.daemonId,
    input.compatibility,
    input.capabilityTokenHash,
    now,
    now,
  );
}

export function updateAgentSessionAgent(
  ctx: HubContext,
  sessionId: string,
  agentId: string,
  workspaceId: string | null,
): void {
  ctx.sql.run(
    "UPDATE agent_sessions SET agent_id = ?, workspace_id = ?, updated_at = ? WHERE id = ?",
    agentId,
    workspaceId,
    ctx.now(),
    sessionId,
  );
}

export function deleteAgentSession(ctx: HubContext, sessionId: string): void {
  ctx.sql.run("DELETE FROM agent_sessions WHERE id = ?", sessionId);
}

export interface SessionExecutionRow {
  id: string;
  status: string;
  launchIntent: string;
  hardDeadlineAt: number;
}

export function listSessionExecutions(ctx: HubContext, sessionId: string): SessionExecutionRow[] {
  const rows = ctx.sql.all<{
    id: string;
    status: string;
    launch_intent: string;
    hard_deadline_at: number;
  }>(
    "SELECT id, status, launch_intent, hard_deadline_at FROM executions WHERE agent_session_id = ? " +
      "ORDER BY created_at ASC, id ASC",
    sessionId,
  );
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    launchIntent: row.launch_intent,
    hardDeadlineAt: row.hard_deadline_at,
  }));
}

export function sessionActiveExecutionIds(
  ctx: HubContext,
  sessionId: string,
  excludeExecutionId?: string,
): string[] {
  const rows = ctx.sql.all<{ id: string }>(
    "SELECT id FROM executions WHERE agent_session_id = ? AND status IN ('pending', 'spawning', 'running')",
    sessionId,
  );
  return rows.map((row) => row.id).filter((id) => id !== excludeExecutionId);
}

export function sessionHasActiveExecutions(ctx: HubContext, sessionId: string): boolean {
  return sessionActiveExecutionIds(ctx, sessionId).length > 0;
}

/**
 * Upstream isFinishedCredentialedSession: a finished session whose agent
 * env carried a short-lived token. Executions launched with
 * `refreshableCredentials: true` (issue #26: the agent re-mints via the
 * Hub credential endpoint on demand, so the dead initial GH_TOKEN in its
 * environment is expected and harmless) do NOT force a reset; old
 * sessions without the mark still reset.
 */
export function sessionHasTemporaryCredentials(ctx: HubContext, sessionId: string): boolean {
  const executions = listSessionExecutions(ctx, sessionId);
  if (executions.length === 0) return false;
  if (
    executions.some(
      (row) => row.status === "pending" || row.status === "spawning" || row.status === "running",
    )
  ) {
    return false;
  }
  return executions.some((row) => {
    try {
      const parsed: unknown = JSON.parse(row.launchIntent);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const record = parsed as Record<string, unknown>;
      return record["temporaryCredentials"] === true && record["refreshableCredentials"] !== true;
    } catch {
      return false;
    }
  });
}

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort((left, right) => left.localeCompare(right))
          .map((key) => [key, record[key]]),
      );
    }
    return item;
  });
}

export async function compatibilityFingerprint(value: unknown): Promise<string> {
  return await sha256Hex(stableJson(value));
}

export async function deriveSessionId(
  projectId: string,
  continuationKey: string,
  executionId: string,
): Promise<string> {
  const hex = await sha256Hex(
    JSON.stringify(["agent-session", projectId, continuationKey, executionId]),
  );
  return `sess_${hex.slice(0, 32)}`;
}

export async function deriveSessionCapability(
  ctx: HubContext,
  sessionId: string,
): Promise<{ token: string; hash: string }> {
  const token = await deriveCompletionToken(ctx.secrets.completionSecret, `session:${sessionId}`);
  return { token, hash: await hashCompletionToken(token) };
}

export const SESSION_MCP_PATH_PREFIX = "/agent-sessions/";

export function sessionMcpPath(sessionId: string): string {
  return `${SESSION_MCP_PATH_PREFIX}${encodeURIComponent(sessionId)}/mcp`;
}

export interface ResolvedContinuation {
  key: string | null;
}

/**
 * Resolve a step continuation policy for one run. `new` / undefined yields
 * null (no session). `conversation` uses the triggering issue/PR number;
 * `key` renders its template with the same variables as prompt/title.
 */
export function resolveContinuationKey(
  policy: ContinuationPolicy | undefined,
  run: {
    id: string;
    repo: string;
    itemNumber: number | null;
    /** Issue #8: stable conversation key for schedule.tick runs (no item number). */
    scheduleTriggerName?: string | null;
  },
  renderVars: Readonly<Record<string, unknown>>,
): ResolvedContinuation {
  if (policy === undefined || policy.mode === "new") return { key: null };
  if (policy.mode === "conversation") {
    if (run.itemNumber === null) {
      if (
        run.scheduleTriggerName !== undefined &&
        run.scheduleTriggerName !== null &&
        run.scheduleTriggerName !== ""
      ) {
        return { key: `conversation:${run.repo}#schedule:${run.scheduleTriggerName}` };
      }
      return { key: `conversation:${run.repo}#run:${run.id}` };
    }
    return { key: `conversation:${run.repo}#${run.itemNumber}` };
  }
  const rendered = renderTemplate(policy.key, renderVars).trim();
  if (rendered === "") return { key: null };
  return { key: `custom:${rendered}` };
}
