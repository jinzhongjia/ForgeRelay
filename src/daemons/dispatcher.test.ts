import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import type { Dispatcher } from "./types";
import { createDispatcher } from "./dispatcher";
import { createEnrollmentToken, handleEnroll } from "./enrollment";
import { acceptSession, handleFrame } from "./session";
import { sendCreateAgentRequest } from "./rpc";
import { saveConfig } from "../config/store";
import { putPromptPartial } from "../config/partials-store";
import { hashPromptPartialContent } from "../config/partials";
import { base64urlEncode, sha256Bytes } from "../security/crypto";
import { deriveCompletionToken } from "../executions/completion";
import { compatibilityFingerprint } from "../executions/sessions";
import { RERUN_FAILED_CI_INSTRUCTION } from "../executions/prompt";
import { deriveGitHubCredentialToken } from "../executions/github-credential";
import { handleMcp } from "../executions/mcp";
import { formatHubComment } from "../hub/comment-format";

const CREDENTIAL = "daemon-secret-1";

function installDispatcher(ctx: TestContext): Dispatcher {
  const dispatcher = createDispatcher();
  (ctx as unknown as { dispatcher: Dispatcher }).dispatcher = dispatcher;
  return dispatcher;
}

async function enrollDaemon(ctx: TestContext): Promise<string> {
  const { token } = await createEnrollmentToken(ctx);
  const daemonId = ctx.uuid();
  const response = await handleEnroll(
    ctx,
    new Request("https://hub.test/api/daemons/enroll", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        daemonId,
        idempotencyKey: ctx.uuid(),
        hostname: "linux-box",
        serverId: ctx.uuid(),
        credentialVerifier: base64urlEncode(await sha256Bytes(CREDENTIAL)),
        permissions: ["hub.execute"],
      }),
    }),
  );
  expect(response.status).toBe(200);
  return daemonId;
}

/** Enroll + accept a session (generation known, socket registered, no server_info yet). */
async function openSession(ctx: TestContext): Promise<{ daemonId: string; generation: number }> {
  const daemonId = await enrollDaemon(ctx);
  const { generation } = acceptSession(ctx, daemonId);
  ctx.fakes.sockets.setConnected(daemonId, generation);
  return { daemonId, generation };
}

async function sendServerInfo(
  ctx: TestContext,
  daemonId: string,
  generation: number,
): Promise<void> {
  await handleFrame(
    ctx,
    daemonId,
    generation,
    JSON.stringify({
      type: "session",
      message: {
        type: "status",
        payload: {
          status: "server_info",
          permissions: ["hub.execute"],
          features: { hubAgentRpc: true, agentRequestReceipts: true },
        },
      },
    }),
  );
}

interface ConfigYamlOptions {
  ciRerun?: boolean;
  ciTrigger?: boolean;
  continuation?: Record<string, unknown>;
}

function configYaml(secondStep = false, options: ConfigYamlOptions = {}): string {
  return [
    "repo: owner/repo",
    "environments:",
    "  - name: linux",
    "    kind: daemon",
    "    daemon: linux-box",
    "    cwd: /src/repo",
    '    worktree: { mode: branch-off, newBranch: "forge/${{ event.number }}" }',
    "triggers:",
    "  - name: fix",
    options.ciTrigger === true
      ? "    on: github.pull_request_ci_failed"
      : "    on: github.issue_comment_created",
    "    max_runtime: 2h",
    options.ciTrigger === true
      ? "    filters: { from_users: [me] }"
      : '    filters: { pattern: "@forge", from_users: [me] }',
    "    routing: { input: device, candidates: [linux], default: linux, auto: { enabled: false } }",
    "    steps:",
    "      - id: fix",
    '        environment: "${{ routing.environment }}"',
    "        max_runtime: 1h",
    "        idle_timeout: 5m",
    "        startup_timeout: 30m",
    "        agent: { provider: claude, model: m1 }",
    ...(options.continuation !== undefined
      ? [`        continuation: ${JSON.stringify(options.continuation)}`]
      : []),
    ...(options.ciRerun === true ? ["        rerun_failed_ci: true"] : []),
    '        title: "Fix #${{ event.number }}"',
    "        prompt:",
    '          - text: "Do it: ${{ paseo.prompt }} in ${{ event.repo }}; CI ${{ event.workflow_name }} ${{ event.workflow_run_id }} ${{ event.workflow_run_url }} attempt ${{ event.workflow_run_attempt }} sha ${{ event.head_sha }}"',
    "        github: { permissions: { contents: write, issues: write } }",
    ...(secondStep
      ? [
          "      - id: verify",
          "        environment: linux",
          "        max_runtime: 30m",
          "        idle_timeout: 5m",
          "        startup_timeout: 30m",
          "        agent: { provider: claude }",
          '        title: "Verify"',
          '        prompt: [{ text: "Verify ${{ event.number }}" }]',
        ]
      : []),
    "",
  ].join("\n");
}

function seedProject(
  ctx: TestContext,
  secondStep = false,
  options: ConfigYamlOptions = {},
): { projectId: string; version: number } {
  const result = saveConfig(
    { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
    { yaml: configYaml(secondStep, options), author: "test", baseVersion: null },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("seed config failed");
  return { projectId: result.projectId, version: result.version };
}

interface SeedRunOptions {
  runId?: string;
  steps?: Array<{ stepId: string; executionId: string }>;
  createdOffsetMs?: number;
  waitingForDaemonId?: string | null;
  triggerName?: string;
}

function seedRun(
  ctx: TestContext,
  project: { projectId: string; version: number },
  options: SeedRunOptions = {},
): string {
  const runId = options.runId ?? "run-1";
  const steps = options.steps ?? [{ stepId: "fix", executionId: "exec-1" }];
  const now = ctx.now() + (options.createdOffsetMs ?? 0);
  ctx.sql.run(
    "INSERT INTO receipts (id, delivery_id, event_name, payload, status, received_at) VALUES (?, ?, 'issue_comment', '{}', 'processed', ?)",
    `receipt-${runId}`,
    `delivery-${runId}`,
    now,
  );
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, " +
      "installation_id, item_number, comment_id, inputs, prompt, context, queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'accepted', 'owner/repo', 42, 7, 100, '{}', 'fix it please', ?, 0, ?, ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    project.projectId,
    project.version,
    options.triggerName ?? "fix",
    JSON.stringify({
      repo: "owner/repo",
      number: 7,
      title: "Path bug",
      url: "https://github.test/issues/7",
      actor: "me",
      headSha: "abc123",
      workflowName: "CI",
      workflowRunId: 987654321,
      workflowRunUrl: "https://github.test/actions/runs/987654321",
      workflowRunAttempt: 2,
      labels: [],
      body: "it broke",
      isPullRequest: false,
      contextText: "issue context",
    }),
    now + 30 * 60_000,
    now + 2 * 3_600_000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO routing_decisions (run_id, source, environment, daemon_slug, created_at) VALUES (?, 'default', 'linux', 'linux-box', ?)",
    runId,
    now,
  );
  steps.forEach((step, ordinal) => {
    ctx.sql.run(
      "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      `${runId}/step-${ordinal}`,
      runId,
      ordinal,
      step.stepId,
      step.executionId,
      now,
      now,
    );
  });
  ctx.sql.run(
    "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?)",
    runId,
    now,
    options.waitingForDaemonId === undefined ? null : options.waitingForDaemonId,
  );
  return runId;
}

function checkoutPrYaml(): string {
  return [
    "repo: owner/repo",
    "environments:",
    "  - name: linux",
    "    kind: daemon",
    "    daemon: linux-box",
    "    cwd: /src/repo",
    '    worktree: { mode: checkout-pr, prNumber: "${{ event.number }}" }',
    "triggers:",
    "  - name: fix",
    "    on: github.pull_request_created",
    "    max_runtime: 2h",
    "    filters: { from_users: [me] }",
    "    steps:",
    "      - id: fix",
    "        environment: linux",
    "        max_runtime: 1h",
    "        idle_timeout: 5m",
    "        startup_timeout: 30m",
    "        agent: { provider: claude, model: m1, mode: bypassPermissions }",
    "        prompt:",
    '          - text: "Review PR ${{ event.number }}"',
    "",
  ].join("\n");
}

function seedCheckoutPrProject(ctx: TestContext): { projectId: string; version: number } {
  const result = saveConfig(
    { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
    { yaml: checkoutPrYaml(), author: "test", baseVersion: null },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("seed checkout-pr config failed");
  return { projectId: result.projectId, version: result.version };
}

/** Rewrite a seeded run's event number (context + item_number column). */
function setRunEventNumber(ctx: TestContext, runId: string, value: unknown): void {
  const row = ctx.sql.one<{ context: string }>(
    "SELECT context FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (row === undefined) throw new Error(`run ${runId} missing`);
  const context = JSON.parse(row.context) as Record<string, unknown>;
  if (value === undefined) {
    delete context["number"];
  } else {
    context["number"] = value;
  }
  const itemNumber = typeof value === "number" ? value : null;
  ctx.sql.run(
    "UPDATE trigger_runs SET context = ?, item_number = ? WHERE id = ?",
    JSON.stringify(context),
    itemNumber,
    runId,
  );
}

function frames(ctx: TestContext, daemonId: string): Array<Record<string, unknown>> {
  return ctx.fakes.sockets
    .framesFor(daemonId)
    .map((frame) => JSON.parse(frame) as Record<string, unknown>);
}

function messageOf(frame: Record<string, unknown>): Record<string, unknown> {
  return frame["message"] as Record<string, unknown>;
}

function pendingByKind(
  ctx: TestContext,
  executionId: string,
  kind: string,
  status = "sent",
): string {
  const row = ctx.sql.one<{ request_id: string }>(
    "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = ? AND status = ? ORDER BY created_at DESC, request_id DESC LIMIT 1",
    executionId,
    kind,
    status,
  );
  if (row === undefined) throw new Error(`no pending ${kind} rpc for ${executionId}`);
  return row.request_id;
}

async function daemonSend(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  message: unknown,
): Promise<void> {
  await handleFrame(ctx, daemonId, generation, JSON.stringify({ type: "session", message }));
}

/** Reply to one pending watch RPC (fetch_agents / timeline / fetch_agent). */
async function replyWatchKind(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  executionId: string,
  kind: string,
  agentId = "agent-1",
): Promise<void> {
  const requestId = pendingByKind(ctx, executionId, kind);
  await daemonSend(ctx, daemonId, generation, {
    type: `${kind}_response`,
    payload: {
      requestId,
      accepted: true,
      ...(kind === "fetch_agent"
        ? { agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" } }
        : {}),
    },
  });
}

/**
 * Answer the F4 watch sequence (fetch_agents -> timeline subscription ->
 * fetch_agent snapshot) until the prompt has been sent.
 */
async function driveWatch(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  executionId: string,
  agentId = "agent-1",
): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    let progressed = false;
    for (const kind of ["fetch_agents", "timeline_subscription", "fetch_agent"]) {
      try {
        pendingByKind(ctx, executionId, kind);
      } catch {
        continue;
      }
      await replyWatchKind(ctx, daemonId, generation, executionId, kind, agentId);
      progressed = true;
      break;
    }
    if (!progressed) return;
  }
}

async function respondCreateOk(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  executionId: string,
  agentId = "agent-1",
): Promise<void> {
  const requestId = pendingByKind(ctx, executionId, "create_agent");
  await daemonSend(ctx, daemonId, generation, {
    type: "status",
    payload: {
      requestId,
      status: "agent_created",
      accepted: true,
      agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" },
    },
  });
  // F4: the hub now runs the watch/subscribe sequence before the prompt.
  await driveWatch(ctx, daemonId, generation, executionId, agentId);
}

async function respondPromptOk(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  executionId: string,
): Promise<void> {
  const requestId = pendingByKind(ctx, executionId, "send_agent_message");
  await daemonSend(ctx, daemonId, generation, {
    type: "send_agent_message_response",
    payload: { requestId, accepted: true },
  });
}

async function mcpFinish(
  ctx: TestContext,
  executionId: string,
  summary: string,
  status: "succeeded" | "failed" = "succeeded",
): Promise<Response> {
  const token = await deriveCompletionToken(ctx.secrets.completionSecret, executionId);
  return handleMcp(
    ctx,
    executionId,
    new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "finish_execution", arguments: { status, summary } },
      }),
    }),
  );
}

async function agentUpdate(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  agentId: string,
  status: string,
): Promise<void> {
  await daemonSend(ctx, daemonId, generation, {
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: { id: agentId, workspaceId: `ws-${agentId}`, status },
    },
  });
}

interface ExecutionDbRow {
  status: string;
  agent_id: string | null;
  workspace_id: string | null;
  summary: string | null;
  error: string | null;
  launch_intent: string;
  idle_deadline_at: number | null;
}

function executionRow(ctx: TestContext, executionId: string): ExecutionDbRow {
  const row = ctx.sql.one<ExecutionDbRow>(
    "SELECT status, agent_id, workspace_id, summary, error, launch_intent, idle_deadline_at FROM executions WHERE id = ?",
    executionId,
  );
  if (row === undefined) throw new Error(`execution ${executionId} missing`);
  return row;
}

async function agentStream(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  agentId: string,
  eventType: string,
): Promise<void> {
  await daemonSend(ctx, daemonId, generation, {
    type: "agent_stream",
    payload: { agentId, event: { type: eventType } },
  });
}

function framesOfType(
  ctx: TestContext,
  daemonId: string,
  type: string,
): Array<Record<string, unknown>> {
  return frames(ctx, daemonId)
    .map(messageOf)
    .filter((m) => m["type"] === type);
}

function runStatus(ctx: TestContext, runId: string): string {
  const row = ctx.sql.one<{ status: string; error: string | null }>(
    "SELECT status, error FROM trigger_runs WHERE id = ?",
    runId,
  );
  if (row === undefined) throw new Error(`run ${runId} missing`);
  return row.status;
}

function githubComments(ctx: TestContext): string[] {
  return ctx.fakes.github.calls
    .filter((call) => call.method === "createComment")
    .map((call) => call.args[3] as string);
}

describe("dispatcher", () => {
  it("tryDispatch returns offline and creates nothing when the daemon is not connected", async () => {
    const ctx = makeTestContext();
    installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    void generation;
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    const outcome = await ctx.dispatcher.tryDispatch(ctx, "run-1");
    expect(outcome).toBe("offline");
    expect(ctx.sql.one("SELECT id FROM executions")).toBeUndefined();
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
    expect(
      ctx.sql.one<{ run_id: string }>("SELECT run_id FROM wakeups WHERE run_id = 'run-1'"),
    ).toBeDefined();
  });

  it("dispatches a waiting run on server_info (onConnected) with the upstream create_agent shape", async () => {
    const ctx = makeTestContext();
    installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });

    // Persist-before-send: at the moment the transport is asked to send,
    // the pending_rpcs row must already exist with status 'sent'.
    let rowSeenAtSend = false;
    const fakeSend = ctx.fakes.sockets.send.bind(ctx.fakes.sockets);
    ctx.sockets.send = (id: string, frame: string): boolean => {
      const parsed = JSON.parse(frame) as { message?: { requestId?: string } };
      const requestId = parsed.message?.requestId;
      if (requestId !== undefined) {
        const row = ctx.sql.one<{ status: string }>(
          "SELECT status FROM pending_rpcs WHERE request_id = ?",
          requestId,
        );
        rowSeenAtSend = row?.status === "sent";
      }
      return fakeSend(id, frame);
    };

    await sendServerInfo(ctx, daemonId, generation);

    expect(rowSeenAtSend).toBe(true);
    expect(runStatus(ctx, "run-1")).toBe("running");
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = 'run-1'")).toBeUndefined();

    const sent = frames(ctx, daemonId);
    expect(sent).toHaveLength(1);
    const envelope = sent[0] as Record<string, unknown>;
    expect(envelope["type"]).toBe("session");
    const message = messageOf(envelope);
    expect(message["type"]).toBe("create_agent_request");
    expect(message["idempotencyKey"]).toBe("exec-1");
    expect(typeof message["requestId"]).toBe("string");
    const config = message["config"] as Record<string, unknown>;
    expect(config["provider"]).toBe("claude");
    expect(config["cwd"]).toBe("/src/repo");
    // F18: upstream agent title is static; the authored title goes to the
    // workspace via workspace.title.set after creation.
    expect(config["title"]).toBe("Hub agent");
    const mcp = (config["mcpServers"] as Record<string, Record<string, unknown>>)["hub"] as Record<
      string,
      unknown
    >;
    expect(mcp["type"]).toBe("http");
    expect(mcp["url"]).toBe("https://hub.test/agent-executions/exec-1/mcp");
    const completionToken = await deriveCompletionToken(ctx.secrets.completionSecret, "exec-1");
    expect((mcp["headers"] as Record<string, string>)["Authorization"]).toBe(
      `Bearer ${completionToken}`,
    );
    const toolPolicy = config["toolPolicy"] as { preapproved: Array<Record<string, unknown>> };
    expect(toolPolicy.preapproved).toContainEqual({
      kind: "mcp",
      server: "hub",
      tool: "reply",
    });
    expect(toolPolicy.preapproved).toContainEqual({
      kind: "mcp",
      server: "hub",
      tool: "finish_execution",
    });
    // Fix 4: background defaults to false (agent visible in the Paseo UI).
    expect(message["background"]).toBe(false);
    const env = message["env"] as Record<string, string>;
    expect(env["GH_TOKEN"]).toBe("test-installation-token");
    expect(env["GITHUB_TOKEN"]).toBe("test-installation-token");
    expect(message["worktree"]).toEqual({ mode: "branch-off", newBranch: "forge/7" });

    // Persisted rows never contain the plaintext tokens.
    const pendingRow = ctx.sql.one<{ payload: string }>(
      "SELECT payload FROM pending_rpcs WHERE execution_id = 'exec-1'",
    );
    expect(pendingRow?.payload).not.toContain("test-installation-token");
    expect(pendingRow?.payload).not.toContain(completionToken);
    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("spawning");
    expect(exec.launch_intent).not.toContain("test-installation-token");
    expect(JSON.parse(exec.launch_intent)["prompt"]).toContain("fix it please");

    const lease = ctx.sql.one<{ token_ciphertext: string; revoking: number }>(
      "SELECT token_ciphertext, revoking FROM token_leases WHERE execution_id = 'exec-1'",
    );
    expect(lease).toBeDefined();
    expect(lease?.token_ciphertext).not.toContain("test-installation-token");
    expect(lease?.revoking).toBe(0);

    const mint = ctx.fakes.github.calls.find((c) => c.method === "mintScopedToken");
    expect(mint?.args).toEqual([42, ["owner/repo"], { contents: "write", issues: "write" }]);
  });

  it("create_agent response sets agent_id and sends the prompt; prompt ack starts the execution", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    const exec = executionRow(ctx, "exec-1");
    expect(exec.agent_id).toBe("agent-1");
    expect(exec.workspace_id).toBe("ws-agent-1");

    // F4/F18 order: workspace title, then the watch sequence, then prompt.
    const sentTypes = frames(ctx, daemonId)
      .map(messageOf)
      .map((m) => m["type"]);
    expect(sentTypes).toEqual([
      "create_agent_request",
      "workspace.title.set.request",
      "fetch_agents_request",
      "agent.timeline.set_subscription.request",
      "fetch_agent_request",
      "send_agent_message_request",
    ]);
    const titleFrame = framesOfType(ctx, daemonId, "workspace.title.set.request")[0] as Record<
      string,
      unknown
    >;
    expect(titleFrame["workspaceId"]).toBe("ws-agent-1");
    expect(titleFrame["title"]).toBe("Fix #7");
    const fetchAgents = framesOfType(ctx, daemonId, "fetch_agents_request")[0] as Record<
      string,
      unknown
    >;
    expect(fetchAgents["includeBackground"]).toBe(true);
    expect(fetchAgents["subscribe"]).toEqual({ subscriptionId: "hub-continuation" });
    const timeline = framesOfType(
      ctx,
      daemonId,
      "agent.timeline.set_subscription.request",
    )[0] as Record<string, unknown>;
    expect(timeline["agentIds"]).toEqual(["agent-1"]);

    const sent = frames(ctx, daemonId).map(messageOf);
    const promptMessage = sent.find((m) => m["type"] === "send_agent_message_request");
    expect(promptMessage).toMatchObject({
      agentId: "agent-1",
      messageId: "exec-1",
      activeTurnBehavior: "steer",
    });
    expect(promptMessage?.["text"]).toContain("Do it: fix it please in owner/repo");
    expect(promptMessage?.["text"]).toContain(
      "CI CI 987654321 https://github.test/actions/runs/987654321 attempt 2 sha abc123",
    );
    // Fix 5: the delivered prompt carries the fixed Hub-tools instructions.
    expect(promptMessage?.["text"]).toContain(
      "You are running as a ForgeRelay Hub task for owner/repo#7",
    );
    expect(promptMessage?.["text"]).toContain(
      "Always respond in the same language as the user's request",
    );
    expect(promptMessage?.["text"]).toContain("must contain no AI or tool attribution");
    expect(promptMessage?.["text"]).toContain("`finish_execution`");
    expect(promptMessage?.["text"]).toContain("`reply`");

    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    expect(executionRow(ctx, "exec-1").status).toBe("running");
  });

  it("resends create_agent with the same idempotencyKey after an RPC timeout", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    const firstMessage = messageOf(frames(ctx, daemonId)[0] as Record<string, unknown>);
    const firstRequestId = firstMessage["requestId"];

    ctx.clock.advance(30_001);
    await dispatcher.runTimers(ctx);

    const old = ctx.sql.one<{ status: string }>(
      "SELECT status FROM pending_rpcs WHERE request_id = ?",
      firstRequestId as string,
    );
    expect(old?.status).toBe("timed_out");
    const sent = frames(ctx, daemonId).map(messageOf);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.["type"]).toBe("create_agent_request");
    expect(sent[1]?.["idempotencyKey"]).toBe("exec-1");
    expect(sent[1]?.["requestId"]).not.toBe(firstRequestId);
    expect(executionRow(ctx, "exec-1").status).toBe("spawning");
  });

  it("retries create_agent once without tool policy when the daemon rejects the policy", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const requestId = pendingByKind(ctx, "exec-1", "create_agent");
    await daemonSend(ctx, daemonId, generation, {
      type: "status",
      payload: {
        requestId,
        status: "agent_create_failed",
        errorCode: "unknown",
        error:
          "Provider 'claude' cannot preapprove exact MCP tools for unattended execution; pick another provider",
      },
    });

    const sent = frames(ctx, daemonId).map(messageOf);
    const retry = sent[sent.length - 1] as Record<string, unknown>;
    expect(retry["type"]).toBe("create_agent_request");
    expect(retry["idempotencyKey"]).toBe("exec-1:without-tool-policy");
    expect((retry["config"] as Record<string, unknown>)["toolPolicy"]).toBeUndefined();
    expect(executionRow(ctx, "exec-1").status).toBe("spawning");

    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-9");
    expect(executionRow(ctx, "exec-1").agent_id).toBe("agent-9");
  });

  it("fails the execution when create_agent is rejected for another reason", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const requestId = pendingByKind(ctx, "exec-1", "create_agent");
    await daemonSend(ctx, daemonId, generation, {
      type: "status",
      payload: { requestId, status: "agent_create_failed", errorCode: "unknown", error: "boom" },
    });

    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("failed");
    expect(exec.error).toBe("boom");
    expect(runStatus(ctx, "run-1")).toBe("failed");
    expect(githubComments(ctx)[0]).toContain("boom");
    expect(githubComments(ctx)[0]?.trimEnd().endsWith("<!-- forge:reply -->")).toBe(true);
  });

  it("agent_update running then idle arms the idle deadline but does NOT succeed; MCP finish_execution succeeds (F5)", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");

    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    expect(executionRow(ctx, "exec-1").idle_deadline_at).toBeNull();
    await agentUpdate(ctx, daemonId, generation, "agent-1", "idle");

    // Going idle must not complete the execution; it arms the deadline.
    let exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("running");
    expect(exec.idle_deadline_at).not.toBeNull();
    expect(exec.idle_deadline_at).toBeGreaterThan(ctx.now());
    expect(runStatus(ctx, "run-1")).toBe("running");
    expect(githubComments(ctx)).toEqual([]);

    // finish_execution (MCP) is the success path.
    const token = await deriveCompletionToken(ctx.secrets.completionSecret, "exec-1");
    const finish = await handleMcp(
      ctx,
      "exec-1",
      new Request("https://hub.test/agent-executions/exec-1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "finish_execution",
            arguments: { status: "succeeded", summary: "done via mcp" },
          },
        }),
      }),
    );
    expect(finish.status).toBe(200);

    exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("succeeded");
    expect(exec.summary).toBe("done via mcp");
    expect(runStatus(ctx, "run-1")).toBe("succeeded");
    const comments = githubComments(ctx);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("done via mcp");
    expect(comments[0]?.trimEnd().endsWith("<!-- forge:reply -->")).toBe(true);

    const lease = ctx.sql.one<{ revoking: number; next_attempt_at: number | null }>(
      "SELECT revoking, next_attempt_at FROM token_leases WHERE execution_id = 'exec-1'",
    );
    expect(lease?.revoking).toBe(1);
    expect(lease?.next_attempt_at).toBe(ctx.now());

    await dispatcher.runTimers(ctx);
    expect(ctx.fakes.github.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeUndefined();
  });

  it("max_concurrent=1 queues the second run and dispatches it when the first finishes", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      createdOffsetMs: 1,
      waitingForDaemonId: daemonId,
    });

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    expect(await dispatcher.tryDispatch(ctx, "run-2")).toBe("queued");
    expect(ctx.sql.one("SELECT id FROM executions WHERE id = 'exec-2'")).toBeUndefined();

    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    await agentUpdate(ctx, daemonId, generation, "agent-1", "idle");
    // Idle alone does not finish the run; finish_execution does.
    expect(runStatus(ctx, "run-1")).toBe("running");
    await mcpFinish(ctx, "exec-1", "first done");

    expect(runStatus(ctx, "run-1")).toBe("succeeded");
    expect(runStatus(ctx, "run-2")).toBe("running");
    expect(executionRow(ctx, "exec-2").status).toBe("spawning");
    const createKeys = frames(ctx, daemonId)
      .map(messageOf)
      .filter((m) => m["type"] === "create_agent_request")
      .map((m) => m["idempotencyKey"]);
    expect(createKeys).toEqual(["exec-1", "exec-2"]);
  });

  it("hard deadline fails the execution and the run", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    // Issue #29: seed INACTIVE (activity outside the 30 min window) —
    // a recently-created execution would otherwise be extended.
    ctx.sql.run(
      "UPDATE executions SET hard_deadline_at = ?, last_activity_at = ? WHERE id = 'exec-1'",
      ctx.now() + 1_000,
      ctx.now() - 31 * 60_000,
    );
    ctx.clock.advance(1_001);
    await dispatcher.runTimers(ctx);

    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("failed");
    expect(exec.error).toBe("step_hard_timeout");
    expect(runStatus(ctx, "run-1")).toBe("failed");
    expect(githubComments(ctx)[0]).toContain("step timed out");
    // The terminal execution released its lease and the same runTimers
    // pass revoked it.
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeUndefined();
    expect(ctx.fakes.github.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
  });

  it("issue #29: active agent (agent_update running) is extended at the hard deadline, run deadline raised too", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    const stamped = ctx.sql.one<{ last_activity_at: number | null }>(
      "SELECT last_activity_at FROM executions WHERE id = 'exec-1'",
    );
    expect(stamped?.last_activity_at).toBe(ctx.now());

    // Hard deadline passes while the agent was just active (and the
    // daemon socket state is irrelevant to the decision).
    ctx.sql.run(
      "UPDATE executions SET hard_deadline_at = ? WHERE id = 'exec-1'",
      ctx.now() + 1_000,
    );
    ctx.clock.advance(1_001);
    await dispatcher.runTimers(ctx);

    const exec = ctx.sql.one<{ status: string; hard_deadline_at: number }>(
      "SELECT status, hard_deadline_at FROM executions WHERE id = 'exec-1'",
    );
    expect(exec?.status).toBe("running");
    expect(exec?.hard_deadline_at).toBe(ctx.now() + 30 * 60_000);
    const run = ctx.sql.one<{ status: string; deadline_at: number }>(
      "SELECT status, deadline_at FROM trigger_runs WHERE id = 'run-1'",
    );
    expect(run?.status).toBe("running");
    expect(run?.deadline_at).toBeGreaterThanOrEqual(ctx.now() + 30 * 60_000);
    expect(ctx.fakes.logs.filter((l) => l.event === "execution.deadline_extended")).toHaveLength(1);
  });

  it("issue #29: second step gets its full max_runtime from its own dispatch, raising the run deadline", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx, true);
    seedRun(ctx, project, {
      waitingForDaemonId: daemonId,
      steps: [
        { stepId: "fix", executionId: "exec-1" },
        { stepId: "verify", executionId: "exec-2" },
      ],
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    // Simulate the run deadline being sooner than step 2's full runtime.
    ctx.sql.run(
      "UPDATE trigger_runs SET deadline_at = ? WHERE id = 'run-1'",
      ctx.now() + 10 * 60_000,
    );
    ctx.clock.advance(20 * 60_000);
    const dispatchedAt = ctx.now();
    const finish = await mcpFinish(ctx, "exec-1", "step one done");
    expect(finish.status).toBe(200);
    expect(executionRow(ctx, "exec-1").status).toBe("succeeded");

    // Step 2 (max_runtime 30m) gets its FULL time from now, not capped
    // by the old run deadline, and the run deadline is raised to match.
    const step2 = ctx.sql.one<{ hard_deadline_at: number }>(
      "SELECT hard_deadline_at FROM executions WHERE id = 'exec-2'",
    );
    expect(step2?.hard_deadline_at).toBe(dispatchedAt + 30 * 60_000);
    const run = ctx.sql.one<{ deadline_at: number }>(
      "SELECT deadline_at FROM trigger_runs WHERE id = 'run-1'",
    );
    expect(run?.deadline_at).toBe(dispatchedAt + 30 * 60_000);
  });

  it("progression: finishing step 1 via MCP dispatches step 2 on the same run", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx, true);
    seedRun(ctx, project, {
      waitingForDaemonId: daemonId,
      steps: [
        { stepId: "fix", executionId: "exec-1" },
        { stepId: "verify", executionId: "exec-2" },
      ],
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const token1 = await deriveCompletionToken(ctx.secrets.completionSecret, "exec-1");
    const finish1 = await handleMcp(
      ctx,
      "exec-1",
      new Request("https://hub.test/agent-executions/exec-1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "finish_execution",
            arguments: { status: "succeeded", summary: "fixed" },
          },
        }),
      }),
    );
    expect(finish1.status).toBe(200);
    expect(executionRow(ctx, "exec-1").status).toBe("succeeded");
    // No completion comment for an intermediate step; step 2 dispatched.
    expect(githubComments(ctx)).toEqual([]);
    expect(executionRow(ctx, "exec-2").status).toBe("spawning");
    expect(runStatus(ctx, "run-1")).toBe("running");

    const token2 = await deriveCompletionToken(ctx.secrets.completionSecret, "exec-2");
    const reply = await handleMcp(
      ctx,
      "exec-2",
      new Request("https://hub.test/agent-executions/exec-2/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "reply", arguments: { body: "verified locally" } },
        }),
      }),
    );
    expect(reply.status).toBe(200);
    expect(githubComments(ctx)).toEqual([
      formatHubComment("verified locally", {
        kind: "in_progress",
        runId: "run-1",
        executionId: "exec-2",
        publicUrl: ctx.publicUrl,
      }),
    ]);

    const finish2 = await handleMcp(
      ctx,
      "exec-2",
      new Request("https://hub.test/agent-executions/exec-2/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "finish_execution",
            arguments: { status: "succeeded", summary: "all verified" },
          },
        }),
      }),
    );
    expect(finish2.status).toBe(200);
    expect(runStatus(ctx, "run-1")).toBe("succeeded");
    const comments = githubComments(ctx);
    expect(comments[comments.length - 1]).toContain("all verified");
    expect(comments[comments.length - 1]?.trimEnd().endsWith("<!-- forge:reply -->")).toBe(true);
  });

  it("dispatches with background: true when the step configures it (Fix 4)", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);

    const yaml = configYaml(false).replace(
      "        startup_timeout: 30m\n",
      "        startup_timeout: 30m\n        background: true\n",
    );
    const saved = saveConfig(
      { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
      { yaml, author: "test", baseVersion: null },
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("seed config with background failed");
    seedRun(
      ctx,
      { projectId: saved.projectId, version: saved.version },
      { waitingForDaemonId: daemonId },
    );

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const message = messageOf(frames(ctx, daemonId)[0] as Record<string, unknown>);
    expect(message["type"]).toBe("create_agent_request");
    expect(message["background"]).toBe(true);
    const intent = JSON.parse(executionRow(ctx, "exec-1").launch_intent) as Record<string, unknown>;
    expect(intent["background"]).toBe(true);
  });

  it("F4: prompt is sent only after fetch_agents, timeline subscription and fetch_agent are answered; the idle snapshot starts nothing", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    // Manual create reply (no auto-drive): watch starts, prompt does not.
    const createRequestId = pendingByKind(ctx, "exec-1", "create_agent");
    await daemonSend(ctx, daemonId, generation, {
      type: "status",
      payload: {
        requestId: createRequestId,
        status: "agent_created",
        accepted: true,
        agent: { id: "agent-1", workspaceId: "ws-agent-1", status: "idle" },
      },
    });
    expect(framesOfType(ctx, daemonId, "fetch_agents_request")).toHaveLength(1);
    expect(framesOfType(ctx, daemonId, "send_agent_message_request")).toHaveLength(0);

    await replyWatchKind(ctx, daemonId, generation, "exec-1", "fetch_agents");
    expect(framesOfType(ctx, daemonId, "agent.timeline.set_subscription.request")).toHaveLength(1);
    expect(framesOfType(ctx, daemonId, "send_agent_message_request")).toHaveLength(0);

    await replyWatchKind(ctx, daemonId, generation, "exec-1", "timeline_subscription");
    expect(framesOfType(ctx, daemonId, "fetch_agent_request")).toHaveLength(1);
    expect(framesOfType(ctx, daemonId, "send_agent_message_request")).toHaveLength(0);

    // Snapshot says idle (pre-prompt state): must not arm or complete.
    await replyWatchKind(ctx, daemonId, generation, "exec-1", "fetch_agent");
    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("spawning");
    expect(exec.idle_deadline_at).toBeNull();
    expect(framesOfType(ctx, daemonId, "send_agent_message_request")).toHaveLength(1);
    // fetch_agents was sent exactly once for this session.
    expect(framesOfType(ctx, daemonId, "fetch_agents_request")).toHaveLength(1);
  });

  it("F4: reconnect (server_info on a new generation) re-subscribes for live executions without resending an acked prompt", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    const promptsBefore = framesOfType(ctx, daemonId, "send_agent_message_request").length;
    const fetchAgentsBefore = framesOfType(ctx, daemonId, "fetch_agents_request").length;

    // Reconnect: new session/generation, server_info accepted.
    const second = acceptSession(ctx, daemonId, { sessionProtocol: "session-v1" });
    ctx.fakes.sockets.setConnected(daemonId, second.generation);
    await sendServerInfo(ctx, daemonId, second.generation);

    expect(framesOfType(ctx, daemonId, "fetch_agents_request")).toHaveLength(fetchAgentsBefore + 1);
    await driveWatch(ctx, daemonId, second.generation, "exec-1");
    const timelines = framesOfType(ctx, daemonId, "agent.timeline.set_subscription.request");
    expect(timelines[timelines.length - 1]?.["agentIds"]).toEqual(["agent-1"]);
    // Prompt was already acked: no resend after the resubscribe completes.
    expect(framesOfType(ctx, daemonId, "send_agent_message_request")).toHaveLength(promptsBefore);
    expect(executionRow(ctx, "exec-1").status).toBe("running");
  });

  it.each(["running", "idle"])(
    "#36: resends an unacked prompt with the same messageId after a live %s update",
    async (status) => {
      const ctx = makeTestContext();
      const dispatcher = installDispatcher(ctx);
      const { daemonId, generation } = await openSession(ctx);
      await sendServerInfo(ctx, daemonId, generation);
      const project = seedProject(ctx);
      seedRun(ctx, project, { waitingForDaemonId: daemonId });
      expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
      await respondCreateOk(ctx, daemonId, generation, "exec-1");
      await driveWatch(ctx, daemonId, generation, "exec-1");
      const prompts = () => framesOfType(ctx, daemonId, "send_agent_message_request");
      expect(prompts()).toHaveLength(1);
      await agentUpdate(ctx, daemonId, generation, "agent-1", status);
      expect(executionRow(ctx, "exec-1").status).toBe("running");

      // RPC timeout on the same connection.
      ctx.clock.advance(30_001);
      await dispatcher.runTimers(ctx);
      expect(prompts()).toHaveLength(2);

      // Lost with the connection: resent once after the reconnect.
      const second = acceptSession(ctx, daemonId, { sessionProtocol: "session-v1" });
      ctx.fakes.sockets.setConnected(daemonId, second.generation);
      await sendServerInfo(ctx, daemonId, second.generation);
      await driveWatch(ctx, daemonId, second.generation, "exec-1");
      expect(prompts()).toHaveLength(3);
      expect(prompts().map((prompt) => prompt["messageId"])).toEqual([
        "exec-1",
        "exec-1",
        "exec-1",
      ]);
      expect(new Set(prompts().map((prompt) => prompt["text"])).size).toBe(1);

      // Acked: never sent again.
      await respondPromptOk(ctx, daemonId, second.generation, "exec-1");
      ctx.clock.advance(30_001);
      await dispatcher.runTimers(ctx);
      expect(prompts()).toHaveLength(3);
    },
  );

  it("F5: idle deadline expiry without finish_execution fails with step_idle_timeout", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    await agentUpdate(ctx, daemonId, generation, "agent-1", "idle");

    // idle_timeout in the seeded config is 5m.
    ctx.clock.advance(5 * 60_000 + 1);
    await dispatcher.runTimers(ctx);

    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("failed");
    expect(exec.error).toBe("step_idle_timeout");
    expect(runStatus(ctx, "run-1")).toBe("failed");
    const failure = githubComments(ctx)[0] ?? "";
    expect(failure).toContain("step idle timeout");
    expect(failure).toContain("❌ Failed");
    expect(failure).toContain("[run run-1](https://hub.test/panel/activity/run-1)");
    expect(failure.trimEnd().endsWith("<!-- forge:reply -->")).toBe(true);
  });

  it("F5: stream activity refreshes an armed idle deadline only; running clears it", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");

    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    expect(executionRow(ctx, "exec-1").idle_deadline_at).toBeNull();
    // Not armed: stream activity must not arm it.
    await agentStream(ctx, daemonId, generation, "agent-1", "timeline");
    expect(executionRow(ctx, "exec-1").idle_deadline_at).toBeNull();

    await agentUpdate(ctx, daemonId, generation, "agent-1", "idle");
    const armed = executionRow(ctx, "exec-1").idle_deadline_at;
    expect(armed).not.toBeNull();

    ctx.clock.advance(4 * 60_000);
    await agentStream(ctx, daemonId, generation, "agent-1", "timeline");
    const refreshed = executionRow(ctx, "exec-1").idle_deadline_at;
    expect(refreshed).not.toBeNull();
    expect(refreshed as number).toBeGreaterThan(armed as number);

    // Past the ORIGINAL deadline but not the refreshed one: still live.
    ctx.clock.advance(2 * 60_000);
    await dispatcher.runTimers(ctx);
    expect(executionRow(ctx, "exec-1").status).toBe("running");

    // Running again clears the deadline.
    await agentUpdate(ctx, daemonId, generation, "agent-1", "running");
    expect(executionRow(ctx, "exec-1").idle_deadline_at).toBeNull();
  });

  it("F3: next-step dispatch failure recreates the wakeup (+60s, run queued) and a later reconnect dispatches step 2", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx, true);
    seedRun(ctx, project, {
      waitingForDaemonId: daemonId,
      steps: [
        { stepId: "fix", executionId: "exec-1" },
        { stepId: "verify", executionId: "exec-2" },
      ],
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");

    // Daemon socket drops (DB still says connected): step-2 dispatch will
    // return "offline" when step 1 finishes via MCP.
    ctx.fakes.sockets.disconnect(daemonId);
    const finish = await mcpFinish(ctx, "exec-1", "step one done");
    expect(finish.status).toBe(200);
    expect(executionRow(ctx, "exec-1").status).toBe("succeeded");

    const wakeup = ctx.sql.one<{ available_at: number; waiting_for_daemon_id: string | null }>(
      "SELECT available_at, waiting_for_daemon_id FROM wakeups WHERE run_id = 'run-1'",
    );
    expect(wakeup?.waiting_for_daemon_id).toBe(daemonId);
    expect(wakeup?.available_at).toBe(ctx.now() + 60_000);
    expect(runStatus(ctx, "run-1")).toBe("queued");
    expect(ctx.sql.one("SELECT id FROM executions WHERE id = 'exec-2'")).toBeUndefined();

    // Socket back: the waiting wakeup dispatches step 2.
    ctx.fakes.sockets.setConnected(daemonId, generation);
    await dispatcher.onConnected(ctx, daemonId, generation);
    expect(executionRow(ctx, "exec-2").status).toBe("spawning");
    expect(runStatus(ctx, "run-1")).toBe("running");
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = 'run-1'")).toBeUndefined();
  });

  it("F3: run-deadline sweep times out an accepted run past deadline_at and comments exactly once", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId } = await openSession(ctx);
    void daemonId;
    const project = seedProject(ctx);
    seedRun(ctx, project, {});
    ctx.sql.run("UPDATE trigger_runs SET deadline_at = ? WHERE id = 'run-1'", ctx.now() - 1);

    await dispatcher.runTimers(ctx);
    const run = ctx.sql.one<{ status: string; error: string | null }>(
      "SELECT status, error FROM trigger_runs WHERE id = 'run-1'",
    );
    expect(run).toEqual({ status: "timed_out", error: "run_timeout" });
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = 'run-1'")).toBeUndefined();
    const timeoutComments = () => githubComments(ctx).filter((b) => b.includes("run timed out"));
    expect(timeoutComments()).toHaveLength(1);
    expect(timeoutComments()[0]).toContain("❌ Failed");
    expect(timeoutComments()[0]).toContain("[run run-1](https://hub.test/panel/activity/run-1)");
    expect(timeoutComments()[0]?.trimEnd().endsWith("<!-- forge:reply -->")).toBe(true);

    await dispatcher.runTimers(ctx);
    expect(timeoutComments()).toHaveLength(1);
  });

  it("#23: a due wakeup never parks a run whose step is executing", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    ctx.sql.run("UPDATE trigger_runs SET status = 'running' WHERE id = 'run-1'");
    ctx.sql.run(
      "INSERT OR REPLACE INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES ('run-1', ?, ?)",
      ctx.now(),
      daemonId,
    );
    await dispatcher.runTimers(ctx);
    expect(runStatus(ctx, "run-1")).toBe("running");
  });

  it("F3: run-deadline sweep fails the live execution and releases its lease, keeping timed_out", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");

    // Run deadline passes while the execution hard deadline is still ahead.
    ctx.sql.run("UPDATE trigger_runs SET deadline_at = ? WHERE id = 'run-1'", ctx.now() - 1);
    // Issue #29: keep the execution INACTIVE so the run sweep still
    // times it out (an active one would be extended instead).
    ctx.sql.run(
      "UPDATE executions SET hard_deadline_at = ?, last_activity_at = ? WHERE id = 'exec-1'",
      ctx.now() + 3_600_000,
      ctx.now() - 31 * 60_000,
    );
    await dispatcher.runTimers(ctx);

    const run = ctx.sql.one<{ status: string; error: string | null }>(
      "SELECT status, error FROM trigger_runs WHERE id = 'run-1'",
    );
    expect(run?.status).toBe("timed_out");
    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("failed");
    expect(exec.error).toBe("run_timeout");
    // The sweep fails the execution (releasing the lease); the same timer
    // pass's lease revocation then deletes the lease row.
    expect(ctx.fakes.github.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeUndefined();
    // Exactly one failure comment (the sweep's), not one per failure path.
    expect(githubComments(ctx).filter((b) => b.includes("run timed out"))).toHaveLength(1);
  });

  it("F7: concurrent dispatches for max_concurrent=1 produce exactly one dispatched and one queued", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      createdOffsetMs: 1,
      waitingForDaemonId: daemonId,
    });

    const outcomes = await Promise.all([
      dispatcher.tryDispatch(ctx, "run-1"),
      dispatcher.tryDispatch(ctx, "run-2"),
    ]);
    expect([...outcomes].sort()).toEqual(["dispatched", "queued"]);
    const count = ctx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM executions");
    expect(count?.n).toBe(1);
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toHaveLength(1);
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(1);
  });

  it("F8: daemon dropping during mint aborts without a lease or send and revokes the minted token", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });

    const fake = ctx.fakes.github;
    const originalMint = fake.mintScopedToken.bind(fake);
    fake.mintScopedToken = async (installationId, repos, permissions) => {
      const minted = await originalMint(installationId, repos, permissions);
      ctx.fakes.sockets.disconnect(daemonId);
      return minted;
    };

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("offline");
    expect(fake.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeUndefined();
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(0);
    // The un-sent claim is rolled back so a retry can re-mint cleanly.
    expect(ctx.sql.one("SELECT id FROM executions WHERE id = 'exec-1'")).toBeUndefined();
    const step = ctx.sql.one<{ status: string }>(
      "SELECT status FROM step_runs WHERE run_id = 'run-1'",
    );
    expect(step?.status).toBe("pending");

    // Socket back (mint no longer drops it): retry dispatches for real.
    fake.mintScopedToken = originalMint;
    ctx.fakes.sockets.setConnected(daemonId, generation);
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeDefined();
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(1);
  });

  it("F8: execution finishing during mint aborts as failed and revokes the minted token", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });

    const fake = ctx.fakes.github;
    const originalMint = fake.mintScopedToken.bind(fake);
    fake.mintScopedToken = async (installationId, repos, permissions) => {
      const minted = await originalMint(installationId, repos, permissions);
      ctx.sql.run("UPDATE executions SET status = 'failed', error = 'raced' WHERE id = 'exec-1'");
      return minted;
    };

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("failed");
    expect(fake.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeUndefined();
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(0);
  });

  it("R2: first execution's fetch_agents rejection does not stall the second execution's watch", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    ctx.sql.run("UPDATE daemons SET max_concurrent = 2 WHERE id = ?", daemonId);
    const project = seedProject(ctx);
    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      createdOffsetMs: 1,
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    expect(await dispatcher.tryDispatch(ctx, "run-2")).toBe("dispatched");

    // Manual create replies (no auto-drive): exec-1 starts the watch and
    // owns the in-flight fetch_agents; exec-2 defers behind it.
    for (const [executionId, agentId] of [
      ["exec-1", "agent-1"],
      ["exec-2", "agent-2"],
    ] as const) {
      const requestId = pendingByKind(ctx, executionId, "create_agent");
      await daemonSend(ctx, daemonId, generation, {
        type: "status",
        payload: {
          requestId,
          status: "agent_created",
          accepted: true,
          agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" },
        },
      });
    }
    expect(framesOfType(ctx, daemonId, "fetch_agents_request")).toHaveLength(1);
    expect(
      ctx.sql.one(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = 'exec-2' AND kind = 'fetch_agents' AND status = 'sent'",
      ),
    ).toBeUndefined();

    // The daemon rejects exec-1's fetch_agents.
    const fetchAgentsRequestId = pendingByKind(ctx, "exec-1", "fetch_agents");
    await daemonSend(ctx, daemonId, generation, {
      type: "rpc_error",
      payload: { requestId: fetchAgentsRequestId, error: "fetch_agents boom" },
    });

    expect(executionRow(ctx, "exec-1").status).toBe("failed");
    expect(executionRow(ctx, "exec-1").error).toBe("fetch_agents boom");
    // R2 fix: the deferred execution re-issues the step instead of stalling.
    const secondFetchAgents = framesOfType(ctx, daemonId, "fetch_agents_request");
    expect(secondFetchAgents).toHaveLength(2);
    expect(secondFetchAgents[1]?.["requestId"]).toBe(pendingByKind(ctx, "exec-2", "fetch_agents"));

    // The second execution still gets its full watch sequence and prompt.
    await driveWatch(ctx, daemonId, generation, "exec-2", "agent-2");
    const prompts = framesOfType(ctx, daemonId, "send_agent_message_request");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ agentId: "agent-2", messageId: "exec-2" });
    await respondPromptOk(ctx, daemonId, generation, "exec-2");
    expect(executionRow(ctx, "exec-2").status).toBe("running");
  });

  it("R3: second create on the same connection re-sends the timeline subscription with the new agent id", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      createdOffsetMs: 1,
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    await mcpFinish(ctx, "exec-1", "first done");
    expect(executionRow(ctx, "exec-2").status).toBe("spawning");
    expect(framesOfType(ctx, daemonId, "fetch_agents_request")).toHaveLength(1);
    expect(framesOfType(ctx, daemonId, "agent.timeline.set_subscription.request")).toHaveLength(1);

    // Second create on the SAME generation: fetch_agents stays once per
    // generation, but the timeline subscription is re-sent (R3) and must
    // contain the newly created agent id.
    await respondCreateOk(ctx, daemonId, generation, "exec-2", "agent-2");
    expect(framesOfType(ctx, daemonId, "fetch_agents_request")).toHaveLength(1);
    const timelines = framesOfType(ctx, daemonId, "agent.timeline.set_subscription.request");
    expect(timelines).toHaveLength(2);
    expect(timelines[1]?.["agentIds"]).toContain("agent-2");
    const prompts = framesOfType(ctx, daemonId, "send_agent_message_request");
    expect(prompts[prompts.length - 1]).toMatchObject({
      agentId: "agent-2",
      messageId: "exec-2",
    });
  });

  it("R4: run timing out during the mint await aborts with no create frame and revokes the minted token", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });

    const fake = ctx.fakes.github;
    const originalMint = fake.mintScopedToken.bind(fake);
    fake.mintScopedToken = async (installationId, repos, permissions) => {
      const minted = await originalMint(installationId, repos, permissions);
      ctx.sql.run(
        "UPDATE trigger_runs SET status = 'timed_out', error = 'run_timeout' WHERE id = 'run-1'",
      );
      return minted;
    };

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("failed");
    expect(fake.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
    expect(
      ctx.sql.one("SELECT execution_id FROM token_leases WHERE execution_id = 'exec-1'"),
    ).toBeUndefined();
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(0);
    expect(runStatus(ctx, "run-1")).toBe("timed_out");
  });

  it("R4: sendCreateAgentRequest re-validates after its awaits — run timed out meanwhile revokes the lease token and sends nothing", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(1);

    // Start a resend; it awaits lease decrypt + completion derivation.
    // Flip the run to timed_out synchronously, before those awaits resolve.
    const pending = sendCreateAgentRequest(ctx, "exec-1");
    ctx.sql.run(
      "UPDATE trigger_runs SET status = 'timed_out', error = 'run_timeout' WHERE id = 'run-1'",
    );
    expect(await pending).toBeNull();
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(1);
    expect(ctx.fakes.github.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["test-installation-token"] },
    ]);
  });

  it("R8: a LIVE idle update starts a spawning execution and arms the idle deadline; a LIVE running update starts one too", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    ctx.sql.run("UPDATE daemons SET max_concurrent = 2 WHERE id = ?", daemonId);
    const project = seedProject(ctx);
    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      createdOffsetMs: 1,
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    expect(await dispatcher.tryDispatch(ctx, "run-2")).toBe("dispatched");

    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    await respondCreateOk(ctx, daemonId, generation, "exec-2", "agent-2");
    // Prompts are sent but not acked: both executions are still spawning.
    // (The fetch_agent snapshots said idle and must have started nothing.)
    expect(executionRow(ctx, "exec-1").status).toBe("spawning");
    expect(executionRow(ctx, "exec-1").idle_deadline_at).toBeNull();
    expect(executionRow(ctx, "exec-2").status).toBe("spawning");

    // LIVE idle (agent_update): starts exec-1 and arms its idle deadline.
    await agentUpdate(ctx, daemonId, generation, "agent-1", "idle");
    const exec1 = executionRow(ctx, "exec-1");
    expect(exec1.status).toBe("running");
    expect(exec1.idle_deadline_at).not.toBeNull();
    expect(exec1.idle_deadline_at as number).toBeGreaterThan(ctx.now());

    // LIVE running: starts exec-2 without arming an idle deadline.
    await agentUpdate(ctx, daemonId, generation, "agent-2", "running");
    const exec2 = executionRow(ctx, "exec-2");
    expect(exec2.status).toBe("running");
    expect(exec2.idle_deadline_at).toBeNull();
  });

  it("F9: agent events from another daemon are not applied to this daemon's execution", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    expect(executionRow(ctx, "exec-1").status).toBe("running");

    // A second daemon (same agent id in its update) must not affect exec-1.
    const otherId = await enrollDaemon(ctx);
    const other = acceptSession(ctx, otherId, { sessionProtocol: "session-v1" });
    ctx.fakes.sockets.setConnected(otherId, other.generation);
    await sendServerInfo(ctx, otherId, other.generation);
    await agentUpdate(ctx, otherId, other.generation, "agent-1", "error");
    await agentUpdate(ctx, otherId, other.generation, "agent-1", "idle");

    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("running");
    expect(exec.idle_deadline_at).toBeNull();
  });

  it("F13: a legacy session is connected but not dispatchable (features unknown)", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const daemonId = await enrollDaemon(ctx);
    const legacy = acceptSession(ctx, daemonId, { sessionProtocol: "legacy" });
    expect(legacy.ready).toBe(true);
    expect(legacy.helloFrame).toBeNull();
    ctx.fakes.sockets.setConnected(daemonId, legacy.generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("offline");
    expect(ctx.sql.one("SELECT id FROM executions")).toBeUndefined();
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
  });

  it("checkout-pr: renders event.number 42 as numeric prNumber 42 in the daemon message", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedCheckoutPrProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    setRunEventNumber(ctx, "run-1", 42);

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const message = messageOf(frames(ctx, daemonId)[0] as Record<string, unknown>);
    expect(message["type"]).toBe("create_agent_request");
    expect(message["worktree"]).toEqual({ mode: "checkout-pr", prNumber: 42 });
    expect(typeof (message["worktree"] as Record<string, unknown>)["prNumber"]).toBe("number");
  });

  for (const [label, value] of [
    ["missing event.number", undefined],
    ["event.number 0", 0],
    ["non-numeric event.number", "not-a-number"],
    ["negative event.number", -7],
    ["fractional event.number", 1.5],
    ["unsafe-integer event.number", "9007199254740993"],
  ] as const) {
    it(`checkout-pr: refuses to dispatch when ${label} and sends nothing to the daemon`, async () => {
      const ctx = makeTestContext();
      const dispatcher = installDispatcher(ctx);
      const { daemonId, generation } = await openSession(ctx);
      await sendServerInfo(ctx, daemonId, generation);
      const project = seedCheckoutPrProject(ctx);
      seedRun(ctx, project, { waitingForDaemonId: daemonId });
      setRunEventNumber(ctx, "run-1", value);

      expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("failed");
      // The daemon receives nothing at all.
      expect(frames(ctx, daemonId)).toEqual([]);
      expect(framesOfType(ctx, daemonId, "create_agent_request")).toEqual([]);
      const exec = executionRow(ctx, "exec-1");
      expect(exec.status).toBe("failed");
      expect(exec.error).toBe("invalid_worktree_pr_number");
    });
  }

  // --- prompt partials (hub-stored, live at dispatch) ----------------------

  function includeYaml(promptLines: string[], extraStepLines: string[] = []): string {
    return [
      "repo: owner/repo",
      "environments:",
      "  - name: linux",
      "    kind: daemon",
      "    daemon: linux-box",
      "    cwd: /src/repo",
      '    worktree: { mode: branch-off, newBranch: "forge/${{ event.number }}" }',
      "triggers:",
      "  - name: fix",
      "    on: github.issue_comment_created",
      "    max_runtime: 2h",
      '    filters: { pattern: "@forge", from_users: [me] }',
      "    routing: { input: device, candidates: [linux], default: linux, auto: { enabled: false } }",
      "    steps:",
      "      - id: fix",
      '        environment: "${{ routing.environment }}"',
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        startup_timeout: 30m",
      "        agent: { provider: claude, model: m1, mode: bypassPermissions }",
      ...extraStepLines,
      "        prompt:",
      ...promptLines,
      "",
    ].join("\n");
  }

  async function seedIncludeProject(
    ctx: TestContext,
    promptLines: string[],
    extraStepLines: string[] = [],
  ): Promise<{ projectId: string; version: number }> {
    const result = saveConfig(
      { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
      { yaml: includeYaml(promptLines, extraStepLines), author: "test", baseVersion: null },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("seed include config failed");
    return { projectId: result.projectId, version: result.version };
  }

  async function putPartial(
    ctx: TestContext,
    path: string,
    content: string,
    baseVersion: number | null,
  ): Promise<void> {
    const res = await putPromptPartial(ctx, { path, content, baseVersion, actor: "test" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("put partial failed");
  }

  function promptTexts(ctx: TestContext, daemonId: string): string[] {
    return framesOfType(ctx, daemonId, "send_agent_message_request").map((m) =>
      String(m["text"] ?? ""),
    );
  }

  it("partials: include blocks render live content (edit between runs changes run 2) and are audited on the execution", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    await putPartial(ctx, "partials/shared.md", "Shared v1 for ${{ event.title }}", null);
    const project = await seedIncludeProject(ctx, [
      '          - text: "intro"',
      '          - include: "partials/shared.md"',
    ]);

    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    expect(promptTexts(ctx, daemonId).join("\n")).toContain("Shared v1 for Path bug");

    const row1 = ctx.sql.one<{ prompt_partials: string | null }>(
      "SELECT prompt_partials FROM executions WHERE id = 'exec-1'",
    );
    expect(JSON.parse(row1?.prompt_partials ?? "null")).toEqual([
      {
        path: "partials/shared.md",
        contentHash: await hashPromptPartialContent("Shared v1 for ${{ event.title }}"),
        version: 1,
      },
    ]);

    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    expect((await mcpFinish(ctx, "exec-1", "run one done")).status).toBe(200);

    // Edit the partial; the next run (same config version) uses new content.
    await putPartial(ctx, "partials/shared.md", "Shared v2 for ${{ event.title }}", 1);
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-2")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-2", "agent-2");
    const texts = promptTexts(ctx, daemonId);
    expect(texts[texts.length - 1]).toContain("Shared v2 for Path bug");
    expect(texts[texts.length - 1]).not.toContain("Shared v1");

    const row2 = ctx.sql.one<{ prompt_partials: string | null }>(
      "SELECT prompt_partials FROM executions WHERE id = 'exec-2'",
    );
    expect(JSON.parse(row2?.prompt_partials ?? "null")).toEqual([
      {
        path: "partials/shared.md",
        contentHash: await hashPromptPartialContent("Shared v2 for ${{ event.title }}"),
        version: 2,
      },
    ]);
  });

  it("partials: a missing partial at dispatch fails prompt_partial_missing before send, nothing reaches the daemon, content never logged", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    await putPartial(ctx, "partials/kept.md", "kept block", null);
    await putPartial(ctx, "partials/gone.md", "GONE_PARTIAL_CANARY content", null);
    const project = await seedIncludeProject(ctx, [
      '          - include: "partials/kept.md"',
      '          - include: "partials/gone.md"',
    ]);
    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });

    // Simulate the partial disappearing after the config was saved (the
    // store's delete guard refuses in-use deletes; a row can still vanish
    // via restore/backup surgery, and dispatch must fail cleanly).
    ctx.sql.run("DELETE FROM prompt_partials WHERE path = 'partials/gone.md'");

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("failed");
    expect(frames(ctx, daemonId)).toEqual([]);
    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("failed");
    expect(exec.error).toBe("prompt_partial_missing");
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain("GONE_PARTIAL_CANARY");
    // The partial resolved before the missing one is audited on the execution.
    const row = ctx.sql.one<{ prompt_partials: string | null }>(
      "SELECT prompt_partials FROM executions WHERE id = 'exec-1'",
    );
    expect(JSON.parse(row?.prompt_partials ?? "null")).toEqual([
      {
        path: "partials/kept.md",
        contentHash: await hashPromptPartialContent("kept block"),
        version: 1,
      },
    ]);
  });

  it("issue #26: github step env carries credential URL/capability + git config and redacts them from storage", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const message = messageOf(frames(ctx, daemonId)[0] as Record<string, unknown>);
    const env = message["env"] as Record<string, string>;
    const capability = await deriveGitHubCredentialToken(ctx.secrets.completionSecret, {
      kind: "execution",
      id: "exec-1",
    });
    expect(env["GH_TOKEN"]).toBe("test-installation-token");
    expect(env["GITHUB_TOKEN"]).toBe("test-installation-token");
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toBe(
      "https://hub.test/agent-executions/exec-1/github-credential",
    );
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"]).toBe(capability);
    expect(env["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
    expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    expect(env["GIT_CONFIG_COUNT"]).toBe("8");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("user.name");
    expect(env["GIT_CONFIG_VALUE_0"]).toBe("forge-relay-test[bot]");
    expect(env["GIT_CONFIG_KEY_1"]).toBe("user.email");
    expect(env["GIT_CONFIG_VALUE_1"]).toBe("987654+forge-relay-test[bot]@users.noreply.github.com");
    expect(env["GIT_CONFIG_KEY_2"]).toBe("url.https://github.com/.insteadOf");
    expect(env["GIT_CONFIG_VALUE_2"]).toBe("git@github.com:");
    expect(env["GIT_CONFIG_KEY_3"]).toBe("url.https://github.com/.insteadOf");
    expect(env["GIT_CONFIG_VALUE_3"]).toBe("ssh://git@github.com/");
    expect(env["GIT_CONFIG_KEY_4"]).toBe("http.https://github.com/.extraheader");
    expect(env["GIT_CONFIG_VALUE_4"]).toBe("");
    expect(env["GIT_CONFIG_KEY_5"]).toBe("credential.helper");
    expect(env["GIT_CONFIG_VALUE_5"]).toBe("");
    expect(env["GIT_CONFIG_KEY_6"]).toBe("credential.https://github.com.helper");
    expect(env["GIT_CONFIG_VALUE_6"]).toContain("$FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN");
    expect(env["GIT_CONFIG_VALUE_6"]).not.toContain(capability);
    expect(env["GIT_CONFIG_KEY_7"]).toBe("alias.forge-gh");
    expect(env["GIT_CONFIG_VALUE_7"]).toContain("git credential fill");
    expect(env["GIT_CONFIG_VALUE_7"]).not.toContain(capability);

    const pending = ctx.sql.one<{ payload: string }>(
      "SELECT payload FROM pending_rpcs WHERE execution_id = 'exec-1' AND kind = 'create_agent'",
    );
    expect(pending?.payload).not.toContain(capability);
    expect(pending?.payload).not.toContain("test-installation-token");
    expect(pending?.payload).toContain("FORGE_RELAY_GITHUB_CREDENTIAL_URL");
    const exec = executionRow(ctx, "exec-1");
    expect(exec.launch_intent).not.toContain(capability);
    const intent = JSON.parse(exec.launch_intent) as Record<string, unknown>;
    expect(intent["github"]).toEqual({
      permissions: { contents: "write", issues: "write" },
    });
    expect(intent["refreshableCredentials"]).toBe(true);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(capability);
  });

  it("issue #26: Hub env values win over a hostile intent.env carrying reserved keys", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const row = ctx.sql.one<{ launch_intent: string }>(
      "SELECT launch_intent FROM executions WHERE id = 'exec-1'",
    );
    const intent = JSON.parse(row?.launch_intent ?? "{}") as Record<string, unknown>;
    intent["env"] = {
      GH_TOKEN: "evil-token",
      GITHUB_TOKEN: "evil-token",
      FORGE_RELAY_GITHUB_CREDENTIAL_URL: "https://evil.example/credential",
      FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN: "evil-capability",
      FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN_EXTRA: "kept",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_KEY_0: "evil.key",
      GIT_CONFIG_VALUE_0: "evil-value",
      GIT_TERMINAL_PROMPT: "1",
    };
    ctx.sql.run(
      "UPDATE executions SET launch_intent = ? WHERE id = 'exec-1'",
      JSON.stringify(intent),
    );
    expect(await sendCreateAgentRequest(ctx, "exec-1")).not.toBeNull();

    const sent = framesOfType(ctx, daemonId, "create_agent_request").at(-1) as Record<
      string,
      unknown
    >;
    const env = sent["env"] as Record<string, string>;
    const capability = await deriveGitHubCredentialToken(ctx.secrets.completionSecret, {
      kind: "execution",
      id: "exec-1",
    });
    expect(env["GH_TOKEN"]).toBe("test-installation-token");
    expect(env["GITHUB_TOKEN"]).toBe("test-installation-token");
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toBe(
      "https://hub.test/agent-executions/exec-1/github-credential",
    );
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"]).toBe(capability);
    expect(env["GIT_CONFIG_COUNT"]).toBe("8");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("user.name");
    expect(env["GIT_CONFIG_VALUE_0"]).toBe("forge-relay-test[bot]");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
  });

  it("issue #26: bot identity failure fails the dispatch like a failed mint", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    ctx.fakes.github.getBotIdentity = async () => {
      throw new Error("app identity unavailable");
    };

    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("failed");
    const exec = executionRow(ctx, "exec-1");
    expect(exec.status).toBe("failed");
    expect(exec.error).toBe("github_token_mint_failed");
    expect(runStatus(ctx, "run-1")).toBe("failed");
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toEqual([]);
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
    expect(ctx.fakes.logs.some((l) => l.event === "dispatcher.bot_identity_failed")).toBe(true);
  });

  it("issue #26: github instructions are appended only for github steps and included when steering a continued session", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    const project = seedProject(ctx);
    seedRun(ctx, project, { waitingForDaemonId: daemonId });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    const prompt = String(
      framesOfType(ctx, daemonId, "send_agent_message_request").at(-1)?.["text"] ?? "",
    );
    expect(prompt).toContain("git forge-gh");
    expect(prompt).toContain("already authenticated as the ForgeRelay GitHub App");
    expect(prompt).toContain("Do not change git credentials");
    expect(prompt).toContain("report it");

    // A non-github step never gets the github block.
    const noGithub = makeTestContext();
    const d2 = installDispatcher(noGithub);
    const session2 = await openSession(noGithub);
    await sendServerInfo(noGithub, session2.daemonId, session2.generation);
    const saved = saveConfig(
      { sql: noGithub.sql, now: noGithub.now, uuid: noGithub.uuid },
      {
        yaml: configYaml(false).replace(
          "        github: { permissions: { contents: write, issues: write } }\n",
          "",
        ),
        author: "test",
        baseVersion: null,
      },
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("seed non-github config failed");
    seedRun(
      noGithub,
      { projectId: saved.projectId, version: saved.version },
      {
        waitingForDaemonId: session2.daemonId,
      },
    );
    expect(await d2.tryDispatch(noGithub, "run-1")).toBe("dispatched");
    const noGithubMessage = messageOf(
      frames(noGithub, session2.daemonId)[0] as Record<string, unknown>,
    );
    const env = noGithubMessage["env"] as Record<string, string>;
    expect(env["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toBeUndefined();
    expect(env["GIT_CONFIG_COUNT"]).toBeUndefined();
    expect(env["GH_TOKEN"]).toBeUndefined();
  });

  it("partials: editing a partial does not reset a continuation conversation", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const { daemonId, generation } = await openSession(ctx);
    await sendServerInfo(ctx, daemonId, generation);
    await putPartial(ctx, "partials/shared.md", "continuation v1 ${{ event.number }}", null);
    const project = await seedIncludeProject(
      ctx,
      ['          - include: "partials/shared.md"'],
      ["        continuation: { mode: conversation }"],
    );

    seedRun(ctx, project, {
      runId: "run-1",
      steps: [{ stepId: "fix", executionId: "exec-1" }],
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    await respondCreateOk(ctx, daemonId, generation, "exec-1", "agent-1");
    await respondPromptOk(ctx, daemonId, generation, "exec-1");
    const finish = await mcpFinish(ctx, "exec-1", "first done");
    expect(finish.status).toBe(200);
    expect(runStatus(ctx, "run-1")).toBe("succeeded");
    const createsBefore = framesOfType(ctx, daemonId, "create_agent_request").length;
    expect(createsBefore).toBe(1);

    await putPartial(ctx, "partials/shared.md", "continuation v2 ${{ event.number }}", 1);
    seedRun(ctx, project, {
      runId: "run-2",
      steps: [{ stepId: "fix", executionId: "exec-2" }],
      waitingForDaemonId: daemonId,
    });
    expect(await dispatcher.tryDispatch(ctx, "run-2")).toBe("dispatched");
    // No fresh agent: the conversation is reused and steered with the new
    // live partial content.
    expect(framesOfType(ctx, daemonId, "create_agent_request")).toHaveLength(createsBefore);
    await driveWatch(ctx, daemonId, generation, "exec-2", "agent-1");
    const texts = promptTexts(ctx, daemonId);
    expect(texts[texts.length - 1]).toContain("continuation v2 7");
    expect(texts[texts.length - 1]).not.toContain("continuation v1");
    expect(ctx.fakes.logs.filter((l) => l.event === "dispatcher.continuation_reset")).toEqual([]);
    const sessions = ctx.sql.all<{ id: string }>("SELECT id FROM agent_sessions");
    expect(sessions).toHaveLength(1);
  });
});

describe("dispatcher: debounce gate (issue #32)", () => {
  it("tryDispatch returns debouncing with no side effects while debounce_until is in the future and no execution exists", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const project = seedProject(ctx);
    const session = await openSession(ctx);
    await sendServerInfo(ctx, session.daemonId, session.generation);
    const runId = seedRun(ctx, project, { runId: "run-deb", waitingForDaemonId: session.daemonId });
    const until = ctx.now() + 30_000;
    ctx.sql.run("UPDATE trigger_runs SET debounce_until = ? WHERE id = ?", until, runId);
    ctx.sql.run("UPDATE wakeups SET available_at = ? WHERE run_id = ?", until, runId);

    expect(await dispatcher.tryDispatch(ctx, runId)).toBe("debouncing");
    expect(ctx.sql.one("SELECT id FROM executions WHERE run_id = ?", runId)).toBeUndefined();
    expect(ctx.sql.all("SELECT request_id FROM pending_rpcs")).toEqual([]);
    expect(ctx.fakes.sockets.framesFor(session.daemonId)).toEqual([]);

    // At debounce_until the same run dispatches normally.
    ctx.clock.set(until);
    expect(await dispatcher.tryDispatch(ctx, runId)).toBe("dispatched");
    expect(ctx.sql.one("SELECT id FROM executions WHERE run_id = ?", runId)).toBeDefined();
  });

  it("dispatchWaitingRuns continues past a debouncing run to dispatch the next waiting run", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const project = seedProject(ctx);
    const session = await openSession(ctx);
    await sendServerInfo(ctx, session.daemonId, session.generation);
    const debouncing = seedRun(ctx, project, {
      runId: "run-debouncing",
      steps: [{ stepId: "fix", executionId: "exec-debouncing" }],
      waitingForDaemonId: session.daemonId,
    });
    const until = ctx.now() + 60_000;
    ctx.sql.run("UPDATE trigger_runs SET debounce_until = ? WHERE id = ?", until, debouncing);
    ctx.sql.run("UPDATE wakeups SET available_at = ? WHERE run_id = ?", until, debouncing);
    const next = seedRun(ctx, project, {
      runId: "run-next",
      steps: [{ stepId: "fix", executionId: "exec-next" }],
      waitingForDaemonId: session.daemonId,
      createdOffsetMs: 1,
    });

    await dispatcher.onConnected(ctx, session.daemonId, session.generation);
    const executions = ctx.sql.all<{ run_id: string }>("SELECT run_id FROM executions");
    expect(executions).toEqual([{ run_id: next }]);
    expect(ctx.sql.one("SELECT id FROM executions WHERE run_id = ?", debouncing)).toBeUndefined();
  });

  it("a dispatch in progress that loses to a supersede creates no execution", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const project = seedProject(ctx);
    const session = await openSession(ctx);
    await sendServerInfo(ctx, session.daemonId, session.generation);
    const runId = seedRun(ctx, project, { runId: "run-race" });

    const pending = dispatcher.tryDispatch(ctx, runId);
    // The dispatch is now awaiting WebCrypto before its claim transaction.
    // Simulate a newer push superseding it (run cancelled, step left pending
    // to prove the run-status re-check itself rejects the claim).
    ctx.sql.run(
      "UPDATE trigger_runs SET status = 'cancelled', error = 'superseded_by_newer_push' WHERE id = ?",
      runId,
    );
    const outcome = await pending;
    expect(outcome).toBe("failed");
    expect(ctx.sql.one("SELECT id FROM executions WHERE run_id = ?", runId)).toBeUndefined();
    expect(ctx.fakes.sockets.framesFor(session.daemonId)).toEqual([]);
  });
});

describe("dispatcher: rerun_failed_ci dispatch freeze (Hub rerun tool)", () => {
  it("freezes rerunFailedCi, preapproves rerun_failed_ci and appends the prompt sentence only when set", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const session = await openSession(ctx);
    await sendServerInfo(ctx, session.daemonId, session.generation);
    const project = seedProject(ctx, false, { ciTrigger: true, ciRerun: true });
    seedRun(ctx, project, { triggerName: "fix" });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");

    const row = executionRow(ctx, "exec-1");
    expect(JSON.parse(row.launch_intent)).toMatchObject({ rerunFailedCi: true });
    const create = framesOfType(ctx, session.daemonId, "create_agent_request")[0] as Record<
      string,
      unknown
    >;
    const config = create["config"] as Record<string, unknown>;
    const toolPolicy = config["toolPolicy"] as { preapproved: Array<Record<string, unknown>> };
    expect(toolPolicy.preapproved).toContainEqual({
      kind: "mcp",
      server: "hub",
      tool: "rerun_failed_ci",
    });

    await respondCreateOk(ctx, session.daemonId, session.generation, "exec-1");
    const promptMessage = frames(ctx, session.daemonId)
      .map(messageOf)
      .find((message) => message["type"] === "send_agent_message_request");
    expect(String(promptMessage?.["text"])).toContain(RERUN_FAILED_CI_INSTRUCTION);

    // Without the flag: byte-identical old launch shape/fingerprint/prompt.
    const plainCtx = makeTestContext();
    const plainDispatcher = installDispatcher(plainCtx);
    const plainSession = await openSession(plainCtx);
    await sendServerInfo(plainCtx, plainSession.daemonId, plainSession.generation);
    const plainProject = seedProject(plainCtx, false, { ciTrigger: true });
    seedRun(plainCtx, plainProject, { triggerName: "fix" });
    expect(await plainDispatcher.tryDispatch(plainCtx, "run-1")).toBe("dispatched");

    const plainIntent = JSON.parse(executionRow(plainCtx, "exec-1").launch_intent) as Record<
      string,
      unknown
    >;
    expect("rerunFailedCi" in plainIntent).toBe(false);
    const plainCreate = framesOfType(
      plainCtx,
      plainSession.daemonId,
      "create_agent_request",
    )[0] as Record<string, unknown>;
    const plainConfig = plainCreate["config"] as Record<string, unknown>;
    const plainPolicy = plainConfig["toolPolicy"] as {
      preapproved: Array<Record<string, unknown>>;
    };
    expect(plainPolicy.preapproved).toEqual([
      { kind: "mcp", server: "hub", tool: "reply" },
      { kind: "mcp", server: "hub", tool: "finish_execution" },
    ]);
    await respondCreateOk(plainCtx, plainSession.daemonId, plainSession.generation, "exec-1");
    const plainPrompt = frames(plainCtx, plainSession.daemonId)
      .map(messageOf)
      .find((message) => message["type"] === "send_agent_message_request");
    expect(String(plainPrompt?.["text"])).not.toContain(RERUN_FAILED_CI_INSTRUCTION);
    expect(String(plainPrompt?.["text"])).not.toContain("rerun_failed_ci");
  });

  it("old stored compiled configs without rerunFailedCi behave as false", async () => {
    const ctx = makeTestContext();
    const dispatcher = installDispatcher(ctx);
    const session = await openSession(ctx);
    await sendServerInfo(ctx, session.daemonId, session.generation);
    const project = seedProject(ctx, false, { ciTrigger: true });
    const revision = ctx.sql.one<{ compiled: string }>(
      "SELECT compiled FROM config_revisions WHERE project_id = ? AND version = ?",
      project.projectId,
      project.version,
    );
    const compiled = JSON.parse(revision!.compiled) as {
      triggers: Array<{ steps: Array<Record<string, unknown>> }>;
    };
    delete compiled.triggers[0]!.steps[0]!["rerunFailedCi"];
    ctx.sql.run(
      "UPDATE config_revisions SET compiled = ? WHERE project_id = ? AND version = ?",
      JSON.stringify(compiled),
      project.projectId,
      project.version,
    );
    seedRun(ctx, project, { triggerName: "fix" });
    expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    const intent = JSON.parse(executionRow(ctx, "exec-1").launch_intent) as Record<string, unknown>;
    expect(intent["rerunFailedCi"]).toBeUndefined();
    const create = framesOfType(ctx, session.daemonId, "create_agent_request")[0] as Record<
      string,
      unknown
    >;
    const config = create["config"] as Record<string, unknown>;
    expect(
      (config["toolPolicy"] as { preapproved: Array<Record<string, unknown>> }).preapproved,
    ).toHaveLength(2);
  });

  it("continuation fingerprint changes only when rerunFailedCi is true", async () => {
    const fingerprintFor = async (ciRerun: boolean) => {
      const ctx = makeTestContext();
      const dispatcher = installDispatcher(ctx);
      const session = await openSession(ctx);
      await sendServerInfo(ctx, session.daemonId, session.generation);
      const project = seedProject(ctx, false, {
        ciTrigger: true,
        ciRerun,
        continuation: { mode: "key", key: "thread-1" },
      });
      seedRun(ctx, project, { triggerName: "fix" });
      expect(await dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
      const expected = {
        daemonId: session.daemonId,
        cwd: "/src/repo",
        worktree: { mode: "branch-off", newBranch: "forge/7" },
        agent: { provider: "claude", model: "m1" },
        env: {},
        background: false,
        github: { permissions: { contents: "write", issues: "write" } },
        ...(ciRerun ? { rerunFailedCi: true } : {}),
      };
      const row = ctx.sql.one<{ compatibility: string }>(
        "SELECT compatibility FROM agent_sessions",
      );
      return { actual: row?.compatibility, expected: await compatibilityFingerprint(expected) };
    };
    const without = await fingerprintFor(false);
    expect(without.actual).toBe(without.expected);
    const withFlag = await fingerprintFor(true);
    expect(withFlag.actual).toBe(withFlag.expected);
    expect(without.actual).not.toBe(withFlag.actual);
  });
});
