// GitHubClient interface (implementation plan §2). T3 implements it over
// fetch (src/github/client.ts); tests use the fake in test/helpers.ts.

export type RepoRef = { owner: string; name: string }; // full name "owner/name"

/**
 * The GitHub App's own bot identity: `slug` from GET /app and `userId`
 * from GET /users/<slug>[bot]. Used for the agent git identity
 * (`<slug>[bot]` / `<userId>+<slug>[bot]@users.noreply.github.com`).
 */
export interface GitHubAppBotIdentity {
  slug: string;
  userId: number;
}

/**
 * Reaction target. `comment` is an issue/PR conversation comment
 * (`/issues/comments/{id}/reactions`); `review_comment` is a PR review
 * comment (`/pulls/comments/{id}/reactions`) — GitHub uses different
 * endpoints for the two, and posting a review-comment reaction to the
 * issue-comment endpoint 404s.
 */
export type ReactionTarget =
  | { kind: "issue"; number: number }
  | { kind: "comment"; id: number }
  | { kind: "review_comment"; id: number };

/** Current pull-request facts needed to associate a workflow run and classify its author. */
export interface GitHubPullRequestDetails {
  number: number;
  title: string | null;
  body: string | null;
  htmlUrl: string | null;
  authorLogin: string | null;
  authorAssociation: string | null;
  draft: boolean | null;
  state: string | null;
  headSha: string | null;
  headRef: string | null;
  headRepoFullName: string | null;
  /** Raw GitHub response object; used to reconstruct webhook-shaped context. */
  raw: Record<string, unknown>;
}

/** Validated subset of a GitHub Actions workflow run (REST). */
export interface GitHubWorkflowRunDetails {
  id: number;
  status: string;
  conclusion: string | null;
  event: string | null;
  headSha: string;
  runAttempt: number;
  workflowId: number | null;
  path: string | null;
  name: string | null;
}

export interface IssueCommentSummary {
  id: number;
  body: string;
  authorLogin: string | null;
  authorType: string | null;
}

export interface GitHubClient {
  /**
   * Creates a reaction and returns its GitHub id. A missing id in a successful
   * response maps to null; API errors (including an unavailable target) throw
   * so callers can classify permanent versus retryable failures.
   */
  addReaction(
    installationId: number,
    repo: string,
    target: ReactionTarget,
    content: "eyes" | "rocket" | "confused" | "+1" | "-1",
  ): Promise<number | null>;
  /** Deletes a previously created reaction; a 404 is treated as success. */
  deleteReaction(
    installationId: number,
    repo: string,
    target: ReactionTarget,
    reactionId: number,
  ): Promise<void>;
  createComment(
    installationId: number,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<{ id: number; url: string }>;
  /**
   * Lists issue/PR conversation comments, oldest-first as returned by GitHub,
   * following Link pagination until exhausted or `max` items. Omitting `max`
   * scans all reachable pages (with a loop guard on repeated URLs).
   */
  listIssueComments(
    installationId: number,
    repo: string,
    issueNumber: number,
    max?: number,
  ): Promise<IssueCommentSummary[]>;
  /** Login of this GitHub App's bot user, e.g. `forge-relay[bot]`. */
  getAppBotLogin(): Promise<string>;
  listPullRequestFiles(
    installationId: number,
    repo: string,
    prNumber: number,
    max: number,
  ): Promise<string[]>;
  /** Fetch one pull request; null on 404 (deleted or inaccessible to this installation). */
  getPullRequest(
    installationId: number,
    repo: string,
    prNumber: number,
  ): Promise<GitHubPullRequestDetails | null>;
  /** Fetch one workflow run; null on 404 or a malformed response shape. */
  getWorkflowRun(
    installationId: number,
    repo: string,
    runId: number,
  ): Promise<GitHubWorkflowRunDetails | null>;
  /**
   * Request GitHub to re-run only the failed jobs of one workflow run,
   * authenticated with the caller-supplied short-lived scoped token. Makes
   * exactly one POST (no automatic retry) and never uses the cached
   * installation token.
   */
  rerunFailedJobs(repo: string, runId: number, scopedToken: string): Promise<void>;
  /**
   * Reverse lookup used for workflow_run: open PRs in `repo` whose head is
   * `headOwner:headBranch` (the form GitHub's pulls API accepts). The result
   * may span multiple same-owner head repositories; callers must filter by
   * the exact head repository full name.
   */
  listOpenPullRequestsByHead(
    installationId: number,
    repo: string,
    headOwner: string,
    headBranch: string,
  ): Promise<GitHubPullRequestDetails[]>;
  mintScopedToken(
    installationId: number,
    repos: string[],
    permissions: Record<string, "read" | "write">,
  ): Promise<{ token: string; expiresAt: number }>;
  revokeToken(token: string): Promise<void>;
  /**
   * The App's bot identity (slug + numeric user id). Uses the App JWT for
   * GET /app and an installation access token for GET /users/<slug>[bot];
   * cached in memory (and in `meta`, bound to the App id). Throws like a
   * failed token mint when it cannot be fetched.
   */
  getBotIdentity(installationId: number): Promise<GitHubAppBotIdentity>;
  listInstallations(): Promise<
    Array<{
      id: number;
      account: string;
      suspended: boolean;
      /** Granted App permissions object from GET /app/installations, e.g. { contents: "write" }. */
      permissions: Record<string, string>;
      /** Webhook events reported for the installation by GET /app/installations. */
      events: string[];
    }>
  >;
  listInstallationRepos(installationId: number): Promise<Array<{ id: number; fullName: string }>>;
  listFailedDeliveries(
    sinceMs: number,
  ): Promise<
    Array<{ id: number; guid: string; deliveredAt: number; statusCode: number; event: string }>
  >;
  redeliver(deliveryId: number): Promise<void>;
}
