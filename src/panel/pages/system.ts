import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { formatInt, formatTime, htmlResponse } from "./shared";
import {
  SYSTEM_TABLE_COUNTS,
  buildSystemChecklist,
  getSystemCounts,
  listAuditRows,
} from "../api/queries";

export { normalizePemText, validatePrivateKeyPem } from "../api/queries";

// 系统 `/panel/system` (design §8): security checklist (secret presence flags,
// sender allowlists on every active config, bot-loop warnings), the audit
// log (last 100, filterable by action), and per-table row counts. The
// checklist builder, counts and audit query live in
// src/panel/api/queries.ts, shared with the JSON API; this page still
// labels counts with the real table names exactly as before.

export function handleSystem(pc: PanelPageContext): PanelHandlerResult {
  const actionFilter = pc.url.searchParams.get("action") ?? "";
  const checklist = buildSystemChecklist({
    ctx: pc.ctx,
    secretFlags: pc.secretFlags,
    env: pc.env,
    requestOrigin: pc.url.origin,
  });

  const checklistRows = checklist.map((item) =>
    html`<tr><td class="${item.ok ? "check-pass" : "check-fail"}">${item.label}</td><td class="${item.ok ? "ok-text" : "bad-text"}">${item.detail}</td></tr>`,
  ).join("");

  const auditRows = listAuditRows(
    pc.ctx.sql,
    actionFilter !== "" ? { action: actionFilter } : {},
    100,
    null,
  );
  const auditBodyRows = auditRows.map((row) =>
    html`<tr><td>${formatTime(row.at)}</td><td>${row.actor}</td><td>${row.action}</td><td>${row.target ?? "—"}</td><td>${row.detail ?? "—"}</td></tr>`,
  ).join("");

  const counts = getSystemCounts(pc.ctx.sql);
  const countRows = SYSTEM_TABLE_COUNTS.map(({ table, alias }) =>
    html`<tr><td><code>${table}</code></td><td>${formatInt(counts[alias] ?? 0)}</td></tr>`,
  ).join("");

  const body = html`
    <h1>系统</h1>
    <h2>安全检查清单</h2>
    <table>
      <thead><tr><th>检查项</th><th>结果</th></tr></thead>
      <tbody>${raw(checklistRows)}</tbody>
    </table>
    <h2>审计日志</h2>
    <form method="get" action="/panel/system" class="inline" style="margin-bottom:14px">
      <label>按动作筛选 <input type="text" name="action" value="${actionFilter}" placeholder="如 config.save"></label>
      <button type="submit" class="secondary">筛选</button>
      <a href="/panel/system">清除筛选</a>
    </form>
    <table>
      <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>目标</th><th>详情</th></tr></thead>
      <tbody>${raw(auditBodyRows === "" ? `<tr><td colspan="5" class="muted">暂无审计记录</td></tr>` : auditBodyRows)}</tbody>
    </table>
    <h2>数据库行数</h2>
    <table>
      <thead><tr><th>表</th><th>行数</th></tr></thead>
      <tbody>${raw(countRows)}</tbody>
    </table>
  `;
  return panelResult(htmlResponse(pc, "系统", "system", body));
}
