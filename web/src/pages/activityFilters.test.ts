import { describe, expect, it } from "vitest";
import {
  activityHref,
  activityQueryString,
  applyActivityFilterPatch,
  clearActivityFilters,
  EMPTY_ACTIVITY_FILTERS,
  hasActiveActivityFilters,
  parseActivityFilters,
  utcDayStart,
} from "./activityFilters";

describe("activityFilters", () => {
  it("parses valid URL filters, trims text and keeps statuses in order", () => {
    const filters = parseActivityFilters(
      new URLSearchParams(
        "status=queued,accepted&trigger=fix&repo=%20acme%2Fwidgets%20&daemon=box-a&reason=superseded_by_newer_push&q=%20alpha%20&from=1000&to=2000",
      ),
    );
    expect(filters).toEqual({
      status: "queued,accepted",
      range: "",
      from: 1000,
      to: 2000,
      trigger: "fix",
      repo: "acme/widgets",
      daemon: "box-a",
      reason: "superseded_by_newer_push",
      event: "",
      q: "alpha",
    });
    expect(hasActiveActivityFilters(filters)).toBe(true);
  });

  it("drops invalid enum/bound/over-long values and invalid bounds", () => {
    expect(
      parseActivityFilters({
        status: "bogus,running,running",
        range: "1h",
        from: "not-a-number",
        to: "300",
        trigger: "t".repeat(101),
        repo: "r".repeat(201),
        daemon: "d".repeat(101),
        reason: "x".repeat(101),
        q: "q".repeat(101),
      }),
    ).toEqual({
      status: "running",
      range: "",
      from: null,
      to: 300,
      trigger: "",
      repo: "",
      daemon: "",
      reason: "",
      event: "",
      q: "",
    });
    // Inverted window drops both bounds instead of sending a 400.
    expect(parseActivityFilters({ from: "2000", to: "1000" }).from).toBeNull();
    expect(parseActivityFilters({ from: "2000", to: "1000" }).to).toBeNull();
    // Explicit bounds win over a conflicting range param.
    const withRange = parseActivityFilters({ range: "7d", from: "1000", to: "2000" });
    expect(withRange.range).toBe("");
    expect(withRange.from).toBe(1000);
  });

  it("omits defaults and empty values from the serialized URL", () => {
    expect(activityQueryString(clearActivityFilters())).toBe("");
    expect(activityHref(clearActivityFilters())).toBe("/activity");
    expect(
      activityQueryString({
        ...EMPTY_ACTIVITY_FILTERS,
        status: "",
        range: "",
        from: null,
        to: null,
        trigger: "",
        repo: "",
        daemon: "",
        reason: "",
        event: "",
        q: "",
      }),
    ).toBe("");
  });

  it("round-trips every filter through serialize -> parse", () => {
    const original = parseActivityFilters({
      status: "failed,queued",
      trigger: "fix",
      repo: "acme/widgets",
      daemon: "box-a",
      reason: "superseded_by_newer_push",
      q: "alpha 123",
      from: "1700000000000",
      to: "1700001000000",
    });
    const serialized = activityQueryString(original);
    expect(serialized).toContain("from=1700000000000");
    expect(serialized).toContain("to=1700001000000");
    expect(serialized).not.toContain("range=");
    expect(parseActivityFilters(new URLSearchParams(serialized))).toEqual(original);

    const preset = parseActivityFilters({ range: "7d", status: "running" });
    expect(activityQueryString(preset)).toBe("status=running&range=7d");
    expect(parseActivityFilters(new URLSearchParams(activityQueryString(preset)))).toEqual(preset);
    expect(activityHref(preset)).toBe("/activity?status=running&range=7d");
  });

  it("merges patches with presets and bounds mutually exclusive", () => {
    const withBounds = parseActivityFilters({ from: "1000", to: "2000", status: "failed" });
    const withPreset = applyActivityFilterPatch(withBounds, { range: "24h" });
    expect(withPreset.range).toBe("24h");
    expect(withPreset.from).toBeNull();
    expect(withPreset.to).toBeNull();
    expect(withPreset.status).toBe("failed");

    const boundsAgain = applyActivityFilterPatch(withPreset, { from: 5000 });
    expect(boundsAgain.range).toBe("");
    expect(boundsAgain.from).toBe(5000);

    const clearedFrom = applyActivityFilterPatch(withBounds, { from: null });
    expect(clearedFrom.from).toBeNull();
    expect(clearedFrom.to).toBe(2000);
  });

  it("computes the UTC day start for Home counter links", () => {
    const noon = Date.UTC(2026, 4, 17, 12, 34, 56);
    expect(utcDayStart(noon)).toBe(Date.UTC(2026, 4, 17, 0, 0, 0));
    expect(utcDayStart(Date.UTC(2026, 4, 17, 0, 0, 0))).toBe(Date.UTC(2026, 4, 17, 0, 0, 0));
  });
});
