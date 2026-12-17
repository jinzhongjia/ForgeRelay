// Real-daemon fault-proxy e2e (issue #36, `pnpm e2e:faults`).
//
// One invocation creates a fresh /tmp/forge-faults-XXXXXX temp root, free
// ports, an isolated real Paseo daemon (never ~/.paseo or port 6767), a fake
// ACP agent, a fake GitHub API, `wrangler dev --local` and a fault-injecting
// HTTP/WebSocket proxy. PUBLIC_URL is the proxy origin so daemon, agent MCP
// calls and panel requests all flow through the proxy.
//
// Run: pnpm e2e:faults [-- --only <1..6>] [-- --keep]

import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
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
  waitForHealth,
} from "./lib.mjs";
import { HubFaultProxy } from "./fault-proxy.mjs";
import {
  createPaseoHelper,
  createTempRoot,
  deleteDaemonAgent,
  hubConnect,
  hubDisconnect,
  hubStatus,
  isPidAlive,
  isPortFree,
  listDaemonAgents,
  normalizeHubStatus,
  paseoVersion,
  readAgentLogPids,
  readMainDaemonStatus,
  removeTempRoot,
  runRawCommand,
  startIsolatedDaemon,
  stopIsolatedDaemon,
  writeDaemonConfig,
} from "./isolated-daemon.mjs";

const TESTED_PASEO_VERSION = "0.21.5";
const RUN_WAIT_MS = 180_000;
const RPC_RESEND_WAIT_MS = 90_000;
const CONNECT_WAIT_MS = 90_000;
const STABILITY_MS = 3000;
const TERMINAL_RUN_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "rejected",
  "cancelled",
]);

const state = {
  dirs: null,
  helper: null,
  proxy: null,
  fake: null,
  wrangler: null,
  logs: [],
  secrets: null,
  ports: null,
  hadDevVars: false,
  previousDevVars: null,
  devVarsTouched: false,
  daemonAttempted: false,
  daemonStarted: false,
  daemonPid: null,
  mainPidBefore: null,
  mainConfigPath: join(homedir(), ".paseo", "config.json"),
  mainConfigHashBefore: null,
  mainCaptured: false,
  keep: false,
};

function sha256File(path) {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseArgs(argv) {
  let only = null;
  let keep = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      continue;
    } else if (arg === "--keep") {
      keep = true;
    } else if (arg === "--only") {
      only = Number(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--only=")) {
      only = Number(arg.slice("--only=".length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (only !== null && (!Number.isInteger(only) || only < 1 || only > 6)) {
    throw new Error("--only expects a scenario number 1..6");
  }
  return { only, keep };
}

function sleepMs(ms) {
  return sleep(ms);
}

async function pollUntil(fn, timeoutMs, label, intervalMs = 200) {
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
    await sleepMs(intervalMs);
  }
  throw new Error(
    `timed out waiting for ${label}` +
      `${lastError ? ` (last error: ${lastError.message})` : ""}` +
      `${lastValue !== undefined ? ` (last value: ${JSON.stringify(lastValue)?.slice(0, 250)})` : ""}`,
  );
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function allocatePorts(count) {
  const ports = [];
  while (ports.length < count) {
    const port = await freePort();
    if (port === 6767 || ports.includes(port)) continue;
    ports.push(port);
  }
  return ports;
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

async function stopWranglerGroup(child) {
  if (!child?.pid) return;
  const pid = child.pid;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && groupAlive(pid)) await sleepMs(100);
  if (groupAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
    await sleepMs(500);
  }
  try {
    if (child.exitCode === null) child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

async function waitForPortFree(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortFree(port)) return true;
    await sleepMs(100);
  }
  return isPortFree(port);
}

function parseJsonFromStdout(stdout, label) {
  const firstArray = stdout.indexOf("[");
  const firstObject = stdout.indexOf("{");
  const starts = [firstArray, firstObject].filter((i) => i >= 0);
  assert(starts.length > 0, `${label}: no JSON in output: ${stdout.slice(0, 300)}`);
  return JSON.parse(stdout.slice(Math.min(...starts)));
}

function createSecrets(ports) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return {
    webhookSecret: randomBytes(32).toString("hex"),
    pepper: randomBytes(32).toString("hex"),
    completionSecret: randomBytes(32).toString("hex"),
    setupToken: randomBytes(32).toString("hex"),
    password: "e2e-forge-password-42!",
    privateKeyPem,
    proxyOrigin: `http://127.0.0.1:${ports.proxy}`,
    workerOrigin: `http://127.0.0.1:${ports.worker}`,
  };
}

function devVarsContent(secrets, fakePort) {
  return [
    `WEBHOOK_SECRET=${secrets.webhookSecret}`,
    `PEPPER=${secrets.pepper}`,
    `COMPLETION_SECRET=${secrets.completionSecret}`,
    `GITHUB_APP_ID=1`,
    `GITHUB_APP_PRIVATE_KEY=${JSON.stringify(secrets.privateKeyPem)}`,
    `GITHUB_API_BASE=http://127.0.0.1:${fakePort}`,
    `SETUP_TOKEN=${secrets.setupToken}`,
    `PUBLIC_URL=${secrets.proxyOrigin}`,
    ``,
  ].join("\n");
}

async function startWorker(secrets) {
  const child = startWrangler(state.ports.worker, state.dirs.workerState, state.logs, {
    vars: { SETUP_TOKEN: secrets.setupToken },
    processGroup: true,
  });
  state.wrangler = child;
  await waitForHealth(secrets.proxyOrigin, child, state.logs);
  return child;
}

async function stopWorkerForRestart() {
  const child = state.wrangler;
  state.wrangler = null;
  if (child) await stopWranglerGroup(child);
  await waitForPortFree(state.ports.worker, 10_000);
  assert(await isPortFree(state.ports.worker), "worker port still in use after stopping wrangler");
}

function gitEnv(dirs) {
  const env = { HOME: dirs.userhome, TMPDIR: dirs.tmpDir, LANG: process.env.LANG ?? "en_US.UTF-8" };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  return env;
}

async function initRepo(dirs) {
  const runGit = async (args) => {
    const result = await runRawCommand("git", args, {
      cwd: dirs.repo,
      env: gitEnv(dirs),
      timeoutMs: 30_000,
    });
    assert(
      result.code === 0,
      `git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.slice(0, 400)}`,
    );
  };
  await runGit(["init", "-q"]);
  writeFileSync(join(dirs.repo, "README.md"), "# forge faults e2e\n");
  await runGit(["add", "README.md"]);
  await runGit([
    "-c",
    "user.name=ForgeRelay Faults E2E",
    "-c",
    "user.email=forge-e2e@example.invalid",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  assert(existsSync(join(dirs.repo, ".git")), "fresh repo has no .git directory");
}

async function fetchDevices(origin, sessionCookie) {
  const response = await panelGetJson(origin, "/panel/api/devices", { cookie: sessionCookie });
  const text = await response.text();
  assert(response.ok, `devices API failed: ${response.status} ${text.slice(0, 300)}`);
  const body = JSON.parse(text);
  assert(Array.isArray(body.devices), `devices API shape unexpected: ${text.slice(0, 300)}`);
  return body.devices;
}

function buildConfigYaml(slug, repoDir) {
  return [
    `repo: tester/repo`,
    `environments:`,
    `  - name: box`,
    `    kind: daemon`,
    `    daemon: ${slug}`,
    `    cwd: ${repoDir}`,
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
    `        agent: { provider: forge-fake, mode: default }`,
    `        title: "Fault proxy e2e"`,
    `        prompt:`,
    `          - text: |-`,
    `              Please carry out this task: \${{ paseo.prompt }}`,
    ``,
  ].join("\n");
}

async function postWebhook(ctx, issueNumber, directive) {
  const deliveryId = randomUUID();
  const commentId = 7000 + issueNumber;
  const commentBody = `@forge please do it\nFAULT_INSTRUCTION: ${directive}`;
  const rawPayload = JSON.stringify({
    action: "created",
    issue: {
      number: issueNumber,
      title: `Faults e2e issue ${issueNumber}`,
      body: "Fault proxy e2e",
      html_url: `https://github.com/tester/repo/issues/${issueNumber}`,
      user: { login: "tester" },
      author_association: "OWNER",
      labels: [],
    },
    comment: {
      id: commentId,
      body: commentBody,
      html_url: `https://github.com/tester/repo/issues/${issueNumber}#issuecomment-${commentId}`,
      user: { login: "tester" },
      author_association: "OWNER",
    },
    repository: { id: 100, full_name: "tester/repo" },
    installation: { id: 1 },
    sender: { login: "tester", type: "User" },
  });
  const signature = `sha256=${createHmac("sha256", ctx.webhookSecret).update(rawPayload, "utf8").digest("hex")}`;
  const response = await fetch(`${ctx.origin}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issue_comment",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signature,
    },
    body: rawPayload,
  });
  const text = await response.text();
  assert(response.ok, `webhook POST failed: ${response.status} ${text.slice(0, 300)}`);
  const parsed = JSON.parse(text);
  assert(
    parsed.ok === true && parsed.status === "accepted",
    `unexpected webhook response: ${text}`,
  );
}

async function waitForNewExecutionId(ctx, knownExecutions, timeoutMs = 30_000) {
  return pollUntil(
    () => {
      const fresh = ctx.proxy.executionIds().find((id) => !knownExecutions.has(id));
      return fresh ?? null;
    },
    timeoutMs,
    "new execution id at the proxy",
    100,
  );
}

function readAgentLog(logPath) {
  if (!existsSync(logPath)) return [];
  const entries = [];
  for (const line of readFileSync(logPath, "utf8").split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // ignore partial line
    }
  }
  return entries;
}

function agentEvents(ctx, event, executionId) {
  return readAgentLog(ctx.dirs.agentLogPath).filter(
    (entry) => entry.event === event && entry.executionId === executionId,
  );
}

async function assertFakePromptCount(ctx, executionId, expected) {
  const prompts = agentEvents(ctx, "prompt_received", executionId);
  assert(
    prompts.length === expected,
    `fake agent logged ${prompts.length} prompt(s) for execution ${executionId}, expected ${expected}`,
  );
}

async function waitForAgentGate(ctx, executionId, timeoutMs = 60_000) {
  await pollUntil(
    () => agentEvents(ctx, "waiting_gate", executionId).length >= 1,
    timeoutMs,
    `fake agent waiting at gate for ${executionId}`,
    100,
  );
}

function releaseGate(ctx, issueNumber) {
  writeFileSync(join(ctx.dirs.gateDir, `issue-${issueNumber}`), "go\n");
}

async function fetchRuns(ctx) {
  const response = await panelGetJson(ctx.origin, "/panel/api/runs", { cookie: ctx.sessionCookie });
  const text = await response.text();
  assert(response.ok, `runs API failed: ${response.status} ${text.slice(0, 200)}`);
  const body = JSON.parse(text);
  assert(Array.isArray(body.runs), `runs API shape unexpected: ${text.slice(0, 300)}`);
  return body.runs;
}

async function fetchRunDetail(ctx, runId) {
  const response = await panelGetJson(ctx.origin, `/panel/api/runs/${encodeURIComponent(runId)}`, {
    cookie: ctx.sessionCookie,
  });
  const text = await response.text();
  assert(response.ok, `run detail API failed: ${response.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function waitForRunRunning(ctx, issueNumber, timeoutMs = 60_000) {
  return pollUntil(
    async () => {
      const rows = await fetchRuns(ctx);
      const row = rows.find((run) => run.itemNumber === issueNumber);
      if (!row) return null;
      const detail = await fetchRunDetail(ctx, row.id);
      return detail.executions?.some((execution) => execution.status === "running") ? detail : null;
    },
    timeoutMs,
    `run for issue ${issueNumber} execution running`,
    300,
  );
}

async function waitForRunSucceeded(ctx, issueNumber, timeoutMs = RUN_WAIT_MS) {
  const row = await pollUntil(
    async () => {
      const rows = await fetchRuns(ctx);
      const match = rows.find((run) => run.itemNumber === issueNumber);
      if (!match) return null;
      return TERMINAL_RUN_STATUSES.has(match.status) ? match : null;
    },
    timeoutMs,
    `run for issue ${issueNumber} terminal`,
    500,
  );
  assert(matchStatus(row) === "succeeded", `expected run succeeded, got ${row.status}`);
  const detail = await fetchRunDetail(ctx, row.id);
  assert(
    detail.run?.status === "succeeded",
    `expected run detail succeeded, got ${detail.run?.status}`,
  );
  return detail.run;
}

function matchStatus(row) {
  return row.status;
}

function commentsForIssue(ctx, issueNumber) {
  const pattern = new RegExp(`^/repos/tester/repo/issues/${issueNumber}/comments$`, "u");
  return ctx.fake.requests.filter(
    (request) => request.method === "POST" && pattern.test(request.path),
  );
}

function isCompletionComment(body) {
  return (
    typeof body === "string" &&
    body.includes("🤖 ForgeRelay · ✅ Completed") &&
    body.includes("<!-- forge:reply -->") &&
    !body.trimStart().startsWith("Execution failed:")
  );
}

async function waitForCompletionComment(ctx, issueNumber, timeoutMs = 30_000) {
  await pollUntil(
    () =>
      commentsForIssue(ctx, issueNumber).some((request) => isCompletionComment(request.body?.body)),
    timeoutMs,
    `completion comment on issue ${issueNumber}`,
    250,
  );
  assertExactlyOneCompletionComment(ctx, issueNumber);
}

function assertExactlyOneCompletionComment(ctx, issueNumber) {
  const comments = commentsForIssue(ctx, issueNumber);
  assert(
    comments.length === 1,
    `expected exactly 1 comment on issue ${issueNumber}, got ${comments.length}`,
  );
  assert(
    isCompletionComment(comments[0].body?.body),
    `comment on issue ${issueNumber} is not a successful completion comment: ${String(
      comments[0].body?.body,
    ).slice(0, 200)}`,
  );
}

async function assertAgentIdsDelta(ctx, baselineIds, expectedIds) {
  const expectedSorted = [...expectedIds].sort();
  const result = await pollUntil(
    async () => {
      const agents = await listDaemonAgents(ctx.helper);
      const newIds = agents
        .filter((agent) => !baselineIds.has(agent.id))
        .map((agent) => agent.id)
        .sort();
      if (newIds.length < expectedSorted.length) return null;
      return { agents, newIds };
    },
    15_000,
    `daemon agents delta ${expectedSorted.length}`,
    250,
  );
  assert(
    result.newIds.length === expectedSorted.length &&
      result.newIds.every((id, index) => id === expectedSorted[index]),
    `daemon agents mismatch: expected new ${JSON.stringify(expectedSorted)}, got ${JSON.stringify(
      result.newIds,
    )} (all daemon agents ${JSON.stringify(result.agents.map((agent) => agent.id))})`,
  );
  return result;
}

async function assertProxyAndFakeConsistency(ctx, executionId, expectedAgentCount) {
  const uniqueAgentIds = [...new Set(ctx.proxy.agentIdsSeen(executionId))];
  assert(
    uniqueAgentIds.length === expectedAgentCount,
    `proxy saw ${uniqueAgentIds.length} agent id(s) for ${executionId}, expected ${expectedAgentCount}: ${JSON.stringify(
      uniqueAgentIds,
    )}`,
  );
  await assertFakePromptCount(ctx, executionId, 1);
  const promptIds = ctx.proxy.promptMessageIds(executionId);
  assert(promptIds.length >= 1, `proxy saw no prompt sends for ${executionId}`);
  assert(
    promptIds.every((id) => id === executionId),
    `prompt messageIds ${JSON.stringify(promptIds)} must equal executionId ${executionId}`,
  );
  return uniqueAgentIds;
}

async function assertStableFor(ms, check) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await check();
    await sleepMs(250);
  }
  await check();
}

function isAgentCreatedResponse(message) {
  return (
    message &&
    message.type === "status" &&
    message.payload &&
    message.payload.status === "agent_created"
  );
}

function isSendMessageResponse(message) {
  return message && message.type === "send_agent_message_response";
}

function executionIdFromCreateMessage(message) {
  const url = message?.config?.mcpServers?.hub?.url;
  if (typeof url !== "string") return null;
  try {
    const match = /\/agent-executions\/([^/]+)\//u.exec(new URL(url).pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

async function scenario1(ctx, { issueNumber, baselineIds, knownExecutions }) {
  const drop = ctx.proxy.armDropResponse("create-response-lost", isAgentCreatedResponse, {
    disconnect: false,
  });
  try {
    await postWebhook(ctx, issueNumber, "finish-now");
    const executionId = await waitForNewExecutionId(ctx, knownExecutions);
    await withTimeout(drop.fired, 60_000, "create response drop fault");
    assert(drop.count() === 1, `create response drop fault fired ${drop.count()} times`);
    await pollUntil(
      () => ctx.proxy.createRequestKeys(executionId).length >= 2,
      RPC_RESEND_WAIT_MS,
      "resent create_agent_request after RPC timeout",
      500,
    );
    const keys = ctx.proxy.createRequestKeys(executionId);
    assert(
      keys.length >= 2 && new Set(keys).size === 1,
      `expected resent create with the SAME idempotencyKey, got ${JSON.stringify(keys)}`,
    );
    await waitForRunSucceeded(ctx, issueNumber);
    await waitForCompletionComment(ctx, issueNumber);
    const uniqueAgentIds = await assertProxyAndFakeConsistency(ctx, executionId, 1);
    await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
    await assertStableFor(STABILITY_MS, async () => {
      await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
      assertExactlyOneCompletionComment(ctx, issueNumber);
    });
  } finally {
    drop.remove();
  }
}

async function scenario2(ctx, { issueNumber, baselineIds, knownExecutions }) {
  const connectionsBefore = ctx.proxy.connectionCount();
  const refuse = ctx.proxy.armRefuseReconnects();
  const drop = ctx.proxy.armDropResponse(
    "create-response-lost-disconnect",
    isAgentCreatedResponse,
    {
      disconnect: true,
    },
  );
  try {
    await postWebhook(ctx, issueNumber, "finish-now");
    const executionId = await waitForNewExecutionId(ctx, knownExecutions);
    await withTimeout(drop.fired, 60_000, "create response drop + disconnect fault");
    assert(drop.count() === 1, `create drop fault fired ${drop.count()} times`);
    await withTimeout(refuse.fired, 60_000, "refused reconnect fault");
    assert(refuse.count() >= 1, `refused reconnect fault count ${refuse.count()}`);
    assert(ctx.proxy.refusedReconnectCount() >= 1, "proxy refused no reconnects");
    ctx.proxy.allowReconnects();
    await pollUntil(
      () => ctx.proxy.connectionCount() > connectionsBefore,
      CONNECT_WAIT_MS,
      "daemon reconnect after refused window",
      300,
    );
    await pollUntil(
      () => ctx.proxy.createRequestKeys(executionId).length >= 2,
      RPC_RESEND_WAIT_MS,
      "resent create_agent_request after reconnect",
      500,
    );
    const keys = ctx.proxy.createRequestKeys(executionId);
    assert(
      keys.length >= 2 && new Set(keys).size === 1,
      `expected resent create with the SAME idempotencyKey, got ${JSON.stringify(keys)}`,
    );
    await waitForRunSucceeded(ctx, issueNumber);
    await waitForCompletionComment(ctx, issueNumber);
    const uniqueAgentIds = await assertProxyAndFakeConsistency(ctx, executionId, 1);
    const generations = ctx.proxy.connectionGenerations(executionId);
    assert(
      generations.length >= 2,
      `expected execution ${executionId} on >=2 connections, saw generations ${JSON.stringify(generations)}`,
    );
    await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
    await assertStableFor(STABILITY_MS, async () => {
      await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
      assertExactlyOneCompletionComment(ctx, issueNumber);
    });
  } finally {
    drop.remove();
    ctx.proxy.allowReconnects();
  }
}

async function scenario3(ctx, { issueNumber, baselineIds, knownExecutions }) {
  const drop = ctx.proxy.armDropResponse("prompt-response-lost", isSendMessageResponse);
  try {
    await postWebhook(ctx, issueNumber, `wait-gate:issue-${issueNumber}`);
    const executionId = await waitForNewExecutionId(ctx, knownExecutions);
    await pollUntil(
      () => ctx.proxy.promptMessageIds(executionId).length >= 1,
      60_000,
      "first prompt send",
      200,
    );
    await withTimeout(drop.fired, 60_000, "send_agent_message response drop fault");
    assert(drop.count() === 1, `prompt response drop fault fired ${drop.count()} times`);
    await waitForAgentGate(ctx, executionId);
    // The daemon reports agent_update(status=running) before it answers the
    // prompt, so the execution is already running here. The Hub must still
    // resend: running alone does not prove that the prompt was delivered.
    await pollUntil(
      () => ctx.proxy.promptMessageIds(executionId).length >= 2,
      RPC_RESEND_WAIT_MS,
      "resent prompt with the same messageId",
      500,
    );
    const messageIds = ctx.proxy.promptMessageIds(executionId);
    assert(
      messageIds.length >= 2 && new Set(messageIds).size === 1 && messageIds[0] === executionId,
      `expected prompt resends with the same messageId ${executionId}, got ${JSON.stringify(messageIds)}`,
    );
    await assertFakePromptCount(ctx, executionId, 1);
    releaseGate(ctx, issueNumber);
    await waitForRunSucceeded(ctx, issueNumber);
    await waitForCompletionComment(ctx, issueNumber);
    const uniqueAgentIds = await assertProxyAndFakeConsistency(ctx, executionId, 1);
    await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
    await assertFakePromptCount(ctx, executionId, 1);
    await assertStableFor(STABILITY_MS, async () => {
      await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
      assertExactlyOneCompletionComment(ctx, issueNumber);
      await assertFakePromptCount(ctx, executionId, 1);
    });
  } finally {
    drop.remove();
  }
}

async function scenario4(ctx, { issueNumber, baselineIds, knownExecutions }) {
  await postWebhook(ctx, issueNumber, `wait-gate:issue-${issueNumber}`);
  const executionId = await waitForNewExecutionId(ctx, knownExecutions);
  await pollUntil(
    () => ctx.proxy.promptMessageIds(executionId).length >= 1,
    60_000,
    "prompt send before worker restart",
    200,
  );
  await waitForAgentGate(ctx, executionId);
  await waitForRunRunning(ctx, issueNumber);
  const connectionsBefore = ctx.proxy.connectionCount();
  await stopWorkerForRestart();
  await startWorker(ctx.secrets);
  await pollUntil(
    () => ctx.proxy.connectionCount() > connectionsBefore,
    CONNECT_WAIT_MS,
    "daemon reconnect after worker restart",
    500,
  );
  await pollUntil(
    async () => {
      const status = await hubStatus(ctx.helper).catch(() => null);
      return status?.state === "connected" && status.hubOrigin === ctx.origin ? true : null;
    },
    60_000,
    "hub connected after worker restart",
    500,
  );
  releaseGate(ctx, issueNumber);
  await waitForRunSucceeded(ctx, issueNumber);
  await waitForCompletionComment(ctx, issueNumber);
  const uniqueAgentIds = await assertProxyAndFakeConsistency(ctx, executionId, 1);
  const promptIds = ctx.proxy.promptMessageIds(executionId);
  assert(
    promptIds.length === 1,
    `expected 1 prompt send across worker restart, got ${promptIds.length}: ${JSON.stringify(promptIds)}`,
  );
  await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
  await assertFakePromptCount(ctx, executionId, 1);
  await assertStableFor(STABILITY_MS, async () => {
    await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
    assertExactlyOneCompletionComment(ctx, issueNumber);
    await assertFakePromptCount(ctx, executionId, 1);
  });
}

async function scenario5(ctx, { issueNumber, baselineIds, knownExecutions }) {
  await postWebhook(ctx, issueNumber, `wait-gate:issue-${issueNumber}`);
  const executionId = await waitForNewExecutionId(ctx, knownExecutions);
  await pollUntil(
    () => ctx.proxy.promptMessageIds(executionId).length >= 1,
    60_000,
    "prompt send before disconnect",
    200,
  );
  await waitForAgentGate(ctx, executionId);
  await waitForRunRunning(ctx, issueNumber);
  const connectionsBefore = ctx.proxy.connectionCount();
  const disconnect = ctx.proxy.disconnectNow();
  await withTimeout(disconnect.fired, 5000, "disconnect-now fault");
  assert(disconnect.count() === 1, `disconnect-now fault count ${disconnect.count()}`);
  assert(ctx.proxy.disconnectCount() >= 1, "disconnect counter did not increment");
  await pollUntil(
    () => ctx.proxy.connectionCount() > connectionsBefore,
    CONNECT_WAIT_MS,
    "daemon reconnect after short disconnect",
    500,
  );
  await pollUntil(
    async () => {
      const status = await hubStatus(ctx.helper).catch(() => null);
      return status?.state === "connected" && status.hubOrigin === ctx.origin ? true : null;
    },
    60_000,
    "hub connected after short disconnect",
    500,
  );
  releaseGate(ctx, issueNumber);
  await waitForRunSucceeded(ctx, issueNumber);
  await waitForCompletionComment(ctx, issueNumber);
  const uniqueAgentIds = await assertProxyAndFakeConsistency(ctx, executionId, 1);
  const promptIds = ctx.proxy.promptMessageIds(executionId);
  assert(
    promptIds.length === 1,
    `expected 1 prompt send across short disconnect, got ${promptIds.length}: ${JSON.stringify(promptIds)}`,
  );
  await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
  await assertFakePromptCount(ctx, executionId, 1);
  await assertStableFor(STABILITY_MS, async () => {
    await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
    assertExactlyOneCompletionComment(ctx, issueNumber);
    await assertFakePromptCount(ctx, executionId, 1);
  });
}

async function scenario6(ctx, { issueNumber, baselineIds, knownExecutions }) {
  const drop = ctx.proxy.armDropResponse("create-response-lost-negative", isAgentCreatedResponse, {
    disconnect: false,
  });
  const createCounts = new Map();
  const hook = ctx.proxy.installHubHook("mutate-resent-create-key", (message) => {
    if (message?.type !== "create_agent_request") return false;
    const executionId = executionIdFromCreateMessage(message);
    if (!executionId) return false;
    const count = (createCounts.get(executionId) ?? 0) + 1;
    createCounts.set(executionId, count);
    if (count < 2 || typeof message.idempotencyKey !== "string") return false;
    const suffix = ":fault-negative-control";
    if (!message.idempotencyKey.endsWith(suffix)) {
      // Mutate ONLY the hub->daemon idempotencyKey of the resent create.
      // The Hub still matches its own pending requestId and receives a valid
      // agent_created response, so the run/comment stay valid; the daemon
      // treats the resent create as a new agent -> 2 agents.
      message.idempotencyKey = `${message.idempotencyKey}${suffix}`;
    }
    return true;
  });
  try {
    await postWebhook(ctx, issueNumber, "finish-now");
    const executionId = await waitForNewExecutionId(ctx, knownExecutions);
    await withTimeout(drop.fired, 60_000, "create response drop fault (negative control)");
    assert(drop.count() === 1, `create drop fault fired ${drop.count()} times`);
    await pollUntil(
      () => ctx.proxy.createRequestKeys(executionId).length >= 2,
      RPC_RESEND_WAIT_MS,
      "resent create_agent_request (negative control)",
      500,
    );
    const keys = ctx.proxy.createRequestKeys(executionId);
    assert(
      keys.length >= 2 && new Set(keys).size >= 2,
      `expected resent create with a DIFFERENT idempotencyKey, got ${JSON.stringify(keys)}`,
    );
    await withTimeout(hook.fired, 5000, "hub mutation hook fault");
    assert(hook.count >= 1, `hub mutation hook fired ${hook.count} times`);
    await waitForRunSucceeded(ctx, issueNumber);
    await waitForCompletionComment(ctx, issueNumber);
    const uniqueAgentIds = await assertProxyAndFakeConsistency(ctx, executionId, 2);
    assert(
      uniqueAgentIds.length === 2,
      `expected 2 distinct agent ids for scenario 6, got ${JSON.stringify(uniqueAgentIds)}`,
    );
    await assertAgentIdsDelta(ctx, baselineIds, uniqueAgentIds);
    const extraAgentId = uniqueAgentIds[0];
    const keptAgentId = uniqueAgentIds[1];
    await deleteDaemonAgent(ctx.helper, extraAgentId);
    await assertAgentIdsDelta(ctx, baselineIds, [keptAgentId]);
    await assertStableFor(STABILITY_MS, async () => {
      await assertAgentIdsDelta(ctx, baselineIds, [keptAgentId]);
      assertExactlyOneCompletionComment(ctx, issueNumber);
    });
  } finally {
    hook.remove();
    drop.remove();
  }
}

const SCENARIOS = [
  { number: 1, name: "create response lost, connection kept", run: scenario1 },
  {
    number: 2,
    name: "create response lost + disconnect, reconnect refused briefly",
    run: scenario2,
  },
  { number: 3, name: "prompt delivered, response lost", run: scenario3 },
  { number: 4, name: "worker restarted during execution", run: scenario4 },
  { number: 5, name: "short disconnect during execution", run: scenario5 },
  { number: 6, name: "negative control: mutated resent idempotencyKey", run: scenario6 },
];

// ---------------------------------------------------------------------------
// cleanup
// ---------------------------------------------------------------------------

async function doCleanup() {
  const failures = [];
  const note = (message) => failures.push(message);

  if (state.helper && state.daemonAttempted && state.daemonStarted) {
    try {
      const result = await hubDisconnect(state.helper);
      if (result && result.code !== 0 && !String(result.stderr).includes("not connected")) {
        note(`hub disconnect exited ${result.code}: ${String(result.stderr).slice(0, 200)}`);
      }
    } catch (error) {
      note(`hub disconnect failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (state.helper && state.daemonAttempted) {
    const result = await stopIsolatedDaemon(state.helper);
    if (result && result.code !== 0) {
      note(`daemon stop exited ${result.code}: ${String(result.stderr).slice(0, 200)}`);
    }
    if (state.daemonPid) {
      const gone = await waitForPidGoneOrKill(state.daemonPid);
      if (!gone) note(`isolated daemon pid ${state.daemonPid} is still alive after cleanup`);
    }
  }
  if (state.dirs) {
    for (const pid of readAgentLogPids(state.dirs.agentLogPath)) {
      if (!isPidAlive(pid)) continue;
      const command = await runRawCommand("ps", ["-p", String(pid), "-o", "command="], {
        env: process.env,
        timeoutMs: 5000,
      });
      if (!command.stdout.includes("fake-acp-agent.mjs")) continue;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
      if (!(await waitForPidGoneOrKill(pid))) note(`fake agent pid ${pid} is still alive`);
    }
  }
  if (state.wrangler) {
    const child = state.wrangler;
    state.wrangler = null;
    await stopWranglerGroup(child);
  }
  if (state.proxy) {
    try {
      await state.proxy.stop();
    } catch (error) {
      note(`proxy stop failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    state.proxy = null;
  }
  if (state.fake) {
    const server = state.fake.server;
    state.fake = null;
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise((resolvePromise) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolvePromise();
        }
      }, 2000);
      server.close(() => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolvePromise();
        }
      });
    });
  }
  if (state.devVarsTouched) {
    try {
      if (state.hadDevVars) writeFileSync(DEV_VARS, state.previousDevVars);
      else if (existsSync(DEV_VARS)) rmSync(DEV_VARS, { force: true });
      state.devVarsTouched = false;
    } catch (error) {
      note(`restore .dev.vars failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (state.ports) {
    for (const [name, port] of Object.entries(state.ports)) {
      if (!Number.isInteger(port)) continue;
      const free = await waitForPortFree(port, 5000);
      if (!free) note(`port ${name}=${port} is still in use after cleanup`);
    }
  }
  if (state.mainCaptured) {
    try {
      const mainAfter = await readMainDaemonStatus();
      if (mainAfter.pid !== state.mainPidBefore) {
        note(`SAFETY: main daemon pid changed ${state.mainPidBefore} -> ${mainAfter.pid}`);
      }
      const hashAfter = sha256File(state.mainConfigPath);
      if (hashAfter !== state.mainConfigHashBefore) {
        note(
          `SAFETY: ~/.paseo/config.json hash changed ${state.mainConfigHashBefore} -> ${hashAfter}`,
        );
      }
    } catch (error) {
      note(`SAFETY: main daemon/config verification failed: ${error.message}`);
    }
  }
  if (state.dirs) {
    if (state.keep) {
      console.log(`keeping temp root: ${state.dirs.tempRoot}`);
    } else {
      try {
        removeTempRoot(state.dirs.tempRoot);
      } catch (error) {
        note(`temp root removal failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return failures;
}

async function waitForPidGoneOrKill(pid) {
  if (!isPidAlive(pid)) return true;
  if (await waitForPidGone(pid, 5000)) return true;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
  if (await waitForPidGone(pid, 3000)) return true;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
  return waitForPidGone(pid, 2000);
}

async function waitForPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleepMs(100);
  }
  return !isPidAlive(pid);
}

let cleanupPromise = null;
function runCleanup() {
  if (cleanupPromise === null) cleanupPromise = doCleanup();
  return cleanupPromise;
}

let signalCleanupStarted = false;
async function handleSignal(signal, exitCode) {
  if (signalCleanupStarted) {
    process.exit(exitCode);
    return;
  }
  signalCleanupStarted = true;
  console.error(`\nreceived ${signal}; cleaning up isolated resources...`);
  try {
    const failures = await runCleanup();
    for (const failure of failures) console.error(`CLEANUP FAIL ${failure}`);
  } catch (error) {
    console.error(`cleanup error: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(exitCode);
}

process.on("SIGINT", () => {
  void handleSignal("SIGINT", 130);
});
process.on("SIGTERM", () => {
  void handleSignal("SIGTERM", 143);
});
process.on("uncaughtException", (error) => {
  console.error(`uncaught exception: ${error?.stack ?? String(error)}`);
  void handleSignal("uncaughtException", 1);
});
process.on("unhandledRejection", (reason) => {
  console.error(`unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`);
  void handleSignal("unhandledRejection", 1);
});

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  state.keep = args.keep;

  // Capture the main daemon identity and config hash before touching anything.
  const mainBefore = await readMainDaemonStatus();
  assert(
    typeof mainBefore.pid === "number" && mainBefore.pid > 0,
    `main daemon status did not report a pid: ${JSON.stringify(mainBefore)}`,
  );
  state.mainPidBefore = mainBefore.pid;
  state.mainConfigHashBefore = sha256File(state.mainConfigPath);
  state.mainCaptured = true;

  state.dirs = createTempRoot();
  const [workerPort, proxyPort, daemonPort] = await allocatePorts(3);
  state.ports = { worker: workerPort, proxy: proxyPort, daemon: daemonPort, fakeGithub: null };
  state.helper = createPaseoHelper({
    tempRoot: state.dirs.tempRoot,
    home: state.dirs.home,
    userhome: state.dirs.userhome,
    tmpDir: state.dirs.tmpDir,
    daemonPort,
  });
  writeDaemonConfig({
    home: state.dirs.home,
    listenPort: daemonPort,
    agentLogPath: state.dirs.agentLogPath,
    gateDir: state.dirs.gateDir,
  });
  state.daemonAttempted = true;
  const daemonInfo = await startIsolatedDaemon(state.helper, {
    mainPid: mainBefore.pid,
    timeoutSeconds: 60,
  });
  state.daemonStarted = true;
  state.daemonPid = daemonInfo.pid;

  const version = await paseoVersion(state.helper.env);
  console.log(`Paseo version: ${version} (tested: ${TESTED_PASEO_VERSION})`);
  if (version !== TESTED_PASEO_VERSION) {
    console.warn(
      `WARNING: installed Paseo ${version} differs from TESTED_PASEO_VERSION ${TESTED_PASEO_VERSION}`,
    );
  }

  const secrets = createSecrets(state.ports);
  state.secrets = secrets;
  state.fake = await startFakeGitHub();
  state.ports.fakeGithub = state.fake.port;
  state.hadDevVars = existsSync(DEV_VARS);
  state.previousDevVars = state.hadDevVars ? readFileSync(DEV_VARS, "utf8") : null;
  state.devVarsTouched = true;
  writeFileSync(DEV_VARS, devVarsContent(secrets, state.fake.port));
  state.proxy = await HubFaultProxy.start(secrets.workerOrigin, proxyPort);
  await startWorker(secrets);

  const setup = await setupFirstAccount(secrets.proxyOrigin, {
    setupToken: secrets.setupToken,
    password: secrets.password,
  });
  const sessionCookie = setup.sessionCookie;
  assert(sessionCookie.startsWith("forge_session="), "setup returned no local session cookie");
  await initRepo(state.dirs);

  const pairingResponse = await panelPostJson(
    secrets.proxyOrigin,
    "/panel/api/devices/pairing-keys",
    { execute: true },
    { cookie: sessionCookie },
  );
  const pairingText = await pairingResponse.text();
  assert(
    pairingResponse.ok,
    `pairing-key POST failed: ${pairingResponse.status} ${pairingText.slice(0, 300)}`,
  );
  const pairing = JSON.parse(pairingText);
  assert(
    typeof pairing.key === "string" && pairing.key.length >= 10,
    `pairing-key response carried no key: ${pairingText.slice(0, 300)}`,
  );

  const connect = await hubConnect(state.helper, secrets.proxyOrigin, pairing.key);
  assert(
    connect.code === 0,
    `paseo hub connect failed (exit ${connect.code}): ${connect.stderr.slice(0, 600)} ${connect.stdout.slice(0, 300)}`,
  );
  const connectStatus = normalizeHubStatus(parseJsonFromStdout(connect.stdout, "hub connect"));
  assert(
    connectStatus.hubOrigin === secrets.proxyOrigin,
    `expected hub origin ${secrets.proxyOrigin}, got ${JSON.stringify(connectStatus.hubOrigin)}`,
  );
  const enrolled = await pollUntil(
    async () => {
      const status = await hubStatus(state.helper).catch(() => null);
      if (status?.state !== "connected" || status.hubOrigin !== secrets.proxyOrigin) return null;
      const devices = await fetchDevices(secrets.proxyOrigin, sessionCookie).catch(() => []);
      const row = devices.find(
        (device) =>
          device.connected === true && typeof device.slug === "string" && device.slug !== "",
      );
      return row ? { slug: row.slug, id: row.id } : null;
    },
    60_000,
    "isolated daemon connected to hub via proxy",
    1000,
  );
  const slug = enrolled.slug;
  // Scenarios are independent: keep a failing/stuck scenario from blocking a
  // later one behind the default device concurrency limit of 1.
  const maxConcurrentResponse = await panelPostJson(
    secrets.proxyOrigin,
    `/panel/api/devices/${encodeURIComponent(enrolled.id)}/max-concurrent`,
    { value: 10 },
    { cookie: sessionCookie },
  );
  const maxConcurrentText = await maxConcurrentResponse.text();
  assert(
    maxConcurrentResponse.ok,
    `set max-concurrent failed: ${maxConcurrentResponse.status} ${maxConcurrentText.slice(0, 300)}`,
  );

  const saveResponse = await panelPostJson(
    secrets.proxyOrigin,
    "/panel/api/configs/save",
    {
      yaml: buildConfigYaml(slug, state.dirs.repo),
      baseVersion: null,
      note: "fault-proxy e2e",
    },
    { cookie: sessionCookie },
  );
  const saveText = await saveResponse.text();
  assert(saveResponse.ok, `config save failed: ${saveResponse.status} ${saveText.slice(0, 1000)}`);
  const saved = JSON.parse(saveText);
  assert(saved.ok === true, `unexpected config save response: ${saveText.slice(0, 300)}`);

  const ctx = {
    dirs: state.dirs,
    helper: state.helper,
    proxy: state.proxy,
    fake: state.fake,
    origin: secrets.proxyOrigin,
    workerOrigin: secrets.workerOrigin,
    workerPort,
    logs: state.logs,
    sessionCookie,
    webhookSecret: secrets.webhookSecret,
    secrets,
  };

  const selected =
    args.only === null ? SCENARIOS : SCENARIOS.filter((scenario) => scenario.number === args.only);
  const results = [];
  for (const scenario of selected) {
    const startedAt = Date.now();
    try {
      const baseline = await listDaemonAgents(ctx.helper);
      const baselineIds = new Set(baseline.map((agent) => agent.id));
      const knownExecutions = new Set(ctx.proxy.executionIds());
      await scenario.run(ctx, {
        issueNumber: scenario.number,
        baselineIds,
        knownExecutions,
      });
      const duration = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`PASS scenario ${scenario.number} (${scenario.name}) — ${duration}s`);
      results.push({ number: scenario.number, ok: true, duration });
    } catch (error) {
      const duration = ((Date.now() - startedAt) / 1000).toFixed(1);
      const detail = error instanceof Error ? error.message : String(error);
      console.log(`FAIL scenario ${scenario.number} (${scenario.name}) — ${duration}s — ${detail}`);
      console.log("--- fault proxy redacted timeline ---");
      console.log(ctx.proxy.formatTimeline());
      console.log("--- end timeline ---");
      results.push({ number: scenario.number, ok: false, duration, detail });
    }
  }

  const cleanupFailures = await runCleanup();
  for (const failure of cleanupFailures) {
    console.log(`FAIL cleanup — ${failure}`);
  }
  const failed = results.filter((result) => !result.ok).length;
  const passed = results.length - failed;
  const ok = failed === 0 && cleanupFailures.length === 0;
  console.log(`\nE2E FAULTS ${ok ? "PASS" : "FAIL"} (${passed}/${results.length} scenarios)`);
  if (!ok) process.exitCode = 1;
}

await main().catch(async (error) => {
  console.error(`faults harness error: ${error instanceof Error ? error.stack : String(error)}`);
  const failures = await runCleanup();
  for (const failure of failures) console.error(`FAIL cleanup — ${failure}`);
  process.exitCode = 1;
});
