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
//   (g) re-POST the same delivery and assert no second create_agent_request.
//
// Frame shapes follow upstream `.reference/hub/src/hub/protocol.ts` and
// `.reference/hub/src/daemons/agents/index.ts` (session envelope;
// status/agent_created; send_agent_message_response; agent_update upsert).
//
// Run with: pnpm e2e

import { spawn } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEV_VARS = join(REPO_ROOT, ".dev.vars");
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// fake GitHub API
// ---------------------------------------------------------------------------

function startFakeGitHub() {
  const requests = [];
  let tokenSeq = 0;
  let commentSeq = 9000;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      if (raw !== "") {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;
      requests.push({ method: req.method, path, body });

      const json = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };

      // Installation access tokens (unscoped + scoped mints).
      if (req.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/u.test(path)) {
        tokenSeq += 1;
        return json(201, {
          token: `ghs_fake_${tokenSeq}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      // Token revocation (lease cleanup).
      if (req.method === "DELETE" && path === "/installation/token") {
        res.writeHead(204);
        return res.end();
      }
      // Reactions (issue + comment).
      if (req.method === "POST" && /\/reactions$/u.test(path)) {
        return json(200, { id: 1, content: body?.content ?? null });
      }
      // Comments.
      if (req.method === "POST" && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/u.test(path)) {
        commentSeq += 1;
        return json(201, {
          id: commentSeq,
          html_url: `https://github.com/tester/repo/issues/1#issuecomment-${commentSeq}`,
          url: `https://api.github.com/repos/tester/repo/issues/comments/${commentSeq}`,
        });
      }
      // PR files (AI routing only; answered for completeness).
      if (req.method === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/files$/u.test(path)) {
        return json(200, []);
      }
      // Delivery reconciliation.
      if (req.method === "GET" && path === "/app/hook/deliveries") {
        return json(200, []);
      }
      if (req.method === "POST" && /^\/app\/hook\/deliveries\/\d+\/attempts$/u.test(path)) {
        return json(200, {});
      }
      // Panel GitHub page sync helpers.
      if (req.method === "GET" && path === "/app/installations") {
        return json(200, [{ id: 1, account: { login: "tester" }, suspended: false }]);
      }
      if (req.method === "GET" && path === "/installation/repositories") {
        return json(200, {
          total_count: 1,
          repositories: [{ id: 100, full_name: "tester/repo" }],
        });
      }
      return json(404, { message: "fake GitHub: not found" });
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

// ---------------------------------------------------------------------------
// wrangler dev lifecycle
// ---------------------------------------------------------------------------

function minimalEnv() {
  const allow = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "TERM", "SHELL"];
  const env = {};
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.WRANGLER_SEND_METRICS = "false";
  env.CI = "1";
  return env;
}

function startWrangler(port, persistDir, logs) {
  const child = spawn(
    "pnpm",
    [
      "exec",
      "wrangler",
      "dev",
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--local",
      "--persist-to",
      persistDir,
    ],
    { cwd: REPO_ROOT, env: minimalEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  const onData = (chunk) => {
    logs.push(chunk.toString());
    if (logs.length > 200) logs.splice(0, logs.length - 200);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  return child;
}

async function stopWrangler(child) {
  if (child === null || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((resolve) => child.once("exit", () => resolve(true))),
    sleep(5000).then(() => false),
  ]);
  if (!exited) {
    child.kill("SIGKILL");
    await sleep(500);
  }
}

async function waitForHealth(base, child, logs) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `wrangler dev exited early with code ${child.exitCode}:\n${logs.join("").slice(-3000)}`,
      );
    }
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(500);
  }
  throw new Error(`wrangler dev did not become healthy:\n${logs.join("").slice(-3000)}`);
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
    await step("(a0) GET / redirects 302 to /panel; GET /panel serves home", async () => {
      const root = await fetch(`${base}/`, { redirect: "manual" });
      assert(root.status === 302, `expected 302 from /, got ${root.status}`);
      const location = root.headers.get("location") ?? "";
      assert(location === "/panel", `expected Location: /panel, got ${location}`);
      const home = await fetch(`${base}/panel`, { redirect: "manual" });
      const homeText = await home.text();
      assert(home.ok, `expected GET /panel ok, got ${home.status}: ${homeText.slice(0, 300)}`);
      assert(homeText.includes("首页"), "panel home page did not render");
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

    await step("(a) save project config via panel POST", async () => {
      const form = new FormData();
      form.set("yaml", yaml);
      form.set("base_version", "");
      form.set("action", "save");
      form.set("note", "e2e smoke");
      const res = await fetch(`${base}/panel/config/new`, {
        method: "POST",
        body: form,
        headers: { Origin: base },
        redirect: "manual",
      });
      const text = await res.text();
      assert(
        res.status === 303,
        `expected 303 redirect after save, got ${res.status}: ${text.slice(0, 400)}`,
      );
      const location = res.headers.get("location") ?? "";
      assert(location.includes("/panel/config/"), `unexpected redirect location: ${location}`);
    });

    // (b) ------------------------------------------------------------
    let daemonId;
    let daemonCredential;
    let enrolledPermissions;
    let enrolledSlug;

    await step("(b) enrollment token via panel + daemon enroll", async () => {
      const form = new FormData();
      // Panel-approved permissions (F10): the checked hub_execute checkbox
      // approves hub.execute for this pairing code; enrollment grants the
      // intersection with the daemon's requested permissions.
      form.set("hub_execute", "hub.execute");
      const res = await fetch(`${base}/panel/devices/enroll`, {
        method: "POST",
        body: form,
        headers: { Origin: base },
        redirect: "manual",
      });
      const text = await res.text();
      assert(res.ok, `enroll-token POST failed: ${res.status} ${text.slice(0, 300)}`);
      // Fix 1: the panel shows the exact real-CLI command with a pairing
      // key as --api-key (there is no --enroll option in the real CLI).
      const match = /--api-key\s+([A-Za-z0-9_-]{10,})/u.exec(text);
      assert(match !== null, "panel response did not contain a pairing key (--api-key)");
      assert(
        text.includes("--permission hub.execute"),
        "panel command must include --permission hub.execute when the execute checkbox was checked",
      );
      const pairingKey = match[1];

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
        const res = await fetch(`${base}/panel/devices`, { redirect: "manual" });
        const text = await res.text();
        return text.includes("box");
      }, 10_000, "daemon to appear on panel devices page");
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
