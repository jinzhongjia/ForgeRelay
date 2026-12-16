import type { z } from "zod";
import type { HubContext } from "../../hub/context";
import { checkCsrf } from "../auth";
import { panelSecurityHeaders } from "../security-headers";
import type { PanelEnv, PanelSecretFlags, PanelServices } from "../services";
import type { ApiErrorBody } from "./types";

// HTTP plumbing for the panel JSON API (§2): the error envelope, JSON
// responses with the §2 security headers + `cache-control: no-store`,
// bounded body reads, the mutation CSRF gate, and zod validation helpers.
// Handlers throw ApiError; the router turns anything else into a generic
// 500 — error text never carries stack traces, SQL, or exception details.

/**
 * Who authenticated this request (docs/auth-plan.md §5). `anonymous` is
 * only ever paired with the public auth endpoints (setup/login/mfa/me/
 * reset); every other handler requires `session`. `apikey` principals are
 * minted by the router ONLY for GET /panel/api/debug/* and are rejected
 * with 401 everywhere else.
 */
export type PanelPrincipal =
  | { kind: "session"; accountId: string; username: string; sessionIdHash: string }
  | {
      kind: "apikey";
      accountId: string;
      username: string;
      apiKeyId: string;
      prefix: string;
      scopes: string[];
    }
  | { kind: "anonymous" };

export interface PanelApiContext {
  ctx: HubContext;
  services: PanelServices;
  env: PanelEnv;
  principal: PanelPrincipal;
  /**
   * Audit actor for every write: the session username (`jinzhongjia`), or
   * `apikey:<prefix>` for API-key debug calls, or "" on public auth paths.
   */
  username: string;
  /** SETUP_TOKEN secret value (never log/audit/return); "" when unset. */
  setupToken: string;
  /** PBKDF2 iteration override (tests only; production uses the cap). */
  passwordIterations?: number;
  secretFlags: PanelSecretFlags;
  url: URL;
  request: Request;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly headers: Record<string, string> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export function errorBody(code: string, message: string, details?: unknown): ApiErrorBody {
  return details === undefined
    ? { error: { code, message } }
    : { error: { code, message, details } };
}

export function jsonResponse(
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

export function errorResponse(error: ApiError): Response {
  return jsonResponse(
    errorBody(error.code, error.message, error.details),
    error.status,
    error.headers ?? {},
  );
}

export interface AuthJsonOptions {
  status?: number;
  /** Complete Set-Cookie header values (session/mfa set + clears). */
  cookies?: string[];
  extraHeaders?: Record<string, string>;
}

/**
 * JSON response for the auth endpoints, which may need several Set-Cookie
 * headers at once (e.g. set session + clear MFA challenge). Headers are
 * appended one by one so multiple cookies survive.
 */
export function authJsonResponse(body: unknown, options: AuthJsonOptions = {}): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    ...panelSecurityHeaders(),
    ...(options.extraHeaders ?? {}),
  });
  for (const cookie of options.cookies ?? []) headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(body), { status: options.status ?? 200, headers });
}

/** Set-Cookie values of a response (used by tests to capture cookies). */
export function setCookieValues(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const combined = response.headers.get("set-cookie");
  return combined === null ? [] : [combined];
}

/** Extract the cookie value for `name` from a response's Set-Cookie headers. */
export function responseCookieValue(response: Response, name: string): string | null {
  for (const cookie of setCookieValues(response)) {
    const first = cookie.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      const value = first.slice(eq + 1).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}

/** 404 for unknown API paths and unknown resources (never leaks internals). */
export function notFound(message = "resource not found"): ApiError {
  return new ApiError(404, "not_found", message);
}

/** Path params arrive URL-decoded; numeric ids must be plain integers. */
export function parsePathInt(segment: string, message: string): number {
  const parsed = Number(segment);
  if (!Number.isInteger(parsed)) {
    throw new ApiError(400, "validation_failed", message);
  }
  return parsed;
}

/**
 * The §2 mutation gate, applied before any body is read: JSON content
 * type only (form/text bodies are rejected outright), the
 * `x-forge-csrf: 1` header, and the existing Origin check. Any miss is a
 * 403 with no side effects.
 */
export function assertMutationCsrf(request: Request, publicUrl: string): void {
  const contentType = (request.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    throw new ApiError(403, "csrf_failed", "mutations require a JSON request body");
  }
  if (request.headers.get("x-forge-csrf") !== "1") {
    throw new ApiError(403, "csrf_failed", "missing CSRF header");
  }
  if (!checkCsrf(request, publicUrl)) {
    throw new ApiError(403, "csrf_failed", "request origin check failed");
  }
}

/**
 * Read the request body as text with a hard byte cap (§2): streaming
 * accumulation that stops as soon as the limit is exceeded, so an
 * oversized body is a 413 before any parsing happens.
 */
export async function readBoundedBodyText(request: Request, limitBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limitBytes) {
    throw new ApiError(413, "payload_too_large", "request body is too large");
  }
  const body = request.body;
  if (body === null) return "";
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
        throw new ApiError(413, "payload_too_large", "request body is too large");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

/** Parse a bounded JSON body; an empty body reads as `{}` for empty schemas. */
export async function readJsonBody(request: Request, limitBytes: number): Promise<unknown> {
  const text = await readBoundedBodyText(request, limitBytes);
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "invalid_json", "request body must be valid JSON");
  }
}

/**
 * Validate `value` against a strict zod schema. Failures are a 400 whose
 * details carry only field paths and fixed zod messages — never the raw
 * input, stack text, or anything internal.
 */
export function parseWith<T>(
  schema: z.ZodType<T>,
  value: unknown,
  message = "request validation failed",
): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({
    path: [...issue.path] as (string | number)[],
    message: issue.message,
  }));
  throw new ApiError(400, "validation_failed", message, { issues });
}

/** Guard a route's method; HEAD rides along with GET as in the HTML panel. */
export function assertMethod(request: Request, allowed: string): void {
  const method = request.method.toUpperCase();
  const effective = method === "HEAD" && allowed === "GET" ? "GET" : method;
  if (effective !== allowed) {
    throw new ApiError(405, "method_not_allowed", "method not allowed");
  }
}

/** §2 body caps, chosen by route before the body is read. */
export const BODY_LIMIT_DEFAULT = 64 * 1024;
export const BODY_LIMIT_CONFIG = 256 * 1024;
export const BODY_LIMIT_SIMULATE = 1024 * 1024;
/** Partial PUT bodies carry up to 1MB of content (plus JSON escaping). */
export const BODY_LIMIT_PARTIAL = 8 * 1024 * 1024;

export function bodyLimitFor(pathname: string): number {
  if (pathname === "/panel/api/simulate") return BODY_LIMIT_SIMULATE;
  if (pathname.startsWith("/panel/api/configs")) return BODY_LIMIT_CONFIG;
  if (pathname.startsWith("/panel/api/partials")) return BODY_LIMIT_PARTIAL;
  return BODY_LIMIT_DEFAULT;
}
