import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../../test/helpers";
import { DEBUG_EXPORT_COLUMNS, DEBUG_META_KEY_ALLOWLIST, DEBUG_NEVER_TABLES } from "./debug";
import { SCHEMA_VERSION } from "../../db/schema";
import type { PanelDeps } from "../services";
import {
  auditRows,
  loginWithTotp,
  makeAuthDeps,
  makeClient,
  makeStubServices,
  readBody,
  registerSecret,
  responseRegistry,
  runSetupFlow,
  totpFor,
  type AuthClient,
} from "../../../test/auth-panel";

// Debug export (docs/auth-plan.md §6): declarative column allowlist,
// never-exported tables, meta key allowlist, launch_intent.env stripping,
// pagination, session + API-key access, per-key rate limit.

function setupClient(ctx: TestContext): { client: AuthClient; deps: PanelDeps } {
  const services = makeStubServices(ctx);
  const deps = makeAuthDeps(ctx, services);
  return { client: makeClient(ctx, deps), deps };
}

const SENTINELS = {
  credentialVerifier: "SENTINEL_CREDENTIAL_VERIFIER_9f27",
  idempotencyKey: "SENTINEL_IDEMPOTENCY_KEY_9f27",
  machineId: "SENTINEL_MACHINE_ID_9f27",
  completionHash: "SENTINEL_COMPLETION_HASH_9f27",
  launchEnv: "SENTINEL_LAUNCH_ENV_SECRET_9f27",
  rpcPayload: "SENTINEL_RPC_PAYLOAD_9f27",
  signatureHash: "SENTINEL_SIGNATURE_HASH_9f27",
  reviewKey: "SENTINEL_REVIEW_KEY_9f27",
  enrollmentVerifier: "SENTINEL_ENROLLMENT_VERIFIER_9f27",
  pairingVerifier: "SENTINEL_PAIRING_VERIFIER_9f27",
  leaseCiphertext: "SENTINEL_LEASE_CIPHERTEXT_9f27",
  cacheCiphertext: "SENTINEL_CACHE_CIPHERTEXT_9f27",
  metaSecret: "SENTINEL_META_SECRET_9f27",
  metaDaemon: "SENTINEL_META_DAEMON_ROW_9f27",
  deviceCodeHash: "SENTINEL_DEVICE_CODE_HASH_9f27",
  userCodeHash: "SENTINEL_USER_CODE_HASH_9f27",
} as const;

function allSentinelValues(): string[] {
  return Object.values(SENTINELS);
}

function seedSentinels(ctx: TestContext): void {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, credential_verifier, idempotency_key, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
      "VALUES ('daemon-1', 'linux-box', ?, 'Linux Box', 'host', 'linux', '1.0.0', '[\"hub.execute\"]', ?, ?, 'active', 1, 1, 1, ?, ?)",
    SENTINELS.machineId,
    SENTINELS.credentialVerifier,
    SENTINELS.idempotencyKey,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO receipts (id, delivery_id, signature_hash, event_name, payload, status, received_at) VALUES ('r1', 'd1', ?, 'issues', '{}', 'processed', ?)",
    SENTINELS.signatureHash,
    now,
  );
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, review_key, repo_full_name, installation_id, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES ('run-1', 'r1', 'p1', 1, 'fix', 'running', ?, 'owner/repo', 42, '{}', 'prompt', '{}', ?, ?, ?)",
    SENTINELS.reviewKey,
    now + 1000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, completion_token_hash, hard_deadline_at, sent_prompt, created_at, updated_at) " +
      "VALUES ('exec-1', 'run-1', 'step-1', 'daemon-1', 'running', ?, ?, ?, ?, ?, ?)",
    JSON.stringify({ agent: "claude", env: { API_TOKEN: SENTINELS.launchEnv } }),
    SENTINELS.completionHash,
    now + 1000,
    JSON.stringify({
      prefix: "Hub execution: exec-1",
      step: "do the thing",
      suffix: "\n\n---\nHub instructions",
      ignored: "SENTINEL_SENT_PROMPT_EXTRA_9f27",
    }),
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO pending_rpcs (request_id, daemon_id, generation, kind, payload, status, deadline_at, created_at) VALUES ('rpc-1', 'daemon-1', 1, 'create_agent_request', ?, 'sent', ?, ?)",
    SENTINELS.rpcPayload,
    now + 1000,
    now,
  );
  ctx.sql.run(
    "INSERT INTO enrollment_tokens (id, verifier, permissions, expires_at, created_at) VALUES ('enr-1', ?, '[\"hub.execute\"]', ?, ?)",
    SENTINELS.enrollmentVerifier,
    now + 1000,
    now,
  );
  ctx.sql.run(
    "INSERT INTO pairing_keys (id, verifier, permissions, expires_at, created_at) VALUES ('pk-1', ?, '[\"hub.execute\"]', ?, ?)",
    SENTINELS.pairingVerifier,
    now + 1000,
    now,
  );
  ctx.sql.run(
    "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at) VALUES ('exec-1', 42, ?, ?)",
    SENTINELS.leaseCiphertext,
    now + 1000,
  );
  ctx.sql.run(
    "INSERT INTO installation_token_cache (installation_id, token_ciphertext, expires_at) VALUES (42, ?, ?)",
    SENTINELS.cacheCiphertext,
    now + 1000,
  );
  ctx.sql.run(
    "INSERT INTO device_authorizations (id, device_code_hash, user_code_hash, client_name, scopes, status, interval_ms, created_at, expires_at) " +
      "VALUES ('dev-auth-1', ?, ?, 'agent', '[\"config:read\"]', 'pending', 5000, ?, ?)",
    SENTINELS.deviceCodeHash,
    SENTINELS.userCodeHash,
    now,
    now + 600_000,
  );
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES ('some_secret_setting', ?)",
    SENTINELS.metaSecret,
  );
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES ('daemon_features:daemon-1', ?)",
    SENTINELS.metaDaemon,
  );
}

async function authedClient(
  ctx: TestContext,
): Promise<{ client: AuthClient; cookie: string; secret: string }> {
  const { client } = setupClient(ctx);
  const { secret, sessionCookie } = await runSetupFlow(client, ctx);
  return { client, cookie: sessionCookie, secret };
}

describe("debug export: allowlist", () => {
  it("never exports excluded TABLES (404) and /tables does not list them", async () => {
    const ctx = makeTestContext();
    const { client, cookie } = await authedClient(ctx);
    seedSentinels(ctx);

    const tablesRes = await client.get("/panel/api/debug/tables", { cookie });
    expect(tablesRes.status).toBe(200);
    const tables = (await readBody<any>(tablesRes, "debug/tables")).json;
    expect(tables.schemaVersion).toBe(SCHEMA_VERSION);
    const names = tables.tables.map((t: any) => t.name);
    for (const never of DEBUG_NEVER_TABLES) {
      expect(names, never).not.toContain(never);
    }
    expect([...names].sort()).toEqual(Object.keys(DEBUG_EXPORT_COLUMNS).sort());
    for (const info of tables.tables) {
      expect(info.columns).toEqual([...DEBUG_EXPORT_COLUMNS[info.name]]);
      expect(typeof info.rowCount).toBe("number");
    }

    for (const never of [
      "accounts",
      "recovery_codes",
      "sessions",
      "mfa_challenges",
      "api_keys",
      "rate_limits",
      "pending_setup",
      "pending_totp",
      "agent_sessions",
      "device_authorizations",
      "enrollment_tokens",
      "pairing_keys",
      "token_leases",
      "installation_token_cache",
    ]) {
      const res = await client.get(`/panel/api/debug/snapshot?table=${never}`, { cookie });
      expect(res.status, never).toBe(404);
      await readBody(res, `debug/never:${never}`);
    }
    const unknown = await client.get("/panel/api/debug/snapshot?table=nope", { cookie });
    expect(unknown.status).toBe(404);
    await readBody(unknown, "debug/unknown-table");
  });

  it("no excluded column value or column name appears in any exported table", async () => {
    const ctx = makeTestContext();
    const { client, cookie } = await authedClient(ctx);
    seedSentinels(ctx);

    for (const table of Object.keys(DEBUG_EXPORT_COLUMNS)) {
      const res = await client.get(`/panel/api/debug/snapshot?table=${table}&limit=1000`, {
        cookie,
      });
      expect(res.status, table).toBe(200);
      const { text, json } = await readBody<any>(res, `debug/snapshot:${table}`);
      for (const sentinel of allSentinelValues()) {
        expect(text, `${table} leaked ${sentinel}`).not.toContain(sentinel);
      }
      for (const excluded of [
        "credential_verifier",
        "idempotency_key",
        "machine_id",
        "completion_token_hash",
        "signature_hash",
        "review_key",
      ]) {
        expect(json.columns, `${table} columns`).not.toContain(excluded);
      }
      for (const row of json.rows) {
        expect(Object.keys(row).sort()).toEqual([...DEBUG_EXPORT_COLUMNS[table]].sort());
      }
    }

    // executions.launch_intent keeps its shape minus env.
    const execRes = await client.get("/panel/api/debug/snapshot?table=executions", { cookie });
    const execBody = (await readBody<any>(execRes, "debug/executions")).json;
    const intent = JSON.parse(execBody.rows[0].launch_intent as string) as Record<string, unknown>;
    expect(intent.env).toBeUndefined();
    expect(intent.agent).toBe("claude");
    // executions.sent_prompt is exported through the same sanitizing:
    // exactly {prefix, step, suffix}, extra fields dropped.
    const sentPrompt = JSON.parse(execBody.rows[0].sent_prompt as string) as Record<
      string,
      unknown
    >;
    expect(sentPrompt).toEqual({
      prefix: "Hub execution: exec-1",
      step: "do the thing",
      suffix: "\n\n---\nHub instructions",
    });
    expect(execBody.rows[0].sent_prompt as string).not.toContain("SENTINEL_SENT_PROMPT_EXTRA_9f27");

    // pending_rpcs exports no payload column at all.
    const rpcRes = await client.get("/panel/api/debug/snapshot?table=pending_rpcs", { cookie });
    const rpcBody = (await readBody<any>(rpcRes, "debug/pending-rpcs")).json;
    expect(rpcBody.rows[0].payload).toBeUndefined();
  });

  it("meta exports only allowlisted keys; tables rowCount for meta counts exported rows only", async () => {
    const ctx = makeTestContext();
    const { client, cookie } = await authedClient(ctx);
    seedSentinels(ctx);
    ctx.sql.run("INSERT INTO meta (key, value) VALUES ('next_github_sync_at', '12345')");

    const res = await client.get("/panel/api/debug/snapshot?table=meta&limit=1000", { cookie });
    expect(res.status).toBe(200);
    const body = (await readBody<any>(res, "debug/meta")).json;
    const keys = body.rows.map((r: any) => r.key);
    for (const key of keys) expect(DEBUG_META_KEY_ALLOWLIST.has(key)).toBe(true);
    expect(keys).toContain("schema_version");
    expect(keys).toContain("next_github_sync_at");
    expect(keys).not.toContain("some_secret_setting");
    expect(keys).not.toContain("daemon_features:daemon-1");

    const tablesRes = await client.get("/panel/api/debug/tables", { cookie });
    const tables = (await readBody<any>(tablesRes, "debug/tables-meta")).json;
    const metaInfo = tables.tables.find((t: any) => t.name === "meta");
    expect(metaInfo.rowCount).toBe(keys.length);
  });

  it("a newly added column is NOT exported until allowlisted", async () => {
    const ctx = makeTestContext();
    const { client, cookie } = await authedClient(ctx);
    seedSentinels(ctx);
    ctx.sql.run("ALTER TABLE daemons ADD COLUMN brand_new_secret_col TEXT");
    ctx.sql.run(
      "UPDATE daemons SET brand_new_secret_col = 'SENTINEL_NEW_COLUMN_9f27' WHERE id = 'daemon-1'",
    );

    const res = await client.get("/panel/api/debug/snapshot?table=daemons", { cookie });
    expect(res.status).toBe(200);
    const { text, json } = await readBody<any>(res, "debug/new-column");
    expect(text).not.toContain("SENTINEL_NEW_COLUMN_9f27");
    expect(text).not.toContain("brand_new_secret_col");
    expect(json.rows[0].brand_new_secret_col).toBeUndefined();
  });

  it("paginates deterministically with cursor+limit and rejects bad limits/cursors", async () => {
    const ctx = makeTestContext();
    const { client, cookie } = await authedClient(ctx);
    for (let i = 0; i < 5; i += 1) {
      ctx.sql.run(
        "INSERT INTO daemons (id, slug, name, permissions, credential_verifier, status, created_at) VALUES (?, ?, ?, '[]', 'v', 'active', ?)",
        `daemon-${i}`,
        `box-${i}`,
        `Box ${i}`,
        ctx.now() + i,
      );
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs = cursor
        ? `?table=daemons&limit=2&cursor=${encodeURIComponent(cursor)}`
        : "?table=daemons&limit=2";
      const res = await client.get(`/panel/api/debug/snapshot${qs}`, { cookie });
      expect(res.status).toBe(200);
      const body = (await readBody<any>(res, "debug/paginate")).json;
      seen.push(...body.rows.map((r: any) => r.id));
      cursor = body.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor !== null);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);

    const badLimit = await client.get("/panel/api/debug/snapshot?table=daemons&limit=1001", {
      cookie,
    });
    expect(badLimit.status).toBe(400);
    await readBody(badLimit, "debug/bad-limit");
    const badCursor = await client.get("/panel/api/debug/snapshot?table=daemons&cursor=%%%bad", {
      cookie,
    });
    expect(badCursor.status).toBe(400);
    await readBody(badCursor, "debug/bad-cursor");
  });
});

describe("debug export: auth", () => {
  it("anonymous requests are 401; session works; every call is audited", async () => {
    const ctx = makeTestContext();
    const { client, cookie } = await authedClient(ctx);

    const anon = await client.get("/panel/api/debug/tables");
    expect(anon.status).toBe(401);
    await readBody(anon, "debug-auth/anon");

    const okRes = await client.get("/panel/api/debug/tables", { cookie });
    expect(okRes.status).toBe(200);
    await readBody(okRes, "debug-auth/session");
    const snap = await client.get("/panel/api/debug/snapshot?table=daemons", { cookie });
    expect(snap.status).toBe(200);
    await readBody(snap, "debug-auth/snapshot");

    const rows = auditRows(ctx).filter((r) => r.action === "debug.export");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((r) => r.actor === "jinzhongjia")).toBe(true);
  });

  it("API keys work GET-only on debug, are 401 elsewhere, and are rate-limited 60/min per key", async () => {
    const ctx = makeTestContext();
    const { client, cookie, secret } = await authedClient(ctx);
    ctx.clock.advance(30_000);
    const createdRes = await client.post(
      "/panel/api/account/api-keys",
      { name: "debug-pull", code: await totpFor(secret, ctx.now()) },
      { cookie },
    );
    expect(createdRes.status).toBe(200);
    const created = (await readBody<any>(createdRes, "debug-auth/apikey-create")).json;
    const key = created.apiKey as string;
    registerSecret(key);
    responseRegistry[responseRegistry.length - 1]?.allowed.add(key);
    const headers = { authorization: `Bearer ${key}` };

    const tables = await client.get("/panel/api/debug/tables", { headers });
    expect(tables.status).toBe(200);
    await readBody(tables, "debug-auth/apikey-tables");

    const overview = await client.get("/panel/api/overview", { headers });
    expect(overview.status).toBe(401);
    await readBody(overview, "debug-auth/apikey-overview");

    const mutation = await client.post("/panel/api/debug/tables", {}, { headers });
    expect(mutation.status).toBe(401);
    await readBody(mutation, "debug-auth/apikey-mutation");

    // 60/min per key: the tables call above already counted 1.
    for (let i = 0; i < 59; i += 1) {
      const res = await client.get("/panel/api/debug/tables", { headers });
      expect(res.status, `call ${i + 2}`).toBe(200);
      await readBody(res, "debug-auth/ratelimit");
    }
    const over = await client.get("/panel/api/debug/tables", { headers });
    expect(over.status).toBe(429);
    await readBody(over, "debug-auth/ratelimit-429");

    const rows = auditRows(ctx).filter(
      (r) => r.action === "debug.export" && String(r.actor).startsWith("apikey:"),
    );
    expect(rows.length).toBeGreaterThanOrEqual(60);
    expect(JSON.stringify(auditRows(ctx))).not.toContain(key);
    void cookie;
  });

  it("loginWithTotp session cookie also works for debug (fresh login path)", async () => {
    const ctx = makeTestContext();
    const { client, secret } = await authedClient(ctx);
    ctx.clock.advance(30_000);
    const cookie = await loginWithTotp(client, ctx, secret);
    expect(cookie).toContain("forge_session=");
    const res = await client.get("/panel/api/debug/snapshot?table=audit_log&limit=5", { cookie });
    expect(res.status).toBe(200);
    const body = (await readBody<any>(res, "debug-auth/fresh-login")).json;
    expect(body.table).toBe("audit_log");
    expect(body.rows.length).toBeGreaterThan(0);
  });
});
