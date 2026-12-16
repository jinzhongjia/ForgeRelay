import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { createHarness } from "../../test/acceptance/harness";
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  handleInboundWebhook,
  listWebhookEndpoints,
  listWebhookTriggers,
  rotateWebhookSecret,
  setWebhookEnabled,
  WEBHOOK_ENDPOINT_RATE_LIMIT,
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_SECRET_PREFIX,
  hashWebhookSecret,
} from "./inbound";
import { compileConfig } from "../config/compile";
import { saveConfig } from "../config/store";
import { handlePanelApi, type PanelApiDeps } from "../panel/api/router";
import { makeStubServices } from "../../test/auth-panel";
import { makeTestContext } from "../../test/helpers";

const HOOK_YAML = stringify({
  repo: "owner/repo",
  environments: [
    { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" },
    { name: "win", kind: "daemon", daemon: "win-box", cwd: "D:\\src\\repo" },
  ],
  triggers: [
    {
      name: "hook",
      on: "webhook.received",
      max_runtime: "10m",
      inputs: {
        note: { type: "string", default: "none" },
        count: { type: "number", default: 1 },
        flag: { type: "boolean", default: false },
      },
      routing: {
        input: "device",
        candidates: ["linux", "win"],
        default: "linux",
        auto: { enabled: false },
      },
      steps: [
        {
          id: "hook",
          environment: "${{ routing.environment }}",
          max_runtime: "10m",
          idle_timeout: "5m",
          startup_timeout: "30m",
          agent: { provider: "claude" },
          title: "Hook ${{ event.title }}",
          prompt: [
            {
              text: "P=${{ paseo.prompt }} T=${{ event.title }} N=${{ inputs.note }} C=${{ paseo.context }}",
            },
          ],
        },
      ],
    },
  ],
});

function hookRequest(
  endpointId: string,
  options: {
    secret?: string | null;
    body?: string;
    json?: unknown;
    headers?: Record<string, string>;
    ip?: string;
    method?: string;
  } = {},
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": options.ip ?? "203.0.113.5",
  });
  if (options.secret !== undefined && options.secret !== null) {
    headers.set("authorization", `Bearer ${options.secret}`);
  }
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    headers.set(key, value);
  }
  const body =
    options.body !== undefined
      ? options.body
      : options.json !== undefined
        ? JSON.stringify(options.json)
        : JSON.stringify({});
  const method = options.method ?? "POST";
  return new Request(`https://hub.test/webhooks/${endpointId}`, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });
}

async function setup() {
  const h = await createHarness({ yaml: HOOK_YAML, connect: ["linux"] });
  const created = await createWebhookEndpoint(h.ctx, {
    projectId: h.projectId,
    triggerName: "hook",
    actor: "tester",
  });
  if (!created.ok) throw new Error(`create endpoint failed: ${created.error}`);
  return { h, endpoint: created.endpoint, secret: created.secret };
}

function allTableText(rows: Array<Record<string, unknown>>): string {
  return JSON.stringify(rows);
}

describe("inbound webhook endpoints: secrets and admin", () => {
  it("stores only HMAC(pepper, secret); plaintext appears once and never in DB/audit/logs", async () => {
    const h = await createHarness({ yaml: HOOK_YAML });
    const created = await createWebhookEndpoint(h.ctx, {
      projectId: h.projectId,
      triggerName: "hook",
      actor: "tester",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.secret.startsWith(WEBHOOK_SECRET_PREFIX)).toBe(true);
    expect(created.secret.length).toBeGreaterThan(40);
    expect(created.endpoint.url).toBe(`${h.ctx.publicUrl}/webhooks/${created.endpoint.endpointId}`);

    const row = h.ctx.sql.one<{ secret_hash: string }>(
      "SELECT secret_hash FROM trigger_webhooks WHERE endpoint_id = ?",
      created.endpoint.endpointId,
    );
    expect(row?.secret_hash).toBe(await hashWebhookSecret(h.ctx.secrets.pepper, created.secret));
    expect(row?.secret_hash).not.toContain(created.secret);

    // Every table dump, audit row, log entry and public view is secret-free.
    const tables = h.ctx.sql.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    );
    let dump = "";
    for (const { name } of tables) {
      dump += allTableText(h.ctx.sql.all<Record<string, unknown>>(`SELECT * FROM "${name}"`));
    }
    expect(dump).not.toContain(created.secret);
    expect(JSON.stringify(h.ctx.fakes.logs)).not.toContain(created.secret);
    expect(JSON.stringify(listWebhookEndpoints(h.ctx))).not.toContain(created.secret);
    expect(JSON.stringify(listWebhookTriggers(h.ctx))).not.toContain("secret");

    // One endpoint per trigger.
    const again = await createWebhookEndpoint(h.ctx, {
      projectId: h.projectId,
      triggerName: "hook",
      actor: "tester",
    });
    expect(again).toEqual({ ok: false, error: "endpoint_exists" });

    // Rotation: new secret works, old secret stops immediately, audit/log clean.
    const rotated = await rotateWebhookSecret(h.ctx, created.endpoint.endpointId, "tester");
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;
    expect(rotated.secret).not.toBe(created.secret);
    expect(JSON.stringify(h.ctx.fakes.logs)).not.toContain(rotated.secret);
    const audit = JSON.stringify(h.ctx.sql.all("SELECT * FROM audit_log"));
    expect(audit).not.toContain(created.secret);
    expect(audit).not.toContain(rotated.secret);

    const oldRes = await handleInboundWebhook(
      h.ctx,
      hookRequest(created.endpoint.endpointId, { secret: created.secret }),
      created.endpoint.endpointId,
    );
    expect(oldRes.status).toBe(401);
    const newRes = await handleInboundWebhook(
      h.ctx,
      hookRequest(created.endpoint.endpointId, { secret: rotated.secret }),
      created.endpoint.endpointId,
    );
    expect(newRes.status).toBe(202);
    await newRes.text();

    // Disable / enable / delete lifecycle.
    expect(setWebhookEnabled(h.ctx, created.endpoint.endpointId, false, "tester")?.enabled).toBe(
      false,
    );
    const disabledRes = await handleInboundWebhook(
      h.ctx,
      hookRequest(created.endpoint.endpointId, { secret: rotated.secret }),
      created.endpoint.endpointId,
    );
    expect(disabledRes.status).toBe(403);
    await expect(disabledRes.json()).resolves.toMatchObject({ error: "endpoint_disabled" });
    expect(setWebhookEnabled(h.ctx, created.endpoint.endpointId, true, "tester")?.enabled).toBe(
      true,
    );
    expect(deleteWebhookEndpoint(h.ctx, created.endpoint.endpointId, "tester")).toBe(true);
    const goneRes = await handleInboundWebhook(
      h.ctx,
      hookRequest(created.endpoint.endpointId, { secret: rotated.secret }),
      created.endpoint.endpointId,
    );
    expect(goneRes.status).toBe(401);
  });

  it("panel API create/rotate reveals the secret once; list/errors never do", async () => {
    const ctx = makeTestContext();
    const saved = saveConfig(ctx, { yaml: HOOK_YAML, author: "tester", baseVersion: null });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const { createSession } = await import("../auth/sessions");
    const { accountId, username } = (() => {
      const id = "acct-webhook";
      ctx.sql.run(
        "INSERT INTO accounts (id, username, password_hash, totp_secret_ciphertext, totp_last_counter, failed_logins, locked_until, password_changed_at, created_at) " +
          "VALUES (?, 'tester', 'hash', 'cipher', 0, 0, NULL, ?, ?)",
        id,
        ctx.now(),
        ctx.now(),
      );
      return { accountId: id, username: "tester" };
    })();
    const session = await createSession(ctx.sql, {
      accountId,
      nowMs: ctx.now(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    const deps: PanelApiDeps = {
      ctx,
      services: makeStubServices(ctx),
      env: {},
      setupToken: "",
      passwordIterations: 1000,
    };
    const cookieName = ctx.publicUrl.startsWith("https://")
      ? "__Host-forge_session"
      : "forge_session";
    const call = (method: string, path: string, body?: unknown): Promise<Response> =>
      handlePanelApi(
        new Request(`${ctx.publicUrl}${path}`, {
          method,
          headers: {
            cookie: `${cookieName}=${session.token}`,
            "content-type": "application/json",
            "x-forge-csrf": "1",
            Origin: ctx.publicUrl,
          },
          ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
        }),
        deps,
      );
    const createRes = await call("POST", "/panel/api/webhooks", {
      projectId: saved.projectId,
      triggerName: "hook",
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      secret: string;
      endpoint: { endpointId: string };
    };
    expect(created.secret.startsWith(WEBHOOK_SECRET_PREFIX)).toBe(true);
    const listRes = await call("GET", "/panel/api/webhooks");
    const listText = await listRes.text();
    expect(listRes.status).toBe(200);
    expect(listText).toContain(created.endpoint.endpointId);
    expect(listText).not.toContain(created.secret);
    expect(listText).not.toContain("secret_hash");

    const rotateRes = await call(
      "POST",
      `/panel/api/webhooks/${created.endpoint.endpointId}/rotate`,
      {},
    );
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as { secret: string };
    expect(rotated.secret).not.toBe(created.secret);
    const listAgain = await (await call("GET", "/panel/api/webhooks")).text();
    expect(listAgain).not.toContain(created.secret);
    expect(listAgain).not.toContain(rotated.secret);

    const enableRes = await call(
      "POST",
      `/panel/api/webhooks/${created.endpoint.endpointId}/enabled`,
      { enabled: false },
    );
    expect(enableRes.status).toBe(200);
    const deleteRes = await call(
      "DELETE",
      `/panel/api/webhooks/${created.endpoint.endpointId}`,
      {},
    );
    expect(deleteRes.status).toBe(200);
    expect(username).toBe("tester");
  });
});

describe("inbound webhook request handling", () => {
  it("202 creates one run that flows through routing/dispatch without GitHub", async () => {
    const { h, endpoint, secret } = await setup();
    const first = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, {
        secret,
        headers: { "idempotency-key": "deploy-1" },
        json: {
          prompt: "deploy now",
          title: "Deploy prod",
          inputs: { note: "hello", count: 2, flag: true },
          context: { ref: "abc", sha: "deadbeef" },
        },
      }),
      endpoint.endpointId,
    );
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { ok: true; status: string; runId: string };
    expect(firstBody.status).toBe("accepted");
    expect(firstBody.runId).toBeTruthy();
    expect(JSON.stringify(firstBody)).not.toContain(secret);

    // Idempotent retry: same run, 200, no new receipt/run.
    const retry = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, {
        secret,
        headers: { "idempotency-key": "deploy-1" },
        json: {
          prompt: "deploy now",
          title: "Deploy prod",
          inputs: { note: "hello", count: 2, flag: true },
          context: { ref: "abc", sha: "deadbeef" },
        },
      }),
      endpoint.endpointId,
    );
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    await expect(retry.json()).resolves.toMatchObject({ runId: firstBody.runId });
    expect(
      h.ctx.sql.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM receipts WHERE delivery_id LIKE ?",
        `webhook:${endpoint.endpointId}:%`,
      )?.n,
    ).toBe(1);

    await h.tick();
    const run = h.ctx.sql.one<{
      id: string;
      prompt: string;
      installation_id: number;
      item_number: number | null;
      inputs: string;
      context: string;
      status: string;
    }>(
      "SELECT id, prompt, installation_id, item_number, inputs, context, status FROM trigger_runs WHERE id = ?",
      firstBody.runId,
    );
    expect(run?.id).toBe(firstBody.runId);
    expect(run?.installation_id).toBe(0);
    expect(run?.item_number).toBeNull();
    expect(run?.prompt).toBe("deploy now");
    expect(JSON.parse(run!.inputs)).toEqual({ note: "hello", count: 2, flag: true });
    const ctxJson = JSON.parse(run!.context) as Record<string, unknown>;
    expect(ctxJson["contextText"]).toBe(JSON.stringify({ ref: "abc", sha: "deadbeef" }, null, 2));
    expect(ctxJson["title"]).toBe("Deploy prod");
    expect(ctxJson["repo"]).toBe("owner/repo");

    // Dispatched to the default linux daemon; prompt template rendered with
    // paseo.prompt/paseo.context/event.title/inputs; no GitHub token minted.
    const linux = h.daemonIdForSlug("linux");
    const frame = h.framesOfType(linux, "create_agent_request")[0] as Record<string, unknown>;
    expect(frame).toBeDefined();
    expect(frame["config"]).toBeDefined();
    expect((frame["env"] as Record<string, unknown>)["GH_TOKEN"]).toBeUndefined();
    const intentRow = h.ctx.sql.one<{ launch_intent: string }>(
      "SELECT launch_intent FROM executions WHERE run_id = ?",
      firstBody.runId,
    );
    expect(intentRow?.launch_intent).not.toContain("GH_TOKEN");
    const intent = JSON.parse(intentRow!.launch_intent) as Record<string, unknown>;
    expect(intent["installationId"]).toBe(0);
    expect(intent["prompt"]).toContain(
      "P=deploy now T=Deploy prod N=hello C=" +
        JSON.stringify({ ref: "abc", sha: "deadbeef" }, null, 2),
    );
    const githubSideEffects = () =>
      h.fakes.github.calls
        .map((call) => call.method)
        .filter((method) =>
          ["mintScopedToken", "addReaction", "createComment", "listPullRequestFiles"].includes(
            method,
          ),
        );
    expect(githubSideEffects()).toEqual([]);

    const exec = h.executionForRun(firstBody.runId);
    await h.completeAgent(linux, exec.id, "agent-hook-1");
    await h.tick();
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM trigger_runs WHERE id = ?",
        firstBody.runId,
      )?.status,
    ).toBe("succeeded");
    // Still no GitHub feedback/token calls: webhook runs never touch GitHub.
    expect(githubSideEffects()).toEqual([]);
  });

  it("Idempotency-Key semantics: same body same run, different body 409, no key fresh run", async () => {
    const { h, endpoint, secret } = await setup();
    const req = (key: string | undefined, body: unknown) =>
      hookRequest(endpoint.endpointId, {
        secret,
        json: body,
        ...(key === undefined ? {} : { headers: { "idempotency-key": key } }),
      });
    const a = await handleInboundWebhook(h.ctx, req("k1", { prompt: "one" }), endpoint.endpointId);
    expect(a.status).toBe(202);
    const aId = ((await a.json()) as { runId: string }).runId;
    const conflict = await handleInboundWebhook(
      h.ctx,
      req("k1", { prompt: "different" }),
      endpoint.endpointId,
    );
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({ error: "idempotency_key_reused" });
    const replay = await handleInboundWebhook(
      h.ctx,
      req("k1", { prompt: "one" }),
      endpoint.endpointId,
    );
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({ runId: aId });

    const b = await handleInboundWebhook(
      h.ctx,
      req(undefined, { prompt: "one" }),
      endpoint.endpointId,
    );
    const bId = ((await b.json()) as { runId: string }).runId;
    expect(b.status).toBe(202);
    expect(bId).not.toBe(aId);
    const c = await handleInboundWebhook(
      h.ctx,
      req(undefined, { prompt: "one" }),
      endpoint.endpointId,
    );
    const cId = ((await c.json()) as { runId: string }).runId;
    expect(c.status).toBe(202);
    expect(cId).not.toBe(bId);

    const badKey = await handleInboundWebhook(
      h.ctx,
      req("bad key with space", { prompt: "x" }),
      endpoint.endpointId,
    );
    expect(badKey.status).toBe(400);
    const reservedKey = await handleInboundWebhook(
      h.ctx,
      req("auto:reserved", { prompt: "x" }),
      endpoint.endpointId,
    );
    expect(reservedKey.status).toBe(400);

    await h.tick();
    expect(h.runs()).toHaveLength(3);
    expect(new Set(h.runs().map((run) => run.id)).size).toBe(3);
  });

  it("an idempotent replay cannot bypass a rotation committed before accept", async () => {
    const { h, endpoint, secret } = await setup();
    const body = JSON.stringify({ prompt: "race replay" });
    const replayRequest = () =>
      hookRequest(endpoint.endpointId, {
        secret,
        body,
        headers: { "idempotency-key": "race-key" },
      });
    const first = await handleInboundWebhook(h.ctx, replayRequest(), endpoint.endpointId);
    expect(first.status).toBe(202);

    let served = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (served) return;
        served = true;
        const rotated = await rotateWebhookSecret(h.ctx, endpoint.endpointId, "tester");
        if (!rotated.ok) throw new Error(`rotate failed: ${rotated.error}`);
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    const init = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.5",
        authorization: `Bearer ${secret}`,
        "idempotency-key": "race-key",
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" };
    const replay = await handleInboundWebhook(
      h.ctx,
      new Request(`https://hub.test/webhooks/${endpoint.endpointId}`, init),
      endpoint.endpointId,
    );
    expect(replay.status).toBe(401);
    expect(h.ctx.fakes.logs.some((entry) => entry.event === "webhook.auth_failed")).toBe(false);
  });

  it("authentication failures are uniformly 401 and leave no receipt", async () => {
    const { h, endpoint, secret } = await setup();
    const unknown = "whk_unknownendpoint00000000";
    const wrong = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, { secret: "frwh_wrong" }),
      endpoint.endpointId,
    );
    const unknownRes = await handleInboundWebhook(
      h.ctx,
      hookRequest(unknown, { secret: "frwh_wrong" }),
      unknown,
    );
    const missing = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, {}),
      endpoint.endpointId,
    );
    const malformed = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, { headers: { authorization: "Basic abc" } }),
      endpoint.endpointId,
    );
    for (const res of [wrong, unknownRes, missing, malformed]) {
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      await expect(res.clone().json()).resolves.toEqual({ ok: false, error: "unauthorized" });
    }
    expect((await wrong.text()).length).toBeGreaterThan(0);
    expect(h.ctx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM receipts")?.n).toBe(0);
    expect(h.ctx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_requests")?.n).toBe(0);
    expect(JSON.stringify(h.ctx.fakes.logs)).not.toContain(secret);
    expect(JSON.stringify(h.ctx.fakes.logs)).not.toContain("frwh_wrong");

    const method = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, { secret, method: "GET" }),
      endpoint.endpointId,
    );
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("POST");
  });

  it("validates body format/size/inputs and reports 413/415/400/422", async () => {
    const { h, endpoint, secret } = await setup();
    const call = (req: Request) => handleInboundWebhook(h.ctx, req, endpoint.endpointId);

    const wrongType = await call(
      hookRequest(endpoint.endpointId, {
        secret,
        headers: { "content-type": "text/plain" },
        body: "hello",
      }),
    );
    expect(wrongType.status).toBe(415);
    const invalidJson = await call(hookRequest(endpoint.endpointId, { secret, body: "{nope" }));
    expect(invalidJson.status).toBe(400);
    const unknownKey = await call(
      hookRequest(endpoint.endpointId, { secret, json: { propt: "typo" } }),
    );
    expect(unknownKey.status).toBe(400);
    const tooBig = await call(
      hookRequest(endpoint.endpointId, {
        secret,
        headers: { "content-length": String(WEBHOOK_MAX_BODY_BYTES + 1) },
        body: JSON.stringify({ prompt: "x".repeat(WEBHOOK_MAX_BODY_BYTES) }),
      }),
    );
    expect(tooBig.status).toBe(413);
    const badInput = await call(
      hookRequest(endpoint.endpointId, { secret, json: { inputs: { note: 7 } } }),
    );
    expect(badInput.status).toBe(422);
    await expect(badInput.json()).resolves.toMatchObject({ error: "invalid_type", input: "note" });
    const unknownInput = await call(
      hookRequest(endpoint.endpointId, { secret, json: { inputs: { nope: "x" } } }),
    );
    expect(unknownInput.status).toBe(422);
    await expect(unknownInput.json()).resolves.toMatchObject({ error: "unknown_input" });
    const badChoice = await call(
      hookRequest(endpoint.endpointId, { secret, json: { inputs: { device: "mac" } } }),
    );
    expect(badChoice.status).toBe(422);
    await expect(badChoice.json()).resolves.toMatchObject({ error: "invalid_choice" });

    const empty = await call(hookRequest(endpoint.endpointId, { secret, body: "" }));
    expect(empty.status).toBe(202);
    await empty.text();
    // Defaults filled for omitted inputs.
    expect(h.ctx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_requests")?.n).toBe(1);
  });

  it("rate limits per endpoint (60/min) and per IP pre-auth (120/min)", async () => {
    const { h, endpoint, secret } = await setup();
    for (let i = 0; i < WEBHOOK_ENDPOINT_RATE_LIMIT; i += 1) {
      const res = await handleInboundWebhook(
        h.ctx,
        hookRequest(endpoint.endpointId, { secret, ip: `198.51.100.${i + 1}` }),
        endpoint.endpointId,
      );
      expect(res.status).toBe(202);
      await res.text();
    }
    const limited = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, { secret, ip: "198.51.100.250" }),
      endpoint.endpointId,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    await expect(limited.json()).resolves.toMatchObject({ error: "rate_limited" });

    // Next window resets.
    h.clock.advance(60_000);
    const afterWindow = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, { secret, ip: "198.51.100.250" }),
      endpoint.endpointId,
    );
    expect(afterWindow.status).toBe(202);
    await afterWindow.text();

    // Separate context: per-IP pre-auth limit on repeated bad secrets.
    const second = await setup();
    let last: Response | undefined;
    for (let i = 0; i < 121; i += 1) {
      last = await handleInboundWebhook(
        second.h.ctx,
        hookRequest(second.endpoint.endpointId, { secret: "frwh_nope", ip: "203.0.113.77" }),
        second.endpoint.endpointId,
      );
      if (i < 120) expect(last.status).toBe(401);
      await last.text();
    }
    expect(last?.status).toBe(429);
  });

  it("trigger removed from active config yields 409 after authentication", async () => {
    const { h, endpoint, secret } = await setup();
    const saved = saveConfig(h.ctx, {
      yaml: stringify({
        repo: "owner/repo",
        environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
        triggers: [
          {
            name: "other",
            on: "github.issue_created",
            max_runtime: "10m",
            filters: { from_users: ["tester"] },
            steps: [
              {
                id: "other",
                environment: "linux",
                max_runtime: "10m",
                idle_timeout: "5m",
                agent: { provider: "claude" },
                prompt: [{ text: "hi" }],
              },
            ],
          },
        ],
      }),
      author: "tester",
      baseVersion: h.configVersion,
      projectId: h.projectId,
    });
    expect(saved.ok).toBe(true);
    const res = await handleInboundWebhook(
      h.ctx,
      hookRequest(endpoint.endpointId, { secret }),
      endpoint.endpointId,
    );
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ error: "trigger_unavailable" });
  });
});

describe("webhook.received config compilation", () => {
  function yamlWith(trigger: Record<string, unknown>): string {
    return stringify({
      repo: "owner/repo",
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
      triggers: [
        {
          name: "hook",
          on: "webhook.received",
          max_runtime: "10m",
          steps: [
            {
              id: "hook",
              environment: "linux",
              max_runtime: "10m",
              idle_timeout: "5m",
              agent: { provider: "claude" },
              prompt: [{ text: "hi" }],
            },
          ],
          ...trigger,
        },
      ],
    });
  }
  it("compiles without a sender allowlist; rejects GitHub-only filters and github steps", () => {
    const ok = compileConfig(yamlWith({}));
    expect(ok.ok).toBe(true);
    const filters = compileConfig(yamlWith({ filters: { from_users: ["someone"] } }));
    expect(filters.ok).toBe(false);
    const pattern = compileConfig(yamlWith({ filters: { pattern: "deploy" } }));
    expect(pattern.ok).toBe(false);
    const labelPrefix = compileConfig(
      yamlWith({
        routing: {
          candidates: ["linux"],
          default: "linux",
          auto: { enabled: false },
          label_prefix: "device:",
        },
      }),
    );
    expect(labelPrefix.ok).toBe(false);
    const dedup = compileConfig(yamlWith({ review_dedup: true }));
    expect(dedup.ok).toBe(false);
    const github = compileConfig(
      yamlWith({
        steps: [
          {
            id: "hook",
            environment: "linux",
            max_runtime: "10m",
            idle_timeout: "5m",
            agent: { provider: "claude" },
            prompt: [{ text: "hi" }],
            github: { permissions: { contents: "read" } },
          },
        ],
      }),
    );
    expect(github.ok).toBe(false);
  });
});
