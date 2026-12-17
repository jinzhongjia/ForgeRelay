import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { saveConfig } from "../config/store";
import { createAgentSession } from "./sessions";
import { deriveCompletionToken, hashCompletionToken } from "./completion";
import { CI_RERUN_PERMISSION_MESSAGE, rerunFailedCi } from "./ci-rerun";
import { handleMcp, handleSessionMcp } from "./mcp";
import { MCP_MODERN_PROTOCOL_VERSION } from "./mcp-protocol";
import { deriveGitHubCredentialToken, handleExecutionGitHubCredential } from "./github-credential";
import { GitHubApiError } from "../github/app-auth";
import { UpstreamFailure } from "../failures";
import type { GitHubPullRequestDetails, GitHubWorkflowRunDetails } from "../github/types";

const REPO = "owner/repo";
const HEAD_SHA = "1f85d4b0cde0c50c65c6498c7691a8f87d67a0ba";
const RUN_ID = "run-ci-1";
const EXECUTION_ID = "exec-ci-1";
const WORKFLOW_RUN_ID = 980001;
const ATTEMPT = 2;
const SECRET_TOKEN = "ghs_rerun_secret_token_1234567890abcdef";

function ciConfigYaml(options: { rerun?: boolean; actionsRead?: boolean } = {}): string {
  return [
    "repo: owner/repo",
    "environments:",
    "  - name: linux",
    "    kind: daemon",
    "    daemon: linux-box",
    "    cwd: /src/repo",
    "triggers:",
    "  - name: ci",
    "    on: github.pull_request_ci_failed",
    "    max_runtime: 1h",
    "    filters: { from_users: [me] }",
    "    steps:",
    "      - id: analyze",
    "        environment: linux",
    "        max_runtime: 30m",
    "        idle_timeout: 10m",
    "        agent: { provider: claude, mode: plan }",
    options.rerun === false ? "" : "        rerun_failed_ci: true",
    "        prompt:",
    '          - text: "Analyze CI"',
    "        github:",
    "          permissions:",
    options.actionsRead === false ? "            actions: write" : "            actions: read",
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function seedCiProject(
  ctx: TestContext,
  options: { rerun?: boolean; actionsRead?: boolean } = {},
): { projectId: string; version: number } {
  const result = saveConfig(
    { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
    { yaml: ciConfigYaml(options), author: "test", baseVersion: null },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("seed ci config failed");
  return { projectId: result.projectId, version: result.version };
}

interface SeedOptions {
  executionId?: string;
  runId?: string;
  flag?: boolean;
  sessionId?: string | null;
  executionStatus?: string;
  runStatus?: string;
  repo?: string;
  headSha?: string;
  context?: Record<string, unknown>;
  launchIntent?: Record<string, unknown>;
}

async function seedCiExecution(
  ctx: TestContext,
  options: SeedOptions = {},
): Promise<{ executionId: string; runId: string; token: string; sessionToken?: string }> {
  const project = seedCiProject(ctx, { rerun: options.flag !== false });
  const executionId = options.executionId ?? EXECUTION_ID;
  const runId = options.runId ?? RUN_ID;
  const token = await deriveCompletionToken(ctx.secrets.completionSecret, executionId);
  const hash = await hashCompletionToken(token);
  const now = ctx.now();
  const context = {
    repo: options.repo ?? REPO,
    number: 7,
    title: "PR",
    url: "https://github.test/owner/repo/pull/7",
    actor: "me",
    headSha: options.headSha ?? HEAD_SHA,
    workflowName: "CI",
    workflowRunId: WORKFLOW_RUN_ID,
    workflowRunUrl: "https://github.test/actions/runs/980001",
    workflowRunAttempt: ATTEMPT,
    labels: [],
    body: "",
    isPullRequest: true,
    contextText: "context",
    ...(options.context ?? {}),
  };
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, 'ci', ?, ?, 42, 7, '{}', 'prompt', ?, ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    project.projectId,
    project.version,
    options.runStatus ?? "running",
    options.repo ?? REPO,
    JSON.stringify(context),
    now + 3_600_000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, 0, 'analyze', ?, ?, ?, ?)",
    `step-${executionId}`,
    runId,
    executionId,
    options.executionStatus ?? "running",
    now,
    now,
  );
  const intent =
    options.launchIntent ??
    (options.flag === false
      ? {}
      : { rerunFailedCi: true, github: { permissions: { actions: "read" } } });
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'daemon-ci', ?, ?, ?, ?, ?, ?, ?)",
    executionId,
    runId,
    `step-${executionId}`,
    options.executionStatus ?? "running",
    options.sessionId ?? null,
    JSON.stringify(intent),
    hash,
    now + 3_600_000,
    now,
    now,
  );

  ctx.fakes.github.results.pullRequests = [
    {
      number: 7,
      title: "PR",
      body: "",
      htmlUrl: "https://github.test/owner/repo/pull/7",
      authorLogin: "me",
      authorAssociation: "OWNER",
      draft: false,
      state: "open",
      headSha: (options.headSha ?? HEAD_SHA).toLowerCase(),
      headRef: "feature",
      headRepoFullName: REPO,
      raw: {},
    },
  ];
  ctx.fakes.github.results.workflowRuns = [workflowRun({ headSha: options.headSha ?? HEAD_SHA })];
  ctx.fakes.github.results.mintScopedToken = {
    token: SECRET_TOKEN,
    expiresAt: now + 3_600_000,
  };
  return { executionId, runId, token };
}

function workflowRun(overrides: Partial<GitHubWorkflowRunDetails> = {}): GitHubWorkflowRunDetails {
  return {
    id: WORKFLOW_RUN_ID,
    status: "completed",
    conclusion: "failure",
    event: "pull_request",
    headSha: HEAD_SHA,
    runAttempt: ATTEMPT,
    workflowId: 555,
    path: ".github/workflows/ci.yml",
    name: "CI",
    ...overrides,
  };
}

function callsOf(ctx: TestContext, method: string): unknown[][] {
  return ctx.fakes.github.calls.filter((call) => call.method === method).map((call) => call.args);
}

function claimRows(ctx: TestContext): Array<Record<string, unknown>> {
  return ctx.sql.all("SELECT * FROM ci_reruns ORDER BY created_at ASC");
}

function auditRows(ctx: TestContext): Array<{
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}> {
  return ctx.sql.all(
    "SELECT actor, action, target, detail FROM audit_log WHERE action = 'ci.rerun' ORDER BY id ASC",
  );
}

function allTableText(ctx: TestContext): string {
  const tables = ctx.sql
    .all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .map((row) => row.name);
  const chunks: string[] = [];
  for (const table of tables) {
    const rows = ctx.sql.all<Record<string, unknown>>(`SELECT * FROM "${table}"`);
    chunks.push(JSON.stringify(rows));
  }
  return chunks.join("\n");
}

describe("rerunFailedCi hub logic", () => {
  it("starts one rerun with a repo-scoped actions: write token, revokes it, and audits ci.rerun", async () => {
    const ctx = makeTestContext();
    const { executionId, runId } = await seedCiExecution(ctx);

    const result = await rerunFailedCi(ctx, executionId);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("re-run requested");

    expect(callsOf(ctx, "getPullRequest")).toEqual([[42, REPO, 7]]);
    expect(callsOf(ctx, "getWorkflowRun")).toEqual([[42, REPO, WORKFLOW_RUN_ID]]);
    expect(callsOf(ctx, "mintScopedToken")).toEqual([[42, [REPO], { actions: "write" }]]);
    expect(callsOf(ctx, "rerunFailedJobs")).toEqual([[REPO, WORKFLOW_RUN_ID, SECRET_TOKEN]]);
    expect(callsOf(ctx, "revokeToken")).toEqual([[SECRET_TOKEN]]);
    // Never uses the cached installation token path for the POST.
    expect(callsOf(ctx, "rerunFailedJobs")[0]?.[2]).not.toBe("test-installation-token");

    expect(claimRows(ctx)).toEqual([
      expect.objectContaining({
        repo_full_name: REPO,
        head_sha: HEAD_SHA,
        workflow_key: "id:555",
        workflow_run_id: WORKFLOW_RUN_ID,
        run_id: runId,
        execution_id: executionId,
        status: "started",
      }),
    ]);
    expect(auditRows(ctx)).toEqual([
      {
        actor: `execution:${executionId}`,
        action: "ci.rerun",
        target: runId,
        detail: JSON.stringify({ repo: REPO, workflowRunId: WORKFLOW_RUN_ID, status: "started" }),
      },
    ]);
    // No token anywhere: response, logs, audit rows, tables, lease table.
    expect(JSON.stringify(result)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(auditRows(ctx))).not.toContain(SECRET_TOKEN);
    expect(allTableText(ctx)).not.toContain(SECRET_TOKEN);
    expect(ctx.sql.all("SELECT * FROM token_leases")).toEqual([]);
  });

  it("normalises repo and head SHA to lower case in the claim key", async () => {
    const ctx = makeTestContext();
    const { executionId } = await seedCiExecution(ctx, {
      repo: "Owner/Repo",
      headSha: HEAD_SHA.toUpperCase(),
    });
    const result = await rerunFailedCi(ctx, executionId);
    expect(result.ok).toBe(true);
    const row = claimRows(ctx)[0]!;
    expect(row["repo_full_name"]).toBe("owner/repo");
    expect(row["head_sha"]).toBe(HEAD_SHA);
    expect(callsOf(ctx, "getPullRequest")).toEqual([[42, "Owner/Repo", 7]]);
    expect(callsOf(ctx, "mintScopedToken")).toEqual([[42, ["Owner/Repo"], { actions: "write" }]]);
  });

  it("concurrent calls make exactly one POST; repeated calls say already re-run once", async () => {
    const ctx = makeTestContext();
    const { executionId } = await seedCiExecution(ctx);
    const [first, second] = await Promise.all([
      rerunFailedCi(ctx, executionId),
      rerunFailedCi(ctx, executionId),
    ]);
    const results = [first, second];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)?.message).toContain("already re-run once");
    expect(callsOf(ctx, "rerunFailedJobs")).toHaveLength(1);
    expect(callsOf(ctx, "mintScopedToken")).toHaveLength(1);
    expect(claimRows(ctx)).toHaveLength(1);

    const third = await rerunFailedCi(ctx, executionId);
    expect(third.ok).toBe(false);
    expect(third.message).toContain("already re-run once");
    expect(callsOf(ctx, "rerunFailedJobs")).toHaveLength(1);
    expect(callsOf(ctx, "mintScopedToken")).toHaveLength(1);
  });

  it("refuses when the PR has newer commits, is closed, or lookup fails", async () => {
    const ctx = makeTestContext();
    const { executionId } = await seedCiExecution(ctx);
    ctx.fakes.github.results.pullRequests[0]!.headSha = "2".repeat(40);
    const newer = await rerunFailedCi(ctx, executionId);
    expect(newer.ok).toBe(false);
    expect(newer.message).toContain("the PR has newer commits");
    expect(callsOf(ctx, "mintScopedToken")).toEqual([]);
    expect(callsOf(ctx, "rerunFailedJobs")).toEqual([]);
    expect(claimRows(ctx)).toEqual([]);

    ctx.fakes.github.results.pullRequests[0]!.headSha = HEAD_SHA;
    ctx.fakes.github.results.pullRequests[0]!.state = "closed";
    const closed = await rerunFailedCi(ctx, executionId);
    expect(closed.ok).toBe(false);
    expect(callsOf(ctx, "getWorkflowRun")).toEqual([]);

    ctx.fakes.github.results.pullRequests[0]!.state = "open";
    ctx.fakes.github.getPullRequest = async () => {
      throw new UpstreamFailure("network down", "network");
    };
    const failed = await rerunFailedCi(ctx, executionId);
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("could not be reached");
    expect(callsOf(ctx, "rerunFailedJobs")).toEqual([]);
  });

  it("refuses workflow-run conditions: completed failure/timed_out, PR event, same head, same attempt", async () => {
    const cases: Array<{ override: Partial<GitHubWorkflowRunDetails>; match: RegExp }> = [
      { override: { status: "in_progress" }, match: /not completed/ },
      { override: { conclusion: "success" }, match: /did not fail/ },
      { override: { event: "push" }, match: /pull_request/ },
      { override: { headSha: "2".repeat(40) }, match: /different commit/ },
      { override: { runAttempt: ATTEMPT + 1 }, match: /already re-ran/ },
      { override: { workflowId: null, path: null, name: null }, match: /workflow identity/ },
    ];
    for (const testCase of cases) {
      const ctx = makeTestContext();
      const { executionId } = await seedCiExecution(ctx);
      ctx.fakes.github.results.workflowRuns = [workflowRun(testCase.override)];
      const result = await rerunFailedCi(ctx, executionId);
      expect(result.ok, JSON.stringify(testCase.override)).toBe(false);
      expect(result.message).toMatch(testCase.match);
      expect(callsOf(ctx, "mintScopedToken")).toEqual([]);
      expect(callsOf(ctx, "rerunFailedJobs")).toEqual([]);
      expect(claimRows(ctx)).toEqual([]);
    }

    // timed_out is accepted.
    const ctx = makeTestContext();
    const { executionId } = await seedCiExecution(ctx);
    ctx.fakes.github.results.workflowRuns = [workflowRun({ conclusion: "timed_out" })];
    expect((await rerunFailedCi(ctx, executionId)).ok).toBe(true);

    // Malformed/null workflow run response is refused.
    const badCtx = makeTestContext();
    const bad = await seedCiExecution(badCtx);
    badCtx.fakes.github.results.workflowRuns = [];
    expect((await rerunFailedCi(badCtx, bad.executionId)).ok).toBe(false);
    const malformedCtx = makeTestContext();
    const malformed = await seedCiExecution(malformedCtx);
    malformedCtx.fakes.github.results.workflowRuns = [{ ...workflowRun(), id: 0, runAttempt: -1 }];
    expect((await rerunFailedCi(malformedCtx, malformed.executionId)).ok).toBe(false);
  });

  it("refuses non-live executions/runs, non-CI triggers, missing flag, and invalid context", async () => {
    // Non-live execution.
    const terminalExec = makeTestContext();
    const a = await seedCiExecution(terminalExec, { executionStatus: "succeeded" });
    expect((await rerunFailedCi(terminalExec, a.executionId)).ok).toBe(false);

    // Terminal run.
    const terminalRun = makeTestContext();
    const b = await seedCiExecution(terminalRun, { runStatus: "failed" });
    expect((await rerunFailedCi(terminalRun, b.executionId)).ok).toBe(false);

    // Missing flag in frozen intent.
    const noFlag = makeTestContext();
    const c = await seedCiExecution(noFlag, { launchIntent: {} });
    expect((await rerunFailedCi(noFlag, c.executionId)).ok).toBe(false);

    // Trigger event is not the CI event.
    const wrongTrigger = makeTestContext();
    const d = await seedCiExecution(wrongTrigger);
    wrongTrigger.sql.run("UPDATE trigger_runs SET trigger_name = 'fix' WHERE id = ?", d.runId);
    expect((await rerunFailedCi(wrongTrigger, d.executionId)).ok).toBe(false);

    // Invalid context values (hex SHA, positive safe integers).
    const invalidContexts: Array<Record<string, unknown>> = [
      { headSha: "not-a-sha" },
      { headSha: null },
      { workflowRunId: 0 },
      { workflowRunId: "980001" },
      { workflowRunAttempt: 0 },
      { workflowRunAttempt: 1.5 },
    ];
    for (const context of invalidContexts) {
      const ctx = makeTestContext();
      const seed = await seedCiExecution(ctx, { context });
      const result = await rerunFailedCi(ctx, seed.executionId);
      expect(result.ok, JSON.stringify(context)).toBe(false);
      expect(callsOf(ctx, "getPullRequest")).toEqual([]);
      expect(callsOf(ctx, "mintScopedToken")).toEqual([]);
    }

    // Re-check inside the claim transaction: execution finishing while the
    // PR read is in flight means no claim and no API call.
    const raced = makeTestContext();
    const r = await seedCiExecution(raced);
    const originalGetPr = raced.fakes.github.getPullRequest.bind(raced.fakes.github);
    raced.fakes.github.getPullRequest = async (...args) => {
      const value = await originalGetPr(...args);
      raced.sql.run("UPDATE executions SET status = 'succeeded' WHERE id = ?", r.executionId);
      return value;
    };
    const result = await rerunFailedCi(raced, r.executionId);
    expect(result.ok).toBe(false);
    expect(claimRows(raced)).toEqual([]);
    expect(callsOf(raced, "mintScopedToken")).toEqual([]);
    expect(callsOf(raced, "rerunFailedJobs")).toEqual([]);
  });

  it("a definite 4xx rejection releases the claim and returns fixed copy (no upstream body)", async () => {
    const ctx = makeTestContext();
    const { executionId } = await seedCiExecution(ctx);
    const originalPost = ctx.fakes.github.rerunFailedJobs.bind(ctx.fakes.github);
    ctx.fakes.github.rerunFailedJobs = async (...args) => {
      await originalPost(...args);
      throw new GitHubApiError(422, "UPSTREAM_BODY_MUST_NOT_LEAK");
    };
    const rejected = await rerunFailedCi(ctx, executionId);
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toBe("GitHub rejected the CI re-run request.");
    expect(rejected.message).not.toContain("UPSTREAM_BODY");
    expect(callsOf(ctx, "revokeToken")).toEqual([[SECRET_TOKEN]]);
    expect(claimRows(ctx)).toEqual([]);
    expect(ctx.fakes.logs.some((entry) => JSON.stringify(entry).includes("UPSTREAM_BODY"))).toBe(
      false,
    );
    expect(auditRows(ctx).at(-1)?.detail).toContain('"status":"rejected"');

    // Claim was released -> a later attempt is allowed again.
    ctx.fakes.github.rerunFailedJobs = originalPost;
    const retried = await rerunFailedCi(ctx, executionId);
    expect(retried.ok).toBe(true);
    expect(callsOf(ctx, "rerunFailedJobs")).toHaveLength(2);
    expect(callsOf(ctx, "mintScopedToken")).toHaveLength(2);
  });

  it("unknown outcomes (network, timeout, 5xx) keep the claim as failed forever", async () => {
    const errors: unknown[] = [
      new UpstreamFailure("network", "network"),
      new UpstreamFailure("timeout", "timeout"),
      new GitHubApiError(503, "UPSTREAM_503_BODY"),
      new GitHubApiError(408, "UPSTREAM_408_BODY"),
    ];
    for (const error of errors) {
      const ctx = makeTestContext();
      const { executionId } = await seedCiExecution(ctx);
      const originalPost = ctx.fakes.github.rerunFailedJobs.bind(ctx.fakes.github);
      ctx.fakes.github.rerunFailedJobs = async (...args) => {
        await originalPost(...args);
        throw error;
      };
      const first = await rerunFailedCi(ctx, executionId);
      expect(first.ok).toBe(false);
      expect(first.message).toContain("outcome is unknown");
      expect(first.message).toContain("not be attempted again");
      expect(first.message).not.toContain("UPSTREAM");
      expect(callsOf(ctx, "revokeToken")).toEqual([[SECRET_TOKEN]]);
      expect(claimRows(ctx)).toEqual([
        expect.objectContaining({ repo_full_name: REPO, status: "failed" }),
      ]);
      expect(auditRows(ctx).at(-1)?.detail).toContain('"status":"failed"');

      // Kept claim blocks any later attempt (never runs twice).
      const second = await rerunFailedCi(ctx, executionId);
      expect(second.ok).toBe(false);
      expect(second.message).toContain("already re-run once");
      expect(callsOf(ctx, "rerunFailedJobs")).toHaveLength(1);
      expect(callsOf(ctx, "mintScopedToken")).toHaveLength(1);
    }
  });

  it("403 or a permission-failing mint reports the App lacks Actions write permission", async () => {
    const postCtx = makeTestContext();
    const postSeed = await seedCiExecution(postCtx);
    postCtx.fakes.github.rerunFailedJobs = async () => {
      throw new GitHubApiError(403, "upstream forbidden body");
    };
    const postResult = await rerunFailedCi(postCtx, postSeed.executionId);
    expect(postResult.ok).toBe(false);
    expect(postResult.message).toBe(CI_RERUN_PERMISSION_MESSAGE);
    expect(postResult.message).toContain("Actions write permission");
    expect(claimRows(postCtx)).toEqual([]);
    expect(callsOf(postCtx, "revokeToken")).toEqual([[SECRET_TOKEN]]);

    const mintCtx = makeTestContext();
    const mintSeed = await seedCiExecution(mintCtx);
    mintCtx.fakes.github.mintScopedToken = async () => {
      throw new GitHubApiError(403, "upstream mint forbidden");
    };
    const mintResult = await rerunFailedCi(mintCtx, mintSeed.executionId);
    expect(mintResult.ok).toBe(false);
    expect(mintResult.message).toBe(CI_RERUN_PERMISSION_MESSAGE);
    expect(callsOf(mintCtx, "rerunFailedJobs")).toEqual([]);
    expect(callsOf(mintCtx, "revokeToken")).toEqual([]);
    expect(claimRows(mintCtx)).toEqual([]);

    // 422 permission wording from the mint endpoint is also a permission failure.
    const mint422 = makeTestContext();
    const mint422Seed = await seedCiExecution(mint422);
    mint422.fakes.github.mintScopedToken = async () => {
      throw new GitHubApiError(422, "The 'actions' permission is not granted");
    };
    const result422 = await rerunFailedCi(mint422, mint422Seed.executionId);
    expect(result422.message).toBe(CI_RERUN_PERMISSION_MESSAGE);
  });

  it("workflow-run lookup failures and non-permission mint failures are fixed tool errors without a claim", async () => {
    const lookupCtx = makeTestContext();
    const lookupSeed = await seedCiExecution(lookupCtx);
    lookupCtx.fakes.github.getWorkflowRun = async () => {
      throw new UpstreamFailure("UPSTREAM_LOOKUP_BODY", "network");
    };
    const lookup = await rerunFailedCi(lookupCtx, lookupSeed.executionId);
    expect(lookup.ok).toBe(false);
    expect(lookup.message).not.toContain("UPSTREAM");
    expect(callsOf(lookupCtx, "mintScopedToken")).toEqual([]);
    expect(claimRows(lookupCtx)).toEqual([]);

    const mintCtx = makeTestContext();
    const mintSeed = await seedCiExecution(mintCtx);
    mintCtx.fakes.github.mintScopedToken = async () => {
      throw new UpstreamFailure("UPSTREAM_MINT_BODY", "network");
    };
    const mint = await rerunFailedCi(mintCtx, mintSeed.executionId);
    expect(mint.ok).toBe(false);
    expect(mint.message).toContain("could not be reached");
    expect(mint.message).not.toContain("UPSTREAM");
    expect(callsOf(mintCtx, "rerunFailedJobs")).toEqual([]);
    expect(claimRows(mintCtx)).toEqual([]);
  });

  it("a failed revoke does not change the started result", async () => {
    const ctx = makeTestContext();
    const { executionId } = await seedCiExecution(ctx);
    ctx.fakes.github.revokeToken = async () => {
      throw new Error(`revoke failed for ${SECRET_TOKEN}`);
    };
    const result = await rerunFailedCi(ctx, executionId);
    expect(result.ok).toBe(true);
    expect(claimRows(ctx)[0]?.["status"]).toBe("started");
    expect(ctx.fakes.logs.some((entry) => entry.event === "ci_rerun.revoke_failed")).toBe(true);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(SECRET_TOKEN);
  });

  it("agent credential endpoint permissions stay the configured actions: read", async () => {
    const ctx = makeTestContext();
    ctx.sql.run(
      "INSERT INTO daemons (id, slug, machine_id, name, permissions, credential_verifier, status, generation, max_concurrent, connected, created_at) " +
        "VALUES ('daemon-ci', 'linux-box', 'machine-ci', 'CI Box', '[\"hub.execute\"]', 'verifier', 'active', 1, 1, 1, ?)",
      ctx.now(),
    );
    const { executionId } = await seedCiExecution(ctx, {
      launchIntent: {
        rerunFailedCi: true,
        github: { permissions: { actions: "read", contents: "read" } },
        refreshableCredentials: true,
        temporaryCredentials: true,
      },
    });
    const capability = await deriveGitHubCredentialToken(ctx.secrets.completionSecret, {
      kind: "execution",
      id: executionId,
    });
    const res = await handleExecutionGitHubCredential(
      ctx,
      executionId,
      new Request(`https://hub.test/agent-executions/${executionId}/github-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${capability}` },
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(callsOf(ctx, "mintScopedToken")).toEqual([
      [42, [REPO], { actions: "read", contents: "read" }],
    ]);
  });
});

// --- MCP discovery/call semantics -----------------------------------------

type Endpoint = "execution" | "session";

interface McpSeeds {
  ctx: TestContext;
  executionId: string;
  token: string;
  sessionId?: string;
  sessionToken?: string;
}

async function seedMcpExecution(
  options: { flag?: boolean; session?: boolean; executionId?: string } = {},
): Promise<McpSeeds> {
  const ctx = makeTestContext();
  const executionId = options.executionId ?? EXECUTION_ID;
  let sessionId: string | undefined;
  let sessionToken: string | undefined;
  if (options.session === true) {
    sessionId = "session-ci-1";
    sessionToken = await deriveCompletionToken(
      ctx.secrets.completionSecret,
      `session:${sessionId}`,
    );
    createAgentSession(ctx, {
      id: sessionId,
      projectId: "unused-project",
      continuationKey: "ci-session",
      daemonId: "daemon-ci",
      compatibility: "fp",
      capabilityTokenHash: await hashCompletionToken(sessionToken),
    });
  }
  const seeded = await seedCiExecution(ctx, {
    executionId,
    flag: options.flag !== false,
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  return { ctx, executionId, token: seeded.token, sessionId, sessionToken };
}

function legacyBody(method: string, params: Record<string, unknown> = {}): Record<string, unknown> {
  return { jsonrpc: "2.0", id: 1, method, params };
}

function modernBody(method: string, params: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
      ...params,
    },
  };
}

async function sendMcp(
  seeds: McpSeeds,
  endpoint: Endpoint,
  body: Record<string, unknown>,
  era: "legacy" | "modern",
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${endpoint === "execution" ? seeds.token : seeds.sessionToken!}`,
  };
  if (era === "modern") {
    headers["mcp-protocol-version"] = MCP_MODERN_PROTOCOL_VERSION;
    headers["mcp-method"] = String(body["method"]);
    const params = body["params"] as Record<string, unknown>;
    if (body["method"] === "tools/call") {
      headers["mcp-name"] = String(params["name"]);
    }
  }
  const url =
    endpoint === "execution"
      ? `/agent-executions/${seeds.executionId}/mcp`
      : `/agent-sessions/${seeds.sessionId}/mcp`;
  const request = new Request(`https://hub.test${url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return endpoint === "execution"
    ? handleMcp(seeds.ctx, seeds.executionId, request)
    : handleSessionMcp(seeds.ctx, seeds.sessionId!, request);
}

async function listToolNamesLegacy(
  seeds: McpSeeds,
  endpoint: Endpoint,
  era: "legacy" | "modern",
): Promise<Array<{ name: string; inputSchema: Record<string, unknown> }>> {
  const body = era === "legacy" ? legacyBody("tools/list") : modernBody("tools/list");
  const res = await sendMcp(seeds, endpoint, body, era);
  expect(res.status).toBe(200);
  const json = (await res.json()) as {
    result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
  };
  return json.result.tools;
}

async function callToolLegacyOrModern(
  seeds: McpSeeds,
  endpoint: Endpoint,
  args: Record<string, unknown>,
  era: "legacy" | "modern",
): Promise<{ json: any; status: number }> {
  const body =
    era === "legacy"
      ? legacyBody("tools/call", { name: "rerun_failed_ci", arguments: args })
      : modernBody("tools/call", { name: "rerun_failed_ci", arguments: args });
  const res = await sendMcp(seeds, endpoint, body, era);
  return { json: await res.json(), status: res.status };
}

function unknownCall(
  seeds: McpSeeds,
  endpoint: Endpoint,
  era: "legacy" | "modern",
): Promise<Response> {
  const args = endpoint === "session" ? { executionId: seeds.executionId } : {};
  const body =
    era === "legacy"
      ? legacyBody("tools/call", { name: "unknown_tool", arguments: args })
      : modernBody("tools/call", { name: "unknown_tool", arguments: args });
  return sendMcp(seeds, endpoint, body, era);
}

describe("rerun_failed_ci MCP tool (both eras, both endpoints)", () => {
  it("lists rerun_failed_ci only with the frozen flag on execution and session endpoints", async () => {
    for (const era of ["legacy", "modern"] as const) {
      const allowed = await seedMcpExecution({ flag: true, session: true });
      const execTools = await listToolNamesLegacy(allowed, "execution", era);
      expect(execTools.map((t) => t.name)).toEqual([
        "reply",
        "finish_execution",
        "rerun_failed_ci",
      ]);
      const rerun = execTools.find((t) => t.name === "rerun_failed_ci")!;
      expect(rerun.inputSchema["properties"]).toEqual({});
      expect(rerun.inputSchema["additionalProperties"]).toBe(false);

      const sessionTools = await listToolNamesLegacy(allowed, "session", era);
      expect(sessionTools.map((t) => t.name)).toEqual([
        "reply",
        "finish_execution",
        "rerun_failed_ci",
      ]);
      const sessionRerun = sessionTools.find((t) => t.name === "rerun_failed_ci")!;
      expect(
        (sessionRerun.inputSchema["properties"] as Record<string, unknown>)["executionId"],
      ).toBeDefined();
      expect(sessionRerun.inputSchema["required"]).toEqual(["executionId"]);

      const denied = await seedMcpExecution({ flag: false, session: true });
      expect((await listToolNamesLegacy(denied, "execution", era)).map((t) => t.name)).toEqual([
        "reply",
        "finish_execution",
      ]);
      expect((await listToolNamesLegacy(denied, "session", era)).map((t) => t.name)).toEqual([
        "reply",
        "finish_execution",
      ]);
    }
  });

  it("calling without the flag behaves exactly like an unknown tool in both eras/endpoints", async () => {
    for (const era of ["legacy", "modern"] as const) {
      for (const endpoint of ["execution", "session"] as const) {
        const seeds = await seedMcpExecution({ flag: false, session: true });
        const args = endpoint === "session" ? { executionId: seeds.executionId } : {};
        const rerun = await callToolLegacyOrModern(seeds, endpoint, args, era);
        const unknownRes = await unknownCall(seeds, endpoint, era);
        const unknown = { status: unknownRes.status, json: (await unknownRes.json()) as any };
        expect(rerun.status, `${era}/${endpoint}`).toBe(unknown.status);
        if (era === "legacy") {
          expect(rerun.json.result.isError).toBe(true);
          expect(rerun.json.result.content[0].text).toBe("Tool rerun_failed_ci not found");
          expect(unknown.json.result.isError).toBe(true);
          expect(unknown.json.result.content[0].text).toBe("Tool unknown_tool not found");
        } else {
          expect(rerun.json.error.code).toBe(-32602);
          expect(rerun.json.error.message).toBe("Tool rerun_failed_ci not found");
          expect(unknown.json.error.code).toBe(-32602);
          expect(unknown.json.error.message).toBe("Tool unknown_tool not found");
        }
        expect(callsOf(seeds.ctx, "mintScopedToken")).toEqual([]);
        expect(callsOf(seeds.ctx, "rerunFailedJobs")).toEqual([]);
      }
    }
  });

  it("calls rerun_failed_ci in both eras and endpoints with no arguments", async () => {
    for (const era of ["legacy", "modern"] as const) {
      for (const endpoint of ["execution", "session"] as const) {
        const seeds = await seedMcpExecution({ flag: true, session: true });
        const args = endpoint === "session" ? { executionId: seeds.executionId } : {};
        const result = await callToolLegacyOrModern(seeds, endpoint, args, era);
        expect(result.status, `${era}/${endpoint}`).toBe(200);
        if (era === "legacy") {
          expect(result.json.result.isError).toBeUndefined();
          expect(result.json.result.content[0].text).toContain("re-run requested");
        } else {
          expect(result.json.error).toBeUndefined();
          expect(result.json.result.isError).toBeUndefined();
          expect(result.json.result.content[0].text).toContain("re-run requested");
          expect(result.json.result.resultType).toBe("complete");
        }
        expect(callsOf(seeds.ctx, "rerunFailedJobs")).toHaveLength(1);
      }
    }
  });

  it("rejects unknown arguments as a tool error (but flag-less remains unknown tool)", async () => {
    for (const era of ["legacy", "modern"] as const) {
      const exec = await seedMcpExecution({ flag: true, session: true });
      const execBad = await callToolLegacyOrModern(exec, "execution", { extra: true }, era);
      expect(execBad.json.result.isError).toBe(true);
      expect(execBad.json.result.content[0].text).toContain("takes no arguments");
      expect(callsOf(exec.ctx, "rerunFailedJobs")).toEqual([]);

      const sessionBad = await callToolLegacyOrModern(
        exec,
        "session",
        { executionId: exec.executionId, extra: true },
        era,
      );
      expect(sessionBad.json.result.isError).toBe(true);
      expect(sessionBad.json.result.content[0].text).toContain("takes no arguments");
      expect(callsOf(exec.ctx, "rerunFailedJobs")).toEqual([]);

      const denied = await seedMcpExecution({ flag: false, session: true });
      const noFlag = await callToolLegacyOrModern(denied, "execution", { extra: true }, era);
      if (era === "legacy") {
        expect(noFlag.json.result.isError).toBe(true);
        expect(noFlag.json.result.content[0].text).toBe("Tool rerun_failed_ci not found");
      } else {
        expect(noFlag.json.error.code).toBe(-32602);
        expect(noFlag.json.error.message).toBe("Tool rerun_failed_ci not found");
      }
    }
  });

  it("refuses a foreign execution in a session and does not list the tool for it", async () => {
    // Session A has its own execution without the flag; session B has one with the flag.
    const a = await seedMcpExecution({ flag: false, session: true, executionId: "exec-session-a" });
    // Rename session A's execution id and create a foreign execution in another session.
    const ctx = a.ctx;
    const foreignToken = await deriveCompletionToken(ctx.secrets.completionSecret, "exec-foreign");
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-foreign', ?, 'step-exec-foreign', 'daemon-ci', 'running', 'session-other', ?, ?, ?, ?, ?)",
      a.executionId,
      JSON.stringify({ rerunFailedCi: true }),
      await hashCompletionToken(foreignToken),
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );

    for (const era of ["legacy", "modern"] as const) {
      const tools = await listToolNamesLegacy(a, "session", era);
      expect(tools.map((t) => t.name)).toEqual(["reply", "finish_execution"]);
      const res = await callToolLegacyOrModern(a, "session", { executionId: "exec-foreign" }, era);
      expect(res.json.result.isError).toBe(true);
      expect(res.json.result.content[0].text).toContain("not live in this agent session");
      expect(callsOf(ctx, "rerunFailedJobs")).toEqual([]);
      expect(callsOf(ctx, "mintScopedToken")).toEqual([]);
    }
  });
});
