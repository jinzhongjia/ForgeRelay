import type { HubContext } from "../hub/context";
import { getRevision } from "../config/store";
import { evaluateExpression, isTruthy, parseExpression } from "../config/expression";
import { translateGitHubMessage } from "../i18n/github/format";
import { githubLocaleOf } from "../i18n/preferences";
import { enqueueTerminalNotifications } from "../hub/notifications";
import { promoteScheduleBaselineForRun } from "../hub/schedules";

// Conditional step progression (issue #23). One synchronous function that
// MUST be called inside a caller-opened `ctx.sql.transaction` so skipped
// step updates, prompt outputs and a terminal run state commit atomically.
// A skipped step creates no execution/RPC/session/token lease; a run whose
// steps were all skipped (or whose condition evaluation failed) is finalized
// here, in the same transaction.
//
// Idempotence: a terminal run is left alone; running the function twice
// returns the same pending step or noop; skipped steps are never re-run and
// terminal notifications are unique per (run_id, type).

export const SKIPPED_REASON_CONDITION_FALSE = "condition_false";
export const CONDITION_EVALUATION_FAILED = "condition_evaluation_failed";

export interface RunTemplateVarsRun {
  prompt: string;
  context: string;
  repo_full_name: string;
  item_number: number | null;
}

export interface RunRoutingDecision {
  environment: string;
  daemon_slug: string;
}

export interface RunStepState {
  status: string;
  output: unknown;
}

export interface ConditionStepRunRow {
  id: string;
  run_id: string;
  ordinal: number;
  step_id: string;
  execution_id: string;
  status: string;
}

export type AdvanceSkippedResult =
  | { status: "pending"; stepRun: ConditionStepRunRow }
  | { status: "condition_failed"; runId: string }
  | { status: "completed"; runId: string; clearReactionOnly: boolean }
  | { status: "noop" };

const ROUTING_REF = /^\$\{\{\s*routing\.environment\s*\}\}$/u;
const INPUT_REF = /^\$\{\{\s*inputs\.([a-z][a-z0-9_-]*)\s*\}\}$/u;
const ACTIVE_RUN_STATUSES = new Set(["accepted", "queued", "running"]);

function parseJsonRecordText(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

function parseStoredOutput(text: string | null | undefined): unknown {
  if (typeof text !== "string" || text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function resolveEnvironmentName(
  stepEnvironment: string,
  inputs: Record<string, unknown>,
  decision: RunRoutingDecision | undefined,
): string {
  if (ROUTING_REF.test(stepEnvironment)) return decision?.environment ?? "";
  const inputMatch = INPUT_REF.exec(stepEnvironment);
  if (inputMatch !== null) {
    const value = inputs[inputMatch[1] as string];
    if (typeof value === "string") return value;
    return decision?.environment ?? "";
  }
  return stepEnvironment;
}

/**
 * Build the flat template variable map shared by prompt/title/env rendering
 * and `if` condition evaluation. `contextText` comes from trigger_runs.context.
 */
export function buildTemplateVars(
  run: RunTemplateVarsRun,
  inputs: Record<string, unknown>,
  decision: RunRoutingDecision | undefined,
  environmentName: string,
  daemonSlug: string,
): Record<string, unknown> {
  const context = parseJsonRecordText(run.context);
  const contextText =
    typeof context["contextText"] === "string"
      ? context["contextText"]
      : typeof context["body"] === "string"
        ? context["body"]
        : "";
  const scheduleRecord =
    typeof context["schedule"] === "object" && context["schedule"] !== null
      ? (context["schedule"] as Record<string, unknown>)
      : undefined;
  const scheduleTriggerName =
    typeof scheduleRecord?.["triggerName"] === "string" ? scheduleRecord["triggerName"] : "";
  const scheduleScheduledAt =
    typeof scheduleRecord?.["scheduledAt"] === "string" ? scheduleRecord["scheduledAt"] : "";
  const scheduleTimezone =
    typeof scheduleRecord?.["timezone"] === "string" ? scheduleRecord["timezone"] : "";
  const vars: Record<string, unknown> = {
    "paseo.prompt": run.prompt,
    "paseo.context": contextText,
    "event.repo": typeof context["repo"] === "string" ? context["repo"] : run.repo_full_name,
    "event.number":
      context["number"] !== undefined && context["number"] !== null
        ? context["number"]
        : (run.item_number ?? ""),
    "event.title": typeof context["title"] === "string" ? context["title"] : "",
    "event.url": typeof context["url"] === "string" ? context["url"] : "",
    "event.actor": typeof context["actor"] === "string" ? context["actor"] : "",
    "event.head_sha":
      typeof context["headSha"] === "string"
        ? context["headSha"]
        : typeof context["head_sha"] === "string"
          ? context["head_sha"]
          : "",
    "event.workflow_name":
      typeof context["workflowName"] === "string" ? context["workflowName"] : "",
    "event.workflow_run_id": context["workflowRunId"] ?? "",
    "event.workflow_run_url":
      typeof context["workflowRunUrl"] === "string" ? context["workflowRunUrl"] : "",
    "event.workflow_run_attempt": context["workflowRunAttempt"] ?? "",
    "routing.environment": environmentName,
    "routing.daemon": decision?.daemon_slug ?? daemonSlug,
    "schedule.triggerName": scheduleTriggerName,
    "schedule.scheduledAt": scheduleScheduledAt,
    "schedule.timezone": scheduleTimezone,
    "schedule.trigger_name": scheduleTriggerName,
    "schedule.scheduled_at": scheduleScheduledAt,
  };
  for (const [key, value] of Object.entries(inputs)) {
    vars[`inputs.${key}`] = value;
  }
  return vars;
}

/**
 * Stored step states (status + parsed executions.output) of one run. Used by
 * both condition evaluation and prompt rendering for `steps.<id>.outputs.*`.
 */
export function loadRunStepStates(ctx: HubContext, runId: string): Record<string, RunStepState> {
  const rows = ctx.sql.all<{
    step_id: string;
    status: string;
    output: string | null;
  }>(
    "SELECT sr.step_id AS step_id, sr.status AS status, e.output AS output " +
      "FROM step_runs sr LEFT JOIN executions e ON e.step_run_id = sr.id " +
      "WHERE sr.run_id = ? ORDER BY sr.ordinal ASC",
    runId,
  );
  const states: Record<string, RunStepState> = {};
  for (const row of rows) {
    states[row.step_id] = {
      status: row.status,
      output: parseStoredOutput(row.output),
    };
  }
  return states;
}

interface RunConditionRow {
  id: string;
  project_id: string;
  config_version: number;
  trigger_name: string;
  status: string;
  repo_full_name: string;
  item_number: number | null;
  inputs: string;
  prompt: string;
  context: string;
}

interface RoutingRow {
  environment: string;
  daemon_slug: string;
}

function failConditionTransaction(
  ctx: HubContext,
  runId: string,
  now: number,
): AdvanceSkippedResult {
  const updated = ctx.sql.run(
    "UPDATE trigger_runs SET status = 'failed', error = ?, updated_at = ? " +
      "WHERE id = ? AND status IN ('accepted', 'queued', 'running')",
    CONDITION_EVALUATION_FAILED,
    now,
    runId,
  );
  if (updated.changes === 0) return { status: "noop" };
  ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", runId);
  const locale = githubLocaleOf(ctx.sql);
  const body = translateGitHubMessage(locale, "github.run.failure", {
    reason: translateGitHubMessage(locale, "github.run.reason.condition_evaluation_failed"),
  });
  enqueueTerminalNotifications(ctx, runId, {
    comment: { body, kind: "failed" },
    reaction: "-1",
  });
  return { status: "condition_failed", runId };
}

function completeTransaction(
  ctx: HubContext,
  runId: string,
  now: number,
  includeSuccessComment: boolean,
): AdvanceSkippedResult {
  const updated = ctx.sql.run(
    "UPDATE trigger_runs SET status = 'succeeded', error = NULL, updated_at = ? " +
      "WHERE id = ? AND status IN ('accepted', 'queued', 'running')",
    now,
    runId,
  );
  if (updated.changes === 0) return { status: "noop" };
  ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", runId);
  // Issue #8: a scheduled run reaching succeeded promotes its candidate
  // change hash to the baseline in this same transaction (including
  // trailing/all conditional steps skipped).
  promoteScheduleBaselineForRun(ctx, runId);

  const last = ctx.sql.one<{ execution_id: string; summary: string | null }>(
    "SELECT e.id AS execution_id, e.summary AS summary FROM step_runs sr " +
      "JOIN executions e ON e.step_run_id = sr.id " +
      "WHERE sr.run_id = ? AND e.status = 'succeeded' " +
      "ORDER BY sr.ordinal DESC LIMIT 1",
    runId,
  );
  if (last === undefined) {
    // No step ever ran: no comment; callers must clear the 👀 reaction.
    return { status: "completed", runId, clearReactionOnly: true };
  }
  if (includeSuccessComment) {
    const locale = githubLocaleOf(ctx.sql);
    const summary = last.summary;
    const body =
      summary !== null && summary.trim() !== ""
        ? summary
        : translateGitHubMessage(locale, "github.run.completedFallback");
    enqueueTerminalNotifications(ctx, runId, {
      comment: { body, kind: "completed", executionId: last.execution_id },
      reaction: "+1",
    });
  } else {
    // success_comment: false — still replace 👀 with 👍, just no comment.
    enqueueTerminalNotifications(ctx, runId, { reaction: "+1" });
  }
  return { status: "completed", runId, clearReactionOnly: false };
}

/**
 * Advance from the next pending step of a run, skipping steps whose `if`
 * expression evaluates false (status `skipped`, reason `condition_false`).
 * Must be called INSIDE an open `ctx.sql.transaction` (all writes are
 * synchronous). Returns the first step that should run, or a terminal
 * result when the run failed on condition evaluation or completed because
 * no runnable step is left. Runs that are already terminal are untouched.
 */
export function advancePastSkippedSteps(ctx: HubContext, runId: string): AdvanceSkippedResult {
  const run = ctx.sql.one<RunConditionRow>(
    "SELECT id, project_id, config_version, trigger_name, status, repo_full_name, " +
      "item_number, inputs, prompt, context FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (run === undefined || !ACTIVE_RUN_STATUSES.has(run.status)) {
    return { status: "noop" };
  }

  const now = ctx.now();
  const steps = ctx.sql.all<ConditionStepRunRow>(
    "SELECT id, run_id, ordinal, step_id, execution_id, status FROM step_runs " +
      "WHERE run_id = ? ORDER BY ordinal ASC",
    runId,
  );
  const revision = getRevision(ctx.sql, run.project_id, run.config_version);
  const trigger = revision?.config.triggers.find((item) => item.name === run.trigger_name);
  const inputs = parseJsonRecordText(run.inputs);
  const decisionRow = ctx.sql.one<RoutingRow>(
    "SELECT environment, daemon_slug FROM routing_decisions WHERE run_id = ?",
    runId,
  );
  const decision: RunRoutingDecision | undefined =
    decisionRow === undefined
      ? undefined
      : { environment: decisionRow.environment, daemon_slug: decisionRow.daemon_slug };

  for (const stepRun of steps) {
    if (stepRun.status !== "pending") continue;
    const stepDefinition = trigger?.steps.find((item) => item.id === stepRun.step_id);
    if (stepDefinition?.condition === undefined) {
      return { status: "pending", stepRun };
    }
    const environmentName =
      resolveEnvironmentName(stepDefinition.environment, inputs, decision) ||
      trigger?.routing?.default ||
      decision?.environment ||
      "";
    const vars = buildTemplateVars(
      run,
      inputs,
      decision,
      environmentName,
      decision?.daemon_slug ?? "",
    );
    const stepStates = loadRunStepStates(ctx, runId);
    let result: boolean;
    try {
      const expression = parseExpression(stepDefinition.condition);
      result = isTruthy(evaluateExpression(expression, { vars, steps: stepStates }));
    } catch {
      return failConditionTransaction(ctx, runId, now);
    }
    if (!result) {
      ctx.sql.run(
        "UPDATE step_runs SET status = 'skipped', reason = ?, updated_at = ? " +
          "WHERE id = ? AND status = 'pending'",
        SKIPPED_REASON_CONDITION_FALSE,
        now,
        stepRun.id,
      );
      continue;
    }
    return { status: "pending", stepRun };
  }

  // Use the run's own compiled config version (not the active one); a missing
  // revision/trigger or an old compiled config without the field posts (true).
  const includeSuccessComment = trigger?.successComment !== false;
  return completeTransaction(ctx, runId, now, includeSuccessComment);
}
