// HTTP + WebSocket fault-injecting proxy for the real-daemon e2e.
//
// Daemon --> proxy --> wrangler. PUBLIC_URL and the pairing origin are the
// proxy origin, so the daemon, the agent's Hub MCP calls and panel requests
// all traverse this proxy. The timeline stored here is strictly redacted:
// time, direction, generation, message type, requestId and selected ids —
// never raw payloads, headers, tokens, env values or prompts.

import http from "node:http";
import { createRequire } from "node:module";

const MAX_TIMELINE_ENTRIES = 5000;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const WS_HANDSHAKE_HEADERS = new Set([
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record, key) {
  const value = record?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function executionIdFromHubUrl(url) {
  if (typeof url !== "string") return undefined;
  try {
    const path = new URL(url).pathname;
    const match = /\/agent-executions\/([^/]+)\//u.exec(path);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

function innerMessageOf(parsed) {
  if (!isRecord(parsed)) return undefined;
  if (parsed.type === "session" && isRecord(parsed.message)) return parsed.message;
  return parsed;
}

function inspectWsFrame(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { type: "unparsed", requestId: null, ids: {}, parsed: undefined, inner: undefined };
  }
  const inner = innerMessageOf(parsed);
  if (!isRecord(inner)) {
    return { type: "unparsed", requestId: null, ids: {}, parsed, inner: undefined };
  }
  const payload = isRecord(inner.payload) ? inner.payload : undefined;
  const type = stringField(inner, "type") ?? stringField(inner, "method") ?? "unknown";
  const requestId = stringField(inner, "requestId") ?? stringField(payload, "requestId") ?? null;
  const ids = {};
  const config = isRecord(inner.config) ? inner.config : undefined;
  const servers = isRecord(config?.mcpServers) ? config.mcpServers : undefined;
  const hub = isRecord(servers?.hub) ? servers.hub : undefined;
  const executionId = executionIdFromHubUrl(hub?.url);
  if (executionId !== undefined) ids.executionId = executionId;
  const idempotencyKey = stringField(inner, "idempotencyKey");
  if (idempotencyKey !== undefined) ids.idempotencyKey = idempotencyKey;
  const messageId = stringField(inner, "messageId");
  if (messageId !== undefined) ids.messageId = messageId;
  const payloadAgent = isRecord(payload?.agent) ? payload.agent : undefined;
  const innerAgent = isRecord(inner.agent) ? inner.agent : undefined;
  const agentId =
    stringField(inner, "agentId") ??
    stringField(payload, "agentId") ??
    stringField(payloadAgent, "id") ??
    stringField(innerAgent, "id");
  if (agentId !== undefined) ids.agentId = agentId;
  const workspaceId =
    stringField(inner, "workspaceId") ??
    stringField(payload, "workspaceId") ??
    stringField(payloadAgent, "workspaceId") ??
    stringField(innerAgent, "workspaceId");
  if (workspaceId !== undefined) ids.workspaceId = workspaceId;
  return { type, requestId, ids, parsed, inner };
}

/** Pure: build one redacted timeline entry from a WS frame. */
export function redactWsFrame({ time, direction, generation, raw }) {
  const inspected = inspectWsFrame(typeof raw === "string" ? raw : String(raw));
  return {
    time,
    direction,
    generation,
    type: inspected.type,
    requestId: inspected.requestId,
    ids: inspected.ids,
  };
}

/** Pure: build one redacted timeline entry from an HTTP exchange. */
export function redactHttpEntry({ time, generation, method, rawUrl, status }) {
  let pathname = "/";
  try {
    pathname = new URL(rawUrl ?? "/", "http://proxy.invalid").pathname;
  } catch {
    pathname = "/";
  }
  return {
    time,
    direction: "http",
    generation,
    type: `${method} ${pathname} ${status}`,
    requestId: null,
    ids: {},
  };
}

/** Pure: format redacted entries; only the redacted fields above exist. */
export function formatTimeline(entries) {
  if (entries.length === 0) return "(empty timeline)";
  const base = entries[0]?.time ?? 0;
  return entries
    .map((entry) => {
      const ids = Object.entries(entry.ids ?? {})
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(",");
      return `${new Date(entry.time).toISOString()} +${entry.time - base}ms ${entry.direction} gen=${entry.generation} type=${entry.type} req=${entry.requestId ?? "-"} ids={${ids}}`;
    })
    .join("\n");
}

/**
 * Resolve `ws` through miniflare, which is already in the lockfile via
 * wrangler. Resolve miniflare's package.json through wrangler first (pnpm
 * only links direct dependencies at the root), then createRequire from that
 * real package path so we pick up miniflare's own `ws` dependency.
 */
function loadWebSocketLibrary() {
  try {
    const rootRequire = createRequire(import.meta.url);
    const wranglerPkg = rootRequire.resolve("wrangler/package.json");
    const wranglerRequire = createRequire(wranglerPkg);
    const miniflarePkg = wranglerRequire.resolve("miniflare/package.json");
    const miniflareRequire = createRequire(miniflarePkg);
    const ws = miniflareRequire("ws");
    return { WebSocket: ws.WebSocket, WebSocketServer: ws.WebSocketServer };
  } catch (error) {
    throw new Error(
      `fault-proxy: could not resolve the ws package from miniflare's real path (wrangler's dependency tree): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function rawDataToText(data) {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

function incomingHeaders(headers, { forWebSocket = false } = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    if (forWebSocket && WS_HANDSHAKE_HEADERS.has(name)) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

function isValidCloseCode(code) {
  if (code === 1000) return true;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return true;
  return code >= 3000 && code <= 4999;
}

function socketTerminate(socket) {
  if (!socket) return;
  try {
    socket.terminate();
  } catch {
    // already gone
  }
}

function forwardClose(target, code, reason) {
  if (!target) return;
  const OPEN = 1;
  const CONNECTING = 0;
  if (target.readyState === CONNECTING) {
    socketTerminate(target);
    return;
  }
  if (target.readyState !== OPEN) return;
  if (!isValidCloseCode(code)) {
    socketTerminate(target);
    return;
  }
  let safeReason = String(reason ?? "");
  if (Buffer.byteLength(safeReason, "utf8") > 120) {
    safeReason = Buffer.from(safeReason, "utf8").subarray(0, 120).toString("utf8");
  }
  try {
    target.close(code, safeReason);
  } catch {
    socketTerminate(target);
  }
}

export class HubFaultProxy {
  constructor({ targetOrigin, origin, WebSocket, WebSocketServer }) {
    this.target = new URL(targetOrigin);
    this.origin = origin;
    this.WebSocket = WebSocket;
    this.WebSocketServer = WebSocketServer;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("headers", (headers, request) => {
      if (request.headers["x-paseo-session-protocol"] === "1") {
        headers.push("x-paseo-session-protocol: 1");
      }
    });
    this.server = http.createServer((request, response) => {
      void this.forwardHttp(request, response);
    });
    this.server.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
    this.timeline = [];
    this.generation = 0;
    this.currentPair = null;
    this.dropRules = [];
    this.hubHooks = [];
    this.refusalRule = null;
    this.refuseReconnects = false;
    this.refusedReconnects = 0;
    this.manualDisconnects = 0;
    this.requestExecution = new Map();
    this.createKeysByExecution = new Map();
    this.agentIdsByExecution = new Map();
    this.promptMessageIdsByExecution = new Map();
    this.connectionGenerationsByExecution = new Map();
    this.stopping = false;
  }

  static async start(targetOrigin, port) {
    const { WebSocket, WebSocketServer } = loadWebSocketLibrary();
    const proxy = new HubFaultProxy({
      targetOrigin,
      origin: `http://127.0.0.1:${port}`,
      WebSocket,
      WebSocketServer,
    });
    await new Promise((resolvePromise, reject) => {
      proxy.server.once("error", reject);
      proxy.server.listen(port, "127.0.0.1", resolvePromise);
    });
    return proxy;
  }

  record(entry) {
    this.timeline.push(entry);
    if (this.timeline.length > MAX_TIMELINE_ENTRIES) {
      this.timeline.splice(0, this.timeline.length - MAX_TIMELINE_ENTRIES);
    }
  }

  recordFault(name, generation) {
    this.record({
      time: Date.now(),
      direction: "fault",
      generation,
      type: name,
      requestId: null,
      ids: {},
    });
  }

  formatTimeline() {
    return formatTimeline(this.timeline);
  }

  createRequestKeys(executionId) {
    return [...(this.createKeysByExecution.get(executionId) ?? [])];
  }

  agentIdsSeen(executionId) {
    return [...(this.agentIdsByExecution.get(executionId) ?? new Set())];
  }

  promptMessageIds(executionId) {
    return [...(this.promptMessageIdsByExecution.get(executionId) ?? [])];
  }

  connectionGenerations(executionId) {
    return [...(this.connectionGenerationsByExecution.get(executionId) ?? new Set())].sort(
      (a, b) => a - b,
    );
  }

  executionIds() {
    return [
      ...new Set([
        ...this.createKeysByExecution.keys(),
        ...this.agentIdsByExecution.keys(),
        ...this.promptMessageIdsByExecution.keys(),
      ]),
    ];
  }

  connectionCount() {
    return this.generation;
  }

  refusedReconnectCount() {
    return this.refusedReconnects;
  }

  disconnectCount() {
    return this.manualDisconnects;
  }

  armDropResponse(name, match, options = {}) {
    let resolveFired;
    const fired = new Promise((resolvePromise) => {
      resolveFired = resolvePromise;
    });
    const rule = {
      name,
      match,
      disconnect: options.disconnect === true,
      count: 0,
      fired,
      resolve: resolveFired,
    };
    this.dropRules.push(rule);
    return {
      name,
      fired,
      count: () => rule.count,
      wasFired: () => rule.count > 0,
      remove: () => {
        const index = this.dropRules.indexOf(rule);
        if (index >= 0) this.dropRules.splice(index, 1);
      },
    };
  }

  armRefuseReconnects() {
    if (this.refusalRule !== null) throw new Error("refuse-reconnects already armed");
    let resolveFired;
    const fired = new Promise((resolvePromise) => {
      resolveFired = resolvePromise;
    });
    const rule = { name: "refuse-reconnects", count: 0, fired, resolve: resolveFired };
    this.refusalRule = rule;
    this.refuseReconnects = true;
    return {
      name: rule.name,
      fired,
      count: () => rule.count,
      wasFired: () => rule.count > 0,
    };
  }

  allowReconnects() {
    this.refuseReconnects = false;
    this.refusalRule = null;
  }

  disconnectNow() {
    let resolveFired;
    const fired = new Promise((resolvePromise) => {
      resolveFired = resolvePromise;
    });
    const pair = this.currentPair;
    let firedNow = false;
    if (pair && !pair.forced) {
      this.manualDisconnects += 1;
      this.disconnectPair(pair, "disconnect-now");
      firedNow = true;
    }
    resolveFired(firedNow);
    return {
      name: "disconnect-now",
      fired,
      count: () => (firedNow ? 1 : 0),
      wasFired: () => firedNow,
    };
  }

  installHubHook(name, hook) {
    let resolveFired;
    const fired = new Promise((resolvePromise) => {
      resolveFired = resolvePromise;
    });
    const handle = {
      name,
      fired,
      count: 0,
      resolve: resolveFired,
      active: true,
      remove: () => {
        handle.active = false;
        this.hubHooks = this.hubHooks.filter((entry) => entry.handle !== handle);
      },
    };
    this.hubHooks.push({ name, hook, handle });
    return handle;
  }

  async stop() {
    this.stopping = true;
    if (this.currentPair) {
      this.currentPair.forced = true;
      socketTerminate(this.currentPair.daemonSocket);
      socketTerminate(this.currentPair.hubSocket);
      this.currentPair = null;
    }
    for (const client of this.wss.clients) socketTerminate(client);
    await new Promise((resolvePromise) => {
      try {
        this.wss.close(() => resolvePromise());
      } catch {
        resolvePromise();
      }
    });
    this.server.closeIdleConnections?.();
    this.server.closeAllConnections?.();
    await new Promise((resolvePromise) => this.server.close(() => resolvePromise()));
  }

  async forwardHttp(request, response) {
    const method = request.method ?? "GET";
    const rawUrl = request.url ?? "/";
    const generation = this.generation;
    const headers = incomingHeaders(request.headers);
    const upstream = http.request(
      {
        host: this.target.hostname,
        port: Number(this.target.port),
        method,
        path: rawUrl,
        headers,
      },
      (upstreamResponse) => {
        const status = upstreamResponse.statusCode ?? 502;
        this.record(redactHttpEntry({ time: Date.now(), generation, method, rawUrl, status }));
        response.writeHead(status, upstreamResponse.headers);
        upstreamResponse.pipe(response);
        upstreamResponse.on("error", () => response.destroy());
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) {
        this.record(redactHttpEntry({ time: Date.now(), generation, method, rawUrl, status: 502 }));
        response.writeHead(502, { "content-type": "text/plain" });
      }
      response.end("fault-proxy upstream error");
    });
    request.on("aborted", () => upstream.destroy());
    request.pipe(upstream);
  }

  handleUpgrade(request, socket, head) {
    if (this.stopping) {
      socket.destroy();
      return;
    }
    if (this.refuseReconnects) {
      this.refusedReconnects += 1;
      if (this.refusalRule !== null) {
        this.refusalRule.count += 1;
        if (this.refusalRule.count === 1) this.refusalRule.resolve(true);
      }
      this.recordFault("refuse-reconnect", this.generation);
      socket.on("error", () => {});
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.destroy();
      return;
    }
    try {
      this.wss.handleUpgrade(request, socket, head, (daemonSocket) => {
        this.startPair(request, daemonSocket);
      });
    } catch {
      socket.destroy();
    }
  }

  startPair(request, daemonSocket) {
    const generation = ++this.generation;
    const pair = {
      generation,
      daemonSocket,
      hubSocket: null,
      forced: false,
      closedAt: null,
    };
    this.currentPair = pair;
    this.record({
      time: Date.now(),
      direction: "proxy",
      generation,
      type: "ws.open",
      requestId: null,
      ids: {},
    });

    const rawPath = request.url ?? "/";
    const targetUrl = `ws://${this.target.hostname}:${this.target.port}${rawPath}`;
    const headers = incomingHeaders(request.headers, { forWebSocket: true });
    let hubSocket;
    try {
      hubSocket = new this.WebSocket(targetUrl, { headers });
    } catch {
      this.recordFault("ws.hub_error", generation);
      socketTerminate(daemonSocket);
      return;
    }
    pair.hubSocket = hubSocket;
    const queued = [];
    const OPEN = this.WebSocket.OPEN;

    daemonSocket.on("message", (data) => {
      if (pair.forced) return;
      const raw = rawDataToText(data);
      if (this.handleDaemonFrame(pair, raw)) return;
      if (hubSocket.readyState === OPEN) hubSocket.send(raw);
      else queued.push(raw);
    });
    hubSocket.on("open", () => {
      this.record({
        time: Date.now(),
        direction: "proxy",
        generation,
        type: "ws.hub_open",
        requestId: null,
        ids: {},
      });
      if (pair.forced) {
        socketTerminate(hubSocket);
        return;
      }
      while (queued.length > 0) {
        const frame = queued.shift();
        if (hubSocket.readyState !== OPEN) break;
        hubSocket.send(frame);
      }
    });
    hubSocket.on("message", (data) => {
      if (pair.forced) return;
      const raw = rawDataToText(data);
      const outRaw = this.handleHubFrame(pair, raw);
      if (daemonSocket.readyState === OPEN) daemonSocket.send(outRaw);
    });
    daemonSocket.on("close", (code, reason) => {
      pair.closedAt = Date.now();
      this.record({
        time: pair.closedAt,
        direction: "proxy",
        generation,
        type: "ws.daemon_close",
        requestId: null,
        ids: { code: String(code) },
      });
      if (this.currentPair === pair) this.currentPair = null;
      if (!pair.forced) forwardClose(hubSocket, code, reason?.toString?.() ?? "");
      else socketTerminate(hubSocket);
    });
    hubSocket.on("close", (code, reason) => {
      pair.closedAt = Date.now();
      this.record({
        time: pair.closedAt,
        direction: "proxy",
        generation,
        type: "ws.hub_close",
        requestId: null,
        ids: { code: String(code) },
      });
      if (this.currentPair === pair) this.currentPair = null;
      if (!pair.forced) forwardClose(daemonSocket, code, reason?.toString?.() ?? "");
      else socketTerminate(daemonSocket);
    });
    daemonSocket.on("error", () => {
      this.recordFault("ws.daemon_error", generation);
      if (!pair.forced) socketTerminate(hubSocket);
    });
    hubSocket.on("error", () => {
      this.recordFault("ws.hub_error", generation);
      if (!pair.forced) socketTerminate(daemonSocket);
    });
  }

  disconnectPair(pair, reason) {
    if (!pair || pair.forced) return;
    pair.forced = true;
    if (this.currentPair === pair) this.currentPair = null;
    this.recordFault(`fault:${reason}`, pair.generation);
    socketTerminate(pair.daemonSocket);
    socketTerminate(pair.hubSocket);
  }

  noteConnectionForExecution(executionId, generation) {
    if (!executionId) return;
    let set = this.connectionGenerationsByExecution.get(executionId);
    if (set === undefined) {
      set = new Set();
      this.connectionGenerationsByExecution.set(executionId, set);
    }
    set.add(generation);
  }

  observeHubCounters(inspected, pair) {
    const inner = inspected.inner;
    if (!isRecord(inner)) return;
    const type = inspected.type;
    if (type === "create_agent_request") {
      const executionId = inspected.ids.executionId ?? inspected.ids.idempotencyKey;
      if (!executionId) return;
      this.noteConnectionForExecution(executionId, pair.generation);
      const key = typeof inner.idempotencyKey === "string" ? inner.idempotencyKey : "(missing-key)";
      const keys = this.createKeysByExecution.get(executionId) ?? [];
      keys.push(key);
      this.createKeysByExecution.set(executionId, keys);
      const requestId = stringField(inner, "requestId");
      if (requestId) this.requestExecution.set(requestId, executionId);
      return;
    }
    if (type === "send_agent_message_request") {
      const messageId = stringField(inner, "messageId");
      const executionId = messageId ?? inspected.ids.executionId;
      if (!executionId) return;
      this.noteConnectionForExecution(executionId, pair.generation);
      const sends = this.promptMessageIdsByExecution.get(executionId) ?? [];
      if (messageId !== undefined) sends.push(messageId);
      this.promptMessageIdsByExecution.set(executionId, sends);
      const agentId = stringField(inner, "agentId");
      if (agentId !== undefined) {
        const ids = this.agentIdsByExecution.get(executionId) ?? new Set();
        ids.add(agentId);
        this.agentIdsByExecution.set(executionId, ids);
      }
      return;
    }
    const executionId = inspected.ids.executionId;
    if (executionId) this.noteConnectionForExecution(executionId, pair.generation);
  }

  observeDaemonCounters(inspected, pair) {
    const inner = inspected.inner;
    if (!isRecord(inner)) return;
    if (inspected.type === "status") {
      const payload = isRecord(inner.payload) ? inner.payload : undefined;
      if (payload?.status !== "agent_created") return;
      const requestId = stringField(payload, "requestId");
      const executionId =
        (requestId ? this.requestExecution.get(requestId) : undefined) ?? inspected.ids.executionId;
      if (!executionId) return;
      this.noteConnectionForExecution(executionId, pair.generation);
      const payloadAgent = isRecord(payload.agent) ? payload.agent : undefined;
      const agentId = stringField(payload, "agentId") ?? stringField(payloadAgent, "id");
      if (agentId !== undefined) {
        const ids = this.agentIdsByExecution.get(executionId) ?? new Set();
        ids.add(agentId);
        this.agentIdsByExecution.set(executionId, ids);
      }
      return;
    }
    const executionId = inspected.ids.executionId ?? inspected.ids.messageId;
    if (executionId) this.noteConnectionForExecution(executionId, pair.generation);
  }

  handleDaemonFrame(pair, raw) {
    const inspected = inspectWsFrame(raw);
    this.observeDaemonCounters(inspected, pair);
    this.record({
      time: Date.now(),
      direction: "daemon->hub",
      generation: pair.generation,
      type: inspected.type,
      requestId: inspected.requestId,
      ids: inspected.ids,
    });
    for (let index = 0; index < this.dropRules.length; index += 1) {
      const rule = this.dropRules[index];
      let matched = false;
      try {
        matched = rule.match(inspected.inner, inspected) === true;
      } catch {
        matched = false;
      }
      if (!matched) continue;
      this.dropRules.splice(index, 1);
      rule.count += 1;
      if (rule.count === 1) {
        rule.resolve({ name: rule.name, generation: pair.generation, ids: inspected.ids });
      }
      this.recordFault(`fault:${rule.name}`, pair.generation);
      if (rule.disconnect) {
        this.disconnectPair(pair, "drop-disconnect");
      }
      return true;
    }
    return pair.forced;
  }

  applyHubHooks(pair, raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return raw;
    }
    if (!isRecord(parsed)) return raw;
    const isEnvelope = parsed.type === "session" && isRecord(parsed.message);
    let inner = isEnvelope ? parsed.message : parsed;
    if (!isRecord(inner)) return raw;
    let changed = false;
    for (const entry of [...this.hubHooks]) {
      if (!entry.handle.active) continue;
      let result;
      try {
        result = entry.hook(inner, { generation: pair.generation });
      } catch {
        result = undefined;
      }
      if (result === true) {
        changed = true;
      } else if (isRecord(result)) {
        inner = result;
        changed = true;
      } else {
        continue;
      }
      entry.handle.count += 1;
      if (entry.handle.count === 1) entry.handle.resolve(true);
      this.recordFault(`fault:${entry.name}`, pair.generation);
    }
    if (!changed) return raw;
    if (isEnvelope) parsed.message = inner;
    return JSON.stringify(isEnvelope ? parsed : inner);
  }

  handleHubFrame(pair, raw) {
    const outRaw = this.applyHubHooks(pair, raw);
    const inspected = inspectWsFrame(outRaw);
    this.observeHubCounters(inspected, pair);
    this.record({
      time: Date.now(),
      direction: "hub->daemon",
      generation: pair.generation,
      type: inspected.type,
      requestId: inspected.requestId,
      ids: inspected.ids,
    });
    return outRaw;
  }
}
