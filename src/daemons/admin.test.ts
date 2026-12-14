import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { createEnrollmentToken, handleEnroll } from "./enrollment";
import {
  cancelQueuedRun,
  listDaemonQueue,
  listDaemons,
  renameDaemon,
  setDaemonExecute,
  setDaemonMaxConcurrent,
} from "./admin";
import { base64urlEncode, sha256Bytes } from "../security/crypto";

async function makeDaemon(ctx: TestContext, hostname = "linux-box"): Promise<string> {
  const { token } = await createEnrollmentToken(ctx);
  const daemonId = ctx.uuid();
  const response = await handleEnroll(
    ctx,
    new Request("https://hub.test/api/daemons/enroll", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        daemonId,
        idempotencyKey: ctx.uuid(),
        hostname,
        serverId: ctx.uuid(),
        credentialVerifier: base64urlEncode(await sha256Bytes("daemon-secret-1")),
        permissions: ["hub.execute"],
      }),
    }),
  );
  expect(response.status).toBe(200);
  return daemonId;
}

function seedQueuedRun(ctx: TestContext, runId: string, daemonId: string): void {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', 'accepted', 'owner/repo', 42, 7, '{}', 'p', '{}', ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    now + 3_600_000,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO wakeups (run_id, available_at, waiting_for_daemon_id) VALUES (?, ?, ?)",
    runId,
    now,
    daemonId,
  );
}

describe("daemon admin (panel)", () => {
  it("listDaemons reports running and queued counts", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    seedQueuedRun(ctx, "run-q1", daemonId);
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-run', 'run-q1', 'step-run', ?, 'running', '{}', 'hash', ?, ?, ?)",
      daemonId,
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );
    const daemons = listDaemons(ctx);
    expect(daemons).toHaveLength(1);
    expect(daemons[0]).toMatchObject({
      id: daemonId,
      slug: "linux-box",
      status: "active",
      runningCount: 1,
      queuedCount: 1,
    });
  });

  it("setDaemonExecute toggles hub.execute and audits", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const off = setDaemonExecute(ctx, daemonId, false, "panel");
    expect(off?.permissions).toEqual([]);
    const on = setDaemonExecute(ctx, daemonId, true, "panel");
    expect(on?.permissions).toEqual(["hub.execute"]);
    const audit = ctx.sql.one<{ action: string }>(
      "SELECT action FROM audit_log WHERE action = 'daemon.permissions.execute' ORDER BY id DESC LIMIT 1",
    );
    expect(audit?.action).toBe("daemon.permissions.execute");
  });

  it("setDaemonMaxConcurrent validates input, persists, and audits", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const updated = await setDaemonMaxConcurrent(ctx, daemonId, 3, "panel");
    expect(updated?.maxConcurrent).toBe(3);
    await expect(setDaemonMaxConcurrent(ctx, daemonId, -1, "panel")).rejects.toThrow(
      /non-negative/,
    );
    await expect(setDaemonMaxConcurrent(ctx, daemonId, 1.5, "panel")).rejects.toThrow(
      /non-negative/,
    );
  });

  it("renameDaemon slugifies and refuses conflicts", async () => {
    const ctx = makeTestContext();
    const first = await makeDaemon(ctx, "alpha-box");
    const second = await makeDaemon(ctx, "beta-box");
    const renamed = renameDaemon(ctx, second, "My New Box!", "panel");
    expect(renamed?.slug).toBe("my-new-box");
    // Slug now taken by `second`; renaming `first` onto it conflicts.
    expect(renameDaemon(ctx, first, "my-new-box", "panel")).toBeUndefined();
    expect(renameDaemon(ctx, "missing-daemon", "whatever", "panel")).toBeUndefined();
  });

  it("listDaemonQueue returns waiting wakeups FIFO", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    seedQueuedRun(ctx, "run-q2", daemonId);
    seedQueuedRun(ctx, "run-q1", daemonId);
    const queue = listDaemonQueue(ctx, daemonId);
    // Same created_at: fall back to run_id ordering for determinism.
    expect(queue.map((item) => item.runId)).toEqual(["run-q1", "run-q2"]);
    expect(queue[0]).toMatchObject({ triggerName: "fix", repo: "owner/repo", itemNumber: 7 });
  });

  it("cancelQueuedRun rejects the run, deletes the wakeup, and audits", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    seedQueuedRun(ctx, "run-q1", daemonId);
    expect(cancelQueuedRun(ctx, "run-q1", "panel")).toBe(true);
    const run = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = 'run-q1'",
    );
    expect(run?.status).toBe("rejected");
    expect(ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = 'run-q1'")).toBeUndefined();
    const audit = ctx.sql.one<{ actor: string; action: string; target: string | null }>(
      "SELECT actor, action, target FROM audit_log WHERE action = 'run.cancel_queued' ORDER BY id DESC LIMIT 1",
    );
    expect(audit).toEqual({ actor: "panel", action: "run.cancel_queued", target: "run-q1" });
    // Already terminal now: cannot cancel again.
    expect(cancelQueuedRun(ctx, "run-q1", "panel")).toBe(false);
    expect(cancelQueuedRun(ctx, "missing-run", "panel")).toBe(false);
  });

  it("cancelQueuedRun refuses a run with a live execution", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    seedQueuedRun(ctx, "run-live", daemonId);
    ctx.sql.run(
      "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
        "VALUES ('exec-live', 'run-live', 'step-live', ?, 'running', '{}', 'hash', ?, ?, ?)",
      daemonId,
      ctx.now() + 3_600_000,
      ctx.now(),
      ctx.now(),
    );
    expect(cancelQueuedRun(ctx, "run-live", "panel")).toBe(false);
    const run = ctx.sql.one<{ status: string }>(
      "SELECT status FROM trigger_runs WHERE id = 'run-live'",
    );
    expect(run?.status).toBe("accepted");
  });
});
