import type { HubContext } from "../hub/context";
import { formatHubComment } from "../hub/comment-format";
import { githubLocaleOf } from "../i18n/preferences";
import {
  failureReference,
  reportFailure,
  shouldCorrelateFailure,
  withReference,
  type FailureKind,
} from "../failures";
import { verifyCompletionToken } from "./completion";
import { intentAllowsCiRerun, rerunFailedCi } from "./ci-rerun";
import { validateOutput, type OutputSchema } from "../config/output-schema";
import { getAgentSessionById, sessionActiveExecutionIds } from "./sessions";
import {
  finishExecution,
  getExecution,
  isTerminalExecutionStatus,
  recordExecutionActivity,
} from "./lifecycle";
import {
  MCP_LEGACY_PROTOCOL_VERSIONS,
  MCP_MODERN_CACHE_SCOPE,
  MCP_MODERN_CACHE_TTL_MS,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION_FALLBACK as LEGACY_FALLBACK,
  MCP_SERVER_INFO,
  decorateModernResult,
  isRecord,
  negotiateLegacyProtocolVersion,
  selectProtocolEra,
  validateModernRequest,
  type ModernRequest,
} from "./mcp-protocol";

export { MCP_SERVER_INFO };

// Execution completion MCP endpoint (plan §5): JSON-RPC 2.0 over HTTP POST
// at /agent-executions/{executionId}/mcp, Bearer = completion token.
// Methods: initialize, notifications/initialized, tools/list, tools/call
// with tools `reply` and `finish_execution`. Ported in shape from upstream
// `.reference/hub/src/execution-capabilities/server.ts` (which serves the
// same tools through the MCP SDK; ForgeRelay implements the stateless
// JSON-RPC subset directly, per plan §5).
//
// Issue #4: the same routes also serve MCP protocol 2026-07-28 beside the
// legacy versions. Authentication always runs first; era selection and
// validation live in mcp-protocol.ts; both eras share callTool.

/** Supported legacy MCP protocol versions, newest first (F6). */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = MCP_LEGACY_PROTOCOL_VERSIONS;

export const MCP_PROTOCOL_VERSION_FALLBACK = LEGACY_FALLBACK;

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

export const RERUN_FAILED_CI_TOOL = {
  name: "rerun_failed_ci",
  description:
    "Asks the Hub to re-run the failed jobs of this execution's failed PR CI workflow run once; only available when the step sets rerun_failed_ci.",
  inputSchema: {
    type: "object",
    properties: {},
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

export const SESSION_RERUN_FAILED_CI_TOOL = {
  ...RERUN_FAILED_CI_TOOL,
  inputSchema: {
    type: "object",
    properties: {
      executionId: {
        type: "string",
        description: "Execution ID supplied with the request prompt.",
      },
    },
    required: ["executionId"],
    additionalProperties: false,
  },
} as const;

const SESSION_OUTPUT_TOOL_PROPERTY = {
  type: "object",
  description:
    "Optional structured output for an execution whose step declares output.schema; the exact schema is in the task prompt.",
} as const;

function frozenOutputSchema(
  intent: Readonly<Record<string, unknown>> | undefined,
): OutputSchema | undefined {
  if (intent === undefined) return undefined;
  const schema = intent["outputSchema"];
  return isRecord(schema) ? (schema as OutputSchema) : undefined;
}

function finishExecutionToolForSchema(schema: OutputSchema | undefined): unknown {
  if (schema === undefined) return FINISH_EXECUTION_TOOL;
  return {
    ...FINISH_EXECUTION_TOOL,
    description:
      "Completes this execution and records its summary; status succeeded requires output matching this step's output schema.",
    inputSchema: {
      ...FINISH_EXECUTION_TOOL.inputSchema,
      properties: {
        ...FINISH_EXECUTION_TOOL.inputSchema.properties,
        output: schema,
      },
    },
  };
}

function executionToolsForLaunchIntent(
  intent: Readonly<Record<string, unknown>> | undefined,
): readonly unknown[] {
  const schema = frozenOutputSchema(intent);
  const base =
    schema === undefined
      ? EXECUTION_TOOLS
      : EXECUTION_TOOLS.map((tool) =>
          tool.name === "finish_execution" ? finishExecutionToolForSchema(schema) : tool,
        );
  return intent !== undefined && intentAllowsCiRerun(intent)
    ? [...base, RERUN_FAILED_CI_TOOL]
    : base;
}

function sessionToolsFor(ctx: HubContext, sessionId: string): readonly unknown[] {
  const liveExecutions = sessionActiveExecutionIds(ctx, sessionId)
    .map((executionId) => getExecution(ctx, executionId))
    .filter((execution) => execution !== undefined);
  const hasRerun = liveExecutions.some((execution) => intentAllowsCiRerun(execution.launchIntent));
  const hasSchema = liveExecutions.some(
    (execution) => frozenOutputSchema(execution.launchIntent) !== undefined,
  );
  const base =
    hasSchema === false
      ? SESSION_EXECUTION_TOOLS
      : SESSION_EXECUTION_TOOLS.map((tool) =>
          tool.name === "finish_execution"
            ? {
                ...tool,
                description:
                  "Completes the targeted execution and records its summary; when the step declares an output schema, output is required for succeeded and its exact schema is in the task prompt.",
                inputSchema: {
                  ...tool.inputSchema,
                  properties: {
                    ...tool.inputSchema.properties,
                    output: SESSION_OUTPUT_TOOL_PROPERTY,
                  },
                },
              }
            : tool,
        );
  return hasRerun ? [...base, SESSION_RERUN_FAILED_CI_TOOL] : base;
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
  return jsonRpcErrorResponse(200, id, code, message);
}

function jsonRpcErrorResponse(
  status: number,
  id: unknown,
  code: number,
  message: string,
  extra: { data?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Response {
  const error: Record<string, unknown> = { code, message };
  if (extra.data !== undefined) error.data = extra.data;
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error },
    { status, ...(extra.headers === undefined ? {} : { headers: extra.headers }) },
  );
}

function modernResult(id: string | number, result: Record<string, unknown>): Response {
  return jsonRpcResult(id, decorateModernResult(result));
}

function methodNotAllowedResponse(): Response {
  return jsonRpcErrorResponse(405, null, -32600, "Method not allowed", {
    headers: { Allow: "POST" },
  });
}

function legacyEnvelope(body: unknown): {
  method: string;
  id: unknown;
  params: Record<string, unknown>;
} {
  if (!isRecord(body)) return { method: "", id: null, params: {} };
  const method = typeof body.method === "string" ? body.method : "";
  const id = body.id ?? null;
  const params = isRecord(body.params) ? body.params : {};
  return { method, id, params };
}

function validateModernForRequest(
  ctx: HubContext,
  request: Request,
  body: unknown,
): ReturnType<typeof validateModernRequest> {
  return validateModernRequest({
    publicUrl: ctx.publicUrl,
    originHeader: request.headers.get("origin"),
    protocolVersionHeader: request.headers.get("mcp-protocol-version"),
    methodHeader: request.headers.get("mcp-method"),
    nameHeader: request.headers.get("mcp-name"),
    body,
  });
}

function modernValidationError(
  error: Extract<ReturnType<typeof validateModernRequest>, { kind: "error" }>,
): Response {
  return jsonRpcErrorResponse(error.status, error.id, error.code, error.message, {
    ...(error.data === undefined ? {} : { data: error.data }),
  });
}

function modernDiscoverResult(): Record<string, unknown> {
  return {
    supportedVersions: [MCP_MODERN_PROTOCOL_VERSION],
    capabilities: { tools: {} },
    ttlMs: MCP_MODERN_CACHE_TTL_MS,
    cacheScope: MCP_MODERN_CACHE_SCOPE,
  };
}

function modernToolsListResult(tools: unknown): Record<string, unknown> {
  return {
    tools,
    ttlMs: MCP_MODERN_CACHE_TTL_MS,
    cacheScope: MCP_MODERN_CACHE_SCOPE,
  };
}

function legacyInitializeResult(params: Record<string, unknown>): Record<string, unknown> {
  const protocolVersion = negotiateLegacyProtocolVersion(params["protocolVersion"]);
  return {
    protocolVersion,
    serverInfo: { name: MCP_SERVER_INFO.name, version: MCP_SERVER_INFO.version },
    capabilities: { tools: {} },
  };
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

interface RunTargetRow {
  id: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
}

interface ToolOutcome {
  result: Record<string, unknown>;
  /** Name of an unknown tool in the modern era, null for normal tool results. */
  unknownTool: string | null;
}

function toolOutcome(result: Record<string, unknown>): ToolOutcome {
  return { result, unknownTool: null };
}

async function handleModernExecution(
  ctx: HubContext,
  executionId: string,
  request: ModernRequest,
): Promise<Response> {
  switch (request.method) {
    case "server/discover":
      return modernResult(request.id, modernDiscoverResult());
    case "tools/list": {
      const execution = getExecution(ctx, executionId);
      return modernResult(
        request.id,
        modernToolsListResult(executionToolsForLaunchIntent(execution?.launchIntent)),
      );
    }
    case "tools/call": {
      const outcome = await callTool(ctx, executionId, request.params);
      if (outcome.unknownTool !== null) {
        return jsonRpcErrorResponse(
          200,
          request.id,
          -32602,
          `Tool ${outcome.unknownTool} not found`,
        );
      }
      return modernResult(request.id, outcome.result);
    }
    default:
      return jsonRpcErrorResponse(404, request.id, -32601, `Method not found: ${request.method}`);
  }
}

async function handleModernSession(
  ctx: HubContext,
  sessionId: string,
  request: ModernRequest,
): Promise<Response> {
  switch (request.method) {
    case "server/discover":
      return modernResult(request.id, modernDiscoverResult());
    case "tools/list":
      return modernResult(request.id, modernToolsListResult(sessionToolsFor(ctx, sessionId)));
    case "tools/call": {
      const outcome = await invokeSessionTool(ctx, sessionId, request.params);
      if (outcome.unknownTool !== null) {
        return jsonRpcErrorResponse(
          200,
          request.id,
          -32602,
          `Tool ${outcome.unknownTool} not found`,
        );
      }
      return modernResult(request.id, outcome.result);
    }
    default:
      return jsonRpcErrorResponse(404, request.id, -32601, `Method not found: ${request.method}`);
  }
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
  if (request.method !== "POST") return methodNotAllowedResponse();
  // Issue #29: an authenticated Hub MCP call is activity (throttled;
  // a no-op once the execution is terminal). 405 responses above are not
  // activity.
  recordExecutionActivity(ctx, executionId);

  let body: unknown;
  try {
    body = await request.json();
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

  const protocolHeader = request.headers.get("mcp-protocol-version");
  if (selectProtocolEra(protocolHeader, body) === "modern") {
    const validated = validateModernForRequest(ctx, request, body);
    if (validated.kind === "error") return modernValidationError(validated);
    if (validated.kind === "notification") return new Response(null, { status: 202 });
    return handleModernExecution(ctx, executionId, validated);
  }

  const envelope = legacyEnvelope(body);
  const method = envelope.method;
  const id = envelope.id;
  const params = envelope.params;

  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize":
      // F6: echo the client's version when supported, else the newest.
      return jsonRpcResult(id, legacyInitializeResult(params));
    case "tools/list":
      return jsonRpcResult(id, {
        tools: executionToolsForLaunchIntent(execution.launchIntent),
      });
    case "tools/call": {
      const outcome = await callTool(ctx, executionId, params);
      return jsonRpcResult(id, outcome.result);
    }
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
  if (request.method !== "POST") return methodNotAllowedResponse();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error");
  }

  const envelope = legacyEnvelope(body);
  const method = envelope.method;
  const id = envelope.id;
  const params = envelope.params;

  // Issue #29: an authenticated session MCP call is activity. Session-
  // level calls touch every live execution in the session; tools/call
  // touches only the execution it targets (below).
  if (method !== "tools/call") {
    for (const liveId of sessionActiveExecutionIds(ctx, sessionId)) {
      recordExecutionActivity(ctx, liveId);
    }
  }

  const protocolHeader = request.headers.get("mcp-protocol-version");
  if (selectProtocolEra(protocolHeader, body) === "modern") {
    const validated = validateModernForRequest(ctx, request, body);
    if (validated.kind === "error") return modernValidationError(validated);
    if (validated.kind === "notification") return new Response(null, { status: 202 });
    return handleModernSession(ctx, sessionId, validated);
  }

  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize":
      return jsonRpcResult(id, legacyInitializeResult(params));
    case "tools/list":
      return jsonRpcResult(id, { tools: sessionToolsFor(ctx, sessionId) });
    case "tools/call": {
      const outcome = await invokeSessionTool(ctx, sessionId, params);
      return jsonRpcResult(id, outcome.result);
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function invokeSessionTool(
  ctx: HubContext,
  sessionId: string,
  params: Record<string, unknown>,
): Promise<ToolOutcome> {
  const name = typeof params["name"] === "string" ? params["name"] : "";
  const args = isRecord(params["arguments"]) ? params["arguments"] : {};
  const executionId = typeof args["executionId"] === "string" ? args["executionId"] : "";
  if (executionId === "") {
    return toolOutcome(toolFailure("A valid executionId is required"));
  }
  const execution = getExecution(ctx, executionId);
  if (
    execution === undefined ||
    execution.agentSessionId !== sessionId ||
    isTerminalExecutionStatus(execution.status)
  ) {
    return toolOutcome(toolFailure("Execution is not live in this agent session"));
  }
  recordExecutionActivity(ctx, executionId);
  const { executionId: _executionId, ...rest } = args;
  return callTool(ctx, executionId, { name, arguments: rest });
}

async function callTool(
  ctx: HubContext,
  executionId: string,
  params: Record<string, unknown>,
): Promise<ToolOutcome> {
  const execution = getExecution(ctx, executionId);
  if (execution === undefined) return toolOutcome(toolFailure("Execution not found"));
  if (isTerminalExecutionStatus(execution.status)) {
    return toolOutcome(toolFailure("Execution is not live"));
  }

  const name = typeof params["name"] === "string" ? params["name"] : "";
  const args = isRecord(params["arguments"]) ? params["arguments"] : {};

  if (name === "rerun_failed_ci") {
    // The list is cosmetic: re-check this execution's frozen intent on every
    // call. Without the flag the tool is indistinguishable from an unknown tool.
    if (!intentAllowsCiRerun(execution.launchIntent)) {
      return { result: toolFailure(`Tool ${name} not found`), unknownTool: name };
    }
    const rawArguments = params["arguments"];
    if (rawArguments !== undefined && !isRecord(rawArguments)) {
      return toolOutcome(
        toolFailure("Invalid arguments for tool: rerun_failed_ci takes no arguments"),
      );
    }
    if (Object.keys(args).length > 0) {
      return toolOutcome(
        toolFailure("Invalid arguments for tool: rerun_failed_ci takes no arguments"),
      );
    }
    try {
      const outcome = await rerunFailedCi(ctx, executionId);
      return toolOutcome(outcome.ok ? toolSuccess(outcome.message) : toolFailure(outcome.message));
    } catch {
      return toolOutcome(toolFailure("CI re-run failed."));
    }
  }

  if (name === "reply") {
    // Task contract is { body }; upstream's reply tool calls the same text
    // `content`, accepted here as a compatible alias.
    const replyBody = typeof args["body"] === "string" ? args["body"] : args["content"];
    if (typeof replyBody !== "string" || replyBody === "") {
      return toolOutcome(
        toolFailure("Invalid arguments for tool: reply requires a non-empty body"),
      );
    }
    // F22: per-execution reply limits — over the limit is a tool error.
    if (replyBody.length > MCP_MAX_REPLY_CHARS) {
      return toolOutcome(
        toolFailure(
          `Invalid arguments for tool: reply body exceeds ${MCP_MAX_REPLY_CHARS} characters`,
        ),
      );
    }
    const replyCount =
      typeof execution.launchIntent._replyCount === "number"
        ? execution.launchIntent._replyCount
        : 0;
    if (replyCount >= MCP_MAX_REPLIES_PER_EXECUTION) {
      return toolOutcome(
        toolFailure(
          `Reply limit reached for this execution (max ${MCP_MAX_REPLIES_PER_EXECUTION} replies)`,
        ),
      );
    }
    const run = ctx.sql.one<RunTargetRow>(
      "SELECT id, repo_full_name, installation_id, item_number FROM trigger_runs WHERE id = ?",
      execution.runId,
    );
    if (run === undefined || run.item_number === null) {
      return toolOutcome(toolFailure("Execution has no issue or pull request to reply to"));
    }
    try {
      await ctx.github.createComment(
        run.installation_id,
        run.repo_full_name,
        run.item_number,
        formatHubComment(
          replyBody,
          {
            kind: "in_progress",
            runId: run.id,
            executionId,
            publicUrl: ctx.publicUrl,
          },
          githubLocaleOf(ctx.sql),
        ),
      );
    } catch (error) {
      const reference = failureReference(ctx.randomBytes);
      const report = reportFailure(error, {
        log: ctx.log,
        event: "execution_mcp.reply_failed",
        reference,
        fields: { executionId, runId: run.id },
      });
      return toolOutcome(toolFailure(replyFailureMessage(report.kind, report.reference)));
    }
    // Count only replies that were actually posted (F22).
    const merged = { ...execution.launchIntent, _replyCount: replyCount + 1 };
    ctx.sql.run(
      "UPDATE executions SET launch_intent = ? WHERE id = ?",
      JSON.stringify(merged),
      executionId,
    );
    return toolOutcome(toolSuccess("Output sent"));
  }

  if (name === "finish_execution") {
    const status = args["status"];
    const summary = args["summary"];
    if (status !== "succeeded" && status !== "failed") {
      return toolOutcome(
        toolFailure(
          "Invalid arguments for tool: finish_execution requires status succeeded or failed",
        ),
      );
    }
    if (typeof summary !== "string") {
      return toolOutcome(
        toolFailure("Invalid arguments for tool: finish_execution requires a summary"),
      );
    }
    const schema = frozenOutputSchema(execution.launchIntent);
    let output: unknown;
    if (schema !== undefined && status === "succeeded") {
      if (!Object.hasOwn(args, "output")) {
        return toolOutcome(
          toolFailure(
            "Invalid output for tool finish_execution: output is required when status is succeeded",
          ),
        );
      }
      const problems = validateOutput(schema, args["output"]);
      if (problems.length > 0) {
        return toolOutcome(
          toolFailure(`Invalid output for tool finish_execution: ${problems.join("; ")}`),
        );
      }
      output = args["output"];
    }
    try {
      await finishExecution(ctx, executionId, status, summary, output);
    } catch {
      return toolOutcome(toolFailure("Execution could not be finished."));
    }
    const current = getExecution(ctx, executionId);
    if (current !== undefined && current.status === status) {
      return toolOutcome(toolSuccess("Execution finished"));
    }
    return toolOutcome(toolFailure("Execution could not be finished because its state changed."));
  }

  return { result: toolFailure(`Tool ${name} not found`), unknownTool: name };
}

/** Alias. */
export const handleExecutionMcp = handleMcp;
