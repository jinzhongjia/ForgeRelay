// Pure HTTP failure classification and retry-timing parsing. These helpers
// know HTTP semantics, but nothing about GitHub URLs, fetch, or the clock.

import type { FailureKind } from "./index";

/**
 * Lower bounds on a later retry. `retryAfterMs` is relative (Retry-After
 * delta-seconds); `retryAtMs` is absolute epoch ms (HTTP-date or a rate-limit
 * reset timestamp). Keeping both avoids reading the clock while parsing.
 */
export interface RetryTiming {
  retryAfterMs?: number;
  retryAtMs?: number;
}

const MAX_SAFE_EPOCH_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

const MONTH_INDEX = new Map([
  ["Jan", 0],
  ["Feb", 1],
  ["Mar", 2],
  ["Apr", 3],
  ["May", 4],
  ["Jun", 5],
  ["Jul", 6],
  ["Aug", 7],
  ["Sep", 8],
  ["Oct", 9],
  ["Nov", 10],
  ["Dec", 11],
]);

const SHORT_WEEKDAY_INDEX = new Map([
  ["Sun", 0],
  ["Mon", 1],
  ["Tue", 2],
  ["Wed", 3],
  ["Thu", 4],
  ["Fri", 5],
  ["Sat", 6],
]);

const LONG_WEEKDAY_SHORT = new Map([
  ["Sunday", "Sun"],
  ["Monday", "Mon"],
  ["Tuesday", "Tue"],
  ["Wednesday", "Wed"],
  ["Thursday", "Thu"],
  ["Friday", "Fri"],
  ["Saturday", "Sat"],
]);

const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/u;
const RFC850_DATE =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/u;
const ASCTIME_DATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: (\d)|(\d{2})) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/u;

function utcMsStrict(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  // Build through the mutating setters rather than Date.UTC: Date.UTC maps
  // years 0..99 to 19xx before we can validate them, which would reject the
  // valid leap day in year 0000. Round-trip validation below rejects any
  // normalization performed for impossible dates/times.
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  const valid =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  if (!valid) return undefined;
  const ms = date.getTime();
  return Number.isFinite(ms) && Math.abs(ms) <= Number.MAX_SAFE_INTEGER ? ms : undefined;
}

/**
 * Strict HTTP-date parser: IMF-fixdate plus the two obsolete formats.
 * `nowMs` is required only for RFC 850 two-digit years because RFC 9110
 * resolves them relative to the recipient's current year.
 */
export function parseHttpDate(value: string, nowMs?: number): number | undefined {
  let weekday: string | undefined;
  let day: number;
  let monthName: string;
  let year: number;
  let hour: number;
  let minute: number;
  let second: number;

  let match = IMF_FIXDATE.exec(value);
  if (match !== null) {
    weekday = match[1];
    day = Number(match[2]);
    monthName = match[3] as string;
    year = Number(match[4]);
    hour = Number(match[5]);
    minute = Number(match[6]);
    second = Number(match[7]);
  } else {
    match = RFC850_DATE.exec(value);
    if (match !== null) {
      weekday = LONG_WEEKDAY_SHORT.get(match[1] as string);
      day = Number(match[2]);
      monthName = match[3] as string;
      const shortYear = Number(match[4]);
      // RFC 9110 obs-date rule: a two-digit year that would be more than
      // 50 years in the future means the most recent past year with the
      // same final digits. This is deliberately clock-dependent, so the
      // clock is an explicit parser input rather than a hidden global.
      if (nowMs === undefined || !Number.isFinite(nowMs)) return undefined;
      const currentYear = new Date(nowMs).getUTCFullYear();
      const currentCentury = Math.floor(currentYear / 100) * 100;
      year = currentCentury + shortYear;
      if (year - currentYear > 50) year -= 100;
      hour = Number(match[5]);
      minute = Number(match[6]);
      second = Number(match[7]);
    } else {
      match = ASCTIME_DATE.exec(value);
      if (match === null) return undefined;
      weekday = match[1];
      monthName = match[2] as string;
      day = Number(match[3] ?? match[4]);
      hour = Number(match[5]);
      minute = Number(match[6]);
      second = Number(match[7]);
      year = Number(match[8]);
    }
  }

  const month = MONTH_INDEX.get(monthName);
  const expectedWeekday = weekday === undefined ? undefined : SHORT_WEEKDAY_INDEX.get(weekday);
  if (month === undefined || expectedWeekday === undefined) return undefined;
  const ms = utcMsStrict(year, month, day, hour, minute, second);
  if (ms === undefined) return undefined;
  return new Date(ms).getUTCDay() === expectedWeekday ? ms : undefined;
}

function secondsTextToMs(text: string): number | undefined {
  if (!/^\d+$/u.test(text)) return undefined;
  const seconds = Number(text);
  if (!Number.isSafeInteger(seconds) || seconds > MAX_SAFE_EPOCH_SECONDS) return undefined;
  return seconds * 1000;
}

/** Parse Retry-After as either delta-seconds or HTTP-date. Invalid input is empty. */
export function parseRetryAfterHeader(
  value: string | null | undefined,
  nowMs?: number,
): RetryTiming {
  if (value === null || value === undefined) return {};
  const text = value.trim();
  if (text === "") return {};
  const deltaMs = secondsTextToMs(text);
  if (deltaMs !== undefined) return { retryAfterMs: deltaMs };
  const parsed = parseHttpDate(text, nowMs);
  if (parsed === undefined) return {};
  return { retryAtMs: Math.max(0, parsed) };
}

/** Parse x-ratelimit-reset, which GitHub defines as epoch seconds. */
export function parseRateLimitResetHeader(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  return secondsTextToMs(value.trim());
}

/** Parse x-ratelimit-remaining; only a non-negative safe integer is valid. */
export function parseRateLimitRemainingHeader(
  value: string | null | undefined,
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (!/^\d+$/u.test(text)) return undefined;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Combine independent lower bounds. For one dimension the earliest time that
 * satisfies all constraints is their maximum; relative and absolute bounds
 * stay separate until retryAdvice receives `now`.
 */
export function mergeRetryTiming(...timings: readonly RetryTiming[]): RetryTiming {
  let retryAfterMs: number | undefined;
  let retryAtMs: number | undefined;
  const validMs = (value: number | undefined): value is number =>
    value !== undefined &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER;
  for (const timing of timings) {
    if (validMs(timing.retryAfterMs)) {
      retryAfterMs = Math.max(retryAfterMs ?? 0, timing.retryAfterMs);
    }
    if (validMs(timing.retryAtMs)) {
      retryAtMs = Math.max(retryAtMs ?? 0, timing.retryAtMs);
    }
  }
  const out: RetryTiming = {};
  if (retryAfterMs !== undefined) out.retryAfterMs = retryAfterMs;
  if (retryAtMs !== undefined) out.retryAtMs = retryAtMs;
  return out;
}

/**
 * HTTP status mapping from the issue's failure table. `rateLimitSignal` is
 * the caller's evidence that a 403 carries rate-limit characteristics; a
 * bare x-ratelimit-reset header is not such evidence because GitHub sends it
 * on ordinary responses too.
 */
export function classifyHttpStatus(
  status: number,
  rateLimitSignal = false,
): FailureKind | undefined {
  if (!Number.isInteger(status) || status < 400) return undefined;
  if (status === 429 || (status === 403 && rateLimitSignal)) return "rateLimited";
  if (status === 401) return "authentication";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "notFound";
  if (status === 409) return "conflict";
  if (status >= 500) return "upstreamUnavailable";
  return "validation";
}
