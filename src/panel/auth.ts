import { base64urlDecode } from "../security/crypto";
import type { FetchLike } from "./services";

// Cloudflare Access JWT verification + CSRF origin check (design §4.2).
//
// The panel is protected by Cloudflare Access in front of the Worker; the
// Worker still verifies the Cf-Access-Jwt-Assertion header itself (RS256
// against the team's JWKS) so a misrouted request cannot skip Access. JWKS
// keys are cached in module memory for one hour. Verification never throws:
// any failure returns null and the router answers 401.

export interface AccessUser {
  email: string;
}

export type NowOption = (() => number) | number | undefined;

export function resolveNow(now: NowOption): number {
  if (typeof now === "function") return now();
  if (typeof now === "number") return now;
  return Date.now();
}

export interface VerifyAccessJwtOptions {
  teamDomain?: string;
  /** Alias accepted for convenience. */
  ACCESS_TEAM_DOMAIN?: string;
  aud?: string;
  /** Alias accepted for convenience. */
  ACCESS_AUD?: string;
  audience?: string;
  fetch?: FetchLike;
  now?: NowOption;
  /**
   * Dev bypass: `true` or `"1"` return { email: "dev@local" } without a JWT.
   * The canonical switch is env.DEV_ALLOW_UNAUTHENTICATED === "1".
   */
  devBypass?: boolean | string;
  devAllowUnauthenticated?: boolean | string;
  env?: { DEV_ALLOW_UNAUTHENTICATED?: string | boolean };
  DEV_ALLOW_UNAUTHENTICATED?: string | boolean;
}

const CLOCK_SKEW_SECONDS = 60;
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;

interface JwksCacheEntry {
  keys: Record<string, unknown>[];
  expiresAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

/** Test helper: drop cached JWKS keys. Not used in production paths. */
export function __clearAccessKeyCacheForTests(): void {
  jwksCache.clear();
}

function isDevBypassEnabled(options: VerifyAccessJwtOptions): boolean {
  const flag = (value: boolean | string | undefined): boolean =>
    value === true || value === "1";
  return (
    flag(options.devBypass) ||
    flag(options.devAllowUnauthenticated) ||
    flag(options.env?.DEV_ALLOW_UNAUTHENTICATED) ||
    flag(options.DEV_ALLOW_UNAUTHENTICATED)
  );
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
}

interface JwtPayload {
  email?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  [key: string]: unknown;
}

function decodeJsonSegment<T>(segment: string): T {
  const bytes = base64urlDecode(segment);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

interface JwksFetchResult {
  keys: Record<string, unknown>[];
  fromCache: boolean;
}

async function fetchJwks(
  teamDomain: string,
  fetchFn: FetchLike,
  nowMs: number,
  kid: string | undefined,
  force = false,
): Promise<JwksFetchResult> {
  const cached = jwksCache.get(teamDomain);
  const cachedHasKid =
    cached !== undefined &&
    (kid === undefined || cached.keys.some((key) => key["kid"] === kid));
  if (!force && cached !== undefined && cached.expiresAt > nowMs && cachedHasKid) {
    return { keys: cached.keys, fromCache: true };
  }
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const response = await fetchFn(url);
  if (!response.ok) {
    throw new Error(`JWKS fetch failed: ${response.status}`);
  }
  const body = (await response.json()) as { keys?: unknown };
  const keys = Array.isArray(body.keys)
    ? (body.keys as Record<string, unknown>[])
    : [];
  jwksCache.set(teamDomain, { keys, expiresAt: nowMs + JWKS_CACHE_TTL_MS });
  return { keys, fromCache: false };
}

function normalizeTeamDomain(teamDomain: string): string {
  return teamDomain.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function audContains(audClaim: unknown, expected: string): boolean {
  if (typeof audClaim === "string") return audClaim === expected;
  if (Array.isArray(audClaim)) {
    return audClaim.some((entry) => entry === expected);
  }
  return false;
}

/**
 * Verify the Cloudflare Access JWT on a request. Returns { email } on
 * success, null on any failure (missing header, bad signature, wrong
 * audience, expired/not-yet-valid, malformed token, JWKS unavailable).
 */
export async function verifyAccessJwt(
  request: Request,
  options: VerifyAccessJwtOptions = {},
): Promise<AccessUser | null> {
  try {
    if (isDevBypassEnabled(options)) {
      return { email: "dev@local" };
    }

    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (token === null || token.trim() === "") return null;

    const parts = token.trim().split(".");
    if (parts.length !== 3) return null;
    const [headerSegment, payloadSegment, signatureSegment] = parts as [
      string,
      string,
      string,
    ];

    const header = decodeJsonSegment<JwtHeader>(headerSegment);
    if (header.alg !== "RS256") return null;
    const kid = typeof header.kid === "string" ? header.kid : undefined;

    const payload = decodeJsonSegment<JwtPayload>(payloadSegment);
    if (typeof payload.email !== "string" || payload.email === "") return null;

    const nowMs = resolveNow(options.now);
    const nowSeconds = Math.floor(nowMs / 1000);

    // F12: an empty expected audience is a misconfiguration — fail closed
    // (the dev bypass above is the only exception). ACCESS_TEAM_DOMAIN is
    // likewise required and already returns null when empty below.
    const expectedAud = options.aud ?? options.ACCESS_AUD ?? options.audience ?? "";
    if (expectedAud === "") return null;
    if (!audContains(payload.aud, expectedAud)) return null;

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    if (payload.exp < nowSeconds - CLOCK_SKEW_SECONDS) return null;
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) return null;
      if (payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS) return null;
    }

    const teamDomain = normalizeTeamDomain(options.teamDomain ?? options.ACCESS_TEAM_DOMAIN ?? "");
    if (teamDomain === "") return null;
    const fetchFn: FetchLike =
      options.fetch ?? (globalThis.fetch as unknown as FetchLike);

    const signature = base64urlDecode(signatureSegment);
    const signingInput = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`);
    const candidateJwks = (keys: Record<string, unknown>[]): Record<string, unknown>[] =>
      kid !== undefined
        ? keys.filter((key) => key["kid"] === kid)
        : keys.filter((key) => key["kty"] === "RSA");
    const attemptVerifyWithKey = async (jwk: Record<string, unknown>): Promise<boolean> => {
      try {
        const cryptoKey = await crypto.subtle.importKey(
          "jwk",
          jwk as unknown as JsonWebKey,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        return await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          cryptoKey,
          signature as BufferSource,
          signingInput as BufferSource,
        );
      } catch {
        return false;
      }
    };
    const attemptVerify = async (keys: Record<string, unknown>[]): Promise<boolean> => {
      for (const jwk of candidateJwks(keys)) {
        if (await attemptVerifyWithKey(jwk)) return true;
      }
      return false;
    };

    const first = await fetchJwks(teamDomain, fetchFn, nowMs, kid);
    let verified = await attemptVerify(first.keys);
    if (!verified && first.fromCache) {
      // Keys may have rotated since they were cached; refresh once and retry.
      try {
        const refreshed = await fetchJwks(teamDomain, fetchFn, nowMs, kid, true);
        verified = await attemptVerify(refreshed.keys);
      } catch {
        verified = false;
      }
    }
    if (!verified) return null;

    return { email: payload.email };
  } catch {
    return null;
  }
}

/** Sanitized Access failure categories (Fix 8) — safe to log, never carry token material. */
export type AccessFailureReason =
  | "ok"
  | "missing_header"
  | "malformed_token"
  | "bad_signature"
  | "aud_mismatch"
  | "expired"
  | "misconfigured"
  | "invalid_claims";

/**
 * verifyAccessJwt plus a sanitized failure reason for logging/hints
 * (Fix 8). The reason is derived best-effort from the (untrusted) payload
 * claims and configuration state only; it never includes the token.
 */
export async function verifyAccessJwtDetailed(
  request: Request,
  options: VerifyAccessJwtOptions = {},
): Promise<{ user: AccessUser | null; reason: AccessFailureReason }> {
  const user = await verifyAccessJwt(request, options);
  if (user !== null) return { user, reason: "ok" };
  try {
    if (isDevBypassEnabled(options)) return { user: null, reason: "misconfigured" };
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (token === null || token.trim() === "") return { user: null, reason: "missing_header" };
    const expectedAud = options.aud ?? options.ACCESS_AUD ?? options.audience ?? "";
    const teamDomain = normalizeTeamDomain(
      options.teamDomain ?? options.ACCESS_TEAM_DOMAIN ?? "",
    );
    if (expectedAud === "" || teamDomain === "") return { user: null, reason: "misconfigured" };
    const parts = token.trim().split(".");
    if (parts.length !== 3) return { user: null, reason: "malformed_token" };
    const payload = decodeJsonSegment<JwtPayload>(parts[1] as string);
    if (!audContains(payload.aud, expectedAud)) return { user: null, reason: "aud_mismatch" };
    const nowSeconds = Math.floor(resolveNow(options.now) / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return { user: null, reason: "invalid_claims" };
    }
    if (payload.exp < nowSeconds - CLOCK_SKEW_SECONDS) return { user: null, reason: "expired" };
    if (
      payload.nbf !== undefined &&
      (typeof payload.nbf !== "number" || payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS)
    ) {
      return { user: null, reason: "expired" };
    }
    if (typeof payload.email !== "string" || payload.email === "") {
      return { user: null, reason: "invalid_claims" };
    }
    // Claims and configuration look fine, so verification failed at the
    // signature/JWKS step.
    return { user: null, reason: "bad_signature" };
  } catch {
    return { user: null, reason: "malformed_token" };
  }
}

/**
 * CSRF check for state-changing panel requests (design §4.2): safe methods
 * always pass; for non-GET requests the Origin header must equal the public
 * URL's origin, or — when Origin is absent — Sec-Fetch-Site must be
 * "same-origin". Anything else is rejected.
 */
export function checkCsrf(request: Request, publicUrl: string): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return true;

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(publicUrl).origin;
  } catch {
    try {
      expectedOrigin = new URL(request.url).origin;
    } catch {
      return false;
    }
  }

  const origin = request.headers.get("Origin");
  if (origin !== null && origin.trim() !== "") {
    try {
      return new URL(origin).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}
