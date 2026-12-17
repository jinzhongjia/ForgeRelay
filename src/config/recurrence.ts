import { z } from "zod";

const MAX_RULE_LENGTH = 2048;

// Limited RFC 5545 recurrence evaluator (issue #8).
//
// Design decision (recorded in paseo-hub-cloudflare-plan.md): ForgeRelay
// evaluates the supported RRULE subset itself instead of adding
// `rrule-temporal` + a Temporal polyfill. Temporal is not guaranteed in
// Cloudflare Workers, and adding a runtime dependency needs approval.
// Wall-clock <-> instant conversion uses `Intl.DateTimeFormat` with the
// recurrence's IANA timeZone (cached per zone), with explicit gap/fold
// handling: a wall time inside a DST gap is skipped and does not consume
// COUNT; a repeated wall time runs once at its earlier instant.

export interface Recurrence {
  /** Quoted local date-time without offset: YYYY-MM-DDTHH:MM:SS. */
  start: string;
  /** IANA timezone name. */
  timezone: string;
  /** One RRULE value without the `RRULE:` prefix. */
  rule: string;
}

/** Zod schema matching the authored recurrence fields (for config/tests). */
export const RecurrenceSchema = z
  .object({
    start: z.string().min(1),
    timezone: z.string().min(1),
    rule: z.string().min(1).max(MAX_RULE_LENGTH),
  })
  .strict()
  .superRefine((value, context) => {
    const error = validateRecurrence(value);
    if (error !== null) {
      context.addIssue({
        code: "custom",
        path: [
          /^start\b/u.test(error) ? "start" : /^timezone\b/u.test(error) ? "timezone" : "rule",
        ],
        message: error,
      });
    }
  });

export interface ParsedRecurrence extends Recurrence {
  readonly startInstant: number;
  readonly startWall: number;
  readonly frequency: Frequency;
  readonly interval: number;
  readonly count: number | null;
  readonly until: number | null;
  readonly bySecond: number[] | null;
  readonly byMinute: number[] | null;
  readonly byHour: number[] | null;
  readonly byDay: Array<{ weekday: number; ordinal: number | null }> | null;
  readonly byMonthDay: number[] | null;
  readonly byMonth: number[] | null;
  readonly bySetPos: number[] | null;
  readonly weekStart: number;
}

export type Frequency = "MINUTELY" | "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

const FREQUENCIES: ReadonlySet<string> = new Set([
  "MINUTELY",
  "HOURLY",
  "DAILY",
  "WEEKLY",
  "MONTHLY",
  "YEARLY",
]);

const WEEKDAY_CODES: Readonly<Record<string, number>> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const PART_NAMES: ReadonlySet<string> = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "BYSECOND",
  "BYMINUTE",
  "BYHOUR",
  "BYDAY",
  "BYMONTHDAY",
  "BYMONTH",
  "BYSETPOS",
  "WKST",
]);

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const MAX_PERIOD_ITERATIONS = 200_000;
const MAX_CANDIDATE_ITERATIONS = 200_000;
// Times one day may expand to (BYHOUR x BYMINUTE). Denser rules belong to
// FREQ=MINUTELY/HOURLY; the cap keeps one evaluation cheap in the single DO.
const MAX_TIMES_PER_DAY = 288;

// Rejected fields are named explicitly so the error explains the subset.
const UNSUPPORTED_PARTS: Readonly<Record<string, string>> = {
  BYYEARDAY: "BYYEARDAY is not supported.",
  BYWEEKNO: "BYWEEKNO is not supported.",
  SECONDLY: "FREQ=SECONDLY is not supported.",
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

export function isValidIanaTimezone(value: string): boolean {
  if (value.length === 0 || /^[+-]/u.test(value)) return false;
  try {
    formatterFor(value).resolvedOptions();
    return true;
  } catch {
    return false;
  }
}

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallNaive(wall: Wall): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

function naiveToWall(ms: number): Wall {
  const date = new Date(ms);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

function sameWall(left: Wall, right: Wall): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second
  );
}

function localWallAt(timezone: string, instantMs: number): Wall {
  const wholeSecond = instantMs - (((instantMs % MS_PER_SECOND) + MS_PER_SECOND) % MS_PER_SECOND);
  const parts = formatterFor(timezone).formatToParts(new Date(wholeSecond));
  const values: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  return {
    year: Number(values["year"]),
    month: Number(values["month"]),
    day: Number(values["day"]),
    hour: Number(values["hour"]),
    minute: Number(values["minute"]),
    second: Number(values["second"]),
  };
}

/** offset = local wall stamp - actual instant (in ms), whole seconds. */
function offsetAt(timezone: string, instantMs: number): number {
  const wholeSecond = instantMs - (((instantMs % MS_PER_SECOND) + MS_PER_SECOND) % MS_PER_SECOND);
  return wallNaive(localWallAt(timezone, wholeSecond)) - wholeSecond;
}

/**
 * Possible instants for a local wall time. Returns [] for a gap (nonexistent
 * wall time), one instant normally, or sorted candidates during a fold.
 */
function possibleInstants(timezone: string, wall: Wall): number[] {
  const naive = wallNaive(wall);
  const offsets = new Set<number>();
  for (const probe of [naive - 36 * MS_PER_HOUR, naive, naive + 36 * MS_PER_HOUR]) {
    offsets.add(offsetAt(timezone, probe));
  }
  const candidates: number[] = [];
  for (const offset of offsets) {
    const instant = naive - offset;
    if (sameWall(localWallAt(timezone, instant), wall) && !candidates.includes(instant)) {
      candidates.push(instant);
    }
  }
  candidates.sort((a, b) => a - b);
  return candidates;
}

/** Earlier instant for a wall time, or null when the wall time is in a gap. */
function resolveWall(timezone: string, wall: Wall): number | null {
  const instants = possibleInstants(timezone, wall);
  return instants.length === 0 ? null : (instants[0] as number);
}

/**
 * First valid local wall time at/after a gap containing `wall`. Finds the
 * timezone transition instant by binary search over offsets, so a whole
 * skipped day (Pacific/Apia 2011-12-30) jumps in one step.
 */
function wallAfterGap(timezone: string, wall: Wall): Wall {
  const naive = wallNaive(wall);
  const beforeOffset = offsetAt(timezone, naive - 48 * MS_PER_HOUR);
  const afterOffset = offsetAt(timezone, naive + 48 * MS_PER_HOUR);
  if (afterOffset <= beforeOffset) {
    // Unexpected shape; fall back to scanning minute by minute (bounded).
    for (let minute = 1; minute <= 48 * 60; minute += 1) {
      const candidate = naiveToWall(naive + minute * MS_PER_MINUTE);
      if (resolveWall(timezone, candidate) !== null) return candidate;
    }
    return naiveToWall(naive + MS_PER_MINUTE);
  }
  // The wall is in a forward jump. Local wall W would be at naive-beforeOffset
  // just after the transition and naive-afterOffset before it.
  let low = naive - afterOffset;
  let high = naive - beforeOffset;
  // Binary search for the first transition instant (second granularity).
  while (high - low > MS_PER_SECOND) {
    const mid = low + Math.floor((high - low) / 2 / MS_PER_SECOND) * MS_PER_SECOND;
    if (mid <= low) break;
    if (offsetAt(timezone, mid) === beforeOffset) low = mid;
    else high = mid;
  }
  return localWallAt(timezone, high);
}

function ceilDiv(value: number, divisor: number): number {
  return Math.ceil(value / divisor);
}

function parseIntegerPart(value: string, name: string): number {
  if (!/^[+-]?\d+$/u.test(value)) {
    throw new Error(`${name} must be an integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be an integer.`);
  return parsed;
}

function parseIntegerList(
  value: string,
  name: string,
  min: number,
  max: number,
  options: { nonzero?: boolean } = {},
): number[] {
  const items = value.split(",");
  if (items.length === 0 || items.some((item) => item === "")) {
    throw new Error(`Invalid ${name} value.`);
  }
  const result: number[] = [];
  for (const item of items) {
    const parsed = parseIntegerPart(item, name);
    if (parsed < min || parsed > max || (options.nonzero === true && parsed === 0)) {
      throw new Error(`Invalid ${name} value.`);
    }
    if (!result.includes(parsed)) result.push(parsed);
  }
  return result;
}

function parseStart(value: string): { wall: Wall; naive: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/u.exec(value);
  if (match === null) {
    throw new Error("start must be a local date-time YYYY-MM-DDTHH:MM:SS without offset.");
  }
  const wall: Wall = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6]),
  };
  if (wall.year < 1970 || wall.year > 2099) {
    throw new Error("start year must be between 1970 and 2099.");
  }
  if (wall.month < 1 || wall.month > 12) throw new Error("start has an invalid calendar date.");
  const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day));
  if (
    date.getUTCFullYear() !== wall.year ||
    date.getUTCMonth() !== wall.month - 1 ||
    date.getUTCDate() !== wall.day
  ) {
    throw new Error("start has an invalid calendar date.");
  }
  if (wall.hour > 23 || wall.minute > 59 || wall.second > 59) {
    throw new Error("start has an invalid time of day.");
  }
  return { wall, naive: wallNaive(wall) };
}

function parseUntil(value: string): number {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(value);
  if (match === null) {
    throw new Error("UNTIL must be a UTC date-time, such as 20261231T235959Z.");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new Error("UNTIL must be a valid UTC date-time, such as 20261231T235959Z.");
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function parseByDay(
  value: string,
  frequency: Frequency,
  hasByMonth: boolean,
): Array<{
  weekday: number;
  ordinal: number | null;
}> {
  const result: Array<{ weekday: number; ordinal: number | null }> = [];
  const items = value.split(",");
  if (items.length === 0 || items.some((item) => item === "")) {
    throw new Error("Invalid BYDAY value.");
  }
  for (const item of items) {
    const match = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/u.exec(item);
    if (match === null) throw new Error("Invalid BYDAY value.");
    const ordinalText = match[1];
    const ordinal = ordinalText === undefined ? null : parseIntegerPart(ordinalText, "BYDAY");
    if (ordinal !== null) {
      if (ordinal === 0 || Math.abs(ordinal) > 53) {
        throw new Error("BYDAY ordinals must be between -53 and 53.");
      }
      const allowed = frequency === "MONTHLY" || (frequency === "YEARLY" && hasByMonth);
      if (!allowed) {
        throw new Error(
          "BYDAY ordinals are only supported with FREQ=MONTHLY or FREQ=YEARLY with BYMONTH.",
        );
      }
    }
    const weekday = WEEKDAY_CODES[match[2] as string] as number;
    if (!result.some((entry) => entry.weekday === weekday && entry.ordinal === ordinal)) {
      result.push({ weekday, ordinal });
    }
  }
  return result;
}

/** Parse and validate a recurrence. Throws Error with a user-facing message. */
export function parseRecurrence(recurrence: Recurrence): ParsedRecurrence {
  if (recurrence.rule.length === 0 || recurrence.rule.length > MAX_RULE_LENGTH) {
    throw new Error(`rule must be between 1 and ${MAX_RULE_LENGTH} characters.`);
  }
  if (!isValidIanaTimezone(recurrence.timezone)) {
    throw new Error("timezone must be a valid IANA timezone name.");
  }
  const { wall: startWall, naive: startWallMs } = parseStart(recurrence.start);
  const startInstant = resolveWall(recurrence.timezone, startWall);
  // A start local time inside a DST gap has no instant of its own; the first
  // valid wall after the gap is the lower bound instead.
  const nextValidAfterStart =
    startInstant === null ? wallAfterGap(recurrence.timezone, startWall) : null;
  const startLowerBoundInstant =
    startInstant ??
    resolveWall(recurrence.timezone, nextValidAfterStart as Wall) ??
    wallNaive(nextValidAfterStart as Wall);

  const parts = new Map<string, string>();
  const rawParts = recurrence.rule.split(";");
  if (rawParts.some((part) => part === "")) {
    throw new Error("Use one RRULE with distinct, supported RFC 5545 fields.");
  }
  for (const part of rawParts) {
    const match = /^([A-Z]+)=([A-Z0-9,+-]+)$/u.exec(part);
    if (match === null) {
      if (recurrence.rule.includes("\n") || recurrence.rule.includes("RRULE:")) {
        throw new Error("Use one RRULE value without the RRULE: prefix or line breaks.");
      }
      throw new Error("Use one RRULE with distinct, supported RFC 5545 fields.");
    }
    const name = match[1] as string;
    const value = match[2] as string;
    if (UNSUPPORTED_PARTS[name] !== undefined) {
      throw new Error(UNSUPPORTED_PARTS[name] as string);
    }
    if (!PART_NAMES.has(name)) {
      throw new Error(`Unsupported RRULE field ${name}.`);
    }
    if (parts.has(name)) throw new Error(`Duplicate RRULE field ${name}.`);
    parts.set(name, value);
  }

  const frequencyText = parts.get("FREQ");
  if (frequencyText === undefined) throw new Error("FREQ is required.");
  if (UNSUPPORTED_PARTS[frequencyText] !== undefined) {
    throw new Error(UNSUPPORTED_PARTS[frequencyText] as string);
  }
  if (!FREQUENCIES.has(frequencyText)) {
    throw new Error(`Unsupported FREQ value ${frequencyText}.`);
  }
  const frequency = frequencyText as Frequency;

  let interval = 1;
  if (parts.has("INTERVAL")) {
    interval = parseIntegerList(parts.get("INTERVAL") as string, "INTERVAL", 1, 10000)[0] as number;
    if ((parts.get("INTERVAL") as string).includes(",")) {
      throw new Error("INTERVAL must be a single integer between 1 and 10000.");
    }
  }

  if (parts.has("COUNT") && parts.has("UNTIL")) {
    throw new Error("Use COUNT or UNTIL, not both.");
  }
  let count: number | null = null;
  if (parts.has("COUNT")) {
    const raw = parts.get("COUNT") as string;
    if (raw.includes(",")) throw new Error("COUNT must be between 1 and 10000.");
    count = parseIntegerList(raw, "COUNT", 1, 10000)[0] as number;
  }
  let until: number | null = null;
  if (parts.has("UNTIL")) until = parseUntil(parts.get("UNTIL") as string);

  let bySecond: number[] | null = null;
  if (parts.has("BYSECOND")) {
    const raw = parts.get("BYSECOND") as string;
    if (raw !== "0") {
      throw new Error("BYSECOND is not supported except the harmless BYSECOND=0.");
    }
    bySecond = [0];
  }
  const byMinute = parts.has("BYMINUTE")
    ? parseIntegerList(parts.get("BYMINUTE") as string, "BYMINUTE", 0, 59).sort((a, b) => a - b)
    : null;
  const byHour = parts.has("BYHOUR")
    ? parseIntegerList(parts.get("BYHOUR") as string, "BYHOUR", 0, 23).sort((a, b) => a - b)
    : null;
  const byMonthDay = parts.has("BYMONTHDAY")
    ? parseIntegerList(parts.get("BYMONTHDAY") as string, "BYMONTHDAY", -31, 31, {
        nonzero: true,
      }).sort((a, b) => a - b)
    : null;
  const byMonth = parts.has("BYMONTH")
    ? parseIntegerList(parts.get("BYMONTH") as string, "BYMONTH", 1, 12).sort((a, b) => a - b)
    : null;
  if (
    frequency !== "MINUTELY" &&
    frequency !== "HOURLY" &&
    (byHour?.length ?? 1) * (byMinute?.length ?? 1) > MAX_TIMES_PER_DAY
  ) {
    throw new Error(
      `BYHOUR and BYMINUTE expand to more than ${MAX_TIMES_PER_DAY} times a day; use FREQ=MINUTELY or FREQ=HOURLY.`,
    );
  }
  const bySetPos = parts.has("BYSETPOS")
    ? parseIntegerList(parts.get("BYSETPOS") as string, "BYSETPOS", -366, 366, {
        nonzero: true,
      }).sort((a, b) => a - b)
    : null;
  const byDay = parts.has("BYDAY")
    ? parseByDay(parts.get("BYDAY") as string, frequency, byMonth !== null)
    : null;

  if (bySetPos !== null) {
    if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(frequency)) {
      throw new Error("BYSETPOS is only supported with DAILY, WEEKLY, MONTHLY or YEARLY.");
    }
    const otherBy = [...parts.keys()].some(
      (name) =>
        name.startsWith("BY") &&
        name !== "BYSETPOS" &&
        !(name === "BYSECOND" && parts.get(name) === "0"),
    );
    if (!otherBy) {
      throw new Error("BYSETPOS requires another BY part.");
    }
  }

  let weekStart = 1; // MO
  if (parts.has("WKST")) {
    const code = parts.get("WKST") as string;
    const value = WEEKDAY_CODES[code];
    if (value === undefined) throw new Error("Invalid WKST value.");
    weekStart = value;
  }

  const parsed: ParsedRecurrence = {
    start: recurrence.start,
    timezone: recurrence.timezone,
    rule: recurrence.rule,
    startInstant: startLowerBoundInstant,
    startWall: startWallMs,
    frequency,
    interval,
    count,
    until,
    bySecond,
    byMinute,
    byHour,
    byDay,
    byMonthDay,
    byMonth,
    bySetPos,
    weekStart,
  };
  // Ensure the rule actually reaches an occurrence and no unsupported
  // field combinations slipped through. Throws on no reachable occurrence.
  if (checkReachable(parsed) === false) {
    throw new Error("Recurrence has no reachable occurrence.");
  }
  return parsed;
}

/** Validate a recurrence; returns null when valid, else a clear message. */
export function validateRecurrence(recurrence: Recurrence): string | null {
  try {
    parseRecurrence(recurrence);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid recurrence rule.";
  }
}

function checkReachable(rule: ParsedRecurrence): boolean {
  // Validate calendar/rule reachability from the anchor without relying on
  // COUNT/UNTIL. A no-match calendar search returns null after its bound.
  try {
    return firstReachableWall(rule) !== null;
  } catch (error) {
    if (error instanceof Error && error.message.includes("no reachable occurrence")) return false;
    throw error;
  }
}

function firstReachableWall(rule: ParsedRecurrence): number | null {
  let cursor = rule.startWall;
  for (let step = 0; step < MAX_CANDIDATE_ITERATIONS; step += 1) {
    const wallMs = nextWallAtOrAfter(rule, cursor, MAX_PERIOD_ITERATIONS);
    if (wallMs === null) return null;
    const wall = naiveToWall(wallMs);
    const instant = resolveWall(rule.timezone, wall);
    if (instant === null) {
      const nextValid = wallAfterGap(rule.timezone, wall);
      const nextWall = Math.max(wallMs + MS_PER_SECOND, wallNaive(nextValid));
      if (nextWall <= cursor) return null;
      cursor = nextWall;
      continue;
    }
    if (rule.until !== null && instant > rule.until) {
      // UNTIL before the first occurrence: no reachable occurrence.
      return null;
    }
    return wallMs;
  }
  return null;
}

// --- date arithmetic helpers -------------------------------------------------

function weekdayOfDayNumber(dayNumber: number): number {
  return new Date(dayNumber * MS_PER_DAY).getUTCDay();
}

function dayNumberFromDate(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

function dateFromDayNumber(dayNumber: number): { year: number; month: number; day: number } {
  const date = new Date(dayNumber * MS_PER_DAY);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekStartDay(dayNumber: number, weekStart: number): number {
  const weekday = weekdayOfDayNumber(dayNumber);
  return dayNumber - ((weekday - weekStart + 7) % 7);
}

function matchesMonthDay(day: number, dim: number, values: readonly number[]): boolean {
  for (const value of values) {
    const resolved = value > 0 ? value : dim + value + 1;
    if (resolved === day) return true;
  }
  return false;
}

function monthMatches(month: number, rule: ParsedRecurrence): boolean {
  return rule.byMonth === null || rule.byMonth.includes(month);
}

function monthDayCandidatesForMonth(
  year: number,
  month: number,
  rule: ParsedRecurrence,
  defaultsFromStartDay: number,
): number[] {
  const dim = daysInMonth(year, month);
  let candidates: Set<number> | null = null;
  if (rule.byMonthDay !== null) {
    const set = new Set<number>();
    for (const value of rule.byMonthDay) {
      const resolved = value > 0 ? value : dim + value + 1;
      if (resolved >= 1 && resolved <= dim) set.add(resolved);
    }
    candidates = set;
  }
  if (rule.byDay !== null) {
    const set = new Set<number>();
    for (const entry of rule.byDay) {
      if (entry.ordinal === null) {
        const firstWeekday = weekdayOfDayNumber(dayNumberFromDate(year, month, 1));
        const first = 1 + ((entry.weekday - firstWeekday + 7) % 7);
        for (let day = first; day <= dim; day += 7) set.add(day);
      } else if (entry.ordinal > 0) {
        const firstWeekday = weekdayOfDayNumber(dayNumberFromDate(year, month, 1));
        const day = 1 + ((entry.weekday - firstWeekday + 7) % 7) + (entry.ordinal - 1) * 7;
        if (day >= 1 && day <= dim) set.add(day);
      } else {
        const lastWeekday = weekdayOfDayNumber(dayNumberFromDate(year, month, dim));
        const base = dim - ((lastWeekday - entry.weekday + 7) % 7);
        const day = base + (entry.ordinal + 1) * 7;
        if (day >= 1 && day <= dim) set.add(day);
      }
    }
    if (candidates === null) candidates = set;
    else {
      const intersection = new Set<number>();
      for (const day of candidates) if (set.has(day)) intersection.add(day);
      candidates = intersection;
    }
  }
  if (candidates === null) {
    candidates = new Set<number>();
    if (defaultsFromStartDay >= 1 && defaultsFromStartDay <= dim) {
      candidates.add(defaultsFromStartDay);
    }
  }
  return [...candidates].sort((a, b) => a - b);
}

function timesForDay(
  dayNumber: number,
  rule: ParsedRecurrence,
  startWall: Wall,
  useByMinuteAsFilterOnly = false,
): number[] {
  const date = dateFromDayNumber(dayNumber);
  const hours = rule.byHour ?? (rule.frequency === "MINUTELY" ? [0] : [startWall.hour]);
  const minutes =
    useByMinuteAsFilterOnly && rule.byMinute !== null ? [0] : (rule.byMinute ?? [startWall.minute]);
  const seconds = rule.bySecond ?? [startWall.second];
  const result: number[] = [];
  for (const hour of hours) {
    for (const minute of minutes) {
      for (const second of seconds) {
        result.push(Date.UTC(date.year, date.month - 1, date.day, hour, minute, second));
      }
    }
  }
  result.sort((a, b) => a - b);
  return [...new Set(result)];
}

function applySetPos(values: number[], setPos: readonly number[] | null): number[] {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  if (setPos === null) return sorted;
  const selected: number[] = [];
  for (const position of setPos) {
    const index = position > 0 ? position - 1 : sorted.length + position;
    if (index >= 0 && index < sorted.length) selected.push(sorted[index] as number);
  }
  return [...new Set(selected)].sort((a, b) => a - b);
}

function nextAllowedMonthStart(year: number, month: number, byMonth: readonly number[]): number {
  const sorted = [...byMonth].sort((a, b) => a - b);
  for (const candidate of sorted) {
    if (candidate > month) return dayNumberFromDate(year, candidate, 1);
  }
  return dayNumberFromDate(year + 1, sorted[0] as number, 1);
}

function nextAllowedHourTarget(afterHourFloor: number, allowedHours: readonly number[]): number {
  const date = new Date(afterHourFloor);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hour = date.getUTCHours();
  const sorted = [...allowedHours].sort((a, b) => a - b);
  for (const candidate of sorted) {
    if (candidate > hour) {
      return Date.UTC(year, month - 1, day, candidate, 0, 0);
    }
  }
  return Date.UTC(year, month - 1, day + 1, sorted[0] as number, 0, 0);
}

function nextAllowedMinuteTarget(
  afterMinuteFloor: number,
  allowedMinutes: readonly number[],
): number {
  const date = new Date(afterMinuteFloor);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  const sorted = [...allowedMinutes].sort((a, b) => a - b);
  for (const candidate of sorted) {
    if (candidate > minute) {
      return Date.UTC(year, month - 1, day, hour, candidate, 0);
    }
  }
  return Date.UTC(year, month - 1, day, hour + 1, sorted[0] as number, 0);
}

// The last expanded period of a rule: walking a finite rule asks for the same
// month or year many times in a row.
const periodCache = new WeakMap<ParsedRecurrence, { key: number; selected: number[] }>();

function periodOccurrences(
  rule: ParsedRecurrence,
  key: number,
  expand: () => number[],
): readonly number[] {
  const cached = periodCache.get(rule);
  if (cached !== undefined && cached.key === key) return cached.selected;
  // BYSETPOS selects from the complete period, before any cursor applies.
  const selected = applySetPos(expand(), rule.bySetPos);
  periodCache.set(rule, { key, selected });
  return selected;
}

/** First value of a sorted list at or after `cursor`. */
function firstAtOrAfter(values: readonly number[], cursor: number): number | undefined {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((values[mid] as number) < cursor) low = mid + 1;
    else high = mid;
  }
  return values[low];
}

/** Candidate wall times of one day of a DAILY rule, before BYSETPOS. */
function dayCandidates(rule: ParsedRecurrence, dayNumber: number): number[] {
  const date = dateFromDayNumber(dayNumber);
  if (
    !monthMatches(date.month, rule) ||
    (rule.byMonthDay !== null &&
      !matchesMonthDay(date.day, daysInMonth(date.year, date.month), rule.byMonthDay)) ||
    (rule.byDay !== null &&
      !rule.byDay.some((entry) => entry.weekday === weekdayOfDayNumber(dayNumber)))
  ) {
    return [];
  }
  return timesForDay(dayNumber, rule, naiveToWall(rule.startWall));
}

interface EvaluationRule {
  rule: ParsedRecurrence;
  startWall: Wall;
  startWallMs: number;
}

function compileForEvaluation(rule: ParsedRecurrence): EvaluationRule {
  return {
    rule,
    startWall: naiveToWall(rule.startWall),
    startWallMs: rule.startWall,
  };
}

function floorWallSecond(wall: Wall): number {
  return wallNaive(wall);
}

/**
 * Next wall-clock occurrence at or after `cursorMs` (naive wall stamp),
 * ignoring COUNT/UNTIL and timezone validity. Returns null when the rule
 * has no calendar occurrence in the bounded search (caller rejects).
 */
function nextWallAtOrAfter(
  rule: ParsedRecurrence,
  cursorMs: number,
  maxPeriods = MAX_PERIOD_ITERATIONS,
): number | null {
  const evaluation = compileForEvaluation(rule);
  const cursor = Math.max(cursorMs, rule.startWall);
  const startWall = evaluation.startWall;

  if (rule.frequency === "MINUTELY" || rule.frequency === "HOURLY") {
    return nextSubDailyWall(rule, cursor, startWall, maxPeriods);
  }
  if (rule.frequency === "DAILY") {
    const stepDays = rule.interval;
    const startDay = dayNumberFromDate(startWall.year, startWall.month, startWall.day);
    let dayNumber =
      startDay +
      Math.max(0, ceilDiv(Math.floor(cursor / MS_PER_DAY) - startDay, stepDays)) * stepDays;
    for (let periods = 0; periods < maxPeriods; periods += 1) {
      if (dayNumber < startDay) dayNumber = startDay;
      const date = dateFromDayNumber(dayNumber);
      if (!monthMatches(date.month, rule)) {
        const target = nextAllowedMonthStart(
          date.year,
          date.month,
          rule.byMonth as readonly number[],
        );
        const stepIndex = Math.max(1, ceilDiv(target - startDay, stepDays));
        const nextDay = startDay + stepIndex * stepDays;
        if (nextDay <= dayNumber) dayNumber += stepDays;
        else dayNumber = nextDay;
        continue;
      }
      const day = dayNumber;
      const found = firstAtOrAfter(
        periodOccurrences(rule, day, () => dayCandidates(rule, day)),
        cursor,
      );
      if (found !== undefined) return found;
      dayNumber += stepDays;
    }
    return null;
  }
  if (rule.frequency === "WEEKLY") {
    const startDay = dayNumberFromDate(startWall.year, startWall.month, startWall.day);
    const startWeek = weekStartDay(startDay, rule.weekStart);
    const cursorDay = Math.floor(cursor / MS_PER_DAY);
    const cursorWeek = weekStartDay(cursorDay, rule.weekStart);
    let weekOffset =
      Math.max(0, Math.floor((cursorWeek - startWeek) / 7 / rule.interval)) * rule.interval;
    for (let periods = 0; periods < maxPeriods; periods += 1) {
      const weekStart = startWeek + weekOffset * 7;
      const periodCandidatesList: number[] = [];
      for (let offset = 0; offset < 7; offset += 1) {
        const day = weekStart + offset;
        const date = dateFromDayNumber(day);
        if (!monthMatches(date.month, rule)) continue;
        const dim = daysInMonth(date.year, date.month);
        if (rule.byMonthDay !== null && !matchesMonthDay(date.day, dim, rule.byMonthDay)) {
          continue;
        }
        if (rule.byDay !== null) {
          const weekday = weekdayOfDayNumber(day);
          if (!rule.byDay.some((entry) => entry.weekday === weekday)) continue;
        } else if (weekdayOfDayNumber(day) !== weekdayOfDayNumber(startDay)) {
          continue;
        }
        const times = timesForDay(day, rule, startWall);
        periodCandidatesList.push(...times);
      }
      const found = firstAtOrAfter(applySetPos(periodCandidatesList, rule.bySetPos), cursor);
      if (found !== undefined) return found;
      weekOffset += rule.interval;
    }
    return null;
  }
  if (rule.frequency === "MONTHLY") {
    const startAbsMonth = startWall.year * 12 + (startWall.month - 1);
    const cursorDate = naiveToWall(Math.floor(cursor / MS_PER_DAY) * MS_PER_DAY);
    const cursorAbsMonth = cursorDate.year * 12 + (cursorDate.month - 1);
    let k = Math.max(0, Math.floor((cursorAbsMonth - startAbsMonth) / rule.interval));
    for (let periods = 0; periods < maxPeriods; periods += 1) {
      const absMonth = startAbsMonth + k * rule.interval;
      const year = Math.floor(absMonth / 12);
      const month = (absMonth % 12) + 1;
      if (rule.byMonth !== null && !rule.byMonth.includes(month)) {
        const targetMonthYear = year;
        let targetMonth = month + 1;
        let targetYear = targetMonthYear;
        while (!rule.byMonth.includes(((targetMonth - 1) % 12) + 1)) {
          targetMonth += 1;
          if (targetMonth > 12) {
            targetMonth = 1;
            targetYear += 1;
          }
          if (targetYear > targetMonthYear + 12) break;
        }
        const targetAbs = targetYear * 12 + (targetMonth - 1);
        k = Math.max(1, ceilDiv(targetAbs - startAbsMonth, rule.interval));
        if (startAbsMonth + k * rule.interval <= absMonth) k += 1;
        continue;
      }
      if (year < 1900) {
        k += 1;
        continue;
      }
      const selected = periodOccurrences(rule, absMonth, () =>
        monthDayCandidatesForMonth(year, month, rule, startWall.day).flatMap((day) =>
          timesForDay(dayNumberFromDate(year, month, day), rule, startWall),
        ),
      );
      const found = firstAtOrAfter(selected, cursor);
      if (found !== undefined) return found;
      k += 1;
    }
    return null;
  }
  // YEARLY
  const startYear = startWall.year;
  const cursorYear = naiveToWall(Math.floor(cursor / MS_PER_DAY) * MS_PER_DAY).year;
  let k = Math.max(0, Math.floor((cursorYear - startYear) / rule.interval));
  // RFC 5545: without BYMONTH, BYDAY and BYMONTHDAY expand over the whole
  // year; only a rule without any day part stays in the anchor's month.
  const months =
    rule.byMonth ??
    (rule.byDay !== null || rule.byMonthDay !== null
      ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
      : [startWall.month]);
  for (let periods = 0; periods < maxPeriods; periods += 1) {
    const year = startYear + k * rule.interval;
    if (year > 9999) return null;
    const selected = periodOccurrences(rule, year, () =>
      months.flatMap((month) =>
        monthDayCandidatesForMonth(year, month, rule, startWall.day).flatMap((day) =>
          timesForDay(dayNumberFromDate(year, month, day), rule, startWall),
        ),
      ),
    );
    const found = firstAtOrAfter(selected, cursor);
    if (found !== undefined) return found;
    k += 1;
  }
  return null;
}

function nextSubDailyWall(
  rule: ParsedRecurrence,
  cursor: number,
  startWall: Wall,
  maxPeriods: number,
): number | null {
  const isHourly = rule.frequency === "HOURLY";
  const stepMs = (isHourly ? MS_PER_HOUR : MS_PER_MINUTE) * rule.interval;
  const anchor = Date.UTC(
    startWall.year,
    startWall.month - 1,
    startWall.day,
    startWall.hour,
    isHourly ? 0 : startWall.minute,
    0,
  );
  const cursorFloor = cursor - (((cursor % stepMs) + stepMs) % stepMs);
  // Anchor alignment: the first candidate period is at or after `anchor`;
  // derive k from the cursor quickly (no walking from start).
  let k = Math.max(0, Math.floor((cursorFloor - anchor) / stepMs));
  for (let periods = 0; periods < maxPeriods; periods += 1) {
    const periodStart = anchor + k * stepMs;
    const date = new Date(periodStart);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const hour = date.getUTCHours();
    const minute = date.getUTCMinutes();
    const dayNumber = dayNumberFromDate(year, month, day);
    if (!monthMatches(month, rule)) {
      const target = nextAllowedMonthStart(year, month, rule.byMonth as readonly number[]);
      const targetStart = target * MS_PER_DAY;
      k = Math.max(k + 1, ceilDiv(targetStart - anchor, stepMs));
      continue;
    }
    const dim = daysInMonth(year, month);
    if (
      (rule.byMonthDay !== null && !matchesMonthDay(day, dim, rule.byMonthDay)) ||
      (rule.byDay !== null &&
        !rule.byDay.some((entry) => entry.weekday === weekdayOfDayNumber(dayNumber)))
    ) {
      const targetDay = dayNumber + 1;
      k = Math.max(k + 1, ceilDiv(targetDay * MS_PER_DAY - anchor, stepMs));
      continue;
    }
    if (rule.byHour !== null && !rule.byHour.includes(hour)) {
      const target = nextAllowedHourTarget(Date.UTC(year, month - 1, day, hour, 0, 0), rule.byHour);
      k = Math.max(k + 1, ceilDiv(target - anchor, stepMs));
      continue;
    }
    if (!isHourly && rule.byMinute !== null && !rule.byMinute.includes(minute)) {
      const target = nextAllowedMinuteTarget(
        Date.UTC(year, month - 1, day, hour, minute, 0),
        rule.byMinute,
      );
      k = Math.max(k + 1, ceilDiv(target - anchor, stepMs));
      continue;
    }
    if (isHourly) {
      const minutes = rule.byMinute ?? [startWall.minute];
      const seconds = rule.bySecond ?? [startWall.second];
      const selected = applySetPos(
        minutes
          .flatMap((m) => seconds.map((s) => Date.UTC(year, month - 1, day, hour, m, s)))
          .filter((wallMs) => wallMs >= cursor),
        null,
      );
      if (selected.length > 0) return selected[0] as number;
    } else {
      const seconds = rule.bySecond ?? [startWall.second];
      const selected = seconds
        .map((second) => Date.UTC(year, month - 1, day, hour, minute, second))
        .filter((wallMs) => wallMs >= cursor);
      if (selected.length > 0) return selected[0] as number;
    }
    k += 1;
  }
  return null;
}

/**
 * Next occurrence strictly after `afterMs`, as epoch milliseconds, or null
 * when the rule is exhausted (COUNT/UNTIL) or has no reachable occurrence.
 */
export function nextOccurrence(recurrence: Recurrence, afterMs: number): number | null {
  const rule = parseRecurrence(recurrence);
  return nextOccurrenceParsed(rule, afterMs);
}

/** Same as nextOccurrence for an already-parsed recurrence (avoids re-validating). */
export function nextOccurrenceParsed(rule: ParsedRecurrence, afterMs: number): number | null {
  if (rule.count === null) {
    if (rule.until !== null && afterMs >= rule.until) return null;
    const afterWall = localWallAt(rule.timezone, afterMs);
    const afterWallMs = floorWallSecond(afterWall);
    let cursor = Math.max(rule.startWall, afterWallMs);
    for (let iterations = 0; iterations < MAX_CANDIDATE_ITERATIONS; iterations += 1) {
      const wallMs = nextWallAtOrAfter(rule, cursor);
      if (wallMs === null) return null;
      const wall = naiveToWall(wallMs);
      const instant = resolveWall(rule.timezone, wall);
      if (instant === null) {
        const nextValid = wallAfterGap(rule.timezone, wall);
        const nextCursor = Math.max(wallMs + MS_PER_SECOND, wallNaive(nextValid));
        if (nextCursor <= cursor) {
          cursor = wallMs + MS_PER_SECOND;
        } else {
          cursor = nextCursor;
        }
        continue;
      }
      if (instant < rule.startInstant) {
        cursor = wallMs + MS_PER_SECOND;
        continue;
      }
      if (rule.until !== null && instant > rule.until) return null;
      if (instant > afterMs) return instant;
      cursor = wallMs + MS_PER_SECOND;
    }
    throw new Error("Recurrence exceeds the evaluation limit.");
  }

  // COUNT: walk from the anchor counting valid wall occurrences (including
  // occurrences before `afterMs`); gaps do not consume COUNT.
  let cursor = rule.startWall;
  let counted = 0;
  for (let iterations = 0; iterations < MAX_CANDIDATE_ITERATIONS; iterations += 1) {
    const wallMs = nextWallAtOrAfter(rule, cursor);
    if (wallMs === null) return null;
    const wall = naiveToWall(wallMs);
    const instant = resolveWall(rule.timezone, wall);
    if (instant === null) {
      const nextValid = wallAfterGap(rule.timezone, wall);
      const nextCursor = Math.max(wallMs + MS_PER_SECOND, wallNaive(nextValid));
      if (nextCursor <= cursor) cursor = wallMs + MS_PER_SECOND;
      else cursor = nextCursor;
      continue;
    }
    if (instant < rule.startInstant) {
      cursor = wallMs + MS_PER_SECOND;
      continue;
    }
    counted += 1;
    if (counted > rule.count) return null;
    if (rule.until !== null && instant > rule.until) return null;
    if (instant > afterMs) return instant;
    cursor = wallMs + MS_PER_SECOND;
  }
  throw new Error("Recurrence exceeds the evaluation limit.");
}

/** Canonical recurrence string used for stable recurrence_key hashing. */
export function canonicalRecurrence(recurrence: Recurrence): string {
  return JSON.stringify([recurrence.start, recurrence.timezone, recurrence.rule]);
}
