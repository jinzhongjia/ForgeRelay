import type { HubContext } from "./context";
import type { Sql } from "../db/sql";
import { getActiveConfig } from "../config/store";
import {
  SCHEDULE_TICK_EVENT,
  type CompiledConfig,
  type CompiledSchedule,
  type CompiledTrigger,
} from "../config/compile";
import { nextOccurrence } from "../config/recurrence";
import { defaultInputs, type InvocationInputDefinitions } from "../github/invocation";
import type { NormalizedGitHubEvent } from "../github/events";
import type { ScheduleChangeCheck } from "../config/schema";
import type { GitHubClassifiedEvent } from "../github/classification";
import { routeRun, type RoutingDecision } from "./routing";
import { runChangeCheck, type ChangeCheckResult } from "./change-check";
import { executionIdForSync } from "./ids";
import { hexEncode, sha256HexSync } from "../security/crypto";

export { syncProjectSchedules } from "../config/store";

// Scheduled triggers (issue #8, sections C/D/E/F). The clock calls
// processDueSchedules once per due occurrence:
//   1. transaction 1 re-reads the state row + active config, checks the
//      installation/repository and active-run concurrency, then either
//      accepts immediately (no checks, synchronous routing), claims a short
//      checking lease and runs the Hub-owned GitHub change check, or claims a
//      lease while a routing AI decision is awaited;
//   2. the change check (if any) and AI routing happen outside transactions;
//   3. the accept/skip transaction re-validates the claim token, next_at,
//      recurrence_key and check_key, loads the config again and counts active
//      runs again before committing.
// Accept writes receipt + trigger_runs + routing_decisions + step_runs +
// wakeup + schedule_runs + advanced schedule state in ONE transaction.
// Skips only update the state row and advance next_at; they never queue work.

export const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 60_000;
export const SCHEDULE_CHECK_LEASE_MS = 60_000;
/** Retry delay for a schedule whose state or config cannot be processed. */
export const SCHEDULE_BROKEN_RETRY_MS = 10 * 60_000;
export const SCHEDULE_CHANGE_CHECK_TIMEOUT_MS = 20_000;

const ACTIVE_RUN_STATUSES = "('accepted','queued','running')";

export interface ScheduleStateRow {
  project_id: string;
  trigger_name: string;
  recurrence_key: string;
  next_at: number | null;
  check_key: string;
  baseline_hash: string | null;
  baseline_scheduled_at: number | null;
  checking_token: string | null;
  checking_until: number | null;
  last_checked_at: number | null;
  last_scheduled_at: number | null;
  last_result: string | null;
  last_reason: string | null;
  last_warning: string | null;
  last_run_id: string | null;
  updated_at: number;
}

interface DueRow {
  project_id: string;
  trigger_name: string;
}

interface InstallationInfo {
  installationId: number;
  repositoryId: number | null;
}

interface ClaimSnapshot {
  projectId: string;
  triggerName: string;
  scheduledAt: number;
  token: string;
  recurrenceKey: string;
  checkKey: string;
}

type FinalizeResult =
  | { kind: "done"; accepted?: boolean }
  | { kind: "needs_routing"; config: CompiledConfig; trigger: CompiledTrigger };

function readState(sql: Sql, projectId: string, triggerName: string): ScheduleStateRow | undefined {
  return sql.one<ScheduleStateRow>(
    "SELECT project_id, trigger_name, recurrence_key, next_at, check_key, baseline_hash, " +
      "baseline_scheduled_at, checking_token, checking_until, last_checked_at, last_scheduled_at, " +
      "last_result, last_reason, last_warning, last_run_id, updated_at " +
      "FROM trigger_schedules WHERE project_id = ? AND trigger_name = ?",
    projectId,
    triggerName,
  );
}

function findInstallation(sql: Sql, repo: string): InstallationInfo | null {
  const row = sql.one<{ installation_id: number; repository_id: number | null }>(
    "SELECT gr.installation_id AS installation_id, gr.repository_id AS repository_id " +
      "FROM github_repositories gr " +
      "JOIN github_installations gi ON gi.installation_id = gr.installation_id " +
      "WHERE gr.full_name = ? AND gr.enabled = 1 AND gi.suspended = 0 " +
      "ORDER BY gr.installation_id ASC, gr.repository_id ASC LIMIT 1",
    repo,
  );
  if (row === undefined) return null;
  return { installationId: row.installation_id, repositoryId: row.repository_id };
}

function activeRunCount(sql: Sql, projectId: string, triggerName: string): number {
  const row = sql.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM trigger_runs tr " +
      "JOIN schedule_runs sr ON sr.run_id = tr.id " +
      "WHERE sr.project_id = ? AND sr.trigger_name = ? " +
      `AND tr.status IN ${ACTIVE_RUN_STATUSES}`,
    projectId,
    triggerName,
  );
  return row?.n ?? 0;
}

function nextAtAfterNow(schedule: CompiledSchedule, now: number): number | null {
  try {
    return nextOccurrence(
      { start: schedule.start, timezone: schedule.timezone, rule: schedule.rule },
      now,
    );
  } catch {
    return null;
  }
}

function randomCheckingToken(ctx: Pick<HubContext, "randomBytes">): string {
  return hexEncode(ctx.randomBytes(16));
}

function daemonIdForSlug(ctx: HubContext, slug: string): string | null {
  const row = ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = ?", slug);
  return row?.id ?? null;
}

function findScheduleTrigger(
  config: CompiledConfig,
  triggerName: string,
): CompiledTrigger | undefined {
  return config.triggers.find(
    (trigger) =>
      trigger.name === triggerName &&
      trigger.on === SCHEDULE_TICK_EVENT &&
      trigger.schedule !== undefined,
  );
}

function inputDefinitions(trigger: CompiledTrigger): InvocationInputDefinitions {
  const definitions: Record<string, InvocationInputDefinitions[string]> = {};
  for (const [name, input] of Object.entries(trigger.inputs)) {
    definitions[name] = {
      type: input.type,
      required: input.required,
      ...(input.default !== undefined ? { default: input.default } : {}),
      ...(input.choices !== undefined ? { choices: [...input.choices] } : {}),
    };
  }
  return definitions;
}

function scheduleInputs(trigger: CompiledTrigger): Record<string, string | number | boolean> {
  const inputs = defaultInputs(inputDefinitions(trigger));
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(inputs)) {
    if (value !== null) out[key] = value as string | number | boolean;
  }
  return out;
}

function daemonSlugFor(config: CompiledConfig, environment: string): string {
  return config.environments.find((entry) => entry.name === environment)?.daemon ?? environment;
}

const ROUTING_INPUT_ENV_REF = /^\$\{\{\s*inputs\.([a-z][a-z0-9_-]*)\s*\}\}$/u;

function routingDecision(
  config: CompiledConfig,
  source: RoutingDecision["source"],
  environment: string,
  extra?: Partial<RoutingDecision>,
): RoutingDecision {
  return {
    source,
    environment,
    daemonSlug: daemonSlugFor(config, environment),
    ...(extra?.confidence !== undefined ? { confidence: extra.confidence } : {}),
    ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
    ...(extra?.model !== undefined ? { model: extra.model } : {}),
  };
}

function onlineCandidateCount(
  ctx: HubContext,
  config: CompiledConfig,
  candidates: readonly string[],
): number {
  let online = 0;
  for (const candidateName of candidates) {
    const environment = config.environments.find((entry) => entry.name === candidateName);
    if (environment === undefined) continue;
    const daemon = ctx.sql.one<{ id: string; connected: number }>(
      "SELECT id, connected FROM daemons WHERE slug = ?",
      environment.daemon,
    );
    if (daemon === undefined || daemon.connected !== 1) continue;
    if (ctx.sockets.connected(daemon.id) === undefined) continue;
    online += 1;
  }
  return online;
}

/** True when routeRun would have to await an AI classifier call. */
function needsAiRouting(
  ctx: HubContext,
  config: CompiledConfig,
  trigger: CompiledTrigger,
  inputs: Readonly<Record<string, unknown>>,
): boolean {
  const routing = trigger.routing;
  if (routing === undefined) return false;
  if (routing.input !== undefined) {
    const explicit = inputs[routing.input];
    if (
      typeof explicit === "string" &&
      explicit.length > 0 &&
      routing.candidates.includes(explicit)
    ) {
      return false;
    }
  }
  if (routing.candidates.length === 1) return false;
  if (!routing.auto.enabled) return false;
  return onlineCandidateCount(ctx, config, routing.candidates) >= 2;
}

/** Synchronous decision mirroring routeRun's non-AI branches (null when AI is needed). */
function synchronousScheduleDecision(
  ctx: HubContext,
  config: CompiledConfig,
  trigger: CompiledTrigger,
  inputs: Readonly<Record<string, unknown>>,
): RoutingDecision | null {
  const routing = trigger.routing;
  if (routing === undefined) {
    const stepEnvironment = trigger.steps[0]?.environment ?? "";
    const inputRef = ROUTING_INPUT_ENV_REF.exec(stepEnvironment);
    if (inputRef !== null) {
      const inputName = inputRef[1] as string;
      const value = inputs[inputName];
      if (typeof value === "string" && value.length > 0) {
        return routingDecision(config, "explicit", value);
      }
      const first = config.environments[0]?.name;
      if (first !== undefined) {
        return routingDecision(config, "single", first, {
          reason: `input ${inputName} did not resolve an environment; using ${first}`,
        });
      }
      return routingDecision(config, "single", stepEnvironment);
    }
    return routingDecision(config, "single", stepEnvironment);
  }
  if (routing.input !== undefined) {
    const explicit = inputs[routing.input];
    if (
      typeof explicit === "string" &&
      explicit.length > 0 &&
      routing.candidates.includes(explicit)
    ) {
      return routingDecision(config, "explicit", explicit);
    }
  }
  if (routing.candidates.length === 1) {
    return routingDecision(config, "single", routing.candidates[0] as string);
  }
  if (!routing.auto.enabled) {
    return routingDecision(config, "default", routing.default, {
      reason: "auto routing disabled; using default",
    });
  }
  if (onlineCandidateCount(ctx, config, routing.candidates) < 2) {
    return routingDecision(config, "default", routing.default, {
      reason: "no online candidates; using default",
    });
  }
  return null;
}

function scheduleContext(
  config: CompiledConfig,
  triggerName: string,
  schedule: CompiledSchedule,
  scheduledAt: number,
): { contextText: string; contextJson: string } {
  const scheduledAtIso = new Date(scheduledAt).toISOString();
  const lines = [
    `Schedule: ${triggerName}`,
    `Scheduled at: ${scheduledAtIso}`,
    `Timezone: ${schedule.timezone}`,
  ];
  const contextText = lines.join("\n");
  const contextJson = JSON.stringify({
    repo: config.repo,
    number: null,
    title: `Schedule: ${triggerName}`,
    url: null,
    actor: "schedule",
    headSha: null,
    labels: [],
    body: contextText,
    isPullRequest: false,
    contextText,
    schedule: {
      triggerName,
      scheduledAt: scheduledAtIso,
      timezone: schedule.timezone,
    },
  });
  return { contextText, contextJson };
}

function syntheticEvent(
  repo: string,
  installationId: number,
  now: number,
  contextText: string,
): { event: NormalizedGitHubEvent; classified: GitHubClassifiedEvent } {
  const event: NormalizedGitHubEvent = {
    id: `schedule:${repo}:${now}`,
    type: SCHEDULE_TICK_EVENT,
    repo,
    repositoryId: 0,
    installationId,
    sender: { login: "schedule", type: "User" },
    payload: {},
    createdAt: new Date(now).toISOString(),
  };
  const classified: GitHubClassifiedEvent = {
    semanticEvent: undefined,
    pullRequest: null,
    workflowRun: null,
    actor: "schedule",
    actorAssociation: undefined,
    isBot: false,
    text: contextText,
    labels: [],
    changedLabel: undefined,
    commentId: null,
    commentKind: null,
    item: null,
  };
  return { event, classified };
}

function deterministicReceiptId(
  projectId: string,
  triggerName: string,
  scheduledAt: number,
): string {
  return `schedule:${projectId}:${sha256HexSync(triggerName)}:${scheduledAt}`;
}

function updateSkip(
  ctx: HubContext,
  row: ScheduleStateRow,
  input: {
    schedule: CompiledSchedule;
    scheduledAt: number;
    checkKey: string;
    reason: "previous_run_active" | "no_changes" | "repo_unavailable";
    checked: boolean;
    checkOutcome: ChangeCheckResult | null;
  },
): void {
  const now = ctx.now();
  const nextAt = nextAtAfterNow(input.schedule, now);
  const warning =
    input.checkOutcome !== null
      ? input.checkOutcome.ok
        ? null
        : input.checkOutcome.warning
      : row.last_warning;
  ctx.sql.run(
    "UPDATE trigger_schedules SET next_at = ?, check_key = ?, " +
      "checking_token = NULL, checking_until = NULL, last_checked_at = ?, last_scheduled_at = ?, " +
      "last_result = 'skipped', last_reason = ?, last_warning = ?, updated_at = ? " +
      "WHERE project_id = ? AND trigger_name = ?",
    nextAt,
    input.checkKey,
    now,
    input.scheduledAt,
    input.reason,
    warning,
    now,
    row.project_id,
    row.trigger_name,
  );
}

function acceptScheduleRun(
  ctx: HubContext,
  input: {
    projectId: string;
    config: CompiledConfig;
    configVersion: number;
    trigger: CompiledTrigger;
    schedule: CompiledSchedule;
    installation: InstallationInfo;
    scheduledAt: number;
    nextAt: number | null;
    checkKey: string;
    checkOutcome: ChangeCheckResult | null;
    decision: RoutingDecision;
    preserveWarning: string | null;
  },
): void {
  const { config, trigger, schedule, installation } = input;
  const now = ctx.now();
  const triggerName = trigger.name;
  const { contextText, contextJson } = scheduleContext(
    config,
    triggerName,
    schedule,
    input.scheduledAt,
  );
  const prompt = contextText;
  const inputs = scheduleInputs(trigger);
  const receiptId = deterministicReceiptId(input.projectId, triggerName, input.scheduledAt);
  const receiptPayload = JSON.stringify({
    source: "schedule",
    projectId: input.projectId,
    triggerName,
    scheduledAt: input.scheduledAt,
    timezone: schedule.timezone,
  });
  ctx.sql.run(
    "INSERT INTO receipts (id, delivery_id, signature_hash, event_name, action, installation_id, " +
      "repository_id, repository_full_name, sender_login, payload, status, drop_reason, received_at, processed_at) " +
      "VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, NULL, ?, 'processed', NULL, ?, ?)",
    receiptId,
    receiptId,
    SCHEDULE_TICK_EVENT,
    installation.installationId,
    installation.repositoryId,
    config.repo,
    receiptPayload,
    now,
    now,
  );
  const runId = ctx.uuid();
  const stepRunIds = trigger.steps.map(() => ctx.uuid());
  const executions = trigger.steps.map((_step, ordinal) =>
    executionIdForSync(runId, input.configVersion, trigger.name, stepRunIds[ordinal] as string),
  );
  const startupDeadlineAt =
    now + (trigger.steps[0]?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
  const deadlineAt = now + trigger.maxRuntimeMs;
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "review_key, repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
      "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'accepted', NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, 0, ?, ?, ?, ?)",
    runId,
    receiptId,
    input.projectId,
    input.configVersion,
    triggerName,
    config.repo,
    installation.installationId,
    JSON.stringify(inputs),
    prompt,
    contextJson,
    startupDeadlineAt,
    deadlineAt,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    runId,
    input.decision.source,
    input.decision.environment,
    input.decision.daemonSlug,
    input.decision.confidence ?? null,
    input.decision.reason ?? null,
    input.decision.model ?? null,
    now,
  );
  trigger.steps.forEach((step, ordinal) => {
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      stepRunIds[ordinal] as string,
      runId,
      ordinal,
      step.id,
      executions[ordinal] as string,
      now,
      now,
    );
  });
  ctx.sql.run(
    "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?)",
    runId,
    now,
    daemonIdForSlug(ctx, input.decision.daemonSlug),
  );
  const candidateHash = input.checkOutcome?.ok === true ? input.checkOutcome.hash : null;
  ctx.sql.run(
    "INSERT INTO schedule_runs (run_id, project_id, trigger_name, scheduled_at, check_key, candidate_hash) " +
      "VALUES (?, ?, ?, ?, ?, ?)",
    runId,
    input.projectId,
    triggerName,
    input.scheduledAt,
    input.checkKey,
    candidateHash,
  );
  const checkWarning =
    input.checkOutcome !== null
      ? input.checkOutcome.ok
        ? null
        : input.checkOutcome.warning
      : input.preserveWarning;
  ctx.sql.run(
    "UPDATE trigger_schedules SET next_at = ?, check_key = ?, checking_token = NULL, " +
      "checking_until = NULL, last_checked_at = ?, " +
      "last_scheduled_at = ?, last_result = 'started', last_reason = NULL, last_warning = ?, " +
      "last_run_id = ?, updated_at = ? WHERE project_id = ? AND trigger_name = ?",
    input.nextAt,
    input.checkKey,
    now,
    input.scheduledAt,
    checkWarning,
    runId,
    now,
    input.projectId,
    triggerName,
  );
}

/**
 * Promote a succeeded scheduled run's candidate change hash to the baseline.
 * MUST be called inside the same transaction that sets the run `succeeded`
 * (including advancePastSkippedSteps for all/trailing skipped steps). Only
 * promotes when the state row still has the same check_key and the run's
 * scheduled_at is newer than baseline_scheduled_at.
 */
export function promoteScheduleBaselineForRun(
  ctx: Pick<HubContext, "sql" | "now">,
  runId: string,
): void {
  const run = ctx.sql.one<{ project_id: string; trigger_name: string; status: string }>(
    "SELECT project_id, trigger_name, status FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (run === undefined || run.status !== "succeeded") return;
  const scheduled = ctx.sql.one<{
    check_key: string;
    scheduled_at: number;
    candidate_hash: string | null;
  }>("SELECT check_key, scheduled_at, candidate_hash FROM schedule_runs WHERE run_id = ?", runId);
  if (scheduled === undefined || scheduled.candidate_hash === null) return;
  const state = ctx.sql.one<{
    check_key: string;
    baseline_scheduled_at: number | null;
  }>(
    "SELECT check_key, baseline_scheduled_at FROM trigger_schedules WHERE project_id = ? AND trigger_name = ?",
    run.project_id,
    run.trigger_name,
  );
  if (state === undefined || state.check_key !== scheduled.check_key) return;
  if (
    state.baseline_scheduled_at !== null &&
    scheduled.scheduled_at <= state.baseline_scheduled_at
  ) {
    return;
  }
  ctx.sql.run(
    "UPDATE trigger_schedules SET baseline_hash = ?, baseline_scheduled_at = ?, updated_at = ? " +
      "WHERE project_id = ? AND trigger_name = ? AND check_key = ? " +
      "AND (baseline_scheduled_at IS NULL OR baseline_scheduled_at < ?)",
    scheduled.candidate_hash,
    scheduled.scheduled_at,
    ctx.now(),
    run.project_id,
    run.trigger_name,
    scheduled.check_key,
    scheduled.scheduled_at,
  );
}

function claimToken(ctx: HubContext, row: ScheduleStateRow, now: number): string {
  const token = randomCheckingToken(ctx);
  const claimed = ctx.sql.run(
    "UPDATE trigger_schedules SET checking_token = ?, checking_until = ?, updated_at = ? " +
      "WHERE project_id = ? AND trigger_name = ? AND next_at = ? AND recurrence_key = ? AND check_key = ?",
    token,
    now + SCHEDULE_CHECK_LEASE_MS,
    now,
    row.project_id,
    row.trigger_name,
    row.next_at,
    row.recurrence_key,
    row.check_key,
  );
  if (claimed.changes === 0) throw new Error("schedule_claim_conflict");
  return token;
}

function finalizeSchedule(
  ctx: HubContext,
  claim: ClaimSnapshot,
  checkOutcome: ChangeCheckResult | null,
  routeDecision: RoutingDecision | null,
): FinalizeResult {
  return ctx.sql.transaction((): FinalizeResult => {
    const now = ctx.now();
    const row = readState(ctx.sql, claim.projectId, claim.triggerName);
    if (
      row === undefined ||
      row.next_at === null ||
      row.next_at !== claim.scheduledAt ||
      row.checking_token !== claim.token ||
      row.recurrence_key !== claim.recurrenceKey ||
      row.check_key !== claim.checkKey
    ) {
      return { kind: "done" };
    }
    const active = getActiveConfig(ctx.sql, claim.projectId);
    if (active === undefined) return { kind: "done" };
    const trigger = findScheduleTrigger(active.config, claim.triggerName);
    if (trigger === undefined || trigger.schedule === undefined) return { kind: "done" };
    const schedule = trigger.schedule;
    const installation = findInstallation(ctx.sql, active.config.repo);
    const checked = checkOutcome !== null;
    if (installation === null) {
      updateSkip(ctx, row, {
        schedule,
        scheduledAt: claim.scheduledAt,
        checkKey: claim.checkKey,
        reason: "repo_unavailable",
        checked,
        checkOutcome,
      });
      return { kind: "done" };
    }
    if (
      checked &&
      checkOutcome.ok &&
      row.baseline_hash !== null &&
      checkOutcome.hash === row.baseline_hash
    ) {
      updateSkip(ctx, row, {
        schedule,
        scheduledAt: claim.scheduledAt,
        checkKey: claim.checkKey,
        reason: "no_changes",
        checked: true,
        checkOutcome,
      });
      return { kind: "done" };
    }
    if (activeRunCount(ctx.sql, claim.projectId, claim.triggerName) >= schedule.maxConcurrency) {
      updateSkip(ctx, row, {
        schedule,
        scheduledAt: claim.scheduledAt,
        checkKey: claim.checkKey,
        reason: "previous_run_active",
        checked,
        checkOutcome,
      });
      return { kind: "done" };
    }
    const inputs = scheduleInputs(trigger);
    let decision = routeDecision;
    if (decision === null) {
      if (needsAiRouting(ctx, active.config, trigger, inputs)) {
        return { kind: "needs_routing", config: active.config, trigger };
      }
      decision = synchronousScheduleDecision(ctx, active.config, trigger, inputs);
      if (decision === null) {
        return { kind: "needs_routing", config: active.config, trigger };
      }
    }
    const nextAt = nextAtAfterNow(schedule, now);
    acceptScheduleRun(ctx, {
      projectId: claim.projectId,
      config: active.config,
      configVersion: active.version,
      trigger,
      schedule,
      installation,
      scheduledAt: claim.scheduledAt,
      nextAt,
      checkKey: claim.checkKey,
      checkOutcome,
      decision,
      preserveWarning: row.last_warning,
    });
    return { kind: "done", accepted: true };
  });
}

function wasAccepted(result: FinalizeResult): boolean {
  return result.kind === "done" && result.accepted === true;
}

async function routeForSchedule(
  ctx: HubContext,
  config: CompiledConfig,
  trigger: CompiledTrigger,
  scheduledAt: number,
  installationId: number,
  schedule: CompiledSchedule,
): Promise<RoutingDecision> {
  const inputs = scheduleInputs(trigger);
  const { contextText } = scheduleContext(config, trigger.name, schedule, scheduledAt);
  const { event, classified } = syntheticEvent(config.repo, installationId, ctx.now(), contextText);
  return await routeRun(ctx, {
    config,
    trigger,
    inputs,
    event,
    classified,
  });
}

async function processOneSchedule(
  ctx: HubContext,
  projectId: string,
  triggerName: string,
): Promise<boolean> {
  type Stage =
    | { kind: "done"; accepted?: boolean }
    | {
        kind: "check";
        claim: ClaimSnapshot;
        installationId: number;
        repo: string;
        checks: readonly ScheduleChangeCheck[];
      }
    | {
        kind: "routing";
        claim: ClaimSnapshot;
        config: CompiledConfig;
        trigger: CompiledTrigger;
        schedule: CompiledSchedule;
      };

  const first = ctx.sql.transaction((): Stage => {
    const now = ctx.now();
    const row = readState(ctx.sql, projectId, triggerName);
    if (row === undefined || row.next_at === null || row.next_at > now) return { kind: "done" };
    if (row.checking_token !== null && row.checking_until !== null && row.checking_until > now) {
      return { kind: "done" };
    }
    const active = getActiveConfig(ctx.sql, projectId);
    if (active === undefined) {
      ctx.sql.run(
        "DELETE FROM trigger_schedules WHERE project_id = ? AND trigger_name = ?",
        projectId,
        triggerName,
      );
      return { kind: "done" };
    }
    const trigger = findScheduleTrigger(active.config, triggerName);
    if (trigger === undefined || trigger.schedule === undefined) {
      ctx.sql.run(
        "DELETE FROM trigger_schedules WHERE project_id = ? AND trigger_name = ?",
        projectId,
        triggerName,
      );
      return { kind: "done" };
    }
    const schedule = trigger.schedule;
    const scheduledAt = row.next_at;
    const installation = findInstallation(ctx.sql, active.config.repo);
    if (installation === null) {
      updateSkip(ctx, row, {
        schedule,
        scheduledAt,
        checkKey: row.check_key,
        reason: "repo_unavailable",
        checked: false,
        checkOutcome: null,
      });
      return { kind: "done" };
    }
    if (activeRunCount(ctx.sql, projectId, triggerName) >= schedule.maxConcurrency) {
      updateSkip(ctx, row, {
        schedule,
        scheduledAt,
        checkKey: row.check_key,
        reason: "previous_run_active",
        checked: false,
        checkOutcome: null,
      });
      return { kind: "done" };
    }
    const checks = schedule.onlyIfChanged;
    if (checks.length > 0) {
      const token = claimToken(ctx, row, now);
      return {
        kind: "check",
        claim: {
          projectId,
          triggerName,
          scheduledAt,
          token,
          recurrenceKey: row.recurrence_key,
          checkKey: row.check_key,
        },
        installationId: installation.installationId,
        repo: active.config.repo,
        checks,
      };
    }
    const inputs = scheduleInputs(trigger);
    if (needsAiRouting(ctx, active.config, trigger, inputs)) {
      const token = claimToken(ctx, row, now);
      return {
        kind: "routing",
        claim: {
          projectId,
          triggerName,
          scheduledAt,
          token,
          recurrenceKey: row.recurrence_key,
          checkKey: row.check_key,
        },
        config: active.config,
        trigger,
        schedule,
      };
    }
    const decision = synchronousScheduleDecision(ctx, active.config, trigger, inputs);
    if (decision === null) {
      return { kind: "done" };
    }
    const nextAt = nextAtAfterNow(schedule, now);
    acceptScheduleRun(ctx, {
      projectId,
      config: active.config,
      configVersion: active.version,
      trigger,
      schedule,
      installation,
      scheduledAt,
      nextAt,
      checkKey: row.check_key,
      checkOutcome: null,
      decision,
      preserveWarning: row.last_warning,
    });
    return { kind: "done", accepted: true };
  });

  if (first.kind === "done") return first.accepted === true;
  if (ctx.armAlarm !== undefined) await ctx.armAlarm();
  if (first.kind === "check") {
    const outcome = await runChangeCheck(ctx, {
      installationId: first.installationId,
      repo: first.repo,
      checks: first.checks,
      timeoutMs: SCHEDULE_CHANGE_CHECK_TIMEOUT_MS,
    });
    const result = finalizeSchedule(ctx, first.claim, outcome, null);
    if (result.kind === "needs_routing") {
      return await routeAndFinish(ctx, first.claim, outcome, result);
    }
    return wasAccepted(result);
  }
  // Routing stage (no GitHub change check).
  return await routeAndFinish(ctx, first.claim, null, {
    kind: "needs_routing",
    config: first.config,
    trigger: first.trigger,
  });
}

async function routeAndFinish(
  ctx: HubContext,
  claim: ClaimSnapshot,
  checkOutcome: ChangeCheckResult | null,
  needs: { kind: "needs_routing"; config: CompiledConfig; trigger: CompiledTrigger },
): Promise<boolean> {
  const schedule = needs.trigger.schedule;
  if (schedule === undefined) return false;
  const installation = findInstallation(ctx.sql, needs.config.repo);
  if (installation === null) {
    return wasAccepted(finalizeSchedule(ctx, claim, checkOutcome, null));
  }
  // Keep the claim lease fresh while the AI routing await runs.
  ctx.sql.run(
    "UPDATE trigger_schedules SET checking_until = ?, updated_at = ? " +
      "WHERE project_id = ? AND trigger_name = ? AND checking_token = ?",
    ctx.now() + SCHEDULE_CHECK_LEASE_MS,
    ctx.now(),
    claim.projectId,
    claim.triggerName,
    claim.token,
  );
  if (ctx.armAlarm !== undefined) await ctx.armAlarm();
  let decision: RoutingDecision;
  try {
    decision = await routeForSchedule(
      ctx,
      needs.config,
      needs.trigger,
      claim.scheduledAt,
      installation.installationId,
      schedule,
    );
  } catch {
    const failed = finalizeSchedule(ctx, claim, checkOutcome, null);
    if (failed.kind === "needs_routing") {
      return wasAccepted(
        finalizeSchedule(
          ctx,
          claim,
          checkOutcome,
          defaultScheduleDecision(ctx, failed.config, failed.trigger),
        ),
      );
    }
    return wasAccepted(failed);
  }
  const result = finalizeSchedule(ctx, claim, checkOutcome, decision);
  if (result.kind === "needs_routing") {
    // The config changed while routing; use a deterministic fallback so the
    // occurrence is not stranded (finalize still re-checks the claim).
    const fallback =
      synchronousScheduleDecision(
        ctx,
        result.config,
        result.trigger,
        scheduleInputs(result.trigger),
      ) ?? defaultScheduleDecision(ctx, result.config, result.trigger);
    return wasAccepted(finalizeSchedule(ctx, claim, checkOutcome, fallback));
  }
  return wasAccepted(result);
}

function defaultScheduleDecision(
  ctx: HubContext,
  config: CompiledConfig,
  trigger: CompiledTrigger,
): RoutingDecision {
  const inputs = scheduleInputs(trigger);
  const sync = synchronousScheduleDecision(ctx, config, trigger, inputs);
  if (sync !== null) return sync;
  const routing = trigger.routing;
  if (routing !== undefined) {
    return routingDecision(config, "default", routing.default, {
      reason: "schedule routing fallback; using default",
    });
  }
  return routingDecision(
    config,
    "single",
    trigger.steps[0]?.environment ?? config.environments[0]?.name ?? "",
  );
}

function advanceBrokenSchedule(ctx: HubContext, projectId: string, triggerName: string): void {
  try {
    ctx.sql.transaction(() => {
      const row = readState(ctx.sql, projectId, triggerName);
      if (row === undefined || row.next_at === null) return;
      const active = getActiveConfig(ctx.sql, projectId);
      const trigger =
        active === undefined ? undefined : findScheduleTrigger(active.config, triggerName);
      if (trigger?.schedule === undefined) {
        ctx.sql.run(
          "DELETE FROM trigger_schedules WHERE project_id = ? AND trigger_name = ?",
          projectId,
          triggerName,
        );
        return;
      }
      const now = ctx.now();
      ctx.sql.run(
        "UPDATE trigger_schedules SET next_at = ?, checking_token = NULL, checking_until = NULL, updated_at = ? " +
          "WHERE project_id = ? AND trigger_name = ? AND next_at <= ?",
        nextAtAfterNow(trigger.schedule, now),
        now,
        projectId,
        triggerName,
        now,
      );
    });
  } catch {
    // The row (or the stored config) cannot be read: leave next_at due but
    // park it behind a lease, so the alarm retries later instead of spinning.
    ctx.sql.run(
      "UPDATE trigger_schedules SET checking_token = ?, checking_until = ? " +
        "WHERE project_id = ? AND trigger_name = ?",
      randomCheckingToken(ctx),
      ctx.now() + SCHEDULE_BROKEN_RETRY_MS,
      projectId,
      triggerName,
    );
  }
}

/**
 * Process every due schedule once; failures never block the batch. Returns
 * true when at least one scheduled run was accepted (so the scheduler can
 * dispatch its wakeup later in the same alarm pass).
 */
export async function processDueSchedules(ctx: HubContext): Promise<boolean> {
  const now = ctx.now();
  let accepted = false;
  const due = ctx.sql.all<DueRow>(
    "SELECT project_id, trigger_name FROM trigger_schedules WHERE next_at IS NOT NULL AND next_at <= ? " +
      "ORDER BY next_at ASC, project_id ASC, trigger_name ASC",
    now,
  );
  for (const row of due) {
    try {
      if (await processOneSchedule(ctx, row.project_id, row.trigger_name)) accepted = true;
    } catch (error) {
      ctx.log("warn", "scheduler_schedule_failed", {
        projectId: row.project_id,
        triggerName: row.trigger_name,
        error: error instanceof Error ? error.message : String(error),
      });
      advanceBrokenSchedule(ctx, row.project_id, row.trigger_name);
    }
  }
  return accepted;
}

/**
 * Earliest schedule alarm contribution: MIN(next_at) for unclaimed rows, or
 * the checking lease expiry while a check/claim is active (prevents alarm
 * spin when next_at is still at/before now during an in-flight check).
 */
export function nextScheduleAlarmAt(ctx: Pick<HubContext, "sql">): number | null {
  const row = ctx.sql.one<{ at: number | null }>(
    "SELECT MIN(CASE WHEN checking_token IS NOT NULL AND checking_until IS NOT NULL " +
      "THEN checking_until ELSE next_at END) AS at FROM trigger_schedules " +
      "WHERE next_at IS NOT NULL OR (checking_token IS NOT NULL AND checking_until IS NOT NULL)",
  );
  return row?.at ?? null;
}
