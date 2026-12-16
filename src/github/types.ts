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
