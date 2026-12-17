import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../../test/helpers";
import { getActiveConfig, listProjects, saveConfig } from "../../config/store";
import { audit } from "../../hub/audit";
import { ACCOUNT_USERNAME as USERNAME } from "../../auth/setup";
import { sessionCookieName } from "../../auth/sessions";
import { base32Decode, totpCodeAt } from "../../auth/totp";
import { handlePanel } from "../router";
import { handlePanelApi, type PanelApiDeps } from "./router";
import {
  handleFrame,
  recordDaemonFeatures,
  recordDaemonSessionProtocol,
} from "../../daemons/session";
import { nextSent } from "../../../test/daemon-providers";
import { responseCookieValue } from "./http";
import { PANEL_CONTENT_SECURITY_POLICY } from "../security-headers";
import type { PanelDeps, PanelServices } from "../services";
import { UpstreamFailure } from "../../failures";
import type { SqlValue } from "../../db/sql";

// Panel JSON API tests (docs/panel-spa-plan.md §2/§3): every endpoint's
// happy path through the real router wiring (Access check -> API), plus
// the §2 security gates — 401 JSON, the mutation CSRF gate, bounded
// bodies (413), strict validation (400, no internals), security headers,
// pagination caps, and secret-free response snapshots.

const DAY = 86_400_000;

function yamlWithPrompt(promptText: string, repo = "owner/repo"): string {
  return stringify({
    repo,
    environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: ["me"] },
        steps: [
          {
            id: "fix",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "bypassPermissions" },
            prompt: [{ text: promptText }],
          },
        ],
      },
    ],
  });
}

function yamlWithoutAllowlist(): string {
  return stringify({
    repo: "owner/repo",
    environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge" },
        steps: [
          {
            id: "fix",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude" },
            prompt: [{ text: "fix it" }],
          },
        ],
      },
    ],
  });
}

interface FakeServices extends PanelServices {
  calls: {
    revokeDaemon: Array<[string, string]>;
    setDaemonExecute: Array<[string, boolean, string]>;
    setDaemonMaxConcurrent: Array<[string, number, string]>;
    cancelQueuedRun: Array<[string, string]>;
    stopRun: Array<[string, string]>;
    replayReceipt: string[];
    simulate: Array<{ eventName: string; payload: unknown; yaml?: string; callAi: boolean }>;
    enrollPermissions: Array<string[] | undefined>;
    pairingCount: number;
    renameDaemon: Array<[string, string, string]>;
    syncGitHub: number;
    syncResult: { ok: boolean; installations: number; repositories: number; error?: string };
    setRepositoryEnabled: Array<[number, number, boolean, string]>;
    generateConfig: Array<Parameters<PanelServices["generateConfig"]>[0]>;
  };
  connectedIds: Set<string>;
  simulateResult: unknown;
  generateConfigResult: Awaited<ReturnType<PanelServices["generateConfig"]>>;
}

function makeFakeServices(ctx: TestContext): FakeServices {
  const calls: FakeServices["calls"] = {
    revokeDaemon: [],
    setDaemonExecute: [],
    setDaemonMaxConcurrent: [],
    cancelQueuedRun: [],
    stopRun: [],
    replayReceipt: [],
    simulate: [],
    enrollPermissions: [],
    pairingCount: 0,
    renameDaemon: [],
    syncGitHub: 0,
    syncResult: { ok: true, installations: 2, repositories: 3 },
    setRepositoryEnabled: [],
    generateConfig: [],
  };
  const connectedIds = new Set<string>();
  const fake: FakeServices = {
    calls,
    connectedIds,
    simulateResult: {
      matched: true,
      perTrigger: [{ name: "fix", matched: true, reason: "pattern ok" }],
    },
    generateConfigResult: {
      ok: true,
      yaml: yamlWithPrompt("generated prompt"),
      explanation: "added a trigger",
      model: "test-config-model",
      attempts: 1,
    },
    async createEnrollmentToken(options?: { permissions?: string[] }) {
      calls.enrollPermissions.push(options?.permissions);
      return { token: "enroll-token-123", expiresAt: ctx.now() + 600_000 };
    },
    async createPairingKey(options?: { permissions?: string[] }) {
      calls.pairingCount += 1;
      calls.enrollPermissions.push(options?.permissions);
      return { token: "pairing-key-123", expiresAt: ctx.now() + 600_000 };
    },
    async renameDaemon(daemonId, slug, actor) {
      calls.renameDaemon.push([daemonId, slug, actor]);
      const taken = ctx.sql.one<{ id: string }>(
        "SELECT id FROM daemons WHERE slug = ? AND id != ?",
        slug,
        daemonId,
      );
      if (taken !== undefined) return undefined;
      ctx.sql.run("UPDATE daemons SET slug = ? WHERE id = ?", slug, daemonId);
      return { id: daemonId, slug };
    },
    async revokeDaemon(daemonId, actor) {
      calls.revokeDaemon.push([daemonId, actor]);
      ctx.sql.run("UPDATE daemons SET status = 'revoked', connected = 0 WHERE id = ?", daemonId);
    },
    async setDaemonExecute(daemonId, enabled, actor) {
      calls.setDaemonExecute.push([daemonId, enabled, actor]);
      const row = ctx.sql.one<{ permissions: string }>(
        "SELECT permissions FROM daemons WHERE id = ?",
        daemonId,
      );
      const permissions = new Set<string>(JSON.parse(row?.permissions ?? "[]") as string[]);
      if (enabled) permissions.add("hub.execute");
      else permissions.delete("hub.execute");
      ctx.sql.run(
        "UPDATE daemons SET permissions = ? WHERE id = ?",
        JSON.stringify([...permissions]),
        daemonId,
      );
    },
    async setDaemonMaxConcurrent(daemonId, n, actor) {
      calls.setDaemonMaxConcurrent.push([daemonId, n, actor]);
      ctx.sql.run("UPDATE daemons SET max_concurrent = ? WHERE id = ?", n, daemonId);
    },
    async cancelQueuedRun(runId, actor) {
      calls.cancelQueuedRun.push([runId, actor]);
      ctx.sql.run("UPDATE trigger_runs SET status = 'rejected' WHERE id = ?", runId);
    },
    async stopRun(runId, actor) {
      calls.stopRun.push([runId, actor]);
      const row = ctx.sql.one<{ status: string }>(
        "SELECT status FROM trigger_runs WHERE id = ?",
        runId,
      );
      if (row === undefined) return false;
      if (["succeeded", "failed", "timed_out", "rejected", "cancelled"].includes(row.status)) {
        return false;
      }
      ctx.sql.run(
        "UPDATE trigger_runs SET status = 'cancelled', error = 'stopped_by_user' WHERE id = ?",
        runId,
      );
      return true;
    },
    async replayReceipt(receiptId) {
      calls.replayReceipt.push(receiptId);
    },
    async simulate(input) {
      calls.simulate.push(input);
      return fake.simulateResult;
    },
    isConnected(daemonId) {
      return connectedIds.has(daemonId);
    },
    async syncGitHub() {
      calls.syncGitHub += 1;
      return calls.syncResult;
    },
    async setRepositoryEnabled(installationId, repositoryId, enabled, actor) {
      calls.setRepositoryEnabled.push([installationId, repositoryId, enabled, actor]);
      ctx.sql.run(
        "UPDATE github_repositories SET enabled = ? WHERE installation_id = ? AND repository_id = ?",
        enabled ? 1 : 0,
        installationId,
        repositoryId,
      );
      audit(ctx, actor, "github.repository.enabled.set", `${installationId}/${repositoryId}`, {
        installationId,
        repositoryId,
        enabled,
      });
    },
    async generateConfig(input) {
      calls.generateConfig.push(input);
      return fake.generateConfigResult;
    },
  };
  return fake;
}

const TEST_SETUP_TOKEN_API = "api-test-setup-token-0123456789ab";
const TEST_PASSWORD_API = "api-test-password-42!";

function makeDeps(
  ctx: TestContext,
  services: PanelServices,
  overrides: { setupToken?: string } = {},
): PanelDeps {
  return {
    ctx,
    services,
    env: {},
    // Default to the harness setup token so ensureAuth can run the real
    // first-time setup flow; tests that assert "SETUP_TOKEN deleted"
    // pass setupToken: "" explicitly.
    setupToken: overrides.setupToken ?? TEST_SETUP_TOKEN_API,
    passwordIterations: 1000,
    fetch: (async () => Response.json({ keys: [] })) as never,
  };
}

// Real session auth (auth-plan §5) replaces the old DEV bypass: run the
// real first-time setup flow (setup/start + setup/finish with a TOTP code
// computed in-test) once per ctx, then let api() present the resulting
// session cookie on every request unless the request carries
// x-test-no-auth: 1. No deps-level principal injection (A3 backdoor
// removal) — the cookie is the only source of authentication.
const authByCtx = new WeakMap<object, { cookie: string }>();

const BASE = "https://hub.test";

function get(path: string): Request {
  return new Request(`${BASE}${path}`);
}

function validMutationHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-forge-csrf": "1",
    Origin: BASE,
    ...extra,
  };
}

function postJson(path: string, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: validMutationHeaders(extraHeaders),
    body: body === undefined ? "{}" : JSON.stringify(body),
  });
}

function postRaw(
  path: string,
  body: string,
  headers: Record<string, string>,
  method = "POST",
): Request {
  return new Request(`${BASE}${path}`, { method, headers, body });
}

/** Mark a request as deliberately unauthenticated (no cookie injected). */
function noAuth(request: Request): Request {
  request.headers.set("x-test-no-auth", "1");
  return request;
}

/**
 * Authenticate through the real setup flow: POST setup/start (setupToken
 * from deps + test password) returns the one-time TOTP secret; compute
 * the current code in-test and POST setup/finish, whose Set-Cookie is the
 * session cookie every later api() call presents.
 */
async function ensureAuth(ctx: TestContext, deps: PanelDeps): Promise<string> {
  const cached = authByCtx.get(ctx);
  if (cached !== undefined) return cached.cookie;
  const setupToken = deps.setupToken ?? TEST_SETUP_TOKEN_API;
  if (setupToken === "") {
    throw new Error("ensureAuth: SETUP_TOKEN is empty and no session is cached yet");
  }
  const startRes = await handlePanel(
    postJson("/panel/api/auth/setup/start", { setupToken, password: TEST_PASSWORD_API }),
    deps,
  );
  if (startRes === null || startRes.status !== 200) {
    throw new Error(`ensureAuth setup/start failed with status ${startRes?.status ?? "null"}`);
  }
  const start = (await startRes.json()) as { secret: string };
  const code = await totpCodeAt(base32Decode(start.secret), ctx.now());
  const finishRes = await handlePanel(postJson("/panel/api/auth/setup/finish", { code }), deps);
  if (finishRes === null || finishRes.status !== 200) {
    throw new Error(`ensureAuth setup/finish failed with status ${finishRes?.status ?? "null"}`);
  }
  const name = sessionCookieName(ctx.publicUrl);
  const value = responseCookieValue(finishRes, name);
  if (value === null) throw new Error("ensureAuth: setup/finish set no session cookie");
  const cookie = `${name}=${value}`;
  authByCtx.set(ctx, { cookie });
  return cookie;
}

async function api(request: Request, deps: PanelDeps): Promise<Response> {
  if (request.headers.get("x-test-no-auth") === "1") {
    request.headers.delete("x-test-no-auth");
  } else if (!request.headers.has("cookie")) {
    request.headers.set("cookie", await ensureAuth(deps.ctx as TestContext, deps));
  }
  const response = await handlePanel(request, deps);
  if (response === null) throw new Error(`handlePanel returned null for ${request.url}`);
  return response;
}

async function jsonBody(response: Response): Promise<any> {
  return response.json();
}

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get("content-security-policy")).toBe(PANEL_CONTENT_SECURITY_POLICY);
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(response.headers.get("permissions-policy")).toContain("camera=()");
  expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(response.headers.get("cache-control")).toBe("no-store");
}

function collectKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, out);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out.push(key);
      collectKeys(entry, out);
    }
  }
  return out;
}

const FORBIDDEN_KEY = /token|secret|verifier|ciphertext|key/i;

function expectNoSecretKeys(payload: unknown): void {
  const bad = collectKeys(payload).filter((key) => FORBIDDEN_KEY.test(key));
  expect(bad).toEqual([]);
}

function auditRows(
  ctx: TestContext,
): Array<{ actor: string; action: string; target: string | null; detail: string | null }> {
  return ctx.sql.all("SELECT actor, action, target, detail FROM audit_log ORDER BY id ASC");
}

/**
 * Audit rows excluding the harness's one-time setup enrolment
 * (auth.setup.* written by ensureAuth). Assertions that a rejected/
 * read-only operation wrote NO audit row use this, so the real setup
 * flow the harness performs does not count as the operation's audit.
 */
function nonSetupAuditRows(ctx: TestContext) {
  return auditRows(ctx).filter((row) => !row.action.startsWith("auth.setup"));
}

function seedDaemon(ctx: TestContext, overrides: Record<string, unknown> = {}): string {
  const now = ctx.now();
  const daemonId = (overrides["id"] as string | undefined) ?? "daemon-1";
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, " +
      "credential_verifier, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    daemonId,
    (overrides["slug"] as string | undefined) ?? "linux-box",
    (overrides["machine_id"] as string | undefined) ?? "machine-1",
    (overrides["name"] as string | undefined) ?? "Linux Box",
    "linux-box.local",
    "linux",
    "1.2.3",
    (overrides["permissions"] as string | undefined) ?? JSON.stringify(["hub.execute"]),
    "verifier-1",
    (overrides["status"] as string | undefined) ?? "active",
    1,
    (overrides["max_concurrent"] as number | undefined) ?? 2,
    (overrides["connected"] as number | undefined) ?? 1,
    (overrides["last_seen_at"] as number | undefined) ?? now,
    now,
  );
  return daemonId;
}

function seedReceipt(ctx: TestContext, overrides: Record<string, unknown> = {}): string {
  const now = ctx.now();
  const id = (overrides["id"] as string | undefined) ?? "receipt-1";
  ctx.sql.run(
    "INSERT INTO receipts (id, delivery_id, signature_hash, event_name, action, installation_id, " +
      "repository_id, repository_full_name, sender_login, payload, status, drop_reason, received_at, processed_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    (overrides["delivery_id"] as string | undefined) ?? `delivery-${id}`,
    (overrides["signature_hash"] as string | undefined) ?? `sig-${id}`,
    (overrides["event_name"] as string | undefined) ?? "github.issue_comment_created",
    "created",
    42,
    100,
    (overrides["repository_full_name"] as string | undefined) ?? "owner/repo",
    (overrides["sender_login"] as string | undefined) ?? "me",
    (overrides["payload"] as string | undefined) ??
      JSON.stringify({ action: "created", issue: { number: 7, title: "Seeded issue" } }),
    (overrides["status"] as string | undefined) ?? "processed",
    (overrides["drop_reason"] as string | undefined) ?? null,
    (overrides["received_at"] as number | undefined) ?? now,
    now,
  );
  return id;
}

function seedRun(ctx: TestContext, overrides: Record<string, unknown> = {}): string {
  const now = ctx.now();
  const id = (overrides["id"] as string | undefined) ?? "run-1";
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "review_key, repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, " +
      "error, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    (overrides["receipt_id"] as string | undefined) ?? "receipt-1",
    (overrides["project_id"] as string | undefined) ?? "project-1",
    1,
    (overrides["trigger_name"] as string | undefined) ?? "fix",
    (overrides["status"] as string | undefined) ?? "running",
    `review-dedup-${id}`,
    (overrides["repo_full_name"] as string | undefined) ?? "owner/repo",
    42,
    (overrides["item_number"] as number | undefined) ?? 7,
    9001,
    "{}",
    "fix it please",
    JSON.stringify({ repo: "owner/repo", number: 7 }),
    null,
    0,
    now + 1_800_000,
    now + 3_600_000,
    (overrides["created_at"] as number | undefined) ?? now,
    now,
  );
  return id;
}

function seedRouting(ctx: TestContext, runId: string): void {
  ctx.sql.run(
    "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    runId,
    "explicit",
    "linux",
    "linux-box",
    0.95,
    "device=linux-box",
    "fake-classifier",
    ctx.now(),
  );
}

function seedProject(
  ctx: TestContext,
  prompt = "version one prompt",
  author: string = USERNAME,
): { projectId: string } {
  const result = saveConfig(ctx, { yaml: yamlWithPrompt(prompt), author, baseVersion: null });
  if (!result.ok) throw new Error("seed project failed");
  return { projectId: result.projectId };
}

function seedEverything(
  ctx: TestContext,
  services: FakeServices,
): { projectId: string; runId: string; receiptId: string } {
  const daemonId = seedDaemon(ctx);
  services.connectedIds.add(daemonId);
  ctx.sql.run(
    "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at, permissions, events) VALUES (42, 'owner', 0, ?, '{}', ?)",
    ctx.now(),
    JSON.stringify(["issues", "workflow_run"]),
  );
  ctx.sql.run(
    "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 100, 'owner/repo', 1)",
  );
  const receiptId = seedReceipt(ctx, { status: "processed" });
  seedReceipt(ctx, {
    id: "receipt-dropped",
    status: "dropped",
    drop_reason: "no matching trigger",
    sender_login: "stranger",
  });
  const runId = seedRun(ctx, { receipt_id: receiptId });
  seedRouting(ctx, runId);
  seedRun(ctx, {
    id: "run-queued",
    receipt_id: receiptId,
    status: "queued",
    trigger_name: "review",
    item_number: 8,
  });
  ctx.sql.run(
    "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES ('run-queued', ?, ?)",
    ctx.now(),
    daemonId,
  );
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES ('step-1', ?, 0, 'fix', 'exec-1', 'running', ?, ?)",
    runId,
    ctx.now(),
    ctx.now(),
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, summary, error, created_at, updated_at) " +
      "VALUES ('exec-1', ?, 'step-1', ?, 'running', 'agent-123', 'ws-1', ?, 'completion-hash-should-not-leak', ?, ?, ?, NULL, NULL, ?, ?)",
    runId,
    daemonId,
    JSON.stringify({ env: { SOME_TOKEN: "launch-should-not-leak" } }),
    ctx.now() + 1_800_000,
    ctx.now() + 600_000,
    ctx.now() + 3_600_000,
    ctx.now(),
    ctx.now(),
  );
  const { projectId } = seedProject(ctx);
  audit(ctx, "me@example.com", "daemon.enroll", "daemon-1", {});
  return { projectId, runId, receiptId };
}

describe("panel API: authentication & routing", () => {
  it("unauthenticated API requests get 401 JSON (never a redirect), via the panel router", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const me = await api(noAuth(get("/panel/api/me")), deps);
    expect(me.status).toBe(401);
    expect(me.headers.get("content-type")).toContain("application/json");
    expect(me.headers.get("location")).toBeNull();
    expect(await jsonBody(me)).toEqual({
      error: { code: "unauthorized", message: "authentication required" },
    });
    expectSecurityHeaders(me);

    const pairing = await api(
      noAuth(postJson("/panel/api/devices/pairing-keys", { execute: true })),
      deps,
    );
    expect(pairing.status).toBe(401);
    expect(services.calls.pairingCount).toBe(0);
  });

  it("handlePanelApi itself answers 401 JSON when called directly without a session cookie", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const unauth = await handlePanelApi(get("/panel/api/me"), {
      ...makeDeps(ctx, services),
    });
    expect(unauth.status).toBe(401);
    expect((await jsonBody(unauth)).error.code).toBe("unauthorized");
    expectSecurityHeaders(unauth);

    // With a valid session cookie the direct entry point resolves the
    // principal itself and serves the session username.
    const authed = get("/panel/api/me");
    authed.headers.set("cookie", await ensureAuth(ctx, makeDeps(ctx, services)));
    const ok = await handlePanelApi(authed, { ...makeDeps(ctx, services) });
    expect(ok.status).toBe(200);
    expect(await jsonBody(ok)).toMatchObject({ username: USERNAME, setupRequired: false });
  });

  it("unknown API routes are 404 JSON and wrong methods are 405 JSON", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const missing = await api(get("/panel/api/nope"), deps);
    expect(missing.status).toBe(404);
    expect((await jsonBody(missing)).error.code).toBe("not_found");
    expectSecurityHeaders(missing);

    const wrongMethod = await api(get("/panel/api/devices/pairing-keys"), deps);
    expect(wrongMethod.status).toBe(405);
    expect((await jsonBody(wrongMethod)).error.code).toBe("method_not_allowed");

    const del = await api(postRaw("/panel/api/me", "{}", validMutationHeaders(), "DELETE"), deps);
    expect(del.status).toBe(405);
  });

  it("session and overview happy paths", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const meRes = await api(get("/panel/api/me"), deps);
    expect(meRes.status).toBe(200);
    expect(await jsonBody(meRes)).toMatchObject({ username: USERNAME, setupRequired: false });
    expectSecurityHeaders(meRes);

    const overviewRes = await api(get("/panel/api/overview"), deps);
    expect(overviewRes.status).toBe(200);
    const overview = await jsonBody(overviewRes);
    expect(overview.devicesTotal).toBe(1);
    expect(overview.devicesOnline).toBe(1);
    expect(overview.runningToday).toBe(1);
    expect(overview.queuedToday).toBe(1);
    // Both seeded runs were created "today" (any status counts).
    expect(overview.todayRuns).toBe(2);
    expect(overview.unmatched7d).toBe(1);
    const routed = overview.recentRuns.find((run: any) => run.id === "run-1");
    expect(routed.daemonSlug).toBe("linux-box");
    expect(routed.repoFullName).toBe("owner/repo");
  });
});

describe("panel API: no principal injection backdoor", () => {
  it("a crafted deps object cannot inject a principal (runtime + type level)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const baseDeps = makeDeps(ctx, services);

    // Type level: PanelApiDeps must not declare `principal`. If the field
    // is ever re-added, this @ts-expect-error becomes an unused directive
    // and `pnpm typecheck` fails.
    const typeCrafted: PanelApiDeps = {
      ...baseDeps,
      // @ts-expect-error principal is not a field of PanelApiDeps (backdoor removed)
      principal: {
        kind: "session",
        accountId: "crafted",
        username: USERNAME,
        sessionIdHash: "crafted",
      },
    };
    void typeCrafted;

    // Runtime: even a JS-style cast smuggling a principal past the types
    // is ignored — resolvePrincipal reads only the request (cookie /
    // debug API key), never deps.
    const craftedSession = {
      ...baseDeps,
      principal: {
        kind: "session",
        accountId: "crafted",
        username: USERNAME,
        sessionIdHash: "crafted",
      },
    } as unknown as PanelApiDeps;

    const me = await handlePanelApi(get("/panel/api/me"), craftedSession);
    expect(me.status).toBe(401);
    expect((await jsonBody(me)).error.code).toBe("unauthorized");

    const overview = await handlePanelApi(get("/panel/api/overview"), craftedSession);
    expect(overview.status).toBe(401);
    expect((await jsonBody(overview)).error.code).toBe("unauthorized");

    const mutation = await handlePanelApi(
      postJson("/panel/api/devices/pairing-keys", { execute: true }),
      craftedSession,
    );
    expect(mutation.status).toBe(401);
    expect((await jsonBody(mutation)).error.code).toBe("unauthorized");
    expect(services.calls.pairingCount).toBe(0);

    const craftedApikey = {
      ...baseDeps,
      principal: {
        kind: "apikey",
        accountId: "crafted",
        username: USERNAME,
        apiKeyId: "crafted",
        prefix: "frk_crafted",
        scopes: ["debug:read"],
      },
    } as unknown as PanelApiDeps;
    const debugRes = await handlePanelApi(get("/panel/api/debug/tables"), craftedApikey);
    expect(debugRes.status).toBe(401);
    expect((await jsonBody(debugRes)).error.code).toBe("unauthorized");

    // Positive control: authentication still works, but only via the real
    // setup-flow session cookie on the request — the crafted principal
    // neither helps without it nor is needed with it.
    const cookie = await ensureAuth(ctx, baseDeps);
    const stillAnon = await handlePanelApi(get("/panel/api/me"), craftedSession);
    expect(stillAnon.status).toBe(401);
    await jsonBody(stillAnon);

    const authed = get("/panel/api/me");
    authed.headers.set("cookie", cookie);
    const ok = await handlePanelApi(authed, craftedSession);
    expect(ok.status).toBe(200);
    expect(await jsonBody(ok)).toMatchObject({ username: USERNAME, setupRequired: false });
  });
});

describe("panel API: devices", () => {
  it("lists devices with connection state, permissions and run counts", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const res = await api(get("/panel/api/devices"), deps);
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.devices).toHaveLength(1);
    const device = body.devices[0];
    expect(device.slug).toBe("linux-box");
    expect(device.canExecute).toBe(true);
    expect(device.permissions).toEqual(["hub.execute"]);
    expect(device.connected).toBe(true);
    expect(device.maxConcurrent).toBe(2);
    expect(device.runningCount).toBe(1);
    expect(device.queuedCount).toBe(1);
    expect(JSON.stringify(body)).not.toContain("verifier-1");
  });

  it("lists a daemon's Paseo projects as cwd suggestions and degrades to [] when unsupported", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx);
    const deps = makeDeps(ctx, services);
    await ensureAuth(ctx, deps);

    expect((await api(get("/panel/api/devices/nope/projects"), deps)).status).toBe(404);

    services.connectedIds.add(daemonId);
    ctx.fakes.sockets.setConnected(daemonId, 1);
    ctx.sql.run(
      "INSERT INTO meta (key, value) VALUES (?, ?)",
      `daemon_session_protocol:${daemonId}`,
      "session-v1",
    );

    const pending = api(get(`/panel/api/devices/${daemonId}/projects`), deps);
    let requestId: string | null = null;
    for (let attempt = 0; attempt < 50 && requestId === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const frames = ctx.fakes.sockets.framesFor(daemonId);
      if (frames.length > 0) {
        const parsed = JSON.parse(frames[frames.length - 1]!) as {
          message: { type: string; requestId: string };
        };
        expect(parsed.message.type).toBe("project.list.request");
        requestId = parsed.message.requestId;
      }
    }
    expect(requestId).not.toBeNull();
    await handleFrame(
      ctx,
      daemonId,
      1,
      JSON.stringify({
        type: "session",
        message: {
          type: "project.list.response",
          payload: {
            requestId,
            projects: [
              {
                projectId: "project-1",
                projectDisplayName: "decky-music",
                projectRootPath: "/Users/jin/code/decky-music",
              },
            ],
          },
        },
      }),
    );
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await jsonBody(response)).toEqual({
      projects: [{ id: "project-1", name: "decky-music", rootPath: "/Users/jin/code/decky-music" }],
    });

    ctx.sql.run(
      "UPDATE meta SET value = 'legacy' WHERE key = ?",
      `daemon_session_protocol:${daemonId}`,
    );
    const legacy = await api(get(`/panel/api/devices/${daemonId}/projects`), deps);
    expect(legacy.status).toBe(200);
    expect(await jsonBody(legacy)).toEqual({ projects: [] });
  });

  it("pairing-key create returns the one-time command; --permission only when execute is true", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const withExec = await api(
      postJson("/panel/api/devices/pairing-keys", { execute: true }),
      deps,
    );
    expect(withExec.status).toBe(200);
    const withExecBody = await jsonBody(withExec);
    expect(withExecBody.key).toBe("pairing-key-123");
    expect(withExecBody.expiresAt).toBe(ctx.now() + 600_000);
    expect(withExecBody.command).toBe(
      "paseo hub connect https://hub.test --api-key pairing-key-123 --permission hub.execute",
    );
    expect(withExecBody.command).toContain("--api-key pairing-key-123");
    expect(services.calls.enrollPermissions).toEqual([["hub.execute"]]);
    const rows = auditRows(ctx).filter((row) => row.action === "daemon.pairing_key.create");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor).toBe(USERNAME);
    expect(rows[0]?.detail ?? "").not.toContain("pairing-key-123");

    const withoutExec = await api(
      postJson("/panel/api/devices/pairing-keys", { execute: false }),
      deps,
    );
    const withoutBody = await jsonBody(withoutExec);
    expect(withoutBody.command).toContain("--api-key pairing-key-123");
    expect(withoutBody.command).not.toContain("--permission");
    expect(services.calls.enrollPermissions).toEqual([["hub.execute"], []]);
  });

  it("execute / max-concurrent / rename / revoke call services and audit with the session username", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx, { slug: "linux-box" });
    seedDaemon(ctx, { id: "daemon-2", slug: "taken-box", machine_id: "machine-2" });
    const deps = makeDeps(ctx, services);

    const exec = await api(
      postJson(`/panel/api/devices/${daemonId}/execute`, { enabled: false }),
      deps,
    );
    expect(exec.status).toBe(200);
    expect(await jsonBody(exec)).toEqual({ ok: true, deviceId: daemonId, enabled: false });
    expect(services.calls.setDaemonExecute).toEqual([[daemonId, false, USERNAME]]);

    const maxRes = await api(
      postJson(`/panel/api/devices/${daemonId}/max-concurrent`, { value: 3 }),
      deps,
    );
    expect(maxRes.status).toBe(200);
    expect(await jsonBody(maxRes)).toEqual({ ok: true, deviceId: daemonId, value: 3 });
    expect(services.calls.setDaemonMaxConcurrent).toEqual([[daemonId, 3, USERNAME]]);

    const conflict = await api(
      postJson(`/panel/api/devices/${daemonId}/rename`, { slug: "taken-box" }),
      deps,
    );
    expect(conflict.status).toBe(409);
    expect((await jsonBody(conflict)).error.code).toBe("slug_conflict");

    const rename = await api(
      postJson(`/panel/api/devices/${daemonId}/rename`, { slug: "new-box" }),
      deps,
    );
    expect(rename.status).toBe(200);
    expect(await jsonBody(rename)).toEqual({ ok: true, deviceId: daemonId, slug: "new-box" });
    expect(services.calls.renameDaemon.at(-1)).toEqual([daemonId, "new-box", USERNAME]);

    const wrongRevoke = await api(
      postJson(`/panel/api/devices/${daemonId}/revoke`, { confirmSlug: "other" }),
      deps,
    );
    expect(wrongRevoke.status).toBe(400);
    expect(services.calls.revokeDaemon).toEqual([]);

    const revoke = await api(
      postJson(`/panel/api/devices/${daemonId}/revoke`, { confirmSlug: "new-box" }),
      deps,
    );
    expect(revoke.status).toBe(200);
    expect(services.calls.revokeDaemon).toEqual([[daemonId, USERNAME]]);
    const row = ctx.sql.one<{ status: string }>(
      "SELECT status FROM daemons WHERE id = ?",
      daemonId,
    );
    expect(row?.status).toBe("revoked");

    const missing = await api(postJson("/panel/api/devices/nope/execute", { enabled: true }), deps);
    expect(missing.status).toBe(404);

    const actions = auditRows(ctx).map((entry) => entry.action);
    expect(actions).toContain("daemon.execute.set");
    expect(actions).toContain("daemon.max_concurrent.set");
    expect(actions).toContain("daemon.rename");
    expect(actions).toContain("daemon.revoke");
    expect(
      nonSetupAuditRows(ctx).every(
        (entry) => entry.actor === USERNAME || entry.actor === "me@example.com",
      ),
    ).toBe(true);
  });

  it("device queue lists queued runs and cancel rejects the run (both audited)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { runId } = seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const queueRes = await api(get("/panel/api/devices/daemon-1/queue"), deps);
    expect(queueRes.status).toBe(200);
    const queue = await jsonBody(queueRes);
    expect(queue.deviceId).toBe("daemon-1");
    expect(queue.queuedRuns.map((run: any) => run.id)).toContain("run-queued");
    expect(queue.queuedRuns.map((run: any) => run.id)).not.toContain(runId);

    const cancel = await api(postJson("/panel/api/runs/run-queued/cancel", {}), deps);
    expect(cancel.status).toBe(200);
    expect(await jsonBody(cancel)).toEqual({ ok: true, runId: "run-queued" });
    expect(services.calls.cancelQueuedRun).toEqual([["run-queued", USERNAME]]);
    expect(
      auditRows(ctx).some((row) => row.action === "run.cancel_queued" && row.actor === USERNAME),
    ).toBe(true);
  });

  it("stop cancels a live run, returns 404 for unknown and 409 conflict for already finished", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { runId } = seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const stopped = await api(postJson(`/panel/api/runs/${runId}/stop`, {}), deps);
    expect(stopped.status).toBe(200);
    expect(await jsonBody(stopped)).toEqual({ ok: true, runId });
    expect(services.calls.stopRun).toEqual([[runId, USERNAME]]);
    expect(ctx.sql.one("SELECT status, error FROM trigger_runs WHERE id = ?", runId)).toEqual({
      status: "cancelled",
      error: "stopped_by_user",
    });

    const missing = await api(postJson("/panel/api/runs/nope/stop", {}), deps);
    expect(missing.status).toBe(404);
    expect((await jsonBody(missing)).error.code).toBe("not_found");
    expect(services.calls.stopRun).toHaveLength(1);

    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = 'run-queued'");
    const finished = await api(postJson("/panel/api/runs/run-queued/stop", {}), deps);
    expect(finished.status).toBe(409);
    expect((await jsonBody(finished)).error.code).toBe("conflict");
    expect(services.calls.stopRun).toHaveLength(1);
  });
});

describe("panel API: github", () => {
  it("returns webhook URL, configured flags, installations, repositories, last sync and receipts", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedEverything(ctx, services);
    ctx.sql.run(
      "INSERT INTO meta (key, value) VALUES ('last_github_sync_result', ?)",
      JSON.stringify({ ok: true, installations: 2, repositories: 5, at: ctx.now() }),
    );
    const deps = makeDeps(ctx, services);

    const res = await api(get("/panel/api/github"), deps);
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.webhookUrl).toBe("https://hub.test/webhook");
    expect(body.webhookConfigured).toBe(true);
    expect(body.pepperConfigured).toBe(true);
    expect(body.completionConfigured).toBe(true);
    expect(body.installations[0]).toMatchObject({
      installationId: 42,
      accountLogin: "owner",
      suspended: false,
      permissions: {},
      events: ["issues", "workflow_run"],
    });
    expect(body.repositories[0]).toMatchObject({
      installationId: 42,
      repositoryId: 100,
      fullName: "owner/repo",
      enabled: true,
    });
    expect(body.lastSync).toMatchObject({ ok: true, installations: 2, repositories: 5 });
    expect(body.recentReceipts.length).toBeGreaterThanOrEqual(1);
    const text = JSON.stringify(body);
    expect(text).not.toContain("test-webhook-secret");
    expect(text).not.toContain("test-pepper");
  });

  it("sync, repository toggle and receipt replay call services and audit", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const sync = await api(postJson("/panel/api/github/sync", {}), deps);
    expect(sync.status).toBe(200);
    expect(await jsonBody(sync)).toEqual({ ok: true, installations: 2, repositories: 3 });
    expect(services.calls.syncGitHub).toBe(1);

    services.calls.syncResult = { ok: false, installations: 0, repositories: 0, error: "boom" };
    const failedSync = await api(postJson("/panel/api/github/sync", {}), deps);
    expect(failedSync.status).toBe(200);
    expect(await jsonBody(failedSync)).toMatchObject({ ok: false, error: "boom" });
    services.calls.syncResult = { ok: true, installations: 2, repositories: 3 };

    const toggle = await api(
      postJson("/panel/api/github/repositories/42/100/enabled", { enabled: false }),
      deps,
    );
    expect(toggle.status).toBe(200);
    expect(await jsonBody(toggle)).toEqual({
      ok: true,
      installationId: 42,
      repositoryId: 100,
      enabled: false,
    });
    expect(services.calls.setRepositoryEnabled).toEqual([[42, 100, false, USERNAME]]);
    const repo = ctx.sql.one<{ enabled: number }>(
      "SELECT enabled FROM github_repositories WHERE installation_id = 42",
    );
    expect(repo?.enabled).toBe(0);

    const badIds = await api(
      postJson("/panel/api/github/repositories/abc/100/enabled", { enabled: true }),
      deps,
    );
    expect(badIds.status).toBe(400);

    const replay = await api(postJson("/panel/api/receipts/receipt-1/replay", {}), deps);
    expect(replay.status).toBe(200);
    expect(await jsonBody(replay)).toEqual({ ok: true, receiptId: "receipt-1" });
    expect(services.calls.replayReceipt).toEqual(["receipt-1"]);

    const actions = auditRows(ctx).map((row) => row.action);
    expect(actions).toContain("github.sync");
    expect(actions).toContain("github.repository.enabled.set");
    expect(actions).toContain("receipt.replay");
  });

  it("unexpected handler failure returns a correlated redacted internal error", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const secret = "ghp_0123456789abcdefABCDEF0123";
    services.syncGitHub = async () => {
      throw new Error(`SQL UPDATE secrets SET token='${secret}' failed`);
    };
    const deps = makeDeps(ctx, services);

    const response = await api(postJson("/panel/api/github/sync", {}), deps);
    expect(response.status).toBe(500);
    const body = await jsonBody(response);
    expect(body.error.code).toBe("internal_error");
    expect(body.error.reference).toMatch(/^[0-9a-f]{16}$/u);
    expect(body.error.message).toContain(`quote reference ${body.error.reference}`);
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(body)).not.toContain("SQL UPDATE");

    const log = ctx.fakes.logs.find((entry) => entry.event === "panel_api.handler_error");
    expect(log).toBeDefined();
    expect(log?.level).toBe("error");
    expect(log?.fields?.["reference"]).toBe(body.error.reference);
    expect(log?.fields?.["failureKind"]).toBe("internal");
    expect(log?.fields?.["path"]).toBe("/panel/api/github/sync");
    expect(JSON.stringify(log?.fields)).not.toContain(secret);
  });

  it("unexpected session-resolution failure returns a correlated redacted internal error", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const secret = "ghp_0123456789abcdefABCDEF0123";
    const originalOne = ctx.sql.one;
    ctx.sql.one = <T = Record<string, SqlValue>>(
      query: string,
      ...bindings: SqlValue[]
    ): T | undefined => {
      if (query.includes("FROM sessions")) {
        throw new Error(`SQL SELECT sessions WHERE token='${secret}' failed`);
      }
      return originalOne<T>(query, ...bindings);
    };
    const deps = makeDeps(ctx, services);
    const request = get("/panel/api/me");
    request.headers.set("cookie", `${sessionCookieName(ctx.publicUrl)}=bogus-session`);

    const response = await handlePanelApi(request, { ...deps });
    expect(response.status).toBe(500);
    const body = await jsonBody(response);
    expect(body.error.code).toBe("internal_error");
    expect(body.error.reference).toMatch(/^[0-9a-f]{16}$/u);
    expect(body.error.message).toContain(`quote reference ${body.error.reference}`);
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(body)).not.toContain("SQL SELECT");

    const log = ctx.fakes.logs.find((entry) => entry.event === "panel_api.handler_error");
    expect(log).toBeDefined();
    expect(log?.level).toBe("error");
    expect(log?.fields?.["reference"]).toBe(body.error.reference);
    expect(log?.fields?.["failureKind"]).toBe("internal");
    expect(log?.fields?.["path"]).toBe("/panel/api/me");
    expect(JSON.stringify(log?.fields)).not.toContain(secret);
  });

  it("unexpected forbidden failure has fixed copy and no user-facing reference", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    services.syncGitHub = async () => {
      throw new UpstreamFailure("permission denied by GitHub", "forbidden");
    };
    const deps = makeDeps(ctx, services);

    const response = await api(postJson("/panel/api/github/sync", {}), deps);
    expect(response.status).toBe(500);
    const body = await jsonBody(response);
    expect(body.error).toEqual({
      code: "internal_error",
      message: "upstream permission denied",
    });

    const log = ctx.fakes.logs.find((entry) => entry.event === "panel_api.handler_error");
    expect(log?.level).toBe("warn");
    expect(log?.fields?.["failureKind"]).toBe("forbidden");
    expect(typeof log?.fields?.["reference"]).toBe("string");
  });
});

describe("panel API: configs", () => {
  it("starter, list, detail, revision, diff and export happy paths", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const starter = await api(get("/panel/api/configs/starter"), deps);
    expect(starter.status).toBe(200);
    const starterBody = await jsonBody(starter);
    expect(starterBody.yaml).toContain("mode: bypassPermissions");
    expect(starterBody.yaml).toContain("${{ paseo.prompt }}");
    expect(starterBody.yaml).toContain("contents: write");
    expect(starterBody.yaml).toContain("Device slug copied from the Devices page");

    const zhStarterRequest = get("/panel/api/configs/starter");
    zhStarterRequest.headers.set("x-forge-locale", "zh-CN");
    const zhStarter = await api(zhStarterRequest, deps);
    expect(zhStarter.status).toBe(200);
    const zhStarterBody = await jsonBody(zhStarter);
    expect(zhStarterBody.yaml).toContain("配对后从「设备」页复制的设备 slug");
    expect(zhStarterBody.yaml).toContain("${{ paseo.prompt }}");

    const { projectId } = seedProject(ctx, "version one prompt");
    const second = saveConfig(ctx, {
      yaml: yamlWithPrompt("version two prompt"),
      author: "me@example.com",
      baseVersion: 1,
      projectId,
    });
    expect(second.ok).toBe(true);

    const list = await api(get("/panel/api/configs"), deps);
    const listBody = await jsonBody(list);
    expect(listBody.projects).toHaveLength(1);
    expect(listBody.projects[0]).toMatchObject({
      id: projectId,
      repo: "owner/repo",
      activeVersion: 2,
    });
    expect(listBody.projects[0].updatedAt).toBe(ctx.now());

    const detail = await api(get(`/panel/api/configs/${projectId}`), deps);
    const detailBody = await jsonBody(detail);
    expect(detailBody.activeVersion).toBe(2);
    expect(detailBody.activeYaml).toContain("version two prompt");
    expect(detailBody.revisions.map((rev: any) => rev.version)).toEqual([1, 2]);
    expect(detailBody.revisions[0].yaml).toBeUndefined();

    const revision = await api(get(`/panel/api/configs/${projectId}/revisions/1`), deps);
    const revisionBody = await jsonBody(revision);
    expect(revisionBody.version).toBe(1);
    expect(revisionBody.yaml).toContain("version one prompt");

    const missingRevision = await api(get(`/panel/api/configs/${projectId}/revisions/99`), deps);
    expect(missingRevision.status).toBe(404);
    const badRevision = await api(get(`/panel/api/configs/${projectId}/revisions/abc`), deps);
    expect(badRevision.status).toBe(404);

    const diffRes = await api(get(`/panel/api/configs/${projectId}/diff?from=1&to=2`), deps);
    const diffBody = await jsonBody(diffRes);
    expect(diffBody.fromVersion).toBe(1);
    expect(diffBody.toVersion).toBe(2);
    expect(
      diffBody.lines.some(
        (line: any) => line.op === "-" && line.line.includes("version one prompt"),
      ),
    ).toBe(true);
    expect(
      diffBody.lines.some(
        (line: any) => line.op === "+" && line.line.includes("version two prompt"),
      ),
    ).toBe(true);

    const diffDefault = await api(get(`/panel/api/configs/${projectId}/diff?from=1`), deps);
    expect((await jsonBody(diffDefault)).toVersion).toBe(2);

    const exportRes = await api(get(`/panel/api/configs/${projectId}/export`), deps);
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("content-type")).toContain("text/yaml");
    expect(exportRes.headers.get("content-disposition")).toContain("attachment");
    expect(exportRes.headers.get("content-disposition")).toContain("owner-repo-v2.yml");
    expect(await exportRes.text()).toContain("version two prompt");
    expectSecurityHeaders(exportRes);
  });

  it("validate reports errors/warnings without saving; save creates versions", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const badValidate = await api(
      postJson("/panel/api/configs/validate", { yaml: yamlWithoutAllowlist() }),
      deps,
    );
    expect(badValidate.status).toBe(200);
    const badBody = await jsonBody(badValidate);
    expect(badBody.ok).toBe(false);
    expect(badBody.errors[0].path).toEqual(["triggers", 0, "filters"]);
    expect(listProjects(ctx.sql)).toHaveLength(0);

    const goodValidate = await api(
      postJson("/panel/api/configs/validate", { yaml: yamlWithPrompt("ok prompt") }),
      deps,
    );
    const goodBody = await jsonBody(goodValidate);
    expect(goodBody).toEqual({ ok: true, errors: [], warnings: goodBody.warnings });
    expect(Array.isArray(goodBody.warnings)).toBe(true);

    const save = await api(
      postJson("/panel/api/configs/save", {
        yaml: yamlWithPrompt("first prompt"),
        baseVersion: null,
        note: "first",
      }),
      deps,
    );
    expect(save.status).toBe(200);
    const saveBody = await jsonBody(save);
    expect(saveBody.ok).toBe(true);
    expect(saveBody.version).toBe(1);
    expect(listProjects(ctx.sql)).toHaveLength(1);
    expect(
      auditRows(ctx).some((row) => row.action === "config.save" && row.actor === USERNAME),
    ).toBe(true);

    const badSave = await api(
      postJson("/panel/api/configs/save", { yaml: yamlWithoutAllowlist(), baseVersion: null }),
      deps,
    );
    expect(badSave.status).toBe(400);
    const badSaveBody = await jsonBody(badSave);
    expect(badSaveBody.error.code).toBe("validation_failed");
    expect(badSaveBody.error.details.errors[0].path).toEqual(["triggers", 0, "filters"]);
    expect(listProjects(ctx.sql)).toHaveLength(1);
  });

  it("generate calls the AI service with context, returns a draft diff and never saves", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    seedDaemon(ctx, { slug: "linux-box", name: "Linux Box" });
    const { projectId } = seedProject(ctx, "version one prompt");

    const res = await api(
      postJson("/panel/api/configs/generate", {
        description: "改一下 prompt",
        currentYaml: yamlWithPrompt("edited baseline prompt"),
        projectId,
      }),
      deps,
    );
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const body = await jsonBody(res);
    expect(body).toMatchObject({
      ok: true,
      explanation: "added a trigger",
      model: "test-config-model",
      attempts: 1,
    });
    expect(body.yaml).toContain("generated prompt");
    expect(body.warnings).toEqual(expect.any(Array));
    expect(
      body.diff.some(
        (line: any) => line.op === "-" && line.line.includes("edited baseline prompt"),
      ),
    ).toBe(true);
    expect(
      body.diff.some((line: any) => line.op === "+" && line.line.includes("generated prompt")),
    ).toBe(true);

    expect(services.calls.generateConfig).toHaveLength(1);
    const input = services.calls.generateConfig[0]!;
    expect(input.description).toBe("改一下 prompt");
    expect(input.repo).toBe("owner/repo");
    expect(input.currentYaml).toContain("edited baseline prompt");
    expect(input.daemons).toEqual([
      expect.objectContaining({ slug: "linux-box", name: "Linux Box", connected: true }),
    ]);
    expect("credential_verifier" in (input.daemons![0] as object)).toBe(false);

    // No config revision is written by generation.
    expect(getActiveConfig(ctx.sql, projectId)?.version).toBe(1);

    const row = auditRows(ctx).find((entry) => entry.action === "config.ai_generate");
    expect(row).toMatchObject({ actor: USERNAME, action: "config.ai_generate", target: projectId });
    expect(row?.detail).toContain("test-config-model");
    expect(row?.detail).not.toContain("改一下 prompt");
    expect(row?.detail).not.toContain("generated prompt");
  });

  it("generate uses the active YAML when currentYaml is omitted and rejects unknown projects", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const { projectId } = seedProject(ctx, "active baseline prompt");

    const res = await api(
      postJson("/panel/api/configs/generate", { description: "tweak", projectId }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(services.calls.generateConfig[0]?.currentYaml).toContain("active baseline prompt");

    const missing = await api(
      postJson("/panel/api/configs/generate", {
        description: "tweak",
        projectId: "no-such-project",
      }),
      deps,
    );
    expect(missing.status).toBe(404);
    expect(services.calls.generateConfig).toHaveLength(1);
  });

  it("generate validates input, surfaces service failures, and rate-limits per account", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const empty = await api(postJson("/panel/api/configs/generate", { description: "   " }), deps);
    expect(empty.status).toBe(400);
    expect(services.calls.generateConfig).toHaveLength(0);

    services.generateConfigResult = {
      ok: false,
      error: "AI generated invalid config",
      attempts: 2,
      issues: [{ path: ["triggers", 0, "filters"], message: "allowlist required" }],
    };
    const failed = await api(
      postJson("/panel/api/configs/generate", { description: "make a trigger" }),
      deps,
    );
    expect(failed.status).toBe(502);
    const failedBody = await jsonBody(failed);
    expect(failedBody.error.code).toBe("config_generation_failed");
    expect(failedBody.error.details.issues[0].message).toBe("allowlist required");
    expect(
      auditRows(ctx).some(
        (row) => row.action === "config.ai_generate" && row.detail?.includes('"ok":false'),
      ),
    ).toBe(true);

    services.generateConfigResult = {
      ok: true,
      yaml: yamlWithPrompt("generated prompt"),
      explanation: "ok",
      model: "test-config-model",
      attempts: 1,
    };
    for (let i = 0; i < 4; i += 1) {
      const res = await api(
        postJson("/panel/api/configs/generate", { description: `req ${i}` }),
        deps,
      );
      expect(res.status).toBe(200);
    }
    // 1 failed + 4 successful calls already used the 5/min account bucket.
    const limited = await api(
      postJson("/panel/api/configs/generate", { description: "one too many" }),
      deps,
    );
    expect(limited.status).toBe(429);
    expect((await jsonBody(limited)).error.code).toBe("rate_limited");
  });

  it("stale baseVersion save returns 409 with the conflict diff and saves nothing", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const { projectId } = seedProject(ctx, "current prompt line");
    const second = saveConfig(ctx, {
      yaml: yamlWithPrompt("second current prompt"),
      author: "me@example.com",
      baseVersion: 1,
      projectId,
    });
    expect(second.ok).toBe(true);

    const res = await api(
      postJson("/panel/api/configs/save", {
        yaml: yamlWithPrompt("stale-user-text here"),
        baseVersion: 1,
        note: "stale edit",
        projectId,
      }),
      deps,
    );
    expect(res.status).toBe(409);
    expectSecurityHeaders(res);
    const body = await jsonBody(res);
    expect(body.error.code).toBe("conflict");
    expect(body.conflict.currentVersion).toBe(2);
    expect(body.conflict.currentYaml).toContain("second current prompt");
    expect(
      body.conflict.diff.some(
        (line: any) => line.op === "+" && line.line.includes("stale-user-text here"),
      ),
    ).toBe(true);
    expect(
      body.conflict.diff.some(
        (line: any) => line.op === "-" && line.line.includes("second current prompt"),
      ),
    ).toBe(true);
    expect(body.error.details.conflict).toEqual(body.conflict);
    expect(getActiveConfig(ctx.sql, projectId)?.version).toBe(2);
  });

  it("activate copies an old revision into a new active version", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const { projectId } = seedProject(ctx, "activated prompt");
    saveConfig(ctx, {
      yaml: yamlWithPrompt("newer prompt"),
      author: "me@example.com",
      baseVersion: 1,
      projectId,
    });

    const res = await api(
      postJson(`/panel/api/configs/${projectId}/activate`, { version: 1 }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(await jsonBody(res)).toEqual({ ok: true, projectId, version: 3, sourceVersion: 1 });
    const active = getActiveConfig(ctx.sql, projectId);
    expect(active?.version).toBe(3);
    expect(active?.config.triggers[0]?.steps[0]?.prompt).toEqual([
      { kind: "text", value: "activated prompt" },
    ]);
    expect(
      auditRows(ctx).some((row) => row.action === "config.activate" && row.actor === USERNAME),
    ).toBe(true);

    const missing = await api(
      postJson(`/panel/api/configs/${projectId}/activate`, { version: 99 }),
      deps,
    );
    expect(missing.status).toBe(404);
  });
});

describe("panel API: simulator, activity, inbox, system, audit", () => {
  it("simulate forwards event/payload/yaml/callAi (empty yaml omitted) and returns the result", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const res = await api(
      postJson("/panel/api/simulate", {
        eventName: "github.issue_comment_created",
        payload: { action: "created", issue: { number: 3 } },
        yaml: "",
        callAi: true,
      }),
      deps,
    );
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.result.matched).toBe(true);
    expect(body.result.perTrigger[0].reason).toBe("pattern ok");
    expect(services.calls.simulate).toHaveLength(1);
    const input = services.calls.simulate[0] as NonNullable<
      (typeof services.calls.simulate)[number]
    >;
    expect(input.eventName).toBe("github.issue_comment_created");
    expect(input.payload).toEqual({ action: "created", issue: { number: 3 } });
    expect(input.callAi).toBe(true);
    expect("yaml" in input).toBe(false);
    // Simulating is read-only: no audit row (setup enrolment aside).
    expect(nonSetupAuditRows(ctx)).toHaveLength(0);
  });

  it("receipt detail loads the payload for the simulator and 404s when missing", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedReceipt(ctx, { id: "receipt-load" });
    const deps = makeDeps(ctx, services);

    const res = await api(get("/panel/api/receipts/receipt-load"), deps);
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.id).toBe("receipt-load");
    expect(body.eventName).toBe("github.issue_comment_created");
    expect(body.payload).toEqual({
      action: "created",
      issue: { number: 7, title: "Seeded issue" },
    });

    const missing = await api(get("/panel/api/receipts/nope"), deps);
    expect(missing.status).toBe(404);
  });

  it("receipts list is newest-first and cursor-paginates (simulator picker)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const baseAt = ctx.now();
    for (let i = 0; i < 3; i += 1) {
      seedReceipt(ctx, { id: `receipts-page-${i}`, received_at: baseAt + i * 1000 });
    }
    const deps = makeDeps(ctx, services);

    const page1Res = await api(get("/panel/api/receipts?limit=2"), deps);
    expect(page1Res.status).toBe(200);
    const page1 = await jsonBody(page1Res);
    expect(page1.receipts.map((r: any) => r.id)).toEqual(["receipts-page-2", "receipts-page-1"]);
    expect(page1.receipts[0]).toMatchObject({
      eventName: "github.issue_comment_created",
      repositoryFullName: "owner/repo",
      status: "processed",
    });
    expect(typeof page1.nextCursor).toBe("string");
    expectSecurityHeaders(page1Res);

    const page2Res = await api(
      get(`/panel/api/receipts?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`),
      deps,
    );
    const page2 = await jsonBody(page2Res);
    expect(page2.receipts.map((r: any) => r.id)).toEqual(["receipts-page-0"]);
    expect(page2.nextCursor).toBeNull();

    // Secret-free snapshot: no signature_hash or credential-shaped keys.
    expectNoSecretKeys(page1);
    expect(JSON.stringify(page1)).not.toContain("sig-receipts-page-2");
  });

  it("runs list filters by status/repo; run detail has routing, steps and executions", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { runId } = seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const all = await api(get("/panel/api/runs"), deps);
    const allBody = await jsonBody(all);
    expect(allBody.runs.length).toBe(2);
    expect(allBody.nextCursor).toBeNull();

    const running = await api(get("/panel/api/runs?status=running"), deps);
    const runningBody = await jsonBody(running);
    expect(runningBody.runs.map((run: any) => run.id)).toEqual([runId]);

    const otherRepo = await api(get("/panel/api/runs?repo=other/repo"), deps);
    expect((await jsonBody(otherRepo)).runs).toEqual([]);

    const badStatus = await api(get("/panel/api/runs?status=bogus"), deps);
    expect(badStatus.status).toBe(400);

    const detailRes = await api(get(`/panel/api/runs/${runId}`), deps);
    expect(detailRes.status).toBe(200);
    const detail = await jsonBody(detailRes);
    expect(detail.run.id).toBe(runId);
    expect(detail.run.prompt).toBe("fix it please");
    expect(detail.run.queuedNoticeSent).toBe(false);
    expect(detail.routing).toMatchObject({
      source: "explicit",
      daemonSlug: "linux-box",
      environment: "linux",
    });
    // Timeline anchors: execution created at dispatch, step running
    // transition at updated_at, not finished while the run is running.
    expect(detail.run.dispatchedAt).toBe(ctx.now());
    expect(detail.run.startedAt).toBe(ctx.now());
    expect(detail.run.finishedAt).toBeNull();
    expect(detail.stepRuns[0]).toMatchObject({ ordinal: 0, stepId: "fix", executionId: "exec-1" });
    expect(detail.executions[0]).toMatchObject({
      id: "exec-1",
      daemonId: "daemon-1",
      agentId: "agent-123",
    });

    const missing = await api(get("/panel/api/runs/nope"), deps);
    expect(missing.status).toBe(404);
  });

  it("run detail exposes paseoLink and strict launch flags per execution, never raw machine_id", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { runId } = seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);
    const now = ctx.now();

    const noMachine = seedDaemon(ctx, {
      id: "daemon-no-machine",
      slug: "no-machine",
      machine_id: "temporary-machine",
    });
    ctx.sql.run("UPDATE daemons SET machine_id = NULL WHERE id = ?", noMachine);
    const badMachine = seedDaemon(ctx, {
      id: "daemon-bad-machine",
      slug: "bad-machine",
      machine_id: "temporary-machine",
    });
    ctx.sql.run("UPDATE daemons SET machine_id = ? WHERE id = ?", "bad id/../", badMachine);

    const insertExecution = (
      id: string,
      daemonId: string,
      agentId: string | null,
      launchIntent: string,
      createdAt: number,
    ) => {
      ctx.sql.run(
        "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, " +
          "launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
          "VALUES (?, ?, 'step-1', ?, 'succeeded', ?, NULL, ?, 'hash', ?, ?, ?)",
        id,
        runId,
        daemonId,
        agentId,
        launchIntent,
        now + 3_600_000,
        createdAt,
        createdAt,
      );
    };
    insertExecution(
      "exec-flags",
      "daemon-1",
      "agent-456",
      JSON.stringify({
        autoArchive: true,
        background: true,
        plainField: "INTENT_PLAIN_CANARY",
        env: { TOKEN: "INTENT_ENV_CANARY" },
      }),
      now + 10,
    );
    insertExecution(
      "exec-nonbool",
      "daemon-1",
      "agent-789",
      JSON.stringify({
        autoArchive: "true",
        background: 1,
        plainField: "INTENT_NONBOOL_CANARY",
      }),
      now + 20,
    );
    insertExecution("exec-no-agent", "daemon-1", null, "{}", now + 30);
    insertExecution("exec-no-machine", noMachine, "agent-2", "{}", now + 40);
    insertExecution("exec-missing-daemon", "missing-daemon", "agent-3", "{}", now + 50);
    insertExecution("exec-bad-machine", badMachine, "agent-4", "{}", now + 60);
    insertExecution("exec-bad-intent", "daemon-1", "agent-5", "not-json", now + 70);

    const res = await api(get(`/panel/api/runs/${runId}`), deps);
    expect(res.status).toBe(200);
    const detail = await jsonBody(res);
    const byId = Object.fromEntries(
      detail.executions.map((execution: any) => [execution.id, execution]),
    );

    expect(byId["exec-1"]).toMatchObject({
      paseoLink: "paseo://h/machine-1/agent/agent-123",
      autoArchive: false,
      background: false,
    });
    expect(byId["exec-flags"]).toMatchObject({
      paseoLink: "paseo://h/machine-1/agent/agent-456",
      autoArchive: true,
      background: true,
    });
    expect(byId["exec-nonbool"]).toMatchObject({
      paseoLink: "paseo://h/machine-1/agent/agent-789",
      autoArchive: false,
      background: false,
    });
    expect(byId["exec-no-agent"].paseoLink).toBeNull();
    expect(byId["exec-no-machine"].paseoLink).toBeNull();
    expect(byId["exec-missing-daemon"].paseoLink).toBeNull();
    expect(byId["exec-bad-machine"].paseoLink).toBeNull();
    expect(byId["exec-bad-intent"]).toMatchObject({
      paseoLink: "paseo://h/machine-1/agent/agent-5",
      autoArchive: false,
      background: false,
    });

    const detailText = JSON.stringify(detail);
    expect(detailText).not.toContain("INTENT_PLAIN_CANARY");
    expect(detailText).not.toContain("INTENT_ENV_CANARY");
    expect(detailText).not.toContain("INTENT_NONBOOL_CANARY");
    expect(detailText).not.toMatch(/"(?:machine_id|machineId)"/);

    // Run list stays link-free; devices never carry the raw machine_id.
    const list = await jsonBody(await api(get("/panel/api/runs"), deps));
    for (const run of list.runs) {
      expect(run.paseoLink).toBeUndefined();
      expect(run.autoArchive).toBeUndefined();
      expect(JSON.stringify(run)).not.toContain("paseoLink");
    }
    const devicesText = JSON.stringify(await jsonBody(await api(get("/panel/api/devices"), deps)));
    expect(devicesText).not.toContain("machine-1");
    expect(devicesText).not.toMatch(/"(?:machine_id|machineId)"/);
  });

  it("run detail reports sentPrompt states per execution without exposing unsent or launch_intent data", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const { runId } = seedEverything(ctx, services);
    const now = ctx.now();
    // exec-1 (from seedEverything): no _promptSent; even a stored value must
    // not be exposed until it was actually sent.
    ctx.sql.run(
      "UPDATE executions SET sent_prompt = ? WHERE id = 'exec-1'",
      JSON.stringify({
        prefix: "NOT_SENT_CANARY_PREFIX",
        step: "NOT_SENT_CANARY_STEP",
        suffix: "NOT_SENT_CANARY_SUFFIX",
      }),
    );
    const insertExecution = (
      id: string,
      launchIntent: Record<string, unknown>,
      sentPrompt: string | null,
      offset: number,
    ) => {
      ctx.sql.run(
        "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, " +
          "launch_intent, completion_token_hash, hard_deadline_at, sent_prompt, created_at, updated_at) " +
          "VALUES (?, ?, 'step-1', 'daemon-1', 'running', NULL, NULL, ?, 'hash', ?, ?, ?, ?)",
        id,
        runId,
        JSON.stringify(launchIntent),
        now + 3_600_000,
        sentPrompt,
        now + offset,
        now + offset,
      );
    };
    insertExecution(
      "exec-sent",
      { _promptSent: true, env: { TOKEN: "LAUNCH_INTENT_CANARY" } },
      JSON.stringify({ prefix: "pre:", step: "step body", suffix: "\n\nsuffix" }),
      1,
    );
    insertExecution("exec-no-record-null", { _promptSent: true }, null, 2);
    insertExecution(
      "exec-no-record-invalid",
      { _promptSent: true },
      JSON.stringify({ prefix: "pre", step: 42, suffix: "x" }),
      3,
    );

    const detail = await jsonBody(await api(get(`/panel/api/runs/${runId}`), deps));
    const byId = Object.fromEntries(
      detail.executions.map((execution: any) => [execution.id, execution]),
    );
    expect(byId["exec-1"].sentPrompt).toEqual({ status: "not_sent" });
    expect(byId["exec-sent"].sentPrompt).toEqual({
      status: "sent",
      prefix: "pre:",
      step: "step body",
      suffix: "\n\nsuffix",
    });
    expect(byId["exec-no-record-null"].sentPrompt).toEqual({ status: "no_record" });
    expect(byId["exec-no-record-invalid"].sentPrompt).toEqual({ status: "no_record" });
    const detailText = JSON.stringify(detail);
    expect(detailText).not.toContain("NOT_SENT_CANARY");
    expect(detailText).not.toContain("LAUNCH_INTENT_CANARY");
    expect(detailText).not.toContain("completion-hash-should-not-leak");

    // Run list payloads stay unchanged (no sentPrompt).
    const list = await jsonBody(await api(get("/panel/api/runs"), deps));
    for (const run of list.runs) {
      expect(run.sentPrompt).toBeUndefined();
      expect(JSON.stringify(run)).not.toContain("sentPrompt");
    }
  });

  it("run detail exposes trigger source metadata and the configured/dispatched agent model", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const saved = saveConfig(ctx, {
      yaml: stringify({
        repo: "owner/repo",
        environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
        triggers: [
          {
            name: "fix",
            on: "github.issue_comment_created",
            max_runtime: "2h",
            filters: { pattern: "@forge", from_users: ["me"] },
            steps: [
              {
                id: "fix",
                environment: "linux",
                max_runtime: "1h",
                idle_timeout: "10m",
                agent: { provider: "claude", model: "sonnet", mode: "bypassPermissions" },
                prompt: [{ text: "fix it" }],
              },
            ],
          },
        ],
      }),
      author: USERNAME,
      baseVersion: null,
    });
    if (!saved.ok) throw new Error("seed project failed");
    const receiptId = seedReceipt(ctx, {
      id: "receipt-source",
      event_name: "issue_comment",
      sender_login: "alice",
    });
    const runId = seedRun(ctx, {
      id: "run-source",
      receipt_id: receiptId,
      project_id: saved.projectId,
      item_number: 42,
      comment_id: 12345,
    });
    ctx.sql.run(
      "UPDATE trigger_runs SET context = ? WHERE id = ?",
      JSON.stringify({
        repo: "owner/repo",
        number: 42,
        title: "Widget breaks on Windows",
        url: "https://github.com/owner/repo/issues/42",
        actor: "alice",
        headSha: null,
        labels: ["bug", "windows"],
        isPullRequest: false,
        contextText: "Title: Widget breaks on Windows",
      }),
      runId,
    );
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
        "VALUES ('step-source', ?, 0, 'fix', 'exec-source', 'running', ?, ?)",
      runId,
      ctx.now(),
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-source', ?, 'step-source', 'daemon-1', 'running', 'agent-9', 'ws-9', ?, 'hash', ?, ?, ?)",
      runId,
      JSON.stringify({
        agent: {
          provider: "codex",
          model: "gpt-5",
          mode: "auto",
          thinkingOptionId: "high",
          options: { secret: "agent-options-secret" },
        },
        env: { TOKEN: "launch-env-secret" },
      }),
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );

    const detail = await jsonBody(await api(get(`/panel/api/runs/${runId}`), deps));
    expect(detail.trigger).toEqual({
      eventName: "issue_comment",
      action: "created",
      senderLogin: "alice",
      receivedAt: ctx.now(),
      itemType: "issue",
      itemNumber: 42,
      title: "Widget breaks on Windows",
      url: "https://github.com/owner/repo/issues/42",
      actor: "alice",
      labels: ["bug", "windows"],
      headSha: null,
      isPullRequest: false,
    });
    expect(detail.stepRuns[0].agent).toEqual({
      provider: "claude",
      model: "sonnet",
      mode: "bypassPermissions",
      thinkingOptionId: null,
    });
    expect(detail.executions[0].agent).toEqual({
      provider: "codex",
      model: "gpt-5",
      mode: "auto",
      thinkingOptionId: "high",
    });
    expect(JSON.stringify(detail)).not.toContain("agent-options-secret");
    expect(JSON.stringify(detail)).not.toContain("launch-env-secret");

    ctx.sql.run(
      "UPDATE executions SET launch_intent = ? WHERE id = 'exec-source'",
      JSON.stringify({ runId, stepRunId: "step-source", stepId: "fix" }),
    );
    const undispatchedDetail = await jsonBody(await api(get(`/panel/api/runs/${runId}`), deps));
    expect(undispatchedDetail.stepRuns[0].agent).toEqual({
      provider: "claude",
      model: "sonnet",
      mode: "bypassPermissions",
      thinkingOptionId: null,
    });
    expect(undispatchedDetail.executions[0].agent).toBeNull();
  });

  it("inbox lists dropped receipts; system returns checklist, last sync and counts", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const inboxRes = await api(get("/panel/api/inbox"), deps);
    const inbox = await jsonBody(inboxRes);
    expect(inbox.receipts).toHaveLength(1);
    expect(inbox.receipts[0]).toMatchObject({
      id: "receipt-dropped",
      dropReason: "no matching trigger",
      senderLogin: "stranger",
    });
    expect(inbox.nextCursor).toBeNull();

    const systemRes = await api(get("/panel/api/system"), deps);
    const system = await jsonBody(systemRes);
    expect(Array.isArray(system.checklist)).toBe(true);
    expect(system.checklist.some((item: any) => item.label.includes("Webhook"))).toBe(true);
    expect(system.checklist.some((item: any) => item.label.includes("PUBLIC_URL"))).toBe(true);
    expect(system.lastSync).toBeNull();
    expect(system.counts.daemons).toBe(1);
    expect(system.counts.receipts).toBe(2);
    expect(system.counts.enrollments).toBe(0);
    expect(system.counts.pairings).toBe(0);
    expect(system.counts.leases).toBe(0);
  });

  it("audit log filters by action substring", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedDaemon(ctx);
    const deps = makeDeps(ctx, services);
    await api(postJson("/panel/api/devices/daemon-1/execute", { enabled: false }), deps);
    audit(ctx, "me@example.com", "config.save", "proj-1", { version: 1 });

    const all = await api(get("/panel/api/audit"), deps);
    const allBody = await jsonBody(all);
    // Aside from the harness's one-time setup enrolment rows, exactly the
    // two rows this test wrote are present, newest first.
    const nonSetup = (allBody.audit as any[]).filter(
      (row) => !String(row.action).startsWith("auth.setup"),
    );
    expect(nonSetup).toHaveLength(2);
    expect(nonSetup[0].actor).toBe("me@example.com");

    const filtered = await api(get("/panel/api/audit?action=daemon.execute"), deps);
    const filteredBody = await jsonBody(filtered);
    expect(filteredBody.audit).toHaveLength(1);
    expect(filteredBody.audit[0]).toMatchObject({
      actor: USERNAME,
      action: "daemon.execute.set",
      target: "daemon-1",
    });
  });
});

describe("panel API: CSRF gate (§2)", () => {
  const variants: Array<[string, (path: string) => Request]> = [
    [
      "missing x-forge-csrf header",
      (path) =>
        postRaw(path, JSON.stringify({ enabled: false }), {
          "content-type": "application/json",
          Origin: BASE,
        }),
    ],
    [
      "cross-site Origin",
      (path) =>
        postRaw(path, JSON.stringify({ enabled: false }), {
          "content-type": "application/json",
          "x-forge-csrf": "1",
          Origin: "https://evil.example",
        }),
    ],
    [
      "application/x-www-form-urlencoded content type",
      (path) =>
        postRaw(path, "enabled=false", {
          "content-type": "application/x-www-form-urlencoded",
          "x-forge-csrf": "1",
          Origin: BASE,
        }),
    ],
    [
      "text/plain content type",
      (path) =>
        postRaw(path, JSON.stringify({ enabled: false }), {
          "content-type": "text/plain",
          "x-forge-csrf": "1",
          Origin: BASE,
        }),
    ],
  ];

  for (const [label, makeRequest] of variants) {
    it(`mutation with ${label} is 403 with no DB change`, async () => {
      const ctx = makeTestContext();
      const services = makeFakeServices(ctx);
      const daemonId = seedDaemon(ctx);
      const deps = makeDeps(ctx, services);
      const before = ctx.sql.one<{ permissions: string }>(
        "SELECT permissions FROM daemons WHERE id = ?",
        daemonId,
      );

      const res = await api(makeRequest(`/panel/api/devices/${daemonId}/execute`), deps);
      expect(res.status).toBe(403);
      const body = await jsonBody(res);
      expect(body.error.code).toBe("csrf_failed");
      expectSecurityHeaders(res);
      expect(services.calls.setDaemonExecute).toEqual([]);
      const after = ctx.sql.one<{ permissions: string }>(
        "SELECT permissions FROM daemons WHERE id = ?",
        daemonId,
      );
      expect(after?.permissions).toBe(before?.permissions);
      expect(nonSetupAuditRows(ctx)).toHaveLength(0);
    });
  }

  it("CSRF gate also protects pairing-key creation (no key minted)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const res = await api(
      postRaw("/panel/api/devices/pairing-keys", JSON.stringify({ execute: true }), {
        "content-type": "application/json",
        Origin: BASE,
      }),
      deps,
    );
    expect(res.status).toBe(403);
    expect(services.calls.pairingCount).toBe(0);
    expect(nonSetupAuditRows(ctx)).toHaveLength(0);
  });
});

describe("panel API: validation & body limits (§2)", () => {
  it("invalid JSON is a 400 with no internals in the body", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedDaemon(ctx);
    const deps = makeDeps(ctx, services);
    const res = await api(
      postRaw("/panel/api/devices/daemon-1/execute", "{not json", validMutationHeaders()),
      deps,
    );
    expect(res.status).toBe(400);
    const text = await res.text();
    const body = JSON.parse(text) as any;
    expect(body.error.code).toBe("invalid_json");
    expect(text).not.toMatch(/\n\s+at\s|SELECT\s|verifier-1|test-.*secret/i);
    expectSecurityHeaders(res);
  });

  it("strict zod validation rejects unknown fields and wrong types with 400", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedDaemon(ctx);
    const deps = makeDeps(ctx, services);

    const unknownField = await api(
      postJson("/panel/api/devices/pairing-keys", { execute: true, extra: 1 }),
      deps,
    );
    expect(unknownField.status).toBe(400);
    expect((await jsonBody(unknownField)).error.code).toBe("validation_failed");
    expect(services.calls.pairingCount).toBe(0);

    const wrongType = await api(
      postJson("/panel/api/devices/daemon-1/execute", { enabled: "yes" }),
      deps,
    );
    expect(wrongType.status).toBe(400);
    expect(services.calls.setDaemonExecute).toEqual([]);

    const badSlug = await api(
      postJson("/panel/api/devices/daemon-1/rename", { slug: "Bad Slug!" }),
      deps,
    );
    expect(badSlug.status).toBe(400);
    expect(services.calls.renameDaemon).toEqual([]);

    const tooBig = await api(
      postJson("/panel/api/devices/daemon-1/max-concurrent", { value: 101 }),
      deps,
    );
    expect(tooBig.status).toBe(400);
    const fractional = await api(
      postJson("/panel/api/devices/daemon-1/max-concurrent", { value: 1.5 }),
      deps,
    );
    expect(fractional.status).toBe(400);

    const missingPayload = await api(
      postJson("/panel/api/simulate", { eventName: "github.issue_comment_created", callAi: true }),
      deps,
    );
    expect(missingPayload.status).toBe(400);
    expect(services.calls.simulate).toEqual([]);
  });

  it("oversized bodies are 413 per route limit (64 KiB default, 256 KiB config, 1 MiB simulate)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const bigDefault = await api(
      postRaw(
        "/panel/api/devices/pairing-keys",
        JSON.stringify({ execute: true, pad: "x".repeat(70_000) }),
        validMutationHeaders(),
      ),
      deps,
    );
    expect(bigDefault.status).toBe(413);
    expect((await jsonBody(bigDefault)).error.code).toBe("payload_too_large");
    expectSecurityHeaders(bigDefault);
    expect(services.calls.pairingCount).toBe(0);

    const bigConfig = await api(
      postRaw(
        "/panel/api/configs/validate",
        JSON.stringify({ yaml: "y".repeat(300_000) }),
        validMutationHeaders(),
      ),
      deps,
    );
    expect(bigConfig.status).toBe(413);

    const bigSimulate = await api(
      postRaw(
        "/panel/api/simulate",
        JSON.stringify({
          eventName: "github.issue_comment_created",
          payload: "z".repeat(1_100_000),
          callAi: false,
        }),
        validMutationHeaders(),
      ),
      deps,
    );
    expect(bigSimulate.status).toBe(413);
    expect(services.calls.simulate).toEqual([]);
  });

  it("a config body over the 64 KiB default but under 256 KiB is accepted", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const res = await api(
      postJson("/panel/api/configs/validate", { yaml: yamlWithPrompt("p".repeat(70_000)) }),
      deps,
    );
    expect(res.status).toBe(200);
    expect((await jsonBody(res)).ok).toBe(true);
  });
});

describe("panel API: secret-free snapshots (§2)", () => {
  it("devices/github/runs/system/overview/inbox/audit/configs expose no credential-shaped keys or values", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { projectId, runId } = seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const paths = [
      "/panel/api/overview",
      "/panel/api/devices",
      "/panel/api/github",
      "/panel/api/runs",
      `/panel/api/runs/${runId}`,
      "/panel/api/inbox",
      "/panel/api/system",
      "/panel/api/audit",
      "/panel/api/configs",
      `/panel/api/configs/${projectId}`,
      `/panel/api/configs/${projectId}/revisions/1`,
    ];
    for (const path of paths) {
      const res = await api(get(path), deps);
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expectNoSecretKeys(JSON.parse(text) as unknown);
      expect(text, path).not.toContain("verifier-1");
      expect(text, path).not.toContain("test-webhook-secret");
      expect(text, path).not.toContain("test-pepper");
      expect(text, path).not.toContain("test-completion-secret");
      expect(text, path).not.toContain("launch-should-not-leak");
      expect(text, path).not.toContain("completion-hash-should-not-leak");
      expect(text, path).not.toContain("review-dedup-");
      expect(text, path).not.toContain("sig-receipt-1");
    }
  });

  it("the pairing-key create response is the only one carrying a key field", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const res = await api(postJson("/panel/api/devices/pairing-keys", { execute: true }), deps);
    const body = await jsonBody(res);
    expect(collectKeys(body)).toContain("key");
    expect(body.command).toContain("--api-key pairing-key-123");
  });
});

describe("panel API: pagination", () => {
  it("runs default to 50 per page and follow the cursor to the end", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const baseAt = ctx.now();
    for (let i = 0; i < 60; i += 1) {
      seedRun(ctx, {
        id: `run-${String(i).padStart(3, "0")}`,
        receipt_id: `receipt-page-${i}`,
        created_at: baseAt + i * 1000,
      });
    }

    const page1Res = await api(get("/panel/api/runs"), deps);
    const page1 = await jsonBody(page1Res);
    expect(page1.runs).toHaveLength(50);
    expect(page1.runs[0].id).toBe("run-059");
    expect(typeof page1.nextCursor).toBe("string");

    const page2Res = await api(
      get(`/panel/api/runs?cursor=${encodeURIComponent(page1.nextCursor)}`),
      deps,
    );
    const page2 = await jsonBody(page2Res);
    expect(page2.runs).toHaveLength(10);
    expect(page2.nextCursor).toBeNull();
    const ids1 = new Set(page1.runs.map((run: any) => run.id));
    expect(page2.runs.every((run: any) => !ids1.has(run.id))).toBe(true);

    const small = await api(get("/panel/api/runs?limit=2"), deps);
    const smallBody = await jsonBody(small);
    expect(smallBody.runs).toHaveLength(2);
    expect(smallBody.nextCursor).not.toBeNull();

    const badLimit = await api(get("/panel/api/runs?limit=0"), deps);
    expect(badLimit.status).toBe(400);
    const badLimitText = await api(get("/panel/api/runs?limit=abc"), deps);
    expect(badLimitText.status).toBe(400);
    const badCursor = await api(get("/panel/api/runs?cursor=%%%invalid%%%"), deps);
    expect(badCursor.status).toBe(400);
    expect((await jsonBody(badCursor)).error.code).toBe("invalid_cursor");
  });

  it("inbox page size is capped at 100 even when more is requested", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const baseAt = ctx.now();
    for (let i = 0; i < 105; i += 1) {
      seedReceipt(ctx, {
        id: `dropped-${String(i).padStart(3, "0")}`,
        status: "dropped",
        received_at: baseAt + i * 1000,
      });
    }

    const page1 = await jsonBody(await api(get("/panel/api/inbox?limit=200"), deps));
    expect(page1.receipts).toHaveLength(100);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await jsonBody(
      await api(
        get(`/panel/api/inbox?limit=200&cursor=${encodeURIComponent(page1.nextCursor)}`),
        deps,
      ),
    );
    expect(page2.receipts).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
  });

  it("audit log paginates with the same cursor rules", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const baseAt = ctx.now();
    for (let i = 0; i < 55; i += 1) {
      ctx.sql.run(
        'INSERT INTO audit_log ("at", actor, action, target, detail) VALUES (?, ?, ?, ?, ?)',
        baseAt + i * 1000,
        "me@example.com",
        "test.page",
        null,
        "{}",
      );
    }

    const page1 = await jsonBody(await api(get("/panel/api/audit?action=test.page"), deps));
    expect(page1.audit).toHaveLength(50);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await jsonBody(
      await api(
        get(`/panel/api/audit?action=test.page&cursor=${encodeURIComponent(page1.nextCursor)}`),
        deps,
      ),
    );
    expect(page2.audit).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
  });

  it("1800s-old dropped receipts stay out of the overview 7d count", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedReceipt(ctx, { id: "dropped-old", status: "dropped", received_at: ctx.now() - 8 * DAY });
    const deps = makeDeps(ctx, services);
    const body = await jsonBody(await api(get("/panel/api/overview"), deps));
    expect(body.unmatched7d).toBe(0);
  });
});

describe("panel API: identity + system checklist (auth-plan §4/§5)", () => {
  it("GET /panel/api/me and /auth/me return {username, setupRequired} with no legacy fields", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const legacy = await api(get("/panel/api/me"), deps);
    expect(legacy.status).toBe(200);
    const legacyBody = await jsonBody(legacy);
    expect(legacyBody).toMatchObject({ username: USERNAME, setupRequired: false });
    expect("email" in legacyBody).toBe(false);
    expect("devBypass" in legacyBody).toBe(false);
    expect("publicUrl" in legacyBody).toBe(false);

    const authMe = await api(get("/panel/api/auth/me"), deps);
    expect(authMe.status).toBe(200);
    expect(await jsonBody(authMe)).toMatchObject({ username: USERNAME, setupRequired: false });

    // Unauthenticated auth/me is 401 but still reports setupRequired.
    const anon = await api(noAuth(get("/panel/api/auth/me")), deps);
    expect(anon.status).toBe(401);
    expect(await jsonBody(anon)).toMatchObject({ username: null, setupRequired: false });
  });

  it("system checklist has no Access item; account item passes once the account exists", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const res = await api(get("/panel/api/system"), makeDeps(ctx, services));
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.checklist.some((entry: any) => entry.label.includes("Access"))).toBe(false);
    const accountItem = body.checklist.find((entry: any) =>
      entry.label.includes("Account is configured and TOTP is enabled"),
    );
    expect(accountItem).toMatchObject({ ok: true, detail: "Set" });
  });

  it("system checklist warns while SETUP_TOKEN is still set after setup, passes once deleted", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);

    const zhSystem = get("/panel/api/system");
    zhSystem.headers.set("x-forge-locale", "zh-CN");
    const stillSet = await api(
      zhSystem,
      makeDeps(ctx, services, { setupToken: "test-setup-token-value" }),
    );
    const stillBody = await jsonBody(stillSet);
    const warnItem = stillBody.checklist.find((entry: any) =>
      entry.label.includes("SETUP_TOKEN 已在设置完成后删除"),
    );
    expect(warnItem).toMatchObject({ ok: false, detail: "设置完成后请删除 SETUP_TOKEN secret" });

    // Session is already cached by ensureAuth, so an empty setupToken
    // here only flips the checklist's SETUP_TOKEN presence flag.
    const zhDeleted = get("/panel/api/system");
    zhDeleted.headers.set("x-forge-locale", "zh-CN");
    const deleted = await api(zhDeleted, makeDeps(ctx, services, { setupToken: "" }));
    const deletedBody = await jsonBody(deleted);
    const passItem = deletedBody.checklist.find((entry: any) =>
      entry.label.includes("SETUP_TOKEN 已在设置完成后删除"),
    );
    expect(passItem).toMatchObject({ ok: true, detail: "已删除" });
  });
});

describe("panel API: run timeline anchors (S2)", () => {
  function seedStep(
    ctx: TestContext,
    runId: string,
    overrides: {
      id?: string;
      executionId?: string;
      status?: string;
      createdAt?: number;
      updatedAt?: number;
    } = {},
  ): void {
    const now = ctx.now();
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, 0, 'fix', ?, ?, ?, ?)",
      overrides.id ?? `step-${runId}`,
      runId,
      overrides.executionId ?? `exec-${runId}`,
      overrides.status ?? "pending",
      overrides.createdAt ?? now,
      overrides.updatedAt ?? now,
    );
  }

  function seedExecution(
    ctx: TestContext,
    runId: string,
    overrides: {
      id?: string;
      stepRunId?: string;
      status?: string;
      agentId?: string | null;
      createdAt?: number;
      updatedAt?: number;
    } = {},
  ): void {
    const now = ctx.now();
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, completion_token_hash, startup_deadline_at, idle_deadline_at, hard_deadline_at, summary, error, created_at, updated_at) " +
        "VALUES (?, ?, ?, 'daemon-1', ?, ?, NULL, '{}', 'hash', NULL, NULL, ?, NULL, NULL, ?, ?)",
      overrides.id ?? `exec-${runId}`,
      runId,
      overrides.stepRunId ?? `step-${runId}`,
      overrides.status ?? "spawning",
      overrides.agentId ?? null,
      now + 3_600_000,
      overrides.createdAt ?? now,
      overrides.updatedAt ?? now,
    );
  }

  it("queued run with a step_run but NO execution: dispatched/started/finished are all null", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const base = ctx.now();
    const runId = seedRun(ctx, {
      id: "run-queued-noexec",
      status: "queued",
      receipt_id: "receipt-q",
    });
    // Device offline: the step exists, but nothing was ever dispatched.
    seedStep(ctx, runId, { status: "pending", createdAt: base - 5_000, updatedAt: base - 5_000 });

    const detail = await jsonBody(await api(get(`/panel/api/runs/${runId}`), deps));
    expect(detail.run.dispatchedAt).toBeNull();
    expect(detail.run.startedAt).toBeNull();
    expect(detail.run.finishedAt).toBeNull();
  });

  it("dispatched (spawning) execution: dispatchedAt set, startedAt still null", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const base = ctx.now();
    const runId = seedRun(ctx, { id: "run-spawning", status: "queued", receipt_id: "receipt-s" });
    seedStep(ctx, runId, { status: "spawning", createdAt: base, updatedAt: base + 5_000 });
    seedExecution(ctx, runId, {
      status: "spawning",
      agentId: null,
      createdAt: base,
      updatedAt: base + 5_000,
    });

    const detail = await jsonBody(await api(get(`/panel/api/runs/${runId}`), deps));
    expect(detail.run.dispatchedAt).toBe(base);
    expect(detail.run.startedAt).toBeNull();
    expect(detail.run.finishedAt).toBeNull();
  });

  it("running execution: startedAt is the running transition, not dispatchedAt", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const base = ctx.now();
    const runId = seedRun(ctx, { id: "run-running", status: "running", receipt_id: "receipt-r" });
    seedStep(ctx, runId, { status: "running", createdAt: base, updatedAt: base + 2_000 });
    seedExecution(ctx, runId, {
      status: "running",
      agentId: "agent-1",
      createdAt: base,
      updatedAt: base + 9_000,
    });

    const detail = await jsonBody(await api(get(`/panel/api/runs/${runId}`), deps));
    expect(detail.run.dispatchedAt).toBe(base);
    expect(detail.run.startedAt).toBe(base + 2_000);
    expect(detail.run.finishedAt).toBeNull();
  });

  it("terminal run: finishedAt is run.updated_at; a rejected run never dispatched/started", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const base = ctx.now();

    const okRun = seedRun(ctx, {
      id: "run-succeeded",
      status: "succeeded",
      receipt_id: "receipt-ok",
    });
    seedStep(ctx, okRun, { status: "succeeded", createdAt: base, updatedAt: base + 9_000 });
    seedExecution(ctx, okRun, {
      status: "succeeded",
      agentId: "agent-1",
      createdAt: base,
      updatedAt: base + 9_000,
    });
    ctx.sql.run("UPDATE trigger_runs SET updated_at = ? WHERE id = ?", base + 10_000, okRun);
    const okDetail = await jsonBody(await api(get(`/panel/api/runs/${okRun}`), deps));
    expect(okDetail.run.dispatchedAt).toBe(base);
    expect(okDetail.run.startedAt).toBe(base + 9_000);
    expect(okDetail.run.finishedAt).toBe(base + 10_000);

    const rejectedRun = seedRun(ctx, {
      id: "run-rejected",
      status: "rejected",
      receipt_id: "receipt-rej",
    });
    seedStep(ctx, rejectedRun, { status: "pending", createdAt: base, updatedAt: base });
    ctx.sql.run("UPDATE trigger_runs SET updated_at = ? WHERE id = ?", base + 3_000, rejectedRun);
    const rejectedDetail = await jsonBody(await api(get(`/panel/api/runs/${rejectedRun}`), deps));
    expect(rejectedDetail.run.dispatchedAt).toBeNull();
    expect(rejectedDetail.run.startedAt).toBeNull();
    expect(rejectedDetail.run.finishedAt).toBe(base + 3_000);
  });
});

describe("panel API: daemon providers & agent validation (issue #1)", () => {
  async function onlineProviderDaemon(ctx: TestContext, services: FakeServices): Promise<string> {
    const daemonId = seedDaemon(ctx);
    services.connectedIds.add(daemonId);
    ctx.fakes.sockets.setConnected(daemonId, 1);
    recordDaemonSessionProtocol(ctx, daemonId, "session-v1");
    recordDaemonFeatures(ctx, daemonId, {
      hubAgentRpc: true,
      agentRequestReceipts: true,
      providersSnapshot: true,
    });
    return daemonId;
  }

  async function answer(
    ctx: TestContext,
    daemonId: string,
    requestType: string,
    responseType: string,
    payload: Record<string, unknown>,
    after = 0,
  ): Promise<Record<string, unknown>> {
    const request = await nextSent(ctx, daemonId, requestType, after);
    await handleFrame(
      ctx,
      daemonId,
      1,
      JSON.stringify({
        type: "session",
        message: { type: responseType, payload: { requestId: request["requestId"], ...payload } },
      }),
    );
    return request;
  }

  it("lists providers for a device+cwd and degrades to available:false when unsupported", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    await ensureAuth(ctx, deps);

    expect((await api(get("/panel/api/devices/nope/providers"), deps)).status).toBe(404);

    const daemonId = await onlineProviderDaemon(ctx, services);
    const bad = await api(
      get(`/panel/api/devices/${daemonId}/providers?cwd=${encodeURIComponent("/a\nb")}`),
      deps,
    );
    expect(bad.status).toBe(400);

    const pending = api(
      get(`/panel/api/devices/${daemonId}/providers?cwd=${encodeURIComponent("/src/repo")}`),
      deps,
    );
    const request = await answer(
      ctx,
      daemonId,
      "get_providers_snapshot_request",
      "get_providers_snapshot_response",
      {
        entries: [
          {
            provider: "claude",
            status: "ready",
            models: [{ id: "sonnet", label: "Sonnet", metadata: { token: "secret-canary" } }],
            modes: [{ id: "bypassPermissions", label: "Bypass" }],
          },
        ],
        generatedAt: "2026-12-15T00:00:00Z",
      },
    );
    expect(request["cwd"]).toBe("/src/repo");
    const response = await pending;
    expect(response.status).toBe(200);
    const body = await jsonBody(response);
    expect(body.available).toBe(true);
    expect(body.entries[0].models[0].id).toBe("sonnet");
    expect(JSON.stringify(body)).not.toContain("secret-canary");
    expect(JSON.stringify(body)).not.toContain("verifier-1");

    recordDaemonFeatures(ctx, daemonId, {
      hubAgentRpc: true,
      agentRequestReceipts: true,
      providersSnapshot: false,
    });
    const unsupported = await api(get(`/panel/api/devices/${daemonId}/providers`), deps);
    expect(await jsonBody(unsupported)).toEqual({
      available: false,
      reason: "unsupported",
      entries: [],
      generatedAt: null,
    });
  });

  it("refresh is a CSRF-gated, audited mutation that returns the fresh snapshot", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    await ensureAuth(ctx, deps);
    const daemonId = await onlineProviderDaemon(ctx, services);

    const noCsrf = await api(
      postRaw(`/panel/api/devices/${daemonId}/providers/refresh`, "{}", {
        "content-type": "application/json",
      }),
      deps,
    );
    expect(noCsrf.status).toBe(403);
    expect(ctx.fakes.sockets.framesFor(daemonId)).toEqual([]);

    const pending = api(
      postJson(`/panel/api/devices/${daemonId}/providers/refresh`, { cwd: "/src/repo" }),
      deps,
    );
    await answer(
      ctx,
      daemonId,
      "refresh_providers_snapshot_request",
      "refresh_providers_snapshot_response",
      {
        acknowledged: true,
      },
    );
    await answer(
      ctx,
      daemonId,
      "get_providers_snapshot_request",
      "get_providers_snapshot_response",
      {
        entries: [],
        generatedAt: "now",
      },
    );
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await jsonBody(response)).toEqual({
      available: true,
      reason: null,
      entries: [],
      generatedAt: "now",
    });
    const row = auditRows(ctx).find((entry) => entry.action === "daemon.providers.refresh");
    expect(row?.target).toBe(daemonId);
    expect(JSON.parse(row?.detail ?? "{}")).toEqual({ slug: "linux-box", ok: true });
  });

  it("save is rejected with field-level errors when the daemon rejects the model", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    await ensureAuth(ctx, deps);
    const daemonId = await onlineProviderDaemon(ctx, services);

    const pending = api(
      postJson("/panel/api/configs/save", { yaml: yamlWithPrompt("p"), baseVersion: null }),
      deps,
    );
    await answer(
      ctx,
      daemonId,
      "hub.execution.agent.validate.request",
      "hub.execution.agent.validate.response",
      {
        valid: false,
        issues: [{ path: ["modeId"], message: "Mode 'bypassPermissions' is not available" }],
        error: null,
      },
    );
    const response = await pending;
    expect(response.status).toBe(400);
    const body = await jsonBody(response);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details.errors[0].path).toEqual(["triggers", 0, "steps", 0, "agent", "mode"]);
    expect(listProjects(ctx.sql)).toHaveLength(0);

    const sentSoFar = ctx.fakes.sockets.framesFor(daemonId).length;
    const validating = api(
      postJson("/panel/api/configs/validate", { yaml: yamlWithPrompt("p") }),
      deps,
    );
    await answer(
      ctx,
      daemonId,
      "hub.execution.agent.validate.request",
      "hub.execution.agent.validate.response",
      { valid: true, issues: [], error: null },
      sentSoFar,
    );
    expect(await jsonBody(await validating)).toMatchObject({ ok: true, errors: [] });
  });

  it("configs using prompt partials are still validated by the daemon before save", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    await ensureAuth(ctx, deps);
    const daemonId = await onlineProviderDaemon(ctx, services);
    const putPartial = await api(
      new Request(`${BASE}/panel/api/partials/${encodeURIComponent("partials/shared.md")}`, {
        method: "PUT",
        headers: validMutationHeaders(),
        body: JSON.stringify({ content: "Shared prompt", baseVersion: null }),
      }),
      deps,
    );
    expect(putPartial.status).toBe(200);
    const includeYaml = stringify({
      repo: "owner/repo",
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
      triggers: [
        {
          name: "fix",
          on: "github.issue_comment_created",
          max_runtime: "1h",
          filters: { pattern: "@forge", from_users: ["me"] },
          steps: [
            {
              id: "fix",
              environment: "linux",
              max_runtime: "30m",
              idle_timeout: "5m",
              agent: { provider: "claude", model: "imaginary", mode: "bypassPermissions" },
              prompt: [{ include: "partials/shared.md" }],
            },
          ],
        },
      ],
    });
    const pending = api(
      postJson("/panel/api/configs/save", { yaml: includeYaml, baseVersion: null }),
      deps,
    );
    await answer(
      ctx,
      daemonId,
      "hub.execution.agent.validate.request",
      "hub.execution.agent.validate.response",
      {
        valid: false,
        issues: [{ path: ["model"], message: "Model 'imaginary' is not available" }],
        error: null,
      },
    );
    const response = await pending;
    expect(response.status).toBe(400);
    expect((await jsonBody(response)).error.details.errors[0].path).toEqual([
      "triggers",
      0,
      "steps",
      0,
      "agent",
      "model",
    ]);
    expect(listProjects(ctx.sql)).toHaveLength(0);
  });

  it("save still succeeds with a warning when the daemon is offline", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    await ensureAuth(ctx, deps);
    seedDaemon(ctx);

    const response = await api(
      postJson("/panel/api/configs/save", { yaml: yamlWithPrompt("p"), baseVersion: null }),
      deps,
    );
    expect(response.status).toBe(200);
    const body = await jsonBody(response);
    expect(body.ok).toBe(true);
    expect(
      body.warnings.some((w: { path: unknown[]; message: string }) =>
        w.message.includes("is offline"),
      ),
    ).toBe(true);
    expect(listProjects(ctx.sql)).toHaveLength(1);
  });
});

describe("panel prompt partials API", () => {
  const enc = (path: string): string => encodeURIComponent(path);

  function putPartial(path: string, body: unknown): Request {
    return new Request(`${BASE}/panel/api/partials/${enc(path)}`, {
      method: "PUT",
      headers: validMutationHeaders(),
      body: JSON.stringify(body),
    });
  }

  function deletePartial(path: string, query = ""): Request {
    return new Request(`${BASE}/panel/api/partials/${enc(path)}${query}`, {
      method: "DELETE",
      headers: validMutationHeaders(),
      body: "{}",
    });
  }

  it("session CRUD with CSRF gate, 409/422 shapes, in-use refusal, and audit actor", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    // Unauthenticated read -> 401 JSON.
    const anon = await api(noAuth(get("/panel/api/partials")), deps);
    expect(anon.status).toBe(401);

    // PUT without the CSRF header -> 403, nothing written.
    const noCsrf = await api(
      postRaw(
        `/panel/api/partials/${enc("partials/shared.md")}`,
        JSON.stringify({ content: "x", baseVersion: null }),
        { "content-type": "application/json", Origin: BASE },
        "PUT",
      ),
      deps,
    );
    expect(noCsrf.status).toBe(403);
    expect(ctx.sql.one("SELECT path FROM prompt_partials")).toBeUndefined();

    // Create via session + CSRF.
    const created = await api(
      putPartial("partials/shared.md", { content: "Shared ${{ event.title }}", baseVersion: null }),
      deps,
    );
    expect(created.status).toBe(200);
    expect(await jsonBody(created)).toMatchObject({ path: "partials/shared.md", version: 1 });

    const putAudit = auditRows(ctx).filter((row) => row.action === "partial.put");
    expect(putAudit).toHaveLength(1);
    expect(putAudit[0]?.actor).toBe(USERNAME);
    expect(putAudit[0]?.detail ?? "").not.toContain("Shared ${{");

    // List + detail.
    const list = await jsonBody(await api(get("/panel/api/partials"), deps));
    expect(list.partials).toEqual([
      expect.objectContaining({
        path: "partials/shared.md",
        version: 1,
        updatedBy: USERNAME,
        bytes: 25, // UTF-8 length of "Shared ${{ event.title }}"
      }),
    ]);
    const detail = await jsonBody(
      await api(get(`/panel/api/partials/${enc("partials/shared.md")}`), deps),
    );
    expect(detail).toMatchObject({
      path: "partials/shared.md",
      version: 1,
      content: "Shared ${{ event.title }}",
      updatedBy: USERNAME,
    });

    // Stale version -> 409 with currentVersion in details.
    const conflict = await api(
      putPartial("partials/shared.md", { content: "v2", baseVersion: 99 }),
      deps,
    );
    expect(conflict.status).toBe(409);
    expect((await jsonBody(conflict)).error.details.currentVersion).toBe(1);

    // routing.* in content -> 422.
    const invalid = await api(
      putPartial("partials/shared.md", {
        content: "on ${{ routing.environment }}",
        baseVersion: 1,
      }),
      deps,
    );
    expect(invalid.status).toBe(422);
    expect((await jsonBody(invalid)).error.details.errors[0].path).toEqual(["content"]);

    // A config including the partial blocks deletion (409 + usages).
    const saved = saveConfig(ctx, {
      yaml: yamlWithPrompt("plain"),
      author: USERNAME,
      baseVersion: null,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("seed config failed");
    const includeYaml = stringify({
      repo: "owner/repo",
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
      triggers: [
        {
          name: "fix",
          on: "github.issue_comment_created",
          max_runtime: "1h",
          filters: { pattern: "@forge", from_users: ["me"] },
          steps: [
            {
              id: "fix",
              environment: "linux",
              max_runtime: "30m",
              idle_timeout: "5m",
              agent: { provider: "claude", mode: "bypassPermissions" },
              prompt: [{ include: "partials/shared.md" }],
            },
          ],
        },
      ],
    });
    const saved2 = saveConfig(ctx, {
      yaml: includeYaml,
      author: USERNAME,
      baseVersion: 1,
    });
    expect(saved2.ok).toBe(true);

    const refused = await api(deletePartial("partials/shared.md", "?baseVersion=1"), deps);
    expect(refused.status).toBe(409);
    const refusedBody = await jsonBody(refused);
    expect(refusedBody.error.code).toBe("partial_in_use");
    expect(refusedBody.error.details.usages).toEqual([
      { projectId: saved.projectId, repo: "owner/repo", trigger: "fix", step: "fix" },
    ]);

    // Switch the active config to text-only, then delete succeeds.
    const textSaved = saveConfig(ctx, {
      yaml: yamlWithPrompt("plain again"),
      author: USERNAME,
      baseVersion: 2,
    });
    expect(textSaved.ok).toBe(true);
    const deleted = await api(deletePartial("partials/shared.md", "?baseVersion=1"), deps);
    expect(deleted.status).toBe(200);
    expect(await jsonBody(deleted)).toEqual({
      ok: true,
      path: "partials/shared.md",
      deleted: true,
    });
    const deleteAudit = auditRows(ctx).filter((row) => row.action === "partial.delete");
    expect(deleteAudit).toHaveLength(1);
    expect(deleteAudit[0]?.actor).toBe(USERNAME);

    const missing = await api(get(`/panel/api/partials/${enc("partials/shared.md")}`), deps);
    expect(missing.status).toBe(404);
  });

  it("revisions, single revision and restore (CSRF-gated), plus includeDeleted round-trip", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const base = `/panel/api/partials/${enc("partials/shared.md")}`;

    function restorePartial(body: unknown, query = "?restore"): Request {
      return new Request(`${BASE}${base}${query}`, {
        method: "POST",
        headers: validMutationHeaders(),
        body: JSON.stringify(body),
      });
    }

    expect(
      (
        await api(
          putPartial("partials/shared.md", { content: "panel alpha", baseVersion: null }),
          deps,
        )
      ).status,
    ).toBe(200);
    expect(
      (await api(putPartial("partials/shared.md", { content: "panel beta", baseVersion: 1 }), deps))
        .status,
    ).toBe(200);

    // ?revisions newest-first without content; ?version=N with content.
    const revisions = await jsonBody(await api(get(`${base}?revisions`), deps));
    expect(revisions.revisions.map((r: any) => r.version)).toEqual([2, 1]);
    expect(revisions.revisions[0]).toMatchObject({
      createdBy: USERNAME,
      deleted: false,
      bytes: 10, // UTF-8 length of "panel beta"
    });
    expect(revisions.revisions[0].content).toBeUndefined();

    const single = await jsonBody(await api(get(`${base}?version=1`), deps));
    expect(single).toMatchObject({
      path: "partials/shared.md",
      version: 1,
      content: "panel alpha",
      deleted: false,
    });

    expect((await api(get(`${base}?version=99`), deps)).status).toBe(404);
    expect((await api(get(`${base}?version=abc`), deps)).status).toBe(400);
    expect((await api(get(`${base}?revisions&version=1`), deps)).status).toBe(400);
    expect(
      (await api(get(`/panel/api/partials/${enc("partials/nope.md")}?revisions`), deps)).status,
    ).toBe(404);

    // Bare POST (no ?restore) is 405; restore without CSRF header is 403 and writes nothing.
    expect((await api(restorePartial({ version: 1, baseVersion: 2 }, ""), deps)).status).toBe(405);
    const noCsrf = await api(
      postRaw(
        `${base}?restore`,
        JSON.stringify({ version: 1, baseVersion: 2 }),
        { "content-type": "application/json", Origin: BASE },
        "POST",
      ),
      deps,
    );
    expect(noCsrf.status).toBe(403);
    expect((await jsonBody(await api(get(base), deps))).version).toBe(2);

    // Stale baseVersion -> 409 with currentVersion in details.
    const conflict = await api(restorePartial({ version: 1, baseVersion: 1 }), deps);
    expect(conflict.status).toBe(409);
    expect((await jsonBody(conflict)).error.details.currentVersion).toBe(2);

    // Successful restore: new version, old content, audit actor = session user.
    const restored = await api(restorePartial({ version: 1, baseVersion: 2 }), deps);
    expect(restored.status).toBe(200);
    expect(await jsonBody(restored)).toEqual({ path: "partials/shared.md", version: 3 });
    expect((await jsonBody(await api(get(base), deps))).content).toBe("panel alpha");
    const restoreAudit = auditRows(ctx).filter((row) => row.action === "prompt_partial.restore");
    expect(restoreAudit).toHaveLength(1);
    expect(restoreAudit[0]?.actor).toBe(USERNAME);
    expect(JSON.parse(restoreAudit[0]?.detail ?? "{}")).toMatchObject({
      path: "partials/shared.md",
      fromVersion: 1,
      version: 3,
    });
    expect(restoreAudit[0]?.detail ?? "").not.toContain("panel alpha");

    // Delete, then the deleted list + deletion-row refusal + bring-back flow.
    expect((await api(deletePartial("partials/shared.md", "?baseVersion=3"), deps)).status).toBe(
      200,
    );
    const plainList = await jsonBody(await api(get("/panel/api/partials"), deps));
    expect(plainList.deleted).toBeUndefined();
    const withDeleted = await jsonBody(
      await api(get("/panel/api/partials?includeDeleted=1"), deps),
    );
    expect(withDeleted.deleted).toEqual([
      expect.objectContaining({
        path: "partials/shared.md",
        version: 4,
        deleted: true,
        updatedBy: USERNAME,
      }),
    ]);

    const deletionRestore = await api(restorePartial({ version: 4, baseVersion: null }), deps);
    expect(deletionRestore.status).toBe(422);

    const back = await api(restorePartial({ version: 2, baseVersion: null }), deps);
    expect(back.status).toBe(200);
    expect(await jsonBody(back)).toEqual({ path: "partials/shared.md", version: 5 });
    expect((await jsonBody(await api(get(base), deps))).content).toBe("panel beta");
  });
});

describe("panel API: debounce waiting state (issue #32)", () => {
  function seedDebounceRun(
    ctx: TestContext,
    overrides: { id: string; status?: string; debounceUntil: number | null },
  ): string {
    const receiptId = `receipt-${overrides.id}`;
    seedReceipt(ctx, { id: receiptId, status: "processed" });
    const runId = seedRun(ctx, {
      id: overrides.id,
      receipt_id: receiptId,
      status: overrides.status ?? "accepted",
      item_number: 5,
      comment_id: null,
    });
    ctx.sql.run(
      "UPDATE trigger_runs SET debounce_until = ?, debounce_started_at = ? WHERE id = ?",
      overrides.debounceUntil,
      ctx.now(),
      runId,
    );
    return runId;
  }

  it("exposes debounceUntil only while undispatched and in the future in list, detail and device queue", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const daemonId = seedDaemon(ctx);
    services.connectedIds.add(daemonId);
    const future = ctx.now() + 30_000;
    const waitingId = seedDebounceRun(ctx, { id: "run-deb-wait", debounceUntil: future });
    const pastId = seedDebounceRun(ctx, { id: "run-deb-past", debounceUntil: ctx.now() - 1 });
    const dispatchedId = seedDebounceRun(ctx, {
      id: "run-deb-dispatched",
      debounceUntil: future,
    });
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES ('step-deb', ?, 0, 'review', 'exec-deb', 'spawning', ?, ?)",
      dispatchedId,
      ctx.now(),
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-deb', ?, 'step-deb', ?, 'spawning', '{}', 'hash', ?, ?, ?)",
      dispatchedId,
      daemonId,
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );
    for (const id of [waitingId, pastId]) {
      seedRouting(ctx, id);
      ctx.sql.run(
        "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?)",
        id,
        ctx.now(),
        daemonId,
      );
    }

    const list = await jsonBody(await api(get("/panel/api/runs"), deps));
    const byId = new Map<string, any>(list.runs.map((run: any) => [run.id, run]));
    expect(byId.get(waitingId).debounceUntil).toBe(future);
    expect(byId.get(pastId).debounceUntil).toBeNull();
    expect(byId.get(dispatchedId).debounceUntil).toBeNull();

    const detail = await jsonBody(await api(get(`/panel/api/runs/${waitingId}`), deps));
    expect(detail.run.debounceUntil).toBe(future);
    const dispatchedDetail = await jsonBody(
      await api(get(`/panel/api/runs/${dispatchedId}`), deps),
    );
    expect(dispatchedDetail.run.debounceUntil).toBeNull();

    const queue = await jsonBody(await api(get(`/panel/api/devices/${daemonId}/queue`), deps));
    const queuedById = new Map<string, any>(queue.queuedRuns.map((run: any) => [run.id, run]));
    expect(queuedById.get(waitingId)?.debounceUntil).toBe(future);
    expect(queuedById.get(pastId)?.debounceUntil).toBeNull();
  });
});

describe("panel API: activity filters (issue #9)", () => {
  const DAY_MS = 86_400_000;

  function seedActivityFixture(ctx: TestContext) {
    const now = ctx.now();
    const seedOne = (input: {
      id: string;
      receiptId: string;
      eventName: string;
      trigger: string;
      status: string;
      repo: string;
      itemNumber: number;
      createdAt: number;
      daemonSlug?: string;
      error?: string | null;
      prompt?: string;
    }) => {
      seedReceipt(ctx, {
        id: input.receiptId,
        event_name: input.eventName,
        repository_full_name: input.repo,
        received_at: input.createdAt,
      });
      seedRun(ctx, {
        id: input.id,
        receipt_id: input.receiptId,
        trigger_name: input.trigger,
        status: input.status,
        repo_full_name: input.repo,
        item_number: input.itemNumber,
        created_at: input.createdAt,
      });
      ctx.sql.run(
        "UPDATE trigger_runs SET error = ?, prompt = ? WHERE id = ?",
        input.error ?? null,
        input.prompt ?? "ordinary prompt",
        input.id,
      );
      if (input.daemonSlug !== undefined) {
        ctx.sql.run(
          "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, confidence, reason, model, created_at) VALUES (?, 'explicit', 'linux', ?, NULL, NULL, NULL, ?)",
          input.id,
          input.daemonSlug,
          now,
        );
      }
      return input.id;
    };

    const alpha = seedOne({
      id: "run-alpha",
      receiptId: "receipt-alpha",
      eventName: "github.issue_comment_created",
      trigger: "fix",
      status: "failed",
      repo: "acme/widgets",
      itemNumber: 123,
      createdAt: now - 1_000,
      daemonSlug: "box-a",
      error: "superseded_by_newer_push",
      prompt: "SECRET_PROMPT_TEXT",
    });
    const beta = seedOne({
      id: "run-beta",
      receiptId: "receipt-beta",
      eventName: "github.push",
      trigger: "review",
      status: "queued",
      repo: "acme/gadgets",
      itemNumber: 456,
      createdAt: now - 8 * DAY_MS,
      daemonSlug: "box-b",
    });
    const gamma = seedOne({
      id: "run-gamma",
      receiptId: "receipt-gamma",
      eventName: "github.pull_request_ci_failed",
      trigger: "fix",
      status: "running",
      repo: "other/widgets",
      itemNumber: 7,
      createdAt: now - 3 * DAY_MS,
      daemonSlug: "box-a",
    });
    return { alpha, beta, gamma };
  }

  async function listIds(deps: PanelDeps, query = ""): Promise<string[]> {
    const res = await api(get(`/panel/api/runs${query}`), deps);
    expect(res.status, query).toBe(200);
    return (await jsonBody(res)).runs.map((run: any) => run.id);
  }

  async function expectValidationError(
    deps: PanelDeps,
    query: string,
    path: string,
  ): Promise<void> {
    const res = await api(get(`/panel/api/runs${query}`), deps);
    expect(res.status, query).toBe(400);
    const body = await jsonBody(res);
    expect(body.error.code, query).toBe("validation_failed");
    expect(body.error.details.issues[0].path, query).toEqual([path]);
  }

  it("applies each filter alone and combined with AND", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const { alpha, beta, gamma } = seedActivityFixture(ctx);
    const now = ctx.now();

    expect(await listIds(deps, "?status=failed")).toEqual([alpha]);
    expect(await listIds(deps, "?status=failed,queued")).toEqual([alpha, beta]);
    expect((await listIds(deps)).sort()).toEqual([alpha, beta, gamma].sort());

    expect(await listIds(deps, "?range=24h")).toEqual([alpha]);
    expect(await listIds(deps, "?range=7d")).toEqual([alpha, gamma]);
    expect(await listIds(deps, "?range=30d")).toEqual([alpha, gamma, beta]);

    expect(await listIds(deps, `?from=${now - 1_000}`)).toEqual([alpha]);
    expect(await listIds(deps, `?to=${now - 2 * DAY_MS}`)).toEqual([gamma, beta]);
    expect(await listIds(deps, `?from=${now - 4 * DAY_MS}&to=${now - 2 * DAY_MS}`)).toEqual([
      gamma,
    ]);

    expect(await listIds(deps, "?trigger=fix")).toEqual([alpha, gamma]);
    expect(await listIds(deps, "?repo=widgets")).toEqual([alpha, gamma]);
    expect(await listIds(deps, "?daemon=box-b")).toEqual([beta]);
    expect(await listIds(deps, "?event=github.push")).toEqual([beta]);
    expect(await listIds(deps, "?reason=superseded_by_newer_push")).toEqual([alpha]);

    expect(await listIds(deps, "?repo=acme&status=failed")).toEqual([alpha]);
    expect(await listIds(deps, "?trigger=fix&range=24h")).toEqual([alpha]);
    expect(
      await listIds(
        deps,
        "?status=queued,accepted&daemon=box-b&trigger=review&repo=gadgets&event=github.push",
      ),
    ).toEqual([beta]);

    const list = await jsonBody(await api(get("/panel/api/runs"), deps));
    const byId = new Map<string, any>(list.runs.map((run: any) => [run.id, run]));
    expect(byId.get(alpha).error).toBe("superseded_by_newer_push");
    expect(byId.get(beta).error).toBeNull();
  });

  it("q searches id/trigger/repo/error case-insensitively and matches #123/123 item numbers only", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const { alpha, beta, gamma } = seedActivityFixture(ctx);

    expect(await listIds(deps, "?q=ALPHA")).toEqual([alpha]);
    expect(await listIds(deps, "?q=REVIEW")).toEqual([beta]);
    expect(await listIds(deps, "?q=WIDGETS")).toEqual([alpha, gamma]);
    expect(await listIds(deps, "?q=newer_PUSH")).toEqual([alpha]);
    expect(await listIds(deps, "?q=%23123")).toEqual([alpha]);
    expect(await listIds(deps, "?q=123")).toEqual([alpha]);
    expect(await listIds(deps, "?q=%23456")).toEqual([beta]);
    expect(await listIds(deps, "?q=%20%20alpha%20%20")).toEqual([alpha]);
    // Prompts and context are never searched.
    expect(await listIds(deps, "?q=SECRET_PROMPT_TEXT")).toEqual([]);
  });

  it("treats wildcards literally and keeps SQL metacharacters as bound text", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const now = ctx.now();
    const seedPlain = (id: string) =>
      seedRun(ctx, {
        id,
        receipt_id: `receipt-${id}`,
        trigger_name: "fix",
        status: "running",
        created_at: now - 1_000,
      });
    seedPlain("run-percent-%");
    seedPlain("run_under");
    seedPlain("run-back\\slash");
    seedPlain("run-plain");
    const injection = "run' OR 1=1 --";

    expect((await listIds(deps, "?q=%25")).sort()).toEqual(["run-percent-%"]);
    expect(await listIds(deps, "?q=_")).toEqual(["run_under"]);
    expect(await listIds(deps, "?q=%5C")).toEqual(["run-back\\slash"]);
    expect(await listIds(deps, `?q=${encodeURIComponent(injection)}`)).toEqual([]);
    expect(await listIds(deps, `?repo=${encodeURIComponent(injection)}`)).toEqual([]);
    // A bound-ish variant with SQL comment syntax still just matches nothing.
    expect(await listIds(deps, `?trigger=${encodeURIComponent("fix' OR '1'='1")}`)).toEqual([]);
    expect((await listIds(deps)).length).toBe(4);
  });

  it("rejects duplicate params, bad enums/integers, over-long values, and invalid ranges with issues paths", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    seedActivityFixture(ctx);

    await expectValidationError(deps, "?status=bogus", "status");
    await expectValidationError(deps, "?status=running,bogus", "status");
    await expectValidationError(deps, "?status=running&status=queued", "status");
    await expectValidationError(deps, "?range=1h", "range");
    await expectValidationError(deps, "?range=7d&from=1", "range");
    await expectValidationError(deps, "?range=7d&to=2", "range");
    await expectValidationError(deps, "?from=200&to=200", "from");
    await expectValidationError(deps, "?from=300&to=200", "from");
    await expectValidationError(deps, "?from=abc", "from");
    await expectValidationError(deps, "?from=-1", "from");
    await expectValidationError(deps, "?from=1.5", "from");
    await expectValidationError(deps, "?to=1e3", "to");
    await expectValidationError(deps, `?to=${"9".repeat(30)}`, "to");
    await expectValidationError(deps, `?q=${"a".repeat(101)}`, "q");
    await expectValidationError(deps, "?q=a&q=b", "q");
    await expectValidationError(deps, `?trigger=${"t".repeat(101)}`, "trigger");
    await expectValidationError(deps, `?repo=${"r".repeat(201)}`, "repo");
    await expectValidationError(deps, `?daemon=${"d".repeat(101)}`, "daemon");
    await expectValidationError(deps, `?event=${"e".repeat(101)}`, "event");
    await expectValidationError(deps, `?reason=${"x".repeat(101)}`, "reason");
    await expectValidationError(deps, "?repo=a&repo=b", "repo");
    await expectValidationError(deps, "?limit=10&limit=20", "limit");

    // Unknown params keep today's behavior (ignored).
    expect((await listIds(deps, "?unknown=whatever")).length).toBe(3);
  });

  it("paginates stably over equal created_at with combined filters and no duplicates or gaps", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const sameAt = ctx.now() - 5_000;
    const expected: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      const id = `run-equal-${String(i).padStart(2, "0")}`;
      seedRun(ctx, {
        id,
        receipt_id: `receipt-${id}`,
        trigger_name: "fix",
        status: "running",
        repo_full_name: "owner/repo",
        created_at: sameAt,
      });
      expected.push(id);
    }
    for (let i = 0; i < 5; i += 1) {
      seedRun(ctx, {
        id: `run-other-${i}`,
        receipt_id: `receipt-other-${i}`,
        trigger_name: "fix",
        status: "failed",
        repo_full_name: "owner/repo",
        created_at: sameAt,
      });
    }

    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query =
        "?status=running&trigger=fix&repo=owner%2Frepo&limit=10" +
        (cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`);
      const res = await api(get(`/panel/api/runs${query}`), deps);
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      const ids = body.runs.map((run: any) => run.id);
      expect(ids.length).toBeLessThanOrEqual(10);
      for (let i = 1; i < ids.length; i += 1) {
        expect(ids[i - 1] > ids[i], "descending id tie-break").toBe(true);
      }
      collected.push(...ids);
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 20);

    expect(pages).toBe(6);
    expect(new Set(collected).size).toBe(55);
    expect(collected.sort()).toEqual(expected.sort());
  });

  it("relative range pagination never repeats rows when the window start moves forward", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const start = ctx.now();
    for (let i = 0; i < 15; i += 1) {
      seedRun(ctx, {
        id: `run-window-${String(i).padStart(2, "0")}`,
        receipt_id: `receipt-window-${i}`,
        status: "running",
        created_at: start - i * 60_000,
      });
    }
    const page1 = await jsonBody(await api(get("/panel/api/runs?range=24h&limit=5"), deps));
    expect(page1.runs).toHaveLength(5);
    ctx.clock.advance(3 * 60_000); // window start moves forward by 3m: older rows may drop out
    const page2 = await jsonBody(
      await api(
        get(`/panel/api/runs?range=24h&limit=5&cursor=${encodeURIComponent(page1.nextCursor)}`),
        deps,
      ),
    );
    const page1Ids = new Set(page1.runs.map((run: any) => run.id));
    expect(page2.runs.every((run: any) => !page1Ids.has(run.id))).toBe(true);
    const cutoff = ctx.now() - DAY_MS;
    expect(page2.runs.every((run: any) => run.createdAt >= cutoff && run.createdAt <= start)).toBe(
      true,
    );
  });

  it("runs/filters returns distinct trigger/repo/daemon values and is not treated as /runs/:id", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    seedActivityFixture(ctx);
    // Duplicate values collapse to one distinct entry each.
    seedRun(ctx, {
      id: "run-dup",
      trigger_name: "fix",
      repo_full_name: "acme/widgets",
      status: "failed",
    });

    const res = await api(get("/panel/api/runs/filters"), deps);
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const body = await jsonBody(res);
    expect(body.triggers).toEqual(["fix", "review"]);
    expect(body.repos).toEqual(["acme/gadgets", "acme/widgets", "other/widgets"]);
    expect(body.daemons).toEqual(["box-a", "box-b"]);

    // An actual run detail still resolves normally.
    const detail = await api(get("/panel/api/runs/run-alpha"), deps);
    expect(detail.status).toBe(200);
    expect((await jsonBody(detail)).run.id).toBe("run-alpha");
    const missing = await api(get("/panel/api/runs/not-a-run"), deps);
    expect(missing.status).toBe(404);
  });
});
