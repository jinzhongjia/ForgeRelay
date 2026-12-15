import type { RunDetailResponse } from "../../../src/panel/api/types";
import { describe, expect, it } from "vitest";
import { buildTimeline } from "./ActivityDetail";

// S2 (web side): the timeline must not mark stages done before they
// happened, and the final step shows the real terminal status only.
function detailWith(overrides: {
  status: string;
  dispatchedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  routed?: boolean;
}): RunDetailResponse {
  const t = 1_700_000_000_000;
  return {
    run: {
      id: "run-1",
      receiptId: "receipt-1",
      projectId: "project-1",
      configVersion: 1,
      triggerName: "fix",
      status: overrides.status,
      repoFullName: "owner/repo",
      installationId: 42,
      itemNumber: 7,
      commentId: null,
      inputs: {},
      prompt: "fix it",
      context: "",
      error: null,
      queuedNoticeSent: false,
      startupDeadlineAt: null,
      deadlineAt: t + 3_600_000,
      dispatchedAt: overrides.dispatchedAt,
      startedAt: overrides.startedAt,
      finishedAt: overrides.finishedAt,
      createdAt: t,
      updatedAt: t,
    },
    routing:
      overrides.routed === false
        ? null
        : {
            source: "explicit",
            environment: "linux",
            daemonSlug: "linux-box",
            confidence: null,
            reason: null,
            model: null,
            createdAt: t + 1_000,
          },
    stepRuns: [],
    executions: [],
  };
}

describe("buildTimeline (S2)", () => {
  it("queued run with no execution: 已派发/运行中 are todo, final step carries no status pill", () => {
    const steps = buildTimeline(
      detailWith({ status: "queued", dispatchedAt: null, startedAt: null, finishedAt: null }),
    );
    expect(steps.map((s) => [s.label, s.state])).toEqual([
      ["已受理", "done"],
      ["已路由", "done"],
      ["已派发", "todo"],
      ["运行中", "todo"],
      ["已完成", "todo"],
    ]);
    const last = steps[steps.length - 1]!;
    expect(last.at).toBeNull();
    expect(last.detail).toBeUndefined();
  });

  it("accepted run: the final step does not stamp 已受理 as its status", () => {
    const steps = buildTimeline(
      detailWith({ status: "accepted", dispatchedAt: null, startedAt: null, finishedAt: null }),
    );
    const last = steps[steps.length - 1]!;
    expect(last.detail).toBeUndefined();
    expect(last.label).not.toBe("已受理");
  });

  it("running run: 运行中 is current once startedAt exists", () => {
    const steps = buildTimeline(
      detailWith({
        status: "running",
        dispatchedAt: 1_700_000_001_000,
        startedAt: 1_700_000_002_000,
        finishedAt: null,
      }),
    );
    expect(steps[2]?.state).toBe("done");
    expect(steps[3]?.state).toBe("current");
    expect(steps[4]?.state).toBe("todo");
    expect(steps[4]?.detail).toBeUndefined();
  });

  it("terminal run: final step is done and shows the real terminal status", () => {
    const steps = buildTimeline(
      detailWith({
        status: "succeeded",
        dispatchedAt: 1_700_000_001_000,
        startedAt: 1_700_000_002_000,
        finishedAt: 1_700_000_010_000,
      }),
    );
    const last = steps[steps.length - 1]!;
    expect(last.state).toBe("done");
    expect(last.at).toBe(1_700_000_010_000);
    expect(last.detail).toBe("succeeded");
    expect(steps[3]?.state).toBe("done");
  });

  it("failed run: final step shows failed, never the initial accepted status", () => {
    const steps = buildTimeline(
      detailWith({
        status: "failed",
        dispatchedAt: 1_700_000_001_000,
        startedAt: 1_700_000_002_000,
        finishedAt: 1_700_000_009_000,
      }),
    );
    const last = steps[steps.length - 1]!;
    expect(last.detail).toBe("failed");
    expect(last.detail).not.toBe("accepted");
  });
});
