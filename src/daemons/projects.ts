import type { HubContext } from "../hub/context";
import { getDaemonRow } from "./enrollment";
import { sendRpc } from "./rpc";

// Optional daemon project catalog (ported from upstream Hub
// `.reference/hub/src/daemons/registry.ts` listProjects). Paseo exposes
// `project.list.request` / `project.list.response`; only session-v1 clients
// ask, and daemons that predate sharing or withhold the list answer with
// `access_denied` / `unknown_schema`, which become an empty suggestion list.
// The request is a UI suggestion aid: never let it fail or block config
// editing, and let it expire on the same 15s budget as upstream Hub.

export const DEFAULT_PROJECT_LIST_TIMEOUT_MS = 15_000;

const PROJECT_LIST_WITHHELD = new Set(["access_denied", "unknown_schema"]);

export interface DaemonProject {
  id: string;
  name: string;
  rootPath: string;
}

interface ProjectListWaiter {
  daemonId: string;
  generation: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (projects: DaemonProject[]) => void;
}

// In-memory waiters keyed by unique RPC requestId. A Durable Object
// eviction or worker restart drops both the caller and this map; a daemon
// reconnect closes in-flight waiters by timeout at worst (15s).
const waiters = new Map<string, ProjectListWaiter>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function parseProjects(payload: Record<string, unknown>): DaemonProject[] {
  const raw = payload["projects"];
  if (!Array.isArray(raw)) return [];
  const projects: DaemonProject[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = stringField(entry, "projectId");
    const rootPath = stringField(entry, "projectRootPath");
    if (id === null || rootPath === null) continue;
    const displayName = stringField(entry, "projectDisplayName") ?? rootPath;
    const customName =
      typeof entry["projectCustomName"] === "string" && entry["projectCustomName"] !== ""
        ? entry["projectCustomName"]
        : null;
    projects.push({ id, name: customName ?? displayName, rootPath });
  }
  return projects;
}

function sessionProtocolFor(ctx: HubContext, daemonId: string): string | null {
  const row = ctx.sql.one<{ value: string | null }>(
    "SELECT value FROM meta WHERE key = ?",
    `daemon_session_protocol:${daemonId}`,
  );
  return row?.value ?? null;
}

/**
 * Ask a connected session-v1 daemon for its active project list. Always
 * resolves ([] when offline, legacy, unsupported, malformed, or timed out).
 */
export async function requestDaemonProjects(
  ctx: HubContext,
  daemonId: string,
  timeoutMs: number = DEFAULT_PROJECT_LIST_TIMEOUT_MS,
): Promise<DaemonProject[]> {
  const daemon = getDaemonRow(ctx, daemonId);
  if (daemon === undefined || daemon.status !== "active") return [];
  const socket = ctx.sockets.connected(daemonId);
  if (socket === undefined) return [];
  if (daemon.generation !== 0 && socket.generation !== daemon.generation) return [];
  // Legacy sessions never said which requests they serve; upstream returns
  // no projects for them instead of risking an unanswered request.
  if (sessionProtocolFor(ctx, daemonId) !== "session-v1") return [];

  const requestId = sendRpc(
    ctx,
    daemonId,
    "project_list",
    { type: "project.list.request" },
    null,
    timeoutMs,
  );
  if (requestId === null) return [];

  return await new Promise<DaemonProject[]>((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(requestId);
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'timed_out' WHERE request_id = ? AND status = 'sent'",
        requestId,
      );
      resolve([]);
    }, timeoutMs);
    waiters.set(requestId, { daemonId, generation: daemon.generation, timer, resolve });
  });
}

/**
 * Resolve a `project.list.response` / `rpc_error` frame against an in-flight
 * request. Called by session.handleFrame before the generic pending_rpcs
 * resolution; returns true when a waiter consumed the frame.
 */
export function resolveProjectListResponse(
  daemonId: string,
  generation: number,
  messageType: string,
  payload: Record<string, unknown>,
): boolean {
  const requestId = stringField(payload, "requestId");
  if (requestId === null) return false;
  const waiter = waiters.get(requestId);
  if (waiter === undefined) return false;
  if (waiter.daemonId !== daemonId || waiter.generation !== generation) return false;
  clearTimeout(waiter.timer);
  waiters.delete(requestId);

  const errorCode = typeof payload["code"] === "string" ? payload["code"] : undefined;
  const genericError = stringField(payload, "error");
  if (
    messageType === "rpc_error" ||
    genericError !== null ||
    (errorCode !== undefined && PROJECT_LIST_WITHHELD.has(errorCode))
  ) {
    // Withheld / unsupported and any other daemon error degrade to no
    // suggestions; the UI still lets the author type an absolute path.
    waiter.resolve([]);
    return true;
  }
  waiter.resolve(Array.isArray(payload["projects"]) ? parseProjects(payload) : []);
  return true;
}
