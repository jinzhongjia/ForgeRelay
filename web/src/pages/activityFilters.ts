import { RUN_STATUSES } from "../ui/status";

// Activity's URL query is its single source of truth. This pure module
// parses an incoming query into a normalized filter shape, serializes it
// back with defaults omitted, and builds Activity links for other pages
// (Home counters). Invalid values are dropped so a stale bookmark still
// opens; the backend still validates every request strictly.
//
// The pagination cursor is deliberately NOT part of this module: it is
// transient state and is never written into the URL.

export const ACTIVITY_RANGES = ["24h", "7d", "30d"] as const;
export type ActivityRange = (typeof ACTIVITY_RANGES)[number];

export interface ActivityFilters {
  /** Known run statuses; comma-separated when more than one (Home combined counters). */
  status: string;
  range: ActivityRange | "";
  /** Explicit custom window bounds (epoch ms, half-open [from, to)); mutually exclusive with range. */
  from: number | null;
  to: number | null;
  trigger: string;
  repo: string;
  daemon: string;
  reason: string;
  /** Receipt event_name filter (the backend filters receipts.event_name). */
  event: string;
  q: string;
}

export const EMPTY_ACTIVITY_FILTERS: Readonly<ActivityFilters> = {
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
};

const STATUS_SET: ReadonlySet<string> = new Set(RUN_STATUSES);
const RANGE_SET: ReadonlySet<string> = new Set(ACTIVITY_RANGES);

const TEXT_CAPS = {
  trigger: 100,
  repo: 200,
  daemon: 100,
  reason: 100,
  event: 100,
  q: 100,
} as const;

type RawInput = URLSearchParams | Readonly<Record<string, unknown>>;

function rawParam(input: RawInput, key: string): unknown {
  if (input instanceof URLSearchParams) return input.get(key) ?? undefined;
  const value = input[key];
  if (Array.isArray(value)) return value.length > 0 ? value[0] : undefined;
  return value;
}

function rawText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function parseStatus(value: unknown): string {
  const parts = rawText(value)
    .split(",")
    .map((part) => part.trim());
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const part of parts) {
    if (!STATUS_SET.has(part) || seen.has(part)) continue;
    seen.add(part);
    valid.push(part);
  }
  return valid.join(",");
}

function parseRange(value: unknown): ActivityRange | "" {
  const text = rawText(value).trim();
  return RANGE_SET.has(text) ? (text as ActivityRange) : "";
}

function parseBound(value: unknown): number | null {
  const text = rawText(value).trim();
  if (text === "" || !/^\d+$/u.test(text) || text.length > 20) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseText(value: unknown, maxLength: number): string {
  const trimmed = rawText(value).trim();
  if (trimmed === "" || trimmed.length > maxLength) return "";
  return trimmed;
}

/** Parse a URL query / router params object into normalized Activity filters. */
export function parseActivityFilters(input: RawInput): ActivityFilters {
  let from = parseBound(rawParam(input, "from"));
  let to = parseBound(rawParam(input, "to"));
  // An inverted window is invalid; drop both bounds rather than send a 400.
  if (from !== null && to !== null && from >= to) {
    from = null;
    to = null;
  }
  const hasBounds = from !== null || to !== null;
  const range = hasBounds ? "" : parseRange(rawParam(input, "range"));
  const event = parseText(rawParam(input, "event"), TEXT_CAPS.event);
  return {
    status: parseStatus(rawParam(input, "status")),
    range,
    from,
    to,
    trigger: parseText(rawParam(input, "trigger"), TEXT_CAPS.trigger),
    repo: parseText(rawParam(input, "repo"), TEXT_CAPS.repo),
    daemon: parseText(rawParam(input, "daemon"), TEXT_CAPS.daemon),
    reason: parseText(rawParam(input, "reason"), TEXT_CAPS.reason),
    event,
    q: parseText(rawParam(input, "q"), TEXT_CAPS.q),
  };
}

/** Whether any filter narrows the list (defaults omitted from the URL count as inactive). */
export function hasActiveActivityFilters(filters: ActivityFilters): boolean {
  return (
    filters.status !== "" ||
    filters.range !== "" ||
    filters.from !== null ||
    filters.to !== null ||
    filters.trigger !== "" ||
    filters.repo !== "" ||
    filters.daemon !== "" ||
    filters.reason !== "" ||
    filters.event !== "" ||
    filters.q !== ""
  );
}

/** Serialized query string without a leading "?"; defaults and empty values are omitted. */
export function activityQueryString(filters: ActivityFilters): string {
  const params = new URLSearchParams();
  if (filters.status !== "") params.set("status", filters.status);
  if (filters.from !== null || filters.to !== null) {
    if (hasValidBounds(filters)) {
      if (filters.from !== null) params.set("from", String(filters.from));
      if (filters.to !== null) params.set("to", String(filters.to));
    }
  } else if (filters.range !== "") {
    params.set("range", filters.range);
  }
  if (filters.trigger.trim() !== "") params.set("trigger", filters.trigger.trim());
  if (filters.repo.trim() !== "") params.set("repo", filters.repo.trim());
  if (filters.daemon.trim() !== "") params.set("daemon", filters.daemon.trim());
  if (filters.reason.trim() !== "") params.set("reason", filters.reason.trim());
  if (filters.event.trim() !== "") params.set("event", filters.event.trim());
  if (filters.q.trim() !== "") params.set("q", filters.q.trim());
  return params.toString();
}

function hasValidBounds(filters: ActivityFilters): boolean {
  if (filters.from !== null && filters.to !== null) return filters.from < filters.to;
  return filters.from !== null || filters.to !== null;
}

/** `/activity` link with the current filters in canonical query order. */
export function activityHref(filters: ActivityFilters): string {
  const query = activityQueryString(filters);
  return query === "" ? "/activity" : `/activity?${query}`;
}

/** Merge a filter change while keeping range presets and explicit bounds exclusive. */
export function applyActivityFilterPatch(
  current: ActivityFilters,
  patch: Partial<ActivityFilters>,
): ActivityFilters {
  const next: ActivityFilters = { ...current, ...patch };
  if (patch.range !== undefined && patch.range !== "") {
    next.from = null;
    next.to = null;
  }
  if (patch.from !== undefined || patch.to !== undefined) {
    if (next.from !== null || next.to !== null) next.range = "";
  }
  if (next.from !== null && next.to !== null && next.from >= next.to) {
    next.from = null;
    next.to = null;
  }
  return next;
}

/** Clear every filter (URL returns to bare /activity). */
export function clearActivityFilters(): ActivityFilters {
  return { ...EMPTY_ACTIVITY_FILTERS };
}

/** UTC day start (epoch ms) for the overview "today" counters and their Activity links. */
export function utcDayStart(nowMs: number): number {
  return Math.floor(nowMs / 86_400_000) * 86_400_000;
}
