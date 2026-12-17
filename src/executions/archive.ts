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
//             continuation session is still active)
//   sent      archive_workspace_request in flight (pending_rpcs row)
//   done      daemon acknowledged the archive
//   failed    daemon rejected it (old daemon / unknown request / error) or
//             every attempt was lost — logged, never fails the run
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

export const ARCHIVE_RPC_KIND = "archive_workspace";
export const ARCHIVE_RPC_TIMEOUT_MS = 30_000;
export const ARCHIVE_AGENT_FINISH_GRACE_MS = 60_000;
export const ARCHIVE_MAX_ATTEMPTS = 3;
export const ARCHIVE_RETRY_DELAY_MS = 30_000;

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
 * (reconnect) or timed out are retried up to ARCHIVE_MAX_ATTEMPTS.
 */
export function processWorkspaceArchives(
  ctx: HubContext,
  send: ArchiveSender,
  daemonId?: string,
): void {
  const now = ctx.now();
  const rows = ctx.sql.all<ArchiveRow>(
    "SELECT e.id, e.daemon_id, e.workspace_id, e.agent_session_id, e.archive_state, " +
      "e.archive_due_at, e.archive_attempts, e.cancel_state FROM executions e JOIN trigger_runs r ON r.id = e.run_id " +
      `WHERE e.archive_state IN ('pending', 'sent') AND r.status IN ${RUN_TERMINAL_SQL}` +
      (daemonId !== undefined ? " AND e.daemon_id = ?" : "") +
      " ORDER BY e.updated_at ASC, e.id ASC",
    ...(daemonId !== undefined ? [daemonId] : []),
  );
  for (const row of rows) {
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
        setArchive(ctx, row.id, "sent", "failed", null);
        ctx.log("warn", "execution.archive_gave_up", {
          executionId: row.id,
          daemonId: row.daemon_id,
          attempts,
        });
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
      setArchive(
        ctx,
        row.id,
        "pending",
        attempts >= ARCHIVE_MAX_ATTEMPTS ? "failed" : "pending",
        attempts >= ARCHIVE_MAX_ATTEMPTS ? null : now + ARCHIVE_RETRY_DELAY_MS,
        attempts,
      );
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

/** Earliest due archive whose run is terminal (alarm scheduling). */
export function nextArchiveTimerAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(e.archive_due_at) AS earliest FROM executions e JOIN trigger_runs r ON r.id = e.run_id " +
      `WHERE e.archive_state = 'pending' AND e.archive_due_at IS NOT NULL AND r.status IN ${RUN_TERMINAL_SQL} ` +
      `AND (e.cancel_state IS NULL OR e.cancel_state IN ${CANCEL_FINAL_SQL})`,
  );
  if (row === undefined || row.earliest === null) return null;
  return row.earliest;
}
