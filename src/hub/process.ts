import type { HubContext } from "./context";
import { isRecord, normalizeGitHubEvent, readGitHubTriggerUrl } from "../github/events";
import { classifyGitHubEvent, type GitHubClassifiedEvent } from "../github/classification";
import { matchTriggers } from "../github/match";
import {
  PULL_REQUEST_CI_FAILED_EVENT,
  resolveWorkflowRunPullRequest,
  workflowRunStaticDropReason,
  workflowRunTriggerCouldMatch,
} from "../github/workflow-run";
import {
  matchesInputFilters,
  parseInvocation,
  readGitHubInvocationParserMessage,
  readGitHubMention,
  type InvocationInputDefinitions,
} from "../github/invocation";
import type { NormalizedGitHubEvent } from "../github/events";
import { getActiveConfig, getProjectByRepo } from "../config/store";
import type { CompiledTrigger } from "../config/compile";
import { executionIdFor } from "./ids";
import {
  routeRun,
  isFallbackDefault,
  existingDecisionForRun,
  type RoutingDecision,
} from "./routing";
import {
  HUB_REPLY_MARKER,
  acknowledge,
  rejectionNotice,
  routingNotice,
  supersededNotice,
} from "./replies";
import { enqueueTerminalNotifications, processDueNotifications } from "./notifications";
import { WEBHOOK_RECEIVED_EVENT } from "../config/compile";
import { processWebhookReceipt } from "../webhooks/process";

// Receipt processing (design §2.3, plan §7): classify → match → parse
// invocation → route → accept run in one transaction → reactions/notices.
// Scheduler dispatch is separate (process only creates the wakeup).
//
// Idempotency (design §9 I4/I5): every write after an `await` is conditional
// (INSERT … ON CONFLICT DO NOTHING, natural-key lookups), an existing run
// for (receipt, project, trigger) short-circuits routing so the AI is never
// called twice for one run, and reactions/notices are only posted for a run
// this call actually inserted. Calling processReceipt twice — or after
// replayReceipt re-queues the pending work — converges to the same state.
//
// trigger_runs.prompt stores the full raw triggering comment (wake word,
// prefix text and signature included), matching upstream. The invocation
// parser still reads declared key=value inputs and the wake-word filter is
// separate; only the stored/dispatched prompt keeps the entire message.

const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 60_000;
const MAX_ATTEMPTS = 8;

interface ReceiptRow {
  id: string;
  delivery_id: string;
  event_name: string;
  payload: string;
  status: string;
  repository_id: number | null;
}

interface RunRow {
  id: string;
}

function markReceipt(
  ctx: HubContext,
  receiptId: string,
  status: "processed" | "dropped",
  dropReason: string | null,
): void {
  ctx.sql.run(
    "UPDATE receipts SET status = ?, drop_reason = ?, processed_at = ? WHERE id = ?",
    status,
    dropReason,
    ctx.now(),
    receiptId,
  );
}

function setMeta(ctx: HubContext, key: string, value: string): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}

function deletePendingWork(ctx: HubContext, receiptId: string): void {
  ctx.sql.run("DELETE FROM pending_work WHERE receipt_id = ?", receiptId);
}

function dropReceipt(ctx: HubContext, receiptId: string, reason: string): void {
  markReceipt(ctx, receiptId, "dropped", reason);
  deletePendingWork(ctx, receiptId);
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const child = value[key];
  return isRecord(child) ? child : undefined;
}

function headShaFor(payload: unknown, classified: GitHubClassifiedEvent): string | null {
  if (classified.pullRequest?.headSha) return classified.pullRequest.headSha;
  const head = nestedRecord(nestedRecord(payload, "pull_request"), "head");
  const sha = head?.["sha"];
  return typeof sha === "string" && sha.length > 0 ? sha : null;
}

function prNumberFor(payload: unknown, classified: GitHubClassifiedEvent): number | null {
  if (classified.item?.number !== null && classified.item?.number !== undefined) {
    return classified.item.number;
  }
  const pr = nestedRecord(payload, "pull_request");
  if (typeof pr?.["number"] === "number") return pr["number"];
  const issue = nestedRecord(payload, "issue");
  if (typeof issue?.["number"] === "number") return issue["number"];
  return null;
}

function reviewKeyFor(
  trigger: CompiledTrigger,
  event: NormalizedGitHubEvent,
  classified: GitHubClassifiedEvent,
): string | null {
  if (trigger.on === PULL_REQUEST_CI_FAILED_EVENT) {
    // PR CI dedup is inherent (unlike opt-in review_dedup): one analysis per
    // PR + head SHA + workflow + trigger. The workflow id/path/key prevents
    // independent failing workflows on the same commit from collapsing into
    // one another, while rerun attempts of the same workflow share the key.
    const workflowKey = classified.workflowRun?.workflowKey;
    const prNumber = prNumberFor(event.payload, classified);
    const headSha = headShaFor(event.payload, classified);
    if (
      workflowKey === null ||
      workflowKey === undefined ||
      prNumber === null ||
      headSha === null
    ) {
      return null;
    }
    return `${event.repo}#${prNumber}@${headSha}#ci:${encodeURIComponent(workflowKey)}#${trigger.name}`;
  }
  if (!trigger.reviewDedup) return null;
  const isPullRequest =
    classified.item?.type === "pull_request" ||
    nestedRecord(event.payload, "pull_request") !== undefined ||
    nestedRecord(nestedRecord(event.payload, "issue"), "pull_request") !== undefined;
  if (!isPullRequest) return null;
  const prNumber = prNumberFor(event.payload, classified);
  const headSha = headShaFor(event.payload, classified);
  if (prNumber === null || headSha === null) return null;
  return `${event.repo}#${prNumber}@${headSha}#${trigger.name}`;
}

function buildContext(
  event: NormalizedGitHubEvent,
  classified: GitHubClassifiedEvent,
): Record<string, unknown> {
  const item = classified.item;
  const body = item?.body ?? classified.text ?? "";
  const title = item?.title ?? "";
  const url = item?.url ?? readGitHubTriggerUrl(event.payload) ?? null;
  const lines: string[] = [];
  if (title.length > 0) lines.push(`Title: ${title}`);
  if (url !== null) lines.push(`URL: ${url}`);
  if (classified.labels.length > 0) lines.push(`Labels: ${classified.labels.join(", ")}`);
  if (classified.workflowRun !== null) {
    if (classified.workflowRun.name !== null)
      lines.push(`Workflow: ${classified.workflowRun.name}`);
    if (classified.workflowRun.runUrl !== null)
      lines.push(`Workflow run: ${classified.workflowRun.runUrl}`);
    if (classified.workflowRun.runId !== null)
      lines.push(`Run ID: ${classified.workflowRun.runId}`);
    if (classified.workflowRun.runAttempt !== null) {
      lines.push(`Attempt: ${classified.workflowRun.runAttempt}`);
    }
  }
  if (body.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(body);
  }
  return {
    repo: event.repo,
    number: item?.number ?? null,
    title,
    url,
    actor: classified.actor,
    headSha: headShaFor(event.payload, classified),
    workflowName: classified.workflowRun?.name ?? null,
    workflowRunId: classified.workflowRun?.runId ?? null,
    workflowRunUrl: classified.workflowRun?.runUrl ?? null,
    workflowRunAttempt: classified.workflowRun?.runAttempt ?? null,
    labels: [...classified.labels],
    body,
    isPullRequest: item?.type === "pull_request",
    contextText: lines.join("\n"),
  };
}

function invocationDefinitions(trigger: CompiledTrigger): InvocationInputDefinitions {
  const mutable: Record<string, InvocationInputDefinitions[string]> = {};
  for (const [name, input] of Object.entries(trigger.inputs)) {
    mutable[name] = {
      type: input.type,
      required: input.required,
      ...(input.default !== undefined ? { default: input.default } : {}),
      ...(input.choices !== undefined ? { choices: [...input.choices] } : {}),
    };
  }
  if (trigger.routing?.input !== undefined) {
    mutable[trigger.routing.input] = {
      type: "string",
      choices: [...trigger.routing.candidates],
    };
  }
  return Object.freeze(mutable) as InvocationInputDefinitions;
}

function daemonIdForSlug(ctx: HubContext, slug: string): string | null {
  const row = ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = ?", slug);
  return row?.id ?? null;
}

function handleProcessingError(ctx: HubContext, receiptId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const receipt = ctx.sql.one<{ id: string }>("SELECT id FROM receipts WHERE id = ?", receiptId);
    if (receipt === undefined) {
      ctx.log("warn", "process_receipt_missing", { receiptId, error: message });
      return;
    }
    const pending = ctx.sql.one<{ attempts: number }>(
      "SELECT attempts FROM pending_work WHERE receipt_id = ?",
      receiptId,
    );
    const attempts = (pending?.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      markReceipt(ctx, receiptId, "dropped", "error");
      deletePendingWork(ctx, receiptId);
      ctx.log("error", "process_receipt_gave_up", { receiptId, attempts, error: message });
      return;
    }
    // First retry waits 30s, doubling per attempt, capped at 30 minutes.
    const backoff = Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000);
    const availableAt = ctx.now() + backoff;
    ctx.sql.run(
      "INSERT INTO pending_work (receipt_id, available_at, attempts, last_error) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(receipt_id) DO UPDATE SET available_at = excluded.available_at, " +
        "attempts = excluded.attempts, last_error = excluded.last_error",
      receiptId,
      availableAt,
      attempts,
      message,
    );
    ctx.log("warn", "process_receipt_failed", { receiptId, attempts, error: message });
  } catch (secondary) {
    ctx.log("error", "process_receipt_error_handling_failed", {
      receiptId,
      error: secondary instanceof Error ? secondary.message : String(secondary),
    });
  }
}

/**
 * Re-queue pending work for an existing receipt (panel manual replay, design
 * §9 I2). Idempotency is guaranteed by the run/decision unique keys in
 * processReceipt, so replaying a processed receipt neither duplicates runs
 * nor re-calls the AI. Returns false when the receipt does not exist.
 */
export function replayReceipt(ctx: HubContext, receiptId: string): boolean {
  const receipt = ctx.sql.one<{ id: string }>("SELECT id FROM receipts WHERE id = ?", receiptId);
  if (receipt === undefined) {
    ctx.log("warn", "replay_receipt_missing", { receiptId });
    return false;
  }
  ctx.sql.run(
    "INSERT INTO pending_work (receipt_id, available_at, attempts, last_error) VALUES (?, ?, 0, NULL) " +
      "ON CONFLICT(receipt_id) DO UPDATE SET available_at = excluded.available_at, attempts = 0, last_error = NULL",
    receiptId,
    ctx.now(),
  );
  return true;
}

export async function processReceipt(ctx: HubContext, receiptId: string): Promise<void> {
  try {
    const receipt = ctx.sql.one<ReceiptRow>(
      "SELECT id, delivery_id, event_name, payload, status, repository_id FROM receipts WHERE id = ?",
      receiptId,
    );
    if (receipt === undefined) {
      ctx.log("warn", "process_receipt_missing", { receiptId });
      return;
    }
    const initialStatus = receipt.status;

    // Inbound webhook triggers (`webhook.received`, src/webhooks/inbound.ts):
    // the secret was authenticated and the receipt + idempotency ledger
    // committed at accept time; process it without GitHub event parsing or
    // any GitHub installation/token dependency.
    if (receipt.event_name === WEBHOOK_RECEIVED_EVENT) {
      await processWebhookReceipt(ctx, receiptId, receipt.payload);
      return;
    }

    // GitHub App installation changes (Fix 2b): schedule a sync on the next
    // alarm tick instead of trigger matching. Handled before normalize —
    // installation payloads may carry no repository at all.
    if (
      receipt.event_name === "installation" ||
      receipt.event_name === "installation_repositories"
    ) {
      setMeta(ctx, "next_github_sync_at", String(ctx.now()));
      dropReceipt(ctx, receiptId, "installation_event");
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(receipt.payload) as unknown;
    } catch {
      dropReceipt(ctx, receiptId, "invalid_event");
      return;
    }

    let event = normalizeGitHubEvent(receipt.event_name, receipt.delivery_id, payload, ctx.now);
    if (event === undefined) {
      dropReceipt(ctx, receiptId, "invalid_event");
      return;
    }

    if (event.type === "workflow_run") {
      const staticDropReason = workflowRunStaticDropReason(event.payload);
      if (staticDropReason !== null) {
        dropReceipt(ctx, receiptId, staticDropReason);
        return;
      }
    }

    let classified = classifyGitHubEvent(event);

    // Per-repository enable switch (Fix 2c, design §8 GitHub page): a known
    // repo that is disabled never reaches matching. No row -> allowed, so a
    // fresh deploy works before the first sync populates the table.
    const repoId = event.repositoryId ?? receipt.repository_id;
    if (repoId !== null && repoId !== undefined) {
      const disabled = ctx.sql.one<{ enabled: number }>(
        "SELECT enabled FROM github_repositories WHERE repository_id = ? AND enabled = 0 LIMIT 1",
        repoId,
      );
      if (disabled !== undefined) {
        dropReceipt(ctx, receiptId, "repo_disabled");
        return;
      }
    }

    // Loop guard (design §4.3): never act on our own comments.
    if (classified.text.includes(HUB_REPLY_MARKER)) {
      dropReceipt(ctx, receiptId, "hub_reply");
      return;
    }

    const project = getProjectByRepo(ctx.sql, event.repo);
    const active = project === undefined ? undefined : getActiveConfig(ctx.sql, project.id);
    if (project === undefined || active === undefined) {
      dropReceipt(ctx, receiptId, "no_project");
      return;
    }
    const config = active.config;

    if (event.type === "workflow_run") {
      // Do not spend a GitHub API call when no configured CI trigger can
      // match this workflow name; actor/label/text filters are evaluated
      // after resolution because they depend on PR data.
      const workflowPayload = event.payload;
      const couldMatch = config.triggers.some((trigger) =>
        workflowRunTriggerCouldMatch(trigger, workflowPayload),
      );
      if (!couldMatch) {
        dropReceipt(ctx, receiptId, "no_match");
        return;
      }
      const resolution = await resolveWorkflowRunPullRequest(ctx.github, event);
      if (resolution.status === "drop") {
        dropReceipt(ctx, receiptId, resolution.reason);
        return;
      }
      event = resolution.event;
      classified = classifyGitHubEvent(event);
      // The loop guard normally runs on the initial payload above. For CI
      // the PR title/body only becomes available after resolution, so apply
      // the same guard to the enriched text before any matching.
      if (classified.text.includes(HUB_REPLY_MARKER)) {
        dropReceipt(ctx, receiptId, "hub_reply");
        return;
      }
    }

    const matches = matchTriggers(config, event);
    if (matches.length === 0) {
      dropReceipt(ctx, receiptId, "no_match");
      return;
    }

    let anyAccepted = false;
    let anyDedupSkipped = false;
    let anyRejected = false;

    for (const match of matches) {
      const trigger = config.triggers.find((candidate) => candidate.name === match.trigger.name);
      if (trigger === undefined) continue;

      const parserMessage = readGitHubInvocationParserMessage(event, trigger.filters);
      const mention = readGitHubMention(event, trigger.filters);
      const invocation = parseInvocation(
        classified.text,
        invocationDefinitions(trigger),
        mention,
        parserMessage,
      );

      const target = {
        installationId: event.installationId,
        repo: event.repo,
        issueNumber: classified.item?.number ?? null,
        commentId: classified.commentId,
        commentKind: classified.commentKind,
      };

      if (invocation.status === "rejected") {
        anyRejected = true;
        // Only notify on the first processing pass; replays/reprocessing
        // must not spam duplicate rejection comments.
        if (initialStatus === "received") {
          const choices =
            invocation.rejection.code === "invalid_choice"
              ? invocation.rejection.choices
              : trigger.routing?.candidates;
          await rejectionNotice(ctx, {
            ...target,
            rejection: invocation.rejection,
            ...(choices !== undefined ? { choices: [...choices] } : {}),
          });
        }
        continue;
      }

      if (
        trigger.filters?.inputs !== undefined &&
        !matchesInputFilters(invocation.inputs, trigger.filters.inputs)
      ) {
        continue;
      }

      // Already accepted for this receipt? Reuse the stored decision and
      // skip every side effect (AI once, reactions/notices at most once).
      const existingRun = ctx.sql.one<RunRow>(
        "SELECT id FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
        receiptId,
        project.id,
        trigger.name,
      );
      if (existingRun !== undefined) {
        const existingDecision = existingDecisionForRun(ctx, existingRun.id);
        if (existingDecision !== undefined) {
          anyAccepted = true;
          continue;
        }
        // Run without a decision should not occur (the accept transaction
        // writes both atomically). Repair it conditionally, without
        // re-posting notices, rather than calling the AI per attempt.
        const repaired: RoutingDecision = await routeRun(ctx, {
          runId: existingRun.id,
          receiptId,
          projectId: project.id,
          triggerName: trigger.name,
          config,
          trigger,
          inputs: invocation.inputs,
          event,
          classified,
        });
        const repairNow = ctx.now();
        const repairDaemonId = daemonIdForSlug(ctx, repaired.daemonSlug);
        ctx.sql.transaction(() => {
          ctx.sql.run(
            "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
            existingRun.id,
            repaired.source,
            repaired.environment,
            repaired.daemonSlug,
            repaired.confidence ?? null,
            repaired.reason ?? null,
            repaired.model ?? null,
            repairNow,
          );
          ctx.sql.run(
            "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
              "ON CONFLICT(run_id) DO NOTHING",
            existingRun.id,
            repairNow,
            repairDaemonId,
          );
        });
        anyAccepted = true;
        continue;
      }

      const reviewKey = reviewKeyFor(trigger, event, classified);
      if (reviewKey !== null) {
        const deduped = ctx.sql.one<RunRow>(
          "SELECT id FROM trigger_runs WHERE review_key = ? LIMIT 1",
          reviewKey,
        );
        if (deduped !== undefined) {
          anyDedupSkipped = true;
          continue;
        }
      }

      // Route first (AI may be consulted here, once), then accept.
      const runId = ctx.uuid();
      const decision = await routeRun(ctx, {
        runId,
        receiptId,
        projectId: project.id,
        triggerName: trigger.name,
        config,
        trigger,
        inputs: invocation.inputs,
        event,
        classified,
      });

      const now = ctx.now();
      const stepRunIds = trigger.steps.map(() => ctx.uuid());
      // executionIdFor is async (WebCrypto): compute all ids BEFORE the
      // synchronous accept transaction.
      const executionIds: string[] = [];
      for (let index = 0; index < trigger.steps.length; index += 1) {
        executionIds.push(
          await executionIdFor(runId, active.version, trigger.name, stepRunIds[index]!),
        );
      }
      const startupDeadlineAt =
        now + (trigger.steps[0]?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
      const deadlineAt = now + trigger.maxRuntimeMs;
      const waitingForDaemonId = daemonIdForSlug(ctx, decision.daemonSlug);
      const contextJson = JSON.stringify(buildContext(event, classified));
      const prompt = classified.text;

      let supersededCount = 0;
      const inserted = ctx.sql.transaction((): boolean => {
        const runInsert = ctx.sql.run(
          "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
            "review_key, repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
            "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?) " +
            "ON CONFLICT DO NOTHING",
          runId,
          receiptId,
          project.id,
          active.version,
          trigger.name,
          reviewKey,
          event.repo,
          event.installationId,
          classified.item?.number ?? null,
          classified.commentId,
          classified.commentKind,
          JSON.stringify(invocation.inputs),
          prompt,
          contextJson,
          startupDeadlineAt,
          deadlineAt,
          now,
          now,
        );
        if (runInsert.changes === 0) return false;

        ctx.sql.run(
          "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
          runId,
          decision.source,
          decision.environment,
          decision.daemonSlug,
          decision.confidence ?? null,
          decision.reason ?? null,
          decision.model ?? null,
          now,
        );
        trigger.steps.forEach((_step, ordinal) => {
          ctx.sql.run(
            "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
              "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING",
            stepRunIds[ordinal]!,
            runId,
            ordinal,
            trigger.steps[ordinal]!.id,
            executionIds[ordinal]!,
            now,
            now,
          );
        });
        ctx.sql.run(
          "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
            "ON CONFLICT(run_id) DO NOTHING",
          runId,
          now,
          waitingForDaemonId,
        );
        // Reroute cancellation (design §3.2): an explicit reroute for this
        // item cancels earlier accepted/queued runs for the same
        // repo+item+trigger that were never dispatched (no executions row)
        // and were routed to a DIFFERENT device; dispatched runs are left
        // alone. Runs only after the new run's insert succeeded, and never
        // the new run itself. A repeat explicit comment naming the SAME
        // device is a separate queued task, not a reroute (§3.4 FIFO queue:
        // several explicit comments for one device queue up), so prior
        // same-device runs are kept.
        if (decision.source === "explicit") {
          const prior = ctx.sql.all<{ id: string }>(
            "SELECT r.id FROM trigger_runs r LEFT JOIN routing_decisions d ON d.run_id = r.id " +
              "WHERE r.repo_full_name = ? AND r.item_number IS ? " +
              "AND r.trigger_name = ? AND r.status IN ('accepted', 'queued') AND r.id != ? " +
              "AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.run_id = r.id) " +
              "AND (d.environment IS NULL OR d.environment != ? OR d.daemon_slug != ?)",
            event.repo,
            classified.item?.number ?? null,
            trigger.name,
            runId,
            decision.environment,
            decision.daemonSlug,
          );
          for (const old of prior) {
            ctx.sql.run(
              "UPDATE trigger_runs SET status = 'rejected', error = 'superseded by reroute', updated_at = ? WHERE id = ?",
              now,
              old.id,
            );
            ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", old.id);
            // The old run becomes terminal here, so its terminal reaction is
            // persisted in this same accept/cancel transaction (issue #21).
            enqueueTerminalNotifications(ctx, old.id, { reaction: "-1" });
            supersededCount += 1;
          }
        }
        return true;
      });

      if (!inserted) {
        // Conflict on (receipt, project, trigger) means a concurrent accept
        // won; a conflict with no such run is the review_dedup key — skip
        // silently either way (design §4.3/§9 I4).
        const racedRun = ctx.sql.one<RunRow>(
          "SELECT id FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
          receiptId,
          project.id,
          trigger.name,
        );
        if (racedRun !== undefined) {
          anyAccepted = true;
        } else {
          anyDedupSkipped = true;
        }
        continue;
      }

      anyAccepted = true;
      await acknowledge(ctx, target, runId);
      if (decision.source === "ai" || isFallbackDefault(decision)) {
        await routingNotice(ctx, {
          ...target,
          decision,
          inputName: trigger.routing?.input ?? "device",
        });
      }
      if (supersededCount > 0) {
        await supersededNotice(ctx, target);
        // Deliver the terminal reactions that were atomically enqueued with
        // the superseded runs above. Failures remain pending for the alarm.
        await processDueNotifications(ctx);
      }
    }

    if (anyAccepted || anyDedupSkipped) {
      markReceipt(ctx, receiptId, "processed", null);
    } else if (anyRejected) {
      markReceipt(ctx, receiptId, "dropped", "invocation_rejected");
    } else {
      markReceipt(ctx, receiptId, "dropped", "no_match");
    }
    deletePendingWork(ctx, receiptId);
  } catch (error) {
    handleProcessingError(ctx, receiptId, error);
  }
}
