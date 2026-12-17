import { describe, expect, it } from "vitest";
import { nextOccurrence, parseRecurrence, validateRecurrence, type Recurrence } from "./recurrence";

const rule = (value: string, start = "2026-01-01T09:00:00", timezone = "UTC"): Recurrence => ({
  start,
  timezone,
  rule: value,
});
const next = (value: Recurrence, after: string): string | null => {
  const result = nextOccurrence(value, Date.parse(after));
  return result === null ? null : new Date(result).toISOString();
};
const nextMs = (value: Recurrence, afterMs: number): number | null =>
  nextOccurrence(value, afterMs);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

describe("calendar recurrence", () => {
  it("orders distinct daily times strictly after the given instant", () => {
    const daily = {
      start: "2026-01-01T09:00:00",
      rule: "FREQ=DAILY;BYHOUR=9,17",
      timezone: "Europe/Berlin",
    };
    expect(next(daily, "2026-09-09T07:00:00Z")).toBe("2026-09-09T15:00:00.000Z");
    expect(next(daily, "2026-09-09T15:00:00Z")).toBe("2026-09-10T07:00:00.000Z");
  });

  it("supports selected weekdays and multiple times", () => {
    const weekly: Recurrence = {
      start: "2026-01-01T09:00:00",
      rule: "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9,17",
      timezone: "Europe/Berlin",
    };
    expect(next(weekly, "2026-09-09T07:00:00Z")).toBe("2026-09-11T07:00:00.000Z");
    expect(next(weekly, "2026-09-11T15:00:00Z")).toBe("2026-09-14T07:00:00.000Z");
  });

  it("skips a spring gap and runs an autumn fold only at its earlier instant", () => {
    const value = rule("FREQ=DAILY;BYHOUR=2;BYMINUTE=30", "2026-01-01T09:00:00", "Europe/Berlin");
    expect(next(value, "2026-03-28T02:00:00Z")).toBe("2026-03-30T00:30:00.000Z");
    expect(next(value, "2026-10-24T02:00:00Z")).toBe("2026-10-25T00:30:00.000Z");
    expect(next(value, "2026-10-25T00:30:00Z")).toBe("2026-10-26T01:30:00.000Z");
  });

  it("handles half-hour DST changes and non-hour timezone offsets", () => {
    expect(
      next(
        { start: "2026-01-01T02:15:00", rule: "FREQ=DAILY", timezone: "Australia/Lord_Howe" },
        "2026-10-03T00:00:00Z",
      ),
    ).toBe("2026-10-04T15:15:00.000Z");
    expect(
      next(
        { start: "2026-01-01T09:00:00", rule: "FREQ=DAILY", timezone: "Asia/Kathmandu" },
        "2026-09-09T00:00:00Z",
      ),
    ).toBe("2026-09-09T03:15:00.000Z");
  });

  it("supports New York, Shanghai, UTC and Berlin across DST", () => {
    const ny = rule("FREQ=DAILY;BYHOUR=9", "2026-01-01T09:00:00", "America/New_York");
    expect(next(ny, "2026-03-07T15:00:00Z")).toBe("2026-03-08T13:00:00.000Z");
    expect(next(ny, "2026-03-08T13:00:00Z")).toBe("2026-03-09T13:00:00.000Z");
    expect(next(ny, "2026-11-01T13:00:00Z")).toBe("2026-11-01T14:00:00.000Z");
    expect(next(ny, "2026-11-01T14:00:00Z")).toBe("2026-11-02T14:00:00.000Z");
    expect(
      next(
        rule("FREQ=DAILY;BYHOUR=9", "2026-01-01T09:00:00", "Asia/Shanghai"),
        "2026-09-09T00:00:00Z",
      ),
    ).toBe("2026-09-09T01:00:00.000Z");
    expect(
      next(rule("FREQ=DAILY;BYHOUR=9", "2026-01-01T09:00:00", "UTC"), "2026-09-09T08:00:00Z"),
    ).toBe("2026-09-09T09:00:00.000Z");
  });
});

describe("standard recurrence rules", () => {
  it("supports hourly and anchored 90-minute recurrence", () => {
    expect(next(rule("FREQ=HOURLY", "2026-09-09T09:00:00"), "2026-09-09T09:00:00Z")).toBe(
      "2026-09-09T10:00:00.000Z",
    );
    expect(
      next(rule("FREQ=MINUTELY;INTERVAL=90", "2026-09-09T09:00:00"), "2026-09-09T09:05:00Z"),
    ).toBe("2026-09-09T10:30:00.000Z");
  });

  it("supports last Fridays, month ends and leap years", () => {
    expect(
      next(rule("FREQ=MONTHLY;BYDAY=-1FR", "2026-01-01T09:00:00"), "2026-09-01T00:00:00Z"),
    ).toBe("2026-09-25T09:00:00.000Z");
    expect(
      next(rule("FREQ=MONTHLY;BYMONTHDAY=-1", "2026-02-01T09:00:00"), "2026-02-01T00:00:00Z"),
    ).toBe("2026-02-28T09:00:00.000Z");
    expect(
      next(
        rule("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "2026-02-01T09:00:00"),
        "2026-02-01T00:00:00Z",
      ),
    ).toBe("2028-02-29T09:00:00.000Z");
  });

  it("skips missing dates and local times without consuming COUNT", () => {
    const value = rule("FREQ=DAILY;COUNT=3", "2026-03-28T02:30:00", "Europe/Berlin");
    expect(next(value, "2026-03-28T01:30:00Z")).toBe("2026-03-30T00:30:00.000Z");
    expect(next(value, "2026-03-30T00:30:00Z")).toBe("2026-03-31T00:30:00.000Z");
    expect(next(value, "2026-03-31T00:30:00Z")).toBeNull();
    expect(next(rule("FREQ=MONTHLY;COUNT=3", "2026-01-31T09:00:00"), "2026-03-31T09:00:00Z")).toBe(
      "2026-05-31T09:00:00.000Z",
    );
  });

  it("runs only the earlier instant of a repeated local time", () => {
    const value = rule("FREQ=DAILY", "2026-01-01T02:30:00", "Europe/Berlin");
    expect(next(value, "2026-10-24T02:00:00Z")).toBe("2026-10-25T00:30:00.000Z");
    expect(next(value, "2026-10-25T00:30:00Z")).toBe("2026-10-26T01:30:00.000Z");
    expect(next(value, "2026-10-25T01:00:00Z")).toBe("2026-10-26T01:30:00.000Z");
  });

  it("honors an inclusive UTC UNTIL and start boundary", () => {
    const value = rule(
      "FREQ=HOURLY;UNTIL=20260909T100000Z",
      "2026-09-09T09:00:00",
      "Europe/Berlin",
    );
    expect(next(value, "2026-09-09T06:00:00Z")).toBe("2026-09-09T07:00:00.000Z");
    expect(next(value, "2026-09-09T09:00:00Z")).toBe("2026-09-09T10:00:00.000Z");
    expect(next(value, "2026-09-09T10:00:00Z")).toBeNull();
  });

  it("supports INTERVAL alignment across DST and year ends", () => {
    const weekly = rule(
      "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR",
      "2026-09-07T09:00:00",
      "Europe/Berlin",
    );
    expect(next(weekly, "2026-09-18T00:00:00Z")).toBe("2026-09-21T07:00:00.000Z");
    expect(next(weekly, "2026-09-21T07:00:00Z")).toBe("2026-09-25T07:00:00.000Z");
    const yearly = rule(
      "FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU;BYHOUR=2;BYMINUTE=30",
      "2026-01-01T00:00:00",
      "Europe/Berlin",
    );
    expect(next(yearly, "2026-01-01T00:00:00Z")).toBe("2026-10-25T00:30:00.000Z");
    const daily = rule("FREQ=DAILY;INTERVAL=2;BYHOUR=9", "2026-12-30T09:00:00", "Europe/Berlin");
    expect(next(daily, "2026-12-31T09:00:00Z")).toBe("2027-01-01T08:00:00.000Z");
  });

  it("uses WKST for weekly INTERVAL alignment", () => {
    const value = rule("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;WKST=SU", "2026-01-05T09:00:00");
    // Start Monday Jan 5; the WKST=SU week starts Jan 4 (its Sunday is before
    // the start lower bound), so the first occurrence is Jan 18.
    expect(next(value, "2026-01-01T00:00:00Z")).toBe("2026-01-18T09:00:00.000Z");
    expect(next(value, "2026-01-18T09:00:00Z")).toBe("2026-02-01T09:00:00.000Z");
  });

  it("supports BYSETPOS for exact time pairs and last weekday", () => {
    const pairs = rule(
      "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8,16;BYMINUTE=15,45;BYSETPOS=1,4,5,8",
      "2026-01-05T08:15:00",
    );
    expect(next(pairs, "2026-01-05T08:15:00Z")).toBe("2026-01-05T16:45:00.000Z");
    expect(next(pairs, "2026-01-05T16:45:00Z")).toBe("2026-01-09T08:15:00.000Z");
    const last = rule("FREQ=MONTHLY;BYDAY=-1FR", "2026-01-01T09:00:00");
    expect(next(last, "2026-09-01T00:00:00Z")).toBe("2026-09-25T09:00:00.000Z");
  });

  it("jumps near after without walking from the start", () => {
    const minute = rule("FREQ=MINUTELY;INTERVAL=1", "1970-01-01T00:00:00");
    const started = Date.now();
    expect(iso(nextMs(minute, Date.parse("2026-09-09T12:34:00Z")))).toBe(
      "2026-09-09T12:35:00.000Z",
    );
    expect(Date.now() - started).toBeLessThan(200);
    const sparse = rule(
      "FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=29;BYHOUR=12;BYMINUTE=0",
      "1970-01-01T00:00:00",
    );
    expect(iso(nextMs(sparse, Date.parse("2026-03-01T00:00:00Z")))).toBe(
      "2028-02-29T12:00:00.000Z",
    );
  });

  it.each([
    "FREQ=DAILY;BOGUS=1",
    "FREQ=DAILY;FREQ=HOURLY",
    "FREQ=DAILY\nRRULE:FREQ=HOURLY",
    "FREQ=DAILY;INTERVAL=0",
    "FREQ=MONTHLY;BYMONTHDAY=0",
    "FREQ=DAILY;COUNT=3;UNTIL=20260909T100000Z",
    "FREQ=DAILY;BYHOUR=25",
    "FREQ=MONTHLY;BYDAY=54MO",
    "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=SECONDLY;COUNT=1",
    "FREQ=DAILY;BYSECOND=30",
    "FREQ=DAILY;BYYEARDAY=1",
    "FREQ=DAILY;BYWEEKNO=1",
    "FREQ=DAILY;BYSETPOS=1",
    "FREQ=HOURLY;BYSETPOS=1;BYHOUR=1",
    "FREQ=WEEKLY;BYDAY=1MO",
    "FREQ=YEARLY;BYDAY=1MO",
    "RRULE:FREQ=DAILY",
  ])("rejects invalid or lossy rule %s", (value) => {
    expect(validateRecurrence(rule(value))).not.toBeNull();
  });

  it("rejects invalid timezone, start and oversized rule", () => {
    expect(validateRecurrence({ ...rule("FREQ=DAILY"), timezone: "+02:00" })).not.toBeNull();
    expect(validateRecurrence({ ...rule("FREQ=DAILY"), timezone: "Mars/Olympus" })).not.toBeNull();
    expect(
      validateRecurrence({ ...rule("FREQ=DAILY"), start: "2026-02-31T09:00:00" }),
    ).not.toBeNull();
    expect(
      validateRecurrence({ ...rule("FREQ=DAILY"), start: "1969-12-31T09:00:00" }),
    ).not.toBeNull();
    expect(
      validateRecurrence({ ...rule("FREQ=DAILY"), start: "2026-01-01T09:00:00Z" }),
    ).not.toBeNull();
    expect(validateRecurrence({ ...rule(`FREQ=DAILY;${"X".repeat(2050)}`) })).not.toBeNull();
    expect(validateRecurrence(rule("FREQ=DAILY;COUNT=10001"))).not.toBeNull();
  });
});

it("skips an entire missing calendar day without exhausting a frequent rule", () => {
  const value = rule("FREQ=MINUTELY;COUNT=1", "2011-12-30T00:00:00", "Pacific/Apia");
  expect(next(value, "2011-12-30T09:59:59Z")).toBe("2011-12-30T10:00:00.000Z");
});

describe("COUNT and cross-check", () => {
  it("counts from the anchor including missed occurrences", () => {
    const value = rule("FREQ=HOURLY;COUNT=10", "2026-09-09T09:00:00");
    expect(next(value, "2026-09-09T09:30:00Z")).toBe("2026-09-09T10:00:00.000Z");
    expect(next(value, "2026-09-09T18:00:00Z")).toBeNull();
  });

  it("matches a brute-force daily scan over a date range", () => {
    const value = rule(
      "FREQ=DAILY;BYHOUR=9,17;BYMINUTE=15",
      "2026-01-01T09:00:00",
      "Europe/Berlin",
    );
    const parsed = parseRecurrence(value);
    let after = Date.parse("2026-03-01T00:00:00Z");
    const expected: string[] = [];
    for (let day = 0; day < 60; day += 1) {
      const date = new Date(Date.UTC(2026, 2, 1 + day));
      for (const hour of [9, 17]) {
        const naive = Date.UTC(
          date.getUTCFullYear(),
          date.getUTCMonth(),
          date.getUTCDate(),
          hour,
          15,
          0,
        );
        // Berlin offset: +1 until Mar 29 01:00Z, +2 after.
        const instant = naive - (naive >= Date.UTC(2026, 2, 29, 1) ? 2 * 3600_000 : 3600_000);
        expected.push(new Date(instant).toISOString());
      }
    }
    for (let i = 0; i < 6; i += 1) {
      const found = nextMs(value, after);
      expect(found).not.toBeNull();
      expect(new Date(found as number).toISOString()).toBe(
        expected.find((isoText) => Date.parse(isoText) > after),
      );
      after = found as number;
    }
    expect(parsed.frequency).toBe("DAILY");
  });

  it("selects BYSETPOS from the whole day, also after part of it has passed", () => {
    const value = rule(
      "FREQ=DAILY;BYHOUR=8,16;BYMINUTE=15,45;BYSETPOS=1,4",
      "2026-01-01T00:00:00",
      "UTC",
    );
    const found: string[] = [];
    let after = Date.parse("2026-01-01T00:00:00Z");
    for (let i = 0; i < 4; i += 1) {
      after = nextMs(value, after) as number;
      found.push(new Date(after).toISOString().slice(0, 16));
    }
    expect(found).toEqual([
      "2026-01-01T08:15",
      "2026-01-01T16:45",
      "2026-01-02T08:15",
      "2026-01-02T16:45",
    ]);
  });

  it("expands YEARLY day parts over the whole year without BYMONTH", () => {
    const monday = rule("FREQ=YEARLY;BYDAY=MO", "2026-01-01T09:00:00", "UTC");
    expect(nextMs(monday, Date.parse("2026-01-26T09:00:00Z"))).toBe(
      Date.parse("2026-02-02T09:00:00Z"),
    );
    const day15 = rule("FREQ=YEARLY;BYMONTHDAY=15", "2026-01-01T09:00:00", "UTC");
    expect(nextMs(day15, Date.parse("2026-01-15T09:00:00Z"))).toBe(
      Date.parse("2026-02-15T09:00:00Z"),
    );
    const plain = rule("FREQ=YEARLY", "2026-03-05T09:00:00", "UTC");
    expect(nextMs(plain, Date.parse("2026-03-05T09:00:00Z"))).toBe(
      Date.parse("2027-03-05T09:00:00Z"),
    );
  });

  it("rejects rules that expand to too many times a day", () => {
    const list = (length: number) => Array.from({ length }, (_, i) => i).join(",");
    expect(
      validateRecurrence(
        rule(`FREQ=DAILY;BYHOUR=${list(24)};BYMINUTE=${list(60)}`, "2026-01-01T00:00:00", "UTC"),
      ),
    ).toContain("more than 288 times a day");
  });
});
