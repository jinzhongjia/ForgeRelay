import type { HubContext } from "../hub/context";
import type { AgentConfig } from "../config/schema";
import { getDaemonRow, rowToDaemon } from "./enrollment";
import { sendRpc } from "./rpc";
import { redactSecrets } from "../security/redact";
import { getDaemonFeatures, getDaemonSessionProtocol } from "./session";

// Daemon provider catalog + agent validation (issue #1), ported from
// upstream `.reference/hub/src/daemons/registry.ts` (getProviderSnapshot /
// refreshProviderSnapshot / validateAgentConfiguration) and the wire shapes
// in `.reference/hub/src/hub/protocol.ts`:
//
//   get_providers_snapshot_request      -> get_providers_snapshot_response
//   refresh_providers_snapshot_request  -> refresh_providers_snapshot_response
//   hub.execution.agent.validate.request -> hub.execution.agent.validate.response
//
// Deviations from upstream (deliberate, security/robustness):
//   * Every request has a timeout (upstream waits forever for snapshots).
//     A timeout, offline/legacy daemon, or daemon error never throws: the
//     caller gets a typed "unavailable" outcome so config editing and saving
//     keep working without the daemon.
//   * Daemon replies are untrusted input. They are parsed field-by-field into
//     a fixed shape with hard caps on counts and string lengths; arbitrary
//     `metadata` blobs are dropped so nothing unexpected reaches the browser.
//   * A reply is only accepted for the exact requestId, daemon, socket
//     generation and response type the request was sent with.
//   * Responses are not persisted (see EPHEMERAL_RPC_KINDS in rpc.ts).

export const DEFAULT_PROVIDER_SNAPSHOT_TIMEOUT_MS = 20_000;
export const DEFAULT_PROVIDER_REFRESH_TIMEOUT_MS = 20_000;
export const DEFAULT_AGENT_VALIDATE_TIMEOUT_MS = 10_000;
/** Snapshots are cached briefly per (daemon, session generation, cwd); refresh clears them. */
export const PROVIDER_SNAPSHOT_CACHE_TTL_MS = 30_000;
const PROVIDER_SNAPSHOT_CACHE_MAX = 64;

export const PROVIDER_SNAPSHOT_KIND = "providers_snapshot";
export const PROVIDER_REFRESH_KIND = "providers_refresh";
export const AGENT_VALIDATE_KIND = "agent_validate";

// Caps on what a daemon reply may contribute to a response.
export const LIMITS = {
  entries: 64,
  modelsPerEntry: 500,
  modesPerEntry: 64,
  thinkingPerModel: 32,
  aliasesPerModel: 16,
  idChars: 256,
  labelChars: 256,
  descriptionChars: 1_000,
  errorChars: 1_000,
  issues: 50,
  issuePathSegments: 8,
  issueMessageChars: 500,
} as const;

/** Max cwd length accepted from a caller before anything is sent to a daemon. */
export const MAX_CWD_CHARS = 4_096;

export type ProviderStatus = "ready" | "loading" | "error" | "unavailable";
const PROVIDER_STATUSES: ReadonlySet<string> = new Set([
  "ready",
  "loading",
  "error",
  "unavailable",
]);

export interface ProviderSelectOption {
  id: string;
  label: string;
  description: string | null;
  isDefault: boolean;
}

export interface ProviderModel {
  id: string;
  label: string;
  description: string | null;
  aliases: string[];
  isDefault: boolean;
  isSelectable: boolean;
  thinkingOptions: ProviderSelectOption[];
  defaultThinkingOptionId: string | null;
}

export interface ProviderMode {
  id: string;
  label: string;
  description: string | null;
}

export interface ProviderEntry {
  provider: string;
  label: string | null;
  description: string | null;
  status: ProviderStatus;
  enabled: boolean;
  error: string | null;
  models: ProviderModel[];
  modes: ProviderMode[];
  defaultModeId: string | null;
}

export interface ProviderSnapshot {
  entries: ProviderEntry[];
  generatedAt: string | null;
}

/** Why a daemon capability could not be used. Never daemon-supplied text. */
export type DaemonUnavailableReason =
  "offline" | "unsupported" | "not_executable" | "timeout" | "error";

export type ProviderSnapshotOutcome =
  { ok: true; snapshot: ProviderSnapshot } | { ok: false; reason: DaemonUnavailableReason };

export interface AgentValidationIssue {
  path: (string | number)[];
  message: string;
}

export type AgentValidationOutcome =
  | { ok: true; valid: true }
  | { ok: true; valid: false; issues: AgentValidationIssue[] }
  | { ok: false; reason: DaemonUnavailableReason; message: string | null };

// --- small parsing helpers ----------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** A required identifier: a non-empty string no longer than the cap (never truncated). */
function idString(value: unknown): string | null {
  if (typeof value !== "string" || value === "" || value.length > LIMITS.idChars) return null;
  return value;
}

function optionalText(value: unknown, max: number): string | null {
  const text = capString(value, max);
  return text === null || text === "" ? null : text;
}

/**
 * Human-readable daemon text (labels, descriptions, provider errors,
 * validation messages): credential-looking substrings are masked before
 * the text can reach the browser or a config warning (issue #1, option 2).
 * Redaction runs on a generously pre-capped copy, so a secret straddling
 * the final cap is masked whole before the cut.
 */
function displayText(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value === "") return null;
  const redacted = redactSecrets(value.length > max * 4 ? value.slice(0, max * 4) : value);
  return optionalText(redacted, max);
}

function takeArray(value: unknown, max: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

function parseSelectOption(value: unknown): ProviderSelectOption | null {
  if (!isRecord(value)) return null;
  const id = idString(value["id"]);
  if (id === null) return null;
  return {
    id,
    label: displayText(value["label"], LIMITS.labelChars) ?? id,
    description: displayText(value["description"], LIMITS.descriptionChars),
    isDefault: value["isDefault"] === true,
  };
}

function parseModel(value: unknown): ProviderModel | null {
  if (!isRecord(value)) return null;
  const id = idString(value["id"]);
  if (id === null) return null;
  const aliases: string[] = [];
  for (const alias of takeArray(value["aliases"], LIMITS.aliasesPerModel)) {
    const parsed = idString(alias);
    if (parsed !== null) aliases.push(parsed);
  }
  const thinkingOptions: ProviderSelectOption[] = [];
  for (const option of takeArray(value["thinkingOptions"], LIMITS.thinkingPerModel)) {
    const parsed = parseSelectOption(option);
    if (parsed !== null) thinkingOptions.push(parsed);
  }
  return {
    id,
    label: displayText(value["label"], LIMITS.labelChars) ?? id,
    description: displayText(value["description"], LIMITS.descriptionChars),
    aliases,
    isDefault: value["isDefault"] === true,
    isSelectable: value["isSelectable"] !== false,
    thinkingOptions,
    defaultThinkingOptionId: idString(value["defaultThinkingOptionId"]),
  };
}

function parseMode(value: unknown): ProviderMode | null {
  if (!isRecord(value)) return null;
  const id = idString(value["id"]);
  if (id === null) return null;
  return {
    id,
    label: displayText(value["label"], LIMITS.labelChars) ?? id,
    description: displayText(value["description"], LIMITS.descriptionChars),
  };
}

function parseEntry(value: unknown): ProviderEntry | null {
  if (!isRecord(value)) return null;
  const provider = idString(value["provider"]);
  if (provider === null) return null;
  const rawStatus = value["status"];
  if (typeof rawStatus !== "string" || !PROVIDER_STATUSES.has(rawStatus)) return null;
  const models: ProviderModel[] = [];
  for (const model of takeArray(value["models"], LIMITS.modelsPerEntry)) {
    const parsed = parseModel(model);
    if (parsed !== null) models.push(parsed);
  }
  const modes: ProviderMode[] = [];
  for (const mode of takeArray(value["modes"], LIMITS.modesPerEntry)) {
    const parsed = parseMode(mode);
    if (parsed !== null) modes.push(parsed);
  }
  return {
    provider,
    label: displayText(value["label"], LIMITS.labelChars),
    description: displayText(value["description"], LIMITS.descriptionChars),
    status: rawStatus as ProviderStatus,
    // Upstream schema: enabled defaults to true when omitted.
    enabled: value["enabled"] !== false,
    error: displayText(value["error"], LIMITS.errorChars),
    models,
    modes,
    defaultModeId: idString(value["defaultModeId"]),
  };
}

/** Parse an untrusted get_providers_snapshot_response payload into a bounded snapshot. */
export function parseProviderSnapshot(payload: Record<string, unknown>): ProviderSnapshot {
  const entries: ProviderEntry[] = [];
  const seen = new Set<string>();
  for (const raw of takeArray(payload["entries"], LIMITS.entries)) {
    const entry = parseEntry(raw);
    if (entry === null || seen.has(entry.provider)) continue;
    seen.add(entry.provider);
    entries.push(entry);
  }
  return { entries, generatedAt: optionalText(payload["generatedAt"], 64) };
}

/** Parse an untrusted validate response's issue list (bounded). */
export function parseValidationIssues(value: unknown): AgentValidationIssue[] {
  const issues: AgentValidationIssue[] = [];
  for (const raw of takeArray(value, LIMITS.issues)) {
    if (!isRecord(raw)) continue;
    const message = displayText(raw["message"], LIMITS.issueMessageChars);
    if (message === null) continue;
    const path: (string | number)[] = [];
    for (const segment of takeArray(raw["path"], LIMITS.issuePathSegments)) {
      if (typeof segment === "number" && Number.isInteger(segment) && segment >= 0) {
        path.push(segment);
      } else if (
        typeof segment === "string" &&
        segment !== "" &&
        segment.length <= LIMITS.idChars
      ) {
        path.push(segment);
      }
    }
    issues.push({ path, message });
  }
  return issues;
}

/**
 * Normalize a caller-supplied cwd. Returns undefined for "no cwd", the
 * string when acceptable, or null when it must be rejected (too long or
 * contains control characters). Path semantics are the daemon's business;
 * this only keeps junk off the wire.
 */
export function normalizeCwd(value: string | null | undefined): string | undefined | null {
  if (value === null || value === undefined || value === "") return undefined;
  if (value.length > MAX_CWD_CHARS) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  if (/[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value;
}

// --- per-instance state ---------------------------------------------------------
//
// Waiters and the snapshot cache live in memory, scoped to the HubContext's
// storage object (one per Durable Object instance), so a restart drops both
// and tests with fresh contexts never share state.

interface ReplyWaiter {
  daemonId: string;
  generation: number;
  responseType: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (reply: Reply) => void;
}

type Reply =
  | { kind: "reply"; messageType: string; payload: Record<string, unknown> }
  | { kind: "timeout" }
  /** The frame never reached the socket (transport closed between checks). */
  | { kind: "unsent" };

interface CacheEntry {
  storedAt: number;
  snapshot: ProviderSnapshot;
}

interface InstanceState {
  waiters: Map<string, ReplyWaiter>;
  cache: Map<string, CacheEntry>;
}

const instances = new WeakMap<object, InstanceState>();

function stateFor(ctx: HubContext): InstanceState {
  let state = instances.get(ctx.sql);
  if (state === undefined) {
    state = { waiters: new Map(), cache: new Map() };
    instances.set(ctx.sql, state);
  }
  return state;
}

function cacheKey(daemonId: string, generation: number, cwd: string | undefined): string {
  return `${daemonId}\u0000${generation}\u0000${cwd ?? ""}`;
}

interface CapableConnection {
  daemonId: string;
  generation: number;
  canExecute: boolean;
}

/**
 * The daemon is active, its current socket generation is connected, it
 * negotiated session-v1 and advertised `providersSnapshot` in server_info.
 * Anything else is "offline" or "unsupported" — never an exception.
 */
export function providerCapableConnection(
  ctx: HubContext,
  daemonId: string,
): CapableConnection | { reason: "offline" | "unsupported" } {
  const row = getDaemonRow(ctx, daemonId);
  if (row === undefined || row.status !== "active") return { reason: "offline" };
  const socket = ctx.sockets.connected(daemonId);
  if (socket === undefined) return { reason: "offline" };
  if (row.generation !== 0 && socket.generation !== row.generation) return { reason: "offline" };
  if (getDaemonSessionProtocol(ctx, daemonId) !== "session-v1") return { reason: "unsupported" };
  const features = getDaemonFeatures(ctx, daemonId);
  if (features === null || !features.providersSnapshot) return { reason: "unsupported" };
  return {
    daemonId,
    generation: row.generation,
    canExecute: rowToDaemon(row).permissions.includes("hub.execute"),
  };
}

async function request(
  ctx: HubContext,
  connection: CapableConnection,
  kind: string,
  message: Record<string, unknown>,
  responseType: string,
  timeoutMs: number,
): Promise<Reply> {
  const requestId = sendRpc(ctx, connection.daemonId, kind, message, null, timeoutMs);
  if (requestId === null) return { kind: "unsent" };
  const { waiters } = stateFor(ctx);
  return await new Promise<Reply>((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(requestId);
      ctx.sql.run(
        "UPDATE pending_rpcs SET status = 'timed_out' WHERE request_id = ? AND status = 'sent'",
        requestId,
      );
      resolve({ kind: "timeout" });
    }, timeoutMs);
    waiters.set(requestId, {
      daemonId: connection.daemonId,
      generation: connection.generation,
      responseType,
      timer,
      resolve,
    });
  });
}

/**
 * Resolve a provider/validation reply (or rpc_error) against an in-flight
 * request. Called by session.handleFrame for every frame carrying a
 * requestId; returns true when one of our waiters consumed it. A frame for
 * another daemon, another generation, or with the wrong response type is
 * ignored and the waiter keeps waiting (and eventually times out).
 */
export function resolveProviderReply(
  ctx: HubContext,
  daemonId: string,
  generation: number,
  messageType: string,
  payload: Record<string, unknown>,
): boolean {
  const requestId = payload["requestId"];
  if (typeof requestId !== "string" || requestId === "") return false;
  const { waiters } = stateFor(ctx);
  const waiter = waiters.get(requestId);
  if (waiter === undefined) return false;
  if (waiter.daemonId !== daemonId || waiter.generation !== generation) return false;
  if (messageType !== waiter.responseType && messageType !== "rpc_error") return false;
  clearTimeout(waiter.timer);
  waiters.delete(requestId);
  waiter.resolve({ kind: "reply", messageType, payload });
  return true;
}

function isErrorReply(reply: Extract<Reply, { kind: "reply" }>): boolean {
  return (
    reply.messageType === "rpc_error" ||
    (typeof reply.payload["error"] === "string" && reply.payload["error"] !== "")
  );
}

// --- public API ---------------------------------------------------------------

export interface ProviderRequestOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Bypass the short-lived cache (used right after a refresh). */
  fresh?: boolean;
}

/** Ask the daemon for its provider snapshot. Always resolves. */
export async function requestProviderSnapshot(
  ctx: HubContext,
  daemonId: string,
  options: ProviderRequestOptions = {},
): Promise<ProviderSnapshotOutcome> {
  const connection = providerCapableConnection(ctx, daemonId);
  if ("reason" in connection) return { ok: false, reason: connection.reason };
  const { cache } = stateFor(ctx);
  const key = cacheKey(daemonId, connection.generation, options.cwd);
  const now = ctx.now();
  const cached = cache.get(key);
  if (
    options.fresh !== true &&
    cached !== undefined &&
    now - cached.storedAt < PROVIDER_SNAPSHOT_CACHE_TTL_MS
  ) {
    return { ok: true, snapshot: cached.snapshot };
  }
  const reply = await request(
    ctx,
    connection,
    PROVIDER_SNAPSHOT_KIND,
    {
      type: "get_providers_snapshot_request",
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    },
    "get_providers_snapshot_response",
    options.timeoutMs ?? DEFAULT_PROVIDER_SNAPSHOT_TIMEOUT_MS,
  );
  if (reply.kind === "unsent") return { ok: false, reason: "offline" };
  if (reply.kind === "timeout") return { ok: false, reason: "timeout" };
  if (isErrorReply(reply)) return { ok: false, reason: "error" };
  const snapshot = parseProviderSnapshot(reply.payload);
  cache.delete(key);
  cache.set(key, { storedAt: ctx.now(), snapshot });
  while (cache.size > PROVIDER_SNAPSHOT_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return { ok: true, snapshot };
}

/**
 * Ask the daemon to re-probe its providers, then fetch a fresh snapshot.
 * Always resolves; a refresh the daemon did not acknowledge is "error".
 */
export async function refreshProviderSnapshot(
  ctx: HubContext,
  daemonId: string,
  options: ProviderRequestOptions = {},
): Promise<ProviderSnapshotOutcome> {
  const connection = providerCapableConnection(ctx, daemonId);
  if ("reason" in connection) return { ok: false, reason: connection.reason };
  const { cache } = stateFor(ctx);
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${daemonId}\u0000`)) cache.delete(key);
  }
  const reply = await request(
    ctx,
    connection,
    PROVIDER_REFRESH_KIND,
    {
      type: "refresh_providers_snapshot_request",
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    },
    "refresh_providers_snapshot_response",
    options.timeoutMs ?? DEFAULT_PROVIDER_REFRESH_TIMEOUT_MS,
  );
  if (reply.kind === "unsent") return { ok: false, reason: "offline" };
  if (reply.kind === "timeout") return { ok: false, reason: "timeout" };
  if (isErrorReply(reply) || reply.payload["acknowledged"] !== true) {
    return { ok: false, reason: "error" };
  }
  return await requestProviderSnapshot(ctx, daemonId, { ...options, fresh: true });
}

/**
 * Ask the daemon whether it can run `agent` in `cwd`. Always resolves:
 * `{ ok: false }` means "could not validate" (offline, legacy, no
 * providersSnapshot feature, no hub.execute permission, timeout, or the
 * daemon reported an error) and must never block a save on its own.
 */
export async function requestAgentValidation(
  ctx: HubContext,
  daemonId: string,
  agent: AgentConfig,
  cwd: string,
  timeoutMs: number = DEFAULT_AGENT_VALIDATE_TIMEOUT_MS,
): Promise<AgentValidationOutcome> {
  const connection = providerCapableConnection(ctx, daemonId);
  if ("reason" in connection) return { ok: false, reason: connection.reason, message: null };
  // Upstream only validates against daemons that may execute (registry
  // validateAgentConfiguration -> daemon_execution_not_allowed).
  if (!connection.canExecute) return { ok: false, reason: "not_executable", message: null };
  const reply = await request(
    ctx,
    connection,
    AGENT_VALIDATE_KIND,
    {
      type: "hub.execution.agent.validate.request",
      cwd,
      provider: agent.provider,
      ...(agent.model !== undefined ? { model: agent.model } : {}),
      ...(agent.mode !== undefined ? { modeId: agent.mode } : {}),
      ...(agent.thinkingOptionId !== undefined ? { thinkingOptionId: agent.thinkingOptionId } : {}),
      ...(agent.options !== undefined ? { providerOptions: agent.options } : {}),
    },
    "hub.execution.agent.validate.response",
    timeoutMs,
  );
  if (reply.kind === "unsent") return { ok: false, reason: "offline", message: null };
  if (reply.kind === "timeout") return { ok: false, reason: "timeout", message: null };
  if (isErrorReply(reply)) {
    return {
      ok: false,
      reason: "error",
      message: displayText(reply.payload["error"], LIMITS.issueMessageChars),
    };
  }
  if (reply.payload["valid"] === true) return { ok: true, valid: true };
  if (reply.payload["valid"] !== false) {
    return { ok: false, reason: "error", message: null };
  }
  const issues = parseValidationIssues(reply.payload["issues"]);
  return {
    ok: true,
    valid: false,
    issues:
      issues.length > 0
        ? issues
        : [{ path: [], message: "agent configuration was rejected by the daemon" }],
  };
}
