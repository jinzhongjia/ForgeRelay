import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import { enqueueTerminalNotifications } from "../hub/notifications";
import {
  getDaemonById,
  getDaemonRow,
  listDaemonRows,
  rowToDaemon,
  slugify,
  type DaemonRecord,
} from "./enrollment";

// Panel-facing daemon administration (design §8 devices page). Every
// mutation is audited (design §4.5). Daemon self-service PATCH/DELETE live
// in enrollment.ts; these are the operator (panel) operations.

export interface DaemonSummary extends DaemonRecord {
  runningCount: number;
  queuedCount: number;
}

function countFor(ctx: HubContext, query: string, daemonId: string): number {
  const row = ctx.sql.one<{ n: number }>(query, daemonId);
  return row?.n ?? 0;
}

export function listDaemons(ctx: HubContext): DaemonSummary[] {
  return listDaemonRows(ctx).map((row) => {
    const daemon = rowToDaemon(row);
    return {
      ...daemon,
      runningCount: countFor(
        ctx,
        "SELECT COUNT(*) AS n FROM executions WHERE daemon_id = ? AND status IN ('pending', 'spawning', 'running')",
        daemon.id,
      ),
      queuedCount: countFor(
        ctx,
        "SELECT COUNT(*) AS n FROM wakeups WHERE waiting_for_daemon_id = ?",
        daemon.id,
      ),
    };
  });
}

/**
 * Revoke a daemon: status revoked, connected cleared, live pending RPCs
 * lost, socket closed with 4403 (upstream registry revoke semantics).
 */
export function revokeDaemon(
  ctx: HubContext,
  daemonId: string,
  actor: string,
): DaemonRecord | undefined {
  const existing = getDaemonById(ctx, daemonId);
  if (existing === undefined) return undefined;
  ctx.sql.transaction(() => {
    ctx.sql.run("UPDATE daemons SET status = 'revoked', connected = 0 WHERE id = ?", daemonId);
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE daemon_id = ? AND status = 'sent'",
      daemonId,
    );
    audit(ctx, actor, "daemon.revoke", daemonId, { slug: existing.slug });
  });
  ctx.sockets.close(daemonId, 4403, "revoked");
  return getDaemonById(ctx, daemonId);
}

/** Add or remove the hub.execute permission, preserving any others. */
export function setDaemonExecute(
  ctx: HubContext,
  daemonId: string,
  enabled: boolean,
  actor: string,
): DaemonRecord | undefined {
  const existing = getDaemonById(ctx, daemonId);
  if (existing === undefined) return undefined;
  const permissions = enabled
    ? existing.permissions.includes("hub.execute")
      ? [...existing.permissions]
      : [...existing.permissions, "hub.execute"]
    : existing.permissions.filter((permission) => permission !== "hub.execute");
  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE daemons SET permissions = ? WHERE id = ?",
      JSON.stringify(permissions),
      daemonId,
    );
    audit(ctx, actor, "daemon.permissions.execute", daemonId, { enabled, permissions });
  });
  return getDaemonById(ctx, daemonId);
}

/**
 * Set the per-daemon concurrency cap. Increasing it while the daemon is
 * connected immediately offers queued wakeups a dispatch attempt.
 */
export async function setDaemonMaxConcurrent(
  ctx: HubContext,
  daemonId: string,
  n: number,
  actor: string,
): Promise<DaemonRecord | undefined> {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error("max_concurrent must be a non-negative integer");
  }
  const existing = getDaemonById(ctx, daemonId);
  if (existing === undefined) return undefined;
  ctx.sql.transaction(() => {
    ctx.sql.run("UPDATE daemons SET max_concurrent = ? WHERE id = ?", n, daemonId);
    audit(ctx, actor, "daemon.max_concurrent.set", daemonId, {
      previous: existing.maxConcurrent,
      maxConcurrent: n,
    });
  });
  const updated = getDaemonById(ctx, daemonId);
  if (updated !== undefined && n > existing.maxConcurrent && updated.connected) {
    try {
      await ctx.dispatcher.onConnected(ctx, daemonId, updated.generation);
    } catch {
      // Dispatch is re-driven by timers / the next server_info; the
      // persisted cap is already saved.
    }
  }
  return updated;
}

/**
 * Rename a daemon's slug (slugified like enrollment). Returns undefined
 * when the daemon does not exist or the slug is taken by another daemon.
 */
export function renameDaemon(
  ctx: HubContext,
  daemonId: string,
  slug: string,
  actor: string,
): DaemonRecord | undefined {
  const existing = getDaemonById(ctx, daemonId);
  if (existing === undefined) return undefined;
  const nextSlug = slugify(slug, existing.slug);
  const conflict = ctx.sql.one<{ id: string }>(
    "SELECT id FROM daemons WHERE slug = ? AND id != ?",
    nextSlug,
    daemonId,
  );
  if (conflict !== undefined) return undefined;
  ctx.sql.transaction(() => {
    ctx.sql.run("UPDATE daemons SET slug = ? WHERE id = ?", nextSlug, daemonId);
    audit(ctx, actor, "daemon.rename", daemonId, {
      previousSlug: existing.slug,
      slug: nextSlug,
    });
  });
  return getDaemonById(ctx, daemonId);
}

/**
 * Cancel a queued (not yet dispatched) run from the panel: the run is
 * rejected, its wakeup deleted, and its pending steps rejected. Returns
 * false when the run does not exist, is already terminal, or has a live
 * execution. Audited on success.
 */
export function cancelQueuedRun(ctx: HubContext, runId: string, actor: string): boolean {
  const run = ctx.sql.one<{ id: string; status: string }>(
    "SELECT id, status FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (run === undefined) return false;
  if (
    run.status === "succeeded" ||
    run.status === "failed" ||
    run.status === "timed_out" ||
    run.status === "rejected" ||
    run.status === "cancelled"
  ) {
    return false;
  }
  const live = ctx.sql.one<{ id: string }>(
    "SELECT id FROM executions WHERE run_id = ? AND status IN ('pending', 'spawning', 'running') LIMIT 1",
    runId,
  );
  if (live !== undefined) return false;
  const now = ctx.now();
  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE trigger_runs SET status = 'rejected', error = 'cancelled_by_panel', updated_at = ? WHERE id = ?",
      now,
      runId,
    );
    ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", runId);
    ctx.sql.run(
      "UPDATE step_runs SET status = 'rejected', updated_at = ? WHERE run_id = ? AND status = 'pending'",
      now,
      runId,
    );
    // Panel cancellation is a terminal outcome for this queued run; persist
    // its 👎 atomically with that transition (issue #21).
    enqueueTerminalNotifications(ctx, runId, { reaction: "-1" });
    audit(ctx, actor, "run.cancel_queued", runId, {});
  });
  return true;
}

export interface DaemonQueueItem {
  runId: string;
  triggerName: string;
  repo: string;
  status: string;
  itemNumber: number | null;
  availableAt: number;
  createdAt: number;
}

interface QueueRow {
  run_id: string;
  trigger_name: string;
  repo_full_name: string;
  status: string;
  item_number: number | null;
  available_at: number;
  created_at: number;
}

/** FIFO queue of wakeups waiting for one daemon (panel devices page). */
export function listDaemonQueue(ctx: HubContext, daemonId: string): DaemonQueueItem[] {
  const rows = ctx.sql.all<QueueRow>(
    "SELECT w.run_id AS run_id, r.trigger_name AS trigger_name, r.repo_full_name AS repo_full_name, " +
      "r.status AS status, r.item_number AS item_number, w.available_at AS available_at, r.created_at AS created_at " +
      "FROM wakeups w JOIN trigger_runs r ON r.id = w.run_id WHERE w.waiting_for_daemon_id = ? " +
      "ORDER BY r.created_at ASC, w.available_at ASC, w.run_id ASC",
    daemonId,
  );
  return rows.map((row) => ({
    runId: row.run_id,
    triggerName: row.trigger_name,
    repo: row.repo_full_name,
    status: row.status,
    itemNumber: row.item_number,
    availableAt: row.available_at,
    createdAt: row.created_at,
  }));
}

export { getDaemonRow };
export { stopRun } from "../executions/stop";
