import type { TestContext } from "./helpers";
import type { PanelDeps, PanelServices } from "../src/panel/services";
import { sessionCookieName, mfaCookieName } from "../src/auth/sessions";
import { responseCookieValue } from "../src/panel/api/http";
import { handlePanel } from "../src/panel/router";
import { base32Decode, totpCodeAt } from "../src/auth/totp";
import { expect } from "vitest";

// Shared harness for the own-auth integration suites (auth-plan §4/§5/§6).
// Every response body read through readBody() is registered in
// `responseRegistry` so the suite-level grep test can prove no secret
// (password, TOTP/recovery code, session/MFA token, API key, setup token)
// ever appears outside the single one-time response that legitimately
// carries it.

export const TEST_PASSWORD = "auth-suite-password-42!";
export const TEST_NEW_PASSWORD = "auth-suite-new-password-43!";
export const TEST_SETUP_TOKEN = "test-setup-token-0123456789abcdef";

export interface StubServices extends PanelServices {
  calls: {
    createPairingKey: number;
    setDaemonExecute: Array<[string, boolean, string]>;
  };
}

export function makeStubServices(ctx: TestContext): StubServices {
  const calls: StubServices["calls"] = { createPairingKey: 0, setDaemonExecute: [] };
  const services: StubServices = {
    calls,
    async createEnrollmentToken() {
      return { token: "enroll-token-123", expiresAt: ctx.now() + 600_000 };
    },
    async createPairingKey() {
      calls.createPairingKey += 1;
      return { token: "pairing-key-123", expiresAt: ctx.now() + 600_000 };
    },
    async renameDaemon() {
      return undefined;
    },
    async revokeDaemon() {},
    async setDaemonExecute(daemonId, enabled, actor) {
      calls.setDaemonExecute.push([daemonId, enabled, actor]);
    },
    async setDaemonMaxConcurrent() {},
    async cancelQueuedRun() {},
    async stopRun() {
      return false;
    },
    async replayReceipt() {},
    async simulate() {
      return {};
    },
    isConnected() {
      return false;
    },
    async syncGitHub() {
      return { ok: true, installations: 0, repositories: 0 };
    },
    async setRepositoryEnabled() {},
    async generateConfig() {
      return { ok: false, error: "config AI unavailable in stub", attempts: 0 };
    },
  };
  return services;
}

export function makeAuthDeps(
  ctx: TestContext,
  services: PanelServices,
  overrides: { setupToken?: string; passwordIterations?: number } = {},
): PanelDeps {
  return {
    ctx,
    services,
    env: {},
    setupToken: overrides.setupToken ?? TEST_SETUP_TOKEN,
    passwordIterations: overrides.passwordIterations ?? 1000,
  };
}

export interface RecordedBody {
  label: string;
  text: string;
  /** Secrets this one response is allowed to carry (one-time reveals). */
  allowed: Set<string>;
}

export const responseRegistry: RecordedBody[] = [];
export const registeredSecrets = new Set<string>([
  TEST_PASSWORD,
  TEST_NEW_PASSWORD,
  TEST_SETUP_TOKEN,
]);

export function registerSecret(value: string): void {
  if (value !== "") registeredSecrets.add(value);
}

/** Read a response body once, register it for the leak grep, return parsed JSON. */
export async function readBody<T = any>(
  response: Response,
  label: string,
  allowedSecrets: string[] = [],
): Promise<{ text: string; json: T }> {
  const text = await response.text();
  responseRegistry.push({ label, text, allowed: new Set(allowedSecrets) });
  let json: T = null as T;
  if (text.trim() !== "") {
    try {
      json = JSON.parse(text) as T;
    } catch {
      json = null as T;
    }
  }
  return { text, json };
}

export interface RequestOptions {
  cookie?: string | null;
  csrf?: boolean;
  contentType?: string;
  origin?: string | null;
  ip?: string;
  headers?: Record<string, string>;
}

export function buildRequest(
  ctx: TestContext,
  method: string,
  path: string,
  body: unknown,
  options: RequestOptions = {},
): Request {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const mutating = method !== "GET" && method !== "HEAD";
  if (mutating) {
    headers["content-type"] = options.contentType ?? "application/json";
    if (options.csrf !== false) headers["x-forge-csrf"] = "1";
    if (options.origin !== null) headers["Origin"] = options.origin ?? ctx.publicUrl;
  }
  if (options.ip !== undefined) headers["cf-connecting-ip"] = options.ip;
  if (options.cookie) headers["cookie"] = options.cookie;
  return new Request(`${ctx.publicUrl}${path}`, {
    method,
    headers,
    body: mutating ? (typeof body === "string" ? body : JSON.stringify(body ?? {})) : undefined,
  });
}

export function cookieHeaderFor(
  response: Response,
  publicUrl: string,
  kind: "session" | "mfa",
): string | null {
  const name = kind === "session" ? sessionCookieName(publicUrl) : mfaCookieName(publicUrl);
  const value = responseCookieValue(response, name);
  return value === null ? null : `${name}=${value}`;
}

export async function totpFor(secretBase32: string, nowMs: number): Promise<string> {
  return totpCodeAt(base32Decode(secretBase32), nowMs);
}

/** A 6-digit code guaranteed not to verify at `nowMs` (outside ±1 window). */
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

export interface SetupOutcome {
  secret: string;
  recoveryCodes: string[];
  sessionCookie: string;
  accountId: string;
}

export interface AuthClient {
  post(path: string, body: unknown, options?: RequestOptions): Promise<Response>;
  get(path: string, options?: RequestOptions): Promise<Response>;
}

export function makeClient(ctx: TestContext, deps: PanelDeps): AuthClient {
  const call = async (request: Request): Promise<Response> => {
    const response = await handlePanel(request, deps);
    if (response === null) throw new Error(`handlePanel returned null for ${request.url}`);
    return response;
  };
  return {
    post: (path, body, options) => call(buildRequest(ctx, "POST", path, body, options)),
    get: (path, options) => call(buildRequest(ctx, "GET", path, undefined, options)),
  };
}

/** Drive the real first-time setup flow and return enrollment material. */
export async function runSetupFlow(client: AuthClient, ctx: TestContext): Promise<SetupOutcome> {
  const startRes = await client.post("/panel/api/auth/setup/start", {
    setupToken: TEST_SETUP_TOKEN,
    password: TEST_PASSWORD,
  });
  const start = await readBody<any>(startRes, "setup/start");
  expect(startRes.status).toBe(200);
  const secret = start.json.secret as string;
  registerSecret(secret);
  registerSecret(start.json.otpauthUrl as string);
  // setup/start is the one-time reveal of the TOTP secret: allow exactly
  // those values in that one recorded body.
  const startEntry = responseRegistry[responseRegistry.length - 1];
  if (startEntry !== undefined) {
    startEntry.allowed.add(secret);
    startEntry.allowed.add(start.json.otpauthUrl as string);
  }
  const code = await totpFor(secret, ctx.now());
  // NB: 6-digit TOTP codes are intentionally NOT registered in the global
  // grep set — as substrings they false-positive inside timestamps. They
  // are checked explicitly (audit/logs/DB) by the flows that issue them.
  const finishRes = await client.post("/panel/api/auth/setup/finish", { code });
  const finish = await readBody<any>(finishRes, "setup/finish", [code]);
  expect(finishRes.status).toBe(200);
  const recoveryCodes = finish.json.recoveryCodes as string[];
  for (const recovery of recoveryCodes) registerSecret(recovery);
  const finishEntry = responseRegistry[responseRegistry.length - 1];
  if (finishEntry !== undefined) {
    for (const recovery of recoveryCodes) finishEntry.allowed.add(recovery);
  }
  const sessionCookie = cookieHeaderFor(finishRes, ctx.publicUrl, "session");
  expect(sessionCookie).not.toBeNull();
  const sessionToken = sessionCookie?.split("=")[1] ?? "";
  registerSecret(sessionToken);
  const account = ctx.sql.one<{ id: string }>("SELECT id FROM accounts LIMIT 1");
  return {
    secret,
    recoveryCodes,
    sessionCookie: sessionCookie as string,
    accountId: account?.id ?? "",
  };
}

/** Full password -> MFA login; returns the new session Cookie header. */
export async function loginWithTotp(
  client: AuthClient,
  ctx: TestContext,
  secret: string,
  options: RequestOptions = {},
): Promise<string> {
  const loginRes = await client.post(
    "/panel/api/auth/login",
    { username: "jinzhongjia", password: TEST_PASSWORD },
    options,
  );
  const login = await readBody<any>(loginRes, "auth/login");
  expect(loginRes.status).toBe(200);
  expect(login.json).toMatchObject({ ok: true, mfaRequired: true });
  const mfaCookie = cookieHeaderFor(loginRes, ctx.publicUrl, "mfa");
  expect(mfaCookie).not.toBeNull();
  registerSecret(mfaCookie?.split("=")[1] ?? "");
  const code = await totpFor(secret, ctx.now());
  const mfaRes = await client.post(
    "/panel/api/auth/mfa",
    { code },
    { ...options, cookie: mfaCookie as string },
  );
  await readBody<any>(mfaRes, "auth/mfa");
  expect(mfaRes.status).toBe(200);
  const sessionCookie = cookieHeaderFor(mfaRes, ctx.publicUrl, "session");
  expect(sessionCookie).not.toBeNull();
  registerSecret(sessionCookie?.split("=")[1] ?? "");
  return sessionCookie as string;
}

export function auditRows(ctx: TestContext): Array<Record<string, unknown>> {
  return ctx.sql.all("SELECT actor, action, target, detail FROM audit_log ORDER BY id ASC");
}

export function expectNoSecrets(text: string, secrets: Iterable<string>, label = "text"): void {
  for (const secret of secrets) {
    if (secret === "") continue;
    expect(text, `${label} must not contain a registered secret`).not.toContain(secret);
  }
}

/** Assert audit rows + captured ctx logs contain none of the given secrets. */
export function expectAuditAndLogsClean(ctx: TestContext, secrets: Iterable<string>): void {
  expectNoSecrets(JSON.stringify(auditRows(ctx)), secrets, "audit_log");
  expectNoSecrets(JSON.stringify(ctx.fakes.logs), secrets, "ctx.log");
}

/** Assert no credential table stores a plaintext secret we issued. */
export function expectDbStoresOnlyHashes(ctx: TestContext, secrets: Iterable<string>): void {
  const dump: string[] = [];
  for (const table of [
    "accounts",
    "recovery_codes",
    "sessions",
    "mfa_challenges",
    "api_keys",
    "pending_setup",
    "pending_totp",
    "agent_sessions",
  ]) {
    try {
      dump.push(JSON.stringify(ctx.sql.all(`SELECT * FROM ${table}`)));
    } catch {
      // Table absent in a partial fixture — nothing to check.
    }
  }
  expectNoSecrets(dump.join("\n"), secrets, "credential tables");
}
