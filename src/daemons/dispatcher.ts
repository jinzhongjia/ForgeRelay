import type { HubContext } from "../hub/context";
import type { Dispatcher, DispatchOutcome } from "./types";
import { getRevision } from "../config/store";
import { renderTemplate } from "../config/template";
import type { WorktreeTarget } from "../config/schema";
import { getDaemonBySlug, getDaemonRow, rowToDaemon, type DaemonRecord } from "./enrollment";
import {
  closeSession,
  getDaemonFeatures,
  handleFrame,
  hasAgentRpcSupport,
} from "./session";
import { sendAgentPrompt, sendCreateAgentRequest } from "./rpc";
import { createLease, nextLeaseTimerAt, runLeaseRevocations } from "../executions/leases";
import { deriveCompletionToken, hashCompletionToken } from "../executions/completion";
import {
  expireDueExecutions,
  failExecution,
  getExecution,
  isTerminalExecutionStatus,
  nextExecutionTimerAt,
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
      "item_number, inputs, prompt, context, deadline_at, created_at, updated_at FROM trigger_runs WHERE id = ?",
    runId,
  );
}

function loadDecision(ctx: HubContext, runId: string): DecisionRow | undefined {
  return ctx.sql.one<DecisionRow>(
    "SELECT environment, daemon_slug FROM routing_decisions WHERE run_id = ?",
    runId,
  );
}

const ROUTING_REF = /^\$\{\{\s*routing\.environment\s*\}\}$/u;
const INPUT_REF = /^\$\{\{\s*inputs\.([a-z][a-z0-9_-]*)\s*\}\}$/u;

function resolveEnvironmentName(
  stepEnvironment: string,
  inputs: Record<string, unknown>,
  decision: DecisionRow | undefined,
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

function buildTemplateVars(
  ctx: HubContext,
  run: RunRow,
  inputs: Record<string, unknown>,
  decision: DecisionRow | undefined,
  environmentName: string,
  daemonSlug: string,
): Record<string, unknown> {
  void ctx;
  const context = parseJsonRecord(run.context);
  const contextText =
    typeof context["contextText"] === "string"
      ? context["contextText"]
      : typeof context["body"] === "string"
        ? context["body"]
        : "";
  const vars: Record<string, unknown> = {
    "paseo.prompt": run.prompt,
    "paseo.context": contextText,
    "event.repo": typeof context["repo"] === "string" ? context["repo"] : run.repo_full_name,
    "event.number":
      context["number"] !== undefined && context["number"] !== null
        ? context["number"]
        : run.item_number ?? "",
    "event.title": typeof context["title"] === "string" ? context["title"] : "",
    "event.url": typeof context["url"] === "string" ? context["url"] : "",
    "event.actor": typeof context["actor"] === "string" ? context["actor"] : "",
    "event.head_sha":
      typeof context["headSha"] === "string"
        ? context["headSha"]
        : typeof context["head_sha"] === "string"
          ? context["head_sha"]
          : "",
    "routing.environment": environmentName,
    "routing.daemon": decision?.daemon_slug ?? daemonSlug,
  };
  for (const [key, value] of Object.entries(inputs)) {
    vars[`inputs.${key}`] = value;
  }
  return vars;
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
      return { mode: "checkout-pr", prNumber: worktree.prNumber };
  }
}

export function isSocketConnected(
  ctx: HubContext,
  daemon: DaemonRecord,
): boolean {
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
  },
  completionHash: string,
  now: number,
): void {
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, " +
      "completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, summary, error, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, 'spawning', NULL, NULL, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?) " +
      "ON CONFLICT(id) DO NOTHING",
    input.executionId,
    input.runId,
    input.stepRunId,
    input.daemonId,
    JSON.stringify(input.intent),
    completionHash,
    input.startupDeadlineAt,
    input.hardDeadlineAt,
    now,
    now,
  );
  ctx.sql.run(
    "UPDATE step_runs SET status = CASE WHEN status IN ('succeeded', 'failed') THEN status ELSE 'spawning' END, updated_at = ? WHERE id = ?",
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
): Promise<DispatchOutcome> {
  const executionId =
    stepRun.execution_id !== "" ? stepRun.execution_id : ctx.uuid();
  await insertExecutionRow(ctx, {
    executionId,
    runId: run.id,
    stepRunId: stepRun.id,
    daemonId,
    intent: { runId: run.id, stepRunId: stepRun.id, stepId: stepRun.step_id },
    startupDeadlineAt: run.deadline_at,
    hardDeadlineAt: run.deadline_at,
  });
  await failExecution(ctx, executionId, reason);
  return "failed";
}

export async function tryDispatchRun(
  ctx: HubContext,
  runId: string,
): Promise<DispatchOutcome> {
  const run = loadRun(ctx, runId);
  if (run === undefined) return "failed";
  if (
    run.status === "succeeded" ||
    run.status === "failed" ||
    run.status === "timed_out" ||
    run.status === "rejected"
  ) {
    return "failed";
  }

  const active = ctx.sql.one<{ id: string }>(
    "SELECT id FROM executions WHERE run_id = ? AND status IN ('pending', 'spawning', 'running') ORDER BY created_at ASC LIMIT 1",
    runId,
  );
  if (active !== undefined) return "queued";

  const stepRun = ctx.sql.one<StepRunRow>(
    "SELECT id, run_id, ordinal, step_id, execution_id, status FROM step_runs WHERE run_id = ? AND status = 'pending' ORDER BY ordinal ASC LIMIT 1",
    runId,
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

  if (activeExecutionCount(ctx, daemon.id) >= daemon.maxConcurrent) return "queued";

  const executionId =
    stepRun.execution_id !== "" ? stepRun.execution_id : ctx.uuid();
  if (stepRun.execution_id === "") {
    ctx.sql.run("UPDATE step_runs SET execution_id = ? WHERE id = ?", executionId, stepRun.id);
  }

  const vars = buildTemplateVars(ctx, run, inputs, decision, environmentName, daemon.slug);
  const title =
    step.title !== undefined ? renderTemplate(step.title, vars) : undefined;
  const prompt = step.prompt.map((block) => renderTemplate(block, vars)).join("\n\n");
  const authoredEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(step.env ?? {})) {
    authoredEnv[key] = renderTemplate(value, vars);
  }
  const worktree =
    environment.worktree !== undefined ? renderWorktree(environment.worktree, vars) : undefined;
  const publicBase = ctx.publicUrl.endsWith("/") ? ctx.publicUrl.slice(0, -1) : ctx.publicUrl;
  const toolPolicy = {
    preapproved: [
      { kind: "mcp", server: "hub", tool: "reply" },
      { kind: "mcp", server: "hub", tool: "finish_execution" },
    ],
  };

  const now = ctx.now();
  const hardDeadlineAt = Math.min(now + step.maxRuntimeMs, run.deadline_at);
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
    idleTimeoutMs: step.idleTimeoutMs,
    startupTimeoutMs: step.startupTimeoutMs ?? DEFAULT_STEP_STARTUP_TIMEOUT_MS,
    maxRuntimeMs: step.maxRuntimeMs,
    repo: run.repo_full_name,
    installationId: run.installation_id,
    itemNumber: run.item_number,
    _agentStarted: false,
    _initialIdleSeen: false,
  };

  await insertExecutionRow(ctx, {
    executionId,
    runId: run.id,
    stepRunId: stepRun.id,
    daemonId: daemon.id,
    intent,
    startupDeadlineAt,
    hardDeadlineAt,
  });
  const inserted = getExecution(ctx, executionId);
  if (inserted === undefined || isTerminalExecutionStatus(inserted.status)) return "failed";
  if (inserted.status !== "spawning") return "queued";

  // Mint the scoped GitHub token and record its lease BEFORE the token can
  // enter an agent environment (design I10).
  if (step.github !== undefined) {
    const permissions: Record<string, "read" | "write"> = {};
    for (const [name, level] of Object.entries(step.github.permissions)) {
      permissions[name] = level === "read" ? "read" : "write";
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

  const requestId = await sendCreateAgentRequest(ctx, executionId);
  if (requestId === null) return "offline";

  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE trigger_runs SET status = 'running', updated_at = ? WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'timed_out', 'rejected')",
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
      const sentCreate = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent' AND status = 'sent' LIMIT 1",
        row.id,
      );
      if (sentCreate === undefined) {
        await sendCreateAgentRequest(ctx, row.id);
      }
    } else {
      const sentPrompt = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'send_agent_message' AND status = 'sent' LIMIT 1",
        row.id,
      );
      const answeredPrompt = ctx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'send_agent_message' AND status = 'answered' LIMIT 1",
        row.id,
      );
      if (sentPrompt === undefined && answeredPrompt === undefined) {
        sendAgentPrompt(ctx, row.id);
      }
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

  await resendSpawningExecutions(ctx, daemonId);

  const waiting = ctx.sql.all<{ run_id: string }>(
    "SELECT w.run_id AS run_id FROM wakeups w JOIN trigger_runs r ON r.id = w.run_id " +
      "WHERE w.waiting_for_daemon_id = ? ORDER BY r.created_at ASC, w.available_at ASC, w.run_id ASC",
    daemonId,
  );
  for (const row of waiting) {
    const outcome = await tryDispatchRun(ctx, row.run_id);
    if (outcome === "queued" || outcome === "offline") break;
  }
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
    if (execution === undefined || execution.status !== "spawning") continue;
    if (execution.startupDeadlineAt !== null && execution.startupDeadlineAt <= now) continue;
    const daemonRow = getDaemonRow(ctx, execution.daemonId);
    if (daemonRow === undefined) continue;
      if (!isDaemonDispatchable(ctx, rowToDaemon(daemonRow))) continue;
    if (row.kind === "create_agent" && execution.agentId === null) {
      await sendCreateAgentRequest(ctx, execution.id, {
        withoutToolPolicy: storedKeyEndsWithoutToolPolicy(row.payload),
      });
    } else if (row.kind === "send_agent_message" && execution.agentId !== null) {
      sendAgentPrompt(ctx, execution.id);
    }
  }

  // Execution deadlines (startup / idle / hard).
  await expireDueExecutions(ctx);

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
}

function nextTimerAtImpl(ctx: HubContext): number | null {
  const candidates: number[] = [];
  const rpc = ctx.sql.one<{ earliest: number | null }>(
    "SELECT MIN(deadline_at) AS earliest FROM pending_rpcs WHERE status = 'sent'",
  );
  if (rpc?.earliest !== null && rpc?.earliest !== undefined) candidates.push(rpc.earliest);
  const execution = nextExecutionTimerAt(ctx);
  if (execution !== null) candidates.push(execution);
  const lease = nextLeaseTimerAt(ctx);
  if (lease !== null) candidates.push(lease);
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
