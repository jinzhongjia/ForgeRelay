import type { HubContext } from "../hub/context";
import { formatHubComment } from "../hub/comment-format";
import {
  failureReference,
  reportFailure,
  shouldCorrelateFailure,
  withReference,
  type FailureKind,
} from "../failures";
import { verifyCompletionToken } from "./completion";
import { getAgentSessionById, sessionActiveExecutionIds } from "./sessions";
import {
  finishExecution,
  getExecution,
  isTerminalExecutionStatus,
  recordExecutionActivity,
} from "./lifecycle";

// Execution completion MCP endpoint (plan §5): JSON-RPC 2.0 over HTTP POST
// at /agent-executions/{executionId}/mcp, Bearer = completion token.
// Methods: initialize, notifications/initialized, tools/list, tools/call
// with tools `reply` and `finish_execution`. Ported in shape from upstream
// `.reference/hub/src/execution-capabilities/server.ts` (which serves the
// same tools through the MCP SDK; ForgeRelay implements the stateless
// JSON-RPC subset directly, per plan §5).

/** Supported MCP protocol versions, newest first (F6). */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const MCP_PROTOCOL_VERSION_FALLBACK = MCP_PROTOCOL_VERSIONS[0] as string;

export const MCP_SERVER_INFO = { name: "forge-relay", version: "1.0.0" } as const;

/** F22: at most 5 reply calls per execution, 20,000 chars per reply body. */
export const MCP_MAX_REPLIES_PER_EXECUTION = 5;
export const MCP_MAX_REPLY_CHARS = 20_000;

export const REPLY_TOOL = {
  name: "reply",
  description: "Sends a reply to the conversation that triggered this execution.",
  inputSchema: {
    type: "object",
    properties: { body: { type: "string", minLength: 1 } },
    required: ["body"],
    additionalProperties: false,
  },
} as const;

export const FINISH_EXECUTION_TOOL = {
  name: "finish_execution",
  description: "Completes this execution and records its optional summary.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["succeeded", "failed"] },
      summary: { type: "string" },
    },
    required: ["status", "summary"],
    additionalProperties: false,
  },
} as const;

export const EXECUTION_TOOLS = [REPLY_TOOL, FINISH_EXECUTION_TOOL];

/** Session-scoped MCP tools require the executionId supplied with each prompt turn. */
export const SESSION_EXECUTION_TOOLS = EXECUTION_TOOLS.map((tool) => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      executionId: {
        type: "string",
        description: "Execution ID supplied with the request prompt.",
      },
    },
    required: [...tool.inputSchema.required, "executionId"],
  },
}));

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? undefined;
  if (header === undefined) return undefined;
  const match = /^Bearer ([^\s]+)$/u.exec(header);
  return match?.[1];
}

function jsonRpcResult(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function jsonRpcError(id: unknown, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status: 200 },
  );
}

function toolSuccess(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text }] };
}

function toolFailure(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError: true };
}

/** Fixed user-visible copy for reply delivery; never upstream text or stack. */
function replyFailureMessage(kind: FailureKind, reference: string): string {
  let message: string;
  switch (kind) {
    case "authentication":
      message = "Output delivery failed because GitHub authentication failed.";
      break;
    case "forbidden":
      message =
        "Output delivery failed because the GitHub App does not have permission to comment on this issue or pull request.";
      break;
    case "notFound":
      message = "Output delivery failed because the target issue or pull request was not found.";
      break;
    case "conflict":
      message =
        "Output delivery failed because GitHub reports a conflicting state for this issue or pull request.";
      break;
    case "validation":
      message = "Output delivery failed because GitHub rejected the comment.";
      break;
    case "rateLimited":
      message = "Output delivery failed because GitHub rate limited the request.";
      break;
    case "network":
      message = "Output delivery failed because GitHub could not be reached.";
      break;
    case "timeout":
      message = "Output delivery failed because the GitHub request timed out.";
      break;
    case "upstreamUnavailable":
      message = "Output delivery failed because GitHub is unavailable.";
      break;
    case "internal":
      message = "Output delivery failed.";
      break;
  }
  return shouldCorrelateFailure(kind) ? withReference(message, reference) : message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RunTargetRow {
  id: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
}

export async function handleMcp(
  ctx: HubContext,
  executionId: string,
  request: Request,
): Promise<Response> {
  const token = bearerToken(request);
  const execution = getExecution(ctx, executionId);
  if (
    execution === undefined ||
    token === undefined ||
    !(await verifyCompletionToken(token, execution.completionTokenHash))
  ) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  // Issue #29: an authenticated Hub MCP call is activity (throttled;
  // a no-op once the execution is terminal).
  recordExecutionActivity(ctx, executionId);

  let body: JsonRpcRequest;
  try {
    body = (await request.json()) as JsonRpcRequest;
  } catch {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      },
      { status: 400 },
    );
  }

  const method = typeof body.method === "string" ? body.method : "";
  const id = body.id ?? null;
  const params = isRecord(body.params) ? body.params : {};

  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize": {
      // F6: echo the client's version when supported, else the newest.
      const requested = params["protocolVersion"];
      const protocolVersion =
        typeof requested === "string" && MCP_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_PROTOCOL_VERSION_FALLBACK;
      return jsonRpcResult(id, {
        protocolVersion,
        serverInfo: { name: MCP_SERVER_INFO.name, version: MCP_SERVER_INFO.version },
        capabilities: { tools: {} },
      });
    }
    case "tools/list":
      return jsonRpcResult(id, { tools: EXECUTION_TOOLS });
    case "tools/call":
      return jsonRpcResult(id, await callTool(ctx, executionId, params));
    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleSessionMcp(
  ctx: HubContext,
  sessionId: string,
  request: Request,
): Promise<Response> {
  const token = bearerToken(request);
  const session = getAgentSessionById(ctx, sessionId);
  if (
    session === undefined ||
    token === undefined ||
    !(await verifyCompletionToken(token, session.capabilityTokenHash))
  ) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: JsonRpcRequest;
  try {
    body = (await request.json()) as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, "Parse error");
  }

  const method = typeof body.method === "string" ? body.method : "";
  const id = body.id ?? null;
  const params = isRecord(body.params) ? body.params : {};

  // Issue #29: an authenticated session MCP call is activity. Session-
  // level calls touch every live execution in the session; tools/call
  // touches only the execution it targets (below).
  if (method !== "tools/call") {
    for (const liveId of sessionActiveExecutionIds(ctx, sessionId)) {
      recordExecutionActivity(ctx, liveId);
    }
  }

  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize": {
      const requested = params["protocolVersion"];
      const protocolVersion =
        typeof requested === "string" && MCP_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_PROTOCOL_VERSION_FALLBACK;
      return jsonRpcResult(id, {
        protocolVersion,
        serverInfo: { name: MCP_SERVER_INFO.name, version: MCP_SERVER_INFO.version },
        capabilities: { tools: {} },
      });
    }
    case "tools/list":
      return jsonRpcResult(id, { tools: SESSION_EXECUTION_TOOLS });
    case "tools/call": {
      const name = typeof params["name"] === "string" ? params["name"] : "";
      const args = isRecord(params["arguments"]) ? params["arguments"] : {};
      const executionId = typeof args["executionId"] === "string" ? args["executionId"] : "";
      if (executionId === "") {
        return jsonRpcResult(id, toolFailure("A valid executionId is required"));
      }
      const execution = getExecution(ctx, executionId);
      if (
        execution === undefined ||
        execution.agentSessionId !== sessionId ||
        isTerminalExecutionStatus(execution.status)
      ) {
        return jsonRpcResult(id, toolFailure("Execution is not live in this agent session"));
      }
      recordExecutionActivity(ctx, executionId);
      const { executionId: _executionId, ...rest } = args;
      return jsonRpcResult(id, await callTool(ctx, executionId, { name, arguments: rest }));
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function callTool(
  ctx: HubContext,
  executionId: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined) return toolFailure("Execution not found");
  if (isTerminalExecutionStatus(execution.status)) {
    return toolFailure("Execution is not live");
  }

  const name = typeof params["name"] === "string" ? params["name"] : "";
  const args = isRecord(params["arguments"]) ? params["arguments"] : {};

  if (name === "reply") {
    // Task contract is { body }; upstream's reply tool calls the same text
    // `content`, accepted here as a compatible alias.
    const replyBody = typeof args["body"] === "string" ? args["body"] : args["content"];
    if (typeof replyBody !== "string" || replyBody === "") {
      return toolFailure("Invalid arguments for tool: reply requires a non-empty body");
    }
    // F22: per-execution reply limits — over the limit is a tool error.
    if (replyBody.length > MCP_MAX_REPLY_CHARS) {
      return toolFailure(
        `Invalid arguments for tool: reply body exceeds ${MCP_MAX_REPLY_CHARS} characters`,
      );
    }
    const replyCount =
      typeof execution.launchIntent._replyCount === "number"
        ? execution.launchIntent._replyCount
        : 0;
    if (replyCount >= MCP_MAX_REPLIES_PER_EXECUTION) {
      return toolFailure(
        `Reply limit reached for this execution (max ${MCP_MAX_REPLIES_PER_EXECUTION} replies)`,
      );
    }
    const run = ctx.sql.one<RunTargetRow>(
      "SELECT id, repo_full_name, installation_id, item_number FROM trigger_runs WHERE id = ?",
      execution.runId,
    );
    if (run === undefined || run.item_number === null) {
      return toolFailure("Execution has no issue or pull request to reply to");
    }
    try {
      await ctx.github.createComment(
        run.installation_id,
        run.repo_full_name,
        run.item_number,
        formatHubComment(replyBody, {
          kind: "in_progress",
          runId: run.id,
          executionId,
          publicUrl: ctx.publicUrl,
        }),
      );
    } catch (error) {
      const reference = failureReference(ctx.randomBytes);
      const report = reportFailure(error, {
        log: ctx.log,
        event: "execution_mcp.reply_failed",
        reference,
        fields: { executionId, runId: run.id },
      });
      return toolFailure(replyFailureMessage(report.kind, report.reference));
    }
    // Count only replies that were actually posted (F22).
    const merged = { ...execution.launchIntent, _replyCount: replyCount + 1 };
    ctx.sql.run(
      "UPDATE executions SET launch_intent = ? WHERE id = ?",
      JSON.stringify(merged),
      executionId,
    );
    return toolSuccess("Output sent");
  }

  if (name === "finish_execution") {
    const status = args["status"];
    const summary = args["summary"];
    if (status !== "succeeded" && status !== "failed") {
      return toolFailure(
        "Invalid arguments for tool: finish_execution requires status succeeded or failed",
      );
    }
    if (typeof summary !== "string") {
      return toolFailure("Invalid arguments for tool: finish_execution requires a summary");
    }
    try {
      await finishExecution(ctx, executionId, status, summary);
    } catch {
      return toolFailure("Execution could not be finished.");
    }
    const current = getExecution(ctx, executionId);
    if (current !== undefined && current.status === status) {
      return toolSuccess("Execution finished");
    }
    return toolFailure("Execution could not be finished because its state changed.");
  }

  return toolFailure(`Tool ${name} not found`);
}

/** Alias. */
export const handleExecutionMcp = handleMcp;
