import type { Sql } from "../db/sql";
import type { HubContext } from "../hub/context";
import type {
  GitHubClient,
  GitHubPullRequestDetails,
  GitHubWorkflowRunDetails,
} from "../github/types";
import { workflowKeyFor } from "../github/classification";
import { PULL_REQUEST_CI_FAILED_EVENT } from "../github/workflow-run";
import { getRevision } from "../config/store";
import { audit } from "../hub/audit";
import {
  classifyFailure,
  failureReference,
  reportFailure,
  shouldCorrelateFailure,
  withReference,
  type FailureKind,
} from "../failures";

// Hub-owned `rerun_failed_ci` MCP tool (github.pull_request_ci_failed runs).
// The analysis agent never receives `actions: write`: every fact used for the
// decision comes from server state (execution launch intent + trigger_runs
// row/context + fresh GitHub reads), at most one POST is made per
// (repo, head SHA, workflow) behind the ci_reruns unique claim, and the
// Hub mints a temporary token scoped to exactly this repo with exactly
// `{ actions: "write" }` only for that single POST before revoking it in
// `finally`. Tokens are never stored, logged or returned to the agent.

export interface CiRerunDeps {
  sql: Sql;
  now(): number;
  uuid(): string;
  randomBytes(n: number): Uint8Array;
  github: Pick<
    GitHubClient,
    "getPullRequest" | "getWorkflowRun" | "mintScopedToken" | "revokeToken" | "rerunFailedJobs"
  >;
  log: HubContext["log"];
}

export interface CiRerunResult {
  ok: boolean;
  message: string;
}

const LIVE_EXECUTION_STATUSES = new Set(["pending", "spawning", "running"]);
const LIVE_RUN_STATUSES = new Set(["accepted", "queued", "running"]);
const HEX_SHA = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;
const REPO_FULL_NAME = /^[^/\s]+\/[^/\s]+$/u;

export const CI_RERUN_PERMISSION_MESSAGE = "The GitHub App lacks Actions write permission.";

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return null;
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { status?: unknown; statusCode?: unknown };
  if (typeof record.status === "number" && Number.isFinite(record.status)) return record.status;
  if (typeof record.statusCode === "number" && Number.isFinite(record.statusCode)) {
    return record.statusCode;
  }
  return undefined;
}

function errorText(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "";
  }
}

/** Permission signals from a failed token mint (never surfaced to the agent). */
function isPermissionMintFailure(
  error: unknown,
  status: number | undefined,
  kind: FailureKind,
): boolean {
  if (status === 403 || kind === "forbidden") return true;
  if (status === 422 || kind === "validation") {
    return /permission|not granted|not allowed|access/iu.test(errorText(error));
  }
  return false;
}

/** True when GitHub definitely rejected the POST (a 4xx/known refusal, not unknown). */
function isDefiniteRejection(
  error: unknown,
  status: number | undefined,
  kind: FailureKind,
): boolean {
  if (status !== undefined && Number.isInteger(status)) {
    // 408 is a timeout: the request may still have been processed.
    if (status === 408) return false;
    if (status >= 400 && status < 500) return true;
    if (status >= 500) return false;
  }
  switch (kind) {
    case "authentication":
    case "forbidden":
    case "notFound":
    case "conflict":
    case "validation":
    case "rateLimited":
      return true;
    default:
      return false;
  }
}

function readFailureMessage(kind: FailureKind, reference: string): string {
  let message: string;
  switch (kind) {
    case "authentication":
      message = "CI re-run failed because GitHub authentication failed.";
      break;
    case "forbidden":
      message =
        "CI re-run failed because the GitHub App lacks permission to read the pull request or workflow run.";
      break;
    case "notFound":
      message = "CI re-run failed because the pull request or workflow run was not found.";
      break;
    case "conflict":
    case "validation":
      message = "GitHub rejected the CI re-run request.";
      break;
    case "rateLimited":
      message = "CI re-run failed because GitHub rate limited the request.";
      break;
    case "network":
      message = "CI re-run failed because GitHub could not be reached.";
      break;
    case "timeout":
      message = "CI re-run failed because the GitHub request timed out.";
      break;
    case "upstreamUnavailable":
      message = "CI re-run failed because GitHub is unavailable.";
      break;
    case "internal":
      message = "CI re-run failed.";
      break;
  }
  return shouldCorrelateFailure(kind) ? withReference(message, reference) : message;
}

function rejectionMessage(kind: FailureKind, reference: string): string {
  if (kind === "forbidden" || kind === "authentication") return CI_RERUN_PERMISSION_MESSAGE;
  if (kind === "rateLimited") {
    return withReference("CI re-run failed because GitHub rate limited the request.", reference);
  }
  return "GitHub rejected the CI re-run request.";
}

function unknownOutcomeMessage(reference: string): string {
  return withReference(
    "The CI re-run outcome is unknown; it will not be attempted again.",
    reference,
  );
}

/**
 * Report a failure through the shared failure helpers using a fixed local
 * message (never an upstream response body or anything token-bearing), then
 * return its classified kind and correlation reference.
 */
function reportCiFailure(
  deps: CiRerunDeps,
  event: string,
  fields: Record<string, unknown>,
  error: unknown,
  kindOverride?: FailureKind,
): { kind: FailureKind; reference: string } {
  const status = statusOf(error);
  const kind = kindOverride ?? classifyFailure(error, status);
  const reference = failureReference(deps.randomBytes);
  const report = reportFailure(new Error("CI re-run request failed"), {
    log: deps.log,
    event,
    reference,
    fields,
    kind,
    ...(status !== undefined ? { status } : {}),
  });
  return { kind: report.kind, reference: report.reference };
}

function writeAudit(
  deps: CiRerunDeps,
  executionId: string,
  runId: string,
  repo: string,
  workflowRunId: number,
  status: string,
): void {
  const context = { sql: deps.sql, now: deps.now } as unknown as HubContext;
  audit(context, `execution:${executionId}`, "ci.rerun", runId, {
    repo,
    workflowRunId,
    status,
  });
}

function isValidWorkflowRun(details: GitHubWorkflowRunDetails): boolean {
  if (typeof details !== "object" || details === null) return false;
  if (!isPositiveSafeInteger(details.id)) return false;
  if (typeof details.status !== "string" || details.status.length === 0) return false;
  if (typeof details.headSha !== "string" || details.headSha.length === 0) return false;
  if (!isPositiveSafeInteger(details.runAttempt)) return false;
  if (details.conclusion !== null && typeof details.conclusion !== "string") return false;
  if (details.event !== null && typeof details.event !== "string") return false;
  if (details.workflowId !== null && !isPositiveSafeInteger(details.workflowId)) return false;
  if (details.path !== null && typeof details.path !== "string") return false;
  if (details.name !== null && typeof details.name !== "string") return false;
  return true;
}

interface ExecutionStateRow {
  run_id: string;
  status: string;
  launch_intent: string;
}

interface RunStateRow {
  id: string;
  project_id: string;
  config_version: number;
  trigger_name: string;
  status: string;
  repo_full_name: string;
  installation_id: number;
  item_number: number | null;
  context: string;
}

function fail(message: string): CiRerunResult {
  return { ok: false, message };
}

export async function rerunFailedCi(
  deps: CiRerunDeps,
  executionId: string,
): Promise<CiRerunResult> {
  const execution = deps.sql.one<ExecutionStateRow>(
    "SELECT run_id, status, launch_intent FROM executions WHERE id = ?",
    executionId,
  );
  if (execution === undefined || !LIVE_EXECUTION_STATUSES.has(execution.status)) {
    return fail("Execution is not live.");
  }
  const initialIntent = parseRecord(execution.launch_intent);
  if (initialIntent === null || initialIntent["rerunFailedCi"] !== true) {
    return fail("Execution is not allowed to re-run CI.");
  }

  const run = deps.sql.one<RunStateRow>(
    "SELECT id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, " +
      "item_number, context FROM trigger_runs WHERE id = ?",
    execution.run_id,
  );
  if (run === undefined || !LIVE_RUN_STATUSES.has(run.status)) {
    return fail("Execution or run is not live.");
  }

  const revision = getRevision(deps.sql, run.project_id, run.config_version);
  const trigger = revision?.config.triggers.find(
    (candidate) => candidate.name === run.trigger_name,
  );
  if (trigger === undefined || trigger.on !== PULL_REQUEST_CI_FAILED_EVENT) {
    return fail("The run is not a PR CI failure trigger.");
  }

  const repoRaw = run.repo_full_name.trim();
  if (!REPO_FULL_NAME.test(repoRaw)) return fail("The run context is missing valid CI data.");
  // Lower case only for the claim key/audit; GitHub gets the original name.
  const repo = repoRaw.toLowerCase();
  if (!isPositiveSafeInteger(run.installation_id) || !isPositiveSafeInteger(run.item_number)) {
    return fail("The run context is missing valid CI data.");
  }
  const prNumber = run.item_number;
  const installationId = run.installation_id;

  const rawContext = parseRecord(run.context);
  if (rawContext === null) return fail("The run context is missing valid CI data.");
  const headShaRaw = rawContext["headSha"];
  const workflowRunId = rawContext["workflowRunId"];
  const analysedAttempt = rawContext["workflowRunAttempt"];
  if (
    typeof headShaRaw !== "string" ||
    !HEX_SHA.test(headShaRaw) ||
    !isPositiveSafeInteger(workflowRunId) ||
    !isPositiveSafeInteger(analysedAttempt)
  ) {
    return fail("The run context is missing valid CI data.");
  }
  const headSha = headShaRaw.toLowerCase();

  const logFields = { executionId, runId: run.id, workflowRunId };

  // 2. The PR must still be open at exactly the analysed head commit.
  let pullRequest: GitHubPullRequestDetails | null;
  try {
    pullRequest = await deps.github.getPullRequest(installationId, repoRaw, prNumber);
  } catch (error) {
    const report = reportCiFailure(deps, "ci_rerun.pr_lookup_failed", logFields, error);
    return fail(readFailureMessage(report.kind, report.reference));
  }
  if (
    pullRequest === null ||
    pullRequest.state === null ||
    pullRequest.state.toLowerCase() !== "open" ||
    pullRequest.headSha === null ||
    pullRequest.headSha.toLowerCase() !== headSha
  ) {
    return fail("Refused: the PR has newer commits or is no longer open.");
  }

  // 3. The workflow run itself must still be this failed analysis attempt.
  let workflowRun: GitHubWorkflowRunDetails | null;
  try {
    workflowRun = await deps.github.getWorkflowRun(installationId, repoRaw, workflowRunId);
  } catch (error) {
    const report = reportCiFailure(deps, "ci_rerun.workflow_run_lookup_failed", logFields, error);
    return fail(readFailureMessage(report.kind, report.reference));
  }
  if (workflowRun === null || !isValidWorkflowRun(workflowRun)) {
    return fail("Refused: the workflow run could not be read.");
  }
  if (workflowRun.id !== workflowRunId) {
    return fail("Refused: the workflow run could not be read.");
  }
  if (workflowRun.status !== "completed") {
    return fail("Refused: the workflow run is not completed.");
  }
  if (workflowRun.conclusion !== "failure" && workflowRun.conclusion !== "timed_out") {
    return fail("Refused: the workflow run did not fail.");
  }
  if (workflowRun.event !== "pull_request") {
    return fail("Refused: the workflow run was not triggered by pull_request.");
  }
  if (workflowRun.headSha.toLowerCase() !== headSha) {
    return fail("Refused: the workflow run is for a different commit.");
  }
  if (workflowRun.runAttempt !== analysedAttempt) {
    return fail("Refused: this is a different workflow run attempt; someone already re-ran it.");
  }
  const workflowKey = workflowKeyFor({
    workflow_id: workflowRun.workflowId ?? undefined,
    path: workflowRun.path ?? undefined,
    name: workflowRun.name ?? undefined,
  });
  if (workflowKey === null) {
    return fail("Refused: the workflow run has no workflow identity.");
  }

  // 4. Claim (repo, head SHA, workflow) in a transaction BEFORE any rerun
  // API call, re-checking that the execution and run are still live.
  const claimId = deps.uuid();
  const now = deps.now();
  const claim = deps.sql.transaction((): "claimed" | "duplicate" | "not_live" => {
    const freshExecution = deps.sql.one<ExecutionStateRow>(
      "SELECT run_id, status, launch_intent FROM executions WHERE id = ?",
      executionId,
    );
    if (freshExecution === undefined || !LIVE_EXECUTION_STATUSES.has(freshExecution.status)) {
      return "not_live";
    }
    const freshIntent = parseRecord(freshExecution.launch_intent);
    if (freshIntent === null || freshIntent["rerunFailedCi"] !== true) return "not_live";
    const freshRun = deps.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = ?",
      run.id,
    );
    if (freshRun === undefined || !LIVE_RUN_STATUSES.has(freshRun.status)) return "not_live";
    const existing = deps.sql.one<{ id: string }>(
      "SELECT id FROM ci_reruns WHERE repo_full_name = ? AND head_sha = ? AND workflow_key = ?",
      repo,
      headSha,
      workflowKey,
    );
    if (existing !== undefined) return "duplicate";
    deps.sql.run(
      "INSERT INTO ci_reruns (id, repo_full_name, head_sha, workflow_key, workflow_run_id, run_id, execution_id, status, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)",
      claimId,
      repo,
      headSha,
      workflowKey,
      workflowRunId,
      run.id,
      executionId,
      now,
      now,
    );
    return "claimed";
  });
  if (claim === "not_live") return fail("Execution or run is not live.");
  if (claim === "duplicate") {
    return fail("Refused: already re-run once for this commit and workflow.");
  }

  const releaseClaim = (): void => {
    deps.sql.run("DELETE FROM ci_reruns WHERE id = ? AND status = 'requested'", claimId);
  };
  const finishClaim = (status: "started" | "failed"): void => {
    deps.sql.run(
      "UPDATE ci_reruns SET status = ?, updated_at = ? WHERE id = ?",
      status,
      deps.now(),
      claimId,
    );
  };

  // 5. Mint a token scoped to exactly this repo × {actions: write} and use
  // it for the single POST. Never the cached installation token.
  let minted: { token: string; expiresAt: number };
  try {
    minted = await deps.github.mintScopedToken(installationId, [repoRaw], { actions: "write" });
    if (typeof minted.token !== "string" || minted.token.length === 0) {
      throw new Error("mint returned an empty token");
    }
  } catch (error) {
    releaseClaim();
    const status = statusOf(error);
    const kind = classifyFailure(error, status);
    const permission = isPermissionMintFailure(error, status, kind);
    const report = reportCiFailure(
      deps,
      "ci_rerun.mint_failed",
      logFields,
      error,
      permission ? "forbidden" : kind,
    );
    writeAudit(deps, executionId, run.id, repo, workflowRunId, permission ? "rejected" : "failed");
    if (permission) return fail(CI_RERUN_PERMISSION_MESSAGE);
    return fail(readFailureMessage(kind, report.reference));
  }

  let postError: unknown = null;
  let postFailed = false;
  try {
    await deps.github.rerunFailedJobs(repoRaw, workflowRunId, minted.token);
  } catch (error) {
    postFailed = true;
    postError = error;
  } finally {
    try {
      await deps.github.revokeToken(minted.token);
    } catch {
      // Best effort: a revoke failure must not change the result. The token
      // is never logged; it expires on its own shortly. No token_leases row
      // is used because leases are per-execution and store ciphertext, while
      // this token must never be stored at all.
      deps.log("warn", "ci_rerun.revoke_failed", {
        executionId,
        runId: run.id,
        workflowRunId,
        outcome: "revoke_failed",
      });
    }
  }

  if (!postFailed) {
    finishClaim("started");
    writeAudit(deps, executionId, run.id, repo, workflowRunId, "started");
    deps.log("info", "ci_rerun.started", logFields);
    return { ok: true, message: "Failed CI jobs re-run requested." };
  }

  const status = statusOf(postError);
  const kind = classifyFailure(postError, status);
  if (isDefiniteRejection(postError, status, kind)) {
    releaseClaim();
    const permission = status === 403 || kind === "forbidden";
    const report = reportCiFailure(
      deps,
      "ci_rerun.rejected",
      { ...logFields, status: status ?? null },
      postError,
      permission ? "forbidden" : kind,
    );
    writeAudit(deps, executionId, run.id, repo, workflowRunId, "rejected");
    if (permission) return fail(CI_RERUN_PERMISSION_MESSAGE);
    return fail(rejectionMessage(kind, report.reference));
  }

  // Network error, timeout, 5xx or otherwise unknown outcome: keep the
  // claim as failed so this repo/head/workflow can never be re-run twice.
  finishClaim("failed");
  const report = reportCiFailure(
    deps,
    "ci_rerun.outcome_unknown",
    { ...logFields, status: status ?? null, failureKind: kind },
    postError,
    kind,
  );
  writeAudit(deps, executionId, run.id, repo, workflowRunId, "failed");
  return fail(unknownOutcomeMessage(report.reference));
}

/** Alias for callers that name the action after the MCP tool. */
export const executeRerunFailedCi = rerunFailedCi;

/** Whether a frozen launch intent opted into the Hub CI re-run tool. */
export function intentAllowsCiRerun(intent: Readonly<Record<string, unknown>>): boolean {
  return intent["rerunFailedCi"] === true;
}
