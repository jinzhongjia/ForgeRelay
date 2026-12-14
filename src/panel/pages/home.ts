import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { formatInt, formatTime, htmlResponse, seg } from "./shared";

// 首页 `/panel` (design §8, Fix 3: `/` is only a 302 redirect): device
// online/total, today's running/queued runs,
// the last 10 runs, and the unmatched-receipt count for the last 7 days.

interface DaemonRow {
  id: string;
  connected: number;
  status: string;
}

interface RunRow {
  id: string;
  status: string;
  trigger_name: string;
  repo_full_name: string;
  item_number: number | null;
  created_at: number;
  daemon_slug: string | null;
  environment: string | null;
  routing_source: string | null;
}

export function handleHome(pc: PanelPageContext): PanelHandlerResult {
  const { ctx } = pc;
  const now = ctx.now();
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
  const weekAgo = now - 7 * 86_400_000;

  const daemons = ctx.sql.all<DaemonRow>(
    "SELECT id, connected, status FROM daemons ORDER BY slug ASC",
  );
  let online = 0;
  for (const daemon of daemons) {
    let connected = false;
    try {
      connected = pc.services.isConnected(daemon.id);
    } catch {
      connected = false;
    }
    if (connected || daemon.connected === 1) online += 1;
  }

  const runningToday = ctx.sql.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM trigger_runs WHERE status = 'running' AND created_at >= ?",
    dayStart,
  )?.n ?? 0;
  const queuedToday = ctx.sql.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM trigger_runs WHERE status IN ('queued', 'accepted') AND created_at >= ?",
    dayStart,
  )?.n ?? 0;

  const unmatched = ctx.sql.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM receipts WHERE status = 'dropped' AND received_at >= ?",
    weekAgo,
  )?.n ?? 0;

  const runs = ctx.sql.all<RunRow>(
    "SELECT r.id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "d.daemon_slug AS daemon_slug, d.environment AS environment, d.source AS routing_source " +
      "FROM trigger_runs r LEFT JOIN routing_decisions d ON d.run_id = r.id " +
      "ORDER BY r.created_at DESC LIMIT 10",
  );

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
      <div class="stat"><div class="num">${online}/${formatInt(daemons.length)}</div><div class="label">设备在线 / 总数</div></div>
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
