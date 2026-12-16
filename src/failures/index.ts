// Unified failure taxonomy (issue #22). This is the small, Workers-safe port
// of upstream src/failures: no node:* imports, no pino, no AsyncLocalStorage.
// The module is pure except for the caller-supplied logger in reportFailure;
// time and randomness are parameters at the boundary.

import { redactSecrets } from "../security/redact";
import { classifyHttpStatus } from "./http";

export {
  classifyHttpStatus,
  mergeRetryTiming,
  parseRateLimitRemainingHeader,
  parseRateLimitResetHeader,
  parseRetryAfterHeader,
} from "./http";
export type { RetryTiming } from "./http";
export { failureReference, withReference } from "./reference";

export const FAILURE_KINDS = [
  "rateLimited",
  "network",
  "timeout",
  "upstreamUnavailable",
  "authentication",
  "forbidden",
  "notFound",
  "conflict",
  "validation",
  "internal",
] as const;

export type FailureKind = (typeof FAILURE_KINDS)[number];

const FAILURE_KIND_SET: ReadonlySet<string> = new Set(FAILURE_KINDS);

function nonNegativeIntegerMs(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

export interface UpstreamFailureOptions {
  /** Relative lower bound in milliseconds (for Retry-After delta-seconds). */
  retryAfterMs?: number;
  /** Absolute lower bound in epoch milliseconds (for HTTP-date/reset headers). */
  retryAtMs?: number;
  cause?: unknown;
}

/**
 * A failure whose client already knows what it means. Provider clients throw
 * this so callers can classify and derive retry advice without learning any
 * provider-specific status or header details.
 */
export class UpstreamFailure extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs: number | undefined;
  readonly retryAtMs: number | undefined;

  constructor(message: string, kind: FailureKind, options: UpstreamFailureOptions = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause });
    this.name = "UpstreamFailure";
    this.kind = kind;
    const retryAfterMs = nonNegativeIntegerMs(options.retryAfterMs);
    const retryAtMs = nonNegativeIntegerMs(options.retryAtMs);
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (retryAtMs !== undefined) this.retryAtMs = retryAtMs;
  }
}

export type RetryAdvice = { retryable: false } | { retryable: true; retryAfterMs: number };

const PERMANENT_KINDS: ReadonlySet<FailureKind> = new Set([
  "authentication",
  "forbidden",
  "notFound",
  "conflict",
  "validation",
]);

/** Whether repeating the identical request unchanged can never help. */
export function isPermanentFailureKind(kind: FailureKind): boolean {
  return PERMANENT_KINDS.has(kind);
}

/** Kinds whose user-facing copy carries a log-correlation reference. */
export function shouldCorrelateFailure(kind: FailureKind): boolean {
  return !isPermanentFailureKind(kind);
}

function objectProperty(error: unknown, property: string): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  try {
    return Reflect.get(error, property);
  } catch {
    return undefined;
  }
}

function stringProperty(error: unknown, property: string): string | undefined {
  const value = objectProperty(error, property);
  return typeof value === "string" ? value : undefined;
}

function numberProperty(error: unknown, property: string): number | undefined {
  const value = objectProperty(error, property);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorStatus(error: unknown): number | undefined {
  return numberProperty(error, "status") ?? numberProperty(error, "statusCode");
}

const FAILURE_CODES = new Map<string, FailureKind>([
  ["invalidInput", "validation"],
  ["invalid_request", "validation"],
  ["validation", "validation"],
  ["authentication", "authentication"],
  ["unauthenticated", "authentication"],
  ["unauthorized", "authentication"],
  ["forbidden", "forbidden"],
  ["permissionMissing", "forbidden"],
  ["notFound", "notFound"],
  ["not_found", "notFound"],
  ["rateLimited", "rateLimited"],
  ["rate_limited", "rateLimited"],
  ["network", "network"],
  ["unreachable", "network"],
  ["daemon_unreachable", "network"],
  ["timeout", "timeout"],
  ["upstreamUnavailable", "upstreamUnavailable"],
  ["invalidResponse", "upstreamUnavailable"],
  ["conflict", "conflict"],
  ["configurationConflict", "conflict"],
  ["identityConflict", "conflict"],
]);

const TRANSPORT_CODES = new Map<string, FailureKind>([
  ["ETIMEDOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["UND_ERR_BODY_TIMEOUT", "timeout"],
  ["ENOTFOUND", "network"],
  ["EAI_AGAIN", "network"],
  ["ECONNREFUSED", "network"],
  ["ECONNRESET", "network"],
  ["EHOSTUNREACH", "network"],
  ["ENETUNREACH", "network"],
  ["ENETDOWN", "network"],
  ["EHOSTDOWN", "network"],
  ["EPIPE", "network"],
  ["UND_ERR_SOCKET", "network"],
  ["UND_ERR_DESTROYED", "network"],
  ["UND_ERR_CLOSED", "network"],
  ["CERT_HAS_EXPIRED", "network"],
]);

function classifyErrorName(name: string): FailureKind | undefined {
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  if (name.includes("Forbidden") || name.includes("AccessDenied")) return "forbidden";
  if (name.includes("NotFound")) return "notFound";
  if (name.includes("Conflict")) return "conflict";
  return undefined;
}

function failureCodeKind(error: unknown): FailureKind | undefined {
  const code = stringProperty(error, "code") ?? stringProperty(error, "reason");
  if (code === undefined) return undefined;
  return FAILURE_CODES.get(code) ?? TRANSPORT_CODES.get(code);
}

function classifyFailureInner(
  error: unknown,
  status: number | undefined,
  seen: Set<object>,
): FailureKind | undefined {
  const explicit = stringProperty(error, "kind");
  if (explicit !== undefined && FAILURE_KIND_SET.has(explicit)) return explicit as FailureKind;

  const statusValue = status ?? errorStatus(error);
  const codeKind = failureCodeKind(error);
  // A 403 is normally a real permission failure, but a more specific
  // rate-limit code is exactly the distinction issue #22 needs to preserve.
  if (statusValue === 403 && codeKind === "rateLimited") return "rateLimited";
  const statusKind =
    statusValue === undefined
      ? undefined
      : classifyHttpStatus(statusValue, codeKind === "rateLimited");
  if (statusKind !== undefined) return statusKind;
  if (codeKind !== undefined) return codeKind;

  const name = error instanceof Error ? error.name : stringProperty(error, "name");
  if (name !== undefined) {
    const nameKind = classifyErrorName(name);
    if (nameKind !== undefined) return nameKind;
  }

  if (typeof error === "object" && error !== null && !seen.has(error)) {
    seen.add(error);
    const cause = objectProperty(error, "cause");
    if (cause !== undefined && cause !== error) {
      return classifyFailureInner(cause, undefined, seen);
    }
  }
  return undefined;
}

/** Classify provider/product errors into the fixed issue #22 taxonomy. */
export function classifyFailure(error: unknown, status?: number): FailureKind {
  return classifyFailureInner(error, status, new Set()) ?? "internal";
}

function timingNumber(error: unknown, property: "retryAfterMs" | "retryAtMs"): number | undefined {
  return nonNegativeIntegerMs(objectProperty(error, property));
}

function normalizedNow(now: number): number {
  if (!Number.isFinite(now) || now <= 0) return 0;
  return Math.min(Math.floor(now), Number.MAX_SAFE_INTEGER);
}

/** Milliseconds imposed by retry metadata, never negative, NaN, or infinite. */
export function retryDelayMs(error: unknown, now: number): number {
  let delay = 0;
  const at = normalizedNow(now);
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const relative = timingNumber(current, "retryAfterMs");
    if (relative !== undefined) delay = Math.max(delay, relative);
    const absolute = timingNumber(current, "retryAtMs");
    if (absolute !== undefined) {
      delay = Math.max(delay, absolute - at);
    }
    const cause = objectProperty(current, "cause");
    if (cause === undefined || cause === current) break;
    current = cause;
  }
  return Math.max(0, Math.ceil(delay));
}

/** Whether repeating the request later can succeed, and the earliest wait. */
export function retryAdvice(error: unknown, now: number): RetryAdvice {
  const kind = classifyFailure(error);
  if (isPermanentFailureKind(kind)) return { retryable: false };
  return { retryable: true, retryAfterMs: retryDelayMs(error, now) };
}

export type FailureLogLevel = "info" | "warn" | "error";
export type FailureLogger = (
  level: FailureLogLevel,
  event: string,
  fields?: Record<string, unknown>,
) => void;

export interface ReportFailureOptions {
  log: FailureLogger;
  event: string;
  /** Caller-generated random correlation id (see failureReference). */
  reference: string;
  fields?: Record<string, unknown>;
  kind?: FailureKind;
  status?: number;
}

export interface FailureReport {
  kind: FailureKind;
  reference: string;
}

function errorText(error: unknown): string {
  try {
    if (error instanceof Error) {
      return error.message === "" ? error.name : `${error.name}: ${error.message}`;
    }
    return String(error);
  } catch {
    return "unprintable error";
  }
}

/**
 * Emit one structured log record and return its shared correlation id. Only
 * the error name/message are logged — never the stack — and even that text
 * passes through redactSecrets first.
 */
export function reportFailure(error: unknown, options: ReportFailureOptions): FailureReport {
  const status = options.status ?? errorStatus(error);
  const kind = options.kind ?? classifyFailure(error, status);
  const fields: Record<string, unknown> = {
    ...(options.fields ?? {}),
    failureKind: kind,
    reference: options.reference,
    error: redactSecrets(errorText(error)),
  };
  if (status !== undefined) fields["status"] = status;
  options.log(isPermanentFailureKind(kind) ? "warn" : "error", options.event, fields);
  return { kind, reference: options.reference };
}
