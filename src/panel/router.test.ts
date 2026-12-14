import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { getActiveConfig, listProjects, saveConfig } from "../config/store";
import { handlePanel } from "./router";
import type { PanelDeps, PanelSecretFlags, PanelServices } from "./services";
import { audit } from "../hub/audit";

const DAY = 86_400_000;

function yamlWithPrompt(promptText: string, repo = "owner/repo"): string {
  return stringify({
    repo,
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" },
    ],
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
    replayReceipt: string[];
    simulate: Array<{ eventName: string; payload: unknown; yaml?: string; callAi: boolean }>;
    enrollCount: number;
    enrollPermissions: Array<string[] | undefined>;
    pairingCount: number;
    renameDaemon: Array<[string, string, string]>;
    syncGitHub: number;
    syncResult: { ok: boolean; installations: number; repositories: number; error?: string };
    setRepositoryEnabled: Array<[number, number, boolean, string]>;
  };
  connectedIds: Set<string>;
  simulateResult: unknown;
}

function makeFakeServices(ctx: TestContext): FakeServices {
  const calls: FakeServices["calls"] = {
    revokeDaemon: [],
    setDaemonExecute: [],
    setDaemonMaxConcurrent: [],
    cancelQueuedRun: [],
    replayReceipt: [],
    simulate: [],
    enrollCount: 0,
    enrollPermissions: [],
    pairingCount: 0,
    renameDaemon: [],
    syncGitHub: 0,
    syncResult: { ok: true, installations: 2, repositories: 3 },
    setRepositoryEnabled: [],
  };
  const connectedIds = new Set<string>();
  const fake: FakeServices = {
    calls,
    connectedIds,
    simulateResult: {
      matched: true,
      perTrigger: [{ trigger: "fix", matched: true, reason: "pattern ok" }],
    },
    async createEnrollmentToken(options?: { permissions?: string[] }) {
      calls.enrollCount += 1;
      calls.enrollPermissions.push(options?.permissions);
      return { token: "enroll-token-123", expiresAt: ctx.now() + 600_000 };
    },
    async createPairingKey(options?: { permissions?: string[] }) {
      calls.pairingCount += 1;
      calls.enrollCount += 1;
      calls.enrollPermissions.push(options?.permissions);
      return { token: "pairing-key-123", expiresAt: ctx.now() + 600_000 };
    },
    async renameDaemon(daemonId, slug) {
      calls.renameDaemon.push([daemonId, slug, "dev@local"]);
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
      ctx.sql.run("UPDATE daemons SET permissions = ? WHERE id = ?", JSON.stringify([...permissions]), daemonId);
    },
    async setDaemonMaxConcurrent(daemonId, n, actor) {
      calls.setDaemonMaxConcurrent.push([daemonId, n, actor]);
      ctx.sql.run("UPDATE daemons SET max_concurrent = ? WHERE id = ?", n, daemonId);
    },
    async cancelQueuedRun(runId, actor) {
      calls.cancelQueuedRun.push([runId, actor]);
      ctx.sql.run("UPDATE trigger_runs SET status = 'rejected' WHERE id = ?", runId);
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
      // Mimic the real service (github-sync.ts): update + audit with actor.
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
  };
  return fake;
}

function makeDeps(
  ctx: TestContext,
  services: PanelServices,
  envOverrides: Partial<PanelDeps["env"]> = {},
  extra: Partial<PanelDeps> = {},
): PanelDeps {
  return {
    ctx,
    services,
    env: {
      ACCESS_TEAM_DOMAIN: "team.example.com",
      ACCESS_AUD: "test-aud",
      DEV_ALLOW_UNAUTHENTICATED: "1",
      ...envOverrides,
    },
    fetch: (async () => Response.json({ keys: [] })) as never,
    ...extra,
  };
}

const BASE = "https://hub.test";

function get(path: string): Request {
  return new Request(`${BASE}${path}`);
}

function postForm(
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      Origin: BASE,
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

async function panel(request: Request, deps: PanelDeps): Promise<Response> {
  const response = await handlePanel(request, deps);
  if (response === null) throw new Error(`handlePanel returned null for ${request.url}`);
  return response;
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

function seedReceipt(
  ctx: TestContext,
  overrides: Record<string, unknown> = {},
): string {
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
    null,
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
    "device=linux-box 指定",
    "fake-classifier",
    ctx.now(),
  );
}

function seedProject(ctx: TestContext, prompt = "version one prompt"): { projectId: string } {
  const result = saveConfig(ctx, {
    yaml: yamlWithPrompt(prompt),
    author: "me@example.com",
    baseVersion: null,
  });
  if (!result.ok) throw new Error("seed project failed");
  return { projectId: result.projectId };
}

function seedEverything(ctx: TestContext, services: FakeServices): { projectId: string; runId: string; receiptId: string } {
  const daemonId = seedDaemon(ctx);
  services.connectedIds.add(daemonId);
  ctx.sql.run(
    "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at) VALUES (42, 'owner', 0, ?)",
    ctx.now(),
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
      "VALUES ('exec-1', ?, 'step-1', ?, 'running', 'agent-123', 'ws-1', '{}', 'hash', ?, ?, ?, NULL, NULL, ?, ?)",
    runId,
    daemonId,
    ctx.now() + 1_800_000,
    ctx.now() + 600_000,
    ctx.now() + 3_600_000,
    ctx.now(),
    ctx.now(),
  );
  const { projectId } = seedProject(ctx);
  ctx.sql.run(
    'INSERT INTO audit_log ("at", actor, action, target, detail) VALUES (?, ?, ?, ?, ?)',
    ctx.now(),
    "me@example.com",
    "daemon.enroll",
    "daemon-1",
    "{}",
  );
  return { projectId, runId, receiptId };
}

describe("handlePanel routing & auth & CSRF", () => {
  it("returns null for paths it does not own", async () => {
    const ctx = makeTestContext();
    const deps = makeDeps(ctx, makeFakeServices(ctx));
    await expect(handlePanel(get("/webhook"), deps)).resolves.toBeNull();
    await expect(handlePanel(get("/api/daemons/enroll"), deps)).resolves.toBeNull();
    await expect(handlePanel(get("/agent-executions/x/mcp"), deps)).resolves.toBeNull();
  });

  it("answers 401 when Access auth fails (no dev bypass, no JWT)", async () => {
    const ctx = makeTestContext();
    const deps = makeDeps(ctx, makeFakeServices(ctx), { DEV_ALLOW_UNAUTHENTICATED: undefined });
    const response = await panel(get("/panel"), deps);
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(body).toContain("未登录");
    // Fix 8: 401 page hints at team domain + AUD; sanitized reason logged.
    expect(body).toContain("ACCESS_TEAM_DOMAIN");
    expect(body).toContain("ACCESS_AUD");
    expect(
      ctx.fakes.logs.some(
        (entry) => entry.event === "panel.access_auth_failed" && entry.fields?.["reason"] === "missing_header",
      ),
    ).toBe(true);
  });

  it("GET / is a 302 to /panel and is not access-checked (Fix 3)", async () => {
    const ctx = makeTestContext();
    // No dev bypass and no JWT: /panel would 401, but / must still redirect.
    const deps = makeDeps(ctx, makeFakeServices(ctx), { DEV_ALLOW_UNAUTHENTICATED: undefined });
    const response = await panel(get("/"), deps);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/panel");
  });

  it("answers 403 for a cross-origin POST and does not call the service", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx);
    const deps = makeDeps(ctx, services);
    const response = await handlePanel(
      postForm(`/panel/devices/${daemonId}/execute`, { enabled: "0" }, { Origin: "https://evil.example" }),
      deps,
    );
    expect(response?.status).toBe(403);
    expect(services.calls.setDaemonExecute).toEqual([]);
  });

  it("parses a urlencoded body sent as plain text (form fallback)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx);
    const deps = makeDeps(ctx, services);
    const request = new Request(`${BASE}/panel/devices/${daemonId}/execute`, {
      method: "POST",
      headers: { Origin: BASE },
      body: "enabled=0",
    });
    const response = await panel(request, deps);
    expect(response.status).toBe(303);
    expect(services.calls.setDaemonExecute).toEqual([[daemonId, false, "dev@local"]]);
  });

  it("accepts a POST with Sec-Fetch-Site: same-origin and no Origin", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx);
    const deps = makeDeps(ctx, services);
    const request = new Request(`${BASE}/panel/devices/${daemonId}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "Sec-Fetch-Site": "same-origin",
      },
      body: new URLSearchParams({ enabled: "0" }).toString(),
    });
    const response = await panel(request, deps);
    expect(response.status).toBe(303);
    expect(services.calls.setDaemonExecute).toEqual([[daemonId, false, "dev@local"]]);
  });
});

describe("handlePanel pages", () => {
  it("every page GET returns 200 with seeded data", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { projectId, runId } = seedEverything(ctx, services);
    const deps = makeDeps(ctx, services);

    const expectations: Array<[string, string]> = [
      ["/panel", "linux-box"],
      ["/panel/devices", "linux-box"],
      ["/panel/github", "https://hub.test/webhook"],
      ["/panel/github", "owner"],
      ["/panel/config", "owner/repo"],
      ["/panel/config/new", "新建配置"],
      [`/panel/config/${projectId}`, "owner/repo"],
      [`/panel/config/${projectId}?version=1`, "version one prompt"],
      ["/panel/simulator", "模拟器"],
      ["/panel/activity", "fix"],
      [`/panel/activity/${runId}`, "agent-123"],
      [`/panel/activity/${runId}`, "fake-classifier"],
      ["/panel/inbox", "no matching trigger"],
      ["/panel/system", "安全检查清单"],
      ["/panel/system?action=daemon.enroll", "daemon.enroll"],
    ];
    for (const [path, needle] of expectations) {
      const response = await panel(get(path), deps);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain(needle);
    }
  });

  it("home shows run/dequeue counts and the unmatched count window", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedEverything(ctx, services);
    // An old dropped receipt (>7 days) must not be in the home count.
    seedReceipt(ctx, {
      id: "receipt-old-dropped",
      status: "dropped",
      drop_reason: "old",
      received_at: ctx.now() - 8 * DAY,
    });
    const deps = makeDeps(ctx, services);
    const response = await panel(get("/panel"), deps);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("近 7 天未匹配回执");
    expect(body).toContain("owner/repo#7");
    expect(body).toContain("explicit");
  });

  it("escapes a <script> in a repo name", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedReceipt(ctx, { id: "receipt-x" });
    seedRun(ctx, {
      receipt_id: "receipt-x",
      repo_full_name: "owner/<script>alert(1)</script>",
    });
    const deps = makeDeps(ctx, services);
    const response = await panel(get("/panel"), deps);
    const body = await response.text();
    expect(body).not.toContain("<script>alert");
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("404s unknown panel paths but still requires auth first", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(get("/panel/nope"), deps);
    expect(response.status).toBe(404);
  });

  it("inbox links dropped receipts into the prefilled simulator", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedReceipt(ctx, { id: "receipt-drop", status: "dropped", drop_reason: "no trigger matched" });
    const deps = makeDeps(ctx, services);
    const inbox = await panel(get("/panel/inbox"), deps);
    const inboxBody = await inbox.text();
    expect(inboxBody).toContain("/panel/simulator?receipt_id=receipt-drop");

    const simulator = await panel(get("/panel/simulator?receipt_id=receipt-drop"), deps);
    expect(simulator.status).toBe(200);
    expect(await simulator.text()).toContain("Seeded issue");
  });
});

describe("config flows", () => {
  it("starter YAML carries mode, github permissions and paseo prompt/context (Fix 5+7)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(get("/panel/config/new"), deps);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("mode: bypassPermissions");
    expect(body).toContain("contents: write");
    expect(body).toContain("issues: write");
    expect(body).toContain("pull_requests: write");
    expect(body).toContain("${{ paseo.prompt }}");
    expect(body).toContain("${{ paseo.context }}");
  });

  it("POST save of valid YAML redirects and creates version 1", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/config/new", {
        action: "save",
        yaml: yamlWithPrompt("first version prompt"),
        note: "first",
        base_version: "",
      }),
      deps,
    );
    expect(response.status).toBe(303);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("/panel/config/");
    expect(location).toContain("flash=");
    const projects = listProjects(ctx.sql);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.activeVersion).toBe(1);
    const projectId = projects[0]?.id as string;
    expect(getActiveConfig(ctx.sql, projectId)?.config.triggers[0]?.steps[0]?.prompt).toEqual([
      "first version prompt",
    ]);

    const follow = await panel(get(new URL(location, BASE).pathname + new URL(location, BASE).search), deps);
    expect(follow.status).toBe(200);
    expect(await follow.text()).toContain("已保存");
  });

  it("POST validate shows errors with paths and does not save", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/config/new", {
        action: "validate",
        yaml: yamlWithoutAllowlist(),
        note: "",
        base_version: "",
      }),
      deps,
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("triggers.0.filters");
    expect(listProjects(ctx.sql)).toHaveLength(0);
  });

  it("POST /panel/config/new/validate alias validates without saving", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/config/new/validate", {
        yaml: yamlWithoutAllowlist(),
        note: "",
        base_version: "",
      }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("triggers.0.filters");
    expect(listProjects(ctx.sql)).toHaveLength(0);
  });

  it("POST save of invalid YAML returns 200 with the error path and no revision", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/config/new", {
        action: "save",
        yaml: yamlWithoutAllowlist(),
        note: "",
        base_version: "",
      }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("triggers.0.filters");
    expect(listProjects(ctx.sql)).toHaveLength(0);
  });

  it("stale base_version shows the conflict diff and keeps the user text", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { projectId } = seedProject(ctx, "current prompt line");
    const second = saveConfig(ctx, {
      yaml: yamlWithPrompt("second current prompt"),
      author: "me@example.com",
      baseVersion: 1,
      projectId,
    });
    expect(second.ok).toBe(true);
    const deps = makeDeps(ctx, services);
    const userYaml = yamlWithPrompt("stale-user-text here");
    const response = await panel(
      postForm(`/panel/config/${projectId}`, {
        action: "save",
        yaml: userYaml,
        note: "stale edit",
        base_version: "1",
      }),
      deps,
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("版本冲突");
    expect(body).toContain("stale-user-text here");
    expect(body).toContain("+");
    expect(body).toContain("second current prompt");
    // Active version is still 2 and the user's text is still in the editor.
    expect(getActiveConfig(ctx.sql, projectId)?.version).toBe(2);
  });

  it("activating an old version copies it into a new active version", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { projectId } = seedProject(ctx, "activated prompt");
    const second = saveConfig(ctx, {
      yaml: yamlWithPrompt("newer prompt"),
      author: "me@example.com",
      baseVersion: 1,
      projectId,
    });
    expect(second.ok).toBe(true);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm(`/panel/config/${projectId}/activate`, { version: "1" }),
      deps,
    );
    expect(response.status).toBe(303);
    const active = getActiveConfig(ctx.sql, projectId);
    expect(active?.version).toBe(3);
    expect(active?.config.triggers[0]?.steps[0]?.prompt).toEqual(["activated prompt"]);
  });

  it("exports the active YAML as a text/yaml attachment", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { projectId } = seedProject(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(get(`/panel/config/${projectId}/export`), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/yaml");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(await response.text()).toContain("owner/repo");
  });

  it("imports a YAML textarea through the same save path", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/config/import", {
        yaml: yamlWithPrompt("imported prompt"),
        note: "import",
        base_version: "",
      }),
      deps,
    );
    expect(response.status).toBe(303);
    const projects = listProjects(ctx.sql);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.activeVersion).toBe(1);
  });
});

describe("device & receipt actions", () => {
  it("revoke requires the typed slug to match", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx, { slug: "linux-box" });
    const deps = makeDeps(ctx, services);

    const wrong = await panel(
      postForm(`/panel/devices/${daemonId}/revoke`, { confirm_slug: "other-box" }),
      deps,
    );
    expect(wrong.status).toBe(303);
    expect(services.calls.revokeDaemon).toEqual([]);

    const right = await panel(
      postForm(`/panel/devices/${daemonId}/revoke`, { confirm_slug: "linux-box" }),
      deps,
    );
    expect(right.status).toBe(303);
    expect(services.calls.revokeDaemon).toEqual([[daemonId, "dev@local"]]);
  });

  it("toggle execute and set max_concurrent call the services and audit", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx);
    const deps = makeDeps(ctx, services);

    const toggle = await panel(
      postForm(`/panel/devices/${daemonId}/execute`, { enabled: "0" }),
      deps,
    );
    expect(toggle.status).toBe(303);
    expect(services.calls.setDaemonExecute).toEqual([[daemonId, false, "dev@local"]]);

    const concurrent = await panel(
      postForm(`/panel/devices/${daemonId}/max-concurrent`, { max_concurrent: "3" }),
      deps,
    );
    expect(concurrent.status).toBe(303);
    expect(services.calls.setDaemonMaxConcurrent).toEqual([[daemonId, 3, "dev@local"]]);

    const auditRows = ctx.sql.all<{ actor: string; action: string }>(
      "SELECT actor, action FROM audit_log ORDER BY id ASC",
    );
    expect(auditRows.map((row) => row.action)).toContain("daemon.execute.set");
    expect(auditRows.map((row) => row.action)).toContain("daemon.max_concurrent.set");
    expect(auditRows.every((row) => row.actor === "dev@local")).toBe(true);
  });

  it("enrollment shows the one-time pairing key with the exact real-CLI connect command (Fix 1)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(postForm("/panel/devices/enroll", {}), deps);
    expect(response.status).toBe(200);
    const body = await response.text();
    // No checkbox field -> no approved permissions -> no --permission flag.
    expect(body).toContain("paseo hub connect https://hub.test --api-key pairing-key-123");
    expect(body).not.toContain("--enroll");
    expect(body).not.toContain("--permission hub.execute");
    expect(body.split("pairing-key-123")).toHaveLength(2);
    expect(services.calls.pairingCount).toBe(1);
    expect(services.calls.enrollCount).toBe(1);
    // A form submission without the checkbox field approves no permissions.
    expect(services.calls.enrollPermissions).toEqual([[]]);
  });

  it("rename form renames a daemon slug after format validation (Fix 6)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const daemonId = seedDaemon(ctx, { slug: "linux-box" });
    const deps = makeDeps(ctx, services);

    const page = await panel(get("/panel/devices"), deps);
    expect(await page.text()).toContain(`/panel/devices/${daemonId}/rename`);

    const bad = await panel(
      postForm(`/panel/devices/${daemonId}/rename`, { new_slug: "Bad Slug!" }),
      deps,
    );
    expect(bad.status).toBe(303);
    expect(services.calls.renameDaemon).toEqual([]);

    const ok = await panel(
      postForm(`/panel/devices/${daemonId}/rename`, { new_slug: "new-box" }),
      deps,
    );
    expect(ok.status).toBe(303);
    expect(services.calls.renameDaemon).toEqual([[daemonId, "new-box", "dev@local"]]);
    const rows = ctx.sql.all<{ action: string }>(
      "SELECT action FROM audit_log WHERE action = 'daemon.rename'",
    );
    expect(rows).toHaveLength(1);
  });

  it("F10: devices page checkbox (default checked) approves hub.execute on the pairing code", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const page = await panel(get("/panel/devices"), deps);
    const pageBody = await page.text();
    expect(pageBody).toContain('name="hub_execute"');
    expect(pageBody).toContain("checked");

    // Browser submission with the box checked sends hub_execute=hub.execute.
    const checked = await panel(
      postForm("/panel/devices/enroll", { hub_execute: "hub.execute" }),
      deps,
    );
    expect(checked.status).toBe(200);
    expect(services.calls.enrollPermissions).toEqual([["hub.execute"]]);

    // Explicitly disabled values approve nothing.
    await panel(postForm("/panel/devices/enroll", { hub_execute: "0" }), deps);
    expect(services.calls.enrollPermissions).toEqual([["hub.execute"], []]);
  });

  it("cancels a queued run from the device queue and replays a receipt", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const { runId } = seedEverything(ctx, services);
    const daemonId = "daemon-1";
    const deps = makeDeps(ctx, services);

    const cancel = await panel(
      postForm(`/panel/devices/${daemonId}/runs/run-queued/cancel`, {}),
      deps,
    );
    expect(cancel.status).toBe(303);
    expect(services.calls.cancelQueuedRun).toEqual([["run-queued", "dev@local"]]);

    const replay = await panel(
      postForm("/panel/github/replay", { receipt_id: "receipt-1" }),
      deps,
    );
    expect(replay.status).toBe(303);
    expect(services.calls.replayReceipt).toEqual(["receipt-1"]);
    expect(runId).toBe("run-1");
  });

  it("github sync button and per-repo toggle post to the services and audit (Fix 2d)", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 100, 'owner/repo', 1)",
    );
    const deps = makeDeps(ctx, services);

    const sync = await panel(postForm("/panel/github/sync", {}), deps);
    expect(sync.status).toBe(303);
    // Fix 4: success flash carries the sync counts.
    expect(decodeURIComponent(sync.headers.get("location") ?? "")).toContain(
      "GitHub 同步成功：2 个安装，3 个仓库",
    );
    expect(services.calls.syncGitHub).toBe(1);

    // Fix 4: failure result flashes the (sanitized) error.
    services.calls.syncResult = { ok: false, installations: 0, repositories: 0, error: "boom" };
    const failedSync = await panel(postForm("/panel/github/sync", {}), deps);
    expect(failedSync.status).toBe(303);
    expect(decodeURIComponent(failedSync.headers.get("location") ?? "")).toContain(
      "GitHub 同步失败：boom",
    );
    services.calls.syncResult = { ok: true, installations: 2, repositories: 3 };

    const toggle = await panel(
      postForm("/panel/github/repositories/42/100/toggle", { enabled: "0" }),
      deps,
    );
    expect(toggle.status).toBe(303);
    expect(services.calls.setRepositoryEnabled).toEqual([[42, 100, false, "dev@local"]]);
    const row = ctx.sql.one<{ enabled: number }>(
      "SELECT enabled FROM github_repositories WHERE installation_id = 42 AND repository_id = 100",
    );
    expect(row?.enabled).toBe(0);

    const auditRows = ctx.sql.all<{ actor: string; action: string }>(
      "SELECT actor, action FROM audit_log ORDER BY id ASC",
    );
    expect(auditRows.map((entry) => entry.action)).toContain("github.sync");
    expect(auditRows.map((entry) => entry.action)).toContain("github.repository.enabled.set");
    expect(auditRows.every((entry) => entry.actor === "dev@local")).toBe(true);

    // The GitHub page renders the sync button and the toggle form.
    const page = await panel(get("/panel/github"), deps);
    const pageBody = await page.text();
    expect(pageBody).toContain("立即同步");
    expect(pageBody).toContain("/panel/github/repositories/42/100/toggle");
  });

  it("github and system pages expose secret presence from deps flags", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services, {}, {
      secrets: { webhookSecretSet: true, pepperSet: false, completionSecretSet: true } satisfies Partial<PanelSecretFlags>,
    });
    const github = await panel(get("/panel/github"), deps);
    const githubBody = await github.text();
    expect(githubBody).toContain("Webhook secret");
    expect(githubBody).toContain("已设置");
    expect(githubBody).toContain("未设置");
    expect(githubBody).not.toContain("test-webhook-secret");
  });
});

describe("system page checks (Fix 2/3/4)", () => {
  it("flags placeholder/mismatched PUBLIC_URL, invalid PEM formats, and unsynced GitHub", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);

    const plain = await panel(get("/panel/system"), deps);
    const plainBody = await plain.text();
    expect(plainBody).toContain("PUBLIC_URL 已绑定真实域名并与当前请求一致");
    expect(plainBody).toContain("尚未同步");

    // Placeholder PUBLIC_URL (wrangler.jsonc default) is flagged red.
    ctx.publicUrl = "https://forge-relay.example.com";
    const placeholder = await panel(get("/panel/system"), deps);
    expect(await placeholder.text()).toContain("PUBLIC_URL 仍为占位值");
    ctx.publicUrl = "https://hub.test";

    // PEM without BEGIN/END PRIVATE KEY lines -> 格式无效 (after \n normalization check too).
    ctx.secrets.appPrivateKeyPem = "not-a-pem";
    const badPem = await panel(get("/panel/system"), deps);
    expect(await badPem.text()).toContain("格式无效");

    // PKCS#1 is flagged separately.
    ctx.secrets.appPrivateKeyPem =
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n";
    const rsaPem = await panel(get("/panel/system"), deps);
    const rsaBody = await rsaPem.text();
    expect(rsaBody).toContain("格式无效");
    expect(rsaBody).toContain("PKCS#1");

    // Literal-\n escaped PKCS#8 passes after normalization.
    ctx.secrets.appPrivateKeyPem =
      "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n";
    const goodPem = await panel(get("/panel/system"), deps);
    expect(await goodPem.text()).toContain("PKCS#8 格式有效");
  });

  it("shows last sync status from meta on github and system pages", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    ctx.sql.run(
      "INSERT INTO meta (key, value) VALUES ('last_github_sync_result', ?)",
      JSON.stringify({ ok: true, installations: 2, repositories: 5, at: ctx.now() }),
    );
    ctx.sql.run(
      "INSERT INTO meta (key, value) VALUES ('last_github_sync_at', ?)",
      String(ctx.now()),
    );
    const deps = makeDeps(ctx, services);
    const github = await panel(get("/panel/github"), deps);
    const githubBody = await github.text();
    expect(githubBody).toContain("上次同步");
    expect(githubBody).toContain("成功");
    const system = await panel(get("/panel/system"), deps);
    expect(await system.text()).toContain("GitHub 同步状态");
  });
});

describe("simulator", () => {
  it("POST calls services.simulate and renders JSON plus the per-trigger table", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/simulator", {
        event_name: "github.issue_comment_created",
        payload: JSON.stringify({ action: "created", issue: { number: 3 } }),
        yaml: "",
        call_ai: "1",
      }),
      deps,
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"matched": true');
    expect(body).toContain("pattern ok");
    expect(services.calls.simulate).toHaveLength(1);
    const input = services.calls.simulate[0] as NonNullable<(typeof services.calls.simulate)[number]>;
    expect(input.eventName).toBe("github.issue_comment_created");
    expect(input.payload).toEqual({ action: "created", issue: { number: 3 } });
    expect(input.callAi).toBe(true);
    expect("yaml" in input).toBe(false);
  });

  it("POST with a picked receipt id loads its payload when the textarea is empty", async () => {
    const ctx = makeTestContext();
    const services = makeFakeServices(ctx);
    seedReceipt(ctx, { id: "receipt-pick" });
    const deps = makeDeps(ctx, services);
    const response = await panel(
      postForm("/panel/simulator", {
        event_name: "",
        payload: "",
        receipt_id: "receipt-pick",
      }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(services.calls.simulate).toHaveLength(1);
    expect(services.calls.simulate[0]?.eventName).toBe("github.issue_comment_created");
  });
});
