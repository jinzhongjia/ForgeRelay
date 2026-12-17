import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  MCP_MAX_REPLY_CHARS,
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_INFO,
  handleMcp,
  handleSessionMcp,
} from "./mcp";
import { MCP_MODERN_PROTOCOL_VERSION, MCP_SUPPORTED_PROTOCOL_VERSIONS } from "./mcp-protocol";
import { createAgentSession } from "./sessions";
import { formatHubComment } from "../hub/comment-format";
import {
  buildExecutionCapabilityMcpServer,
  deriveCompletionToken,
  hashCompletionToken,
  verifyCompletionToken,
} from "./completion";
import { createDispatcher } from "../daemons/dispatcher";
import type { Dispatcher } from "../daemons/types";
import { UpstreamFailure } from "../failures";

describe("completion tokens", () => {
  it("derives deterministically, hashes for storage, and verifies in constant time", async () => {
    const token = await deriveCompletionToken("secret", "exec-1");
    expect(token).toBe(await deriveCompletionToken("secret", "exec-1"));
    expect(token).not.toBe(await deriveCompletionToken("secret", "exec-2"));
    const hash = await hashCompletionToken(token);
    expect(hash).not.toBe(token);
    expect(await verifyCompletionToken(token, hash)).toBe(true);
    expect(await verifyCompletionToken("wrong", hash)).toBe(false);
    expect(await verifyCompletionToken("", hash)).toBe(false);
  });

  it("builds the hub MCP server config", async () => {
    const token = await deriveCompletionToken("secret", "exec 1");
    expect(
      buildExecutionCapabilityMcpServer({
        executionId: "exec 1",
        completionToken: token,
        publicBaseUrl: "https://hub.test/",
      }),
    ).toEqual({
      type: "http",
      url: "https://hub.test/agent-executions/exec%201/mcp",
      headers: { Authorization: `Bearer ${token}` },
    });
  });
});

async function seedLiveExecution(
  ctx: TestContext,
): Promise<{ executionId: string; token: string }> {
  const dispatcher = createDispatcher();
  (ctx as unknown as { dispatcher: Dispatcher }).dispatcher = dispatcher;
  const executionId = "exec-live-1";
  const token = await deriveCompletionToken(ctx.secrets.completionSecret, executionId);
  const hash = await hashCompletionToken(token);
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES ('run-mcp', 'receipt-mcp', 'project-mcp', 1, 'fix', 'running', 'owner/repo', 42, 7, '{}', 'prompt', '{}', ?, ?, ?)",
    now + 3_600_000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES ('step-mcp', 'run-mcp', 0, 'fix', ?, 'running', ?, ?)",
    executionId,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, 'run-mcp', 'step-mcp', 'daemon-mcp', 'running', '{}', ?, ?, ?, ?)",
    executionId,
    hash,
    now + 3_600_000,
    now,
    now,
  );
  return { executionId, token };
}

function storedFinalCommentBody(ctx: TestContext): string {
  const row = ctx.sql.one<{ payload: string }>(
    "SELECT payload FROM pending_notifications WHERE run_id = 'run-mcp' AND type = 'final_comment'",
  );
  if (row === undefined) throw new Error("final-comment notification missing");
  return (JSON.parse(row.payload) as { body: string }).body;
}

function rpcRequest(token: string | undefined, body: unknown): Request {
  return new Request("https://hub.test/agent-executions/exec-live-1/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

describe("execution MCP endpoint", () => {
  it("issue #29: authenticated MCP calls stamp activity; unauthenticated do not", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const t0 = ctx.now();
    const lastActivity = () =>
      ctx.sql.one<{ last_activity_at: number | null }>(
        "SELECT last_activity_at FROM executions WHERE id = ?",
        executionId,
      )?.last_activity_at;

    const denied = await handleMcp(
      ctx,
      executionId,
      rpcRequest("wrong-token", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(denied.status).toBe(401);
    expect(lastActivity()).toBeNull();

    const ok = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(ok.status).toBe(200);
    expect(lastActivity()).toBe(t0);

    // Throttled: a second call 30 s later does not rewrite the stamp.
    ctx.clock.advance(30_000);
    await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    );
    expect(lastActivity()).toBe(t0);
  });

  it("issue #29: session MCP calls touch every live execution; tools/call only its target", async () => {
    const ctx = makeTestContext();
    const sessionId = "session-mcp-activity";
    const token = await deriveCompletionToken(ctx.secrets.completionSecret, `session:${sessionId}`);
    createAgentSession(ctx, {
      id: sessionId,
      projectId: "project-mcp",
      continuationKey: "activity",
      daemonId: "daemon-mcp",
      compatibility: "fp",
      capabilityTokenHash: await hashCompletionToken(token),
    });
    const t0 = ctx.now();
    const seedSessionExecution = (executionId: string): void => {
      ctx.sql.run(
        "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
          "VALUES (?, ?, 'project-mcp', 1, 'fix', 'running', 'owner/repo', 42, 7, '{}', 'prompt', '{}', ?, ?, ?)",
        `run-${executionId}`,
        `receipt-${executionId}`,
        t0 + 3_600_000,
        t0,
        t0,
      );
      ctx.sql.run(
        "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, 0, 'fix', ?, 'running', ?, ?)",
        `step-${executionId}`,
        `run-${executionId}`,
        executionId,
        t0,
        t0,
      );
      ctx.sql.run(
        "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
          "VALUES (?, ?, ?, 'daemon-mcp', 'running', ?, '{}', 'hash', ?, ?, ?)",
        executionId,
        `run-${executionId}`,
        `step-${executionId}`,
        sessionId,
        t0 + 3_600_000,
        t0,
        t0,
      );
    };
    seedSessionExecution("exec-s1");
    seedSessionExecution("exec-s2");
    const lastActivity = (executionId: string): number | null | undefined =>
      ctx.sql.one<{ last_activity_at: number | null }>(
        "SELECT last_activity_at FROM executions WHERE id = ?",
        executionId,
      )?.last_activity_at;
    const sessionRequest = (body: unknown): Request =>
      new Request(`https://hub.test/agent-sessions/${sessionId}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const init = await handleSessionMcp(
      ctx,
      sessionId,
      sessionRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(init.status).toBe(200);
    expect(lastActivity("exec-s1")).toBe(t0);
    expect(lastActivity("exec-s2")).toBe(t0);

    ctx.clock.advance(2 * 60_000);
    const targeted = await handleSessionMcp(
      ctx,
      sessionId,
      sessionRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "unknown_tool", arguments: { executionId: "exec-s2" } },
      }),
    );
    expect(targeted.status).toBe(200);
    expect(lastActivity("exec-s1")).toBe(t0);
    expect(lastActivity("exec-s2")).toBe(t0 + 2 * 60_000);
  });

  it("initialize negotiates the protocol version and advertises the forge-relay server (F6)", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);

    // Unsupported client version -> newest legacy version (2025-11-25).
    const unsupported = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2099-01-01" },
      }),
    );
    expect(unsupported.status).toBe(200);
    const json = (await unsupported.json()) as Record<string, unknown>;
    expect(json["jsonrpc"]).toBe("2.0");
    expect(json["id"]).toBe(1);
    expect(json["result"]).toEqual({
      protocolVersion: "2025-11-25",
      serverInfo: { name: "forge-relay", version: "1.0.0" },
      capabilities: { tools: {} },
    });

    // Supported legacy client versions are echoed back.
    for (const version of MCP_PROTOCOL_VERSIONS) {
      const res = await handleMcp(
        ctx,
        executionId,
        rpcRequest(token, {
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: version },
        }),
      );
      const body = (await res.json()) as { result: { protocolVersion: string } };
      expect(body.result.protocolVersion).toBe(version);
    }

    // Missing version, unknown version, and 2026-07-28 -> newest legacy version.
    for (const params of [{}, { protocolVersion: "2026-07-28" }]) {
      const res = await handleMcp(
        ctx,
        executionId,
        rpcRequest(token, { jsonrpc: "2.0", id: 3, method: "initialize", params }),
      );
      const body = (await res.json()) as { result: { protocolVersion: string } };
      expect(body.result.protocolVersion).toBe("2025-11-25");
      expect(body.result.protocolVersion).not.toBe("2026-07-28");
    }

    // initialize always negotiates legacy, even with modern headers.
    const modernHeadersInit = await handleMcp(
      ctx,
      executionId,
      new Request("https://hub.test/agent-executions/exec-live-1/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "initialize",
          params: {
            protocolVersion: "2026-07-28",
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    const modernInitBody = (await modernHeadersInit.json()) as {
      result: { protocolVersion: string };
    };
    expect(modernInitBody.result.protocolVersion).toBe("2025-11-25");
  });

  it("notifications/initialized returns 202 with no body", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const response = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, { jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("tools/list exposes reply and finish_execution, and unknown methods are -32601", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const list = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, { jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );
    const listJson = (await list.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((tool) => tool.name)).toEqual(["reply", "finish_execution"]);

    const unknown = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, { jsonrpc: "2.0", id: 3, method: "resources/list" }),
    );
    const unknownJson = (await unknown.json()) as { error: { code: number } };
    expect(unknownJson.error.code).toBe(-32601);
  });

  it("requires the completion token: wrong or missing token is 401", async () => {
    const ctx = makeTestContext();
    const { executionId } = await seedLiveExecution(ctx);
    const wrong = await handleMcp(
      ctx,
      executionId,
      rpcRequest("wrong-token", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    expect(wrong.status).toBe(401);
    const missing = await handleMcp(
      ctx,
      executionId,
      rpcRequest(undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    );
    expect(missing.status).toBe(401);
  });

  it("reply posts a marked comment; finish_execution finalizes the execution", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const reply = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reply", arguments: { body: "working on it" } },
      }),
    );
    const replyJson = (await reply.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(replyJson.result.isError).toBeUndefined();
    expect(ctx.fakes.github.calls).toContainEqual({
      method: "createComment",
      args: [
        42,
        "owner/repo",
        7,
        formatHubComment("working on it", {
          kind: "in_progress",
          runId: "run-mcp",
          executionId,
          publicUrl: ctx.publicUrl,
        }),
      ],
    });

    const finish = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: { status: "succeeded", summary: "done and dusted" },
        },
      }),
    );
    const finishJson = (await finish.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(finishJson.result.content[0]?.text).toBe("Execution finished");
    const row = ctx.sql.one<{ status: string; summary: string | null }>(
      "SELECT status, summary FROM executions WHERE id = ?",
      executionId,
    );
    expect(row).toEqual({ status: "succeeded", summary: "done and dusted" });
    const finalComment = ctx.fakes.github.calls
      .filter((call) => call.method === "createComment")
      .at(-1)?.args[3];
    expect(finalComment).toBe(storedFinalCommentBody(ctx));
    expect(String(finalComment)).toContain("done and dusted");
    expect(String(finalComment)).toContain(`[run run-mcp]`);

    // Terminal executions refuse further tool calls with a tool error.
    const afterTerminal = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "reply", arguments: { body: "too late" } },
      }),
    );
    const afterJson = (await afterTerminal.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(afterJson.result.isError).toBe(true);
    expect(afterJson.result.content[0]?.text).toContain("not live");
  });

  it("failed finish_execution posts a failure footer with the run link", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const res = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: { status: "failed", summary: "could not reproduce" },
        },
      }),
    );
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    expect(json.result.content[0]?.text).toBe("Execution finished");
    const comment = ctx.fakes.github.calls.filter((call) => call.method === "createComment").at(-1)
      ?.args[3];
    expect(comment).toBe(storedFinalCommentBody(ctx));
    expect(String(comment)).toContain("Execution failed: could not reproduce");
    expect(String(comment)).toContain(`[run run-mcp]`);
  });

  it("reply limits: 20,000 chars max per body and 5 replies per execution (F22)", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);

    async function reply(body: string): Promise<{ text: string; isError?: boolean }> {
      const res = await handleMcp(
        ctx,
        executionId,
        rpcRequest(token, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "reply", arguments: { body } },
        }),
      );
      const json = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      return { text: json.result.content[0]?.text ?? "", isError: json.result.isError };
    }

    // Overlong body -> tool error, nothing posted (and does not consume quota).
    const overlong = await reply("x".repeat(MCP_MAX_REPLY_CHARS + 1));
    expect(overlong.isError).toBe(true);
    expect(overlong.text).toContain("20000");
    expect(ctx.fakes.github.calls.filter((c) => c.method === "createComment")).toEqual([]);

    // Exactly at the limit is accepted.
    const atLimit = await reply("y".repeat(MCP_MAX_REPLY_CHARS));
    expect(atLimit.isError).toBeUndefined();

    // Four more successful replies reach the cap of 5...
    for (let i = 0; i < 4; i += 1) {
      expect((await reply(`reply ${i}`)).isError).toBeUndefined();
    }
    expect(ctx.fakes.github.calls.filter((c) => c.method === "createComment")).toHaveLength(5);

    // ...and the sixth reply is a tool error with no comment posted.
    const sixth = await reply("one too many");
    expect(sixth.isError).toBe(true);
    expect(sixth.text).toContain("limit");
    expect(ctx.fakes.github.calls.filter((c) => c.method === "createComment")).toHaveLength(5);
  });

  it("reply delivery failure logs and returns the same redacted correlation reference", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const secret = "ghp_0123456789abcdefABCDEF0123";
    ctx.fakes.github.createComment = async () => {
      throw new UpstreamFailure(`GitHub token ${secret} was rejected`, "network");
    };

    const response = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reply", arguments: { body: "working on it" } },
      }),
    );
    const json = (await response.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    const text = json.result.content[0]?.text ?? "";
    expect(json.result.isError).toBe(true);
    expect(text).toContain("Output delivery failed because GitHub could not be reached.");
    const reference = /quote reference ([0-9a-f]{16}) when reporting it\./u.exec(text)?.[1];
    expect(reference).toBeDefined();
    expect(text).not.toContain(secret);

    const log = ctx.fakes.logs.find((entry) => entry.event === "execution_mcp.reply_failed");
    expect(log).toBeDefined();
    expect(log?.level).toBe("error");
    expect(log?.fields?.["reference"]).toBe(reference);
    expect(log?.fields?.["failureKind"]).toBe("network");
    expect(log?.fields?.["executionId"]).toBe(executionId);
    expect(JSON.stringify(log?.fields)).not.toContain(secret);
  });

  it("reply permission failure has clear fixed copy and no correlation reference", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    ctx.fakes.github.createComment = async () => {
      throw new UpstreamFailure("permission denied by GitHub", "forbidden");
    };

    const response = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reply", arguments: { body: "working on it" } },
      }),
    );
    const json = (await response.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    const text = json.result.content[0]?.text ?? "";
    expect(text).toBe(
      "Output delivery failed because the GitHub App does not have permission to comment on this issue or pull request.",
    );
    expect(text).not.toContain("reference");
    const log = ctx.fakes.logs.find((entry) => entry.event === "execution_mcp.reply_failed");
    expect(log?.level).toBe("warn");
    expect(log?.fields?.["failureKind"]).toBe("forbidden");
  });

  it("finish_execution with status failed fails the run with the summary as reason", async () => {
    const ctx = makeTestContext();
    const { executionId, token } = await seedLiveExecution(ctx);
    const response = await handleMcp(
      ctx,
      executionId,
      rpcRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "finish_execution",
          arguments: { status: "failed", summary: "could not reproduce" },
        },
      }),
    );
    expect(response.status).toBe(200);
    const row = ctx.sql.one<{ status: string; error: string | null }>(
      "SELECT status, error FROM executions WHERE id = ?",
      executionId,
    );
    expect(row).toEqual({ status: "failed", error: "could not reproduce" });
    const run = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = 'run-mcp'",
    );
    expect(run?.status).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// Issue #4: MCP protocol 2026-07-28 beside the legacy versions.
// ---------------------------------------------------------------------------

type Endpoint = "execution" | "session";

interface SessionSeed {
  sessionId: string;
  sessionToken: string;
  executionId: string;
  executionToken: string;
}

interface BothSeeds {
  ctx: TestContext;
  exec: { executionId: string; token: string };
  session: SessionSeed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function seedSessionLive(ctx: TestContext): Promise<SessionSeed> {
  const dispatcher = createDispatcher();
  (ctx as unknown as { dispatcher: Dispatcher }).dispatcher = dispatcher;
  const sessionId = "session-modern-1";
  const executionId = "exec-session-modern-1";
  const sessionToken = await deriveCompletionToken(
    ctx.secrets.completionSecret,
    `session:${sessionId}`,
  );
  const executionToken = await deriveCompletionToken(ctx.secrets.completionSecret, executionId);
  createAgentSession(ctx, {
    id: sessionId,
    projectId: "project-mcp-session",
    continuationKey: "modern-session",
    daemonId: "daemon-mcp",
    compatibility: "fp",
    capabilityTokenHash: await hashCompletionToken(sessionToken),
  });
  const now = ctx.now();
  const runId = `run-${executionId}`;
  const stepId = `step-${executionId}`;
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-mcp-session', 1, 'fix', 'running', 'owner/repo', 42, 8, '{}', 'prompt', '{}', ?, ?, ?)",
    runId,
    `receipt-${executionId}`,
    now + 3_600_000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, 0, 'fix', ?, 'running', ?, ?)",
    stepId,
    runId,
    executionId,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'daemon-mcp', 'running', ?, '{}', ?, ?, ?, ?)",
    executionId,
    runId,
    stepId,
    sessionId,
    await hashCompletionToken(executionToken),
    now + 3_600_000,
    now,
    now,
  );
  return { sessionId, sessionToken, executionId, executionToken };
}

async function seedBoth(ctx: TestContext): Promise<BothSeeds> {
  const exec = await seedLiveExecution(ctx);
  const session = await seedSessionLive(ctx);
  return { ctx, exec, session };
}

function tokenFor(endpoint: Endpoint, seeds: BothSeeds): string {
  return endpoint === "execution" ? seeds.exec.token : seeds.session.sessionToken;
}

function endpointPath(endpoint: Endpoint, seeds: BothSeeds): string {
  return endpoint === "execution"
    ? "/agent-executions/exec-live-1/mcp"
    : `/agent-sessions/${seeds.session.sessionId}/mcp`;
}

async function callEndpoint(
  endpoint: Endpoint,
  seeds: BothSeeds,
  body: unknown,
  headers: Record<string, string | undefined> = {},
  options: { token?: string; method?: string } = {},
): Promise<Response> {
  const method = options.method ?? "POST";
  const merged: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${options.token ?? tokenFor(endpoint, seeds)}`,
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete merged[name.toLowerCase()];
    else merged[name.toLowerCase()] = value;
  }
  const request = new Request(`https://hub.test${endpointPath(endpoint, seeds)}`, {
    method,
    headers: merged,
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
  return endpoint === "execution"
    ? handleMcp(seeds.ctx, seeds.exec.executionId, request)
    : handleSessionMcp(seeds.ctx, seeds.session.sessionId, request);
}

function modernBody(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    id?: unknown;
    omitId?: boolean;
    meta?: Record<string, unknown>;
    omitMetaVersion?: boolean;
  } = {},
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    ...(options.omitMetaVersion === true
      ? {}
      : { "io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION }),
    "io.modelcontextprotocol/clientCapabilities": {},
    ...(options.meta ?? {}),
  };
  return {
    jsonrpc: "2.0",
    ...(options.omitId === true
      ? {}
      : { id: Object.prototype.hasOwnProperty.call(options, "id") ? options.id : 1 }),
    method,
    params: { _meta: meta, ...params },
  };
}

function modernHeaders(
  body: unknown,
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const record = asRecord(body);
  const method = typeof record.method === "string" ? record.method : "";
  const params = asRecord(record.params);
  const meta = asRecord(params._meta);
  const version = meta["io.modelcontextprotocol/protocolVersion"];
  const headers: Record<string, string | undefined> = {
    "mcp-protocol-version": typeof version === "string" ? version : MCP_MODERN_PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (method === "tools/call" && typeof params.name === "string") {
    headers["mcp-name"] = params.name;
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete headers[name.toLowerCase()];
    else headers[name.toLowerCase()] = value;
  }
  return headers;
}

async function sendModern(
  endpoint: Endpoint,
  seeds: BothSeeds,
  body: unknown,
  overrides: Record<string, string | undefined> = {},
  options: { token?: string } = {},
): Promise<Response> {
  return callEndpoint(endpoint, seeds, body, modernHeaders(body, overrides), options);
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe("MCP 2026-07-28 negotiation and validation (both endpoints)", () => {
  it("negotiates every legacy version on both endpoints", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      for (const version of MCP_PROTOCOL_VERSIONS) {
        const seeds = await seedBoth(makeTestContext());
        const response = await callEndpoint(endpoint, seeds, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: version },
        });
        expect(response.status).toBe(200);
        const body = await jsonOf(response);
        expect(asRecord(body.result).protocolVersion).toBe(version);
      }
    }
  });

  it("returns the exact status and code for every modern validation failure on both endpoints", async () => {
    interface ValidationCase {
      name: string;
      body: unknown;
      overrides?: Record<string, string | undefined>;
      status: number;
      code: number;
      id: unknown;
      data?: Record<string, unknown>;
    }
    const unsupportedBody = modernBody(
      "tools/list",
      {},
      { meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } },
    );
    const longVersion = "v".repeat(100);
    const cases: ValidationCase[] = [
      {
        name: "foreign origin",
        body: modernBody("tools/list"),
        overrides: { origin: "https://evil.test" },
        status: 403,
        code: -32600,
        id: null,
      },
      {
        name: "missing protocol header",
        body: modernBody("tools/list"),
        overrides: { "mcp-protocol-version": undefined },
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "missing Mcp-Method",
        body: modernBody("tools/list"),
        overrides: { "mcp-method": undefined },
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "Mcp-Method mismatch",
        body: modernBody("tools/list"),
        overrides: { "mcp-method": "tools/call" },
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "header/meta version mismatch",
        body: unsupportedBody,
        overrides: { "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION },
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "missing _meta protocolVersion while header is modern",
        body: modernBody("tools/list", {}, { omitMetaVersion: true }),
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "unsupported version",
        body: unsupportedBody,
        status: 400,
        code: -32022,
        id: 1,
        data: {
          supported: MCP_SUPPORTED_PROTOCOL_VERSIONS,
          requested: "2025-11-25",
        },
      },
      {
        name: "unsupported version echoes at most 64 chars",
        body: modernBody(
          "tools/list",
          {},
          { meta: { "io.modelcontextprotocol/protocolVersion": longVersion } },
        ),
        status: 400,
        code: -32022,
        id: 1,
        data: { supported: MCP_SUPPORTED_PROTOCOL_VERSIONS, requested: "v".repeat(64) },
      },
      {
        name: "missing clientCapabilities",
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
        },
        status: 400,
        code: -32602,
        id: 1,
      },
      {
        name: "non-object clientCapabilities",
        body: modernBody(
          "tools/list",
          {},
          { meta: { "io.modelcontextprotocol/clientCapabilities": "nope" } },
        ),
        status: 400,
        code: -32602,
        id: 1,
      },
      {
        name: "ping is method-not-found",
        body: modernBody("ping"),
        status: 404,
        code: -32601,
        id: 1,
      },
      {
        name: "unknown method",
        body: modernBody("resources/list"),
        status: 404,
        code: -32601,
        id: 1,
      },
      {
        name: "boolean id",
        body: modernBody("tools/list", {}, { id: true }),
        status: 400,
        code: -32600,
        id: null,
      },
      {
        name: "null id",
        body: modernBody("tools/list", {}, { id: null }),
        status: 400,
        code: -32600,
        id: null,
      },
      {
        name: "batch array",
        body: [modernBody("tools/list")],
        overrides: { "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION },
        status: 400,
        code: -32600,
        id: null,
      },
      {
        name: "missing Mcp-Name for tools/call",
        body: modernBody("tools/call", { name: "reply", arguments: { body: "x" } }),
        overrides: { "mcp-name": undefined },
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "Mcp-Name mismatch",
        body: modernBody("tools/call", { name: "reply", arguments: { body: "x" } }),
        overrides: { "mcp-name": "finish_execution" },
        status: 400,
        code: -32020,
        id: 1,
      },
      {
        name: "invalid base64 Mcp-Name",
        body: modernBody("tools/call", { name: "reply", arguments: { body: "x" } }),
        overrides: { "mcp-name": "=?base64?%%%?=" },
        status: 400,
        code: -32020,
        id: 1,
      },
    ];

    for (const endpoint of ["execution", "session"] as const) {
      for (const testCase of cases) {
        const seeds = await seedBoth(makeTestContext());
        const response = await sendModern(endpoint, seeds, testCase.body, testCase.overrides);
        expect(response.status, `${endpoint}: ${testCase.name} status`).toBe(testCase.status);
        const body = await jsonOf(response);
        expect(body.id, `${endpoint}: ${testCase.name} id`).toBe(testCase.id);
        const error = asRecord(body.error);
        expect(error.code, `${endpoint}: ${testCase.name} code`).toBe(testCase.code);
        if (testCase.data !== undefined) expect(error.data).toEqual(testCase.data);
      }
    }
  });

  it("server/discover and tools/list succeed with decorated results on both endpoints", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      const seeds = await seedBoth(makeTestContext());

      const discover = await sendModern(
        endpoint,
        seeds,
        modernBody("server/discover", {}, { id: 7 }),
      );
      expect(discover.status).toBe(200);
      expect(await jsonOf(discover)).toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: {
          supportedVersions: [MCP_MODERN_PROTOCOL_VERSION],
          capabilities: { tools: {} },
          ttlMs: 300_000,
          cacheScope: "private",
          resultType: "complete",
          _meta: { "io.modelcontextprotocol/serverInfo": MCP_SERVER_INFO },
        },
      });

      const list = await sendModern(endpoint, seeds, modernBody("tools/list", {}, { id: 8 }));
      expect(list.status).toBe(200);
      const listBody = await jsonOf(list);
      expect(listBody.id).toBe(8);
      const result = asRecord(listBody.result);
      expect(result.ttlMs).toBe(300_000);
      expect(result.cacheScope).toBe("private");
      expect(result.resultType).toBe("complete");
      expect(result._meta).toEqual({ "io.modelcontextprotocol/serverInfo": MCP_SERVER_INFO });
      const tools = result.tools as Array<{ name: string; inputSchema: { required: string[] } }>;
      expect(tools.map((tool) => tool.name)).toEqual(["reply", "finish_execution"]);
      const expectsExecutionId = endpoint === "session";
      for (const tool of tools) {
        expect(tool.inputSchema.required.includes("executionId")).toBe(expectsExecutionId);
      }
    }
  });

  it("tools/call reply and finish_execution work through both endpoints and post once", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      const seeds = await seedBoth(makeTestContext());
      const executionId =
        endpoint === "execution" ? seeds.exec.executionId : seeds.session.executionId;
      const suffix = endpoint === "session" ? { executionId } : {};

      const reply = await sendModern(
        endpoint,
        seeds,
        modernBody("tools/call", {
          name: "reply",
          arguments: { body: "modern working", ...suffix },
        }),
      );
      expect(reply.status).toBe(200);
      const replyJson = await jsonOf(reply);
      const replyResult = asRecord(replyJson.result);
      expect(replyResult.resultType).toBe("complete");
      expect(replyResult._meta).toEqual({
        "io.modelcontextprotocol/serverInfo": MCP_SERVER_INFO,
      });
      expect(replyResult.isError).toBeUndefined();
      expect(seeds.ctx.fakes.github.calls.filter((c) => c.method === "createComment")).toHaveLength(
        1,
      );

      const finish = await sendModern(
        endpoint,
        seeds,
        modernBody("tools/call", {
          name: "finish_execution",
          arguments: { status: "succeeded", summary: "modern done", ...suffix },
        }),
      );
      expect(finish.status).toBe(200);
      const finishResult = asRecord((await jsonOf(finish)).result);
      expect(finishResult.resultType).toBe("complete");
      expect(asRecord(finishResult._meta)["io.modelcontextprotocol/serverInfo"]).toEqual(
        MCP_SERVER_INFO,
      );
      const row = seeds.ctx.sql.one<{ status: string; summary: string | null }>(
        "SELECT status, summary FROM executions WHERE id = ?",
        executionId,
      );
      expect(row).toEqual({ status: "succeeded", summary: "modern done" });
    }
  });

  it("accepts base64 Mcp-Name and requests without Origin on both endpoints", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      const seeds = await seedBoth(makeTestContext());
      const executionId =
        endpoint === "execution" ? seeds.exec.executionId : seeds.session.executionId;
      const body = modernBody("tools/call", {
        name: "reply",
        arguments: {
          body: "base64 name",
          ...(endpoint === "session" ? { executionId } : {}),
        },
      });
      const name = `=?base64?${Buffer.from("reply", "utf8").toString("base64")}?=`;
      const response = await sendModern(endpoint, seeds, body, { "mcp-name": name });
      expect(response.status).toBe(200);
      const result = asRecord((await jsonOf(response)).result);
      expect(result.isError).toBeUndefined();
      expect(Array.isArray(result.content)).toBe(true);

      // A matching Origin is also accepted.
      const withOrigin = await sendModern(endpoint, seeds, modernBody("tools/list"), {
        origin: "https://hub.test",
      });
      expect(withOrigin.status).toBe(200);
    }
  });

  it("unknown tools are -32602 in modern and tool errors in legacy", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      const seeds = await seedBoth(makeTestContext());
      const executionId =
        endpoint === "execution" ? seeds.exec.executionId : seeds.session.executionId;
      const argumentsObject =
        endpoint === "session" ? { executionId, bogus: true } : { bogus: true };
      const modern = await sendModern(
        endpoint,
        seeds,
        modernBody("tools/call", { name: "nope", arguments: argumentsObject }),
      );
      expect(modern.status).toBe(200);
      const modernBodyJson = await jsonOf(modern);
      expect(asRecord(modernBodyJson.error).code).toBe(-32602);
      expect(modernBodyJson.result).toBeUndefined();

      const legacy = await callEndpoint(endpoint, seeds, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "nope", arguments: argumentsObject },
      });
      expect(legacy.status).toBe(200);
      const legacyResult = asRecord((await jsonOf(legacy)).result);
      expect(legacyResult.isError).toBe(true);
      expect(String(asRecord((legacyResult.content as unknown[])[0]).text)).toContain(
        "nope not found",
      );
    }
  });

  it("session unknown-tool checks keep the generic ownership error and do not reveal foreign executions", async () => {
    const seeds = await seedBoth(makeTestContext());

    const callUnknown = async (executionId: string): Promise<Record<string, unknown>> => {
      const response = await sendModern(
        "session",
        seeds,
        modernBody("tools/call", {
          name: "nope",
          arguments: { executionId, bogus: true },
        }),
      );
      expect(response.status).toBe(200);
      const body = await jsonOf(response);
      expect(body.error).toBeUndefined();
      return asRecord(body.result);
    };
    const withForeign = await callUnknown(seeds.exec.executionId);
    const withMissing = await callUnknown("exec-does-not-exist");
    expect(withForeign.isError).toBe(true);
    expect(withMissing).toEqual(withForeign);
    expect(asRecord((withForeign.content as unknown[])[0]).text).toBe(
      "Execution is not live in this agent session",
    );
    expect(withForeign.resultType).toBe("complete");
    expect(withForeign._meta).toEqual({
      "io.modelcontextprotocol/serverInfo": MCP_SERVER_INFO,
    });
  });

  it("mixes legacy and modern calls in one execution without storing era state", async () => {
    const seeds = await seedBoth(makeTestContext());
    const executionId = seeds.exec.executionId;

    const legacyInit = await callEndpoint("execution", seeds, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(asRecord((await jsonOf(legacyInit)).result).protocolVersion).toBe("2025-06-18");

    const modernDiscover = await sendModern("execution", seeds, modernBody("server/discover"));
    expect(asRecord((await jsonOf(modernDiscover)).result).resultType).toBe("complete");

    const legacyList = await callEndpoint("execution", seeds, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const legacyListResult = asRecord((await jsonOf(legacyList)).result);
    expect(legacyListResult.tools).toHaveLength(2);
    expect(legacyListResult.resultType).toBeUndefined();

    const modernReply = await sendModern(
      "execution",
      seeds,
      modernBody("tools/call", { name: "reply", arguments: { body: "first" } }),
    );
    expect(asRecord((await jsonOf(modernReply)).result).resultType).toBe("complete");

    const legacyReply = await callEndpoint("execution", seeds, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "reply", arguments: { body: "second" } },
    });
    const legacyReplyResult = asRecord((await jsonOf(legacyReply)).result);
    expect(legacyReplyResult.isError).toBeUndefined();
    expect(legacyReplyResult.resultType).toBeUndefined();
    expect(seeds.ctx.fakes.github.calls.filter((c) => c.method === "createComment")).toHaveLength(
      2,
    );

    const notification = await sendModern(
      "execution",
      seeds,
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
      },
      { "mcp-method": "notifications/progress" },
    );
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");

    expect(executionId).toBe("exec-live-1");
  });

  it("wrong token is 401 regardless of protocol headers on both endpoints", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      const seeds = await seedBoth(makeTestContext());
      const body = modernBody("tools/list");
      const response = await sendModern(endpoint, seeds, body, {}, { token: "wrong-token" });
      expect(response.status).toBe(401);
      expect(await jsonOf(response)).toEqual({ error: "unauthorized" });

      const legacyWithModernHeader = await callEndpoint(
        endpoint,
        seeds,
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
        { token: "wrong-token" },
      );
      expect(legacyWithModernHeader.status).toBe(401);
      expect(await jsonOf(legacyWithModernHeader)).toEqual({ error: "unauthorized" });
    }
  });

  it("authenticated GET and DELETE are 405 with Allow: POST and do not record activity", async () => {
    for (const endpoint of ["execution", "session"] as const) {
      for (const method of ["GET", "DELETE"]) {
        const seeds = await seedBoth(makeTestContext());
        const response = await callEndpoint(endpoint, seeds, undefined, {}, { method });
        expect(response.status, `${endpoint} ${method}`).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
        const body = await jsonOf(response);
        expect(body.jsonrpc).toBe("2.0");
        expect(body.id).toBeNull();
        expect(typeof asRecord(body.error).code).toBe("number");

        const executionIds = [seeds.exec.executionId, seeds.session.executionId];
        for (const executionId of executionIds) {
          const row = seeds.ctx.sql.one<{ last_activity_at: number | null }>(
            "SELECT last_activity_at FROM executions WHERE id = ?",
            executionId,
          );
          expect(row?.last_activity_at).toBeNull();
        }

        const unauthenticated = await callEndpoint(
          endpoint,
          seeds,
          undefined,
          {},
          { method, token: "wrong-token" },
        );
        expect(unauthenticated.status).toBe(401);
      }
    }
  });
});

describe("worker MCP header forwarding (issue #4)", () => {
  it("forwards MCP protocol headers, Origin and Authorization untouched to the DO", async () => {
    const workerModule = await import("../worker");
    const fetchWorker = workerModule.default.fetch as (
      request: Request,
      envArg: unknown,
    ) => Promise<Response>;
    const seen: Array<Request> = [];
    const capturing = {
      fetch: async (request: Request): Promise<Response> => {
        seen.push(request);
        return Response.json({ ok: true });
      },
    };
    const customEnv = {
      HUB: { getByName: () => capturing },
      WEBHOOK_SECRET: "test-secret",
      PEPPER: "test-pepper",
      COMPLETION_SECRET: "test-completion-secret",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
    } as never;
    const headers = {
      authorization: "Bearer token-1",
      "content-type": "application/json",
      origin: "https://hub.test",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "=?base64?cmVwbHk=?=",
    };
    for (const path of ["/agent-executions/exec-1/mcp", "/agent-sessions/sess-1/mcp"]) {
      const response = await fetchWorker(
        new Request(`https://hub.test${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
        }),
        customEnv,
      );
      expect(response.status).toBe(200);
    }
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      for (const [name, value] of Object.entries(headers)) {
        expect(request.headers.get(name), name).toBe(value);
      }
    }
  });
});
