// End-to-end test against a REAL Paseo daemon (v0.21.3) started by the
// orchestrator in an isolated home (task T15).
//
// !!! SAFETY RULES — violating these can kill the machine's main Paseo
// daemon, which is running the operator right now !!!
//   - The ONLY daemon this script may touch is home `/tmp/forge-real/home`
//     (listening on 127.0.0.1:6799, serverId srv_3cf9w6iYE75l).
//   - EVERY `paseo` command run here MUST include `--home /tmp/forge-real/home`.
//     The runPaseo() helper below is the single place that spawns `paseo`,
//     and it appends `--home` to every invocation — there is no other
//     `paseo` spawn in this file. Never run `paseo` without it.
//   - NEVER run `paseo daemon stop|restart|start|reload|run` or
//     `paseo daemon config set` — the orchestrator manages that daemon.
//   - Allowed paseo commands only: `paseo hub connect ... --home ...`,
//     `paseo hub status --home ... --json`,
//     `paseo hub disconnect --home ...` (all verified against
//     `paseo hub <cmd> --help` to accept --home before first use).
//   - Do not modify anything under ~/.paseo.
//
// Flow (mirrors smoke.mjs setup via ./lib.mjs):
//   1. .dev.vars (backed up/restored, generated SETUP_TOKEN), fake GitHub
//      API, `wrangler dev --local`, PUBLIC_URL=http://127.0.0.1:<port>,
//      real first-time setup (setup/start + setup/finish, TOTP computed
//      in-test) whose session cookie authenticates every panel call;
//      fresh git repo at
//      /tmp/forge-real/repo; daemon pre-check (hub status).
//   2/3. Pairing key via the panel JSON API, then the REAL CLI:
//      `paseo hub connect <origin> --api-key <key> --permission hub.execute
//       --home /tmp/forge-real/home --json` — assert hub origin +
//      permissions ["hub.execute"] in the JSON status.
//   4. Wait until the daemon shows connected (hub status + GET
//      /panel/api/devices), read the enrolled slug from the devices API,
//      THEN save the project config with that slug (daemon env, cwd=/tmp/forge-real/repo,
//      agent opencode/opencode-go/muse-ember-1.1-free mode build,
//      "@forge" comment trigger from tester, routing auto disabled, no
//      github.permissions).
//   5. POST a signed issue_comment webhook "@forge please do it".
//   6. Wait up to 5 minutes for a terminal run status; assert the 👀
//      reaction, a succeeded run + completion comment, and HELLO.txt
//      ("hi") in the agent cwd/worktree.
//   7. Always clean up: `paseo hub disconnect --home ...` (when connected),
//      stop wrangler, stop the fake API, restore .dev.vars.
//
// Run with: pnpm e2e:real

import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEV_VARS,
  assert,
  freePort,
  panelGetJson,
  panelPostJson,
  setupFirstAccount,
  sleep,
  startFakeGitHub,
  startWrangler,
  stopWrangler,
  waitForHealth,
} from "./lib.mjs";

// ---------------------------------------------------------------------------
// constants (SAFETY: the only daemon home this script may ever touch)
// ---------------------------------------------------------------------------

const DAEMON_HOME = "/tmp/forge-real/home";
const REPO_DIR = "/tmp/forge-real/repo";
const DAEMON_LOG = join(DAEMON_HOME, "daemon.log");
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "timed_out", "rejected"]);
const RUN_WAIT_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// tiny step runner (soft steps record FAIL without aborting the chain)
// ---------------------------------------------------------------------------

const results = [];
let abortChain = false;

async function step(label, fn, options = {}) {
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
    if (!options.soft) abortChain = true;
    return undefined;
  }
}

async function pollUntil(fn, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  let lastValue;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      lastValue = value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out waiting for ${label}` +
      `${lastError ? ` (last error: ${lastError.message})` : ""}` +
      `${lastValue !== undefined ? ` (last value: ${JSON.stringify(lastValue)?.slice(0, 300)})` : ""}`,
  );
}

function tailLines(text, count) {
  const lines = String(text).split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-count).join("\n");
}

// ---------------------------------------------------------------------------
// command spawns — paseo ONLY ever goes through runPaseo (always --home)
// ---------------------------------------------------------------------------

function runCommand(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function paseoEnv() {
  // Hub origin/credential env vars must never redirect the real CLI away
  // from the explicit origin/--api-key/--home arguments.
  const env = { ...process.env };
  delete env.PASEO_HUB_URL;
  delete env.PASEO_HUB_API_KEY;
  return env;
}

/**
 * The ONLY place `paseo` is spawned. Appends `--home /tmp/forge-real/home`
 * to every invocation so the machine's main daemon (~/.paseo) can never be
 * touched. Allowed subcommands: hub connect / hub status / hub disconnect.
 */
async function runPaseo(args, options = {}) {
  const maskedKey = args.find((arg, i) => arg === "--api-key" && typeof args[i + 1] === "string")
    ? args[args.indexOf("--api-key") + 1]
    : null;
  const allArgs = [...args, "--home", DAEMON_HOME];
  const result = await runCommand("paseo", allArgs, {
    ...options,
    env: paseoEnv(),
  });
  const mask = (text) => (maskedKey ? text.split(maskedKey).join("***") : text);
  return { ...result, stdout: mask(result.stdout), stderr: mask(result.stderr) };
}

function parseJsonFromStdout(stdout, label) {
  const firstArray = stdout.indexOf("[");
  const firstObject = stdout.indexOf("{");
  const starts = [firstArray, firstObject].filter((i) => i >= 0);
  assert(starts.length > 0, `${label}: no JSON found in paseo output: ${stdout.slice(0, 500)}`);
  const start = Math.min(...starts);
  return JSON.parse(stdout.slice(start));
}

/** Normalize `paseo hub ... --json` tabular output to {state, hubOrigin, permissions, daemonId}. */
function normalizeHubStatus(parsed) {
  const row = Array.isArray(parsed)
    ? (parsed[0] ?? {})
    : parsed && typeof parsed === "object" && parsed.status && typeof parsed.status === "object"
      ? parsed.status
      : (parsed ?? {});
  const rawPermissions = row.permissions ?? [];
  const permissions = Array.isArray(rawPermissions)
    ? rawPermissions.filter((entry) => typeof entry === "string")
    : String(rawPermissions)
        .split(/[,\s]+/u)
        .filter(Boolean);
  return {
    state: typeof row.state === "string" ? row.state : null,
    daemonId: row.daemonId ?? null,
    hubOrigin: row.hubOrigin ?? row.hub ?? null,
    permissions,
    connectedAt: row.connectedAt ?? null,
    error: row.error ?? row.lastError ?? null,
    raw: row,
  };
}

async function hubStatus() {
  const result = await runPaseo(["hub", "status", "--json"], { timeoutMs: 30_000 });
  assert(
    result.code === 0,
    `paseo hub status failed (exit ${result.code}): ${result.stderr.slice(0, 500)} ${result.stdout.slice(0, 300)}`,
  );
  return normalizeHubStatus(parseJsonFromStdout(result.stdout, "hub status"));
}

async function git(args) {
  const result = await runCommand("git", args, { cwd: REPO_DIR, timeoutMs: 30_000 });
  assert(
    result.code === 0,
    `git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.slice(0, 500)}`,
  );
  return result;
}

// ---------------------------------------------------------------------------
// fresh git repo + HELLO.txt search
// ---------------------------------------------------------------------------

function prepareFreshRepo() {
  // Safety guard: only ever delete the dedicated test repo path.
  assert(REPO_DIR === "/tmp/forge-real/repo", `unexpected repo dir ${REPO_DIR}`);
  rmSync(REPO_DIR, { recursive: true, force: true });
  mkdirSync(REPO_DIR, { recursive: true });
}

async function initFreshRepo() {
  prepareFreshRepo();
  await git(["init", "-q"]);
  writeFileSync(join(REPO_DIR, "README.md"), "# forge real-daemon e2e\n");
  await git(["add", "README.md"]);
  await git([
    "-c",
    "user.name=ForgeRelay E2E",
    "-c",
    "user.email=forge-e2e@example.invalid",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  assert(existsSync(join(REPO_DIR, ".git")), "fresh repo has no .git directory");
  assert(
    !existsSync(join(REPO_DIR, "HELLO.txt")),
    "HELLO.txt must not pre-exist in the fresh repo",
  );
}

const WALK_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "models",
  "terminal-worker",
  "runtime",
  ".downloads",
  "schedules",
]);

function findHelloFile() {
  const roots = [REPO_DIR, join(DAEMON_HOME, "worktrees")];
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!WALK_SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name === "HELLO.txt") {
        found.push(full);
      }
    }
  };
  for (const root of roots) {
    if (existsSync(root)) walk(root);
  }
  // Fallback: the daemon's worktree dir may live elsewhere under its home.
  if (found.length === 0 && existsSync(DAEMON_HOME)) {
    try {
      for (const entry of readdirSync(DAEMON_HOME, { withFileTypes: true })) {
        if (entry.isDirectory() && !WALK_SKIP_DIRS.has(entry.name) && entry.name !== "worktrees") {
          const before = found.length;
          walk(join(DAEMON_HOME, entry.name));
          if (found.length > before) break;
        }
      }
    } catch {
      // ignore — the repo-root search above is the primary assertion path
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// panel devices API (post-SPA: JSON, no HTML scraping)
// ---------------------------------------------------------------------------

async function fetchDevices(base, sessionCookie) {
  const res = await panelGetJson(base, "/panel/api/devices", { cookie: sessionCookie });
  const text = await res.text();
  assert(res.ok, `devices API failed: ${res.status} ${text.slice(0, 300)}`);
  const body = JSON.parse(text);
  assert(Array.isArray(body.devices), `devices API shape unexpected: ${text.slice(0, 300)}`);
  return body.devices;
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
  // Own-auth: one-time setup token for the real first-time setup flow
  // (docs/auth-plan.md §4); the session cookie it mints authenticates
  // every panel call below.
  const setupToken = randomBytes(32).toString("hex");
  const setupPassword = "e2e-forge-password-42!";
  let sessionCookie = null;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  const hadDevVars = existsSync(DEV_VARS);
  const previousDevVars = hadDevVars ? readFileSync(DEV_VARS, "utf8") : null;

  let fake = null;
  const persistDir = mkdtempSync(join(tmpdir(), "forge-real-e2e-"));
  const logs = [];
  let wrangler = null;
  let pairingAttempted = false;
  let enrolledSlug = null;
  let terminalRun = null;
  let cleanupFailed = false;

  const dumpDiagnostics = () => {
    // Drop the test's own activity-polling GET spam so the last 80 dumped
    // wrangler lines are the meaningful ones (hub/daemon/MCP events).
    const wranglerLines = logs
      .join("")
      .split(/\r?\n/u)
      .filter(
        (line) => !line.includes("GET /panel/api/runs") && !line.includes("GET /panel/activity"),
      );
    const wranglerTail = tailLines(wranglerLines.join("\n"), 80);
    if (wranglerTail.trim() !== "") {
      console.error(
        `--- wrangler logs (last 80 lines, activity polls filtered) ---\n${wranglerTail}`,
      );
    }
    try {
      if (existsSync(DAEMON_LOG)) {
        const daemonText = readFileSync(DAEMON_LOG, "utf8");
        // ws_runtime_metrics lines are single-line JSON blobs emitted every
        // 30s; filtering them keeps the last 80 meaningful daemon lines.
        const daemonLines = daemonText
          .slice(-400_000)
          .split(/\r?\n/u)
          .filter((line) => !line.includes('"ws_runtime_metrics"') && line.trim() !== "")
          .map((line) => (line.length > 1000 ? `${line.slice(0, 1000)}…[truncated]` : line));
        console.error(
          `--- ${DAEMON_LOG} (last 80 lines, ws_runtime_metrics filtered) ---\n${daemonLines.slice(-80).join("\n")}`,
        );
      } else {
        console.error(`--- ${DAEMON_LOG} does not exist ---`);
      }
    } catch (error) {
      console.error(`--- could not read ${DAEMON_LOG}: ${error.message} ---`);
    }
    if (fake !== null) {
      const summary = fake.requests
        .map((r) => {
          const snippet =
            typeof r.body?.body === "string"
              ? ` body=${JSON.stringify(r.body.body.slice(0, 200))}`
              : "";
          return `${r.method} ${r.path}${r.body?.content ? ` content=${r.body.content}` : ""}${snippet}`;
        })
        .slice(-40);
      if (summary.length > 0)
        console.error(`--- fake GitHub requests (last 40) ---\n${summary.join("\n")}`);
    }
  };

  try {
    // (1) ------------------------------------------------------------
    await step(
      "(1) fake GitHub API + wrangler dev --local, PUBLIC_URL set, fresh git repo, daemon pre-check",
      async () => {
        assert(existsSync(DAEMON_HOME), `real daemon home ${DAEMON_HOME} does not exist`);
        fake = await startFakeGitHub();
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

        // Real first-time setup (no unauthenticated shortcut): mint the
        // session every panel call below presents.
        const setup = await setupFirstAccount(base, { setupToken, password: setupPassword });
        sessionCookie = setup.sessionCookie;
        assert(
          sessionCookie.startsWith("forge_session="),
          "setup returned no local session cookie",
        );

        await initFreshRepo();

        const before = await hubStatus();
        console.log(
          `  daemon pre-check hub status: ${JSON.stringify({ state: before.state, hubOrigin: before.hubOrigin, permissions: before.permissions })}`,
        );
        if (before.state !== "not_connected") {
          // A previous run may have failed cleanup; disconnect (allowed
          // command, always --home) so this run starts from a clean slate.
          console.log("  daemon already connected — disconnecting stale hub relationship first");
          const disc = await runPaseo(["hub", "disconnect", "--json"], { timeoutMs: 30_000 });
          assert(
            disc.code === 0,
            `stale hub disconnect failed (exit ${disc.code}): ${disc.stderr.slice(0, 400)}`,
          );
          await sleep(1000);
          const after = await hubStatus();
          assert(
            after.state === "not_connected",
            `expected not_connected after stale disconnect, got ${after.state}`,
          );
        }
      },
    );

    // (3) pairing + real CLI connect ---------------------------------
    await step(
      "(3) pairing key via panel JSON API + paseo hub connect --permission hub.execute --home (real daemon)",
      async () => {
        const res = await panelPostJson(
          base,
          "/panel/api/devices/pairing-keys",
          { execute: true },
          { cookie: sessionCookie },
        );
        const text = await res.text();
        assert(res.ok, `pairing-key POST failed: ${res.status} ${text.slice(0, 300)}`);
        const pairing = JSON.parse(text);
        assert(
          typeof pairing.key === "string" && pairing.key.length >= 10,
          `pairing-key response carried no key: ${text.slice(0, 300)}`,
        );
        assert(
          typeof pairing.command === "string" &&
            pairing.command.includes("--permission hub.execute"),
          "pairing command must include --permission hub.execute when execute=true",
        );
        const pairingKey = pairing.key;
        pairingAttempted = true;

        const connect = await runPaseo(
          [
            "hub",
            "connect",
            base,
            "--api-key",
            pairingKey,
            "--permission",
            "hub.execute",
            "--json",
          ],
          { timeoutMs: 90_000 },
        );
        assert(
          connect.code === 0,
          `paseo hub connect failed (exit ${connect.code}): ${connect.stderr.slice(0, 800)} ${connect.stdout.slice(0, 400)}`,
        );
        const status = normalizeHubStatus(parseJsonFromStdout(connect.stdout, "hub connect"));
        console.log(
          `  hub connect status: ${JSON.stringify({ state: status.state, hubOrigin: status.hubOrigin, permissions: status.permissions, daemonId: status.daemonId })}`,
        );
        assert(
          status.hubOrigin === base,
          `expected hub origin ${base}, got ${JSON.stringify(status.hubOrigin)} (raw: ${JSON.stringify(status.raw).slice(0, 400)})`,
        );
        assert(
          status.permissions.length === 1 && status.permissions[0] === "hub.execute",
          `expected permissions ["hub.execute"], got ${JSON.stringify(status.permissions)}`,
        );
      },
    );

    // (4) wait connected + slug + save config -------------------------
    await step(
      "(4) daemon shows connected (hub status + panel devices API); read enrolled slug",
      async () => {
        const devices = await pollUntil(
          async () => {
            const status = await hubStatus().catch(() => null);
            if (status?.state !== "connected" || status.hubOrigin !== base) return null;
            const rows = await fetchDevices(base, sessionCookie).catch(() => []);
            const row = rows.find(
              (d) => d.connected === true && typeof d.slug === "string" && d.slug !== "",
            );
            if (!row) return null;
            return { slug: row.slug, daemonId: status.daemonId };
          },
          60_000,
          2_000,
          "real daemon to show connected on hub status + panel devices API",
        );
        enrolledSlug = devices.slug;
        console.log(`  enrolled slug: ${enrolledSlug} (daemonId: ${devices.daemonId})`);
        assert(enrolledSlug.length > 0, "panel devices API did not yield an enrolled slug");
      },
    );

    await step(
      "(4b) save project config via panel JSON API with enrolled slug, /tmp/forge-real/repo cwd, opencode agent",
      async () => {
        assert(
          enrolledSlug !== null && enrolledSlug !== "",
          "enrolled slug missing (step 4 failed)",
        );
        const promptLines = [
          `Please carry out this task: \${{ paseo.prompt }}`,
          `Create a file named HELLO.txt in the current working directory containing the text "hi" (a trailing newline is fine), and verify the file exists. Then call the finish_execution tool on the hub MCP server with status "succeeded" and a one-paragraph summary saying you created HELLO.txt. Do not call finish_execution until HELLO.txt exists.`,
        ];
        const yaml = [
          `repo: tester/repo`,
          `environments:`,
          `  - name: box`,
          `    kind: daemon`,
          `    daemon: ${enrolledSlug}`,
          `    cwd: ${REPO_DIR}`,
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
          `        agent: { provider: opencode, model: "opencode-go/muse-ember-1.1-free", mode: build }`,
          `        title: "Real daemon hello"`,
          `        prompt:`,
          `          - text: |-`,
          ...promptLines.map((line) => `              ${line}`),
          ``,
        ].join("\n");

        const res = await panelPostJson(
          base,
          "/panel/api/configs/save",
          {
            yaml,
            baseVersion: null,
            note: "real-daemon e2e",
          },
          { cookie: sessionCookie },
        );
        const text = await res.text();
        assert(res.ok, `expected 200 after config save, got ${res.status}: ${text.slice(0, 600)}`);
        const saved = JSON.parse(text);
        assert(
          saved.ok === true && typeof saved.projectId === "string",
          `unexpected save response: ${text.slice(0, 300)}`,
        );
      },
    );

    // (5) webhook -------------------------------------------------------
    const deliveryId = randomUUID();
    const rawPayload = JSON.stringify({
      action: "created",
      issue: {
        number: 1,
        title: "Real daemon hello",
        body: "Please say hi.",
        html_url: "https://github.com/tester/repo/issues/1",
        user: { login: "tester" },
        author_association: "OWNER",
        labels: [],
      },
      comment: {
        id: 555,
        body: "@forge please do it",
        html_url: "https://github.com/tester/repo/issues/1#issuecomment-555",
        user: { login: "tester" },
        author_association: "OWNER",
      },
      repository: { id: 100, full_name: "tester/repo" },
      installation: { id: 1 },
      sender: { login: "tester", type: "User" },
    });
    const signature = `sha256=${createHmac("sha256", webhookSecret).update(rawPayload, "utf8").digest("hex")}`;

    await step("(5) signed issue_comment webhook '@forge please do it' from tester", async () => {
      const res = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": signature,
        },
        body: rawPayload,
      });
      const text = await res.text();
      assert(res.ok, `webhook POST failed: ${res.status} ${text.slice(0, 300)}`);
      const parsed = JSON.parse(text);
      assert(parsed.ok === true, `unexpected webhook response: ${text}`);
      assert(parsed.status === "accepted", `expected status accepted, got ${text}`);
    });

    // (6) wait terminal ---------------------------------------------------
    const fetchActivityRuns = async () => {
      const res = await panelGetJson(base, "/panel/api/runs", { cookie: sessionCookie });
      const text = await res.text();
      assert(res.ok, `runs API failed: ${res.status} ${text.slice(0, 200)}`);
      const body = JSON.parse(text);
      assert(Array.isArray(body.runs), `runs API shape unexpected: ${text.slice(0, 300)}`);
      return body.runs.map((run) => ({ runId: run.id, status: run.status }));
    };

    // Soft: even on a 5-minute timeout, (6b)-(6d) still evaluate/report
    // what actually happened (eyes reaction, run status, HELLO.txt).
    await step(
      "(6) run reaches a terminal status within 5 minutes (panel runs API)",
      async () => {
        let lastSeen = null;
        terminalRun = await pollUntil(
          async () => {
            const runs = await fetchActivityRuns();
            const first = runs[0] ?? null;
            if (first) lastSeen = first;
            if (first && TERMINAL_RUN_STATUSES.has(first.status)) return first;
            return null;
          },
          RUN_WAIT_MS,
          5_000,
          `terminal run status on panel activity (last seen: ${JSON.stringify(lastSeen)})`,
        );
        console.log(`  run ${terminalRun.runId} reached terminal status: ${terminalRun.status}`);
      },
      { soft: true },
    );

    await step(
      "(6b) 👀 reaction posted to fake GitHub",
      async () => {
        assert(fake !== null, "fake GitHub API was not started");
        await pollUntil(
          async () =>
            fake.requests.some(
              (r) =>
                r.method === "POST" && r.path.includes("/reactions") && r.body?.content === "eyes",
            ),
          15_000,
          1_000,
          "eyes reaction on fake GitHub",
        );
      },
      { soft: true },
    );

    await step(
      "(6c) run succeeded + completion comment posted (forge:reply marker)",
      async () => {
        assert(fake !== null, "fake GitHub API was not started");
        // Authoritative run status from the run detail API. (6) is soft, so
        // fall back to the newest runs-list entry when it timed out.
        if (terminalRun === null) {
          const runs = await fetchActivityRuns();
          terminalRun = runs[0] ?? null;
        }
        assert(terminalRun !== null, "no run found via the panel runs API at all");
        const detailRes = await panelGetJson(
          base,
          `/panel/api/runs/${encodeURIComponent(terminalRun.runId)}`,
          { cookie: sessionCookie },
        );
        const detailText = await detailRes.text();
        assert(
          detailRes.ok,
          `run detail API failed: ${detailRes.status} ${detailText.slice(0, 200)}`,
        );
        const detailStatus = JSON.parse(detailText).run?.status ?? terminalRun.status;
        assert(
          detailStatus === "succeeded",
          `expected run status succeeded, got ${detailStatus} (list: ${terminalRun.status})`,
        );
        const comment = fake.requests.find(
          (r) =>
            r.method === "POST" &&
            /\/issues\/1\/comments$/u.test(r.path) &&
            typeof r.body?.body === "string" &&
            r.body.body.includes("🤖 ForgeRelay · ✅ Completed") &&
            r.body.body.includes("<!-- forge:reply -->") &&
            !r.body.body.trimStart().startsWith("Execution failed:"),
        );
        assert(
          comment !== undefined,
          "no successful completion comment with visible footer + <!-- forge:reply --> on fake GitHub",
        );
        console.log(`  completion comment: ${String(comment.body.body).slice(0, 300)}`);
      },
      { soft: true },
    );

    await step(
      "(6d) HELLO.txt exists in agent cwd/worktree containing 'hi'",
      async () => {
        const found = await pollUntil(
          async () => {
            const hits = findHelloFile();
            return hits.length > 0 ? hits : null;
          },
          15_000,
          1_000,
          "HELLO.txt under the agent cwd/worktree",
        );
        const contents = found.map((path) => {
          try {
            return `${path}: ${JSON.stringify(readFileSync(path, "utf8").slice(0, 100))}`;
          } catch {
            return `${path}: <unreadable>`;
          }
        });
        console.log(`  HELLO.txt found: ${contents.join("; ")}`);
        const ok = found.some((path) => {
          try {
            return readFileSync(path, "utf8").trim() === "hi";
          } catch {
            return false;
          }
        });
        assert(
          ok,
          `HELLO.txt found but none contains exactly 'hi' (trimmed): ${contents.join("; ")}`,
        );
      },
      { soft: true },
    );
  } catch (error) {
    console.error(
      `real-daemon harness error: ${error instanceof Error ? error.message : String(error)}`,
    );
    results.push({ label: "harness", ok: false, detail: String(error) });
  } finally {
    const preliminaryFailed = results.some((r) => !r.ok);
    // (7) cleanup — always, and always with --home for any paseo call.
    try {
      let disconnectDetail = "daemon was never connected by this script — nothing to disconnect";
      let needsDisconnect = pairingAttempted;
      try {
        const status = await hubStatus();
        needsDisconnect = pairingAttempted || status.state !== "not_connected";
        if (!needsDisconnect)
          disconnectDetail = `hub status already ${status.state} — nothing to disconnect`;
      } catch {
        // Status probe failed (daemon down?); still try disconnect below
        // when a connect was attempted, and report its outcome.
      }
      if (needsDisconnect) {
        const disc = await runPaseo(["hub", "disconnect", "--json"], { timeoutMs: 30_000 });
        assert(
          disc.code === 0,
          `paseo hub disconnect failed (exit ${disc.code}): ${disc.stderr.slice(0, 400)} ${disc.stdout.slice(0, 300)}`,
        );
        disconnectDetail = "paseo hub disconnect --home /tmp/forge-real/home succeeded";
        // Best-effort verification (a failed probe here is reported in the
        // disconnect detail, not allowed to mask the cleanup outcome).
        try {
          const after = await hubStatus();
          disconnectDetail += `; post-disconnect status state=${after.state}`;
        } catch (probeError) {
          disconnectDetail += `; post-disconnect status probe failed: ${probeError.message}`;
        }
      }
      results.push({
        label: "(7) cleanup: hub disconnect (--home), stop wrangler/fake API, restore .dev.vars",
        ok: true,
      });
      console.log(`PASS (7) cleanup — ${disconnectDetail}`);
    } catch (error) {
      cleanupFailed = true;
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        label: "(7) cleanup: hub disconnect (--home), stop wrangler/fake API, restore .dev.vars",
        ok: false,
        detail,
      });
      console.log(`FAIL (7) cleanup disconnect — ${detail}`);
    }
    try {
      await stopWrangler(wrangler);
    } catch {
      // ignore — wrangler is a child we spawned for this test only
    }
    try {
      fake?.server.close();
    } catch {
      // ignore
    }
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
    if (preliminaryFailed || cleanupFailed) dumpDiagnostics();
  }

  const failedCount = results.filter((r) => !r.ok).length;
  console.log(
    failedCount === 0
      ? `\nE2E REAL PASS (${results.length}/${results.length} steps)`
      : `\nE2E REAL FAIL (${results.length - failedCount}/${results.length} steps passed)`,
  );
  if (failedCount > 0) process.exitCode = 1;
}

await main();
