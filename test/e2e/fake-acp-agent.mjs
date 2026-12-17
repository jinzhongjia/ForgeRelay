#!/usr/bin/env node
// Minimal newline-delimited JSON-RPC ACP agent for the fault-proxy e2e.
// No model calls, no network except the Hub MCP URL the daemon provides.
// Appends a redacted JSONL record per event (pid, event, executionId,
// prompt hash, instruction) — never headers, tokens or prompt text.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const logPath = process.argv[2];
const gateDir = process.argv[3];
if (!logPath || !gateDir) {
  process.stderr.write("fake-acp-agent: usage: fake-acp-agent.mjs <logPath> <gateDir>\n");
  process.exit(2);
}
mkdirSync(dirname(logPath), { recursive: true });
mkdirSync(gateDir, { recursive: true });

function logEvent(event, fields = {}) {
  const entry = {
    time: Date.now(),
    pid: process.pid,
    event,
    executionId: fields.executionId ?? null,
    promptHash: fields.promptHash ?? null,
  };
  for (const key of ["instruction", "gate", "attempt", "httpStatus"]) {
    if (fields[key] !== undefined) entry[key] = fields[key];
  }
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

logEvent("process_start");

function sendJson(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendNotification(method, params) {
  sendJson({ jsonrpc: "2.0", method, params });
}

function promptText(params) {
  const parts = Array.isArray(params?.prompt) ? params.prompt : [];
  return parts
    .filter((part) => part && (part.type === "text" || typeof part.text === "string"))
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function hashPrompt(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function executionIdFromMcp(server) {
  if (!server || typeof server.url !== "string") return null;
  try {
    const path = new URL(server.url).pathname;
    const match = /\/agent-executions\/([^/]+)\/(?:mcp|.*)$/u.exec(path);
    if (!match?.[1]) return null;
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function parseInstruction(text) {
  const match = /FAULT_INSTRUCTION:\s*([a-z0-9-]+)(?::([A-Za-z0-9_.-]+))?/iu.exec(text);
  if (!match) return { instruction: "finish-now", gate: null };
  return { instruction: match[1], gate: match[2] ?? null };
}

function normalizeHeaders(headers) {
  if (Array.isArray(headers)) {
    const out = {};
    for (const header of headers) {
      if (header && typeof header.name === "string" && typeof header.value === "string") {
        out[header.name] = header.value;
      }
    }
    return out;
  }
  if (headers && typeof headers === "object") {
    const out = {};
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  }
  return {};
}

async function readMcpBody(response) {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.startsWith("text/event-stream")) {
    const data = text
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line.length > 0);
    const last = data.at(-1);
    if (last === undefined) throw new Error("empty_mcp_event_stream");
    return JSON.parse(last);
  }
  if (text.trim() === "") return {};
  return JSON.parse(text);
}

async function callMcp(server, id, method, params) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...normalizeHeaders(server.headers),
  };
  const response = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const error = new Error(`mcp_http_${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  const body = await readMcpBody(response);
  if (body?.error) {
    const error = new Error("mcp_protocol_error");
    error.permanent = true;
    throw error;
  }
  return body;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForGate(gateName, executionId, promptHash) {
  const gatePath = join(gateDir, gateName);
  logEvent("waiting_gate", { executionId, promptHash, gate: gateName });
  const deadline = Date.now() + 10 * 60_000;
  while (!existsSync(gatePath)) {
    if (Date.now() > deadline) throw new Error("gate_timeout");
    await sleep(100);
  }
  logEvent("gate_released", { executionId, promptHash, gate: gateName });
}

async function finishViaMcp(server, executionId, promptHash) {
  const deadline = Date.now() + 5 * 60_000;
  let attempt = 0;
  let nextId = 1;
  while (true) {
    attempt += 1;
    try {
      logEvent("mcp_call", { executionId, promptHash, attempt });
      await callMcp(server, nextId++, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "forge-faults-e2e", version: "1" },
      });
      const finish = await callMcp(server, nextId++, "tools/call", {
        name: "finish_execution",
        arguments: {
          status: "succeeded",
          summary: `Fault-proxy e2e execution ${executionId ?? "unknown"} completed.`,
        },
      });
      if (finish?.result?.isError === true) {
        logEvent("mcp_tool_error", { executionId, promptHash, attempt });
        throw Object.assign(new Error("mcp_tool_error"), { permanent: true });
      }
      logEvent("mcp_finished", { executionId, promptHash, attempt });
      return;
    } catch (error) {
      const httpStatus = typeof error?.httpStatus === "number" ? error.httpStatus : null;
      const retryable =
        error?.permanent !== true &&
        (httpStatus === null || httpStatus >= 500 || httpStatus === 408 || httpStatus === 429);
      logEvent("mcp_retry", { executionId, promptHash, attempt, httpStatus });
      if (!retryable || Date.now() >= deadline) throw error;
      await sleep(Math.min(1000, 150 + attempt * 100));
    }
  }
}

const sessions = new Map();

function createSession(params) {
  const servers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
  const hubMcp =
    servers.find((server) => server?.name === "hub") ??
    servers.find(
      (server) =>
        typeof server?.url === "string" &&
        (server.url.includes("/agent-executions/") || server.url.includes("/agent-sessions/")),
    ) ??
    null;
  const id = crypto.randomUUID();
  const session = { id, cwd: params?.cwd ?? null, hubMcp };
  sessions.set(id, session);
  return session;
}

async function handlePrompt(requestId, params) {
  const session = sessions.get(params?.sessionId) ?? createSession(params);
  const text = promptText(params);
  const promptHash = hashPrompt(text);
  const sessionExecutionId = /Hub execution:\s*([A-Za-z0-9_-]+)/u.exec(text)?.[1] ?? null;
  const executionId = sessionExecutionId ?? executionIdFromMcp(session.hubMcp);
  const { instruction, gate } = parseInstruction(text);
  logEvent("prompt_received", { executionId, promptHash, instruction, gate });

  try {
    if (instruction === "wait-gate" && gate !== null) {
      await waitForGate(gate, executionId, promptHash);
    }
    sendNotification("session/update", {
      sessionId: params?.sessionId ?? session.id,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fake-acp-agent working" },
      },
    });
    if (!session.hubMcp) {
      logEvent("missing_hub_mcp", { executionId, promptHash });
      throw new Error("hub_mcp_missing");
    }
    await finishViaMcp(session.hubMcp, executionId, promptHash);
    sendResult(requestId, { stopReason: "end_turn" });
  } catch (error) {
    logEvent("prompt_failed", { executionId, promptHash });
    sendError(requestId, -32000, error instanceof Error ? error.message : "prompt_failed");
  }
}

async function handleMessage(message) {
  if (!message || typeof message !== "object") return;
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  if (method === "initialize") {
    logEvent("initialize");
    if (isRequest) {
      sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      });
    }
    return;
  }
  if (method === "session/new") {
    logEvent("session_new");
    const session = createSession(params);
    if (isRequest) {
      sendResult(id, {
        sessionId: session.id,
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        },
      });
    }
    return;
  }
  if (method === "session/load") {
    logEvent("session_load");
    const session = createSession(params);
    if (isRequest) {
      sendResult(id, {
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        },
        sessionId: session.id,
      });
    }
    return;
  }
  if (method === "session/prompt") {
    if (isRequest) {
      void handlePrompt(id, params);
    }
    return;
  }
  if (method === "session/set_mode" || method === "authenticate" || method === "session/cancel") {
    if (isRequest) sendResult(id, method === "authenticate" ? {} : {});
    return;
  }
  if (isRequest) sendError(id, -32601, `method not found: ${String(method)}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line !== "") {
      try {
        const message = JSON.parse(line);
        void handleMessage(message);
      } catch {
        logEvent("invalid_json");
      }
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
