import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { getLastGitHubSync } from "../../hub/github-sync";
import {
  formField,
  formFieldTrimmed,
  formatInt,
  formatTime,
  htmlResponse,
  parseBoolField,
  redirect303,
  seg,
  setText,
} from "./shared";

// GitHub `/panel/github` (design §8): webhook URL, which secrets are set
// (booleans only), installations/repositories from SQL, and the last 20
// receipts with replay.

interface InstallationRow {
  installation_id: number;
  account_login: string;
  suspended: number;
  updated_at: number;
}

interface RepositoryRow {
  installation_id: number;
  repository_id: number;
  full_name: string;
  enabled: number;
}

interface ReceiptRow {
  id: string;
  delivery_id: string;
  event_name: string;
  action: string | null;
  repository_full_name: string | null;
  sender_login: string | null;
  status: string;
  drop_reason: string | null;
  received_at: number;
}

export function handleGithub(pc: PanelPageContext): PanelHandlerResult {
  const { ctx } = pc;
  const webhookUrl = `${ctx.publicUrl.replace(/\/+$/, "")}/webhook`;
  const flags = pc.secretFlags;

  const installations = ctx.sql.all<InstallationRow>(
    "SELECT installation_id, account_login, suspended, updated_at FROM github_installations ORDER BY installation_id ASC",
  );
  const repositories = ctx.sql.all<RepositoryRow>(
    "SELECT installation_id, repository_id, full_name, enabled FROM github_repositories ORDER BY full_name ASC",
  );
  const receipts = ctx.sql.all<ReceiptRow>(
    "SELECT id, delivery_id, event_name, action, repository_full_name, sender_login, status, drop_reason, received_at " +
      "FROM receipts ORDER BY received_at DESC LIMIT 20",
  );

  const installationRows = installations.map((row) =>
    html`<tr><td>${formatInt(row.installation_id)}</td><td>${row.account_login}</td><td>${row.suspended === 1 ? "已挂起" : "正常"}</td><td>${formatTime(row.updated_at)}</td></tr>`,
  ).join("");
  const repositoryRows = repositories.map((row) =>
    html`<tr><td>${formatInt(row.installation_id)}</td><td>${formatInt(row.repository_id)}</td><td>${row.full_name}</td><td>${row.enabled === 1 ? "是" : "否"}</td><td><form class="inline" method="post" action="/panel/github/repositories/${seg(row.installation_id)}/${seg(row.repository_id)}/toggle"><input type="hidden" name="enabled" value="${row.enabled === 1 ? "0" : "1"}"><button type="submit" class="secondary">${row.enabled === 1 ? "禁用" : "启用"}</button></form></td></tr>`,
  ).join("");
  const receiptRows = receipts.map((row) =>
    html`<tr>
      <td>${row.event_name}${row.action !== null ? ` (${row.action})` : ""}</td>
      <td>${row.repository_full_name ?? "—"}</td>
      <td>${row.sender_login ?? "—"}</td>
      <td>${row.status}${row.drop_reason !== null ? `：${row.drop_reason}` : ""}</td>
      <td>${formatTime(row.received_at)}</td>
      <td>
        <form class="inline" method="post" action="/panel/github/replay">
          <input type="hidden" name="receipt_id" value="${row.id}">
          <button type="submit" class="secondary">重放</button>
        </form>
      </td>
    </tr>`,
  ).join("");

  const secretRow = (label: string, isSet: boolean) =>
    html`<tr><td>${label}</td><td class="${isSet ? "ok-text" : "bad-text"}">${setText(isSet)}</td></tr>`;

  // Fix 4: last sync status/time from meta.
  const lastSync = getLastGitHubSync(ctx);
  const lastSyncHtml =
    lastSync === undefined
      ? html`<p class="muted">上次同步：从未同步</p>`
      : html`<p class="${lastSync.ok ? "ok-text" : "bad-text"}">上次同步：${lastSync.ok ? "成功" : "失败"}（${formatInt(lastSync.installations)} 个安装，${formatInt(lastSync.repositories)} 个仓库）· ${formatTime(lastSync.at)}${lastSync.error !== undefined ? ` · 错误：${lastSync.error}` : ""}</p>`;

  const body = html`
    <h1>GitHub</h1>
    <div class="card">
      <h2>Webhook</h2>
      <p>Webhook URL：<code>${webhookUrl}</code></p>
      <table>
        <thead><tr><th>密钥</th><th>状态</th></tr></thead>
        <tbody>
          ${raw(secretRow("Webhook secret", flags.webhookSecretSet))}
          ${raw(secretRow("Pepper（设备凭证）", flags.pepperSet))}
          ${raw(secretRow("Completion secret（执行完成回调）", flags.completionSecretSet))}
        </tbody>
      </table>
      <p class="muted">此处只显示密钥是否已设置，不显示密钥本身。</p>
    </div>
    <h2>安装（Installations）</h2>
    <form class="inline" method="post" action="/panel/github/sync">
      <button type="submit">立即同步</button>
    </form>
    ${raw(lastSyncHtml)}
    <table>
      <thead><tr><th>安装 ID</th><th>账号</th><th>状态</th><th>更新时间</th></tr></thead>
      <tbody>${raw(installationRows === "" ? `<tr><td colspan="4" class="muted">暂无安装记录</td></tr>` : installationRows)}</tbody>
    </table>
    <h2>仓库（Repositories）</h2>
    <table>
      <thead><tr><th>安装 ID</th><th>仓库 ID</th><th>全名</th><th>已启用</th><th>操作</th></tr></thead>
      <tbody>${raw(repositoryRows === "" ? `<tr><td colspan="5" class="muted">暂无仓库记录</td></tr>` : repositoryRows)}</tbody>
    </table>
    <h2>最近回执</h2>
    <table>
      <thead><tr><th>事件</th><th>仓库</th><th>发送者</th><th>状态</th><th>接收时间</th><th>操作</th></tr></thead>
      <tbody>${raw(receiptRows === "" ? `<tr><td colspan="6" class="muted">暂无回执记录</td></tr>` : receiptRows)}</tbody>
    </table>
  `;
  return panelResult(htmlResponse(pc, "GitHub", "github", body));
}

export async function handleReplayReceipt(
  pc: PanelPageContext,
  receiptIdFromPath?: string,
): Promise<PanelHandlerResult> {
  const receiptId =
    receiptIdFromPath ??
    formFieldTrimmed(pc, "receipt_id", "receiptId", "id");
  if (receiptId === "") {
    return panelResult(redirect303("/panel/github", "缺少回执 ID", "error"));
  }
  try {
    await pc.services.replayReceipt(receiptId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/github", `重放失败：${message}`, "error"));
  }
  return panelResult(redirect303("/panel/github", `回执 ${receiptId} 已重放`), {
    action: "receipt.replay",
    target: receiptId,
    detail: {},
  });
}

/** POST /panel/github/sync — sync installations/repositories now (Fix 2d, Fix 4 result). */
export async function handleSyncGitHub(pc: PanelPageContext): Promise<PanelHandlerResult> {
  let result: Awaited<ReturnType<PanelPageContext["services"]["syncGitHub"]>> | void;
  try {
    result = await pc.services.syncGitHub();
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/github", `GitHub 同步失败：${message}`, "error"));
  }
  if (result !== undefined && result !== null && result.ok === false) {
    return panelResult(
      redirect303("/panel/github", `GitHub 同步失败：${result.error ?? "未知错误"}`, "error"),
      {
        action: "github.sync",
        target: "github",
        detail: { ok: false, error: result.error ?? null },
      },
    );
  }
  const flash =
    result !== undefined && result !== null
      ? `GitHub 同步成功：${result.installations} 个安装，${result.repositories} 个仓库`
      : "GitHub 安装与仓库已同步";
  return panelResult(redirect303("/panel/github", flash), {
    action: "github.sync",
    target: "github",
    detail:
      result !== undefined && result !== null
        ? { ok: true, installations: result.installations, repositories: result.repositories }
        : {},
  });
}

/**
 * POST /panel/github/repositories/{installationId}/{repositoryId}/toggle —
 * per-repository enable switch. Auditing is done by the PanelServices
 * implementation (setRepositoryEnabled receives the actor for that).
 */
export async function handleToggleRepository(
  pc: PanelPageContext,
  installationIdRaw: string,
  repositoryIdRaw: string,
): Promise<PanelHandlerResult> {
  const installationId = Number(installationIdRaw);
  const repositoryId = Number(repositoryIdRaw);
  if (!Number.isInteger(installationId) || !Number.isInteger(repositoryId)) {
    return panelResult(redirect303("/panel/github", "仓库启用开关参数无效", "error"));
  }
  const explicitRaw = formField(pc, "enabled");
  const explicit = explicitRaw !== "" ? parseBoolField(explicitRaw) : undefined;
  let enabled: boolean;
  if (explicit !== undefined) {
    enabled = explicit;
  } else {
    const row = pc.ctx.sql.one<{ enabled: number }>(
      "SELECT enabled FROM github_repositories WHERE installation_id = ? AND repository_id = ?",
      installationId,
      repositoryId,
    );
    enabled = row === undefined ? true : row.enabled !== 1;
  }
  try {
    await pc.services.setRepositoryEnabled(installationId, repositoryId, enabled, pc.email);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return panelResult(redirect303("/panel/github", `设置仓库启用状态失败：${message}`, "error"));
  }
  return panelResult(
    redirect303(
      "/panel/github",
      `仓库 ${repositoryId}（安装 ${installationId}）已${enabled ? "启用" : "禁用"}`,
    ),
  );
}
