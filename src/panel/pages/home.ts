import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { formatInt, formatTime, htmlResponse, seg } from "./shared";
import { getOverviewData } from "../api/queries";

// 首页 `/panel` (design §8, Fix 3: `/` is only a 302 redirect): device
// online/total, today's running/queued runs,
// the last 10 runs, and the unmatched-receipt count for the last 7 days.
// The data queries live in src/panel/api/queries.ts, shared with the API.

export function handleHome(pc: PanelPageContext): PanelHandlerResult {
  const { ctx } = pc;
  const overview = getOverviewData(ctx.sql, pc.services, ctx.now());
  const { runningToday, queuedToday } = overview;
  const unmatched = overview.unmatched7d;
  const online = overview.devicesOnline;
  const daemonsTotal = overview.devicesTotal;
  const runs = overview.recentRuns;

  const runRows = runs.map((run) => {
    const repoRef = run.item_number !== null ? `${run.repo_full_name}#${run.item_number}` : run.repo_full_name;
    return html`<tr>
      <td><a href="/panel/activity/${seg(run.id)}">${run.id}</a></td>
      <td>${run.status}</td>
      <td>${run.trigger_name}</td>
      <td>${repoRef}</td>
      <td>${run.daemon_slug ?? run.environment ?? "—"}</td>
      <td>${run.routing_source ?? "—"}</td>
      <td>${formatTime(run.created_at)}</td>
    </tr>`;
  }).join("");

  const body = html`
    <h1>首页</h1>
    <div class="stats">
      <div class="stat"><div class="num">${online}/${formatInt(daemonsTotal)}</div><div class="label">设备在线 / 总数</div></div>
      <div class="stat"><div class="num">${formatInt(runningToday)}</div><div class="label">今日运行中</div></div>
      <div class="stat"><div class="num">${formatInt(queuedToday)}</div><div class="label">今日排队中</div></div>
      <div class="stat"><div class="num">${formatInt(unmatched)}</div><div class="label">近 7 天未匹配回执（<a href="/panel/inbox">查看</a>）</div></div>
    </div>
    <h2>最近运行</h2>
    <table>
      <thead><tr><th>运行 ID</th><th>状态</th><th>触发器</th><th>仓库#编号</th><th>设备</th><th>路由来源</th><th>创建时间</th></tr></thead>
      <tbody>${raw(runRows === "" ? `<tr><td colspan="7" class="muted">暂无运行记录</td></tr>` : runRows)}</tbody>
    </table>
    <p class="muted"><a href="/panel/activity">查看全部活动</a></p>
  `;
  return panelResult(htmlResponse(pc, "首页", "home", body));
}
