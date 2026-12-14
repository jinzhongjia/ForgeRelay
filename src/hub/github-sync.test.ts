import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { syncGitHub } from "./github-sync";

const DAY_MS = 24 * 60 * 60_000;

function seedInstallation(ctx: TestContext, id: number, login: string, suspended = 0): void {
  ctx.sql.run(
    "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at) VALUES (?, ?, ?, ?)",
    id,
    login,
    suspended,
    ctx.now() - 1000,
  );
}

function seedRepo(ctx: TestContext, installationId: number, repositoryId: number, fullName: string, enabled: number): void {
  ctx.sql.run(
    "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (?, ?, ?, ?)",
    installationId,
    repositoryId,
    fullName,
    enabled,
  );
}

function getMeta(ctx: TestContext, key: string): string | null {
  return ctx.sql.one<{ value: string | null }>("SELECT value FROM meta WHERE key = ?", key)?.value ?? null;
}

describe("syncGitHub", () => {
  it("upserts, preserves enabled, deletes removed repos and installations, re-arms +24h", async () => {
    const ctx = makeTestContext();
    seedInstallation(ctx, 42, "old-owner");
    seedRepo(ctx, 42, 100, "old-owner/repo", 0); // disabled — must stay disabled
    seedRepo(ctx, 42, 101, "old-owner/gone", 1); // no longer listed — deleted
    seedInstallation(ctx, 99, "ghost");
    seedRepo(ctx, 99, 999, "ghost/repo", 1); // installation gone — deleted with it

    ctx.fakes.github.results.listInstallations = [
      { id: 42, account: "owner", suspended: false },
      { id: 43, account: "newbie", suspended: false },
      { id: 44, account: "sleepy", suspended: true },
    ];
    const reposByInstallation: Record<number, Array<{ id: number; fullName: string }>> = {
      42: [
        { id: 100, fullName: "owner/renamed" },
        { id: 102, fullName: "owner/fresh" },
      ],
      43: [{ id: 200, fullName: "newbie/repo" }],
      // 44 is suspended: listInstallationRepos must not be called for it.
    };
    const listedForOverride: number[] = [];
    ctx.fakes.github.listInstallationRepos = async (installationId: number) => {
      listedForOverride.push(installationId);
      return reposByInstallation[installationId] ?? [];
    };

    await syncGitHub(ctx);

    const installations = ctx.sql.all<{ installation_id: number; account_login: string; suspended: number; updated_at: number }>(
      "SELECT installation_id, account_login, suspended, updated_at FROM github_installations ORDER BY installation_id ASC",
    );
    expect(installations).toEqual([
      { installation_id: 42, account_login: "owner", suspended: 0, updated_at: ctx.now() },
      { installation_id: 43, account_login: "newbie", suspended: 0, updated_at: ctx.now() },
      { installation_id: 44, account_login: "sleepy", suspended: 1, updated_at: ctx.now() },
    ]);

    const repositories = ctx.sql.all<{ installation_id: number; repository_id: number; full_name: string; enabled: number }>(
      "SELECT installation_id, repository_id, full_name, enabled FROM github_repositories ORDER BY installation_id ASC, repository_id ASC",
    );
    expect(repositories).toEqual([
      // enabled preserved (0) across the sync, full_name refreshed:
      { installation_id: 42, repository_id: 100, full_name: "owner/renamed", enabled: 0 },
      // new repo defaults enabled=1:
      { installation_id: 42, repository_id: 102, full_name: "owner/fresh", enabled: 1 },
      { installation_id: 43, repository_id: 200, full_name: "newbie/repo", enabled: 1 },
    ]);

    expect(listedForOverride).toEqual([42, 43]);

    expect(Number(getMeta(ctx, "next_github_sync_at"))).toBe(ctx.now() + DAY_MS);
  });

  it("logs and never throws when listing installations fails, and still re-arms", async () => {
    const ctx = makeTestContext();
    seedInstallation(ctx, 42, "owner");
    seedRepo(ctx, 42, 100, "owner/repo", 0);
    ctx.fakes.github.listInstallations = async (): Promise<never> => {
      throw new Error("github unreachable");
    };

    await expect(syncGitHub(ctx)).resolves.toBeUndefined();

    // Nothing was deleted on the failure path.
    expect(
      ctx.sql.one("SELECT installation_id FROM github_installations WHERE installation_id = 42"),
    ).toBeDefined();
    expect(ctx.sql.one<{ enabled: number }>(
      "SELECT enabled FROM github_repositories WHERE repository_id = 100",
    )?.enabled).toBe(0);
    expect(Number(getMeta(ctx, "next_github_sync_at"))).toBe(ctx.now() + DAY_MS);
    expect(ctx.fakes.logs.some((entry) => entry.event === "github_sync_failed")).toBe(true);
  });

  it("a per-installation repo listing failure keeps that installation's rows and continues", async () => {
    const ctx = makeTestContext();
    seedInstallation(ctx, 42, "owner");
    seedRepo(ctx, 42, 100, "owner/repo", 0);
    ctx.fakes.github.results.listInstallations = [
      { id: 42, account: "owner", suspended: false },
      { id: 43, account: "newbie", suspended: false },
    ];
    ctx.fakes.github.listInstallationRepos = async (installationId: number) => {
      if (installationId === 42) throw new Error("repos unavailable");
      return [{ id: 200, fullName: "newbie/repo" }];
    };

    await syncGitHub(ctx);

    // 42's repos untouched (not treated as "no longer listed"), 43 synced.
    expect(ctx.sql.one<{ enabled: number }>(
      "SELECT enabled FROM github_repositories WHERE installation_id = 42 AND repository_id = 100",
    )?.enabled).toBe(0);
    expect(
      ctx.sql.one("SELECT repository_id FROM github_repositories WHERE installation_id = 43 AND repository_id = 200"),
    ).toBeDefined();
    expect(ctx.fakes.logs.some((entry) => entry.event === "github_sync_repos_failed")).toBe(true);
    expect(Number(getMeta(ctx, "next_github_sync_at"))).toBe(ctx.now() + DAY_MS);
  });
});
