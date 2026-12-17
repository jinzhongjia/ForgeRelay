// GitHubClient implementation over fetch (implementation plan §2, task T3).
// All requests go through githubFetchJson (src/github/app-auth.ts) so headers,
// error handling and token hygiene live in one place. Never logs tokens.

import type { Sql } from "../db/sql";
import type {
  GitHubAppBotIdentity,
  GitHubClient,
  GitHubPullRequestDetails,
  GitHubWorkflowRunDetails,
  ReactionTarget,
} from "./types";
import {
  InstallationTokens,
  createAppJwt,
  fetchAppBotIdentity,
  getResponseHeader,
  githubFetchJson,
  parseGitHubTime,
  parseLinkHeader,
  resolveNow,
} from "./app-auth";
import type { FetchLike, NowOption } from "./app-auth";

export type {
  GitHubAppBotIdentity,
  GitHubClient,
  GitHubPullRequestDetails,
  GitHubWorkflowRunDetails,
  IssueCommentSummary,
  ReactionTarget,
  RepoRef,
} from "./types";
export { GitHubApiError } from "./app-auth";

export interface CreateGitHubClientOptions {
  appId: string | number;
  privateKeyPem?: string;
  privateKey?: string;
  fetch?: FetchLike;
  fetchFn?: FetchLike;
  now?: NowOption;
  sql?: Sql;
  pepper?: string;
  apiBase?: string;
}

type AnyRecord = Record<string, unknown>;

function recordOf(value: unknown): AnyRecord {
  return value !== null && typeof value === "object" ? (value as AnyRecord) : {};
}

function arrayOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === "object") {
    const record = value as AnyRecord;
    for (const key of ["repositories", "installations", "deliveries", "items", "data"]) {
      const nested = record[key];
      if (Array.isArray(nested)) return nested;
    }
  }
  return [];
}

function splitRepo(repo: string): [string, string] {
  const parts = repo.split("/");
  const owner = parts.length === 2 ? parts[0] : undefined;
  const name = parts.length === 2 ? parts[1] : undefined;
  if (owner === undefined || owner.length === 0 || name === undefined || name.length === 0) {
    throw new Error(`invalid GitHub repository: ${repo}`);
  }
  return [owner, name];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Normalize the REST pull-request object without trusting its shape blindly. */
function pullRequestDetails(value: unknown): GitHubPullRequestDetails | null {
  const record = recordOf(value);
  const number = Number(record["number"] ?? NaN);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const user = recordOf(record["user"]);
  const head = recordOf(record["head"]);
  const headRepo = recordOf(head["repo"]);
  return {
    number,
    title: typeof record["title"] === "string" ? (record["title"] as string) : null,
    body: typeof record["body"] === "string" ? (record["body"] as string) : null,
    htmlUrl: stringOrNull(record["html_url"]),
    authorLogin: stringOrNull(user["login"]),
    authorAssociation: stringOrNull(record["author_association"]),
    draft: booleanOrNull(record["draft"]),
    state: stringOrNull(record["state"]),
    headSha: stringOrNull(head["sha"]),
    headRef: stringOrNull(head["ref"]),
    headRepoFullName: stringOrNull(headRepo["full_name"]),
    raw: record,
  };
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Strictly validate a REST workflow-run response; null means malformed. */
function workflowRunDetails(value: unknown): GitHubWorkflowRunDetails | null {
  const record = recordOf(value);
  const id = positiveSafeInteger(record["id"]);
  const runAttempt = positiveSafeInteger(record["run_attempt"]);
  const status = record["status"];
  const headSha = record["head_sha"];
  if (
    id === null ||
    runAttempt === null ||
    typeof status !== "string" ||
    status.length === 0 ||
    typeof headSha !== "string" ||
    headSha.length === 0
  ) {
    return null;
  }
  const optionalString = (key: string): { ok: boolean; value: string | null } => {
    const raw = record[key];
    if (raw === null || raw === undefined) return { ok: true, value: null };
    return typeof raw === "string" ? { ok: true, value: raw } : { ok: false, value: null };
  };
  const conclusion = optionalString("conclusion");
  const event = optionalString("event");
  const path = optionalString("path");
  const name = optionalString("name");
  const rawWorkflowId = record["workflow_id"];
  let workflowId: number | null = null;
  if (rawWorkflowId !== null && rawWorkflowId !== undefined) {
    const parsed = positiveSafeInteger(rawWorkflowId);
    if (parsed === null) return null;
    workflowId = parsed;
  }
  if (!conclusion.ok || !event.ok || !path.ok || !name.ok) return null;
  return {
    id,
    status,
    conclusion: conclusion.value,
    event: event.value,
    headSha,
    runAttempt,
    workflowId,
    path: path.value,
    name: name.value,
  };
}

function isStatus(error: unknown, status: number): boolean {
  return (
    error !== null && typeof error === "object" && (error as { status?: unknown }).status === status
  );
}

function resolveNextUrl(next: string, apiBase: string): string {
  if (/^https?:\/\//i.test(next)) return next;
  return new URL(next, `${apiBase}/`).href;
}

export function createGitHubClient(options: CreateGitHubClientOptions): GitHubClient {
  const appId = options.appId;
  const privateKeyPem = options.privateKeyPem ?? options.privateKey ?? "";
  const fetchFn: FetchLike =
    options.fetch ?? options.fetchFn ?? ((input, init) => fetch(input as string, init));
  const now = options.now;
  // Empty apiBase (e.g. the wrangler.jsonc GITHUB_API_BASE="" var default)
  // means the real GitHub API; a non-empty value overrides it (local dev).
  const apiBase = (
    options.apiBase !== undefined && options.apiBase.trim() !== ""
      ? options.apiBase
      : "https://api.github.com"
  ).replace(/\/+$/, "");

  const tokens = new InstallationTokens({
    appId,
    privateKeyPem,
    fetch: fetchFn,
    now,
    sql: options.sql,
    pepper: options.pepper,
    apiBase,
  });

  const nowMs = (): number => resolveNow(now);

  // Bot identity cache: memory first, then the `meta` row (bound to this
  // App id; slug/userId are public, but the row is still kept out of the
  // debug export allowlist), then GET /app (App JWT) + GET
  // /users/<slug>[bot] (installation token) behind a single flight.
  const BOT_IDENTITY_META_KEY = "github_app_bot_identity";
  const appIdText = String(appId);
  let botIdentityCache: GitHubAppBotIdentity | null = null;
  let botIdentityFlight: Promise<GitHubAppBotIdentity> | null = null;

  function readBotIdentityMeta(): GitHubAppBotIdentity | null {
    if (options.sql === undefined) return null;
    try {
      const row = options.sql.one<{ value: string | null }>(
        "SELECT value FROM meta WHERE key = ?",
        BOT_IDENTITY_META_KEY,
      );
      if (row === undefined || row.value === null) return null;
      const parsed = JSON.parse(row.value) as {
        appId?: unknown;
        slug?: unknown;
        userId?: unknown;
      };
      // Never reuse a cached identity from a different GitHub App.
      if (typeof parsed.appId !== "string" || parsed.appId !== appIdText) return null;
      if (typeof parsed.slug !== "string" || parsed.slug.trim() === "") return null;
      if (typeof parsed.userId !== "number" || !Number.isSafeInteger(parsed.userId)) return null;
      if (parsed.userId <= 0) return null;
      return { slug: parsed.slug, userId: parsed.userId };
    } catch {
      return null;
    }
  }

  function writeBotIdentityMeta(identity: GitHubAppBotIdentity): void {
    if (options.sql === undefined) return;
    try {
      options.sql.run(
        "INSERT INTO meta (key, value) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        BOT_IDENTITY_META_KEY,
        JSON.stringify({ appId: appIdText, ...identity }),
      );
    } catch {
      // Persistence is best-effort; the in-memory cache still applies.
    }
  }

  async function appRequest(
    method: string,
    urlOrPath: string,
    body?: unknown,
  ): Promise<{ data: unknown; headers: unknown; status: number }> {
    const jwt = await createAppJwt(appId, privateKeyPem, nowMs());
    const url = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${apiBase}${urlOrPath}`;
    return githubFetchJson({ fetchFn, url, method, token: jwt, body, now: nowMs });
  }

  async function installationRequest(
    installationId: number,
    method: string,
    urlOrPath: string,
    body?: unknown,
  ): Promise<{ data: unknown; headers: unknown; status: number }> {
    const token = await tokens.get(installationId);
    const url = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${apiBase}${urlOrPath}`;
    return githubFetchJson({ fetchFn, url, method, token, body, now: nowMs });
  }

  function nextLink(headers: unknown): string | undefined {
    const link = parseLinkHeader(getResponseHeader(headers, "link"));
    return link["next"];
  }

  // Reaction endpoints differ per subject kind (upstream provider.ts
  // createGitHubReactionClient): issue / issue comment / PR review comment.
  function reactionBasePath(repo: string, target: ReactionTarget): string {
    const [owner, name] = splitRepo(repo);
    const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    if (target.kind === "issue") return `${root}/issues/${target.number}/reactions`;
    if (target.kind === "review_comment") return `${root}/pulls/comments/${target.id}/reactions`;
    return `${root}/issues/comments/${target.id}/reactions`;
  }

  // GET /app is static App metadata and uses the App JWT rather than an
  // installation token. Cache only successful lookups; failures may be retried.
  let appBotLoginPromise: Promise<string> | undefined;
  async function loadAppBotLogin(): Promise<string> {
    const result = await appRequest("GET", "/app");
    const slug = recordOf(result.data)["slug"];
    if (typeof slug !== "string" || slug.trim() === "") {
      throw new Error("GitHub App metadata response missing slug");
    }
    return `${slug}[bot]`;
  }

  return {
    async getAppBotLogin(): Promise<string> {
      if (appBotLoginPromise === undefined) {
        appBotLoginPromise = loadAppBotLogin().catch((error: unknown) => {
          appBotLoginPromise = undefined;
          throw error;
        });
      }
      return appBotLoginPromise;
    },

    async addReaction(installationId, repo, target, content): Promise<number | null> {
      const path = reactionBasePath(repo, target);
      const result = await installationRequest(installationId, "POST", path, { content });
      const data = recordOf(result.data);
      const rawId = data["id"];
      const id = typeof rawId === "number" ? rawId : Number(rawId ?? NaN);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    },

    async deleteReaction(installationId, repo, target, reactionId): Promise<void> {
      const path = `${reactionBasePath(repo, target)}/${reactionId}`;
      try {
        await installationRequest(installationId, "DELETE", path);
      } catch (error) {
        // Upstream provider.ts: a 404 on delete (target or reaction already
        // gone / inaccessible) also settles silently, without retrying.
        if (isStatus(error, 404)) return;
        throw error;
      }
    },

    async createComment(installationId, repo, issueNumber, body) {
      const [owner, name] = splitRepo(repo);
      const result = await installationRequest(
        installationId,
        "POST",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${issueNumber}/comments`,
        { body },
      );
      const data = recordOf(result.data);
      const id = typeof data["id"] === "number" ? data["id"] : Number(data["id"] ?? 0);
      const url =
        typeof data["html_url"] === "string"
          ? (data["html_url"] as string)
          : typeof data["url"] === "string"
            ? (data["url"] as string)
            : "";
      return { id: Number.isFinite(id) ? id : 0, url };
    },

    async listIssueComments(installationId, repo, issueNumber, max = Number.POSITIVE_INFINITY) {
      if (!(max > 0)) return [];
      const [owner, name] = splitRepo(repo);
      const comments: Array<{
        id: number;
        body: string;
        authorLogin: string | null;
        authorType: string | null;
      }> = [];
      let url: string | undefined =
        `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${issueNumber}/comments?per_page=100`;
      const seen = new Set<string>();
      while (url !== undefined && comments.length < max) {
        // A malformed/looping Link header must not turn retry de-duplication
        // into an endless pagination cycle.
        if (seen.has(url)) break;
        seen.add(url);
        const result = await installationRequest(installationId, "GET", url);
        for (const item of arrayOf(result.data)) {
          if (comments.length >= max) break;
          const record = recordOf(item);
          const user = recordOf(record["user"]);
          const rawId = record["id"];
          const id = typeof rawId === "number" ? rawId : Number(rawId ?? 0);
          comments.push({
            id: Number.isFinite(id) ? id : 0,
            body: typeof record["body"] === "string" ? (record["body"] as string) : "",
            authorLogin: typeof user["login"] === "string" ? (user["login"] as string) : null,
            authorType: typeof user["type"] === "string" ? (user["type"] as string) : null,
          });
        }
        if (comments.length >= max) break;
        const next = nextLink(result.headers);
        url = next !== undefined ? resolveNextUrl(next, apiBase) : undefined;
      }
      return comments.slice(0, max);
    },

    async listPullRequestFiles(installationId, repo, prNumber, max) {
      if (!(max > 0)) return [];
      const [owner, name] = splitRepo(repo);
      const filenames: string[] = [];
      let url: string | undefined =
        `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}/files?per_page=100`;
      const seen = new Set<string>();
      while (url !== undefined && filenames.length < max) {
        if (seen.has(url)) break;
        seen.add(url);
        const result = await installationRequest(installationId, "GET", url);
        for (const item of arrayOf(result.data)) {
          if (filenames.length >= max) break;
          if (typeof item === "string") {
            filenames.push(item);
          } else {
            const record = recordOf(item);
            const filename = record["filename"] ?? record["name"] ?? record["path"];
            if (typeof filename === "string") filenames.push(filename);
          }
        }
        if (filenames.length >= max) break;
        const next = nextLink(result.headers);
        url = next !== undefined ? resolveNextUrl(next, apiBase) : undefined;
      }
      return filenames.slice(0, max);
    },

    async getPullRequest(installationId, repo, prNumber) {
      const [owner, name] = splitRepo(repo);
      try {
        const result = await installationRequest(
          installationId,
          "GET",
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}`,
        );
        return pullRequestDetails(result.data);
      } catch (error) {
        if (isStatus(error, 404)) return null;
        throw error;
      }
    },

    async getWorkflowRun(installationId, repo, runId): Promise<GitHubWorkflowRunDetails | null> {
      const [owner, name] = splitRepo(repo);
      try {
        const result = await installationRequest(
          installationId,
          "GET",
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${runId}`,
        );
        return workflowRunDetails(result.data);
      } catch (error) {
        if (isStatus(error, 404)) return null;
        throw error;
      }
    },

    async rerunFailedJobs(repo, runId, scopedToken): Promise<void> {
      const [owner, name] = splitRepo(repo);
      if (!Number.isSafeInteger(runId) || runId <= 0) {
        throw new Error("invalid workflow run id");
      }
      if (scopedToken === "") throw new Error("missing scoped token");
      await githubFetchJson({
        fetchFn,
        url: `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${runId}/rerun-failed-jobs`,
        method: "POST",
        token: scopedToken,
        now: nowMs,
      });
    },

    async listOpenPullRequestsByHead(installationId, repo, headOwner, headBranch) {
      const [owner, name] = splitRepo(repo);
      const query = new URLSearchParams({
        state: "open",
        head: `${headOwner}:${headBranch}`,
        per_page: "100",
      });
      let url: string | undefined =
        `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${query.toString()}`;
      const pullRequests: GitHubPullRequestDetails[] = [];
      const seen = new Set<string>();
      // Ten pages is the same defensive bound as delivery reconciliation:
      // enough for every realistic same-owner branch collision, never an
      // unbounded loop on a malformed/pinned Link header.
      for (let page = 0; url !== undefined && page < 10; page += 1) {
        if (seen.has(url)) break;
        seen.add(url);
        const result = await installationRequest(installationId, "GET", url);
        for (const item of arrayOf(result.data)) {
          const details = pullRequestDetails(item);
          if (details !== null) pullRequests.push(details);
        }
        const next = nextLink(result.headers);
        url = next !== undefined ? resolveNextUrl(next, apiBase) : undefined;
      }
      return pullRequests;
    },

    async mintScopedToken(installationId, repos, permissions) {
      return tokens.mintScoped(installationId, repos, permissions);
    },

    async revokeToken(token) {
      await tokens.revoke(token);
    },

    async getBotIdentity(installationId) {
      if (botIdentityCache !== null) return botIdentityCache;
      const fromMeta = readBotIdentityMeta();
      if (fromMeta !== null) {
        botIdentityCache = fromMeta;
        return fromMeta;
      }
      if (botIdentityFlight !== null) return botIdentityFlight;
      const flight = (async (): Promise<GitHubAppBotIdentity> => {
        // App JWT works only on App endpoints (/app). The bot user lookup
        // must use a cached installation access token.
        const installationToken = await tokens.get(installationId);
        const fetched = await fetchAppBotIdentity({
          appId,
          privateKeyPem,
          fetch: fetchFn,
          now,
          apiBase,
          installationToken,
        });
        botIdentityCache = fetched;
        writeBotIdentityMeta(fetched);
        return fetched;
      })();
      botIdentityFlight = flight;
      try {
        return await flight;
      } finally {
        if (botIdentityFlight === flight) botIdentityFlight = null;
      }
    },

    async listInstallations() {
      const installations: Array<{
        id: number;
        account: string;
        suspended: boolean;
        permissions: Record<string, string>;
        events: string[];
      }> = [];
      let url: string | undefined = `${apiBase}/app/installations`;
      const seen = new Set<string>();
      while (url !== undefined) {
        if (seen.has(url)) break;
        seen.add(url);
        const result = await appRequest("GET", url);
        for (const item of arrayOf(result.data)) {
          const record = recordOf(item);
          const accountValue = record["account"] ?? record["account_login"];
          let account = "";
          if (typeof accountValue === "string") {
            account = accountValue;
          } else if (accountValue !== null && typeof accountValue === "object") {
            const login = (accountValue as AnyRecord)["login"];
            account = typeof login === "string" ? login : "";
          }
          let suspended = false;
          if (typeof record["suspended"] === "boolean") {
            suspended = record["suspended"];
          } else if ("suspended_at" in record) {
            suspended = record["suspended_at"] !== null && record["suspended_at"] !== undefined;
          }
          const id = Number(record["id"] ?? 0);
          // Granted permissions (Fix 9): GET /app/installations returns a
          // permissions object per installation; keep string levels only.
          const permissions: Record<string, string> = {};
          const rawPermissions = record["permissions"];
          if (rawPermissions !== null && typeof rawPermissions === "object") {
            for (const [name, level] of Object.entries(rawPermissions as AnyRecord)) {
              if (typeof level === "string") permissions[name] = level;
            }
          }
          const events = arrayOf(record["events"]).filter(
            (eventName): eventName is string =>
              typeof eventName === "string" && eventName.length > 0,
          );
          installations.push({
            id: Number.isFinite(id) ? id : 0,
            account,
            suspended,
            permissions,
            events,
          });
        }
        const next = nextLink(result.headers);
        url = next !== undefined ? resolveNextUrl(next, apiBase) : undefined;
      }
      return installations;
    },

    async listInstallationRepos(installationId) {
      const repositories: Array<{ id: number; fullName: string }> = [];
      let url: string | undefined = `${apiBase}/installation/repositories`;
      const seen = new Set<string>();
      while (url !== undefined) {
        if (seen.has(url)) break;
        seen.add(url);
        const result = await installationRequest(installationId, "GET", url);
        for (const item of arrayOf(result.data)) {
          const record = recordOf(item);
          const id = Number(record["id"] ?? 0);
          const fullName =
            typeof record["full_name"] === "string"
              ? (record["full_name"] as string)
              : typeof record["fullName"] === "string"
                ? (record["fullName"] as string)
                : "";
          repositories.push({ id: Number.isFinite(id) ? id : 0, fullName });
        }
        const next = nextLink(result.headers);
        url = next !== undefined ? resolveNextUrl(next, apiBase) : undefined;
      }
      return repositories;
    },

    async listFailedDeliveries(sinceMs) {
      const failed: Array<{
        id: number;
        guid: string;
        deliveredAt: number;
        statusCode: number;
        event: string;
      }> = [];
      let url: string | undefined = `${apiBase}/app/hook/deliveries?per_page=100`;
      const seen = new Set<string>();
      // F14: delivery pagination stops after 10 pages.
      const MAX_PAGES = 10;
      let pages = 0;
      while (url !== undefined) {
        if (seen.has(url)) break;
        if (pages >= MAX_PAGES) break;
        seen.add(url);
        pages += 1;
        const result = await appRequest("GET", url);
        let reachedCutoff = false;
        for (const item of arrayOf(result.data)) {
          const record = recordOf(item);
          const deliveredAt = parseGitHubTime(
            record["delivered_at"] ?? record["deliveredAt"] ?? record["delivered_at_ms"],
          );
          if (Number.isFinite(deliveredAt) && deliveredAt < sinceMs) {
            // Deliveries are newest-first; everything after this is older.
            reachedCutoff = true;
            break;
          }
          // F21: only include a delivery when status_code is an explicit
          // number that is not 2xx — or is 0 with a terminal status string
          // (anything other than pending/in_progress/queued). Null or
          // missing status_code deliveries are skipped, never defaulted.
          const rawStatus = record["status_code"] ?? record["statusCode"];
          if (typeof rawStatus !== "number" || !Number.isFinite(rawStatus)) continue;
          const statusCode = rawStatus;
          const is2xx = statusCode >= 200 && statusCode < 300;
          if (is2xx) continue;
          if (statusCode === 0) {
            const rawStatusText = record["status"];
            const statusText =
              typeof rawStatusText === "string" ? rawStatusText.trim().toLowerCase() : "";
            if (
              statusText === "" ||
              statusText === "pending" ||
              statusText === "in_progress" ||
              statusText === "queued"
            ) {
              continue;
            }
          }
          // Spec: redelivery === false. A missing flag is treated like false;
          // an explicit redelivery is never a fresh failure to reconcile.
          if (record["redelivery"] === true) continue;
          const id = Number(record["id"] ?? 0);
          failed.push({
            id: Number.isFinite(id) ? id : 0,
            guid: typeof record["guid"] === "string" ? (record["guid"] as string) : "",
            deliveredAt: Number.isFinite(deliveredAt) ? deliveredAt : 0,
            statusCode: Number.isFinite(statusCode) ? statusCode : 0,
            event: typeof record["event"] === "string" ? (record["event"] as string) : "",
          });
        }
        if (reachedCutoff) break;
        const next = nextLink(result.headers);
        if (next === undefined) {
          url = undefined;
        } else {
          // Cursor pagination: take the cursor out of the Link URL and rebuild
          // the next request (falling back to the Link URL verbatim if it has
          // no cursor parameter).
          let cursor: string | null = null;
          try {
            cursor = new URL(next, `${apiBase}/`).searchParams.get("cursor");
          } catch {
            cursor = null;
          }
          url =
            cursor !== null && cursor !== ""
              ? `${apiBase}/app/hook/deliveries?per_page=100&cursor=${encodeURIComponent(cursor)}`
              : resolveNextUrl(next, apiBase);
        }
      }
      return failed;
    },

    async redeliver(deliveryId) {
      await appRequest("POST", `/app/hook/deliveries/${deliveryId}/attempts`);
    },
  };
}

/** Alias using the GitHub casing. */
export const createGithubClient = createGitHubClient;
