import type { HubContext } from "../hub/context";
import { getDaemonRow, rowToDaemon, type DaemonRecord } from "./enrollment";
import { resolveRpc } from "./rpc";
import {
  getExecutionByAgentId,
  handleAgentStream,
  handleAgentUpdate,
} from "../executions/lifecycle";

// WebSocket session semantics (plan §5) ported from upstream
// `.reference/hub/src/daemons/registry.ts`:
//   accept()          -> generation bump, previous pending RPCs lost, hello
//   receive()         -> stale generation ignored, bad JSON closes 4400
//   acceptServerInfo()-> permissions must match enrollment else close 4403
// Generation and connection state live in the daemons row (survives DO
// eviction); agent-RPC features from server_info are kept in meta, keyed
// `daemon_features:{daemonId}`, since the daemons table has no column.

export interface DaemonFeatures {
  hubAgentRpc: boolean;
  agentRequestReceipts: boolean;
  providersSnapshot: boolean;
}

export function daemonFeaturesMetaKey(daemonId: string): string {
  return `daemon_features:${daemonId}`;
}

export function hasAgentRpcSupport(features: DaemonFeatures | null): boolean {
  return features !== null && features.hubAgentRpc && features.agentRequestReceipts;
}

export function getDaemonFeatures(
  ctx: HubContext,
  daemonId: string,
): DaemonFeatures | null {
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

export interface AcceptedSession {
  generation: number;
  helloFrame: string;
}

/**
 * Accept a new socket session for a daemon: bump daemons.generation,
 * mark the previous generation's sent RPCs 'lost', and build the exact
 * upstream `hello` frame for the caller to send on the socket.
 */
export function acceptSession(
  ctx: HubContext,
  daemon: DaemonRecord | string,
): AcceptedSession {
  const daemonId = typeof daemon === "string" ? daemon : daemon.id;
  const outcome = ctx.sql.transaction(() => {
    const row = getDaemonRow(ctx, daemonId);
    if (row === undefined) throw new Error(`daemon not found: ${daemonId}`);
    if (row.status !== "active") throw new Error(`daemon not active: ${daemonId}`);
    const generation = row.generation + 1;
    ctx.sql.run(
      "UPDATE daemons SET generation = ?, connected = 0, last_seen_at = ? WHERE id = ?",
      generation,
      ctx.now(),
      daemonId,
    );
    ctx.sql.run(
      "UPDATE pending_rpcs SET status = 'lost' WHERE daemon_id = ? AND status = 'sent'",
      daemonId,
    );
    return generation;
  });
  const helloFrame = JSON.stringify({
    type: "hello",
    clientId: `hub:${daemonId}`,
    clientType: "hub",
    capabilities: {
      all_providers: true,
      selective_agent_timeline: true,
      background_agents: true,
    },
    protocolVersion: 1,
  });
  return { generation: outcome, helloFrame };
}

/** Alias. */
export const accept = acceptSession;

/**
 * Close-out for a socket: only the current generation flips connected=0
 * and loses its pending RPCs; a superseded socket closing changes nothing.
 */
export function closeSession(
  ctx: HubContext,
  daemonId: string,
  generation: number,
): void {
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

export function samePermissions(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  return (
    actual.length === expected.length &&
    expected.every((permission) => actual.includes(permission))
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
      ctx.sql.run(
        "UPDATE daemons SET connected = 1, last_seen_at = ? WHERE id = ?",
        now,
        daemonId,
      );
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
    try {
      await ctx.dispatcher.onConnected(ctx, daemonId, generation);
    } catch (error) {
      ctx.log("error", "daemon.connected.handler_failed", {
        daemonId,
        error: error instanceof Error ? error.message : String(error),
      });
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
    const execution = getExecutionByAgentId(ctx, daemonId, agentId);
    if (execution === undefined) return;
    await handleAgentUpdate(ctx, execution.id, {
      id: agentId,
      workspaceId: stringField(agent, "workspaceId"),
      status,
    });
    return;
  }

  // agent_stream -----------------------------------------------------------
  if (messageType === "agent_stream") {
    const agentId = stringField(payload, "agentId");
    const event = payload["event"];
    if (agentId === null || !isRecord(event) || typeof event["type"] !== "string") return;
    const execution = getExecutionByAgentId(ctx, daemonId, agentId);
    if (execution === undefined) return;
    await handleAgentStream(ctx, execution.id, agentId, event);
    return;
  }

  // RPC responses ------------------------------------------------------------
  if (typeof payload["requestId"] === "string") {
    await resolveRpc(ctx, daemonId, generation, payload, messageType);
    return;
  }
  // Unknown message types are ignored (upstream registry behaviour).
}
