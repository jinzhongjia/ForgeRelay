import type { HubContext } from "../hub/context";
import { verifyCompletionToken } from "./completion";
import {
  ensureReplyMarker,
  finishExecution,
  getExecution,
  isTerminalExecutionStatus,
} from "./lifecycle";

// Execution completion MCP endpoint (plan §5): JSON-RPC 2.0 over HTTP POST
// at /agent-executions/{executionId}/mcp, Bearer = completion token.
// Methods: initialize, notifications/initialized, tools/list, tools/call
// with tools `reply` and `finish_execution`. Ported in shape from upstream
// `.reference/hub/src/execution-capabilities/server.ts` (which serves the
// same tools through the MCP SDK; ForgeRelay implements the stateless
// JSON-RPC subset directly, per plan §5).

export const MCP_PROTOCOL_VERSION_FALLBACK = "2025-03-26";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RunTargetRow {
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
      const protocolVersion =
        typeof params["protocolVersion"] === "string" && params["protocolVersion"] !== ""
          ? params["protocolVersion"]
          : MCP_PROTOCOL_VERSION_FALLBACK;
      return jsonRpcResult(id, {
        protocolVersion,
        serverInfo: { name: "forge-relay" },
        capabilities: { tools: {} },
      });
    }
    case "tools/list":
      return jsonRpcResult(id, { tools: EXECUTION_TOOLS });
    case "tools/call":
      return jsonRpcResult(
        id,
        await callTool(ctx, executionId, params),
      );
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
    const run = ctx.sql.one<RunTargetRow>(
      "SELECT repo_full_name, installation_id, item_number FROM trigger_runs WHERE id = ?",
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
        ensureReplyMarker(replyBody),
      );
    } catch {
      return toolFailure("Output delivery failed.");
    }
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
