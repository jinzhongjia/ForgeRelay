import { parse, stringify } from "yaml";

/** Loosely typed YAML document used by the GUI form; the server validates the
 * serialized YAML with the strict authored-config schema on save. */
export type JsonRecord = Record<string, unknown>;

export type ParseGuiConfigResult =
  | { ok: true; doc: JsonRecord }
  | { ok: false; error: string };

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGuiConfig(yamlText: string): ParseGuiConfigResult {
  try {
    const parsed: unknown = parse(yamlText);
    if (!isRecord(parsed)) {
      return { ok: false, error: "配置必须是一个 YAML 对象" };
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
