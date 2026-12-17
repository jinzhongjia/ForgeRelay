import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import { classifyGitHubEvent } from "./classification";
import { normalizeGitHubEvent } from "./events";
import type { GitHubPullRequestDetails } from "./types";
import {
  resolveWorkflowRunPullRequest,
  workflowRunFacts,
  workflowRunStaticDropReason,
  workflowRunTriggerCouldMatch,
} from "./workflow-run";

const HEAD_SHA = "12098e5387a5f4a5d00000000000000000000000";

function workflowPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const runOverrides = isRecord(overrides["workflow_run"]) ? overrides["workflow_run"] : {};
  const rest = Object.fromEntries(
    Object.entries(overrides).filter(([key]) => key !== "workflow_run"),
  );
  return {
    action: "completed",
    installation: { id: 42 },
    repository: { id: 123, full_name: "owner/repo" },
    sender: { login: "rerunner", type: "User" },
    ...rest,
    workflow_run: {
      id: 987654321,
      event: "pull_request",
      name: "CI",
      status: "completed",
      conclusion: "failure",
      head_branch: "feature",
      head_sha: HEAD_SHA,
      html_url: "https://github.test/owner/repo/actions/runs/987654321",
      run_attempt: 1,
      run_number: 88,
      workflow_id: 123456,
      path: ".github/workflows/ci.yml",
      head_repository: {
        full_name: "forker/repo",
        owner: { login: "forker", type: "User" },
      },
      pull_requests: [],
      ...runOverrides,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pullRequestDetails(
  overrides: Partial<GitHubPullRequestDetails> = {},
): GitHubPullRequestDetails {
  const base: GitHubPullRequestDetails = {
    number: 590,
    title: "Fix the analyzer",
    body: "PR body",
    htmlUrl: "https://github.test/owner/repo/pull/590",
    authorLogin: "forker",
    authorAssociation: "CONTRIBUTOR",
    draft: false,
    state: "open",
    headSha: HEAD_SHA,
    headRef: "feature",
    headRepoFullName: "forker/repo",
    raw: {},
  };
  const merged = { ...base, ...overrides };
  merged.raw = {
    number: merged.number,
    title: merged.title,
    body: merged.body,
    html_url: merged.htmlUrl,
    user: { login: merged.authorLogin, type: "User" },
    author_association: merged.authorAssociation,
    draft: merged.draft,
    state: merged.state,
    labels: [],
    head: {
      ref: merged.headRef,
      sha: merged.headSha,
      repo: { full_name: merged.headRepoFullName },
    },
    ...overrides.raw,
  };
  return merged;
}

function normalized(payload: Record<string, unknown>) {
  const event = normalizeGitHubEvent(
    "workflow_run",
    "delivery-ci",
    payload,
    () => 1_700_000_000_000,
  );
  if (event === undefined) throw new Error("expected normalizable workflow_run payload");
  return event;
}

describe("workflowRunStaticDropReason", () => {
  it("accepts completed pull_request failures and timed-out runs", () => {
    expect(workflowRunStaticDropReason(workflowPayload())).toBeNull();
    expect(
      workflowRunStaticDropReason(workflowPayload({ workflow_run: { conclusion: "timed_out" } })),
    ).toBeNull();
  });

  it.each([
    ["requested", "ci_action_ignored"],
    ["in_progress", "ci_action_ignored"],
  ])("ignores action %s", (action, reason) => {
    expect(workflowRunStaticDropReason(workflowPayload({ action }))).toBe(reason);
  });

  it.each(["success", "cancelled", "skipped", "action_required", "neutral", "stale"])(
    "ignores conclusion %s",
    (conclusion) => {
      expect(workflowRunStaticDropReason(workflowPayload({ workflow_run: { conclusion } }))).toBe(
        "ci_conclusion_ignored",
      );
    },
  );

  it("ignores workflows not triggered by a pull request", () => {
    expect(workflowRunStaticDropReason(workflowPayload({ workflow_run: { event: "push" } }))).toBe(
      "ci_not_pull_request",
    );
  });

  it("drops malformed runs with an explicit incomplete-payload reason", () => {
    expect(
      workflowRunStaticDropReason(workflowPayload({ workflow_run: { head_sha: undefined } })),
    ).toBe("ci_payload_incomplete");
    expect(workflowRunStaticDropReason({ action: "completed" })).toBe("ci_payload_incomplete");
    expect(
      workflowRunStaticDropReason(
        workflowPayload({ workflow_run: { head_repository: { full_name: "not-a-full-name" } } }),
      ),
    ).toBe("ci_payload_incomplete");
  });

  it("extracts the validated facts used by matching", () => {
    expect(workflowRunFacts(workflowPayload())).toMatchObject({
      name: "CI",
      runId: 987654321,
      runAttempt: 1,
      headOwner: "forker",
      headRepoFullName: "forker/repo",
      workflowId: 123456,
    });
  });

  it("uses a workflow id key only for positive integer ids, then falls back to path", () => {
    const valid = classifyGitHubEvent(normalized(workflowPayload()));
    expect(valid.workflowRun?.workflowKey).toBe("id:123456");

    const invalid = classifyGitHubEvent(
      normalized(workflowPayload({ workflow_run: { workflow_id: 0 } })),
    );
    expect(invalid.workflowRun?.workflowKey).toBe("path:.github/workflows/ci.yml");
  });

  it("workflow name prefiltering is exact and optional", () => {
    const payload = workflowPayload();
    expect(
      workflowRunTriggerCouldMatch(
        { on: "github.pull_request_ci_failed", filters: { workflows: ["CI"] } },
        payload,
      ),
    ).toBe(true);
    expect(
      workflowRunTriggerCouldMatch(
        { on: "github.pull_request_ci_failed", filters: { workflows: ["ci", "Lint"] } },
        payload,
      ),
    ).toBe(false);
    expect(
      workflowRunTriggerCouldMatch({ on: "github.pull_request_ci_failed", filters: {} }, payload),
    ).toBe(true);
    expect(workflowRunTriggerCouldMatch({ on: "github.issue_created" }, payload)).toBe(false);
  });
});

describe("resolveWorkflowRunPullRequest", () => {
  it("reverse-looks-up fork PRs by head owner+branch and classifies the PR author", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.pullRequests = [pullRequestDetails()];
    const event = normalized(workflowPayload());

    const resolution = await resolveWorkflowRunPullRequest(ctx.github, event);

    expect(resolution.status).toBe("resolved");
    expect(
      ctx.fakes.github.calls.filter((call) => call.method === "listOpenPullRequestsByHead")[0]
        ?.args,
    ).toEqual([42, "owner/repo", "forker", "feature"]);
    expect(ctx.fakes.github.calls.some((call) => call.method === "getPullRequest")).toBe(false);
    if (resolution.status !== "resolved") throw new Error("expected resolution");
    const classified = classifyGitHubEvent(resolution.event);
    expect(classified.semanticEvent).toBe("github.pull_request_ci_failed");
    expect(classified.actor).toBe("forker");
    expect(classified.actorAssociation).toBe("CONTRIBUTOR");
    expect(classified.item).toMatchObject({
      type: "pull_request",
      number: 590,
      title: "Fix the analyzer",
    });
    expect(classified.workflowRun).toMatchObject({
      name: "CI",
      runId: 987654321,
      runUrl: "https://github.test/owner/repo/actions/runs/987654321",
      runAttempt: 1,
      workflowKey: "id:123456",
    });
  });

  it("uses a non-empty embedded pull_requests association and fetches the current PR", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.pullRequests = [
      pullRequestDetails({ headRepoFullName: "owner/repo" }),
    ];
    const payload = workflowPayload({
      workflow_run: {
        head_repository: { full_name: "owner/repo", owner: { login: "owner" } },
        pull_requests: [
          {
            number: 590,
            head: {
              ref: "feature",
              sha: HEAD_SHA,
              // Real webhook refs often carry only id/url/name here.
              repo: { id: 123, name: "repo" },
            },
          },
        ],
      },
    });
    const resolution = await resolveWorkflowRunPullRequest(ctx.github, normalized(payload));

    expect(resolution.status).toBe("resolved");
    expect(
      ctx.fakes.github.calls.filter((call) => call.method === "getPullRequest")[0]?.args,
    ).toEqual([42, "owner/repo", 590]);
    expect(
      ctx.fakes.github.calls.some((call) => call.method === "listOpenPullRequestsByHead"),
    ).toBe(false);
  });

  it("drops when reverse lookup finds no open PR", async () => {
    const ctx = makeTestContext();
    const resolution = await resolveWorkflowRunPullRequest(
      ctx.github,
      normalized(workflowPayload()),
    );
    expect(resolution).toEqual({ status: "drop", reason: "ci_pr_not_found" });
  });

  it("drops when reverse lookup finds multiple PRs for the same head", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.pullRequests = [
      pullRequestDetails(),
      pullRequestDetails({ number: 591 }),
    ];
    const resolution = await resolveWorkflowRunPullRequest(
      ctx.github,
      normalized(workflowPayload()),
    );
    expect(resolution).toEqual({ status: "drop", reason: "ci_pr_ambiguous" });
  });

  it("drops a stale run when the PR head has moved on", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.pullRequests = [
      pullRequestDetails({ headSha: "57335b9100000000000000000000000000000000" }),
    ];
    const resolution = await resolveWorkflowRunPullRequest(
      ctx.github,
      normalized(workflowPayload()),
    );
    expect(resolution).toEqual({ status: "drop", reason: "ci_pr_head_moved" });
  });

  it.each(["closed", null] as const)("drops when the canonical PR state is %s", async (state) => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.pullRequests = [pullRequestDetails({ state })];
    const resolution = await resolveWorkflowRunPullRequest(
      ctx.github,
      normalized(workflowPayload()),
    );
    expect(resolution).toEqual({ status: "drop", reason: "ci_pr_not_found" });
  });

  it("drops candidates from a different head repository even when the owner and branch match", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.results.pullRequests = [
      pullRequestDetails({ headRepoFullName: "forker/other-repo" }),
    ];
    const resolution = await resolveWorkflowRunPullRequest(
      ctx.github,
      normalized(workflowPayload()),
    );
    expect(resolution).toEqual({ status: "drop", reason: "ci_pr_not_found" });
  });
});
