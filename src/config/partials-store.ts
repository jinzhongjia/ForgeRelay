import type { Sql } from "../db/sql";
import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import type { ConfigIssue } from "./template";
import {
  MAX_PROMPT_PARTIAL_CONTENT_BYTES,
  MAX_PROMPT_PARTIAL_COUNT,
  MAX_PROMPT_PARTIAL_TOTAL_BYTES,
  hashPromptPartialContent,
  promptPartialByteLength,
  validatePartialContent,
  validatePromptPartialPath,
} from "./partials";

// Store for the global prompt-partial library (schema v9). Deviation from
// upstream (`.reference/hub/src/config/prompt-partials.ts`): partials live
// in the hub DB, not the repo, and are read live at dispatch — so edits
// take effect for every project at the next dispatch, and no config
// version pins partial content.
//
// Concurrency: every put carries the `baseVersion` the editor saw (null
// for a create); a mismatch is a conflict, never an overwrite. Every put
// and delete appends a revision row (deletions included, as the next
// version with `deleted = 1`) and an audit row. Partial content is never
// logged or audited — audit details carry only path/version/hash/bytes.

export interface PromptPartial {
  path: string;
  content: string;
  contentHash: string;
  version: number;
  updatedAt: number;
  updatedBy: string;
  bytes: number;
}

export interface PromptPartialSummary {
  path: string;
  version: number;
  contentHash: string;
  updatedAt: number;
  updatedBy: string;
  bytes: number;
}

export interface PromptPartialRevision {
  path: string;
  version: number;
  content: string | null;
  contentHash: string | null;
  createdAt: number | null;
  createdBy: string | null;
  deleted: boolean;
}

/**
 * Summary of a currently-deleted partial (its latest revision is a
 * deletion and no live row exists). `version` is the deletion revision's
 * version; `updatedAt`/`updatedBy` describe that deletion.
 */
export interface DeletedPromptPartialSummary {
  path: string;
  version: number;
  contentHash: string | null;
  updatedAt: number | null;
  updatedBy: string | null;
  bytes: number;
  deleted: true;
}

export interface PromptPartialUsage {
  projectId: string;
  repo: string;
  trigger: string;
  step: string;
}

export interface PutPromptPartialInput {
  /** Raw include path; validated/normalized by the store. */
  path: string;
  content: string;
  /** Current version the edit is based on; null to create. */
  baseVersion: number | null;
  actor: string;
  note?: string | null;
}

export type PutPromptPartialResult =
  | { ok: true; path: string; version: number; contentHash: string }
  | { ok: false; kind: "validation"; errors: ConfigIssue[] }
  | { ok: false; kind: "conflict"; currentVersion: number | null };

export interface RestorePromptPartialInput {
  /** Raw include path; validated/normalized by the store. */
  path: string;
  /** Revision version to restore. */
  version: number;
  /** Current version the restore is based on; null when currently deleted. */
  baseVersion: number | null;
  actor: string;
  note?: string | null;
  /**
   * Epoch-ms override (injected clock). When omitted, `ctx.now()` is used
   * (ctx overload); the Sql overload requires it.
   */
  now?: number;
}

export type RestorePromptPartialResult =
  | { ok: true; path: string; version: number; contentHash: string; fromVersion: number }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "validation"; errors: ConfigIssue[] }
  | { ok: false; kind: "conflict"; currentVersion: number | null };

export type DeletePromptPartialResult =
  | { ok: true; path: string; version: number }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "validation"; errors: ConfigIssue[] }
  | { ok: false; kind: "conflict"; currentVersion: number | null }
  | { ok: false; kind: "in_use"; usages: PromptPartialUsage[] };

interface PartialRow {
  path: string;
  content: string;
  content_hash: string;
  version: number;
  updated_at: number;
  updated_by: string;
}

interface RevisionRow {
  path: string;
  version: number;
  content: string | null;
  content_hash: string | null;
  created_at: number | null;
  created_by: string | null;
  deleted: number;
}

const PARTIAL_COLUMNS = "path, content, content_hash, version, updated_at, updated_by";

function rowToPartial(row: PartialRow): PromptPartial {
  return {
    path: row.path,
    content: row.content,
    contentHash: row.content_hash,
    version: row.version,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    bytes: promptPartialByteLength(row.content),
  };
}

function rowToSummary(row: PartialRow): PromptPartialSummary {
  return {
    path: row.path,
    version: row.version,
    contentHash: row.content_hash,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    bytes: promptPartialByteLength(row.content),
  };
}

function getRow(sql: Sql, path: string): PartialRow | undefined {
  return sql.one<PartialRow>(`SELECT ${PARTIAL_COLUMNS} FROM prompt_partials WHERE path = ?`, path);
}

export function listPromptPartials(sql: Sql): PromptPartialSummary[] {
  return sql
    .all<PartialRow>(`SELECT ${PARTIAL_COLUMNS} FROM prompt_partials ORDER BY path ASC`)
    .map(rowToSummary);
}

export function listPromptPartialPaths(sql: Sql): string[] {
  return sql
    .all<{ path: string }>("SELECT path FROM prompt_partials ORDER BY path ASC")
    .map((row) => row.path);
}

export function getPromptPartial(sql: Sql, path: string): PromptPartial | undefined {
  const normalized = validatePromptPartialPath(path);
  const row = getRow(sql, normalized);
  return row === undefined ? undefined : rowToPartial(row);
}

/**
 * The current path -> content map handed to compileConfig for
 * validate/save paths. Loading a stored (already compiled) config never
 * calls this — a partial deleted after a config was saved is handled at
 * dispatch (`prompt_partial_missing`), not at load.
 */
export function getPartialContentMap(sql: Sql): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const row of sql.all<Pick<PartialRow, "path" | "content">>(
    "SELECT path, content FROM prompt_partials ORDER BY path ASC",
  )) {
    map.set(row.path, row.content);
  }
  return map;
}

function rowToRevision(row: RevisionRow): PromptPartialRevision {
  return {
    path: row.path,
    version: row.version,
    content: row.content,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    createdBy: row.created_by,
    deleted: row.deleted === 1,
  };
}

export function listPromptPartialRevisions(sql: Sql, path: string): PromptPartialRevision[] {
  const normalized = validatePromptPartialPath(path);
  return sql
    .all<RevisionRow>(
      "SELECT path, version, content, content_hash, created_at, created_by, deleted " +
        "FROM prompt_partial_revisions WHERE path = ? ORDER BY version ASC",
      normalized,
    )
    .map(rowToRevision);
}

/**
 * One revision of a partial by version (content included; `content` is
 * null only for legacy rows without content). Throws on an invalid path
 * (same validation as the other getters); returns undefined when the
 * path or version is unknown.
 */
export function getPromptPartialRevision(
  sql: Sql,
  path: string,
  version: number,
): PromptPartialRevision | undefined {
  const normalized = validatePromptPartialPath(path);
  const row = sql.one<RevisionRow>(
    "SELECT path, version, content, content_hash, created_at, created_by, deleted " +
      "FROM prompt_partial_revisions WHERE path = ? AND version = ?",
    normalized,
    version,
  );
  return row === undefined ? undefined : rowToRevision(row);
}

/**
 * Partials that are currently deleted: their latest revision is a
 * deletion row and no live row exists. Ordered by path.
 */
export function listDeletedPromptPartials(sql: Sql): DeletedPromptPartialSummary[] {
  return sql
    .all<RevisionRow>(
      "SELECT r.path, r.version, r.content, r.content_hash, r.created_at, r.created_by, r.deleted " +
        "FROM prompt_partial_revisions r " +
        "WHERE r.deleted = 1 " +
        "AND NOT EXISTS (SELECT 1 FROM prompt_partials p WHERE p.path = r.path) " +
        "AND r.version = (SELECT MAX(version) FROM prompt_partial_revisions WHERE path = r.path) " +
        "ORDER BY r.path ASC",
    )
    .map((row) => ({
      path: row.path,
      version: row.version,
      contentHash: row.content_hash,
      updatedAt: row.created_at,
      updatedBy: row.created_by,
      bytes: row.content === null ? 0 : promptPartialByteLength(row.content),
      deleted: true as const,
    }));
}

/**
 * Every active config (across all projects) whose compiled steps include
 * `path`, as {projectId, repo, trigger, step} usages. Legacy compiled
 * configs whose prompt blocks are plain strings cannot reference
 * partials and are skipped.
 */
export function findPromptPartialUsages(sql: Sql, path: string): PromptPartialUsage[] {
  const normalized = validatePromptPartialPath(path);
  const rows = sql.all<{ project_id: string; repo_full_name: string; compiled: string }>(
    "SELECT p.id AS project_id, p.repo_full_name AS repo_full_name, r.compiled AS compiled " +
      "FROM projects p JOIN config_revisions r ON r.project_id = p.id AND r.version = p.active_version",
  );
  const usages: PromptPartialUsage[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    let config: unknown;
    try {
      config = JSON.parse(row.compiled) as unknown;
    } catch {
      continue;
    }
    if (typeof config !== "object" || config === null) continue;
    const triggers = (config as { triggers?: unknown }).triggers;
    if (!Array.isArray(triggers)) continue;
    for (const trigger of triggers) {
      if (typeof trigger !== "object" || trigger === null) continue;
      const triggerRecord = trigger as { name?: unknown; steps?: unknown };
      if (!Array.isArray(triggerRecord.steps)) continue;
      for (const step of triggerRecord.steps) {
        if (typeof step !== "object" || step === null) continue;
        const stepRecord = step as { id?: unknown; prompt?: unknown };
        if (!Array.isArray(stepRecord.prompt)) continue;
        const used = stepRecord.prompt.some(
          (block) =>
            typeof block === "object" &&
            block !== null &&
            (block as { kind?: unknown }).kind === "include" &&
            (block as { path?: unknown }).path === normalized,
        );
        if (!used) continue;
        const usage: PromptPartialUsage = {
          projectId: row.project_id,
          repo: row.repo_full_name,
          trigger: typeof triggerRecord.name === "string" ? triggerRecord.name : "",
          step: typeof stepRecord.id === "string" ? stepRecord.id : "",
        };
        const key = `${usage.projectId}\0${usage.trigger}\0${usage.step}`;
        if (!seen.has(key)) {
          seen.add(key);
          usages.push(usage);
        }
      }
    }
  }
  usages.sort(
    (a, b) =>
      a.repo.localeCompare(b.repo) ||
      a.trigger.localeCompare(b.trigger) ||
      a.step.localeCompare(b.step),
  );
  return usages;
}

function validationErrorsForContent(content: string): ConfigIssue[] {
  return validatePartialContent(content).map((message) => ({
    path: ["content"],
    message,
  }));
}

/** Minimal injected deps the put core needs (sql + clock). */
interface PartialStoreDeps {
  sql: Sql;
  now: () => number;
}

/**
 * Shared create/update core behind `putPromptPartial` and
 * `restorePromptPartial`: validates the path, the content byte limit, and
 * the content's templates against the static variables only (partials are
 * global: no `inputs.*`, no `routing.*`), then the count/total limits
 * against the live library and the optimistic `baseVersion` check inside
 * one transaction. Writes the revision row and an audit row on success;
 * content is never logged or audited. `auditExtra` carries caller-specific
 * audit metadata fields (restore adds path/fromVersion).
 */
async function putPromptPartialCore(
  deps: PartialStoreDeps,
  input: PutPromptPartialInput,
  auditAction: string,
  auditExtra: Record<string, unknown>,
): Promise<PutPromptPartialResult> {
  let path: string;
  try {
    path = validatePromptPartialPath(input.path);
  } catch (error) {
    return {
      ok: false,
      kind: "validation",
      errors: [
        {
          path: ["path"],
          message: error instanceof Error ? error.message : "invalid prompt partial path",
        },
      ],
    };
  }

  const bytes = promptPartialByteLength(input.content);
  const errors: ConfigIssue[] = validationErrorsForContent(input.content);
  if (bytes > MAX_PROMPT_PARTIAL_CONTENT_BYTES) {
    errors.push({
      path: ["content"],
      message: `content exceeds the ${MAX_PROMPT_PARTIAL_CONTENT_BYTES}-byte limit (${bytes} bytes)`,
    });
  }
  if (errors.length > 0) {
    return { ok: false, kind: "validation", errors };
  }

  const contentHash = await hashPromptPartialContent(input.content);
  const { sql } = deps;

  return sql.transaction((): PutPromptPartialResult => {
    const existing = getRow(sql, path);
    if (existing === undefined) {
      if (input.baseVersion !== null) {
        return { ok: false, kind: "conflict", currentVersion: null };
      }
    } else if (input.baseVersion !== existing.version) {
      return { ok: false, kind: "conflict", currentVersion: existing.version };
    }

    const rows = sql.all<Pick<PartialRow, "path" | "content">>(
      "SELECT path, content FROM prompt_partials",
    );
    if (existing === undefined && rows.length >= MAX_PROMPT_PARTIAL_COUNT) {
      return {
        ok: false,
        kind: "validation",
        errors: [
          {
            path: ["path"],
            message: `prompt partial library already holds the maximum of ${MAX_PROMPT_PARTIAL_COUNT} partials`,
          },
        ],
      };
    }
    const totalBytes = rows.reduce((sum, row) => sum + promptPartialByteLength(row.content), 0);
    const replacedBytes = existing === undefined ? 0 : promptPartialByteLength(existing.content);
    if (totalBytes - replacedBytes + bytes > MAX_PROMPT_PARTIAL_TOTAL_BYTES) {
      return {
        ok: false,
        kind: "validation",
        errors: [
          {
            path: ["content"],
            message: `combined partial content exceeds the ${MAX_PROMPT_PARTIAL_TOTAL_BYTES}-byte limit`,
          },
        ],
      };
    }

    const now = deps.now();
    let version: number;
    if (existing !== undefined) {
      version = existing.version + 1;
    } else {
      // Continue the version sequence across a delete/recreate so revision
      // primary keys stay unique and monotonic per path.
      const maxRow = sql.one<{ max_version: number | null }>(
        "SELECT MAX(version) AS max_version FROM prompt_partial_revisions WHERE path = ?",
        path,
      );
      version = (maxRow?.max_version ?? 0) + 1;
    }

    if (existing === undefined) {
      sql.run(
        "INSERT INTO prompt_partials (path, content, content_hash, version, updated_at, updated_by) " +
          "VALUES (?, ?, ?, ?, ?, ?)",
        path,
        input.content,
        contentHash,
        version,
        now,
        input.actor,
      );
    } else {
      sql.run(
        "UPDATE prompt_partials SET content = ?, content_hash = ?, version = ?, updated_at = ?, updated_by = ? WHERE path = ?",
        input.content,
        contentHash,
        version,
        now,
        input.actor,
        path,
      );
    }
    sql.run(
      "INSERT INTO prompt_partial_revisions (path, version, content, content_hash, created_at, created_by, deleted) " +
        "VALUES (?, ?, ?, ?, ?, ?, 0)",
      path,
      version,
      input.content,
      contentHash,
      now,
      input.actor,
    );
    // audit() only reads ctx.sql/ctx.now(), so the minimal deps shim is
    // a faithful HubContext for its purposes.
    audit(deps as HubContext, input.actor, auditAction, path, {
      version,
      ...auditExtra,
      baseVersion: input.baseVersion,
      bytes,
      contentHash,
      ...(input.note !== undefined && input.note !== null && input.note !== ""
        ? { note: input.note }
        : {}),
    });
    return { ok: true, path, version, contentHash };
  });
}

/**
 * Create or update a partial with optimistic concurrency. Validates the
 * path, the content byte limit, and the content's templates against the
 * static variables only (partials are global: no `inputs.*`, no
 * `routing.*`), then the count/total limits against the live library.
 * Writes the revision row and an audit row on success; content is never
 * logged or audited.
 */
export async function putPromptPartial(
  ctx: HubContext,
  input: PutPromptPartialInput,
): Promise<PutPromptPartialResult> {
  return putPromptPartialCore({ sql: ctx.sql, now: () => ctx.now() }, input, "partial.put", {});
}

/**
 * Restore a partial to an earlier revision: writes a NEW version whose
 * content equals the chosen revision's content, through the same code
 * path as `putPromptPartial` (same path/content/limit/template
 * validation, same optimistic `baseVersion` check, revision row), with a
 * distinct `prompt_partial.restore` audit action whose detail carries
 * {path, fromVersion, version} — never content. The restored version is
 * read live at the next dispatch, exactly like a normal put.
 *
 * A deletion revision cannot be restored (validation). When the partial
 * is currently deleted, `baseVersion` must be null (put's create
 * semantics) and the version sequence continues after the deletion row.
 * Unknown path/version → `not_found`. Overloads accept either the hub
 * context or a bare Sql with an injected `now`.
 */
export async function restorePromptPartial(
  ctx: HubContext,
  input: RestorePromptPartialInput,
): Promise<RestorePromptPartialResult>;
export async function restorePromptPartial(
  sql: Sql,
  input: RestorePromptPartialInput & { now: number },
): Promise<RestorePromptPartialResult>;
export async function restorePromptPartial(
  depsOrSql: HubContext | Sql,
  input: RestorePromptPartialInput,
): Promise<RestorePromptPartialResult> {
  const isCtx = (depsOrSql as HubContext).sql !== undefined;
  const sql = isCtx ? (depsOrSql as HubContext).sql : (depsOrSql as Sql);
  // An injected `now` wins for both revision timestamps and the audit row.
  const deps: PartialStoreDeps =
    input.now !== undefined
      ? { sql, now: () => input.now as number }
      : isCtx
        ? { sql, now: () => (depsOrSql as HubContext).now() }
        : (() => {
            throw new Error("restorePromptPartial(sql, …) requires an injected now");
          })();

  let path: string;
  try {
    path = validatePromptPartialPath(input.path);
  } catch (error) {
    return {
      ok: false,
      kind: "validation",
      errors: [
        {
          path: ["path"],
          message: error instanceof Error ? error.message : "invalid prompt partial path",
        },
      ],
    };
  }

  const revision = getPromptPartialRevision(sql, path, input.version);
  if (revision === undefined) {
    return { ok: false, kind: "not_found" };
  }
  if (revision.deleted) {
    return {
      ok: false,
      kind: "validation",
      errors: [
        {
          path: ["version"],
          message: `revision ${input.version} is a deletion and cannot be restored`,
        },
      ],
    };
  }
  if (revision.content === null) {
    return {
      ok: false,
      kind: "validation",
      errors: [
        {
          path: ["version"],
          message: `revision ${input.version} has no content to restore`,
        },
      ],
    };
  }

  const result = await putPromptPartialCore(
    deps,
    {
      path,
      content: revision.content,
      baseVersion: input.baseVersion,
      actor: input.actor,
      note: input.note ?? null,
    },
    "prompt_partial.restore",
    { path, fromVersion: input.version },
  );
  if (!result.ok) return result;
  return {
    ok: true,
    path: result.path,
    version: result.version,
    contentHash: result.contentHash,
    fromVersion: input.version,
  };
}

/**
 * Delete a partial. Refused (in_use) while any project's ACTIVE config
 * includes it. `baseVersion` (when given) must match the current version.
 * Writes a deleted=1 revision at the next version and an audit row.
 */
export function deletePromptPartial(
  ctx: HubContext,
  input: { path: string; actor: string; baseVersion?: number | null },
): DeletePromptPartialResult {
  let path: string;
  try {
    path = validatePromptPartialPath(input.path);
  } catch (error) {
    return {
      ok: false,
      kind: "validation",
      errors: [
        {
          path: ["path"],
          message: error instanceof Error ? error.message : "invalid prompt partial path",
        },
      ],
    };
  }
  const { sql } = ctx;
  return sql.transaction((): DeletePromptPartialResult => {
    const existing = getRow(sql, path);
    if (existing === undefined) return { ok: false, kind: "not_found" };
    if (
      input.baseVersion !== undefined &&
      input.baseVersion !== null &&
      input.baseVersion !== existing.version
    ) {
      return { ok: false, kind: "conflict", currentVersion: existing.version };
    }
    const usages = findPromptPartialUsages(sql, path);
    if (usages.length > 0) {
      return { ok: false, kind: "in_use", usages };
    }
    const now = ctx.now();
    const version = existing.version + 1;
    sql.run(
      "INSERT INTO prompt_partial_revisions (path, version, content, content_hash, created_at, created_by, deleted) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1)",
      path,
      version,
      existing.content,
      existing.content_hash,
      now,
      input.actor,
    );
    sql.run("DELETE FROM prompt_partials WHERE path = ?", path);
    audit(ctx, input.actor, "partial.delete", path, {
      version,
      deletedVersion: existing.version,
      contentHash: existing.content_hash,
    });
    return { ok: true, path, version };
  });
}
