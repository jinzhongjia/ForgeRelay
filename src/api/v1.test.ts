import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  createApiKey,
  revokeApiKey,
  type ApiKeyScope,
} from "../auth/apikeys";
import { createSession, sessionCookieName } from "../auth/sessions";
import { handlePanelApi, type PanelApiDeps } from "../panel/api/router";
import { makeStubServices } from "../../test/auth-panel";
import type { PanelDeps } from "../panel/services";
import { handleV1Request } from "./v1";
import { nextSent, reply, seedProviderDaemon } from "../../test/daemon-providers";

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
  "    filters: { pattern: \"/ask\", from_users: [me] }",
  "    steps:",
  "      - id: ask",
  "        environment: linux",
  "        max_runtime: 30m",
  "        idle_timeout: 5m",
  "        agent: { provider: claude, mode: acceptEdits }",
  "        prompt:",
  "          - text: \"${{ paseo.prompt }}\"",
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
    expiresInDays: 30,
    nowMs: ctx.now(),
    pepper: ctx.secrets.pepper,
    uuid: () => ctx.uuid(),
    randomBytes: (n) => ctx.randomBytes(n),
    scopes,
  });
  return { key: created.key, id: created.row.id, prefix: created.row.prefix, expiresAt: created.row.expires_at };
}

function v1Request(path: string, options: { token?: string; method?: string; body?: unknown; cookie?: string } = {}): Request {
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
      ["validate", v1Request("/api/v1/config/validate", { token: debug.key, method: "POST", body: { yaml: VALID_YAML } })],
      ["configs", v1Request("/api/v1/configs", { token: debug.key, method: "POST", body: { yaml: VALID_YAML, baseVersion: null } })],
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
    const revokedRes = await handleV1Request(ctx, v1Request("/api/v1/whoami", { token: revoked.key }));
    expect(revokedRes.status).toBe(401);
    await revokedRes.text();

    const expired = await mint(ctx, accountId, ["config:read"]);
    ctx.sql.run("UPDATE api_keys SET expires_at = ? WHERE id = ?", ctx.now() - 1000, expired.id);
    const expiredRes = await handleV1Request(ctx, v1Request("/api/v1/whoami", { token: expired.key }));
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
      schemaReference: string; events: string[]; starterYaml: string;
    };
    expect(body.schemaReference).toContain("continuation");
    expect(body.schemaReference).toContain('"conversation"');
    expect(body.schemaReference).toContain("- title:");
    expect(body.schemaReference).toContain("- background:");
    expect(body.events).toEqual([
      "github.issue_created",
      "github.pull_request_created",
      "github.pull_request_ready_for_review",
      "github.pull_request_synchronized",
      "github.issue_comment_created",
      "github.pull_request_comment_created",
      "github.issue_label_added",
      "github.pull_request_label_added",
    ]);
    expect(body.starterYaml).toContain("repo: owner/repo");
  });

  it("validate mirrors panel semantics (200 with ok flag and issues)", async () => {
    const ctx = makeTestContext();
    const accountId = seedAccount(ctx);
    const token = await mint(ctx, accountId, ["config:read"]);

    const good = await handleV1Request(
      ctx,
      v1Request("/api/v1/config/validate", { token: token.key, method: "POST", body: { yaml: VALID_YAML } }),
    );
    expect(good.status).toBe(200);
    const goodBody = (await good.json()) as { ok: boolean; errors: unknown[] };
    expect(goodBody.ok).toBe(true);
    expect(goodBody.errors).toEqual([]);

    const bad = await handleV1Request(
      ctx,
      v1Request("/api/v1/config/validate", { token: token.key, method: "POST", body: { yaml: "repo: [broken" } }),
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
    const saved = (await save.json()) as { projectId: string; version: number; warnings: unknown[] };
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
      v1Request("/api/v1/configs", { token: token.key, method: "POST", body: { yaml: VALID_YAML, baseVersion: null } }),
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
