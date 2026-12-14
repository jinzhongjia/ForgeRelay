import { compileConfig, type ConfigIssue } from "../../config/compile";
import {
  activateRevision,
  daemonSlugWarnings,
  diffLines,
  getActiveConfig,
  getProject,
  getRevision,
  githubPermissionWarnings,
  listProjects,
  listRevisions,
  saveConfig,
  type Project,
  type Revision,
} from "../../config/store";
import { html, raw } from "../html";
import type { PanelPageContext, PanelHandlerResult } from "../services";
import { panelResult } from "../services";
import {
  escapePreText,
  formField,
  formFieldTrimmed,
  formatInt,
  formatTime,
  htmlResponse,
  issueListHtml,
  redirect303,
  seg,
} from "./shared";

// 配置 `/panel/config` (design §8.1): YAML is the editor. A form view is NOT
// provided in this implementation — the YAML textarea below is the (only)
// editor, kept deliberately so the stored document and the edited document
// are always the same text. Save flow: validate = compile only (no save);
// save = compile + new version (optimistic base_version check inside
// saveConfig); stale base_version shows the diff against the current active
// YAML and keeps the user's text. History only grows: activate copies an
// old revision into a new version.

const STARTER_YAML = `repo: owner/repo
environments:
  - name: linux
    kind: daemon
    # 配对后从「设备」页复制的设备 slug;仓库必须已在该设备上克隆到 cwd 的绝对路径
    daemon: linux-box
    cwd: /src/repo
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters: { pattern: "@forge", from_users: [me] }
    steps:
      - id: fix
        environment: linux
        max_runtime: 1h
        idle_timeout: 10m
        # 无人值守运行需要显式 mode,否则 agent 可能卡在权限确认上;
        # bypassPermissions 风险较高(工具调用不再逐个确认),仅自用环境使用
        agent: { provider: claude, mode: bypassPermissions }
        prompt:
          - text: "\${{ paseo.prompt }}"
          - text: "\${{ paseo.context }}"
        github: { permissions: { contents: write, issues: write, pull_requests: write } }
`;

function parseBaseVersion(rawValue: string): number | null | undefined {
  const trimmed = rawValue.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function activeYaml(pc: PanelPageContext, project: Project): { version: number; yaml: string } | undefined {
  if (project.activeVersion === null) return undefined;
  const revision = getRevision(pc.ctx.sql, project.id, project.activeVersion);
  if (revision === undefined) return undefined;
  return { version: revision.version, yaml: revision.yaml };
}

interface EditorState {
  projectId?: string;
  yaml: string;
  note: string;
  baseVersion: number | null;
  errors: ConfigIssue[];
  warnings: ConfigIssue[];
  conflict?: { currentVersion: number | null; currentYaml: string };
  heading: string;
  viewVersion?: number;
  notice?: string;
}

function diffHtml(currentYaml: string, submittedYaml: string): string {
  const lines = diffLines(currentYaml, submittedYaml);
  if (lines.length === 0) return `<p class="muted">两份 YAML 完全相同</p>`;
  const rendered = lines.map((line) => {
    const cls = line.op === "+" ? "diff-add" : line.op === "-" ? "diff-del" : "";
    const sign = line.op === " " ? " " : line.op;
    return html`<div class="diff-line ${cls}">${sign} ${line.line}</div>`;
  }).join("");
  return rendered;
}

function editorHtml(pc: PanelPageContext, state: EditorState): string {
  const action = state.projectId !== undefined ? `/panel/config/${seg(state.projectId)}` : "/panel/config/new";
  const importAction = state.projectId !== undefined ? `/panel/config/${seg(state.projectId)}/import` : "/panel/config/import";
  const baseValue = state.baseVersion === null ? "" : String(state.baseVersion);
  const viewNote =
    state.viewVersion !== undefined
      ? html`<p class="muted">正在查看版本 ${formatInt(state.viewVersion)} 的 YAML（文本框内为该版本原文；保存仍基于当前生效版本 ${state.baseVersion === null ? "（无）" : formatInt(state.baseVersion)}）。</p>`
      : "";
  const conflictHtml =
    state.conflict !== undefined
      ? html`<div class="flash error">版本冲突：当前生效版本已是 ${state.conflict.currentVersion === null ? "（尚无）" : `v${state.conflict.currentVersion}`}，你编辑的版本基线已过期，未保存。下方显示当前生效 YAML 与你提交文本的差异；你的文本已保留在编辑框中，修正后可再次保存。</div>
        <h2>差异（当前生效 → 你的提交）</h2>
        <pre>${raw(escapePreText(String(state.conflict.currentYaml).replace(/\s+$/, "")))}</pre>
        ${raw(diffHtml(state.conflict.currentYaml, state.yaml))}`
      : "";
  const noticeHtml = state.notice !== undefined ? html`<div class="flash ok">${state.notice}</div>` : "";
  return html`
    <h1>${state.heading}</h1>
    ${raw(noticeHtml)}
    ${raw(issueListHtml(state.errors, "error"))}
    ${raw(issueListHtml(state.warnings, "warning"))}
    ${raw(conflictHtml)}
    ${raw(viewNote)}
    <p class="muted">说明：本页面仅提供 YAML 编辑视图（没有表单视图）；编辑框中的 YAML 就是保存到 HubDO 的原文，校验与保存都以它为准。</p>
    <form method="post" action="${action}">
      <div class="field">
        <label for="yaml">配置 YAML</label>
        <textarea id="yaml" name="yaml" rows="24" spellcheck="false">${state.yaml}</textarea>
      </div>
      <input type="hidden" name="base_version" value="${baseValue}">
      <div class="field">
        <label for="note">备注（可选）</label>
        <input type="text" id="note" name="note" value="${state.note}" style="width:100%">
      </div>
      <button type="submit" name="action" value="validate" class="secondary">校验（不保存）</button>
      <button type="submit" name="action" value="save">保存为新版本</button>
    </form>
    <div class="card">
      <h2>导入 YAML</h2>
      <p class="muted">粘贴 YAML 或上传 .yml 文件导入；导入与编辑保存走同一条编译校验路径，校验通过才保存为新版本。</p>
      <form method="post" action="${importAction}" enctype="multipart/form-data">
        <div class="field">
          <label for="import_yaml">粘贴 YAML</label>
          <textarea id="import_yaml" name="yaml" rows="8" spellcheck="false"></textarea>
        </div>
        <div class="field">
          <label for="import_file">或上传文件</label>
          <input type="file" id="import_file" name="file" accept=".yml,.yaml,text/yaml,text/plain">
        </div>
        <input type="hidden" name="base_version" value="${baseValue}">
        <label>备注 <input type="text" name="note" value=""></label>
        <button type="submit" class="secondary">导入</button>
      </form>
    </div>
  `;
}

function historyHtml(pc: PanelPageContext, project: Project): string {
  const revisions = listRevisions(pc.ctx.sql, project.id);
  if (revisions.length === 0) return `<h2>版本历史</h2><p class="muted">暂无历史版本</p>`;
  const rows = revisions.map((revision: Revision) => {
    const isActive = project.activeVersion === revision.version;
    return html`<tr>
      <td>v${formatInt(revision.version)}${isActive ? ` <span class="ok-text">（生效中）</span>` : ""}</td>
      <td>${revision.author}</td>
      <td>${formatTime(revision.createdAt)}</td>
      <td>${revision.note ?? "—"}</td>
      <td>
        <a href="/panel/config/${seg(project.id)}?version=${revision.version}">查看</a>
        · <a href="/panel/config/${seg(project.id)}/revisions/${revision.version}/diff">与生效版本比较</a>
        · <a href="/panel/config/${seg(project.id)}/export?version=${revision.version}">导出 YAML</a>
        ${isActive ? "" : raw(` <form class="inline" method="post" action="/panel/config/${seg(project.id)}/activate"><input type="hidden" name="version" value="${revision.version}"><button type="submit" class="secondary">设为生效</button></form>`)}
      </td>
    </tr>`;
  }).join("");
  return html`<h2>版本历史</h2>
    <table>
      <thead><tr><th>版本</th><th>作者</th><th>时间</th><th>备注</th><th>操作</th></tr></thead>
      <tbody>${raw(rows)}</tbody>
    </table>`;
}

function projectUpdatedAt(pc: PanelPageContext, project: Project): number | null {
  const row = pc.ctx.sql.one<{ updated_at: number | null }>(
    "SELECT MAX(created_at) AS updated_at FROM config_revisions WHERE project_id = ?",
    project.id,
  );
  return row?.updated_at ?? null;
}

export function handleConfigList(pc: PanelPageContext): PanelHandlerResult {
  const projects = listProjects(pc.ctx.sql);
  const rows = projects.map((project) => {
    const updated = projectUpdatedAt(pc, project);
    return html`<tr>
      <td><a href="/panel/config/${seg(project.id)}">${project.repo}</a></td>
      <td>${project.activeVersion === null ? "（无）" : `v${formatInt(project.activeVersion)}`}</td>
      <td>${formatTime(updated)}</td>
      <td><a href="/panel/config/${seg(project.id)}/export">导出 YAML</a></td>
    </tr>`;
  }).join("");
  const body = html`
    <h1>配置</h1>
    <p><a href="/panel/config/new">新建配置</a></p>
    <p class="muted">说明：配置编辑仅提供 YAML 视图，没有表单视图；YAML 原文即生效配置。</p>
    <table>
      <thead><tr><th>仓库</th><th>生效版本</th><th>更新时间</th><th>操作</th></tr></thead>
      <tbody>${raw(rows === "" ? `<tr><td colspan="4" class="muted">暂无配置项目</td></tr>` : rows)}</tbody>
    </table>
    <div class="card">
      <h2>导入为新项目</h2>
      <p class="muted">粘贴或上传 YAML 导入；仓库已存在时将基于其当前生效版本保存为新版本。</p>
      <form method="post" action="/panel/config/import" enctype="multipart/form-data">
        <div class="field"><label for="list_import_yaml">粘贴 YAML</label><textarea id="list_import_yaml" name="yaml" rows="8" spellcheck="false"></textarea></div>
        <div class="field"><label for="list_import_file">或上传文件</label><input type="file" id="list_import_file" name="file" accept=".yml,.yaml,text/yaml,text/plain"></div>
        <input type="hidden" name="base_version" value="">
        <label>备注 <input type="text" name="note" value=""></label>
        <button type="submit" class="secondary">导入</button>
      </form>
    </div>
  `;
  return panelResult(htmlResponse(pc, "配置", "config", body));
}

export function handleConfigNew(pc: PanelPageContext): PanelHandlerResult {
  const state: EditorState = {
    yaml: STARTER_YAML,
    note: "",
    baseVersion: null,
    errors: [],
    warnings: [],
    heading: "新建配置",
  };
  const body = `${editorHtml(pc, state)}
    <p class="muted"><a href="/panel/config">返回配置列表</a></p>`;
  return panelResult(htmlResponse(pc, "新建配置", "config", body));
}

export function handleConfigProject(
  pc: PanelPageContext,
  projectId: string,
): PanelHandlerResult {
  const project = getProject(pc.ctx.sql, projectId);
  if (project === undefined) {
    const body = html`<h1>配置</h1><p class="bad-text">未找到项目：${projectId}</p><p><a href="/panel/config">返回配置列表</a></p>`;
    return panelResult(htmlResponse(pc, "配置", "config", body, 404));
  }
  const active = activeYaml(pc, project);
  // ?version=N views that revision's YAML in the editor (base stays active).
  const viewParam = pc.url.searchParams.get("version");
  let yamlText = active?.yaml ?? "";
  let viewVersion: number | undefined;
  if (viewParam !== null && viewParam !== "") {
    const viewed = Number(viewParam);
    const revision = Number.isInteger(viewed) ? getRevision(pc.ctx.sql, project.id, viewed) : undefined;
    if (revision !== undefined) {
      yamlText = revision.yaml;
      viewVersion = revision.version;
    }
  }
  const state: EditorState = {
    projectId: project.id,
    yaml: yamlText,
    note: "",
    baseVersion: project.activeVersion,
    errors: [],
    warnings: [],
    heading: `配置：${project.repo}`,
    ...(viewVersion !== undefined ? { viewVersion } : {}),
  };
  const body = html`
    ${raw(editorHtml(pc, state))}
    ${raw(historyHtml(pc, project))}
    <p class="muted"><a href="/panel/config/${seg(project.id)}/export">导出当前生效 YAML</a> · <a href="/panel/config">返回配置列表</a></p>
  `;
  return panelResult(htmlResponse(pc, "配置", "config", body));
}

export function handleConfigRevision(
  pc: PanelPageContext,
  projectId: string,
  version: number,
): PanelHandlerResult {
  const project = getProject(pc.ctx.sql, projectId);
  const revision = project !== undefined ? getRevision(pc.ctx.sql, project.id, version) : undefined;
  if (project === undefined || revision === undefined) {
    const body = html`<h1>配置版本</h1><p class="bad-text">未找到该版本</p><p><a href="/panel/config">返回配置列表</a></p>`;
    return panelResult(htmlResponse(pc, "配置版本", "config", body, 404));
  }
  const active = activeYaml(pc, project);
  const state: EditorState = {
    projectId: project.id,
    yaml: revision.yaml,
    note: revision.note ?? "",
    baseVersion: project.activeVersion,
    errors: [],
    warnings: [],
    heading: `查看版本 v${revision.version}（${project.repo}）`,
    viewVersion: revision.version,
  };
  const body = html`
    ${raw(editorHtml(pc, state))}
    <div class="card">
      <p>作者：${revision.author} · 时间：${formatTime(revision.createdAt)} · 备注：${revision.note ?? "—"}</p>
      <p>
        <a href="/panel/config/${seg(project.id)}/revisions/${revision.version}/diff">与当前生效版本（${active === undefined ? "无" : `v${active.version}`}）比较</a>
        · <a href="/panel/config/${seg(project.id)}/export?version=${revision.version}">导出此版本 YAML</a>
        · <a href="/panel/config/${seg(project.id)}">返回编辑</a>
      </p>
    </div>
    ${raw(historyHtml(pc, project))}
  `;
  return panelResult(htmlResponse(pc, "配置版本", "config", body));
}

export function handleConfigDiff(
  pc: PanelPageContext,
  projectId: string,
  fromVersion: number,
  toVersion?: number,
): PanelHandlerResult {
  const project = getProject(pc.ctx.sql, projectId);
  const fromRevision = project !== undefined ? getRevision(pc.ctx.sql, project.id, fromVersion) : undefined;
  const toRevision =
    project !== undefined
      ? toVersion !== undefined
        ? getRevision(pc.ctx.sql, project.id, toVersion)
        : project.activeVersion !== null
          ? getRevision(pc.ctx.sql, project.id, project.activeVersion)
          : undefined
      : undefined;
  if (project === undefined || fromRevision === undefined || toRevision === undefined) {
    const body = html`<h1>配置差异</h1><p class="bad-text">未找到要比较的版本</p><p><a href="/panel/config/${seg(projectId)}">返回编辑</a></p>`;
    return panelResult(htmlResponse(pc, "配置差异", "config", body, 404));
  }
  const body = html`
    <h1>配置差异</h1>
    <p class="muted">比较 v${formatInt(fromRevision.version)} 与 v${formatInt(toRevision.version)}${toRevision.version === project.activeVersion ? "（当前生效版本）" : ""}：减号行是前一版本独有，绿色加号行是后一版本新增，红色减号行是后一版本删除。</p>
    ${raw(diffHtml(fromRevision.yaml, toRevision.yaml))}
    <p><a href="/panel/config/${seg(project.id)}">返回编辑器</a></p>
  `;
  return panelResult(htmlResponse(pc, "配置差异", "config", body));
}

async function readImportYaml(pc: PanelPageContext): Promise<string> {
  const form = pc.form;
  if (form !== null) {
    const file = form.get("file");
    if (file instanceof File && file.size > 0) {
      return await file.text();
    }
  }
  return formField(pc, "yaml", "config_yaml", "content");
}

interface SaveOutcome {
  kind: "saved";
  projectId: string;
  version: number;
  warnings: ConfigIssue[];
}
type SaveAttempt =
  | SaveOutcome
  | { kind: "errors"; errors: ConfigIssue[]; warnings: ConfigIssue[] }
  | { kind: "conflict"; currentVersion: number | null; currentYaml: string };

/** Slugs of enrolled active daemons, for the Fix 6 save/validate warnings. */
export function knownActiveDaemonSlugs(pc: PanelPageContext): string[] {
  try {
    return pc.ctx.sql
      .all<{ slug: string }>("SELECT slug FROM daemons WHERE status = 'active'")
      .map((row) => row.slug);
  } catch {
    return [];
  }
}

function attemptSave(
  pc: PanelPageContext,
  input: { yaml: string; note: string | null; baseVersion: number | null; projectId?: string },
): SaveAttempt {
  const result = saveConfig(pc.ctx, {
    yaml: input.yaml,
    author: pc.email,
    note: input.note,
    baseVersion: input.baseVersion,
    knownDaemonSlugs: knownActiveDaemonSlugs(pc),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
  if (result.ok) {
    return { kind: "saved", projectId: result.projectId, version: result.version, warnings: result.warnings };
  }
  if ("conflict" in result) {
    let currentYaml = "";
    if (input.projectId !== undefined) {
      const project = getProject(pc.ctx.sql, input.projectId);
      const active = project !== undefined ? activeYaml(pc, project) : undefined;
      currentYaml = active?.yaml ?? "";
    } else if (result.conflict.currentVersion !== null) {
      // New-project import whose repo already exists: find it by repo.
      const probe = compileConfig(input.yaml);
      if (probe.ok) {
        const project = listProjects(pc.ctx.sql).find((entry) => entry.repo === probe.config.repo);
        if (project !== undefined) {
          const active = activeYaml(pc, project);
          currentYaml = active?.yaml ?? "";
        }
      }
    }
    return { kind: "conflict", currentVersion: result.conflict.currentVersion, currentYaml };
  }
  return { kind: "errors", errors: result.errors, warnings: result.warnings };
}

export function handleConfigPost(
  pc: PanelPageContext,
  projectId?: string,
  actionOverride?: string,
): PanelHandlerResult {
  const yamlText = formField(pc, "yaml", "config_yaml", "config", "content");
  const note = formField(pc, "note");
  const action = (actionOverride ?? formFieldTrimmed(pc, "action", "op")).toLowerCase();
  const baseVersion = parseBaseVersion(formField(pc, "base_version", "baseVersion"));

  const project = projectId !== undefined ? getProject(pc.ctx.sql, projectId) : undefined;
  const heading = project !== undefined ? `配置：${project.repo}` : "新建配置";

  const renderEditor = (
    errors: ConfigIssue[],
    warnings: ConfigIssue[],
    conflict?: { currentVersion: number | null; currentYaml: string },
    keepBaseVersion?: number | null,
    notice?: string,
  ): PanelHandlerResult => {
    const state: EditorState = {
      ...(project !== undefined ? { projectId: project.id } : {}),
      yaml: yamlText,
      note,
      baseVersion: keepBaseVersion !== undefined ? keepBaseVersion : (baseVersion === undefined ? null : baseVersion),
      errors,
      warnings,
      heading,
      ...(conflict !== undefined ? { conflict } : {}),
      ...(notice !== undefined ? { notice } : {}),
    };
    const body = html`${raw(editorHtml(pc, state))}${raw(project !== undefined ? historyHtml(pc, project) : "")}`;
    return panelResult(htmlResponse(pc, "配置", "config", body));
  };

  if (action === "validate") {
    const compiled = compileConfig(yamlText);
    if (compiled.ok) {
      const warnings = [
        ...compiled.warnings,
        ...daemonSlugWarnings(compiled.config, knownActiveDaemonSlugs(pc)),
        ...githubPermissionWarnings(pc.ctx.sql, compiled.config),
      ];
      return renderEditor([], warnings, undefined, undefined, "校验通过，尚未保存。");
    }
    return renderEditor(compiled.errors, compiled.warnings);
  }

  if (baseVersion === undefined) {
    return renderEditor(
      [{ path: ["base_version"], message: "base_version must be an integer version or empty for a new project" }],
      [],
    );
  }

  const attempt = attemptSave(pc, {
    yaml: yamlText,
    note: note === "" ? null : note,
    baseVersion,
    ...(project !== undefined ? { projectId: project.id } : {}),
  });
  if (attempt.kind === "saved") {
    const warningNote = attempt.warnings.length > 0 ? "（含警告，详见编辑页）" : "";
    return panelResult(
      redirect303(`/panel/config/${seg(attempt.projectId)}`, `配置已保存为版本 ${attempt.version}${warningNote}`),
    );
  }
  if (attempt.kind === "conflict") {
    return renderEditor([], [], {
      currentVersion: attempt.currentVersion,
      currentYaml: attempt.currentYaml,
    }, attempt.currentVersion);
  }
  return renderEditor(attempt.errors, attempt.warnings);
}

export async function handleConfigImport(
  pc: PanelPageContext,
  projectId?: string,
): Promise<PanelHandlerResult> {
  const yamlText = await readImportYaml(pc);
  const note = formField(pc, "note");
  const baseVersionRaw = formField(pc, "base_version", "baseVersion");

  const project = projectId !== undefined ? getProject(pc.ctx.sql, projectId) : undefined;

  // For an existing project the submitted base_version rules. For a brand-new
  // import (no project yet, no base_version sent) the repo in the YAML picks
  // the project: no existing project -> base null; existing -> its active
  // version, unless the form sent an explicit (stale) base_version.
  let baseVersion: number | null | undefined = parseBaseVersion(baseVersionRaw);
  if (project === undefined && baseVersion === null) {
    const compiled = compileConfig(yamlText);
    if (compiled.ok) {
      const existing = listProjects(pc.ctx.sql).find((entry) => entry.repo === compiled.config.repo);
      if (existing !== undefined) baseVersion = existing.activeVersion;
    }
  }

  if (yamlText.trim() === "") {
    return panelResult(redirect303(project !== undefined ? `/panel/config/${seg(project.id)}` : "/panel/config", "导入内容为空", "error"));
  }
  if (baseVersion === undefined) {
    return panelResult(redirect303(project !== undefined ? `/panel/config/${seg(project.id)}` : "/panel/config", "base_version 无效", "error"));
  }

  const attempt = attemptSave(pc, {
    yaml: yamlText,
    note: note === "" ? null : note,
    baseVersion,
    ...(project !== undefined ? { projectId: project.id } : {}),
  });
  if (attempt.kind === "saved") {
    return panelResult(
      redirect303(`/panel/config/${seg(attempt.projectId)}`, `导入已保存为版本 ${attempt.version}`),
    );
  }
  if (attempt.kind === "conflict") {
    const target = project !== undefined ? `/panel/config/${seg(project.id)}` : "/panel/config";
    return panelResult(redirect303(target, "导入被拒：版本冲突，请先对比当前生效版本", "error"));
  }
  const firstError = attempt.errors[0];
  const detail = firstError !== undefined ? `${firstError.path.join(".")}: ${firstError.message}` : "校验失败";
  const target = project !== undefined ? `/panel/config/${seg(project.id)}` : "/panel/config";
  return panelResult(redirect303(target, `导入校验失败（${detail}）`, "error"));
}

export function handleExportConfig(
  pc: PanelPageContext,
  projectId: string,
): PanelHandlerResult {
  const project = getProject(pc.ctx.sql, projectId);
  const versionParam = pc.url.searchParams.get("version");
  let revision: Revision | undefined;
  if (project !== undefined) {
    if (versionParam !== null && versionParam !== "") {
      const parsed = Number(versionParam);
      revision = Number.isInteger(parsed) ? getRevision(pc.ctx.sql, project.id, parsed) : undefined;
    }
    if (revision === undefined && project.activeVersion !== null) {
      revision = getRevision(pc.ctx.sql, project.id, project.activeVersion);
    }
  }
  if (project === undefined || revision === undefined) {
    const body = html`<h1>导出配置</h1><p class="bad-text">未找到可导出的配置版本</p>`;
    return panelResult(htmlResponse(pc, "导出配置", "config", body, 404));
  }
  const filename = `${project.repo.replace(/\//g, "-").replace(/["\r\n]/g, "_")}-v${revision.version}.yml`;
  return panelResult(
    new Response(revision.yaml, {
      status: 200,
      headers: {
        "content-type": "text/yaml; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    }),
  );
}

export function handleActivateRevision(
  pc: PanelPageContext,
  projectId: string,
  versionFromPath?: number,
): PanelHandlerResult {
  const rawVersion = versionFromPath !== undefined
    ? String(versionFromPath)
    : formFieldTrimmed(pc, "version", "target_version");
  const version = Number(rawVersion);
  if (rawVersion === "" || !Number.isInteger(version)) {
    return panelResult(redirect303(`/panel/config/${seg(projectId)}`, "缺少要生效的版本号", "error"));
  }
  const result = activateRevision(pc.ctx, projectId, version, pc.email);
  if (!result.ok) {
    const detail = result.errors[0]?.message ?? "激活失败";
    return panelResult(redirect303(`/panel/config/${seg(projectId)}`, `设为生效失败：${detail}`, "error"));
  }
  // activateRevision in store.ts already wrote the config.activate audit row.
  return panelResult(
    redirect303(`/panel/config/${seg(projectId)}`, `版本 ${result.sourceVersion} 已设为生效（新版本 ${result.version}）`),
  );
}

// Helper kept for the router: current active config lookup by project id.
export function activeConfigFor(pc: PanelPageContext, projectId: string) {
  return getActiveConfig(pc.ctx.sql, projectId);
}
