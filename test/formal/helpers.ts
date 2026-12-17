import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handlePanelApi, type PanelApiDeps } from "../../src/panel/api/router";
import type { PanelDeps } from "../../src/panel/services";
import { makeStubServices, type StubServices } from "../auth-panel";
import type { TestContext } from "../helpers";
import { base32Decode, totpCodeAt } from "../../src/auth/totp";
import {
  createSession,
  revokeSession,
  sessionCookieName,
  mfaCookieName,
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
} from "../../src/auth/sessions";
import { createMfaChallenge } from "../../src/auth/mfa";
import { createApiKey, revokeApiKey } from "../../src/auth/apikeys";

// Shared harness for the L4/L5 formal suites (docs/security/formal-plan.md).
// Everything here drives the REAL panel router (handlePanelApi) against a
// makeTestContext() store; no src/ code is modified or mocked beyond the
// recording fakes from test/helpers.ts and the stub PanelServices.

export const FORMAL_PASSWORD = "formal-suite-password-42!";
export const FORMAL_NEW_PASSWORD = "formal-suite-new-password-43!";
export const FORMAL_SETUP_TOKEN = "formal-setup-token-0123456789abcdef";
export const FORMAL_USERNAME = "jinzhongjia";
const DAY_MS = 86_400_000;

export interface FormalClient {
  deps: PanelApiDeps;
  services: StubServices;
  call(request: Request): Promise<Response>;
  request(
    method: string,
    path: string,
    body: unknown,
    options?: FormalRequestOptions,
  ): Promise<Response>;
}

export interface FormalRequestOptions {
  cookie?: string | null;
  authorization?: string | null;
  csrf?: boolean;
  contentType?: string;
  origin?: string | null;
  ip?: string;
  headers?: Record<string, string>;
}

export function makeFormalDeps(
  ctx: TestContext,
  overrides: { setupToken?: string; passwordIterations?: number; services?: StubServices } = {},
): { deps: PanelApiDeps; services: StubServices } {
  const services = overrides.services ?? makeStubServices(ctx);
  const deps: PanelDeps = {
    ctx,
    services,
    env: {},
    setupToken: overrides.setupToken ?? FORMAL_SETUP_TOKEN,
    passwordIterations: overrides.passwordIterations ?? 1000,
  };
  return { deps: deps as PanelApiDeps, services };
}

export function makeFormalClient(
  ctx: TestContext,
  overrides: { setupToken?: string; passwordIterations?: number; services?: StubServices } = {},
): FormalClient {
  const { deps, services } = makeFormalDeps(ctx, overrides);
  const call = async (request: Request): Promise<Response> => handlePanelApi(request, deps);
  return {
    deps,
    services,
    call,
    request(method, path, body, options = {}) {
      const headers: Record<string, string> = { ...(options.headers ?? {}) };
      const mutating = method !== "GET" && method !== "HEAD";
      if (mutating) {
        headers["content-type"] = options.contentType ?? "application/json";
        if (options.csrf !== false) headers["x-forge-csrf"] = "1";
        if (options.origin !== null) headers["Origin"] = options.origin ?? ctx.publicUrl;
      }
      if (options.ip !== undefined) headers["cf-connecting-ip"] = options.ip;
      if (options.cookie) headers["cookie"] = options.cookie;
      if (options.authorization) headers["authorization"] = options.authorization;
      return call(
        new Request(`${ctx.publicUrl}${path}`, {
          method,
          headers,
          body: mutating
            ? typeof body === "string"
              ? body
              : JSON.stringify(body ?? {})
            : undefined,
        }),
      );
    },
  };
}

export async function totpFor(secretBase32: string, nowMs: number): Promise<string> {
  return totpCodeAt(base32Decode(secretBase32), nowMs);
}

/** A 6-digit code guaranteed not to verify at `nowMs` (outside the ±1 window). */
export async function wrongTotpFor(secretBase32: string, nowMs: number): Promise<string> {
  const bytes = base32Decode(secretBase32);
  const valid = new Set([
    await totpCodeAt(bytes, nowMs - 30_000),
    await totpCodeAt(bytes, nowMs),
    await totpCodeAt(bytes, nowMs + 30_000),
  ]);
  let candidate = 0;
  for (;;) {
    const code = String(candidate).padStart(6, "0");
    if (!valid.has(code)) return code;
    candidate += 1;
  }
}

export interface FormalSetup {
  secret: string;
  recoveryCodes: string[];
  sessionCookie: string;
  sessionToken: string;
  accountId: string;
  /** password_hash / totp ciphertext captured from pending_setup after start. */
  pendingPasswordHash: string;
  pendingTotpCiphertext: string;
}

function cookieValueFrom(response: Response, name: string): string | null {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : [response.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const first = cookie.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      const value = first.slice(eq + 1).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}

export function sessionCookieFrom(response: Response, publicUrl: string): string | null {
  const value = cookieValueFrom(response, sessionCookieName(publicUrl));
  return value === null ? null : `${sessionCookieName(publicUrl)}=${value}`;
}

export function mfaCookieFrom(response: Response, publicUrl: string): string | null {
  const value = cookieValueFrom(response, mfaCookieName(publicUrl));
  return value === null ? null : `${mfaCookieName(publicUrl)}=${value}`;
}

/** Drive the real first-time setup flow; captures the pending_setup row too. */
export async function runFormalSetup(client: FormalClient, ctx: TestContext): Promise<FormalSetup> {
  const startRes = await client.request("POST", "/panel/api/auth/setup/start", {
    setupToken: FORMAL_SETUP_TOKEN,
    password: FORMAL_PASSWORD,
  });
  const startText = await startRes.text();
  if (startRes.status !== 200)
    throw new Error(`setup/start failed ${startRes.status}: ${startText}`);
  const secret = (JSON.parse(startText) as { secret: string }).secret;
  const pending = ctx.sql.one<{ password_hash: string; totp_secret_ciphertext: string }>(
    "SELECT password_hash, totp_secret_ciphertext FROM pending_setup LIMIT 1",
  );
  const code = await totpFor(secret, ctx.now());
  const finishRes = await client.request("POST", "/panel/api/auth/setup/finish", { code });
  const finishText = await finishRes.text();
  if (finishRes.status !== 200)
    throw new Error(`setup/finish failed ${finishRes.status}: ${finishText}`);
  const recoveryCodes = (JSON.parse(finishText) as { recoveryCodes: string[] }).recoveryCodes;
  const sessionCookie = sessionCookieFrom(finishRes, ctx.publicUrl);
  if (sessionCookie === null) throw new Error("setup/finish did not set a session cookie");
  const account = ctx.sql.one<{ id: string }>("SELECT id FROM accounts LIMIT 1");
  return {
    secret,
    recoveryCodes,
    sessionCookie,
    sessionToken: sessionCookie.split("=")[1] ?? "",
    accountId: account?.id ?? "",
    pendingPasswordHash: pending?.password_hash ?? "",
    pendingTotpCiphertext: pending?.totp_secret_ciphertext ?? "",
  };
}

/** Password -> MFA login with the account TOTP secret; returns cookies/tokens. */
export async function loginWithSecret(
  client: FormalClient,
  ctx: TestContext,
  secret: string,
  password: string = FORMAL_PASSWORD,
  options: FormalRequestOptions = {},
): Promise<{ sessionCookie: string; mfaCookie: string; sessionToken: string }> {
  const loginRes = await client.request(
    "POST",
    "/panel/api/auth/login",
    { username: FORMAL_USERNAME, password },
    options,
  );
  const loginText = await loginRes.text();
  if (loginRes.status !== 200) throw new Error(`login failed ${loginRes.status}: ${loginText}`);
  const mfaCookie = mfaCookieFrom(loginRes, ctx.publicUrl);
  if (mfaCookie === null) throw new Error("login did not set an MFA cookie");
  const mfaRes = await client.request(
    "POST",
    "/panel/api/auth/mfa",
    { code: await totpFor(secret, ctx.now()) },
    { ...options, cookie: mfaCookie },
  );
  const mfaText = await mfaRes.text();
  if (mfaRes.status !== 200) throw new Error(`mfa failed ${mfaRes.status}: ${mfaText}`);
  const sessionCookie = sessionCookieFrom(mfaRes, ctx.publicUrl);
  if (sessionCookie === null) throw new Error("mfa did not set a session cookie");
  return {
    sessionCookie,
    mfaCookie,
    sessionToken: sessionCookie.split("=")[1] ?? "",
  };
}

// --- Principals ------------------------------------------------------------

export type PrincipalName =
  | "none"
  | "validSession"
  | "idleExpiredSession"
  | "absoluteExpiredSession"
  | "revokedSession"
  | "mfaChallengeOnly"
  | "apiKeyValid"
  | "apiKeyExpired"
  | "apiKeyRevoked"
  | "apiKeyWrongScope"
  | "malformedCookie"
  | "malformedBearer";

export const PRINCIPAL_NAMES: readonly PrincipalName[] = [
  "none",
  "validSession",
  "idleExpiredSession",
  "absoluteExpiredSession",
  "revokedSession",
  "mfaChallengeOnly",
  "apiKeyValid",
  "apiKeyExpired",
  "apiKeyRevoked",
  "apiKeyWrongScope",
  "malformedCookie",
  "malformedBearer",
] as const;

export interface Principal {
  name: PrincipalName;
  /** Category after router principal resolution. */
  category: "anonymous" | "session" | "bearerValid" | "bearerInvalid";
  /** Distinct source IP so per-IP rate limits never cross-talk between principals. */
  ip: string;
  cookie?: string;
  authorization?: string;
  /** Captured secret material (for canary tests). */
  token?: string;
  apiKey?: string;
  apiKeyId?: string;
}

export interface PrincipalSet {
  principals: Record<PrincipalName, Principal>;
  setup: FormalSetup;
  accountId: string;
}

export async function makePrincipals(
  client: FormalClient,
  ctx: TestContext,
): Promise<PrincipalSet> {
  const setup = await runFormalSetup(client, ctx);
  const accountId = setup.accountId;
  const now = ctx.now();
  const sName = sessionCookieName(ctx.publicUrl);
  const mName = mfaCookieName(ctx.publicUrl);
  const ipFor = (i: number): string => `203.0.113.${i + 1}`;

  const idle = await createSession(ctx.sql, {
    accountId,
    nowMs: now - (SESSION_IDLE_MS + 3_600_000),
    randomBytes: (n) => ctx.randomBytes(n),
  });
  const absolute = await createSession(ctx.sql, {
    accountId,
    nowMs: now - (SESSION_ABSOLUTE_MS + 3_600_000),
    randomBytes: (n) => ctx.randomBytes(n),
  });
  const revoked = await createSession(ctx.sql, {
    accountId,
    nowMs: now,
    randomBytes: (n) => ctx.randomBytes(n),
  });
  revokeSession(ctx.sql, revoked.idHash, now);
  const challenge = await createMfaChallenge(ctx.sql, {
    accountId,
    nowMs: now,
    randomBytes: (n) => ctx.randomBytes(n),
  });

  const mkKey = async (): Promise<{ key: string; id: string }> => {
    const created = await createApiKey(ctx.sql, {
      accountId,
      name: `formal-${ctx.uuid()}`,
      expiresInSeconds: 2_592_000,
      nowMs: now,
      pepper: ctx.secrets.pepper,
      uuid: () => ctx.uuid(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    return { key: created.key, id: created.row.id };
  };
  const keyValid = await mkKey();
  const keyExpired = await mkKey();
  ctx.sql.run("UPDATE api_keys SET expires_at = ? WHERE id = ?", now - 1000, keyExpired.id);
  const keyRevoked = await mkKey();
  revokeApiKey(ctx.sql, keyRevoked.id, accountId, now);
  const keyWrongScope = await mkKey();
  // Only one real scope exists (debug:read); simulate a wrong-scope key with
  // a different scope string in the row — the router must still refuse it.
  ctx.sql.run(
    "UPDATE api_keys SET scopes = ? WHERE id = ?",
    JSON.stringify(["debug:write"]),
    keyWrongScope.id,
  );

  const principals: Record<PrincipalName, Principal> = {
    none: { name: "none", category: "anonymous", ip: ipFor(0) },
    validSession: {
      name: "validSession",
      category: "session",
      ip: ipFor(1),
      cookie: setup.sessionCookie,
      token: setup.sessionToken,
    },
    idleExpiredSession: {
      name: "idleExpiredSession",
      category: "anonymous",
      ip: ipFor(2),
      cookie: `${sName}=${idle.token}`,
      token: idle.token,
    },
    absoluteExpiredSession: {
      name: "absoluteExpiredSession",
      category: "anonymous",
      ip: ipFor(3),
      cookie: `${sName}=${absolute.token}`,
      token: absolute.token,
    },
    revokedSession: {
      name: "revokedSession",
      category: "anonymous",
      ip: ipFor(4),
      cookie: `${sName}=${revoked.token}`,
      token: revoked.token,
    },
    mfaChallengeOnly: {
      name: "mfaChallengeOnly",
      category: "anonymous",
      ip: ipFor(5),
      cookie: `${mName}=${challenge.token}`,
      token: challenge.token,
    },
    apiKeyValid: {
      name: "apiKeyValid",
      category: "bearerValid",
      ip: ipFor(6),
      authorization: `Bearer ${keyValid.key}`,
      apiKey: keyValid.key,
      apiKeyId: keyValid.id,
    },
    apiKeyExpired: {
      name: "apiKeyExpired",
      category: "bearerInvalid",
      ip: ipFor(7),
      authorization: `Bearer ${keyExpired.key}`,
      apiKey: keyExpired.key,
      apiKeyId: keyExpired.id,
    },
    apiKeyRevoked: {
      name: "apiKeyRevoked",
      category: "bearerInvalid",
      ip: ipFor(8),
      authorization: `Bearer ${keyRevoked.key}`,
      apiKey: keyRevoked.key,
      apiKeyId: keyRevoked.id,
    },
    apiKeyWrongScope: {
      name: "apiKeyWrongScope",
      category: "bearerInvalid",
      ip: ipFor(9),
      authorization: `Bearer ${keyWrongScope.key}`,
      apiKey: keyWrongScope.key,
      apiKeyId: keyWrongScope.id,
    },
    malformedCookie: {
      name: "malformedCookie",
      category: "anonymous",
      ip: ipFor(10),
      cookie: `${sName}=%%%not-a-real-token%%%`,
    },
    malformedBearer: {
      name: "malformedBearer",
      category: "bearerInvalid",
      ip: ipFor(11),
      authorization: "Bearer frk_not-a-real-key-0000000000",
    },
  };
  return { principals, setup, accountId };
}

// --- Route parsing from src/panel/api/router.ts ----------------------------

export interface ParsedRoute {
  /** e.g. /panel/api/devices/:deviceId/revoke */
  template: string;
  methods: string[];
}

const PARAM_NAMES: Record<string, string> = {
  "devices.a": "deviceId",
  "runs.a": "runId",
  "receipts.a": "receiptId",
  "configs.a": "projectId",
  "configs.c": "version",
  "partials.a": "partialPath",
  "github.b": "installationId",
  "github.c": "repositoryId",
  "account.b": "sessionOrKeyId",
  "webhooks.a": "endpointId",
};

function templateFromCondition(area: string, cond: string | null): string {
  if (cond === null) return `/panel/api/${area}`;
  const lenMatch = /rest\.length === (\d+)/.exec(cond);
  const lenNeq = /rest\.length !== 1/.exec(cond);
  const total = lenMatch !== null ? Number(lenMatch[1]) : lenNeq !== null ? 1 : 1;
  const literals = new Map<string, string>();
  for (const m of cond.matchAll(/([abcd]) === "([^"]+)"/g))
    literals.set(m[1] as string, m[2] as string);
  const segments: string[] = [area];
  const vars = ["a", "b", "c", "d"];
  for (let i = 1; i < total; i += 1) {
    const v = vars[i - 1] as string;
    const lit = literals.get(v);
    if (lit !== undefined) {
      segments.push(lit);
    } else {
      segments.push(`:${PARAM_NAMES[`${area}.${v}`] ?? v}`);
    }
  }
  return `/panel/api/${segments.join("/")}`;
}

/**
 * Parse the route table out of src/panel/api/router.ts dispatch() by
 * following its own `case` areas, `rest.length` guards and
 * `assertMethod` calls. Fails loudly if any `return handle…` in dispatch
 * is not accounted for by a parsed (template, method) pair, so a new
 * route can never silently escape the L4 spec table.
 */
export function parseRouterRoutes(routerPath?: string): ParsedRoute[] {
  const path = routerPath ?? join(process.cwd(), "src/panel/api/router.ts");
  const source = readFileSync(path, "utf8");
  const dispatchStart = source.indexOf("async function dispatch");
  const dispatchEnd = source.indexOf("function unauthorized", dispatchStart);
  if (dispatchStart < 0 || dispatchEnd < 0) throw new Error("router dispatch() not found");
  const body = source.slice(dispatchStart, dispatchEnd);
  // The formatter wraps long statements, so first rebuild logical lines:
  // an `if (` whose parentheses span several physical lines is joined, and a
  // brace-less `if (...)` is joined with its `return ...` continuation line.
  const parenBalance = (text: string): number =>
    (text.match(/\(/g) ?? []).length - (text.match(/\)/g) ?? []).length;
  const lines: string[] = [];
  let open = 0;
  for (const raw of body.split("\n")) {
    const prev = lines[lines.length - 1];
    if (prev !== undefined && open > 0) {
      lines[lines.length - 1] = `${prev.trimEnd()} ${raw.trim()}`
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")");
      open += parenBalance(raw);
    } else if (prev !== undefined && /^\s*if \(.+\)$/.test(prev) && /^\s*return\b/.test(raw)) {
      lines[lines.length - 1] = `${prev.trimEnd()} ${raw.trim()}`;
    } else {
      lines.push(raw);
      open = /^\s*if \(/.test(raw) ? parenBalance(raw) : 0;
    }
  }

  interface Frame {
    cond: string | null;
    blockDepth: number;
  }
  const routes = new Map<string, Set<string>>();
  const add = (template: string, method: string): void => {
    const set = routes.get(template) ?? new Set<string>();
    set.add(method);
    routes.set(template, set);
  };

  let area: string | null = null;
  let depth = 0;
  const stack: Frame[] = [];
  let handlerReturns = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const caseMatch = /^case "([^"]+)":/.exec(line);
    if (caseMatch !== null) {
      area = caseMatch[1] as string;
      stack.length = 0;
      continue;
    }
    if (/^default:/.test(line)) {
      area = null;
      continue;
    }
    if (area === null) continue;
    if (/return handle\w+\(/.test(line)) handlerReturns += 1;

    // Single-line method-check return (api-keys GET branch): the enclosing
    // if on the stack supplies the template.
    const methodReturn = /request\.method\.toUpperCase\(\) === "([A-Z]+)".*return handle/.exec(
      line,
    );
    if (methodReturn !== null) {
      const cond = stack.length > 0 ? (stack[stack.length - 1] as Frame).cond : null;
      add(templateFromCondition(area, cond), methodReturn[1] as string);
      continue;
    }

    const assertM = /assertMethod\(request, "([A-Z]+)"\)/.exec(line);
    if (assertM !== null) {
      const cond = stack.length > 0 ? (stack[stack.length - 1] as Frame).cond : null;
      add(templateFromCondition(area, cond), assertM[1] as string);
      continue;
    }

    const openBraces = (line.match(/\{/g) ?? []).length;
    const closeBraces = (line.match(/\}/g) ?? []).length;
    const ifMatch = /^if \((.+)\) \{?$/.exec(line);
    depth += openBraces - closeBraces;
    if (ifMatch !== null && !line.includes("throw") && openBraces > 0) {
      stack.push({ cond: ifMatch[1] as string, blockDepth: depth });
    }
    while (stack.length > 0 && depth < (stack[stack.length - 1] as Frame).blockDepth) stack.pop();
  }

  const parsed: ParsedRoute[] = [...routes.entries()]
    .map(([template, methods]) => ({ template, methods: [...methods].sort() }))
    .sort((x, y) => x.template.localeCompare(y.template));
  let parsedCount = 0;
  for (const r of parsed) parsedCount += r.methods.length;
  if (parsedCount !== handlerReturns) {
    throw new Error(
      `router parse mismatch: ${parsedCount} (template,method) pairs parsed but ${handlerReturns} handle… returns in dispatch() — a route was added without updating the parser`,
    );
  }
  return parsed;
}

const PARAM_VALUES: Record<string, string> = {
  deviceId: "daemon-x",
  runId: "run-x",
  receiptId: "receipt-x",
  projectId: "proj-x",
  version: "1",
  installationId: "42",
  repositoryId: "123",
  sessionOrKeyId: "x-id",
  partialPath: "x-partial",
  endpointId: "whk_missingendpoint000000",
  a: "x-a",
  b: "x-b",
  c: "x-c",
  d: "x-d",
};

/** Substitute concrete param values into a template (overridable per param). */
export function concretize(template: string, overrides: Record<string, string> = {}): string {
  return template.replace(
    /:([A-Za-z]+)/g,
    (_m, name: string) => overrides[name] ?? PARAM_VALUES[name] ?? "x",
  );
}

/** Response body + headers as one searchable string (headers incl. set-cookie). */
export async function responseText(response: Response): Promise<string> {
  const text = await response.text();
  const headers: string[] = [];
  response.headers.forEach((value, key) => {
    headers.push(`${key}: ${value}`);
  });
  const h = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") {
    for (const c of h.getSetCookie()) headers.push(`set-cookie: ${c}`);
  }
  return `${headers.join("\n")}\n${text}`;
}

/** All table names in the live (migrated) schema, via sqlite_master. */
export function liveTables(ctx: TestContext): string[] {
  const rows = ctx.sql.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
  );
  return rows.map((r) => r.name);
}

/** Column names of a table via PRAGMA table_info (live schema). */
export function liveColumns(ctx: TestContext, table: string): string[] {
  const rows = ctx.sql.all<{ name: string }>(`PRAGMA table_info("${table}")`);
  return rows.map((r) => r.name);
}

export { DAY_MS };
