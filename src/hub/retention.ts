import type { HubContext } from "./context";

// Data retention (design §5): receipts 7 days, runs 90 days, delivery
// checks 3 days, expired enrollment tokens. F17 adds: executions and
// pending_rpcs belonging to deleted runs, answered/lost/timed_out
// pending_rpcs older than 7 days, and token_leases past expires_at. Issue #21
// adds terminal-notification rows: delivered/abandoned rows age out with the
// 90-day run retention, and rows belonging to deleted runs go with them. Runs
// the once-a-day cleanup pass and re-arms meta.next_retention_at.

const DAY_MS = 24 * 60 * 60_000;
const RECEIPT_RETENTION_MS = 7 * DAY_MS;
const RUN_RETENTION_MS = 90 * DAY_MS;
const DELIVERY_CHECK_RETENTION_MS = 3 * DAY_MS;
const RPC_RETENTION_MS = 7 * DAY_MS;
const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;

const FINISHED_STATUSES = "('succeeded', 'failed', 'timed_out', 'rejected', 'cancelled')";

export async function runRetention(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  const receiptCutoff = now - RECEIPT_RETENTION_MS;
  const runCutoff = now - RUN_RETENTION_MS;
  const deliveryCheckCutoff = now - DELIVERY_CHECK_RETENTION_MS;
  const rpcCutoff = now - RPC_RETENTION_MS;

  ctx.sql.transaction(() => {
    // Finished runs older than 90 days go first (with their executions,
    // those executions' pending RPCs, step runs, routing decisions,
    // terminal-notification rows and any stale wakeup), fully before receipts
    // so a receipt referenced only by such a run becomes collectable below. (F17)
    ctx.sql.run(
      "DELETE FROM pending_notifications WHERE status IN ('delivered', 'abandoned') AND updated_at < ?",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM pending_notifications WHERE run_id IN (" +
        `SELECT id FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM pending_rpcs WHERE execution_id IN (" +
        "SELECT e.id FROM executions e JOIN trigger_runs r ON r.id = e.run_id " +
        `WHERE r.status IN ${FINISHED_STATUSES} AND r.updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM executions WHERE run_id IN (" +
        `SELECT id FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM step_runs WHERE run_id IN (" +
        `SELECT id FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM routing_decisions WHERE run_id IN (" +
        `SELECT id FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM wakeups WHERE run_id IN (" +
        `SELECT id FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      "DELETE FROM schedule_runs WHERE run_id IN (" +
        `SELECT id FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?` +
        ")",
      runCutoff,
    );
    ctx.sql.run(
      `DELETE FROM trigger_runs WHERE status IN ${FINISHED_STATUSES} AND updated_at < ?`,
      runCutoff,
    );
    // CI rerun claims older than 90 days age out with the run retention.
    ctx.sql.run("DELETE FROM ci_reruns WHERE created_at < ?", runCutoff);

    // Receipts older than 7 days, already final, and not referenced by any
    // run from the last 90 days.
    ctx.sql.run(
      "DELETE FROM receipts WHERE received_at < ? AND status IN ('processed', 'dropped') " +
        "AND NOT EXISTS (SELECT 1 FROM trigger_runs WHERE trigger_runs.receipt_id = receipts.id AND trigger_runs.created_at >= ?)",
      receiptCutoff,
      runCutoff,
    );

    ctx.sql.run(
      "DELETE FROM agent_sessions WHERE updated_at < ? AND NOT EXISTS (" +
        "SELECT 1 FROM executions WHERE executions.agent_session_id = agent_sessions.id " +
        "AND executions.status IN ('pending', 'spawning', 'running'))",
      runCutoff,
    );
    ctx.sql.run("DELETE FROM delivery_checks WHERE checked_at < ?", deliveryCheckCutoff);
    ctx.sql.run("DELETE FROM enrollment_tokens WHERE expires_at <= ?", now);
    // Device authorizations: expired rows (pending/approved/denied alike)
    // are dead — tokens are issued exactly once before expiry or never.
    ctx.sql.run("DELETE FROM device_authorizations WHERE expires_at <= ?", now);

    // F17: terminal RPCs older than 7 days (still-'sent' rows are kept —
    // they may belong to a live execution), and token leases whose token
    // is already dead at expires_at.
    ctx.sql.run(
      // A live execution still needs its answered rows: without them its
      // prompt would look unacknowledged and be resent.
      "DELETE FROM pending_rpcs WHERE status IN ('answered', 'lost', 'timed_out') AND created_at < ? " +
        "AND NOT EXISTS (SELECT 1 FROM executions WHERE executions.id = pending_rpcs.execution_id " +
        "AND executions.status IN ('pending', 'spawning', 'running'))",
      rpcCutoff,
    );
    ctx.sql.run("DELETE FROM token_leases WHERE expires_at <= ?", now);
  });

  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES ('next_retention_at', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    String(now + RETENTION_INTERVAL_MS),
  );
  ctx.log("info", "retention_done", { at: now });
}

/** Alias for runRetention. */
export const cleanupRetention = runRetention;
/** Alias for runRetention. */
export const applyRetention = runRetention;
