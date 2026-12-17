import { describe, expect, it } from "vitest";
import { durableExecutionId, executionIdFor, executionIdForSync } from "./ids";

describe("executionIdFor", () => {
  it("is deterministic and UUID-v5-shaped", async () => {
    const first = await executionIdFor("run-1", 3, "fix", "step-run-1");
    const second = await executionIdFor("run-1", 3, "fix", "step-run-1");
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });

  it("changes with run, version, trigger, and step", async () => {
    const base = await executionIdFor("run-1", 3, "fix", "step-run-1");
    expect(await executionIdFor("run-2", 3, "fix", "step-run-1")).not.toBe(base);
    expect(await executionIdFor("run-1", 4, "fix", "step-run-1")).not.toBe(base);
    expect(await executionIdFor("run-1", 3, "review", "step-run-1")).not.toBe(base);
    expect(await executionIdFor("run-1", 3, "fix", "step-run-2")).not.toBe(base);
  });

  it("executionIdForSync matches the async id (used inside schedule transactions)", async () => {
    for (const [runId, version, trigger, step] of [
      ["run-1", 3, "fix", "step-1"],
      ["run-9", "v7", "nightly", "s-2"],
    ] as const) {
      expect(executionIdForSync(runId, version, trigger, step)).toBe(
        await executionIdFor(runId, version, trigger, step),
      );
    }
  });

  it("accepts numeric and string config versions identically", async () => {
    expect(await executionIdFor("run-1", 3, "fix", "step-1")).toBe(
      await executionIdFor("run-1", "3", "fix", "step-1"),
    );
  });

  it("durableExecutionId alias matches the positional form", async () => {
    expect(
      await durableExecutionId({
        triggerRunId: "run-1",
        configurationRevisionId: 3,
        triggerName: "fix",
        workflowStepRunId: "step-1",
      }),
    ).toBe(await executionIdFor("run-1", 3, "fix", "step-1"));
  });
});
