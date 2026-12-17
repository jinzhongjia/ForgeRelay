import type { HubContext } from "../hub/context";
import { getActiveConfig } from "../config/store";
import { WEBHOOK_RECEIVED_EVENT, type CompiledTrigger } from "../config/compile";
import type { GitHubClassifiedEvent } from "../github/classification";
import type { NormalizedGitHubEvent } from "../github/events";
import { executionIdFor } from "../hub/ids";
import { routeRun, existingDecisionForRun, type RoutingDecision } from "../hub/routing";
import { isRecord } from "../github/events";
import { resolveWebhookInputs, type WebhookReceiptPayload } from "./inbound";

// Processing for accepted inbound-webhook receipts (`webhook.received`).
// The HTTP handler (src/webhooks/inbound.ts) already authenticated the
// endpoint secret, validated Idempotency-Key and wrote — in ONE transaction
// — the receipt, pending_work row and the (endpoint,key)->runId ledger entry.
// This module is the second half: receipt -> trigger -> route -> accept run
// -> wakeup, using the SAME at-most-once accept transaction as GitHub
// receipts but WITHOUT any GitHub installation/token or feedback calls.
//
// The run id is the pre-assigned id from the receipt payload (the 202
// response already returned it), so a retry/replay converges on that row.

const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 60_000;

interface ReceiptRow {
  event_name: string;
  payload: string;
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

function dropReceipt(ctx: HubContext, receiptId: string, reason: string): void {
  markReceipt(ctx, receiptId, "dropped", reason);
  ctx.sql.run("DELETE FROM pending_work WHERE receipt_id = ?", receiptId);
}

function parsePayload(text: string): WebhookReceiptPayload | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || raw["source"] !== "webhook") return undefined;
  const endpointId = raw["endpointId"];
  const projectId = raw["projectId"];
  const triggerName = raw["triggerName"];
  const runId = raw["runId"];
  const prompt = raw["prompt"];
  const title = raw["title"];
  const contextText = raw["contextText"];
  const inputs = raw["inputs"];
  if (
    typeof endpointId !== "string" ||
    typeof projectId !== "string" ||
    typeof triggerName !== "string" ||
    typeof runId !== "string" ||
    runId.length === 0 ||
    typeof prompt !== "string" ||
    typeof title !== "string" ||
    typeof contextText !== "string" ||
    !isRecord(inputs)
  ) {
    return undefined;
  }
  for (const value of Object.values(inputs)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return undefined;
    }
  }
  return {
    source: "webhook",
    endpointId,
    projectId,
    triggerName,
    runId,
    prompt,
    title,
    inputs: inputs as WebhookReceiptPayload["inputs"],
    contextText,
  };
}

/**
 * Synthetic normalized event + classification for routing/AI. A webhook has
 * no GitHub item, actor or labels; the AI classifier (when routing.auto is
 * enabled with >=2 online candidates) receives the prompt/context as text.
 */
function syntheticEvent(
  ctx: HubContext,
  receiptId: string,
  repo: string,
  payload: WebhookReceiptPayload,
): { event: NormalizedGitHubEvent; classified: GitHubClassifiedEvent } {
  const text = [payload.title, payload.prompt, payload.contextText]
    .filter((part) => part.length > 0)
    .join("\n");
  const event: NormalizedGitHubEvent = {
    id: receiptId,
    type: WEBHOOK_RECEIVED_EVENT,
    repo,
    repositoryId: 0,
    installationId: 0,
    sender: { login: "webhook", type: "User" },
    payload: {},
    createdAt: new Date(ctx.now()).toISOString(),
  };
  const classified: GitHubClassifiedEvent = {
    semanticEvent: undefined,
    pullRequest: null,
    workflowRun: null,
    actor: "webhook",
    actorAssociation: undefined,
    isBot: false,
    text,
    labels: [],
    changedLabel: undefined,
    commentId: null,
    commentKind: null,
    item: null,
  };
  return { event, classified };
}

function daemonIdForSlug(ctx: HubContext, slug: string): string | null {
  const row = ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = ?", slug);
  return row?.id ?? null;
}

function ensureWakeup(ctx: HubContext, runId: string, decision: RoutingDecision): void {
  const now = ctx.now();
  const waitingForDaemonId = daemonIdForSlug(ctx, decision.daemonSlug);
  ctx.sql.run(
    "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?) " +
      "ON CONFLICT(run_id) DO NOTHING",
    runId,
    now,
    waitingForDaemonId,
  );
}

/** Process one webhook receipt; throws only on unexpected storage errors (retried by scheduler). */
export async function processWebhookReceipt(
  ctx: HubContext,
  receiptId: string,
  payloadText: string,
): Promise<void> {
  const payload = parsePayload(payloadText);
  if (payload === undefined) {
    dropReceipt(ctx, receiptId, "invalid_event");
    return;
  }
  const active = getActiveConfig(ctx.sql, payload.projectId);
  if (active === undefined) {
    dropReceipt(ctx, receiptId, "no_project");
    return;
  }
  const config = active.config;
  const trigger: CompiledTrigger | undefined = config.triggers.find(
    (candidate) =>
      candidate.name === payload.triggerName && candidate.on === WEBHOOK_RECEIVED_EVENT,
  );
  if (trigger === undefined) {
    dropReceipt(ctx, receiptId, "no_match");
    return;
  }
  const inputs = resolveWebhookInputs(trigger, payload.inputs);
  if (!inputs.ok) {
    dropReceipt(ctx, receiptId, "no_match");
    return;
  }

  const { event, classified } = syntheticEvent(ctx, receiptId, config.repo, payload);

  // Idempotent reprocessing: an existing run for (receipt, project, trigger)
  // converges without re-routing or duplicating steps.
  const existing = ctx.sql.one<{ id: string }>(
    "SELECT id FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
    receiptId,
    payload.projectId,
    trigger.name,
  );
  if (existing !== undefined) {
    const existingDecision = existingDecisionForRun(ctx, existing.id);
    if (existingDecision === undefined) {
      const repaired = await routeRun(ctx, {
        runId: existing.id,
        receiptId,
        projectId: payload.projectId,
        triggerName: trigger.name,
        config,
        trigger,
        inputs: inputs.inputs,
        event,
        classified,
      });
      const repairNow = ctx.now();
      ctx.sql.transaction(() => {
        ctx.sql.run(
          "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
          existing.id,
          repaired.source,
          repaired.environment,
          repaired.daemonSlug,
          repaired.confidence ?? null,
          repaired.reason ?? null,
          repaired.model ?? null,
          repairNow,
        );
        ensureWakeup(ctx, existing.id, repaired);
      });
    }
    markReceipt(ctx, receiptId, "processed", null);
    ctx.sql.run("DELETE FROM pending_work WHERE receipt_id = ?", receiptId);
    return;
  }

  const decision = await routeRun(ctx, {
    runId: payload.runId,
    receiptId,
    projectId: payload.projectId,
    triggerName: trigger.name,
    config,
    trigger,
    inputs: inputs.inputs,
    event,
    classified,
  });

  const now = ctx.now();
  const stepRunIds = trigger.steps.map(() => ctx.uuid());
  const executionIds: string[] = [];
  for (let index = 0; index < trigger.steps.length; index += 1) {
    executionIds.push(
      await executionIdFor(payload.runId, active.version, trigger.name, stepRunIds[index]!),
    );
  }
  const startupDeadlineAt =
    now + (trigger.steps[0]?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
  const deadlineAt = now + trigger.maxRuntimeMs;
  const contextJson = JSON.stringify({
    repo: config.repo,
    number: null,
    title: payload.title,
    url: null,
    actor: "webhook",
    headSha: null,
    labels: [],
    body: payload.contextText,
    isPullRequest: false,
    contextText: payload.contextText,
    webhook: { endpointId: payload.endpointId },
  });
  const inserted = ctx.sql.transaction((): boolean => {
    const runInsert = ctx.sql.run(
      "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
        "review_key, repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
        "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, 'accepted', NULL, ?, 0, NULL, NULL, NULL, ?, ?, ?, NULL, 0, ?, ?, ?, ?) " +
        "ON CONFLICT DO NOTHING",
      payload.runId,
      receiptId,
      payload.projectId,
      active.version,
      trigger.name,
      config.repo,
      JSON.stringify(inputs.inputs),
      payload.prompt,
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
      payload.runId,
      decision.source,
      decision.environment,
      decision.daemonSlug,
      decision.confidence ?? null,
      decision.reason ?? null,
      decision.model ?? null,
      now,
    );
    trigger.steps.forEach((step, ordinal) => {
      ctx.sql.run(
        "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING",
        stepRunIds[ordinal]!,
        payload.runId,
        ordinal,
        step.id,
        executionIds[ordinal]!,
        now,
        now,
      );
    });
    ensureWakeup(ctx, payload.runId, decision);
    return true;
  });

  if (!inserted) {
    // A concurrent accept won (or the review key conflicted, impossible for
    // a webhook). Converge: if our run exists, it is processed.
    const raced = ctx.sql.one<{ id: string }>(
      "SELECT id FROM trigger_runs WHERE receipt_id = ? AND project_id = ? AND trigger_name = ?",
      receiptId,
      payload.projectId,
      trigger.name,
    );
    if (raced === undefined) {
      dropReceipt(ctx, receiptId, "no_match");
      return;
    }
  }
  markReceipt(ctx, receiptId, "processed", null);
  ctx.sql.run("DELETE FROM pending_work WHERE receipt_id = ?", receiptId);
}
