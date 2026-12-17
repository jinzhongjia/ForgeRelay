import type { Sql } from "../db/sql";
import {
  compileConfig,
  SCHEDULE_TICK_EVENT,
  type CompiledConfig,
  type CompiledSchedule,
  type ConfigIssue,
} from "./compile";
import { canonicalRecurrence, nextOccurrence } from "./recurrence";
import { getPartialContentMap } from "./partials-store";
import { sha256HexSync } from "../security/crypto";

// Revision store over the `projects` / `config_revisions` tables (design
// §5, §8.1). The YAML text is the source of truth; the compiled JSON is
// stored alongside it so runs keep executing the exact version they were
// accepted under. History only grows: saving inserts version max+1, and
// "activating" an old revision copies it into a new version.
//
// Optimistic concurrency: saves carry the `baseVersion` the editor saw; if
// the project's active version has moved on, the save is rejected as a
// conflict instead of overwriting (design §8.1).

export interface StoreContext {
  sql: Sql;
  now(): number;
  uuid(): string;
}

export interface Project {
  id: string;
  repo: string;
  activeVersion: number | null;
  createdAt: number;
}

export interface Revision {
  projectId: string;
  version: number;
  yaml: string;
  config: CompiledConfig;
  author: string;
  note: string | null;
  baseVersion: number | null;
  createdAt: number;
}

export interface SaveConfigInput {
  yaml: string;
  author: string;
  note?: string | null;
  /** Active version the edit was based on; null for a brand-new project. */
  baseVersion: number | null;
  projectId?: string;
  /**
   * Slugs of enrolled active daemons (Fix 6). When provided, environments
   * whose `daemon` slug is not in this set produce a WARNING (the store
   * itself cannot see daemons; the panel supplies the set).
   */
  knownDaemonSlugs?: Iterable<string>;
}

const PERMISSION_LEVEL_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** Warnings for environments pointing at daemons that are not enrolled/active. */
export function daemonSlugWarnings(
  config: CompiledConfig,
  knownDaemonSlugs: Iterable<string>,
): ConfigIssue[] {
  const known = new Set(knownDaemonSlugs);
  const warnings: ConfigIssue[] = [];
  config.environments.forEach((environment, index) => {
    if (!known.has(environment.daemon)) {
      warnings.push({
        path: ["environments", index, "daemon"],
        message:
          `environment ${environment.name} daemon slug "${environment.daemon}" is not an enrolled active daemon; ` +
          `pair the device first and copy its slug from the Devices page`,
      });
    }
  });
  return warnings;
}

interface InstallationPermissionRow {
  installation_id: number;
  permissions: string | null;
}

/**
 * Permission preflight (Fix 9): WARNING (not error — sync may be stale)
 * for every step github permission/level not granted by every synced
 * installation covering the config's repo. Installations whose granted
 * permissions were never synced (NULL column) are skipped, and when no
 * synced installation covers the repo there is nothing to warn about.
 */
export function githubPermissionWarnings(sql: Sql, config: CompiledConfig): ConfigIssue[] {
  const rows = sql.all<InstallationPermissionRow>(
    "SELECT i.installation_id AS installation_id, i.permissions AS permissions " +
      "FROM github_installations i " +
      "JOIN github_repositories r ON r.installation_id = i.installation_id " +
      "WHERE r.full_name = ? AND i.suspended = 0",
    config.repo,
  );
  const covering: Array<{ installationId: number; permissions: Record<string, string> }> = [];
  for (const row of rows) {
    if (row.permissions === null || row.permissions === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(row.permissions);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const permissions: Record<string, string> = {};
      for (const [name, level] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof level === "string") permissions[name] = level;
      }
      covering.push({ installationId: row.installation_id, permissions });
    } catch {}
  }
  if (covering.length === 0) return [];

  const warnings: ConfigIssue[] = [];
  config.triggers.forEach((trigger, triggerIndex) => {
    trigger.steps.forEach((step, stepIndex) => {
      for (const [name, level] of Object.entries(step.github?.permissions ?? {})) {
        for (const installation of covering) {
          const granted = installation.permissions[name];
          const grantedRank = granted !== undefined ? (PERMISSION_LEVEL_RANK[granted] ?? 0) : 0;
          const requiredRank = PERMISSION_LEVEL_RANK[level] ?? 0;
          if (grantedRank < requiredRank) {
            warnings.push({
              path: ["triggers", triggerIndex, "steps", stepIndex, "github", "permissions", name],
              message:
                `trigger ${trigger.name} step ${step.id} requests github permission ${name}:${level} ` +
                `but installation ${installation.installationId} covering ${config.repo} grants ` +
                `${name}:${granted ?? "none"} (sync may be stale; re-sync GitHub or grant the App permission)`,
            });
          }
        }
      }
    });
  });
  return warnings;
}

export type SaveConfigResult =
  | { ok: true; projectId: string; version: number; warnings: ConfigIssue[] }
  | { ok: false; errors: ConfigIssue[]; warnings: ConfigIssue[] }
  | { ok: false; conflict: { currentVersion: number | null } };

export type ActivateRevisionResult =
  | { ok: true; projectId: string; version: number; sourceVersion: number }
  | { ok: false; errors: ConfigIssue[] };

interface ProjectRow {
  id: string;
  repo_full_name: string;
  active_version: number | null;
  created_at: number;
}

interface RevisionRow {
  project_id: string;
  version: number;
  yaml: string;
  compiled: string;
  author: string;
  note: string | null;
  base_version: number | null;
  created_at: number;
}

function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    repo: row.repo_full_name,
    activeVersion: row.active_version,
    createdAt: row.created_at,
  };
}

function rowToRevision(row: RevisionRow): Revision {
  return {
    projectId: row.project_id,
    version: row.version,
    yaml: row.yaml,
    config: JSON.parse(row.compiled) as CompiledConfig,
    author: row.author,
    note: row.note,
    baseVersion: row.base_version,
    createdAt: row.created_at,
  };
}

function getProjectRowById(sql: Sql, projectId: string): ProjectRow | undefined {
  return sql.one<ProjectRow>(
    "SELECT id, repo_full_name, active_version, created_at FROM projects WHERE id = ?",
    projectId,
  );
}

function getProjectRowByRepo(sql: Sql, repo: string): ProjectRow | undefined {
  return sql.one<ProjectRow>(
    "SELECT id, repo_full_name, active_version, created_at FROM projects WHERE repo_full_name = ?",
    repo,
  );
}

function nextVersion(sql: Sql, projectId: string): number {
  const row = sql.one<{ next_version: number }>(
    "SELECT COALESCE(MAX(version), 0) + 1 AS next_version FROM config_revisions WHERE project_id = ?",
    projectId,
  );
  return row?.next_version ?? 1;
}

function getRevisionRow(sql: Sql, projectId: string, version: number): RevisionRow | undefined {
  return sql.one<RevisionRow>(
    "SELECT project_id, version, yaml, compiled, author, note, base_version, created_at " +
      "FROM config_revisions WHERE project_id = ? AND version = ?",
    projectId,
    version,
  );
}

// Same columns as src/hub/audit.ts; saveConfig/activateRevision take the
// smaller StoreContext (sql/now/uuid) rather than a full HubContext, so the
// audit row is inserted directly here.
function appendAudit(
  sql: Sql,
  at: number,
  actor: string,
  action: string,
  target: string,
  detail: Record<string, unknown>,
): void {
  sql.run(
    'INSERT INTO audit_log ("at", actor, action, target, detail) VALUES (?, ?, ?, ?, ?)',
    at,
    actor,
    action,
    target,
    JSON.stringify(detail),
  );
}

export function listProjects(sql: Sql): Project[] {
  return sql
    .all<ProjectRow>(
      "SELECT id, repo_full_name, active_version, created_at FROM projects ORDER BY repo_full_name ASC",
    )
    .map(rowToProject);
}

export function getProject(sql: Sql, projectId: string): Project | undefined {
  const row = getProjectRowById(sql, projectId);
  return row === undefined ? undefined : rowToProject(row);
}

export function getProjectByRepo(sql: Sql, repo: string): Project | undefined {
  const row = getProjectRowByRepo(sql, repo);
  return row === undefined ? undefined : rowToProject(row);
}

export function getRevision(sql: Sql, projectId: string, version: number): Revision | undefined {
  const row = getRevisionRow(sql, projectId, version);
  return row === undefined ? undefined : rowToRevision(row);
}

export function listRevisions(sql: Sql, projectId: string): Revision[] {
  return sql
    .all<RevisionRow>(
      "SELECT project_id, version, yaml, compiled, author, note, base_version, created_at " +
        "FROM config_revisions WHERE project_id = ? ORDER BY version ASC",
      projectId,
    )
    .map(rowToRevision);
}

export function getActiveConfig(
  sql: Sql,
  projectId: string,
): { version: number; config: CompiledConfig } | undefined {
  const project = getProjectRowById(sql, projectId);
  if (project === undefined || project.active_version === null) return undefined;
  const revision = getRevision(sql, projectId, project.active_version);
  if (revision === undefined) return undefined;
  return { version: revision.version, config: revision.config };
}

/**
 * Compile and save a new config version, activating it immediately.
 * Creates the project (keyed by the YAML `repo`) when it does not exist yet;
 * an existing project's repo cannot change. All reads/writes run in one
 * sql.transaction so the base_version check and the insert are atomic.
 */
export function saveConfig(ctx: StoreContext, input: SaveConfigInput): SaveConfigResult {
  // Save-time compilation always resolves includes against the current hub
  // partial library, so a config can only be saved when every partial it
  // includes exists right now. (A partial deleted later is a dispatch-time
  // failure, not a load-time one.)
  const compiled = compileConfig(input.yaml, {
    partials: getPartialContentMap(ctx.sql),
    now: ctx.now(),
  });
  if (!compiled.ok) {
    return { ok: false, errors: compiled.errors, warnings: compiled.warnings };
  }
  const { sql } = ctx;
  const repo = compiled.config.repo;
  // Fix 6 + Fix 9 preflight warnings (never block the save).
  const warnings: ConfigIssue[] = [...compiled.warnings];
  if (input.knownDaemonSlugs !== undefined) {
    warnings.push(...daemonSlugWarnings(compiled.config, input.knownDaemonSlugs));
  }
  warnings.push(...githubPermissionWarnings(sql, compiled.config));

  return sql.transaction((): SaveConfigResult => {
    let projectRow: ProjectRow | undefined;
    if (input.projectId !== undefined) {
      projectRow = getProjectRowById(sql, input.projectId);
      if (projectRow === undefined) {
        return {
          ok: false,
          errors: [{ path: [], message: `unknown project: ${input.projectId}` }],
          warnings,
        };
      }
      if (projectRow.repo_full_name !== repo) {
        return {
          ok: false,
          errors: [
            {
              path: ["repo"],
              message: `project repo cannot change from ${projectRow.repo_full_name} to ${repo}`,
            },
          ],
          warnings,
        };
      }
    } else {
      projectRow = getProjectRowByRepo(sql, repo);
    }

    const isNewProject = projectRow === undefined;
    const currentVersion: number | null = projectRow?.active_version ?? null;
    if (input.baseVersion !== currentVersion) {
      return { ok: false, conflict: { currentVersion } };
    }

    const now = ctx.now();
    const projectId = projectRow?.id ?? ctx.uuid();
    if (isNewProject) {
      sql.run(
        "INSERT INTO projects (id, repo_full_name, active_version, created_at) VALUES (?, ?, NULL, ?)",
        projectId,
        repo,
        now,
      );
    }

    const version = nextVersion(sql, projectId);
    sql.run(
      "INSERT INTO config_revisions (project_id, version, yaml, compiled, author, note, base_version, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      projectId,
      version,
      input.yaml,
      JSON.stringify(compiled.config),
      input.author,
      input.note ?? null,
      input.baseVersion,
      now,
    );
    sql.run("UPDATE projects SET active_version = ? WHERE id = ?", version, projectId);
    syncProjectSchedules(sql, projectId, compiled.config, now);
    appendAudit(sql, now, input.author, "config.save", projectId, {
      version,
      repo,
      baseVersion: input.baseVersion,
    });

    return { ok: true, projectId, version, warnings };
  });
}

/**
 * Activate an old revision by copying it into a new version (history only
 * grows) and pointing the project at it. The copied revision keeps its
 * original yaml and compiled JSON verbatim.
 */
export function activateRevision(
  ctx: StoreContext,
  projectId: string,
  version: number,
  author: string,
): ActivateRevisionResult {
  const { sql } = ctx;
  return sql.transaction((): ActivateRevisionResult => {
    const projectRow = getProjectRowById(sql, projectId);
    if (projectRow === undefined) {
      return {
        ok: false,
        errors: [{ path: [], message: `unknown project: ${projectId}` }],
      };
    }
    const source = getRevisionRow(sql, projectId, version);
    if (source === undefined) {
      return {
        ok: false,
        errors: [
          {
            path: [],
            message: `unknown config revision ${version} for project ${projectId}`,
          },
        ],
      };
    }

    const now = ctx.now();
    const newVersion = nextVersion(sql, projectId);
    sql.run(
      "INSERT INTO config_revisions (project_id, version, yaml, compiled, author, note, base_version, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      projectId,
      newVersion,
      source.yaml,
      source.compiled,
      author,
      `Activated from version ${version}`,
      projectRow.active_version,
      now,
    );
    sql.run("UPDATE projects SET active_version = ? WHERE id = ?", newVersion, projectId);
    syncProjectSchedules(sql, projectId, rowToRevision(source).config, now);
    appendAudit(sql, now, author, "config.activate", projectId, {
      version: newVersion,
      sourceVersion: version,
    });

    return { ok: true, projectId, version: newVersion, sourceVersion: version };
  });
}

// --- Scheduled trigger state (issue #8, schema v23) -------------------------

export function recurrenceKeyFor(
  schedule: Pick<CompiledSchedule, "start" | "timezone" | "rule">,
): string {
  return sha256HexSync(canonicalRecurrence(schedule));
}

export function scheduleCheckKeyFor(repo: string, checks: readonly string[]): string {
  return sha256HexSync(JSON.stringify([repo, [...checks].sort()]));
}

function nextScheduledAt(schedule: CompiledSchedule, now: number): number | null {
  try {
    return nextOccurrence(
      { start: schedule.start, timezone: schedule.timezone, rule: schedule.rule },
      now,
    );
  } catch {
    return null;
  }
}

interface ScheduleRow {
  recurrence_key: string;
  next_at: number | null;
  check_key: string;
}

/**
 * Synchronize trigger_schedules with a project's active config. MUST run
 * inside the caller's existing SQL transaction (all writes synchronous).
 * - new trigger or changed recurrence_key -> first occurrence after now;
 * - same recurrence -> next_at untouched (even when overdue);
 * - changed check_key (checks or repository) -> clear the change baseline;
 * - trigger gone -> delete its state row (schedule_runs provenance stays so
 *   already-accepted runs keep counting);
 * - saving the same revision changes nothing (no updated_at churn).
 */
export function syncProjectSchedules(
  sql: Sql,
  projectId: string,
  config: CompiledConfig,
  now: number,
): void {
  const rows = sql.all<ScheduleRow & { trigger_name: string }>(
    "SELECT trigger_name, recurrence_key, next_at, check_key FROM trigger_schedules WHERE project_id = ?",
    projectId,
  );
  const existing = new Map(rows.map((row) => [row.trigger_name, row]));
  const wanted = new Set<string>();
  for (const trigger of config.triggers) {
    if (trigger.on !== SCHEDULE_TICK_EVENT || trigger.schedule === undefined) continue;
    const schedule = trigger.schedule;
    wanted.add(trigger.name);
    const recurrenceKey = recurrenceKeyFor(schedule);
    const checkKey = scheduleCheckKeyFor(config.repo, schedule.onlyIfChanged);
    const current = existing.get(trigger.name);
    if (current === undefined) {
      const nextAt = nextScheduledAt(schedule, now);
      sql.run(
        "INSERT INTO trigger_schedules (project_id, trigger_name, recurrence_key, next_at, check_key, " +
          "baseline_hash, baseline_scheduled_at, checking_token, checking_until, last_checked_at, " +
          "last_scheduled_at, last_result, last_reason, last_warning, last_run_id, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)",
        projectId,
        trigger.name,
        recurrenceKey,
        nextAt,
        checkKey,
        now,
      );
      continue;
    }
    const recurrenceChanged = current.recurrence_key !== recurrenceKey;
    const checkChanged = current.check_key !== checkKey;
    if (!recurrenceChanged && !checkChanged) continue;
    const nextAt = recurrenceChanged ? nextScheduledAt(schedule, now) : current.next_at;
    if (checkChanged) {
      sql.run(
        "UPDATE trigger_schedules SET recurrence_key = ?, next_at = ?, check_key = ?, " +
          "baseline_hash = NULL, baseline_scheduled_at = NULL, checking_token = NULL, " +
          "checking_until = NULL, updated_at = ? WHERE project_id = ? AND trigger_name = ?",
        recurrenceKey,
        nextAt,
        checkKey,
        now,
        projectId,
        trigger.name,
      );
    } else {
      sql.run(
        "UPDATE trigger_schedules SET recurrence_key = ?, next_at = ?, checking_token = NULL, " +
          "checking_until = NULL, updated_at = ? WHERE project_id = ? AND trigger_name = ?",
        recurrenceKey,
        nextAt,
        now,
        projectId,
        trigger.name,
      );
    }
  }
  for (const row of rows) {
    if (wanted.has(row.trigger_name)) continue;
    sql.run(
      "DELETE FROM trigger_schedules WHERE project_id = ? AND trigger_name = ?",
      projectId,
      row.trigger_name,
    );
  }
}

// --- line diff (simple LCS) --------------------------------------------------

export interface DiffLine {
  op: " " | "+" | "-";
  line: string;
}

function splitDiffLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Line diff via longest-common-subsequence dynamic programming. Output lines
 * are taken from `a` (' ' context / '-' removed) and `b` ('+' added). On a
 * substitution, deletions are emitted before insertions.
 */
export function diffLines(a: string, b: string): DiffLine[] {
  const aLines = splitDiffLines(a);
  const bLines = splitDiffLines(b);
  const n = aLines.length;
  const m = bLines.length;

  // dp[i][j] = LCS length of aLines[i..] and bLines[j..].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        aLines[i] === bLines[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aLines[i] === bLines[j]) {
      out.push({ op: " ", line: aLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ op: "-", line: aLines[i]! });
      i += 1;
    } else {
      out.push({ op: "+", line: bLines[j]! });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ op: "-", line: aLines[i]! });
    i += 1;
  }
  while (j < m) {
    out.push({ op: "+", line: bLines[j]! });
    j += 1;
  }
  return out;
}
