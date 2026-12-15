import { z } from "zod";
import {
  deletePromptPartial,
  getPromptPartial,
  listPromptPartials,
  putPromptPartial,
} from "../../config/partials-store";
import { validatePromptPartialPath } from "../../config/partials";
import { ApiError, BODY_LIMIT_PARTIAL, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";
import type {
  DeletePartialResponse,
  PartialDetailResponse,
  PartialsResponse,
  PutPartialResponse,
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
  return jsonResponse(body);
}

export function handleGetPartial(ac: PanelApiContext, rawPath: string): Response {
  const path = normalizePathOrThrow(rawPath);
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
      throw new ApiError(409, "partial_in_use", "prompt partial is still included by an active config", {
        usages: result.usages,
      });
    }
    throw new ApiError(422, "validation_failed", "prompt partial validation failed", {
      errors: result.errors,
    });
  }
  const body: DeletePartialResponse = { ok: true, path: result.path, deleted: true };
  return jsonResponse(body);
}
