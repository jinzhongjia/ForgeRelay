// Safety helper for isolated real Paseo daemons (issue #36).
//
// This machine's main Paseo daemon (~/.paseo, 127.0.0.1:6767) runs the
// operator and the agent executing this task. Nothing here may ever touch
// it. The ONLY place `paseo` is spawned is runRawPaseo() below. Isolated
// invocations always append exactly one of `--home <temp root>/home` or
// `--host 127.0.0.1:<isolated port>` (never both), use an environment built
// from scratch (PATH, TMPDIR, LANG, HOME only; HOME inside the temp root;
// no inherited PASEO_* variables), and refuse the real home or port 6767.
// The sole read-only exception is readMainDaemonStatus(), which runs the
// explicitly allowed `paseo daemon status --json` to observe the main pid.

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assert } from "./lib.mjs";

export const AGENT_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs");
export const MAIN_DAEMON_PORT = 6767;

function realMainHome() {
  return resolve(homedir(), ".paseo");
}

function canonicalPath(path) {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function isSameOrInside(candidate, root) {
  const rel = relative(canonicalPath(root), canonicalPath(candidate));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Refuse anything equal to or under the real ~/.paseo. */
export function assertNotRealPaseoHome(home) {
  assert(typeof home === "string" && home !== "", "isolated home path is required");
  const real = realMainHome();
  assert(
    !isSameOrInside(home, real),
    `SAFETY: refusing to touch the real Paseo home ${real} (candidate ${home})`,
  );
}

/** Assert home is strictly inside the temp root. */
export function assertIsolatedHome(tempRoot, home) {
  assert(typeof tempRoot === "string" && tempRoot !== "", "temp root is required");
  assert(typeof home === "string" && home !== "", "isolated home path is required");
  assertNotRealPaseoHome(home);
  const rel = relative(resolve(tempRoot), resolve(home));
  assert(
    rel !== "" && !rel.startsWith("..") && !isAbsolute(rel),
    `SAFETY: isolated home ${home} must be inside temp root ${tempRoot}`,
  );
  assert(
    !isSameOrInside(home, realMainHome()),
    `SAFETY: refusing to touch the real Paseo home ${realMainHome()}`,
  );
}

export function assertIsolatedPort(port, expectedPort) {
  assert(Number.isInteger(port) && port > 0 && port < 65536, `invalid isolated port ${port}`);
  assert(
    port !== MAIN_DAEMON_PORT,
    `SAFETY: refusing to touch main daemon port ${MAIN_DAEMON_PORT}`,
  );
  if (expectedPort !== undefined) {
    assert(
      port === expectedPort,
      `SAFETY: port ${port} is not our isolated daemon port ${expectedPort}`,
    );
  }
}

export function createTempRoot() {
  const tempRoot = mkdtempSync("/tmp/forge-faults-");
  const dirs = {
    tempRoot,
    home: join(tempRoot, "home"),
    userhome: join(tempRoot, "userhome"),
    repo: join(tempRoot, "repo"),
    workerState: join(tempRoot, "worker-state"),
    agentLogDir: join(tempRoot, "agent-log"),
    agentLogPath: join(tempRoot, "agent-log", "events.jsonl"),
    gateDir: join(tempRoot, "agent-gates"),
    tmpDir: join(tempRoot, "tmp"),
  };
  for (const dir of [
    dirs.home,
    dirs.userhome,
    dirs.repo,
    dirs.workerState,
    dirs.agentLogDir,
    dirs.gateDir,
    dirs.tmpDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  assertIsolatedHome(tempRoot, dirs.home);
  return dirs;
}

/** Scratch environment: PATH, TMPDIR, LANG, HOME only (no inherited PASEO_*). */
function scratchEnv({ home, tmpDir }) {
  const env = {};
  for (const key of ["PATH", "TMPDIR", "LANG"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (env.LANG === undefined) env.LANG = "en_US.UTF-8";
  if (env.TMPDIR === undefined) env.TMPDIR = tmpDir;
  env.HOME = home;
  return env;
}

export function runRawCommand(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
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
      resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

const HOME_COMMANDS = new Set([
  "daemon start",
  "daemon status",
  "daemon stop",
  "hub connect",
  "hub status",
  "hub disconnect",
]);
const HOST_COMMANDS = new Set(["ls", "delete"]);

function commandKey(args) {
  if (args[0] === "daemon" || args[0] === "hub") return `${args[0]} ${args[1] ?? ""}`.trim();
  return args[0] ?? "";
}

/**
 * Create the single helper used for every isolated `paseo` call. The
 * returned runPaseo() enforces --home/--host, scratch env and path/port
 * safety on every invocation.
 */
export function createPaseoHelper({ tempRoot, home, userhome, tmpDir, daemonPort }) {
  assertIsolatedHome(tempRoot, home);
  assertIsolatedPort(daemonPort);
  const env = scratchEnv({ home: userhome, tmpDir });

  async function runPaseo(args, options = {}) {
    assert(Array.isArray(args) && args.length > 0, "paseo args required");
    assert(
      !args.some(
        (arg) =>
          typeof arg === "string" &&
          (arg === "--home" ||
            arg === "--host" ||
            arg.startsWith("--home=") ||
            arg.startsWith("--host=")),
      ),
      "helper appends --home/--host itself; callers must not pass them",
    );
    const key = commandKey(args);
    const useHost = options.host === true;
    let allArgs;
    if (useHost) {
      assert(HOST_COMMANDS.has(key), `SAFETY: command '${key}' is not allowed with --host`);
      assertIsolatedPort(daemonPort);
      allArgs = [...args, "--host", `127.0.0.1:${daemonPort}`];
    } else {
      assert(HOME_COMMANDS.has(key), `SAFETY: command '${key}' is not allowed with --home`);
      assertIsolatedHome(tempRoot, home);
      allArgs = [...args, "--home", home];
    }
    const result = await runRawCommand("paseo", allArgs, {
      cwd: tempRoot,
      env,
      timeoutMs: options.timeoutMs ?? 30_000,
    });
    return result;
  }

  return { runPaseo, tempRoot, home, userhome, daemonPort, env };
}

function parseJsonFromStdout(stdout, label) {
  const firstArray = stdout.indexOf("[");
  const firstObject = stdout.indexOf("{");
  const starts = [firstArray, firstObject].filter((i) => i >= 0);
  assert(starts.length > 0, `${label}: no JSON found in output: ${stdout.slice(0, 400)}`);
  return JSON.parse(stdout.slice(Math.min(...starts)));
}

export function normalizeHubStatus(parsed) {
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
    raw: row,
  };
}

/** Only read-only observation of the main daemon allowed by the task. */
export async function readMainDaemonStatus() {
  const env = scratchEnv({ home: homedir(), tmpDir: process.env.TMPDIR ?? "/tmp" });
  const result = await runRawCommand("paseo", ["daemon", "status", "--json"], {
    cwd: homedir(),
    env,
    timeoutMs: 30_000,
  });
  assert(
    result.code === 0,
    `main daemon status probe failed (exit ${result.code}): ${result.stderr.slice(0, 300)}`,
  );
  return parseJsonFromStdout(result.stdout, "main daemon status");
}

export async function paseoVersion(env) {
  const result = await runRawCommand("paseo", ["--version"], { env, timeoutMs: 15_000 });
  assert(result.code === 0, `paseo --version failed: ${result.stderr.slice(0, 200)}`);
  return result.stdout.trim();
}

export function writeDaemonConfig({ home, listenPort, agentLogPath, gateDir }) {
  assertIsolatedHome(dirname(home), home);
  const config = {
    version: 1,
    daemon: { listen: `127.0.0.1:${listenPort}`, relay: { enabled: false } },
    agents: {
      providers: {
        "forge-fake": {
          extends: "acp",
          label: "Forge Fake",
          command: [process.execPath, AGENT_SCRIPT, agentLogPath, gateDir],
        },
      },
    },
  };
  writeFileSync(join(home, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

export async function startIsolatedDaemon(helper, { mainPid, timeoutSeconds = 60 }) {
  const result = await helper.runPaseo(["daemon", "start", "--timeout", String(timeoutSeconds)], {
    timeoutMs: 90_000,
  });
  assert(
    result.code === 0,
    `isolated daemon start failed (exit ${result.code}): ${result.stderr.slice(0, 600)} ${result.stdout.slice(0, 300)}`,
  );
  const status = await daemonStatus(helper);
  assert(
    isSameOrInside(status.home, helper.tempRoot) &&
      canonicalPath(status.home) === canonicalPath(helper.home),
    `daemon status home ${status.home} is not our isolated home ${helper.home}`,
  );
  assert(
    typeof status.pid === "number" && status.pid > 0,
    `daemon status missing pid: ${JSON.stringify(status)}`,
  );
  assert(
    status.pid !== mainPid,
    `daemon status pid ${status.pid} equals the main daemon pid ${mainPid}`,
  );
  assert(
    status.listen === `127.0.0.1:${helper.daemonPort}` ||
      status.configuredListen === `127.0.0.1:${helper.daemonPort}`,
    `daemon status listen ${status.listen} / configuredListen ${status.configuredListen} is not our port ${helper.daemonPort}`,
  );
  return status;
}

export async function daemonStatus(helper) {
  const result = await helper.runPaseo(["daemon", "status", "--json"], { timeoutMs: 30_000 });
  assert(
    result.code === 0,
    `isolated daemon status failed (exit ${result.code}): ${result.stderr.slice(0, 300)}`,
  );
  return parseJsonFromStdout(result.stdout, "isolated daemon status");
}

export async function stopIsolatedDaemon(helper) {
  try {
    return await helper.runPaseo(["daemon", "stop", "--timeout", "15"], { timeoutMs: 30_000 });
  } catch (error) {
    return { code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export async function listDaemonAgents(helper) {
  const result = await helper.runPaseo(["ls", "-a", "--json"], { host: true, timeoutMs: 30_000 });
  assert(
    result.code === 0,
    `isolated daemon ls failed (exit ${result.code}): ${result.stderr.slice(0, 400)} ${result.stdout.slice(0, 300)}`,
  );
  const parsed = parseJsonFromStdout(result.stdout, "daemon ls");
  const rows = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.agents)
      ? parsed.agents
      : null;
  assert(Array.isArray(rows), `unexpected daemon ls JSON: ${result.stdout.slice(0, 300)}`);
  return rows.map((row) => ({
    id: row.id,
    status: row.status ?? null,
    createdAt: row.createdAt ?? null,
    lastUserMessageAt: row.lastUserMessageAt ?? null,
    workspaceId: row.workspaceId ?? null,
  }));
}

export async function deleteDaemonAgent(helper, agentId) {
  const result = await helper.runPaseo(["delete", agentId, "--json"], {
    host: true,
    timeoutMs: 30_000,
  });
  assert(
    result.code === 0,
    `isolated daemon delete ${agentId} failed (exit ${result.code}): ${result.stderr.slice(0, 400)} ${result.stdout.slice(0, 300)}`,
  );
  return result;
}

export async function hubStatus(helper) {
  const result = await helper.runPaseo(["hub", "status", "--json"], { timeoutMs: 30_000 });
  assert(
    result.code === 0,
    `isolated hub status failed (exit ${result.code}): ${result.stderr.slice(0, 400)} ${result.stdout.slice(0, 300)}`,
  );
  return normalizeHubStatus(parseJsonFromStdout(result.stdout, "hub status"));
}

export async function hubConnect(helper, origin, pairingKey) {
  return helper.runPaseo(
    ["hub", "connect", origin, "--api-key", pairingKey, "--permission", "hub.execute", "--json"],
    { timeoutMs: 90_000 },
  );
}

export async function hubDisconnect(helper) {
  try {
    return await helper.runPaseo(["hub", "disconnect", "--json"], { timeoutMs: 30_000 });
  } catch (error) {
    return { code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

export function isPortFree(port) {
  return new Promise((resolvePromise) => {
    import("node:net").then(({ createServer }) => {
      const server = createServer();
      server.once("error", () => resolvePromise(false));
      server.listen(port, "127.0.0.1", () => {
        server.close(() => resolvePromise(true));
      });
    });
  });
}

export async function waitForPidGone(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isPidAlive(pid);
}

export function readAgentLogPids(logPath) {
  if (!existsSync(logPath)) return [];
  const pids = new Set();
  try {
    for (const line of readFileSync(logPath, "utf8").split(/\r?\n/u)) {
      if (line.trim() === "") continue;
      try {
        const entry = JSON.parse(line);
        if (Number.isInteger(entry.pid)) pids.add(entry.pid);
      } catch {
        // ignore partial line
      }
    }
  } catch {
    // ignore
  }
  return [...pids];
}

export function removeTempRoot(tempRoot) {
  assert(
    typeof tempRoot === "string" && tempRoot.startsWith("/tmp/forge-faults-"),
    `refusing to remove unexpected temp root ${tempRoot}`,
  );
  rmSync(tempRoot, { recursive: true, force: true });
}
