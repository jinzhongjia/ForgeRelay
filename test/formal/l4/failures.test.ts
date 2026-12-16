import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  FAILURE_KINDS,
  UpstreamFailure,
  classifyHttpStatus,
  isPermanentFailureKind,
  retryAdvice,
  retryDelayMs,
  type FailureKind,
} from "../../../src/failures";
import {
  parseHttpDate,
  parseRateLimitResetHeader,
  parseRetryAfterHeader,
} from "../../../src/failures/http";

// L4.4 — Unified failure taxonomy (issue #22).
// Machine-checked properties over the REAL implementation:
//   F1 (status table)  every integer status in the branch quotient
//       [-2,1000] plus outer extremes, times both 403 rate-limit signal
//       values, matches the issue's classification table exactly.
//   F2 (403 split)     403+signal is rateLimited; 403+no-signal is forbidden.
//   F3 (retry lattice) retryDelayMs equals the mathematical maximum of the
//       relative bound and max(0, absolute-now) on a boundary-complete
//       lattice of safe millisecond values, including absence, and is never
//       negative/NaN/infinite.
//   F4 (permanence)    the ten kinds partition exactly into the permanent
//       set and the retryable set required by the issue.
//   F5 (HTTP-date)     every valid IMF-fixdate date in the complete accepted
//       four-digit year domain (3,652,425 cases) round-trips exactly; every
//       second in a day round-trips exactly; wrong weekdays and invalid
//       calendar or clock values are rejected.
//   F6 (totality)      arbitrary strings never make the header parsers
//       produce negative, NaN, or infinite timing values.
// The calendar loop is exhaustive over the complete accepted year domain and
// the clock loop over the finite seconds-in-day domain; the integer-status
// loop is exhaustive over the finite quotient induced by
// the comparison branches, with representatives outside both ends.

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function specStatus(status: number, rateLimitSignal: boolean): FailureKind | undefined {
  if (!Number.isFinite(status) || status < 400) return undefined;
  if (status === 429 || (status === 403 && rateLimitSignal)) return "rateLimited";
  if (status === 401) return "authentication";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "notFound";
  if (status === 409) return "conflict";
  if (status >= 500) return "upstreamUnavailable";
  return "validation";
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[month] as number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function exactUtcMs(year: number, month: number, day: number): number {
  // Date.UTC maps years 0..99 to 19xx; the mutating setter does not.
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(8, 49, 37, 0);
  return date.getTime();
}

describe("L4.4 failure taxonomy and retry arithmetic", () => {
  it("F1/F2: the HTTP status table holds on the exhaustive branch quotient", () => {
    const statuses: number[] = [];
    for (let status = -2; status <= 1000; status += 1) statuses.push(status);
    statuses.push(Number.MIN_SAFE_INTEGER, -1_000_000, 1_000_000, MAX_SAFE);
    let checked = 0;
    const mismatches: string[] = [];
    for (const status of statuses) {
      for (const signal of [false, true]) {
        checked += 1;
        const actual = classifyHttpStatus(status, signal);
        const expected = specStatus(status, signal);
        if (actual !== expected) {
          mismatches.push(`${status}/${signal}: got ${actual}, want ${expected}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(checked).toBe((1003 + 4) * 2);
    expect(classifyHttpStatus(403, true)).toBe("rateLimited");
    expect(classifyHttpStatus(403, false)).toBe("forbidden");
    expect(classifyHttpStatus(403.5, true)).toBeUndefined();
  });

  it("F3: retry delay is exactly the maximum independent lower bound on the boundary lattice", () => {
    const values = [0, 1, 999, 1000, 60_000, MAX_SAFE - 1, MAX_SAFE];
    const optional = [...values, undefined];
    const mismatches: string[] = [];
    let checked = 0;
    for (const now of values) {
      for (const relative of optional) {
        for (const absolute of optional) {
          checked += 1;
          const error: Record<string, number> = {};
          if (relative !== undefined) error["retryAfterMs"] = relative;
          if (absolute !== undefined) error["retryAtMs"] = absolute;
          const actual = retryDelayMs(error, now);
          const expected = Math.max(relative ?? 0, absolute === undefined ? 0 : absolute - now, 0);
          if (actual !== expected || actual < 0 || !Number.isFinite(actual)) {
            mismatches.push(
              `now=${now} rel=${relative} abs=${absolute}: ${actual}, want ${expected}`,
            );
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(checked).toBe(7 * 8 * 8);
  });

  it("F3-invalid: invalid timing metadata and clocks still produce finite non-negative advice", () => {
    fc.assert(
      fc.property(fc.float(), fc.float(), fc.float(), (relative, absolute, now) => {
        const delay = retryDelayMs({ retryAfterMs: relative, retryAtMs: absolute }, now);
        expect(Number.isFinite(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(Number.isInteger(delay)).toBe(true);
      }),
      { seed: 20261216, numRuns: 2_000 },
    );
    for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      expect(retryDelayMs({ retryAfterMs: bad, retryAtMs: bad }, bad)).toBe(0);
    }
    expect(retryDelayMs({ retryAfterMs: 1.5, retryAtMs: 2_000.5 }, 1_000)).toBe(0);
  });

  it("F4: the failure kinds partition exactly into permanent and retryable advice", () => {
    expect([...FAILURE_KINDS]).toEqual([
      "rateLimited",
      "network",
      "timeout",
      "upstreamUnavailable",
      "authentication",
      "forbidden",
      "notFound",
      "conflict",
      "validation",
      "internal",
    ]);
    const permanent = new Set([
      "authentication",
      "forbidden",
      "notFound",
      "conflict",
      "validation",
    ]);
    for (const kind of FAILURE_KINDS) {
      expect(isPermanentFailureKind(kind)).toBe(permanent.has(kind));
      const advice = retryAdvice(new UpstreamFailure("x", kind), 10_000);
      expect(advice.retryable).toBe(!permanent.has(kind));
    }
  });

  it("F5: every IMF-fixdate day in the accepted year domain round-trips exactly", () => {
    const mismatches: string[] = [];
    let checked = 0;
    for (let year = 0; year < 10_000; year += 1) {
      for (let month = 0; month < 12; month += 1) {
        for (let day = 1; day <= daysInMonth(year, month); day += 1) {
          checked += 1;
          const ms = exactUtcMs(year, month, day);
          const weekday = WEEKDAYS[new Date(ms).getUTCDay()] as string;
          const text = `${weekday}, ${pad2(day)} ${MONTHS[month]} ${String(year).padStart(4, "0")} 08:49:37 GMT`;
          if (parseHttpDate(text) !== ms) mismatches.push(text);
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(checked).toBe(3_652_425);
  }, 30_000);

  it("F5: every second in a day round-trips exactly, and invalid dates/times are rejected", () => {
    const base = Date.UTC(2099, 9, 21, 0, 0, 0); // Wednesday
    const mismatches: string[] = [];
    let checked = 0;
    for (let secondOfDay = 0; secondOfDay < 86_400; secondOfDay += 1) {
      checked += 1;
      const hour = Math.floor(secondOfDay / 3600);
      const minute = Math.floor((secondOfDay % 3600) / 60);
      const second = secondOfDay % 60;
      const text = `Wed, 21 Oct 2099 ${pad2(hour)}:${pad2(minute)}:${pad2(second)} GMT`;
      if (parseHttpDate(text) !== base + secondOfDay * 1000) mismatches.push(text);
    }
    expect(mismatches).toEqual([]);
    expect(checked).toBe(86_400);

    expect(parseHttpDate("Thu, 21 Oct 2099 07:28:00 GMT")).toBeUndefined();
    expect(parseHttpDate("Wed, 30 Feb 2099 07:28:00 GMT")).toBeUndefined();
    expect(parseHttpDate("Wed, 29 Feb 2099 07:28:00 GMT")).toBeUndefined();
    expect(parseHttpDate("Wed, 21 Oct 2099 24:00:00 GMT")).toBeUndefined();
    expect(parseHttpDate("Wed, 21 Oct 2099 07:60:00 GMT")).toBeUndefined();
    expect(parseHttpDate("Wed, 21 Oct 2099 07:28:60 GMT")).toBeUndefined();
    const rfc850Now = Date.UTC(2026, 0, 1);
    expect(parseHttpDate("Sunday, 06-Nov-94 08:49:37 GMT", rfc850Now)).toBe(
      Date.UTC(1994, 10, 6, 8, 49, 37),
    );
    expect(parseHttpDate("Friday, 01-Jan-49 00:00:00 GMT", rfc850Now)).toBe(
      Date.UTC(2049, 0, 1, 0, 0, 0),
    );
    expect(parseHttpDate("Friday, 06-Nov-76 08:49:37 GMT", rfc850Now)).toBe(
      Date.UTC(2076, 10, 6, 8, 49, 37),
    );
    expect(parseHttpDate("Sunday, 06-Nov-77 08:49:37 GMT", rfc850Now)).toBe(
      Date.UTC(1977, 10, 6, 8, 49, 37),
    );
    expect(parseHttpDate("Sunday, 06-Nov-94 08:49:37 GMT")).toBeUndefined();
    expect(parseHttpDate("Sun Nov  6 08:49:37 1994")).toBe(Date.UTC(1994, 10, 6, 8, 49, 37));
    expect(parseHttpDate("Tue, 29 Feb 0000 08:49:37 GMT")).toBe(-62_162_089_823_000);
  });

  it("F6: arbitrary strings never produce negative, NaN, or infinite parsed timing", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (retryAfter, reset) => {
        const parsed = parseRetryAfterHeader(retryAfter);
        for (const value of [parsed.retryAfterMs, parsed.retryAtMs]) {
          if (value !== undefined) {
            expect(Number.isFinite(value)).toBe(true);
            expect(value).toBeGreaterThanOrEqual(0);
          }
        }
        const resetMs = parseRateLimitResetHeader(reset);
        if (resetMs !== undefined) {
          expect(Number.isFinite(resetMs)).toBe(true);
          expect(resetMs).toBeGreaterThanOrEqual(0);
        }
      }),
      { seed: 20261216, numRuns: 3_000 },
    );
  });
});
