import { z } from "zod";
import type { HubContext } from "./context";
import type { ScheduleChangeCheck } from "../config/schema";
import { sha256Hex } from "../security/crypto";

// Hub-owned `only_if_changed` repository probes (issue #8, section E).
// The Hub itself reads GitHub with a temporary token scoped to exactly the
// project repository and only the read permissions the configured checks
// need; the token is revoked in `finally`, never logged or stored. Every
// response is parsed strictly with zod; malformed bodies, non-2xx statuses,
// network errors and timeouts are failed checks (they start the run and are
// never stored as a baseline). Lists paginate per_page=100 with a hard cap
// of 10 pages per list; needing more is `change_list_too_long`, never
// "no changes".

export const CHANGE_CHECK_TOTAL_TIMEOUT_MS = 20_000;
export const CHANGE_CHECK_MAX_PAGES = 10;
export const CHANGE_CHECK_PAGE_SIZE = 100;

export type ChangeCheckWarning = "change_check_failed" | "change_list_too_long";

export type ChangeCheckResult =
  | { ok: true; hash: string; checks: readonly ScheduleChangeCheck[] }
  | { ok: false; warning: ChangeCheckWarning; checks: readonly ScheduleChangeCheck[] };

export interface ChangeCheckInput {
  installationId: number;
  repo: string;
  checks: readonly ScheduleChangeCheck[];
  /** Test/override hook; defaults to CHANGE_CHECK_TOTAL_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Test hook for the GitHub API base; defaults to https://api.github.com. */
  apiBase?: string;
}

const HEX_SHA = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;
const REPO_FULL_NAME = /^[^/\s]+\/[^/\s]+$/u;

const RepoResponseSchema = z.object({
  default_branch: z.string().min(1),
});

const CommitResponseSchema = z.object({
  sha: z.string().regex(HEX_SHA, "invalid commit SHA"),
});

const PullRequestListSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    head: z.object({
      sha: z.string().regex(HEX_SHA, "invalid head SHA"),
    }),
  }),
);

const IssueListSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    updated_at: z.string().min(1),
    pull_request: z.unknown().optional(),
  }),
);

/**
 * Stable JSON: object keys sorted recursively; arrays preserve the order
 * callers already sorted. Versioned by the caller's top-level `version`.
 */
export function stableCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableCanonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableCanonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function splitRepo(repo: string): { owner: string; name: string } | null {
  if (!REPO_FULL_NAME.test(repo)) return null;
  const index = repo.indexOf("/");
  const owner = repo.slice(0, index);
  const name = repo.slice(index + 1);
  if (owner === "" || name === "" || name.includes("/")) return null;
  return { owner, name };
}

function permissionsForChecks(
  checks: readonly ScheduleChangeCheck[],
): Record<string, "read" | "write"> | null {
  const permissions: Record<string, "read" | "write"> = {};
  if (checks.includes("default_branch")) permissions["contents"] = "read";
  if (checks.includes("open_pull_requests")) permissions["pull_requests"] = "read";
  if (checks.includes("open_issues")) permissions["issues"] = "read";
  return Object.keys(permissions).length > 0 ? permissions : null;
}

function parseLinkNext(headers: unknown): string | null {
  if (headers === null || headers === undefined) return null;
  let raw: string | null = null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    try {
      raw = (headers as { get(name: string): string | null }).get("link");
    } catch {
      raw = null;
    }
  }
  if (raw === null && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === "link" && typeof value === "string") raw = value;
    }
  }
  if (raw === null || raw === "") return null;
  const pattern = /<([^>]+)>\s*;\s*rel="([^"]+)"/g;
  for (const match of raw.matchAll(pattern)) {
    if ((match[2] as string).split(/\s+/u).includes("next")) return match[1] as string;
  }
  return null;
}

type FetchOutcome =
  { ok: true; data: unknown; next: string | null } | { ok: false; warning: ChangeCheckWarning };

function abortFailure(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(new Error("change check timed out"));
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("change check timed out")), {
      once: true,
    });
  });
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  signal: AbortSignal,
): Promise<FetchOutcome> {
  let response: Response;
  try {
    const abort = abortFailure(signal);
    // Race as well as pass the AbortSignal so a test/transport fetch that
    // ignores the signal still obeys the total time limit.
    response = await Promise.race([
      fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "forge-relay",
        },
        signal,
      }),
      abort,
    ]);
    if (typeof response.status !== "number" || response.status < 200 || response.status >= 300) {
      return { ok: false, warning: "change_check_failed" };
    }
    let data: unknown;
    try {
      data = await Promise.race([response.json(), abortFailure(signal)]);
    } catch {
      return { ok: false, warning: "change_check_failed" };
    }
    return { ok: true, data, next: parseLinkNext(response.headers) };
  } catch {
    return { ok: false, warning: "change_check_failed" };
  }
}

async function fetchListPages<T>(
  fetchImpl: typeof fetch,
  token: string,
  firstUrl: string,
  apiBase: string,
  signal: AbortSignal,
  parse: (data: unknown) => T[] | null,
): Promise<{ ok: true; items: T[] } | { ok: false; warning: ChangeCheckWarning }> {
  const items: T[] = [];
  const seen = new Set<string>();
  let url: string | null = firstUrl;
  for (let page = 0; url !== null; page += 1) {
    if (page >= CHANGE_CHECK_MAX_PAGES) {
      return { ok: false, warning: "change_list_too_long" };
    }
    if (seen.has(url)) return { ok: false, warning: "change_check_failed" };
    seen.add(url);
    const outcome = await fetchJson(fetchImpl, url, token, signal);
    if (!outcome.ok) return outcome;
    const parsed = parse(outcome.data);
    if (parsed === null) return { ok: false, warning: "change_check_failed" };
    items.push(...parsed);
    if (outcome.next !== null) {
      if (page + 1 >= CHANGE_CHECK_MAX_PAGES) {
        return { ok: false, warning: "change_list_too_long" };
      }
      // The token goes with the request, so never follow a link off the API host.
      const next = new URL(outcome.next, `${apiBase}/`);
      if (next.origin !== new URL(apiBase).origin) {
        return { ok: false, warning: "change_check_failed" };
      }
      url = next.href;
    } else {
      url = null;
    }
  }
  return { ok: true, items };
}

function listUrl(apiBase: string, repo: string, suffix: string): string {
  const parts = splitRepo(repo);
  if (parts === null) throw new Error("invalid repo");
  return `${apiBase}/repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(
    parts.name,
  )}${suffix}`;
}

async function readDefaultBranch(
  fetchImpl: typeof fetch,
  token: string,
  repo: string,
  apiBase: string,
  signal: AbortSignal,
): Promise<
  { ok: true; value: { name: string; sha: string } } | { ok: false; warning: ChangeCheckWarning }
> {
  const repoOutcome = await fetchJson(fetchImpl, listUrl(apiBase, repo, ""), token, signal);
  if (!repoOutcome.ok) return repoOutcome;
  const repoParsed = RepoResponseSchema.safeParse(repoOutcome.data);
  if (!repoParsed.success) return { ok: false, warning: "change_check_failed" };
  const branch = repoParsed.data.default_branch;
  const commitOutcome = await fetchJson(
    fetchImpl,
    listUrl(apiBase, repo, `/commits/${encodeURIComponent(branch)}`),
    token,
    signal,
  );
  if (!commitOutcome.ok) return commitOutcome;
  const commitParsed = CommitResponseSchema.safeParse(commitOutcome.data);
  if (!commitParsed.success) return { ok: false, warning: "change_check_failed" };
  return {
    ok: true,
    value: { name: branch, sha: commitParsed.data.sha.toLowerCase() },
  };
}

/**
 * Run every configured check for one schedule tick. The token is always
 * revoked best-effort after all reads; failures are logged as codes only.
 */
export async function runChangeCheck(
  ctx: HubContext,
  input: ChangeCheckInput,
): Promise<ChangeCheckResult> {
  const checks = input.checks;
  const uniqueChecks = [...new Set(checks)];
  if (uniqueChecks.length === 0) {
    return { ok: true, hash: "", checks: [] };
  }
  if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0) {
    return { ok: false, warning: "change_check_failed", checks: uniqueChecks };
  }
  const permissions = permissionsForChecks(uniqueChecks);
  if (permissions === null || splitRepo(input.repo) === null) {
    return { ok: false, warning: "change_check_failed", checks: uniqueChecks };
  }
  const apiBase = (input.apiBase ?? "https://api.github.com").replace(/\/+$/u, "");
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : CHANGE_CHECK_TOTAL_TIMEOUT_MS;

  let minted: { token: string; expiresAt: number } | null = null;
  try {
    minted = await ctx.github.mintScopedToken(input.installationId, [input.repo], permissions);
  } catch {
    ctx.log("warn", "schedule.change_check_failed", {
      reason: "token_mint_failed",
      checks: uniqueChecks,
    });
    return { ok: false, warning: "change_check_failed", checks: uniqueChecks };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl: typeof fetch = ctx.fetch ?? ((request, init) => fetch(request, init));
  let warning: ChangeCheckWarning | null = null;
  const values: {
    defaultBranch?: { name: string; sha: string };
    openPullRequests?: Array<{ number: number; sha: string }>;
    openIssues?: Array<{ number: number; updatedAt: string }>;
  } = {};
  try {
    for (const check of uniqueChecks) {
      if (warning !== null) break;
      if (controller.signal.aborted) {
        warning = "change_check_failed";
        break;
      }
      if (check === "default_branch") {
        const outcome = await readDefaultBranch(
          fetchImpl,
          minted.token,
          input.repo,
          apiBase,
          controller.signal,
        );
        if (!outcome.ok) warning = outcome.warning;
        else values.defaultBranch = outcome.value;
      } else if (check === "open_pull_requests") {
        const outcome = await fetchListPages(
          fetchImpl,
          minted.token,
          listUrl(apiBase, input.repo, `/pulls?state=open&per_page=${CHANGE_CHECK_PAGE_SIZE}`),
          apiBase,
          controller.signal,
          (data) => {
            const parsed = PullRequestListSchema.safeParse(data);
            return parsed.success
              ? parsed.data.map((pr) => ({ number: pr.number, sha: pr.head.sha.toLowerCase() }))
              : null;
          },
        );
        if (!outcome.ok) warning = outcome.warning;
        else {
          const deduped = new Map<number, string>();
          for (const item of outcome.items) {
            if (!deduped.has(item.number)) deduped.set(item.number, item.sha);
          }
          values.openPullRequests = [...deduped.entries()]
            .map(([number, sha]) => ({ number, sha }))
            .sort((a, b) => a.number - b.number);
        }
      } else if (check === "open_issues") {
        const outcome = await fetchListPages(
          fetchImpl,
          minted.token,
          listUrl(apiBase, input.repo, `/issues?state=open&per_page=${CHANGE_CHECK_PAGE_SIZE}`),
          apiBase,
          controller.signal,
          (data) => {
            const parsed = IssueListSchema.safeParse(data);
            if (!parsed.success) return null;
            return parsed.data
              .filter((issue) => issue.pull_request === undefined || issue.pull_request === null)
              .map((issue) => ({ number: issue.number, updatedAt: issue.updated_at }));
          },
        );
        if (!outcome.ok) warning = outcome.warning;
        else {
          const deduped = new Map<number, string>();
          for (const item of outcome.items) {
            if (!deduped.has(item.number)) deduped.set(item.number, item.updatedAt);
          }
          values.openIssues = [...deduped.entries()]
            .map(([number, updatedAt]) => ({ number, updatedAt }))
            .sort((a, b) => a.number - b.number);
        }
      } else {
        warning = "change_check_failed";
      }
    }
  } catch {
    warning = "change_check_failed";
  } finally {
    clearTimeout(timer);
    try {
      await ctx.github.revokeToken(minted.token);
    } catch {
      ctx.log("warn", "schedule.change_check_revoke_failed", { checks: uniqueChecks });
    }
  }

  if (warning !== null) {
    ctx.log(
      "warn",
      warning === "change_list_too_long"
        ? "schedule.change_list_too_long"
        : "schedule.change_check_failed",
      {
        warning,
        checks: uniqueChecks,
      },
    );
    return { ok: false, warning, checks: uniqueChecks };
  }
  const canonical = {
    version: 1,
    checks: [...uniqueChecks].sort(),
    ...(values.defaultBranch !== undefined ? { default_branch: values.defaultBranch } : {}),
    ...(values.openPullRequests !== undefined
      ? { open_pull_requests: values.openPullRequests }
      : {}),
    ...(values.openIssues !== undefined ? { open_issues: values.openIssues } : {}),
  };
  const hash = await sha256Hex(stableCanonicalJson(canonical));
  return { ok: true, hash, checks: uniqueChecks };
}
