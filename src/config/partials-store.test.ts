import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import { saveConfig } from "./store";
import {
  MAX_PROMPT_PARTIAL_CONTENT_BYTES,
  MAX_PROMPT_PARTIAL_COUNT,
  promptPartialByteLength,
} from "./partials";
import {
  deletePromptPartial,
  findPromptPartialUsages,
  getPartialContentMap,
  getPromptPartial,
  getPromptPartialRevision,
  listDeletedPromptPartials,
  listPromptPartialPaths,
  listPromptPartials,
  listPromptPartialRevisions,
  putPromptPartial,
  restorePromptPartial,
} from "./partials-store";

const ACTOR = "token:frk_test123";

function configYamlWithInclude(path: string, repo = "owner/repo"): string {
  return [
    `repo: ${repo}`,
    "environments:",
    "  - name: linux",
    "    kind: daemon",
    "    daemon: linux-box",
    "    cwd: /src/repo",
    "triggers:",
    "  - name: fix",
    "    on: github.issue_comment_created",
    "    max_runtime: 1h",
    '    filters: { pattern: "@forge", from_users: [me] }',
    "    steps:",
    "      - id: fix",
    "        environment: linux",
    "        max_runtime: 30m",
    "        idle_timeout: 5m",
    "        agent: { provider: claude, mode: bypassPermissions }",
    "        prompt:",
    '          - text: "start ${{ event.title }}"',
    `          - include: "${path}"`,
    "",
  ].join("\n");
}

describe("prompt partial store", () => {
  it("create/update with optimistic baseVersion, revisions and audit rows", async () => {
    const ctx = makeTestContext();

    const created = await putPromptPartial(ctx, {
      path: "partials/review.md",
      content: "Review ${{ event.title }}",
      baseVersion: null,
      actor: ACTOR,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("create failed");
    expect(created.version).toBe(1);
    expect(created.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const got = getPromptPartial(ctx.sql, "partials/review.md");
    expect(got).toMatchObject({
      path: "partials/review.md",
      content: "Review ${{ event.title }}",
      version: 1,
      updatedBy: ACTOR,
      bytes: promptPartialByteLength("Review ${{ event.title }}"),
    });
    expect(got?.contentHash).toBe(created.contentHash);
    expect(listPromptPartialPaths(ctx.sql)).toEqual(["partials/review.md"]);
    expect(listPromptPartials(ctx.sql)).toEqual([
      expect.objectContaining({ path: "partials/review.md", version: 1, updatedBy: ACTOR }),
    ]);
    expect(getPartialContentMap(ctx.sql).get("partials/review.md")).toBe(
      "Review ${{ event.title }}",
    );

    // Stale baseVersion -> conflict with the current version.
    const stale = await putPromptPartial(ctx, {
      path: "partials/review.md",
      content: "v2",
      baseVersion: 99,
      actor: ACTOR,
    });
    expect(stale).toEqual({ ok: false, kind: "conflict", currentVersion: 1 });

    // Create with a non-null baseVersion -> conflict (currentVersion null).
    const badCreate = await putPromptPartial(ctx, {
      path: "partials/other.md",
      content: "x",
      baseVersion: 1,
      actor: ACTOR,
    });
    expect(badCreate).toEqual({ ok: false, kind: "conflict", currentVersion: null });

    const updated = await putPromptPartial(ctx, {
      path: "partials\\review.md",
      content: "Review v2 ${{ event.number }}",
      baseVersion: 1,
      actor: ACTOR,
      note: "second version",
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error("update failed");
    expect(updated.version).toBe(2);
    expect(updated.path).toBe("partials/review.md");

    const revisions = listPromptPartialRevisions(ctx.sql, "partials/review.md");
    expect(revisions.map((r) => [r.version, r.deleted])).toEqual([
      [1, false],
      [2, false],
    ]);
    expect(revisions[1]?.content).toBe("Review v2 ${{ event.number }}");

    const audits = ctx.sql.all<{
      actor: string;
      action: string;
      target: string | null;
      detail: string | null;
    }>(
      "SELECT actor, action, target, detail FROM audit_log WHERE action LIKE 'partial.%' ORDER BY id ASC",
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      actor: ACTOR,
      action: "partial.put",
      target: "partials/review.md",
    });
    // Content is never audited/logged.
    expect(JSON.stringify(audits)).not.toContain("Review v2");
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain("Review");
  });

  it("rejects unsafe paths, routing/inputs templates, and oversized content", async () => {
    const ctx = makeTestContext();

    const badPath = await putPromptPartial(ctx, {
      path: "../secret.md",
      content: "x",
      baseVersion: null,
      actor: ACTOR,
    });
    expect(badPath.ok).toBe(false);
    if (badPath.ok || badPath.kind !== "validation") throw new Error("expected validation");
    expect(badPath.errors[0]?.path).toEqual(["path"]);
    expect(badPath.errors[0]?.message).toContain("invalid prompt partial");

    for (const content of [
      "on ${{ routing.environment }}",
      "v=${{ inputs.device }}",
      "${{ event.bogus }}",
    ]) {
      const res = await putPromptPartial(ctx, {
        path: "partials/x.md",
        content,
        baseVersion: null,
        actor: ACTOR,
      });
      expect(res.ok, content).toBe(false);
      if (!res.ok && res.kind === "validation") {
        expect(res.errors[0]?.path).toEqual(["content"]);
      }
    }

    const oversized = await putPromptPartial(ctx, {
      path: "partials/big.md",
      content: "x".repeat(MAX_PROMPT_PARTIAL_CONTENT_BYTES + 1),
      baseVersion: null,
      actor: ACTOR,
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok && oversized.kind === "validation") {
      expect(oversized.errors.some((e) => /byte limit/.test(e.message))).toBe(true);
    }
    expect(listPromptPartials(ctx.sql)).toEqual([]);
  });

  it("enforces the 100-partial count limit", async () => {
    const ctx = makeTestContext();
    for (let i = 0; i < MAX_PROMPT_PARTIAL_COUNT; i += 1) {
      const res = await putPromptPartial(ctx, {
        path: `partials/p${i}.md`,
        content: "x",
        baseVersion: null,
        actor: ACTOR,
      });
      expect(res.ok, `partial ${i}`).toBe(true);
    }
    const over = await putPromptPartial(ctx, {
      path: "partials/one-too-many.md",
      content: "x",
      baseVersion: null,
      actor: ACTOR,
    });
    expect(over.ok).toBe(false);
    if (!over.ok && over.kind === "validation") {
      expect(over.errors[0]?.message).toContain("maximum of 100");
    }
    // Updating an existing partial is still allowed at the cap.
    const update = await putPromptPartial(ctx, {
      path: "partials/p0.md",
      content: "y",
      baseVersion: 1,
      actor: ACTOR,
    });
    expect(update.ok).toBe(true);
  });

  it("enforces the combined-content byte limit across the library", async () => {
    const ctx = makeTestContext();
    // Seed five 1MB partials directly (bypassing put) to sit at the total cap.
    const big = "x".repeat(MAX_PROMPT_PARTIAL_CONTENT_BYTES);
    for (let i = 0; i < 5; i += 1) {
      ctx.sql.run(
        "INSERT INTO prompt_partials (path, content, content_hash, version, updated_at, updated_by) VALUES (?, ?, 'h', 1, 1, 'seed')",
        `partials/big${i}.md`,
        big,
      );
    }
    const over = await putPromptPartial(ctx, {
      path: "partials/overflow.md",
      content: "one byte over",
      baseVersion: null,
      actor: ACTOR,
    });
    expect(over.ok).toBe(false);
    if (!over.ok && over.kind === "validation") {
      expect(over.errors[0]?.message).toContain("5000000-byte limit");
    }
    // Replacing an existing partial with same-size content stays within the cap.
    const replaced = await putPromptPartial(ctx, {
      path: "partials/big0.md",
      content: big,
      baseVersion: 1,
      actor: ACTOR,
    });
    expect(replaced.ok).toBe(true);
  });

  it("delete writes a deleted revision, audits, and recreate continues the version sequence", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/temp.md",
      content: "temp",
      baseVersion: null,
      actor: ACTOR,
    });

    const conflict = deletePromptPartial(ctx, {
      path: "partials/temp.md",
      actor: ACTOR,
      baseVersion: 42,
    });
    expect(conflict).toEqual({ ok: false, kind: "conflict", currentVersion: 1 });
    expect(getPromptPartial(ctx.sql, "partials/temp.md")).toBeDefined();

    const deleted = deletePromptPartial(ctx, {
      path: "partials/temp.md",
      actor: ACTOR,
      baseVersion: 1,
    });
    expect(deleted).toEqual({ ok: true, path: "partials/temp.md", version: 2 });
    expect(getPromptPartial(ctx.sql, "partials/temp.md")).toBeUndefined();
    expect(deletePromptPartial(ctx, { path: "partials/temp.md", actor: ACTOR })).toEqual({
      ok: false,
      kind: "not_found",
    });

    const revisions = listPromptPartialRevisions(ctx.sql, "partials/temp.md");
    expect(revisions.map((r) => [r.version, r.deleted, r.content])).toEqual([
      [1, false, "temp"],
      [2, true, "temp"],
    ]);

    const auditRows = ctx.sql.all<{ action: string; detail: string | null }>(
      "SELECT action, detail FROM audit_log WHERE action = 'partial.delete'",
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.detail ?? "").not.toContain("temp");

    const recreated = await putPromptPartial(ctx, {
      path: "partials/temp.md",
      content: "temp again",
      baseVersion: null,
      actor: ACTOR,
    });
    expect(recreated.ok).toBe(true);
    if (!recreated.ok) throw new Error("recreate failed");
    expect(recreated.version).toBe(3);
  });

  it("delete is refused while an active config includes the partial", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/shared.md",
      content: "shared instructions",
      baseVersion: null,
      actor: ACTOR,
    });
    const saved = saveConfig(
      { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
      { yaml: configYamlWithInclude("partials/shared.md"), author: ACTOR, baseVersion: null },
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("config save failed");

    expect(findPromptPartialUsages(ctx.sql, "partials/shared.md")).toEqual([
      { projectId: saved.projectId, repo: "owner/repo", trigger: "fix", step: "fix" },
    ]);

    const refused = deletePromptPartial(ctx, {
      path: "partials/shared.md",
      actor: ACTOR,
      baseVersion: 1,
    });
    expect(refused.ok).toBe(false);
    if (refused.ok || refused.kind !== "in_use") throw new Error("expected in_use refusal");
    expect(refused.usages).toEqual([
      { projectId: saved.projectId, repo: "owner/repo", trigger: "fix", step: "fix" },
    ]);
    expect(getPromptPartial(ctx.sql, "partials/shared.md")).toBeDefined();

    // Non-active revisions do not block: save a text-only config over it.
    const textOnly = configYamlWithInclude("partials/shared.md").replace(
      '          - include: "partials/shared.md"\n',
      '          - text: "plain"\n',
    );
    const saved2 = saveConfig(
      { sql: ctx.sql, now: ctx.now, uuid: ctx.uuid },
      { yaml: textOnly, author: ACTOR, baseVersion: 1 },
    );
    expect(saved2.ok).toBe(true);
    expect(findPromptPartialUsages(ctx.sql, "partials/shared.md")).toEqual([]);
    expect(
      deletePromptPartial(ctx, { path: "partials/shared.md", actor: ACTOR, baseVersion: 1 }).ok,
    ).toBe(true);
  });

  it("getPromptPartialRevision returns content/hash/creator/deleted; unknown -> undefined", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/rev.md",
      content: "first ${{ event.title }}",
      baseVersion: null,
      actor: ACTOR,
    });
    await putPromptPartial(ctx, {
      path: "partials/rev.md",
      content: "second",
      baseVersion: 1,
      actor: "other-actor",
    });
    deletePromptPartial(ctx, { path: "partials/rev.md", actor: ACTOR, baseVersion: 2 });

    const v1 = getPromptPartialRevision(ctx.sql, "partials/rev.md", 1);
    expect(v1).toMatchObject({
      path: "partials/rev.md",
      version: 1,
      content: "first ${{ event.title }}",
      createdAt: ctx.now(),
      createdBy: ACTOR,
      deleted: false,
    });
    expect(v1?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(getPromptPartialRevision(ctx.sql, "partials/rev.md", 2)).toMatchObject({
      content: "second",
      createdBy: "other-actor",
    });
    expect(getPromptPartialRevision(ctx.sql, "partials/rev.md", 3)).toMatchObject({
      deleted: true,
      content: "second",
    });
    expect(getPromptPartialRevision(ctx.sql, "partials/rev.md", 99)).toBeUndefined();
    expect(getPromptPartialRevision(ctx.sql, "partials/nope.md", 1)).toBeUndefined();
    expect(() => getPromptPartialRevision(ctx.sql, "../bad.md", 1)).toThrow(
      /invalid prompt partial/,
    );
  });

  it("restore creates a new version with the old content, audits prompt_partial.restore, and is live next dispatch", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/restore-me.md",
      content: "alpha line",
      baseVersion: null,
      actor: ACTOR,
    });
    await putPromptPartial(ctx, {
      path: "partials/restore-me.md",
      content: "beta line",
      baseVersion: 1,
      actor: ACTOR,
    });

    const restored = await restorePromptPartial(ctx, {
      path: "partials/restore-me.md",
      version: 1,
      baseVersion: 2,
      actor: "restorer",
      note: "undo beta",
    });
    expect(restored).toMatchObject({
      ok: true,
      path: "partials/restore-me.md",
      version: 3,
      fromVersion: 1,
    });
    if (!restored.ok) throw new Error("restore failed");

    // The restored content is what dispatch reads next (live map + getter).
    expect(getPromptPartial(ctx.sql, "partials/restore-me.md")).toMatchObject({
      content: "alpha line",
      version: 3,
      updatedBy: "restorer",
    });
    expect(getPromptPartial(ctx.sql, "partials/restore-me.md")?.contentHash).toBe(
      restored.contentHash,
    );
    expect(getPartialContentMap(ctx.sql).get("partials/restore-me.md")).toBe("alpha line");
    expect(
      listPromptPartialRevisions(ctx.sql, "partials/restore-me.md").map((r) => [
        r.version,
        r.content,
      ]),
    ).toEqual([
      [1, "alpha line"],
      [2, "beta line"],
      [3, "alpha line"],
    ]);

    const auditRows = ctx.sql.all<{
      actor: string;
      action: string;
      target: string | null;
      detail: string | null;
    }>(
      "SELECT actor, action, target, detail FROM audit_log WHERE action = 'prompt_partial.restore'",
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      actor: "restorer",
      action: "prompt_partial.restore",
      target: "partials/restore-me.md",
    });
    const detail = JSON.parse(auditRows[0]?.detail ?? "{}") as Record<string, unknown>;
    expect(detail).toMatchObject({ path: "partials/restore-me.md", fromVersion: 1, version: 3 });
    // Content never appears in the audit detail or logs.
    expect(auditRows[0]?.detail ?? "").not.toContain("alpha line");
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain("alpha");
  });

  it("restore: stale baseVersion conflicts, unknown version is not_found, deletion row is validation", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/conf.md",
      content: "v1 content",
      baseVersion: null,
      actor: ACTOR,
    });
    await putPromptPartial(ctx, {
      path: "partials/conf.md",
      content: "v2 content",
      baseVersion: 1,
      actor: ACTOR,
    });

    expect(
      await restorePromptPartial(ctx, {
        path: "partials/conf.md",
        version: 1,
        baseVersion: 1,
        actor: ACTOR,
      }),
    ).toEqual({ ok: false, kind: "conflict", currentVersion: 2 });
    expect(
      await restorePromptPartial(ctx, {
        path: "partials/conf.md",
        version: 99,
        baseVersion: 2,
        actor: ACTOR,
      }),
    ).toEqual({ ok: false, kind: "not_found" });
    expect(
      await restorePromptPartial(ctx, {
        path: "partials/missing.md",
        version: 1,
        baseVersion: null,
        actor: ACTOR,
      }),
    ).toEqual({ ok: false, kind: "not_found" });

    deletePromptPartial(ctx, { path: "partials/conf.md", actor: ACTOR, baseVersion: 2 });
    const deletionRestore = await restorePromptPartial(ctx, {
      path: "partials/conf.md",
      version: 3,
      baseVersion: null,
      actor: ACTOR,
    });
    expect(deletionRestore.ok).toBe(false);
    if (!deletionRestore.ok && deletionRestore.kind === "validation") {
      expect(deletionRestore.errors).toEqual([
        { path: ["version"], message: "revision 3 is a deletion and cannot be restored" },
      ]);
    } else {
      throw new Error("expected validation for deletion restore");
    }
    expect(getPromptPartial(ctx.sql, "partials/conf.md")).toBeUndefined();
  });

  it("restore of a currently deleted partial needs baseVersion null and continues the version sequence", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/gone.md",
      content: "back again",
      baseVersion: null,
      actor: ACTOR,
    });
    expect(listDeletedPromptPartials(ctx.sql)).toEqual([]);
    deletePromptPartial(ctx, { path: "partials/gone.md", actor: ACTOR, baseVersion: 1 });

    expect(listDeletedPromptPartials(ctx.sql)).toEqual([
      expect.objectContaining({
        path: "partials/gone.md",
        version: 2,
        updatedAt: ctx.now(),
        updatedBy: ACTOR,
        deleted: true,
      }),
    ]);

    // A non-null baseVersion against a deleted partial conflicts (create semantics).
    expect(
      await restorePromptPartial(ctx, {
        path: "partials/gone.md",
        version: 1,
        baseVersion: 2,
        actor: ACTOR,
      }),
    ).toEqual({ ok: false, kind: "conflict", currentVersion: null });

    const restored = await restorePromptPartial(ctx, {
      path: "partials/gone.md",
      version: 1,
      baseVersion: null,
      actor: ACTOR,
    });
    expect(restored).toMatchObject({ ok: true, version: 3, fromVersion: 1 });
    expect(getPromptPartial(ctx.sql, "partials/gone.md")?.content).toBe("back again");
    expect(listDeletedPromptPartials(ctx.sql)).toEqual([]);
  });

  it("restore re-validates the old content against current rules", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/stale-rules.md",
      content: "fine",
      baseVersion: null,
      actor: ACTOR,
    });
    // Seed a legacy revision whose content would fail today's validation.
    ctx.sql.run(
      "INSERT INTO prompt_partial_revisions (path, version, content, content_hash, created_at, created_by, deleted) " +
        "VALUES (?, ?, ?, 'legacy', ?, 'legacy', 0)",
      "partials/stale-rules.md",
      2,
      "on ${{ inputs.device }}",
      ctx.now(),
    );
    const res = await restorePromptPartial(ctx, {
      path: "partials/stale-rules.md",
      version: 2,
      baseVersion: 1,
      actor: ACTOR,
    });
    expect(res.ok).toBe(false);
    if (!res.ok && res.kind === "validation") {
      expect(res.errors[0]?.path).toEqual(["content"]);
    } else {
      throw new Error("expected validation");
    }
    expect(getPromptPartial(ctx.sql, "partials/stale-rules.md")?.version).toBe(1);
  });

  it("restore accepts a bare Sql with injected now (revision + audit timestamps)", async () => {
    const ctx = makeTestContext();
    await putPromptPartial(ctx, {
      path: "partials/sql-overload.md",
      content: "one",
      baseVersion: null,
      actor: ACTOR,
    });
    await putPromptPartial(ctx, {
      path: "partials/sql-overload.md",
      content: "two",
      baseVersion: 1,
      actor: ACTOR,
    });
    const restored = await restorePromptPartial(ctx.sql, {
      path: "partials/sql-overload.md",
      version: 1,
      baseVersion: 2,
      actor: ACTOR,
      now: 1_700_000_123_000,
    });
    expect(restored.ok).toBe(true);
    expect(getPromptPartialRevision(ctx.sql, "partials/sql-overload.md", 3)?.createdAt).toBe(
      1_700_000_123_000,
    );
    const auditRow = ctx.sql.one<{ at: number }>(
      "SELECT at FROM audit_log WHERE action = 'prompt_partial.restore' ORDER BY id DESC LIMIT 1",
    );
    expect(auditRow?.at).toBe(1_700_000_123_000);
  });
});
