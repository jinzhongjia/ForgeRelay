import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { INSTALLATION_ID, REPO, TESTER, createHarness, type Harness } from "./harness";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_ZERO = "0".repeat(40);

function debounceYaml(
  options: {
    debounce?: string | null;
    reviewDedup?: boolean;
    secondTrigger?: boolean;
    prNumberInPrompt?: boolean;
  } = {},
): string {
  const trigger = (
    name: string,
    debounce: string | null = options.debounce === undefined ? "30s" : options.debounce,
  ) => ({
    name,
    on: "github.pull_request_synchronized",
    max_runtime: "1h",
    ...(options.reviewDedup === true ? { review_dedup: true } : {}),
    ...(debounce !== null ? { debounce } : {}),
    filters: { from_users: [TESTER] },
    steps: [
      {
        id: "review",
        environment: "linux",
        max_runtime: "1h",
        idle_timeout: "10m",
        startup_timeout: "30m",
        agent: { provider: "claude", mode: "plan" },
        prompt: [
          {
            text: "Review PR #${{ event.number }} head ${{ event.head_sha }}: ${{ paseo.context }}",
          },
        ],
        github: { permissions: { contents: "read", pull_requests: "read" } },
      },
    ],
  });
  return stringify({
    repo: REPO,
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: "/home/me/src/repo",
        worktree: { mode: "branch-off", newBranch: "forge/${{ event.number }}" },
      },
    ],
    triggers: [
      trigger("review"),
      ...(options.secondTrigger === true ? [trigger("audit", "20s")] : []),
    ],
  });
}

function syncPayload(
  headSha: string,
  beforeSha: string,
  updatedAtMs: number,
  prNumber = 5,
): Record<string, unknown> {
  return {
    action: "synchronize",
    installation: { id: INSTALLATION_ID },
    repository: { id: 123, full_name: REPO },
    sender: { login: TESTER, type: "User" },
    before: beforeSha,
    after: headSha,
    pull_request: {
      number: prNumber,
      title: "Add the thing",
      body: "PR description",
      html_url: `https://github.test/${REPO}/pull/${prNumber}`,
      user: { login: TESTER },
      draft: false,
      head: { sha: headSha, ref: "feat/thing" },
      updated_at: new Date(updatedAtMs).toISOString(),
      labels: [],
    },
  };
}

async function deliver(
  h: Harness,
  deliveryId: string,
  headSha: string,
  beforeSha: string,
  updatedAtMs: number,
  prNumber = 5,
): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "pull_request",
    payload: syncPayload(headSha, beforeSha, updatedAtMs, prNumber),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
}

function runRow(h: Harness, id: string) {
  return h.ctx.sql.one<{
    id: string;
    status: string;
    error: string | null;
    review_key: string | null;
    push_head_sha: string | null;
    debounce_until: number | null;
    debounce_started_at: number | null;
  }>(
    "SELECT id, status, error, review_key, push_head_sha, debounce_until, debounce_started_at FROM trigger_runs WHERE id = ?",
    id,
  );
}

describe("acceptance: PR push debounce (issue #32)", () => {
  it("3 pushes in 5 seconds -> one create_agent after settling, prompt carries the last SHA", async () => {
    const h = await createHarness({ yaml: debounceYaml(), connect: ["linux"] });
    const linux = h.ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = 'linux-box'")!;
    const base = h.ctx.now();

    await deliver(h, "d-push-1", SHA_A, SHA_ZERO, base);
    await h.tick();
    h.advance(2_000);
    await deliver(h, "d-push-2", SHA_B, SHA_A, base + 2_000);
    await h.tick();
    h.advance(3_000);
    await deliver(h, "d-push-3", SHA_C, SHA_B, base + 5_000);
    await h.tick();

    const runs = h.runs();
    expect(runs).toHaveLength(3);
    expect(runs.map((run) => run.status)).toEqual(["cancelled", "cancelled", "accepted"]);
    expect(runs[0]?.error).toBe("superseded_by_newer_push");
    expect(runs[1]?.error).toBe("superseded_by_newer_push");
    const finalRun = runs[2]!;
    expect(runRow(h, finalRun.id)).toMatchObject({
      push_head_sha: SHA_C,
      debounce_started_at: base,
      debounce_until: base + 5_000 + 30_000,
    });
    expect(h.framesOfType(linux.id, "create_agent_request")).toHaveLength(0);
    expect(h.count("executions")).toBe(0);
    // One shared 👀 on the PR, never deleted during supersede.
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "eyes")).toHaveLength(1);
    expect(h.githubCalls("deleteReaction")).toHaveLength(0);
    expect(h.commentBodies()).toEqual([]);

    h.advance(29_999);
    await h.tick();
    expect(h.framesOfType(linux.id, "create_agent_request")).toHaveLength(0);
    expect(h.count("executions")).toBe(0);

    h.advance(1);
    await h.tick();
    expect(h.framesOfType(linux.id, "create_agent_request")).toHaveLength(1);
    const exec = h.executionForRun(finalRun.id);
    const intent = JSON.parse(exec.launch_intent) as Record<string, unknown>;
    expect(String(intent["prompt"])).toContain(SHA_C);
    expect(String(intent["prompt"])).not.toContain(SHA_B);
  });

  it("continuous pushing starts at 15 minutes from the first push", async () => {
    const h = await createHarness({
      yaml: debounceYaml({ debounce: "10m" }),
      connect: ["linux"],
    });
    const base = h.ctx.now();
    await deliver(h, "d-cont-1", SHA_A, SHA_ZERO, base);
    await h.tick();
    h.advance(9 * 60_000);
    await deliver(h, "d-cont-2", SHA_B, SHA_A, base + 9 * 60_000);
    await h.tick();
    h.advance(5 * 60_000);
    await deliver(h, "d-cont-3", SHA_C, SHA_B, base + 14 * 60_000);
    await h.tick();
    const live = h.runs().filter((run) => run.status === "accepted");
    expect(live).toHaveLength(1);
    expect(runRow(h, live[0]!.id)).toMatchObject({
      debounce_started_at: base,
      debounce_until: base + 15 * 60_000,
    });
    const linux = h.ctx.sql.one<{ id: string }>("SELECT id FROM daemons WHERE slug = 'linux-box'")!;
    expect(h.framesOfType(linux.id, "create_agent_request")).toHaveLength(0);
    h.clock.set(base + 15 * 60_000);
    await h.tick();
    expect(h.framesOfType(linux.id, "create_agent_request")).toHaveLength(1);
  });

  it("reconnect and DO restart during the wait neither start early nor lose the run", async () => {
    const h = await createHarness({ yaml: debounceYaml(), connect: ["linux"] });
    const base = h.ctx.now();
    await deliver(h, "d-rec-1", SHA_A, SHA_ZERO, base);
    await h.tick();
    h.advance(10_000);
    // Reconnect while waiting: dispatchWaitingRuns must skip the debouncing run.
    await h.disconnectDaemon("linux");
    const reconnected = await h.connectDaemon("linux");
    expect(h.framesOfType(reconnected.daemonId, "create_agent_request")).toHaveLength(0);
    expect(h.count("executions")).toBe(0);

    // Simulated DO restart (fresh dispatcher over the same SQL state).
    h.evict();
    h.advance(19_999);
    await h.tick();
    expect(h.framesOfType(reconnected.daemonId, "create_agent_request")).toHaveLength(0);
    h.advance(1);
    await h.tick();
    expect(h.framesOfType(reconnected.daemonId, "create_agent_request")).toHaveLength(1);
    expect(h.executionForRun(h.onlyRun().id).status).toBe("spawning");
  });

  it("duplicate delivery of the same push does not reset the timer", async () => {
    const h = await createHarness({ yaml: debounceYaml(), connect: ["linux"] });
    const base = h.ctx.now();
    await deliver(h, "d-dup-a", SHA_A, SHA_ZERO, base);
    await h.tick();
    const run = h.onlyRun();
    const before = runRow(h, run.id);
    h.advance(10_000);
    // Same head with a new delivery id/timestamp -> duplicate ordering rule.
    const dup = await h.deliverWebhook({
      deliveryId: "d-dup-b",
      eventName: "pull_request",
      payload: syncPayload(SHA_A, SHA_ZERO, base + 10_000, 5),
    });
    expect(dup).toMatchObject({ ok: true, status: "accepted" });
    await h.tick();
    expect(h.runs()).toHaveLength(1);
    expect(runRow(h, run.id)).toMatchObject({
      status: "accepted",
      debounce_until: before?.debounce_until,
    });
    expect(h.receiptByDelivery("d-dup-b")).toMatchObject({ status: "processed" });
    h.clock.set(before!.debounce_until!);
    await h.tick();
    expect(h.count("executions")).toBe(1);
  });

  it("out-of-order old push is ignored while waiting and after the newer run dispatched", async () => {
    const h = await createHarness({ yaml: debounceYaml(), connect: ["linux"] });
    const base = h.ctx.now();
    h.clock.set(base + 10_000);
    await deliver(h, "d-ooo-new", SHA_B, SHA_A, base + 10_000);
    await h.tick();
    const newer = h.onlyRun();
    h.advance(1_000);
    await deliver(h, "d-ooo-old-1", SHA_A, SHA_ZERO, base);
    await h.tick();
    expect(h.receiptByDelivery("d-ooo-old-1")).toMatchObject({
      status: "dropped",
      drop_reason: "stale_push",
    });
    expect(h.runs()).toHaveLength(1);

    const newerRow = runRow(h, newer.id);
    h.clock.set(newerRow!.debounce_until!);
    await h.tick();
    expect(h.count("executions")).toBe(1);
    await h.deliverWebhook({
      deliveryId: "d-ooo-old-2",
      eventName: "pull_request",
      payload: syncPayload(SHA_A, SHA_ZERO, base + 1, 5),
    });
    await h.tick();
    expect(h.receiptByDelivery("d-ooo-old-2")).toMatchObject({
      status: "dropped",
      drop_reason: "stale_push",
    });
    expect(h.runs()).toHaveLength(1);
    expect(h.count("executions")).toBe(1);
  });

  it("different PRs and triggers debounce independently", async () => {
    const h = await createHarness({
      yaml: debounceYaml({ secondTrigger: true }),
      connect: ["linux"],
    });
    const base = h.ctx.now();
    await deliver(h, "d-ind-1", SHA_A, SHA_ZERO, base, 5);
    await h.tick();
    h.advance(4_000);
    await deliver(h, "d-ind-2", SHA_B, SHA_A, base + 4_000, 6);
    await h.tick();
    h.advance(4_000);
    await deliver(h, "d-ind-3", SHA_C, SHA_B, base + 8_000, 5);
    await h.tick();
    const rows = h.ctx.sql.all<{
      trigger_name: string;
      item_number: number;
      status: string;
      debounce_until: number;
    }>(
      "SELECT trigger_name, item_number, status, debounce_until FROM trigger_runs ORDER BY trigger_name, item_number, rowid",
    );
    const accepted = rows.filter((row) => row.status === "accepted");
    expect(accepted).toHaveLength(4);
    const t2pr5 = accepted.find((row) => row.trigger_name === "audit" && row.item_number === 5)!;
    expect(t2pr5.debounce_until).toBe(base + 8_000 + 20_000);
    const t1pr6 = accepted.find((row) => row.trigger_name === "review" && row.item_number === 6)!;
    expect(t1pr6.debounce_until).toBe(base + 4_000 + 30_000);
    // Different PRs don't supersede each other.
    expect(accepted.filter((row) => row.item_number === 6)).toHaveLength(2);
  });

  it("force-push A->B->A without review_dedup runs again; with review_dedup an already reviewed commit is not re-run", async () => {
    for (const reviewDedup of [false, true]) {
      const h = await createHarness({
        yaml: debounceYaml({ reviewDedup }),
        connect: ["linux"],
      });
      const base = h.ctx.now();
      // Complete an initial A review.
      await deliver(h, "d-fp-1", SHA_A, SHA_ZERO, base);
      await h.tick();
      h.clock.set(base + 30_000);
      await h.tick();
      const firstRun = h.onlyRun();
      const exec = h.executionForRun(firstRun.id);
      await h.completeAgent("linux", exec.id, "agent-fp");
      expect(
        h.ctx.sql.one<{ status: string }>(
          "SELECT status FROM trigger_runs WHERE id = ?",
          firstRun.id,
        )?.status,
      ).toBe("succeeded");

      // Push B waits, then force-push back to A.
      h.advance(5_000);
      await deliver(h, "d-fp-2", SHA_B, SHA_A, base + 35_000);
      await h.tick();
      const runB = h.ctx.sql.one<{ id: string; status: string; reaction_id: number | null }>(
        "SELECT id, status, reaction_id FROM trigger_runs WHERE push_head_sha = ?",
        SHA_B,
      )!;
      expect(runB.status).toBe("accepted");
      h.advance(5_000);
      await deliver(h, "d-fp-3", SHA_A, SHA_B, base + 40_000);
      await h.tick();
      const bAfter = runRow(h, runB.id);
      expect(bAfter).toMatchObject({
        status: "cancelled",
        error: "superseded_by_newer_push",
        review_key: null,
      });
      const aRuns = h.ctx.sql.all<{ id: string; status: string }>(
        "SELECT id, status FROM trigger_runs WHERE push_head_sha = ? ORDER BY rowid ASC",
        SHA_A,
      );
      const accepted = h.ctx.sql.all<{ id: string }>(
        "SELECT id FROM trigger_runs WHERE status = 'accepted'",
      );
      if (reviewDedup) {
        expect(aRuns).toHaveLength(1);
        expect(accepted).toHaveLength(0);
        // Superseded B's 👀 is cleared (no other live run needs it).
        expect(h.githubCalls("deleteReaction").some((args) => args[3] === runB.reaction_id)).toBe(
          true,
        );
      } else {
        expect(aRuns).toHaveLength(2);
        expect(aRuns[1]?.status).toBe("accepted");
        expect(accepted).toHaveLength(1);
      }
      expect(h.commentBodies().some((body) => body.includes("superseded_by_newer_push"))).toBe(
        false,
      );
    }
  });

  it("no-debounce config is unchanged: push run is immediately dispatchable", async () => {
    const h = await createHarness({
      yaml: debounceYaml({ debounce: null }),
      connect: ["linux"],
    });
    const base = h.ctx.now();
    await deliver(h, "d-nod-1", SHA_A, SHA_ZERO, base);
    await h.tick();
    const run = h.onlyRun();
    expect(runRow(h, run.id)).toMatchObject({
      status: "running",
      push_head_sha: null,
      debounce_until: null,
      debounce_started_at: null,
    });
    expect(h.count("executions")).toBe(1);
  });
});
