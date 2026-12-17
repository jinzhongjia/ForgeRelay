import { parse, stringify } from "yaml";

/** Loosely typed YAML document used by the GUI form; the server validates the
 * serialized YAML with the strict authored-config schema on save. */
export type JsonRecord = Record<string, unknown>;

export type ParseGuiConfigResult = { ok: true; doc: JsonRecord } | { ok: false; error: string };

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGuiConfig(yamlText: string): ParseGuiConfigResult {
  try {
    const parsed: unknown = parse(yamlText);
    if (!isRecord(parsed)) {
      return { ok: false, error: "config_not_object" };
    }
    return { ok: true, doc: parsed };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function formatGuiConfig(doc: JsonRecord): string {
  return stringify(doc, { lineWidth: 0 });
}

export function readRecord(parent: JsonRecord, key: string): JsonRecord {
  const value = parent[key];
  return isRecord(value) ? value : {};
}

export function readArray(parent: JsonRecord, key: string): unknown[] {
  const value = parent[key];
  return Array.isArray(value) ? value : [];
}

export function readString(parent: JsonRecord, key: string): string {
  const value = parent[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

export function readNumberString(parent: JsonRecord, key: string): string {
  const value = parent[key];
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

export function readBoolean(parent: JsonRecord, key: string): boolean {
  return parent[key] === true;
}

export function readStringList(parent: JsonRecord, key: string): string[] {
  const value = parent[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function parseCsvList(raw: string): string[] {
  return raw
    .split(/[,，\n]/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function setRequiredString(record: JsonRecord, key: string, value: string): void {
  record[key] = value;
}

export function setOptionalString(record: JsonRecord, key: string, value: string): void {
  if (value === "") delete record[key];
  else record[key] = value;
}

export function setOptionalBoolean(record: JsonRecord, key: string, value: boolean): void {
  if (value) record[key] = true;
  else delete record[key];
}

export function setStringList(record: JsonRecord, key: string, values: string[]): void {
  if (values.length === 0) delete record[key];
  else record[key] = values;
}

export function setOptionalNumber(
  record: JsonRecord,
  key: string,
  raw: string,
  integer = false,
): void {
  const trimmed = raw.trim();
  if (trimmed === "") {
    delete record[key];
    return;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    // Keep the raw text as an invalid value so validation explains the error
    // instead of silently dropping the user's input.
    record[key] = raw;
    return;
  }
  record[key] = value;
}

export function ensureRecord(parent: JsonRecord, key: string): JsonRecord {
  const value = parent[key];
  if (isRecord(value)) return value;
  const created: JsonRecord = {};
  parent[key] = created;
  return created;
}

export function pruneEmptyRecord(parent: JsonRecord, key: string): void {
  const value = parent[key];
  if (isRecord(value) && Object.keys(value).length === 0) delete parent[key];
}

export function stringifyPrimitive(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return "";
}

export function parsePrimitive(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed !== "" && /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isFinite(value)) return value;
  }
  return raw;
}

// --- Scheduled trigger form helpers (issue #8) ------------------------------

export const SCHEDULE_DAY_CODES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type ScheduleDayCode = (typeof SCHEDULE_DAY_CODES)[number];
export const SCHEDULE_FREQUENCIES = ["HOURLY", "DAILY", "WEEKLY"] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];
export interface ScheduleDraft {
  frequency: ScheduleFrequency;
  days: ScheduleDayCode[];
  times: string[];
}

const SCHEDULE_TZ_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

export function defaultScheduleTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function defaultScheduleStart(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}T09:00:00`;
}

export function defaultScheduleDraft(start: string): ScheduleDraft {
  const time = /^\d{4}-\d{2}-\d{2}T([0-2]\d:[0-5]\d)/u.exec(start)?.[1] ?? "09:00";
  return { frequency: "DAILY", days: ["MO"], times: [time] };
}

function uniqueSortedNumbers(raw: string): number[] | null {
  const parts = raw.split(",");
  if (parts.length === 0) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return null;
    const value = Number(part);
    if (!Number.isSafeInteger(value)) return null;
    if (values.includes(value)) return null;
    values.push(value);
  }
  return values.sort((a, b) => a - b);
}

function weekdayOfStart(start: string): ScheduleDayCode {
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(start);
  if (match === null) return "MO";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return SCHEDULE_TZ_DAY[date.getUTCDay()] as ScheduleDayCode;
}

/** Generate one RRULE value from the simple preset controls, preserving exact time pairs. */
export function scheduleRuleFromDraft(draft: ScheduleDraft): string {
  const parts: string[] = [`FREQ=${draft.frequency}`];
  if (draft.frequency === "WEEKLY") {
    if (draft.days.length === 0) throw new Error("Choose at least one day.");
    if (new Set(draft.days).size !== draft.days.length) throw new Error("Choose distinct days.");
    const ordered = SCHEDULE_DAY_CODES.filter((day) => draft.days.includes(day));
    parts.push(`BYDAY=${ordered.join(",")}`);
  }
  if (draft.frequency !== "HOURLY") {
    if (draft.times.length === 0) throw new Error("Choose at least one valid time.");
    if (new Set(draft.times).size !== draft.times.length) throw new Error("Choose distinct times.");
    for (const time of draft.times) {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time)) {
        throw new Error("Choose at least one valid time.");
      }
    }
    const hours = [...new Set(draft.times.map((time) => Number(time.slice(0, 2))))].sort(
      (a, b) => a - b,
    );
    const minutes = [...new Set(draft.times.map((time) => Number(time.slice(3))))].sort(
      (a, b) => a - b,
    );
    parts.push(`BYHOUR=${hours.join(",")}`, `BYMINUTE=${minutes.join(",")}`, "BYSECOND=0");
    const grid = hours.flatMap((hour) =>
      minutes.map(
        (minute) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
      ),
    );
    if (grid.length !== draft.times.length) {
      const positions = grid.flatMap((time, index) =>
        draft.times.includes(time) ? [index + 1] : [],
      );
      const dayCount = draft.frequency === "WEEKLY" ? draft.days.length : 1;
      parts.push(
        `BYSETPOS=${Array.from({ length: dayCount }, (_, dayIndex) =>
          positions.map((position) => dayIndex * grid.length + position),
        )
          .flat()
          .join(",")}`,
      );
    }
  }
  return parts.join(";");
}

/**
 * Project a rule into preset controls. Returns null when the rule uses any
 * feature the simple controls cannot faithfully express (custom RRULE mode).
 */
export function projectScheduleRule(rule: string, start: string): ScheduleDraft | null {
  const entries = rule.split(";").map((part) => {
    const index = part.indexOf("=");
    return index <= 0 ? null : ([part.slice(0, index), part.slice(index + 1)] as const);
  });
  if (entries.some((entry) => entry === null)) return null;
  const parts = new Map(entries as ReadonlyArray<readonly [string, string]>);
  if (parts.size !== entries.length) return null;
  const allowed = ["FREQ", "INTERVAL", "BYDAY", "BYHOUR", "BYMINUTE", "BYSECOND", "BYSETPOS"];
  if ([...parts.keys()].some((key) => !allowed.includes(key))) return null;
  const frequency = parts.get("FREQ");
  if (!SCHEDULE_FREQUENCIES.includes(frequency as ScheduleFrequency)) return null;
  if (parts.has("INTERVAL") && parts.get("INTERVAL") !== "1") return null;
  const draft: ScheduleDraft = {
    ...defaultScheduleDraft(start),
    frequency: frequency as ScheduleFrequency,
  };
  if (frequency === "HOURLY") {
    if ([...parts.keys()].some((key) => key !== "FREQ" && key !== "INTERVAL")) return null;
    return draft;
  }
  if (parts.has("BYSECOND") && parts.get("BYSECOND") !== "0") return null;
  if (!parts.has("BYSECOND") && start.slice(17, 19) !== "00") return null;
  const byDay = parts.get("BYDAY");
  if (frequency === "WEEKLY") {
    if (byDay === undefined) {
      draft.days = [weekdayOfStart(start)];
    } else {
      const days = byDay.split(",");
      if (
        days.length === 0 ||
        new Set(days).size !== days.length ||
        days.some((day) => !SCHEDULE_DAY_CODES.includes(day as ScheduleDayCode))
      ) {
        return null;
      }
      draft.days = days as ScheduleDayCode[];
    }
  } else if (byDay !== undefined) {
    return null;
  }
  const hourRaw = parts.get("BYHOUR") ?? start.slice(11, 13);
  const minuteRaw = parts.get("BYMINUTE") ?? start.slice(14, 16);
  const hours = uniqueSortedNumbers(hourRaw);
  const minutes = uniqueSortedNumbers(minuteRaw);
  if (
    hours === null ||
    minutes === null ||
    hours.some((hour) => hour > 23) ||
    minutes.some((minute) => minute > 59)
  ) {
    return null;
  }
  const grid = hours.flatMap((hour) =>
    minutes.map((minute) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`),
  );
  const positionsRaw = parts.get("BYSETPOS");
  let times = grid;
  if (positionsRaw !== undefined) {
    const positions = positionsRaw.split(",").map(Number);
    if (
      positions.length === 0 ||
      positions.some((position) => !Number.isSafeInteger(position) || position === 0)
    ) {
      return null;
    }
    times = grid.filter((_, index) => positions.includes(index + 1));
  }
  if (times.length === 0 || times.length > 24) return null;
  draft.times = times;
  if (positionsRaw !== undefined) {
    const regenerated = scheduleRuleFromDraft(draft);
    const generatedPos = regenerated
      .split(";")
      .find((part) => part.startsWith("BYSETPOS="))
      ?.slice("BYSETPOS=".length);
    const normalizedOriginal = positionsRaw
      .split(",")
      .map(Number)
      .sort((a, b) => a - b)
      .join(",");
    if (generatedPos !== normalizedOriginal) return null;
  }
  return draft;
}
