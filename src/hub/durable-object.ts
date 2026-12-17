import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import type { HubContext, SocketTransport } from "./context";
import { doSql } from "../db/sql";
import { migrate } from "../db/schema";
import { ingest, type IngestInput, type IngestResult } from "./ingest";
import { replayReceipt } from "./process";
import { runDue, nextAlarmAt } from "./scheduler";
import { processDueNotifications } from "./notifications";
import { simulate } from "./simulate";
import { createGitHubClient } from "../github/client";
import { createWorkersAiClassifier, type WorkersAiLike } from "../ai/classifier";
import { generateConfigWithWorkersAi } from "../ai/config-generator";
import { getPartialContentMap } from "../config/partials-store";
import {
  authenticateDaemon,
  createEnrollmentToken,
  createPairingKey,
  handleDaemonDelete,
  handleDaemonPatch,
  handleEnroll,
  handleIssueEnrollmentToken,
} from "../daemons/enrollment";
import {
  cancelQueuedRun,
  renameDaemon,
  revokeDaemon,
  setDaemonExecute,
  setDaemonMaxConcurrent,
} from "../daemons/admin";
import {
  acceptSession,
  closeSession,
  handleFrame,
  markSessionReady,
  type DaemonSessionProtocol,
} from "../daemons/session";
import { createDispatcher } from "../daemons/dispatcher";
import { handleMcp, handleSessionMcp } from "../executions/mcp";
import {
  handleExecutionGitHubCredential,
  handleSessionGitHubCredential,
} from "../executions/github-credential";
import { handleDeviceRequest } from "../api/device";
import { handleV1Request } from "../api/v1";
import { handlePanel } from "../panel/router";
import { stopRun } from "../executions/stop";
import type { PanelDeps, PanelServices } from "../panel/services";
import { pickCurrentSocket } from "./socket-select";
import { setRepositoryEnabled as setGithubRepositoryEnabled, syncGitHub } from "./github-sync";
import { handleInboundWebhook } from "../webhooks/inbound";
import {
  decideAlarmAction,
  invalidateAlarmMemory,
  memoryAfterAlarmWrite,
  UNKNOWN_ALARM_MEMORY,
  type AlarmMemory,
} from "./alarm-dedupe";

// The single HubDO (design §2): SQLite storage, one Alarm driving all timers
// (§6), hibernatable WebSockets tagged by daemonId. Every entry point ends by
// re-arming the alarm; errors are logged (never with secrets) and never leave
// the alarm unset — the Worker's */10 cron + reconcile() is the backstop.

interface SocketAttachment {
  daemonId: string;
  generation: number;
  sessionProtocol: DaemonSessionProtocol;
}

const SENSITIVE_KEY = /secret|token|authorization|private|pepper|credential|password|api[_-]?key/i;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactFields(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (fields === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!SENSITIVE_KEY.test(key)) out[key] = value;
  }
  return out;
}

/** Accept a PEM pasted with literal "\n" escapes (common with secret stores). */
function normalizePem(pem: string | undefined): string {
  const value = pem ?? "";
  return value.includes("\\n") ? value.replace(/\\n/g, "\n") : value;
}

export class HubDO extends DurableObject<Env> {
  private readonly hub: HubContext;
  /**
   * R7: the constructor-time migrate() failure, if any. While set, no
   * entry point serves against the (possibly broken) schema; each entry
   * point retries migrate() first so a transient failure recovers.
   */
  private migrateError: unknown = null;
  /**
   * Best-effort in-memory mirror of storage's current alarm. `unknown`
   * means eviction, an alarm firing, or a failed/uncertain operation; it
   * never authorizes skipping a write by itself. All writes are serialized
   * through `alarmWriteQueue` so the mirror is updated in storage order.
   */
  private alarmMemory: AlarmMemory = UNKNOWN_ALARM_MEMORY;
  private alarmWriteQueue: Promise<void> = Promise.resolve();
  private alarmGeneration = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const sql = doSql(ctx.storage);
    const sockets: SocketTransport = {
      send: (daemonId, frame) => {
        let list: WebSocket[];
        try {
          list = this.ctx.getWebSockets(daemonId);
        } catch {
          return false;
        }
        // Fix 1: listing order is not guaranteed and just-superseded sockets
        // may still appear — send only to the current (OPEN, highest
        // generation) socket, never fall back to an older generation.
        const picked = pickCurrentSocket(list, daemonId, (ws) => this.attachmentFor(ws));
        if (picked === undefined) return false;
        try {
          picked.socket.send(frame);
          return true;
        } catch {
          return false;
        }
      },
      close: (daemonId, code, reason) => {
        let list: WebSocket[];
        try {
          list = this.ctx.getWebSockets(daemonId);
        } catch {
          return;
        }
        for (const ws of list) {
          try {
            ws.close(code, reason);
          } catch {
            // Already closed.
          }
        }
      },
      connected: (daemonId) => {
        let list: WebSocket[];
        try {
          list = this.ctx.getWebSockets(daemonId);
        } catch {
          return undefined;
        }
        // Fix 1: same selection rule as send — OPEN sockets only, highest
        // generation wins; no suitable socket means not connected.
        const picked = pickCurrentSocket(list, daemonId, (ws) => this.attachmentFor(ws));
        return picked === undefined ? undefined : { generation: picked.generation };
      },
    };

    const ai: WorkersAiLike =
      env.AI !== undefined && env.AI !== null
        ? (env.AI as unknown as WorkersAiLike)
        : {
            run: () => Promise.reject(new Error("Workers AI binding unavailable")),
          };

    this.hub = {
      sql,
      now: () => Date.now(),
      uuid: () => crypto.randomUUID(),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      secrets: {
        webhookSecret: env.WEBHOOK_SECRET ?? "",
        pepper: env.PEPPER ?? "",
        completionSecret: env.COMPLETION_SECRET ?? "",
        appId: env.GITHUB_APP_ID ?? "",
        appPrivateKeyPem: normalizePem(env.GITHUB_APP_PRIVATE_KEY),
      },
      publicUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
      github: createGitHubClient({
        appId: env.GITHUB_APP_ID ?? "",
        privateKeyPem: normalizePem(env.GITHUB_APP_PRIVATE_KEY),
        // Empty GITHUB_API_BASE (the wrangler.jsonc var default) means the
        // real api.github.com; a non-empty value (local dev / tests) wins.
        apiBase: env.GITHUB_API_BASE ? env.GITHUB_API_BASE : undefined,
        sql,
        pepper: env.PEPPER ?? "",
        now: () => Date.now(),
      }),
      classifier: createWorkersAiClassifier({ ai, model: env.AI_MODEL ?? "" }),
      sockets,
      dispatcher: createDispatcher(),
      log: (level, event, fields) => {
        try {
          console.log(JSON.stringify({ level, event, ...redactFields(fields) }));
        } catch {
          console.log(`${level} ${event}`);
        }
      },
      fetch: (input, init) => fetch(input as string, init),
      armAlarm: () => this.armAlarm(),
    };

    ctx.blockConcurrencyWhile(async () => {
      // R7: record (don't swallow) a migrate failure — entry points gate
      // on it below and retry migrate() so a transient error recovers.
      this.attemptMigrate("constructor");
      await this.armAlarm();
    });
  }

  // -- Migration gate (R7) ------------------------------------------------------

  /** Run migrate(), recording any failure in `migrateError`. Logs loudly. */
  private attemptMigrate(entryPoint: string): boolean {
    try {
      migrate(this.hub.sql);
    } catch (error) {
      this.migrateError = error;
      this.hub.log("error", "hub.migrate_failed", {
        entryPoint,
        error: errorMessage(error),
      });
      this.hub.log("error", "hub.unavailable", {
        entryPoint,
        error: errorMessage(error),
      });
      return false;
    }
    if (this.migrateError !== null) {
      this.hub.log("info", "hub.migrate_recovered", { entryPoint });
    }
    this.migrateError = null;
    return true;
  }

  /**
   * True when the schema is usable. When a previous migrate() failed,
   * retries it (transient errors recover on the next entry point); on
   * failure the caller must refuse service (503 / rethrow).
   */
  private ensureMigrated(entryPoint: string): boolean {
    if (this.migrateError === null) return true;
    return this.attemptMigrate(entryPoint);
  }

  private hubUnavailableError(): Error {
    return this.migrateError instanceof Error ? this.migrateError : new Error("hub_unavailable");
  }

  // -- RPC entry points (called from the Worker via stub) ---------------------

  async ingest(v: IngestInput): Promise<IngestResult> {
    if (!this.ensureMigrated("ingest")) {
      // R7: never ingest against a broken schema. Rethrowing makes the
      // Worker answer 500 (via its ingest catch) so GitHub redelivers.
      throw this.hubUnavailableError();
    }
    try {
      const result = ingest(this.hub, v);
      return result;
    } catch (error) {
      this.hub.log("error", "hub.ingest_failed", { error: errorMessage(error) });
      // Propagate: the Worker answers 500 so GitHub marks the delivery failed
      // and reconciliation (§6) redelivers it. Nothing was committed.
      throw error;
    } finally {
      await this.armAlarm();
    }
  }

  async reconcile(): Promise<void> {
    if (!this.ensureMigrated("reconcile")) {
      // R7: rethrow so the cron invocation fails visibly and the next
      // cron tick retries (ensureMigrated retries migrate() first).
      throw this.hubUnavailableError();
    }
    try {
      const now = this.hub.now();
      this.hub.sql.run(
        "INSERT INTO meta (key, value) VALUES ('next_reconcile_at', ?) " +
          "ON CONFLICT(key) DO NOTHING",
        String(now),
      );
    } catch (error) {
      this.hub.log("error", "hub.reconcile_failed", { error: errorMessage(error) });
    } finally {
      await this.armAlarm();
    }
  }

  // -- HTTP / WebSocket entry point -------------------------------------------

  async fetch(request: Request): Promise<Response> {
    try {
      if (!this.ensureMigrated("fetch")) {
        // R7: 503 hub_unavailable instead of serving a broken schema.
        return Response.json({ error: "hub_unavailable" }, { status: 503 });
      }
      const response = await this.route(request);
      return response;
    } catch (error) {
      this.hub.log("error", "hub.fetch_failed", {
        path: safePath(request),
        error: errorMessage(error),
      });
      return Response.json({ error: "internal_error" }, { status: 500 });
    } finally {
      await this.armAlarm();
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // F2: fail closed with 503 when the hub secrets are unconfigured, for
    // every daemon endpoint (including the socket upgrade) and the agent
    // execution MCP endpoint. Logged once (meta flag survives eviction).
    const secretsGate = this.secretsGateResponse(path);
    if (secretsGate !== null) return secretsGate;

    // Daemon WebSocket upgrade.
    if (path === "/api/daemons/socket") {
      const upgrade = (request.headers.get("Upgrade") ?? "").toLowerCase();
      if (upgrade !== "websocket") {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      return this.handleDaemonSocket(request);
    }

    // Daemon enrollment + self-service patch/delete.
    if (path === "/api/daemons/enroll" && request.method === "POST") {
      return handleEnroll(this.hub, request);
    }
    // Real Paseo CLI pairing exchange (Fix 1): Bearer pairing key -> 201
    // one-time enrollment token for POST /api/daemons/enroll.
    if (path === "/api/v1/daemons/enrollment-tokens") {
      if (request.method !== "POST") {
        return Response.json({ error: "method_not_allowed" }, { status: 405 });
      }
      return handleIssueEnrollmentToken(this.hub, request);
    }
    // Device authorization + agent config API (spec §2/§4): public /
    // Bearer-authenticated JSON APIs handled before the panel. The
    // /api/v1/daemons/enrollment-tokens exchange above keeps priority
    // over the generic /api/v1/* handler.
    if (path === "/api/device/code" || path === "/api/device/token") {
      return handleDeviceRequest(this.hub, request);
    }
    if (path.startsWith("/api/v1/")) {
      return handleV1Request(this.hub, request);
    }

    const daemonMatch = /^\/api\/daemons\/([^/]+)$/u.exec(path);
    if (daemonMatch !== null) {
      const daemonId = decodeSegment(daemonMatch[1]!);
      if (request.method === "PATCH") {
        return handleDaemonPatch(this.hub, request, daemonId);
      }
      if (request.method === "DELETE") {
        return handleDaemonDelete(this.hub, request, daemonId);
      }
      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    }

    // Inbound webhook triggers (`webhook.received`): authenticated here in
    // the DO by per-endpoint Bearer secret (constant-time verifier compare);
    // the Worker forwards these untouched (no edge HMAC gate applies).
    const inboundWebhookMatch = /^\/webhooks\/([^/]+)$/u.exec(path);
    if (inboundWebhookMatch !== null) {
      return handleInboundWebhook(this.hub, request, decodeSegment(inboundWebhookMatch[1]!));
    }

    // Agent execution completion MCP endpoint.
    const mcpMatch = /^\/agent-executions\/([^/]+)\/mcp$/u.exec(path);
    if (mcpMatch !== null) {
      return handleMcp(this.hub, decodeSegment(mcpMatch[1]!), request);
    }
    const sessionMcpMatch = /^\/agent-sessions\/([^/]+)\/mcp$/u.exec(path);
    if (sessionMcpMatch !== null) {
      return handleSessionMcp(this.hub, decodeSegment(sessionMcpMatch[1]!), request);
    }

    // On-demand GitHub credentials for agents (issue #26): same secrets
    // gate as the MCP routes above (the /agent-* prefixes), own HMAC
    // capability labels. The Worker forwards these untouched to the DO.
    const execCredentialMatch = /^\/agent-executions\/([^/]+)\/github-credential$/u.exec(path);
    if (execCredentialMatch !== null) {
      return handleExecutionGitHubCredential(
        this.hub,
        decodeSegment(execCredentialMatch[1]!),
        request,
      );
    }
    const sessionCredentialMatch = /^\/agent-sessions\/([^/]+)\/github-credential$/u.exec(path);
    if (sessionCredentialMatch !== null) {
      return handleSessionGitHubCredential(
        this.hub,
        decodeSegment(sessionCredentialMatch[1]!),
        request,
      );
    }

    // Panel (owns "/" redirect, "/panel" and "/panel/*"; null otherwise).
    const panelResponse = await handlePanel(request, this.panelDeps());
    if (panelResponse !== null) return panelResponse;

    return Response.json({ error: "not_found" }, { status: 404 });
  }

  /** F2 gate: 503 hub_secrets_unconfigured for daemon + MCP paths when PEPPER/COMPLETION_SECRET is empty. */
  private secretsGateResponse(path: string): Response | null {
    const gated =
      path.startsWith("/api/daemons/") ||
      path.startsWith("/agent-executions/") ||
      path.startsWith("/agent-sessions/");
    if (!gated) return null;
    const pepper = this.env.PEPPER ?? "";
    const completionSecret = this.env.COMPLETION_SECRET ?? "";
    if (pepper !== "" && completionSecret !== "") return null;
    const warned = this.hub.sql.one<{ value: string | null }>(
      "SELECT value FROM meta WHERE key = 'hub_secrets_unconfigured_warned'",
    );
    if (warned?.value !== "1") {
      this.hub.sql.run(
        "INSERT INTO meta (key, value) VALUES ('hub_secrets_unconfigured_warned', '1') " +
          "ON CONFLICT(key) DO UPDATE SET value = '1'",
      );
      this.hub.log("warn", "hub.secrets_unconfigured", {
        pepperSet: pepper !== "",
        completionSecretSet: completionSecret !== "",
      });
    }
    return Response.json(
      { error: "hub_secrets_unconfigured" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  private async handleDaemonSocket(request: Request): Promise<Response> {
    // F19 (upstream registry upgrade): missing daemon-id header or bearer
    // credential -> 401; daemon id present but bad credential / unknown /
    // revoked -> 403.
    const daemonIdHeader = request.headers.get("x-paseo-daemon-id");
    const authorization = request.headers.get("authorization") ?? "";
    const credential = authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
    if (daemonIdHeader === null || daemonIdHeader === "" || credential === "") {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const daemon = await authenticateDaemon(this.hub, request.headers);
    if (daemon === null) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }

    // F13: negotiate the session protocol from the upgrade offer. The
    // daemon side only treats the connection as session-v1 when the 101
    // response echoes x-paseo-session-protocol: 1 (relationship-remote).
    const sessionProtocol: DaemonSessionProtocol =
      request.headers.get("x-paseo-session-protocol") === "1" ? "session-v1" : "legacy";

    // F15: supersede any older socket for this daemon (upstream registry
    // semantics: previous socket closed with 4001 "replaced").
    for (const ws of this.ctx.getWebSockets(daemon.id)) {
      try {
        ws.close(4001, "replaced");
      } catch {
        // Already closed.
      }
    }

    let generation: number;
    let helloFrame: string | null;
    let ready: boolean;
    try {
      const accepted = acceptSession(this.hub, daemon, { sessionProtocol });
      generation = accepted.generation;
      helloFrame = accepted.helloFrame;
      ready = accepted.ready;
    } catch (error) {
      this.hub.log("warn", "hub.daemon_socket_accept_failed", {
        daemonId: daemon.id,
        error: errorMessage(error),
      });
      return Response.json({ error: "forbidden" }, { status: 403 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [daemon.id]);
    server.serializeAttachment({
      daemonId: daemon.id,
      generation,
      sessionProtocol,
    } satisfies SocketAttachment);
    if (helloFrame !== null) {
      try {
        server.send(helloFrame);
      } catch (error) {
        this.hub.log("warn", "hub.daemon_hello_send_failed", {
          daemonId: daemon.id,
          generation,
          error: errorMessage(error),
        });
      }
    }
    if (ready) {
      // Legacy: ready immediately (no hello, no server_info wait). Fire
      // the connected handlers now that the socket is attached.
      await markSessionReady(this.hub, daemon.id, generation);
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: sessionProtocol === "session-v1" ? { "x-paseo-session-protocol": "1" } : undefined,
    });
  }

  // -- Hibernatable WebSocket handlers -----------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.ensureMigrated("webSocketMessage")) {
      // R7: drop the frame (rethrown to the runtime) rather than process
      // it against a broken schema.
      throw this.hubUnavailableError();
    }
    try {
      const attachment = this.attachmentFor(ws);
      if (attachment === null) {
        this.hub.log("warn", "hub.ws_message_no_attachment", {});
        return;
      }
      const text =
        typeof message === "string"
          ? message
          : new TextDecoder().decode(new Uint8Array(message as ArrayBuffer));
      await handleFrame(this.hub, attachment.daemonId, attachment.generation, text);
    } catch (error) {
      this.hub.log("error", "hub.ws_message_failed", { error: errorMessage(error) });
    } finally {
      await this.armAlarm();
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      const attachment = this.attachmentFor(ws);
      if (attachment !== null) {
        closeSession(this.hub, attachment.daemonId, attachment.generation);
      }
    } catch (error) {
      this.hub.log("error", "hub.ws_close_failed", { error: errorMessage(error) });
    } finally {
      await this.armAlarm();
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    try {
      const attachment = this.attachmentFor(ws);
      if (attachment !== null) {
        closeSession(this.hub, attachment.daemonId, attachment.generation);
      }
    } catch (closeError) {
      this.hub.log("error", "hub.ws_error_close_failed", {
        error: errorMessage(error),
        closeError: errorMessage(closeError),
      });
    } finally {
      await this.armAlarm();
    }
  }

  // -- Alarm --------------------------------------------------------------------

  async alarm(): Promise<void> {
    // The runtime consumes the alarm before invoking this handler. Invalidate
    // the mirror before any other logic (including the migration gate) so a
    // re-computed identical target can never be mistaken as already armed.
    this.alarmGeneration += 1;
    this.alarmMemory = invalidateAlarmMemory();
    if (!this.ensureMigrated("alarm")) {
      // R7: rethrow (the runtime retries alarms); the next delivery
      // retries migrate() via ensureMigrated.
      throw this.hubUnavailableError();
    }
    try {
      await runDue(this.hub);
    } catch (error) {
      this.hub.log("error", "hub.alarm_failed", { error: errorMessage(error) });
    } finally {
      await this.armAlarm();
    }
  }

  /** Serialize alarm writes so a successful mirror update matches storage order. */
  private armAlarm(): Promise<void> {
    const run = this.alarmWriteQueue.then(() => this.armAlarmSerialized());
    this.alarmWriteQueue = run.catch(() => undefined);
    return run;
  }

  private async readAlarmMemory(): Promise<AlarmMemory> {
    if (this.alarmMemory.state !== "unknown") return this.alarmMemory;
    try {
      const at = await this.ctx.storage.getAlarm();
      this.alarmMemory = at === null ? { state: "none" } : { state: "set", at };
    } catch (error) {
      // A read failure leaves the state unknown; the write decision below is
      // then deliberately conservative (set/delete instead of skipping).
      this.alarmMemory = UNKNOWN_ALARM_MEMORY;
      this.hub.log("warn", "hub.alarm_read_failed", { error: errorMessage(error) });
    }
    return this.alarmMemory;
  }

  private async armAlarmSerialized(): Promise<void> {
    // R7: with a broken schema there is nothing trustworthy to schedule
    // from; the next entry point (cron reconcile / fetch / ...) retries
    // migrate() via ensureMigrated and re-arms on success.
    if (this.migrateError !== null) return;
    try {
      const next = nextAlarmAt(this.hub);
      const readGeneration = this.alarmGeneration;
      let memory = await this.readAlarmMemory();
      if (readGeneration !== this.alarmGeneration) {
        memory = UNKNOWN_ALARM_MEMORY;
        this.alarmMemory = UNKNOWN_ALARM_MEMORY;
      }
      const action = decideAlarmAction({ next, now: this.hub.now(), memory });
      if (action.type === "skip") return;

      const writeGeneration = this.alarmGeneration;
      try {
        if (action.type === "delete") {
          await this.ctx.storage.deleteAlarm();
        } else {
          await this.ctx.storage.setAlarm(action.at);
        }
      } catch (error) {
        // The write may or may not have been applied. Forget everything and
        // let the next armAlarm() read storage / retry conservatively.
        this.alarmMemory = UNKNOWN_ALARM_MEMORY;
        throw error;
      }
      this.alarmMemory =
        writeGeneration === this.alarmGeneration
          ? memoryAfterAlarmWrite(action)
          : UNKNOWN_ALARM_MEMORY;
    } catch (error) {
      this.hub.log("error", "hub.arm_alarm_failed", { error: errorMessage(error) });
    }
  }

  // -- Helpers --------------------------------------------------------------------

  private attachmentFor(ws: WebSocket): SocketAttachment | null {
    try {
      const raw: unknown = ws.deserializeAttachment();
      if (raw === null || typeof raw !== "object") return null;
      const record = raw as Record<string, unknown>;
      const daemonId = record["daemonId"];
      const generation = record["generation"];
      if (typeof daemonId !== "string" || daemonId === "") return null;
      if (typeof generation !== "number" || !Number.isFinite(generation)) return null;
      const sessionProtocol: DaemonSessionProtocol =
        record["sessionProtocol"] === "legacy" ? "legacy" : "session-v1";
      return { daemonId, generation, sessionProtocol };
    } catch {
      return null;
    }
  }

  private panelDeps(): PanelDeps {
    const hub = this.hub;
    const env = this.env;
    const services: PanelServices = {
      // Forward the panel-approved permissions (enrollment.ts accepts
      // `{ permissions }` and stores it with the pairing code).
      createEnrollmentToken: (options) => createEnrollmentToken(hub, options),
      createPairingKey: (options) => createPairingKey(hub, options),
      renameDaemon: async (daemonId, slug, actor) => renameDaemon(hub, daemonId, slug, actor),
      revokeDaemon: async (daemonId, actor) => {
        revokeDaemon(hub, daemonId, actor);
      },
      setDaemonExecute: async (daemonId, enabled, actor) => {
        setDaemonExecute(hub, daemonId, enabled, actor);
      },
      setDaemonMaxConcurrent: async (daemonId, n, actor) => {
        await setDaemonMaxConcurrent(hub, daemonId, n, actor);
      },
      cancelQueuedRun: async (runId, actor) => {
        const cancelled = cancelQueuedRun(hub, runId, actor);
        // Panel-cancelled runs are terminal (rejected): deliver the 👎 that
        // cancelQueuedRun enqueued atomically; failures stay pending.
        if (cancelled) await processDueNotifications(hub);
      },
      stopRun: (runId, actor) => stopRun(hub, runId, actor),
      replayReceipt: async (receiptId) => {
        replayReceipt(hub, receiptId);
      },
      simulate: (input) => simulate(hub, input),
      isConnected: (daemonId) => hub.sockets.connected(daemonId) !== undefined,
      syncGitHub: async () => syncGitHub(hub),
      setRepositoryEnabled: async (installationId, repositoryId, enabled, actor) => {
        setGithubRepositoryEnabled(hub, installationId, repositoryId, enabled, actor);
      },
      generateConfig: (input) =>
        generateConfigWithWorkersAi({
          ai: env.AI !== undefined && env.AI !== null ? (env.AI as unknown as WorkersAiLike) : null,
          primaryModel: env.CONFIG_AI_MODEL,
          fallbackModel: env.AI_MODEL,
          partials: getPartialContentMap(hub.sql),
          ...input,
        }),
    };
    const isSet = (value: string | undefined): boolean => value !== undefined && value !== "";
    return {
      ctx: hub,
      services,
      // Workers Static Assets binding (web/dist SPA). The panel handler
      // calls it only for /panel paths; shell/assets are public (no data),
      // all /panel/api/* data requires a session (auth-plan §5).
      assets: env.ASSETS as unknown as PanelDeps["assets"],
      env: {},
      // Optional SETUP_TOKEN secret value for setup/break-glass handlers
      // (never logged/audited/returned); "" disables both flows.
      setupToken: env.SETUP_TOKEN ?? "",
      // Boolean-only secret presence flags (never the values).
      secrets: {
        webhookSecretSet: isSet(env.WEBHOOK_SECRET),
        pepperSet: isSet(env.PEPPER),
        completionSecretSet: isSet(env.COMPLETION_SECRET),
        appIdSet: isSet(env.GITHUB_APP_ID),
        appPrivateKeySet: isSet(env.GITHUB_APP_PRIVATE_KEY),
        setupTokenSet: isSet(env.SETUP_TOKEN),
      },
    };
  }
}

function safePath(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "(unknown)";
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
