import type { HubContext } from "../hub/context";
import { getDaemonRow } from "./enrollment";
import { decryptLeaseToken, getLease } from "../executions/leases";
import {
  buildExecutionCapabilityMcpServer,
  buildSessionCapabilityMcpServer,
  deriveCompletionToken,
} from "../executions/completion";
import { buildGitHubAgentEnv } from "../executions/github-env";
import {
  deriveGitHubCredentialToken,
  githubCredentialUrl,
  githubPermissionsFromIntent,
} from "../executions/github-credential";
import { redactSecrets } from "../security/redact";
import { getAgentSessionById, updateAgentSessionAgent } from "../executions/sessions";
import {
  clearSupersededRunReactions,
  failExecution,
  getExecution,
  handleAgentSnapshot,
  isTerminalExecutionStatus,
  STOPPED_BY_USER_REASON,
  supersedeLiveExecutionsInTransaction,
  type ExecutionRecord,
} from "../executions/lifecycle";
import {
  ARCHIVE_RPC_KIND,
  ARCHIVE_RPC_TIMEOUT_MS,
  processWorkspaceArchives,
  recordArchiveResponse,
} from "../executions/archive";
import {
  CANCEL_RPC_KIND,
  CANCEL_RPC_TIMEOUT_MS,
  nextCancelTimerAt,
  processAgentCancels,
  recordCancelResponse,
  recordStoppedCreateWithoutAgent,
  type CancelSender,
} from "../executions/agent-cancel";

// Persisted daemon RPCs (design §9 I8, plan §5). A pending_rpc row is
// written BEFORE the frame is sent; the response is matched later from the
// row (status must be 'sent', generation must match daemons.generation),
// never from an in-memory promise — the Durable Object may have been
// evicted between send and reply. Stored payloads are redacted: GitHub
// tokens and the completion-token Authorization header are re-derived /
// re-decrypted from the lease + completion secret when a request is resent.
//
// Wire format ported from upstream `.reference/hub/src/daemons/agents/index.ts`:
//   envelope { type: "session", message: { ...request, requestId } }
//   replies  status/agent_created, status/agent_create_failed, rpc_error,
//            *_response payloads carrying requestId.

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export interface PendingRpc {
  requestId: string;
  daemonId: string;
  generation: number;
  kind: string;
  executionId: string | null;
  payload: string;
  status: "sent" | "answered" | "timed_out" | "lost";
  response: string | null;
  deadlineAt: number;
  createdAt: number;
}

interface PendingRpcRow {
  request_id: string;
  daemon_id: string;
  generation: number;
  kind: string;
  execution_id: string | null;
  payload: string;
  status: string;
  response: string | null;
  deadline_at: number;
  created_at: number;
}

function rowToPendingRpc(row: PendingRpcRow): PendingRpc {
  return {
    requestId: row.request_id,
    daemonId: row.daemon_id,
    generation: row.generation,
    kind: row.kind,
    executionId: row.execution_id,
    payload: row.payload,
    status: row.status as PendingRpc["status"],
    response: row.response,
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
  };
}

const PENDING_COLUMNS =
  "request_id, daemon_id, generation, kind, execution_id, payload, status, response, deadline_at, created_at";

export function getPendingRpc(ctx: HubContext, requestId: string): PendingRpc | undefined {
  const row = ctx.sql.one<PendingRpcRow>(
    `SELECT ${PENDING_COLUMNS} FROM pending_rpcs WHERE request_id = ?`,
    requestId,
  );
  return row === undefined ? undefined : rowToPendingRpc(row);
}

function cloneRedacted(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => cloneRedacted(item, parentKey));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (
        key === "GH_TOKEN" ||
        key === "GITHUB_TOKEN" ||
        key === "FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"
      )
        continue;
      if (key === "Authorization" && parentKey === "headers") continue;
      out[key] = cloneRedacted(entry, key);
    }
    return out;
  }
  return value;
}

/** Deep-copy a message with secret env/header values removed (for storage). */
export function redactMessageForStorage<T>(message: T): T {
  return cloneRedacted(message) as T;
}

function generationFor(ctx: HubContext, daemonId: string): number {
  const daemon = getDaemonRow(ctx, daemonId);
  if (daemon !== undefined) return daemon.generation;
  const socket = ctx.sockets.connected(daemonId);
  return socket?.generation ?? 0;
}

/**
 * Persist a pending RPC, then send its frame. Returns the requestId, or
 * null when the daemon is not connected at the transport layer (the row is
 * left marked 'lost'). `message` is the inner daemon message; the frame
 * sent is `{ type: "session", message: { ...message, requestId } }`.
 */
export function sendRpc(
  ctx: HubContext,
  daemonId: string,
  kind: string,
  message: Record<string, unknown>,
  executionId?: string | null,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): string | null {
  const now = ctx.now();
  const requestId = ctx.uuid();
  const generation = generationFor(ctx, daemonId);
  const storedMessage = redactMessageForStorage({ ...message, requestId });
  ctx.sql.run(
    "INSERT INTO pending_rpcs (request_id, daemon_id, generation, kind, execution_id, payload, status, response, deadline_at, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'sent', NULL, ?, ?)",
    requestId,
    daemonId,
    generation,
    kind,
    executionId ?? null,
    JSON.stringify(storedMessage),
    now + timeoutMs,
    now,
  );
  const frame = JSON.stringify({ type: "session", message: { ...message, requestId } });
  let sent = false;
  try {
    sent = ctx.sockets.send(daemonId, frame);
  } catch (error) {
    ctx.log("warn", "rpc.send_failed", {
      daemonId,
      requestId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (!sent) {
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE request_id = ? AND status = 'sent'",
      requestId,
    );
    return null;
  }
  return requestId;
}

/**
 * Tool-policy fallback detection, ported verbatim from upstream
 * DaemonAgentCreateError.isToolPolicyUnsupported (agents/index.ts).
 */
export function isToolPolicyUnsupported(message: string, code: unknown, provider: string): boolean {
  if (code === "tool_policy_unsupported") return true;
  if (code !== "unknown" && code !== undefined) return false;
  return [
    `Provider '${provider}' cannot preapprove exact MCP tools for unattended execution`,
    "Provider does not support permission.tool_policy",
  ].some((candidate) => message === candidate || message.startsWith(`${candidate}; `));
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function storedIdempotencyKey(payloadText: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadText);
    if (typeof parsed === "object" && parsed !== null) {
      const value = (parsed as Record<string, unknown>)["idempotencyKey"];
      return typeof value === "string" ? value : null;
    }
  } catch {
    // fall through
  }
  return null;
}

async function leaseTokenFor(ctx: HubContext, executionId: string): Promise<string | null> {
  const lease = getLease(ctx, executionId);
  if (lease === undefined) return null;
  try {
    return await decryptLeaseToken(ctx, lease);
  } catch (error) {
    ctx.log("warn", "rpc.lease_decrypt_failed", {
      executionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

const AGENT_TITLE_MAX_CHARS = 100;

/**
 * Upstream agent title is static (lifecycle.ts EXECUTION_AGENT_TITLE):
 * the workspace carries the identity via workspace.title.set (F18).
 */
export const EXECUTION_AGENT_TITLE = "Hub agent";

/** Non-terminal trigger_runs statuses that may still dispatch/send (R4). */
const RUN_DISPATCHABLE_STATUSES = new Set(["accepted", "queued", "running"]);

function clampTitle(title: string): string {
  return title.slice(0, AGENT_TITLE_MAX_CHARS).trim();
}

/**
 * Workspace title ported from upstream executionWorkspaceTitle: the
 * authored step title when present, otherwise
 * `Hub · <triggerName> · <executionId prefix>`, clamped to the daemon
 * title limit.
 */
export function executionWorkspaceTitle(
  intent: { title?: unknown; triggerName?: unknown },
  executionId: string,
): string {
  const authored = typeof intent.title === "string" ? intent.title.trim() : "";
  const trigger =
    typeof intent.triggerName === "string" && intent.triggerName.trim() !== ""
      ? intent.triggerName.trim()
      : "hub";
  const title = authored.length > 0 ? authored : `Hub · ${trigger} · ${executionId.slice(0, 8)}`;
  return clampTitle(title);
}

/**
 * Build and send a create_agent_request for a persisted execution.
 * Secrets (GitHub token from the lease, completion token derived from the
 * secret) are re-attached here so stored launch intents / pending payloads
 * never contain them. With `withoutToolPolicy`, the request drops the tool
 * policy and uses idempotencyKey `${executionId}:without-tool-policy`
 * (upstream fallback, agents/index.ts create()).
 */
export async function sendCreateAgentRequest(
  ctx: HubContext,
  executionId: string,
  options?: { withoutToolPolicy?: boolean },
): Promise<string | null> {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return null;
  const intent = execution.launchIntent;
  const agent = typeof intent.agent === "object" && intent.agent !== null ? intent.agent : {};
  const provider = typeof agent["provider"] === "string" ? agent["provider"] : "";
  const token = await leaseTokenFor(ctx, executionId);
  const session =
    execution.agentSessionId === null
      ? undefined
      : getAgentSessionById(ctx, execution.agentSessionId);
  const mcpServers = {
    hub:
      session === undefined
        ? buildExecutionCapabilityMcpServer({
            executionId,
            completionToken: await deriveCompletionToken(ctx.secrets.completionSecret, executionId),
            publicBaseUrl: ctx.publicUrl,
          })
        : buildSessionCapabilityMcpServer({
            sessionId: session.id,
            capabilityToken: await deriveCompletionToken(
              ctx.secrets.completionSecret,
              `session:${session.id}`,
            ),
            publicBaseUrl: ctx.publicUrl,
          }),
  };
  const config: Record<string, unknown> = {
    provider,
    // F18: upstream agent title is the static EXECUTION_AGENT_TITLE; the
    // authored title goes to the workspace via workspace.title.set after
    // creation (sendWorkspaceTitle).
    title: EXECUTION_AGENT_TITLE,
    cwd: typeof intent.cwd === "string" ? intent.cwd : "",
  };
  if (typeof agent["model"] === "string") config["model"] = agent["model"];
  if (typeof agent["mode"] === "string") config["modeId"] = agent["mode"];
  if (typeof agent["thinkingOptionId"] === "string") {
    config["thinkingOptionId"] = agent["thinkingOptionId"];
  }
  if (agent["options"] !== undefined) config["providerOptions"] = agent["options"];
  config["mcpServers"] = mcpServers;
  if (options?.withoutToolPolicy !== true) {
    config["toolPolicy"] =
      intent.toolPolicy !== undefined
        ? intent.toolPolicy
        : {
            preapproved: [
              { kind: "mcp", server: "hub", tool: "reply" },
              { kind: "mcp", server: "hub", tool: "finish_execution" },
            ],
          };
  }
  const env: Record<string, string> = {};
  if (typeof intent.env === "object" && intent.env !== null && !Array.isArray(intent.env)) {
    for (const [key, value] of Object.entries(intent.env as Record<string, unknown>)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  if (githubPermissionsFromIntent(intent) !== null) {
    // Issue #26: Hub-owned git/gh environment for `github` steps. Hub
    // values are assigned AFTER the authored env above, so they win over
    // intent.env; the credential capability is re-derived here (never
    // stored) and stripped from persisted payloads by cloneRedacted.
    // A bot-identity failure aborts the send (the dispatcher pre-fetches
    // the identity at mint time and fails the run there; resends simply
    // retry on the next timer pass).
    try {
      const runInstall = ctx.sql.one<{ installation_id: number }>(
        "SELECT installation_id FROM trigger_runs WHERE id = ?",
        execution.runId,
      );
      if (runInstall === undefined) throw new Error("trigger run not found");
      const bot = await ctx.github.getBotIdentity(runInstall.installation_id);
      const scope =
        session === undefined
          ? ({ kind: "execution", id: executionId } as const)
          : ({ kind: "session", id: session.id } as const);
      Object.assign(
        env,
        buildGitHubAgentEnv({
          token: token ?? "",
          botSlug: bot.slug,
          botUserId: bot.userId,
          credentialUrl: githubCredentialUrl(ctx.publicUrl, scope),
          credentialToken: await deriveGitHubCredentialToken(ctx.secrets.completionSecret, scope),
        }),
      );
    } catch (error) {
      ctx.log("warn", "rpc.github_env_failed", {
        executionId,
        outcome: "github_env_failed",
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
      });
      return null;
    }
  } else if (token !== null) {
    env["GH_TOKEN"] = token;
    env["GITHUB_TOKEN"] = token;
  }
  const createKey = session?.id ?? executionId;
  const message: Record<string, unknown> = {
    type: "create_agent_request",
    idempotencyKey:
      options?.withoutToolPolicy === true ? `${createKey}:without-tool-policy` : createKey,
    config,
    env,
  };
  if (intent.worktree !== undefined) message["worktree"] = intent.worktree;
  // Default false (upstream step `background` defaults to false); only an
  // explicit true hides the agent in the Paseo UI.
  message["background"] = intent.background === true;
  // R4: re-validate synchronously right before sending, after the awaits
  // above (lease-token decrypt, completion-token derivation) during which
  // the execution may have finished or its run may have timed out. On
  // failure revoke the lease (minted) token best effort and abort without
  // sending a create frame. No await sits between this check and sendRpc
  // on the success path.
  const fresh = getExecution(ctx, executionId);
  const runRow =
    fresh === undefined
      ? undefined
      : ctx.sql.one<{ status: string }>(
          "SELECT status FROM trigger_runs WHERE id = ?",
          fresh.runId,
        );
  if (
    fresh === undefined ||
    isTerminalExecutionStatus(fresh.status) ||
    runRow === undefined ||
    !RUN_DISPATCHABLE_STATUSES.has(runRow.status)
  ) {
    if (token !== null) {
      try {
        await ctx.github.revokeToken(token);
      } catch (error) {
        ctx.log("warn", "rpc.create_token_revoke_failed", {
          executionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return null;
  }
  return sendRpc(ctx, fresh.daemonId, "create_agent", message, executionId);
}

/** Alias. */
export const resendCreateAgent = sendCreateAgentRequest;

function isStoppedCancelAwaitingCreate(execution: ExecutionRecord): boolean {
  return (
    execution.status === "cancelled" &&
    execution.error === STOPPED_BY_USER_REASON &&
    execution.cancelState === "pending"
  );
}

/**
 * Fixed instruction block appended to every delivered agent prompt (Fix 5):
 * without it agents do not know about the Hub MCP tools and completions end
 * with the generic "agent finished without calling finish_execution".
 * Kept in this one exported function so the wording is easy to edit.
 */
export function hubToolInstructions(
  repo: string,
  itemNumber: number | null | undefined,
  options?: { github?: boolean },
): string {
  const task =
    repo !== ""
      ? itemNumber !== null && itemNumber !== undefined
        ? `${repo}#${itemNumber}`
        : repo
      : "this task";
  const lines = [
    "---",
    `You are running as a ForgeRelay Hub task for ${task}. When you are done, call the \`finish_execution\` tool on the \`hub\` MCP server with status "succeeded" or "failed" and a summary of the final answer for the issue/PR (include the PR URL if you opened one). The summary is posted verbatim as a comment and ForgeRelay appends the status footer automatically, so do not add your own signature, status footer, or the \`<!-- forge:reply -->\` marker. Use the \`reply\` tool for intermediate progress or when you want to post additional comments. Always respond in the same language as the user's request unless they explicitly ask for another language. If you create commits or pull requests, their text must contain no AI or tool attribution: no "Generated with ..." line, no Co-Authored-By or similar trailer naming an AI, model, agent or coding tool, and no session links. This overrides any default commit or pull request instructions you have.`,
  ];
  if (options?.github === true) {
    lines.push(
      "GitHub credentials: `git push`/`git fetch` on github.com are already authenticated as the ForgeRelay GitHub App. Use `git forge-gh ...` instead of `gh ...`: the initial GH_TOKEN expires after an hour, while `forge-gh` fetches a fresh token from the Hub. Do not change git credentials or fall back to personal credentials; if GitHub authentication fails, report it.",
    );
  }
  return lines.join("\n");
}

/** Append {@link hubToolInstructions} unless the prompt already carries it. */
export function withHubToolInstructions(
  prompt: string,
  repo: string,
  itemNumber: number | null | undefined,
  options?: { github?: boolean },
): string {
  if (prompt.includes("You are running as a ForgeRelay Hub task")) return prompt;
  return `${prompt}\n\n${hubToolInstructions(repo, itemNumber, options)}`;
}

/**
 * Send the rendered step prompt to a created agent
 * (`send_agent_message_request`, messageId = executionId for dedupe;
 * upstream AgentSessions.deliver sends the prompt this way, never inside
 * create_agent_request).
 */
export function sendAgentPrompt(ctx: HubContext, executionId: string): string | null {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return null;
  if (execution.agentId === null) return null;
  const prompt = execution.launchIntent.prompt;
  if (typeof prompt !== "string" || prompt === "") return null;
  // Resolve repo#number for the fixed Hub-tools block: the launch intent
  // carries them (dispatcher), with the trigger_runs row as fallback.
  let repo = typeof execution.launchIntent.repo === "string" ? execution.launchIntent.repo : "";
  let itemNumber: number | null =
    typeof execution.launchIntent.itemNumber === "number"
      ? execution.launchIntent.itemNumber
      : null;
  if (repo === "") {
    const run = ctx.sql.one<{ repo_full_name: string; item_number: number | null }>(
      "SELECT repo_full_name, item_number FROM trigger_runs WHERE id = ?",
      execution.runId,
    );
    if (run !== undefined) {
      repo = run.repo_full_name;
      itemNumber = run.item_number;
    }
  }
  const sessionContext =
    execution.agentSessionId === null
      ? ""
      : `Hub execution: ${executionId}\nUse this executionId for Hub tool calls for this request.\n\n`;
  const text =
    sessionContext +
    withHubToolInstructions(prompt, repo, itemNumber, {
      github: githubPermissionsFromIntent(execution.launchIntent) !== null,
    });
  const requestId = sendRpc(
    ctx,
    execution.daemonId,
    "send_agent_message",
    {
      type: "send_agent_message_request",
      agentId: execution.agentId,
      messageId: executionId,
      text,
      activeTurnBehavior: "steer",
    },
    executionId,
  );
  if (requestId !== null) {
    updateIntent(ctx, executionId, { _promptSent: true });
  }
  return requestId;
}

/** Alias. */
export const sendPromptMessage = sendAgentPrompt;

// ---------------------------------------------------------------------------
// Watch / subscribe state machine (F4), ported from upstream
// DaemonAgents.watch (.reference/hub/src/daemons/agents/index.ts) and the
// recovery resubscribe (lifecycle.ts subscribeRecoveredExecution). Every
// step is a persisted pending_rpc: the prompt is sent only after the
// subscription RPCs have been answered, and the sequence resumes from
// pending_rpcs + launch_intent flags after DO eviction or a reconnect.
//   1. fetch_agents_request {includeBackground:true,
//        subscribe:{subscriptionId:"hub-continuation"}} — once per session
//   2. agent.timeline.set_subscription.request
//        {agentIds:[all live agent ids on this daemon]} — per generation,
//        re-sent whenever a newly created agent joins the live set (R3,
//        upstream watch()); the subscribed agent-id set is kept in meta
//   3. fetch_agent_request {agentId} — snapshot fed to the lifecycle as a
//      snapshot (attached only; pre-prompt state is ignored there)
//   4. send_agent_message_request (the prompt), unless already sent/acked
// ---------------------------------------------------------------------------

function updateIntent(ctx: HubContext, executionId: string, flags: Record<string, unknown>): void {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined) return;
  const changed = Object.entries(flags).some(
    ([key, value]) => execution.launchIntent[key] !== value,
  );
  if (!changed) return;
  const merged = { ...execution.launchIntent, ...flags };
  ctx.sql.run(
    "UPDATE executions SET launch_intent = ? WHERE id = ?",
    JSON.stringify(merged),
    executionId,
  );
}

function watchMetaKey(daemonId: string, generation: number, kind: string): string {
  return `daemon_${kind}:${daemonId}:${generation}`;
}

function watchMetaDone(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  kind: string,
): boolean {
  const row = ctx.sql.one<{ value: string | null }>(
    "SELECT value FROM meta WHERE key = ?",
    watchMetaKey(daemonId, generation, kind),
  );
  return row?.value === "1";
}

function markWatchMetaDone(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  kind: string,
): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    watchMetaKey(daemonId, generation, kind),
  );
}

/**
 * R3: agent ids included in the last answered timeline subscription for
 * this generation (meta value is the JSON id list, not the legacy "1"
 * once-marker). A missing/unparseable value means nothing is subscribed
 * yet, so the next watch (re)sends the subscription — the safe direction.
 */
function timelineSubscribedAgentIds(
  ctx: HubContext,
  daemonId: string,
  generation: number,
): string[] {
  const row = ctx.sql.one<{ value: string | null }>(
    "SELECT value FROM meta WHERE key = ?",
    watchMetaKey(daemonId, generation, "timeline"),
  );
  if (row?.value === undefined || row.value === null) return [];
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function markTimelineSubscribed(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  agentIds: string[],
): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    watchMetaKey(daemonId, generation, "timeline"),
    JSON.stringify(agentIds),
  );
}

function timelineAgentIdsFromPayload(payloadText: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(payloadText);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)["agentIds"];
      if (Array.isArray(value)) {
        return value.filter((entry): entry is string => typeof entry === "string");
      }
    }
  } catch {
    // fall through
  }
  return null;
}

function watchRpcInFlight(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  kind: string,
  exceptExecutionId?: string,
): boolean {
  const row =
    exceptExecutionId === undefined
      ? ctx.sql.one<{ request_id: string }>(
          "SELECT request_id FROM pending_rpcs WHERE daemon_id = ? AND generation = ? AND kind = ? AND status = 'sent' LIMIT 1",
          daemonId,
          generation,
          kind,
        )
      : ctx.sql.one<{ request_id: string }>(
          "SELECT request_id FROM pending_rpcs WHERE daemon_id = ? AND generation = ? AND kind = ? AND status = 'sent' AND (execution_id IS NULL OR execution_id != ?) LIMIT 1",
          daemonId,
          generation,
          kind,
          exceptExecutionId,
        );
  return row !== undefined;
}

function liveExecutionsWithAgent(ctx: HubContext, daemonId: string): ExecutionRecord[] {
  const rows = ctx.sql.all<{ id: string }>(
    "SELECT id FROM executions WHERE daemon_id = ? AND agent_id IS NOT NULL " +
      "AND status IN ('pending', 'spawning', 'running') ORDER BY created_at ASC, id ASC",
    daemonId,
  );
  const executions: ExecutionRecord[] = [];
  for (const row of rows) {
    const execution = getExecution(ctx, row.id);
    if (execution !== undefined && execution.agentId !== null) executions.push(execution);
  }
  return executions;
}

function liveAgentIds(ctx: HubContext, daemonId: string): string[] {
  return liveExecutionsWithAgent(ctx, daemonId).map((execution) => execution.agentId as string);
}

async function promptDecision(ctx: HubContext, execution: ExecutionRecord): Promise<void> {
  if (isTerminalExecutionStatus(execution.status)) return;
  if (execution.launchIntent._promptSent !== true) {
    sendAgentPrompt(ctx, execution.id);
    return;
  }
  // Prompt was sent on an earlier connection but never acked (its RPC was
  // lost): resend under the same messageId once the watch completes.
  if (execution.status === "spawning") {
    const sent = ctx.sql.one<{ request_id: string }>(
      "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'send_agent_message' AND status = 'sent' LIMIT 1",
      execution.id,
    );
    const answered = ctx.sql.one<{ request_id: string }>(
      "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'send_agent_message' AND status = 'answered' LIMIT 1",
      execution.id,
    );
    if (sent === undefined && answered === undefined) {
      sendAgentPrompt(ctx, execution.id);
    }
  }
}

/**
 * Advance the watch sequence for one execution by one persisted RPC step.
 * Safe to call repeatedly (timeout resends, reconnects, eviction
 * recovery): in-flight steps are detected from pending_rpcs and the
 * once-per-session steps from meta flags keyed by generation.
 */
export async function continueWatch(ctx: HubContext, executionId: string): Promise<void> {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return;
  if (execution.agentId === null) return;
  const daemonId = execution.daemonId;
  const generation = generationFor(ctx, daemonId);

  const phase = execution.launchIntent._watchPhase;
  if (phase === "recovery_inspect" || phase === "recovery_restore") {
    const recoveryInFlight = ctx.sql.one<{ request_id: string }>(
      "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind IN ('workspace_recovery_inspect', 'workspace_recovery_restore') AND status = 'sent' LIMIT 1",
      executionId,
    );
    if (recoveryInFlight !== undefined) return;
    if (execution.workspaceId === null) {
      await failExecution(ctx, execution.id, "workspace_restore_failed");
      return;
    }
    if (phase === "recovery_inspect") {
      sendRpc(
        ctx,
        daemonId,
        "workspace_recovery_inspect",
        { type: "workspace.recovery.inspect.request", workspaceId: execution.workspaceId },
        executionId,
      );
    } else {
      sendRpc(
        ctx,
        daemonId,
        "workspace_recovery_restore",
        { type: "workspace.recovery.restore.request", workspaceId: execution.workspaceId },
        executionId,
      );
    }
    return;
  }
  if (execution.launchIntent._watchGen === generation) {
    await promptDecision(ctx, execution);
    return;
  }
  const inFlight = ctx.sql.one<{ request_id: string }>(
    "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind IN ('fetch_agents', 'timeline_subscription', 'fetch_agent') AND status = 'sent' LIMIT 1",
    executionId,
  );
  if (inFlight !== undefined) return;

  if (!watchMetaDone(ctx, daemonId, generation, "observe")) {
    // Once per session: another execution's in-flight fetch_agents defers
    // this one; its answer continues every awaiting execution.
    if (watchRpcInFlight(ctx, daemonId, generation, "fetch_agents")) return;
    updateIntent(ctx, executionId, { _watchPhase: "fetch_agents" });
    sendRpc(
      ctx,
      daemonId,
      "fetch_agents",
      {
        type: "fetch_agents_request",
        includeBackground: true,
        subscribe: { subscriptionId: "hub-continuation" },
      },
      executionId,
    );
    return;
  }

  // R3: upstream watch() re-sends the timeline subscription (with ALL
  // currently watched agent ids) every time a new agent is watched, while
  // fetch_agents stays once per generation. So: send it whenever this
  // execution's agent is not yet in the generation's subscribed set; the
  // payload always carries every live agent id on the daemon.
  const subscribedAgentIds = timelineSubscribedAgentIds(ctx, daemonId, generation);
  if (!subscribedAgentIds.includes(execution.agentId as string)) {
    if (watchRpcInFlight(ctx, daemonId, generation, "timeline_subscription")) return;
    updateIntent(ctx, executionId, { _watchPhase: "timeline" });
    sendRpc(
      ctx,
      daemonId,
      "timeline_subscription",
      {
        type: "agent.timeline.set_subscription.request",
        agentIds: liveAgentIds(ctx, daemonId),
      },
      executionId,
    );
    return;
  }

  updateIntent(ctx, executionId, { _watchPhase: "fetch_agent" });
  sendRpc(
    ctx,
    daemonId,
    "fetch_agent",
    { type: "fetch_agent_request", agentId: execution.agentId },
    executionId,
  );
}

/**
 * Mark the watch's fetch_agent step complete for the current generation
 * and make the prompt decision (send the prompt iff it was never sent, or
 * resend it when its earlier RPC was lost before the ack).
 */
export async function completeWatchFetch(ctx: HubContext, executionId: string): Promise<void> {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return;
  updateIntent(ctx, executionId, {
    _watchGen: generationFor(ctx, execution.daemonId),
    _watchPhase: "done",
  });
  const current = getExecution(ctx, executionId) ?? execution;
  await promptDecision(ctx, current);
}

/** Continue the watch sequence for every live execution on a daemon. */
export async function continueAwaitingWatch(ctx: HubContext, daemonId: string): Promise<void> {
  const generation = generationFor(ctx, daemonId);
  for (const execution of liveExecutionsWithAgent(ctx, daemonId)) {
    if (execution.launchIntent._watchGen === generation) continue;
    await continueWatch(ctx, execution.id);
  }
}

/**
 * Re-subscribe for all live executions on a daemon (recovery resubscribe
 * on every reconnect / server_info acceptance).
 */
export async function resubscribeLiveExecutions(ctx: HubContext, daemonId: string): Promise<void> {
  for (const execution of liveExecutionsWithAgent(ctx, daemonId)) {
    await continueWatch(ctx, execution.id);
  }
}

/**
 * F18: title the workspace after creation (upstream
 * DaemonAgents.titleWorkspace). Persisted RPC; failure is ignored by the
 * generic resolveRpc path (logged, no state change).
 */
export function sendWorkspaceTitle(ctx: HubContext, execution: ExecutionRecord): string | null {
  const workspaceId = execution.workspaceId;
  if (workspaceId === null || workspaceId === "") return null;
  return sendRpc(
    ctx,
    execution.daemonId,
    "workspace_title_set",
    {
      type: "workspace.title.set.request",
      workspaceId,
      title: executionWorkspaceTitle(execution.launchIntent, execution.id),
    },
    execution.id,
  );
}

/**
 * Daemon control `archive_workspace_request` (upstream DaemonAgents.control
 * "archive"). Persisted like every other RPC; the answer is applied by
 * resolveRpc → recordArchiveResponse.
 */
export function sendArchiveWorkspaceRequest(
  ctx: HubContext,
  daemonId: string,
  workspaceId: string,
  executionId: string,
): string | null {
  return sendRpc(
    ctx,
    daemonId,
    ARCHIVE_RPC_KIND,
    { type: "archive_workspace_request", workspaceId },
    executionId,
    ARCHIVE_RPC_TIMEOUT_MS,
  );
}

/** Send every owed + due workspace archive (optionally for one daemon). */
export function runWorkspaceArchives(ctx: HubContext, daemonId?: string): void {
  try {
    processWorkspaceArchives(ctx, sendArchiveWorkspaceRequest, daemonId);
  } catch (error) {
    ctx.log("warn", "execution.archive_sweep_failed", {
      ...(daemonId !== undefined ? { daemonId } : {}),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Send one daemon control `cancel_agent_request` (issue #25). */
export function sendCancelAgentRequest(
  ctx: HubContext,
  daemonId: string,
  agentId: string,
  executionId: string,
): string | null {
  return sendRpc(
    ctx,
    daemonId,
    CANCEL_RPC_KIND,
    { type: "cancel_agent_request", agentId },
    executionId,
    CANCEL_RPC_TIMEOUT_MS,
  );
}

const agentCancelSender: CancelSender = sendCancelAgentRequest;

/** Send every owed + due agent cancel (optionally for one daemon). */
export async function runAgentCancels(ctx: HubContext, daemonId?: string): Promise<void> {
  try {
    await processAgentCancels(ctx, agentCancelSender, daemonId);
  } catch (error) {
    ctx.log("warn", "execution.cancel_sweep_failed", {
      ...(daemonId !== undefined ? { daemonId } : {}),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export { nextCancelTimerAt };

function markExecutionRunning(ctx: HubContext, execution: ExecutionRecord): void {
  if (execution.status !== "spawning" && execution.status !== "pending") return;
  const now = ctx.now();
  ctx.sql.run(
    "UPDATE executions SET status = 'running', updated_at = ? WHERE id = ? AND status IN ('pending', 'spawning')",
    now,
    execution.id,
  );
  ctx.sql.run(
    "UPDATE step_runs SET status = 'running', updated_at = ? WHERE id = ?",
    now,
    execution.stepRunId,
  );
}

async function handleCreateFailure(
  ctx: HubContext,
  pending: PendingRpc,
  payload: Record<string, unknown>,
  message: string | null,
): Promise<void> {
  const executionId = pending.executionId;
  if (executionId === null) return;
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return;
  const reason = message ?? "agent_create_failed";
  const provider =
    typeof execution.launchIntent.agent?.provider === "string"
      ? execution.launchIntent.agent.provider
      : "";
  const storedKey = storedIdempotencyKey(pending.payload);
  const alreadyWithoutToolPolicy = storedKey?.endsWith(":without-tool-policy");
  const hadToolPolicy = execution.launchIntent.toolPolicy !== undefined;
  if (
    hadToolPolicy &&
    !alreadyWithoutToolPolicy &&
    isToolPolicyUnsupported(reason, payload["errorCode"], provider)
  ) {
    await sendCreateAgentRequest(ctx, executionId, { withoutToolPolicy: true });
    return;
  }
  await failExecution(ctx, executionId, reason);
}

/**
 * RPC kinds whose reply is only a suggestion/validation answer for a
 * waiting in-memory caller: no execution side effects, response body not
 * stored.
 */
export const EPHEMERAL_RPC_KINDS: ReadonlySet<string> = new Set([
  "project_list",
  "providers_snapshot",
  "providers_refresh",
  "agent_validate",
]);

/**
 * Resolve a daemon RPC response against pending_rpcs and advance the
 * execution state machine. Returns true when a pending row was matched and
 * answered. Stale-generation / non-'sent' rows are ignored (design I8).
 */
export async function resolveRpc(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  payloadInput: unknown,
  messageType?: string,
): Promise<boolean> {
  let payload: Record<string, unknown> = {};
  let type = messageType ?? "";
  if (typeof payloadInput === "object" && payloadInput !== null && !Array.isArray(payloadInput)) {
    const record = payloadInput as Record<string, unknown>;
    const nested = record["payload"];
    if (
      typeof nested === "object" &&
      nested !== null &&
      !Array.isArray(nested) &&
      typeof record["type"] === "string"
    ) {
      type = record["type"];
      payload = nested as Record<string, unknown>;
    } else {
      payload = record;
      if (type === "" && typeof record["type"] === "string") type = record["type"];
    }
  }
  const requestId = stringField(payload, "requestId");
  if (requestId === null) return false;

  const pending = getPendingRpc(ctx, requestId);
  if (pending === undefined) return false;
  if (pending.daemonId !== daemonId) return false;
  if (pending.generation !== generation) return false;
  const daemon = getDaemonRow(ctx, daemonId);
  if (daemon !== undefined && pending.generation !== daemon.generation) return false;
  if (pending.status !== "sent") return false;

  // Catalog/validation replies are consumed in memory by their waiting
  // caller (projects.ts / providers.ts); only the bookkeeping is persisted,
  // never the daemon-supplied body.
  const ephemeral = EPHEMERAL_RPC_KINDS.has(pending.kind);
  const updated = ctx.sql.run(
    "UPDATE pending_rpcs SET status = 'answered', response = ? WHERE request_id = ? AND status = 'sent'",
    ephemeral ? null : JSON.stringify(payload),
    requestId,
  );
  if (updated.changes === 0) return false;

  const genericError =
    typeof payload["error"] === "string" && payload["error"] !== "" ? payload["error"] : null;
  const acceptedFalse = payload["accepted"] === false;
  const isRpcError = type === "rpc_error";
  const isCreateFailed = type === "status" && payload["status"] === "agent_create_failed";

  if (pending.kind === "create_agent") {
    const pendingExecution =
      pending.executionId === null ? undefined : getExecution(ctx, pending.executionId);
    const stoppedCancelPending =
      pendingExecution !== undefined && isStoppedCancelAwaitingCreate(pendingExecution);
    if (isCreateFailed) {
      if (stoppedCancelPending && pending.executionId !== null) {
        recordStoppedCreateWithoutAgent(ctx, pending.executionId);
        runWorkspaceArchives(ctx, daemonId);
        return true;
      }
      await handleCreateFailure(ctx, pending, payload, genericError);
      return true;
    }
    if (isRpcError || genericError !== null || acceptedFalse) {
      if (pending.executionId !== null) {
        if (stoppedCancelPending) {
          recordStoppedCreateWithoutAgent(ctx, pending.executionId);
          runWorkspaceArchives(ctx, daemonId);
          return true;
        }
        const execution = getExecution(ctx, pending.executionId);
        if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
          await failExecution(ctx, execution.id, genericError ?? "agent_create_failed");
        }
      }
      return true;
    }
    const agentValue = payload["agent"];
    const agent =
      typeof agentValue === "object" && agentValue !== null && !Array.isArray(agentValue)
        ? (agentValue as Record<string, unknown>)
        : null;
    const agentId = agent === null ? null : stringField(agent, "id");
    if (agentId === null || pending.executionId === null) {
      if (pending.executionId !== null) {
        if (stoppedCancelPending) {
          recordStoppedCreateWithoutAgent(ctx, pending.executionId);
          runWorkspaceArchives(ctx, daemonId);
          return true;
        }
        const execution = getExecution(ctx, pending.executionId);
        if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
          await failExecution(ctx, execution.id, "agent_create_failed");
        }
      }
      return true;
    }
    const workspaceId = agent === null ? null : stringField(agent, "workspaceId");
    ctx.sql.run(
      "UPDATE executions SET agent_id = ?, workspace_id = COALESCE(?, workspace_id), agent_session_id = COALESCE(agent_session_id, ?), updated_at = ? WHERE id = ?",
      agentId,
      workspaceId,
      pending.executionId,
      ctx.now(),
      pending.executionId,
    );
    const execution = getExecution(ctx, pending.executionId);
    if (execution === undefined) return true;
    if (execution.agentSessionId !== null) {
      updateAgentSessionAgent(ctx, execution.agentSessionId, agentId, workspaceId);
      // Other continuations that arrived while the first agent was being
      // created share this agent and can now start their watch/delivery.
      ctx.sql.run(
        "UPDATE executions SET agent_id = COALESCE(agent_id, ?), workspace_id = COALESCE(workspace_id, ?), updated_at = ? " +
          "WHERE agent_session_id = ? AND id != ? AND status IN ('pending', 'spawning', 'running')",
        agentId,
        workspaceId,
        ctx.now(),
        execution.agentSessionId,
        execution.id,
      );
      // Steering while the agent was still being created: only the newest
      // waiting execution owns the agent; cancel the earlier waiters so
      // they do not hang until idle timeout.
      const liveRows = ctx.sql.all<{ id: string }>(
        "SELECT id FROM executions WHERE agent_session_id = ? AND status IN ('pending', 'spawning', 'running') " +
          "ORDER BY created_at ASC, id ASC",
        execution.agentSessionId,
      );
      if (liveRows.length > 1) {
        const keep = liveRows[liveRows.length - 1]!.id;
        const superseded = supersedeLiveExecutionsInTransaction(
          ctx,
          liveRows.filter((row) => row.id !== keep).map((row) => row.id),
        );
        await clearSupersededRunReactions(ctx, superseded);
      }
      const remainingLive = ctx.sql.all<{ id: string }>(
        "SELECT id FROM executions WHERE agent_session_id = ? AND status IN ('pending', 'spawning', 'running') " +
          "ORDER BY created_at ASC, id ASC",
        execution.agentSessionId,
      );
      if (remainingLive.length > 0) {
        const titleExecution = getExecution(ctx, remainingLive[0]!.id) ?? execution;
        // F18: workspace title right after creation (failure ignored).
        sendWorkspaceTitle(ctx, titleExecution);
        // F4: watch/subscribe BEFORE the prompt; the prompt is sent only
        // after the subscription RPCs are answered (completeWatchFetch).
        for (const row of remainingLive) {
          await continueWatch(ctx, row.id);
        }
      }
    } else if (!isTerminalExecutionStatus(execution.status)) {
      // F18: workspace title right after creation (failure ignored).
      sendWorkspaceTitle(ctx, execution);
      // F4: watch/subscribe BEFORE the prompt; the prompt is sent only
      // after the subscription RPCs are answered (completeWatchFetch).
      await continueWatch(ctx, execution.id);
    }
    if (execution.status === "cancelled" && execution.error === STOPPED_BY_USER_REASON) {
      // Issue #25: the agent now exists (or the late answer arrived); the
      // stopped execution never sends a prompt. Send the owed cancel (or
      // skip permanently if a newer turn owns this session) and let an
      // auto-archive workspace proceed once the cancel is final.
      await runAgentCancels(ctx, execution.daemonId);
      runWorkspaceArchives(ctx, daemonId);
    }
    return true;
  }

  if (pending.kind === "fetch_agents" || pending.kind === "timeline_subscription") {
    const failed = isRpcError || genericError !== null || acceptedFalse;
    if (failed) {
      if (pending.executionId !== null) {
        const execution = getExecution(ctx, pending.executionId);
        if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
          await failExecution(ctx, execution.id, genericError ?? "watch_failed");
        }
      }
      // R2: executions deferred behind this RPC (watchRpcInFlight) must not
      // stall — continue the watch for the remaining live executions so
      // the next one re-issues the failed step and gets its prompt.
      await continueAwaitingWatch(ctx, daemonId);
      return true;
    }
    if (pending.kind === "fetch_agents") {
      markWatchMetaDone(ctx, daemonId, pending.generation, "observe");
    } else {
      // R3: record exactly which agent ids this answered subscription
      // covered (from the persisted payload), so a later-created agent
      // on the same generation triggers a fresh subscription.
      const subscribed =
        timelineAgentIdsFromPayload(pending.payload) ?? liveAgentIds(ctx, daemonId);
      markTimelineSubscribed(ctx, daemonId, pending.generation, subscribed);
    }
    await continueAwaitingWatch(ctx, daemonId);
    return true;
  }

  if (pending.kind === "fetch_agent") {
    const failed = isRpcError || genericError !== null || acceptedFalse;
    if (failed) {
      // Snapshot reads are best effort (upstream watch): log and still
      // proceed to the prompt decision.
      ctx.log("warn", "rpc.watch_snapshot_failed", {
        daemonId,
        requestId,
        executionId: pending.executionId,
        error: genericError ?? "daemon request rejected",
      });
    } else if (pending.executionId !== null) {
      const agentValue = payload["agent"];
      const agent =
        typeof agentValue === "object" && agentValue !== null && !Array.isArray(agentValue)
          ? (agentValue as Record<string, unknown>)
          : null;
      const agentId = agent === null ? null : stringField(agent, "id");
      if (agent !== null && agentId !== null) {
        await handleAgentSnapshot(ctx, pending.executionId, {
          id: agentId,
          workspaceId: stringField(agent, "workspaceId"),
          status: stringField(agent, "status") ?? "",
        });
      }
      const archived =
        agent !== null && agent["archivedAt"] !== undefined && agent["archivedAt"] !== null;
      if (archived) {
        updateIntent(ctx, pending.executionId, { _watchPhase: "recovery_inspect" });
        await continueWatch(ctx, pending.executionId);
        return true;
      }
    }
    if (pending.executionId !== null) {
      await completeWatchFetch(ctx, pending.executionId);
    }
    return true;
  }

  if (pending.kind === "workspace_recovery_inspect") {
    if (pending.executionId === null) return true;
    const execution = getExecution(ctx, pending.executionId);
    if (execution === undefined || isTerminalExecutionStatus(execution.status)) return true;
    if (isRpcError || genericError !== null) {
      await failExecution(ctx, execution.id, "workspace_recovery_failed");
      return true;
    }
    const stateValue = payload["state"];
    const state =
      typeof stateValue === "object" && stateValue !== null && !Array.isArray(stateValue)
        ? (stateValue as Record<string, unknown>)
        : null;
    const kind = state === null ? "" : (stringField(state, "kind") ?? "");
    const reason = state === null ? null : stringField(state, "reason");
    if (kind === "recoverable") {
      updateIntent(ctx, execution.id, { _watchPhase: "recovery_restore" });
      await continueWatch(ctx, execution.id);
    } else if (kind === "unavailable" && reason === "workspace_not_archived") {
      await completeWatchFetch(ctx, execution.id);
    } else {
      await failExecution(ctx, execution.id, "workspace_recovery_failed");
    }
    return true;
  }

  if (pending.kind === "workspace_recovery_restore") {
    if (pending.executionId === null) return true;
    const execution = getExecution(ctx, pending.executionId);
    if (execution === undefined || isTerminalExecutionStatus(execution.status)) return true;
    if (isRpcError || genericError !== null || acceptedFalse) {
      await failExecution(ctx, execution.id, "workspace_restore_failed");
      return true;
    }
    await completeWatchFetch(ctx, execution.id);
    return true;
  }

  if (pending.kind === ARCHIVE_RPC_KIND) {
    if (pending.executionId === null) return true;
    // An older daemon answers an unknown request with rpc_error; treat
    // every rejection as final (warning only, the run is unaffected).
    const rejected =
      isRpcError || genericError !== null || acceptedFalse || payload["success"] === false;
    recordArchiveResponse(
      ctx,
      pending.executionId,
      rejected
        ? {
            ok: false,
            error: genericError ?? (isRpcError ? "rpc_error" : "daemon request rejected"),
          }
        : { ok: true },
      daemonId,
    );
    return true;
  }

  if (pending.kind === CANCEL_RPC_KIND) {
    if (pending.executionId === null) return true;
    // Any answer is final: ok -> done; rpc_error/error -> failed + warn.
    const rejected =
      isRpcError ||
      genericError !== null ||
      acceptedFalse ||
      payload["ok"] === false ||
      payload["success"] === false;
    recordCancelResponse(
      ctx,
      pending.executionId,
      rejected
        ? {
            ok: false,
            error: genericError ?? (isRpcError ? "rpc_error" : "daemon request rejected"),
          }
        : { ok: true },
      daemonId,
    );
    runWorkspaceArchives(ctx, daemonId);
    return true;
  }

  // Optional daemon project catalog: the waiting caller consumes the
  // response from session.handleFrame; the persisted row is only the
  // generation/reply bookkeeping and has no execution side effects.
  if (ephemeral) return true;

  if (pending.kind === "send_agent_message") {
    if (pending.executionId !== null) {
      const execution = getExecution(ctx, pending.executionId);
      if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
        if (isRpcError || genericError !== null || acceptedFalse) {
          if (execution.launchIntent._agentStarted !== true) {
            await failExecution(ctx, execution.id, genericError ?? "agent_message_failed");
          }
        } else {
          markExecutionRunning(ctx, execution);
        }
      }
    }
    return true;
  }

  if (isRpcError || genericError !== null || acceptedFalse) {
    ctx.log("warn", "rpc.failed", {
      daemonId,
      requestId,
      kind: pending.kind,
      error: genericError ?? "daemon request rejected",
    });
  }
  return true;
}
