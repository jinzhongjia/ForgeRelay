import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { makeTestContext } from "../../test/helpers";
import {
  activateRevision,
  diffLines,
  getActiveConfig,
  getProjectByRepo,
  getRevision,
  listProjects,
  listRevisions,
  saveConfig,
} from "./store";

function yamlWithPrompt(promptText: string, repo = "owner/repo"): string {
  return stringify({
    repo,
    environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: ["me"] },
        steps: [
          {
            id: "fix",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "bypassPermissions" },
            prompt: [{ text: promptText }],
          },
        ],
      },
    ],
  });
}

describe("saveConfig / getActiveConfig", () => {
  it("saves version 1 for a new project and activates it", () => {
    const ctx = makeTestContext();
    const yaml = yamlWithPrompt("fix ${{ event.title }}");
    const result = saveConfig(ctx, {
      yaml,
      author: "me",
      note: "first",
      baseVersion: null,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("save failed");
    expect(result.version).toBe(1);
    expect(result.warnings).toEqual([]);

    const active = getActiveConfig(ctx.sql, result.projectId);
    expect(active?.version).toBe(1);
    expect(active?.config.repo).toBe("owner/repo");
    expect(active?.config.triggers[0]?.steps[0]?.prompt).toEqual([
      { kind: "text", value: "fix ${{ event.title }}" },
    ]);

    const projects = listProjects(ctx.sql);
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      id: result.projectId,
      repo: "owner/repo",
      activeVersion: 1,
    });
    expect(getProjectByRepo(ctx.sql, "owner/repo")?.id).toBe(result.projectId);
    expect(getProjectByRepo(ctx.sql, "other/repo")).toBeUndefined();

    const revisions = listRevisions(ctx.sql, result.projectId);
    expect(revisions.map((r) => r.version)).toEqual([1]);
    expect(revisions[0]).toMatchObject({
      author: "me",
      note: "first",
      baseVersion: null,
    });
    expect(revisions[0]!.yaml).toBe(yaml);
    expect(getRevision(ctx.sql, result.projectId, 1)?.version).toBe(1);
    expect(getRevision(ctx.sql, result.projectId, 99)).toBeUndefined();
  });

  it("increments the version on subsequent saves keyed by repo", () => {
    const ctx = makeTestContext();
    const first = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: null,
    });
    if (!first.ok) throw new Error("first save failed");

    // No projectId: the project is found by the YAML repo.
    const second = saveConfig(ctx, {
      yaml: yamlWithPrompt("v2"),
      author: "me",
      baseVersion: 1,
    });
    expect(second).toMatchObject({ ok: true, projectId: first.projectId, version: 2 });
    expect(getActiveConfig(ctx.sql, first.projectId)?.version).toBe(2);
    expect(listProjects(ctx.sql)).toHaveLength(1);
  });

  it("rejects a save for a new project with a non-null baseVersion", () => {
    const ctx = makeTestContext();
    const result = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: 3,
    });
    expect(result).toEqual({ ok: false, conflict: { currentVersion: null } });
    expect(listProjects(ctx.sql)).toHaveLength(0);
  });

  it("conflicts when baseVersion is stale", () => {
    const ctx = makeTestContext();
    const first = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: null,
    });
    if (!first.ok) throw new Error("first save failed");
    const second = saveConfig(ctx, {
      yaml: yamlWithPrompt("v2"),
      author: "me",
      baseVersion: 1,
    });
    if (!second.ok) throw new Error("second save failed");

    // Editor still based on version 1 while version 2 is active.
    const stale = saveConfig(ctx, {
      yaml: yamlWithPrompt("v3"),
      author: "me",
      baseVersion: 1,
    });
    expect(stale).toEqual({ ok: false, conflict: { currentVersion: 2 } });
    expect(getActiveConfig(ctx.sql, first.projectId)?.version).toBe(2);
    expect(listRevisions(ctx.sql, first.projectId)).toHaveLength(2);
  });

  it("rejects invalid YAML without writing a revision", () => {
    const ctx = makeTestContext();
    const result = saveConfig(ctx, {
      yaml: "repo: [unclosed",
      author: "me",
      baseVersion: null,
    });
    expect(result.ok).toBe(false);
    if (result.ok || "conflict" in result) throw new Error("expected compile errors");
    expect(result.errors[0]!.path).toEqual([]);
    expect(listProjects(ctx.sql)).toHaveLength(0);
  });

  it("rejects changing an existing project's repo", () => {
    const ctx = makeTestContext();
    const first = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: null,
    });
    if (!first.ok) throw new Error("first save failed");

    const result = saveConfig(ctx, {
      yaml: yamlWithPrompt("v2", "other/repo"),
      author: "me",
      baseVersion: 1,
      projectId: first.projectId,
    });
    expect(result.ok).toBe(false);
    if (result.ok || "conflict" in result) throw new Error("expected repo error");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.path).toEqual(["repo"]);
    expect(result.errors[0]!.message).toContain("cannot change");
    expect(getActiveConfig(ctx.sql, first.projectId)?.version).toBe(1);
  });

  it("returns undefined active config for unknown projects", () => {
    const ctx = makeTestContext();
    expect(getActiveConfig(ctx.sql, "no-such-project")).toBeUndefined();
    expect(listRevisions(ctx.sql, "no-such-project")).toEqual([]);
  });
});

describe("saveConfig preflight warnings (Fix 6 + Fix 9)", () => {
  it("warns when an environment daemon slug is not an enrolled active daemon", () => {
    const ctx = makeTestContext();
    const result = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: null,
      knownDaemonSlugs: ["other-box"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("save failed");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.path).toEqual(["environments", 0, "daemon"]);
    expect(result.warnings[0]!.message).toContain("linux-box");
    expect(result.warnings[0]!.message).toContain("not an enrolled active daemon");

    const known = saveConfig(ctx, {
      yaml: yamlWithPrompt("v2"),
      author: "me",
      baseVersion: 1,
      knownDaemonSlugs: ["linux-box"],
    });
    expect(known.ok).toBe(true);
    if (!known.ok) throw new Error("save failed");
    expect(known.warnings).toEqual([]);
  });

  it("warns specifically when CI log access (actions:read) is missing", () => {
    const ctx = makeTestContext();
    ctx.sql.run(
      "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at, permissions) VALUES (42, 'owner', 0, ?, ?)",
      ctx.now(),
      JSON.stringify({ contents: "read", pull_requests: "read" }),
    );
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 100, 'owner/repo', 1)",
    );
    const yaml = stringify({
      repo: "owner/repo",
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
      triggers: [
        {
          name: "ci-analysis",
          on: "github.pull_request_ci_failed",
          max_runtime: "1h",
          filters: { author_associations: ["CONTRIBUTOR"] },
          steps: [
            {
              id: "analyze",
              environment: "linux",
              max_runtime: "30m",
              idle_timeout: "10m",
              agent: { provider: "claude", mode: "plan" },
              prompt: [{ text: "analyze" }],
              github: { permissions: { actions: "read", pull_requests: "read" } },
            },
          ],
        },
      ],
    });

    const result = saveConfig(ctx, { yaml, author: "me", baseVersion: null });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("save failed");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.path).toEqual([
      "triggers",
      0,
      "steps",
      0,
      "github",
      "permissions",
      "actions",
    ]);
    expect(result.warnings[0]!.message).toContain("actions:read");
    expect(result.warnings[0]!.message).toContain("actions:none");
  });

  it("warns when a step github permission is not granted by a covering installation", () => {
    const ctx = makeTestContext();
    ctx.sql.run(
      "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at, permissions) VALUES (42, 'owner', 0, ?, ?)",
      ctx.now(),
      JSON.stringify({ contents: "read" }),
    );
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 100, 'owner/repo', 1)",
    );
    const yaml = stringify({
      repo: "owner/repo",
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
      triggers: [
        {
          name: "fix",
          on: "github.issue_comment_created",
          max_runtime: "2h",
          filters: { pattern: "@forge", from_users: ["me"] },
          steps: [
            {
              id: "fix",
              environment: "linux",
              max_runtime: "1h",
              idle_timeout: "10m",
              agent: { provider: "claude", mode: "bypassPermissions" },
              prompt: [{ text: "fix" }],
              github: { permissions: { contents: "write", issues: "write" } },
            },
          ],
        },
      ],
    });
    const result = saveConfig(ctx, { yaml, author: "me", baseVersion: null });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("save failed");
    // contents:write exceeds granted read; issues:write not granted at all.
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.map((w) => w.message).join("\n")).toContain("contents:write");
    expect(result.warnings.map((w) => w.message).join("\n")).toContain("issues:write");
    expect(result.warnings[0]!.path).toEqual([
      "triggers",
      0,
      "steps",
      0,
      "github",
      "permissions",
      "contents",
    ]);

    // Grant everything (fresh installation covering the repo): no warning.
    const ctx2 = makeTestContext();
    ctx2.sql.run(
      "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at, permissions) VALUES (42, 'owner', 0, ?, ?)",
      ctx2.now(),
      JSON.stringify({ contents: "write", issues: "write" }),
    );
    ctx2.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (42, 100, 'owner/repo', 1)",
    );
    const granted = saveConfig(ctx2, { yaml, author: "me", baseVersion: null });
    expect(granted.ok).toBe(true);
    if (!granted.ok) throw new Error("save failed");
    expect(granted.warnings).toEqual([]);
  });
});

describe("activateRevision", () => {
  it("copies an old revision into a new active version", () => {
    const ctx = makeTestContext();
    const yamlV1 = yamlWithPrompt("version one prompt");
    const yamlV2 = yamlWithPrompt("version two prompt");
    const first = saveConfig(ctx, { yaml: yamlV1, author: "me", baseVersion: null });
    if (!first.ok) throw new Error("first save failed");
    const second = saveConfig(ctx, { yaml: yamlV2, author: "me", baseVersion: 1 });
    if (!second.ok) throw new Error("second save failed");
    expect(getActiveConfig(ctx.sql, first.projectId)?.version).toBe(2);

    const activated = activateRevision(ctx, first.projectId, 1, "me");
    expect(activated).toEqual({
      ok: true,
      projectId: first.projectId,
      version: 3,
      sourceVersion: 1,
    });

    const active = getActiveConfig(ctx.sql, first.projectId);
    expect(active?.version).toBe(3);
    expect(active?.config.triggers[0]?.steps[0]?.prompt).toEqual([
      { kind: "text", value: "version one prompt" },
    ]);
    const revision3 = getRevision(ctx.sql, first.projectId, 3);
    expect(revision3?.yaml).toBe(yamlV1);
    expect(revision3?.baseVersion).toBe(2);
    expect(listRevisions(ctx.sql, first.projectId).map((r) => r.version)).toEqual([1, 2, 3]);
  });

  it("rejects unknown revisions and projects", () => {
    const ctx = makeTestContext();
    const first = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: null,
    });
    if (!first.ok) throw new Error("save failed");
    const missing = activateRevision(ctx, first.projectId, 99, "me");
    expect(missing.ok).toBe(false);
    const noProject = activateRevision(ctx, "no-such-project", 1, "me");
    expect(noProject.ok).toBe(false);
  });
});

describe("audit_log", () => {
  it("records save and activate actions", () => {
    const ctx = makeTestContext();
    const first = saveConfig(ctx, {
      yaml: yamlWithPrompt("v1"),
      author: "me",
      baseVersion: null,
    });
    if (!first.ok) throw new Error("save failed");
    saveConfig(ctx, { yaml: yamlWithPrompt("v2"), author: "me", baseVersion: 1 });
    activateRevision(ctx, first.projectId, 1, "me");

    const rows = ctx.sql.all<{ actor: string; action: string; target: string }>(
      "SELECT actor, action, target FROM audit_log ORDER BY id ASC",
    );
    expect(rows.map((r) => r.action)).toEqual(["config.save", "config.save", "config.activate"]);
    expect(rows.every((r) => r.actor === "me")).toBe(true);
    expect(rows.every((r) => r.target === first.projectId)).toBe(true);
  });
});

describe("diffLines", () => {
  it("diffs a substitution", () => {
    expect(diffLines("one\ntwo\nthree", "one\n2\nthree")).toEqual([
      { op: " ", line: "one" },
      { op: "-", line: "two" },
      { op: "+", line: "2" },
      { op: " ", line: "three" },
    ]);
  });

  it("diffs pure additions and deletions", () => {
    expect(diffLines("a", "a\nb")).toEqual([
      { op: " ", line: "a" },
      { op: "+", line: "b" },
    ]);
    expect(diffLines("a\nb", "a")).toEqual([
      { op: " ", line: "a" },
      { op: "-", line: "b" },
    ]);
  });

  it("handles identical texts and trailing newlines", () => {
    expect(diffLines("a\nb\n", "a\nb\n")).toEqual([
      { op: " ", line: "a" },
      { op: " ", line: "b" },
    ]);
    expect(diffLines("", "")).toEqual([]);
    expect(diffLines("", "x")).toEqual([{ op: "+", line: "x" }]);
  });
});
