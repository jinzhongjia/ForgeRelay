import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  EXECUTION_TOOLS,
  FINISH_EXECUTION_TOOL,
  SESSION_EXECUTION_TOOLS,
  handleMcp,
  handleSessionMcp,
} from "./mcp";
import { MCP_MODERN_PROTOCOL_VERSION } from "./mcp-protocol";
import { createAgentSession } from "./sessions";
import { deriveCompletionToken, hashCompletionToken } from "./completion";
import { createDispatcher } from "../daemons/dispatcher";
import type { Dispatcher } from "../daemons/types";

const SCHEMA = {
  type: "object",
  required: ["kind"],
  additionalProperties: false,
  properties: { kind: { type: "string", enum: ["question", "code"] } },
};

function seedRunAndStep(
  ctx: TestContext,
  executionId: string,
  options: { sessionId?: string; outputSchema?: unknown; executionStatus?: string } = {},
): void {
  const now = ctx.now();
  const runId = `run-${executionId}`;
  const stepId = `step-${executionId}`;
  const intent = {
    ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema } : {}),
  };
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-mcp', 1, 'fix', 'running', 'owner/repo', 42, 7, '{}', 'prompt', '{}', ?, ?, ?)",
    runId,
    `receipt-${executionId}`,
    now + 3_600_000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, 0, 'fix', ?, ?, ?, ?)",
    stepId,
    runId,
    executionId,
    options.executionStatus ?? "running",
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'daemon-mcp', ?, ?, ?, ?, ?, ?, ?)",
    executionId,
    runId,
    stepId,
    options.executionStatus ?? "running",
    options.sessionId ?? null,
    JSON.stringify(intent),
    "hash",
    now + 3_600_000,
    now,
    now,
  );
}

async function seedExecution(
  ctx: TestContext,
  executionId: string,
  outputSchema?: unknown,
): Promise<string> {
  const dispatcher = createDispatcher();
  (ctx as unknown as { dispatcher: Dispatcher }).dispatcher = dispatcher;
  seedRunAndStep(ctx, executionId, {
    ...(outputSchema !== undefined ? { outputSchema } : {}),
  });
  const token = await deriveCompletionToken(ctx.secrets.completionSecret, executionId);
  ctx.sql.run(
    "UPDATE executions SET completion_token_hash = ? WHERE id = ?",
    await hashCompletionToken(token),
    executionId,
  );
  return token;
}

function legacyRequest(token: string, path: string, body: unknown): Request {
  return new Request(`https://hub.test${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function modernRequest(token: string, path: string, body: Record<string, unknown>): Request {
  const method = String(body.method);
  const params = (body.params ?? {}) as Record<string, unknown>;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (method === "tools/call" && typeof params["name"] === "string") {
    headers["mcp-name"] = params["name"] as string;
  }
  return new Request(`https://hub.test${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function modernBody(method: string, params: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function finishOutputProperty(tool: Record<string, unknown> | undefined): unknown {
  if (tool === undefined) return undefined;
  const inputSchema = tool["inputSchema"];
  if (typeof inputSchema !== "object" || inputSchema === null) return undefined;
  const properties = (inputSchema as Record<string, unknown>)["properties"];
  if (typeof properties !== "object" || properties === null) return undefined;
  return (properties as Record<string, unknown>)["output"];
}

function toolResult(json: Record<string, unknown>): {
  text: string;
  isError?: boolean;
} {
  const result = json["result"] as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  return {
    text: result?.content?.[0]?.text ?? "",
    ...(result?.isError === true ? { isError: true } : {}),
  };
}

describe("MCP structured output (issue #23)", () => {
  it("execution endpoint embeds the frozen schema in tools/list and validates both eras", async () => {
    const ctx = makeTestContext();
    const executionId = "exec-output-1";
    const token = await seedExecution(ctx, executionId, SCHEMA);
    const path = `/agent-executions/${executionId}/mcp`;

    const legacyList = await handleMcp(
      ctx,
      executionId,
      legacyRequest(token, path, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    const legacyTools = (
      (await jsonOf(legacyList))["result"] as { tools: Array<Record<string, unknown>> }
    ).tools;
    const legacyFinish = legacyTools.find((tool) => tool["name"] === "finish_execution");
    expect(finishOutputProperty(legacyFinish)).toEqual(SCHEMA);

    const modernList = await handleMcp(
      ctx,
      executionId,
      modernRequest(token, path, modernBody("tools/list")),
    );
    const modernTools = (
      (await jsonOf(modernList))["result"] as { tools: Array<Record<string, unknown>> }
    ).tools;
    const modernFinish = modernTools.find((tool) => tool["name"] === "finish_execution");
    expect(finishOutputProperty(modernFinish)).toEqual(SCHEMA);

    for (const era of ["legacy", "modern"] as const) {
      const body = {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: { status: "succeeded", summary: "x", output: { kind: "bad" } },
        },
      };
      const response =
        era === "legacy"
          ? await handleMcp(ctx, executionId, legacyRequest(token, path, body))
          : await handleMcp(
              ctx,
              executionId,
              modernRequest(
                token,
                path,
                modernBody("tools/call", body["params"] as Record<string, unknown>),
              ),
            );
      const invalid = toolResult(await jsonOf(response));
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain("output.kind must be one of: question, code");
      const row = ctx.sql.one<{ status: string; output: string | null }>(
        "SELECT status, output FROM executions WHERE id = ?",
        executionId,
      );
      expect(row).toEqual({ status: "running", output: null });
    }
    const validResponse = await handleMcp(
      ctx,
      executionId,
      modernRequest(
        token,
        path,
        modernBody("tools/call", {
          name: "finish_execution",
          arguments: { status: "succeeded", summary: "done", output: { kind: "question" } },
        }),
      ),
    );
    expect(toolResult(await jsonOf(validResponse)).isError).toBeUndefined();
    const stored = ctx.sql.one<{ status: string; output: string | null }>(
      "SELECT status, output FROM executions WHERE id = ?",
      executionId,
    );
    expect(stored?.status).toBe("succeeded");
    expect(JSON.parse(stored?.output ?? "null")).toEqual({ kind: "question" });
  });

  it("failed status needs no output and ignores a supplied output", async () => {
    const ctx = makeTestContext();
    const executionId = "exec-output-fail";
    const token = await seedExecution(ctx, executionId, SCHEMA);
    const response = await handleMcp(
      ctx,
      executionId,
      legacyRequest(token, `/agent-executions/${executionId}/mcp`, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: { status: "failed", summary: "oops", output: { nope: true } },
        },
      }),
    );
    expect(toolResult(await jsonOf(response)).isError).toBeUndefined();
    const row = ctx.sql.one<{ status: string; output: string | null }>(
      "SELECT status, output FROM executions WHERE id = ?",
      executionId,
    );
    expect(row).toEqual({ status: "failed", output: null });
  });

  it("steps without a schema keep exact tools/response behavior and ignore an output argument", async () => {
    const ctx = makeTestContext();
    const executionId = "exec-no-schema";
    const token = await seedExecution(ctx, executionId);
    const path = `/agent-executions/${executionId}/mcp`;
    const list = await handleMcp(
      ctx,
      executionId,
      legacyRequest(token, path, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    const tools = ((await jsonOf(list))["result"] as { tools: unknown[] }).tools;
    expect(JSON.stringify(tools)).toBe(JSON.stringify(EXECUTION_TOOLS));
    expect(JSON.stringify(tools[1])).toBe(JSON.stringify(FINISH_EXECUTION_TOOL));

    const response = await handleMcp(
      ctx,
      executionId,
      legacyRequest(token, path, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: {
            status: "succeeded",
            summary: "ignored extra",
            output: { anything: true },
          },
        },
      }),
    );
    expect(toolResult(await jsonOf(response))).toEqual({ text: "Execution finished" });
    expect(
      ctx.sql.one<{ status: string; output: string | null }>(
        "SELECT status, output FROM executions WHERE id = ?",
        executionId,
      ),
    ).toEqual({ status: "succeeded", output: null });
  });

  it("session endpoint exposes a generic optional output only while a live execution has a schema", async () => {
    const ctx = makeTestContext();
    const sessionId = "session-output";
    const sessionToken = await deriveCompletionToken(
      ctx.secrets.completionSecret,
      `session:${sessionId}`,
    );
    createAgentSession(ctx, {
      id: sessionId,
      projectId: "project-mcp",
      continuationKey: "output",
      daemonId: "daemon-mcp",
      compatibility: "fp",
      capabilityTokenHash: await hashCompletionToken(sessionToken),
    });
    const executionId = "exec-session-output";
    seedRunAndStep(ctx, executionId, { sessionId, outputSchema: SCHEMA });

    const path = `/agent-sessions/${sessionId}/mcp`;
    const legacyList = await handleSessionMcp(
      ctx,
      sessionId,
      legacyRequest(sessionToken, path, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    const tools = (
      (await jsonOf(legacyList))["result"] as { tools: Array<Record<string, unknown>> }
    ).tools;
    const finish = tools.find((tool) => tool["name"] === "finish_execution");
    const finishSchema = finish?.["inputSchema"] as {
      properties?: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(finishSchema.properties?.["output"]).toMatchObject({ type: "object" });
    expect(String(finishSchema.properties?.["output"]?.["description"])).toContain("task prompt");
    expect(finishSchema.required).not.toContain("output");

    const modernList = await handleSessionMcp(
      ctx,
      sessionId,
      modernRequest(sessionToken, path, modernBody("tools/list")),
    );
    const modernResult = (await jsonOf(modernList))["result"] as {
      tools: Array<Record<string, unknown>>;
      resultType: string;
    };
    expect(modernResult.resultType).toBe("complete");
    const modernFinish = modernResult.tools.find((tool) => tool["name"] === "finish_execution");
    expect(finishOutputProperty(modernFinish)).toBeDefined();

    const invalid = await handleSessionMcp(
      ctx,
      sessionId,
      legacyRequest(sessionToken, path, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: {
            executionId,
            status: "succeeded",
            summary: "s",
            output: { kind: "bad" },
          },
        },
      }),
    );
    const invalidResult = toolResult(await jsonOf(invalid));
    expect(invalidResult.isError).toBe(true);
    expect(invalidResult.text).toContain("must be one of: question, code");

    const valid = await handleSessionMcp(
      ctx,
      sessionId,
      modernRequest(
        sessionToken,
        path,
        modernBody("tools/call", {
          name: "finish_execution",
          arguments: {
            executionId,
            status: "succeeded",
            summary: "session ok",
            output: { kind: "code" },
          },
        }),
      ),
    );
    expect(toolResult(await jsonOf(valid)).isError).toBeUndefined();
    expect(
      JSON.parse(
        ctx.sql.one<{ output: string | null }>(
          "SELECT output FROM executions WHERE id = ?",
          executionId,
        )?.output ?? "null",
      ),
    ).toEqual({ kind: "code" });

    // The execution without a schema ignores the generic output argument.
    // Seed it after the schema turn finished (finishing supersedes siblings).
    const plainExecutionId = "exec-session-plain";
    seedRunAndStep(ctx, plainExecutionId, { sessionId });
    const plainFinish = await handleSessionMcp(
      ctx,
      sessionId,
      legacyRequest(sessionToken, path, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: {
            executionId: plainExecutionId,
            status: "succeeded",
            summary: "plain ok",
            output: { ignored: true },
          },
        },
      }),
    );
    const plainResult = toolResult(await jsonOf(plainFinish));
    expect(plainResult.isError, plainResult.text).toBeUndefined();
    expect(
      ctx.sql.one<{ status: string; output: string | null }>(
        "SELECT status, output FROM executions WHERE id = ?",
        plainExecutionId,
      ),
    ).toEqual({ status: "succeeded", output: null });

    // Once no live execution has a schema, the session tool list returns to exact baseline.
    const sessionNoSchema = "session-output-none";
    const noneToken = await deriveCompletionToken(
      ctx.secrets.completionSecret,
      `session:${sessionNoSchema}`,
    );
    createAgentSession(ctx, {
      id: sessionNoSchema,
      projectId: "project-mcp",
      continuationKey: "none",
      daemonId: "daemon-mcp",
      compatibility: "fp",
      capabilityTokenHash: await hashCompletionToken(noneToken),
    });
    const noneList = await handleSessionMcp(
      ctx,
      sessionNoSchema,
      legacyRequest(noneToken, `/agent-sessions/${sessionNoSchema}/mcp`, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    );
    expect(JSON.stringify(((await jsonOf(noneList))["result"] as { tools: unknown[] }).tools)).toBe(
      JSON.stringify(SESSION_EXECUTION_TOOLS),
    );
  });
});
