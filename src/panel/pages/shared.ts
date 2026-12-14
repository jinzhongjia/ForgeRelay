import type { ConfigIssue } from "../../config/compile";
import { escapeHtml, html, layout, raw } from "../html";
import type { PanelPageContext } from "../services";

// Shared rendering helpers for panel pages: flash banners, redirects,
// form-field readers, time/JSON formatting and config-issue lists.

export function htmlResponse(
  pc: PanelPageContext,
  title: string,
  activeNav: string,
  bodyContent: string,
  status = 200,
): Response {
  const body = `${flashBanner(pc)}${bodyContent}`;
  return new Response(layout(title, body, activeNav), {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export function flashBanner(pc: PanelPageContext): string {
  const flash = pc.url.searchParams.get("flash");
  if (flash === null || flash === "") return "";
  const kind = pc.url.searchParams.get("flashType") ?? pc.url.searchParams.get("flash_type");
  const cls = kind === "error" ? "error" : kind === "info" ? "info" : "ok";
  return html`<div class="flash ${cls}">${flash}</div>`;
}

export function redirect303(targetPath: string, flash: string, flashType: "ok" | "error" | "info" = "ok"): Response {
  const separator = targetPath.includes("?") ? "&" : "?";
  const location = `${targetPath}${separator}flash=${encodeURIComponent(flash)}&flashType=${flashType}`;
  return new Response(null, { status: 303, headers: { location } });
}

/** First non-empty form field among `names` (aliases tolerated). Values are NOT trimmed unless trim=true. */
export function formField(pc: PanelPageContext, ...names: string[]): string {
  const form = pc.form;
  if (form === null) return "";
  for (const name of names) {
    const value = form.get(name);
    if (typeof value === "string" && value !== "") return value;
  }
  return "";
}

export function formFieldTrimmed(pc: PanelPageContext, ...names: string[]): string {
  return formField(pc, ...names).trim();
}

export function parseBoolField(rawValue: string): boolean | undefined {
  const value = rawValue.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "on" || value === "yes") return true;
  if (value === "0" || value === "false" || value === "off" || value === "no" || value === "") return false;
  return undefined;
}

export function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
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

export function formatIssuePath(path: readonly (string | number)[]): string {
  if (path.length === 0) return "（根）";
  return path.map((segment) => String(segment)).join(".");
}

export function issueListHtml(issues: readonly ConfigIssue[], kind: "error" | "warning"): string {
  if (issues.length === 0) return "";
  const cls = kind === "error" ? "error-list" : "warning-list";
  const heading = kind === "error" ? "错误" : "警告";
  const items = issues.map((issue) =>
    html`<li><code>${formatIssuePath(issue.path)}</code>：${issue.message}</li>`,
  );
  return html`<div class="${cls}"><strong>${heading}</strong><ul>${raw(items.join(""))}</ul></div>`;
}

export function yesNo(pass: boolean): string {
  return pass ? "是" : "否";
}

export function setText(pass: boolean): string {
  return pass ? "已设置" : "未设置";
}

/**
 * Escape only &, <, > for text inside <pre> (JSON/YAML dumps), keeping quotes
 * readable. The result must still be wrapped in raw() when interpolated.
 */
export function escapePreText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape a value for use inside a double-quoted HTML attribute. */
export function attr(value: unknown): string {
  return escapeHtml(value);
}

/** URL-encode a path segment. */
export function seg(value: unknown): string {
  return encodeURIComponent(String(value ?? ""));
}
