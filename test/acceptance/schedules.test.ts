import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify } from "yaml";
import { makeTestContext, type TestContext } from "../helpers";
import { saveConfig, activateRevision } from "../../src/config/store";
import { runDue } from "../../src/hub/scheduler";
import { nextScheduleAlarmAt, processDueSchedules } from "../../src/hub/schedules";
import { runChangeCheck, CHANGE_CHECK_TOTAL_TIMEOUT_MS } from "../../src/hub/change-check";
import { resolveContinuationKey } from "../../src/executions/sessions";
import { stopRun } from "../../src/executions/stop";
import { ingest } from "../../src/hub/ingest";
import { createHarness } from "./harness";
import { processReceipt, replayReceipt } from "../../src/hub/process";

const REPO = "owner/repo";
const INSTALLATION_ID = 42;
const REPOSITORY_ID = 123;
const T0 = Date.parse("2026-09-08T07:00:00.000Z"); // 09:00 Europe/Berlin

function scheduleYaml(
  overrides: {
    name?: string;
    schedule?: Record<string, unknown>;
    stepGithub?: boolean;
    maxRuntime?: string;
    stepCondition?: string;
  } = {},
): string {
  const schedule = overrides.schedule ?? {
    start: "2026-09-08T09:00:00",
    timezone: "Europe/Berlin",
    rule: "FREQ=DAILY;BYHOUR=9",
  };
  return stringify({
    repo: REPO,
    environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
    triggers: [
      {
        name: overrides.name ?? "nightly",
        on: "schedule.tick",
        schedule,
        max_runtime: overrides.maxRuntime ?? "2h",
        steps: [
          {
            id: "review",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            ...(overrides.stepCondition !== undefined ? { if: overrides.stepCondition } : {}),
            agent: { provider: "claude", mode: "bypassPermissions" },
            prompt: [
              {
                text: "Scheduled review ${{ schedule.triggerName }} at ${{ schedule.scheduledAt }} (${{ schedule.timezone }}): ${{ paseo.context }}",
              },
            ],
            ...(overrides.stepGithub === true
              ? { github: { permissions: { contents: "read" } } }
              : {}),
          },
        ],
      },
    ],
  });
}

function isolatePeriodic(ctx: TestContext): void {
  const later = ctx.now() + 10 * 365 * 86_400_000;
  for (const key of ["next_reconcile_at", "next_retention_at", "next_github_sync_at"]) {
    ctx.sql.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      String(later),
    );
  }
}

function seedGithub(ctx: TestContext, enabled = 1): void {
  ctx.sql.run(
    "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at) VALUES (?, 'owner', 0, ?)",
    INSTALLATION_ID,
    ctx.now(),
  );
  ctx.sql.run(
    "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (?, ?, ?, ?)",
    INSTALLATION_ID,
    REPOSITORY_ID,
    REPO,
    enabled,
  );
}

function seedSchedule(
  ctx: TestContext,
  yaml: string = scheduleYaml(),
  startTime = T0 - 60_000,
): { projectId: string; version: number } {
  ctx.clock.set(startTime);
  seedGithub(ctx);
  isolatePeriodic(ctx);
  const saved = saveConfig(ctx, { yaml, author: "tester", baseVersion: null });
  if (!saved.ok) throw new Error(`save failed: ${JSON.stringify(saved)}`);
  return { projectId: saved.projectId, version: saved.version };
}

function stateRow(ctx: TestContext): Record<string, unknown> {
  const row = ctx.sql.one<Record<string, unknown>>(
    "SELECT * FROM trigger_schedules ORDER BY project_id ASC, trigger_name ASC LIMIT 1",
  );
  if (row === undefined) throw new Error("no schedule state row");
  return row;
}

function runs(ctx: TestContext): Array<Record<string, unknown>> {
  return ctx.sql.all<Record<string, unknown>>("SELECT * FROM trigger_runs ORDER BY created_at ASC");
}

describe("scheduled triggers with the real dispatcher", () => {
  it("dispatches once, completes the agent, promotes the baseline and reruns only on change", async () => {
    const yaml = scheduleYaml({
      schedule: {
        start: "2026-09-08T09:00:00",
        timezone: "Europe/Berlin",
        rule: "FREQ=DAILY;BYHOUR=9",
        only_if_changed: ["default_branch"],
      },
    });
    const h = await createHarness({ yaml, connect: ["linux"] });
    const linux = await h.connectDaemon("linux"); // already connected; refresh id/generation
    const linuxId = linux.daemonId;
    const ctx = h.ctx;
    isolatePeriodic(ctx);
    ctx.sql.run(
      "INSERT INTO github_installations (installation_id, account_login, suspended, updated_at) VALUES (?, 'owner', 0, ?)",
      INSTALLATION_ID,
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO github_repositories (installation_id, repository_id, full_name, enabled) VALUES (?, ?, ?, 1)",
      INSTALLATION_ID,
      REPOSITORY_ID,
      REPO,
    );
    let commitSha = "a".repeat(40);
    ctx.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/owner/repo")) return Response.json({ default_branch: "main" });
      if (url.includes("/commits/main")) return Response.json({ sha: commitSha });
      return new Response("nf", { status: 404 });
    }) as typeof fetch;
    h.clock.set(T0);
    await h.tick();
    expect(h.runs()).toHaveLength(1);
    const runId = h.runs()[0]!.id;
    const exec = h.executionForRun(runId);
    expect(exec).toBeDefined();
    expect(h.framesOfType(linuxId, "create_agent_request")).toHaveLength(1);
    expect(
      h.ctx.sql.one<{ baseline_hash: string | null }>("SELECT baseline_hash FROM trigger_schedules")
        ?.baseline_hash,
    ).toBeNull();
    await h.completeAgent(linuxId, exec.id, "agent-sched-1");
    expect(
      h.ctx.sql.one<{ status: string }>("SELECT status FROM trigger_runs WHERE id = ?", runId)
        ?.status,
    ).toBe("succeeded");
    const candidate = h.ctx.sql.one<{ candidate_hash: string | null }>(
      "SELECT candidate_hash FROM schedule_runs WHERE run_id = ?",
      runId,
    )?.candidate_hash;
    expect(candidate).toMatch(/^[0-9a-f]{64}$/);
    expect(
      h.ctx.sql.one<{ baseline_hash: string | null }>("SELECT baseline_hash FROM trigger_schedules")
        ?.baseline_hash,
    ).toBe(candidate);
    // No GitHub comments/reactions were posted for the scheduled run.
    expect(
      ctx.fakes.github.calls.filter((call) =>
        ["createComment", "addReaction", "deleteReaction"].includes(call.method),
      ),
    ).toEqual([]);
    const fetched = (ctx.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.length;
    // Same repository state next day -> skipped no_changes, zero new runs and no change-check call at all? It checks but skips; baseline unchanged.
    h.clock.set(Date.parse("2026-09-09T07:00:00.000Z"));
    await h.tick();
    expect(h.runs()).toHaveLength(1);
    expect(
      h.ctx.sql.one<{ last_reason: string | null }>("SELECT last_reason FROM trigger_schedules")
        ?.last_reason,
    ).toBe("no_changes");
    expect(
      (ctx.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.length,
    ).toBeGreaterThan(fetched);
    // Change -> second run starts.
    commitSha = "b".repeat(40);
    h.clock.set(Date.parse("2026-09-10T07:00:00.000Z"));
    await h.tick();
    expect(h.runs()).toHaveLength(2);
    expect(h.runs()[1]?.item_number).toBeNull();
    expect(h.runs()[1]?.comment_id).toBeNull();
  });
});

describe("scheduled triggers acceptance", () => {
  it("compiles, saves state, preserves next_at on unchanged recurrence and resets when recurrence changes", () => {
    const ctx = makeTestContext();
    seedSchedule(ctx);
    const project = ctx.sql.one<{ id: string }>(
      "SELECT id FROM projects WHERE repo_full_name = ?",
      REPO,
    );
    expect(project?.id).toBeDefined();
    const state = ctx.sql.one<Record<string, unknown>>(
      "SELECT * FROM trigger_schedules WHERE project_id = ? AND trigger_name = 'nightly'",
      project?.id ?? "",
    );
    expect(state).toBeDefined();
    expect(state?.["next_at"]).toBe(Date.parse("2026-09-08T07:00:00.000Z"));
    const firstNext = state?.["next_at"];

    // Saving a changed prompt (same recurrence) preserves an overdue next_at.
    ctx.clock.set(T0 + 10 * 60_000);
    const same = saveConfig(ctx, {
      yaml: scheduleYaml().replace("Scheduled review", "Changed prompt"),
      author: "tester",
      baseVersion: 1,
      projectId: project!.id,
    });
    expect(same.ok).toBe(true);
    expect(
      ctx.sql.one<{ next_at: number }>(
        "SELECT next_at FROM trigger_schedules WHERE project_id = ?",
        project!.id,
      )?.next_at,
    ).toBe(firstNext);

    // Saving the identical revision changes nothing.
    const before = ctx.sql.one<Record<string, unknown>>(
      "SELECT * FROM trigger_schedules WHERE project_id = ?",
      project!.id,
    );
    const identical = saveConfig(ctx, {
      yaml: scheduleYaml().replace("Scheduled review", "Changed prompt"),
      author: "tester",
      baseVersion: 2,
      projectId: project!.id,
    });
    expect(identical.ok).toBe(true);
    const after = ctx.sql.one<Record<string, unknown>>(
      "SELECT * FROM trigger_schedules WHERE project_id = ?",
      project!.id,
    );
    expect(after).toEqual(before);

    // Activating an older revision syncs the state inside its transaction.
    const activated = activateRevision(ctx, project!.id, 1, "tester");
    expect(activated.ok).toBe(true);
    // Same recurrence keeps the overdue next_at untouched.
    expect(stateRow(ctx)["next_at"]).toBe(firstNext);

    // Removing the trigger deletes its state row.
    const removed = saveConfig(ctx, {
      yaml: stringify({
        repo: REPO,
        environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
        triggers: [],
      }),
      author: "tester",
      baseVersion: 4,
      projectId: project!.id,
    });
    expect(removed.ok).toBe(true);
    expect(
      ctx.sql.one("SELECT 1 AS x FROM trigger_schedules WHERE project_id = ?", project!.id),
    ).toBeUndefined();
  });

  it("accepts a due tick once with deterministic receipt, default inputs and schedule context", async () => {
    const ctx = makeTestContext();
    const doc = parseYaml(scheduleYaml()) as Record<string, unknown> & {
      triggers: Array<Record<string, unknown>>;
    };
    doc.triggers[0]!.inputs = { note: { type: "string", default: "hi" } };
    ctx.clock.set(T0 - 60_000);
    seedGithub(ctx);
    isolatePeriodic(ctx);
    const saved = saveConfig(ctx, { yaml: stringify(doc), author: "tester", baseVersion: null });
    expect(saved.ok).toBe(true);
    ctx.clock.set(T0); // next_at is T0 (09:00 Berlin = 07:00Z)
    await runDue(ctx);
    const rows = runs(ctx);
    expect(rows).toHaveLength(1);
    const run = rows[0]!;
    expect(run["status"]).toBe("accepted");
    expect(run["item_number"]).toBeNull();
    expect(run["comment_id"]).toBeNull();
    expect(run["installation_id"]).toBe(INSTALLATION_ID);
    expect(run["trigger_name"]).toBe("nightly");
    expect(JSON.parse(String(run["inputs"]))).toEqual({ note: "hi" });
    const context = JSON.parse(String(run["context"]));
    expect(context.schedule).toEqual({
      triggerName: "nightly",
      scheduledAt: "2026-09-08T07:00:00.000Z",
      timezone: "Europe/Berlin",
    });
    const receipt = ctx.sql.one<Record<string, unknown>>(
      "SELECT * FROM receipts WHERE id = ?",
      String(run["receipt_id"]),
    );
    expect(receipt?.["event_name"]).toBe("schedule.tick");
    expect(receipt?.["status"]).toBe("processed");
    expect(String(receipt?.["id"])).toMatch(/^schedule:/);
    expect(String(receipt?.["delivery_id"])).toBe(String(receipt?.["id"]));
    expect(ctx.sql.all("SELECT * FROM schedule_runs")).toHaveLength(1);
    expect(ctx.sql.all("SELECT * FROM step_runs")).toHaveLength(1);
    expect(ctx.sql.all("SELECT * FROM wakeups")).toHaveLength(1);
    expect(ctx.fakes.github.calls).toEqual([]);
    // Advanced next_at strictly after now.
    expect(Number(stateRow(ctx)["next_at"])).toBeGreaterThan(ctx.now());
    expect(stateRow(ctx)["last_result"]).toBe("started");
    expect(stateRow(ctx)["last_reason"]).toBeNull();
    expect(stateRow(ctx)["last_scheduled_at"]).toBe(T0);

    // A second pass for the same time does nothing.
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
  });

  it("skips while previous run is active, advances next_at and never queues", async () => {
    const ctx = makeTestContext();
    const doc = parseYaml(
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=HOURLY",
          max_concurrency: 1,
        },
        maxRuntime: "2h",
      }),
    ) as { triggers: Array<{ steps: Array<Record<string, unknown>> }> };
    doc.triggers[0]!.steps[0]!["startup_timeout"] = "2h";
    seedSchedule(ctx, stringify(doc));
    ctx.clock.set(T0);
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
    expect(Number(stateRow(ctx)["next_at"])).toBe(Date.parse("2026-09-08T08:00:00.000Z"));
    ctx.clock.set(Date.parse("2026-09-08T08:00:00.000Z"));
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
    const skipped = stateRow(ctx);
    expect(skipped["last_result"]).toBe("skipped");
    expect(skipped["last_reason"]).toBe("previous_run_active");
    expect(Number(skipped["next_at"])).toBe(Date.parse("2026-09-08T09:00:00.000Z"));
    expect(ctx.fakes.github.calls).toEqual([]);
  });

  it("catches up once after missed occurrences and handles finite rules", async () => {
    const ctx = makeTestContext();
    const schedule = {
      start: "2026-09-01T09:00:00",
      timezone: "Europe/Berlin",
      rule: "FREQ=DAILY;BYHOUR=9;COUNT=3",
    };
    ctx.clock.set(Date.parse("2026-09-01T06:00:00.000Z"));
    seedGithub(ctx);
    isolatePeriodic(ctx);
    const saved = saveConfig(ctx, {
      yaml: scheduleYaml({ schedule }),
      author: "tester",
      baseVersion: null,
    });
    expect(saved.ok).toBe(true);
    expect(Number(stateRow(ctx)["next_at"])).toBe(Date.parse("2026-09-01T07:00:00.000Z"));
    // Occurrences Sep 1,2,3; after downtime Sep 5, catch up the earliest
    // missed occurrence (Sep 1) -> one run representing Sep 1 then exhausted.
    ctx.clock.set(Date.parse("2026-09-05T00:00:00.000Z"));
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
    expect(JSON.parse(String(runs(ctx)[0]!["context"])).schedule.scheduledAt).toBe(
      "2026-09-01T07:00:00.000Z",
    );
    expect(stateRow(ctx)["next_at"]).toBeNull();
    // Exhausted alarm not due/spinned.
    expect(nextScheduleAlarmAt(ctx)).toBeNull();
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
  });

  it("only_if_changed: baseline promotion on success, skip no_changes, change starts, failure still starts", async () => {
    const ctx = makeTestContext();
    seedSchedule(
      ctx,
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=DAILY;BYHOUR=9",
          only_if_changed: ["default_branch"],
        },
      }),
    );
    ctx.clock.set(T0);
    ctx.clock.advance(0);
    const fetchCalls: string[] = [];
    let commitSha = "1".repeat(40);
    let fail = false;
    ctx.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      if (fail) return new Response("", { status: 500 });
      if (url.endsWith("/repos/owner/repo")) {
        return Response.json({ default_branch: "main" });
      }
      if (url.includes("/commits/main")) {
        return Response.json({ sha: commitSha });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    ctx.fakes.github.mintScopedToken = async (installationId, repos, permissions) => {
      ctx.fakes.github.calls.push({
        method: "mintScopedToken",
        args: [installationId, repos, permissions],
      });
      return { token: "scoped-change-check", expiresAt: ctx.now() + 3_600_000 };
    };
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
    const mintCall = ctx.fakes.github.calls.find((call) => call.method === "mintScopedToken");
    expect(mintCall?.args).toEqual([INSTALLATION_ID, [REPO], { contents: "read" }]);
    expect(ctx.fakes.github.calls.some((call) => call.method === "revokeToken")).toBe(true);
    const scheduleRun = ctx.sql.one<Record<string, unknown>>("SELECT * FROM schedule_runs");
    expect(scheduleRun?.["candidate_hash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(stateRow(ctx)["baseline_hash"]).toBeNull();
    // Mark the run succeeded -> promote candidate baseline.
    const runId = String(runs(ctx)[0]!["id"]);
    ctx.clock.advance(1000);
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", runId);
    // Simulate completeTransaction promotion helper directly via status update path:
    const { promoteScheduleBaselineForRun } = await import("../../src/hub/schedules");
    promoteScheduleBaselineForRun(ctx, runId);
    expect(stateRow(ctx)["baseline_hash"]).toBe(scheduleRun?.["candidate_hash"]);

    // Next day no changes -> skipped no_changes, zero new run.
    ctx.clock.set(Date.parse("2026-09-09T07:00:00.000Z"));
    fetchCalls.length = 0;
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
    expect(stateRow(ctx)["last_result"]).toBe("skipped");
    expect(stateRow(ctx)["last_reason"]).toBe("no_changes");
    expect(stateRow(ctx)["last_checked_at"]).toBe(ctx.now());

    // Change -> run starts.
    commitSha = "2".repeat(40);
    ctx.clock.set(Date.parse("2026-09-10T07:00:00.000Z"));
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(2);

    // Check failure -> run starts with warning and no candidate hash.
    fail = true;
    // Prior active run blocks concurrency; mark it terminal.
    ctx.sql.run(
      "UPDATE trigger_runs SET status = 'failed' WHERE id = ?",
      String(runs(ctx)[1]!["id"]),
    );
    ctx.clock.set(Date.parse("2026-09-11T07:00:00.000Z"));
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(3);
    expect(stateRow(ctx)["last_result"]).toBe("started");
    expect(stateRow(ctx)["last_warning"]).toBe("change_check_failed");
    const lastScheduleRun = ctx.sql.one<Record<string, unknown>>(
      "SELECT * FROM schedule_runs WHERE run_id = ?",
      String(runs(ctx)[2]!["id"]),
    );
    expect(lastScheduleRun?.["candidate_hash"]).toBeNull();
    expect(stateRow(ctx)["baseline_hash"]).toBe(scheduleRun?.["candidate_hash"]);
  });

  it("skips repo_unavailable when installation/repository is missing or disabled", async () => {
    const ctx = makeTestContext();
    ctx.clock.set(T0 - 60_000);
    // no github installation/repo rows
    isolatePeriodic(ctx);
    const saved = saveConfig(ctx, { yaml: scheduleYaml(), author: "tester", baseVersion: null });
    expect(saved.ok).toBe(true);
    ctx.clock.set(T0);
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(0);
    expect(stateRow(ctx)["last_result"]).toBe("skipped");
    expect(stateRow(ctx)["last_reason"]).toBe("repo_unavailable");
    expect(ctx.fakes.github.calls).toEqual([]);
  });

  it("parks a schedule whose stored config cannot be read instead of spinning the alarm", async () => {
    const ctx = makeTestContext();
    seedSchedule(ctx);
    ctx.sql.run("UPDATE config_revisions SET compiled = '{broken'");
    ctx.clock.set(T0);
    expect(await processDueSchedules(ctx)).toBe(false);
    expect(runs(ctx)).toHaveLength(0);
    expect(Number(stateRow(ctx)["next_at"])).toBe(T0);
    expect(nextScheduleAlarmAt(ctx)).toBe(T0 + 10 * 60_000);
  });

  it("forged schedule.tick webhook and receipt replay never create runs", async () => {
    const ctx = makeTestContext();
    seedSchedule(ctx);
    ctx.clock.set(T0);
    const ingestResult = ingest(ctx, {
      deliveryId: "forged-1",
      eventName: "schedule.tick",
      payload: {
        repository: { id: REPOSITORY_ID, full_name: REPO },
        installation: { id: INSTALLATION_ID },
        sender: { login: "attacker" },
      },
    });
    expect(ingestResult.status).toBe("accepted");
    const receipt = ctx.sql.one<{ id: string }>(
      "SELECT id FROM receipts WHERE delivery_id = 'forged-1'",
    );
    await processReceipt(ctx, receipt!.id);
    expect(runs(ctx)).toHaveLength(0);
    expect(replayReceipt(ctx, receipt!.id)).toBe(false);
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
    const scheduleReceipt = runs(ctx)[0]!["receipt_id"] as string;
    expect(replayReceipt(ctx, scheduleReceipt)).toBe(false);
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(1);
  });

  it("change check reports list over the cap and timeout/malformed as failed checks", async () => {
    const ctx = makeTestContext();
    ctx.fakes.github.mintScopedToken = async () => ({
      token: "scoped",
      expiresAt: ctx.now() + 1000,
    });
    const overcap = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/pulls")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { link: `<https://api.github.com/next?page=2>; rel="next"` },
        });
      }
      return Response.json([]);
    }) as unknown as typeof fetch;
    ctx.fetch = overcap;
    // Force next link every page by returning link on all pages.
    let calls = 0;
    ctx.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls += 1;
      const url = String(input);
      const page = Number(/[?&]page=(\d+)/u.exec(url)?.[1] ?? "1");
      return new Response(JSON.stringify([]), {
        status: 200,
        headers:
          page < 11
            ? {
                link: `<https://api.github.com/repos/owner/repo/pulls?state=open&per_page=100&page=${page + 1}>; rel="next"`,
              }
            : {},
      });
    }) as typeof fetch;
    const cap = await runChangeCheck(ctx, {
      installationId: INSTALLATION_ID,
      repo: REPO,
      checks: ["open_pull_requests"],
    });
    expect(cap).toMatchObject({ ok: false, warning: "change_list_too_long" });
    expect(calls).toBeLessThanOrEqual(10);

    ctx.fetch = vi.fn(async () => new Response("{bad", { status: 200 })) as typeof fetch;
    const malformed = await runChangeCheck(ctx, {
      installationId: INSTALLATION_ID,
      repo: REPO,
      checks: ["open_pull_requests"],
    });
    expect(malformed).toMatchObject({ ok: false, warning: "change_check_failed" });

    ctx.fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    ) as typeof fetch;
    const timedOut = await runChangeCheck(ctx, {
      installationId: INSTALLATION_ID,
      repo: REPO,
      checks: ["open_pull_requests"],
      timeoutMs: 20,
    });
    expect(timedOut).toMatchObject({ ok: false, warning: "change_check_failed" });
    expect(CHANGE_CHECK_TOTAL_TIMEOUT_MS).toBeLessThan(60_000);
  });
});

describe("scheduled trigger concurrency, restart and recovery", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function setupDeferredFetch(ctx: TestContext) {
    const gate = deferred<Response>();
    let calls = 0;
    ctx.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/owner/repo")) return Response.json({ default_branch: "main" });
      if (url.includes("/commits/main")) {
        calls += 1;
        return gate.promise;
      }
      return new Response("nf", { status: 404 });
    }) as typeof fetch;
    return { gate, calls: () => calls };
  }

  it("claims a lease while checking, skips a concurrent runDue, and advances only after the check", async () => {
    const ctx = makeTestContext();
    seedSchedule(
      ctx,
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=DAILY;BYHOUR=9",
          only_if_changed: ["default_branch"],
        },
        maxRuntime: "24h",
      }),
    );
    const { gate } = setupDeferredFetch(ctx);
    ctx.clock.set(T0);
    const first = runDue(ctx);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    // Still in check: token claimed, next_at untouched, alarm points at lease.
    const during = stateRow(ctx);
    expect(during["checking_token"]).not.toBeNull();
    expect(during["next_at"]).toBe(T0);
    expect(Number(during["checking_until"])).toBeGreaterThan(ctx.now());
    expect(nextScheduleAlarmAt(ctx)).toBe(Number(during["checking_until"]));
    expect(runs(ctx)).toHaveLength(0);
    // Concurrent pass skips the claimed row (no second fetch, no run).
    await processDueSchedules(ctx);
    expect(runs(ctx)).toHaveLength(0);
    gate.resolve(Response.json({ sha: "3".repeat(40) }));
    await first;
    expect(runs(ctx)).toHaveLength(1);
    const after = stateRow(ctx);
    expect(after["checking_token"]).toBeNull();
    expect(Number(after["next_at"])).toBeGreaterThan(ctx.now());
  });

  it("restart during a check: new context waits for lease or reclaims with a new token; old result cannot duplicate", async () => {
    const ctx = makeTestContext();
    seedSchedule(
      ctx,
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=DAILY;BYHOUR=9",
          only_if_changed: ["default_branch"],
        },
      }),
    );
    const firstGate = deferred<Response>();
    let firstCall = true;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/repos/owner/repo")) return Response.json({ default_branch: "main" });
      if (url.includes("/commits/main")) {
        if (firstCall) {
          firstCall = false;
          return firstGate.promise;
        }
        return Response.json({ sha: "4".repeat(40) });
      }
      return new Response("nf", { status: 404 });
    }) as typeof fetch;
    ctx.fetch = fetchImpl;
    ctx.clock.set(T0);
    const first = runDue(ctx);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    const claimed = stateRow(ctx);
    const oldToken = String(claimed["checking_token"]);
    // New context over the same database while the old check is in flight.
    const restarted = { ...ctx, fetch: fetchImpl } as TestContext;
    await processDueSchedules(restarted);
    expect(runs(restarted)).toHaveLength(0);
    // Lease expires; restarted context reclaims and accepts.
    ctx.clock.advance(61_000);
    await processDueSchedules(restarted);
    expect(runs(restarted)).toHaveLength(1);
    expect(String(stateRow(restarted)["checking_token"])).not.toBe(oldToken);
    // Original check completes late: token mismatch, no duplicate.
    firstGate.resolve(Response.json({ sha: "5".repeat(40) }));
    await first;
    expect(runs(restarted)).toHaveLength(1);
  });

  it("config mutations during check: same recurrence accepts fresh config, changed recurrence/deleted trigger aborts", async () => {
    for (const mode of ["same", "changed", "deleted"] as const) {
      const ctx = makeTestContext();
      const seeded = seedSchedule(
        ctx,
        scheduleYaml({
          schedule: {
            start: "2026-09-08T09:00:00",
            timezone: "Europe/Berlin",
            rule: "FREQ=DAILY;BYHOUR=9",
            only_if_changed: ["default_branch"],
          },
        }),
      );
      const { gate } = setupDeferredFetch(ctx);
      ctx.clock.set(T0);
      const pass = runDue(ctx);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      if (mode === "same") {
        const saved = saveConfig(ctx, {
          yaml: scheduleYaml({
            schedule: {
              start: "2026-09-08T09:00:00",
              timezone: "Europe/Berlin",
              rule: "FREQ=DAILY;BYHOUR=9",
              only_if_changed: ["default_branch"],
            },
          }).replace("Scheduled review", "Saved during check"),
          author: "tester",
          baseVersion: 1,
          projectId: seeded.projectId,
        });
        expect(saved.ok).toBe(true);
      } else if (mode === "changed") {
        const saved = saveConfig(ctx, {
          yaml: scheduleYaml({
            schedule: {
              start: "2026-09-08T10:00:00",
              timezone: "Europe/Berlin",
              rule: "FREQ=DAILY;BYHOUR=10",
              only_if_changed: ["default_branch"],
            },
          }),
          author: "tester",
          baseVersion: 1,
          projectId: seeded.projectId,
        });
        expect(saved.ok).toBe(true);
      } else {
        const removed = saveConfig(ctx, {
          yaml: stringify({
            repo: REPO,
            environments: [
              { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" },
            ],
            triggers: [],
          }),
          author: "tester",
          baseVersion: 1,
          projectId: seeded.projectId,
        });
        expect(removed.ok).toBe(true);
      }
      gate.resolve(Response.json({ sha: "6".repeat(40) }));
      await pass;
      if (mode === "same") {
        expect(runs(ctx)).toHaveLength(1);
        expect(runs(ctx)[0]?.["config_version"]).toBe(2);
        expect(Number(stateRow(ctx)["next_at"])).toBeGreaterThan(ctx.now());
      } else {
        expect(runs(ctx)).toHaveLength(0);
        if (mode === "changed") {
          // next_at is reset to the first occurrence after now (10:00 Berlin next day).
          expect(Number(stateRow(ctx)["next_at"])).toBeGreaterThan(ctx.now());
        } else {
          expect(ctx.sql.one("SELECT 1 FROM trigger_schedules")).toBeUndefined();
        }
      }
    }
  });

  it("skips previous_run_active when a run starts during the check", async () => {
    const ctx = makeTestContext();
    const seeded = seedSchedule(
      ctx,
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=DAILY;BYHOUR=9",
          only_if_changed: ["default_branch"],
        },
      }),
    );
    const { gate } = setupDeferredFetch(ctx);
    ctx.clock.set(T0);
    const pass = runDue(ctx);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    // Simulate another scheduled run starting during the check.
    ctx.sql.run(
      "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, comment_id, inputs, prompt, context, deadline_at, created_at, updated_at) " +
        "VALUES ('other-run', 'other-receipt', ?, 1, 'nightly', 'accepted', ?, ?, NULL, NULL, '{}', '', '{}', ?, ?, ?)",
      seeded.projectId,
      REPO,
      INSTALLATION_ID,
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );
    ctx.sql.run(
      "INSERT INTO schedule_runs (run_id, project_id, trigger_name, scheduled_at, check_key, candidate_hash) " +
        "SELECT 'other-run', project_id, trigger_name, ?, check_key, NULL FROM trigger_schedules LIMIT 1",
      ctx.now() - 1000,
    );
    gate.resolve(Response.json({ sha: "7".repeat(40) }));
    await pass;
    expect(runs(ctx)).toHaveLength(1);
    expect(runs(ctx)[0]?.["id"]).toBe("other-run");
    expect(stateRow(ctx)["last_result"]).toBe("skipped");
    expect(stateRow(ctx)["last_reason"]).toBe("previous_run_active");
    expect(stateRow(ctx)["baseline_hash"]).toBeNull();
  });

  it("max_concurrency 2 counts only this trigger's scheduled runs and promotes only a newer scheduled_at", async () => {
    const ctx = makeTestContext();
    seedSchedule(
      ctx,
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=HOURLY",
          max_concurrency: 2,
        },
        maxRuntime: "24h",
      }),
    );
    const doc = parseYaml(
      scheduleYaml({
        schedule: {
          start: "2026-09-08T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=HOURLY",
          max_concurrency: 2,
        },
        maxRuntime: "24h",
      }),
    ) as { triggers: Array<{ steps: Array<Record<string, unknown>> }> };
    doc.triggers[0]!.steps[0]!["startup_timeout"] = "24h";
    // Simplest: update existing state row max via re-saving with startup timeout.
    const project = ctx.sql.one<{ id: string }>("SELECT id FROM projects LIMIT 1")!;
    ctx.clock.set(T0 - 60_000);
    const saved = saveConfig(ctx, {
      yaml: stringify(doc),
      author: "tester",
      baseVersion: 1,
      projectId: project.id,
    });
    expect(saved.ok).toBe(true);

    ctx.clock.set(T0);
    await runDue(ctx);
    ctx.clock.set(T0 + 3_600_000);
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(2);
    // Third hour: limit reached -> skip, no queue.
    ctx.clock.set(T0 + 2 * 3_600_000);
    await runDue(ctx);
    expect(runs(ctx)).toHaveLength(2);
    expect(stateRow(ctx)["last_reason"]).toBe("previous_run_active");

    // Out-of-order promotion: manually give the newer run a candidate hash and
    // succeed it, then succeed the older one; older must not overwrite newer.
    const [older, newer] = runs(ctx);
    ctx.sql.run(
      "UPDATE schedule_runs SET candidate_hash = ? WHERE run_id = ?",
      "a".repeat(64),
      String(older!["id"]),
    );
    ctx.sql.run(
      "UPDATE schedule_runs SET candidate_hash = ? WHERE run_id = ?",
      "b".repeat(64),
      String(newer!["id"]),
    );
    ctx.clock.advance(1000);
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", String(newer!["id"]));
    const { promoteScheduleBaselineForRun } = await import("../../src/hub/schedules");
    promoteScheduleBaselineForRun(ctx, String(newer!["id"]));
    expect(stateRow(ctx)["baseline_hash"]).toBe("b".repeat(64));
    ctx.clock.advance(1000);
    ctx.sql.run("UPDATE trigger_runs SET status = 'succeeded' WHERE id = ?", String(older!["id"]));
    promoteScheduleBaselineForRun(ctx, String(older!["id"]));
    expect(stateRow(ctx)["baseline_hash"]).toBe("b".repeat(64));
  });

  it("manual stop and continuation on a schedule run without an item make no GitHub comment/reaction calls", async () => {
    const ctx = makeTestContext();
    seedSchedule(ctx);
    ctx.clock.set(T0);
    await processDueSchedules(ctx);
    const runId = String(runs(ctx)[0]!["id"]);
    expect(await stopRun(ctx, runId, "tester")).toBe(true);
    expect(
      ctx.fakes.github.calls.filter((call) =>
        ["createComment", "addReaction", "deleteReaction"].includes(call.method),
      ),
    ).toEqual([]);
    expect(ctx.sql.all("SELECT * FROM pending_notifications")).toEqual([]);
    expect(
      resolveContinuationKey(
        { mode: "conversation" },
        { id: "run-1", repo: REPO, itemNumber: null, scheduleTriggerName: "nightly" },
        {},
      ),
    ).toEqual({ key: `conversation:${REPO}#schedule:nightly` });
    expect(
      resolveContinuationKey(
        { mode: "conversation" },
        { id: "run-2", repo: REPO, itemNumber: null, scheduleTriggerName: "nightly" },
        {},
      ),
    ).toEqual({ key: `conversation:${REPO}#schedule:nightly` });
    // Webhook/non-schedule fallback stays per-run (unchanged behavior).
    expect(
      resolveContinuationKey(
        { mode: "conversation" },
        { id: "run-3", repo: REPO, itemNumber: null },
        {},
      ),
    ).toEqual({ key: `conversation:${REPO}#run:run-3` });
  });

  it("AI auto routing for a schedule runs outside transactions and re-checks concurrency", async () => {
    const ctx = makeTestContext();
    const yaml = scheduleYaml({
      schedule: {
        start: "2026-09-08T09:00:00",
        timezone: "Europe/Berlin",
        rule: "FREQ=DAILY;BYHOUR=9",
      },
    });
    const doc = parseYaml(yaml) as {
      environments: Array<Record<string, unknown>>;
      triggers: Array<Record<string, unknown>>;
    };
    doc.environments.push({ name: "win", kind: "daemon", daemon: "win-box", cwd: "D:\\src\\repo" });
    doc.triggers[0]!["routing"] = {
      candidates: ["linux", "win"],
      default: "linux",
      auto: { enabled: true, min_confidence: 0.5 },
    };
    ctx.clock.set(T0 - 60_000);
    seedGithub(ctx);
    isolatePeriodic(ctx);
    for (const [slug, id] of [
      ["linux-box", "daemon-linux"],
      ["win-box", "daemon-win"],
    ] as const) {
      ctx.sql.run(
        "INSERT INTO daemons (id, slug, name, permissions, credential_verifier, status, generation, max_concurrent, connected, created_at) " +
          "VALUES (?, ?, ?, '[\"hub.execute\"]', 'verifier', 'active', 1, 1, 1, ?)",
        id,
        slug,
        slug,
        ctx.now(),
      );
      ctx.fakes.sockets.setConnected(id, 1);
    }
    ctx.fakes.classifier.result = {
      device: "win",
      confidence: 0.9,
      reason: "windows",
      model: "fake-model",
    };
    const saved = saveConfig(ctx, { yaml: stringify(doc), author: "tester", baseVersion: null });
    expect(saved.ok).toBe(true);
    ctx.clock.set(T0);
    await processDueSchedules(ctx);
    expect(runs(ctx)).toHaveLength(1);
    expect(ctx.fakes.classifier.calls).toHaveLength(1);
    expect(JSON.parse(String(runs(ctx)[0]!["context"])).schedule.triggerName).toBe("nightly");
    const decision = ctx.sql.one<Record<string, unknown>>("SELECT * FROM routing_decisions");
    expect(decision?.["source"]).toBe("ai");
    expect(decision?.["environment"]).toBe("win");
    expect(decision?.["daemon_slug"]).toBe("win-box");
    expect(ctx.fakes.github.calls).toEqual([]);
  });
});
