import { describe, expect, it } from "vitest";
import { HubConfigSchema, WorktreeTargetSchema, parseDurationMs } from "./schema";

describe("parseDurationMs", () => {
  it("parses all supported units", () => {
    expect(parseDurationMs("500ms", "field")).toBe(500);
    expect(parseDurationMs("30s", "field")).toBe(30_000);
    expect(parseDurationMs("20m", "field")).toBe(1_200_000);
    expect(parseDurationMs("2h", "field")).toBe(7_200_000);
    expect(parseDurationMs("24h", "field")).toBe(86_400_000);
  });

  it("rejects malformed durations", () => {
    expect(() => parseDurationMs("2d", "field")).toThrow(
      "field must be a positive duration such as 30s or 2h",
    );
    expect(() => parseDurationMs("0s", "field")).toThrow(/positive duration/);
    expect(() => parseDurationMs("soon", "field")).toThrow(/positive duration/);
    expect(() => parseDurationMs("-5m", "field")).toThrow(/positive duration/);
  });

  it("rejects durations over 24h", () => {
    expect(() => parseDurationMs("25h", "field")).toThrow("field must not exceed 24h");
    expect(() => parseDurationMs("86400001ms", "field")).toThrow(/must not exceed 24h/);
  });
});

describe("HubConfigSchema", () => {
  const valid = {
    repo: "owner/repo",
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" },
    ],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { from_users: ["me"] },
        steps: [
          {
            id: "fix",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude" },
            prompt: [{ text: "fix it" }],
          },
        ],
      },
    ],
  };

  it("accepts a minimal valid document", () => {
    expect(HubConfigSchema.safeParse(valid).success).toBe(true);
  });

  it("accepts prompt include blocks (strict union with text blocks)", () => {
    const doc = structuredClone(valid) as typeof valid;
    (doc.triggers[0]!.steps[0]!.prompt as unknown[]) = [
      { text: "fix it" },
      { include: "partials/shared.md" },
    ];
    expect(HubConfigSchema.safeParse(doc).success).toBe(true);

    const mixed = structuredClone(valid) as typeof valid;
    (mixed.triggers[0]!.steps[0]!.prompt as unknown[]) = [
      { text: "fix it", include: "partials/shared.md" },
    ];
    expect(HubConfigSchema.safeParse(mixed).success).toBe(false);

    const extraKey = structuredClone(valid) as typeof valid;
    (extraKey.triggers[0]!.steps[0]!.prompt as unknown[]) = [
      { include: "partials/shared.md", bogus: 1 },
    ];
    expect(HubConfigSchema.safeParse(extraKey).success).toBe(false);
  });

  it("is strict: unknown top-level and nested keys are errors", () => {
    const top = HubConfigSchema.safeParse({ ...valid, bogus: 1 });
    expect(top.success).toBe(false);
    if (!top.success) {
      expect(top.error.issues[0]!.message).toContain("bogus");
    }
    const nested = structuredClone(valid);
    (nested.triggers[0]!.steps[0]! as Record<string, unknown>)["bogus"] = 1;
    expect(HubConfigSchema.safeParse(nested).success).toBe(false);
  });

  it("requires repo in owner/name form", () => {
    expect(
      HubConfigSchema.safeParse({ ...valid, repo: "noslash" }).success,
    ).toBe(false);
    expect(
      HubConfigSchema.safeParse({ ...valid, repo: "a/b/c" }).success,
    ).toBe(false);
  });

  it("accepts checkout-pr prNumber as a positive integer or the event.number template string", () => {
    expect(
      WorktreeTargetSchema.safeParse({ mode: "checkout-pr", prNumber: 42 }).success,
    ).toBe(true);
    const templated = WorktreeTargetSchema.safeParse({
      mode: "checkout-pr",
      prNumber: "${{ event.number }}",
    });
    expect(templated.success).toBe(true);
    if (templated.success) {
      expect(templated.data).toEqual({ mode: "checkout-pr", prNumber: "${{ event.number }}" });
    }
    expect(
      WorktreeTargetSchema.safeParse({ mode: "checkout-pr", prNumber: "${{event.number}}" })
        .success,
    ).toBe(true);
    // The full document schema accepts it too (compile.ts narrows strings).
    const doc = structuredClone(valid);
    (doc.environments[0]! as Record<string, unknown>)["worktree"] = {
      mode: "checkout-pr",
      prNumber: "${{ event.number }}",
    };
    expect(HubConfigSchema.safeParse(doc).success).toBe(true);
  });

  it("rejects checkout-pr prNumber 0, -1 and 1.5 (and stays strict)", () => {
    for (const prNumber of [0, -1, 1.5]) {
      expect(
        WorktreeTargetSchema.safeParse({ mode: "checkout-pr", prNumber }).success,
        `prNumber=${prNumber}`,
      ).toBe(false);
    }
    expect(
      WorktreeTargetSchema.safeParse({ mode: "checkout-pr", prNumber: 42, bogus: 1 }).success,
    ).toBe(false);
  });

  it("requires at least one environment and one step", () => {
    expect(
      HubConfigSchema.safeParse({ ...valid, environments: [] }).success,
    ).toBe(false);
    const noSteps = structuredClone(valid);
    noSteps.triggers[0]!.steps = [];
    expect(HubConfigSchema.safeParse(noSteps).success).toBe(false);
  });
});
