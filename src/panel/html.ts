// HTML escaping + server-rendered panel layout (design §8).
//
// `html` is a tagged template that escapes every interpolation by default.
// Already-safe markup (nested html`` results, the layout fragments built by
// pages) is opted in explicitly with raw(). All panel pages are
// server-rendered with Chinese labels and one small inline stylesheet — no
// external assets, no client-side JavaScript.

export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export class RawHtml {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

/** Mark a string as trusted HTML that `html` must not escape. */
export function raw(value: string): RawHtml {
  return new RawHtml(value);
}

function interpolate(value: unknown): string {
  if (value instanceof RawHtml) return value.value;
  if (Array.isArray(value)) return value.map(interpolate).join("");
  if (value === null || value === undefined) return "";
  return escapeHtml(value);
}

export function html(
  strings: TemplateStringsArray,
  ...values: unknown[]
): string {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) {
    out += interpolate(values[i]);
    out += strings[i + 1] ?? "";
  }
  return out;
}

export interface NavItem {
  key: string;
  label: string;
  href: string;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { key: "home", label: "首页", href: "/panel" },
  { key: "devices", label: "设备", href: "/panel/devices" },
  { key: "github", label: "GitHub", href: "/panel/github" },
  { key: "config", label: "配置", href: "/panel/config" },
  { key: "simulator", label: "模拟器", href: "/panel/simulator" },
  { key: "activity", label: "活动", href: "/panel/activity" },
  { key: "inbox", label: "未匹配", href: "/panel/inbox" },
  { key: "system", label: "系统", href: "/panel/system" },
];

function normalizeActiveNav(activeNav: string | null | undefined): string {
  if (activeNav === null || activeNav === undefined || activeNav === "") return "";
  const value = activeNav.trim();
  // Accept the nav key ("devices"), the href ("/panel/devices"), the Chinese
  // label ("设备"), or a full path under that href ("设备详情页" is not one).
  for (const item of NAV_ITEMS) {
    if (value === item.key || value === item.href || value === item.label) {
      return item.key;
    }
  }
  for (const item of NAV_ITEMS) {
    // Home's href is now "/panel", a prefix of every other section — only
    // exact matches (handled above) may resolve to it here.
    if (item.key !== "home" && value.startsWith(item.href)) return item.key;
  }
  if (value === "/" || value === "/panel") return "home";
  if (value.startsWith("/panel/config")) return "config";
  if (value.startsWith("/panel/activity")) return "activity";
  if (value.startsWith("/panel/simulator")) return "simulator";
  if (value.startsWith("/panel/inbox")) return "inbox";
  if (value.startsWith("/panel/system")) return "system";
  if (value.startsWith("/panel/github")) return "github";
  if (value.startsWith("/panel/devices")) return "devices";
  return value;
}

const CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #1f2430; background: #f6f7f9; line-height: 1.5; }
a { color: #1a56db; text-decoration: none; }
a:hover { text-decoration: underline; }
.topbar { background: #ffffff; border-bottom: 1px solid #e2e5ec; padding: 10px 20px; display: flex; flex-wrap: wrap; gap: 8px 20px; align-items: center; }
.topbar .brand { font-weight: 700; font-size: 17px; color: #1f2430; margin-right: 4px; }
.topbar nav { display: flex; flex-wrap: wrap; gap: 4px 14px; }
.topbar nav a { color: #4b5563; padding: 2px 4px; border-radius: 4px; }
.topbar nav a.active { color: #1a56db; font-weight: 700; background: #eef2ff; }
main { max-width: 1100px; margin: 0 auto; padding: 20px; }
h1 { font-size: 22px; margin: 0 0 14px; }
h2 { font-size: 17px; margin: 22px 0 10px; }
.card { background: #ffffff; border: 1px solid #e2e5ec; border-radius: 8px; padding: 14px 16px; margin-bottom: 16px; }
.stats { display: flex; flex-wrap: wrap; gap: 12px; }
.stat { background: #ffffff; border: 1px solid #e2e5ec; border-radius: 8px; padding: 12px 18px; min-width: 150px; }
.stat .num { font-size: 24px; font-weight: 700; }
.stat .label { color: #6b7280; font-size: 13px; }
table { border-collapse: collapse; width: 100%; background: #ffffff; }
th, td { border: 1px solid #e2e5ec; padding: 6px 10px; text-align: left; font-size: 14px; vertical-align: top; }
th { background: #f3f4f6; font-weight: 600; }
code, pre, textarea, input, select { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
pre { background: #f3f4f6; border: 1px solid #e2e5ec; border-radius: 6px; padding: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
textarea { width: 100%; padding: 8px; border: 1px solid #c9cedb; border-radius: 6px; background: #ffffff; }
input[type="text"], input[type="number"], input:not([type]), select { padding: 5px 8px; border: 1px solid #c9cedb; border-radius: 6px; background: #ffffff; }
button, .btn { display: inline-block; padding: 5px 12px; border: 1px solid #1a56db; background: #1a56db; color: #ffffff; border-radius: 6px; cursor: pointer; font-size: 13px; }
button.secondary, .btn.secondary { background: #ffffff; color: #1a56db; }
button.danger, .btn.danger { background: #ffffff; border-color: #b42318; color: #b42318; }
button:disabled { opacity: 0.5; cursor: not-allowed; }
form.inline { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.field { margin-bottom: 12px; }
.field label { display: block; font-size: 13px; color: #4b5563; margin-bottom: 4px; }
.flash { border-radius: 6px; padding: 10px 14px; margin-bottom: 16px; border: 1px solid; }
.flash.ok { background: #ecfdf3; border-color: #a6f4c5; color: #067647; }
.flash.error { background: #fef3f2; border-color: #fecdca; color: #b42318; }
.flash.info { background: #eff8ff; border-color: #b2ddff; color: #175cd3; }
.error-list { background: #fef3f2; border: 1px solid #fecdca; color: #7a271a; border-radius: 6px; padding: 10px 14px 10px 34px; }
.warning-list { background: #fffaeb; border: 1px solid #fedf89; color: #7a2e0e; border-radius: 6px; padding: 10px 14px 10px 34px; }
.ok-text { color: #067647; }
.bad-text { color: #b42318; }
.muted { color: #6b7280; font-size: 13px; }
.diff-add { background: #ecfdf3; }
.diff-del { background: #fef3f2; }
.diff-line { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 13px; padding: 0 8px; white-space: pre-wrap; word-break: break-word; }
.check-pass::before { content: "✓ "; color: #067647; font-weight: 700; }
.check-fail::before { content: "✗ "; color: #b42318; font-weight: 700; }
dl.kv { display: grid; grid-template-columns: 160px 1fr; gap: 4px 16px; }
dl.kv dt { color: #6b7280; }
dl.kv dd { margin: 0; word-break: break-word; }
`;

/**
 * Full HTML document for one panel page. `body` is trusted markup built by
 * the page handlers (compose it with html``/raw()); `activeNav` accepts a
 * nav key ("devices"), an href ("/panel/devices"), a Chinese label ("设备"),
 * or a path under one of those.
 */
export function layout(title: string, body: string, activeNav?: string | null): string {
  const active = normalizeActiveNav(activeNav);
  const nav = NAV_ITEMS.map((item) =>
    item.key === active
      ? `<a href="${escapeHtml(item.href)}" class="active" aria-current="page">${escapeHtml(item.label)}</a>`
      : `<a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`,
  ).join("");
  return (
    `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<title>${escapeHtml(title)} · ForgeRelay</title>\n<style>${CSS}</style>\n</head>\n<body>\n` +
    `<header class="topbar"><span class="brand">ForgeRelay</span><nav>${nav}</nav></header>\n` +
    `<main>${body}</main>\n</body>\n</html>`
  );
}
