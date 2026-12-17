import type { NormalizedGitHubEvent } from "./events";
import { isRecord } from "./events";
import type { GitHubClient, GitHubPullRequestDetails } from "./types";

// Pull-request CI failure association for `workflow_run` webhooks.
// GitHub often leaves workflow_run.pull_requests empty for fork PRs, so the
// resolver reverse-looks-up open PRs by head owner/repository + branch and
// then re-checks the CURRENT head SHA before the event is allowed to match.

export const PULL_REQUEST_CI_FAILED_EVENT = "github.pull_request_ci_failed";

export type WorkflowRunStaticDropReason =
  "ci_action_ignored" | "ci_not_pull_request" | "ci_conclusion_ignored" | "ci_payload_incomplete";

export type WorkflowRunPrDropReason = "ci_pr_not_found" | "ci_pr_ambiguous" | "ci_pr_head_moved";

export interface WorkflowRunFacts {
  name: string;
  runId: number;
  runUrl: string;
  runAttempt: number;
  headBranch: string;
  headSha: string;
  headRepoFullName: string;
  headOwner: string;
  workflowId: number | null;
  path: string | null;
  pullRequests: unknown[];
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function childRecord(value: unknown, key: string): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const child = value[key];
  return isRecord(child) ? child : null;
}

function workflowRunRecord(payload: unknown): Record<string, unknown> | null {
  return childRecord(payload, "workflow_run");
}

/** Validated facts needed for matching/resolution; null when any required field is malformed. */
export function workflowRunFacts(payload: unknown): WorkflowRunFacts | null {
  const run = workflowRunRecord(payload);
  if (run === null) return null;
  const name = nonEmptyString(run["name"]);
  const runId = positiveInteger(run["id"]);
  const runUrl = nonEmptyString(run["html_url"]);
  const runAttempt = positiveInteger(run["run_attempt"]);
  const headBranch = nonEmptyString(run["head_branch"]);
  const headSha = nonEmptyString(run["head_sha"]);
  const headRepository = childRecord(run, "head_repository");
  const headRepoFullName = nonEmptyString(headRepository?.["full_name"]);
  const fullNameParts = headRepoFullName?.split("/") ?? [];
  const ownerFromFullName =
    fullNameParts.length === 2 && fullNameParts[0] !== "" && fullNameParts[1] !== ""
      ? fullNameParts[0]
      : null;
  if (
    name === null ||
    runId === null ||
    runUrl === null ||
    runAttempt === null ||
    headBranch === null ||
    headSha === null ||
    headRepoFullName === null ||
    ownerFromFullName === null
  ) {
    return null;
  }
  const pullRequests = Array.isArray(run["pull_requests"]) ? [...run["pull_requests"]] : [];
  return {
    name,
    runId,
    runUrl,
    runAttempt,
    headBranch,
    headSha,
    headRepoFullName,
    headOwner: ownerFromFullName,
    workflowId: positiveInteger(run["workflow_id"]),
    path: nonEmptyString(run["path"]),
    pullRequests,
  };
}

/**
 * Payload-only drop decision for workflow_run receipts. Network-independent
 * filtering happens before any PR lookup; PR association failures have their
 * own ci_pr_* reasons from resolveWorkflowRunPullRequest.
 */
export function workflowRunStaticDropReason(payload: unknown): WorkflowRunStaticDropReason | null {
  const action = isRecord(payload) ? payload["action"] : undefined;
  if (action !== "completed") return "ci_action_ignored";
  const run = workflowRunRecord(payload);
  if (run === null) return "ci_payload_incomplete";
  const eventName = nonEmptyString(run["event"]);
  if (eventName !== "pull_request") return "ci_not_pull_request";
  const conclusion = nonEmptyString(run["conclusion"]);
  if (conclusion !== "failure" && conclusion !== "timed_out") return "ci_conclusion_ignored";
  return workflowRunFacts(payload) === null ? "ci_payload_incomplete" : null;
}

/** Whether a configured trigger can possibly match before the (network) PR resolution. */
export function workflowRunTriggerCouldMatch(
  trigger: { on: string; filters?: { workflows?: readonly string[] | undefined } | undefined },
  payload: unknown,
): boolean {
  if (trigger.on !== PULL_REQUEST_CI_FAILED_EVENT) return false;
  const facts = workflowRunFacts(payload);
  if (facts === null) return false;
  const workflows = trigger.filters?.workflows;
  return workflows === undefined || workflows.includes(facts.name);
}

export type WorkflowRunPrResolution =
  | {
      status: "resolved";
      event: NormalizedGitHubEvent;
      pullRequest: GitHubPullRequestDetails;
    }
  | { status: "drop"; reason: WorkflowRunPrDropReason | "ci_payload_incomplete" };

interface EmbeddedPrRef {
  number: number;
  headRef: string | null;
  headRepoFullName: string | null;
}

function sameRepoName(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && left.toLowerCase() === right.toLowerCase();
}

function sameSha(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && left.toLowerCase() === right.toLowerCase();
}

function embeddedPullRequestRefs(facts: WorkflowRunFacts): EmbeddedPrRef[] {
  const byNumber = new Map<number, EmbeddedPrRef>();
  for (const value of facts.pullRequests) {
    if (!isRecord(value)) continue;
    const number = positiveInteger(value["number"]);
    if (number === null) continue;
    const head = childRecord(value, "head");
    const repo = childRecord(head, "repo");
    const fullName = nonEmptyString(repo?.["full_name"]);
    byNumber.set(number, {
      number,
      headRef: nonEmptyString(head?.["ref"]),
      headRepoFullName: fullName,
    });
  }
  return [...byNumber.values()];
}

function matchesHeadBranchAndRepo(
  candidate: { headRef: string | null; headRepoFullName: string | null },
  facts: WorkflowRunFacts,
): boolean {
  if (candidate.headRef !== facts.headBranch) return false;
  // Webhook embedded refs sometimes carry only repo.name rather than
  // full_name. A missing full name is therefore not disqualifying here; the
  // canonical REST PR object is checked again below before acceptance.
  return (
    candidate.headRepoFullName === null ||
    sameRepoName(candidate.headRepoFullName, facts.headRepoFullName)
  );
}

function canonicalMatchesRunHeadRepository(
  pullRequest: GitHubPullRequestDetails,
  facts: WorkflowRunFacts,
): boolean {
  return sameRepoName(pullRequest.headRepoFullName, facts.headRepoFullName);
}

function augmentedEvent(
  event: NormalizedGitHubEvent,
  pullRequest: GitHubPullRequestDetails,
): NormalizedGitHubEvent {
  const raw: Record<string, unknown> = { ...pullRequest.raw };
  raw["number"] = pullRequest.number;
  if (pullRequest.title !== null) raw["title"] = pullRequest.title;
  if (pullRequest.body !== null) raw["body"] = pullRequest.body;
  if (pullRequest.htmlUrl !== null) raw["html_url"] = pullRequest.htmlUrl;
  if (pullRequest.authorAssociation !== null) {
    raw["author_association"] = pullRequest.authorAssociation;
  }
  if (pullRequest.draft !== null) raw["draft"] = pullRequest.draft;
  if (pullRequest.authorLogin !== null && !isRecord(raw["user"])) {
    raw["user"] = { login: pullRequest.authorLogin };
  }
  const existingHead = isRecord(raw["head"]) ? { ...raw["head"] } : {};
  if (pullRequest.headSha !== null) existingHead["sha"] = pullRequest.headSha;
  if (pullRequest.headRef !== null) existingHead["ref"] = pullRequest.headRef;
  if (pullRequest.headRepoFullName !== null && !isRecord(existingHead["repo"])) {
    existingHead["repo"] = { full_name: pullRequest.headRepoFullName };
  } else if (
    pullRequest.headRepoFullName !== null &&
    isRecord(existingHead["repo"]) &&
    nonEmptyString(existingHead["repo"]["full_name"]) === null
  ) {
    existingHead["repo"] = { ...existingHead["repo"], full_name: pullRequest.headRepoFullName };
  }
  raw["head"] = existingHead;
  return {
    ...event,
    payload: {
      ...event.payload,
      pull_request: raw,
    },
  };
}

/**
 * Resolve a validated pull_request workflow run to its current open PR.
 *
 * - embedded workflow_run.pull_requests is authoritative when non-empty;
 * - when empty (the common fork case), list open PRs by head owner+branch;
 * - exactly one candidate is required;
 * - the canonical REST PR must still be open, belong to the workflow head
 *   repository, and its current head SHA must equal the workflow run SHA.
 * Network/API failures other than a plain 404 propagate so receipt processing
 * retries instead of permanently dropping a transient failure.
 */
export async function resolveWorkflowRunPullRequest(
  github: GitHubClient,
  event: NormalizedGitHubEvent,
): Promise<WorkflowRunPrResolution> {
  const facts = workflowRunFacts(event.payload);
  if (facts === null) return { status: "drop", reason: "ci_payload_incomplete" };

  let pullRequest: GitHubPullRequestDetails | null;
  const embedded = embeddedPullRequestRefs(facts).filter((candidate) =>
    matchesHeadBranchAndRepo(candidate, facts),
  );
  if (facts.pullRequests.length > 0) {
    if (embedded.length === 0) return { status: "drop", reason: "ci_pr_not_found" };
    if (embedded.length > 1) return { status: "drop", reason: "ci_pr_ambiguous" };
    pullRequest = await github.getPullRequest(
      event.installationId,
      event.repo,
      embedded[0]!.number,
    );
  } else {
    const listed = await github.listOpenPullRequestsByHead(
      event.installationId,
      event.repo,
      facts.headOwner,
      facts.headBranch,
    );
    const candidates = listed.filter((candidate) => matchesHeadBranchAndRepo(candidate, facts));
    if (candidates.length === 0) return { status: "drop", reason: "ci_pr_not_found" };
    if (candidates.length > 1) return { status: "drop", reason: "ci_pr_ambiguous" };
    pullRequest = candidates[0] ?? null;
  }

  if (pullRequest === null) return { status: "drop", reason: "ci_pr_not_found" };
  if (pullRequest.state === null || pullRequest.state.toLowerCase() !== "open") {
    return { status: "drop", reason: "ci_pr_not_found" };
  }
  if (!canonicalMatchesRunHeadRepository(pullRequest, facts)) {
    return { status: "drop", reason: "ci_pr_not_found" };
  }
  if (!sameSha(pullRequest.headSha, facts.headSha)) {
    return { status: "drop", reason: "ci_pr_head_moved" };
  }
  return { status: "resolved", event: augmentedEvent(event, pullRequest), pullRequest };
}
