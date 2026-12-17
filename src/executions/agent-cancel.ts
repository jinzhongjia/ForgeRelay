import type { HubContext } from "../hub/context";
import { getExecution, type ExecutionRecord } from "./lifecycle";
import { sessionActiveExecutionIds } from "./sessions";

// Owed daemon agent cancel for a manual panel stop (issue #25). Modelled on
// archive.ts: state lives on the execution row (schema v16) so DO eviction,
// daemon reconnects and recovery sweeps never lose the interrupt and never
// send it twice:
//   NULL      no cancel owed
//   pending   cancel owed; send when due (cancel_due_at; NULL = wait for the
//             daemon to reconnect, or for an in-flight create_agent answer)
//   sent      cancel_agent_request in flight (pending_rpcs row)
//   done      daemon answered ok
//   failed    daemon rejected (error/rpc_error), or max attempts / 30 min
//   skipped   no agent exists, or a newer/other live turn on the same agent
//             session owns the agent now
//
// Rules pinned by tests:
//   - before EVERY send/retry, skip permanently when the same agent session
//     has an execution created after the stopped one (live or finished) or
//     any other live execution on the same agent/session;
//   - offline waits for reconnect without burning an attempt; bounded by
//     CANCEL_MAX_ATTEMPTS and CANCEL_MAX_AGE_MS since the stop, then failed
//     with a warn log;
//   - any answer is final and never changes run/execution state or posts a
//     comment;
//   - a still-sent create_agent answer is waited for, then the agent it
//     created is cancelled; a lost/timed-out/never-sent create is skipped
//     (the agent never received a prompt, and the Hub never creates a new
//     agent on stop);
//   - an auto_archive workspace waits for this cancel to reach a final state
//     (a workspace still unknown when the cancel is skipped archives as
//     skipped too).

export const CANCEL_RPC_KIND = "cancel_agent";
export const CANCEL_RPC_TIMEOUT_MS = 30_000;
export const CANCEL_MAX_ATTEMPTS = 5;
export const CANCEL_MAX_AGE_MS = 30 * 60_000;
export const CANCEL_RETRY_DELAY_MS = 30_000;

export type CancelState = "pending" | "sent" | "done" | "failed" | "skipped";

export function isFinalCancelState(state: string | null | undefined): boolean {
  return state === "done" || state === "failed" || state === "skipped";
}

/** Sends one cancel_agent_request; returns the requestId or null when offline. */
export type CancelSender = (
  ctx: HubContext,
  daemonId: string,
  agentId: string,
  executionId: string,
) => string | null;

interface CancelRow {
  id: string;
}

function wakeArchiveAfterCancel(ctx: HubContext, executionId: string): void {
  ctx.sql.run(
    "UPDATE executions SET archive_due_at = COALESCE(archive_due_at, ?) " +
      "WHERE id = ? AND archive_state = 'pending'",
    ctx.now(),
    executionId,
  );
}

function setCancelState(
  ctx: HubContext,
  executionId: string,
  from: CancelState | readonly CancelState[],
  to: CancelState,
  options: { dueAt?: number | null; attempts?: number } = {},
): boolean {
  const fromList = Array.isArray(from) ? from : [from];
  const fromSql = fromList.map(() => "?").join(", ");
  const fields: string[] = ["cancel_state = ?", "cancel_due_at = ?"];
  const bindings: Array<string | number | null> = [to, options.dueAt ?? null];
  if (options.attempts !== undefined) {
    fields.push("cancel_attempts = ?");
    bindings.push(options.attempts);
  }
  bindings.push(executionId, ...fromList);
  const updated = ctx.sql.run(
    `UPDATE executions SET ${fields.join(", ")} WHERE id = ? AND cancel_state IN (${fromSql})`,
    ...bindings,
  );
  if (updated.changes > 0 && isFinalCancelState(to)) {
    wakeArchiveAfterCancel(ctx, executionId);
  }
  return updated.changes > 0;
}

/**
 * True when a cancel must not be sent (now or ever): another execution on the
 * same agent session was created after the stopped one (live or finished), or
 * any other live execution shares the agent/session. Never stop a newer turn.
 */
export function shouldSkipAgentCancel(ctx: HubContext, execution: ExecutionRecord): boolean {
  if (execution.agentSessionId !== null) {
    const newer = ctx.sql.one<{ present: number }>(
      "SELECT 1 AS present FROM executions WHERE agent_session_id = ? AND id != ? " +
        "AND (created_at > ? OR (created_at = ? AND rowid > (SELECT rowid FROM executions WHERE id = ?))) LIMIT 1",
      execution.agentSessionId,
      execution.id,
      execution.createdAt,
      execution.createdAt,
      execution.id,
    );
    if (newer !== undefined) return true;
    if (sessionActiveExecutionIds(ctx, execution.agentSessionId, execution.id).length > 0) {
      return true;
    }
  }
  if (execution.agentId !== null) {
    const otherOnAgent = ctx.sql.one<{ present: number }>(
      "SELECT 1 AS present FROM executions WHERE daemon_id = ? AND agent_id = ? AND id != ? " +
        "AND (status IN ('pending', 'spawning', 'running') OR created_at > ? " +
        "OR (created_at = ? AND rowid > (SELECT rowid FROM executions WHERE id = ?))) LIMIT 1",
      execution.daemonId,
      execution.agentId,
      execution.id,
      execution.createdAt,
      execution.createdAt,
      execution.id,
    );
    if (otherOnAgent !== undefined) return true;
  }
  return false;
}

/**
 * A create_agent attempt for a stopped execution failed / returned no agent:
 * there is nothing to cancel, settle the owed cancel as skipped.
 */
export function recordStoppedCreateWithoutAgent(ctx: HubContext, executionId: string): void {
  setCancelState(ctx, executionId, "pending", "skipped");
}

/** Apply a daemon answer to a cancel_agent_request. Any answer is final. */
export function recordCancelResponse(
  ctx: HubContext,
  executionId: string,
  outcome: { ok: true } | { ok: false; error: string },
  daemonId: string,
): void {
  if (outcome.ok) {
    setCancelState(ctx, executionId, "sent", "done");
    return;
  }
  const changed = setCancelState(ctx, executionId, "sent", "failed");
  if (changed) {
    ctx.log("warn", "execution.cancel_failed", {
      executionId,
      daemonId,
      error: outcome.error,
    });
  }
}

function giveUpCancel(
  ctx: HubContext,
  execution: ExecutionRecord,
  daemonId: string,
  reason: "max_attempts" | "expired",
  attempts: number = execution.cancelAttempts,
): void {
  const changed = setCancelState(ctx, execution.id, ["pending", "sent"], "failed", { attempts });
  if (changed) {
    ctx.log("warn", "execution.cancel_gave_up", {
      executionId: execution.id,
      daemonId,
      attempts,
      reason,
    });
  }
}

/**
 * Send every owed and due agent cancel (optionally for one daemon). Safe to
 * call repeatedly (alarm, reconnect, after stop, after a create_agent answer).
 */
export function processAgentCancels(
  ctx: HubContext,
  cancelAgent: CancelSender,
  daemonId?: string,
): void {
  const now = ctx.now();
  const rows = ctx.sql.all<CancelRow>(
    "SELECT id FROM executions WHERE cancel_state IN ('pending', 'sent')" +
      (daemonId !== undefined ? " AND daemon_id = ?" : "") +
      " ORDER BY updated_at ASC, id ASC",
    ...(daemonId !== undefined ? [daemonId] : []),
  );
  for (const entry of rows) {
    let execution = getExecution(ctx, entry.id);
    if (execution === undefined) continue;
    if (execution.cancelState === "sent") {
      const inFlight = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = ? AND status = 'sent' LIMIT 1",
        execution.id,
        CANCEL_RPC_KIND,
      );
      if (inFlight !== undefined) {
        // Still in flight: keep waiting (its pending_rpcs deadline is in the
        // alarm), but the 30-minute stop bound still applies and a newer
        // turn still permanently skips the cancel.
        if (shouldSkipAgentCancel(ctx, execution)) {
          setCancelState(ctx, execution.id, ["pending", "sent"], "skipped");
          continue;
        }
        const requestedAt = execution.cancelRequestedAt ?? execution.updatedAt;
        if (now - requestedAt >= CANCEL_MAX_AGE_MS) {
          giveUpCancel(ctx, execution, execution.daemonId, "expired");
        }
        continue;
      }
      // Lost on reconnect or timed out without an answer: eligible for retry.
      if (
        !setCancelState(ctx, execution.id, "sent", "pending", {
          dueAt: now,
          attempts: execution.cancelAttempts,
        })
      ) {
        continue;
      }
      execution = getExecution(ctx, execution.id) ?? execution;
    }
    if (execution.cancelState !== "pending") continue;

    // Bounds beat the due-time early continue: nextCancelTimerAt includes
    // requested_at + CANCEL_MAX_AGE_MS, so an expired row must settle final
    // even when its retry due time is still in the future (no alarm spin).
    const requestedAt = execution.cancelRequestedAt ?? execution.updatedAt;
    if (now - requestedAt >= CANCEL_MAX_AGE_MS) {
      giveUpCancel(ctx, execution, execution.daemonId, "expired");
      continue;
    }
    if (execution.cancelAttempts >= CANCEL_MAX_ATTEMPTS) {
      giveUpCancel(ctx, execution, execution.daemonId, "max_attempts");
      continue;
    }
    // Before EVERY send and retry: never stop a newer turn / live execution.
    if (shouldSkipAgentCancel(ctx, execution)) {
      setCancelState(ctx, execution.id, ["pending", "sent"], "skipped");
      continue;
    }
    if (execution.cancelDueAt !== null && execution.cancelDueAt > now) continue;

    if (execution.agentId === null) {
      // A still-sent create_agent answer may create the agent: wait for it,
      // then cancel that agent. If the create was lost/timed-out/never sent,
      // no agent exists to cancel; skip (never resend create on stop).
      const inFlightCreate = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent' AND status = 'sent' LIMIT 1",
        execution.id,
      );
      if (inFlightCreate !== undefined) {
        if (execution.cancelDueAt !== null) {
          setCancelState(ctx, execution.id, "pending", "pending", {
            dueAt: null,
            attempts: execution.cancelAttempts,
          });
        }
        continue;
      }
      setCancelState(ctx, execution.id, "pending", "skipped");
      continue;
    }

    if (ctx.sockets.connected(execution.daemonId) === undefined) {
      // Offline: wait for the reconnect sweep (due NULL = send on connect)
      // without burning an attempt or re-arming the alarm.
      if (execution.cancelDueAt !== null) {
        setCancelState(ctx, execution.id, "pending", "pending", {
          dueAt: null,
          attempts: execution.cancelAttempts,
        });
      }
      continue;
    }
    const attempts = execution.cancelAttempts + 1;
    const requestId = cancelAgent(ctx, execution.daemonId, execution.agentId, execution.id);
    if (requestId === null) {
      if (attempts >= CANCEL_MAX_ATTEMPTS) {
        const latest = getExecution(ctx, execution.id) ?? execution;
        giveUpCancel(ctx, latest, latest.daemonId, "max_attempts", attempts);
      } else {
        setCancelState(ctx, execution.id, "pending", "pending", {
          dueAt: now + CANCEL_RETRY_DELAY_MS,
          attempts,
        });
      }
      continue;
    }
    const moved = ctx.sql.run(
      "UPDATE executions SET cancel_state = 'sent', cancel_due_at = NULL, cancel_attempts = ? " +
        "WHERE id = ? AND cancel_state = 'pending'",
      attempts,
      execution.id,
    );
    if (moved.changes === 0) {
      // Lost a race (cancel state changed meanwhile): drop this pending RPC row.
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'lost' WHERE request_id = ? AND status = 'sent'",
        requestId,
      );
    }
  }
}

/** Earliest time the next cancel work is due (alarm scheduling). */
export function nextCancelTimerAt(ctx: HubContext): number | null {
  const row = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(d) AS earliest FROM (" +
      "SELECT cancel_due_at AS d FROM executions WHERE cancel_state = 'pending' AND cancel_due_at IS NOT NULL " +
      "UNION ALL SELECT cancel_requested_at + ? AS d FROM executions " +
      "WHERE cancel_state IN ('pending', 'sent') AND cancel_requested_at IS NOT NULL " +
      "UNION ALL SELECT ? AS d FROM executions e WHERE e.cancel_state = 'sent' " +
      "AND NOT EXISTS (SELECT 1 FROM pending_rpcs p WHERE p.execution_id = e.id AND p.kind = ? AND p.status = 'sent')" +
      ")",
    CANCEL_MAX_AGE_MS,
    ctx.now(),
    CANCEL_RPC_KIND,
  );
  if (row === undefined || row.earliest === null) return null;
  return row.earliest;
}
