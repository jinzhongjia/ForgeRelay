import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { compileConfig, type CompiledTrigger } from "./compile";
import { makeTestContext } from "../../test/helpers";
import { saveConfig } from "./store";

interface TestDoc {
  repo: string;
  environments: Array<Record<string, unknown>>;
  triggers: Array<Record<string, unknown> & { steps: Array<Record<string, unknown>> }>;
}

function baseDoc(trigger: Record<string, unknown> = {}): TestDoc {
  return {
    repo: "owner/repo",
    environments: [
      {
        name: "linux",
        kind: "daemon",
        daemon: "linux-box",
        cwd: "/src/repo",
        worktree: { mode: "branch-off", newBranch: "forge/task" },
      },
    ],
    triggers: [
      {
        name: "nightly",
        on: "schedule.tick",
        max_runtime: "2h",
        schedule: {
          start: "2026-09-09T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=DAILY;BYHOUR=9,17",
        },
        steps: [
          {
            id: "review",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "bypassPermissions" },
            prompt: [
              {
                text: "Check ${{ schedule.triggerName }} at ${{ schedule.scheduledAt }} in ${{ schedule.timezone }}: ${{ paseo.context }}",
              },
            ],
          },
        ],
        ...trigger,
      },
    ],
  };
}

function compileDoc(trigger: Record<string, unknown> = {}) {
  return compileConfig(stringify(baseDoc(trigger)));
}

function errorsFor(trigger: Record<string, unknown>, pathEnd: string): boolean {
  const result = compileDoc(trigger);
  return !result.ok && result.errors.some((issue) => issue.path.map(String).includes(pathEnd));
}

describe("schedule.tick config compile", () => {
  it("compiles schedule metadata and keeps non-schedule configs free of schedule", () => {
    const ok = compileDoc({
      schedule: {
        start: "2026-09-09T09:00:00",
        timezone: "Europe/Berlin",
        rule: "FREQ=DAILY;BYHOUR=9,17",
        max_concurrency: 2,
        only_if_changed: ["default_branch", "open_pull_requests", "open_issues"],
      },
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    const trigger = ok.config.triggers[0] as CompiledTrigger;
    expect(trigger.schedule).toEqual({
      start: "2026-09-09T09:00:00",
      timezone: "Europe/Berlin",
      rule: "FREQ=DAILY;BYHOUR=9,17",
      maxConcurrency: 2,
      onlyIfChanged: ["default_branch", "open_pull_requests", "open_issues"],
    });
    const defaulted = compileDoc();
    expect(defaulted.ok).toBe(true);
    if (defaulted.ok) expect(defaulted.config.triggers[0]?.schedule?.maxConcurrency).toBe(1);
  });

  it("requires schedule for schedule.tick and rejects schedule elsewhere", () => {
    const missing = compileDoc({ schedule: undefined });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.errors).toContainEqual(
        expect.objectContaining({ path: ["triggers", 0, "schedule"] }),
      );
    }
    const other = baseDoc({ on: "github.issue_comment_created" });
    delete other.triggers[0].schedule;
    other.triggers[0].on = "github.issue_comment_created";
    other.triggers[0].filters = { from_users: ["me"] };
    other.triggers[0].schedule = {
      start: "2026-09-09T09:00:00",
      timezone: "Europe/Berlin",
      rule: "FREQ=DAILY",
    };
    const res = compileConfig(stringify(other));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors).toContainEqual(
        expect.objectContaining({ path: ["triggers", 0, "schedule"] }),
      );
    }
  });

  it("reports recurrence errors at start/timezone/rule with exact paths", () => {
    for (const [field, value] of [
      ["start", "2026-02-31T09:00:00"],
      ["start", "1969-12-31T09:00:00"],
      ["timezone", "Mars/Olympus"],
      ["timezone", "+02:00"],
      ["rule", "FREQ=SECONDLY"],
      ["rule", "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30"],
      ["rule", "FREQ=DAILY;COUNT=1;UNTIL=20260101T000000Z"],
    ] as const) {
      const result = compileDoc({
        schedule: {
          start: "2026-09-09T09:00:00",
          timezone: "Europe/Berlin",
          rule: "FREQ=DAILY",
          [field]: value,
        },
      });
      expect(result.ok, `${field}=${value}`).toBe(false);
      if (!result.ok) {
        expect(
          result.errors.some((issue) => issue.path.join(".") === `triggers.0.schedule.${field}`),
          JSON.stringify(result.errors),
        ).toBe(true);
      }
    }
  });

  it("validates max_concurrency and only_if_changed strictly", () => {
    expect(
      errorsFor(
        {
          schedule: {
            start: "2026-09-09T09:00:00",
            timezone: "UTC",
            rule: "FREQ=DAILY",
            max_concurrency: 0,
          },
        },
        "max_concurrency",
      ),
    ).toBe(true);
    expect(
      errorsFor(
        {
          schedule: {
            start: "2026-09-09T09:00:00",
            timezone: "UTC",
            rule: "FREQ=DAILY",
            max_concurrency: 11,
          },
        },
        "max_concurrency",
      ),
    ).toBe(true);
    expect(
      errorsFor(
        {
          schedule: {
            start: "2026-09-09T09:00:00",
            timezone: "UTC",
            rule: "FREQ=DAILY",
            only_if_changed: [],
          },
        },
        "only_if_changed",
      ),
    ).toBe(true);
    expect(
      errorsFor(
        {
          schedule: {
            start: "2026-09-09T09:00:00",
            timezone: "UTC",
            rule: "FREQ=DAILY",
            only_if_changed: ["default_branch", "default_branch"],
          },
        },
        "only_if_changed",
      ),
    ).toBe(true);
    expect(
      errorsFor(
        {
          schedule: {
            start: "2026-09-09T09:00:00",
            timezone: "UTC",
            rule: "FREQ=DAILY",
            only_if_changed: ["nope"],
          },
        },
        "only_if_changed",
      ),
    ).toBe(true);
  });

  it("accepts success_comment harmlessly on schedule.tick triggers", () => {
    const withFalse = compileDoc({ success_comment: false });
    expect(withFalse.ok).toBe(true);
    if (withFalse.ok) expect(withFalse.config.triggers[0]?.successComment).toBe(false);
    const withTrue = compileDoc({ success_comment: true });
    expect(withTrue.ok).toBe(true);
    if (withTrue.ok) {
      expect("successComment" in withTrue.config.triggers[0]!).toBe(false);
    }
  });

  it("rejects filters, review_dedup, debounce, routing input/label, required inputs and PR-only worktrees", () => {
    expect(errorsFor({ filters: { pattern: "@a" } }, "filters")).toBe(true);
    expect(errorsFor({ review_dedup: true }, "review_dedup")).toBe(true);
    expect(errorsFor({ debounce: "30s" }, "debounce")).toBe(true);
    expect(
      errorsFor({ routing: { input: "device", candidates: ["linux"], default: "linux" } }, "input"),
    ).toBe(true);
    expect(
      errorsFor(
        { routing: { label_prefix: "device:", candidates: ["linux"], default: "linux" } },
        "label_prefix",
      ),
    ).toBe(true);
    expect(
      errorsFor(
        {
          inputs: { branch: { type: "string", required: true } },
        },
        "branch",
      ),
    ).toBe(true);
    const checkoutDoc = baseDoc();
    checkoutDoc.environments[0].worktree = { mode: "checkout-pr", prNumber: 7 };
    checkoutDoc.triggers[0].steps[0].environment = "linux";
    const checkout = compileConfig(stringify(checkoutDoc));
    expect(checkout.ok).toBe(false);
    if (!checkout.ok) {
      expect(checkout.errors.some((issue) => issue.message.includes("checkout-pr"))).toBe(true);
    }
  });

  it("rejects GitHub-only template variables on schedule and schedule vars elsewhere", () => {
    for (const variable of ["event.number", "event.title", "paseo.prompt"]) {
      const doc = baseDoc();
      doc.triggers[0].steps[0].prompt = [{ text: `\${{ ${variable} }}` }];
      const res = compileConfig(stringify(doc));
      expect(res.ok, variable).toBe(false);
      if (!res.ok) {
        expect(res.errors.some((issue) => issue.message.includes(variable))).toBe(true);
      }
    }
    const scheduleIf = baseDoc();
    scheduleIf.triggers[0].steps[0].if = "${{ event.number == 1 }}";
    expect(compileConfig(stringify(scheduleIf)).ok).toBe(false);

    const githubDoc = {
      repo: "owner/repo",
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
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
              prompt: [{ text: "${{ schedule.triggerName }}" }],
            },
          ],
        },
      ],
    };
    expect(compileConfig(stringify(githubDoc)).ok).toBe(false);
  });

  it("returns an exhausted-rule warning at save time but errors on unreachable rules", () => {
    const exhausted = baseDoc({
      schedule: {
        start: "2020-01-01T09:00:00",
        timezone: "UTC",
        rule: "FREQ=DAILY;COUNT=2",
      },
    });
    const compiled = compileConfig(stringify(exhausted), {
      now: Date.parse("2026-09-01T00:00:00Z"),
    });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.warnings).toContainEqual(
        expect.objectContaining({ path: ["triggers", 0, "schedule", "rule"] }),
      );
    }
    const ctx = makeTestContext();
    ctx.clock.set(Date.parse("2026-09-01T00:00:00Z"));
    const saved = saveConfig(ctx, {
      yaml: stringify(exhausted),
      author: "tester",
      baseVersion: null,
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.warnings.some((issue) => issue.message.includes("exhausted"))).toBe(true);
    }
  });

  it("uses schedule variables in templates and rejects malformed schedule object fields", () => {
    const ok = compileDoc({
      steps: [
        {
          id: "review",
          environment: "linux",
          max_runtime: "1h",
          idle_timeout: "10m",
          agent: { provider: "claude", mode: "bypassPermissions" },
          title: "${{ schedule.triggerName }} ${{ schedule.scheduledAt }} ${{ schedule.timezone }}",
          prompt: [{ text: "${{ paseo.context }} ${{ schedule.scheduledAt }}" }],
        },
      ],
    });
    expect(ok.ok).toBe(true);
    const extra = compileDoc({
      schedule: {
        start: "2026-09-09T09:00:00",
        timezone: "UTC",
        rule: "FREQ=DAILY",
        bogus: true,
      },
    });
    expect(extra.ok).toBe(false);
    if (!extra.ok) {
      expect(
        extra.errors.some(
          (issue) => issue.path.includes("bogus") || issue.path.includes("schedule"),
        ),
      ).toBe(true);
    }
  });
});
