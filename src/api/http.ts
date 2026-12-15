import { panelSecurityHeaders } from "../panel/security-headers";

// Shared HTTP plumbing for the public agent APIs (/api/device/* and
// /api/v1/*, handled inside HubDO.fetch — never under /panel). Every
// response carries the panel security header set (which includes
// `cache-control: no-store`); bodies are bounded streaming reads.
// Error bodies here are FLAT ({error: "code", ...}) per spec §2/§4 —
// deliberately unlike the panel envelope ({error:{code,message}}).

export function apiJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...panelSecurityHeaders(),
      ...extraHeaders,
    },
  });
}

export function apiErrorResponse(
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Response {
  return apiJsonResponse({ error, message, ...extra }, status, extraHeaders);
}

export type BoundedJsonRead =
  | { kind: "ok"; value: unknown }
  | { kind: "too_large" }
  | { kind: "invalid_json" }
  | { kind: "wrong_content_type" };

function hasJsonContentType(request: Request): boolean {
  const contentType = (request.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  return contentType === "application/json";
}

/**
 * Read + JSON-parse a POST body with a hard byte cap. Requires
 * `content-type: application/json`; an oversized body is reported
 * before any parsing (streaming accumulation that cancels early).
 */
export async function readBoundedJsonBody(
  request: Request,
  limitBytes: number,
): Promise<BoundedJsonRead> {
  if (!hasJsonContentType(request)) return { kind: "wrong_content_type" };
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limitBytes) return { kind: "too_large" };
  const body = request.body;
  if (body === null) return { kind: "invalid_json" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) {
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  }
  chunks.push(decoder.decode());
  const text = chunks.join("");
  if (text.trim() === "") return { kind: "invalid_json" };
  try {
    return { kind: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { kind: "invalid_json" };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
