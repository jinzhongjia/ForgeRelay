import type { HubContext } from "../hub/context";
import { sessionActiveExecutionIds } from "./sessions";

// Workspace auto-archive (issue #3; upstream `run.auto_archive` +
// `.reference/hub/src/daemons/lifecycle.ts` deriveHubAction /
// reconcileHubAction / recoverPendingHubActions, daemon control
// `archive_workspace_request`).
//
// State lives on the execution row (schema v10) so DO eviction, daemon
// reconnects and recovery replays never archive twice:
//   NULL      step did not opt in (auto_archive false/omitted)
//   pending   archive owed; send once archive_due_at <= now (NULL due =
//             wait: the daemon is offline, or another turn of the same
//             continuation session is still active). A lost/timed-out
//             request returns here too: the first ARCHIVE_MAX_ATTEMPTS
//             sends keep the short ARCHIVE_RETRY_DELAY_MS cadence, then
//             further attempts back off 5 min, doubling per attempt and
//             capped at 60 min, until ARCHIVE_MAX_AGE_MS (7 days) after the
//             execution became terminal
//   sent      archive_workspace_request in flight (pending_rpcs row)
//   done      daemon acknowledged the archive
//   failed    daemon rejected it (old daemon / unknown request / error), or
//             ARCHIVE_MAX_AGE_MS passed since the execution became terminal
//             — logged, never fails the run
//   skipped   nothing to archive here (no workspace, or a later turn of the
//             same continuation session owns the cleanup)
//
// Behaviour pinned by tests:
//   - failed executions are archived too (upstream deriveHubAction returns
//     "archive" whenever launchIntent.autoArchive is true, for both
//     succeeded and failed);
//   - the archive is only sent once the run itself is terminal (issue #3:
//     "execution terminal and run finally complete"), so a multi-step run keeps every step's
//     workspace until the run ends;
//   - a continuation session is archived only after its LAST active turn
//     ends: a turn that finishes while another is still active keeps a
//     pending archive (due_at NULL) without sending; a later active
//     execution postpones an archive that has not gone out yet. Only the
//     newest auto_archive turn owns the session's pending archive (earlier
//     pending rows become 'skipped'); a later non-archive turn still wakes
//     the pending archive when the session goes quiet. The archived
//     workspace is restored by the next turn's watch (workspace.recovery.*),
//     see daemons/rpc.ts;
//   - when the agent itself reported completion (MCP finish_execution) the
//     agent is still finishing its turn, so the archive waits for its next
//     idle update or ARCHIVE_AGENT_FINISH_GRACE_MS, whichever comes first
//     (upstream defers the hub action until the agent goes idle);
//   - issue #25: when a manual stop owes an agent cancel (cancel_state
//     pending/sent), the archive waits until the cancel reaches a final
//     state (done/failed/skipped). A workspace that only becomes known from
//     the late create_agent response is therefore not marked skipped.
//   - "no answer" is not final: an unacknowledged send (RPC timed out or
//     lost on a dead device / reconnect) goes back to pending with backoff;
//     only a daemon rejection or the 7-day max age is final. The age check
//     also settles rows owed while offline, and an expired row is never sent;
//   - a fresh device session (session-v1 server_info or legacy ready) makes
//     that daemon's pending rows with archive_attempts > 0 due at once and
//     resends lost `sent` rows, whatever their attempt count. Rows with
//     archive_attempts = 0 keep their agent-reported grace period. Other
//     callers of runWorkspaceArchives (alarms, completion sweeps) must not
//     bypass the backoff;
//   - no archive state may make the alarm spin: every due row a sweep
//     visits either advances, gets a future due time, or is settled.

export const ARCHIVE_RPC_KIND = "archive_workspace";
export const ARCHIVE_RPC_TIMEOUT_MS = 30_000;
export const ARCHIVE_AGENT_FINISH_GRACE_MS = 60_000;
export const ARCHIVE_MAX_ATTEMPTS = 3;
export const ARCHIVE_RETRY_DELAY_MS = 30_000;
export const ARCHIVE_BACKOFF_BASE_MS = 5 * 60_000;
export const ARCHIVE_BACKOFF_MAX_MS = 60 * 60_000;
export const ARCHIVE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export type ArchiveState = "pending" | "sent" | "done" | "failed" | "skipped";

const RUN_TERMINAL_SQL = "('succeeded', 'failed', 'timed_out', 'rejected', 'cancelled')";
const CANCEL_FINAL_SQL = "('done', 'failed', 'skipped')";

export interface ArchivePlanInput {
  id: string;
  agentSessionId: string | null;
  workspaceId: string | null;
  launchIntent: { autoArchive?: unknown; [key: string]: unknown };
}

/**
 * Delay after the `attempts`-th unanswered archive send.
 * The first ARCHIVE_MAX_ATTEMPTS sends keep today's timing
 * (ARCHIVE_RETRY_DELAY_MS); from attempt 3 on the delay is 5 min, doubling
 * per further attempt and capped at 60 min. The exponent is clamped so very
 * large attempt counts cannot overflow.
 */
export function archiveRetryDelayMs(attempts: number): number {
  if (!Number.isFinite(attempts)) return ARCHIVE_BACKOFF_MAX_MS;
  if (attempts < ARCHIVE_MAX_ATTEMPTS) return ARCHIVE_RETRY_DELAY_MS;
  // 5 min * 2^4 = 80 min already exceeds the 60 min cap.
  const doublings = Math.min(Math.max(0, Math.floor(attempts) - ARCHIVE_MAX_ATTEMPTS), 4);
  return Math.min(ARCHIVE_BACKOFF_MAX_MS, ARCHIVE_BACKOFF_BASE_MS * 2 ** doublings);
}

/**
 * Record the archive decision for an execution that just became terminal.
 * Synchronous SQL only; the request itself is sent by
 * processWorkspaceArchives. Idempotent: an execution that already has an
 * archive_state keeps it.
 */
export function planWorkspaceArchive(
  ctx: HubContext,
  execution: ArchivePlanInput,
  options: { agentReported?: boolean } = {},
): ArchiveState | null {
  const sessionId = execution.agentSessionId;
  const hasActiveTurn =
    sessionId !== null && sessionActiveExecutionIds(ctx, sessionId, execution.id).length > 0;

  if (execution.launchIntent.autoArchive !== true) {
    // A later turn that does not archive still has to wake an earlier
    // auto_archive turn of the session once the session goes quiet.
    if (!hasActiveTurn) wakeSessionArchives(ctx, sessionId);
    return null;
  }

  const current = ctx.sql.one<{
    archive_state: string | null;
    cancel_state: string | null;
  }>("SELECT archive_state, cancel_state FROM executions WHERE id = ?", execution.id);
  if (current === undefined) return null;
  if (current.archive_state !== null) return current.archive_state as ArchiveState;

  const now = ctx.now();
  let state: ArchiveState = "pending";
  let dueAt: number | null = null;
  const cancelPending = current.cancel_state === "pending" || current.cancel_state === "sent";
  if (execution.workspaceId === null || execution.workspaceId === "") {
    if (cancelPending) {
      // Issue #25: the stopped execution's in-flight create_agent may still
      // yield a workspace; wait for cancel to reach a final state (waking
      // this archive then) instead of permanently skipping it now.
      state = "pending";
      dueAt = null;
    } else {
      state = "skipped";
    }
  } else if (hasActiveTurn || cancelPending) {
    // Another turn still steers this agent: wait (due_at NULL) until the
    // session's last active execution finishes.
    dueAt = null;
  } else {
    dueAt = now + (options.agentReported === true ? ARCHIVE_AGENT_FINISH_GRACE_MS : 0);
  }
  ctx.sql.run(
    "UPDATE executions SET archive_state = ?, archive_due_at = ?, archive_attempts = 0 " +
      "WHERE id = ? AND archive_state IS NULL",
    state,
    dueAt,
    execution.id,
  );
  if (state === "pending" && sessionId !== null) {
    // Earlier pending turns of this session are covered by this (later)
    // archive: one workspace, one archive request.
    ctx.sql.run(
      "UPDATE executions SET archive_state = 'skipped', archive_due_at = NULL " +
        "WHERE agent_session_id = ? AND id != ? AND archive_state = 'pending'",
      sessionId,
      execution.id,
    );
  }
  return state;
}

/** Make waiting session archives due once no execution of the session is active. */
function wakeSessionArchives(ctx: HubContext, sessionId: string | null): void {
  if (sessionId === null) return;
  if (sessionActiveExecutionIds(ctx, sessionId).length > 0) return;
  ctx.sql.run(
    "UPDATE executions SET archive_due_at = ? WHERE agent_session_id = ? " +
      "AND archive_state = 'pending' AND archive_due_at IS NULL",
    ctx.now(),
    sessionId,
  );
}

/**
 * The agent of a finished execution went idle: its turn is over, so a
 * pending archive may be sent right away instead of waiting out the grace
 * period. Returns true when at least one archive became due.
 */
export function markArchiveDueOnIdle(ctx: HubContext, daemonId: string, agentId: string): boolean {
  const now = ctx.now();
  const updated = ctx.sql.run(
    "UPDATE executions SET archive_due_at = ? WHERE daemon_id = ? AND agent_id = ? " +
      "AND archive_state = 'pending' AND archive_due_at IS NOT NULL AND archive_due_at > ?",
    now,
    daemonId,
    agentId,
    now,
  );
  return updated.changes > 0;
}

/**
 * Fresh device session hook (session-v1 server_info and legacy ready): make
 * a daemon's backed-off pending archives due immediately, and turn lost
 * `sent` rows back into pending so they are resent on this connect whatever
 * their attempt count. Rows with archive_attempts = 0 are untouched (their
 * agent-reported grace period is preserved). Only the connect path calls
 * this; non-connect sweeps must respect the backoff.
 */
export function prepareWorkspaceArchivesForConnect(ctx: HubContext, daemonId: string): void {
  const now = ctx.now();
  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE executions SET archive_due_at = ? WHERE daemon_id = ? " +
        "AND archive_state = 'pending' AND archive_attempts > 0",
      now,
      daemonId,
    );
    ctx.sql.run(
      "UPDATE executions SET archive_state = 'pending', archive_due_at = ? WHERE daemon_id = ? " +
        "AND archive_state = 'sent' AND NOT EXISTS (" +
        "SELECT 1 FROM pending_rpcs p WHERE p.execution_id = executions.id AND p.kind = ? AND p.status = 'sent'" +
        ")",
      now,
      daemonId,
      ARCHIVE_RPC_KIND,
    );
  });
}

/** Sends one archive_workspace_request; returns the requestId or null when offline. */
export type ArchiveSender = (
  ctx: HubContext,
  daemonId: string,
  workspaceId: string,
  executionId: string,
) => string | null;

interface ArchiveRow {
  id: string;
  daemon_id: string;
  workspace_id: string | null;
  agent_session_id: string | null;
  archive_state: string;
  archive_due_at: number | null;
  archive_attempts: number;
  cancel_state: string | null;
  terminal_at: number;
}

function setArchive(
  ctx: HubContext,
  executionId: string,
  from: ArchiveState,
  to: ArchiveState,
  dueAt: number | null,
  attempts?: number,
): void {
  if (attempts === undefined) {
    ctx.sql.run(
      "UPDATE executions SET archive_state = ?, archive_due_at = ? WHERE id = ? AND archive_state = ?",
      to,
      dueAt,
      executionId,
      from,
    );
  } else {
    ctx.sql.run(
      "UPDATE executions SET archive_state = ?, archive_due_at = ?, archive_attempts = ? " +
        "WHERE id = ? AND archive_state = ?",
      to,
      dueAt,
      attempts,
      executionId,
      from,
    );
  }
}

/**
 * Send every archive that is owed and due (optionally for one daemon).
 * Safe to call repeatedly (alarm, reconnect, run completion): 'sent' rows
 * with a live pending RPC are left alone; 'sent' rows whose RPC was lost
 * (reconnect) or timed out are retried on the short cadence for the first
 * ARCHIVE_MAX_ATTEMPTS sends and backed off after that until the 7-day max
 * age settles them as failed. Reconnect resets happen in
 * prepareWorkspaceArchivesForConnect, not here.
 */
export function processWorkspaceArchives(
  ctx: HubContext,
  send: ArchiveSender,
  daemonId?: string,
): void {
  const now = ctx.now();
  const rows = ctx.sql.all<ArchiveRow>(
    "SELECT e.id, e.daemon_id, e.workspace_id, e.agent_session_id, e.archive_state, " +
      "e.archive_due_at, e.archive_attempts, e.cancel_state, " +
      // Terminal timestamp: executions.updated_at is stamped at the terminal
      // transition, but a late create_agent answer for a stopped execution
      // (rpc.ts) bumps it again. step_runs.updated_at is stamped in the same
      // terminal transaction and never moved by archive/cancel/activity code,
      // so take the earlier of the two (falling back to executions for rows
      // without a step_runs row). Archive/cancel bookkeeping itself never
      // touches either column.
      "MIN(e.updated_at, COALESCE(s.updated_at, e.updated_at)) AS terminal_at " +
      "FROM executions e JOIN trigger_runs r ON r.id = e.run_id " +
      "LEFT JOIN step_runs s ON s.id = e.step_run_id " +
      `WHERE e.archive_state IN ('pending', 'sent') AND r.status IN ${RUN_TERMINAL_SQL}` +
      (daemonId !== undefined ? " AND e.daemon_id = ?" : "") +
      " ORDER BY e.updated_at ASC, e.id ASC",
    ...(daemonId !== undefined ? [daemonId] : []),
  );
  for (const row of rows) {
    // Max age applies to every owed row, including ones waiting offline
    // (due_at NULL): an expired row is never sent again.
    if (now - row.terminal_at >= ARCHIVE_MAX_AGE_MS) {
      setArchive(
        ctx,
        row.id,
        row.archive_state as ArchiveState,
        "failed",
        null,
        row.archive_attempts,
      );
      ctx.log("warn", "execution.archive_gave_up", {
        executionId: row.id,
        daemonId: row.daemon_id,
        attempts: row.archive_attempts,
        reason: "expired",
      });
      continue;
    }
    // Issue #25: a manual stop cancels the agent before archiving; wait for
    // the cancel to settle (its final transition wakes archive_due_at).
    if (
      row.cancel_state !== null &&
      row.cancel_state !== "done" &&
      row.cancel_state !== "failed" &&
      row.cancel_state !== "skipped"
    ) {
      if (row.archive_state === "pending" && row.archive_due_at !== null) {
        setArchive(ctx, row.id, "pending", "pending", null);
      }
      continue;
    }
    let attempts = row.archive_attempts;
    if (row.archive_state === "sent") {
      const inFlight = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = ? AND status = 'sent' LIMIT 1",
        row.id,
        ARCHIVE_RPC_KIND,
      );
      if (inFlight !== undefined) continue;
      // Lost on reconnect or timed out without an answer.
      if (attempts >= ARCHIVE_MAX_ATTEMPTS) {
        setArchive(ctx, row.id, "sent", "pending", now + archiveRetryDelayMs(attempts), attempts);
        continue;
      }
      setArchive(ctx, row.id, "sent", "pending", null);
    } else if (row.archive_due_at !== null && row.archive_due_at > now) {
      continue;
    }

    if (row.workspace_id === null || row.workspace_id === "") {
      setArchive(ctx, row.id, "pending", "skipped", null);
      continue;
    }
    if (
      row.agent_session_id !== null &&
      sessionActiveExecutionIds(ctx, row.agent_session_id).length > 0
    ) {
      // A continuation turn is still active: never archive under it. Keep
      // the archive owed, but clear due_at so the alarm does not spin; the
      // last active turn's completion wakes it (planWorkspaceArchive).
      if (row.archive_state === "pending" && row.archive_due_at !== null) {
        setArchive(ctx, row.id, "pending", "pending", null);
      }
      continue;
    }
    if (ctx.sockets.connected(row.daemon_id) === undefined) {
      // Offline: wait for the reconnect sweep (NULL due = send on connect),
      // without burning an attempt or re-arming the alarm.
      setArchive(ctx, row.id, "pending", "pending", null);
      continue;
    }
    attempts += 1;
    const requestId = send(ctx, row.daemon_id, row.workspace_id, row.id);
    if (requestId === null) {
      setArchive(ctx, row.id, "pending", "pending", now + archiveRetryDelayMs(attempts), attempts);
      continue;
    }
    setArchive(ctx, row.id, "pending", "sent", null, attempts);
  }
}

/**
 * Apply a daemon answer to an archive_workspace_request. Any rejection
 * (rpc_error from an older daemon that does not know the request, an
 * error string, success/accepted false) is final: logged as a warning and
 * never surfaced as a run failure.
 */
export function recordArchiveResponse(
  ctx: HubContext,
  executionId: string,
  outcome: { ok: true } | { ok: false; error: string },
  daemonId: string,
): void {
  if (outcome.ok) {
    setArchive(ctx, executionId, "sent", "done", null);
    return;
  }
  setArchive(ctx, executionId, "sent", "failed", null);
  ctx.log("warn", "execution.archive_failed", {
    executionId,
    daemonId,
    error: outcome.error,
  });
}

/**
 * Earliest time the alarm must wake for archives: a pending retry due time,
 * or the 7-day expiry of any still-owed row (including offline rows with
 * due_at NULL, so nothing stays owed forever). A due row a sweep cannot
 * change is either cleared (offline/active) or settled, so this never spins.
 */
export function nextArchiveTimerAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(d) AS earliest FROM (" +
      "SELECT e.archive_due_at AS d FROM executions e JOIN trigger_runs r ON r.id = e.run_id " +
      `WHERE e.archive_state = 'pending' AND e.archive_due_at IS NOT NULL AND r.status IN ${RUN_TERMINAL_SQL} ` +
      `AND (e.cancel_state IS NULL OR e.cancel_state IN ${CANCEL_FINAL_SQL}) ` +
      "UNION ALL " +
      "SELECT MIN(e.updated_at, COALESCE(s.updated_at, e.updated_at)) + ? AS d FROM executions e " +
      "JOIN trigger_runs r ON r.id = e.run_id LEFT JOIN step_runs s ON s.id = e.step_run_id " +
      `WHERE e.archive_state IN ('pending', 'sent') AND r.status IN ${RUN_TERMINAL_SQL} ` +
      `AND (e.cancel_state IS NULL OR e.cancel_state IN ${CANCEL_FINAL_SQL})` +
      ")",
    ARCHIVE_MAX_AGE_MS,
  );
  if (row === undefined || row.earliest === null) return null;
  return row.earliest;
}
