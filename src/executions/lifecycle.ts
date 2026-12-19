import type { HubContext } from "../hub/context";
import { HUB_REPLY_MARKER } from "../hub/comment-format";
import { clearRunReaction } from "../hub/replies";
import { enqueueTerminalNotifications, processDueNotifications } from "../hub/notifications";
import { githubLocaleOf } from "../i18n/preferences";
import { translateGitHubMessage } from "../i18n/github/format";
import type { SupportedLocale } from "../i18n/core/locales";
import { releaseLease } from "./leases";
import { getDaemonRow } from "../daemons/enrollment";
import { sessionActiveExecutionIds, listSessionExecutions } from "./sessions";
import { planWorkspaceArchive } from "./archive";
import { advancePastSkippedSteps } from "./conditions";

// Execution lifecycle (plan §5/§7, design §2.3). Ported from upstream
// `.reference/hub/src/daemons/lifecycle.ts` handleAgentStatus /
// handleAgentStreamEvent / deadline expiry (F5):
//   - a LIVE running or idle update starts a spawning execution and a
//     live idle arms the idle deadline (upstream handleAgentStatus +
//     idleDeadlineForStatus; R8). The pre-prompt fetch_agent snapshot is
//     NOT live: handleAgentSnapshot ignores its state entirely;
//   - going idle never completes the execution by itself;
//   - stream activity refreshes the idle deadline only when one is
//     already armed (upstream refreshAgentIdleDeadline);
//   - the agent going running again clears the idle deadline;
//   - idle-deadline expiry without a finish_execution call FAILS the
//     execution with step_idle_timeout (the agent stopped without
//     reporting). finish_execution (MCP) is the success path; the hard
//     deadline still applies.
//   - issue #29: at the hard deadline an execution that was active
//     within ACTIVITY_WINDOW_MS (or whose idle deadline is still armed
//     in the future) is extended by DEADLINE_EXTENSION_MS at a time —
//     no overall cap; the run deadline is raised with it in the same
//     transaction. Activity is recorded (throttled) from agent_update
//     running/initializing, any agent_stream event, and authenticated
//     Hub MCP calls; see recordExecutionActivity below.

export { HUB_REPLY_MARKER };
export const DEFAULT_IDLE_SUMMARY = "agent finished without calling finish_execution";
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

/** Issue #29: activity recency window for automatic deadline extension. */
export const ACTIVITY_WINDOW_MS = 30 * 60_000;
/** Issue #29: each extension pushes the hard deadline this far past now. */
export const DEADLINE_EXTENSION_MS = 30 * 60_000;
/** Issue #29: last_activity_at is written at most once per this interval. */
export const ACTIVITY_THROTTLE_MS = 60_000;

export type ExecutionStatus =
  "pending" | "spawning" | "running" | "succeeded" | "failed" | "cancelled";

export type ExecutionCancelState = "pending" | "sent" | "done" | "failed" | "skipped";

export interface LaunchIntent {
  runId?: string;
  stepRunId?: string;
  stepId?: string;
  triggerName?: string;
  daemonId?: string;
  prompt?: string;
  title?: string;
  idleTimeoutMs?: number;
  startupTimeoutMs?: number;
  maxRuntimeMs?: number;
  agent?: { provider?: string; [key: string]: unknown };
  _agentStarted?: boolean;
  _initialIdleSeen?: boolean;
  _promptSent?: boolean;
  _watchPhase?: string;
  _watchGen?: number;
  _replyCount?: number;
  [key: string]: unknown;
}

export interface ExecutionRecord {
  id: string;
  runId: string;
  stepRunId: string;
  daemonId: string;
  status: ExecutionStatus;
  agentId: string | null;
  workspaceId: string | null;
  agentSessionId: string | null;
  launchIntent: LaunchIntent;
  launchIntentText: string;
  completionTokenHash: string;
  startupDeadlineAt: number | null;
  idleDeadlineAt: number | null;
  hardDeadlineAt: number;
  lastActivityAt: number | null;
  summary: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  cancelState: ExecutionCancelState | null;
  cancelDueAt: number | null;
  cancelAttempts: number;
  cancelRequestedAt: number | null;
}

interface ExecutionRow {
  id: string;
  run_id: string;
  step_run_id: string;
  daemon_id: string;
  status: string;
  agent_id: string | null;
  workspace_id: string | null;
  agent_session_id: string | null;
  launch_intent: string;
  completion_token_hash: string;
  startup_deadline_at: number | null;
  idle_deadline_at: number | null;
  hard_deadline_at: number;
  last_activity_at?: number | null;
  summary: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  cancel_state?: string | null;
  cancel_due_at?: number | null;
  cancel_attempts?: number;
  cancel_requested_at?: number | null;
}

const EXECUTION_COLUMNS =
  "id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, agent_session_id, launch_intent, " +
  "completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, " +
  "summary, error, created_at, updated_at, last_activity_at, cancel_state, cancel_due_at, " +
  "cancel_attempts, cancel_requested_at";

export function parseLaunchIntent(text: string): LaunchIntent {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as LaunchIntent;
    }
  } catch {
    // fall through
  }
  return {};
}

export function rowToExecution(row: ExecutionRow): ExecutionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    stepRunId: row.step_run_id,
    daemonId: row.daemon_id,
    status: row.status as ExecutionStatus,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    agentSessionId: row.agent_session_id,
    launchIntent: parseLaunchIntent(row.launch_intent),
    launchIntentText: row.launch_intent,
    completionTokenHash: row.completion_token_hash,
    startupDeadlineAt: row.startup_deadline_at,
    idleDeadlineAt: row.idle_deadline_at,
    hardDeadlineAt: row.hard_deadline_at,
    lastActivityAt: row.last_activity_at ?? null,
    summary: row.summary,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cancelState: (row.cancel_state ?? null) as ExecutionCancelState | null,
    cancelDueAt: row.cancel_due_at ?? null,
    cancelAttempts: row.cancel_attempts ?? 0,
    cancelRequestedAt: row.cancel_requested_at ?? null,
  };
}

export function getExecution(ctx: HubContext, executionId: string): ExecutionRecord | undefined {
  const row = ctx.sql.one<ExecutionRow>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE id = ?`,
    executionId,
  );
  return row === undefined ? undefined : rowToExecution(row);
}

/** Alias. */
export const getExecutionById = getExecution;

export function getExecutionByAgentId(
  ctx: HubContext,
  daemonId: string,
  agentId: string,
): ExecutionRecord | undefined {
  // F9: agent events are only applied to executions whose daemon_id equals
  // the sending daemon — no cross-daemon fallback by agent id alone.
  const scoped = ctx.sql.one<ExecutionRow>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE daemon_id = ? AND agent_id = ? ORDER BY updated_at DESC LIMIT 1`,
    daemonId,
    agentId,
  );
  return scoped === undefined ? undefined : rowToExecution(scoped);
}

/**
 * Active executions attached to one daemon agent. With conversation
 * continuity several executions (turns) can steer the same agent, so an
 * agent_update/stream must reach every live one.
 */
export function listLiveExecutionsByAgentId(
  ctx: HubContext,
  daemonId: string,
  agentId: string,
): ExecutionRecord[] {
  const rows = ctx.sql.all<ExecutionRow>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE daemon_id = ? AND agent_id = ? ` +
      "AND status IN ('pending', 'spawning', 'running') ORDER BY created_at ASC, id ASC",
    daemonId,
    agentId,
  );
  return rows.map(rowToExecution);
}

export function isTerminalExecutionStatus(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/**
 * Issue #29 activity bookkeeping: stamp `last_activity_at` on a live
 * execution, throttled — one conditional UPDATE writes only when the
 * stored value is NULL or at least ACTIVITY_THROTTLE_MS old, and only on
 * non-terminal rows (finish/cancel/supersede always win). Callers decide
 * what counts as activity: agent_update running/initializing, any
 * agent_stream event, authenticated Hub MCP calls. Idle/closed/error
 * updates and pre-prompt snapshots are NOT activity.
 */
export function recordExecutionActivity(
  ctx: HubContext,
  executionId: string,
  at: number = ctx.now(),
): void {
  ctx.sql.run(
    "UPDATE executions SET last_activity_at = ? WHERE id = ? " +
      "AND status NOT IN ('succeeded', 'failed', 'cancelled') " +
      "AND (last_activity_at IS NULL OR last_activity_at <= ?)",
    at,
    executionId,
    at - ACTIVITY_THROTTLE_MS,
  );
}

/** Activity baseline: NULL means "never stamped" — fall back to created_at. */
export function executionLastActivityAt(execution: ExecutionRecord): number {
  return execution.lastActivityAt ?? execution.createdAt;
}

export function isStartupDeadlineDue(execution: ExecutionRecord, now: number): boolean {
  return (
    execution.status === "spawning" &&
    execution.startupDeadlineAt !== null &&
    execution.startupDeadlineAt <= now
  );
}

export function isIdleDeadlineDue(execution: ExecutionRecord, now: number): boolean {
  return execution.idleDeadlineAt !== null && execution.idleDeadlineAt <= now;
}

/**
 * Shared extension predicate (issue #29) — the ONE place the rule lives,
 * used by both expireDueExecutions and expireRunDeadlines so the result
 * does not depend on sweep order. An execution may be extended when it
 * is live, no startup/idle deadline is already due (those win over
 * extension), and either it was active within ACTIVITY_WINDOW_MS
 * (boundary inclusive) or its idle deadline is armed in the future
 * (the idle timer will decide). Daemon connectivity is irrelevant.
 */
export function executionEligibleForExtension(execution: ExecutionRecord, now: number): boolean {
  if (isTerminalExecutionStatus(execution.status)) return false;
  if (isStartupDeadlineDue(execution, now)) return false;
  if (isIdleDeadlineDue(execution, now)) return false;
  if (now - executionLastActivityAt(execution) <= ACTIVITY_WINDOW_MS) return true;
  return execution.idleDeadlineAt !== null && execution.idleDeadlineAt > now;
}

/**
 * Extend one execution's hard deadline to now + DEADLINE_EXTENSION_MS
 * (never shortened) in the same transaction that raises its run's
 * deadline_at to at least the new hard deadline. Guarded by the old
 * hard_deadline_at and a non-terminal status, so a racing
 * finish/cancel/supersede (or a repeated alarm) can never revive or
 * double-extend it. Returns true only when the extension was applied.
 * Logs ids and times only (issue #29).
 */
export function tryExtendExecutionDeadline(ctx: HubContext, executionId: string): boolean {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return false;
  const now = ctx.now();
  if (!executionEligibleForExtension(execution, now)) return false;
  const previousHardDeadlineAt = execution.hardDeadlineAt;
  const newHardDeadlineAt = Math.max(previousHardDeadlineAt, now + DEADLINE_EXTENSION_MS);
  const lastActivityAt = executionLastActivityAt(execution);
  const changed = ctx.sql.transaction((): boolean => {
    const updated = ctx.sql.run(
      "UPDATE executions SET hard_deadline_at = ?, updated_at = ? WHERE id = ? " +
        "AND hard_deadline_at = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')",
      newHardDeadlineAt,
      now,
      executionId,
      previousHardDeadlineAt,
    );
    if (updated.changes === 0) return false;
    ctx.sql.run(
      "UPDATE trigger_runs SET deadline_at = MAX(deadline_at, ?), updated_at = ? WHERE id = ? " +
        "AND status IN ('accepted', 'queued', 'running')",
      newHardDeadlineAt,
      now,
      execution.runId,
    );
    return true;
  });
  if (!changed) return false;
  ctx.log("info", "execution.deadline_extended", {
    executionId,
    runId: execution.runId,
    stepRunId: execution.stepRunId,
    previousHardDeadlineAt,
    newHardDeadlineAt,
    lastActivityAt,
    extendedAt: now,
  });
  return true;
}

/** Error code stored on runs/executions superseded by a newer steering message. */
export const SUPERSEDED_REASON = "superseded_by_newer_message";
/** Error code stored on runs/executions stopped manually from the panel (issue #25). */
export const STOPPED_BY_USER_REASON = "stopped_by_user";
/** Error code stored on automatic PR runs cancelled when the PR closes or merges. */
export const PULL_REQUEST_CLOSED_REASON = "pull_request_closed";
/** Error code stored on automatic PR runs cancelled when a PR is converted to draft. */
export const PULL_REQUEST_CONVERTED_TO_DRAFT_REASON = "pull_request_converted_to_draft";

export interface SupersedeExecutionOptions {
  /** Keep an in-flight create_agent RPC answerable so a manual stop can cancel the agent it creates. */
  preserveCreateAgent?: boolean;
}

export interface SupersededExecution {
  executionId: string;
  runId: string;
  runTransitioned: boolean;
}

/**
 * Supersede older live executions of a continuation session when a newer
 * message steers the same agent. Must be called inside the caller's SQL
 * transaction (all writes are synchronous): marks each execution and its
 * step/run cancelled, clears its deadlines/wakeup, and drops its pending
 * RPCs so no late reply can revive it. No failure comment or 👎 is posted;
 * callers clear the 👀 via clearSupersededRunReactions outside the txn.
 */
export function supersedeLiveExecutionsInTransaction(
  ctx: HubContext,
  executionIds: readonly string[],
  reason: string = SUPERSEDED_REASON,
  options: SupersedeExecutionOptions = {},
): SupersededExecution[] {
  const now = ctx.now();
  const results: SupersededExecution[] = [];
  for (const executionId of executionIds) {
    const execution = getExecution(ctx, executionId);
    if (execution === undefined || isTerminalExecutionStatus(execution.status)) continue;
    const updated = ctx.sql.run(
      "UPDATE executions SET status = 'cancelled', summary = NULL, error = ?, idle_deadline_at = NULL, updated_at = ? " +
        "WHERE id = ? AND status IN ('pending', 'spawning', 'running')",
      reason,
      now,
      executionId,
    );
    if (updated.changes === 0) continue;
    ctx.sql.run(
      "UPDATE step_runs SET status = 'cancelled', updated_at = ? WHERE id = ? " +
        "AND status NOT IN ('succeeded', 'failed', 'cancelled', 'skipped')",
      now,
      execution.stepRunId,
    );
    if (options.preserveCreateAgent === true) {
      // Manual stop (issue #25): a sent create_agent_request stays answerable
      // so its late response can attach the agent/workspace ids and then be
      // cancelled; every other in-flight RPC is dropped as usual.
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND status = 'sent' AND kind != 'create_agent'",
        executionId,
      );
    } else {
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'lost' WHERE execution_id = ? AND status = 'sent'",
        executionId,
      );
    }
    let runTransitioned = false;
    const runRow = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = ?",
      execution.runId,
    );
    if (runRow !== undefined && !RUN_TERMINAL_STATUSES.has(runRow.status)) {
      const claimed = ctx.sql.run(
        "UPDATE trigger_runs SET status = 'cancelled', error = ?, updated_at = ? " +
          "WHERE id = ? AND status IN ('accepted', 'queued', 'running')",
        reason,
        now,
        execution.runId,
      );
      if (claimed.changes > 0) {
        runTransitioned = true;
        ctx.sql.run(
          "UPDATE step_runs SET status = 'cancelled', updated_at = ? WHERE run_id = ? " +
            "AND status NOT IN ('succeeded', 'failed', 'cancelled', 'skipped')",
          now,
          execution.runId,
        );
        ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", execution.runId);
      }
    }
    results.push({ executionId, runId: execution.runId, runTransitioned });
  }
  return results;
}

/** Side effects of superseding: remove the old run's 👀 (never add 👎). */
export async function clearSupersededRunReactions(
  ctx: HubContext,
  superseded: readonly SupersededExecution[],
): Promise<void> {
  for (const item of superseded) {
    if (item.runTransitioned) await clearRunReaction(ctx, item.runId);
  }
}

function updateIntentFlags(
  ctx: HubContext,
  execution: ExecutionRecord,
  flags: Partial<LaunchIntent>,
): LaunchIntent {
  const changed = Object.entries(flags).some(
    ([key, value]) => execution.launchIntent[key] !== value,
  );
  if (!changed) return execution.launchIntent;
  const merged: LaunchIntent = { ...execution.launchIntent, ...flags };
  ctx.sql.run(
    "UPDATE executions SET launch_intent = ? WHERE id = ?",
    JSON.stringify(merged),
    execution.id,
  );
  return merged;
}

function attachAgent(
  ctx: HubContext,
  execution: ExecutionRecord,
  agentId: string | null | undefined,
  workspaceId: string | null | undefined,
): void {
  const nextAgent = typeof agentId === "string" && agentId !== "" ? agentId : execution.agentId;
  const nextWorkspace =
    typeof workspaceId === "string" && workspaceId !== "" ? workspaceId : execution.workspaceId;
  if (nextAgent === execution.agentId && nextWorkspace === execution.workspaceId) return;
  ctx.sql.run(
    "UPDATE executions SET agent_id = ?, workspace_id = ?, updated_at = ? WHERE id = ?",
    nextAgent,
    nextWorkspace,
    ctx.now(),
    execution.id,
  );
}

function transitionToRunning(ctx: HubContext, execution: ExecutionRecord): void {
  if (execution.status === "spawning" || execution.status === "pending") {
    ctx.sql.run(
      "UPDATE executions SET status = 'running', updated_at = ? WHERE id = ? AND status IN ('pending', 'spawning')",
      ctx.now(),
      execution.id,
    );
    ctx.sql.run(
      "UPDATE step_runs SET status = 'running', updated_at = ? WHERE id = ?",
      ctx.now(),
      execution.stepRunId,
    );
  }
}

function armIdleDeadline(ctx: HubContext, execution: ExecutionRecord): void {
  const idleTimeoutMs = execution.launchIntent.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  // Issue #29: the idle deadline is NO LONGER capped by the hard
  // deadline — an idle timer armed past the hard deadline gets to
  // decide (the hard deadline extends instead of failing it).
  const deadline = ctx.now() + idleTimeoutMs;
  ctx.sql.run(
    "UPDATE executions SET idle_deadline_at = ?, updated_at = ? WHERE id = ?",
    deadline,
    ctx.now(),
    execution.id,
  );
}

function clearIdleDeadline(ctx: HubContext, execution: ExecutionRecord): void {
  if (execution.idleDeadlineAt === null) return;
  ctx.sql.run(
    "UPDATE executions SET idle_deadline_at = NULL, updated_at = ? WHERE id = ?",
    ctx.now(),
    execution.id,
  );
}

/**
 * Refresh the idle deadline from stream activity — only when one is
 * already armed (upstream refreshAgentIdleDeadline returns early when
 * idleDeadlineAt is null). An already-elapsed deadline is left alone so
 * expireDueExecutions fails the execution instead of extending it.
 */
function refreshIdleDeadlineIfArmed(ctx: HubContext, execution: ExecutionRecord): void {
  if (execution.idleDeadlineAt === null) return;
  if (execution.idleDeadlineAt <= ctx.now()) return;
  armIdleDeadline(ctx, execution);
}

export interface AgentSnapshotLike {
  id: string;
  workspaceId?: string | null;
  status: string;
}

/**
 * A closed or failed agent interrupts only work it already holds (upstream
 * AgentSessions.attachAgent). Before the prompt of a continued execution is
 * sent, that state belongs to an earlier turn: restoring an auto-archived
 * workspace publishes the stored agent as "closed", and sending the prompt
 * resumes it. An agent created for this execution is always held; the
 * startup deadline still bounds a continued one that never starts.
 */
function isStateOfEarlierTurn(ctx: HubContext, execution: ExecutionRecord): boolean {
  if (execution.launchIntent._promptSent === true) return false;
  const created = ctx.sql.one<{ request_id: string }>(
    "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent' LIMIT 1",
    execution.id,
  );
  return created === undefined;
}

/**
 * Handle a daemon `agent_update` (payload.kind === "upsert") for one
 * execution. Ported from upstream handleAgentStatus.
 */
export async function handleAgentUpdate(
  ctx: HubContext,
  executionId: string,
  agent: AgentSnapshotLike,
): Promise<void> {
  let execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return;
  attachAgent(ctx, execution, agent.id, agent.workspaceId);
  execution = getExecution(ctx, executionId) ?? execution;

  if (agent.status === "error" || agent.status === "closed") {
    if (isStateOfEarlierTurn(ctx, execution)) return;
    await failExecution(ctx, executionId, "agent_interrupted");
    return;
  }
  if (agent.status === "initializing") {
    // Issue #29: initializing counts as activity for deadline extension.
    recordExecutionActivity(ctx, executionId);
    // Non-idle statuses clear the idle deadline (upstream
    // idleDeadlineForStatus returns null for them).
    clearIdleDeadline(ctx, execution);
    return;
  }
  if (agent.status === "running") {
    // Issue #29: running counts as activity (idle does not, below).
    recordExecutionActivity(ctx, executionId);
    updateIntentFlags(ctx, execution, { _agentStarted: true });
    transitionToRunning(ctx, execution);
    const current = getExecution(ctx, executionId) ?? execution;
    clearIdleDeadline(ctx, current);
    return;
  }
  if (agent.status === "idle") {
    // R8 (upstream handleAgentStatus/idleDeadlineForStatus): a LIVE idle
    // update starts a spawning execution, and the live idle arms the
    // idle deadline — expiry without finish_execution then fails it with
    // step_idle_timeout in expireDueExecutions; going idle never succeeds
    // it by itself. This is the live agent_update path only: the
    // pre-prompt fetch_agent snapshot goes through handleAgentSnapshot,
    // which ignores snapshot state entirely. A following live running
    // update clears the armed deadline again.
    if (execution.launchIntent._agentStarted !== true) {
      updateIntentFlags(ctx, execution, { _initialIdleSeen: true });
    }
    transitionToRunning(ctx, execution);
    const current = getExecution(ctx, executionId) ?? execution;
    armIdleDeadline(ctx, current);
    return;
  }
  // Unknown agent status: ignore (upstream AgentStatusSchema rejects it).
}

/**
 * Feed a fetch_agent snapshot (the watch snapshot read, F4) into the
 * lifecycle. Upstream ignores snapshot state that belongs to a previous
 * turn (lifecycle.ts snapshot guard): watches read state before the
 * prompt is delivered, so the snapshot must not start, fail, or arm an
 * idle deadline for the new execution. Only the agent/workspace identity
 * is attached; live agent_update/agent_stream events drive the rest.
 */
export async function handleAgentSnapshot(
  ctx: HubContext,
  executionId: string,
  agent: AgentSnapshotLike,
): Promise<void> {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return;
  attachAgent(ctx, execution, agent.id, agent.workspaceId);
}

/**
 * Handle a daemon `agent_stream` event. Activity refreshes the idle
 * deadline; thread/turn/timeline activity marks the agent started and
 * moves a spawning execution to running (upstream handleAgentStreamEvent).
 */
export async function handleAgentStream(
  ctx: HubContext,
  executionId: string,
  agentId: string,
  event: { type?: unknown; [key: string]: unknown },
): Promise<void> {
  let execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return;
  attachAgent(ctx, execution, agentId, execution.workspaceId);
  execution = getExecution(ctx, executionId) ?? execution;

  // Issue #29: ANY agent_stream event is activity for deadline
  // extension (throttled inside recordExecutionActivity).
  recordExecutionActivity(ctx, executionId);

  const type = typeof event.type === "string" ? event.type : "";
  const known = [
    "thread_started",
    "turn_started",
    "timeline",
    "turn_completed",
    "turn_failed",
    "turn_canceled",
    "permission_requested",
    "permission_resolved",
    "attention_required",
  ].includes(type);
  if (!known) return;

  updateIntentFlags(ctx, execution, { _agentStarted: true });
  if (type === "thread_started" || type === "turn_started" || type === "timeline") {
    transitionToRunning(ctx, execution);
  }
  const current = getExecution(ctx, executionId) ?? execution;
  if (!isTerminalExecutionStatus(current.status)) {
    // F5: stream activity refreshes the idle deadline only if armed.
    refreshIdleDeadlineIfArmed(ctx, current);
  }
}

interface RunRow {
  id: string;
  status: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
}

const RUN_TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
]);

/** Delay before the scheduler retries a next-step dispatch (F3). */
export const NEXT_STEP_RETRY_DELAY_MS = 60_000;

/**
 * Release GitHub token leases for a terminal execution, keeping a continued
 * session's scoped lease until its last active execution finishes.
 */
export function releaseLeasesForTerminalExecution(
  ctx: HubContext,
  execution: ExecutionRecord,
): void {
  if (execution.agentSessionId !== null) {
    const remaining = sessionActiveExecutionIds(ctx, execution.agentSessionId);
    if (remaining.length === 0) {
      for (const row of listSessionExecutions(ctx, execution.agentSessionId)) {
        releaseLease(ctx, row.id);
      }
    }
  } else {
    releaseLease(ctx, execution.id);
  }
}

/** Record the durable workspace auto-archive decision (failure never fails the run). */
export function planArchiveForTerminalExecution(
  ctx: HubContext,
  execution: ExecutionRecord,
  options: FinalizeExecutionOptions = {},
): void {
  try {
    planWorkspaceArchive(ctx, execution, options);
  } catch (archiveError) {
    ctx.log("warn", "execution.archive_plan_failed", {
      executionId: execution.id,
      error: archiveError instanceof Error ? archiveError.message : String(archiveError),
    });
  }
}

export interface FinalizeExecutionOptions {
  /** MCP finish: the agent is still finishing its turn, so archive waits for idle. */
  agentReported?: boolean;
  /** finish_execution fallback: cancel any other live turns in the same agent session. */
  supersedeSessionSiblings?: boolean;
}

function localizedFailureReason(locale: SupportedLocale, reason: string): string {
  switch (reason) {
    case "run_timeout":
      return translateGitHubMessage(locale, "github.run.reason.run_timeout");
    case "startup_timeout":
      return translateGitHubMessage(locale, "github.run.reason.startup_timeout");
    case "device_offline":
      return translateGitHubMessage(locale, "github.run.reason.device_offline");
    case "step_hard_timeout":
      return translateGitHubMessage(locale, "github.run.reason.step_hard_timeout");
    case "step_idle_timeout":
      return translateGitHubMessage(locale, "github.run.reason.step_idle_timeout");
    case "condition_evaluation_failed":
      return translateGitHubMessage(locale, "github.run.reason.condition_evaluation_failed");
    case "step_output_unavailable":
      return translateGitHubMessage(locale, "github.run.reason.step_output_unavailable");
    default:
      return reason;
  }
}

function terminalFailureBody(
  locale: SupportedLocale,
  summary: string | null,
  error: string | null,
): string {
  const hasAgentSummary = summary !== null && summary.trim() !== "";
  const raw = hasAgentSummary
    ? summary
    : (error ?? translateGitHubMessage(locale, "github.run.failureUnknown"));
  return translateGitHubMessage(locale, "github.run.failure", {
    // Agent-authored summaries are content and stay byte-for-byte in the
    // request language; only Hub-generated machine timeout reasons are mapped.
    reason: hasAgentSummary ? raw : localizedFailureReason(locale, raw),
  });
}

interface FinalizeTransactionOutcome {
  transitioned: boolean;
  nextStepExists: boolean;
  runAlreadyTerminal: boolean;
  superseded: SupersededExecution[];
  clearReactionRunId: string | null;
}

async function finalizeExecution(
  ctx: HubContext,
  executionId: string,
  terminalStatus: "succeeded" | "failed",
  fields: { summary?: string | null; error?: string | null; output?: unknown },
  options: FinalizeExecutionOptions = {},
): Promise<ExecutionRecord | undefined> {
  const existing = getExecution(ctx, executionId);
  if (existing === undefined) return undefined;
  if (isTerminalExecutionStatus(existing.status)) return existing;

  const now = ctx.now();
  const summary = fields.summary ?? null;
  const error = fields.error ?? null;
  const outputText =
    terminalStatus === "succeeded" && fields.output !== undefined
      ? JSON.stringify(fields.output)
      : null;
  const locale = githubLocaleOf(ctx.sql);
  const terminalCommentBody =
    terminalStatus === "succeeded"
      ? summary !== null && summary.trim() !== ""
        ? summary
        : translateGitHubMessage(locale, "github.run.completedFallback")
      : terminalFailureBody(locale, summary, error);

  const outcome = ctx.sql.transaction((): FinalizeTransactionOutcome => {
    const updated = ctx.sql.run(
      "UPDATE executions SET status = ?, summary = ?, error = ?, output = ?, idle_deadline_at = NULL, updated_at = ? " +
        "WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')",
      terminalStatus,
      summary,
      error,
      outputText,
      now,
      executionId,
    );
    if (updated.changes === 0) {
      return {
        transitioned: false,
        nextStepExists: false,
        runAlreadyTerminal: false,
        superseded: [],
        clearReactionRunId: null,
      };
    }
    ctx.sql.run(
      "UPDATE step_runs SET status = ?, updated_at = ? WHERE id = ?",
      terminalStatus,
      now,
      existing.stepRunId,
    );
    const superseded =
      options.supersedeSessionSiblings === true && existing.agentSessionId !== null
        ? supersedeLiveExecutionsInTransaction(
            ctx,
            sessionActiveExecutionIds(ctx, existing.agentSessionId, executionId),
          )
        : [];

    // The run-deadline sweep (F3) claims a run as timed_out BEFORE failing
    // its live executions; a run that is already terminal must keep that
    // status (and its single failure comment, posted by the sweep).
    const runNow = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = ?",
      existing.runId,
    );
    const runAlreadyTerminal = runNow !== undefined && RUN_TERMINAL_STATUSES.has(runNow.status);

    let nextStepExists = false;
    let clearReactionRunId: string | null = null;
    if (runAlreadyTerminal) {
      ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", existing.runId);
    } else if (terminalStatus === "succeeded") {
      // Issue #23: evaluate/skip conditional steps and finalize the run
      // inside this same transaction, so "previous step succeeded" and
      // "what comes next" commit together.
      const advance = advancePastSkippedSteps(ctx, existing.runId);
      if (advance.status === "pending") {
        nextStepExists = true;
        ctx.sql.run(
          "UPDATE trigger_runs SET status = 'running', updated_at = ? " +
            "WHERE id = ? AND status IN ('accepted', 'queued', 'running')",
          now,
          existing.runId,
        );
        // Persist a dispatch wakeup with the next-step decision so a DO
        // restart between "previous step succeeded" and "dispatch next"
        // recovers on the next timer pass instead of stranding the run.
        // The immediate tryDispatch below deletes it on success.
        ctx.sql.run(
          "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
            "ON CONFLICT(run_id) DO UPDATE SET available_at = excluded.available_at, " +
            "waiting_for_daemon_id = excluded.waiting_for_daemon_id",
          existing.runId,
          now,
          existing.daemonId,
        );
      } else if (advance.status === "completed") {
        // Terminal notifications were enqueued atomically by
        // advancePastSkippedSteps (or none for an all-skipped run).
        if (advance.clearReactionOnly) clearReactionRunId = existing.runId;
      }
      // condition_failed already failed the run and enqueued its single
      // failure comment + 👎 in the same transaction.
    } else {
      ctx.sql.run(
        "UPDATE trigger_runs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
        error ?? summary ?? "failed",
        now,
        existing.runId,
      );
      ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", existing.runId);
      // Same atomic terminal-notification rule for a final failed run.
      enqueueTerminalNotifications(ctx, existing.runId, {
        comment: { body: terminalCommentBody, kind: "failed", executionId },
        reaction: "-1",
      });
    }
    return {
      transitioned: true,
      nextStepExists,
      runAlreadyTerminal,
      superseded,
      clearReactionRunId,
    };
  });

  const execution = getExecution(ctx, executionId) ?? existing;
  if (!outcome.transitioned) return execution;
  const runFinal = !outcome.nextStepExists;
  if (outcome.clearReactionRunId !== null) {
    // An all-skipped run posts no comment, only clears the 👀 reaction.
    await clearRunReaction(ctx, outcome.clearReactionRunId);
  }
  if (outcome.superseded.length > 0) {
    await clearSupersededRunReactions(ctx, outcome.superseded);
  }

  // Release the GitHub token lease (revocation proceeds in runTimers).
  // A continued agent shares the creation execution's scoped token while
  // other turns on the same session are still active, so keep the lease
  // until the last active execution in the session finishes.
  releaseLeasesForTerminalExecution(ctx, execution);

  // Workspace auto-archive (issue #3): record the decision durably; the
  // request is sent by the dispatcher's archive sweep once the run is
  // terminal (and, for agent-reported completions, after the agent idles).
  // Archive problems are logged and never change the run outcome.
  planArchiveForTerminalExecution(ctx, execution, options);

  if (runFinal && !outcome.runAlreadyTerminal) {
    // First delivery is attempted immediately, after the terminal transaction
    // has committed. Delivery failures are represented in pending_notifications
    // and never alter the already-final execution/run outcome.
    await processDueNotifications(ctx);
  }

  // Dispatch progression (plan §7: T5 owns everything after dispatch).
  let nextDispatchOutcome: string | null = null;
  let nextDispatchThrew = false;
  try {
    if (terminalStatus === "succeeded" && outcome.nextStepExists) {
      nextDispatchOutcome = await ctx.dispatcher.tryDispatch(ctx, execution.runId);
      if (nextDispatchOutcome === "dispatched") {
        ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", execution.runId);
      }
    } else if (runFinal) {
      const daemon = getDaemonRow(ctx, execution.daemonId);
      const generation = daemon?.generation ?? 0;
      await ctx.dispatcher.onConnected(ctx, execution.daemonId, generation);
    }
  } catch (dispatchError) {
    nextDispatchThrew = true;
    ctx.log("warn", "execution.next_dispatch_failed", {
      executionId: execution.id,
      runId: execution.runId,
      error: dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
    });
  }

  // F3: dispatching step N+1 returned anything other than "dispatched"
  // (or threw): (re)create the run's wakeup so the scheduler retries in a
  // minute instead of the multi-step run sticking in 'running' forever.
  // Skipped when the dispatch already finalized the run (outcome
  // "failed") or no step is pending anymore.
  if (
    terminalStatus === "succeeded" &&
    outcome.nextStepExists &&
    (nextDispatchThrew || nextDispatchOutcome !== "dispatched")
  ) {
    const runNow = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = ?",
      execution.runId,
    );
    const pending = ctx.sql.one<{ id: string }>(
      "SELECT id FROM step_runs WHERE run_id = ? AND status = 'pending' ORDER BY ordinal ASC LIMIT 1",
      execution.runId,
    );
    // A concurrent timer pass may have dispatched the step already: such a
    // run must stay running, or the startup timeout could end it.
    const active = ctx.sql.one<{ id: string }>(
      "SELECT id FROM executions WHERE run_id = ? AND status IN ('pending', 'spawning', 'running') LIMIT 1",
      execution.runId,
    );
    if (
      runNow !== undefined &&
      !RUN_TERMINAL_STATUSES.has(runNow.status) &&
      pending !== undefined &&
      active === undefined
    ) {
      ctx.sql.transaction(() => {
        ctx.sql.run(
          "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
            "ON CONFLICT(run_id) DO UPDATE SET available_at = excluded.available_at, " +
            "waiting_for_daemon_id = excluded.waiting_for_daemon_id",
          execution.runId,
          ctx.now() + NEXT_STEP_RETRY_DELAY_MS,
          execution.daemonId,
        );
        // The scheduler only retries wakeups for accepted/queued runs, so
        // park the run as queued while its next step waits for dispatch.
        ctx.sql.run(
          "UPDATE trigger_runs SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'running'",
          ctx.now(),
          execution.runId,
        );
      });
    }
  }

  return getExecution(ctx, executionId) ?? execution;
}

export async function succeedExecution(
  ctx: HubContext,
  executionId: string,
  summary?: string | null,
  options: FinalizeExecutionOptions = {},
): Promise<ExecutionRecord | undefined> {
  return finalizeExecution(
    ctx,
    executionId,
    "succeeded",
    {
      summary: summary ?? null,
      error: null,
    },
    options,
  );
}

/**
 * Fail an execution. `reason` is stored as executions.error; the optional
 * human-readable `summary` is stored as executions.summary.
 */
export async function failExecution(
  ctx: HubContext,
  executionId: string,
  reason: string,
  summary?: string | null,
  options: FinalizeExecutionOptions = {},
): Promise<ExecutionRecord | undefined> {
  return finalizeExecution(
    ctx,
    executionId,
    "failed",
    {
      summary: summary ?? null,
      error: reason,
    },
    options,
  );
}

/** Aliases (upstream naming). */
export const completeExecution = succeedExecution;
export const failAgentExecution = failExecution;
export const completeAgentExecution = succeedExecution;

/**
 * Finish an execution from the agent (MCP finish_execution tool):
 * succeeded stores the summary; failed uses the summary as the reason.
 */
export async function finishExecution(
  ctx: HubContext,
  executionId: string,
  status: "succeeded" | "failed",
  summary: string,
  output?: unknown,
): Promise<ExecutionRecord | undefined> {
  // agentReported: the agent is still finishing the turn that called the
  // tool, so a workspace archive waits for its idle update (archive.ts).
  // supersedeSessionSiblings: finishing one turn cancels any other live
  // turns left in the same continuation session.
  const options: FinalizeExecutionOptions = {
    agentReported: true,
    supersedeSessionSiblings: true,
  };
  if (status === "succeeded") {
    return finalizeExecution(
      ctx,
      executionId,
      "succeeded",
      {
        summary: summary ?? null,
        error: null,
        ...(output !== undefined ? { output } : {}),
      },
      options,
    );
  }
  return failExecution(
    ctx,
    executionId,
    summary.trim() !== "" ? summary : "failed",
    summary,
    options,
  );
}

export function deadlineReasonFor(
  kind: "startup" | "hard" | "idle",
  context?: { deviceOffline?: boolean },
): string {
  if (kind === "startup") return "startup_timeout";
  if (kind === "hard")
    return context?.deviceOffline === true ? "device_offline" : "step_hard_timeout";
  return "step_idle_timeout";
}

/**
 * Expire every non-terminal execution whose deadline has passed.
 * Issue #29 ordering: a due startup or idle deadline wins over
 * extension (startup/idle behave exactly as before); at the hard
 * deadline an eligible execution (recent activity, or an idle deadline
 * still armed in the future) is extended instead of failed, and only
 * an ineligible one fails. A hard-deadline failure is device_offline when
 * the execution's daemon has no live socket, otherwise step_hard_timeout.
 */
export async function expireDueExecutions(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  const hardReason = (execution: ExecutionRecord): string =>
    deadlineReasonFor("hard", {
      deviceOffline: ctx.sockets.connected(execution.daemonId) === undefined,
    });
  const rows = ctx.sql.all<ExecutionRow>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE status NOT IN ('succeeded', 'failed', 'cancelled') ORDER BY hard_deadline_at ASC, id ASC`,
  );
  for (const row of rows) {
    const execution = getExecution(ctx, row.id);
    if (execution === undefined || isTerminalExecutionStatus(execution.status)) continue;
    if (isStartupDeadlineDue(execution, now)) {
      await failExecution(ctx, execution.id, deadlineReasonFor("startup"));
      continue;
    }
    if (isIdleDeadlineDue(execution, now)) {
      await failExecution(ctx, execution.id, deadlineReasonFor("idle"));
      continue;
    }
    if (execution.hardDeadlineAt > now) continue;
    if (executionEligibleForExtension(execution, now)) {
      if (tryExtendExecutionDeadline(ctx, execution.id)) continue;
      // The extension lost a race (terminal, or no longer eligible):
      // re-read once and fail only if it is still live and hard-due.
      const current = getExecution(ctx, execution.id);
      if (current === undefined || isTerminalExecutionStatus(current.status)) continue;
      if (isStartupDeadlineDue(current, now)) {
        await failExecution(ctx, execution.id, deadlineReasonFor("startup"));
      } else if (isIdleDeadlineDue(current, now)) {
        await failExecution(ctx, execution.id, deadlineReasonFor("idle"));
      } else if (current.hardDeadlineAt <= now) {
        await failExecution(ctx, execution.id, hardReason(current));
      }
      continue;
    }
    await failExecution(ctx, execution.id, hardReason(execution));
  }
}

/** Earliest deadline among non-terminal executions (alarm scheduling). */
export function nextExecutionTimerAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(d) AS earliest FROM (" +
      "SELECT startup_deadline_at AS d FROM executions WHERE status = 'spawning' AND startup_deadline_at IS NOT NULL " +
      "UNION ALL SELECT idle_deadline_at FROM executions WHERE status NOT IN ('succeeded', 'failed', 'cancelled') AND idle_deadline_at IS NOT NULL " +
      "UNION ALL SELECT hard_deadline_at FROM executions WHERE status NOT IN ('succeeded', 'failed', 'cancelled')" +
      ")",
  );
  if (row === undefined || row.earliest === null) return null;
  return row.earliest;
}

export const RUN_TIMEOUT_REASON = "run_timeout";

/**
 * Run-deadline sweep (F3): any run in accepted/queued/running past its
 * trigger_runs.deadline_at becomes timed_out, its live execution is
 * failed (which releases the token lease), the wakeup is deleted, and a
 * failure comment is posted exactly once — the conditional claim below
 * is what makes the comment once-only across repeated timer passes.
 * Issue #29: a run whose live execution is eligible for extension is
 * extended instead (see executionEligibleForExtension); a run with no
 * live execution, or only inactive ones, times out exactly as before.
 */
export async function expireRunDeadlines(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  const rows = ctx.sql.all<RunRow>(
    "SELECT id, status, repo_full_name, installation_id, item_number FROM trigger_runs " +
      "WHERE status IN ('accepted', 'queued', 'running') AND deadline_at <= ? ORDER BY deadline_at ASC, id ASC",
    now,
  );
  for (const run of rows) {
    // Issue #29: evaluate/extend first (shared predicate) so the result
    // is independent of whether expireDueExecutions already ran in this
    // pass. A run with a live execution eligible for extension is never
    // timed out here — extending raises run.deadline_at past now.
    const liveBeforeClaim = ctx.sql.all<{ id: string }>(
      "SELECT id FROM executions WHERE run_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled') ORDER BY created_at ASC, id ASC",
      run.id,
    );
    let extendedAny = false;
    for (const entry of liveBeforeClaim) {
      const live = getExecution(ctx, entry.id);
      if (live === undefined || isTerminalExecutionStatus(live.status)) continue;
      if (!executionEligibleForExtension(live, now)) continue;
      if (tryExtendExecutionDeadline(ctx, live.id)) extendedAny = true;
    }
    if (extendedAny) continue;
    const claimed = ctx.sql.transaction((): boolean => {
      const updated = ctx.sql.run(
        "UPDATE trigger_runs SET status = 'timed_out', error = ?, updated_at = ? WHERE id = ? " +
          "AND status IN ('accepted', 'queued', 'running') AND deadline_at <= ?",
        RUN_TIMEOUT_REASON,
        now,
        run.id,
        now,
      );
      if (updated.changes === 0) return false;
      ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", run.id);
      // Atomic with the terminal transition (issue #21): the timeout comment
      // and 👎 survive DO eviction even if the first API call below fails.
      enqueueTerminalNotifications(ctx, run.id, {
        comment: {
          body: terminalFailureBody(githubLocaleOf(ctx.sql), null, RUN_TIMEOUT_REASON),
          kind: "failed",
        },
        reaction: "-1",
      });
      return true;
    });
    if (!claimed) continue;
    const live = ctx.sql.all<{ id: string }>(
      "SELECT id FROM executions WHERE run_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled') ORDER BY created_at ASC, id ASC",
      run.id,
    );
    for (const entry of live) {
      await failExecution(ctx, entry.id, RUN_TIMEOUT_REASON);
    }
  }
  // The live executions failed above saw an already-terminal run, so this
  // sweep owns their single terminal comment/reaction. Deliver immediately;
  // failures stay pending for the alarm-backed retry policy.
  await processDueNotifications(ctx);
}

/** Earliest deadline_at among non-terminal runs (alarm scheduling, F3). */
export function nextRunDeadlineAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(deadline_at) AS earliest FROM trigger_runs WHERE status IN ('accepted', 'queued', 'running')",
  );
  if (row === undefined || row.earliest === null) return null;
  return row.earliest;
}

export { stopRun } from "./stop";
