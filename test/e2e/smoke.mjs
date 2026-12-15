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
// Panel interactions go through the JSON API (/panel/api/*, JSON +
// x-forge-csrf + Origin) exactly like the SolidJS SPA — the old
// server-rendered HTML panel and its form posts are gone (P3).
//
// Frame shapes follow upstream `.reference/hub/src/hub/protocol.ts` and
// `.reference/hub/src/daemons/agents/index.ts` (session envelope;
// status/agent_created; send_agent_message_response; agent_update upsert).
//
// Run with: pnpm e2e

import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEV_VARS,
  assert,
  freePort,
  panelGetJson,
  panelPostJson,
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


// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const wranglerPort = await freePort();
  const base = `http://127.0.0.1:${wranglerPort}`;

  const webhookSecret = randomBytes(32).toString("hex");
  const pepper = randomBytes(32).toString("hex");
  const completionSecret = randomBytes(32).toString("hex");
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
          `DEV_ALLOW_UNAUTHENTICATED=1`,
          `PUBLIC_URL=${base}`,
          ``,
        ].join("\n"),
      );
      wrangler = startWrangler(wranglerPort, persistDir, logs);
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
      const res = await panelPostJson(base, "/panel/api/configs/save", {
        yaml,
        baseVersion: null,
        note: "e2e smoke",
      });
      const text = await res.text();
      assert(res.ok, `expected 200 after config save, got ${res.status}: ${text.slice(0, 400)}`);
      const saved = JSON.parse(text);
      assert(saved.ok === true, `unexpected save response: ${text.slice(0, 300)}`);
      assert(typeof saved.projectId === "string" && saved.projectId !== "", `no projectId in save response: ${text.slice(0, 300)}`);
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
      const res = await panelPostJson(base, "/panel/api/devices/pairing-keys", { execute: true });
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
      assert(
        enrollRes.ok,
        `enroll failed: ${enrollRes.status} ${enrollBody.slice(0, 300)}`,
      );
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
            daemon.completionAuth =
              message.config?.mcpServers?.hub?.headers?.Authorization ?? null;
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
      await waitFor(async () => {
        const res = await panelGetJson(base, "/panel/api/devices");
        if (!res.ok) return false;
        const body = await res.json().catch(() => null);
        return (
          Array.isArray(body?.devices) &&
          body.devices.some((d) => d.slug === "box" && d.connected === true)
        );
      }, 10_000, "daemon to appear connected on GET /panel/api/devices");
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
    await step("(e) create_agent answered, watch sequence, prompt delivered, agent finishes via MCP finish_execution", async () => {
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
      assert(mcpRes.ok, `finish_execution MCP call failed: ${mcpRes.status} ${mcpText.slice(0, 300)}`);
      const mcpBody = JSON.parse(mcpText);
      assert(
        mcpBody.result?.content?.[0]?.text === "Execution finished",
        `unexpected finish_execution result: ${mcpText.slice(0, 300)}`,
      );
    });

    // (f) ------------------------------------------------------------
    await step("(f) eyes reaction + completion comment with forge marker", async () => {
      await waitFor(
        () =>
          fake.requests.some(
            (r) =>
              r.method === "POST" &&
              r.path.includes("/reactions") &&
              r.body?.content === "eyes",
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
              r.body.body.includes("<!-- forge:reply -->"),
          ),
        15_000,
        "completion comment with finish summary + <!-- forge:reply --> marker",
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

    // (h) SPA shell headers ------------------------------------------------
    await step("(h) GET /panel and /panel/devices serve the SPA shell with CSP + X-Frame-Options DENY", async () => {
      for (const path of ["/panel", "/panel/devices"]) {
        const res = await fetch(`${base}${path}`, { redirect: "manual" });
        const text = await res.text();
        assert(res.ok, `expected 200 for ${path}, got ${res.status}: ${text.slice(0, 200)}`);
        assert(text.includes('id="root"'), `${path} did not serve the SPA shell`);
        const csp = res.headers.get("content-security-policy") ?? "";
        assert(csp.includes("default-src 'none'"), `${path} CSP missing default-src 'none': ${csp}`);
        assert(res.headers.get("x-frame-options") === "DENY", `${path} must send X-Frame-Options: DENY`);
        assert(res.headers.get("cache-control") === "no-store", `${path} shell must be no-store`);
      }
    });

    // (i) hashed asset immutable -------------------------------------------
    await step("(i) GET /panel/assets/*.js returns 200 with immutable cache-control", async () => {
      const shellRes = await fetch(`${base}/panel`, { redirect: "manual" });
      const shell = await shellRes.text();
      const match = /\/panel\/assets\/[^"'\s]+\.js/u.exec(shell);
      assert(match !== null, "SPA shell references no /panel/assets/*.js bundle");
      const res = await fetch(`${base}${match[0]}`, { redirect: "manual" });
      const text = await res.text();
      assert(res.status === 200, `expected 200 for ${match[0]}, got ${res.status}: ${text.slice(0, 200)}`);
      assert(text.length > 0, "asset body was empty");
      const cacheControl = res.headers.get("cache-control") ?? "";
      assert(cacheControl.includes("immutable"), `asset cache-control must be immutable, got: ${cacheControl}`);
      assert(cacheControl.includes("max-age=31536000"), `asset cache-control must set max-age=31536000, got: ${cacheControl}`);
      assert(
        (res.headers.get("content-type") ?? "").includes("javascript"),
        `asset content-type must be JavaScript, got: ${res.headers.get("content-type")}`,
      );
    });

    // (j) traversal + missing assets ----------------------------------------
    await step("(j) /panel/assets/../wrangler.jsonc and missing.js are 404 and not the shell", async () => {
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
      assert(!traversal.body.includes('id="root"'), "traversal response must not be the SPA shell");
      assert(!traversal.body.includes("custom_domain"), "traversal leaked wrangler.jsonc contents");

      const missing = await fetch(`${base}/panel/assets/missing.js`, { redirect: "manual" });
      const missingBody = await missing.text();
      assert(missing.status === 404, `expected 404 for missing asset, got ${missing.status}`);
      assert(!missingBody.includes('id="root"'), "missing-asset response must not be the SPA shell");
    });

    // (k) form-encoded mutation rejected -------------------------------------
    await step("(k) mutation with application/x-www-form-urlencoded is 403 (no key minted)", async () => {
      const res = await fetch(`${base}/panel/api/devices/pairing-keys`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-forge-csrf": "1",
          Origin: base,
        },
        body: "execute=true",
      });
      const text = await res.text();
      assert(res.status === 403, `expected 403 for form-encoded mutation, got ${res.status}: ${text.slice(0, 300)}`);
      const body = JSON.parse(text);
      assert(body.error?.code === "csrf_failed", `expected csrf_failed, got: ${text.slice(0, 300)}`);
    });

    // (l) webhook + health unchanged -----------------------------------------
    await step("(l) /health and /webhook behave as before", async () => {
      const health = await fetch(`${base}/health`);
      const healthText = await health.text();
      assert(health.status === 200, `expected 200 from /health, got ${health.status}: ${healthText.slice(0, 200)}`);
      const healthBody = JSON.parse(healthText);
      assert(healthBody.ok === true, `expected /health ok:true, got ${healthText.slice(0, 200)}`);

      const unsigned = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const unsignedText = await unsigned.text();
      assert(unsigned.status === 401, `expected 401 for unsigned webhook, got ${unsigned.status}: ${unsignedText.slice(0, 200)}`);
      assert(JSON.parse(unsignedText).ok === false, `expected ok:false for unsigned webhook: ${unsignedText.slice(0, 200)}`);

      const getHook = await fetch(`${base}/webhook`, { redirect: "manual" });
      assert(getHook.status === 405, `expected 405 for GET /webhook, got ${getHook.status}`);
      await getHook.text();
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
