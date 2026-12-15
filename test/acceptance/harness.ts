import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../helpers";
import type { ClassifyInput, ClassifyResult } from "../../src/ai/types";
import { createDispatcher } from "../../src/daemons/dispatcher";
import type { Dispatcher } from "../../src/daemons/types";
import {
  createEnrollmentToken,
  getDaemonBySlug,
  handleEnroll,
} from "../../src/daemons/enrollment";
import { acceptSession, handleFrame } from "../../src/daemons/session";
import { handleMcp } from "../../src/executions/mcp";
import { saveConfig, type SaveConfigResult } from "../../src/config/store";
import { ingest } from "../../src/hub/ingest";
import { runDue } from "../../src/hub/scheduler";
import { verifyGitHubWebhook } from "../../src/github/webhook";
import { base64urlEncode, hmacSha256Hex, sha256Bytes } from "../../src/security/crypto";

// Acceptance harness (task T7): a real-modules context on top of
// makeTestContext(). The fake dispatcher is replaced with the real
// createDispatcher(); the SocketTransport is the recording fake from
// test/helpers.ts (frames grouped per daemon id, controllable connection
// generations) and GitHub/classifier stay its recording fakes (they are
// external services), while ingest, processing, routing, scheduling,
// sessions, RPCs, dispatch, lifecycle, leases and MCP all run the
// production code in src/.

export const REPO = "owner/repo";
export const INSTALLATION_ID = 42;
export const REPOSITORY_ID = 123;
export const TESTER = "tester";
export const BOT_LOGIN = "forge-app[bot]";

export const ENV_TO_SLUG: Record<string, string> = {
  linux: "linux-box",
  win: "win-box",
};
export const DAEMON_SLUGS = ["linux-box", "win-box"] as const;
export const LINUX_CWD = "/home/me/src/repo";
export const WIN_CWD = "D:\\src\\repo";

export const DEFAULT_FIX_PERMISSIONS: Record<string, string> = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
};

export interface BuildConfigOptions {
  candidates?: string[];
  routingDefault?: string;
  autoEnabled?: boolean;
  startupTimeout?: string;
  fromUsers?: string[];
  reviewFromUsers?: string[];
  includeReview?: boolean;
  linuxCwd?: string;
  winCwd?: string;
  fixProvider?: string;
  fixPrompt?: string;
  fixPermissions?: Record<string, string>;
  fixContinuation?: Record<string, unknown>;
  fixGithub?: boolean;
  reviewEnvironment?: string;
}

/**
 * The seeded project config: two daemon environments (linux/win), a comment
 * trigger `@forge` from the tester with routing (candidates [linux, win],
 * default linux, auto enabled), and a review trigger on
 * github.pull_request_created with review_dedup that admits the app bot.
 */
export function buildConfigYaml(options: BuildConfigOptions = {}): string {
  const candidates = options.candidates ?? ["linux", "win"];
  const triggers: Array<Record<string, unknown>> = [
    {
      name: "fix",
      on: "github.issue_comment_created",
      max_runtime: "2h",
      filters: { pattern: "@forge", from_users: options.fromUsers ?? [TESTER] },
      routing: {
        input: "device",
        label_prefix: "device:",
        candidates,
        default: options.routingDefault ?? candidates[0] ?? "linux",
        auto: { enabled: options.autoEnabled ?? true, min_confidence: 0.6 },
      },
      steps: [
        {
          id: "fix",
          environment: "${{ routing.environment }}",
          max_runtime: "2h",
          idle_timeout: "20m",
          startup_timeout: options.startupTimeout ?? "30m",
          agent: { provider: options.fixProvider ?? "claude", model: "sonnet" },
          ...(options.fixContinuation !== undefined
            ? { continuation: options.fixContinuation }
            : {}),
          title: "Fix #${{ event.number }}",
          prompt: [
            {
              text:
                options.fixPrompt ??
                "Handle: ${{ paseo.prompt }} in ${{ event.repo }} #${{ event.number }}",
            },
          ],
          ...(options.fixGithub === false
            ? {}
            : { github: { permissions: options.fixPermissions ?? { ...DEFAULT_FIX_PERMISSIONS } } }),
        },
      ],
    },
  ];
  if (options.includeReview !== false) {
    triggers.push({
      name: "review",
      on: "github.pull_request_created",
      max_runtime: "1h",
      review_dedup: true,
      filters: { from_users: options.reviewFromUsers ?? [BOT_LOGIN] },
      steps: [
        {
          id: "review",
          environment: options.reviewEnvironment ?? "linux",
          max_runtime: "1h",
          idle_timeout: "10m",
          startup_timeout: "30m",
          agent: { provider: "claude", mode: "plan" },
          title: "Review #${{ event.number }}",
          prompt: [
            {
              text: "Review PR #${{ event.number }} head ${{ event.head_sha }}: ${{ paseo.context }}",
            },
          ],
          github: { permissions: { contents: "read", pull_requests: "read" } },
        },
      ],
    });
  }
  return stringify({
    repo: REPO,
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: options.linuxCwd ?? LINUX_CWD,
        profile: "Ubuntu, main dev machine",
        worktree: { mode: "branch-off", newBranch: "forge/${{ event.number }}" },
      },
      {
        name: "win",
        kind: "daemon",
        daemon: "win-box",
        cwd: options.winCwd ?? WIN_CWD,
        profile: "Windows 11, MSVC and PowerShell",
        worktree: { mode: "branch-off", newBranch: "forge/${{ event.number }}" },
      },
    ],
    triggers,
  });
}

export const DEFAULT_CONFIG_YAML = buildConfigYaml();

export interface IssueCommentOptions {
  body?: string;
  sender?: string;
  labels?: string[];
  issueNumber?: number;
  commentId?: number;
  issueBody?: string;
  issueTitle?: string;
  issueAuthor?: string;
  repo?: string;
  isPullRequest?: boolean;
  authorAssociation?: string;
}

export function issueCommentPayload(options: IssueCommentOptions = {}): Record<string, unknown> {
  const sender = options.sender ?? TESTER;
  const issueNumber = options.issueNumber ?? 7;
  const commentId = options.commentId ?? 99;
  const issue: Record<string, unknown> = {
    number: issueNumber,
    title: options.issueTitle ?? "Path bug",
    body: options.issueBody ?? "Something is broken on the path",
    html_url: `https://github.test/${options.repo ?? REPO}/issues/${issueNumber}`,
    user: { login: options.issueAuthor ?? sender },
    labels: (options.labels ?? []).map((name) => ({ name })),
  };
  if (options.authorAssociation !== undefined) issue["author_association"] = options.authorAssociation;
  if (options.isPullRequest === true) issue["pull_request"] = {};
  const comment: Record<string, unknown> = {
    id: commentId,
    body: options.body ?? "@forge fix it",
    html_url: `https://github.test/${options.repo ?? REPO}/issues/${issueNumber}#issuecomment-${commentId}`,
    user: { login: sender },
  };
  if (options.authorAssociation !== undefined) comment["author_association"] = options.authorAssociation;
  return {
    action: "created",
    installation: { id: INSTALLATION_ID },
    repository: { id: REPOSITORY_ID, full_name: options.repo ?? REPO },
    sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
    issue,
    comment,
  };
}

export interface PullRequestOptions {
  sender?: string;
  headSha?: string;
  number?: number;
  title?: string;
  body?: string;
  labels?: string[];
  action?: string;
  draft?: boolean;
}

export function pullRequestPayload(options: PullRequestOptions = {}): Record<string, unknown> {
  const sender = options.sender ?? BOT_LOGIN;
  const number = options.number ?? 5;
  return {
    action: options.action ?? "opened",
    installation: { id: INSTALLATION_ID },
    repository: { id: REPOSITORY_ID, full_name: REPO },
    sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
    pull_request: {
      number,
      title: options.title ?? "Add the thing",
      body: options.body ?? "PR description",
      html_url: `https://github.test/${REPO}/pull/${number}`,
      user: { login: sender },
      draft: options.draft ?? false,
      head: { sha: options.headSha ?? "abc123", ref: "feat/thing" },
      labels: (options.labels ?? []).map((name) => ({ name })),
    },
  };
}

export interface DeliverOptions {
  deliveryId: string;
  eventName: string;
  /** Object payload (JSON-stringified) unless `body` is given. */
  payload?: unknown;
  body?: string;
  /** Signature header override (tamper tests). */
  signature?: string;
  /** Secret used to sign (defaults to the ctx webhook secret). */
  signingSecret?: string;
  /** Sign this body instead of the sent body (tampered-body tests). */
  signBody?: string;
}

export type DeliverResult =
  | { ok: true; status: "accepted" | "duplicate"; deliveryId: string; eventName: string }
  | { ok: false; status: number; reason: string; deliveryId: string; eventName: string };

export interface ReceiptRow {
  id: string;
  delivery_id: string;
  status: string;
  drop_reason: string | null;
}

export interface RunRow {
  id: string;
  receipt_id: string;
  project_id: string;
  config_version: number;
  trigger_name: string;
  status: string;
  review_key: string | null;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  comment_id: number | null;
  inputs: string;
  prompt: string;
  context: string;
  error: string | null;
  queued_notice_sent: number;
  startup_deadline_at: number | null;
  deadline_at: number;
  created_at: number;
  updated_at: number;
}

export interface DecisionRow {
  source: string;
  environment: string;
  daemon_slug: string;
  confidence: number | null;
  reason: string | null;
  model: string | null;
}

export interface ExecutionRow {
  id: string;
  run_id: string;
  step_run_id: string;
  daemon_id: string;
  status: string;
  agent_id: string | null;
  workspace_id: string | null;
  launch_intent: string;
  summary: string | null;
  error: string | null;
}

export interface HarnessOptions extends BuildConfigOptions {
  yaml?: string;
  classifierResult?: ClassifyResult;
  maxConcurrent?: number;
  /** Slugs or environment names to connect right after seeding. */
  connect?: string[];
}

export interface ConnectedDaemon {
  daemonId: string;
  slug: string;
  generation: number;
  helloFrame: string;
}

export interface Harness {
  readonly ctx: TestContext;
  readonly clock: TestContext["clock"];
  readonly fakes: TestContext["fakes"];
  readonly dispatcher: Dispatcher;
  readonly projectId: string;
  readonly configVersion: number;

  daemonIdForSlug(slugOrEnv: string): string;
  slugFor(slugOrEnv: string): string;
  generationFor(daemonId: string): number;
  connectDaemon(slugOrEnv: string): Promise<ConnectedDaemon>;
  disconnectDaemon(slugOrEnvOrId: string): Promise<void>;

  signBody(body: string, secret?: string): Promise<string>;
  deliverWebhook(options: DeliverOptions): Promise<DeliverResult>;

  tick(): Promise<void>;
  advance(ms: number): number;
  /** Fresh dispatcher/context over the same SQL (simulated DO eviction). */
  evict(): TestContext;

  expectFrame(daemonId: string, type: string): Record<string, unknown>;
  frames(daemonId: string): Array<Record<string, unknown>>;
  framesOfType(daemonId: string, type: string): Array<Record<string, unknown>>;
  reply(
    daemonId: string,
    requestId: string,
    payload: Record<string, unknown>,
    messageType?: string,
  ): Promise<void>;
  sendFrame(daemonId: string, generation: number, message: unknown): Promise<void>;
  sendAgentUpdate(daemonId: string, agentId: string, status: string): Promise<void>;
  pendingRequestId(executionId: string, kind: string): string;
  replyCreateAgent(daemonId: string, executionId: string, agentId?: string): Promise<void>;
  replyPrompt(daemonId: string, executionId: string): Promise<void>;
  completeAgent(daemonId: string, executionId: string, agentId?: string): Promise<void>;

  setClassifierResult(result: ClassifyResult): void;
  stubClassifier(
    handler: (input: ClassifyInput, call: number) => Promise<ClassifyResult>,
  ): void;
  failNextClassifier(message?: string): void;

  saveConfigYaml(yaml: string, baseVersion: number | null): SaveConfigResult;
  activateCompiledDirectly(compiled: unknown): number;

  count(table: string): number;
  receiptByDelivery(deliveryId: string): ReceiptRow;
  runs(): RunRow[];
  onlyRun(): RunRow;
  decisionFor(runId: string): DecisionRow;
  executions(): ExecutionRow[];
  executionForRun(runId: string): ExecutionRow;
  commentBodies(): string[];
  githubCalls(method: string): unknown[][];
}

async function enrollDaemon(ctx: TestContext, slug: string): Promise<string> {
  const { token } = await createEnrollmentToken(ctx);
  const daemonId = ctx.uuid();
  const credential = `cred-${slug}`;
  const response = await handleEnroll(
    ctx,
    new Request("https://hub.test/api/daemons/enroll", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        daemonId,
        idempotencyKey: ctx.uuid(),
        hostname: slug,
        serverId: ctx.uuid(),
        credentialVerifier: base64urlEncode(await sha256Bytes(credential)),
        permissions: ["hub.execute"],
      }),
    }),
  );
  if (response.status !== 200) {
    throw new Error(`enroll ${slug} failed: HTTP ${response.status} ${await response.text()}`);
  }
  const body = (await response.json()) as { daemonId?: unknown; slug?: unknown };
  if (body.slug !== slug) {
    throw new Error(`enroll ${slug}: unexpected slug ${String(body.slug)}`);
  }
  return daemonId;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const ctx = makeTestContext({
    ...(options.classifierResult !== undefined
      ? { classifierResult: options.classifierResult }
      : {}),
  });
  // Real dispatcher instead of the fake from makeTestContext.
  const realDispatcher = createDispatcher();
  (ctx as unknown as { dispatcher: Dispatcher }).dispatcher = realDispatcher;

  let currentCtx: TestContext = ctx;

  const daemonIdBySlug = new Map<string, string>();
  for (const slug of DAEMON_SLUGS) {
    daemonIdBySlug.set(slug, await enrollDaemon(currentCtx, slug));
    if (options.maxConcurrent !== undefined) {
      currentCtx.sql.run("UPDATE daemons SET max_concurrent = ? WHERE slug = ?", options.maxConcurrent, slug);
    }
  }

  const yaml = options.yaml ?? buildConfigYaml(options);
  const saved = saveConfig(currentCtx, { yaml, author: TESTER, baseVersion: null });
  if (!saved.ok) {
    throw new Error(`seed config failed: ${JSON.stringify(saved)}`);
  }
  const projectId = saved.projectId;
  const configVersion = saved.version;

  function slugFor(input: string): string {
    if (ENV_TO_SLUG[input] !== undefined) return ENV_TO_SLUG[input] as string;
    return input;
  }

  function daemonIdForSlug(input: string): string {
    const slug = slugFor(input);
    const known = daemonIdBySlug.get(slug);
    if (known !== undefined) return known;
    const row = getDaemonBySlug(currentCtx, slug);
    if (row !== undefined) return row.id;
    // Already a daemon id?
    const byId = currentCtx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE id = ?", input);
    if (byId !== undefined) return byId.id;
    throw new Error(`unknown daemon slug/env/id: ${input}`);
  }

  function generationFor(input: string): number {
    const daemonId = daemonIdForSlug(input);
    const row = currentCtx.sql.one<{ generation: number }>(
      "SELECT generation FROM daemons WHERE id = ?",
      daemonId,
    );
    return row?.generation ?? 0;
  }

  async function connectDaemon(slugOrEnv: string): Promise<ConnectedDaemon> {
    const slug = slugFor(slugOrEnv);
    const daemonId = daemonIdForSlug(slug);
    const { generation, helloFrame } = acceptSession(currentCtx, daemonId, {
      sessionProtocol: "session-v1",
    });
    currentCtx.fakes.sockets.setConnected(daemonId, generation);
    // Answer the hello with a valid server_info frame, exactly as a real
    // daemon would (permissions must match enrollment, features gate RPCs).
    await handleFrame(
      currentCtx,
      daemonId,
      generation,
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            permissions: ["hub.execute"],
            version: "acceptance-daemon-1",
            platform: slug === "win-box" ? "win32" : "linux",
            hostname: slug,
            features: { hubAgentRpc: true, agentRequestReceipts: true },
          },
        },
      }),
    );
    return { daemonId, slug, generation, helloFrame: helloFrame ?? "" };
  }

  async function disconnectDaemon(input: string): Promise<void> {
    const daemonId = daemonIdForSlug(input);
    const generation = generationFor(daemonId);
    currentCtx.fakes.sockets.disconnect(daemonId);
    await currentCtx.dispatcher.onDisconnected(currentCtx, daemonId, generation);
  }

  function parsedMessages(daemonIdInput: string): Array<Record<string, unknown>> {
    const daemonId = daemonIdForSlug(daemonIdInput);
    return currentCtx.fakes.sockets.framesFor(daemonId).map((frame) => {
      const parsed = JSON.parse(frame) as Record<string, unknown>;
      const message = parsed["message"];
      return (typeof message === "object" && message !== null
        ? message
        : parsed) as Record<string, unknown>;
    });
  }

  const harness: Harness = {
    get ctx() {
      return currentCtx;
    },
    get clock() {
      return currentCtx.clock;
    },
    get fakes() {
      return currentCtx.fakes;
    },
    get dispatcher() {
      return currentCtx.dispatcher;
    },
    projectId,
    configVersion,
    daemonIdForSlug,
    slugFor,
    generationFor,
    connectDaemon,
    disconnectDaemon,

    async signBody(body: string, secret?: string): Promise<string> {
      return "sha256=" + (await hmacSha256Hex(secret ?? currentCtx.secrets.webhookSecret, body));
    },

    async deliverWebhook(opts: DeliverOptions): Promise<DeliverResult> {
      const bodyText = opts.body ?? JSON.stringify(opts.payload ?? {});
      const signature =
        opts.signature ??
        (await harness.signBody(opts.signBody ?? bodyText, opts.signingSecret));
      const headers = new Headers();
      headers.set("X-Hub-Signature-256", signature);
      headers.set("X-GitHub-Delivery", opts.deliveryId);
      headers.set("X-GitHub-Event", opts.eventName);
      headers.set("Content-Type", "application/json");
      const request = new Request("https://hub.test/webhook", {
        method: "POST",
        headers,
        body: bodyText,
      });
      const verification = await verifyGitHubWebhook(
        request,
        currentCtx.secrets.webhookSecret,
      );
      if (!verification.ok) {
        return {
          ok: false,
          status: verification.status,
          reason: verification.reason,
          deliveryId: opts.deliveryId,
          eventName: opts.eventName,
        };
      }
      const result = ingest(currentCtx, {
        deliveryId: verification.deliveryId,
        eventName: verification.eventName,
        signatureHash: verification.signatureHash,
        payload: verification.payload,
        body: verification.body,
      });
      return {
        ok: true,
        status: result.status,
        deliveryId: verification.deliveryId,
        eventName: verification.eventName,
      };
    },

    async tick(): Promise<void> {
      await runDue(currentCtx);
    },

    advance(ms: number): number {
      return currentCtx.clock.advance(ms);
    },

    evict(): TestContext {
      const fresh = createDispatcher();
      const next = { ...currentCtx, dispatcher: fresh } as TestContext;
      next.ctx = next;
      currentCtx = next;
      return next;
    },

    expectFrame(daemonId: string, type: string): Record<string, unknown> {
      const matches = harness.framesOfType(daemonId, type);
      if (matches.length === 0) {
        const seen = parsedMessages(daemonId).map((m) => String(m["type"]));
        throw new Error(
          `expected a ${type} frame for daemon ${daemonId}; frames seen: ${seen.join(", ") || "(none)"}`,
        );
      }
      return matches[matches.length - 1] as Record<string, unknown>;
    },

    frames(daemonId: string): Array<Record<string, unknown>> {
      return parsedMessages(daemonId);
    },

    framesOfType(daemonId: string, type: string): Array<Record<string, unknown>> {
      return parsedMessages(daemonId).filter((m) => m["type"] === type);
    },

    async reply(
      daemonId: string,
      requestId: string,
      payload: Record<string, unknown>,
      messageType = "status",
    ): Promise<void> {
      const resolved = daemonIdForSlug(daemonId);
      await harness.sendFrame(resolved, generationFor(resolved), {
        type: messageType,
        payload: { ...payload, requestId },
      });
    },

    async sendFrame(daemonId: string, generation: number, message: unknown): Promise<void> {
      const resolved = daemonIdForSlug(daemonId);
      const raw =
        typeof message === "string"
          ? message
          : JSON.stringify({ type: "session", message });
      await currentCtx.dispatcher.onMessage(currentCtx, resolved, generation, raw);
    },

    async sendAgentUpdate(daemonId: string, agentId: string, status: string): Promise<void> {
      const resolved = daemonIdForSlug(daemonId);
      await harness.sendFrame(resolved, generationFor(resolved), {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { id: agentId, workspaceId: `ws-${agentId}`, status },
        },
      });
    },

    pendingRequestId(executionId: string, kind: string): string {
      const row = currentCtx.sql.one<{ request_id: string }>(
        "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = ? AND status = 'sent' ORDER BY rowid DESC LIMIT 1",
        executionId,
        kind,
      );
      if (row === undefined) {
        throw new Error(`no sent pending ${kind} rpc for execution ${executionId}`);
      }
      return row.request_id;
    },

    async replyCreateAgent(
      daemonId: string,
      executionId: string,
      agentId = "agent-1",
    ): Promise<void> {
      const requestId = harness.pendingRequestId(executionId, "create_agent");
      await harness.reply(
        daemonId,
        requestId,
        {
          status: "agent_created",
          accepted: true,
          agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" },
        },
        "status",
      );
      // F4: the hub runs the watch/subscribe sequence before the prompt:
      // fetch_agents -> timeline subscription -> fetch_agent snapshot.
      // Answer each step so the prompt frame is sent.
      for (let i = 0; i < 10; i += 1) {
        let progressed = false;
        for (const kind of ["fetch_agents", "timeline_subscription", "fetch_agent"]) {
          let watchRequestId: string;
          try {
            watchRequestId = harness.pendingRequestId(executionId, kind);
          } catch {
            continue;
          }
          await harness.reply(
            daemonId,
            watchRequestId,
            {
              accepted: true,
              ...(kind === "fetch_agent"
                ? { agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" } }
                : {}),
            },
            `${kind}_response`,
          );
          progressed = true;
          break;
        }
        if (!progressed) return;
      }
    },

    async replyPrompt(daemonId: string, executionId: string): Promise<void> {
      const requestId = harness.pendingRequestId(executionId, "send_agent_message");
      await harness.reply(daemonId, requestId, { accepted: true }, "send_agent_message_response");
    },

    async completeAgent(
      daemonId: string,
      executionId: string,
      agentId = "agent-1",
    ): Promise<void> {
      await harness.replyCreateAgent(daemonId, executionId, agentId);
      await harness.replyPrompt(daemonId, executionId);
      await harness.sendAgentUpdate(daemonId, agentId, "running");
      await harness.sendAgentUpdate(daemonId, agentId, "idle");
      // F5: going idle no longer finishes the execution — the fake agent
      // completes through the MCP finish_execution endpoint, using the
      // completion token from the create_agent_request mcpServers header.
      const resolved = daemonIdForSlug(daemonId);
      const createFrame = harness
        .framesOfType(resolved, "create_agent_request")
        .find((frame) => frame["idempotencyKey"] === executionId);
      if (createFrame === undefined) throw new Error(`no create_agent frame for ${executionId}`);
      const config = createFrame["config"] as Record<string, unknown>;
      const mcpServers = config["mcpServers"] as Record<string, Record<string, unknown>>;
      const headers = mcpServers["hub"]?.["headers"] as Record<string, string>;
      const authorization = headers["Authorization"] ?? "";
      const token = authorization.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : authorization;
      const response = await handleMcp(
        currentCtx,
        executionId,
        new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "finish_execution",
              arguments: { status: "succeeded", summary: "completed" },
            },
          }),
        }),
      );
      if (response.status !== 200) {
        throw new Error(`completeAgent(${executionId}): MCP finish failed HTTP ${response.status}`);
      }
    },

    setClassifierResult(result: ClassifyResult): void {
      currentCtx.fakes.classifier.result = result;
    },

    stubClassifier(
      handler: (input: ClassifyInput, call: number) => Promise<ClassifyResult>,
    ): void {
      const fake = currentCtx.fakes.classifier;
      fake.classify = async (input: ClassifyInput): Promise<ClassifyResult> => {
        fake.inputs.push(input);
        return handler(input, fake.inputs.length);
      };
    },

    failNextClassifier(message = "classifier timeout"): void {
      const fake = currentCtx.fakes.classifier;
      let fired = false;
      fake.classify = async (input: ClassifyInput): Promise<ClassifyResult> => {
        fake.inputs.push(input);
        if (!fired) {
          fired = true;
          throw new Error(message);
        }
        return fake.result;
      };
    },

    saveConfigYaml(yamlText: string, baseVersion: number | null): SaveConfigResult {
      return saveConfig(currentCtx, {
        yaml: yamlText,
        author: TESTER,
        baseVersion,
        projectId,
      });
    },

    activateCompiledDirectly(compiled: unknown): number {
      const row = currentCtx.sql.one<{ next_version: number }>(
        "SELECT COALESCE(MAX(version), 0) + 1 AS next_version FROM config_revisions WHERE project_id = ?",
        projectId,
      );
      const version = row?.next_version ?? 1;
      const active = currentCtx.sql.one<{ active_version: number | null }>(
        "SELECT active_version FROM projects WHERE id = ?",
        projectId,
      );
      currentCtx.sql.run(
        "INSERT INTO config_revisions (project_id, version, yaml, compiled, author, note, base_version, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        projectId,
        version,
        "# written directly, bypassing saveConfig validation\n",
        JSON.stringify(compiled),
        TESTER,
        "direct write bypassing validation",
        active?.active_version ?? null,
        currentCtx.now(),
      );
      currentCtx.sql.run("UPDATE projects SET active_version = ? WHERE id = ?", version, projectId);
      return version;
    },

    count(table: string): number {
      if (!/^[a-z_]+$/u.test(table)) throw new Error(`invalid table name: ${table}`);
      return currentCtx.sql.one<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)?.c ?? 0;
    },

    receiptByDelivery(deliveryId: string): ReceiptRow {
      const row = currentCtx.sql.one<ReceiptRow>(
        "SELECT id, delivery_id, status, drop_reason FROM receipts WHERE delivery_id = ?",
        deliveryId,
      );
      if (row === undefined) throw new Error(`no receipt for delivery ${deliveryId}`);
      return row;
    },

    runs(): RunRow[] {
      return currentCtx.sql.all<RunRow>(
        "SELECT id, receipt_id, project_id, config_version, trigger_name, status, review_key, " +
          "repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, error, " +
          "queued_notice_sent, startup_deadline_at, deadline_at, created_at, updated_at " +
          "FROM trigger_runs ORDER BY created_at ASC, rowid ASC",
      );
    },

    onlyRun(): RunRow {
      const runs = harness.runs();
      if (runs.length !== 1) throw new Error(`expected exactly 1 run, found ${runs.length}`);
      return runs[0] as RunRow;
    },

    decisionFor(runId: string): DecisionRow {
      const row = currentCtx.sql.one<DecisionRow>(
        "SELECT source, environment, daemon_slug, confidence, reason, model FROM routing_decisions WHERE run_id = ?",
        runId,
      );
      if (row === undefined) throw new Error(`no routing decision for run ${runId}`);
      return row;
    },

    executions(): ExecutionRow[] {
      return currentCtx.sql.all<ExecutionRow>(
        "SELECT id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, summary, error " +
          "FROM executions ORDER BY created_at ASC, rowid ASC",
      );
    },

    executionForRun(runId: string): ExecutionRow {
      const row = currentCtx.sql.one<ExecutionRow>(
        "SELECT id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, launch_intent, summary, error " +
          "FROM executions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
        runId,
      );
      if (row === undefined) throw new Error(`no execution for run ${runId}`);
      return row;
    },

    commentBodies(): string[] {
      return harness
        .githubCalls("createComment")
        .map((args) => String(args[3]));
    },

    githubCalls(method: string): unknown[][] {
      return currentCtx.fakes.github.calls
        .filter((call) => call.method === method)
        .map((call) => call.args);
    },
  };

  for (const slug of options.connect ?? []) {
    await connectDaemon(slug);
  }

  return harness;
}

/** Alias for createHarness. */
export const makeHarness = createHarness;
