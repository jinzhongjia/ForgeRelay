import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { createApiKey, revokeApiKey, type ApiKeyScope } from "../auth/apikeys";
import { createSession, sessionCookieName } from "../auth/sessions";
import { handlePanelApi, type PanelApiDeps } from "../panel/api/router";
import { makeStubServices } from "../../test/auth-panel";
import type { PanelDeps } from "../panel/services";
import { handleV1Request } from "./v1";
import { nextSent, reply, seedProviderDaemon } from "../../test/daemon-providers";
import { promptPartialByteLength } from "../config/partials";

// Agent config API (spec §4 + §5): Bearer-only auth (cookies ignored),
// scope gates (debug:read refused everywhere, config:read cannot write),
// 401 for revoked/expired, and the config read/validate/save semantics
// shared with the panel — including the token:<prefix> audit actor.

const VALID_YAML = [
  "repo: owner/repo",
  "environments:",
  "  - name: linux",
  "    kind: daemon",
  "    daemon: linux-box",
  "    cwd: /src/repo",
  "triggers:",
  "  - name: ask",
  "    on: github.issue_comment_created",
  "    max_runtime: 1h",
  '    filters: { pattern: "/ask", from_users: [me] }',
  "    steps:",
  "      - id: ask",
  "        environment: linux",
  "        max_runtime: 30m",
  "        idle_timeout: 5m",
  "        agent: { provider: claude, mode: acceptEdits }",
  "        prompt:",
  '          - text: "${{ paseo.prompt }}"',
  "",
].join("\n");

function seedAccount(ctx: TestContext): string {
  const id = ctx.uuid();
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO accounts (id, username, password_hash, totp_secret_ciphertext, totp_last_counter, failed_logins, locked_until, password_changed_at, created_at) VALUES (?, 'jinzhongjia', 'x', 'y', NULL, 0, NULL, ?, ?)",
    id,
    now,
    now,
  );
  return id;
}

interface Minted {
  key: string;
  id: string;
  prefix: string;
  expiresAt: number;
}

async function mint(
  ctx: TestContext,
  accountId: string,
  scopes: readonly ApiKeyScope[],
  name = "device: test-agent",
): Promise<Minted> {
  const created = await createApiKey(ctx.sql, {
    accountId,
    name,
    expiresInSeconds: 2_592_000,
    nowMs: ctx.now(),
    pepper: ctx.secrets.pepper,
    uuid: () => ctx.uuid(),
    randomBytes: (n) => ctx.randomBytes(n),
    scopes,
  });
  return {
    key: created.key,
    id: created.row.id,
    prefix: created.row.prefix,
    expiresAt: created.row.expires_at,
  };
}

function v1Request(
  path: string,
  options: { token?: string; method?: string; body?: unknown; cookie?: string } = {},
): Request {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  const method = options.method ?? "GET";
  if (method !== "GET") headers["content-type"] = "application/json";
  return new Request(`https://hub.test${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify(options.body ?? {}),
  });
}

describe("v1 authentication and scopes", () => {
  it("401 without a token (www-authenticate), and a session cookie alone is still 401", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const session = await createSession(ctx.sql, {
      accountId,
      nowMs: ctx.now(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    const cookie = `${sessionCookieName(ctx.publicUrl)}=${session.token}`;

    const noAuth = await handleV1Request(ctx, v1Request("/api/v1/whoami"));
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toBe("Bearer");
    expect(((await noAuth.json()) as Record<string, unknown>).error).toBe("unauthorized");

    const cookieOnly = await handleV1Request(ctx, v1Request("/api/v1/whoami", { cookie }));
    expect(cookieOnly.status).toBe(401);
    expect(((await cookieOnly.json()) as Record<string, unknown>).error).toBe("unauthorized");

    const garbage = await handleV1Request(ctx, v1Request("/api/v1/whoami", { token: "frk_nope" }));
    expect(garbage.status).toBe(401);
    await garbage.text();
  });

  it("debug:read keys get 403 insufficient_scope on every v1 route", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const debug = await mint(ctx, accountId, ["debug:read"], "debug-pull");
    const calls: Array<[string, Request]> = [
      ["whoami", v1Request("/api/v1/whoami", { token: debug.key })],
      ["reference", v1Request("/api/v1/reference", { token: debug.key })],
      ["projects", v1Request("/api/v1/projects", { token: debug.key })],
      ["devices", v1Request("/api/v1/devices", { token: debug.key })],
      [
        "validate",
        v1Request("/api/v1/config/validate", {
          token: debug.key,
          method: "POST",
          body: { yaml: VALID_YAML },
        }),
      ],
      [
        "configs",
        v1Request("/api/v1/configs", {
          token: debug.key,
          method: "POST",
          body: { yaml: VALID_YAML, baseVersion: null },
        }),
      ],
    ];
    for (const [label, req] of calls) {
      const res = await handleV1Request(ctx, req);
      expect(res.status, label).toBe(403);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error, label).toBe("insufficient_scope");
      expect(typeof body.required).toBe("string");
    }
  });

  it("revoked and expired tokens are 401", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const revoked = await mint(ctx, accountId, ["config:read"]);
    revokeApiKey(ctx.sql, revoked.id, accountId, ctx.now());
    const revokedRes = await handleV1Request(
      ctx,
      v1Request("/api/v1/whoami", { token: revoked.key }),
    );
    expect(revokedRes.status).toBe(401);
    await revokedRes.text();

    const expired = await mint(ctx, accountId, ["config:read"]);
    ctx.sql.run("UPDATE api_keys SET expires_at = ? WHERE id = ?", ctx.now() - 1000, expired.id);
    const expiredRes = await handleV1Request(
      ctx,
      v1Request("/api/v1/whoami", { token: expired.key }),
    );
    expect(expiredRes.status).toBe(401);
    await expiredRes.text();
  });

  it("config:read cannot POST /api/v1/configs (403, required config:write); whoami shape is exact", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const reader = await mint(ctx, accountId, ["config:read"]);

    const who = await handleV1Request(ctx, v1Request("/api/v1/whoami", { token: reader.key }));
    expect(who.status).toBe(200);
    expect(who.headers.get("cache-control")).toBe("no-store");
    expect(await who.json()).toEqual({
      name: "device: test-agent",
      scopes: ["config:read"],
      expiresAt: reader.expiresAt,
    });

    const save = await handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: reader.key,
        method: "POST",
        body: { yaml: VALID_YAML, baseVersion: null },
      }),
    );
    expect(save.status).toBe(403);
    const body = (await save.json()) as Record<string, unknown>;
    expect(body.error).toBe("insufficient_scope");
    expect(body.required).toBe("config:write");
  });

  it("bearer config tokens are still rejected on panel non-debug and debug routes", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const configToken = await mint(ctx, accountId, ["config:read", "config:write"]);
    const deps: PanelDeps = {
      ctx,
      services: makeStubServices(ctx),
      env: {},
      setupToken: "",
      passwordIterations: 1000,
    };
    for (const path of ["/panel/api/overview", "/panel/api/debug/tables", "/panel/api/configs"]) {
      const res = await handlePanelApi(
        new Request(`https://hub.test${path}`, {
          headers: { authorization: `Bearer ${configToken.key}` },
        }),
        deps as PanelApiDeps,
      );
      expect(res.status, path).toBe(401);
      await res.text();
    }
  });

  it("rate-limits at 120/min per api key", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read"]);
    for (let i = 0; i < 120; i += 1) {
      const res = await handleV1Request(ctx, v1Request("/api/v1/whoami", { token: token.key }));
      expect(res.status, `request ${i + 1}`).toBe(200);
      await res.text();
    }
    const over = await handleV1Request(ctx, v1Request("/api/v1/whoami", { token: token.key }));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    await over.text();
  });
});

describe("v1 config API", () => {
  it("reference exposes the schema (continuation/title/background), events and starter YAML", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read"]);
    const res = await handleV1Request(ctx, v1Request("/api/v1/reference", { token: token.key }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      schemaReference: string;
      events: string[];
      starterYaml: string;
      partials: string[];
    };
    expect(body.partials).toEqual([]);
    expect(body.schemaReference).toContain('{ include: "partials/x.md" }');
    expect(body.schemaReference).toContain("continuation");
    expect(body.schemaReference).toContain('"conversation"');
    expect(body.schemaReference).toContain("- title:");
    expect(body.schemaReference).toContain("- background:");
    expect(body.schemaReference).toContain("github.pull_request_ci_failed");
    expect(body.schemaReference).toContain("event.workflow_run_url");
    expect(body.events).toEqual([
      "github.issue_created",
      "github.pull_request_created",
      "github.pull_request_ready_for_review",
      "github.pull_request_synchronized",
      "github.issue_comment_created",
      "github.pull_request_comment_created",
      "github.issue_label_added",
      "github.pull_request_label_added",
      "github.pull_request_ci_failed",
      "webhook.received",
      "schedule.tick",
    ]);
    expect(body.schemaReference).toContain("schedule.tick");
    expect(body.schemaReference).toContain("schedule.triggerName");
    expect(body.starterYaml).toContain("repo: owner/repo");
  });

  it("validate mirrors panel semantics (200 with ok flag and issues)", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read"]);

    const good = await handleV1Request(
      ctx,
      v1Request("/api/v1/config/validate", {
        token: token.key,
        method: "POST",
        body: { yaml: VALID_YAML },
      }),
    );
    expect(good.status).toBe(200);
    const goodBody = (await good.json()) as { ok: boolean; errors: unknown[] };
    expect(goodBody.ok).toBe(true);
    expect(goodBody.errors).toEqual([]);

    const bad = await handleV1Request(
      ctx,
      v1Request("/api/v1/config/validate", {
        token: token.key,
        method: "POST",
        body: { yaml: "repo: [broken" },
      }),
    );
    expect(bad.status).toBe(200);
    const badBody = (await bad.json()) as { ok: boolean; errors: unknown[] };
    expect(badBody.ok).toBe(false);
    expect(badBody.errors.length).toBeGreaterThan(0);
  });

  it("save -> list/get/revisions round-trip; conflict 409; invalid 422; audit actor is token:<prefix>", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read", "config:write"]);

    const save = await handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: token.key,
        method: "POST",
        body: { yaml: VALID_YAML, baseVersion: null, note: "agent save" },
      }),
    );
    expect(save.status).toBe(200);
    const saved = (await save.json()) as {
      projectId: string;
      version: number;
      warnings: unknown[];
    };
    expect(saved.version).toBe(1);
    expect(Array.isArray(saved.warnings)).toBe(true);

    const auditRow = ctx.sql.one<{ actor: string; action: string }>(
      "SELECT actor, action FROM audit_log WHERE action = 'config.save' ORDER BY id DESC LIMIT 1",
    );
    expect(auditRow?.actor).toBe(`token:${token.prefix}`);
    expect(auditRow?.action).toBe("config.save");

    const list = await handleV1Request(ctx, v1Request("/api/v1/projects", { token: token.key }));
    const listBody = (await list.json()) as { projects: Array<Record<string, unknown>> };
    expect(listBody.projects).toHaveLength(1);
    expect(listBody.projects[0]).toMatchObject({
      id: saved.projectId,
      repo: "owner/repo",
      activeVersion: 1,
    });
    expect(typeof listBody.projects[0]?.updatedAt).toBe("number");

    const detail = await handleV1Request(
      ctx,
      v1Request(`/api/v1/projects/${saved.projectId}/config`, { token: token.key }),
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual({
      projectId: saved.projectId,
      repo: "owner/repo",
      version: 1,
      yaml: VALID_YAML,
    });

    const revisions = await handleV1Request(
      ctx,
      v1Request(`/api/v1/projects/${saved.projectId}/revisions`, { token: token.key }),
    );
    const revBody = (await revisions.json()) as { revisions: Array<Record<string, unknown>> };
    expect(revBody.revisions).toHaveLength(1);
    expect(revBody.revisions[0]).toMatchObject({
      version: 1,
      author: `token:${token.prefix}`,
      note: "agent save",
    });

    const missing = await handleV1Request(
      ctx,
      v1Request("/api/v1/projects/nope/config", { token: token.key }),
    );
    expect(missing.status).toBe(404);
    await missing.text();

    const conflict = await handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: token.key,
        method: "POST",
        body: { yaml: VALID_YAML, baseVersion: null },
      }),
    );
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as Record<string, unknown>;
    expect(conflictBody.error).toBe("conflict");
    expect(conflictBody.currentVersion).toBe(1);
    expect(String(conflictBody.currentYaml)).toContain("repo: owner/repo");

    const invalid = await handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: token.key,
        method: "POST",
        body: { yaml: "repo: [broken", baseVersion: 1 },
      }),
    );
    expect(invalid.status).toBe(422);
    const invalidBody = (await invalid.json()) as { errors: unknown[]; warnings: unknown[] };
    expect(invalidBody.errors.length).toBeGreaterThan(0);
    expect(Array.isArray(invalidBody.warnings)).toBe(true);
  });

  it("save and validate are gated by daemon agent validation (422 with field path)", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read", "config:write"]);
    const { daemonId, generation } = await seedProviderDaemon(ctx, { slug: "linux-box" });

    const pending = handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: token.key,
        method: "POST",
        body: { yaml: VALID_YAML, baseVersion: null },
      }),
    );
    const request = await nextSent(ctx, daemonId, "hub.execution.agent.validate.request");
    expect(request).toMatchObject({ cwd: "/src/repo", provider: "claude", modeId: "acceptEdits" });
    await reply(ctx, daemonId, generation, "hub.execution.agent.validate.response", {
      requestId: request["requestId"],
      valid: false,
      issues: [{ path: ["provider"], message: "Provider 'claude' is unavailable" }],
      error: null,
    });
    const save = await pending;
    expect(save.status).toBe(422);
    const body = (await save.json()) as { error: string; errors: Array<{ path: unknown[] }> };
    expect(body.error).toBe("validation_failed");
    expect(body.errors[0]!.path).toEqual(["triggers", 0, "steps", 0, "agent", "provider"]);
    expect(ctx.sql.one("SELECT id FROM projects")).toBeUndefined();
  });

  it("devices list exposes only slug/name/connected/status/lastSeenAt; slug projects resolve (404 unknown)", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read"]);
    ctx.sql.run(
      "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, credential_verifier, status, generation, max_concurrent, connected, last_seen_at, created_at) VALUES ('daemon-1', 'linux-box', 'machine-secret', 'Linux Box', 'host', 'linux', '1.0', '[\"hub.execute\"]', 'verifier-secret', 'active', 1, 1, 1, ?, ?)",
      ctx.now() - 1000,
      ctx.now(),
    );

    const res = await handleV1Request(ctx, v1Request("/api/v1/devices", { token: token.key }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { devices: Array<Record<string, unknown>> };
    expect(body.devices).toHaveLength(1);
    expect(Object.keys(body.devices[0] as object).sort()).toEqual([
      "connected",
      "lastSeenAt",
      "name",
      "slug",
      "status",
    ]);
    expect(body.devices[0]).toMatchObject({
      slug: "linux-box",
      name: "Linux Box",
      connected: true,
      status: "active",
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain("verifier-secret");
    expect(text).not.toContain("machine-secret");
    expect(text).not.toContain("daemon-1");

    const projects = await handleV1Request(
      ctx,
      v1Request("/api/v1/devices/linux-box/projects", { token: token.key }),
    );
    expect(projects.status).toBe(200);
    expect(await projects.json()).toEqual({ projects: [] });

    const unknown = await handleV1Request(
      ctx,
      v1Request("/api/v1/devices/nope/projects", { token: token.key }),
    );
    expect(unknown.status).toBe(404);
    await unknown.text();
  });

  it("POST without JSON content type is rejected", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read", "config:write"]);
    const res = await handleV1Request(
      ctx,
      new Request("https://hub.test/api/v1/configs", {
        method: "POST",
        headers: { authorization: `Bearer ${token.key}`, "content-type": "text/plain" },
        body: "yaml=hi",
      }),
    );
    expect(res.status).toBe(400);
    await res.text();
  });
});

describe("v1 prompt partials API", () => {
  const INCLUDE_YAML = [
    "repo: owner/repo",
    "environments:",
    "  - name: linux",
    "    kind: daemon",
    "    daemon: linux-box",
    "    cwd: /src/repo",
    "triggers:",
    "  - name: ask",
    "    on: github.issue_comment_created",
    "    max_runtime: 1h",
    '    filters: { pattern: "/ask", from_users: [me] }',
    "    steps:",
    "      - id: ask",
    "        environment: linux",
    "        max_runtime: 30m",
    "        idle_timeout: 5m",
    "        agent: { provider: claude, mode: acceptEdits }",
    "        prompt:",
    '          - include: "partials/shared.md"',
    "",
  ].join("\n");

  it("CRUD with optimistic versioning, scopes, and audit actor token:<prefix>", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const writer = await mint(ctx, accountId, ["config:read", "config:write"]);
    const reader = await mint(ctx, accountId, ["config:read"]);

    // Read token cannot write.
    const denied = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", {
        token: reader.key,
        method: "PUT",
        body: { content: "x", baseVersion: null },
      }),
    );
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as Record<string, unknown>).required).toBe("config:write");

    // Create.
    const created = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", {
        token: writer.key,
        method: "PUT",
        body: { content: "Shared ${{ event.title }}", baseVersion: null },
      }),
    );
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({ path: "partials/shared.md", version: 1 });

    const auditPut = ctx.sql.one<{ actor: string; detail: string | null }>(
      "SELECT actor, detail FROM audit_log WHERE action = 'partial.put' ORDER BY id DESC LIMIT 1",
    );
    expect(auditPut?.actor).toBe(`token:${writer.prefix}`);
    expect(auditPut?.detail ?? "").not.toContain("Shared ${{");

    // List + get shapes (reader token may read).
    const list = await handleV1Request(ctx, v1Request("/api/v1/partials", { token: reader.key }));
    const listBody = (await list.json()) as { partials: Array<Record<string, unknown>> };
    expect(listBody.partials).toEqual([
      {
        path: "partials/shared.md",
        version: 1,
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        updatedAt: expect.any(Number),
        bytes: promptPartialByteLength("Shared ${{ event.title }}"),
      },
    ]);

    const got = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", { token: reader.key }),
    );
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({
      path: "partials/shared.md",
      version: 1,
      content: "Shared ${{ event.title }}",
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      updatedAt: expect.any(Number),
    });

    // Reference lists existing partial paths.
    const reference = await handleV1Request(
      ctx,
      v1Request("/api/v1/reference", { token: reader.key }),
    );
    expect(((await reference.json()) as { partials: string[] }).partials).toEqual([
      "partials/shared.md",
    ]);

    // Stale baseVersion -> 409 {currentVersion}.
    const conflict = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", {
        token: writer.key,
        method: "PUT",
        body: { content: "v2", baseVersion: 99 },
      }),
    );
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as Record<string, unknown>;
    expect(conflictBody.error).toBe("conflict");
    expect(conflictBody.currentVersion).toBe(1);

    // Invalid content (inputs.*) -> 422.
    const invalid = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", {
        token: writer.key,
        method: "PUT",
        body: { content: "on ${{ inputs.device }}", baseVersion: 1 },
      }),
    );
    expect(invalid.status).toBe(422);
    const invalidBody = (await invalid.json()) as {
      errors: Array<{ path: string[]; message: string }>;
    };
    expect(invalidBody.errors[0]?.path).toEqual(["content"]);

    // Traversal path -> 422 (never a lookup). Double-encoded so the URL
    // parser keeps the segment and the validator sees the decoded `..`.
    const traversal = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/%252e%252e/secret.md", { token: reader.key }),
    );
    expect(traversal.status).toBe(422);
    await traversal.text();
  });

  it("validate/save configs resolve includes against the live library; delete refused while in use, then succeeds", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const writer = await mint(ctx, accountId, ["config:read", "config:write"]);
    const debug = await mint(ctx, accountId, ["debug:read"], "debug-pull");

    // debug:read refused on partials too.
    const debugList = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials", { token: debug.key }),
    );
    expect(debugList.status).toBe(403);
    await debugList.text();

    // Config referencing a missing partial fails validation at the include path.
    const missingValidate = await handleV1Request(
      ctx,
      v1Request("/api/v1/config/validate", {
        token: writer.key,
        method: "POST",
        body: { yaml: INCLUDE_YAML },
      }),
    );
    const missingBody = (await missingValidate.json()) as {
      ok: boolean;
      errors: Array<{ path: (string | number)[]; message: string }>;
    };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.errors).toContainEqual({
      path: ["triggers", 0, "steps", 0, "prompt", 0, "include"],
      message: "prompt partial not found: partials/shared.md",
    });

    const created = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", {
        token: writer.key,
        method: "PUT",
        body: { content: "shared body", baseVersion: null },
      }),
    );
    expect(created.status).toBe(200);
    await created.text();

    const save = await handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: writer.key,
        method: "POST",
        body: { yaml: INCLUDE_YAML, baseVersion: null },
      }),
    );
    expect(save.status).toBe(200);
    const saved = (await save.json()) as { projectId: string; version: number };
    expect(saved.version).toBe(1);

    // Delete refused while the active config includes it: 409 with usages.
    const refused = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md?baseVersion=1", {
        token: writer.key,
        method: "DELETE",
      }),
    );
    expect(refused.status).toBe(409);
    const refusedBody = (await refused.json()) as { error: string; usages: unknown[] };
    expect(refusedBody.error).toBe("partial_in_use");
    expect(refusedBody.usages).toEqual([
      { projectId: saved.projectId, repo: "owner/repo", trigger: "ask", step: "ask" },
    ]);

    // Remove the include (save a text-only config), then delete succeeds.
    const textYaml = INCLUDE_YAML.replace(
      '          - include: "partials/shared.md"',
      '          - text: "plain"',
    );
    const save2 = await handleV1Request(
      ctx,
      v1Request("/api/v1/configs", {
        token: writer.key,
        method: "POST",
        body: { yaml: textYaml, baseVersion: 1 },
      }),
    );
    expect(save2.status).toBe(200);
    await save2.text();

    const deleted = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md?baseVersion=1", {
        token: writer.key,
        method: "DELETE",
      }),
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ path: "partials/shared.md", deleted: true });

    const auditDelete = ctx.sql.one<{ actor: string }>(
      "SELECT actor FROM audit_log WHERE action = 'partial.delete' ORDER BY id DESC LIMIT 1",
    );
    expect(auditDelete?.actor).toBe(`token:${writer.prefix}`);

    const gone = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/shared.md", { token: writer.key }),
    );
    expect(gone.status).toBe(404);
    await gone.text();
  });

  it("revisions list + single revision + restore, with scopes and 400/404/405/409", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const writer = await mint(ctx, accountId, ["config:read", "config:write"]);
    const reader = await mint(ctx, accountId, ["config:read"]);
    const debug = await mint(ctx, accountId, ["debug:read"], "debug-history");

    const put = (content: string, baseVersion: number | null) =>
      handleV1Request(
        ctx,
        v1Request("/api/v1/partials/partials/foo.md", {
          token: writer.key,
          method: "PUT",
          body: { content, baseVersion },
        }),
      );
    expect((await put("alpha ${{ event.title }}", null)).status).toBe(200);
    expect((await put("beta", 1)).status).toBe(200);

    // ?revisions: newest first, no content field.
    const list = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?revisions", { token: reader.key }),
    );
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { revisions: Array<Record<string, unknown>> };
    expect(listBody.revisions.map((r) => r.version)).toEqual([2, 1]);
    expect(listBody.revisions[0]).toMatchObject({
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      createdAt: expect.any(Number),
      createdBy: `token:${writer.prefix}`,
      deleted: false,
      bytes: promptPartialByteLength("beta"),
    });
    expect(listBody.revisions[0]).not.toHaveProperty("content");
    expect(listBody.revisions[1]?.bytes).toBe(promptPartialByteLength("alpha ${{ event.title }}"));

    // ?version=N: one revision with content.
    const single = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?version=1", { token: reader.key }),
    );
    expect(single.status).toBe(200);
    expect(await single.json()).toEqual({
      path: "partials/foo.md",
      version: 1,
      content: "alpha ${{ event.title }}",
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      createdAt: expect.any(Number),
      createdBy: `token:${writer.prefix}`,
      deleted: false,
    });

    // Unknowns and malformed selectors.
    expect(
      (
        await handleV1Request(
          ctx,
          v1Request("/api/v1/partials/partials/foo.md?version=99", { token: reader.key }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleV1Request(
          ctx,
          v1Request("/api/v1/partials/partials/nope.md?revisions", { token: reader.key }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleV1Request(
          ctx,
          v1Request("/api/v1/partials/partials/nope.md?version=1", { token: reader.key }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleV1Request(
          ctx,
          v1Request("/api/v1/partials/partials/foo.md?version=abc", { token: reader.key }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleV1Request(
          ctx,
          v1Request("/api/v1/partials/partials/foo.md?revisions&version=1", { token: reader.key }),
        )
      ).status,
    ).toBe(400);

    // Restore gates: reader token and debug key refused; bare POST is 405.
    const readerRestore = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?restore", {
        token: reader.key,
        method: "POST",
        body: { version: 1, baseVersion: 2 },
      }),
    );
    expect(readerRestore.status).toBe(403);
    expect(((await readerRestore.json()) as Record<string, unknown>).required).toBe("config:write");
    const debugRestore = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?restore", {
        token: debug.key,
        method: "POST",
        body: { version: 1, baseVersion: 2 },
      }),
    );
    expect(debugRestore.status).toBe(403);
    await debugRestore.text();
    const barePost = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md", {
        token: writer.key,
        method: "POST",
        body: { version: 1, baseVersion: 2 },
      }),
    );
    expect(barePost.status).toBe(405);
    await barePost.text();

    // Stale baseVersion -> 409 {currentVersion}; unknown version -> 404.
    const conflict = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 1, baseVersion: 1 },
      }),
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as Record<string, unknown>).currentVersion).toBe(2);
    const unknownVersion = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 99, baseVersion: 2 },
      }),
    );
    expect(unknownVersion.status).toBe(404);
    await unknownVersion.text();

    // Successful restore writes a NEW version with the old content.
    const restored = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 1, baseVersion: 2 },
      }),
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ path: "partials/foo.md", version: 3 });
    const current = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo.md", { token: reader.key }),
    );
    expect(((await current.json()) as { content: string }).content).toBe(
      "alpha ${{ event.title }}",
    );

    const auditRow = ctx.sql.one<{ actor: string; detail: string | null }>(
      "SELECT actor, detail FROM audit_log WHERE action = 'prompt_partial.restore' ORDER BY id DESC LIMIT 1",
    );
    expect(auditRow?.actor).toBe(`token:${writer.prefix}`);
    expect(JSON.parse(auditRow?.detail ?? "{}")).toMatchObject({
      path: "partials/foo.md",
      fromVersion: 1,
      version: 3,
    });
    expect(auditRow?.detail ?? "").not.toContain("alpha");
  });

  it("query-scheme routing stays unambiguous for paths ending in /revisions or /restore", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const writer = await mint(ctx, accountId, ["config:read", "config:write"]);
    const reader = await mint(ctx, accountId, ["config:read"]);

    const putAt = (path: string, content: string, baseVersion: number | null) =>
      handleV1Request(
        ctx,
        v1Request(`/api/v1/partials/${path}`, {
          token: writer.key,
          method: "PUT",
          body: { content, baseVersion },
        }),
      );
    expect((await putAt("partials/foo", "foo v1", null)).status).toBe(200);
    expect((await putAt("partials/foo", "foo v2", 1)).status).toBe(200);
    expect((await putAt("partials/foo/revisions", "revisions-path v1", null)).status).toBe(200);
    expect((await putAt("partials/foo/restore", "restore-path v1", null)).status).toBe(200);

    // A partial literally named .../revisions is a normal partial path.
    const plain = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo/revisions", { token: reader.key }),
    );
    expect(plain.status).toBe(200);
    expect(await plain.json()).toMatchObject({
      path: "partials/foo/revisions",
      content: "revisions-path v1",
    });

    // Its history is ?revisions on ITS full path (only its own revision).
    const ownHistory = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo/revisions?revisions", { token: reader.key }),
    );
    const ownBody = (await ownHistory.json()) as { revisions: Array<Record<string, unknown>> };
    expect(ownBody.revisions).toHaveLength(1);
    expect(ownBody.revisions[0]?.bytes).toBe(promptPartialByteLength("revisions-path v1"));

    // ...while partials/foo keeps its own two revisions.
    const fooHistory = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo?revisions", { token: reader.key }),
    );
    expect(
      ((await fooHistory.json()) as { revisions: Array<{ version: number }> }).revisions.map(
        (r) => r.version,
      ),
    ).toEqual([2, 1]);

    const ownSingle = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo/revisions?version=1", { token: reader.key }),
    );
    expect(((await ownSingle.json()) as { content: string }).content).toBe("revisions-path v1");

    // A partial literally named .../restore: POST ?restore on it restores IT.
    const restorePath = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/foo/restore?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 1, baseVersion: 1 },
      }),
    );
    expect(restorePath.status).toBe(200);
    expect(await restorePath.json()).toEqual({ path: "partials/foo/restore", version: 2 });
  });

  it("includeDeleted lists deleted partials; deletion rows cannot restore; deleted partials can come back", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const writer = await mint(ctx, accountId, ["config:read", "config:write"]);
    const reader = await mint(ctx, accountId, ["config:read"]);

    const put = (content: string, baseVersion: number | null) =>
      handleV1Request(
        ctx,
        v1Request("/api/v1/partials/partials/del.md", {
          token: writer.key,
          method: "PUT",
          body: { content, baseVersion },
        }),
      );
    expect((await put("del v1", null)).status).toBe(200);
    expect((await put("del v2", 1)).status).toBe(200);
    const deleted = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md?baseVersion=2", {
        token: writer.key,
        method: "DELETE",
      }),
    );
    expect(deleted.status).toBe(200);
    await deleted.text();

    // Without the flag: no `deleted` field and the path is absent.
    const plainList = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials", { token: reader.key }),
    );
    const plainBody = (await plainList.json()) as {
      partials: Array<{ path: string }>;
      deleted?: unknown;
    };
    expect(plainBody.partials.map((p) => p.path)).not.toContain("partials/del.md");
    expect(plainBody.deleted).toBeUndefined();

    // With ?includeDeleted=1 the deletion (revision 3) is listed.
    const withDeleted = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials?includeDeleted=1", { token: reader.key }),
    );
    const deletedBody = (await withDeleted.json()) as { deleted: Array<Record<string, unknown>> };
    expect(deletedBody.deleted).toEqual([
      expect.objectContaining({
        path: "partials/del.md",
        version: 3,
        updatedBy: `token:${writer.prefix}`,
        deleted: true,
      }),
    ]);

    // Current is 404, but history (incl. the deletion row) stays readable.
    expect(
      (
        await handleV1Request(
          ctx,
          v1Request("/api/v1/partials/partials/del.md", { token: reader.key }),
        )
      ).status,
    ).toBe(404);
    const history = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md?revisions", { token: reader.key }),
    );
    const historyBody = (await history.json()) as { revisions: Array<Record<string, unknown>> };
    expect(historyBody.revisions.map((r) => [r.version, r.deleted])).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
    const deletionRow = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md?version=3", { token: reader.key }),
    );
    expect(await deletionRow.json()).toMatchObject({
      version: 3,
      deleted: true,
      content: "del v2",
    });

    // Restoring the deletion row -> 422; wrong baseVersion -> 409 (currentVersion null).
    const restoreDeletion = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 3, baseVersion: null },
      }),
    );
    expect(restoreDeletion.status).toBe(422);
    await restoreDeletion.text();
    const conflict = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 2, baseVersion: 3 },
      }),
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as Record<string, unknown>).currentVersion).toBeNull();

    // Bring it back with baseVersion null.
    const back = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md?restore", {
        token: writer.key,
        method: "POST",
        body: { version: 2, baseVersion: null },
      }),
    );
    expect(back.status).toBe(200);
    expect(await back.json()).toEqual({ path: "partials/del.md", version: 4 });
    const current = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials/partials/del.md", { token: reader.key }),
    );
    expect(((await current.json()) as { content: string }).content).toBe("del v2");
    const afterList = await handleV1Request(
      ctx,
      v1Request("/api/v1/partials?includeDeleted=1", { token: reader.key }),
    );
    expect(((await afterList.json()) as { deleted: Array<{ path: string }> }).deleted).toEqual([]);
  });
});
