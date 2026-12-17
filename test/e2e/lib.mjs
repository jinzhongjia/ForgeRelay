// Shared helpers for the e2e scripts (smoke.mjs, real-daemon.mjs):
// fake GitHub API server, wrangler-dev lifecycle, and small utilities.
// Extracted verbatim from smoke.mjs (T6b) so both scripts drive the real
// Worker exactly the same way.

import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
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

      // App bot identity (issue #26): GET /app -> slug with the App JWT;
      // GET /users/<slug>[bot] -> id with an installation token. Like real
      // GitHub, a JWT is rejected on /users (401).
      const authHeader = req.headers.authorization ?? "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
      const isJwt = bearer.split(".").length === 3;
      if (req.method === "GET" && path === "/app") {
        if (!isJwt) return json(401, { message: "Bad credentials" });
        return json(200, { id: 1, slug: "forge-relay-e2e" });
      }
      if (req.method === "GET" && /^\/users\/[^/]+$/u.test(path)) {
        if (isJwt) return json(401, { message: "Bad credentials" });
        return json(200, { id: 900001, login: "forge-relay-e2e[bot]", type: "Bot" });
      }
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
//
// SETUP_TOKEN plumbing (verified in the first migrated e2e run, setup/start
// answered 404): wrangler dev surfaces only .dev.vars keys that are declared
// vars or required secrets, and SETUP_TOKEN is deliberately NOT in
// wrangler.jsonc `secrets.required` (it must stay deletable after setup in
// production), so the generated token written to .dev.vars never reached
// env.SETUP_TOKEN locally. The e2e scripts therefore also pass the same
// ephemeral generated value via `--var` (local dev only; production still
// gets it as a real secret). The .dev.vars line is kept, per spec, so the
// file documents the intended secret.
export function startWrangler(port, persistDir, logs, options = {}) {
  const extraVars = [];
  for (const [key, value] of Object.entries(options.vars ?? {})) {
    extraVars.push("--var", `${key}:${value}`);
  }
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
      ...extraVars,
    ],
    {
      cwd: REPO_ROOT,
      env: minimalEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      // Optional process group so the fault-proxy runner can stop wrangler
      // together with every child it spawned, without killing by name.
      ...(options.processGroup === true ? { detached: true } : {}),
    },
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
// Auth (docs/auth-plan.md): pass `options.cookie` (a `name=value` header
// captured from a real setup/login Set-Cookie) and/or `options.headers`
// (e.g. Authorization / cf-connecting-ip) — there is no unauthenticated
// shortcut any more.
export function panelPostJson(base, path, body, options = {}) {
  const headers = {
    "content-type": "application/json",
    "x-forge-csrf": "1",
    Origin: base,
    accept: "application/json",
    ...(options.headers ?? {}),
  };
  if (options.cookie) headers.cookie = options.cookie;
  return fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
  });
}

export function panelGetJson(base, path, options = {}) {
  const headers = { accept: "application/json", ...(options.headers ?? {}) };
  if (options.cookie) headers.cookie = options.cookie;
  return fetch(`${base}${path}`, {
    headers,
    redirect: "manual",
  });
}

// ---------------------------------------------------------------------------
// Own-auth helpers (docs/auth-plan.md §3/§4): TOTP (RFC 6238, HMAC-SHA1)
// computed in-test from the setup/start secret, Set-Cookie capture, and
// the real first-time setup flow. Local http PUBLIC_URL => cookie names
// without the __Host- prefix (forge_session / forge_mfa).
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    const value = BASE32_ALPHABET.indexOf(ch);
    assert(value !== -1, "invalid base32 character in TOTP secret");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function hotpCode(secretBytes, counter) {
  const counterBytes = Buffer.alloc(8);
  counterBytes.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secretBytes).update(counterBytes).digest();
  const offset = digest[19] & 0x0f;
  const binary =
    (((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff)) >>>
    0;
  return String(binary % 1_000_000).padStart(6, "0");
}

export function totpCode(secretBase32, nowMs = Date.now()) {
  return hotpCode(base32Decode(secretBase32), Math.floor(nowMs / 30_000));
}

/**
 * A sequencer handing out strictly increasing TOTP counters. The server
 * rejects counter reuse (replay, §3), so successive authenticated
 * operations (setup finish, create API key, ...) must never reuse the
 * code of the previous one within the same 30 s window: each call uses
 * max(current counter, last + 1), waiting for the next window only if
 * that would exceed the server's ±1 acceptance window.
 */
export function createTotpSequencer(secretBase32) {
  const bytes = base32Decode(secretBase32);
  let lastCounter = -1;
  return async function nextTotpCode() {
    for (;;) {
      const nowCounter = Math.floor(Date.now() / 30_000);
      const desired = Math.max(nowCounter, lastCounter + 1);
      if (desired <= nowCounter + 1) {
        lastCounter = desired;
        return hotpCode(bytes, desired);
      }
      await sleep(Math.max(50, (nowCounter + 1) * 30_000 - Date.now() + 100));
    }
  };
}

export function getSetCookieValues(response) {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers.getSetCookie();
  }
  const combined = response.headers.get("set-cookie");
  return combined === null ? [] : [combined];
}

/** `name=value` Cookie header for `forge_session`/`forge_mfa` (either prefix shape). */
export function extractCookieHeader(response, baseName) {
  for (const cookie of getSetCookieValues(response)) {
    const first = String(cookie).split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    if (name === baseName || name === `__Host-${baseName}`) {
      return `${name}=${first.slice(eq + 1).trim()}`;
    }
  }
  return null;
}

/**
 * Drive the real first-time setup: setup/start with the .dev.vars
 * SETUP_TOKEN returns the pending TOTP secret (one-time reveal);
 * setup/finish with a code computed from it creates the account and
 * sets the session cookie. Returns the secret (tests keep it only in
 * memory), recovery codes, the session Cookie header, and a TOTP
 * sequencer for later authenticated operations.
 */
export async function setupFirstAccount(base, { setupToken, password }) {
  const startRes = await panelPostJson(base, "/panel/api/auth/setup/start", {
    setupToken,
    password,
  });
  const startText = await startRes.text();
  assert(startRes.ok, `setup/start failed: ${startRes.status} ${startText.slice(0, 300)}`);
  const start = JSON.parse(startText);
  assert(
    typeof start.secret === "string" && start.secret !== "",
    "setup/start returned no TOTP secret",
  );
  const nextTotpCode = createTotpSequencer(start.secret);
  const finishRes = await panelPostJson(base, "/panel/api/auth/setup/finish", {
    code: await nextTotpCode(),
  });
  const finishText = await finishRes.text();
  assert(finishRes.ok, `setup/finish failed: ${finishRes.status} ${finishText.slice(0, 300)}`);
  const finish = JSON.parse(finishText);
  const sessionCookie = extractCookieHeader(finishRes, "forge_session");
  assert(sessionCookie !== null, "setup/finish set no forge_session cookie");
  return {
    secret: start.secret,
    recoveryCodes: Array.isArray(finish.recoveryCodes) ? finish.recoveryCodes : [],
    sessionCookie,
    nextTotpCode,
  };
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
