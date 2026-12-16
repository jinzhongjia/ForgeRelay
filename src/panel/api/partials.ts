import { z } from "zod";
import {
  deletePromptPartial,
  getPromptPartial,
  getPromptPartialRevision,
  listDeletedPromptPartials,
  listPromptPartialRevisions,
  listPromptPartials,
  putPromptPartial,
  restorePromptPartial,
} from "../../config/partials-store";
import { promptPartialByteLength, validatePromptPartialPath } from "../../config/partials";
import {
  ApiError,
  BODY_LIMIT_PARTIAL,
  jsonResponse,
  notFound,
  parseWith,
  type PanelApiContext,
} from "./http";
import type {
  DeletePartialResponse,
  PartialDetailResponse,
  PartialRevisionResponse,
  PartialRevisionsResponse,
  PartialsResponse,
  PutPartialResponse,
  RestorePartialResponse,
} from "./types";

// Prompt partials for the session-authenticated panel: same store the
// Bearer API uses, with the panel CSRF gate applied by the router before
// any body is read. Writes audit with the session username (the store
// writes the audit row; content is never audited or logged).

const putSchema = z.strictObject({
  content: z.string().max(BODY_LIMIT_PARTIAL),
  baseVersion: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
});

const deleteSchema = z.strictObject({
  baseVersion: z.number().int().min(0).nullable().optional(),
});

const restoreSchema = z.strictObject({
  version: z.number().int().min(1),
  baseVersion: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
});

/** `?includeDeleted=1` (or `true`) on the partials list. */
function includeDeletedRequested(ac: PanelApiContext): boolean {
  const raw = ac.url.searchParams.get("includeDeleted");
  return raw === "1" || raw?.toLowerCase() === "true";
}

/** Parse a `?version=N` revision selector; 400 when malformed. */
function parseVersionParam(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new ApiError(400, "validation_failed", "version must be a version number", {
      errors: [{ path: ["version"], message: "must be a version number" }],
    });
  }
  return parsed;
}

function normalizePathOrThrow(raw: string): string {
  try {
    return validatePromptPartialPath(raw);
  } catch (error) {
    throw new ApiError(422, "validation_failed", "invalid prompt partial path", {
      errors: [
        {
          path: ["path"],
          message: error instanceof Error ? error.message : "invalid prompt partial path",
        },
      ],
    });
  }
}

function parseBaseVersionParam(raw: string | null): number | null {
  if (raw === null || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "validation_failed", "baseVersion must be a version number", {
      errors: [{ path: ["baseVersion"], message: "must be a version number" }],
    });
  }
  return parsed;
}

export function handleListPartials(ac: PanelApiContext): Response {
  const body: PartialsResponse = { partials: listPromptPartials(ac.ctx.sql) };
  if (includeDeletedRequested(ac)) {
    body.deleted = listDeletedPromptPartials(ac.ctx.sql);
  }
  return jsonResponse(body);
}

export function handleGetPartial(ac: PanelApiContext, rawPath: string): Response {
  const path = normalizePathOrThrow(rawPath);
  // Revision views are query selectors on the full (single-segment,
  // %2F-encoded) path — same scheme as /api/v1: ?revisions lists history
  // newest-first, ?version=N fetches one revision; both together is 400.
  // A partial literally named ".../revisions" stays unambiguous.
  const hasRevisions = ac.url.searchParams.has("revisions");
  const rawVersion = ac.url.searchParams.get("version");
  if (hasRevisions && rawVersion !== null) {
    throw new ApiError(400, "validation_failed", "revisions and version are mutually exclusive", {
      errors: [{ path: ["version"], message: "use either revisions or version, not both" }],
    });
  }
  if (hasRevisions) {
    const revisions = listPromptPartialRevisions(ac.ctx.sql, path);
    if (revisions.length === 0) throw notFound("prompt partial not found");
    const body: PartialRevisionsResponse = {
      revisions: [...revisions].reverse().map((revision) => ({
        version: revision.version,
        contentHash: revision.contentHash,
        createdAt: revision.createdAt,
        createdBy: revision.createdBy,
        deleted: revision.deleted,
        bytes: revision.content === null ? 0 : promptPartialByteLength(revision.content),
      })),
    };
    return jsonResponse(body);
  }
  if (rawVersion !== null) {
    const version = parseVersionParam(rawVersion);
    const revision = getPromptPartialRevision(ac.ctx.sql, path, version);
    if (revision === undefined) throw notFound("prompt partial revision not found");
    const body: PartialRevisionResponse = {
      path: revision.path,
      version: revision.version,
      content: revision.content,
      contentHash: revision.contentHash,
      createdAt: revision.createdAt,
      createdBy: revision.createdBy,
      deleted: revision.deleted,
    };
    return jsonResponse(body);
  }
  let partial: ReturnType<typeof getPromptPartial>;
  try {
    partial = getPromptPartial(ac.ctx.sql, path);
  } catch {
    throw notFound("prompt partial not found");
  }
  if (partial === undefined) throw notFound("prompt partial not found");
  const body: PartialDetailResponse = {
    path: partial.path,
    version: partial.version,
    content: partial.content,
    contentHash: partial.contentHash,
    updatedAt: partial.updatedAt,
    updatedBy: partial.updatedBy,
  };
  return jsonResponse(body);
}

export async function handlePutPartial(
  ac: PanelApiContext,
  rawPath: string,
  rawBody: unknown,
): Promise<Response> {
  const path = normalizePathOrThrow(rawPath);
  const input = parseWith(putSchema, rawBody);
  const result = await putPromptPartial(ac.ctx, {
    path,
    content: input.content,
    baseVersion: input.baseVersion,
    actor: ac.username,
    note: input.note ?? null,
  });
  if (!result.ok) {
    if (result.kind === "conflict") {
      throw new ApiError(409, "conflict", "prompt partial version conflict", {
        currentVersion: result.currentVersion,
      });
    }
    throw new ApiError(422, "validation_failed", "prompt partial validation failed", {
      errors: result.errors,
    });
  }
  const body: PutPartialResponse = {
    path: result.path,
    version: result.version,
    contentHash: result.contentHash,
  };
  return jsonResponse(body);
}

export async function handleRestorePartial(
  ac: PanelApiContext,
  rawPath: string,
  rawBody: unknown,
): Promise<Response> {
  // POST is the restore verb, and only with ?restore (the router's CSRF
  // gate has already run before the body was read).
  if (!ac.url.searchParams.has("restore")) {
    throw new ApiError(405, "method_not_allowed", "method not allowed");
  }
  const path = normalizePathOrThrow(rawPath);
  const input = parseWith(restoreSchema, rawBody);
  const result = await restorePromptPartial(ac.ctx, {
    path,
    version: input.version,
    baseVersion: input.baseVersion,
    actor: ac.username,
    note: input.note ?? null,
  });
  if (!result.ok) {
    if (result.kind === "not_found") throw notFound("prompt partial revision not found");
    if (result.kind === "conflict") {
      throw new ApiError(409, "conflict", "prompt partial version conflict", {
        currentVersion: result.currentVersion,
      });
    }
    throw new ApiError(422, "validation_failed", "prompt partial validation failed", {
      errors: result.errors,
    });
  }
  const body: RestorePartialResponse = { path: result.path, version: result.version };
  return jsonResponse(body);
}

export function handleDeletePartial(
  ac: PanelApiContext,
  rawPath: string,
  rawBody: unknown,
): Response {
  const path = normalizePathOrThrow(rawPath);
  const fromQuery = parseBaseVersionParam(ac.url.searchParams.get("baseVersion"));
  let baseVersion: number | null = fromQuery;
  if (baseVersion === null && rawBody !== null && typeof rawBody === "object") {
    const parsed = deleteSchema.safeParse(rawBody);
    if (parsed.success && parsed.data.baseVersion !== undefined) {
      baseVersion = parsed.data.baseVersion;
    }
  }
  const result = deletePromptPartial(ac.ctx, {
    path,
    actor: ac.username,
    baseVersion,
  });
  if (!result.ok) {
    if (result.kind === "not_found") throw notFound("prompt partial not found");
    if (result.kind === "conflict") {
      throw new ApiError(409, "conflict", "prompt partial version conflict", {
        currentVersion: result.currentVersion,
      });
    }
    if (result.kind === "in_use") {
      throw new ApiError(
        409,
        "partial_in_use",
        "prompt partial is still included by an active config",
        {
          usages: result.usages,
        },
      );
    }
    throw new ApiError(422, "validation_failed", "prompt partial validation failed", {
      errors: result.errors,
    });
  }
  const body: DeletePartialResponse = { ok: true, path: result.path, deleted: true };
  return jsonResponse(body);
}
