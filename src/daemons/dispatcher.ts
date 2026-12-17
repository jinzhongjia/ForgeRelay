import type { HubContext } from "../hub/context";
import type { Dispatcher, DispatchOutcome } from "./types";
import { getRevision } from "../config/store";
import { getPromptPartial } from "../config/partials-store";
import type { CompiledPromptBlock } from "../config/compile";
import { renderTemplate } from "../config/template";
import type { WorktreeTarget } from "../config/schema";
import { getDaemonBySlug, getDaemonRow, rowToDaemon, type DaemonRecord } from "./enrollment";
import { closeSession, getDaemonFeatures, handleFrame, hasAgentRpcSupport } from "./session";
import {
  completeWatchFetch,
  continueWatch,
  nextCancelTimerAt,
  resubscribeLiveExecutions,
  runAgentCancels,
  runWorkspaceArchives,
  sendCreateAgentRequest,
} from "./rpc";
import { createLease, nextLeaseTimerAt, runLeaseRevocations } from "../executions/leases";
import { toInstallationPermissions } from "../executions/github-credential";
import { nextArchiveTimerAt } from "../executions/archive";
import { deriveCompletionToken, hashCompletionToken } from "../executions/completion";
import {
  advancePastSkippedSteps,
  buildTemplateVars,
  loadRunStepStates,
  resolveEnvironmentName,
  type AdvanceSkippedResult,
} from "../executions/conditions";
import { clearRunReaction } from "../hub/replies";
import { processDueNotifications } from "../hub/notifications";
import {
  compatibilityFingerprint,
  createAgentSession,
  deleteAgentSession,
  deriveSessionCapability,
  deriveSessionId,
  getAgentSessionById,
  getAgentSessionByKey,
  resolveContinuationKey,
  sessionActiveExecutionIds,
  sessionHasTemporaryCredentials,
} from "../executions/sessions";
import {
  clearSupersededRunReactions,
  expireDueExecutions,
  expireRunDeadlines,
  failExecution,
  getExecution,
  isTerminalExecutionStatus,
  nextExecutionTimerAt,
  nextRunDeadlineAt,
  supersedeLiveExecutionsInTransaction,
  type SupersededExecution,
} from "../executions/lifecycle";

// Dispatcher (implementation plan §7): resolves the daemon for the next
// pending step, gates on active + hub.execute + connected + agent-RPC
// features + max_concurrent, mints a scoped GitHub token (lease-backed),
// persists the execution, and sends create_agent_request with
// idempotencyKey = executionId (daemon dedupes; design I6). The pending
// RPC row is persisted by rpc.sendRpc before the frame is sent.
//
// Outcome mapping: dispatchable-and-sending -> "dispatched"; daemon
// missing/revoked/without hub.execute/not connected/unsupported ->
// "offline" (wakeup retained; scheduler retries and the run's startup
// deadline eventually times it out); concurrency slot unavailable ->
// "queued"; permanent config/mint failure -> "failed" (run finalized).

export const DEFAULT_STEP_STARTUP_TIMEOUT_MS = 30 * 60_000;
export const CREATE_AGENT_TIMEOUT_MS = 30_000;

export interface ContinuationSessionClaim {
  sessionId: string | null;
  reused: boolean;
  agentId: string | null;
  needsCreate: boolean;
}

interface RunRow {
  id: string;
  project_id: string;
  config_version: number;
  trigger_name: string;
  status: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  inputs: string;
  prompt: string;
  context: string;
  deadline_at: number;
  debounce_until: number | null;
  created_at: number;
  updated_at: number;
}

interface StepRunRow {
  id: string;
  run_id: string;
  ordinal: number;
  step_id: string;
  execution_id: string;
  status: string;
}

interface DecisionRow {
  environment: string;
  daemon_slug: string;
}

function parseJsonRecord(text: string): Record<string, unknown> {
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

function loadRun(ctx: HubContext, runId: string): RunRow | undefined {
  return ctx.sql.one<RunRow>(
    "SELECT id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, " +
      "item_number, inputs, prompt, context, deadline_at, debounce_until, created_at, updated_at FROM trigger_runs WHERE id = ?",
    runId,
  );
}

function loadDecision(ctx: HubContext, runId: string): DecisionRow | undefined {
  return ctx.sql.one<DecisionRow>(
    "SELECT environment, daemon_slug FROM routing_decisions WHERE run_id = ?",
    runId,
  );
}

const PR_NUMBER_TEXT = /^[1-9][0-9]*$/u;

/**
 * Resolve a checkout-pr prNumber to a validated number. A string prNumber
 * (compile-validated to be exactly `${{ event.number }}`) is rendered from
 * webhook-derived vars and must come back as a positive safe integer; the
 * daemon must never receive 0/NaN/empty/a non-numeric value. Throws on any
 * other shape — the caller turns that into the permanent dispatch-failure
 * path before anything is sent.
 */
function resolvePrNumber(prNumber: number | string, vars: Record<string, unknown>): number {
  if (typeof prNumber === "number") {
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error("checkout-pr prNumber is not a positive safe integer");
    }
    return prNumber;
  }
  const rendered = renderTemplate(prNumber, vars);
  if (!PR_NUMBER_TEXT.test(rendered)) {
    throw new Error("checkout-pr prNumber did not render to a positive integer");
  }
  const parsed = Number(rendered);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("checkout-pr prNumber exceeds the safe integer range");
  }
  return parsed;
}

function renderWorktree(
  worktree: WorktreeTarget,
  vars: Record<string, unknown>,
): Record<string, unknown> {
  switch (worktree.mode) {
    case "branch-off":
      return {
        mode: "branch-off",
        newBranch: renderTemplate(worktree.newBranch, vars),
        ...(worktree.base !== undefined ? { base: renderTemplate(worktree.base, vars) } : {}),
      };
    case "checkout-branch":
      return { mode: "checkout-branch", branch: renderTemplate(worktree.branch, vars) };
    case "checkout-pr":
      return { mode: "checkout-pr", prNumber: resolvePrNumber(worktree.prNumber, vars) };
  }
}

export function isSocketConnected(ctx: HubContext, daemon: DaemonRecord): boolean {
  const socket = ctx.sockets.connected(daemon.id);
  if (socket === undefined) return false;
  if (daemon.generation !== 0 && socket.generation !== daemon.generation) return false;
  return true;
}

export function isDaemonDispatchable(ctx: HubContext, daemon: DaemonRecord): boolean {
  if (daemon.status !== "active") return false;
  if (!daemon.permissions.includes("hub.execute")) return false;
  if (!daemon.connected) return false;
  if (!isSocketConnected(ctx, daemon)) return false;
  return hasAgentRpcSupport(getDaemonFeatures(ctx, daemon.id));
}

function activeExecutionCount(ctx: HubContext, daemonId: string): number {
  const row = ctx.sql.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM executions WHERE daemon_id = ? AND status IN ('pending', 'spawning', 'running')",
    daemonId,
  );
  return row?.n ?? 0;
}

/** JSON audit of the partials a dispatch used: [{path, contentHash, version}]. Never content. */
export interface UsedPromptPartial {
  path: string;
  contentHash: string;
  version: number;
}

async function insertExecutionRow(
  ctx: HubContext,
  input: {
    executionId: string;
    runId: string;
    stepRunId: string;
    daemonId: string;
    intent: Record<string, unknown>;
    startupDeadlineAt: number;
    hardDeadlineAt: number;
    agentSessionId?: string | null;
    agentId?: string | null;
    workspaceId?: string | null;
    promptPartials?: string | null;
  },
): Promise<void> {
  const existing = getExecution(ctx, input.executionId);
  if (existing !== undefined) return;
  const completionToken = await deriveCompletionToken(
    ctx.secrets.completionSecret,
    input.executionId,
  );
  const completionHash = await hashCompletionToken(completionToken);
  const now = ctx.now();
  insertExecutionRowSync(ctx, input, completionHash, now);
}

function insertExecutionRowSync(
  ctx: HubContext,
  input: {
    executionId: string;
    runId: string;
    stepRunId: string;
    daemonId: string;
    intent: Record<string, unknown>;
    startupDeadlineAt: number;
    hardDeadlineAt: number;
    agentSessionId?: string | null;
    agentId?: string | null;
    workspaceId?: string | null;
    promptPartials?: string | null;
  },
  completionHash: string,
  now: number,
): void {
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, agent_session_id, " +
      "launch_intent, completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, summary, error, prompt_partials, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, 'spawning', ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?) " +
      "ON CONFLICT(id) DO NOTHING",
    input.executionId,
    input.runId,
    input.stepRunId,
    input.daemonId,
    input.agentId ?? null,
    input.workspaceId ?? null,
    input.agentSessionId ?? null,
    JSON.stringify(input.intent),
    completionHash,
    input.startupDeadlineAt,
    input.hardDeadlineAt,
    input.promptPartials ?? null,
    now,
    now,
  );
  ctx.sql.run(
    "UPDATE step_runs SET status = CASE WHEN status IN ('succeeded', 'failed', 'cancelled', 'skipped') THEN status ELSE 'spawning' END, updated_at = ? WHERE id = ?",
    now,
    input.stepRunId,
  );
}

async function failBeforeSend(
  ctx: HubContext,
  run: RunRow,
  stepRun: StepRunRow,
  daemonId: string,
  reason: string,
  promptPartials?: string | null,
): Promise<DispatchOutcome> {
  const executionId = stepRun.execution_id !== "" ? stepRun.execution_id : ctx.uuid();
  await insertExecutionRow(ctx, {
    executionId,
    runId: run.id,
    stepRunId: stepRun.id,
    daemonId,
    intent: { runId: run.id, stepRunId: stepRun.id, stepId: stepRun.step_id },
    startupDeadlineAt: run.deadline_at,
    hardDeadlineAt: run.deadline_at,
    promptPartials: promptPartials ?? null,
  });
  // failExecution finalizes the run as failed; the terminal 👍/👎 reaction
  // (👎 here, replacing 👀) is posted by lifecycle.finalizeExecution via
  // reactToRunOutcome, so dispatch failures react exactly like agent
  // failures — no separate reaction call on this path.
  await failExecution(ctx, executionId, reason);
  return "failed";
}

async function settleAdvanceEffects(
  ctx: HubContext,
  runId: string,
  outcome: AdvanceSkippedResult,
): Promise<void> {
  if (outcome.status !== "completed" && outcome.status !== "condition_failed") return;
  if (outcome.status === "completed" && outcome.clearReactionOnly) {
    await clearRunReaction(ctx, runId);
  }
  await processDueNotifications(ctx);
}

export async function tryDispatchRun(ctx: HubContext, runId: string): Promise<DispatchOutcome> {
  const run = loadRun(ctx, runId);
  if (run === undefined) return "failed";
  if (
    run.status === "succeeded" ||
    run.status === "failed" ||
    run.status === "timed_out" ||
    run.status === "rejected" ||
    run.status === "cancelled"
  ) {
    return "failed";
  }

  // Issue #32 central debounce gate: one check here covers every caller
  // (scheduler, reconnect/finished-run dispatchWaitingRuns, direct
  // tryDispatch). A run with no execution yet whose debounce_until is still
  // in the future must wait with zero side effects.
  if (run.debounce_until !== null && run.debounce_until > ctx.now()) {
    const anyExecution = ctx.sql.one<{ id: string }>(
      "SELECT id FROM executions WHERE run_id = ? LIMIT 1",
      runId,
    );
    if (anyExecution === undefined) return "debouncing";
  }

  const active = ctx.sql.one<{ id: string }>(
    "SELECT id FROM executions WHERE run_id = ? AND status IN ('pending', 'spawning', 'running') ORDER BY created_at ASC LIMIT 1",
    runId,
  );
  if (active !== undefined) return "queued";

  // Issue #23: evaluate `if` / skip steps BEFORE environment/daemon/online
  // checks so a skipped step never waits for an offline device and a first
  // step with `if` works. Terminal outcomes are committed in this
  // transaction (failure comment/👎 or completion comment/👍 is enqueued
  // atomically by advancePastSkippedSteps).
  const advance = ctx.sql.transaction<AdvanceSkippedResult>(() =>
    advancePastSkippedSteps(ctx, runId),
  );
  await settleAdvanceEffects(ctx, runId, advance);
  if (advance.status !== "pending") return "failed";
  const stepRun = ctx.sql.one<StepRunRow>(
    "SELECT id, run_id, ordinal, step_id, execution_id, status FROM step_runs WHERE id = ?",
    advance.stepRun.id,
  );
  if (stepRun === undefined) return "failed";

  const inputs = parseJsonRecord(run.inputs);
  const decision = loadDecision(ctx, runId);

  const revision = getRevision(ctx.sql, run.project_id, run.config_version);
  if (revision === undefined) {
    return failBeforeSend(ctx, run, stepRun, "", "config_revision_not_found");
  }
  const config = revision.config;
  const trigger = config.triggers.find((candidate) => candidate.name === run.trigger_name);
  if (trigger === undefined) {
    return failBeforeSend(ctx, run, stepRun, "", "trigger_not_found");
  }
  const step = trigger.steps.find((candidate) => candidate.id === stepRun.step_id);
  if (step === undefined) {
    return failBeforeSend(ctx, run, stepRun, "", "step_not_found");
  }

  let environmentName = resolveEnvironmentName(step.environment, inputs, decision);
  let environment = config.environments.find((candidate) => candidate.name === environmentName);
  if (environment === undefined && trigger.routing !== undefined) {
    environmentName = trigger.routing.default;
    environment = config.environments.find((candidate) => candidate.name === environmentName);
  }
  if (environment === undefined) {
    return failBeforeSend(ctx, run, stepRun, "", "environment_not_found");
  }

  const daemon = getDaemonBySlug(ctx, environment.daemon);
  if (daemon === undefined) return "offline";
  if (daemon.status !== "active") return "offline";
  if (!daemon.permissions.includes("hub.execute")) return "offline";
  if (!daemon.connected) return "offline";
  if (!isSocketConnected(ctx, daemon)) return "offline";
  if (!hasAgentRpcSupport(getDaemonFeatures(ctx, daemon.id))) return "offline";

  // F7: the concurrency count, the active-execution check, the executions
  // insert and the step claim happen in ONE sql.transaction below, before
  // any await that could interleave a competing dispatch. The only await
  // before that transaction is the stateless completion-hash precompute
  // (a pure function of executionId), so the loser of a race observes the
  // winner's inserted execution and returns "queued".
  const executionId = stepRun.execution_id !== "" ? stepRun.execution_id : ctx.uuid();

  const vars = buildTemplateVars(run, inputs, decision, environmentName, daemon.slug);
  // Step outputs are available to the step's own inline prompt text only;
  // title, env, worktree, continuation key and partials render without them.
  const promptVars = { ...vars, steps: loadRunStepStates(ctx, runId) };
  const title = step.title !== undefined ? renderTemplate(step.title, vars) : undefined;
  // Prompt blocks render exactly like upstream (engine.ts): text blocks
  // and partial content are template-rendered with the same vars and
  // joined with "\n\n". Deviation: partial content is read LIVE from the
  // hub library at dispatch (latest), not pinned to the config version —
  // an edit between two runs changes the second run's prompt without any
  // config save. A missing partial fails the run before anything is sent
  // (no content in logs; only the path is recorded).
  const renderedBlocks: string[] = [];
  const usedPartials: UsedPromptPartial[] = [];
  let missingPartialPath: string | null = null;
  try {
    for (const block of step.prompt as Array<CompiledPromptBlock | string>) {
      // Legacy pre-v9 compiled configs store prompt blocks as plain strings.
      if (typeof block === "string") {
        renderedBlocks.push(renderTemplate(block, promptVars));
        continue;
      }
      if (block.kind === "text") {
        renderedBlocks.push(renderTemplate(block.value, promptVars));
        continue;
      }
      let partial: ReturnType<typeof getPromptPartial>;
      try {
        partial = getPromptPartial(ctx.sql, block.path);
      } catch {
        partial = undefined;
      }
      if (partial === undefined) {
        missingPartialPath = block.path;
        break;
      }
      usedPartials.push({
        path: partial.path,
        contentHash: partial.contentHash,
        version: partial.version,
      });
      renderedBlocks.push(renderTemplate(partial.content, vars));
    }
  } catch (renderError) {
    // Issue #23: a prompt referencing a step output that is unavailable
    // (for example a skipped conditional step) fails the run before send.
    ctx.log("warn", "dispatcher.prompt_output_unavailable", {
      runId: run.id,
      stepId: step.id,
      error: renderError instanceof Error ? renderError.message : "render failed",
    });
    return failBeforeSend(
      ctx,
      run,
      stepRun,
      daemon.id,
      "step_output_unavailable",
      usedPartials.length > 0 ? JSON.stringify(usedPartials) : null,
    );
  }
  if (missingPartialPath !== null) {
    ctx.log("warn", "dispatcher.prompt_partial_missing", {
      runId: run.id,
      stepId: step.id,
      partialPath: missingPartialPath,
    });
    return failBeforeSend(
      ctx,
      run,
      stepRun,
      daemon.id,
      "prompt_partial_missing",
      usedPartials.length > 0 ? JSON.stringify(usedPartials) : null,
    );
  }
  const prompt = renderedBlocks.join("\n\n");
  const promptPartialsJson = usedPartials.length > 0 ? JSON.stringify(usedPartials) : null;
  const authoredEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(step.env ?? {})) {
    authoredEnv[key] = renderTemplate(value, vars);
  }
  let worktree: Record<string, unknown> | undefined;
  try {
    worktree =
      environment.worktree !== undefined ? renderWorktree(environment.worktree, vars) : undefined;
  } catch (error) {
    // Security gate: a templated checkout-pr prNumber that does not render
    // to a positive safe integer must never reach the daemon. Fail the run
    // permanently (same path as a missing environment) before any send,
    // without logging the raw rendered value.
    ctx.log("warn", "dispatcher.worktree_render_failed", {
      runId: run.id,
      stepId: step.id,
      error: error instanceof Error ? error.message : "worktree render failed",
    });
    return failBeforeSend(ctx, run, stepRun, daemon.id, "invalid_worktree_pr_number");
  }
  const publicBase = ctx.publicUrl.endsWith("/") ? ctx.publicUrl.slice(0, -1) : ctx.publicUrl;
  const rerunFailedCi = step.rerunFailedCi === true;
  const toolPolicy = {
    preapproved: [
      { kind: "mcp", server: "hub", tool: "reply" },
      { kind: "mcp", server: "hub", tool: "finish_execution" },
      ...(rerunFailedCi ? [{ kind: "mcp", server: "hub", tool: "rerun_failed_ci" }] : []),
    ],
  };

  const continuation = resolveContinuationKey(
    step.continuation,
    {
      id: run.id,
      repo: run.repo_full_name,
      itemNumber: run.item_number,
      scheduleTriggerName: trigger.on === "schedule.tick" ? trigger.name : null,
    },
    vars,
  );
  const continuationKey = continuation.key;
  // Deliberately NOT in the fingerprint: the rendered prompt (and hence
  // partial content/versions) — live partial edits must not reset
  // continuation conversations.
  const continuationCompatibility =
    continuationKey === null
      ? null
      : await compatibilityFingerprint({
          daemonId: daemon.id,
          cwd: environment.cwd,
          worktree: worktree ?? null,
          agent: step.agent,
          env: authoredEnv,
          background: step.background === true,
          github: step.github ?? null,
          ...(rerunFailedCi ? { rerunFailedCi: true } : {}),
          ...(step.output !== undefined ? { outputSchema: step.output.schema } : {}),
        });
  const newSessionId =
    continuationKey === null
      ? null
      : await deriveSessionId(run.project_id, continuationKey, executionId);
  const newSessionCapabilityHash =
    newSessionId === null ? null : (await deriveSessionCapability(ctx, newSessionId)).hash;

  const now = ctx.now();
  // Issue #29: a step gets its FULL maxRuntimeMs from dispatch — the
  // hard deadline is only the first check (extended while the agent is
  // active); the run deadline is raised to at least this below.
  const hardDeadlineAt = now + step.maxRuntimeMs;
  const startupDeadlineAt = Math.min(
    now + (step.startupTimeoutMs ?? DEFAULT_STEP_STARTUP_TIMEOUT_MS),
    hardDeadlineAt,
  );

  const intent: Record<string, unknown> = {
    runId: run.id,
    stepRunId: stepRun.id,
    stepId: step.id,
    triggerName: trigger.name,
    configVersion: run.config_version,
    projectId: run.project_id,
    daemonId: daemon.id,
    daemonSlug: daemon.slug,
    environmentName,
    cwd: environment.cwd,
    agent: step.agent,
    ...(title !== undefined ? { title } : {}),
    prompt,
    env: authoredEnv,
    ...(worktree !== undefined ? { worktree } : {}),
    mcpServers: {
      hub: {
        type: "http",
        url: `${publicBase}/agent-executions/${encodeURIComponent(executionId)}/mcp`,
      },
    },
    toolPolicy,
    // Upstream step `background` (default false): only hide the agent in
    // the Paseo UI when the authored step opts in.
    background: step.background === true,
    // Step `auto_archive` (default false): archive the workspace after the
    // execution is terminal (src/executions/archive.ts). Deliberately not in
    // the continuation fingerprint — an archived session workspace is
    // restored on the next turn (workspace.recovery.*).
    autoArchive: step.autoArchive === true,
    ...(rerunFailedCi ? { rerunFailedCi: true } : {}),
    // Issue #23: freeze the normalized output schema in the launch intent;
    // finish_execution always validates against this frozen schema.
    ...(step.output !== undefined ? { outputSchema: step.output.schema } : {}),
    ...(continuationKey !== null ? { continuationKey } : {}),
    // Frozen github intent (issue #26): the credential endpoint reads the
    // permissions from here — never from the request or a newer config.
    // `refreshableCredentials` marks that the agent can re-mint on demand
    // via that endpoint, so a finished session may be reused (its initial
    // GH_TOKEN expiring is expected) instead of being reset. The intent
    // is stored for steered/continued executions too, so the endpoint can
    // find it for the newest live execution of a session.
    ...(step.github !== undefined
      ? {
          temporaryCredentials: true,
          refreshableCredentials: true,
          github: { permissions: { ...step.github.permissions } },
        }
      : {}),
    idleTimeoutMs: step.idleTimeoutMs,
    startupTimeoutMs: step.startupTimeoutMs ?? DEFAULT_STEP_STARTUP_TIMEOUT_MS,
    maxRuntimeMs: step.maxRuntimeMs,
    repo: run.repo_full_name,
    installationId: run.installation_id,
    itemNumber: run.item_number,
    _agentStarted: false,
    _initialIdleSeen: false,
  };

  const completionHash = await hashCompletionToken(
    await deriveCompletionToken(ctx.secrets.completionSecret, executionId),
  );

  let sessionClaim: ContinuationSessionClaim = {
    sessionId: null,
    reused: false,
    agentId: null,
    needsCreate: true,
  };
  let supersededExecutions: SupersededExecution[] = [];

  // F7: atomic claim — re-validate daemon state, count live executions,
  // check for an active execution on this run, claim the step, and insert
  // the execution row, all in one synchronous transaction.
  const claim = ctx.sql.transaction(
    (): "proceed" | "queued" | "offline" | "failed" | "continuation_mismatch" => {
      // Issue #32: re-check the run status inside the claim transaction. A
      // supersede that happened while async dispatch work was in progress
      // must never create an execution row.
      const runNow = ctx.sql.one<{ status: string }>(
        "SELECT status FROM trigger_runs WHERE id = ?",
        run.id,
      );
      if (
        runNow === undefined ||
        (runNow.status !== "accepted" && runNow.status !== "queued" && runNow.status !== "running")
      ) {
        return "failed";
      }

      const freshRow = getDaemonRow(ctx, daemon.id);
      if (freshRow === undefined) return "offline";
      const fresh = rowToDaemon(freshRow);
      if (fresh.status !== "active") return "offline";
      if (!fresh.permissions.includes("hub.execute")) return "offline";
      if (!fresh.connected) return "offline";
      if (!isSocketConnected(ctx, fresh)) return "offline";
      if (!hasAgentRpcSupport(getDaemonFeatures(ctx, fresh.id))) return "offline";

      const activeForRun = ctx.sql.one<{ id: string }>(
        "SELECT id FROM executions WHERE run_id = ? AND status IN ('pending', 'spawning', 'running') ORDER BY created_at ASC LIMIT 1",
        run.id,
      );
      if (activeForRun !== undefined) return "queued";

      const stepNow = ctx.sql.one<{ status: string; execution_id: string }>(
        "SELECT status, execution_id FROM step_runs WHERE id = ?",
        stepRun.id,
      );
      // Lost the race for this step, or it was claimed by another execution.
      if (stepNow === undefined || stepNow.status !== "pending") return "queued";
      if (stepNow.execution_id !== "" && stepNow.execution_id !== executionId) return "queued";

      const existing = getExecution(ctx, executionId);
      if (existing !== undefined) {
        if (isTerminalExecutionStatus(existing.status)) return "failed";
        return "queued";
      }

      let sessionId: string | null = null;
      let reused = false;
      let sessionAgentId: string | null = null;
      let sessionWorkspaceId: string | null = null;
      let supersedeIds: string[] = [];
      if (continuationKey !== null) {
        const currentSession = getAgentSessionByKey(ctx, run.project_id, continuationKey);
        let createNew = true;
        if (currentSession !== undefined) {
          const activeIds = sessionActiveExecutionIds(ctx, currentSession.id);
          const daemonChanged = currentSession.daemonId !== fresh.id;
          const settingsChanged = currentSession.compatibility !== continuationCompatibility;
          if (settingsChanged || daemonChanged) {
            if (activeIds.length > 0) {
              // An agent is still running under the old settings: never
              // steer it with different settings (or reuse its token lease).
              return "continuation_mismatch";
            }
            // No live execution owns the old agent, so a config/daemon
            // change must not permanently break this continuation key.
            // Delete the old session exactly like the finished
            // temporary-credentials case below (leases are per-execution
            // and already released with the terminal executions; the old
            // daemon agent is simply abandoned, never archived/reused)
            // and fall through to create a fresh session/agent below.
            deleteAgentSession(ctx, currentSession.id);
            ctx.log("info", "dispatcher.continuation_reset", {
              runId: run.id,
              reason: daemonChanged ? "daemon_changed" : "settings_changed",
            });
          } else if (activeIds.length > 0) {
            createNew = false;
            reused = true;
            // Steering a live continuation: only the newest message owns
            // the agent. Older live executions are cancelled atomically
            // below. If the agent is still
            // being created (agentId null), the create_agent response
            // handler supersedes older waiters after the agent exists.
            if (currentSession.agentId !== null) supersedeIds = activeIds;
          } else if (currentSession.agentId === null) {
            // A previous creation failed or was abandoned before an agent
            // was attached; start a fresh session.
            deleteAgentSession(ctx, currentSession.id);
          } else if (sessionHasTemporaryCredentials(ctx, currentSession.id)) {
            // Short-lived credentials (GitHub token) belong to the old
            // agent's creation environment and cannot be replaced.
            deleteAgentSession(ctx, currentSession.id);
          } else {
            createNew = false;
            reused = true;
          }
          if (reused) {
            sessionId = currentSession.id;
            sessionAgentId = currentSession.agentId;
            sessionWorkspaceId = currentSession.workspaceId;
          }
        }
        if (createNew) {
          sessionId = newSessionId;
          if (
            sessionId === null ||
            continuationCompatibility === null ||
            newSessionCapabilityHash === null
          ) {
            return "failed";
          }
          createAgentSession(ctx, {
            id: sessionId,
            projectId: run.project_id,
            continuationKey,
            daemonId: fresh.id,
            compatibility: continuationCompatibility,
            capabilityTokenHash: newSessionCapabilityHash,
          });
        }
      }

      // Steering an active continuation reuses the existing agent, so it
      // does not consume another concurrency slot.
      if (!reused && activeExecutionCount(ctx, fresh.id) >= fresh.maxConcurrent) {
        return "queued";
      }

      if (reused && supersedeIds.length > 0) {
        // Issue #29: a steered execution keeps its own full
        // maxRuntimeMs — it no longer inherits the older executions'
        // earliest deadline (earliestActiveSessionDeadline removed).
        supersededExecutions = supersedeLiveExecutionsInTransaction(ctx, supersedeIds);
      }

      if (stepNow.execution_id === "") {
        ctx.sql.run(
          "UPDATE step_runs SET execution_id = ? WHERE id = ? AND execution_id = ''",
          executionId,
          stepRun.id,
        );
      }
      insertExecutionRowSync(
        ctx,
        {
          executionId,
          runId: run.id,
          stepRunId: stepRun.id,
          daemonId: fresh.id,
          intent,
          startupDeadlineAt,
          hardDeadlineAt,
          agentSessionId: sessionId,
          agentId: reused ? sessionAgentId : null,
          workspaceId: reused ? sessionWorkspaceId : null,
          promptPartials: promptPartialsJson,
        },
        completionHash,
        ctx.now(),
      );
      // Issue #29: raise the run deadline to at least this step's hard
      // deadline, atomically with the claim. Runs still waiting for an
      // offline device (not yet dispatched) are untouched and keep
      // expiring at their original run.deadline_at.
      ctx.sql.run(
        "UPDATE trigger_runs SET deadline_at = MAX(deadline_at, ?), updated_at = ? WHERE id = ? " +
          "AND status IN ('accepted', 'queued', 'running')",
        hardDeadlineAt,
        ctx.now(),
        run.id,
      );
      sessionClaim = {
        sessionId,
        reused,
        agentId: reused ? sessionAgentId : null,
        needsCreate: !reused,
      };
      return "proceed";
    },
  );
  if (claim === "offline") return "offline";
  if (claim === "queued") return "queued";
  if (claim === "failed") return "failed";
  if (claim === "continuation_mismatch") {
    return await failBeforeSend(ctx, run, stepRun, daemon.id, "continuation_settings_mismatch");
  }

  if (supersededExecutions.length > 0) {
    await clearSupersededRunReactions(ctx, supersededExecutions);
    for (const item of supersededExecutions) {
      if (item.runTransitioned) {
        ctx.log("info", "dispatcher.continuation_superseded", {
          runId: run.id,
          supersededRunId: item.runId,
          supersededExecutionId: item.executionId,
        });
      }
    }
  }

  // Mint the scoped GitHub token and record its lease BEFORE the token can
  // enter an agent environment (design I10). A continuation that reuses an
  // active agent keeps the token/lease of the execution that created it.
  if (sessionClaim.needsCreate && step.github !== undefined) {
    // Shared mapping with the on-demand credential endpoint (admin/write ->
    // write, read -> read).
    const permissions = toInstallationPermissions(step.github.permissions);
    // Issue #26: the agent git identity needs the App bot identity; if it
    // cannot be fetched, fail exactly like a failed token mint below.
    try {
      await ctx.github.getBotIdentity(run.installation_id);
    } catch {
      ctx.log("warn", "dispatcher.bot_identity_failed", {
        runId: run.id,
        executionId,
        outcome: "bot_identity_failed",
      });
      await failExecution(ctx, executionId, "github_token_mint_failed");
      return "failed";
    }
    let minted: { token: string; expiresAt: number };
    try {
      minted = await ctx.github.mintScopedToken(
        run.installation_id,
        [run.repo_full_name],
        permissions,
      );
    } catch (error) {
      ctx.log("warn", "dispatcher.mint_failed", {
        runId: run.id,
        executionId,
        error: error instanceof Error ? error.message : String(error),
      });
      await failExecution(ctx, executionId, "github_token_mint_failed");
      return "failed";
    }
    // F8/R4: minting awaited — another request may have finished the
    // execution, timed the run out, or taken the daemon offline
    // meanwhile. Re-check synchronously that the execution is still
    // non-terminal, its run is still accepted/queued/running, and the
    // daemon still active+connected; if not, revoke the just-minted
    // token (best effort) and abort WITHOUT creating a lease or sending.
    const stillDispatchable = ctx.sql.transaction(
      (): { ok: true } | { ok: false; failed: boolean } => {
        const current = getExecution(ctx, executionId);
        if (current === undefined || isTerminalExecutionStatus(current.status)) {
          return { ok: false, failed: true };
        }
        const runNow = ctx.sql.one<{ status: string }>(
          "SELECT status FROM trigger_runs WHERE id = ?",
          run.id,
        );
        if (
          runNow === undefined ||
          (runNow.status !== "accepted" &&
            runNow.status !== "queued" &&
            runNow.status !== "running")
        ) {
          // Run reached a terminal status during the mint await (e.g.
          // timed out): permanent, like a terminal execution.
          return { ok: false, failed: true };
        }
        const freshRow = getDaemonRow(ctx, daemon.id);
        if (freshRow === undefined) return { ok: false, failed: false };
        const fresh = rowToDaemon(freshRow);
        if (
          fresh.status !== "active" ||
          !fresh.connected ||
          !fresh.permissions.includes("hub.execute") ||
          !isSocketConnected(ctx, fresh)
        ) {
          return { ok: false, failed: false };
        }
        return { ok: true };
      },
    );
    if (!stillDispatchable.ok) {
      try {
        await ctx.github.revokeToken(minted.token);
      } catch (error) {
        ctx.log("warn", "dispatcher.mint_revoke_failed", {
          runId: run.id,
          executionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (!stillDispatchable.failed) {
        // Roll back the un-sent claim (no lease was created and nothing
        // was sent): deleting the execution row and re-pending the step
        // lets a later retry re-claim, re-mint, and lease cleanly instead
        // of resending create_agent without a GitHub token.
        ctx.sql.transaction(() => {
          ctx.sql.run(
            "DELETE FROM executions WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')",
            executionId,
          );
          ctx.sql.run(
            "UPDATE step_runs SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'spawning'",
            ctx.now(),
            stepRun.id,
          );
        });
      }
      return stillDispatchable.failed ? "failed" : "offline";
    }
    try {
      await createLease(ctx, executionId, run.installation_id, minted.token, minted.expiresAt);
    } catch (error) {
      ctx.log("warn", "dispatcher.lease_failed", {
        runId: run.id,
        executionId,
        error: error instanceof Error ? error.message : String(error),
      });
      await failExecution(ctx, executionId, "github_token_lease_failed");
      return "failed";
    }
  }

  if (sessionClaim.needsCreate) {
    const requestId = await sendCreateAgentRequest(ctx, executionId);
    if (requestId === null) {
      // R4: sendCreateAgentRequest re-validates after its awaits and aborts
      // (revoking the lease token) when the execution went terminal or the
      // run left accepted/queued/running meanwhile — that is a permanent
      // "failed", not a transient "offline" the scheduler should retry.
      const current = getExecution(ctx, executionId);
      const runNow = ctx.sql.one<{ status: string }>(
        "SELECT status FROM trigger_runs WHERE id = ?",
        run.id,
      );
      if (
        current === undefined ||
        isTerminalExecutionStatus(current.status) ||
        runNow === undefined ||
        (runNow.status !== "accepted" && runNow.status !== "queued" && runNow.status !== "running")
      ) {
        return "failed";
      }
      return "offline";
    }
  } else if (sessionClaim.agentId !== null) {
    // Reusing the session's existing agent: skip create_agent and go
    // straight through watch/subscription to send the steered prompt.
    await continueWatch(ctx, executionId);
  }

  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE trigger_runs SET status = 'running', updated_at = ? WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'timed_out', 'rejected', 'cancelled')",
      ctx.now(),
      run.id,
    );
    ctx.sql.run("DELETE FROM wakeups WHERE run_id = ?", run.id);
  });
  return "dispatched";
}

/** Alias matching the Dispatcher method name. */
export const tryDispatch = tryDispatchRun;

interface SpawningRow {
  id: string;
  agent_id: string | null;
  startup_deadline_at: number | null;
}

async function resendSpawningExecutions(ctx: HubContext, daemonId: string): Promise<void> {
  const now = ctx.now();
  const rows = ctx.sql.all<SpawningRow>(
    "SELECT id, agent_id, startup_deadline_at FROM executions WHERE daemon_id = ? AND status = 'spawning' ORDER BY created_at ASC, id ASC",
    daemonId,
  );
  for (const row of rows) {
    if (row.startup_deadline_at !== null && row.startup_deadline_at <= now) continue;
    const execution = getExecution(ctx, row.id);
    if (execution === undefined || execution.status !== "spawning") continue;
    if (execution.agentId === null) {
      if (execution.agentSessionId !== null) {
        const session = getAgentSessionById(ctx, execution.agentSessionId);
        if (session?.agentId !== undefined && session?.agentId !== null) {
          ctx.sql.run(
            "UPDATE executions SET agent_id = ?, workspace_id = COALESCE(workspace_id, ?), updated_at = ? WHERE id = ?",
            session.agentId,
            session.workspaceId,
            ctx.now(),
            row.id,
          );
          await continueWatch(ctx, row.id);
          continue;
        }
        const pendingCreate = ctx.sql.one<{ request_id: string }>(
          "SELECT p.request_id FROM pending_rpcs p JOIN executions e ON e.id = p.execution_id " +
            "WHERE e.agent_session_id = ? AND p.kind = 'create_agent' AND p.status = 'sent' LIMIT 1",
          execution.agentSessionId,
        );
        if (pendingCreate !== undefined) continue;
      }
      const sentCreate = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent' AND status = 'sent' LIMIT 1",
        row.id,
      );
      if (sentCreate === undefined) {
        await sendCreateAgentRequest(ctx, row.id);
      }
    } else {
      // F4: an agent exists but the prompt was not acked. Route through
      // the watch state machine — it completes any missing subscription
      // RPCs first, then sends (or resends) the prompt.
      await continueWatch(ctx, row.id);
    }
  }
}

export async function dispatchWaitingRuns(
  ctx: HubContext,
  daemonId: string,
  generation?: number,
): Promise<void> {
  const daemonRow = getDaemonRow(ctx, daemonId);
  if (daemonRow === undefined) return;
  if (generation !== undefined && generation !== daemonRow.generation) return;
  const daemon = rowToDaemon(daemonRow);
  if (!isDaemonDispatchable(ctx, daemon)) return;

  // F4: on every reconnect (server_info accepted), re-subscribe for all
  // live executions on this daemon before considering new dispatches.
  await resubscribeLiveExecutions(ctx, daemonId);

  await resendSpawningExecutions(ctx, daemonId);

  const waiting = ctx.sql.all<{ run_id: string }>(
    "SELECT w.run_id AS run_id FROM wakeups w JOIN trigger_runs r ON r.id = w.run_id " +
      "WHERE w.waiting_for_daemon_id = ? ORDER BY r.created_at ASC, w.available_at ASC, w.run_id ASC",
    daemonId,
  );
  for (const row of waiting) {
    const outcome = await tryDispatchRun(ctx, row.run_id);
    // "debouncing" (issue #32) is not a device block: continue to the next
    // waiting run so a debounce wait never stalls the device queue.
    if (outcome === "queued" || outcome === "offline") break;
  }

  // Issue #25: owed agent cancels wait for this daemon to reconnect. Run
  // after queued work above so a newer message in the same conversation has
  // created its execution and the cancel skips permanently; go out before
  // any auto-archive that depends on them.
  await runAgentCancels(ctx, daemonId);

  // Workspace auto-archive: owed archives that were lost on the previous
  // connection or waited for this daemon to come back (idempotent).
  runWorkspaceArchives(ctx, daemonId);
}

interface DueRpcRow {
  request_id: string;
  daemon_id: string;
  kind: string;
  execution_id: string | null;
  payload: string;
}

function storedKeyEndsWithoutToolPolicy(payloadText: string): boolean {
  try {
    const parsed: unknown = JSON.parse(payloadText);
    if (typeof parsed === "object" && parsed !== null) {
      const value = (parsed as Record<string, unknown>)["idempotencyKey"];
      return typeof value === "string" && value.endsWith(":without-tool-policy");
    }
  } catch {
    // fall through
  }
  return false;
}

async function runTimersImpl(ctx: HubContext): Promise<void> {
  const now = ctx.now();

  // RPC timeouts: mark timed_out; resend create_agent / prompt sends while
  // the startup deadline allows (same idempotencyKey / messageId).
  const due = ctx.sql.all<DueRpcRow>(
    "SELECT request_id, daemon_id, kind, execution_id, payload FROM pending_rpcs WHERE status = 'sent' AND deadline_at <= ? ORDER BY deadline_at ASC, request_id ASC",
    now,
  );
  for (const row of due) {
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'timed_out' WHERE request_id = ? AND status = 'sent'",
      row.request_id,
    );
    if (row.execution_id === null) continue;
    const execution = getExecution(ctx, row.execution_id);
    if (execution === undefined || isTerminalExecutionStatus(execution.status)) continue;
    const daemonRow = getDaemonRow(ctx, execution.daemonId);
    if (daemonRow === undefined) continue;
    if (!isDaemonDispatchable(ctx, rowToDaemon(daemonRow))) continue;
    if (
      row.kind === "fetch_agents" ||
      row.kind === "timeline_subscription" ||
      row.kind === "fetch_agent"
    ) {
      // F4 watch timeouts: a fetch_agent snapshot read that times out
      // before the prompt is best-effort (proceed to the prompt);
      // otherwise resume the watch sequence from persisted state.
      if (
        row.kind === "fetch_agent" &&
        execution.status === "spawning" &&
        execution.launchIntent._promptSent !== true
      ) {
        await completeWatchFetch(ctx, execution.id);
      } else {
        await continueWatch(ctx, execution.id);
      }
      continue;
    }
    if (row.kind === "workspace_recovery_inspect" || row.kind === "workspace_recovery_restore") {
      if (execution.status === "spawning") {
        await continueWatch(ctx, execution.id);
      }
      continue;
    }
    // An unacked prompt is resent even when the execution already counts as
    // running (see promptDecision); creation only happens while spawning.
    if (execution.status !== "spawning" && row.kind !== "send_agent_message") continue;
    if (execution.startupDeadlineAt !== null && execution.startupDeadlineAt <= now) continue;
    if (row.kind === "create_agent" && execution.agentId === null) {
      await sendCreateAgentRequest(ctx, execution.id, {
        withoutToolPolicy: storedKeyEndsWithoutToolPolicy(row.payload),
      });
    } else if (row.kind === "send_agent_message" && execution.agentId !== null) {
      await continueWatch(ctx, execution.id);
    }
  }

  // Execution deadlines (startup / idle / hard).
  await expireDueExecutions(ctx);

  // F3 run-deadline sweep: accepted/queued/running runs past deadline_at
  // become timed_out (live executions failed, wakeup deleted, one comment).
  await expireRunDeadlines(ctx);

  // F3 backstop: due wakeups for running runs (next-step dispatches that
  // could not proceed when the previous step finished). The scheduler
  // owns accepted/queued wakeups; this covers runs parked in 'running'.
  const dueWakeups = ctx.sql.all<{ run_id: string }>(
    "SELECT run_id FROM wakeups WHERE available_at <= ? ORDER BY available_at ASC, run_id ASC",
    now,
  );
  for (const wakeup of dueWakeups) {
    const runNow = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = ?",
      wakeup.run_id,
    );
    if (runNow === undefined || runNow.status !== "running") continue;
    let outcome: string;
    try {
      outcome = await tryDispatchRun(ctx, wakeup.run_id);
    } catch (error) {
      ctx.log("warn", "dispatcher.wakeup_retry_failed", {
        runId: wakeup.run_id,
        error: error instanceof Error ? error.message : String(error),
      });
      outcome = "queued";
    }
    if (outcome !== "dispatched" && outcome !== "debouncing") {
      ctx.sql.run(
        "UPDATE wakeups SET available_at = ? WHERE run_id = ?",
        ctx.now() + 60_000,
        wakeup.run_id,
      );
      if (outcome === "offline" || outcome === "queued") {
        // Park a between-steps run for the scheduler's retry path (the
        // scheduler only processes accepted/queued wakeups). A run whose
        // step is already executing stays running.
        ctx.sql.run(
          "UPDATE trigger_runs SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'running' " +
            "AND NOT EXISTS (SELECT 1 FROM executions WHERE executions.run_id = trigger_runs.id " +
            "AND executions.status IN ('pending', 'spawning', 'running'))",
          ctx.now(),
          wakeup.run_id,
        );
      }
    }
  }

  // Backstop: spawning executions whose RPC was lost (disconnect) while the
  // daemon is dispatchable again.
  const spawningDaemons = ctx.sql.all<{ daemon_id: string }>(
    "SELECT DISTINCT daemon_id FROM executions WHERE status = 'spawning'",
  );
  for (const entry of spawningDaemons) {
    const daemonRow = getDaemonRow(ctx, entry.daemon_id);
    if (daemonRow === undefined) continue;
    if (!isDaemonDispatchable(ctx, rowToDaemon(daemonRow))) continue;
    await resendSpawningExecutions(ctx, entry.daemon_id);
  }

  // Token lease revocation retries.
  await runLeaseRevocations(ctx);

  // Issue #25: owed agent cancels (due retries, reconnect recovery of a
  // stopped create_agent answer, or the 30-minute stop bound), then the
  // auto-archive sweep so a cancel that just finished unblocks its archive.
  await runAgentCancels(ctx);

  // Workspace auto-archive: due archives (agent idle grace elapsed, run
  // just ended by a deadline) and retries of timed-out/lost requests.
  runWorkspaceArchives(ctx);
}

function nextTimerAtImpl(ctx: HubContext): number | null {
  const candidates: number[] = [];
  const rpc = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(deadline_at) AS earliest FROM pending_rpcs WHERE status = 'sent'",
  );
  if (rpc?.earliest !== null && rpc?.earliest !== undefined) candidates.push(rpc.earliest);
  const execution = nextExecutionTimerAt(ctx);
  if (execution !== null) candidates.push(execution);
  const runDeadline = nextRunDeadlineAt(ctx);
  if (runDeadline !== null) candidates.push(runDeadline);
  const wakeup = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(CASE WHEN tr.debounce_until IS NOT NULL " +
      "AND tr.status IN ('accepted', 'queued') " +
      "AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.run_id = tr.id) " +
      "AND tr.debounce_until > w.available_at THEN tr.debounce_until ELSE w.available_at END) AS earliest " +
      "FROM wakeups w LEFT JOIN trigger_runs tr ON tr.id = w.run_id",
  );
  if (wakeup?.earliest !== null && wakeup?.earliest !== undefined) {
    candidates.push(wakeup.earliest);
  }
  const lease = nextLeaseTimerAt(ctx);
  if (lease !== null) candidates.push(lease);
  const archive = nextArchiveTimerAt(ctx);
  if (archive !== null) candidates.push(archive);
  const cancel = nextCancelTimerAt(ctx);
  if (cancel !== null) candidates.push(cancel);
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

export function createDispatcher(): Dispatcher {
  return {
    tryDispatch(ctx, runId) {
      return tryDispatchRun(ctx, runId);
    },
    onConnected(ctx, daemonId, generation) {
      return dispatchWaitingRuns(ctx, daemonId, generation);
    },
    onMessage(ctx, daemonId, generation, raw) {
      return handleFrame(ctx, daemonId, generation, raw);
    },
    onDisconnected(ctx, daemonId, generation) {
      closeSession(ctx, daemonId, generation);
      return Promise.resolve();
    },
    runTimers(ctx) {
      return runTimersImpl(ctx);
    },
    nextTimerAt(ctx) {
      return nextTimerAtImpl(ctx);
    },
  };
}

export default createDispatcher;
