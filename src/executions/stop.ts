import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import { enqueueTerminalNotifications, processDueNotifications } from "../hub/notifications";
import { getDaemonRow } from "../daemons/enrollment";
import {
  getExecution,
  planArchiveForTerminalExecution,
  releaseLeasesForTerminalExecution,
  STOPPED_BY_USER_REASON,
  supersedeLiveExecutionsInTransaction,
  type ExecutionRecord,
} from "./lifecycle";
import { runAgentCancels, runWorkspaceArchives } from "../daemons/rpc";
import { translateGitHubMessage } from "../i18n/github/format";
import { githubLocaleOf } from "../i18n/preferences";

// Manual panel stop for a live run (issue #25). One transaction transitions
// the run, every live execution and all non-terminal steps to cancelled /
// stopped_by_user (idle deadlines cleared, wakeups deleted), records the owed
// daemon agent cancel durably, enqueues the terminal comment + 👎 and audits
// run.stop. Missing or already-terminal runs are a no-op (idempotent; a
// terminal state is never overwritten). After commit the same follow-up as
// finalizeExecution runs: lease release, workspace archive plan, due
// notifications, the agent-cancel sweep, and dispatch for the daemon's next
// queued work. Timeouts keep their existing behaviour (no auto-stop here).
//
// The synchronous transaction half and the post-commit follow-up are shared
// with automatic PR-close cancellation (src/executions/pr-close.ts) so both
// stop a running execution exactly the same way; only manual stop enqueues
// the stop comment + 👎 and audits run.stop.

const RUN_TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
]);

export const STOPPED_COMMENT_BODY = "Run stopped manually in the panel.";

interface StopTransactionResult {
  stopped: boolean;
  cancelledExecutionIds: string[];
}

export interface CancelRunOptions {
  /** Keep an in-flight create_agent RPC answerable so the created agent can be cancelled. */
  preserveCreateAgent?: boolean;
}

export interface CancelRunTransactionResult {
  cancelled: boolean;
  cancelledExecutionIds: string[];
}

/**
 * Cancel one unfinished run inside the caller's open SQL transaction. Must be
 * called synchronously inside `ctx.sql.transaction`: cancels live executions
 * and remaining non-terminal steps, transitions the run to `cancelled` with
 * the given error code, deletes its wakeup, and records each owed daemon
 * agent cancel durably (same cancel-state rules as the manual panel stop).
 */
export function cancelRunInTransaction(
  ctx: HubContext,
  runId: string,
  reason: string,
  options: CancelRunOptions = {},
): CancelRunTransactionResult {
  const now = ctx.now();
  const run = ctx.sql.one<{ status: string }>(
    "SELECT status FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (run === undefined || RUN_TERMINAL_STATUSES.has(run.status)) {
    return { cancelled: false, cancelledExecutionIds: [] };
  }
  const liveRows = ctx.sql.all<{ id: string }>(
    "SELECT id FROM executions WHERE run_id = ? AND status IN ('pending', 'spawning', 'running') " +
      "ORDER BY created_at ASC, id ASC",
    runId,
  );
  const superseded = supersedeLiveExecutionsInTransaction(
    ctx,
    liveRows.map((row) => row.id),
    reason,
    { preserveCreateAgent: options.preserveCreateAgent === true },
  );
  // A `running` run between steps has no live execution; cancel the run,
  // all remaining steps and its wakeup unconditionally (idempotent when
  // supersede already did it above).
  ctx.sql.run(
    "UPDATE trigger_runs SET status = 'cancelled', error = ?, updated_at = ? " +
      "WHERE id = ? AND status IN ('accepted', 'queued', 'running')",
    reason,
    now,
    runId,
  );
  ctx.sql.run(
    "UPDATE step_runs SET status = 'cancelled', updated_at = ? WHERE run_id = ? " +
      "AND status NOT IN ('succeeded', 'failed', 'cancelled', 'skipped')",
    now,
    runId,
  );
  ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", runId);

  const cancelledExecutionIds: string[] = [];
  for (const item of superseded) {
    const execution = getExecution(ctx, item.executionId);
    if (execution === undefined || execution.status !== "cancelled" || execution.error !== reason) {
      continue;
    }
    cancelledExecutionIds.push(execution.id);
    let cancelState: "pending" | "skipped" = "skipped";
    let cancelDueAt: number | null = null;
    if (execution.agentId !== null) {
      cancelState = "pending";
      cancelDueAt = now;
    } else {
      // No agent id yet: only a create_agent RPC still `sent` can be
      // answered later; keep it answerable (due NULL = wait for the answer)
      // and cancel the agent it creates. A lost/timed-out/never-sent create
      // has no agent to cancel -> skipped immediately at stop.
      const inFlightCreate = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent' AND status = 'sent' LIMIT 1",
        execution.id,
      );
      if (inFlightCreate !== undefined) {
        cancelState = "pending";
        cancelDueAt = null;
      }
    }
    ctx.sql.run(
      "UPDATE executions SET cancel_state = ?, cancel_due_at = ?, cancel_attempts = 0, cancel_requested_at = ? " +
        "WHERE id = ? AND cancel_state IS NULL",
      cancelState,
      cancelDueAt,
      now,
      execution.id,
    );
  }
  return { cancelled: true, cancelledExecutionIds };
}

export interface CancellationFollowupOptions {
  /** Log event used when dispatching freed daemon capacity fails. */
  dispatchFailureEvent: string;
  /** Extra non-secret fields for that warning log. */
  dispatchFailureFields?: Record<string, unknown>;
}

/**
 * Post-commit follow-up for cancelled executions: release GitHub token
 * leases, plan workspace archives, deliver due notifications, send owed
 * daemon agent cancels, run the archive sweep, then dispatch the next queued
 * work for each freed daemon.
 */
export async function followUpCancelledExecutions(
  ctx: HubContext,
  cancelledExecutionIds: readonly string[],
  options: CancellationFollowupOptions,
): Promise<void> {
  const cancelledExecutions: ExecutionRecord[] = [];
  for (const executionId of cancelledExecutionIds) {
    const execution = getExecution(ctx, executionId);
    if (execution === undefined) continue;
    cancelledExecutions.push(execution);
    releaseLeasesForTerminalExecution(ctx, execution);
    planArchiveForTerminalExecution(ctx, execution);
  }

  await processDueNotifications(ctx);
  // Owed agent cancels go first; the archive sweep immediately follows so a
  // workspace with no cancel owed (or whose cancel skipped) archives now.
  await runAgentCancels(ctx);
  runWorkspaceArchives(ctx);

  const daemonIds = new Set(cancelledExecutions.map((execution) => execution.daemonId));
  for (const daemonId of daemonIds) {
    const daemon = getDaemonRow(ctx, daemonId);
    const generation = daemon?.generation ?? 0;
    try {
      await ctx.dispatcher.onConnected(ctx, daemonId, generation);
    } catch (dispatchError) {
      ctx.log("warn", options.dispatchFailureEvent, {
        ...(options.dispatchFailureFields ?? {}),
        daemonId,
        error: dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
      });
    }
  }
}

export async function stopRun(ctx: HubContext, runId: string, actor: string): Promise<boolean> {
  const outcome = ctx.sql.transaction((): StopTransactionResult => {
    const cancellation = cancelRunInTransaction(ctx, runId, STOPPED_BY_USER_REASON, {
      preserveCreateAgent: true,
    });
    if (!cancellation.cancelled) {
      return { stopped: false, cancelledExecutionIds: [] };
    }
    enqueueTerminalNotifications(ctx, runId, {
      comment: {
        body: translateGitHubMessage(githubLocaleOf(ctx.sql), "github.run.stoppedByUser"),
        kind: "notice",
      },
      reaction: "-1",
    });
    audit(ctx, actor, "run.stop", runId, {});
    return { stopped: true, cancelledExecutionIds: cancellation.cancelledExecutionIds };
  });

  if (!outcome.stopped) return false;

  await followUpCancelledExecutions(ctx, outcome.cancelledExecutionIds, {
    dispatchFailureEvent: "run.stop_dispatch_failed",
    dispatchFailureFields: { runId },
  });
  return true;
}
