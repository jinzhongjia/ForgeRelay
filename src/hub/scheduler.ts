import type { HubContext } from "./context";
import { processReceipt } from "./process";
import { nextScheduleAlarmAt, processDueSchedules } from "./schedules";
import { reconcileDeliveries } from "./reconcile";
import { runRetention } from "./retention";
import { syncGitHub } from "./github-sync";
import { clearRunReaction, queuedNotice } from "./replies";
import { advancePastSkippedSteps, type AdvanceSkippedResult } from "../executions/conditions";
import { formatStartupTimeoutNotice } from "../i18n/github/format";
import { githubLocaleOf } from "../i18n/preferences";
import {
  enqueueTerminalNotifications,
  nextNotificationAlarmAt,
  processDueNotifications,
} from "./notifications";

// Alarm driver (design §6, plan §7): the single HubDO alarm always targets
// the earliest of pending work, wakeups, startup deadlines, durable terminal
// notifications, reconciliation, retention and dispatcher timers. runDue performs whatever is due now;
// nextAlarmAt computes when to arm the alarm next.

const MAX_PENDING_PER_CALL = 20;
const RETRY_DELAY_MS = 60_000;

interface PendingRow {
  receipt_id: string;
}

interface WakeupRow {
  run_id: string;
  available_at: number;
  waiting_for_daemon_id: string | null;
}

interface RunRow {
  id: string;
  status: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  comment_id: number | null;
  daemon_slug: string | null;
  startup_deadline_at: number | null;
  queued_notice_sent: number;
}

function getMeta(ctx: HubContext, key: string): string | null {
  const row = ctx.sql.one<{ value: string | null }>("SELECT value FROM meta WHERE key = ?", key);
  return row?.value ?? null;
}

function metaTime(ctx: HubContext, key: string, fallback: number): number {
  const raw = getMeta(ctx, key);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Due-ness for the periodic passes: missing meta means "due now" once. */
function isDue(ctx: HubContext, key: string): boolean {
  return metaTime(ctx, key, ctx.now()) <= ctx.now();
}

function runTarget(run: RunRow): {
  installationId: number;
  repo: string;
  issueNumber: number | null;
  commentId: number | null;
} {
  return {
    installationId: run.installation_id,
    repo: run.repo_full_name,
    issueNumber: run.item_number,
    commentId: run.comment_id,
  };
}

async function processDuePendingWork(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  const rows = ctx.sql.all<PendingRow>(
    "SELECT receipt_id FROM pending_work WHERE available_at <= ? ORDER BY available_at ASC LIMIT ?",
    now,
    MAX_PENDING_PER_CALL,
  );
  for (const row of rows) {
    try {
      await processReceipt(ctx, row.receipt_id);
    } catch (error) {
      // processReceipt handles its own backoff; never let one receipt
      // starve the rest of the batch.
      ctx.log("error", "scheduler_process_failed", {
        receiptId: row.receipt_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function processWakeups(ctx: HubContext): Promise<void> {
  const now = ctx.now();
  const wakeups = ctx.sql.all<WakeupRow>(
    "SELECT run_id, available_at, waiting_for_daemon_id FROM wakeups ORDER BY available_at ASC",
  );

  for (const wakeup of wakeups) {
    const run = ctx.sql.one<RunRow>(
      "SELECT tr.id, tr.status, tr.repo_full_name, tr.installation_id, tr.item_number, " +
        "tr.comment_id, tr.startup_deadline_at, tr.queued_notice_sent, rd.daemon_slug " +
        "FROM trigger_runs tr LEFT JOIN routing_decisions rd ON rd.run_id = tr.id " +
        "WHERE tr.id = ?",
      wakeup.run_id,
    );
    if (run === undefined) {
      ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", wakeup.run_id);
      continue;
    }
    if (run.status !== "accepted" && run.status !== "queued") {
      // Dispatcher (T5) owns runs past acceptance and deletes their
      // wakeups; a leftover wakeup for a final/active run is stale.
      ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", wakeup.run_id);
      continue;
    }

    // Issue #23: skip conditional steps before the startup-timeout check so
    // a run whose steps are all skipped completes normally instead of timing
    // out (and a skipped step never triggers a device-offline notice). Runs
    // still waiting for a debounce deadline are left untouched until due.
    const startupDue = run.startup_deadline_at !== null && now >= run.startup_deadline_at;
    if (wakeup.available_at <= now || startupDue) {
      const advance = ctx.sql.transaction<AdvanceSkippedResult>(() =>
        advancePastSkippedSteps(ctx, run.id),
      );
      if (advance.status === "completed" || advance.status === "condition_failed") {
        if (advance.status === "completed" && advance.clearReactionOnly) {
          await clearRunReaction(ctx, run.id);
        }
        await processDueNotifications(ctx);
      }
      if (advance.status !== "pending") continue;
    }

    // Startup timeout wins over dispatch (design I7): the device never
    // started the run in time, so time it out and tell the issue.
    if (run.startup_deadline_at !== null && now >= run.startup_deadline_at) {
      const noticeInput = {
        ...runTarget(run),
        ...(run.daemon_slug !== null ? { daemonSlug: run.daemon_slug } : {}),
        reason: "startup_timeout",
      };
      ctx.sql.transaction(() => {
        const updated = ctx.sql.run(
          "UPDATE trigger_runs SET status = 'timed_out', error = 'startup_timeout', updated_at = ? " +
            "WHERE id = ? AND status IN ('accepted', 'queued') AND startup_deadline_at IS NOT NULL AND startup_deadline_at <= ?",
          now,
          run.id,
          now,
        );
        if (updated.changes === 0) return;
        ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", run.id);
        // Issue #21: the explanatory comment and terminal 👎 are durable in
        // the same transaction as timed_out; the first API attempt happens
        // after commit in this same alarm pass.
        enqueueTerminalNotifications(ctx, run.id, {
          comment: {
            body: formatStartupTimeoutNotice(
              githubLocaleOf(ctx.sql),
              noticeInput.daemonSlug,
              noticeInput.reason,
            ),
            kind: "notice",
          },
          reaction: "-1",
        });
      });
      // Whether this pass won the timeout claim or lost a race, the startup
      // timeout path has decided the run: never dispatch it below.
      continue;
    }

    if (wakeup.available_at > now) continue;

    let outcome: string;
    try {
      outcome = await ctx.dispatcher.tryDispatch(ctx, run.id);
    } catch (error) {
      ctx.log("warn", "scheduler_dispatch_failed", {
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
      ctx.sql.run(
        "UPDATE wakeups SET available_at = ? WHERE run_id = ?",
        ctx.now() + RETRY_DELAY_MS,
        run.id,
      );
      continue;
    }

    if (outcome === "offline") {
      // Post the queued notice exactly once per run (queued_notice_sent is
      // claimed conditionally before posting), then retry in a minute.
      const claimed = ctx.sql.run(
        "UPDATE trigger_runs SET queued_notice_sent = 1, updated_at = ? " +
          "WHERE id = ? AND queued_notice_sent = 0",
        ctx.now(),
        run.id,
      );
      if (claimed.changes > 0) {
        await queuedNotice(ctx, {
          ...runTarget(run),
          ...(run.daemon_slug !== null ? { daemonSlug: run.daemon_slug } : {}),
        });
      }
      ctx.sql.run(
        "UPDATE wakeups SET available_at = ? WHERE run_id = ?",
        ctx.now() + RETRY_DELAY_MS,
        run.id,
      );
    } else if (outcome === "queued") {
      ctx.sql.run(
        "UPDATE wakeups SET available_at = ? WHERE run_id = ?",
        ctx.now() + RETRY_DELAY_MS,
        run.id,
      );
    }
    // "dispatched": T5 has taken the wakeup and moved the run on.
    // "debouncing": no side effects, timer unchanged (issue #32).
    // "failed": T5 finalized the run; nothing to do here.
  }
}

export async function runDue(ctx: HubContext): Promise<void> {
  // F14 ordering: dispatcher timers (deadlines/leases) run FIRST so a slow
  // periodic GitHub pass can never delay them; then pending work and
  // wakeups; then the periodic GitHub passes (reconcile, retention, sync).
  try {
    await ctx.dispatcher.runTimers(ctx);
  } catch (error) {
    ctx.log("warn", "scheduler_timers_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await processDuePendingWork(ctx);
  await processWakeups(ctx);
  // Durable terminal notifications sit on the critical path before the slow
  // periodic GitHub passes. This is also the first attempt for startup
  // timeouts enqueued by processWakeups above.
  await processDueNotifications(ctx);
  // Issue #8: due scheduled triggers run after notifications and before the
  // slow periodic GitHub passes, in their own try/catch so one broken
  // schedule never blocks others or the rest of runDue.
  let acceptedScheduledRun = false;
  try {
    acceptedScheduledRun = await processDueSchedules(ctx);
  } catch (error) {
    ctx.log("warn", "scheduler_schedules_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Newly accepted scheduled runs enter processWakeups here (still before the
  // slow GitHub passes) so one alarm pass can dispatch an occurrence; only a
  // pass that actually accepted a scheduled run runs this second pass.
  if (acceptedScheduledRun) {
    try {
      await processWakeups(ctx);
    } catch (error) {
      ctx.log("warn", "scheduler_wakeups_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (isDue(ctx, "next_reconcile_at")) {
    try {
      await reconcileDeliveries(ctx);
    } catch (error) {
      ctx.log("warn", "scheduler_reconcile_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (isDue(ctx, "next_retention_at")) {
    try {
      await runRetention(ctx);
    } catch (error) {
      ctx.log("warn", "scheduler_retention_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // GitHub installation/repo sync (Fix 2b): missing meta = due now (bootstrap
  // on a fresh deploy); syncGitHub itself never throws and re-arms +24h.
  if (isDue(ctx, "next_github_sync_at")) {
    try {
      await syncGitHub(ctx);
    } catch (error) {
      ctx.log("warn", "scheduler_github_sync_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function nextAlarmAt(ctx: HubContext): number | null {
  const candidates: number[] = [];

  const pending = ctx.sql.one<{ at: number | null }>(
    "SELECT MIN(available_at) AS at FROM pending_work",
  );
  if (pending?.at !== null && pending?.at !== undefined) candidates.push(pending.at);

  // Issue #32: a debounce run has no execution yet and debounce_until in the
  // future; its effective wakeup time is debounce_until even if an older
  // wakeup row has an earlier available_at (prevents alarm spin).
  const wakeup = ctx.sql.one<{ at: number | null }>(
    "SELECT MIN(CASE WHEN tr.debounce_until IS NOT NULL " +
      "AND tr.status IN ('accepted', 'queued') " +
      "AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.run_id = tr.id) " +
      "AND tr.debounce_until > w.available_at THEN tr.debounce_until ELSE w.available_at END) AS at " +
      "FROM wakeups w LEFT JOIN trigger_runs tr ON tr.id = w.run_id",
  );
  if (wakeup?.at !== null && wakeup?.at !== undefined) candidates.push(wakeup.at);

  const startup = ctx.sql.one<{ at: number | null }>(
    "SELECT MIN(tr.startup_deadline_at) AS at FROM trigger_runs tr " +
      "JOIN wakeups w ON w.run_id = tr.id WHERE tr.startup_deadline_at IS NOT NULL",
  );
  if (startup?.at !== null && startup?.at !== undefined) candidates.push(startup.at);

  // Durable terminal notifications participate in the single alarm schedule;
  // a claimed row is represented by its lease expiry until the attempt settles.
  const notificationAt = nextNotificationAlarmAt(ctx);
  if (notificationAt !== null) candidates.push(notificationAt);

  // Scheduled triggers: earliest next occurrence, or the checking lease
  // expiry while a check/routing claim is active (no alarm spin).
  const scheduleAt = nextScheduleAlarmAt(ctx);
  if (scheduleAt !== null) candidates.push(scheduleAt);

  // Reconcile defaults to now when unset (bootstrap; the first runDue pass
  // then sets it 10 minutes out). Retention only contributes once its meta
  // timestamp exists — runDue still treats a missing retention time as due,
  // so the next alarm (at the latest the reconcile time) bootstraps it.
  candidates.push(metaTime(ctx, "next_reconcile_at", ctx.now()));
  // GitHub sync follows the reconcile rule: missing meta means due now, so
  // the first alarm bootstraps it (sync then sets it 24h out).
  candidates.push(metaTime(ctx, "next_github_sync_at", ctx.now()));
  const retentionAt = getMeta(ctx, "next_retention_at");
  if (retentionAt !== null) {
    const parsed = Number(retentionAt);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }

  const timer = ctx.dispatcher.nextTimerAt(ctx);
  if (timer !== null && timer !== undefined) candidates.push(timer);

  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}
