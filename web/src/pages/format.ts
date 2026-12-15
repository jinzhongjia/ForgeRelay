import { createEffect } from "solid-js";
import { ApiError } from "../api/client";
import { truncateMiddle } from "../ui/IdText";

/** Normalize a router search/params value (string | string[]) to a string. */
export function paramText(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : "";
  return typeof value === "string" ? value : "";
}

/** URL-encode one path segment. */
export function seg(value: string | number): string {
  return encodeURIComponent(String(value));
}

/** "owner/repo#123" repository reference, or the bare repo name. */
export function repoRef(fullName: string, itemNumber: number | null): string {
  return itemNumber !== null ? `${fullName}#${itemNumber}` : fullName;
}

/** Short middle-truncated id for table link text. */
export function shortId(value: string): string {
  return truncateMiddle(value, 8, 6);
}

/** Human message for a caught load/mutation error. */
export function errorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return fallback;
}

/** Set document.title for the current page ("设备 · ForgeRelay"). */
export function usePageTitle(title: string): void {
  createEffect(() => {
    document.title = `${title} · ForgeRelay`;
  });
}

/**
 * Allow only https: URLs built from API data, for external links.
 * Returns null for anything else so callers can render plain text.
 */
export function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Pretty JSON for an unknown value (payloads, inputs, audit details). */
export function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Compact one-line rendering for table cells. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "—";
  } catch {
    return "—";
  }
}

/** Config issue path as dotted text, （根） for the document root. */
export function issuePathText(path: readonly (string | number)[]): string {
  if (path.length === 0) return "（根）";
  return path.map((segment) => String(segment)).join(".");
}
