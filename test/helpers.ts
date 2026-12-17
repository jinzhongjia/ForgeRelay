import type { HubContext, HubSecrets, SocketTransport } from "../src/hub/context";
import type {
  GitHubClient,
  GitHubPullRequestDetails,
  GitHubWorkflowRunDetails,
  IssueCommentSummary,
} from "../src/github/types";
import type { ClassifyInput, ClassifyResult, DeviceClassifier } from "../src/ai/types";
import type { Dispatcher, DispatchOutcome } from "../src/daemons/types";
import type { Sql } from "../src/db/sql";
import { migrate } from "../src/db/schema";
import { nodeSql } from "./sql-node";

// Test HubContext factory (T0). Builds a migrated in-memory Sql store, a
// controllable clock, deterministic uuid()/randomBytes(), fixed test
// secrets and recording fakes for GitHub / classifier / sockets / dispatcher.
//
// Usage:
//   const { ctx, clock, fakes } = makeTestContext();
//   clock.advance(60_000);
//   await ctx.github.createComment(1, "o/r", 7, "hi");
//   expect(fakes.github.calls).toHaveLength(1);
//
// The returned object is also the HubContext itself, augmented with `clock`,
// `fakes` and a self-reference `ctx`, so `makeTestContext().clock` and
// destructuring both work.

export const TEST_EPOCH_MS = 1_700_000_000_000;

export interface TestClock {
  now(): number;
  advance(ms: number): number;
  set(ms: number): number;
}

export interface LogEntry {
  level: "info" | "warn" | "error";
  event: string;
  fields?: Record<string, unknown>;
  at: number;
}

export interface RecordedCall {
  method: string;
  args: unknown[];
}

export interface GitHubFakeResults {
  createComment: { id: number; url: string };
  issueComments: IssueCommentSummary[];
  appBotLogin: string;
  listPullRequestFiles: string[];
  pullRequests: GitHubPullRequestDetails[];
  workflowRuns: GitHubWorkflowRunDetails[];
  mintScopedToken: { token: string; expiresAt: number };
  botIdentity: { slug: string; userId: number };
  listInstallations: Array<{
    id: number;
    account: string;
    suspended: boolean;
    permissions?: Record<string, string>;
    events?: string[];
  }>;
  listInstallationRepos: Array<{ id: number; fullName: string }>;
  listFailedDeliveries: Array<{
    id: number;
    guid: string;
    deliveredAt: number;
    statusCode: number;
    event: string;
  }>;
}

export interface FakeGitHubClient extends GitHubClient {
  calls: RecordedCall[];
  results: GitHubFakeResults;
}

export interface FakeDeviceClassifier extends DeviceClassifier {
  inputs: ClassifyInput[];
  calls: ClassifyInput[];
  result: ClassifyResult;
}

export interface SentFrame {
  daemonId: string;
  frame: string;
}

export interface ClosedSocket {
  daemonId: string;
  code: number;
  reason: string;
}

export interface FakeSocketTransport extends SocketTransport {
  /** Successfully delivered frames, grouped by daemon id. */
  sent: Map<string, string[]>;
  /** Alias of `sent` (same Map). */
  frames: Map<string, string[]>;
  /** Every send() attempt, connected or not. */
  attempts: SentFrame[];
  closed: ClosedSocket[];
  connectedIds: Set<string>;
  generations: Map<string, number>;
  setConnected(daemonId: string, generation?: number): void;
  disconnect(daemonId: string): void;
  framesFor(daemonId: string): string[];
}

export interface FakeDispatcher extends Dispatcher {
  calls: RecordedCall[];
  tryDispatchCalls: string[];
  outcome: DispatchOutcome;
  nextTimer: number | null;
}

export interface Fakes {
  github: FakeGitHubClient;
  classifier: FakeDeviceClassifier;
  sockets: FakeSocketTransport;
  dispatcher: FakeDispatcher;
  logs: LogEntry[];
}

export interface MakeTestContextOverrides extends Partial<HubContext> {
  /** Initial clock reading (epoch ms). Alias: initialTime. */
  startTime?: number;
  initialTime?: number;
  classifierResult?: ClassifyResult;
  dispatchOutcome?: DispatchOutcome;
  connectedDaemonIds?: Iterable<string>;
}

export type TestContext = HubContext & {
  clock: TestClock;
  fakes: Fakes;
  ctx: TestContext;
};

const TEST_SECRETS: HubSecrets = {
  webhookSecret: "test-webhook-secret",
  pepper: "test-pepper",
  completionSecret: "test-completion-secret",
  appId: "123456",
  appPrivateKeyPem: "-----BEGIN PRIVATE KEY-----\ntest-key\n-----END PRIVATE KEY-----\n",
};

function makeFakeGitHub(now: () => number): FakeGitHubClient {
  const calls: RecordedCall[] = [];
  const record = (method: string, args: unknown[]): void => {
    calls.push({ method, args });
  };
  const results: GitHubFakeResults = {
    createComment: { id: 1, url: "https://github.test/comments/1" },
    issueComments: [],
    appBotLogin: "forge-relay[bot]",
    listPullRequestFiles: [],
    pullRequests: [],
    workflowRuns: [],
    mintScopedToken: { token: "test-installation-token", expiresAt: now() + 3_600_000 },
    botIdentity: { slug: "forge-relay-test", userId: 987654 },
    listInstallations: [],
    listInstallationRepos: [],
    listFailedDeliveries: [],
  };
  // Deterministic reaction ids: the first created reaction is 1000.
  let nextReactionId = 1000;
  return {
    calls,
    results,
    async addReaction(installationId, repo, target, content): Promise<number> {
      record("addReaction", [installationId, repo, target, content]);
      const id = nextReactionId;
      nextReactionId += 1;
      return id;
    },
    async deleteReaction(installationId, repo, target, reactionId): Promise<void> {
      record("deleteReaction", [installationId, repo, target, reactionId]);
    },
    async createComment(installationId, repo, issueNumber, body) {
      record("createComment", [installationId, repo, issueNumber, body]);
      results.issueComments.push({
        id: results.createComment.id,
        body: String(body),
        authorLogin: results.appBotLogin,
        authorType: "Bot",
      });
      return results.createComment;
    },
    async listIssueComments(installationId, repo, issueNumber, max = Number.POSITIVE_INFINITY) {
      record("listIssueComments", [installationId, repo, issueNumber, max]);
      return results.issueComments.slice(0, max);
    },
    async getAppBotLogin() {
      record("getAppBotLogin", []);
      return results.appBotLogin;
    },
    async listPullRequestFiles(installationId, repo, prNumber, max) {
      record("listPullRequestFiles", [installationId, repo, prNumber, max]);
      return results.listPullRequestFiles;
    },
    async getPullRequest(installationId, repo, prNumber) {
      record("getPullRequest", [installationId, repo, prNumber]);
      return results.pullRequests.find((pr) => pr.number === prNumber) ?? null;
    },
    async getWorkflowRun(installationId, repo, runId) {
      record("getWorkflowRun", [installationId, repo, runId]);
      return results.workflowRuns.find((run) => run.id === runId) ?? null;
    },
    async rerunFailedJobs(repo, runId, scopedToken): Promise<void> {
      record("rerunFailedJobs", [repo, runId, scopedToken]);
    },
    async listOpenPullRequestsByHead(installationId, repo, headOwner, headBranch) {
      record("listOpenPullRequestsByHead", [installationId, repo, headOwner, headBranch]);
      return results.pullRequests.filter(
        (pr) =>
          pr.headRef === headBranch &&
          (pr.headRepoFullName === null || pr.headRepoFullName.split("/")[0] === headOwner),
      );
    },
    async mintScopedToken(installationId, repos, permissions) {
      record("mintScopedToken", [installationId, repos, permissions]);
      return results.mintScopedToken;
    },
    async revokeToken(token): Promise<void> {
      record("revokeToken", [token]);
    },
    async getBotIdentity(installationId) {
      record("getBotIdentity", [installationId]);
      return results.botIdentity;
    },
    async listInstallations() {
      record("listInstallations", []);
      return results.listInstallations.map((entry) => ({
        ...entry,
        permissions: entry.permissions ?? {},
        events: entry.events ?? [],
      }));
    },
    async listInstallationRepos(installationId) {
      record("listInstallationRepos", [installationId]);
      return results.listInstallationRepos;
    },
    async listFailedDeliveries(sinceMs) {
      record("listFailedDeliveries", [sinceMs]);
      return results.listFailedDeliveries;
    },
    async redeliver(deliveryId): Promise<void> {
      record("redeliver", [deliveryId]);
    },
  };
}

function makeFakeClassifier(result?: ClassifyResult): FakeDeviceClassifier {
  const inputs: ClassifyInput[] = [];
  const fake: FakeDeviceClassifier = {
    inputs,
    calls: inputs,
    result: result ?? {
      device: "unsure",
      confidence: 0,
      reason: "test fake classifier",
      model: "fake-model",
    },
    async classify(input: ClassifyInput): Promise<ClassifyResult> {
      inputs.push(input);
      return fake.result;
    },
  };
  return fake;
}

function makeFakeSockets(): FakeSocketTransport {
  const sent = new Map<string, string[]>();
  const attempts: SentFrame[] = [];
  const closed: ClosedSocket[] = [];
  const connectedIds = new Set<string>();
  const generations = new Map<string, number>();

  const fake: FakeSocketTransport = {
    sent,
    frames: sent,
    attempts,
    closed,
    connectedIds,
    generations,
    send(daemonId: string, frame: string): boolean {
      attempts.push({ daemonId, frame });
      if (fake.connected(daemonId) === undefined) return false;
      const frames = sent.get(daemonId) ?? [];
      frames.push(frame);
      sent.set(daemonId, frames);
      return true;
    },
    close(daemonId: string, code: number, reason: string): void {
      closed.push({ daemonId, code, reason });
      fake.disconnect(daemonId);
    },
    connected(daemonId: string): { generation: number } | undefined {
      const generation = generations.get(daemonId);
      if (generation !== undefined) return { generation };
      if (connectedIds.has(daemonId)) return { generation: 1 };
      return undefined;
    },
    setConnected(daemonId: string, generation = 1): void {
      connectedIds.add(daemonId);
      generations.set(daemonId, generation);
    },
    disconnect(daemonId: string): void {
      connectedIds.delete(daemonId);
      generations.delete(daemonId);
    },
    framesFor(daemonId: string): string[] {
      return sent.get(daemonId) ?? [];
    },
  };
  return fake;
}

function makeFakeDispatcher(outcome?: DispatchOutcome): FakeDispatcher {
  const calls: RecordedCall[] = [];
  const fake: FakeDispatcher = {
    calls,
    tryDispatchCalls: [],
    outcome: outcome ?? "dispatched",
    nextTimer: null,
    async tryDispatch(_ctx: HubContext, runId: string): Promise<DispatchOutcome> {
      calls.push({ method: "tryDispatch", args: [runId] });
      fake.tryDispatchCalls.push(runId);
      return fake.outcome;
    },
    async onConnected(_ctx: HubContext, daemonId: string, generation: number): Promise<void> {
      calls.push({ method: "onConnected", args: [daemonId, generation] });
    },
    async onMessage(
      _ctx: HubContext,
      daemonId: string,
      generation: number,
      raw: string,
    ): Promise<void> {
      calls.push({ method: "onMessage", args: [daemonId, generation, raw] });
    },
    async onDisconnected(_ctx: HubContext, daemonId: string, generation: number): Promise<void> {
      calls.push({ method: "onDisconnected", args: [daemonId, generation] });
    },
    async runTimers(_ctx: HubContext): Promise<void> {
      calls.push({ method: "runTimers", args: [] });
    },
    nextTimerAt(_ctx: HubContext): number | null {
      calls.push({ method: "nextTimerAt", args: [] });
      return fake.nextTimer;
    },
  };
  return fake;
}

export function makeTestContext(overrides: MakeTestContextOverrides = {}): TestContext {
  const {
    startTime,
    initialTime,
    classifierResult,
    dispatchOutcome,
    connectedDaemonIds,
    ...contextOverrides
  } = overrides;

  let current = startTime ?? initialTime ?? TEST_EPOCH_MS;
  const clock: TestClock = {
    now: () => current,
    advance(ms: number): number {
      current += ms;
      return current;
    },
    set(ms: number): number {
      current = ms;
      return current;
    },
  };

  const sql: Sql = contextOverrides.sql ?? nodeSql();
  migrate(sql);

  const logs: LogEntry[] = [];
  const github = makeFakeGitHub(clock.now);
  const classifier = makeFakeClassifier(classifierResult);
  const sockets = makeFakeSockets();
  const dispatcher = makeFakeDispatcher(dispatchOutcome);
  for (const daemonId of connectedDaemonIds ?? []) {
    sockets.setConnected(daemonId);
  }

  let uuidCounter = 0;
  let rngState = 0x9e3779b9;
  const deterministicRandomBytes = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      // xorshift32 — deterministic across contexts, only for tests.
      rngState ^= rngState << 13;
      rngState ^= rngState >>> 17;
      rngState ^= rngState << 5;
      rngState >>>= 0;
      out[i] = rngState & 0xff;
    }
    return out;
  };

  const ctx: HubContext = {
    sql,
    now: clock.now,
    uuid(): string {
      uuidCounter += 1;
      return `00000000-0000-4000-8000-${uuidCounter.toString(16).padStart(12, "0")}`;
    },
    randomBytes: deterministicRandomBytes,
    secrets: { ...TEST_SECRETS },
    publicUrl: "https://hub.test",
    github,
    classifier,
    sockets,
    dispatcher,
    log(level, event, fields): void {
      logs.push({ level, event, fields, at: clock.now() });
    },
  };

  // Explicit overrides (secrets, publicUrl, a custom fake, ...) win.
  Object.assign(ctx, contextOverrides);

  const fakes: Fakes = {
    github: ctx.github as FakeGitHubClient,
    classifier: ctx.classifier as FakeDeviceClassifier,
    sockets: ctx.sockets as FakeSocketTransport,
    dispatcher: ctx.dispatcher as FakeDispatcher,
    logs,
  };

  const testCtx = ctx as TestContext;
  testCtx.clock = clock;
  testCtx.fakes = fakes;
  testCtx.ctx = testCtx;
  return testCtx;
}

/** Alias for makeTestContext. */
export const createTestContext = makeTestContext;
