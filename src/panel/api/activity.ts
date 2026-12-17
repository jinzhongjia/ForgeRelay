import { getRevision } from "../../config/store";
import { parseJsonSafe } from "./shared";
import { ApiError, jsonResponse, notFound, type PanelApiContext } from "./http";
import { encodeCursor, parsePagination } from "./pagination";
import {
  RUN_STATUSES,
  getExecutionAgentSelections,
  getExecutionLaunchFlags,
  getExecutionPaseoLinks,
  getExecutionSentPrompts,
  getRoutingDecision,
  getRunDetailRow,
  getRunFilterOptions,
  getRunReceiptInfo,
  listExecutions,
  listRunRows,
  listStepRuns,
  parseAgentSelection,
  toRunSummary,
  visibleDebounceUntil,
  type RunDetailRow,
  type RunListFilters,
  type RunReceiptInfoRow,
} from "./queries";
import type {
  AgentSelection,
  RunDetailResponse,
  RunFiltersResponse,
  RunTriggerInfo,
  RunsResponse,
} from "./types";

// Activity (§3): cursor-paginated run list (50/page, cap 100) with
// combined status/range/trigger/repo/daemon/event/reason/q filters, one
// run's detail — run fields, routing decision, step runs and executions —
// and distinct dropdown values. Sensitive columns (review dedup material,
// launch intent, completion hashes, prompt/context/payload text) are never
// selected or searched.

const RUN_STATUS_SET: ReadonlySet<string> = new Set(RUN_STATUSES);

const RANGE_MS: ReadonlyMap<string, number> = new Map([
  ["24h", 86_400_000],
  ["7d", 7 * 86_400_000],
  ["30d", 30 * 86_400_000],
]);

const FILTER_STRING_CAPS = {
  status: 200,
  trigger: 100,
  repo: 200,
  daemon: 100,
  event: 100,
  reason: 100,
  q: 100,
} as const;

function filterError(path: string, message: string): ApiError {
  return new ApiError(400, "validation_failed", message, {
    issues: [{ path: [path], message }],
  });
}

/** Read one optional string filter; repeated params and over-long values are 400. */
function readStringParam(url: URL, name: string, maxLength: number): string | null {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw filterError(name, `${name} filter may only appear once`);
  const raw = values[0] ?? "";
  if (raw === "") return null;
  if (raw.length > maxLength) throw filterError(name, `${name} filter is too long`);
  return raw;
}

/** Read one optional integer epoch-ms bound; empty means absent, bad ints are 400. */
function readEpochParam(url: URL, name: string): number | null {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw filterError(name, `${name} filter may only appear once`);
  const raw = values[0] ?? "";
  if (raw === "") return null;
  if (raw.length > 20 || !/^\d+$/u.test(raw)) {
    throw filterError(name, `${name} must be an integer epoch ms`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw filterError(name, `${name} must be an integer epoch ms`);
  }
  return parsed;
}

function readStatusParam(url: URL): string[] {
  const raw = readStringParam(url, "status", FILTER_STRING_CAPS.status);
  if (raw === null) return [];
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.some((part) => !RUN_STATUS_SET.has(part))) {
    throw filterError("status", "status filter is not a known run status");
  }
  return [...new Set(parts)];
}

/** q is text, trimmed, max 100 chars; empty after trim is no filter. */
function readQueryParam(url: URL): string | null {
  const values = url.searchParams.getAll("q");
  if (values.length > 1) throw filterError("q", "q filter may only appear once");
  const raw = values[0] ?? "";
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > FILTER_STRING_CAPS.q) throw filterError("q", "q filter is too long");
  return trimmed;
}

function parseRunListFilters(url: URL, now: number): RunListFilters {
  const statuses = readStatusParam(url);
  const rangeRaw = readStringParam(url, "range", 16);
  if (rangeRaw !== null && !RANGE_MS.has(rangeRaw)) {
    throw filterError("range", "range filter must be 24h, 7d or 30d");
  }
  const fromParam = readEpochParam(url, "from");
  const toParam = readEpochParam(url, "to");
  if (rangeRaw !== null && (fromParam !== null || toParam !== null)) {
    throw filterError("range", "range cannot be combined with from or to");
  }
  if (fromParam !== null && toParam !== null && fromParam >= toParam) {
    throw filterError("from", "from must be less than to");
  }
  let from: number | undefined;
  let to: number | undefined;
  if (rangeRaw !== null) {
    // Relative presets use a moving lower bound only, so page 2 never
    // repeats rows: the window start can only move forward, older rows
    // may drop out, and the cursor keeps descending from the last row.
    from = now - (RANGE_MS.get(rangeRaw) as number);
  } else {
    if (fromParam !== null) from = fromParam;
    if (toParam !== null) to = toParam;
  }

  const repo = readStringParam(url, "repo", FILTER_STRING_CAPS.repo);
  const trigger = readStringParam(url, "trigger", FILTER_STRING_CAPS.trigger);
  const daemon = readStringParam(url, "daemon", FILTER_STRING_CAPS.daemon);
  const event = readStringParam(url, "event", FILTER_STRING_CAPS.event);
  const reason = readStringParam(url, "reason", FILTER_STRING_CAPS.reason);
  const q = readQueryParam(url);

  return {
    ...(statuses.length > 0 ? { statuses } : {}),
    ...(repo !== null ? { repo } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(trigger !== null ? { trigger } : {}),
    ...(daemon !== null ? { daemon } : {}),
    ...(event !== null ? { event } : {}),
    ...(reason !== null ? { reason } : {}),
    ...(q !== null ? { q } : {}),
  };
}

function rejectDuplicatePaginationParams(url: URL): void {
  for (const name of ["limit", "pageSize", "cursor"]) {
    if (url.searchParams.getAll(name).length > 1) {
      throw filterError(name, `${name} may only appear once`);
    }
  }
}

export function handleListRuns(ac: PanelApiContext): Response {
  rejectDuplicatePaginationParams(ac.url);
  const filters = parseRunListFilters(ac.url, ac.ctx.now());
  const { limit, cursor } = parsePagination(ac.url);
  const rows = listRunRows(ac.ctx.sql, filters, limit + 1, cursor);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor({ at: last.created_at, id: last.id })
      : null;
  const now = ac.ctx.now();
  const body: RunsResponse = {
    runs: page.map((row) => toRunSummary(row, now)),
    nextCursor,
  };
  return jsonResponse(body);
}

export function handleListRunFilters(ac: PanelApiContext): Response {
  const body: RunFiltersResponse = getRunFilterOptions(ac.ctx.sql);
  return jsonResponse(body);
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
]);

/**
 * Timeline anchors for the SPA (types.ts RunDetail). Every anchor is
 * null until its stage really happened — no step_run fallbacks:
 * - dispatchedAt: earliest executions.created_at (the execution row is
 *   inserted when the hub dispatches the step to a daemon). A queued
 *   run waiting for an offline device has step_runs but NO execution,
 *   so dispatchedAt stays null and the timeline must not mark
 *   dispatched done.
 * - startedAt: only when an execution actually reached running. There
 *   is no "entered running" column, so the evidence is an execution
 *   currently running, one that succeeded, or one that has an agent
 *   attached (agent creation is what moves spawning → running; a
 *   failed execution with no agent never got that far). The timestamp
 *   is the linked step_run's updated_at while that step is running
 *   (stamped at the running transition), else the execution's
 *   updated_at. A merely dispatched (pending/spawning) execution, or a
 *   run merely labelled running, yields null.
 * - finishedAt: run.updated_at once the run is terminal, else null.
 */
function runTimelineAnchors(
  runStatus: string,
  runUpdatedAt: number,
  stepRuns: ReadonlyArray<{ execution_id: string; status: string; updated_at: number }>,
  executions: ReadonlyArray<{
    id: string;
    status: string;
    agent_id: string | null;
    created_at: number;
    updated_at: number;
  }>,
): { dispatchedAt: number | null; startedAt: number | null; finishedAt: number | null } {
  const dispatchedAt =
    executions.length > 0 ? Math.min(...executions.map((execution) => execution.created_at)) : null;
  const stepByExecutionId = new Map(stepRuns.map((step) => [step.execution_id, step]));
  const startedCandidates = executions
    .filter(
      (execution) =>
        execution.status === "running" ||
        execution.status === "succeeded" ||
        execution.agent_id !== null,
    )
    .map((execution) => {
      const step = stepByExecutionId.get(execution.id);
      return step !== undefined && step.status === "running"
        ? step.updated_at
        : execution.updated_at;
    });
  const startedAt = startedCandidates.length > 0 ? Math.min(...startedCandidates) : null;
  const finishedAt = TERMINAL_RUN_STATUSES.has(runStatus) ? runUpdatedAt : null;
  return { dispatchedAt, startedAt, finishedAt };
}

function parseContextRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

function nonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

function buildTriggerInfo(
  run: RunDetailRow,
  receipt: RunReceiptInfoRow | undefined,
): RunTriggerInfo {
  const context = parseContextRecord(run.context);
  const rawLabels = context["labels"];
  const labels = Array.isArray(rawLabels)
    ? rawLabels.filter((label): label is string => typeof label === "string")
    : [];
  const rawNumber = context["number"];
  const itemNumber =
    typeof rawNumber === "number" && Number.isFinite(rawNumber) ? rawNumber : run.item_number;
  const isPullRequest = context["isPullRequest"] === true;
  const isSchedule = receipt?.event_name === "schedule.tick";
  const itemType =
    !isSchedule && typeof context["isPullRequest"] === "boolean"
      ? isPullRequest
        ? "pull_request"
        : "issue"
      : null;
  return {
    eventName: receipt?.event_name ?? null,
    action: receipt?.action ?? null,
    senderLogin: receipt?.sender_login ?? null,
    receivedAt: receipt?.received_at ?? null,
    itemType,
    itemNumber,
    title: nonEmptyString(context["title"]),
    url: nonEmptyString(context["url"]),
    actor: nonEmptyString(context["actor"], receipt?.sender_login),
    labels,
    headSha: nonEmptyString(context["headSha"], context["head_sha"]),
    isPullRequest: !isSchedule && isPullRequest,
  };
}

export function handleGetRun(ac: PanelApiContext, runId: string): Response {
  const run = getRunDetailRow(ac.ctx.sql, runId);
  if (run === undefined) throw notFound("run not found");
  const receipt = getRunReceiptInfo(ac.ctx.sql, run.receipt_id);
  const routing = getRoutingDecision(ac.ctx.sql, runId);
  const stepRunRows = listStepRuns(ac.ctx.sql, runId);
  const executionRows = listExecutions(ac.ctx.sql, runId);
  const anchors = runTimelineAnchors(run.status, run.updated_at, stepRunRows, executionRows);

  // Agent/model context: the step's configured agent comes from the config
  // revision the run was accepted with (§8.1); the execution's dispatched
  // agent is read only from launch_intent.agent through a strict whitelist.
  // A minimal fail-before-send intent has no agent, so the execution then
  // honestly reports null instead of displaying the never-dispatched config.
  const revision = getRevision(ac.ctx.sql, run.project_id, run.config_version);
  const triggerDef = revision?.config.triggers.find(
    (candidate) => candidate.name === run.trigger_name,
  );
  const stepAgentById = new Map<string, AgentSelection>();
  for (const step of triggerDef?.steps ?? []) {
    const agent = parseAgentSelection(step.agent);
    if (agent !== null) stepAgentById.set(step.id, agent);
  }
  const executionAgents = getExecutionAgentSelections(ac.ctx.sql, runId);
  const executionSentPrompts = getExecutionSentPrompts(ac.ctx.sql, runId);
  const executionPaseoLinks = getExecutionPaseoLinks(ac.ctx.sql, runId);
  const executionLaunchFlags = getExecutionLaunchFlags(ac.ctx.sql, runId);

  const body: RunDetailResponse = {
    run: {
      id: run.id,
      receiptId: run.receipt_id,
      projectId: run.project_id,
      configVersion: run.config_version,
      triggerName: run.trigger_name,
      status: run.status,
      repoFullName: run.repo_full_name,
      installationId: run.installation_id,
      itemNumber: run.item_number,
      commentId: run.comment_id,
      inputs: parseJsonSafe(run.inputs, run.inputs),
      prompt: run.prompt,
      context: run.context,
      error: run.error,
      queuedNoticeSent: run.queued_notice_sent === 1,
      debounceUntil: visibleDebounceUntil(
        run.status,
        run.debounce_until,
        executionRows.length > 0,
        ac.ctx.now(),
      ),
      startupDeadlineAt: run.startup_deadline_at,
      deadlineAt: run.deadline_at,
      dispatchedAt: anchors.dispatchedAt,
      startedAt: anchors.startedAt,
      finishedAt: anchors.finishedAt,
      createdAt: run.created_at,
      updatedAt: run.updated_at,
    },
    trigger: buildTriggerInfo(run, receipt),
    routing:
      routing === undefined
        ? null
        : {
            source: routing.source,
            environment: routing.environment,
            daemonSlug: routing.daemon_slug,
            confidence: routing.confidence,
            reason: routing.reason,
            model: routing.model,
            createdAt: routing.created_at,
          },
    stepRuns: stepRunRows.map((step) => ({
      id: step.id,
      ordinal: step.ordinal,
      stepId: step.step_id,
      executionId: step.execution_id,
      status: step.status,
      reason: step.reason,
      agent: stepAgentById.get(step.step_id) ?? executionAgents.get(step.execution_id) ?? null,
      createdAt: step.created_at,
      updatedAt: step.updated_at,
    })),
    executions: executionRows.map((execution) => ({
      id: execution.id,
      status: execution.status,
      daemonId: execution.daemon_id,
      agentId: execution.agent_id,
      workspaceId: execution.workspace_id,
      agent: executionAgents.get(execution.id) ?? null,
      startupDeadlineAt: execution.startup_deadline_at,
      idleDeadlineAt: execution.idle_deadline_at,
      hardDeadlineAt: execution.hard_deadline_at,
      lastActivityAt: execution.last_activity_at,
      summary: execution.summary,
      output: execution.output === null ? null : parseJsonSafe(execution.output, execution.output),
      error: execution.error,
      sentPrompt: executionSentPrompts.get(execution.id) ?? { status: "no_record" },
      paseoLink: executionPaseoLinks.get(execution.id) ?? null,
      autoArchive: executionLaunchFlags.get(execution.id)?.autoArchive ?? false,
      background: executionLaunchFlags.get(execution.id)?.background ?? false,
      createdAt: execution.created_at,
      updatedAt: execution.updated_at,
    })),
  };
  return jsonResponse(body);
}
