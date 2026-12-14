import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import {
  formField,
  formFieldTrimmed,
  formatInt,
  formatTime,
  hasExecutePermission,
  htmlResponse,
  parseBoolField,
  redirect303,
  seg,
} from "./shared";

// 设备 `/panel/devices` (design §8): device table with connection state via
// PanelServices.isConnected, per-device run/queue counts, execute toggle,
// max_concurrent edit, revoke (type-the-slug confirmation), one-time
// enrollment token display, and per-device queue cancellation.

interface DaemonRow {
  id: string;
  slug: string;
  name: string;
  hostname: string | null;
  platform: string | null;
  version: string | null;
  permissions: string;
  status: string;
  generation: number;
  max_concurrent: number;
  connected: number;
  last_seen_at: number | null;
  created_at: number;
}

interface DeviceRunRow {
  run_id: string;
  status: string;
  trigger_name: string;
  repo_full_name: string;
  item_number: number | null;
  created_at: number;
  daemon_slug: string | null;
  daemon_id: string | null;
  via: string;
}

export function isDaemonConnected(pc: PanelPageContext, daemon: Pick<DaemonRow, "id" | "connected">): boolean {
  let connected = false;
  try {
    connected = pc.services.isConnected(daemon.id);
  } catch {
    connected = false;
  }
  return connected || daemon.connected === 1;
}

function getDaemon(pc: PanelPageContext, daemonId: string): DaemonRow | undefined {
  return pc.ctx.sql.one<DaemonRow>(
    "SELECT id, slug, name, hostname, platform, version, permissions, status, generation, " +
      "max_concurrent, connected, last_seen_at, created_at FROM daemons WHERE id = ?",
    daemonId,
  );
}

/** Runs attributed to a device via routing decision (slug), execution (daemon id) or wakeup (daemon id). */
function runsForDaemon(pc: PanelPageContext, daemon: DaemonRow): DeviceRunRow[] {
  const byId = new Map<string, DeviceRunRow>();
  const rows = pc.ctx.sql.all<DeviceRunRow>(
    "SELECT r.id AS run_id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "d.daemon_slug AS daemon_slug, NULL AS daemon_id, 'routing' AS via " +
      "FROM trigger_runs r JOIN routing_decisions d ON d.run_id = r.id WHERE d.daemon_slug = ? " +
      "UNION ALL " +
      "SELECT r.id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "NULL, e.daemon_id, 'execution' " +
      "FROM trigger_runs r JOIN executions e ON e.run_id = r.id WHERE e.daemon_id = ? " +
      "UNION ALL " +
      "SELECT r.id, r.status, r.trigger_name, r.repo_full_name, r.item_number, r.created_at, " +
      "NULL, w.waiting_for_daemon_id, 'wakeup' " +
      "FROM trigger_runs r JOIN wakeups w ON w.run_id = r.id WHERE w.waiting_for_daemon_id = ?",
    daemon.slug,
    daemon.id,
    daemon.id,
  );
  for (const row of rows) {
    const existing = byId.get(row.run_id);
    if (existing === undefined) byId.set(row.run_id, row);
  }
  return [...byId.values()].sort((a, b) => b.created_at - a.created_at);
}

interface EnrollmentNotice {
  token: string;
  expiresAt: number;
  permissions: string[];
}

/** Exact real-CLI command for a pairing key (Fix 1; there is no --enroll). */
export function pairingCommand(publicUrl: string, notice: EnrollmentNotice): string {
  const base = publicUrl.replace(/\/+$/, "");
  const permissionArgs = notice.permissions.includes("hub.execute")
    ? " --permission hub.execute"
    : "";
  return `paseo hub connect ${base} --api-key ${notice.token}${permissionArgs}`;
}

/** Daemon slug format accepted by the rename form (Fix 6). */
export const DAEMON_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

export function isValidDaemonSlug(slug: string): boolean {
  return slug.length >= 1 && slug.length <= 72 && DAEMON_SLUG_PATTERN.test(slug);
}

export function handleDevices(
  pc: PanelPageContext,
  enrollment?: EnrollmentNotice,
): PanelHandlerResult {
  const { ctx } = pc;
  const daemons = ctx.sql.all<DaemonRow>(
    "SELECT id, slug, name, hostname, platform, version, permissions, status, generation, " +
      "max_concurrent, connected, last_seen_at, created_at FROM daemons ORDER BY slug ASC",
  );

  const enrollmentHtml =
    enrollment !== undefined
      ? html`<div class="card">
          <h2>配对码（仅显示一次）</h2>
          <p>请在设备上运行以下命令完成配对（有效期至 ${formatTime(enrollment.expiresAt)}）：</p>
          <pre>${pairingCommand(ctx.publicUrl, enrollment)}</pre>
          <p class="muted">配对码只在本次页面显示一次，页面刷新后不再出现；请妥善保存，勿写入日志。</p>
        </div>`
      : "";

  const rows: string[] = [];
  const queueSections: string[] = [];

  for (const daemon of daemons) {
    const canExecute = hasExecutePermission(daemon.permissions);
    const connected = isDaemonConnected(pc, daemon);
    const deviceRuns = runsForDaemon(pc, daemon);
    const runningCount = deviceRuns.filter((run) => run.status === "running").length;
    const queuedRuns = deviceRuns.filter((run) => run.status === "queued" || run.status === "accepted");
    const queuedCount = queuedRuns.length;

    rows.push(html`<tr>
      <td><strong>${daemon.slug}</strong><br><span class="muted">${daemon.name}</span></td>
      <td>${daemon.platform ?? "—"}<br><span class="muted">${daemon.version ?? ""}</span></td>
      <td>${canExecute ? "是（hub.execute）" : "否"}</td>
      <td>${connected ? "已连接" : "未连接"}</td>
      <td>${formatTime(daemon.last_seen_at)}</td>
      <td>${formatInt(daemon.max_concurrent)}</td>
      <td>运行中 ${formatInt(runningCount)} / 排队 ${formatInt(queuedCount)}</td>
      <td>${daemon.status}</td>
      <td>
        <form class="inline" method="post" action="/panel/devices/${seg(daemon.id)}/execute">
          <input type="hidden" name="enabled" value="${canExecute ? "0" : "1"}">
          <button type="submit" class="secondary">${canExecute ? "禁用执行" : "启用执行"}</button>
        </form>
        <form class="inline" method="post" action="/panel/devices/${seg(daemon.id)}/max-concurrent">
          <label>并发上限 <input type="number" name="max_concurrent" value="${daemon.max_concurrent}" min="0" max="100" required style="width:72px"></label>
          <button type="submit" class="secondary">保存</button>
        </form>
        <form class="inline" method="post" action="/panel/devices/${seg(daemon.id)}/rename">
          <label>新 slug <input type="text" name="new_slug" value="${daemon.slug}" autocomplete="off" style="width:130px"></label>
          <button type="submit" class="secondary">重命名</button>
        </form>
        <form class="inline" method="post" action="/panel/devices/${seg(daemon.id)}/revoke">
          <input type="text" name="confirm_slug" placeholder="输入设备 slug 确认吊销" autocomplete="off">
          <button type="submit" class="danger">吊销</button>
        </form>
      </td>
    </tr>`);

    if (queuedRuns.length > 0) {
      const items = queuedRuns.map((run) => {
        const repoRef = run.item_number !== null ? `${run.repo_full_name}#${run.item_number}` : run.repo_full_name;
        return html`<li>
          <a href="/panel/activity/${seg(run.run_id)}">${run.run_id}</a>
          · ${run.status} · ${run.trigger_name} · ${repoRef} · ${formatTime(run.created_at)}
          <form class="inline" method="post" action="/panel/devices/${seg(daemon.id)}/runs/${seg(run.run_id)}/cancel">
            <button type="submit" class="danger">取消排队</button>
          </form>
        </li>`;
      }).join("");
      queueSections.push(html`<div class="card"><h2>设备 ${daemon.slug} 的排队任务</h2><ul>${raw(items)}</ul></div>`);
    }
  }

  const body = html`
    <h1>设备</h1>
    ${raw(enrollmentHtml)}
    <div class="card">
      <h2>生成配对码</h2>
      <p class="muted">生成一次性配对码后，在设备上运行页面显示的 <code>paseo hub connect</code> 命令完成配对。</p>
      <form method="post" action="/panel/devices/enroll">
        <label><input type="checkbox" name="hub_execute" value="hub.execute" checked> 允许执行 Hub 任务（hub.execute）</label>
        <button type="submit">生成配对码</button>
      </form>
    </div>
    <table>
      <thead><tr>
        <th>设备 slug</th><th>平台 / 版本</th><th>hub.execute</th><th>连接状态</th>
        <th>最后在线</th><th>最大并发</th><th>运行中 / 排队</th><th>状态</th><th>操作</th>
      </tr></thead>
      <tbody>${raw(rows.length === 0 ? `<tr><td colspan="9" class="muted">暂无设备，请先生成配对码完成配对</td></tr>` : rows.join(""))}</tbody>
    </table>
    ${raw(queueSections.join(""))}
  `;
  return panelResult(htmlResponse(pc, "设备", "devices", body));
}

/**
 * Panel-approved permissions for a new pairing code (F10): the
 * `hub_execute` checkbox (checked by default in the form) approves
 * hub.execute. A real browser form submission carries the field when
 * checked and omits it when unchecked; a missing form (direct handler
 * call) keeps the checked default.
 */
export function enrollmentPermissionsFromForm(pc: PanelPageContext): string[] {
  if (pc.form === null) return ["hub.execute"];
  const raw =
    pc.form.get("hub_execute") ??
    pc.form.get("hubExecute") ??
    pc.form.get("allow_execute") ??
    pc.form.get("execute");
  if (typeof raw !== "string") return [];
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "0" || value === "false" || value === "off" || value === "no") {
    return [];
  }
  return ["hub.execute"];
}

/**
 * POST /panel/devices/enroll — one-time pairing key, shown once on the
 * devices page with the exact `paseo hub connect --api-key` command.
 */
export async function handleCreateEnrollment(pc: PanelPageContext): Promise<PanelHandlerResult> {
  const permissions = enrollmentPermissionsFromForm(pc);
  const created =
    typeof pc.services.createPairingKey === "function"
      ? await pc.services.createPairingKey({ permissions })
      : await pc.services.createEnrollmentToken({ permissions });
  const result = handleDevices(pc, {
    token: created.token,
    expiresAt: created.expiresAt,
    permissions,
  });
  return panelResult(result.response, {
    action: "daemon.pairing_key.create",
    target: "enrollment",
    detail: { expiresAt: created.expiresAt, permissions },
  });
}

/**
 * POST /panel/devices/{id}/rename — rename a daemon slug (Fix 6). The
 * submitted slug must already be in slug format; uniqueness is enforced
 * by admin.renameDaemon (audited). A missing/conflicting rename flashes
 * an error instead of silently succeeding.
 */
export async function handleRenameDaemon(
  pc: PanelPageContext,
  daemonId: string,
): Promise<PanelHandlerResult> {
  const daemon = getDaemon(pc, daemonId);
  if (daemon === undefined) {
    return panelResult(redirect303("/panel/devices", `未找到设备：${daemonId}`, "error"));
  }
  const newSlug = formFieldTrimmed(pc, "new_slug", "slug", "daemon_slug", "newSlug");
  if (!isValidDaemonSlug(newSlug)) {
    return panelResult(
      redirect303(
        "/panel/devices",
        `重命名失败：slug「${newSlug}」格式无效（小写字母/数字/连字符，长度 1-72）`,
        "error",
      ),
    );
  }
  let renamed: unknown;
  try {
    renamed = await pc.services.renameDaemon(daemon.id, newSlug, pc.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/devices", `重命名设备失败：${message}`, "error"));
  }
  if (renamed === undefined || renamed === null || renamed === false) {
    return panelResult(
      redirect303("/panel/devices", `重命名失败：slug「${newSlug}」已被占用`, "error"),
    );
  }
  return panelResult(redirect303("/panel/devices", `设备已重命名：${daemon.slug} → ${newSlug}`), {
    action: "daemon.rename",
    target: daemon.id,
    detail: { previousSlug: daemon.slug, slug: newSlug },
  });
}

export async function handleToggleExecute(
  pc: PanelPageContext,
  daemonId: string,
): Promise<PanelHandlerResult> {
  const daemon = getDaemon(pc, daemonId);
  if (daemon === undefined) {
    return panelResult(redirect303("/panel/devices", `未找到设备：${daemonId}`, "error"));
  }
  const explicitRaw = formField(pc, "enabled", "execute");
  const explicit = explicitRaw !== "" ? parseBoolField(explicitRaw) : undefined;
  const enabled = explicit !== undefined ? explicit : !hasExecutePermission(daemon.permissions);
  try {
    await pc.services.setDaemonExecute(daemon.id, enabled, pc.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/devices", `设置执行权限失败：${message}`, "error"));
  }
  return panelResult(
    redirect303("/panel/devices", `设备 ${daemon.slug} 的 hub.execute 已${enabled ? "启用" : "禁用"}`),
    {
      action: "daemon.execute.set",
      target: daemon.id,
      detail: { slug: daemon.slug, enabled },
    },
  );
}

export async function handleSetMaxConcurrent(
  pc: PanelPageContext,
  daemonId: string,
): Promise<PanelHandlerResult> {
  const daemon = getDaemon(pc, daemonId);
  if (daemon === undefined) {
    return panelResult(redirect303("/panel/devices", `未找到设备：${daemonId}`, "error"));
  }
  const rawValue = formFieldTrimmed(pc, "max_concurrent", "maxConcurrent", "value", "n");
  const parsed = Number(rawValue);
  if (rawValue === "" || !Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
    return panelResult(redirect303("/panel/devices", "最大并发数必须是 0 到 100 之间的整数", "error"));
  }
  try {
    await pc.services.setDaemonMaxConcurrent(daemon.id, parsed, pc.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/devices", `设置最大并发失败：${message}`, "error"));
  }
  return panelResult(
    redirect303("/panel/devices", `设备 ${daemon.slug} 的最大并发已设置为 ${parsed}`),
    {
      action: "daemon.max_concurrent.set",
      target: daemon.id,
      detail: { slug: daemon.slug, maxConcurrent: parsed },
    },
  );
}

export async function handleRevokeDaemon(
  pc: PanelPageContext,
  daemonId: string,
): Promise<PanelHandlerResult> {
  const daemon = getDaemon(pc, daemonId);
  if (daemon === undefined) {
    return panelResult(redirect303("/panel/devices", `未找到设备：${daemonId}`, "error"));
  }
  const confirmation = formFieldTrimmed(
    pc,
    "confirm_slug",
    "confirm",
    "confirmation",
    "typed_slug",
    "slug",
    "daemon_slug",
  );
  if (confirmation !== daemon.slug) {
    return panelResult(
      redirect303(
        "/panel/devices",
        `吊销未执行：确认文本必须与设备 slug「${daemon.slug}」完全一致`,
        "error",
      ),
    );
  }
  try {
    await pc.services.revokeDaemon(daemon.id, pc.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/devices", `吊销设备失败：${message}`, "error"));
  }
  return panelResult(redirect303("/panel/devices", `设备 ${daemon.slug} 已吊销`), {
    action: "daemon.revoke",
    target: daemon.id,
    detail: { slug: daemon.slug },
  });
}

export async function handleCancelQueuedRun(
  pc: PanelPageContext,
  runId: string,
  redirectPath: string,
): Promise<PanelHandlerResult> {
  try {
    await pc.services.cancelQueuedRun(runId, pc.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303(redirectPath, `取消排队失败：${message}`, "error"));
  }
  return panelResult(redirect303(redirectPath, `运行 ${runId} 已取消排队`), {
    action: "run.cancel_queued",
    target: runId,
    detail: {},
  });
}

/**
 * Generic POST /panel/devices fallback: forms that post actions to the page
 * URL itself (action=toggle_execute / set_max_concurrent / revoke /
 * create_enrollment, daemon_id + the per-action fields).
 */
export async function handleDevicesPost(pc: PanelPageContext): Promise<PanelHandlerResult> {
  const action = formFieldTrimmed(pc, "action").toLowerCase();
  const daemonId = formFieldTrimmed(pc, "daemon_id", "daemonId", "id");
  if (action === "create_enrollment" || action === "create_enroll" || action === "enroll") {
    return handleCreateEnrollment(pc);
  }
  if (daemonId === "") {
    return panelResult(redirect303("/panel/devices", "缺少设备 ID", "error"));
  }
  if (action === "rename") return handleRenameDaemon(pc, daemonId);
  if (action === "revoke") return handleRevokeDaemon(pc, daemonId);
  if (action === "set_max_concurrent" || action === "max_concurrent") {
    return handleSetMaxConcurrent(pc, daemonId);
  }
  return handleToggleExecute(pc, daemonId);
}
