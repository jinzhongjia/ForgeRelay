// GitHubClient interface (implementation plan §2). T3 implements it over
// fetch (src/github/client.ts); tests use the fake in test/helpers.ts.

export type RepoRef = { owner: string; name: string }; // full name "owner/name"

export interface GitHubClient {
  addReaction(
    installationId: number,
    repo: string,
    target: { kind: "issue"; number: number } | { kind: "comment"; id: number },
    content: "eyes" | "rocket" | "confused" | "+1",
  ): Promise<void>;
  createComment(
    installationId: number,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<{ id: number; url: string }>;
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
  listInstallations(): Promise<Array<{ id: number; account: string; suspended: boolean }>>;
  listInstallationRepos(
    installationId: number,
  ): Promise<Array<{ id: number; fullName: string }>>;
  listFailedDeliveries(
    sinceMs: number,
  ): Promise<
    Array<{ id: number; guid: string; deliveredAt: number; statusCode: number; event: string }>
  >;
  redeliver(deliveryId: number): Promise<void>;
}
