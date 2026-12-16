// GitHub App authentication over WebCrypto (design §4.2, task T3).
// Port of upstream .reference/hub/src/auth/github.ts without jsonwebtoken /
// Octokit: RS256 App JWTs are produced with crypto.subtle, requests are made
// with the injected fetch. No Node-specific imports or globals.

import { base64urlDecode, base64urlEncode, decryptToken, encryptToken } from "../security/crypto";
import type { Sql } from "../db/sql";
import type { GitHubAppBotIdentity } from "./types";
import {
  UpstreamFailure,
  classifyFailure,
  classifyHttpStatus,
  mergeRetryTiming,
  parseRateLimitRemainingHeader,
  parseRateLimitResetHeader,
  parseRetryAfterHeader,
  type FailureKind,
  type RetryTiming,
} from "../failures";

export type { GitHubAppBotIdentity } from "./types";

export interface GitHubApiErrorOptions {
  kind?: FailureKind;
  /** Milliseconds the upstream asked the client to wait, measured at response time. */
  retryAfterMs?: number;
  /** Absolute epoch milliseconds after which the upstream accepts a retry. */
  retryAtMs?: number;
  /** Legacy absolute form of the same retry lower bound. */
  retryAfterAt?: number;
  /** Absolute epoch milliseconds from an applicable x-ratelimit-reset. */
  rateLimitResetAt?: number;
  /** True for 429 and for GitHub's 403 primary/secondary rate-limit responses. */
  rateLimited?: boolean;
  cause?: unknown;
}

export class GitHubApiError extends UpstreamFailure {
  readonly status: number;
  /** Alias for `status` (some callers use the statusCode name). */
  readonly statusCode: number;
  readonly retryAfterAt: number | undefined;
  readonly rateLimitResetAt: number | undefined;
  readonly rateLimited: boolean;

  constructor(status: number, message: string, options: GitHubApiErrorOptions = {}) {
    const rateLimited =
      options.rateLimited === true || status === 429 || options.kind === "rateLimited";
    const kind = options.kind ?? classifyHttpStatus(status, rateLimited) ?? "internal";
    super(message, kind, {
      retryAfterMs: options.retryAfterMs,
      retryAtMs: options.retryAtMs,
      cause: options.cause,
    });
    this.name = "GitHubApiError";
    this.status = status;
    this.statusCode = status;
    this.retryAfterAt = options.retryAfterAt;
    this.rateLimitResetAt = options.rateLimitResetAt;
    this.rateLimited = rateLimited;
  }
}

// ---------------------------------------------------------------------------
// Small shared helpers (used by client.ts as well)
// ---------------------------------------------------------------------------

export type NowOption = (() => number) | number | undefined;

export function resolveNow(now: NowOption): number {
  if (typeof now === "function") return now();
  if (typeof now === "number") return now;
  return Date.now();
}

function base64ToBytes(base64: string): Uint8Array {
  // Standard base64 -> base64url, then reuse the WebCrypto-safe decoder.
  const urlSafe = base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/\s+/g, "");
  return base64urlDecode(urlSafe);
}

export function pemToDerBytes(privateKeyPem: string): Uint8Array {
  if (privateKeyPem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "GitHub App private key is in PKCS#1 format (BEGIN RSA PRIVATE KEY), which WebCrypto cannot import. " +
        "Convert it to PKCS#8 with: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem " +
        "(BEGIN PRIVATE KEY) and use the converted key.",
    );
  }
  const match = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/.exec(
    privateKeyPem,
  );
  if (match !== null) {
    return base64ToBytes(match[1] as string);
  }
  if (privateKeyPem.includes("-----BEGIN")) {
    throw new Error(
      "GitHub App private key must be a PKCS#8 PEM (BEGIN PRIVATE KEY). " +
        "Convert it with: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem",
    );
  }
  // Bare base64 DER (no PEM armour) — accept it as a convenience.
  const trimmed = privateKeyPem.trim();
  if (trimmed.length === 0) {
    throw new Error("GitHub App private key is empty");
  }
  return base64ToBytes(trimmed);
}

// ---------------------------------------------------------------------------
// App JWT (RS256)
// ---------------------------------------------------------------------------

export interface CreateAppJwtOptions {
  appId: string | number;
  privateKeyPem?: string;
  privateKey?: string;
  nowMs?: number;
  now?: NowOption;
}

const encoder = new TextEncoder();

async function createAppJwtInternal(
  appId: string | number,
  privateKeyPem: string,
  nowMs: number,
): Promise<string> {
  const der = pemToDerBytes(privateKeyPem);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      der as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `invalid GitHub App private key (expected PKCS#8 PEM, BEGIN PRIVATE KEY): ${detail}`,
    );
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  const header = base64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64urlEncode(
    JSON.stringify({
      // Upstream values (design §4.2): iat backdated 60s, exp 10 minutes out.
      iat: nowSeconds - 60,
      exp: nowSeconds + 10 * 60,
      iss: String(appId),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signingInput)),
  );
  return `${signingInput}.${base64urlEncode(signature)}`;
}

export function createAppJwt(
  appId: string | number,
  privateKeyPem: string,
  nowMs?: number,
): Promise<string>;
export function createAppJwt(options: CreateAppJwtOptions): Promise<string>;
export function createAppJwt(
  appIdOrOptions: string | number | CreateAppJwtOptions,
  privateKeyPem?: string,
  nowMs?: number,
): Promise<string> {
  if (typeof appIdOrOptions === "object") {
    const options = appIdOrOptions;
    const pem = options.privateKeyPem ?? options.privateKey ?? "";
    const at = options.nowMs ?? (options.now !== undefined ? resolveNow(options.now) : Date.now());
    return createAppJwtInternal(options.appId, pem, at);
  }
  return createAppJwtInternal(appIdOrOptions, privateKeyPem ?? "", nowMs ?? Date.now());
}

/** Alias kept for callers that use the JWT acronym casing. */
export const createAppJWT = createAppJwt;

// ---------------------------------------------------------------------------
// fetch plumbing shared with client.ts
// ---------------------------------------------------------------------------

export type FetchLike = typeof fetch;

export interface GitHubFetchOptions {
  fetchFn: FetchLike;
  url: string;
  method?: string;
  token: string;
  body?: unknown;
  /** Injected response-time clock used to interpret retry and rate-limit headers. */
  now?: NowOption;
}

export interface GitHubFetchResult {
  data: unknown;
  status: number;
  headers: unknown;
}

export function getResponseHeader(headers: unknown, name: string): string | null {
  if (headers === null || headers === undefined) return null;
  if (typeof headers === "object") {
    const candidate = headers as { get?: unknown };
    if (typeof candidate.get === "function") {
      try {
        const value = (candidate.get as (n: string) => unknown).call(headers, name);
        if (value !== null && value !== undefined) return String(value);
      } catch {
        // Fall through to plain-object lookup.
      }
    }
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === lower && value !== undefined && value !== null) {
        return String(value);
      }
    }
  }
  return null;
}

/** Parse an RFC 5988 Link header into a rel -> URL map. */
export function parseLinkHeader(header: string | null | undefined): Record<string, string> {
  const links: Record<string, string> = {};
  if (header === null || header === undefined || header === "") return links;
  const pattern = /<([^>]+)>\s*;\s*rel="([^"]+)"/g;
  for (const match of header.matchAll(pattern)) {
    links[match[2] as string] = match[1] as string;
  }
  return links;
}

function messageFromBody(data: unknown, status: number): string {
  if (typeof data === "string" && data.trim().length > 0) {
    return data.slice(0, 500);
  }
  if (data !== null && typeof data === "object") {
    const message = (data as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message.slice(0, 500);
  }
  return `GitHub API request failed with status ${status}`;
}

export interface GitHubRateLimitMetadata {
  retryAfterMs: number | undefined;
  retryAfterAt: number | undefined;
  rateLimitResetAt: number | undefined;
  rateLimited: boolean;
}

/**
 * Extract retry metadata in the legacy shape used by the durable-notification
 * scheduler. The underlying classification lives below so the absolute
 * `retryAtMs` form and this compatibility form cannot disagree.
 */
export function gitHubRateLimitMetadata(
  status: number,
  message: string,
  headers: unknown,
  nowMs: number,
): GitHubRateLimitMetadata {
  return legacyRateLimitMetadata(classifyGitHubHttpError(status, headers, message, nowMs));
}

function legacyRateLimitMetadata(classified: GitHubErrorClassification): GitHubRateLimitMetadata {
  return {
    retryAfterMs: classified.timing.retryAfterMs,
    retryAfterAt: classified.retryAfterAt,
    rateLimitResetAt: classified.rateLimitResetAt,
    rateLimited: classified.rateLimited,
  };
}

async function readResponseBody(response: Response): Promise<unknown> {
  const anyResponse = response as unknown as {
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
  };
  if (typeof anyResponse.text === "function") {
    const text = await anyResponse.text();
    if (text === null || text === undefined || text === "") return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if (typeof anyResponse.json === "function") {
    try {
      return await anyResponse.json();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Hard timeout for every GitHub API fetch (F14). */
export const GITHUB_FETCH_TIMEOUT_MS = 10_000;

const RATE_LIMIT_MESSAGE = /rate[ -]?limit|secondary rate/iu;

interface GitHubErrorClassification {
  kind: FailureKind;
  timing: RetryTiming;
  rateLimited: boolean;
  retryAfterAt: number | undefined;
  rateLimitResetAt: number | undefined;
}

function hasRetryTiming(timing: RetryTiming): boolean {
  return timing.retryAfterMs !== undefined || timing.retryAtMs !== undefined;
}

/**
 * GitHub can report either primary or secondary rate limiting as a 403. The
 * distinguishing evidence is explicit: remaining=0, a valid Retry-After, or
 * GitHub's rate-limit message. x-ratelimit-reset alone is not evidence — it
 * is present on ordinary responses — so a plain permission 403 stays forbidden.
 */
function classifyGitHubHttpError(
  status: number,
  headers: unknown,
  message: string,
  nowMs: number,
): GitHubErrorClassification {
  const retryAfter = parseRetryAfterHeader(getResponseHeader(headers, "retry-after"), nowMs);
  const resetAtMs = parseRateLimitResetHeader(getResponseHeader(headers, "x-ratelimit-reset"));
  const remaining = parseRateLimitRemainingHeader(
    getResponseHeader(headers, "x-ratelimit-remaining"),
  );
  const rateLimitSignal =
    status === 429 ||
    (status === 403 &&
      (remaining === 0 || hasRetryTiming(retryAfter) || RATE_LIMIT_MESSAGE.test(message)));
  const kind = classifyHttpStatus(status, rateLimitSignal) ?? "internal";
  const primaryResetAtMs = kind === "rateLimited" && remaining === 0 ? resetAtMs : undefined;
  const timing = mergeRetryTiming(
    retryAfter,
    primaryResetAtMs !== undefined ? { retryAtMs: primaryResetAtMs } : {},
  );
  let retryAfterAt: number | undefined;
  if (timing.retryAfterMs !== undefined) {
    retryAfterAt = Math.min(Number.MAX_SAFE_INTEGER, nowMs + timing.retryAfterMs);
  }
  if (timing.retryAtMs !== undefined) {
    retryAfterAt =
      retryAfterAt === undefined ? timing.retryAtMs : Math.max(retryAfterAt, timing.retryAtMs);
  }
  return {
    kind,
    timing,
    rateLimited: kind === "rateLimited",
    retryAfterAt,
    rateLimitResetAt: primaryResetAtMs,
  };
}

function transportFailure(error: unknown): UpstreamFailure {
  const kind = classifyFailure(error) === "timeout" ? "timeout" : "network";
  return new UpstreamFailure(
    kind === "timeout" ? "GitHub API request timed out" : "GitHub API network request failed",
    kind,
    { cause: error },
  );
}

/**
 * One GitHub API request with the standard headers. Never logs tokens.
 * Non-2xx -> GitHubApiError(status, message-from-body, failure kind/timing).
 * Fetch rejection/timeout -> UpstreamFailure(network/timeout) with the original
 * error as cause. Every fetch carries AbortSignal.timeout(10s) (F14).
 */
export async function githubFetchJson(options: GitHubFetchOptions): Promise<GitHubFetchResult> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${options.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "forge-relay",
  };
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = (await options.fetchFn(options.url, init)) as Response;
  } catch (error) {
    throw transportFailure(error);
  }

  const status = typeof response.status === "number" ? response.status : response.ok ? 200 : 500;
  let data: unknown;
  try {
    data = await readResponseBody(response);
  } catch (error) {
    throw transportFailure(error);
  }
  const ok = status >= 200 && status < 300;
  if (!ok) {
    const message = messageFromBody(data, status);
    const responseAt = resolveNow(options.now);
    const classified = classifyGitHubHttpError(status, response.headers, message, responseAt);
    const legacy = legacyRateLimitMetadata(classified);
    throw new GitHubApiError(status, message, {
      kind: classified.kind,
      retryAfterMs: legacy.retryAfterMs,
      retryAtMs: classified.timing.retryAtMs,
      retryAfterAt: legacy.retryAfterAt,
      rateLimitResetAt: legacy.rateLimitResetAt,
      rateLimited: legacy.rateLimited,
    });
  }
  return { data, status, headers: response.headers };
}

export function parseGitHubTime(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Epoch seconds vs milliseconds: modern ms values are > 1e10.
    return value > 10_000_000_000 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    if (/^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      return n > 10_000_000_000 ? n : n * 1000;
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Number.NaN;
}

/** Strip the owner from "owner/repo"; bare repo names pass through. */
export function repositoryNameOnly(repository: string): string {
  const trimmed = repository.trim();
  if (trimmed.length === 0) throw new Error("invalid GitHub repository: empty name");
  const slash = trimmed.indexOf("/");
  if (slash === -1) return trimmed;
  const owner = trimmed.slice(0, slash);
  const name = trimmed.slice(slash + 1);
  if (owner.length === 0 || name.length === 0) {
    throw new Error(`invalid GitHub repository: ${repository}`);
  }
  return name;
}

// ---------------------------------------------------------------------------
// Installation tokens: mint / cache (memory + encrypted SQL) / scoped / revoke
// ---------------------------------------------------------------------------

export interface InstallationTokensOptions {
  appId: string | number;
  privateKeyPem?: string;
  privateKey?: string;
  fetch?: FetchLike;
  fetchFn?: FetchLike;
  now?: NowOption;
  sql?: Sql;
  pepper?: string;
  apiBase?: string;
}

/** Backwards/alternate naming for the same options bag. */
export type InstallationTokensConstructorOptions = InstallationTokensOptions;

export interface InstallationTokenCacheEntry {
  token: string;
  expiresAt: number;
}

const REFRESH_WINDOW_MS = 60_000;

export class InstallationTokens {
  private readonly appId: string | number;
  private readonly privateKeyPem: string;
  private readonly fetchFn: FetchLike;
  private readonly now: NowOption;
  private readonly sql: Sql | undefined;
  private readonly pepper: string | undefined;
  private readonly apiBase: string;
  private readonly cache = new Map<number, InstallationTokenCacheEntry>();
  /** Single-flight: one in-flight mint per installation (F20). */
  private readonly inFlight = new Map<number, Promise<InstallationTokenCacheEntry>>();

  constructor(options: InstallationTokensOptions) {
    this.appId = options.appId;
    this.privateKeyPem = options.privateKeyPem ?? options.privateKey ?? "";
    this.fetchFn =
      options.fetch ?? options.fetchFn ?? ((input, init) => fetch(input as string, init));
    this.now = options.now;
    this.sql = options.sql;
    this.pepper = options.pepper;
    this.apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  }

  private nowMs(): number {
    return resolveNow(this.now);
  }

  private get useSqlCache(): boolean {
    return this.sql !== undefined && this.pepper !== undefined && this.pepper.length > 0;
  }

  /** Mint (or reuse the in-flight mint) and populate both caches. */
  private async mintAndCache(installationId: number): Promise<InstallationTokenCacheEntry> {
    // Re-check the caches: a concurrent caller may have populated them
    // while this flight was being set up (F20).
    const nowMs = this.nowMs();
    const cached = this.cache.get(installationId);
    if (cached !== undefined && cached.expiresAt - REFRESH_WINDOW_MS > nowMs) {
      return cached;
    }
    if (this.useSqlCache) {
      const fromSql = await this.readSqlCache(installationId, nowMs);
      if (fromSql !== null) {
        this.cache.set(installationId, fromSql);
        return fromSql;
      }
    }
    const minted = await this.requestToken(installationId);
    this.cache.set(installationId, minted);
    if (this.useSqlCache) {
      await this.writeSqlCache(installationId, minted);
    }
    return minted;
  }

  /**
   * Cached installation token; refreshed when <60s from expiry (upstream
   * logic). Concurrent callers for the same installation share one
   * in-flight mint (single-flight, F20) and re-check the cache after it.
   */
  async get(installationId: number): Promise<string> {
    const nowMs = this.nowMs();
    const cached = this.cache.get(installationId);
    if (cached !== undefined && cached.expiresAt - REFRESH_WINDOW_MS > nowMs) {
      return cached.token;
    }

    const existing = this.inFlight.get(installationId);
    if (existing !== undefined) {
      const entry = await existing;
      const rechecked = this.cache.get(installationId);
      if (rechecked !== undefined && rechecked.expiresAt - REFRESH_WINDOW_MS > this.nowMs()) {
        return rechecked.token;
      }
      return entry.token;
    }

    // No await between the inFlight check above and this set: the promise
    // is registered synchronously so concurrent callers join this flight.
    const flight = this.mintAndCache(installationId);
    this.inFlight.set(installationId, flight);
    try {
      const entry = await flight;
      return entry.token;
    } finally {
      if (this.inFlight.get(installationId) === flight) {
        this.inFlight.delete(installationId);
      }
    }
  }

  /** Alias using the upstream method name. */
  async getInstallationToken(installationId: number): Promise<string> {
    return this.get(installationId);
  }

  async getToken(installationId: number): Promise<string> {
    return this.get(installationId);
  }

  async mintScoped(
    installationId: number,
    repos: readonly string[],
    permissions: Record<string, "read" | "write" | "admin">,
  ): Promise<{ token: string; expiresAt: number }> {
    // Fail closed: GitHub may treat an omitted/empty permissions object as
    // "all permissions of the installation", and an empty repository list
    // would widen the token beyond the trigger repository.
    if (repos.length === 0) {
      throw new Error("mintScoped requires at least one repository");
    }
    if (Object.keys(permissions).length === 0) {
      throw new Error("mintScoped requires at least one permission");
    }
    const repositories = repos.map((repo) => repositoryNameOnly(repo));
    return this.requestToken(installationId, {
      repositories,
      permissions: { ...permissions },
    });
  }

  async mintScopedToken(
    installationId: number,
    repos: readonly string[],
    permissions: Record<string, "read" | "write" | "admin">,
  ): Promise<{ token: string; expiresAt: number }> {
    return this.mintScoped(installationId, repos, permissions);
  }

  /** Alias using the upstream method name. */
  async mintInstallationAccessToken(
    installationId: number,
    repos: readonly string[],
    permissions: Record<string, "read" | "write" | "admin">,
  ): Promise<{ token: string; expiresAt: number }> {
    return this.mintScoped(installationId, repos, permissions);
  }

  /** Fresh unscoped installation token (does not touch the cache). */
  async mint(installationId: number): Promise<{ token: string; expiresAt: number }> {
    return this.requestToken(installationId);
  }

  async revoke(token: string): Promise<void> {
    await githubFetchJson({
      fetchFn: this.fetchFn,
      url: `${this.apiBase}/installation/token`,
      method: "DELETE",
      token,
      now: () => this.nowMs(),
    });
  }

  async revokeInstallationToken(token: string): Promise<void> {
    return this.revoke(token);
  }

  private async readSqlCache(
    installationId: number,
    nowMs: number,
  ): Promise<InstallationTokenCacheEntry | null> {
    try {
      const row = this.sql?.one<{ token_ciphertext: string; expires_at: number }>(
        "SELECT token_ciphertext, expires_at FROM installation_token_cache WHERE installation_id = ?",
        installationId,
      );
      if (row === undefined || row === null) return null;
      const expiresAt = Number(row.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt - REFRESH_WINDOW_MS <= nowMs) return null;
      const token = await decryptToken(this.pepper as string, String(row.token_ciphertext));
      if (token.length === 0) return null;
      return { token, expiresAt };
    } catch {
      // Corrupt / unreadable cache must not block minting a fresh token.
      return null;
    }
  }

  private async writeSqlCache(
    installationId: number,
    entry: InstallationTokenCacheEntry,
  ): Promise<void> {
    try {
      const ciphertext = await encryptToken(this.pepper as string, entry.token);
      this.sql?.run(
        "INSERT INTO installation_token_cache(installation_id, token_ciphertext, expires_at) " +
          "VALUES (?, ?, ?) " +
          "ON CONFLICT(installation_id) DO UPDATE SET " +
          "token_ciphertext = excluded.token_ciphertext, expires_at = excluded.expires_at",
        installationId,
        ciphertext,
        entry.expiresAt,
      );
    } catch {
      // Cache persistence is best-effort; the in-memory cache still applies.
    }
  }

  private async requestToken(
    installationId: number,
    restrictions?: {
      repositories: readonly string[];
      permissions: Record<string, "read" | "write" | "admin">;
    },
  ): Promise<{ token: string; expiresAt: number }> {
    const jwt = await createAppJwtInternal(this.appId, this.privateKeyPem, this.nowMs());
    const body =
      restrictions === undefined
        ? {}
        : {
            repositories: [...restrictions.repositories],
            permissions: { ...restrictions.permissions },
          };
    const result = await githubFetchJson({
      fetchFn: this.fetchFn,
      url: `${this.apiBase}/app/installations/${installationId}/access_tokens`,
      method: "POST",
      token: jwt,
      body,
      now: () => this.nowMs(),
    });
    const data = (result.data ?? {}) as {
      token?: unknown;
      expires_at?: unknown;
      expiresAt?: unknown;
    };
    if (typeof data.token !== "string" || data.token.length === 0) {
      throw new GitHubApiError(result.status, "GitHub installation token response missing token", {
        kind: "upstreamUnavailable",
      });
    }
    const parsedExpiry = parseGitHubTime(data.expires_at ?? data.expiresAt);
    const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : this.nowMs() + 60 * 60 * 1000;
    return { token: data.token, expiresAt };
  }
}

export function createInstallationTokens(options: InstallationTokensOptions): InstallationTokens {
  return new InstallationTokens(options);
}

// ---------------------------------------------------------------------------
// App bot identity: GET /app (slug) + GET /users/<slug>[bot] (user id)
// ---------------------------------------------------------------------------

export interface FetchAppBotIdentityOptions {
  appId: string | number;
  privateKeyPem?: string;
  privateKey?: string;
  fetch?: FetchLike;
  fetchFn?: FetchLike;
  now?: NowOption;
  apiBase?: string;
  /** Installation access token used ONLY for GET /users/<slug>[bot]. */
  installationToken: string;
}

function botIdFrom(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^[1-9][0-9]*$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Fetch the App's bot identity: the slug from GET /app with the App JWT,
 * then the numeric user id from GET /users/<slug>[bot] (URL-encoded) with
 * an installation access token. GitHub accepts an App JWT only on App
 * endpoints — GET /users/... with the JWT returns 401 in production.
 * Throws GitHubApiError / UpstreamFailure exactly like a token mint, so
 * callers can fail the same way.
 */
export async function fetchAppBotIdentity(
  options: FetchAppBotIdentityOptions,
): Promise<GitHubAppBotIdentity> {
  const fetchFn: FetchLike =
    options.fetch ?? options.fetchFn ?? ((input, init) => fetch(input as string, init));
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  if (options.installationToken === "") {
    throw new GitHubApiError(401, "GitHub installation token is required for bot user lookup", {
      kind: "authentication",
    });
  }
  const jwt = await createAppJwtInternal(
    options.appId,
    options.privateKeyPem ?? options.privateKey ?? "",
    resolveNow(options.now),
  );
  const appResult = await githubFetchJson({
    fetchFn,
    url: `${apiBase}/app`,
    method: "GET",
    token: jwt,
    now: options.now,
  });
  const appData = (appResult.data ?? {}) as { slug?: unknown };
  if (typeof appData.slug !== "string" || appData.slug.trim() === "") {
    throw new GitHubApiError(appResult.status, "GitHub App response missing slug", {
      kind: "upstreamUnavailable",
    });
  }
  const slug = appData.slug;
  const userResult = await githubFetchJson({
    fetchFn,
    url: `${apiBase}/users/${encodeURIComponent(`${slug}[bot]`)}`,
    method: "GET",
    token: options.installationToken,
    now: options.now,
  });
  const userData = (userResult.data ?? {}) as { id?: unknown };
  const userId = botIdFrom(userData.id);
  if (userId === null) {
    throw new GitHubApiError(userResult.status, "GitHub bot user response missing id", {
      kind: "upstreamUnavailable",
    });
  }
  return { slug, userId };
}

/** Alias. */
export const fetchGitHubAppBotIdentity = fetchAppBotIdentity;
