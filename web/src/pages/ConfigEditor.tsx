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
import { Download, Upload } from "lucide-solid";
import { api, ApiError, configExportUrl, conflictFromError } from "../api/client";
import type {
  ConfigConflict,
  ConfigDetailResponse,
  ConfigIssue,
} from "../../../src/panel/api/types";
import {
  Button,
  Card,
  CodeBlock,
  Dialog,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RelativeTime,
  StatusPill,
  Table,
  Textarea,
  useToast,
} from "../ui";
import { buttonClass } from "../ui/Button";
import { errorMessage, issuePathText, seg, usePageTitle } from "./format";

const LINE_HEIGHT_PX = 20;

function DiffLines(props: { lines: readonly { op: " " | "+" | "-"; line: string }[] }) {
  return (
    <div class="diff-box" aria-label="配置差异">
      <For each={props.lines}>
        {(line) => (
          <div class={`diff-line ${line.op === "+" ? "diff-add" : line.op === "-" ? "diff-del" : ""}`}>
            {`${line.op === " " ? " " : line.op} ${line.line}`}
          </div>
        )}
      </For>
    </div>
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
      <div class={`issue-list issue-list-${props.kind}`} role={props.kind === "error" ? "alert" : undefined}>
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
}

function EditorForm(props: EditorFormProps) {
  const toast = useToast();
  const navigate = useNavigate();
  const [yaml, setYaml] = createSignal(props.initialYaml);
  const [note, setNote] = createSignal("");
  const [baseVersion, setBaseVersion] = createSignal<number | null>(props.baseVersion);
  const [errors, setErrors] = createSignal<ConfigIssue[]>([]);
  const [warnings, setWarnings] = createSignal<ConfigIssue[]>([]);
  const [conflict, setConflict] = createSignal<ConfigConflict | null>(null);
  const [busy, setBusy] = createSignal<"validate" | "save" | null>(null);
  const [importText, setImportText] = createSignal("");
  const [importFile, setImportFile] = createSignal<File | null>(null);
  const [importingSave, setImportingSave] = createSignal(false);

  let textareaEl: HTMLTextAreaElement | undefined;
  let gutterEl: HTMLPreElement | undefined;

  const lineCount = createMemo(() => Math.max(1, yaml().split("\n").length));
  const gutterText = createMemo(() =>
    Array.from({ length: lineCount() }, (_, i) => String(i + 1)).join("\n"),
  );

  const syncGutter = () => {
    if (textareaEl !== undefined && gutterEl !== undefined) {
      gutterEl.scrollTop = textareaEl.scrollTop;
    }
  };

  /** Best-effort jump: find the issue path's last segment in the text and select it. */
  const focusIssue = (issue: ConfigIssue) => {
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
          ta.scrollTop = Math.max(0, i * LINE_HEIGHT_PX - LINE_HEIGHT_PX * 3);
          syncGutter();
          return;
        }
        offset += line.length + 1;
      }
    }
    ta.setSelectionRange(0, 0);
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

  const doSave = async (text: string) => {
    setBusy("save");
    try {
      // Validate on demand is separate; saving always re-validates first.
      const check = await api.validateConfig(text);
      setErrors(check.errors);
      setWarnings(check.warnings);
      if (!check.ok) {
        toast.error("校验未通过，未保存。请先修正错误。");
        return;
      }
      const saved = await api.saveConfig({
        yaml: text,
        baseVersion: baseVersion(),
        note: note().trim() !== "" ? note() : null,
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
    } catch (error) {
      if (error instanceof ApiError) {
        const found = conflictFromError(error);
        if (error.status === 409 && found !== undefined) {
          setConflict(found);
          toast.error("版本冲突：当前生效版本已更新，未保存。你的文本已保留，可查看差异后处理。");
          return;
        }
        if (error.status === 400 && error.details !== null && typeof error.details === "object" && "errors" in error.details) {
          const details = error.details as { errors?: ConfigIssue[]; warnings?: ConfigIssue[] };
          setErrors(details.errors ?? []);
          setWarnings(details.warnings ?? []);
          toast.error("保存校验失败，未保存。");
          return;
        }
      }
      toast.error(`保存失败：${errorMessage(error)}`);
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
    await doSave(text);
    setImportingSave(false);
  };

  return (
    <div class="stack">
      <Show when={conflict()}>
        {(active) => (
          <div class="stack">
            <p class="banner banner-error" role="alert">
              版本冲突：当前生效版本已是{" "}
              {active().currentVersion === null ? "（尚无）" : `v${active().currentVersion}`}，
              你编辑的版本基线已过期，未保存。下方显示当前生效 YAML 与你提交文本的差异；你的文本已保留在编辑框中。
            </p>
            <section class="stack" aria-label="冲突差异">
              <h2 class="section-title">差异（当前生效 → 你的提交）</h2>
              <DiffLines lines={active().diff} />
              <details class="raw-json">
                <summary>查看当前生效 YAML 原文</summary>
                <CodeBlock code={active().currentYaml.replace(/\s+$/, "")} title="当前生效 YAML" wrap />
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
        说明：本页面仅提供 YAML 编辑视图（没有表单视图）；编辑框中的 YAML 就是保存的原文，校验与保存都以它为准。当前基线版本：
        {baseVersion() === null ? " （新建）" : ` v${baseVersion()}`}
        {props.repoLabel !== undefined ? `，仓库：${props.repoLabel}` : ""}
      </p>

      <Field label="配置 YAML" id="config-yaml" help="Tab 键插入两个空格。校验错误/警告可点击定位到大致行。">
        <div class="yaml-editor">
          <pre ref={gutterEl} class="yaml-gutter" aria-hidden="true">
            {gutterText()}
          </pre>
          <textarea
            ref={textareaEl}
            id="config-yaml"
            class="textarea yaml-textarea"
            rows={18}
            spellcheck={false}
            value={yaml()}
            aria-label="配置 YAML"
            onInput={(event) => {
              setYaml(event.currentTarget.value);
              syncGutter();
            }}
            onScroll={syncGutter}
            onKeyDown={(event) => {
              if (event.key === "Tab") {
                event.preventDefault();
                const ta = event.currentTarget;
                const start = ta.selectionStart;
                const end = ta.selectionEnd;
                ta.setRangeText("  ", start, end, "end");
                setYaml(ta.value);
              }
            }}
          />
        </div>
      </Field>

      <Field label="备注（可选）" id="config-note">
        <Input
          id="config-note"
          value={note()}
          placeholder="本次保存的说明"
          onInput={(event) => setNote(event.currentTarget.value)}
        />
      </Field>

      <p class="inline-flex">
        <Button
          variant="secondary"
          loading={busy() === "validate"}
          disabled={busy() !== null}
          onClick={() => void doValidate()}
        >
          校验（不保存）
        </Button>
        <Button loading={busy() === "save"} disabled={busy() !== null} onClick={() => void doSave(yaml())}>
          保存为新版本
        </Button>
      </p>

      <Card title="导入 YAML">
        <p class="muted">
          粘贴 YAML 或上传 .yml 文件导入；导入与编辑保存走同一条编译校验路径，校验通过才保存为新版本。
        </p>
        <Field label="粘贴 YAML" id="editor-import-yaml">
          <Textarea
            id="editor-import-yaml"
            rows={6}
            class="mono-area"
            value={importText()}
            onInput={(event) => setImportText(event.currentTarget.value)}
          />
        </Field>
        <Field label="或上传文件" id="editor-import-file">
          <input
            id="editor-import-file"
            type="file"
            accept=".yml,.yaml,text/yaml,text/plain"
            onChange={(event) => {
              const files = event.currentTarget.files;
              setImportFile(files !== null && files.length > 0 ? files[0]! : null);
            }}
          />
        </Field>
        <p class="inline-flex">
          <Button variant="secondary" onClick={() => void loadImportIntoEditor()}>
            <Upload size={16} />
            载入到编辑器
          </Button>
          <Button loading={importingSave()} disabled={importingSave()} onClick={() => void importAndSave()}>
            导入并保存为新版本
          </Button>
        </p>
      </Card>
    </div>
  );
}

function HistoryTable(props: {
  detail: ConfigDetailResponse;
  onActivated: () => void;
}) {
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
                    <A href={`/config/${seg(props.detail.project.id)}/revisions/${revision.version}`}>
                      查看
                    </A>
                    <A href={`/config/${seg(props.detail.project.id)}/revisions/${revision.version}`}>
                      与生效比较
                    </A>
                    <a href={configExportUrl(props.detail.project.id, revision.version)} class="inline-flex">
                      <Download size={14} />
                      导出 YAML
                    </a>
                    <Show when={!isActive()}>
                      <Button variant="secondary" size="sm" onClick={() => setActivateTarget(revision.version)}>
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
        description="从模板开始编辑 YAML：校验通过后保存为该仓库的第一个版本。仓库名以 YAML 中的 repo: 字段为准。"
        actions={<A href="/config" class={buttonClass({ variant: "ghost" })}>返回配置列表</A>}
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
              <EditorForm heading="新建配置" initialYaml={data().yaml} baseVersion={null} />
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
  usePageTitle("配置详情");

  return (
    <>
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
                  description="编辑器中的 YAML 即生效配置原文。保存基于当前生效版本生成新版本；版本过期时将显示冲突差异并保留你的文本。"
                  actions={
                    <>
                      <Show when={detail().activeVersion !== null}>
                        <a
                          href={configExportUrl(detail().project.id)}
                          class={buttonClass({ variant: "secondary" })}
                        >
                          <Download size={16} />
                          导出当前生效 YAML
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
                />
                <HistoryTable detail={detail()} onActivated={() => void refetch()} />
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
