// Shared helpers for the e2e scripts (smoke.mjs, real-daemon.mjs):
// fake GitHub API server, wrangler-dev lifecycle, and small utilities.
// Extracted verbatim from smoke.mjs (T6b) so both scripts drive the real
// Worker exactly the same way.

import { spawn } from "node:child_process";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEV_VARS = join(REPO_ROOT, ".dev.vars");

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export async function waitFor(predicate, timeoutMs, label) {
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

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function freePort() {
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

export function startFakeGitHub() {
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

export function minimalEnv() {
  const allow = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "TERM", "SHELL"];
  const env = {};
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.WRANGLER_SEND_METRICS = "false";
  env.CI = "1";
  return env;
}

// Root cause of the e2e CSRF 403 (P3, verified 2026-12-15): since
// wrangler.jsonc gained
//   routes: [{ pattern: "paseo-forge-relay.nvimer.org", custom_domain: true }]
// `wrangler dev --local` infers the Worker-visible origin from the first
// configured route (--infer-origin-from-routes defaults to true in local
// mode): request.url AND the Origin header arrive at the Worker rewritten
// to http://paseo-forge-relay.nvimer.org, while the e2e .dev.vars sets
// PUBLIC_URL=http://127.0.0.1:<port>. checkCsrf then (correctly) rejects
// every panel mutation with 403.
// Evidence before the fix (GET /panel/api/system checklist):
//   PUBLIC_URL 来源 http://127.0.0.1:8799，当前请求 http://paseo-forge-relay.nvimer.org
//   POST /panel/api/devices/pairing-keys 403 {"code":"csrf_failed",...}
// Fix: --infer-origin-from-routes=false preserves the real local origin
// (verified: checklist ok=true, pairing-keys POST 200). This does NOT
// weaken checkCsrf and does NOT touch the production route — it only
// tells the local dev server to stop impersonating the custom domain.
export function startWrangler(port, persistDir, logs) {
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
      "--infer-origin-from-routes=false",
      "--persist-to",
      persistDir,
    ],
    { cwd: REPO_ROOT, env: minimalEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  const onData = (chunk) => {
    logs.push(chunk.toString());
    if (logs.length > 500) logs.splice(0, logs.length - 500);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  return child;
}

// Panel JSON API helpers (post-SPA e2e): mutations are JSON with the
// `x-forge-csrf: 1` header and a same-origin Origin — exactly what the
// SPA sends (docs/panel-spa-plan.md §2 mutation gate). Origin must equal
// the PUBLIC_URL origin in .dev.vars (http://127.0.0.1:<port>), which is
// why startWrangler passes --infer-origin-from-routes=false (see above).
export function panelPostJson(base, path, body) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forge-csrf": "1",
      Origin: base,
      accept: "application/json",
    },
    body: JSON.stringify(body ?? {}),
  });
}

export function panelGetJson(base, path) {
  return fetch(`${base}${path}`, {
    headers: { accept: "application/json" },
    redirect: "manual",
  });
}

export async function stopWrangler(child) {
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

export async function waitForHealth(base, child, logs) {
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
