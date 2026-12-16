import type { JSX } from "solid-js";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  Show,
  Switch,
} from "solid-js";
import { A, useNavigate, useParams } from "@solidjs/router";
import { Download, Sparkles, Upload } from "lucide-solid";
import { api, ApiError, configExportUrl, conflictFromError } from "../api/client";
import type {
  ConfigConflict,
  ConfigDetailResponse,
  ConfigGenerateResponse,
  ConfigIssue,
} from "../../../src/panel/api/types";
import {
  Button,
  CodeBlock,
  Dialog,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RelativeTime,
  StatusPill,
  Table,
  Tabs,
  Textarea,
  useToast,
  YamlEditor,
  YAML_LINE_HEIGHT_PX,
} from "../ui";
import { buttonClass } from "../ui/Button";
import { errorMessage, issuePathText, seg, usePageTitle } from "./format";
import { ConfigGuiForm } from "./ConfigGuiForm";
import { formatGuiConfig, parseGuiConfig, type JsonRecord } from "../config/gui";

function DiffLines(props: { lines: readonly { op: " " | "+" | "-"; line: string }[] }) {
  return (
    <section class="diff-box" aria-label="配置差异">
      <For each={props.lines}>
        {(line) => (
          <div
            class={`diff-line ${line.op === "+" ? "diff-add" : line.op === "-" ? "diff-del" : ""}`}
          >
            {`${line.op === " " ? " " : line.op} ${line.line}`}
          </div>
        )}
      </For>
    </section>
  );
}

function IssueList(props: {
  title: string;
  kind: "error" | "warning";
  issues: readonly ConfigIssue[];
  onFocusIssue: (issue: ConfigIssue) => void;
}) {
  return (
    <Show when={props.issues.length > 0}>
      <div
        class={`issue-list issue-list-${props.kind}`}
        role={props.kind === "error" ? "alert" : undefined}
      >
        <strong>{props.title}</strong>
        <ul>
          <For each={props.issues}>
            {(issue) => (
              <li>
                <button
                  type="button"
                  class="issue-item"
                  title="定位到编辑器中对应的行"
                  onClick={() => props.onFocusIssue(issue)}
                >
                  <code>{issuePathText(issue.path)}</code>：{issue.message}
                </button>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}

interface EditorFormProps {
  projectId?: string;
  heading: string;
  initialYaml: string;
  baseVersion: number | null;
  repoLabel?: string;
  /** Controlled by the page header's 「导入 YAML」button (P6). */
  importOpen: () => boolean;
  setImportOpen: (open: boolean) => void;
}

function EditorForm(props: EditorFormProps) {
  const toast = useToast();
  const navigate = useNavigate();
  const [yaml, setYaml] = createSignal(props.initialYaml);
  const [mode, setMode] = createSignal<"form" | "yaml">(
    parseGuiConfig(props.initialYaml).ok ? "form" : "yaml",
  );
  const formDoc = createMemo<JsonRecord | null>(() => {
    if (mode() !== "form") return null;
    const parsed = parseGuiConfig(yaml());
    return parsed.ok ? parsed.doc : null;
  });
  const [note, setNote] = createSignal("");
  const [baseVersion, setBaseVersion] = createSignal<number | null>(props.baseVersion);
  const [errors, setErrors] = createSignal<ConfigIssue[]>([]);
  const [warnings, setWarnings] = createSignal<ConfigIssue[]>([]);
  const [conflict, setConflict] = createSignal<ConfigConflict | null>(null);
  const [busy, setBusy] = createSignal<"validate" | "save" | null>(null);
  const [importText, setImportText] = createSignal("");
  const [importNote, setImportNote] = createSignal("");
  const [importFile, setImportFile] = createSignal<File | null>(null);
  const [importFileText, setImportFileText] = createSignal("");
  const [importingSave, setImportingSave] = createSignal(false);
  /** Read-only preview text for the import dialog (paste wins unless a file is chosen). */
  const importPreview = createMemo(() => (importFile() !== null ? importFileText() : importText()));
  const [aiOpen, setAiOpen] = createSignal(false);
  const [aiDescription, setAiDescription] = createSignal("");
  const [aiResult, setAiResult] = createSignal<ConfigGenerateResponse | null>(null);
  const [aiError, setAiError] = createSignal<string | null>(null);
  const [aiIssues, setAiIssues] = createSignal<ConfigIssue[]>([]);
  const [aiBusy, setAiBusy] = createSignal(false);

  let textareaEl: HTMLTextAreaElement | undefined;

  /** Best-effort jump: find the issue path's last segment in the text and select it. */
  const focusIssueInYaml = (issue: ConfigIssue) => {
    const ta = textareaEl;
    if (ta === undefined) return;
    const segments = issue.path.map((segment) => String(segment));
    const needle = segments.length > 0 ? segments[segments.length - 1]! : "";
    const text = yaml();
    ta.focus();
    if (needle !== "") {
      const lines = text.split("\n");
      let offset = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        const at = line.indexOf(needle);
        if (at >= 0) {
          const start = offset + at;
          ta.setSelectionRange(start, start + needle.length);
          ta.scrollTop = Math.max(0, i * YAML_LINE_HEIGHT_PX - YAML_LINE_HEIGHT_PX * 3);
          // YamlEditor mirrors textarea scroll onto highlight layer + gutter.
          ta.dispatchEvent(new Event("scroll"));
          return;
        }
        offset += line.length + 1;
      }
    }
    ta.setSelectionRange(0, 0);
  };

  const focusIssue = (issue: ConfigIssue) => {
    if (mode() === "yaml") {
      focusIssueInYaml(issue);
      return;
    }
    setMode("yaml");
    setTimeout(() => focusIssueInYaml(issue), 0);
  };

  const switchMode = (next: "form" | "yaml") => {
    if (next === "form") {
      const parsed = parseGuiConfig(yaml());
      if (!parsed.ok) {
        toast.error(`YAML 解析失败，无法切换到表单：${parsed.error}`);
        return;
      }
    }
    setMode(next);
  };

  const updateGuiDoc = (mutator: (draft: JsonRecord) => void) => {
    const parsed = parseGuiConfig(yaml());
    if (!parsed.ok) {
      toast.error("当前 YAML 无法解析，表单无法修改");
      return;
    }
    const draft = JSON.parse(JSON.stringify(parsed.doc)) as JsonRecord;
    mutator(draft);
    setYaml(formatGuiConfig(draft));
  };

  const runValidate = async (text: string): Promise<boolean> => {
    try {
      const result = await api.validateConfig(text);
      setErrors(result.errors);
      setWarnings(result.warnings);
      return result.ok;
    } catch (error) {
      toast.error(`校验请求失败：${errorMessage(error)}`);
      return false;
    }
  };

  const doValidate = async () => {
    setBusy("validate");
    const ok = await runValidate(yaml());
    setBusy(null);
    if (ok) toast.success("校验通过，尚未保存。");
    else toast.error("校验未通过，请按下方错误修正后重试。");
  };

  const doSave = async (text: string, noteOverride?: string | null): Promise<boolean> => {
    setBusy("save");
    try {
      // Validate on demand is separate; saving always re-validates first.
      const check = await api.validateConfig(text);
      setErrors(check.errors);
      setWarnings(check.warnings);
      if (!check.ok) {
        toast.error("校验未通过，未保存。请先修正错误。");
        return false;
      }
      const effectiveNote =
        noteOverride !== undefined ? noteOverride : note().trim() !== "" ? note() : null;
      const saved = await api.saveConfig({
        yaml: text,
        baseVersion: baseVersion(),
        note: effectiveNote,
        ...(props.projectId !== undefined ? { projectId: props.projectId } : {}),
      });
      setBaseVersion(saved.version);
      setWarnings(saved.warnings);
      setErrors([]);
      setConflict(null);
      const warningNote = saved.warnings.length > 0 ? "（含警告，详见下方列表）" : "";
      toast.success(`配置已保存为版本 ${saved.version}${warningNote}`);
      if (props.projectId === undefined) {
        navigate(`/config/${seg(saved.projectId)}`);
      }
      return true;
    } catch (error) {
      if (error instanceof ApiError) {
        const found = conflictFromError(error);
        if (error.status === 409 && found !== undefined) {
          setConflict(found);
          toast.error("版本冲突：当前生效版本已更新，未保存。你的文本已保留，可查看差异后处理。");
          return false;
        }
        if (
          error.status === 400 &&
          error.details !== null &&
          typeof error.details === "object" &&
          "errors" in error.details
        ) {
          const details = error.details as { errors?: ConfigIssue[]; warnings?: ConfigIssue[] };
          setErrors(details.errors ?? []);
          setWarnings(details.warnings ?? []);
          toast.error("保存校验失败，未保存。");
          return false;
        }
      }
      toast.error(`保存失败：${errorMessage(error)}`);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const loadConflictCurrent = () => {
    const current = conflict();
    if (current === null) return;
    setYaml(current.currentYaml);
    setBaseVersion(current.currentVersion);
    setConflict(null);
    toast.info("已载入当前生效版本到编辑器（你的未保存文本已丢弃）。");
  };

  const saveOnLatestBase = () => {
    const current = conflict();
    if (current === null) return;
    setBaseVersion(current.currentVersion);
    setConflict(null);
    void doSave(yaml());
  };

  const openAiDialog = () => {
    setAiResult(null);
    setAiError(null);
    setAiIssues([]);
    setAiOpen(true);
  };

  const aiIssuesFromError = (error: unknown): ConfigIssue[] => {
    if (!(error instanceof ApiError)) return [];
    const details = error.details;
    if (details === null || typeof details !== "object" || !("issues" in details)) return [];
    const raw = (details as { issues?: unknown }).issues;
    if (!Array.isArray(raw)) return [];
    const issues: ConfigIssue[] = [];
    for (const item of raw) {
      if (item === null || typeof item !== "object") continue;
      const record = item as { path?: unknown; message?: unknown };
      if (!Array.isArray(record.path) || typeof record.message !== "string") continue;
      issues.push({
        path: record.path.map((part) =>
          typeof part === "number" || typeof part === "string" ? part : String(part),
        ),
        message: record.message,
      });
    }
    return issues;
  };

  const generateWithAi = async () => {
    const description = aiDescription().trim();
    if (description === "") {
      toast.error("请先描述你想要的配置");
      return;
    }
    setAiBusy(true);
    setAiError(null);
    setAiIssues([]);
    setAiResult(null);
    try {
      const result = await api.generateConfig({
        description,
        currentYaml: yaml(),
        ...(props.projectId !== undefined ? { projectId: props.projectId } : {}),
      });
      setAiResult(result);
    } catch (error) {
      setAiIssues(aiIssuesFromError(error));
      setAiError(errorMessage(error, "AI 生成失败，请稍后重试"));
    } finally {
      setAiBusy(false);
    }
  };

  const applyAiResult = () => {
    const result = aiResult();
    if (result === null) return;
    setYaml(result.yaml);
    setMode("yaml");
    setErrors([]);
    setWarnings(result.warnings);
    setConflict(null);
    setAiOpen(false);
    toast.success("AI 生成的配置已载入编辑器，请检查后保存。");
  };

  const readImport = async (): Promise<string | null> => {
    const file = importFile();
    if (file !== null) {
      try {
        return await file.text();
      } catch {
        toast.error("读取导入文件失败");
        return null;
      }
    }
    return importText();
  };

  const loadImportIntoEditor = async () => {
    const text = await readImport();
    if (text === null) return;
    if (text.trim() === "") {
      toast.error("导入内容为空");
      return;
    }
    setYaml(text);
    setMode("yaml");
    props.setImportOpen(false);
    toast.success("导入内容已载入编辑器，校验后保存即可。");
  };

  const importAndSave = async () => {
    const text = await readImport();
    if (text === null) return;
    if (text.trim() === "") {
      toast.error("导入内容为空");
      return;
    }
    setYaml(text);
    setImportingSave(true);
    const dialogNote = importNote().trim() !== "" ? importNote() : undefined;
    const saved = await doSave(text, dialogNote);
    setImportingSave(false);
    if (saved) props.setImportOpen(false);
  };

  return (
    <div class="stack">
      <Show when={conflict()}>
        {(active) => (
          <div class="stack">
            <p class="banner banner-error" role="alert">
              版本冲突：当前生效版本已是{" "}
              {active().currentVersion === null ? "（尚无）" : `v${active().currentVersion}`}，
              你编辑的版本基线已过期，未保存。下方显示当前生效 YAML
              与你提交文本的差异；你的文本已保留在编辑框中。
            </p>
            <section class="stack" aria-label="冲突差异">
              <h2 class="section-title">差异（当前生效 → 你的提交）</h2>
              <DiffLines lines={active().diff} />
              <details class="raw-json">
                <summary>查看当前生效 YAML 原文</summary>
                <CodeBlock
                  code={active().currentYaml.replace(/\s+$/, "")}
                  title="当前生效 YAML"
                  lang="yaml"
                  wrap
                />
              </details>
              <p class="inline-flex">
                <Button onClick={saveOnLatestBase}>基于最新版本保存我的文本</Button>
                <Button variant="secondary" onClick={loadConflictCurrent}>
                  载入当前生效版本（丢弃我的文本）
                </Button>
              </p>
            </section>
          </div>
        )}
      </Show>

      <IssueList title="错误" kind="error" issues={errors()} onFocusIssue={focusIssue} />
      <IssueList title="警告" kind="warning" issues={warnings()} onFocusIssue={focusIssue} />

      <p class="muted">
        当前基线版本：{baseVersion() === null ? "新建" : `v${baseVersion()}`}
        {props.repoLabel !== undefined ? `，仓库：${props.repoLabel}` : ""}
      </p>

      <section class="stack" aria-label="配置编辑">
        <Tabs
          tabs={[
            { id: "form", label: "表单" },
            { id: "yaml", label: "YAML" },
          ]}
          active={mode()}
          onChange={(id) => switchMode(id === "form" ? "form" : "yaml")}
        />
        <Show
          when={mode() === "form"}
          fallback={
            <Field
              label="配置 YAML"
              id="config-yaml"
              help="Tab 键插入两个空格。校验错误/警告可点击定位到大致行。"
            >
              <YamlEditor
                id="config-yaml"
                value={yaml()}
                ariaLabel="配置 YAML"
                onInput={setYaml}
                textareaRef={(el) => {
                  textareaEl = el;
                }}
              />
            </Field>
          }
        >
          <Show
            when={formDoc()}
            fallback={
              <p class="banner banner-error" role="alert">
                当前 YAML 无法解析为对象，请切到 YAML 模式修正后再使用表单。
              </p>
            }
          >
            {(doc) => <ConfigGuiForm doc={doc()} onChange={updateGuiDoc} />}
          </Show>
        </Show>
      </section>

      <Field label="备注（可选）" id="config-note">
        <Input
          id="config-note"
          value={note()}
          placeholder="本次保存的说明"
          onInput={(event) => setNote(event.currentTarget.value)}
        />
      </Field>

      <p class="inline-flex">
        <Button variant="secondary" disabled={busy() !== null} onClick={openAiDialog}>
          <Sparkles size={16} />
          AI 生成
        </Button>
        <Button
          variant="secondary"
          loading={busy() === "validate"}
          disabled={busy() !== null}
          onClick={() => void doValidate()}
        >
          校验（不保存）
        </Button>
        <Button
          loading={busy() === "save"}
          disabled={busy() !== null}
          onClick={() => void doSave(yaml())}
        >
          保存为新版本
        </Button>
      </p>

      <Dialog
        open={aiOpen()}
        title="AI 生成配置"
        description="描述你想要的配置，由 Workers AI 生成 YAML 草稿。生成内容只载入编辑器，不会自动保存。"
        wide
        onClose={() => {
          if (!aiBusy()) setAiOpen(false);
        }}
        footer={
          <>
            <Button variant="ghost" disabled={aiBusy()} onClick={() => setAiOpen(false)}>
              关闭
            </Button>
            <Button
              variant="secondary"
              loading={aiBusy()}
              disabled={aiBusy()}
              onClick={() => void generateWithAi()}
            >
              {aiResult() === null ? "生成配置" : "重新生成"}
            </Button>
            <Button disabled={aiBusy() || aiResult() === null} onClick={applyAiResult}>
              载入到编辑器
            </Button>
          </>
        }
      >
        <Field
          label="配置需求"
          id="ai-config-description"
          help="用自然语言说明触发条件、仓库、设备、prompt、权限等需求。当前编辑器内容会作为参考发送给模型。"
        >
          <Textarea
            id="ai-config-description"
            rows={5}
            value={aiDescription()}
            placeholder="例如：监听 issue 评论中的 /ask，只允许 jinzhongjia，交给 jin-macbook-pro 上的 claude 只读回答，并在 Paseo 侧边栏隐藏该任务"
            onInput={(event) => setAiDescription(event.currentTarget.value)}
          />
        </Field>
        <Show when={aiError()}>
          <p class="banner banner-error" role="alert">
            {aiError()}
          </p>
        </Show>
        <Show when={aiIssues().length > 0}>
          <div class="issue-list issue-list-error" role="alert">
            <strong>生成结果的校验问题</strong>
            <ul>
              <For each={aiIssues()}>
                {(issue) => (
                  <li>
                    <code>{issuePathText(issue.path)}</code>：{issue.message}
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>
        <Show when={aiResult()}>
          {(result) => (
            <div class="stack">
              <p class="muted">
                模型：{result().model}（第 {result().attempts} 次尝试）
              </p>
              <Show when={result().explanation.trim() !== ""}>
                <p>{result().explanation}</p>
              </Show>
              <Show when={result().warnings.length > 0}>
                <div class="issue-list issue-list-warning">
                  <strong>警告</strong>
                  <ul>
                    <For each={result().warnings}>
                      {(issue) => (
                        <li>
                          <code>{issuePathText(issue.path)}</code>：{issue.message}
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
              <section class="stack" aria-label="AI 生成差异">
                <h3 class="section-title">与当前编辑内容的差异</h3>
                <DiffLines lines={result().diff} />
              </section>
              <details class="raw-json">
                <summary>查看生成 YAML 原文</summary>
                <CodeBlock
                  code={result().yaml.replace(/\s+$/, "")}
                  title="AI 生成的 YAML"
                  lang="yaml"
                  wrap
                />
              </details>
            </div>
          )}
        </Show>
      </Dialog>

      <Dialog
        open={props.importOpen()}
        title="导入 YAML"
        description="粘贴或上传 YAML 导入，校验通过才保存为新版本。"
        wide
        onClose={() => props.setImportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => props.setImportOpen(false)}>
              取消
            </Button>
            <Button variant="secondary" onClick={() => void loadImportIntoEditor()}>
              <Upload size={16} />
              载入到编辑器
            </Button>
            <Button
              loading={importingSave()}
              disabled={importingSave()}
              onClick={() => void importAndSave()}
            >
              导入并保存
            </Button>
          </>
        }
      >
        <Field label="粘贴 YAML" id="editor-import-yaml">
          <Textarea
            id="editor-import-yaml"
            rows={8}
            class="mono-area"
            value={importText()}
            onInput={(event) => setImportText(event.currentTarget.value)}
          />
        </Field>
        <Show when={importPreview().trim() !== ""}>
          <Field label="预览（只读）">
            <CodeBlock code={importPreview()} title="导入 YAML 预览" lang="yaml" wrap />
          </Field>
        </Show>
        <Field label="或上传文件" id="editor-import-file">
          <input
            id="editor-import-file"
            type="file"
            accept=".yml,.yaml,text/yaml,text/plain"
            onChange={(event) => {
              const files = event.currentTarget.files;
              const file = files !== null && files.length > 0 ? files[0]! : null;
              setImportFile(file);
              if (file !== null) {
                void file
                  .text()
                  .then((text) => setImportFileText(text))
                  .catch(() => setImportFileText(""));
              } else {
                setImportFileText("");
              }
            }}
          />
        </Field>
        <Field label="备注（可选）" id="editor-import-note">
          <Input
            id="editor-import-note"
            value={importNote()}
            placeholder="本次导入说明"
            onInput={(event) => setImportNote(event.currentTarget.value)}
          />
        </Field>
      </Dialog>
    </div>
  );
}

function HistoryTable(props: { detail: ConfigDetailResponse; onActivated: () => void }) {
  const toast = useToast();
  const [activateTarget, setActivateTarget] = createSignal<number | null>(null);
  const [activating, setActivating] = createSignal(false);

  const doActivate = async () => {
    const version = activateTarget();
    if (version === null) return;
    setActivating(true);
    try {
      const result = await api.activateConfig(props.detail.project.id, version);
      toast.success(`版本 ${result.sourceVersion} 已设为生效（新版本 ${result.version}）`);
      setActivateTarget(null);
      props.onActivated();
    } catch (error) {
      toast.error(`设为生效失败：${errorMessage(error)}`);
    } finally {
      setActivating(false);
    }
  };

  const activeVersion = () => props.detail.activeVersion;

  return (
    <section class="stack">
      <h2 class="section-title">版本历史</h2>
      <Table
        caption="版本历史"
        empty={props.detail.revisions.length === 0}
        emptyTitle="暂无历史版本"
        emptyDescription="保存第一个版本后，历史会显示在这里。"
        columns={[
          { label: "版本" },
          { label: "作者" },
          { label: "时间" },
          { label: "备注" },
          { label: "操作" },
        ]}
      >
        <For each={props.detail.revisions}>
          {(revision) => {
            const isActive = () => revision.version === activeVersion();
            return (
              <tr>
                <td>
                  v{revision.version}
                  <Show when={isActive()}>
                    {" "}
                    <StatusPill value="active" />
                  </Show>
                </td>
                <td>{revision.author}</td>
                <td>
                  <RelativeTime time={revision.createdAt} />
                </td>
                <td>{revision.note ?? "—"}</td>
                <td>
                  <span class="cell-actions">
                    <A
                      href={`/config/${seg(props.detail.project.id)}/revisions/${revision.version}`}
                    >
                      查看
                    </A>
                    <A
                      href={`/config/${seg(props.detail.project.id)}/revisions/${revision.version}`}
                    >
                      与生效比较
                    </A>
                    <a
                      href={configExportUrl(props.detail.project.id, revision.version)}
                      class="inline-flex"
                    >
                      <Download size={14} />
                      导出 YAML
                    </a>
                    <Show when={!isActive()}>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setActivateTarget(revision.version)}
                      >
                        设为生效
                      </Button>
                    </Show>
                  </span>
                </td>
              </tr>
            );
          }}
        </For>
      </Table>
      <Dialog
        open={activateTarget() !== null}
        title="设为生效版本"
        description={
          activateTarget() !== null
            ? `将版本 v${activateTarget()} 复制为新的生效版本（历史只增不改）。`
            : undefined
        }
        onClose={() => setActivateTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setActivateTarget(null)}>
              取消
            </Button>
            <Button loading={activating()} onClick={() => void doActivate()}>
              确认设为生效
            </Button>
          </>
        }
      >
        <p class="muted">生效后，后续触发将使用这个版本；原版本仍保留在历史中。</p>
      </Dialog>
    </section>
  );
}

export function ConfigNewPage() {
  usePageTitle("新建配置");
  const [starter] = createResource(() => api.starter());
  const [seeded, setSeeded] = createSignal(false);
  const [importOpen, setImportOpen] = createSignal(false);

  // Seed the editor once, when the starter YAML arrives.
  createEffect(
    on(starter, (value) => {
      if (value !== undefined && !seeded()) setSeeded(true);
    }),
  );

  const body = (): JSX.Element => (
    <>
      <PageHeader
        title="新建配置"
        description="从模板编辑，校验通过后保存为该仓库的第一个版本。"
        actions={
          <>
            <Button variant="secondary" onClick={() => setImportOpen(true)}>
              <Upload size={16} />
              导入 YAML
            </Button>
            <A href="/config" class={buttonClass({ variant: "ghost" })}>
              返回配置列表
            </A>
          </>
        }
      />
      <Switch>
        <Match when={starter.loading}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={starter.error !== undefined}>
          <ErrorState message={errorMessage(starter.error, "模板加载失败")} />
        </Match>
        <Match when={starter() !== undefined}>
          <Show when={starter()}>
            {(data) => (
              <EditorForm
                heading="新建配置"
                initialYaml={data().yaml}
                baseVersion={null}
                importOpen={importOpen}
                setImportOpen={setImportOpen}
              />
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );

  return <>{body()}</>;
}

export function ConfigEditorPage() {
  const params = useParams<{ projectId: string }>();
  const projectId = () => params.projectId ?? "";
  const [detailRes, { refetch }] = createResource(
    () => projectId(),
    async (id) => api.config(id),
  );
  const [importOpen, setImportOpen] = createSignal(false);
  usePageTitle("配置详情");

  return (
    <Switch>
      <Match when={detailRes.loading}>
        <span class="skeleton skeleton-block" aria-hidden="true" />
      </Match>
      <Match when={detailRes.error !== undefined}>
        <ErrorState
          message={errorMessage(detailRes.error, "配置加载失败")}
          onRetry={() => void refetch()}
        />
        <p>
          <A href="/config">返回配置列表</A>
        </p>
      </Match>
      <Match when={detailRes() !== undefined}>
        <Show when={detailRes()}>
          {(detail) => (
            <>
              <PageHeader
                title={`配置：${detail().project.repo}`}
                description="编辑并保存为新版本；版本过期时显示差异并保留你的文本。"
                actions={
                  <>
                    <Button variant="secondary" onClick={() => setImportOpen(true)}>
                      <Upload size={16} />
                      导入 YAML
                    </Button>
                    <Show when={detail().activeVersion !== null}>
                      <a
                        href={configExportUrl(detail().project.id)}
                        class={buttonClass({ variant: "secondary" })}
                      >
                        <Download size={16} />
                        导出
                      </a>
                    </Show>
                    <A href="/config" class={buttonClass({ variant: "ghost" })}>
                      返回配置列表
                    </A>
                  </>
                }
              />
              <EditorForm
                projectId={detail().project.id}
                heading={`配置：${detail().project.repo}`}
                repoLabel={detail().project.repo}
                initialYaml={detail().activeYaml ?? ""}
                baseVersion={detail().activeVersion}
                importOpen={importOpen}
                setImportOpen={setImportOpen}
              />
              <HistoryTable detail={detail()} onActivated={() => void refetch()} />
            </>
          )}
        </Show>
      </Match>
    </Switch>
  );
}
