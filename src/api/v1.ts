import { z } from "zod";
import type { HubContext } from "../hub/context";
import { authenticateApiKey, parseScopes, type ApiKeyRow } from "../auth/apikeys";
import { checkRateLimit, clientIp } from "../auth/ratelimit";
import { compileConfig, GITHUB_SEMANTIC_EVENTS } from "../config/compile";
import {
  daemonSlugWarnings,
  getProject,
  githubPermissionWarnings,
  listProjects,
  listRevisions,
} from "../config/store";
import { CONFIG_SCHEMA_REFERENCE } from "../ai/config-generator";
import { requestDaemonProjects } from "../daemons/projects";
import { validateAgentsWithDaemons } from "../daemons/agent-validation";
import { BODY_LIMIT_CONFIG } from "../panel/api/http";
import {
  STARTER_YAML,
  attemptConfigSave,
  getActiveYaml,
  getDaemonById,
  knownActiveDaemonSlugs,
  listDaemonRows,
  projectUpdatedAt,
} from "../panel/api/queries";
import { apiErrorResponse, apiJsonResponse, readBoundedJsonBody } from "./http";

// Agent config API (spec §4): Bearer-only JSON API for AI agents holding
// a device-flow token. Cookies are ignored entirely — a session cookie
// alone is never authentication here. Authorization is by api_keys
// scope: config:read for reads/validate, config:write for saves; a
// debug:read-only key (account-page mint) is refused everywhere below.
// Handlers reuse the panel query/save paths (attemptConfigSave etc.) so
// saved configs take effect with exactly the panel semantics; the audit
// actor for token writes is `token:<prefix>`.

const RATE_LIMIT_PER_MIN = 120;

type RouteName =
  | "whoami"
  | "reference"
  | "projects"
  | "projectConfig"
  | "projectRevisions"
  | "devices"
  | "deviceProjects"
  | "validate"
  | "configs";

interface Route {
  name: RouteName;
  method: "GET" | "POST";
  /** Scope required ("config:read" | "config:write"); whoami: any config scope. */
  requiredScope: string;
  projectId?: string;
  slug?: string;
}

interface BearerPrincipal {
  row: ApiKeyRow;
  scopes: string[];
  prefix: string;
  actor: string;
}

function unauthorized(): Response {
  return apiErrorResponse(401, "unauthorized", "authentication required", {}, {
    "www-authenticate": "Bearer",
  });
}

async function authenticateBearer(
  ctx: HubContext,
  request: Request,
): Promise<BearerPrincipal | Response> {
  const header = (request.headers.get("authorization") ?? "").trim();
  const match = /^Bearer\s+(\S+)$/iu.exec(header);
  if (match === null) return unauthorized();
  const row = await authenticateApiKey(
    ctx.sql,
    ctx.secrets.pepper,
    match[1] as string,
    ctx.now(),
    clientIp(request),
  );
  if (row === undefined) return unauthorized();
  return {
    row,
    scopes: parseScopes(row.scopes),
    prefix: row.prefix,
    actor: `token:${row.prefix}`,
  };
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function matchRoute(pathname: string): Route | undefined {
  const segments = pathname.split("/").filter((part) => part !== "").map(decodeSegment);
  if (segments[0] !== "api" || segments[1] !== "v1") return undefined;
  const rest = segments.slice(2);
  const [a, b, c] = rest as [string?, string?, string?];
  if (rest.length === 1 && a === "whoami") {
    return { name: "whoami", method: "GET", requiredScope: "config:read" };
  }
  if (rest.length === 1 && a === "reference") {
    return { name: "reference", method: "GET", requiredScope: "config:read" };
  }
  if (rest.length === 1 && a === "projects") {
    return { name: "projects", method: "GET", requiredScope: "config:read" };
  }
  if (rest.length === 3 && a === "projects" && b !== undefined && c === "config") {
    return { name: "projectConfig", method: "GET", requiredScope: "config:read", projectId: b };
  }
  if (rest.length === 3 && a === "projects" && b !== undefined && c === "revisions") {
    return { name: "projectRevisions", method: "GET", requiredScope: "config:read", projectId: b };
  }
  if (rest.length === 1 && a === "devices") {
    return { name: "devices", method: "GET", requiredScope: "config:read" };
  }
  if (rest.length === 3 && a === "devices" && b !== undefined && c === "projects") {
    return { name: "deviceProjects", method: "GET", requiredScope: "config:read", slug: b };
  }
  if (rest.length === 2 && a === "config" && b === "validate") {
    return { name: "validate", method: "POST", requiredScope: "config:read" };
  }
  if (rest.length === 1 && a === "configs") {
    return { name: "configs", method: "POST", requiredScope: "config:write" };
  }
  return undefined;
}

const validateSchema = z.strictObject({
  yaml: z.string().max(BODY_LIMIT_CONFIG),
});

const saveSchema = z.strictObject({
  yaml: z.string().max(BODY_LIMIT_CONFIG),
  baseVersion: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
  projectId: z.string().min(1).max(200).optional(),
});

type BodyParse<T> = { ok: true; data: T } | { ok: false; response: Response };

async function readBody<T>(request: Request, schema: z.ZodType<T>): Promise<BodyParse<T>> {
  const read = await readBoundedJsonBody(request, BODY_LIMIT_CONFIG);
  if (read.kind === "wrong_content_type") {
    return { ok: false, response: apiErrorResponse(400, "invalid_content_type", "request body must be JSON") };
  }
  if (read.kind === "too_large") {
    return { ok: false, response: apiErrorResponse(413, "payload_too_large", "request body is too large") };
  }
  if (read.kind === "invalid_json") {
    return { ok: false, response: apiErrorResponse(400, "invalid_json", "request body must be valid JSON") };
  }
  const parsed = schema.safeParse(read.value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: [...issue.path] as (string | number)[],
      message: issue.message,
    }));
    return {
      ok: false,
      response: apiErrorResponse(400, "validation_failed", "request validation failed", { issues }),
    };
  }
  return { ok: true, data: parsed.data };
}

export async function handleV1Request(ctx: HubContext, request: Request): Promise<Response> {
  if (ctx.secrets.pepper === "") {
    return apiErrorResponse(503, "hub_secrets_unconfigured", "hub secrets are not configured");
  }
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return apiErrorResponse(404, "not_found", "api route not found");
  }

  const principal = await authenticateBearer(ctx, request);
  if (principal instanceof Response) return principal;

  const rate = checkRateLimit(
    ctx.sql,
    `apikey:${principal.row.id}`,
    RATE_LIMIT_PER_MIN,
    60_000,
    ctx.now(),
  );
  if (rate.limited) {
    return apiErrorResponse(429, "rate_limited", "request rate limit exceeded", {}, {
      "retry-after": String(Math.max(1, rate.retryAfterSeconds)),
    });
  }

  const route = matchRoute(pathname);
  if (route === undefined) {
    return apiErrorResponse(404, "not_found", "api route not found");
  }

  // Scope gate. whoami accepts any config scope; every route refuses a
  // debug:read-only key (it lacks both config scopes).
  const hasScope =
    route.name === "whoami"
      ? principal.scopes.includes("config:read") || principal.scopes.includes("config:write")
      : principal.scopes.includes(route.requiredScope);
  if (!hasScope) {
    return apiErrorResponse(403, "insufficient_scope", "this token lacks the required scope", {
      required: route.requiredScope,
    });
  }

  const method = request.method.toUpperCase();
  const effectiveMethod = method === "HEAD" && route.method === "GET" ? "GET" : method;
  if (effectiveMethod !== route.method) {
    return apiErrorResponse(405, "method_not_allowed", "method not allowed");
  }

  switch (route.name) {
    case "whoami":
      return apiJsonResponse({
        name: principal.row.name,
        scopes: principal.scopes,
        expiresAt: principal.row.expires_at,
      });
    case "reference":
      return apiJsonResponse({
        schemaReference: CONFIG_SCHEMA_REFERENCE,
        events: [...GITHUB_SEMANTIC_EVENTS],
        starterYaml: STARTER_YAML,
      });
    case "projects":
      return apiJsonResponse({
        projects: listProjects(ctx.sql).map((project) => ({
          id: project.id,
          repo: project.repo,
          activeVersion: project.activeVersion,
          updatedAt: projectUpdatedAt(ctx.sql, project),
        })),
      });
    case "projectConfig": {
      const project = getProject(ctx.sql, route.projectId as string);
      const active = project !== undefined ? getActiveYaml(ctx.sql, project) : undefined;
      if (project === undefined || active === undefined) {
        return apiErrorResponse(404, "not_found", "config not found");
      }
      return apiJsonResponse({
        projectId: project.id,
        repo: project.repo,
        version: active.version,
        yaml: active.yaml,
      });
    }
    case "projectRevisions": {
      const project = getProject(ctx.sql, route.projectId as string);
      if (project === undefined) {
        return apiErrorResponse(404, "not_found", "project not found");
      }
      return apiJsonResponse({
        revisions: listRevisions(ctx.sql, project.id).map((revision) => ({
          version: revision.version,
          author: revision.author,
          note: revision.note,
          createdAt: revision.createdAt,
        })),
      });
    }
    case "devices":
      return apiJsonResponse({
        devices: listDaemonRows(ctx.sql).map((daemon) => ({
          slug: daemon.slug,
          name: daemon.name,
          connected: ctx.sockets.connected(daemon.id) !== undefined || daemon.connected === 1,
          status: daemon.status,
          lastSeenAt: daemon.last_seen_at,
        })),
      });
    case "deviceProjects": {
      const slug = route.slug as string;
      // The route names a slug; fall back to a daemon id so both the
      // panel's id-based addressing and slug addressing resolve.
      const daemon =
        listDaemonRows(ctx.sql).find((row) => row.slug === slug) ?? getDaemonById(ctx.sql, slug);
      if (daemon === undefined) {
        return apiErrorResponse(404, "not_found", "device not found");
      }
      const projects = await requestDaemonProjects(ctx, daemon.id);
      return apiJsonResponse({ projects });
    }
    case "validate": {
      const body = await readBody(request, validateSchema);
      if (!body.ok) return body.response;
      const compiled = compileConfig(body.data.yaml);
      if (!compiled.ok) {
        return apiJsonResponse({ ok: false, errors: compiled.errors, warnings: compiled.warnings });
      }
      const daemonCheck = await validateAgentsWithDaemons(ctx, compiled.config);
      const warnings = [
        ...compiled.warnings,
        ...daemonSlugWarnings(compiled.config, knownActiveDaemonSlugs(ctx.sql)),
        ...githubPermissionWarnings(ctx.sql, compiled.config),
        ...daemonCheck.warnings,
      ];
      return apiJsonResponse({
        ok: daemonCheck.errors.length === 0,
        errors: daemonCheck.errors,
        warnings,
      });
    }
    case "configs": {
      const body = await readBody(request, saveSchema);
      if (!body.ok) return body.response;
      // Same daemon agent gate as the panel save (issue #1).
      const precheck = compileConfig(body.data.yaml);
      const daemonCheck = precheck.ok
        ? await validateAgentsWithDaemons(ctx, precheck.config)
        : { errors: [], warnings: [] };
      if (daemonCheck.errors.length > 0) {
        return apiJsonResponse(
          {
            error: "validation_failed",
            message: "config validation failed",
            errors: daemonCheck.errors,
            warnings: [...(precheck.ok ? precheck.warnings : []), ...daemonCheck.warnings],
          },
          422,
        );
      }
      const attempt = attemptConfigSave(ctx, principal.actor, {
        yaml: body.data.yaml,
        note: body.data.note ?? null,
        baseVersion: body.data.baseVersion,
        ...(body.data.projectId !== undefined ? { projectId: body.data.projectId } : {}),
      });
      if (attempt.kind === "saved") {
        return apiJsonResponse({
          projectId: attempt.projectId,
          version: attempt.version,
          warnings: [...attempt.warnings, ...daemonCheck.warnings],
        });
      }
      if (attempt.kind === "conflict") {
        return apiJsonResponse(
          {
            error: "conflict",
            message: "config version conflict: the active version has changed",
            currentVersion: attempt.currentVersion,
            currentYaml: attempt.currentYaml,
          },
          409,
        );
      }
      return apiJsonResponse(
        {
          error: "validation_failed",
          message: "config validation failed",
          errors: attempt.errors,
          warnings: attempt.warnings,
        },
        422,
      );
    }
  }
}
