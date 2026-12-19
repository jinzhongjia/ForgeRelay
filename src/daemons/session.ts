import type { HubContext } from "../hub/context";
import { getDaemonRow, rowToDaemon, type DaemonRecord } from "./enrollment";
import { resolveRpc, runWorkspaceArchives } from "./rpc";
import { resolveProjectListResponse } from "./projects";
import { resolveProviderReply } from "./providers";
import {
  handleAgentStream,
  handleAgentUpdate,
  listLiveExecutionsByAgentId,
} from "../executions/lifecycle";
import { markArchiveDueOnIdle, prepareWorkspaceArchivesForConnect } from "../executions/archive";

// WebSocket session semantics (plan §5) ported from upstream
// `.reference/hub/src/daemons/registry.ts`:
//   accept()          -> generation bump, previous pending RPCs lost, hello
//                        (session-v1 only; legacy is ready immediately)
//   receive()         -> stale generation ignored, bad JSON closes 4400
//   acceptServerInfo()-> permissions must match enrollment else close 4403
// Generation and connection state live in the daemons row (survives DO
// eviction); agent-RPC features from server_info are kept in meta, keyed
// `daemon_features:{daemonId}`, and the negotiated session protocol in
// `daemon_session_protocol:{daemonId}`, since the daemons table has no
// columns for them.

export interface DaemonFeatures {
  hubAgentRpc: boolean;
  agentRequestReceipts: boolean;
  providersSnapshot: boolean;
}

export function daemonFeaturesMetaKey(daemonId: string): string {
  return `daemon_features:${daemonId}`;
}

export function hasAgentRpcSupport(features: DaemonFeatures | null): boolean {
  return features?.hubAgentRpc === true && features.agentRequestReceipts;
}

export function getDaemonFeatures(ctx: HubContext, daemonId: string): DaemonFeatures | null {
  const row = ctx.sql.one<{ value: string | null }>(
    "SELECT value FROM meta WHERE key = ?",
    daemonFeaturesMetaKey(daemonId),
  );
  if (row === undefined || row.value === null) return null;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    return {
      hubAgentRpc: parsed["hubAgentRpc"] === true,
      agentRequestReceipts: parsed["agentRequestReceipts"] === true,
      providersSnapshot: parsed["providersSnapshot"] === true,
    };
  } catch {
    return null;
  }
}

/** Test/seed helper: persist features exactly as a server_info would. */
export function recordDaemonFeatures(
  ctx: HubContext,
  daemonId: string,
  features: Partial<DaemonFeatures>,
): void {
  const stored = {
    hubAgentRpc: features.hubAgentRpc === true,
    agentRequestReceipts: features.agentRequestReceipts === true,
    providersSnapshot: features.providersSnapshot === true,
    features: {
      hubAgentRpc: features.hubAgentRpc === true,
      agentRequestReceipts: features.agentRequestReceipts === true,
      ...(features.providersSnapshot === true ? { providersSnapshot: true } : {}),
    },
    updatedAt: ctx.now(),
  };
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    daemonFeaturesMetaKey(daemonId),
    JSON.stringify(stored),
  );
}

/**
 * Session protocol negotiated at upgrade (upstream registry.ts
 * DaemonSessionProtocol): "session-v1" when the daemon offers
 * `x-paseo-session-protocol: 1`, otherwise "legacy".
 */
export type DaemonSessionProtocol = "legacy" | "session-v1";

export function daemonSessionProtocolMetaKey(daemonId: string): string {
  return `daemon_session_protocol:${daemonId}`;
}

/** Persisted protocol for the daemon's current session (meta; the daemons table has no column). */
export function getDaemonSessionProtocol(
  ctx: HubContext,
  daemonId: string,
): DaemonSessionProtocol | null {
  const row = ctx.sql.one<{ value: string | null }>(
    "SELECT value FROM meta WHERE key = ?",
    daemonSessionProtocolMetaKey(daemonId),
  );
  return row?.value === "legacy" || row?.value === "session-v1" ? row.value : null;
}

export function recordDaemonSessionProtocol(
  ctx: HubContext,
  daemonId: string,
  protocol: DaemonSessionProtocol,
): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    daemonSessionProtocolMetaKey(daemonId),
    protocol,
  );
}

export interface AcceptedSession {
  generation: number;
  /** Exact upstream hello frame for session-v1; null for legacy (no hello is sent). */
  helloFrame: string | null;
  sessionProtocol: DaemonSessionProtocol;
  /** True when the session is ready immediately (legacy); session-v1 waits for server_info. */
  ready: boolean;
}

export interface AcceptSessionOptions {
  sessionProtocol?: DaemonSessionProtocol;
}

/**
 * Accept a new socket session for a daemon: bump daemons.generation,
 * mark the previous generation's sent RPCs 'lost', clear the previous
 * session's agent-RPC features (a legacy session's features are unknown,
 * so it is not dispatchable), and — for session-v1 — build the exact
 * upstream `hello` frame for the caller to send on the socket.
 *
 * Legacy sessions (no `x-paseo-session-protocol: 1` offer) are ready
 * immediately (upstream registry accept -> markReady): connected is set
 * right away and no hello is sent. The caller must still invoke
 * {@link markSessionReady} after the socket is attached so connected
 * handlers (dispatch/resubscribe) run against the live socket.
 * session-v1 sessions become ready only when server_info is accepted.
 */
export function acceptSession(
  ctx: HubContext,
  daemon: DaemonRecord | string,
  options?: AcceptSessionOptions,
): AcceptedSession {
  const daemonId = typeof daemon === "string" ? daemon : daemon.id;
  const sessionProtocol: DaemonSessionProtocol = options?.sessionProtocol ?? "session-v1";
  const ready = sessionProtocol === "legacy";
  const outcome = ctx.sql.transaction(() => {
    const row = getDaemonRow(ctx, daemonId);
    if (row === undefined) throw new Error(`daemon not found: ${daemonId}`);
    if (row.status !== "active") throw new Error(`daemon not active: ${daemonId}`);
    const generation = row.generation + 1;
    ctx.sql.run(
      "UPDATE daemons SET generation = ?, connected = ?, last_seen_at = ? WHERE id = ?",
      generation,
      ready ? 1 : 0,
      ctx.now(),
      daemonId,
    );
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE daemon_id = ? AND status = 'sent'",
      daemonId,
    );
    // Features belong to a session: a fresh session starts unknown until
    // server_info records them (legacy sessions never do, upstream
    // DaemonAgents.supported=false until server_info).
    ctx.sql.run("DELETE FROM meta WHERE key = ?", daemonFeaturesMetaKey(daemonId));
    recordDaemonSessionProtocol(ctx, daemonId, sessionProtocol);
    return generation;
  });
  const helloFrame =
    sessionProtocol === "session-v1"
      ? JSON.stringify({
          type: "hello",
          clientId: `hub:${daemonId}`,
          clientType: "hub",
          capabilities: {
            all_providers: true,
            selective_agent_timeline: true,
            background_agents: true,
          },
          protocolVersion: 1,
        })
      : null;
  return { generation: outcome, helloFrame, sessionProtocol, ready };
}

/**
 * Mark a legacy session ready (upstream markReady): the daemon row is
 * already connected=1 from acceptSession; this fires the connected
 * handlers so waiting work is considered against the live socket. The
 * DO calls this right after attaching the socket; a legacy daemon has
 * no recorded features, so dispatch stays gated off (not dispatchable)
 * until/unless a server_info arrives.
 */
export async function markSessionReady(
  ctx: HubContext,
  daemonId: string,
  generation: number,
): Promise<void> {
  const row = getDaemonRow(ctx, daemonId);
  if (row === undefined || row.generation !== generation) return;
  ctx.sql.run(
    "UPDATE daemons SET connected = 1, last_seen_at = ? WHERE id = ?",
    ctx.now(),
    daemonId,
  );
  prepareWorkspaceArchivesForConnect(ctx, daemonId);
  try {
    await ctx.dispatcher.onConnected(ctx, daemonId, generation);
  } catch (error) {
    ctx.log("error", "daemon.connected.handler_failed", {
      daemonId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Sweep even when onConnected returns early (a legacy session has no
  // agent-RPC features, so dispatchWaitingRuns is not dispatchable).
  if (getDaemonRow(ctx, daemonId)?.generation === generation) {
    runWorkspaceArchives(ctx, daemonId);
  }
}

/** Alias. */
export const accept = acceptSession;

/**
 * Close-out for a socket: only the current generation flips connected=0
 * and loses its pending RPCs; a superseded socket closing changes nothing.
 */
export function closeSession(ctx: HubContext, daemonId: string, generation: number): void {
  const row = getDaemonRow(ctx, daemonId);
  if (row === undefined || row.generation !== generation) return;
  ctx.sql.transaction(() => {
    ctx.sql.run("UPDATE daemons SET connected = 0 WHERE id = ?", daemonId);
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE daemon_id = ? AND generation = ? AND status = 'sent'",
      daemonId,
      generation,
    );
  });
}

export function samePermissions(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length && expected.every((permission) => actual.includes(permission))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Handle one raw daemon frame for (daemonId, generation). The DO calls this
 * (via dispatcher.onMessage) for every websocket message.
 */
export async function handleFrame(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  raw: string,
): Promise<void> {
  const row = getDaemonRow(ctx, daemonId);
  if (row === undefined) return;
  if (row.generation !== generation) return; // stale generation: ignore

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    ctx.log("warn", "daemon.websocket.message.parse", { daemonId });
    ctx.sockets.close(daemonId, 4400, "invalid daemon message");
    closeSession(ctx, daemonId, generation);
    return;
  }
  if (!isRecord(value)) return;
  const message: Record<string, unknown> = isRecord(value["message"])
    ? (value["message"] as Record<string, unknown>)
    : value;
  const messageType = typeof message["type"] === "string" ? message["type"] : undefined;
  if (messageType === undefined) return;
  const payload: Record<string, unknown> = isRecord(message["payload"])
    ? (message["payload"] as Record<string, unknown>)
    : message;

  // server_info ------------------------------------------------------------
  const isServerInfo =
    messageType === "server_info" ||
    (messageType === "status" && payload["status"] === "server_info");
  if (isServerInfo) {
    const permissionsValue = payload["permissions"];
    if (
      !Array.isArray(permissionsValue) ||
      !permissionsValue.every((entry) => typeof entry === "string")
    ) {
      return;
    }
    const permissions = permissionsValue as string[];
    const current = getDaemonRow(ctx, daemonId);
    if (current === undefined) return;
    if (!samePermissions(permissions, rowToDaemon(current).permissions)) {
      ctx.log("warn", "daemon.session.permissions_mismatch", { daemonId });
      ctx.sockets.close(daemonId, 4403, "daemon session permissions do not match enrollment");
      closeSession(ctx, daemonId, generation);
      return;
    }
    const featuresRaw = isRecord(payload["features"]) ? payload["features"] : {};
    recordDaemonFeatures(ctx, daemonId, {
      hubAgentRpc: featuresRaw["hubAgentRpc"] === true,
      agentRequestReceipts: featuresRaw["agentRequestReceipts"] === true,
      providersSnapshot: featuresRaw["providersSnapshot"] === true,
    });
    const now = ctx.now();
    ctx.sql.transaction(() => {
      ctx.sql.run("UPDATE daemons SET connected = 1, last_seen_at = ? WHERE id = ?", now, daemonId);
      const version = stringField(payload, "version");
      if (version !== null) {
        ctx.sql.run("UPDATE daemons SET version = ? WHERE id = ?", version, daemonId);
      }
      const platform = stringField(payload, "platform");
      if (platform !== null) {
        ctx.sql.run("UPDATE daemons SET platform = ? WHERE id = ?", platform, daemonId);
      }
      const hostname = stringField(payload, "hostname");
      if (hostname !== null) {
        ctx.sql.run("UPDATE daemons SET hostname = ? WHERE id = ?", hostname, daemonId);
      }
      const serverId = stringField(payload, "serverId");
      if (serverId !== null) {
        ctx.sql.run(
          "UPDATE daemons SET machine_id = ? WHERE id = ? AND machine_id IS NULL",
          serverId,
          daemonId,
        );
      }
    });
    prepareWorkspaceArchivesForConnect(ctx, daemonId);
    try {
      await ctx.dispatcher.onConnected(ctx, daemonId, generation);
    } catch (error) {
      ctx.log("error", "daemon.connected.handler_failed", {
        daemonId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Fresh device session: sweep after acknowledging server_info even if
    // the connected handler bailed early (also idempotent when it swept).
    if (getDaemonRow(ctx, daemonId)?.generation === generation) {
      runWorkspaceArchives(ctx, daemonId);
    }
    return;
  }

  // agent_update -----------------------------------------------------------
  if (messageType === "agent_update") {
    if (payload["kind"] !== "upsert") return;
    const agent = payload["agent"];
    if (!isRecord(agent)) return;
    const agentId = stringField(agent, "id");
    const status = stringField(agent, "status");
    if (agentId === null || status === null) return;
    const executions = listLiveExecutionsByAgentId(ctx, daemonId, agentId);
    for (const execution of executions) {
      await handleAgentUpdate(ctx, execution.id, {
        id: agentId,
        workspaceId: stringField(agent, "workspaceId"),
        status,
      });
    }
    // Workspace auto-archive: an agent that reported completion via MCP is
    // done with its turn once it goes idle — archive without waiting out
    // the grace period (upstream acknowledgeAgentExecutionHubAction).
    if (status === "idle" && markArchiveDueOnIdle(ctx, daemonId, agentId)) {
      runWorkspaceArchives(ctx, daemonId);
    }
    return;
  }

  // agent_stream -----------------------------------------------------------
  if (messageType === "agent_stream") {
    const agentId = stringField(payload, "agentId");
    const event = payload["event"];
    if (agentId === null || !isRecord(event) || typeof event["type"] !== "string") return;
    const executions = listLiveExecutionsByAgentId(ctx, daemonId, agentId);
    for (const execution of executions) {
      await handleAgentStream(ctx, execution.id, agentId, event);
    }
    return;
  }

  // RPC responses ------------------------------------------------------------
  if (typeof payload["requestId"] === "string") {
    resolveProjectListResponse(daemonId, generation, messageType, payload);
    resolveProviderReply(ctx, daemonId, generation, messageType, payload);
    await resolveRpc(ctx, daemonId, generation, payload, messageType);
    return;
  }
  // Unknown message types are ignored (upstream registry behaviour).
}
