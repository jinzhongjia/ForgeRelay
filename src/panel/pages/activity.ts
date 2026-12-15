import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { formatInt, formatTime, htmlResponse, parseJsonSafe, seg } from "./shared";
import {
  RUN_STATUSES,
  getRoutingDecision,
  getRunDetailRow,
  listExecutions,
  listRunRows,
  listStepRuns,
} from "../api/queries";

// 活动 `/panel/activity` + run detail (design §8): run list with status/repo
// filters; detail shows run fields, the routing decision, step_runs and
// executions. Queries live in src/panel/api/queries.ts, shared with the API.

export function handleActivity(pc: PanelPageContext): PanelHandlerResult {
  const statusFilter = pc.url.searchParams.get("status") ?? "";
  const repoFilter = pc.url.searchParams.get("repo") ?? "";

  const runs = listRunRows(
    pc.ctx.sql,
    {
      ...(statusFilter !== "" ? { status: statusFilter } : {}),
      ...(repoFilter !== "" ? { repo: repoFilter } : {}),
    },
    100,
    null,
  );

  const statusOptions = RUN_STATUSES.map((status) =>
    html`<option value="${status}" ${status === statusFilter ? "selected" : ""}>${status}</option>`,
  ).join("");

  const rows = runs.map((run) => {
    const repoRef = run.item_number !== null ? `${run.repo_full_name}#${run.item_number}` : run.repo_full_name;
    return html`<tr>
      <td><a href="/panel/activity/${seg(run.id)}">${run.id}</a></td>
      <td>${run.status}</td>
      <td>${run.trigger_name}</td>
      <td>${repoRef}</td>
      <td>${run.daemon_slug ?? "—"}</td>
      <td>${run.routing_source ?? "—"}</td>
      <td>${formatTime(run.created_at)}</td>
    </tr>`;
  }).join("");

  const body = html`
    <h1>活动</h1>
    <form method="get" action="/panel/activity" class="inline" style="margin-bottom:14px">
      <label>状态
        <select name="status"><option value="">全部</option>${raw(statusOptions)}</select>
      </label>
      <label>仓库 <input type="text" name="repo" value="${repoFilter}" placeholder="owner/repo"></label>
      <button type="submit" class="secondary">筛选</button>
      <a href="/panel/activity">清除筛选</a>
    </form>
    <table>
      <thead><tr><th>运行 ID</th><th>状态</th><th>触发器</th><th>仓库#编号</th><th>设备</th><th>路由来源</th><th>创建时间</th></tr></thead>
      <tbody>${raw(rows === "" ? `<tr><td colspan="7" class="muted">暂无运行记录</td></tr>` : rows)}</tbody>
    </table>
  `;
  return panelResult(htmlResponse(pc, "活动", "activity", body));
}

function kvRow(term: string, value: unknown): string {
  const text = value === null || value === undefined || value === "" ? "—" : String(value);
  return html`<dt>${term}</dt><dd>${text}</dd>`;
}

export function handleActivityDetail(pc: PanelPageContext, runId: string): PanelHandlerResult {
  const run = getRunDetailRow(pc.ctx.sql, runId);
  if (run === undefined) {
    const body = html`<h1>运行详情</h1><p class="bad-text">未找到运行：${runId}</p><p><a href="/panel/activity">返回活动列表</a></p>`;
    return panelResult(htmlResponse(pc, "运行详情", "activity", body, 404));
  }

  const routing = getRoutingDecision(pc.ctx.sql, runId);
  const steps = listStepRuns(pc.ctx.sql, runId);
  const executions = listExecutions(pc.ctx.sql, runId);

  const repoRef = run.item_number !== null ? `${run.repo_full_name}#${run.item_number}` : run.repo_full_name;
  const inputsPretty = JSON.stringify(parseJsonSafe(run.inputs, run.inputs), null, 2);

  const routingHtml = routing !== undefined
    ? html`<dl class="kv">
        ${raw(kvRow("来源（source）", routing.source))}
        ${raw(kvRow("设备（daemon）", routing.daemon_slug))}
        ${raw(kvRow("环境（environment）", routing.environment))}
        ${raw(kvRow("置信度（confidence）", routing.confidence === null ? "—" : routing.confidence))}
        ${raw(kvRow("原因（reason）", routing.reason))}
        ${raw(kvRow("模型（model）", routing.model))}
        ${raw(kvRow("决策时间", formatTime(routing.created_at)))}
      </dl>`
    : `<p class="muted">暂无路由决策记录</p>`;

  const stepRows = steps.map((step) =>
    html`<tr><td>${formatInt(step.ordinal)}</td><td>${step.step_id}</td><td>${step.id}</td><td>${step.execution_id}</td><td>${step.status}</td><td>${formatTime(step.created_at)}</td><td>${formatTime(step.updated_at)}</td></tr>`,
  ).join("");

  const executionRows = executions.map((execution) =>
    html`<tr>
      <td>${execution.id}</td>
      <td>${execution.status}</td>
      <td>${execution.daemon_id}</td>
      <td>${execution.agent_id ?? "—"}</td>
      <td>${formatTime(execution.startup_deadline_at)}<br><span class="muted">idle ${formatTime(execution.idle_deadline_at)} · hard ${formatTime(execution.hard_deadline_at)}</span></td>
      <td>${execution.summary ?? "—"}</td>
      <td>${execution.error ?? "—"}</td>
    </tr>`,
  ).join("");

  const canCancel = run.status === "queued" || run.status === "accepted";

  const body = html`
    <h1>运行详情</h1>
    <p><a href="/panel/activity">返回活动列表</a></p>
    <div class="card">
      <h2>运行信息</h2>
      <dl class="kv">
        ${raw(kvRow("运行 ID", run.id))}
        ${raw(kvRow("状态", run.status))}
        ${raw(kvRow("触发器", run.trigger_name))}
        ${raw(kvRow("仓库#编号", repoRef))}
        ${raw(kvRow("项目", `${run.project_id}（v${run.config_version}）`))}
        ${raw(kvRow("回执 ID", run.receipt_id))}
        ${raw(kvRow("安装 ID", run.installation_id))}
        ${raw(kvRow("评论 ID", run.comment_id))}
        ${raw(kvRow("错误", run.error))}
        ${raw(kvRow("排队通知已发送", run.queued_notice_sent === 1 ? "是" : "否"))}
        ${raw(kvRow("启动截止期", formatTime(run.startup_deadline_at)))}
        ${raw(kvRow("总截止期", formatTime(run.deadline_at)))}
        ${raw(kvRow("创建时间", formatTime(run.created_at)))}
        ${raw(kvRow("更新时间", formatTime(run.updated_at)))}
      </dl>
      ${canCancel ? raw(`<form class="inline" method="post" action="/panel/activity/${seg(run.id)}/cancel-queued"><button type="submit" class="danger">取消排队</button></form>`) : ""}
      <h2>Prompt</h2>
      <pre>${run.prompt}</pre>
      <h2>输入（inputs）</h2>
      <pre>${inputsPretty}</pre>
      <details><summary>上下文（context）</summary><pre>${run.context}</pre></details>
    </div>
    <div class="card">
      <h2>路由决策</h2>
      ${raw(routingHtml)}
    </div>
    <h2>步骤（step_runs）</h2>
    <table>
      <thead><tr><th>序号</th><th>步骤</th><th>step_run ID</th><th>execution ID</th><th>状态</th><th>创建</th><th>更新</th></tr></thead>
      <tbody>${raw(stepRows === "" ? `<tr><td colspan="7" class="muted">暂无步骤记录</td></tr>` : stepRows)}</tbody>
    </table>
    <h2>执行（executions）</h2>
    <table>
      <thead><tr><th>执行 ID</th><th>状态</th><th>设备</th><th>agent_id</th><th>截止期（启动 / 空闲 / 硬截止）</th><th>摘要</th><th>错误</th></tr></thead>
      <tbody>${raw(executionRows === "" ? `<tr><td colspan="7" class="muted">暂无执行记录</td></tr>` : executionRows)}</tbody>
    </table>
  `;
  return panelResult(htmlResponse(pc, "运行详情", "activity", body));
}
