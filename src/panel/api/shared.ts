// Pure formatting/parsing helpers shared by the panel JSON API handlers
// and queries. Moved here from the deleted server-rendered pages
// (src/panel/pages/shared.ts) when the HTML panel was removed; only the
// non-HTML helpers the API still needs live here.

export function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return date
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, "");
}

export function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return String(value);
}

export function parseJsonSafe(text: string | null | undefined, fallback: unknown): unknown {
  if (text === null || text === undefined || text === "") return fallback;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fallback;
  }
}

/** Daemon permissions are stored as a JSON array of strings (e.g. ["hub.execute"]). */
export function parsePermissions(text: string | null | undefined): string[] {
  const parsed = parseJsonSafe(text ?? "", []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === "string");
}

export function hasExecutePermission(text: string | null | undefined): boolean {
  return parsePermissions(text).includes("hub.execute");
}

export function setText(pass: boolean): string {
  return pass ? "已设置" : "未设置";
}
