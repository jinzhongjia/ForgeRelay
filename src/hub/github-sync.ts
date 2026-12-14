import type { HubContext } from "./context";
import { audit } from "./audit";

// GitHub installation/repository sync (design §8 GitHub page, Fix 2). Populates
// github_installations / github_repositories from the GitHub App API so the
// panel can show what is installed and the per-repository enable switch
// (process.ts drops events for disabled repos) has rows to act on.
//
// Semantics:
//  - upsert every returned installation (account_login, suspended, updated_at);
//  - for each NON-suspended installation, list its repos and upsert them,
//    preserving the existing `enabled` value for known repos (default 1 for
//    new ones), and delete repo rows the installation no longer lists;
//  - delete installations (and their repos) no longer returned by GitHub;
//  - always re-arm meta.next_github_sync_at = now + 24h (even on failure, so
//    a broken listing cannot hot-loop the alarm);
//  - errors are logged, never thrown. A per-installation listing failure
//    leaves that installation's existing repo rows untouched.

const SYNC_INTERVAL_MS = 24 * 60 * 60_000;

function setMeta(ctx: HubContext, key: string, value: string): void {
  ctx.sql.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function syncGitHub(ctx: HubContext): Promise<void> {
  try {
    const installations = await ctx.github.listInstallations();
    const seenInstallations = new Set<number>();

    for (const installation of installations) {
      seenInstallations.add(installation.id);
      const now = ctx.now();
      ctx.sql.run(
        "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at) " +
          "VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(installation_id) DO UPDATE SET account_login = excluded.account_login, " +
          "suspended = excluded.suspended, updated_at = excluded.updated_at",
        installation.id,
        installation.account,
        installation.suspended ? 1 : 0,
        now,
      );

      if (installation.suspended) continue;

      let repos: Array<{ id: number; fullName: string }>;
      try {
        repos = await ctx.github.listInstallationRepos(installation.id);
      } catch (error) {
        ctx.log("warn", "github_sync_repos_failed", {
          installationId: installation.id,
          error: errorMessage(error),
        });
        continue;
      }

      const seenRepos = new Set<number>();
      for (const repo of repos) {
        seenRepos.add(repo.id);
        // Preserve `enabled` for known repos: the conflict update touches
        // only full_name, so a disabled repo stays disabled across syncs.
        ctx.sql.run(
          "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) " +
            "VALUES (?, ?, ?, 1) " +
            "ON CONFLICT(installation_id, repository_id) DO UPDATE SET full_name = excluded.full_name",
          installation.id,
          repo.id,
          repo.fullName,
        );
      }

      const existing = ctx.sql.all<{ repository_id: number }>(
        "SELECT repository_id FROM github_repositories WHERE installation_id = ?",
        installation.id,
      );
      for (const row of existing) {
        if (!seenRepos.has(row.repository_id)) {
          ctx.sql.run(
            "DELETE FROM github_repositories WHERE installation_id = ? AND repository_id = ?",
            installation.id,
            row.repository_id,
          );
        }
      }
    }

    const stored = ctx.sql.all<{ installation_id: number }>(
      "SELECT installation_id FROM github_installations",
    );
    for (const row of stored) {
      if (!seenInstallations.has(row.installation_id)) {
        ctx.sql.transaction(() => {
          ctx.sql.run(
            "DELETE FROM github_repositories WHERE installation_id = ?",
            row.installation_id,
          );
          ctx.sql.run(
            "DELETE FROM github_installations WHERE installation_id = ?",
            row.installation_id,
          );
        });
      }
    }
  } catch (error) {
    ctx.log("warn", "github_sync_failed", { error: errorMessage(error) });
  } finally {
    try {
      setMeta(ctx, "next_github_sync_at", String(ctx.now() + SYNC_INTERVAL_MS));
    } catch (error) {
      ctx.log("warn", "github_sync_meta_failed", { error: errorMessage(error) });
    }
  }
}

/**
 * Panel per-repository enable switch, audited (design §4.5). No-op (still
 * audited by the caller path in the panel) when the row does not exist —
 * process.ts treats a missing row as enabled, so toggling an unknown repo
 * must not invent a row here.
 */
export function setRepositoryEnabled(
  ctx: HubContext,
  installationId: number,
  repositoryId: number,
  enabled: boolean,
  actor: string,
): void {
  ctx.sql.transaction(() => {
    ctx.sql.run(
      "UPDATE github_repositories SET enabled = ? WHERE installation_id = ? AND repository_id = ?",
      enabled ? 1 : 0,
      installationId,
      repositoryId,
    );
    audit(ctx, actor, "github.repository.enabled.set", `${installationId}/${repositoryId}`, {
      installationId,
      repositoryId,
      enabled,
    });
  });
}
