import { describe, expect, it } from "vitest";
import { defaultScheduleDraft, projectScheduleRule, scheduleRuleFromDraft } from "./gui";

describe("schedule form helpers", () => {
  it("generates plain BYHOUR x BYMINUTE only when the product is exact", () => {
    expect(
      scheduleRuleFromDraft({
        frequency: "DAILY",
        days: ["MO"],
        times: ["09:00", "17:00"],
      }),
    ).toBe("FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0;BYSECOND=0");
    expect(
      scheduleRuleFromDraft({
        frequency: "DAILY",
        days: ["MO"],
        times: ["08:15", "16:45"],
      }),
    ).toBe("FREQ=DAILY;BYHOUR=8,16;BYMINUTE=15,45;BYSECOND=0;BYSETPOS=1,4");
    expect(
      scheduleRuleFromDraft({
        frequency: "WEEKLY",
        days: ["FR", "MO"],
        times: ["08:15", "16:45"],
      }),
    ).toBe("FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8,16;BYMINUTE=15,45;BYSECOND=0;BYSETPOS=1,4,5,8");
    expect(
      scheduleRuleFromDraft({
        frequency: "HOURLY",
        days: ["MO"],
        times: ["09:00"],
      }),
    ).toBe("FREQ=HOURLY");
  });

  it("projects matching presets and leaves other rules custom", () => {
    const start = "2026-09-09T09:00:00";
    expect(projectScheduleRule("FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0", start)).toEqual({
      ...defaultScheduleDraft(start),
      times: ["09:00", "17:00"],
    });
    expect(
      projectScheduleRule("FREQ=DAILY;BYHOUR=8,16;BYMINUTE=15,45;BYSECOND=0;BYSETPOS=1,4", start),
    ).toEqual({
      frequency: "DAILY",
      days: ["MO"],
      times: ["08:15", "16:45"],
    });
    expect(
      projectScheduleRule(
        "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8,16;BYMINUTE=15,45;BYSECOND=0;BYSETPOS=1,4,5,8",
        start,
      ),
    ).toEqual({
      frequency: "WEEKLY",
      days: ["MO", "FR"],
      times: ["08:15", "16:45"],
    });
    expect(projectScheduleRule("FREQ=HOURLY", start)).toEqual({
      frequency: "HOURLY",
      days: ["MO"],
      times: ["09:00"],
    });
    for (const rule of [
      "FREQ=MINUTELY;INTERVAL=90",
      "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO",
      "FREQ=MONTHLY;BYDAY=-1FR",
      "FREQ=YEARLY",
      "FREQ=DAILY;COUNT=10",
      "FREQ=HOURLY;BYMINUTE=15,45",
      "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9,17;BYSETPOS=1",
    ]) {
      expect(projectScheduleRule(rule, start), rule).toBeNull();
    }
  });

  it("rejects duplicate or empty preset inputs", () => {
    expect(() =>
      scheduleRuleFromDraft({ frequency: "DAILY", days: ["MO"], times: ["09:00", "09:00"] }),
    ).toThrow("distinct");
    expect(() =>
      scheduleRuleFromDraft({ frequency: "WEEKLY", days: [], times: ["09:00"] }),
    ).toThrow("at least one day");
    expect(() => scheduleRuleFromDraft({ frequency: "DAILY", days: ["MO"], times: [] })).toThrow(
      "valid time",
    );
  });
});
