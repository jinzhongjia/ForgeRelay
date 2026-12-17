// End-to-end smoke test against `wrangler dev` (task T6b).
//
// Drives the real Worker + HubDO with a fake GitHub API (node:http) and a fake
// Paseo daemon (global WebSocket, Node >= 22 headers option):
//   (a) save a project config through the panel,
//   (b) mint a pairing key in the panel, exchange it at
//       POST /api/v1/daemons/enrollment-tokens (exactly like the real
//       `paseo hub connect --api-key` CLI), then enroll the fake daemon,
//   (c) connect the daemon socket and answer `hello` with `server_info`,
//   (d) POST a signed issue_comment webhook ("@forge fix it" from tester),
//   (e) answer create_agent_request, run the F4 watch sequence, deliver
//       the prompt, run the agent, finish via MCP finish_execution (F5),
//   (f) assert the 👀 reaction + completion comment (forge:reply marker),
//   (g) re-POST the same delivery and assert no second create_agent_request,
//   (h)-(l) SPA serving gates (panel-spa-plan §2): shell CSP/frame headers,
//       immutable hashed assets, asset traversal/missing 404s (never the
//       shell), form-encoded mutations rejected 403, /webhook + /health.
// Own-auth (docs/auth-plan.md §4/§5/§6), generated SETUP_TOKEN in
// .dev.vars + real setup/start + setup/finish (TOTP computed in-test
// from the returned secret, RFC 6238 HMAC-SHA1):
//   (m) unauthenticated /panel/api/overview -> 401 JSON,
//   (n) wrong-password login -> generic error; 6th rapid attempt -> 429,
//   (o) setup/start after the account exists -> 404,
//   (p) debug:read API key: 200 on GET /panel/api/debug/tables, 401 on
//       /panel/api/overview and on a POST mutation,
//   (q) debug snapshot contains no excluded columns/values,
//   (t) device authorization code issuance + authorization_pending
//       poll; /api/v1/whoami is 401 anonymous and cookie-only,
//   (s) pnpm data:pull with a fresh debug key writes snapshot.json +
//       hub.sqlite with no excluded tables/columns,
//   (r) logout kills the session cookie (executed last: (p)/(q)/(s)
//       still need the session to mint keys).
// Panel interactions go through the JSON API (/panel/api/*, JSON +
// x-forge-csrf + Origin + session cookie) exactly like the SolidJS SPA —
// the old server-rendered HTML panel and its form posts are gone (P3).
//
// Frame shapes follow upstream `.reference/hub/src/hub/protocol.ts` and
// `.reference/hub/src/daemons/agents/index.ts` (session envelope;
// status/agent_created; send_agent_message_response; agent_update upsert).
//
// Run with: pnpm e2e

import { spawn } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEV_VARS,
  REPO_ROOT,
  assert,
  freePort,
  panelGetJson,
  panelPostJson,
  setupFirstAccount,
  sleep,
  startFakeGitHub,
  startWrangler,
  stopWrangler,
  waitFor,
  waitForHealth,
} from "./lib.mjs";

const AGENT_ID = "smoke-agent-1";
const WORKSPACE_ID = "smoke-workspace-1";

// ---------------------------------------------------------------------------
// tiny step runner
// ---------------------------------------------------------------------------

const results = [];
let abortChain = false;

async function step(label, fn) {
  if (abortChain) {
    results.push({ label, ok: false, detail: "skipped (earlier step failed)" });
    console.log(`FAIL ${label} — skipped (earlier step failed)`);
    return undefined;
  }
  try {
    const value = await fn();
    results.push({ label, ok: true });
    console.log(`PASS ${label}`);
    return value;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ label, ok: false, detail });
    console.log(`FAIL ${label} — ${detail}`);
    abortChain = true;
    return undefined;
  }
}

/** Run a command capturing output (used for `pnpm data:pull` in step (s)). */
function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) =>
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` }),
    );
    child.once("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const wranglerPort = await freePort();
  const base = `http://127.0.0.1:${wranglerPort}`;

  const webhookSecret = randomBytes(32).toString("hex");
  const pepper = randomBytes(32).toString("hex");
  const completionSecret = randomBytes(32).toString("hex");
  // Own-auth: one-time setup token for the real first-time setup flow.
  const setupToken = randomBytes(32).toString("hex");
  const setupPassword = "e2e-forge-password-42!";
  let sessionCookie = null;
  let nextTotpCode = null;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  const hadDevVars = existsSync(DEV_VARS);
  const previousDevVars = hadDevVars ? readFileSync(DEV_VARS, "utf8") : null;

  const fake = await startFakeGitHub();
  const persistDir = mkdtempSync(join(tmpdir(), "forge-e2e-"));
  const logs = [];
  let wrangler = null;
  let ws = null;
  const daemon = {
    createAgentRequests: [],
    promptRequests: [],
    cancelRequests: [],
    workspaceTitleFrames: [],
    frames: [],
    // Completion auth captured from create_agent_request mcpServers.hub.
    completionAuth: null,
    executionId: null,
  };

  const dumpLogs = () => {
    const tail = logs.join("").slice(-4000);
    if (tail.trim() !== "") console.error(`--- wrangler output (tail) ---\n${tail}`);
  };

  try {
    await step("setup: fake GitHub API + wrangler dev (local)", async () => {
      writeFileSync(
        DEV_VARS,
        [
          `WEBHOOK_SECRET=${webhookSecret}`,
          `PEPPER=${pepper}`,
          `COMPLETION_SECRET=${completionSecret}`,
          `GITHUB_APP_ID=1`,
          `GITHUB_APP_PRIVATE_KEY=${JSON.stringify(privateKeyPem)}`,
          `GITHUB_API_BASE=http://127.0.0.1:${fake.port}`,
          `SETUP_TOKEN=${setupToken}`,
          `PUBLIC_URL=${base}`,
          ``,
        ].join("\n"),
      );
      wrangler = startWrangler(wranglerPort, persistDir, logs, {
        vars: { SETUP_TOKEN: setupToken },
      });
      await waitForHealth(base, wrangler, logs);
    });

    // Fix 3: panel home lives at /panel; GET / is an unauthenticated 302.
    // P3: /panel serves the SolidJS SPA shell (index.html), not server HTML.
    await step("(a0) GET / redirects 302 to /panel; GET /panel serves the SPA shell", async () => {
      const root = await fetch(`${base}/`, { redirect: "manual" });
      assert(root.status === 302, `expected 302 from /, got ${root.status}`);
      const location = root.headers.get("location") ?? "";
      assert(location === "/panel", `expected Location: /panel, got ${location}`);
      const home = await fetch(`${base}/panel`, { redirect: "manual" });
      const homeText = await home.text();
      assert(home.ok, `expected GET /panel ok, got ${home.status}: ${homeText.slice(0, 300)}`);
      assert(homeText.includes('id="root"'), "SPA shell did not render (no #root mount point)");
      assert(homeText.includes("/panel/assets/"), "SPA shell references no /panel/assets/ bundles");
    });

    // Own-auth bootstrap (executed before (a); (m)/(n)/(o) keep their
    // spec letters): prove anonymous access is refused, run the real
    // setup flow, then the wrong-password / rate-limit and setup-closed
    // gates — all before any panel interaction below.
    await step(
      "(m) unauthenticated GET /panel/api/overview is 401 JSON (never a redirect)",
      async () => {
        const res = await panelGetJson(base, "/panel/api/overview");
        const text = await res.text();
        assert(
          res.status === 401,
          `expected 401 for anonymous overview, got ${res.status}: ${text.slice(0, 300)}`,
        );
        assert(
          (res.headers.get("content-type") ?? "").includes("application/json"),
          "401 must be JSON",
        );
        assert(res.headers.get("location") === null, "API auth failures must never redirect");
        const body = JSON.parse(text);
        assert(
          body.error?.code === "unauthorized",
          `expected unauthorized code, got: ${text.slice(0, 300)}`,
        );
      },
    );

    await step(
      "(setup) first-time setup via SETUP_TOKEN + TOTP establishes the session cookie",
      async () => {
        const setup = await setupFirstAccount(base, { setupToken, password: setupPassword });
        sessionCookie = setup.sessionCookie;
        nextTotpCode = setup.nextTotpCode;
        assert(
          setup.recoveryCodes.length === 10,
          `expected 10 recovery codes, got ${setup.recoveryCodes.length}`,
        );
        // Local http PUBLIC_URL: cookie name carries no __Host- prefix.
        assert(
          sessionCookie.startsWith("forge_session="),
          `unexpected session cookie shape: ${sessionCookie.slice(0, 40)}…`,
        );
      },
    );

    await step(
      "(n) login wrong password -> generic error; 6th rapid attempt from same IP -> 429",
      async () => {
        const headers = { "cf-connecting-ip": "203.0.113.42" };
        for (let attempt = 1; attempt <= 6; attempt += 1) {
          const res = await panelPostJson(
            base,
            "/panel/api/auth/login",
            { username: "jinzhongjia", password: "wrong-password-e2e-42" },
            { headers },
          );
          const text = await res.text();
          if (attempt === 1) {
            assert(
              res.status === 401,
              `attempt 1: expected 401, got ${res.status}: ${text.slice(0, 300)}`,
            );
            const body = JSON.parse(text);
            assert(
              body.error?.code === "invalid_credentials",
              `attempt 1: unexpected code: ${text.slice(0, 300)}`,
            );
            assert(
              body.error?.message === "Invalid username, password, or verification code",
              `attempt 1: expected the generic credential error, got: ${text.slice(0, 300)}`,
            );
          } else if (attempt < 6) {
            assert(
              res.status === 401,
              `attempt ${attempt}: expected 401, got ${res.status}: ${text.slice(0, 300)}`,
            );
          } else {
            assert(
              res.status === 429,
              `attempt 6: expected 429 (login 5/min/IP), got ${res.status}: ${text.slice(0, 300)}`,
            );
            assert(
              JSON.parse(text).error?.code === "rate_limited",
              `attempt 6: expected rate_limited: ${text.slice(0, 300)}`,
            );
          }
        }
      },
    );

    await step(
      "(o) setup/start after account exists returns 404 even with the correct token",
      async () => {
        const res = await panelPostJson(base, "/panel/api/auth/setup/start", {
          setupToken,
          password: setupPassword,
        });
        const text = await res.text();
        assert(
          res.status === 404,
          `expected 404 after setup, got ${res.status}: ${text.slice(0, 300)}`,
        );
        assert(
          JSON.parse(text).error?.code === "not_found",
          `expected not_found: ${text.slice(0, 300)}`,
        );
      },
    );

    // (a) ------------------------------------------------------------
    const yaml = [
      `repo: tester/repo`,
      `environments:`,
      `  - name: box`,
      `    kind: daemon`,
      `    daemon: box`,
      `    cwd: /tmp/repo`,
      `triggers:`,
      `  - name: fix`,
      `    on: github.issue_comment_created`,
      `    max_runtime: 2h`,
      `    filters: { pattern: "@forge", from_users: [tester] }`,
      `    routing: { input: device, candidates: [box], default: box, auto: { enabled: false } }`,
      `    steps:`,
      `      - id: fix`,
      `        environment: \${{ routing.environment }}`,
      `        max_runtime: 1h`,
      `        idle_timeout: 10m`,
      `        startup_timeout: 30m`,
      `        agent: { provider: claude, mode: bypassPermissions }`,
      `        title: "Fix it"`,
      `        prompt:`,
      `          - text: "\${{ paseo.prompt }}"`,
      `        github: { permissions: { contents: write, issues: write, pull_requests: write } }`,
      ``,
    ].join("\n");

    await step("(a) save project config via panel JSON API", async () => {
      const res = await panelPostJson(
        base,
        "/panel/api/configs/save",
        {
          yaml,
          baseVersion: null,
          note: "e2e smoke",
        },
        { cookie: sessionCookie },
      );
      const text = await res.text();
      assert(res.ok, `expected 200 after config save, got ${res.status}: ${text.slice(0, 400)}`);
      const saved = JSON.parse(text);
      assert(saved.ok === true, `unexpected save response: ${text.slice(0, 300)}`);
      assert(
        typeof saved.projectId === "string" && saved.projectId !== "",
        `no projectId in save response: ${text.slice(0, 300)}`,
      );
      assert(saved.version === 1, `expected version 1, got ${text.slice(0, 300)}`);
    });

    // (b) ------------------------------------------------------------
    let daemonId;
    let daemonCredential;
    let enrolledPermissions;
    let enrolledSlug;

    await step("(b) enrollment token via panel JSON API + daemon enroll", async () => {
      // Panel-approved permissions (F10): execute=true approves hub.execute
      // for this pairing code; enrollment grants the intersection with the
      // daemon's requested permissions.
      const res = await panelPostJson(
        base,
        "/panel/api/devices/pairing-keys",
        { execute: true },
        { cookie: sessionCookie },
      );
      const text = await res.text();
      assert(res.ok, `pairing-key POST failed: ${res.status} ${text.slice(0, 300)}`);
      const pairing = JSON.parse(text);
      // Fix 1: the response carries the exact real-CLI command with the
      // one-time pairing key as --api-key (no --enroll option exists).
      assert(
        typeof pairing.key === "string" && pairing.key.length >= 10,
        `pairing-key response carried no key: ${text.slice(0, 300)}`,
      );
      assert(
        typeof pairing.command === "string" && pairing.command.includes("--permission hub.execute"),
        "pairing command must include --permission hub.execute when execute=true",
      );
      assert(
        pairing.command.includes(`--api-key ${pairing.key}`),
        "pairing command must embed the returned key as --api-key",
      );
      const pairingKey = pairing.key;

      // Exactly like the CLI: exchange the pairing key for a one-time
      // enrollment token at POST /api/v1/daemons/enrollment-tokens.
      const exchangeRes = await fetch(`${base}/api/v1/daemons/enrollment-tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${pairingKey}` },
      });
      const exchangeText = await exchangeRes.text();
      assert(
        exchangeRes.status === 201,
        `enrollment-token exchange failed: ${exchangeRes.status} ${exchangeText.slice(0, 300)}`,
      );
      const issued = JSON.parse(exchangeText);
      assert(
        Object.keys(issued).sort().join(",") === "expiresAt,token",
        `exchange response must be exactly {token, expiresAt}, got: ${exchangeText.slice(0, 300)}`,
      );
      assert(
        typeof issued.token === "string" && issued.token.length >= 32,
        `issued enrollment token too short: ${exchangeText.slice(0, 300)}`,
      );
      assert(
        typeof issued.expiresAt === "string" && !Number.isNaN(Date.parse(issued.expiresAt)),
        `issued expiresAt is not ISO-8601: ${exchangeText.slice(0, 300)}`,
      );
      const enrollmentToken = issued.token;

      daemonId = randomUUID();
      daemonCredential = randomBytes(32).toString("base64url");
      // Upstream contract: credentialVerifier = base64url(sha256(credential)).
      const credentialVerifier = createHash("sha256")
        .update(daemonCredential, "utf8")
        .digest("base64url");

      const enrollRes = await fetch(`${base}/api/daemons/enroll`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${enrollmentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          daemonId,
          idempotencyKey: randomUUID(),
          hostname: "box",
          serverId: "fake-server-1",
          credentialVerifier,
          permissions: ["hub.execute"],
        }),
      });
      const enrollBody = await enrollRes.text();
      assert(enrollRes.ok, `enroll failed: ${enrollRes.status} ${enrollBody.slice(0, 300)}`);
      const parsed = JSON.parse(enrollBody);
      enrolledSlug = parsed.slug;
      enrolledPermissions = parsed.permissions ?? [];
      assert(parsed.daemonId === daemonId, `enroll returned daemonId ${parsed.daemonId}`);
      assert(enrolledSlug === "box", `expected slug "box", got ${enrolledSlug}`);
      assert(
        enrolledPermissions.includes("hub.execute"),
        `expected hub.execute permission, got ${JSON.stringify(enrolledPermissions)}`,
      );
      daemon.webSocketUrl = parsed.webSocketUrl;
    });

    // (c) ------------------------------------------------------------
    await step("(c) daemon WebSocket connect + server_info hello", async () => {
      const url = daemon.webSocketUrl ?? `${base.replace("http", "ws")}/api/daemons/socket`;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WebSocket open timed out")), 15_000);
        ws = new WebSocket(url, {
          headers: {
            Authorization: `Bearer ${daemonCredential}`,
            "x-paseo-daemon-id": daemonId,
            "x-paseo-session-protocol": "1",
          },
        });
        ws.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("WebSocket failed to open (auth headers rejected?)"));
        };
        ws.onmessage = (event) => {
          let frame;
          try {
            frame = JSON.parse(String(event.data));
          } catch {
            return;
          }
          daemon.frames.push(frame);
          if (frame.type === "hello") {
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    permissions: enrolledPermissions,
                    features: {
                      hubAgentRpc: true,
                      agentRequestReceipts: true,
                      providersSnapshot: true,
                    },
                    version: "fake-1.0.0",
                    platform: "linux",
                    hostname: "box",
                    serverId: "fake-server-1",
                  },
                },
              }),
            );
            return;
          }
          const message = frame.type === "session" ? frame.message : frame;
          if (message?.type === "create_agent_request") {
            daemon.createAgentRequests.push(message);
            // F5: keep the execution id + completion token for the MCP
            // finish_execution call at the end of the run.
            daemon.executionId = message.idempotencyKey;
            daemon.completionAuth = message.config?.mcpServers?.hub?.headers?.Authorization ?? null;
            daemon.createAgentEnv = message.env ?? {};
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    requestId: message.requestId,
                    status: "agent_created",
                    accepted: true,
                    agent: { id: AGENT_ID, workspaceId: WORKSPACE_ID, status: "idle" },
                  },
                },
              }),
            );
          } else if (message?.type === "send_agent_message_request") {
            daemon.promptRequests.push(message);
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "send_agent_message_response",
                  payload: { requestId: message.requestId, accepted: true },
                },
              }),
            );
          } else if (message?.type === "cancel_agent_request") {
            daemon.cancelRequests.push(message);
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "cancel_agent_response",
                  payload: {
                    requestId: message.requestId,
                    agentId: message.agentId,
                    agent: null,
                    error: null,
                  },
                },
              }),
            );
          } else if (message?.type === "workspace.title.set.request") {
            // F18: persisted RPC, failure ignored by the hub.
            daemon.workspaceTitleFrames.push(message);
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "workspace.title.set.response",
                  payload: { requestId: message.requestId, accepted: true },
                },
              }),
            );
          } else if (
            message?.type === "fetch_agents_request" ||
            message?.type === "agent.timeline.set_subscription.request" ||
            message?.type === "fetch_agent_request"
          ) {
            // F4 watch sequence: answer each subscription RPC; the hub
            // sends the prompt only after fetch_agent is answered.
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: message.type.replace(/_request$/u, "_response"),
                  payload: {
                    requestId: message.requestId,
                    accepted: true,
                    ...(message.type === "fetch_agent_request"
                      ? {
                          agent: {
                            id: AGENT_ID,
                            workspaceId: WORKSPACE_ID,
                            status: "idle",
                          },
                        }
                      : {}),
                  },
                },
              }),
            );
          }
        };
      });
      // Give the hub a moment to record server_info (connected + features).
      await waitFor(
        async () => {
          const res = await panelGetJson(base, "/panel/api/devices", { cookie: sessionCookie });
          if (!res.ok) return false;
          const body = await res.json().catch(() => null);
          return (
            Array.isArray(body?.devices) &&
            body.devices.some((d) => d.slug === "box" && d.connected === true)
          );
        },
        10_000,
        "daemon to appear connected on GET /panel/api/devices",
      );
      await sleep(300);
    });

    // (d) ------------------------------------------------------------
    const deliveryId = randomUUID();
    const rawPayload = JSON.stringify({
      action: "created",
      issue: {
        number: 1,
        title: "Fix it",
        body: "Something is broken.",
        html_url: "https://github.com/tester/repo/issues/1",
        user: { login: "tester" },
        author_association: "OWNER",
        labels: [],
      },
      comment: {
        id: 555,
        body: "@forge fix it",
        html_url: "https://github.com/tester/repo/issues/1#issuecomment-555",
        user: { login: "tester" },
        author_association: "OWNER",
      },
      repository: { id: 100, full_name: "tester/repo" },
      installation: { id: 1 },
      sender: { login: "tester", type: "User" },
    });
    const signature = `sha256=${createHmac("sha256", webhookSecret).update(rawPayload, "utf8").digest("hex")}`;
    const webhookHeaders = {
      "content-type": "application/json",
      "x-github-event": "issue_comment",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signature,
    };
    const postWebhook = () =>
      fetch(`${base}/webhook`, { method: "POST", headers: webhookHeaders, body: rawPayload });

    await step("(d) signed issue_comment webhook accepted", async () => {
      const res = await postWebhook();
      const text = await res.text();
      assert(res.ok, `webhook POST failed: ${res.status} ${text.slice(0, 300)}`);
      const parsed = JSON.parse(text);
      assert(parsed.ok === true, `unexpected webhook response: ${text}`);
      assert(parsed.status === "accepted", `expected status accepted, got ${text}`);
    });

    // (e) ------------------------------------------------------------
    await step(
      "(e) create_agent answered, watch sequence, prompt delivered, agent finishes via MCP finish_execution",
      async () => {
        await waitFor(
          () => daemon.createAgentRequests.length >= 1,
          15_000,
          "create_agent_request frame",
        );
        await waitFor(
          () => daemon.promptRequests.length >= 1,
          15_000,
          "send_agent_message_request frame (after the F4 watch sequence)",
        );
        assert(
          daemon.workspaceTitleFrames.length >= 1 &&
            daemon.workspaceTitleFrames[0].workspaceId === WORKSPACE_ID,
          "expected a workspace.title.set.request for the created workspace (F18)",
        );
        assert(
          typeof daemon.completionAuth === "string" && daemon.completionAuth.startsWith("Bearer "),
          "create_agent_request did not carry the hub MCP completion token",
        );
        assert(
          typeof daemon.executionId === "string" && daemon.executionId !== "",
          "create_agent_request did not carry an execution idempotencyKey",
        );
        // Issue #26: github step env carries the Hub credential endpoint and
        // git hardening; POSTing there with the capability returns git
        // credential format text with no-store and never echoes the capability.
        const ghEnv = daemon.createAgentEnv ?? {};
        const credentialUrl = ghEnv.FORGE_RELAY_GITHUB_CREDENTIAL_URL;
        const credentialToken = ghEnv.FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN;
        assert(
          typeof credentialUrl === "string" &&
            credentialUrl.endsWith(
              `/agent-executions/${encodeURIComponent(daemon.executionId)}/github-credential`,
            ),
          `unexpected FORGE_RELAY_GITHUB_CREDENTIAL_URL: ${credentialUrl}`,
        );
        assert(
          ghEnv.GIT_CONFIG_COUNT === "8" &&
            ghEnv.GIT_CONFIG_KEY_6 === "credential.https://github.com.helper" &&
            String(ghEnv.GIT_CONFIG_VALUE_6 ?? "").includes("$FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"),
          "create_agent_request env missing git credential helper config",
        );
        assert(
          typeof credentialToken === "string" && credentialToken.length > 20,
          "create_agent_request env missing credential capability",
        );
        const credRes = await fetch(credentialUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${credentialToken}` },
        });
        const credText = await credRes.text();
        assert(
          credRes.status === 200,
          `credential endpoint failed: ${credRes.status} ${credText.slice(0, 200)}`,
        );
        assert(
          credRes.headers.get("cache-control") === "no-store",
          "credential endpoint must be Cache-Control: no-store",
        );
        assert(
          /^username=x-access-token\npassword=ghs_fake_\d+\n$/u.test(credText),
          `unexpected credential response: ${credText.slice(0, 200)}`,
        );
        assert(!credText.includes(credentialToken), "credential response echoed the capability");
        const sendUpdate = (status) =>
          ws.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "agent_update",
                payload: {
                  kind: "upsert",
                  agent: { id: AGENT_ID, workspaceId: WORKSPACE_ID, status },
                },
              },
            }),
          );
        sendUpdate("running");
        await sleep(300);
        // F5: idle no longer finishes an execution. The fake agent calls
        // the MCP finish_execution tool with the completion token taken
        // from the create_agent_request mcpServers header.
        const mcpRes = await fetch(
          `${base}/agent-executions/${encodeURIComponent(daemon.executionId)}/mcp`,
          {
            method: "POST",
            headers: {
              authorization: daemon.completionAuth,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "finish_execution",
                arguments: { status: "succeeded", summary: "Fixed it in smoke test" },
              },
            }),
          },
        );
        const mcpText = await mcpRes.text();
        assert(
          mcpRes.ok,
          `finish_execution MCP call failed: ${mcpRes.status} ${mcpText.slice(0, 300)}`,
        );
        const mcpBody = JSON.parse(mcpText);
        assert(
          mcpBody.result?.content?.[0]?.text === "Execution finished",
          `unexpected finish_execution result: ${mcpText.slice(0, 300)}`,
        );
      },
    );

    // (f) ------------------------------------------------------------
    await step("(f) eyes reaction + completion comment with forge marker", async () => {
      await waitFor(
        () =>
          fake.requests.some(
            (r) =>
              r.method === "POST" && r.path.includes("/reactions") && r.body?.content === "eyes",
          ),
        15_000,
        "eyes reaction on fake GitHub",
      );
      await waitFor(
        () =>
          fake.requests.some(
            (r) =>
              r.method === "POST" &&
              /\/issues\/1\/comments$/u.test(r.path) &&
              typeof r.body?.body === "string" &&
              r.body.body.includes("Fixed it in smoke test") &&
              r.body.body.includes("🤖 ForgeRelay · ✅ Completed") &&
              r.body.body.includes("<!-- forge:reply -->"),
          ),
        15_000,
        "completion comment with finish summary + visible footer + <!-- forge:reply --> marker",
      );
    });

    // (g) ------------------------------------------------------------
    await step("(g) duplicate delivery creates no second dispatch", async () => {
      const before = daemon.createAgentRequests.length;
      assert(before >= 1, "expected at least one create_agent_request by now");
      const res = await postWebhook();
      const text = await res.text();
      assert(res.ok, `duplicate webhook POST failed: ${res.status} ${text.slice(0, 300)}`);
      const parsed = JSON.parse(text);
      assert(parsed.status === "duplicate", `expected duplicate status, got ${text}`);
      await sleep(3000);
      assert(
        daemon.createAgentRequests.length === before,
        `expected ${before} create_agent_request(s), got ${daemon.createAgentRequests.length}`,
      );
    });

    // (g2) manual stop from the panel -------------------------------------
    await step(
      "(g2) POST /runs/:id/stop cancels the live run, sends cancel_agent and posts the stop comment with -1",
      async () => {
        const deliveryId2 = randomUUID();
        const rawPayload2 = JSON.stringify({
          action: "created",
          issue: {
            number: 2,
            title: "Stop me",
            body: "A second task.",
            html_url: "https://github.com/tester/repo/issues/2",
            user: { login: "tester" },
            author_association: "OWNER",
            labels: [],
          },
          comment: {
            id: 556,
            body: "@forge stop me",
            html_url: "https://github.com/tester/repo/issues/2#issuecomment-556",
            user: { login: "tester" },
            author_association: "OWNER",
          },
          repository: { id: 100, full_name: "tester/repo" },
          installation: { id: 1 },
          sender: { login: "tester", type: "User" },
        });
        const signature2 = `sha256=${createHmac("sha256", webhookSecret).update(rawPayload2, "utf8").digest("hex")}`;
        const res2 = await fetch(`${base}/webhook`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issue_comment",
            "x-github-delivery": deliveryId2,
            "x-hub-signature-256": signature2,
          },
          body: rawPayload2,
        });
        const text2 = await res2.text();
        assert(
          res2.ok && JSON.parse(text2).status === "accepted",
          `second webhook failed: ${res2.status} ${text2.slice(0, 300)}`,
        );
        await waitFor(
          () => daemon.createAgentRequests.length >= 2 && daemon.promptRequests.length >= 2,
          15_000,
          "second run create + prompt frames",
        );
        let runId2 = null;
        await waitFor(
          async () => {
            const runsRes = await panelGetJson(base, "/panel/api/runs", { cookie: sessionCookie });
            if (!runsRes.ok) return false;
            const body = await runsRes.json().catch(() => null);
            const run = Array.isArray(body?.runs)
              ? body.runs.find((r) => r.itemNumber === 2)
              : undefined;
            if (run !== undefined && run.status === "running") {
              runId2 = run.id;
              return true;
            }
            return false;
          },
          15_000,
          "second run to be running",
        );
        const stopRes = await panelPostJson(
          base,
          `/panel/api/runs/${encodeURIComponent(runId2)}/stop`,
          {},
          { cookie: sessionCookie },
        );
        const stopText = await stopRes.text();
        assert(stopRes.status === 200, `stop failed: ${stopRes.status} ${stopText.slice(0, 300)}`);
        assert(JSON.parse(stopText).ok === true, `unexpected stop body: ${stopText.slice(0, 200)}`);
        await waitFor(
          () => daemon.cancelRequests.length >= 1,
          15_000,
          "cancel_agent_request frame",
        );
        assert(
          daemon.cancelRequests[0].agentId === AGENT_ID,
          `cancel frame agentId was ${daemon.cancelRequests[0].agentId}`,
        );
        let detailText = "";
        await waitFor(
          async () => {
            const r = await panelGetJson(base, `/panel/api/runs/${encodeURIComponent(runId2)}`, {
              cookie: sessionCookie,
            });
            if (!r.ok) return false;
            detailText = await r.text();
            const parsed = JSON.parse(detailText);
            return parsed.run?.status === "cancelled" && parsed.run?.error === "stopped_by_user";
          },
          15_000,
          "run detail after stop",
        );
        const detail = JSON.parse(detailText);
        assert(
          detail.run.status === "cancelled" && detail.run.error === "stopped_by_user",
          `unexpected stopped run: ${JSON.stringify(detail.run)}`,
        );
        assert(
          detail.executions.every((e) => e.status === "cancelled" && e.error === "stopped_by_user"),
          `unexpected stopped executions: ${JSON.stringify(detail.executions)}`,
        );
        await waitFor(
          () =>
            fake.requests.some(
              (r) =>
                r.method === "POST" &&
                /\/issues\/2\/comments$/u.test(r.path) &&
                typeof r.body?.body === "string" &&
                r.body.body.includes("Run stopped manually in the panel."),
            ),
          15_000,
          "stop comment on GitHub",
        );
        await waitFor(
          () =>
            fake.requests.some(
              (r) =>
                r.method === "POST" && r.path.includes("/reactions") && r.body?.content === "-1",
            ),
          15_000,
          "-1 terminal reaction for stop",
        );
        const conflictRes = await panelPostJson(
          base,
          `/panel/api/runs/${encodeURIComponent(runId2)}/stop`,
          {},
          { cookie: sessionCookie },
        );
        const conflictText = await conflictRes.text();
        assert(
          conflictRes.status === 409,
          `second stop expected 409, got ${conflictRes.status}: ${conflictText.slice(0, 200)}`,
        );
        const missingRes = await panelPostJson(
          base,
          "/panel/api/runs/no-such-run/stop",
          {},
          { cookie: sessionCookie },
        );
        const missingText = await missingRes.text();
        assert(
          missingRes.status === 404,
          `missing stop expected 404, got ${missingRes.status}: ${missingText.slice(0, 200)}`,
        );
        const unauthStop = await panelPostJson(
          base,
          `/panel/api/runs/${encodeURIComponent(runId2)}/stop`,
          {},
        );
        assert(
          unauthStop.status === 401,
          `unauthenticated stop expected 401, got ${unauthStop.status}`,
        );
      },
    );

    // (h) SPA shell headers ------------------------------------------------
    await step(
      "(h) GET /panel and /panel/devices serve the SPA shell with CSP + X-Frame-Options DENY",
      async () => {
        for (const path of ["/panel", "/panel/devices"]) {
          const res = await fetch(`${base}${path}`, { redirect: "manual" });
          const text = await res.text();
          assert(res.ok, `expected 200 for ${path}, got ${res.status}: ${text.slice(0, 200)}`);
          assert(text.includes('id="root"'), `${path} did not serve the SPA shell`);
          const csp = res.headers.get("content-security-policy") ?? "";
          assert(
            csp.includes("default-src 'none'"),
            `${path} CSP missing default-src 'none': ${csp}`,
          );
          assert(
            res.headers.get("x-frame-options") === "DENY",
            `${path} must send X-Frame-Options: DENY`,
          );
          assert(res.headers.get("cache-control") === "no-store", `${path} shell must be no-store`);
        }
      },
    );

    // (i) hashed asset immutable -------------------------------------------
    await step("(i) GET /panel/assets/*.js returns 200 with immutable cache-control", async () => {
      const shellRes = await fetch(`${base}/panel`, { redirect: "manual" });
      const shell = await shellRes.text();
      const match = /\/panel\/assets\/[^"'\s]+\.js/u.exec(shell);
      assert(match !== null, "SPA shell references no /panel/assets/*.js bundle");
      const res = await fetch(`${base}${match[0]}`, { redirect: "manual" });
      const text = await res.text();
      assert(
        res.status === 200,
        `expected 200 for ${match[0]}, got ${res.status}: ${text.slice(0, 200)}`,
      );
      assert(text.length > 0, "asset body was empty");
      const cacheControl = res.headers.get("cache-control") ?? "";
      assert(
        cacheControl.includes("immutable"),
        `asset cache-control must be immutable, got: ${cacheControl}`,
      );
      assert(
        cacheControl.includes("max-age=31536000"),
        `asset cache-control must set max-age=31536000, got: ${cacheControl}`,
      );
      assert(
        (res.headers.get("content-type") ?? "").includes("javascript"),
        `asset content-type must be JavaScript, got: ${res.headers.get("content-type")}`,
      );
    });

    // (j) traversal + missing assets ----------------------------------------
    await step(
      "(j) /panel/assets/../wrangler.jsonc and missing.js are 404 and not the shell",
      async () => {
        // Raw HTTP request: fetch() would URL-normalize the dot segment away
        // client-side before the request ever reaches the Worker. (workerd
        // also collapses it server-side — the wrangler log shows the request
        // arriving as GET /panel/wrangler.jsonc — so the panel's file-like
        // path guard answers 404 instead of the shell; observed in P3 runs.)
        const rawGet = (path) =>
          new Promise((resolve, reject) => {
            const req = http.request(
              { host: "127.0.0.1", port: wranglerPort, path, method: "GET" },
              (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () =>
                  resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
                );
              },
            );
            req.on("error", reject);
            req.end();
          });
        const traversal = await rawGet("/panel/assets/../wrangler.jsonc");
        assert(
          traversal.status === 404,
          `expected 404 for traversal path, got ${traversal.status}: ${traversal.body.slice(0, 200)}`,
        );
        assert(
          !traversal.body.includes('id="root"'),
          "traversal response must not be the SPA shell",
        );
        assert(
          !traversal.body.includes("custom_domain"),
          "traversal leaked wrangler.jsonc contents",
        );

        const missing = await fetch(`${base}/panel/assets/missing.js`, { redirect: "manual" });
        const missingBody = await missing.text();
        assert(missing.status === 404, `expected 404 for missing asset, got ${missing.status}`);
        assert(
          !missingBody.includes('id="root"'),
          "missing-asset response must not be the SPA shell",
        );
      },
    );

    // (k) form-encoded mutation rejected -------------------------------------
    // With the session cookie attached (so the CSRF gate, not the auth
    // gate, is what answers): a form-encoded mutation is 403 csrf_failed.
    await step(
      "(k) mutation with application/x-www-form-urlencoded is 403 (no key minted)",
      async () => {
        const res = await fetch(`${base}/panel/api/devices/pairing-keys`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-forge-csrf": "1",
            Origin: base,
            cookie: sessionCookie,
          },
          body: "execute=true",
        });
        const text = await res.text();
        assert(
          res.status === 403,
          `expected 403 for form-encoded mutation, got ${res.status}: ${text.slice(0, 300)}`,
        );
        const body = JSON.parse(text);
        assert(
          body.error?.code === "csrf_failed",
          `expected csrf_failed, got: ${text.slice(0, 300)}`,
        );
      },
    );

    // (l) webhook + health unchanged -----------------------------------------
    await step("(l) /health and /webhook behave as before", async () => {
      const health = await fetch(`${base}/health`);
      const healthText = await health.text();
      assert(
        health.status === 200,
        `expected 200 from /health, got ${health.status}: ${healthText.slice(0, 200)}`,
      );
      const healthBody = JSON.parse(healthText);
      assert(healthBody.ok === true, `expected /health ok:true, got ${healthText.slice(0, 200)}`);

      const unsigned = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const unsignedText = await unsigned.text();
      assert(
        unsigned.status === 401,
        `expected 401 for unsigned webhook, got ${unsigned.status}: ${unsignedText.slice(0, 200)}`,
      );
      assert(
        JSON.parse(unsignedText).ok === false,
        `expected ok:false for unsigned webhook: ${unsignedText.slice(0, 200)}`,
      );

      const getHook = await fetch(`${base}/webhook`, { redirect: "manual" });
      assert(getHook.status === 405, `expected 405 for GET /webhook, got ${getHook.status}`);
      await getHook.text();
    });

    // Own-auth API-key / debug / logout gates. Execution order is
    // (p) -> (q) -> (s) -> (r): (p)/(q)/(s) mint keys with the session,
    // so logout (r), which revokes that session, runs last.
    const EXCLUDED_TABLES = [
      "accounts",
      "recovery_codes",
      "sessions",
      "mfa_challenges",
      "api_keys",
      "rate_limits",
      "pending_setup",
      "pending_totp",
      "agent_sessions",
      "enrollment_tokens",
      "pairing_keys",
      "token_leases",
      "installation_token_cache",
    ];
    const EXCLUDED_COLUMNS_BY_TABLE = {
      daemons: ["credential_verifier", "idempotency_key", "machine_id"],
      executions: ["completion_token_hash"],
      receipts: ["signature_hash"],
      trigger_runs: ["review_key"],
      pending_rpcs: ["payload"],
    };
    let debugApiKey = null;

    // (p) debug:read API key scope -------------------------------------
    await step(
      "(p) debug:read API key: 200 on GET /panel/api/debug/tables, 401 on overview + mutation",
      async () => {
        assert(
          sessionCookie !== null && nextTotpCode !== null,
          "session/TOTP sequencer missing (setup step failed)",
        );
        const createRes = await panelPostJson(
          base,
          "/panel/api/account/api-keys",
          { name: "e2e-debug-pull", code: await nextTotpCode(), expiresInSeconds: 604800 },
          { cookie: sessionCookie },
        );
        const createText = await createRes.text();
        assert(
          createRes.ok,
          `create API key failed: ${createRes.status} ${createText.slice(0, 300)}`,
        );
        const created = JSON.parse(createText);
        assert(
          typeof created.apiKey === "string" && created.apiKey.startsWith("frk_"),
          `no frk_ key in create response: ${createText.slice(0, 300)}`,
        );
        assert(
          created.scopes?.includes("debug:read"),
          `expected debug:read scope: ${createText.slice(0, 300)}`,
        );
        debugApiKey = created.apiKey;
        const authHeaders = { authorization: `Bearer ${debugApiKey}` };

        const tablesRes = await panelGetJson(base, "/panel/api/debug/tables", {
          headers: authHeaders,
        });
        const tablesText = await tablesRes.text();
        assert(
          tablesRes.status === 200,
          `debug/tables with API key: expected 200, got ${tablesRes.status}: ${tablesText.slice(0, 300)}`,
        );
        const tables = JSON.parse(tablesText);
        assert(
          Array.isArray(tables.tables) && tables.tables.some((t) => t.name === "daemons"),
          `debug/tables shape unexpected: ${tablesText.slice(0, 300)}`,
        );
        assert(!tablesText.includes(debugApiKey), "debug/tables echoed the API key");

        const overviewRes = await panelGetJson(base, "/panel/api/overview", {
          headers: authHeaders,
        });
        const overviewText = await overviewRes.text();
        assert(
          overviewRes.status === 401,
          `API key on /panel/api/overview: expected 401, got ${overviewRes.status}: ${overviewText.slice(0, 300)}`,
        );
        assert(
          JSON.parse(overviewText).error?.code === "unauthorized",
          `expected unauthorized: ${overviewText.slice(0, 300)}`,
        );

        const mutationRes = await panelPostJson(
          base,
          "/panel/api/devices/pairing-keys",
          { execute: true },
          { headers: authHeaders },
        );
        const mutationText = await mutationRes.text();
        assert(
          mutationRes.status === 401 || mutationRes.status === 403,
          `API key on a POST mutation: expected 401/403, got ${mutationRes.status}: ${mutationText.slice(0, 300)}`,
        );
      },
    );

    // (q) debug snapshot exclusion --------------------------------------
    await step("(q) debug snapshot contains no excluded columns or credential values", async () => {
      assert(debugApiKey !== null, "debug API key missing (step (p) failed)");
      const headers = { authorization: `Bearer ${debugApiKey}` };
      const verifierCanary = createHash("sha256")
        .update(daemonCredential, "utf8")
        .digest("base64url");
      for (const table of ["daemons", "executions", "pending_rpcs"]) {
        const res = await panelGetJson(base, `/panel/api/debug/snapshot?table=${table}&limit=100`, {
          headers,
        });
        const text = await res.text();
        assert(
          res.status === 200,
          `snapshot ${table}: expected 200, got ${res.status}: ${text.slice(0, 300)}`,
        );
        const body = JSON.parse(text);
        for (const excluded of EXCLUDED_COLUMNS_BY_TABLE[table] ?? []) {
          assert(
            !body.columns.includes(excluded),
            `snapshot ${table} exported excluded column ${excluded}`,
          );
          assert(
            !text.includes(excluded),
            `snapshot ${table} text contains excluded column name ${excluded}`,
          );
        }
        assert(
          !text.includes(verifierCanary),
          `snapshot ${table} leaked the daemon credential verifier`,
        );
        assert(!text.includes(daemonCredential), `snapshot ${table} leaked the daemon credential`);
        for (const row of body.rows) {
          for (const key of Object.keys(row)) {
            assert(
              body.columns.includes(key),
              `snapshot ${table} row carries non-allowlisted key ${key}`,
            );
          }
        }
        if (table === "executions") {
          assert(body.rows.length >= 1, "expected at least one exported execution row");
          for (const row of body.rows) {
            if (typeof row.launch_intent === "string") {
              const intent = JSON.parse(row.launch_intent);
              assert(
                intent.env === undefined,
                "executions.launch_intent.env must be stripped from the export",
              );
            }
          }
        }
      }
    });

    // (s) data:pull end-to-end (script in scripts/data-pull.mjs) -------
    await step(
      "(s) pnpm data:pull with a fresh debug key writes snapshot.json + hub.sqlite free of excluded tables/columns",
      async () => {
        assert(
          sessionCookie !== null && nextTotpCode !== null,
          "session/TOTP sequencer missing (setup step failed)",
        );
        const createRes = await panelPostJson(
          base,
          "/panel/api/account/api-keys",
          { name: "e2e-data-pull", code: await nextTotpCode(), expiresInSeconds: 604800 },
          { cookie: sessionCookie },
        );
        const createText = await createRes.text();
        assert(
          createRes.ok,
          `create pull API key failed: ${createRes.status} ${createText.slice(0, 300)}`,
        );
        const pullApiKey = JSON.parse(createText).apiKey;
        assert(
          typeof pullApiKey === "string" && pullApiKey.startsWith("frk_"),
          "no frk_ pull key returned",
        );

        // Isolated output root via the script's FORGE_DEBUG_DATA_DIR
        // override (default is <repo>/.debug-data); the developer's real
        // pulls are never touched by e2e.
        const pullRoot = mkdtempSync(join(tmpdir(), "forge-data-pull-"));
        try {
          const run = await runCommand("pnpm", ["data:pull"], {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              FORGE_HUB_URL: base,
              FORGE_DEBUG_API_KEY: pullApiKey,
              FORGE_DEBUG_DATA_DIR: pullRoot,
            },
          });
          const combined = `${run.stdout}\n${run.stderr}`;
          assert(
            run.code === 0,
            `pnpm data:pull failed (exit ${run.code}): ${combined.slice(-1500)}`,
          );
          assert(!combined.includes(pullApiKey), "data:pull printed the API key");

          const pullDirs = readdirSync(pullRoot).sort();
          assert(
            pullDirs.length >= 1,
            `data:pull wrote no pull dir under ${pullRoot}: ${combined.slice(-500)}`,
          );
          const pullDir = join(pullRoot, pullDirs[pullDirs.length - 1]);
          assert((statSync(pullDir).mode & 0o777) === 0o700, "pull dir mode must be 0700");
          const snapshotPath = join(pullDir, "snapshot.json");
          const sqlitePath = join(pullDir, "hub.sqlite");
          assert(existsSync(snapshotPath), "snapshot.json missing from pull dir");
          assert(existsSync(sqlitePath), "hub.sqlite missing from pull dir");
          assert(
            (statSync(snapshotPath).mode & 0o777) === 0o600,
            "snapshot.json mode must be 0600",
          );
          assert((statSync(sqlitePath).mode & 0o777) === 0o600, "hub.sqlite mode must be 0600");

          const snapshotText = readFileSync(snapshotPath, "utf8");
          assert(!snapshotText.includes(pullApiKey), "snapshot.json contains the pull API key");
          const snapshot = JSON.parse(snapshotText);
          const snapshotTables = Array.isArray(snapshot.tables)
            ? snapshot.tables
            : snapshot.tables?.tables;
          assert(Array.isArray(snapshotTables), "snapshot.json has no tables list");
          const snapshotNames = snapshotTables.map((t) => t.name);
          for (const excluded of EXCLUDED_TABLES) {
            assert(
              !snapshotNames.includes(excluded),
              `snapshot.json contains excluded table ${excluded}`,
            );
          }
          let snapshotRows = 0;
          for (const table of snapshotTables) {
            for (const excluded of EXCLUDED_COLUMNS_BY_TABLE[table.name] ?? []) {
              assert(
                !table.columns.includes(excluded),
                `snapshot ${table.name} exported excluded column ${excluded}`,
              );
              // Whole-text check for the credential-shaped names (they must
              // appear nowhere). `payload` is only excluded for pending_rpcs:
              // receipts.payload is a legitimately exported column and payload
              // JSON values contain the word, so it is checked per-table above.
              if (excluded !== "payload") {
                assert(
                  !snapshotText.includes(excluded),
                  `snapshot.json text contains excluded column ${excluded}`,
                );
              }
            }
            snapshotRows += Array.isArray(table.rows) ? table.rows.length : 0;
          }
          assert(snapshotRows > 0, "snapshot.json contains no rows");

          let db;
          try {
            db = new DatabaseSync(sqlitePath, { readOnly: true });
          } catch {
            db = new DatabaseSync(sqlitePath);
          }
          try {
            const tableRows = db
              .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
              )
              .all();
            const names = tableRows.map((row) => row.name);
            for (const excluded of EXCLUDED_TABLES) {
              assert(!names.includes(excluded), `hub.sqlite contains excluded table ${excluded}`);
            }
            let totalRows = 0;
            const counts = {};
            for (const name of names) {
              const cols = db
                .prepare(`PRAGMA table_info("${name}")`)
                .all()
                .map((row) => row.name);
              for (const excluded of EXCLUDED_COLUMNS_BY_TABLE[name] ?? []) {
                assert(
                  !cols.includes(excluded),
                  `hub.sqlite ${name} contains excluded column ${excluded}`,
                );
              }
              const countRow = db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get();
              counts[name] = Number(countRow.n);
              totalRows += counts[name];
            }
            assert(totalRows > 0, "hub.sqlite contains no rows");
            assert((counts.daemons ?? 0) >= 1, "hub.sqlite daemons table has no rows");
            assert((counts.executions ?? 0) >= 1, "hub.sqlite executions table has no rows");
            assert((counts.projects ?? 0) >= 1, "hub.sqlite projects table has no rows");
            const daemonRows = db.prepare("SELECT * FROM daemons").all();
            const daemonDump = JSON.stringify(daemonRows);
            const verifierCanary = createHash("sha256")
              .update(daemonCredential, "utf8")
              .digest("base64url");
            assert(
              !daemonDump.includes(verifierCanary),
              "hub.sqlite leaked the daemon credential verifier",
            );
            assert(
              !daemonDump.includes(daemonCredential),
              "hub.sqlite leaked the daemon credential",
            );
          } finally {
            db.close();
          }
        } finally {
          rmSync(pullRoot, { recursive: true, force: true });
        }
      },
    );

    // (t) device authorization + agent API gates -------------------------
    await step(
      "(t) device code issuance, authorization_pending poll, /api/v1/whoami 401 without Bearer",
      async () => {
        const codeRes = await fetch(`${base}/api/device/code`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "e2e-agent", scopes: ["config:read"] }),
        });
        const codeText = await codeRes.text();
        assert(
          codeRes.status === 200,
          `device code request failed: ${codeRes.status} ${codeText.slice(0, 300)}`,
        );
        const code = JSON.parse(codeText);
        assert(
          typeof code.device_code === "string" && code.device_code.startsWith("frd_"),
          `no frd_ device_code: ${codeText.slice(0, 300)}`,
        );
        assert(
          /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/u.test(code.user_code ?? ""),
          `unexpected user_code shape: ${codeText.slice(0, 300)}`,
        );
        assert(
          code.verification_uri === `${base}/panel/device`,
          `unexpected verification_uri: ${codeText.slice(0, 300)}`,
        );
        assert(
          code.verification_uri_complete === undefined,
          "device code response must not carry verification_uri_complete",
        );
        assert(
          code.expires_in === 600 && code.interval === 5,
          `unexpected expires_in/interval: ${codeText.slice(0, 300)}`,
        );
        assert(
          (codeRes.headers.get("cache-control") ?? "").includes("no-store"),
          "device code response must be no-store",
        );

        const pollRes = await fetch(`${base}/api/device/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device_code: code.device_code }),
        });
        const pollText = await pollRes.text();
        assert(
          pollRes.status === 400,
          `token poll before approval: expected 400, got ${pollRes.status}: ${pollText.slice(0, 300)}`,
        );
        assert(
          JSON.parse(pollText).error === "authorization_pending",
          `expected authorization_pending: ${pollText.slice(0, 300)}`,
        );

        const anonWhoami = await fetch(`${base}/api/v1/whoami`);
        const anonText = await anonWhoami.text();
        assert(
          anonWhoami.status === 401,
          `/api/v1/whoami without token: expected 401, got ${anonWhoami.status}: ${anonText.slice(0, 300)}`,
        );
        assert(
          (anonWhoami.headers.get("www-authenticate") ?? "").includes("Bearer"),
          "whoami 401 must carry www-authenticate: Bearer",
        );

        const cookieWhoami = await fetch(`${base}/api/v1/whoami`, {
          headers: { cookie: sessionCookie },
        });
        const cookieText = await cookieWhoami.text();
        assert(
          cookieWhoami.status === 401,
          `/api/v1/whoami with session cookie only: expected 401 (cookies ignored), got ${cookieWhoami.status}: ${cookieText.slice(0, 300)}`,
        );
      },
    );

    // (r) logout ----------------------------------------------------------
    await step("(r) logout revokes the session cookie", async () => {
      const res = await panelPostJson(
        base,
        "/panel/api/auth/logout",
        {},
        { cookie: sessionCookie },
      );
      const text = await res.text();
      assert(res.ok, `logout failed: ${res.status} ${text.slice(0, 300)}`);
      const after = await panelGetJson(base, "/panel/api/overview", { cookie: sessionCookie });
      const afterText = await after.text();
      assert(
        after.status === 401,
        `session cookie after logout: expected 401, got ${after.status}: ${afterText.slice(0, 300)}`,
      );
      assert(
        JSON.parse(afterText).error?.code === "unauthorized",
        `expected unauthorized after logout: ${afterText.slice(0, 300)}`,
      );
    });
  } catch (error) {
    console.error(`smoke harness error: ${error instanceof Error ? error.message : String(error)}`);
    results.push({ label: "harness", ok: false, detail: String(error) });
  } finally {
    const failed = results.some((r) => !r.ok);
    if (failed) dumpLogs();
    try {
      ws?.close();
    } catch {
      // ignore
    }
    await stopWrangler(wrangler);
    fake.server.close();
    // Restore the developer's .dev.vars (or remove ours).
    try {
      if (hadDevVars) writeFileSync(DEV_VARS, previousDevVars);
      else rmSync(DEV_VARS, { force: true });
    } catch {
      // ignore
    }
    try {
      rmSync(persistDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  const failedCount = results.filter((r) => !r.ok).length;
  console.log(
    failedCount === 0
      ? `\nE2E PASS (${results.length}/${results.length} steps)`
      : `\nE2E FAIL (${results.length - failedCount}/${results.length} steps passed)`,
  );
  if (failedCount > 0) process.exitCode = 1;
}

await main();
