import { z } from "zod";
import { compileConfig, SCHEDULE_TICK_EVENT } from "../../config/compile";
import { validateAgentsWithDaemons } from "../../daemons/agent-validation";
import { getPartialContentMap, listPromptPartialPaths } from "../../config/partials-store";
import {
  activateRevision,
  daemonSlugWarnings,
  diffLines,
  getActiveConfig,
  getProject,
  getRevision,
  githubPermissionWarnings,
  listProjects,
  listRevisions,
} from "../../config/store";
import {
  ApiError,
  BODY_LIMIT_CONFIG,
  jsonResponse,
  notFound,
  parseWith,
  type PanelApiContext,
} from "./http";
import { negotiateRequestLocale } from "../../i18n/core/locales";
import {
  starterYamlForLocale,
  attemptConfigSave,
  getActiveYaml,
  knownActiveDaemonSlugs,
  listDaemonRows,
  projectUpdatedAt,
} from "./queries";
import { panelSecurityHeaders } from "../security-headers";
import { audit } from "../../hub/audit";
import { checkRateLimit } from "../../auth/ratelimit";
import { rateLimitedError } from "./auth";
import { MAX_CONFIG_DESCRIPTION_CHARS } from "../../ai/config-generator";
import type {
  ConfigActivateRequest,
  ConfigDetailResponse,
  ConfigDiffResponse,
  ConfigGenerateResponse,
  ConfigListResponse,
  ConfigSaveConflictResponse,
  ConfigSchedulesResponse,
  ConfigValidateResponse,
  ProjectScheduleItem,
  RevisionDetailResponse,
} from "./types";

// Configs (§3): project list/detail, starter YAML, one revision, diff,
// validate, save (with the 409 conflict shape), activate, and YAML export.
// Save/activate audit rows are written inside config/store.ts, exactly as
// the HTML handlers rely on — no second audit row here.

const YAML_MAX = BODY_LIMIT_CONFIG;

const validateSchema = z.strictObject({
  yaml: z.string().max(YAML_MAX),
});

const saveSchema = z.strictObject({
  yaml: z.string().max(YAML_MAX),
  baseVersion: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
  projectId: z.string().min(1).max(200).optional(),
});

const activateSchema = z.strictObject({
  version: z.number().int().min(0),
});

const generateSchema = z.strictObject({
  description: z.string().trim().min(1).max(MAX_CONFIG_DESCRIPTION_CHARS),
  currentYaml: z.string().max(YAML_MAX).optional(),
  projectId: z.string().min(1).max(200).optional(),
});

const CONFIG_GENERATE_RATE_LIMIT_PER_MIN = 5;

function parseVersionSegment(segment: string): number {
  const parsed = Number(segment);
  if (!Number.isInteger(parsed) || parsed < 0) throw notFound("config revision not found");
  return parsed;
}

function parseOptionalVersionParam(raw: string | null, message: string): number | null {
  if (raw === null || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "validation_failed", message);
  }
  return parsed;
}

export function handleListConfigs(ac: PanelApiContext): Response {
  const projects = listProjects(ac.ctx.sql).map((project) => ({
    id: project.id,
    repo: project.repo,
    activeVersion: project.activeVersion,
    createdAt: project.createdAt,
    updatedAt: projectUpdatedAt(ac.ctx.sql, project),
  }));
  const body: ConfigListResponse = { projects };
  return jsonResponse(body);
}

export function handleStarterConfig(ac: PanelApiContext): Response {
  const locale = negotiateRequestLocale(
    ac.request.headers.get("x-forge-locale"),
    ac.request.headers.get("accept-language"),
  );
  return jsonResponse({ yaml: starterYamlForLocale(locale) });
}

export function handleGetConfig(ac: PanelApiContext, projectId: string): Response {
  const project = getProject(ac.ctx.sql, projectId);
  if (project === undefined) throw notFound("config project not found");
  const active = getActiveYaml(ac.ctx.sql, project);
  const body: ConfigDetailResponse = {
    project: {
      id: project.id,
      repo: project.repo,
      activeVersion: project.activeVersion,
      createdAt: project.createdAt,
      updatedAt: projectUpdatedAt(ac.ctx.sql, project),
    },
    activeVersion: project.activeVersion,
    activeYaml: active?.yaml ?? null,
    revisions: listRevisions(ac.ctx.sql, project.id).map((revision) => ({
      version: revision.version,
      author: revision.author,
      note: revision.note,
      baseVersion: revision.baseVersion,
      createdAt: revision.createdAt,
    })),
  };
  return jsonResponse(body);
}

export function handleGetRevision(
  ac: PanelApiContext,
  projectId: string,
  versionRaw: string,
): Response {
  const version = parseVersionSegment(versionRaw);
  const project = getProject(ac.ctx.sql, projectId);
  if (project === undefined) throw notFound("config project not found");
  const revision = getRevision(ac.ctx.sql, project.id, version);
  if (revision === undefined) throw notFound("config revision not found");
  const body: RevisionDetailResponse = {
    projectId: project.id,
    version: revision.version,
    yaml: revision.yaml,
    author: revision.author,
    note: revision.note,
    baseVersion: revision.baseVersion,
    createdAt: revision.createdAt,
  };
  return jsonResponse(body);
}

export function handleConfigDiff(ac: PanelApiContext, projectId: string): Response {
  const fromVersion = parseOptionalVersionParam(
    ac.url.searchParams.get("from"),
    "from must be a version number",
  );
  if (fromVersion === null) {
    throw new ApiError(400, "validation_failed", "from query parameter is required", {
      issues: [{ path: ["from"], message: "is required" }],
    });
  }
  const toVersionParam = parseOptionalVersionParam(
    ac.url.searchParams.get("to"),
    "to must be a version number",
  );
  const project = getProject(ac.ctx.sql, projectId);
  if (project === undefined) throw notFound("config project not found");
  const fromRevision = getRevision(ac.ctx.sql, project.id, fromVersion);
  const toVersion = toVersionParam ?? project.activeVersion;
  const toRevision =
    toVersion !== null && toVersion !== undefined
      ? getRevision(ac.ctx.sql, project.id, toVersion)
      : undefined;
  if (fromRevision === undefined || toRevision === undefined) {
    throw notFound("config revision not found");
  }
  const body: ConfigDiffResponse = {
    projectId: project.id,
    fromVersion: fromRevision.version,
    toVersion: toRevision.version,
    lines: diffLines(fromRevision.yaml, toRevision.yaml),
  };
  return jsonResponse(body);
}

export async function handleValidateConfig(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const input = parseWith(validateSchema, rawBody);
  const compiled = compileConfig(input.yaml, {
    partials: getPartialContentMap(ac.ctx.sql),
    now: ac.ctx.now(),
  });
  if (!compiled.ok) {
    const body: ConfigValidateResponse = {
      ok: false,
      errors: compiled.errors,
      warnings: compiled.warnings,
    };
    return jsonResponse(body);
  }
  const daemonCheck = await validateAgentsWithDaemons(ac.ctx, compiled.config);
  const warnings = [
    ...compiled.warnings,
    ...daemonSlugWarnings(compiled.config, knownActiveDaemonSlugs(ac.ctx.sql)),
    ...githubPermissionWarnings(ac.ctx.sql, compiled.config),
    ...daemonCheck.warnings,
  ];
  const body: ConfigValidateResponse = {
    ok: daemonCheck.errors.length === 0,
    errors: daemonCheck.errors,
    warnings,
  };
  return jsonResponse(body);
}

export async function handleGenerateConfig(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const input = parseWith(generateSchema, rawBody);
  const rate = checkRateLimit(
    ac.ctx.sql,
    `config-ai:${ac.principal.kind === "session" ? ac.principal.accountId : "anonymous"}`,
    CONFIG_GENERATE_RATE_LIMIT_PER_MIN,
    60_000,
    ac.ctx.now(),
  );
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);

  let projectId: string | undefined;
  let repo: string | undefined;
  let currentYaml = input.currentYaml ?? "";
  if (input.projectId !== undefined) {
    const project = getProject(ac.ctx.sql, input.projectId);
    if (project === undefined) throw notFound("config project not found");
    projectId = project.id;
    repo = project.repo;
    if (input.currentYaml === undefined || input.currentYaml.trim() === "") {
      currentYaml = getActiveYaml(ac.ctx.sql, project)?.yaml ?? "";
    }
  }
  const daemons = listDaemonRows(ac.ctx.sql)
    .filter((daemon) => daemon.status === "active")
    .map((daemon) => ({
      slug: daemon.slug,
      name: daemon.name,
      hostname: daemon.hostname,
      platform: daemon.platform,
      status: daemon.status,
      connected: daemon.connected === 1,
    }));

  const result = await ac.services.generateConfig({
    description: input.description,
    currentYaml,
    ...(repo !== undefined ? { repo } : {}),
    daemons,
    partialPaths: listPromptPartialPaths(ac.ctx.sql),
  });
  const target = projectId ?? repo ?? "config";
  if (!result.ok) {
    audit(ac.ctx, ac.username, "config.ai_generate", target, {
      ok: false,
      error: result.error,
      attempts: result.attempts,
      issueCount: result.issues?.length ?? 0,
    });
    throw new ApiError(502, "config_generation_failed", result.error, {
      issues: result.issues ?? [],
      attempts: result.attempts,
    });
  }

  // Defense in depth: the generator already compiled the YAML, but the
  // handler never trusts a service result without the same validation the
  // save path uses.
  const compiled = compileConfig(result.yaml, {
    partials: getPartialContentMap(ac.ctx.sql),
    now: ac.ctx.now(),
  });
  if (!compiled.ok) {
    audit(ac.ctx, ac.username, "config.ai_generate", target, {
      ok: false,
      error: "AI generated invalid config",
      attempts: result.attempts,
      issueCount: compiled.errors.length,
    });
    throw new ApiError(502, "config_generation_failed", "AI generated invalid config", {
      issues: compiled.errors,
      attempts: result.attempts,
    });
  }
  const warnings = [
    ...compiled.warnings,
    ...daemonSlugWarnings(compiled.config, knownActiveDaemonSlugs(ac.ctx.sql)),
    ...githubPermissionWarnings(ac.ctx.sql, compiled.config),
  ];
  audit(ac.ctx, ac.username, "config.ai_generate", target, {
    ok: true,
    model: result.model,
    attempts: result.attempts,
    ...(projectId !== undefined ? { projectId } : {}),
  });
  const body: ConfigGenerateResponse = {
    ok: true,
    yaml: result.yaml,
    explanation: result.explanation,
    model: result.model,
    attempts: result.attempts,
    warnings,
    diff: diffLines(currentYaml, result.yaml),
  };
  return jsonResponse(body);
}

export async function handleSaveConfig(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const input = parseWith(saveSchema, rawBody);
  // Daemon agent validation runs before the save transaction: a model /
  // mode the target daemon does not offer blocks the save with field-level
  // errors; an offline or older daemon only adds warnings.
  const precheck = compileConfig(input.yaml, {
    partials: getPartialContentMap(ac.ctx.sql),
    now: ac.ctx.now(),
  });
  const daemonCheck = precheck.ok
    ? await validateAgentsWithDaemons(ac.ctx, precheck.config)
    : { errors: [], warnings: [] };
  if (daemonCheck.errors.length > 0) {
    throw new ApiError(400, "validation_failed", "config validation failed", {
      errors: daemonCheck.errors,
      warnings: [...(precheck.ok ? precheck.warnings : []), ...daemonCheck.warnings],
    });
  }
  const attempt = attemptConfigSave(ac.ctx, ac.username, {
    yaml: input.yaml,
    note: input.note ?? null,
    baseVersion: input.baseVersion,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
  if (attempt.kind === "saved") {
    return jsonResponse({
      ok: true,
      projectId: attempt.projectId,
      version: attempt.version,
      warnings: [...attempt.warnings, ...daemonCheck.warnings],
    });
  }
  if (attempt.kind === "conflict") {
    const conflict = {
      currentVersion: attempt.currentVersion,
      currentYaml: attempt.currentYaml,
      diff: diffLines(attempt.currentYaml, input.yaml),
    };
    const body: ConfigSaveConflictResponse = {
      error: {
        code: "conflict",
        message: "config version conflict: the active version has changed",
        details: { conflict },
      },
      conflict,
    };
    return jsonResponse(body, 409);
  }
  throw new ApiError(400, "validation_failed", "config validation failed", {
    errors: attempt.errors,
    warnings: attempt.warnings,
  });
}

export function handleActivateConfig(
  ac: PanelApiContext,
  projectId: string,
  rawBody: unknown,
): Response {
  const input = parseWith(activateSchema, rawBody) as ConfigActivateRequest;
  const project = getProject(ac.ctx.sql, projectId);
  if (project === undefined) throw notFound("config project not found");
  if (getRevision(ac.ctx.sql, project.id, input.version) === undefined) {
    throw notFound("config revision not found");
  }
  const result = activateRevision(ac.ctx, project.id, input.version, ac.username);
  if (!result.ok) {
    throw new ApiError(400, "validation_failed", "config activation failed", {
      errors: result.errors,
      warnings: [],
    });
  }
  return jsonResponse({
    ok: true,
    projectId: result.projectId,
    version: result.version,
    sourceVersion: result.sourceVersion,
  });
}

export function handleExportConfig(ac: PanelApiContext, projectId: string): Response {
  const project = getProject(ac.ctx.sql, projectId);
  if (project === undefined) throw notFound("config project not found");
  const versionParam = parseOptionalVersionParam(
    ac.url.searchParams.get("version"),
    "version must be a version number",
  );
  let revision: ReturnType<typeof getRevision>;
  if (versionParam !== null) {
    revision = getRevision(ac.ctx.sql, project.id, versionParam);
    if (revision === undefined) throw notFound("config revision not found");
  } else if (project.activeVersion !== null) {
    revision = getRevision(ac.ctx.sql, project.id, project.activeVersion);
  }
  if (revision === undefined) throw notFound("config revision not found");
  const filename = `${project.repo.replace(/\//g, "-").replace(/["\r\n]/g, "_")}-v${revision.version}.yml`;
  return new Response(revision.yaml, {
    status: 200,
    headers: {
      "content-type": "text/yaml; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      ...panelSecurityHeaders(),
    },
  });
}

interface ScheduleStateRow {
  trigger_name: string;
  next_at: number | null;
  last_checked_at: number | null;
  last_result: string | null;
  last_reason: string | null;
  last_warning: string | null;
  last_run_id: string | null;
}

/** Read-only schedule status for a project's config page (issue #8). */
export function handleGetSchedules(ac: PanelApiContext, projectId: string): Response {
  const project = getProject(ac.ctx.sql, projectId);
  if (project === undefined) throw notFound("config project not found");
  const active = getActiveConfig(ac.ctx.sql, project.id);
  const rows = ac.ctx.sql.all<ScheduleStateRow>(
    "SELECT trigger_name, next_at, last_checked_at, last_result, " +
      "last_reason, last_warning, last_run_id FROM trigger_schedules WHERE project_id = ?",
    project.id,
  );
  const byName = new Map(rows.map((row) => [row.trigger_name, row]));
  const schedules: ProjectScheduleItem[] = [];
  for (const trigger of active?.config.triggers ?? []) {
    if (trigger.on !== SCHEDULE_TICK_EVENT || trigger.schedule === undefined) continue;
    const state = byName.get(trigger.name);
    const nextAt = state?.next_at ?? null;
    schedules.push({
      triggerName: trigger.name,
      start: trigger.schedule.start,
      timezone: trigger.schedule.timezone,
      rule: trigger.schedule.rule,
      maxConcurrency: trigger.schedule.maxConcurrency,
      onlyIfChanged: [...trigger.schedule.onlyIfChanged],
      nextAt,
      exhausted: nextAt === null,
      lastCheckedAt: state?.last_checked_at ?? null,
      lastResult: state?.last_result ?? null,
      lastReason: state?.last_reason ?? null,
      lastWarning: state?.last_warning ?? null,
      lastRunId: state?.last_run_id ?? null,
    });
  }
  const body: ConfigSchedulesResponse = { schedules };
  return jsonResponse(body);
}
