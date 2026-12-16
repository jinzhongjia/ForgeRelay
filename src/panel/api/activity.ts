import { parseJsonSafe } from "./shared";
import { ApiError, jsonResponse, notFound, type PanelApiContext } from "./http";
import { encodeCursor, parsePagination } from "./pagination";
import {
  RUN_STATUSES,
  getRoutingDecision,
  getRunDetailRow,
  listExecutions,
  listRunRows,
  listStepRuns,
  toRunSummary,
} from "./queries";
import type { RunDetailResponse, RunsResponse } from "./types";

// Activity (§3): cursor-paginated run list (50/page, cap 100) with
// status/repo filters, and one run's detail — run fields, routing
// decision, step runs and executions. Sensitive columns (review dedup
// material, launch intent, completion hashes) are never selected.

const RUN_STATUS_SET: ReadonlySet<string> = new Set(RUN_STATUSES);

export function handleListRuns(ac: PanelApiContext): Response {
  const statusParam = ac.url.searchParams.get("status") ?? "";
  const repoParam = ac.url.searchParams.get("repo") ?? "";
  if (repoParam.length > 200) {
    throw new ApiError(400, "validation_failed", "repo filter is too long");
  }
  if (statusParam !== "" && !RUN_STATUS_SET.has(statusParam)) {
    throw new ApiError(400, "validation_failed", "status filter is not a known run status", {
      issues: [{ path: ["status"], message: "unknown run status" }],
    });
  }
  const { limit, cursor } = parsePagination(ac.url);
  const rows = listRunRows(
    ac.ctx.sql,
    {
      ...(statusParam !== "" ? { status: statusParam } : {}),
      ...(repoParam !== "" ? { repo: repoParam } : {}),
    },
    limit + 1,
    cursor,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor({ at: last.created_at, id: last.id })
      : null;
  const body: RunsResponse = { runs: page.map(toRunSummary), nextCursor };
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
 *   "已派发" done.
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

export function handleGetRun(ac: PanelApiContext, runId: string): Response {
  const run = getRunDetailRow(ac.ctx.sql, runId);
  if (run === undefined) throw notFound("run not found");
  const routing = getRoutingDecision(ac.ctx.sql, runId);
  const stepRunRows = listStepRuns(ac.ctx.sql, runId);
  const executionRows = listExecutions(ac.ctx.sql, runId);
  const anchors = runTimelineAnchors(run.status, run.updated_at, stepRunRows, executionRows);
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
      startupDeadlineAt: run.startup_deadline_at,
      deadlineAt: run.deadline_at,
      dispatchedAt: anchors.dispatchedAt,
      startedAt: anchors.startedAt,
      finishedAt: anchors.finishedAt,
      createdAt: run.created_at,
      updatedAt: run.updated_at,
    },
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
      createdAt: step.created_at,
      updatedAt: step.updated_at,
    })),
    executions: executionRows.map((execution) => ({
      id: execution.id,
      status: execution.status,
      daemonId: execution.daemon_id,
      agentId: execution.agent_id,
      workspaceId: execution.workspace_id,
      startupDeadlineAt: execution.startup_deadline_at,
      idleDeadlineAt: execution.idle_deadline_at,
      hardDeadlineAt: execution.hard_deadline_at,
      summary: execution.summary,
      error: execution.error,
      createdAt: execution.created_at,
      updatedAt: execution.updated_at,
    })),
  };
  return jsonResponse(body);
}
