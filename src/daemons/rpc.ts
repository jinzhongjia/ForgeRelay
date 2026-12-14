import type { HubContext } from "../hub/context";
import { getDaemonRow } from "./enrollment";
import { decryptLeaseToken, getLease } from "../executions/leases";
import {
  buildExecutionCapabilityMcpServer,
  deriveCompletionToken,
} from "../executions/completion";
import {
  failExecution,
  getExecution,
  isTerminalExecutionStatus,
  type ExecutionRecord,
} from "../executions/lifecycle";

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
      if (key === "GH_TOKEN" || key === "GITHUB_TOKEN") continue;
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
export function isToolPolicyUnsupported(
  message: string,
  code: unknown,
  provider: string,
): boolean {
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

function clampTitle(title: string): string {
  return title.slice(0, AGENT_TITLE_MAX_CHARS).trim();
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
  const agent =
    typeof intent.agent === "object" && intent.agent !== null ? intent.agent : {};
  const provider = typeof agent["provider"] === "string" ? agent["provider"] : "";
  const token = await leaseTokenFor(ctx, executionId);
  const completionToken = await deriveCompletionToken(ctx.secrets.completionSecret, executionId);
  const mcpServers = {
    hub: buildExecutionCapabilityMcpServer({
      executionId,
      completionToken,
      publicBaseUrl: ctx.publicUrl,
    }),
  };
  const config: Record<string, unknown> = {
    provider,
    title: clampTitle(
      typeof intent.title === "string" && intent.title.trim() !== ""
        ? intent.title
        : "Hub agent",
    ),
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
  if (token !== null) {
    env["GH_TOKEN"] = token;
    env["GITHUB_TOKEN"] = token;
  }
  const message: Record<string, unknown> = {
    type: "create_agent_request",
    idempotencyKey:
      options?.withoutToolPolicy === true ? `${executionId}:without-tool-policy` : executionId,
    config,
    env,
  };
  if (intent.worktree !== undefined) message["worktree"] = intent.worktree;
  // Default false (upstream step `background` defaults to false); only an
  // explicit true hides the agent in the Paseo UI.
  message["background"] = intent.background === true;
  return sendRpc(ctx, execution.daemonId, "create_agent", message, executionId);
}

/** Alias. */
export const resendCreateAgent = sendCreateAgentRequest;

/**
 * Fixed instruction block appended to every delivered agent prompt (Fix 5):
 * without it agents do not know about the Hub MCP tools and completions end
 * with the generic "agent finished without calling finish_execution".
 * Kept in this one exported function so the wording is easy to edit.
 */
export function hubToolInstructions(
  repo: string,
  itemNumber: number | null | undefined,
): string {
  const task =
    repo !== ""
      ? itemNumber !== null && itemNumber !== undefined
        ? `${repo}#${itemNumber}`
        : repo
      : "this task";
  return [
    "---",
    `You are running as a ForgeRelay Hub task for ${task}. When you are done, call the \`finish_execution\` tool on the \`hub\` MCP server with status "succeeded" or "failed" and a one-paragraph summary (include the PR URL if you opened one). Use the \`reply\` tool only if you need to post an intermediate comment on the issue/PR.`,
  ].join("\n");
}

/** Append {@link hubToolInstructions} unless the prompt already carries it. */
export function withHubToolInstructions(
  prompt: string,
  repo: string,
  itemNumber: number | null | undefined,
): string {
  if (prompt.includes("You are running as a ForgeRelay Hub task")) return prompt;
  return `${prompt}\n\n${hubToolInstructions(repo, itemNumber)}`;
}

/**
 * Send the rendered step prompt to a created agent
 * (`send_agent_message_request`, messageId = executionId for dedupe;
 * upstream AgentSessions.deliver sends the prompt this way, never inside
 * create_agent_request).
 */
export function sendAgentPrompt(
  ctx: HubContext,
  executionId: string,
): string | null {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined || isTerminalExecutionStatus(execution.status)) return null;
  if (execution.agentId === null) return null;
  const prompt = execution.launchIntent.prompt;
  if (typeof prompt !== "string" || prompt === "") return null;
  // Resolve repo#number for the fixed Hub-tools block: the launch intent
  // carries them (dispatcher), with the trigger_runs row as fallback.
  let repo = typeof execution.launchIntent.repo === "string" ? execution.launchIntent.repo : "";
  let itemNumber: number | null =
    typeof execution.launchIntent.itemNumber === "number" ? execution.launchIntent.itemNumber : null;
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
  const text = withHubToolInstructions(prompt, repo, itemNumber);
  return sendRpc(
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
}

/** Alias. */
export const sendPromptMessage = sendAgentPrompt;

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
  const alreadyWithoutToolPolicy =
    storedKey !== null && storedKey.endsWith(":without-tool-policy");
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

  const updated = ctx.sql.run(
    "UPDATE pending_rpcs SET status = 'answered', response = ? WHERE request_id = ? AND status = 'sent'",
    JSON.stringify(payload),
    requestId,
  );
  if (updated.changes === 0) return false;

  const genericError =
    typeof payload["error"] === "string" && payload["error"] !== "" ? payload["error"] : null;
  const acceptedFalse = payload["accepted"] === false;
  const isRpcError = type === "rpc_error";
  const isCreateFailed =
    type === "status" && payload["status"] === "agent_create_failed";

  if (pending.kind === "create_agent") {
    if (isCreateFailed) {
      await handleCreateFailure(ctx, pending, payload, genericError);
      return true;
    }
    if (isRpcError || genericError !== null || acceptedFalse) {
      if (pending.executionId !== null) {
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
        const execution = getExecution(ctx, pending.executionId);
        if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
          await failExecution(ctx, execution.id, "agent_create_failed");
        }
      }
      return true;
    }
    const workspaceId = agent === null ? null : stringField(agent, "workspaceId");
    ctx.sql.run(
      "UPDATE executions SET agent_id = ?, workspace_id = COALESCE(?, workspace_id), updated_at = ? WHERE id = ?",
      agentId,
      workspaceId,
      ctx.now(),
      pending.executionId,
    );
    const execution = getExecution(ctx, pending.executionId);
    if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
      sendAgentPrompt(ctx, execution.id);
    }
    return true;
  }

  if (pending.kind === "send_agent_message") {
    if (pending.executionId !== null) {
      const execution = getExecution(ctx, pending.executionId);
      if (execution !== undefined && !isTerminalExecutionStatus(execution.status)) {
        if (isRpcError || genericError !== null || acceptedFalse) {
          if (execution.launchIntent._agentStarted !== true) {
            await failExecution(
              ctx,
              execution.id,
              genericError ?? "agent_message_failed",
            );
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
