import { getActiveConfig, listProjects } from "../../config/store";
import type { CompiledConfig } from "../../config/compile";
import { getLastGitHubSync } from "../../hub/github-sync";
import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import { formatInt, formatTime, htmlResponse, setText } from "./shared";

// 系统 `/panel/system` (design §8): security checklist (secret presence flags,
// sender allowlists on every active config, bot-loop warnings), the audit
// log (last 100, filterable by action), and per-table row counts.

interface AuditRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}

const TABLES = [
  "meta",
  "receipts",
  "pending_work",
  "projects",
  "config_revisions",
  "trigger_runs",
  "routing_decisions",
  "step_runs",
  "wakeups",
  "executions",
  "pending_rpcs",
  "daemons",
  "enrollment_tokens",
  "pairing_keys",
  "github_installations",
  "github_repositories",
  "token_leases",
  "installation_token_cache",
  "delivery_checks",
  "audit_log",
] as const;

interface ChecklistItem {
  label: string;
  ok: boolean;
  detail: string;
}

/** Same literal-`\n` normalization the DO applies to the configured PEM (Fix 3). */
export function normalizePemText(pem: string): string {
  return pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
}

/**
 * Validate the configured GitHub App private key format (Fix 3): WebCrypto
 * imports PKCS#8 only, so a PKCS#1 key ("BEGIN RSA PRIVATE KEY") or a PEM
 * missing its BEGIN/END lines is flagged as 格式无效.
 */
export function validatePrivateKeyPem(pemRaw: string): { ok: boolean; detail: string } {
  const pem = normalizePemText(pemRaw);
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    return {
      ok: false,
      detail: "格式无效：检测到 PKCS#1（BEGIN RSA PRIVATE KEY），请先转换为 PKCS#8（BEGIN PRIVATE KEY）",
    };
  }
  if (!pem.includes("-----BEGIN PRIVATE KEY-----") || !pem.includes("-----END PRIVATE KEY-----")) {
    return {
      ok: false,
      detail: "格式无效：缺少 BEGIN/END PRIVATE KEY 行，请粘贴 PKCS#8 PEM 全文",
    };
  }
  return { ok: true, detail: "已设置（PKCS#8 格式有效）" };
}

function triggerHasAllowlist(trigger: CompiledConfig["triggers"][number]): boolean {
  const filters = trigger.filters as
    | { from_users?: string[]; author_associations?: string[] }
    | undefined;
  const fromUsers = filters?.from_users?.length ?? 0;
  const associations = filters?.author_associations?.length ?? 0;
  return fromUsers > 0 || associations > 0;
}

/** Same rule as the compiler's bot-loop warning (design §4.3). */
function botLoopWarningsFor(config: CompiledConfig): string[] {
  const warnings: string[] = [];
  for (const trigger of config.triggers) {
    const fromUsers = (trigger.filters as { from_users?: string[] } | undefined)?.from_users ?? [];
    const admitsBot = fromUsers.some((login) => login.endsWith("[bot]"));
    if (!admitsBot) continue;
    const requestsWrite = trigger.steps.some((step) => {
      const permissions = step.github?.permissions ?? {};
      return permissions["issues"] === "write" || permissions["pull_requests"] === "write";
    });
    if (requestsWrite) {
      warnings.push(`触发器 ${trigger.name} 放行 bot 且步骤可写 issues/pull_requests，可能形成循环`);
    }
  }
  return warnings;
}

function buildChecklist(pc: PanelPageContext): ChecklistItem[] {
  const flags = pc.secretFlags;
  const items: ChecklistItem[] = [
    {
      label: "Webhook secret 已设置",
      ok: flags.webhookSecretSet,
      detail: flags.webhookSecretSet ? "已设置" : "未设置：webhook 将被拒绝",
    },
    {
      label: "Pepper 已设置",
      ok: flags.pepperSet,
      detail: flags.pepperSet ? "已设置" : "未设置：设备凭证校验不可用",
    },
    {
      label: "Completion secret 已设置",
      ok: flags.completionSecretSet,
      detail: flags.completionSecretSet ? "已设置" : "未设置：执行完成回调不可用",
    },
  ];

  if (flags.appIdSet !== undefined) {
    items.push({
      label: "GitHub App ID 已设置",
      ok: flags.appIdSet,
      detail: setText(flags.appIdSet),
    });
  }
  if (flags.appPrivateKeySet !== undefined) {
    if (!flags.appPrivateKeySet) {
      items.push({
        label: "GitHub App 私钥已设置",
        ok: false,
        detail: "未设置：请用 stdin 方式写入 PKCS#8 PEM（见 README）",
      });
    } else {
      const pemCheck = validatePrivateKeyPem(pc.ctx.secrets.appPrivateKeyPem ?? "");
      items.push({
        label: "GitHub App 私钥已设置",
        ok: pemCheck.ok,
        detail: pemCheck.detail,
      });
    }
  }

  // Fix 2: PUBLIC_URL must be the real bound origin — a placeholder or a
  // mismatch with the current panel request breaks pairing (409).
  const publicUrl = pc.ctx.publicUrl ?? "";
  const isPlaceholder = publicUrl === "" || /example|placeholder/iu.test(publicUrl);
  let expectedOrigin = "";
  let originMatches = false;
  try {
    expectedOrigin = new URL(publicUrl).origin;
    originMatches = expectedOrigin === pc.url.origin;
  } catch {
    originMatches = false;
  }
  items.push({
    label: "PUBLIC_URL 已绑定真实域名并与当前请求一致",
    ok: !isPlaceholder && originMatches,
    detail: isPlaceholder
      ? "PUBLIC_URL 仍为占位值：请先绑定自定义域名，再把 PUBLIC_URL 改成与该域名完全一致（协议+主机名，无尾斜杠）后重新部署"
      : originMatches
        ? "已设置，与当前面板请求来源一致"
        : `与当前面板请求来源不一致（PUBLIC_URL 来源 ${expectedOrigin}，当前请求 ${pc.url.origin}）`,
  });

  // Fix 4: last GitHub sync status/time.
  const lastSync = getLastGitHubSync(pc.ctx);
  items.push({
    label: "GitHub 同步状态",
    ok: lastSync?.ok ?? false,
    detail:
      lastSync === undefined
        ? "尚未同步：请在 GitHub 页点击「立即同步」"
        : `${lastSync.ok ? "成功" : "失败"}（${formatInt(lastSync.installations)} 个安装，${formatInt(lastSync.repositories)} 个仓库），上次同步 ${formatTime(lastSync.at)}${lastSync.error !== undefined ? `，错误：${lastSync.error}` : ""}`,
  });

  const accessConfigured =
    (pc.env.ACCESS_TEAM_DOMAIN ?? "") !== "" && (pc.env.ACCESS_AUD ?? "") !== "";
  const devBypass = pc.env.DEV_ALLOW_UNAUTHENTICATED === "1";
  items.push({
    label: "Cloudflare Access 已配置（team domain 与 audience）",
    ok: accessConfigured || devBypass,
    detail: devBypass
      ? "开发免登录已开启（DEV_ALLOW_UNAUTHENTICATED=1），生产环境请关闭"
      : setText(accessConfigured),
  });

  const projects = listProjects(pc.ctx.sql);
  const allowlistProblems: string[] = [];
  const botLoopProblems: string[] = [];
  let activeConfigs = 0;
  for (const project of projects) {
    const active = getActiveConfig(pc.ctx.sql, project.id);
    if (active === undefined) continue;
    activeConfigs += 1;
    for (const trigger of active.config.triggers) {
      if (!triggerHasAllowlist(trigger)) {
        allowlistProblems.push(`${project.repo} / 触发器 ${trigger.name}`);
      }
    }
    for (const warning of botLoopWarningsFor(active.config)) {
      botLoopProblems.push(`${project.repo}：${warning}`);
    }
  }
  items.push({
    label: "所有生效配置的触发器都声明了非空发送者白名单",
    ok: allowlistProblems.length === 0,
    detail:
      allowlistProblems.length === 0
        ? activeConfigs === 0
          ? "暂无生效配置"
          : `已检查 ${formatInt(activeConfigs)} 个生效配置，全部通过`
        : `缺少白名单：${allowlistProblems.join("；")}`,
  });
  items.push({
    label: "不存在 bot 循环风险警告",
    ok: botLoopProblems.length === 0,
    detail: botLoopProblems.length === 0 ? "未发现 bot 循环警告" : botLoopProblems.join("；"),
  });

  return items;
}

export function handleSystem(pc: PanelPageContext): PanelHandlerResult {
  const actionFilter = pc.url.searchParams.get("action") ?? "";
  const checklist = buildChecklist(pc);

  const checklistRows = checklist.map((item) =>
    html`<tr><td class="${item.ok ? "check-pass" : "check-fail"}">${item.label}</td><td class="${item.ok ? "ok-text" : "bad-text"}">${item.detail}</td></tr>`,
  ).join("");

  let auditRows: AuditRow[];
  if (actionFilter !== "") {
    auditRows = pc.ctx.sql.all<AuditRow>(
      'SELECT id, "at", actor, action, target, detail FROM audit_log WHERE instr(action, ?) > 0 ORDER BY "at" DESC, id DESC LIMIT 100',
      actionFilter,
    );
  } else {
    auditRows = pc.ctx.sql.all<AuditRow>(
      'SELECT id, "at", actor, action, target, detail FROM audit_log ORDER BY "at" DESC, id DESC LIMIT 100',
    );
  }
  const auditBodyRows = auditRows.map((row) =>
    html`<tr><td>${formatTime(row.at)}</td><td>${row.actor}</td><td>${row.action}</td><td>${row.target ?? "—"}</td><td>${row.detail ?? "—"}</td></tr>`,
  ).join("");

  const countRows = TABLES.map((table) => {
    let count = 0;
    try {
      const row = pc.ctx.sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`);
      count = row?.n ?? 0;
    } catch {
      count = 0;
    }
    return html`<tr><td><code>${table}</code></td><td>${formatInt(count)}</td></tr>`;
  }).join("");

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
