import type { Sql } from "../../db/sql";
import type { HubContext } from "../../hub/context";
import {
  compileConfig,
  selfRetriggerPermissions,
  type CompiledConfig,
  type ConfigIssue,
} from "../../config/compile";
import { getPartialContentMap } from "../../config/partials-store";
import {
  getActiveConfig,
  getProject,
  getRevision,
  listProjects,
  saveConfig,
  type Project,
  type Revision,
} from "../../config/store";
import { getLastGitHubSync } from "../../hub/github-sync";
import { parseSentPrompt } from "../../executions/prompt";
import { agentDeepLink } from "../../executions/deep-link";
import { DEFAULT_LOCALE, type SupportedLocale } from "../../i18n/core/locales";
import { translatePanelMessage } from "../../i18n/panel/format";
import { formatInt, formatTime, hasExecutePermission, parsePermissions } from "./shared";
import type { PanelEnv, PanelSecretFlags, PanelServices } from "../services";
import type {
  AgentSelection,
  ChecklistItem,
  DeviceSummary,
  ExecutionSentPrompt,
  RunSummary,
} from "./types";
import type { CursorPosition } from "./pagination";

// Shared panel queries (§3): every SQL read the JSON API handlers need
// lives here exactly once; handlers only map rows to JSON. Row types are
// internal — responses are built by the `to*Summary` mappers below, which
// never select credential/verifier/ciphertext/launch-intent columns.

// --- Devices -------------------------------------------------------------------

export interface DaemonRow {
  id: string;
  slug: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  version: string | null;
  permissions: string;
  status: string;
  generation: number;
  max_concurrent: number;
  connected: number;
  last_seen_at: number | null;
  created_at: number;
}

export interface DeviceRunRow {
  run_id: string;
  status: string;
  trigger_name: string;
  repo_full_name: string;
  item_number: number | null;
  created_at: number;
  error: string | null;
  daemon_slug: string | null;
  daemon_id: string | null;
  via: string;
  debounce_until: number | null;
  has_execution: number;
}

const DAEMON_COLUMNS =
  "id, slug, name, hostname, platform, version, permissions, status, generation, " +
  "max_concurrent, connected, last_seen_at, created_at";

export function listDaemonRows(sql: Sql): DaemonRow[] {
  return sql.all<DaemonRow>(`SELECT ${DAEMON_COLUMNS} FROM daemons ORDER BY slug ASC`);
}

export function getDaemonById(sql: Sql, daemonId: string): DaemonRow | undefined {
  return sql.one<DaemonRow>(`SELECT ${DAEMON_COLUMNS} FROM daemons WHERE id = ?`, daemonId);
}

export function isDaemonConnected(
  services: PanelServices,
  daemon: Pick<DaemonRow, "id" | "connected">,
): boolean {
  let connected = false;
  try {
    connected = services.isConnected(daemon.id);
  } catch {
    connected = false;
  }
  return connected || daemon.connected === 1;
}

/** Runs attributed to a device via routing decision (slug), execution (daemon id) or wakeup (daemon id). */
export function runsForDaemon(sql: Sql, daemon: DaemonRow): DeviceRunRow[] {
  const byId = new Map<string, DeviceRunRow>();
  const rows = sql.all<DeviceRunRow>(
    "SELECT r.id AS run_id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "r.error AS error, d.daemon_slug AS daemon_slug, NULL AS daemon_id, 'routing' AS via, " +
      "r.debounce_until AS debounce_until, " +
      "EXISTS(SELECT 1 FROM executions e WHERE e.run_id = r.id) AS has_execution " +
      "FROM trigger_runs r JOIN routing_decisions d ON d.run_id = r.id WHERE d.daemon_slug = ? " +
      "UNION ALL " +
      "SELECT r.id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "r.error, NULL, e.daemon_id, 'execution', r.debounce_until, 1 " +
      "FROM trigger_runs r JOIN executions e ON e.run_id = r.id WHERE e.daemon_id = ? " +
      "UNION ALL " +
      "SELECT r.id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "r.error, NULL, w.waiting_for_daemon_id, 'wakeup', r.debounce_until, " +
      "EXISTS(SELECT 1 FROM executions e WHERE e.run_id = r.id) " +
      "FROM trigger_runs r JOIN wakeups w ON w.run_id = r.id WHERE w.waiting_for_daemon_id = ?",
    daemon.slug,
    daemon.id,
    daemon.id,
  );
  for (const row of rows) {
    const existing = byId.get(row.run_id);
    if (existing === undefined) byId.set(row.run_id, row);
  }
  return [...byId.values()].sort((a, b) => b.created_at - a.created_at);
}

export function toDeviceSummary(
  daemon: DaemonRow,
  counts: { connected: boolean; runningCount: number; queuedCount: number },
): DeviceSummary {
  return {
    id: daemon.id,
    slug: daemon.slug,
    name: daemon.name,
    hostname: daemon.hostname,
    platform: daemon.platform,
    version: daemon.version,
    permissions: parsePermissions(daemon.permissions),
    canExecute: hasExecutePermission(daemon.permissions),
    status: daemon.status,
    generation: daemon.generation,
    maxConcurrent: daemon.max_concurrent,
    connected: counts.connected,
    lastSeenAt: daemon.last_seen_at,
    createdAt: daemon.created_at,
    runningCount: counts.runningCount,
    queuedCount: counts.queuedCount,
  };
}

/** Visible only while the run is undispatched (no execution) and the time is still in the future. */
export function visibleDebounceUntil(
  status: string,
  debounceUntil: number | null,
  hasExecution: boolean,
  now: number,
): number | null {
  if (hasExecution) return null;
  if (status !== "accepted" && status !== "queued") return null;
  if (debounceUntil === null || debounceUntil <= now) return null;
  return debounceUntil;
}

export function deviceRunToRunSummary(
  row: DeviceRunRow,
  fallbackSlug: string,
  now: number,
): RunSummary {
  return {
    id: row.run_id,
    status: row.status,
    triggerName: row.trigger_name,
    repoFullName: row.repo_full_name,
    itemNumber: row.item_number,
    createdAt: row.created_at,
    daemonSlug: row.daemon_slug ?? fallbackSlug,
    environment: null,
    routingSource: null,
    error: row.error,
    debounceUntil: visibleDebounceUntil(
      row.status,
      row.debounce_until,
      row.has_execution !== 0,
      now,
    ),
  };
}

export interface EnrollmentNotice {
  token: string;
  expiresAt: number;
  permissions: string[];
}

/** Exact real-CLI command for a pairing key (Fix 1; there is no --enroll). */
export function pairingCommand(publicUrl: string, notice: EnrollmentNotice): string {
  const base = publicUrl.replace(/\/+$/, "");
  const permissionArgs = notice.permissions.includes("hub.execute")
    ? " --permission hub.execute"
    : "";
  return `paseo hub connect ${base} --api-key ${notice.token}${permissionArgs}`;
}

/** Daemon slug format accepted by the rename form/API (Fix 6). */
export const DAEMON_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

export function isValidDaemonSlug(slug: string): boolean {
  return slug.length >= 1 && slug.length <= 72 && DAEMON_SLUG_PATTERN.test(slug);
}

// --- Runs (summary rows shared by home/activity/devices) -------------------------

export interface RunRow {
  id: string;
  status: string;
  trigger_name: string;
  repo_full_name: string;
  item_number: number | null;
  created_at: number;
  error: string | null;
  daemon_slug: string | null;
  environment: string | null;
  routing_source: string | null;
  debounce_until: number | null;
  has_execution: number;
}

export function toRunSummary(row: RunRow, now: number): RunSummary {
  return {
    id: row.id,
    status: row.status,
    triggerName: row.trigger_name,
    repoFullName: row.repo_full_name,
    itemNumber: row.item_number,
    createdAt: row.created_at,
    daemonSlug: row.daemon_slug,
    environment: row.environment,
    routingSource: row.routing_source,
    error: row.error,
    debounceUntil: visibleDebounceUntil(
      row.status,
      row.debounce_until,
      row.has_execution !== 0,
      now,
    ),
  };
}

const RUN_SUMMARY_SELECT =
  "SELECT r.id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
  "d.daemon_slug AS daemon_slug, d.environment AS environment, d.source AS routing_source, " +
  "r.error AS error, r.debounce_until AS debounce_until, " +
  "EXISTS(SELECT 1 FROM executions e WHERE e.run_id = r.id) AS has_execution " +
  "FROM trigger_runs r LEFT JOIN routing_decisions d ON d.run_id = r.id ";

// --- Home / overview ----------------------------------------------------------------

export interface OverviewData {
  devicesOnline: number;
  devicesTotal: number;
  runningToday: number;
  queuedToday: number;
  todayRuns: number;
  unmatched7d: number;
  recentRuns: RunRow[];
}

export function getOverviewData(sql: Sql, services: PanelServices, now: number): OverviewData {
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
  const weekAgo = now - 7 * 86_400_000;

  const daemons = sql.all<Pick<DaemonRow, "id" | "connected">>(
    "SELECT id, connected FROM daemons ORDER BY slug ASC",
  );
  let online = 0;
  for (const daemon of daemons) {
    if (isDaemonConnected(services, daemon)) online += 1;
  }

  const runningToday =
    sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM trigger_runs WHERE status = 'running' AND created_at >= ?",
      dayStart,
    )?.n ?? 0;
  const queuedToday =
    sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM trigger_runs WHERE status IN ('queued', 'accepted') AND created_at >= ?",
      dayStart,
    )?.n ?? 0;
  const todayRuns =
    sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM trigger_runs WHERE created_at >= ?", dayStart)
      ?.n ?? 0;
  const unmatched7d =
    sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM receipts WHERE status = 'dropped' AND received_at >= ?",
      weekAgo,
    )?.n ?? 0;
  const recentRuns = sql.all<RunRow>(
    `${RUN_SUMMARY_SELECT}ORDER BY r.created_at DESC, r.id DESC LIMIT 10`,
  );

  return {
    devicesOnline: online,
    devicesTotal: daemons.length,
    runningToday,
    queuedToday,
    todayRuns,
    unmatched7d,
    recentRuns,
  };
}

// --- Activity -------------------------------------------------------------------------

export const RUN_STATUSES = [
  "accepted",
  "queued",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
] as const;

export interface RunListFilters {
  /** Known statuses; IN-list when more than one (Home combined counters). */
  statuses?: readonly string[];
  repo?: string;
  /** Half-open lower/upper bounds on created_at (epoch ms). */
  from?: number;
  to?: number;
  trigger?: string;
  daemon?: string;
  event?: string;
  reason?: string;
  q?: string;
}

/**
 * Case-insensitive (ASCII) substring test. Not LIKE: Durable Object SQLite
 * rejects LIKE patterns longer than 50 bytes, and instr needs no escaping.
 */
function containsText(expression: string): string {
  return `instr(lower(${expression}), lower(?)) > 0`;
}

/** `#123` / `123` match item_number exactly; other text only uses substring matching. */
function itemNumberForQuery(text: string): number | null {
  const match = /^#?(\d+)$/u.exec(text);
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function listRunRows(
  sql: Sql,
  filters: RunListFilters,
  limit: number,
  cursor: CursorPosition | null,
): RunRow[] {
  const conditions: string[] = [];
  const bindings: (string | number)[] = [];
  if (filters.statuses !== undefined && filters.statuses.length > 0) {
    conditions.push(`r.status IN (${filters.statuses.map(() => "?").join(", ")})`);
    bindings.push(...filters.statuses);
  }
  if (filters.repo !== undefined && filters.repo !== "") {
    conditions.push(containsText("r.repo_full_name"));
    bindings.push(filters.repo);
  }
  if (filters.from !== undefined) {
    conditions.push("r.created_at >= ?");
    bindings.push(filters.from);
  }
  if (filters.to !== undefined) {
    conditions.push("r.created_at < ?");
    bindings.push(filters.to);
  }
  if (filters.trigger !== undefined && filters.trigger !== "") {
    conditions.push("r.trigger_name = ?");
    bindings.push(filters.trigger);
  }
  if (filters.daemon !== undefined && filters.daemon !== "") {
    conditions.push("d.daemon_slug = ?");
    bindings.push(filters.daemon);
  }
  if (filters.event !== undefined && filters.event !== "") {
    conditions.push(
      "EXISTS (SELECT 1 FROM receipts rc WHERE rc.id = r.receipt_id AND rc.event_name = ?)",
    );
    bindings.push(filters.event);
  }
  if (filters.reason !== undefined && filters.reason !== "") {
    conditions.push("r.error = ?");
    bindings.push(filters.reason);
  }
  if (filters.q !== undefined && filters.q !== "") {
    const clauses = [
      containsText("r.id"),
      containsText("r.trigger_name"),
      containsText("r.repo_full_name"),
      containsText("COALESCE(r.error, '')"),
    ];
    bindings.push(filters.q, filters.q, filters.q, filters.q);
    const itemNumber = itemNumberForQuery(filters.q);
    if (itemNumber !== null) {
      clauses.push("r.item_number = ?");
      bindings.push(itemNumber);
    }
    conditions.push(`(${clauses.join(" OR ")})`);
  }
  if (cursor !== null) {
    conditions.push("(r.created_at < ? OR (r.created_at = ? AND r.id < ?))");
    bindings.push(cursor.at, cursor.at, String(cursor.id));
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")} ` : "";
  return sql.all<RunRow>(
    `${RUN_SUMMARY_SELECT}${where}ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
    ...bindings,
    limit,
  );
}

/** Distinct Activity dropdown values: trigger names, repos and routing daemon slugs, each <= 100. */
export function getRunFilterOptions(sql: Sql): {
  triggers: string[];
  repos: string[];
  daemons: string[];
} {
  const values = (query: string): string[] =>
    sql
      .all<{ value: string }>(query)
      .map((row) => row.value)
      .filter((value) => typeof value === "string" && value !== "");
  return {
    triggers: values(
      "SELECT DISTINCT trigger_name AS value FROM trigger_runs WHERE trigger_name <> '' ORDER BY trigger_name ASC LIMIT 100",
    ),
    repos: values(
      "SELECT DISTINCT repo_full_name AS value FROM trigger_runs WHERE repo_full_name <> '' ORDER BY repo_full_name ASC LIMIT 100",
    ),
    daemons: values(
      "SELECT DISTINCT daemon_slug AS value FROM routing_decisions WHERE daemon_slug IS NOT NULL AND daemon_slug <> '' ORDER BY daemon_slug ASC LIMIT 100",
    ),
  };
}

export interface RunDetailRow {
  id: string;
  receipt_id: string;
  project_id: string;
  config_version: number;
  trigger_name: string;
  status: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  comment_id: number | null;
  inputs: string;
  prompt: string;
  context: string;
  error: string | null;
  queued_notice_sent: number;
  debounce_until: number | null;
  startup_deadline_at: number | null;
  deadline_at: number;
  created_at: number;
  updated_at: number;
}

export interface RoutingRow {
  source: string;
  environment: string;
  daemon_slug: string;
  confidence: number | null;
  reason: string | null;
  model: string | null;
  created_at: number;
}

export interface StepRunRow {
  id: string;
  ordinal: number;
  step_id: string;
  execution_id: string;
  status: string;
  reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface ExecutionRow {
  id: string;
  status: string;
  daemon_id: string;
  agent_id: string | null;
  workspace_id: string | null;
  startup_deadline_at: number | null;
  idle_deadline_at: number | null;
  hard_deadline_at: number;
  last_activity_at: number | null;
  summary: string | null;
  output: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

// Deliberately no `review_key` column: it is dedup material, not UI data.
export function getRunDetailRow(sql: Sql, runId: string): RunDetailRow | undefined {
  return sql.one<RunDetailRow>(
    "SELECT id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, error, " +
      "queued_notice_sent, debounce_until, startup_deadline_at, deadline_at, created_at, updated_at " +
      "FROM trigger_runs WHERE id = ?",
    runId,
  );
}

export function getRoutingDecision(sql: Sql, runId: string): RoutingRow | undefined {
  return sql.one<RoutingRow>(
    "SELECT source, environment, daemon_slug, confidence, reason, model, created_at FROM routing_decisions WHERE run_id = ?",
    runId,
  );
}

export function listStepRuns(sql: Sql, runId: string): StepRunRow[] {
  return sql.all<StepRunRow>(
    "SELECT id, ordinal, step_id, execution_id, status, reason, created_at, updated_at FROM step_runs WHERE run_id = ? ORDER BY ordinal ASC",
    runId,
  );
}

export interface ExecutionLaunchFlags {
  autoArchive: boolean;
  background: boolean;
}

function parseLaunchIntentFlags(launchIntent: string): ExecutionLaunchFlags {
  let intent: unknown;
  try {
    intent = JSON.parse(launchIntent);
  } catch {
    return { autoArchive: false, background: false };
  }
  if (typeof intent !== "object" || intent === null || Array.isArray(intent)) {
    return { autoArchive: false, background: false };
  }
  const record = intent as Record<string, unknown>;
  return {
    autoArchive: record["autoArchive"] === true,
    background: record["background"] === true,
  };
}

/**
 * Strict-boolean launch_intent flags per execution (run detail only).
 * `launch_intent` is read here only for `autoArchive` / `background`; no
 * other field ever leaves this function.
 */
export function getExecutionLaunchFlags(
  sql: Sql,
  runId: string,
): Map<string, ExecutionLaunchFlags> {
  const rows = sql.all<ExecutionIntentRow>(
    "SELECT id, launch_intent FROM executions WHERE run_id = ? ORDER BY created_at ASC",
    runId,
  );
  const flags = new Map<string, ExecutionLaunchFlags>();
  for (const row of rows) {
    flags.set(row.id, parseLaunchIntentFlags(row.launch_intent));
  }
  return flags;
}

interface ExecutionLinkRow {
  id: string;
  agent_id: string | null;
  machine_id: string | null;
}

/**
 * Build each execution's `paseoLink` from `daemons.machine_id` (joined on
 * the execution's daemon; missing daemon → null) and `executions.agent_id`.
 * The raw `machine_id` never leaves this function.
 */
export function getExecutionPaseoLinks(sql: Sql, runId: string): Map<string, string | null> {
  const rows = sql.all<ExecutionLinkRow>(
    "SELECT e.id, e.agent_id, d.machine_id FROM executions e " +
      "LEFT JOIN daemons d ON d.id = e.daemon_id WHERE e.run_id = ? ORDER BY e.created_at ASC",
    runId,
  );
  const links = new Map<string, string | null>();
  for (const row of rows) {
    links.set(row.id, agentDeepLink(row.machine_id, row.agent_id));
  }
  return links;
}

// Deliberately no `launch_intent` / `completion_token_hash` columns: the
// launch intent carries step env values and the hash is a credential check.
export function listExecutions(sql: Sql, runId: string): ExecutionRow[] {
  return sql.all<ExecutionRow>(
    "SELECT id, status, daemon_id, agent_id, workspace_id, startup_deadline_at, idle_deadline_at, " +
      "hard_deadline_at, last_activity_at, summary, output, error, created_at, updated_at FROM executions WHERE run_id = ? ORDER BY created_at ASC",
    runId,
  );
}

interface ExecutionSentPromptRow {
  id: string;
  launch_intent: string;
  sent_prompt: string | null;
}

/**
 * Per-execution prompt history states (issue #35). Read only where the run
 * detail needs it (never in the general listExecutions column list):
 * - launch_intent is parsed only for `_promptSent === true`; no other
 *   launch_intent field leaves this function.
 * - sent_prompt is parsed via parseSentPrompt; an old/invalid stored value
 *   reports no_record and is NEVER regenerated here.
 */
export function getExecutionSentPrompts(sql: Sql, runId: string): Map<string, ExecutionSentPrompt> {
  const rows = sql.all<ExecutionSentPromptRow>(
    "SELECT id, launch_intent, sent_prompt FROM executions WHERE run_id = ? ORDER BY created_at ASC",
    runId,
  );
  const states = new Map<string, ExecutionSentPrompt>();
  for (const row of rows) {
    let promptSent = false;
    try {
      const intent: unknown = JSON.parse(row.launch_intent);
      if (typeof intent === "object" && intent !== null && !Array.isArray(intent)) {
        promptSent = (intent as Record<string, unknown>)["_promptSent"] === true;
      }
    } catch {
      promptSent = false;
    }
    if (!promptSent) {
      states.set(row.id, { status: "not_sent" });
      continue;
    }
    const parts = parseSentPrompt(row.sent_prompt);
    states.set(row.id, parts === null ? { status: "no_record" } : { status: "sent", ...parts });
  }
  return states;
}

export interface RunReceiptInfoRow {
  event_name: string;
  action: string | null;
  sender_login: string | null;
  received_at: number;
}

export function getRunReceiptInfo(sql: Sql, receiptId: string): RunReceiptInfoRow | undefined {
  return sql.one<RunReceiptInfoRow>(
    "SELECT event_name, action, sender_login, received_at FROM receipts WHERE id = ?",
    receiptId,
  );
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Whitelist the agent fields safe to show in the activity detail. Free-form
 * `options` and every other launch-intent field (prompt, env, MCP URLs,
 * flags) are intentionally dropped.
 */
export function parseAgentSelection(value: unknown): AgentSelection | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const selection: AgentSelection = {
    provider: optionalString(record["provider"]),
    model: optionalString(record["model"]),
    mode: optionalString(record["mode"]),
    thinkingOptionId: optionalString(record["thinkingOptionId"]),
  };
  if (
    selection.provider === null &&
    selection.model === null &&
    selection.mode === null &&
    selection.thinkingOptionId === null
  ) {
    return null;
  }
  return selection;
}

interface ExecutionIntentRow {
  id: string;
  launch_intent: string;
}

/**
 * Extract the whitelisted `launch_intent.agent` selection per execution.
 * `launch_intent` is read here only to parse `agent` through
 * parseAgentSelection; no other field ever leaves this function.
 */
export function getExecutionAgentSelections(sql: Sql, runId: string): Map<string, AgentSelection> {
  const rows = sql.all<ExecutionIntentRow>(
    "SELECT id, launch_intent FROM executions WHERE run_id = ? ORDER BY created_at ASC",
    runId,
  );
  const selections = new Map<string, AgentSelection>();
  for (const row of rows) {
    let intent: unknown;
    try {
      intent = JSON.parse(row.launch_intent);
    } catch {
      continue;
    }
    if (typeof intent !== "object" || intent === null || Array.isArray(intent)) continue;
    const agent = parseAgentSelection((intent as Record<string, unknown>)["agent"]);
    if (agent !== null) selections.set(row.id, agent);
  }
  return selections;
}

// --- GitHub -----------------------------------------------------------------------------

export interface GithubInstallationRow {
  installation_id: number;
  account_login: string;
  suspended: number;
  updated_at: number;
  permissions: string | null;
  events: string | null;
}

export interface GithubRepositoryRow {
  installation_id: number;
  repository_id: number;
  full_name: string;
  enabled: number;
}

export interface ReceiptSummaryRow {
  id: string;
  delivery_id: string;
  event_name: string;
  action: string | null;
  repository_full_name: string | null;
  sender_login: string | null;
  status: string;
  drop_reason: string | null;
  received_at: number;
}

export function webhookUrlFor(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/webhook`;
}

export function listGithubInstallations(sql: Sql): GithubInstallationRow[] {
  return sql.all<GithubInstallationRow>(
    "SELECT installation_id, account_login, suspended, updated_at, permissions, events FROM github_installations ORDER BY installation_id ASC",
  );
}

export function listGithubRepositories(sql: Sql): GithubRepositoryRow[] {
  return sql.all<GithubRepositoryRow>(
    "SELECT installation_id, repository_id, full_name, enabled FROM github_repositories ORDER BY full_name ASC",
  );
}

export function listRecentReceipts(sql: Sql, limit = 20): ReceiptSummaryRow[] {
  return sql.all<ReceiptSummaryRow>(
    "SELECT id, delivery_id, event_name, action, repository_full_name, sender_login, status, drop_reason, received_at " +
      "FROM receipts ORDER BY received_at DESC, id DESC LIMIT ?",
    limit,
  );
}

/** Cursor-paginated recent receipts (simulator picker; newest first). */
export function listRecentReceiptsPage(
  sql: Sql,
  limit: number,
  cursor: CursorPosition | null,
): ReceiptSummaryRow[] {
  if (cursor !== null) {
    return sql.all<ReceiptSummaryRow>(
      "SELECT id, delivery_id, event_name, action, repository_full_name, sender_login, status, drop_reason, received_at " +
        "FROM receipts WHERE (received_at < ? OR (received_at = ? AND id < ?)) " +
        "ORDER BY received_at DESC, id DESC LIMIT ?",
      cursor.at,
      cursor.at,
      String(cursor.id),
      limit,
    );
  }
  return sql.all<ReceiptSummaryRow>(
    "SELECT id, delivery_id, event_name, action, repository_full_name, sender_login, status, drop_reason, received_at " +
      "FROM receipts ORDER BY received_at DESC, id DESC LIMIT ?",
    limit,
  );
}

// --- Receipts (simulator load + inbox) ----------------------------------------------------

export interface ReceiptPayloadRow {
  id: string;
  event_name: string;
  payload: string;
}

export interface ReceiptDetailRow {
  id: string;
  event_name: string;
  action: string | null;
  repository_full_name: string | null;
  sender_login: string | null;
  status: string;
  received_at: number;
  payload: string;
}

export function getReceiptPayload(sql: Sql, receiptId: string): ReceiptPayloadRow | undefined {
  if (receiptId === "") return undefined;
  return sql.one<ReceiptPayloadRow>(
    "SELECT id, event_name, payload FROM receipts WHERE id = ?",
    receiptId,
  );
}

// Deliberately no `signature_hash` column (webhook verification material).
export function getReceiptDetail(sql: Sql, receiptId: string): ReceiptDetailRow | undefined {
  return sql.one<ReceiptDetailRow>(
    "SELECT id, event_name, action, repository_full_name, sender_login, status, received_at, payload " +
      "FROM receipts WHERE id = ?",
    receiptId,
  );
}

export interface DroppedReceiptRow {
  id: string;
  event_name: string;
  action: string | null;
  repository_full_name: string | null;
  sender_login: string | null;
  drop_reason: string | null;
  received_at: number;
  processed_at: number | null;
}

export function listDroppedReceipts(
  sql: Sql,
  limit: number,
  cursor: CursorPosition | null,
): DroppedReceiptRow[] {
  if (cursor !== null) {
    return sql.all<DroppedReceiptRow>(
      "SELECT id, event_name, action, repository_full_name, sender_login, drop_reason, received_at, processed_at " +
        "FROM receipts WHERE status = 'dropped' AND (received_at < ? OR (received_at = ? AND id < ?)) " +
        "ORDER BY received_at DESC, id DESC LIMIT ?",
      cursor.at,
      cursor.at,
      String(cursor.id),
      limit,
    );
  }
  return sql.all<DroppedReceiptRow>(
    "SELECT id, event_name, action, repository_full_name, sender_login, drop_reason, received_at, processed_at " +
      "FROM receipts WHERE status = 'dropped' ORDER BY received_at DESC, id DESC LIMIT ?",
    limit,
  );
}

// --- Configs --------------------------------------------------------------------------------

function starterYamlWithComments(comments: {
  daemon: string;
  mode1: string;
  mode2: string;
}): string {
  return `repo: owner/repo
environments:
  - name: linux
    kind: daemon
    # ${comments.daemon}
    daemon: linux-box
    cwd: /src/repo
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [me] }
    steps:
      - id: fix
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        # ${comments.mode1}
        # ${comments.mode2}
        agent: { provider: claude, mode: bypassPermissions }
        prompt:
          - text: "\${{ paseo.prompt }}"
          - text: "\${{ paseo.context }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
`;
}

/** Machine/API default starter YAML: English is the final fallback. */
export const STARTER_YAML = starterYamlWithComments({
  daemon: translatePanelMessage(DEFAULT_LOCALE, "panel.starter.daemonComment"),
  mode1: translatePanelMessage(DEFAULT_LOCALE, "panel.starter.modeComment1"),
  mode2: translatePanelMessage(DEFAULT_LOCALE, "panel.starter.modeComment2"),
});

export function starterYamlForLocale(locale: SupportedLocale): string {
  return starterYamlWithComments({
    daemon: translatePanelMessage(locale, "panel.starter.daemonComment"),
    mode1: translatePanelMessage(locale, "panel.starter.modeComment1"),
    mode2: translatePanelMessage(locale, "panel.starter.modeComment2"),
  });
}

export function getActiveYaml(
  sql: Sql,
  project: Project,
): { version: number; yaml: string } | undefined {
  if (project.activeVersion === null) return undefined;
  const revision = getRevision(sql, project.id, project.activeVersion);
  if (revision === undefined) return undefined;
  return { version: revision.version, yaml: revision.yaml };
}

export function projectUpdatedAt(sql: Sql, project: Project): number | null {
  const row = sql.one<{ updated_at: number | null }>(
    "SELECT MAX(created_at) AS updated_at FROM config_revisions WHERE project_id = ?",
    project.id,
  );
  return row?.updated_at ?? null;
}

/** Slugs of enrolled active daemons, for the Fix 6 save/validate warnings. */
export function knownActiveDaemonSlugs(sql: Sql): string[] {
  try {
    return sql
      .all<{ slug: string }>("SELECT slug FROM daemons WHERE status = 'active'")
      .map((row) => row.slug);
  } catch {
    return [];
  }
}

export interface ConfigSaveOutcome {
  kind: "saved";
  projectId: string;
  version: number;
  warnings: ConfigIssue[];
}

export type ConfigSaveAttempt =
  | ConfigSaveOutcome
  | { kind: "errors"; errors: ConfigIssue[]; warnings: ConfigIssue[] }
  | { kind: "conflict"; currentVersion: number | null; currentYaml: string };

/**
 * The one save path shared by the HTML editor, the importer, and the JSON
 * API: compile + optimistic base_version check inside saveConfig. On
 * conflict the current active YAML is resolved for the diff view.
 */
export function attemptConfigSave(
  ctx: HubContext,
  actor: string,
  input: { yaml: string; note: string | null; baseVersion: number | null; projectId?: string },
): ConfigSaveAttempt {
  const result = saveConfig(ctx, {
    yaml: input.yaml,
    author: actor,
    note: input.note,
    baseVersion: input.baseVersion,
    knownDaemonSlugs: knownActiveDaemonSlugs(ctx.sql),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
  if (result.ok) {
    return {
      kind: "saved",
      projectId: result.projectId,
      version: result.version,
      warnings: result.warnings,
    };
  }
  if ("conflict" in result) {
    let currentYaml = "";
    if (input.projectId !== undefined) {
      const project = getProject(ctx.sql, input.projectId);
      const active = project !== undefined ? getActiveYaml(ctx.sql, project) : undefined;
      currentYaml = active?.yaml ?? "";
    } else if (result.conflict.currentVersion !== null) {
      const probe = compileConfig(input.yaml, {
        partials: getPartialContentMap(ctx.sql),
      });
      if (probe.ok) {
        const project = listProjects(ctx.sql).find((entry) => entry.repo === probe.config.repo);
        if (project !== undefined) {
          const active = getActiveYaml(ctx.sql, project);
          currentYaml = active?.yaml ?? "";
        }
      }
    }
    return { kind: "conflict", currentVersion: result.conflict.currentVersion, currentYaml };
  }
  return { kind: "errors", errors: result.errors, warnings: result.warnings };
}

export type { Project, Revision };

// --- System -----------------------------------------------------------------------------------

/**
 * Row-count tables and their response aliases. Four table names are
 * renamed (`enrollments`, `pairings`, `leases`, `installationCache`) so
 * no response key names credential-shaped storage (§2 snapshot rule);
 * the SQL still counts the real tables.
 */
export const SYSTEM_TABLE_COUNTS: readonly { table: string; alias: string }[] = [
  { table: "meta", alias: "meta" },
  { table: "receipts", alias: "receipts" },
  { table: "pending_work", alias: "pending_work" },
  { table: "projects", alias: "projects" },
  { table: "config_revisions", alias: "config_revisions" },
  { table: "trigger_runs", alias: "trigger_runs" },
  { table: "routing_decisions", alias: "routing_decisions" },
  { table: "step_runs", alias: "step_runs" },
  { table: "wakeups", alias: "wakeups" },
  { table: "executions", alias: "executions" },
  { table: "pending_rpcs", alias: "pending_rpcs" },
  { table: "daemons", alias: "daemons" },
  { table: "enrollment_tokens", alias: "enrollments" },
  { table: "pairing_keys", alias: "pairings" },
  { table: "github_installations", alias: "github_installations" },
  { table: "github_repositories", alias: "github_repositories" },
  { table: "token_leases", alias: "leases" },
  { table: "installation_token_cache", alias: "installationCache" },
  { table: "delivery_checks", alias: "delivery_checks" },
  { table: "audit_log", alias: "audit_log" },
  { table: "prompt_partials", alias: "prompt_partials" },
  { table: "prompt_partial_revisions", alias: "prompt_partial_revisions" },
];

export function getSystemCounts(sql: Sql): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { table, alias } of SYSTEM_TABLE_COUNTS) {
    let count = 0;
    try {
      const row = sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`);
      count = row?.n ?? 0;
    } catch {
      count = 0;
    }
    counts[alias] = count;
  }
  return counts;
}

/** Same literal-`\n` normalization the DO applies to the configured PEM (Fix 3). */
export function normalizePemText(pem: string): string {
  return pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
}

/**
 * Validate the configured GitHub App private key format (Fix 3): WebCrypto
 * imports PKCS#8 only, so a PKCS#1 key ("BEGIN RSA PRIVATE KEY") or a PEM
 * missing its BEGIN/END lines is flagged as invalid format. Never returns key material.
 */
export function validatePrivateKeyPem(
  pemRaw: string,
  locale: SupportedLocale = DEFAULT_LOCALE,
): { ok: boolean; detail: string } {
  const pem = normalizePemText(pemRaw);
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    return {
      ok: false,
      detail: translatePanelMessage(locale, "panel.check.appPrivateKey.pkcs1"),
    };
  }
  if (!pem.includes("-----BEGIN PRIVATE KEY-----") || !pem.includes("-----END PRIVATE KEY-----")) {
    return {
      ok: false,
      detail: translatePanelMessage(locale, "panel.check.appPrivateKey.missingPemLines"),
    };
  }
  return { ok: true, detail: translatePanelMessage(locale, "panel.check.appPrivateKey.valid") };
}

function triggerHasAllowlist(trigger: CompiledConfig["triggers"][number]): boolean {
  // webhook.received triggers are authorized by their per-trigger endpoint
  // secret, not a GitHub sender allowlist (src/config/compile.ts).
  if (trigger.on === "webhook.received") return true;
  const filters = trigger.filters as
    | { from_users?: string[]; author_associations?: string[] }
    | undefined;
  const fromUsers = filters?.from_users?.length ?? 0;
  const associations = filters?.author_associations?.length ?? 0;
  return fromUsers > 0 || associations > 0;
}

/** Same rule as the compiler's bot-loop warning (design §4.3). */
function botLoopWarningsFor(config: CompiledConfig, locale: SupportedLocale): string[] {
  const warnings: string[] = [];
  for (const trigger of config.triggers) {
    const fromUsers = (trigger.filters as { from_users?: string[] } | undefined)?.from_users ?? [];
    const admitsBot = fromUsers.some((login) => login.endsWith("[bot]"));
    if (!admitsBot) continue;
    const writes = new Set(
      trigger.steps.flatMap((step) =>
        selfRetriggerPermissions(trigger.on, step.github?.permissions ?? {}),
      ),
    );
    if (writes.size > 0) {
      warnings.push(
        translatePanelMessage(locale, "panel.check.botLoop.warning", {
          trigger: trigger.name,
          permissions: [...writes].join("/"),
        }),
      );
    }
  }
  return warnings;
}

export interface SystemChecklistInput {
  ctx: HubContext;
  secretFlags: PanelSecretFlags;
  env: PanelEnv;
  /** Origin of the current panel request (for the PUBLIC_URL match check). */
  requestOrigin: string;
  /** Locale for these server-generated diagnostics. */
  locale?: SupportedLocale;
}

export function buildSystemChecklist(input: SystemChecklistInput): ChecklistItem[] {
  const { ctx, secretFlags: flags } = input;
  const locale = input.locale ?? DEFAULT_LOCALE;
  const items: ChecklistItem[] = [
    {
      label: translatePanelMessage(locale, "panel.check.webhookSecret.label"),
      ok: flags.webhookSecretSet,
      detail: flags.webhookSecretSet
        ? translatePanelMessage(locale, "panel.common.set")
        : translatePanelMessage(locale, "panel.check.webhookSecret.missing"),
    },
    {
      label: translatePanelMessage(locale, "panel.check.pepper.label"),
      ok: flags.pepperSet,
      detail: flags.pepperSet
        ? translatePanelMessage(locale, "panel.common.set")
        : translatePanelMessage(locale, "panel.check.pepper.missing"),
    },
    {
      label: translatePanelMessage(locale, "panel.check.completion.label"),
      ok: flags.completionSecretSet,
      detail: flags.completionSecretSet
        ? translatePanelMessage(locale, "panel.common.set")
        : translatePanelMessage(locale, "panel.check.completion.missing"),
    },
  ];

  if (flags.appIdSet !== undefined) {
    items.push({
      label: translatePanelMessage(locale, "panel.check.appId.label"),
      ok: flags.appIdSet,
      detail: translatePanelMessage(
        locale,
        flags.appIdSet ? "panel.common.set" : "panel.common.notSet",
      ),
    });
  }
  if (flags.appPrivateKeySet !== undefined) {
    if (!flags.appPrivateKeySet) {
      items.push({
        label: translatePanelMessage(locale, "panel.check.appPrivateKey.label"),
        ok: false,
        detail: translatePanelMessage(locale, "panel.check.appPrivateKey.missing"),
      });
    } else {
      const pemCheck = validatePrivateKeyPem(ctx.secrets.appPrivateKeyPem ?? "", locale);
      items.push({
        label: translatePanelMessage(locale, "panel.check.appPrivateKey.label"),
        ok: pemCheck.ok,
        detail: pemCheck.detail,
      });
    }
  }

  // Fix 2: PUBLIC_URL must be the real bound origin — a placeholder or a
  // mismatch with the current panel request breaks pairing (409).
  const publicUrl = ctx.publicUrl ?? "";
  const isPlaceholder = publicUrl === "" || /example|placeholder/iu.test(publicUrl);
  let expectedOrigin = "";
  let originMatches = false;
  try {
    expectedOrigin = new URL(publicUrl).origin;
    originMatches = expectedOrigin === input.requestOrigin;
  } catch {
    originMatches = false;
  }
  items.push({
    label: translatePanelMessage(locale, "panel.check.publicUrl.label"),
    ok: !isPlaceholder && originMatches,
    detail: isPlaceholder
      ? translatePanelMessage(locale, "panel.check.publicUrl.placeholder")
      : originMatches
        ? translatePanelMessage(locale, "panel.check.publicUrl.match")
        : translatePanelMessage(locale, "panel.check.publicUrl.mismatch", {
            expectedOrigin,
            requestOrigin: input.requestOrigin,
          }),
  });

  // Fix 4: last GitHub sync status/time.
  const lastSync = getLastGitHubSync(ctx);
  items.push({
    label: translatePanelMessage(locale, "panel.check.githubSync.label"),
    ok: lastSync?.ok ?? false,
    detail:
      lastSync === undefined
        ? translatePanelMessage(locale, "panel.check.githubSync.never")
        : translatePanelMessage(locale, "panel.check.githubSync.result", {
            status: translatePanelMessage(
              locale,
              lastSync.ok ? "panel.check.githubSync.succeeded" : "panel.check.githubSync.failed",
            ),
            installations: formatInt(lastSync.installations),
            repositories: formatInt(lastSync.repositories),
            time: formatTime(lastSync.at),
            errorPart:
              lastSync.error !== undefined
                ? translatePanelMessage(locale, "panel.check.githubSync.errorPart", {
                    message: lastSync.error,
                  })
                : "",
          }),
  });

  // Own authentication (docs/auth-plan.md §4/§5) replaces Cloudflare
  // Access: the account item passes once the single operator account
  // exists (creation always enrolls a TOTP secret), and the SETUP_TOKEN
  // item warns while the setup secret is still present after setup.
  let account: { totp_secret_ciphertext: string } | undefined;
  try {
    account = ctx.sql.one<{ totp_secret_ciphertext: string }>(
      "SELECT totp_secret_ciphertext FROM accounts ORDER BY created_at ASC LIMIT 1",
    );
  } catch {
    account = undefined;
  }
  const accountReady = account !== undefined && account.totp_secret_ciphertext !== "";
  items.push({
    label: translatePanelMessage(locale, "panel.check.account.label"),
    ok: accountReady,
    detail: accountReady
      ? translatePanelMessage(locale, "panel.common.set")
      : translatePanelMessage(locale, "panel.check.account.missing"),
  });
  const setupTokenSet = flags.setupTokenSet ?? false;
  items.push({
    label: translatePanelMessage(locale, "panel.check.setupToken.label"),
    ok: !(accountReady && setupTokenSet),
    detail: accountReady
      ? setupTokenSet
        ? translatePanelMessage(locale, "panel.check.setupToken.deleteAfterSetup")
        : translatePanelMessage(locale, "panel.check.setupToken.deleted")
      : setupTokenSet
        ? translatePanelMessage(locale, "panel.check.setupToken.pendingSetup")
        : translatePanelMessage(locale, "panel.check.setupToken.missingBeforeSetup"),
  });

  const projects = listProjects(ctx.sql);
  const allowlistProblems: string[] = [];
  const botLoopProblems: string[] = [];
  let activeConfigs = 0;
  for (const project of projects) {
    const active = getActiveConfig(ctx.sql, project.id);
    if (active === undefined) continue;
    activeConfigs += 1;
    for (const trigger of active.config.triggers) {
      if (!triggerHasAllowlist(trigger)) {
        allowlistProblems.push(
          translatePanelMessage(locale, "panel.check.allowlist.problem", {
            repo: project.repo,
            trigger: trigger.name,
          }),
        );
      }
    }
    for (const warning of botLoopWarningsFor(active.config, locale)) {
      botLoopProblems.push(`${project.repo}: ${warning}`);
    }
  }
  items.push({
    label: translatePanelMessage(locale, "panel.check.allowlist.label"),
    ok: allowlistProblems.length === 0,
    detail:
      allowlistProblems.length === 0
        ? activeConfigs === 0
          ? translatePanelMessage(locale, "panel.check.allowlist.noConfigs")
          : translatePanelMessage(locale, "panel.check.allowlist.pass", {
              count: formatInt(activeConfigs),
            })
        : translatePanelMessage(locale, "panel.check.allowlist.missing", {
            list: allowlistProblems.join(locale === "zh-CN" ? "；" : "; "),
          }),
  });
  items.push({
    label: translatePanelMessage(locale, "panel.check.botLoop.label"),
    ok: botLoopProblems.length === 0,
    detail:
      botLoopProblems.length === 0
        ? translatePanelMessage(locale, "panel.check.botLoop.none")
        : botLoopProblems.join(locale === "zh-CN" ? "；" : "; "),
  });

  return items;
}

export interface AuditRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}

export function listAuditRows(
  sql: Sql,
  filters: { action?: string },
  limit: number,
  cursor: CursorPosition | null,
): AuditRow[] {
  const conditions: string[] = [];
  const bindings: (string | number)[] = [];
  if (filters.action !== undefined && filters.action !== "") {
    conditions.push("instr(action, ?) > 0");
    bindings.push(filters.action);
  }
  if (cursor !== null) {
    conditions.push('("at" < ? OR ("at" = ? AND id < ?))');
    bindings.push(cursor.at, cursor.at, Number(cursor.id));
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")} ` : "";
  return sql.all<AuditRow>(
    `SELECT id, "at", actor, action, target, detail FROM audit_log ${where}ORDER BY "at" DESC, id DESC LIMIT ?`,
    ...bindings,
    limit,
  );
}
