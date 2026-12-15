import { base64urlDecode, base64urlEncode } from "../../security/crypto";
import { ApiError } from "./http";

// Cursor pagination (§3/§4): an opaque base64url token carrying the last
// row's sort key as JSON. Default page size 50, hard cap 100 (§2).
// The cursor is an encoding, not a credential — it is validated strictly
// on the way back in and any malformed value is a 400.

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export interface CursorPosition {
  /** Primary sort column value (epoch ms for every paginated panel list). */
  at: number;
  /** Tie-breaker: row id (string for runs/inbox, number for audit). */
  id: string | number;
}

export function encodeCursor(position: CursorPosition): string {
  return base64urlEncode(JSON.stringify(position));
}

export function decodeCursor(raw: string): CursorPosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64urlDecode(raw)));
  } catch {
    throw new ApiError(400, "invalid_cursor", "cursor is invalid");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_cursor", "cursor is invalid");
  }
  const record = parsed as Record<string, unknown>;
  const at = record["at"];
  const id = record["id"];
  const idOk =
    (typeof id === "string" && id.length > 0) ||
    (typeof id === "number" && Number.isInteger(id));
  if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || !idOk) {
    throw new ApiError(400, "invalid_cursor", "cursor is invalid");
  }
  // Strict shape: exactly the two sort-key fields, nothing else.
  if (Object.keys(record).length !== 2) {
    throw new ApiError(400, "invalid_cursor", "cursor is invalid");
  }
  return { at, id: id as string | number };
}

export interface PaginationParams {
  limit: number;
  cursor: CursorPosition | null;
}

/**
 * Parse `?limit=` (alias `?pageSize=`) and `?cursor=` from a query string.
 * Missing limit -> 50; limit above the cap is clamped to 100; a non-integer
 * or non-positive limit is a 400.
 */
export function parsePagination(url: URL): PaginationParams {
  const rawLimit = url.searchParams.get("limit") ?? url.searchParams.get("pageSize");
  let limit = DEFAULT_PAGE_SIZE;
  if (rawLimit !== null && rawLimit !== "") {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new ApiError(400, "validation_failed", "limit must be a positive integer");
    }
    limit = Math.min(parsed, MAX_PAGE_SIZE);
  }
  const rawCursor = url.searchParams.get("cursor");
  const cursor =
    rawCursor !== null && rawCursor !== "" ? decodeCursor(rawCursor) : null;
  return { limit, cursor };
}
