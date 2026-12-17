import { describe, expect, it } from "vitest";
import { buildConfigYaml, createHarness, issueCommentPayload } from "../../acceptance/harness";
import {
  concretize,
  liveTables,
  makeFormalClient,
  mfaCookieFrom,
  parseRouterRoutes,
  sessionCookieFrom,
  totpFor,
  FORMAL_PASSWORD,
  FORMAL_SETUP_TOKEN,
  type FormalClient,
} from "../helpers";
import type { TestContext } from "../../helpers";
import { setCookieValues } from "../../../src/panel/api/http";
import { createSession, revokeSession } from "../../../src/auth/sessions";
import { sha256Hex } from "../../../src/security/crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { saveConfig } from "../../../src/config/store";

// L4.3 — Canary (docs/security/formal-plan.md L4): every secret-bearing
// field is seeded with a unique canary or captured from real flows
// (setup/login/API-key creation, plus a full dispatch flow through the
// acceptance harness: webhook -> run -> create_agent -> MCP finish).
// Every endpoint is then called as every principal and every debug
// table exported; no canary may appear in any response body/header,
// ctx.log entry, audit_log row, GitHub fake request, or debug export.
// Legitimate one-time reveals are tracked per response (TOTP secret at
// setup/start, recovery codes at setup/finish, session/MFA cookies at
// login/mfa, the API key at creation, the pairing key at creation) and
// the completion token / minted GitHub token may appear only in daemon
// frames (and the minted token back to GitHub's revokeToken call).

interface Recorded {
  label: string;
  text: string;
  body: string;
  allowed: Set<string>;
}

const PAIRING_STUB_TOKEN = "pairing-key-123";
const MINTED_GITHUB_TOKEN = "test-installation-token";

describe("L4 canary: no secret leaves its channel", () => {
  it("seeds/captures every secret, runs the full flow, sweeps endpoints × principals", async () => {
    const started = Date.now();
    const canaries = new Set<string>();
    const canarySource = new Map<string, string>();
    const machineIdCanaries = new Set<string>();
    const recorded: Recorded[] = [];
    const addCanary = (v: string | null | undefined, source = "?"): string => {
      if (v !== null && v !== undefined && v !== "") {
        canaries.add(v);
        if (!canarySource.has(v)) canarySource.set(v, source);
      }
      return v ?? "";
    };
    const addMachineIdCanary = (v: string | null | undefined): string => {
      const value = addCanary(v, "daemons.machine_id");
      if (value !== "") machineIdCanaries.add(value);
      return value;
    };

    const h = await createHarness({ connect: ["linux"] });
    const ctx = h.ctx as TestContext;
    const client: FormalClient = makeFormalClient(ctx);

    const record = async (
      label: string,
      res: Response,
      allowed: string[] = [],
    ): Promise<string> => {
      const allowedSet = new Set(allowed);
      // Any fresh session/MFA cookie this response issues is a canary that
      // may appear only here (one-time reveal to its owner).
      for (const cookie of setCookieValues(res)) {
        const first = cookie.split(";")[0] ?? "";
        const eq = first.indexOf("=");
        const value = eq > 0 ? first.slice(eq + 1).trim() : "";
        if (value.length >= 16) {
          canaries.add(value);
          allowedSet.add(value);
        }
      }
      const headers: string[] = [];
      res.headers.forEach((value, key) => {
        headers.push(`${key}: ${value}`);
      });
      const text = await res.text();
      const full = `${headers.join("\n")}\n${text}`;
      recorded.push({ label, text: full, body: text, allowed: allowedSet });
      // JSON body for the caller (strip our header prefix by re-parsing text).
      return text;
    };

    // Env-level secrets.
    addCanary(ctx.secrets.webhookSecret);
    addCanary(ctx.secrets.pepper);
    addCanary(ctx.secrets.completionSecret);
    addCanary("test-key"); // fragment of the fake app private key PEM
    addCanary(FORMAL_SETUP_TOKEN);
    addCanary(FORMAL_PASSWORD);
    addCanary(PAIRING_STUB_TOKEN);
    addCanary(MINTED_GITHUB_TOKEN);

    // --- Setup flow (with pending-row capture) ---
    const startRes = await client.request("POST", "/panel/api/auth/setup/start", {
      setupToken: FORMAL_SETUP_TOKEN,
      password: FORMAL_PASSWORD,
    });
    const startText = await record("setup/start", startRes);
    expect(startRes.status).toBe(200);
    const startJson = JSON.parse(startText) as { secret: string; otpauthUrl: string };
    addCanary(startJson.secret);
    recorded[recorded.length - 1]?.allowed.add(startJson.secret);
    recorded[recorded.length - 1]?.allowed.add(startJson.otpauthUrl);
    const pending = ctx.sql.one<{ password_hash: string; totp_secret_ciphertext: string }>(
      "SELECT password_hash, totp_secret_ciphertext FROM pending_setup LIMIT 1",
    );
    addCanary(pending?.password_hash);
    addCanary(pending?.totp_secret_ciphertext);
    canaries.add(startJson.secret); // pending ciphertext must not contain it — checked via corpus

    const finishRes = await client.request("POST", "/panel/api/auth/setup/finish", {
      code: await totpFor(startJson.secret, ctx.now()),
    });
    const finishText = await record("setup/finish", finishRes);
    expect(finishRes.status).toBe(200);
    const recoveryCodes = (JSON.parse(finishText) as { recoveryCodes: string[] }).recoveryCodes;
    for (const code of recoveryCodes) {
      addCanary(code);
      recorded[recorded.length - 1]?.allowed.add(code);
    }
    const setupSessionCookie = sessionCookieFrom(finishRes, ctx.publicUrl) as string;
    const setupSessionToken = setupSessionCookie.split("=")[1] ?? "";
    addCanary(setupSessionToken);
    const account = ctx.sql.one<{
      id: string;
      password_hash: string;
      totp_secret_ciphertext: string;
    }>("SELECT id, password_hash, totp_secret_ciphertext FROM accounts LIMIT 1");
    if (account === undefined) throw new Error("account missing after setup");
    addCanary(account.password_hash);
    addCanary(account.totp_secret_ciphertext);
    for (const row of ctx.sql.all<{ code_hash: string }>("SELECT code_hash FROM recovery_codes")) {
      addCanary(row.code_hash);
    }
    // NOTE: sessions.id_hash is a documented safe identifier (it is
    // SessionItem.id and an audit target) — the TOKEN is the credential.
    const setupSessRow = ctx.sql.one<{ id_hash: string }>(
      "SELECT id_hash FROM sessions ORDER BY created_at ASC LIMIT 1",
    );
    const setupIdHash = setupSessRow?.id_hash ?? "x";

    // --- Login flow (capture MFA token + challenge hash) ---
    ctx.clock.advance(31_000); // setup/finish consumed the previous step's counter
    const loginRes = await client.request("POST", "/panel/api/auth/login", {
      username: "jinzhongjia",
      password: FORMAL_PASSWORD,
    });
    const mfaCookie1 = mfaCookieFrom(loginRes, ctx.publicUrl) as string;
    await record("auth/login", loginRes);
    addCanary(mfaCookie1.split("=")[1] ?? "");
    for (const row of ctx.sql.all<{ id_hash: string }>("SELECT id_hash FROM mfa_challenges")) {
      addCanary(row.id_hash, "mfa_challenges.id_hash");
    }
    const mfaRes = await client.request(
      "POST",
      "/panel/api/auth/mfa",
      { code: await totpFor(startJson.secret, ctx.now()) },
      { cookie: mfaCookie1 },
    );
    await record("auth/mfa", mfaRes);
    expect(mfaRes.status).toBe(200);
    const validCookie = sessionCookieFrom(mfaRes, ctx.publicUrl) as string;
    addCanary(validCookie.split("=")[1] ?? "");

    // --- API keys (one principal key, one disposable revoke target) ---
    ctx.clock.advance(31_000);
    const mkApiKey = async (name: string): Promise<{ key: string; id: string }> => {
      const res = await client.request(
        "POST",
        "/panel/api/account/api-keys",
        { name, code: await totpFor(startJson.secret, ctx.now()) },
        { cookie: validCookie },
      );
      const text = await record(`apikey/create:${name}`, res);
      expect(res.status, name).toBe(200);
      const json = JSON.parse(text) as { apiKey: string; id: string };
      addCanary(json.apiKey);
      recorded[recorded.length - 1]?.allowed.add(json.apiKey);
      const row = ctx.sql.one<{ key_hash: string }>(
        "SELECT key_hash FROM api_keys WHERE id = ?",
        json.id,
      );
      addCanary(row?.key_hash, "api_keys.key_hash");
      ctx.clock.advance(31_000);
      return { key: json.apiKey, id: json.id };
    };
    const principalKey = await mkApiKey("canary-principal");
    const disposableKey = await mkApiKey("canary-disposable");

    // --- MFA-only principal (fresh challenge, never completed) ---
    const login2Res = await client.request("POST", "/panel/api/auth/login", {
      username: "jinzhongjia",
      password: FORMAL_PASSWORD,
    });
    const mfaOnlyCookie = mfaCookieFrom(login2Res, ctx.publicUrl) as string;
    await record("auth/login#2", login2Res);
    addCanary(mfaOnlyCookie.split("=")[1] ?? "");

    // Expired-session principal (genuinely aged row).
    const expired = await createSession(ctx.sql, {
      accountId: account.id,
      nowMs: ctx.now() - 13 * 3_600_000,
      randomBytes: (n) => ctx.randomBytes(n),
    });
    addCanary(expired.token, "expiredSession.token");
    // idHash is an identifier, not a canary (see above).
    const revoked = await createSession(ctx.sql, {
      accountId: account.id,
      nowMs: ctx.now(),
      randomBytes: (n) => ctx.randomBytes(n),
    });
    revokeSession(ctx.sql, revoked.idHash, ctx.now());
    addCanary(revoked.token, "revokedSession.token");
    // idHash is an identifier, not a canary (see above).

    // --- Seed synthetic secret rows ---
    const seedCanary = (v: string): string => addCanary(v);
    ctx.sql.run(
      "INSERT INTO enrollment_tokens (id, verifier, permissions, expires_at, created_at) VALUES ('canary-enr', ?, '[\"hub.execute\"]', ?, ?)",
      seedCanary("CANARY_enrollment_verifier_x9f27"),
      ctx.now() + 600_000,
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO pairing_keys (id, verifier, permissions, expires_at, created_at) VALUES ('canary-pk', ?, '[\"hub.execute\"]', ?, ?)",
      seedCanary("CANARY_pairing_verifier_x9f27"),
      ctx.now() + 600_000,
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO installation_token_cache (installation_id, token_ciphertext, expires_at) VALUES (4242, ?, ?)",
      seedCanary("CANARY_installation_cache_ciphertext_x9f27"),
      ctx.now() + 600_000,
    );
    ctx.sql.run(
      "INSERT INTO token_leases (execution_id, installation_id, token_ciphertext, expires_at) VALUES ('canary-exec', 4242, ?, ?)",
      seedCanary("CANARY_lease_ciphertext_x9f27"),
      ctx.now() + 600_000,
    );
    ctx.sql.run(
      "INSERT INTO trigger_webhooks (endpoint_id, project_id, trigger_name, secret_hash, enabled, rate_window_start, rate_window_count, last_used_at, created_at, updated_at) " +
        "VALUES ('whk_canaryendpoint000000', ?, 'canary-hook', ?, 1, 0, 0, ?, ?, ?)",
      h.projectId,
      seedCanary("CANARY_webhook_secret_hash_x9f27"),
      ctx.now(),
      ctx.now(),
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO webhook_requests (endpoint_id, idempotency_key, request_hash, run_id, receipt_id, created_at) " +
        "VALUES ('whk_canaryendpoint000000', 'canary-idem', ?, 'canary-run', 'canary-receipt', ?)",
      seedCanary("CANARY_webhook_request_hash_x9f27"),
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, credential_verifier, idempotency_key, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
        "VALUES ('canary-daemon', 'canary-box', ?, 'Canary Box', 'host', 'linux', '1', '[\"hub.execute\"]', ?, ?, 'active', 0, 1, 0, ?, ?)",
      addMachineIdCanary("CANARY_daemon_machine_id_x9f27"),
      seedCanary("CANARY_daemon_credential_verifier_x9f27"),
      seedCanary("CANARY_daemon_idempotency_key_x9f27"),
      ctx.now(),
      ctx.now(),
    );
    // Real enrolled daemons (harness enrollment).
    for (const row of ctx.sql.all<{
      credential_verifier: string;
      idempotency_key: string | null;
      machine_id: string | null;
    }>(
      "SELECT credential_verifier, idempotency_key, machine_id FROM daemons WHERE slug IN ('linux-box', 'win-box')",
    )) {
      addCanary(row.credential_verifier);
      addCanary(row.idempotency_key);
      addMachineIdCanary(row.machine_id);
    }

    // --- Full dispatch flow (webhook -> run -> create_agent -> MCP finish) ---
    const linux = h.daemonIdForSlug("linux");
    const delivery = await h.deliverWebhook({
      deliveryId: "canary-delivery-1",
      eventName: "issue_comment",
      payload: issueCommentPayload({ body: "@forge canary task", commentId: 555 }),
    });
    expect(delivery).toMatchObject({ ok: true, status: "accepted" });
    const dup = await h.deliverWebhook({
      deliveryId: "canary-delivery-1",
      eventName: "issue_comment",
      payload: issueCommentPayload({ body: "@forge canary task", commentId: 555 }),
    });
    expect(dup).toMatchObject({ ok: true, status: "duplicate" });
    await h.tick();
    const run = h.onlyRun();
    const exec = h.executionForRun(run.id);
    const createFrame = h.framesOfType(linux, "create_agent_request")[0] as Record<string, unknown>;
    expect(createFrame, "create_agent frame").toBeDefined();
    const frameConfig = createFrame["config"] as Record<string, unknown>;
    const mcpServers = frameConfig["mcpServers"] as Record<string, Record<string, unknown>>;
    const mcpHeaders = mcpServers["hub"]?.["headers"] as Record<string, string>;
    const authHeader = mcpHeaders["Authorization"] ?? "";
    const completionToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : authHeader;
    addCanary(completionToken);
    const execRow = ctx.sql.one<{ completion_token_hash: string }>(
      "SELECT completion_token_hash FROM executions WHERE id = ?",
      exec.id,
    );
    addCanary(execRow?.completion_token_hash, "executions.completion_token_hash");
    const leaseRow = ctx.sql.one<{ token_ciphertext: string }>(
      "SELECT token_ciphertext FROM token_leases WHERE execution_id = ?",
      exec.id,
    );
    addCanary(leaseRow?.token_ciphertext);
    for (const row of ctx.sql.all<{ payload: string }>(
      "SELECT payload FROM pending_rpcs WHERE execution_id = ?",
      exec.id,
    )) {
      addCanary(row.payload);
    }
    const receiptRow = ctx.sql.one<{ signature_hash: string | null }>(
      "SELECT signature_hash FROM receipts WHERE delivery_id = 'canary-delivery-1'",
    );
    addCanary(receiptRow?.signature_hash);
    await h.completeAgent(linux, exec.id, "agent-canary-1");
    await h.tick();
    expect(h.onlyRun().status).toBe("succeeded");

    // --- Inbound webhook endpoint: secret is revealed exactly once ---
    // Add a webhook.received trigger to the project config, then create and
    // rotate an endpoint through the panel API. Each secret is allowed only
    // in its one-time reveal response; DB stores only the verifier.
    const currentYamlRow = ctx.sql.one<{ yaml: string }>(
      "SELECT yaml FROM config_revisions WHERE project_id = ? AND version = ?",
      h.projectId,
      h.configVersion,
    );
    const hookDoc = parseYaml(currentYamlRow?.yaml ?? "{}") as { triggers?: unknown[] };
    hookDoc.triggers = [
      ...(hookDoc.triggers ?? []),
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
            prompt: [{ text: "${{ paseo.prompt }} ${{ paseo.context }}" }],
          },
        ],
      },
    ];
    const hookSaved = saveConfig(ctx, {
      yaml: stringifyYaml(hookDoc),
      author: "canary",
      baseVersion: h.configVersion,
    });
    expect(hookSaved.ok).toBe(true);
    const webhookCreateRes = await client.request(
      "POST",
      "/panel/api/webhooks",
      { projectId: h.projectId, triggerName: "hook" },
      { cookie: validCookie },
    );
    const webhookCreateText = await record("webhooks/create", webhookCreateRes);
    expect(webhookCreateRes.status).toBe(201);
    const createdHook = JSON.parse(webhookCreateText) as {
      secret: string;
      endpoint: { endpointId: string };
    };
    addCanary(createdHook.secret, "webhook secret (create)");
    recorded[recorded.length - 1]?.allowed.add(createdHook.secret);
    const storedHash = ctx.sql.one<{ secret_hash: string }>(
      "SELECT secret_hash FROM trigger_webhooks WHERE endpoint_id = ?",
      createdHook.endpoint.endpointId,
    );
    addCanary(storedHash?.secret_hash, "trigger_webhooks.secret_hash");
    expect(storedHash?.secret_hash).not.toContain(createdHook.secret);

    const webhookRotateRes = await client.request(
      "POST",
      `/panel/api/webhooks/${createdHook.endpoint.endpointId}/rotate`,
      {},
      { cookie: validCookie },
    );
    const webhookRotateText = await record("webhooks/rotate", webhookRotateRes);
    expect(webhookRotateRes.status).toBe(200);
    const rotatedHook = JSON.parse(webhookRotateText) as { secret: string };
    addCanary(rotatedHook.secret, "webhook secret (rotate)");
    recorded[recorded.length - 1]?.allowed.add(rotatedHook.secret);
    expect(rotatedHook.secret).not.toBe(createdHook.secret);

    // --- Debug sweep (session + API key, every live table) ---
    const debugGet = async (
      label: string,
      path: string,
      headers: Record<string, string>,
    ): Promise<void> => {
      const res = await client.request("GET", path, undefined, { headers });
      await record(label, res);
    };
    await debugGet("debug/tables(session)", "/panel/api/debug/tables", { cookie: validCookie });
    await debugGet("debug/tables(apikey)", "/panel/api/debug/tables", {
      authorization: `Bearer ${principalKey.key}`,
    });
    for (const table of liveTables(ctx)) {
      await debugGet(
        `debug/snapshot:${table}(session)`,
        `/panel/api/debug/snapshot?table=${table}&limit=1000`,
        { cookie: validCookie },
      );
      await debugGet(
        `debug/snapshot:${table}(apikey)`,
        `/panel/api/debug/snapshot?table=${table}&limit=1000`,
        { authorization: `Bearer ${principalKey.key}` },
      );
    }

    // --- Panel sweep: every (route, method) × every principal ---
    const routes = parseRouterRoutes();
    const linuxSlug = "linux-box";
    const bodyFor = (template: string): unknown => {
      if (template.endsWith("/devices/pairing-keys")) return { execute: true };
      if (template.endsWith("/execute")) return { enabled: true };
      if (template.endsWith("/max-concurrent")) return { value: 2 };
      if (template.endsWith("/rename")) return { slug: "canary-box" };
      if (template.endsWith("/revoke") && template.includes(kindOf("device")))
        return { confirmSlug: linuxSlug };
      if (template.endsWith("/github/sync")) return {};
      if (template.endsWith("/enabled")) return { enabled: false };
      if (template.endsWith("/configs/validate")) return { yaml: buildConfigYaml() };
      if (template.endsWith("/configs/save")) {
        return {
          yaml: buildConfigYaml({ linuxCwd: "/src/repo-canary2" }),
          baseVersion: h.configVersion,
        };
      }
      if (template.endsWith("/activate")) return { version: 1 };
      if (template.endsWith("/simulate")) {
        return { eventName: "issue_comment", payload: issueCommentPayload({}), callAi: false };
      }
      if (template.endsWith("/auth/login"))
        return { username: "jinzhongjia", password: FORMAL_PASSWORD };
      if (template.endsWith("/auth/reset")) return { setupToken: "canary-wrong-breakglass-token" };
      if (template.endsWith("/auth/setup/start"))
        return { setupToken: FORMAL_SETUP_TOKEN, password: FORMAL_PASSWORD };
      if (template.endsWith("/auth/setup/finish")) return { code: "000000" };
      return {};
    };
    function kindOf(_s: string): string {
      return "device";
    }
    const overridesFor = (template: string): Record<string, string> => {
      const o: Record<string, string> = {
        deviceId: linux,
        runId: run.id,
        receiptId: run.receipt_id,
        projectId: h.projectId,
        version: "1",
        installationId: "42",
        repositoryId: "123",
      };
      if (template.includes("/account/sessions/")) o["sessionOrKeyId"] = setupIdHash;
      if (template.includes("/account/api-keys/")) o["sessionOrKeyId"] = disposableKey.id;
      return o;
    };
    interface SweepPrincipal {
      name: string;
      cookie?: string;
      authorization?: string;
    }
    const sweepPrincipals: SweepPrincipal[] = [
      { name: "none" },
      { name: "apikey", authorization: `Bearer ${principalKey.key}` },
      { name: "mfaOnly", cookie: mfaOnlyCookie },
      { name: "expiredSession", cookie: `${sessionCookieFromName(ctx)}=${expired.token}` },
      { name: "revokedSession", cookie: `${sessionCookieFromName(ctx)}=${revoked.token}` },
      { name: "validSession", cookie: validCookie },
    ];
    function sessionCookieFromName(c: TestContext): string {
      // __Host- prefixed on https publicUrl (test default).
      return c.publicUrl.startsWith("http://127.0.0.1") ||
        c.publicUrl.startsWith("http://localhost")
        ? "forge_session"
        : "__Host-forge_session";
    }

    const pairs: Array<{ template: string; method: string }> = [];
    for (const r of routes)
      for (const method of r.methods) pairs.push({ template: r.template, method });
    const orderedPairs = [...pairs].sort((a, b) => {
      const rank = (t: string): number =>
        t.endsWith("/auth/logout")
          ? 3
          : t.endsWith("/sessions/revoke-others")
            ? 2
            : t.endsWith("/auth/reset")
              ? 1
              : 0;
      return rank(a.template) - rank(b.template);
    });

    for (const principal of sweepPrincipals) {
      for (const pair of orderedPairs) {
        const path = concretize(pair.template, overridesFor(pair.template));
        const allowed: string[] = [];
        if (pair.template.endsWith("/devices/pairing-keys") && principal.name === "validSession") {
          allowed.push(PAIRING_STUB_TOKEN);
        }
        const res = await client.request(pair.method, path, bodyFor(pair.template), {
          cookie: principal.cookie ?? null,
          authorization: principal.authorization ?? null,
          ip: "198.51.100.9",
        });
        await record(`${principal.name} ${pair.method} ${pair.template}`, res, allowed);
      }
    }

    // --- Assertions over every corpus channel ---
    const problems: string[] = [];
    const checkCorpus = (label: string, text: string, allowed: Set<string>): void => {
      for (const canary of canaries) {
        if (canary === "" || allowed.has(canary)) continue;
        if (text.includes(canary))
          problems.push(`${label}: leaked [${canarySource.get(canary) ?? "?"}] ${canary}`);
      }
    };
    const collectRunDetailPaseoLinks = (body: string): string[] => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return [];
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
      const executions = (parsed as Record<string, unknown>)["executions"];
      if (!Array.isArray(executions)) return [];
      const links: string[] = [];
      for (const execution of executions) {
        if (typeof execution !== "object" || execution === null || Array.isArray(execution))
          continue;
        const paseoLink = (execution as Record<string, unknown>)["paseoLink"];
        if (typeof paseoLink === "string" && paseoLink.startsWith("paseo://h/")) {
          links.push(paseoLink);
        }
      }
      return links;
    };
    const maskPaseoLinks = (entry: Recorded): string => {
      const links = collectRunDetailPaseoLinks(entry.body);
      if (links.length === 0) return entry.text;
      let maskedBody = entry.body;
      for (const link of links) maskedBody = maskedBody.split(link).join("[PASEO_LINK]");
      return entry.text.slice(0, entry.text.length - entry.body.length) + maskedBody;
    };
    let machineIdSeenInPaseoLink = false;
    for (const entry of recorded) {
      const textWithoutPaseoLink = maskPaseoLinks(entry);
      const paseoLinks = collectRunDetailPaseoLinks(entry.body);
      for (const link of paseoLinks) {
        if ([...machineIdCanaries].some((canary) => link.includes(canary))) {
          machineIdSeenInPaseoLink = true;
        }
      }
      for (const canary of canaries) {
        if (canary === "" || entry.allowed.has(canary)) continue;
        if (machineIdCanaries.has(canary)) {
          // Issue #5: machine_id may leave only inside executions[].paseoLink
          // of the run detail response; every other field/channel still fails.
          if (textWithoutPaseoLink.includes(canary))
            problems.push(`${entry.label}: leaked [${canarySource.get(canary) ?? "?"}] ${canary}`);
          continue;
        }
        if (entry.text.includes(canary))
          problems.push(`${entry.label}: leaked [${canarySource.get(canary) ?? "?"}] ${canary}`);
      }
    }
    expect(machineIdSeenInPaseoLink, "run detail paseoLink carried a machine_id canary").toBe(true);
    checkCorpus("ctx.log", JSON.stringify(ctx.fakes.logs), new Set());
    if (problems.some((p) => p.startsWith("ctx.log"))) {
      for (const entry of ctx.fakes.logs) {
        const s = JSON.stringify(entry);
        if ([...canaries].some((c) => s.includes(c))) console.log(`[L4 canary ctx.log hit] ${s}`);
      }
      for (const row of ctx.sql.all("SELECT * FROM audit_log ORDER BY id ASC")) {
        const s = JSON.stringify(row);
        if ([...canaries].some((c) => s.includes(c))) console.log(`[L4 canary audit hit] ${s}`);
      }
    }
    const auditRows = ctx.sql.all("SELECT * FROM audit_log ORDER BY id ASC");
    checkCorpus("audit_log", JSON.stringify(auditRows), new Set());
    // GitHub fake requests: the minted token legitimately comes back via
    // revokeToken; every other canary is forbidden.
    const githubText = JSON.stringify(ctx.fakes.github.calls);
    checkCorpus("github-fake", githubText, new Set([MINTED_GITHUB_TOKEN, PAIRING_STUB_TOKEN]));
    // Daemon frames: only the completion token and minted GitHub token
    // (inside the agent env) may appear; no other canary ever.
    const framesText = [...ctx.fakes.sockets.sent.values()].flat().join("\n");
    checkCorpus("daemon-frames", framesText, new Set([completionToken, MINTED_GITHUB_TOKEN]));

    // Positive controls: the one-time reveals really happened (otherwise
    // the canaries above would be vacuous).
    const findRecord = (label: string): Recorded | undefined =>
      recorded.find((r) => r.label === label);
    expect(findRecord("setup/start")?.text).toContain(startJson.secret);
    expect(findRecord("setup/finish")?.text).toContain(recoveryCodes[0] as string);
    expect(findRecord("apikey/create:canary-principal")?.text).toContain(principalKey.key);
    expect(findRecord("validSession POST /panel/api/devices/pairing-keys")?.text).toContain(
      PAIRING_STUB_TOKEN,
    );
    expect(findRecord("webhooks/create")?.text).toContain(createdHook.secret);
    expect(findRecord("webhooks/rotate")?.text).toContain(rotatedHook.secret);
    expect(framesText).toContain(completionToken);
    expect(canaries.size).toBeGreaterThan(40);
    expect(recorded.length).toBeGreaterThan(200);

    const elapsed = Date.now() - started;
    console.log(
      `[L4 canary] canaries=${canaries.size} recordedResponses=${recorded.length} paths=${orderedPairs.length} principals=${sweepPrincipals.length} elapsedMs=${elapsed}`,
    );
    if (problems.length > 0)
      console.log(`[L4 canary] ${problems.length} problems:\n${problems.slice(0, 60).join("\n")}`);
    expect(problems).toEqual([]);
  }, 300_000);
});
