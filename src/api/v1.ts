import { z } from "zod";
import type { HubContext } from "../hub/context";
import { authenticateApiKey, parseScopes, type ApiKeyRow } from "../auth/apikeys";
import { checkRateLimit, clientIp } from "../auth/ratelimit";
import { compileConfig, SUPPORTED_TRIGGER_EVENTS } from "../config/compile";
import {
  deletePromptPartial,
  getPartialContentMap,
  getPromptPartial,
  getPromptPartialRevision,
  listDeletedPromptPartials,
  listPromptPartialPaths,
  listPromptPartialRevisions,
  listPromptPartials,
  putPromptPartial,
  restorePromptPartial,
} from "../config/partials-store";
import { promptPartialByteLength } from "../config/partials";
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
import { BODY_LIMIT_CONFIG, BODY_LIMIT_PARTIAL } from "../panel/api/http";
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
  | "configs"
  | "partials"
  | "partial";

interface Route {
  name: RouteName;
  methods: readonly string[];
  /** Scope required ("config:read" | "config:write"); whoami: any config scope. */
  requiredScope: string;
  projectId?: string;
  slug?: string;
  partialPath?: string;
}

interface BearerPrincipal {
  row: ApiKeyRow;
  scopes: string[];
  prefix: string;
  actor: string;
}

function unauthorized(): Response {
  return apiErrorResponse(
    401,
    "unauthorized",
    "authentication required",
    {},
    {
      "www-authenticate": "Bearer",
    },
  );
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
  const segments = pathname
    .split("/")
    .filter((part) => part !== "")
    .map(decodeSegment);
  if (segments[0] !== "api" || segments[1] !== "v1") return undefined;
  const rest = segments.slice(2);
  const [a, b, c] = rest as [string?, string?, string?];
  if (rest.length === 1 && a === "whoami") {
    return { name: "whoami", methods: ["GET"], requiredScope: "config:read" };
  }
  if (rest.length === 1 && a === "reference") {
    return { name: "reference", methods: ["GET"], requiredScope: "config:read" };
  }
  if (rest.length === 1 && a === "projects") {
    return { name: "projects", methods: ["GET"], requiredScope: "config:read" };
  }
  if (rest.length === 3 && a === "projects" && b !== undefined && c === "config") {
    return { name: "projectConfig", methods: ["GET"], requiredScope: "config:read", projectId: b };
  }
  if (rest.length === 3 && a === "projects" && b !== undefined && c === "revisions") {
    return {
      name: "projectRevisions",
      methods: ["GET"],
      requiredScope: "config:read",
      projectId: b,
    };
  }
  if (rest.length === 1 && a === "devices") {
    return { name: "devices", methods: ["GET"], requiredScope: "config:read" };
  }
  if (rest.length === 3 && a === "devices" && b !== undefined && c === "projects") {
    return { name: "deviceProjects", methods: ["GET"], requiredScope: "config:read", slug: b };
  }
  if (rest.length === 2 && a === "config" && b === "validate") {
    return { name: "validate", methods: ["POST"], requiredScope: "config:read" };
  }
  if (rest.length === 1 && a === "configs") {
    return { name: "configs", methods: ["POST"], requiredScope: "config:write" };
  }
  if (rest.length === 1 && a === "partials") {
    return { name: "partials", methods: ["GET"], requiredScope: "config:read" };
  }
  if (rest.length >= 2 && a === "partials") {
    // The partial path may contain "/": everything after /partials/ is
    // the (already segment-decoded) relative path. Revision operations
    // are QUERY parameters on this route (?revisions / ?version=N /
    // ?restore), never path segments — so a partial literally named
    // "partials/foo/revisions" stays unambiguous: it is fetched with
    // no query, and its revisions with ?revisions on its full path.
    return {
      name: "partial",
      methods: ["GET", "PUT", "DELETE", "POST"],
      requiredScope: "config:read",
      partialPath: rest.slice(1).join("/"),
    };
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

const putPartialSchema = z.strictObject({
  content: z.string().max(BODY_LIMIT_PARTIAL),
  baseVersion: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
});

const restorePartialSchema = z.strictObject({
  version: z.number().int().min(1),
  baseVersion: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
});

/** `?includeDeleted=1` (or `true`) on the partials list. */
function includeDeletedRequested(url: URL): boolean {
  const raw = url.searchParams.get("includeDeleted");
  return raw === "1" || raw?.toLowerCase() === "true";
}

/** Parse a `?version=N` revision selector; null when malformed. */
function parseVersionParam(raw: string): number | null {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

type BodyParse<T> = { ok: true; data: T } | { ok: false; response: Response };

async function readBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  limitBytes: number = BODY_LIMIT_CONFIG,
): Promise<BodyParse<T>> {
  const read = await readBoundedJsonBody(request, limitBytes);
  if (read.kind === "wrong_content_type") {
    return {
      ok: false,
      response: apiErrorResponse(400, "invalid_content_type", "request body must be JSON"),
    };
  }
  if (read.kind === "too_large") {
    return {
      ok: false,
      response: apiErrorResponse(413, "payload_too_large", "request body is too large"),
    };
  }
  if (read.kind === "invalid_json") {
    return {
      ok: false,
      response: apiErrorResponse(400, "invalid_json", "request body must be valid JSON"),
    };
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
    return apiErrorResponse(
      429,
      "rate_limited",
      "request rate limit exceeded",
      {},
      {
        "retry-after": String(Math.max(1, rate.retryAfterSeconds)),
      },
    );
  }

  const route = matchRoute(pathname);
  if (route === undefined) {
    return apiErrorResponse(404, "not_found", "api route not found");
  }

  // Scope gate. whoami accepts any config scope; every route refuses a
  // debug:read-only key (it lacks both config scopes). The partial item
  // route is read for GET and write for PUT/DELETE/POST (?restore).
  const requestMethod = request.method.toUpperCase();
  const requiredScope =
    route.name === "partial"
      ? requestMethod === "GET" || requestMethod === "HEAD"
        ? "config:read"
        : "config:write"
      : route.requiredScope;
  const hasScope =
    route.name === "whoami"
      ? principal.scopes.includes("config:read") || principal.scopes.includes("config:write")
      : principal.scopes.includes(requiredScope);
  if (!hasScope) {
    return apiErrorResponse(403, "insufficient_scope", "this token lacks the required scope", {
      required: requiredScope,
    });
  }

  const method = requestMethod;
  const effectiveMethod = method === "HEAD" && route.methods.includes("GET") ? "GET" : method;
  if (!route.methods.includes(effectiveMethod)) {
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
        events: [...SUPPORTED_TRIGGER_EVENTS],
        starterYaml: STARTER_YAML,
        partials: listPromptPartialPaths(ctx.sql),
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
    case "partials": {
      const body: {
        partials: Array<{
          path: string;
          version: number;
          contentHash: string;
          updatedAt: number;
          bytes: number;
        }>;
        deleted?: Array<{
          path: string;
          version: number;
          contentHash: string | null;
          updatedAt: number | null;
          updatedBy: string | null;
          bytes: number;
          deleted: true;
        }>;
      } = {
        partials: listPromptPartials(ctx.sql).map((partial) => ({
          path: partial.path,
          version: partial.version,
          contentHash: partial.contentHash,
          updatedAt: partial.updatedAt,
          bytes: partial.bytes,
        })),
      };
      if (includeDeletedRequested(new URL(request.url))) {
        body.deleted = listDeletedPromptPartials(ctx.sql).map((partial) => ({
          path: partial.path,
          version: partial.version,
          contentHash: partial.contentHash,
          updatedAt: partial.updatedAt,
          updatedBy: partial.updatedBy,
          bytes: partial.bytes,
          deleted: true as const,
        }));
      }
      return apiJsonResponse(body);
    }
    case "partial": {
      const rawPath = route.partialPath as string;
      if (effectiveMethod === "GET") {
        // Revision views are query selectors on the full path (see
        // matchRoute): ?revisions lists history newest-first,
        // ?version=N fetches one revision; both together is a 400.
        const url = new URL(request.url);
        const hasRevisions = url.searchParams.has("revisions");
        const rawVersion = url.searchParams.get("version");
        if (hasRevisions && rawVersion !== null) {
          return apiErrorResponse(
            400,
            "validation_failed",
            "revisions and version are mutually exclusive",
            {
              errors: [{ path: ["version"], message: "use either revisions or version, not both" }],
            },
          );
        }
        if (hasRevisions) {
          let revisions: ReturnType<typeof listPromptPartialRevisions>;
          try {
            revisions = listPromptPartialRevisions(ctx.sql, rawPath);
          } catch (error) {
            return apiErrorResponse(422, "validation_failed", "invalid prompt partial path", {
              errors: [
                {
                  path: ["path"],
                  message: error instanceof Error ? error.message : "invalid prompt partial path",
                },
              ],
            });
          }
          if (revisions.length === 0) {
            return apiErrorResponse(404, "not_found", "prompt partial not found");
          }
          return apiJsonResponse({
            revisions: [...revisions].reverse().map((revision) => ({
              version: revision.version,
              contentHash: revision.contentHash,
              createdAt: revision.createdAt,
              createdBy: revision.createdBy,
              deleted: revision.deleted,
              bytes: revision.content === null ? 0 : promptPartialByteLength(revision.content),
            })),
          });
        }
        if (rawVersion !== null) {
          const version = parseVersionParam(rawVersion);
          if (version === null) {
            return apiErrorResponse(400, "validation_failed", "version must be a version number", {
              errors: [{ path: ["version"], message: "must be a version number" }],
            });
          }
          let revision: ReturnType<typeof getPromptPartialRevision>;
          try {
            revision = getPromptPartialRevision(ctx.sql, rawPath, version);
          } catch (error) {
            return apiErrorResponse(422, "validation_failed", "invalid prompt partial path", {
              errors: [
                {
                  path: ["path"],
                  message: error instanceof Error ? error.message : "invalid prompt partial path",
                },
              ],
            });
          }
          if (revision === undefined) {
            return apiErrorResponse(404, "not_found", "prompt partial revision not found");
          }
          return apiJsonResponse({
            path: revision.path,
            version: revision.version,
            content: revision.content,
            contentHash: revision.contentHash,
            createdAt: revision.createdAt,
            createdBy: revision.createdBy,
            deleted: revision.deleted,
          });
        }
        let partial: ReturnType<typeof getPromptPartial>;
        try {
          partial = getPromptPartial(ctx.sql, rawPath);
        } catch (error) {
          return apiErrorResponse(422, "validation_failed", "invalid prompt partial path", {
            errors: [
              {
                path: ["path"],
                message: error instanceof Error ? error.message : "invalid prompt partial path",
              },
            ],
          });
        }
        if (partial === undefined) {
          return apiErrorResponse(404, "not_found", "prompt partial not found");
        }
        return apiJsonResponse({
          path: partial.path,
          version: partial.version,
          content: partial.content,
          contentHash: partial.contentHash,
          updatedAt: partial.updatedAt,
        });
      }
      if (effectiveMethod === "POST") {
        // POST is the restore verb, and only with ?restore: a bare POST
        // to a partial path is not a route.
        if (!new URL(request.url).searchParams.has("restore")) {
          return apiErrorResponse(405, "method_not_allowed", "method not allowed");
        }
        const body = await readBody(request, restorePartialSchema);
        if (!body.ok) return body.response;
        const result = await restorePromptPartial(ctx, {
          path: rawPath,
          version: body.data.version,
          baseVersion: body.data.baseVersion,
          actor: principal.actor,
          note: body.data.note ?? null,
        });
        if (!result.ok) {
          if (result.kind === "not_found") {
            return apiErrorResponse(404, "not_found", "prompt partial revision not found");
          }
          if (result.kind === "conflict") {
            return apiErrorResponse(409, "conflict", "prompt partial version conflict", {
              currentVersion: result.currentVersion,
            });
          }
          return apiErrorResponse(422, "validation_failed", "prompt partial validation failed", {
            errors: result.errors,
          });
        }
        return apiJsonResponse({ path: result.path, version: result.version });
      }
      if (effectiveMethod === "PUT") {
        const body = await readBody(request, putPartialSchema, BODY_LIMIT_PARTIAL);
        if (!body.ok) return body.response;
        const result = await putPromptPartial(ctx, {
          path: rawPath,
          content: body.data.content,
          baseVersion: body.data.baseVersion,
          actor: principal.actor,
          note: body.data.note ?? null,
        });
        if (!result.ok) {
          if (result.kind === "conflict") {
            return apiErrorResponse(409, "conflict", "prompt partial version conflict", {
              currentVersion: result.currentVersion,
            });
          }
          return apiErrorResponse(422, "validation_failed", "prompt partial validation failed", {
            errors: result.errors,
          });
        }
        return apiJsonResponse({ path: result.path, version: result.version });
      }
      // DELETE
      const rawBaseVersion = new URL(request.url).searchParams.get("baseVersion");
      let baseVersion: number | null = null;
      if (rawBaseVersion !== null && rawBaseVersion !== "") {
        const parsed = Number(rawBaseVersion);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return apiErrorResponse(
            400,
            "validation_failed",
            "baseVersion must be a version number",
            {
              errors: [{ path: ["baseVersion"], message: "must be a version number" }],
            },
          );
        }
        baseVersion = parsed;
      }
      const deleted = deletePromptPartial(ctx, {
        path: rawPath,
        actor: principal.actor,
        baseVersion,
      });
      if (!deleted.ok) {
        if (deleted.kind === "not_found") {
          return apiErrorResponse(404, "not_found", "prompt partial not found");
        }
        if (deleted.kind === "conflict") {
          return apiErrorResponse(409, "conflict", "prompt partial version conflict", {
            currentVersion: deleted.currentVersion,
          });
        }
        if (deleted.kind === "in_use") {
          return apiErrorResponse(
            409,
            "partial_in_use",
            "prompt partial is still included by an active config",
            { usages: deleted.usages },
          );
        }
        return apiErrorResponse(422, "validation_failed", "prompt partial validation failed", {
          errors: deleted.errors,
        });
      }
      return apiJsonResponse({ path: deleted.path, deleted: true });
    }
    case "validate": {
      const body = await readBody(request, validateSchema);
      if (!body.ok) return body.response;
      const compiled = compileConfig(body.data.yaml, {
        partials: getPartialContentMap(ctx.sql),
        now: ctx.now(),
      });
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
      const precheck = compileConfig(body.data.yaml, {
        partials: getPartialContentMap(ctx.sql),
        now: ctx.now(),
      });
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
