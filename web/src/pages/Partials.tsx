import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { History, Pencil, Plus, Trash2 } from "lucide-solid";
import { api, ApiError } from "../api/client";
import {
  Button,
  Dialog,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RelativeTime,
  Table,
  Textarea,
  useToast,
} from "../ui";
import type {
  PartialRevisionResponse,
  PartialRevisionSummary,
  PartialSummary,
} from "../../../src/panel/api/types";
import { diffLines } from "./lineDiff";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  trackResourceUpdated,
  usePageTitle,
} from "./format";

/** Human-readable detail for a partials API error (409 conflict / in-use, 422 issues). */
function partialErrorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const details = error.details;
    if (details !== null && typeof details === "object") {
      const record = details as Record<string, unknown>;
      const usages = record["usages"];
      if (Array.isArray(usages) && usages.length > 0) {
        const list = usages
          .map((usage) => {
            const u = usage as { repo?: string; trigger?: string; step?: string };
            return `${u.repo ?? "?"} / ${u.trigger ?? "?"} / ${u.step ?? "?"}`;
          })
          .join("；");
        return `仍被以下生效配置引用，不能删除：${list}`;
      }
      if (typeof record["currentVersion"] === "number" || record["currentVersion"] === null) {
        return `版本冲突：当前最新版本为 v${String(record["currentVersion"] ?? "（无）")}，请关闭编辑后重新打开再保存`;
      }
      const errors = record["errors"];
      if (Array.isArray(errors) && errors.length > 0) {
        return errors
          .map((issue) => {
            const i = issue as { path?: readonly (string | number)[]; message?: string };
            const path = (i.path ?? []).map(String).join(".");
            return path !== "" ? `${path}: ${i.message ?? ""}` : (i.message ?? "");
          })
          .join("；");
      }
    }
    return error.message;
  }
  return errorMessage(error, fallback);
}

/** Restore errors: a 409 means the partial changed meanwhile — say so plainly. */
function restoreErrorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) {
    const details = error.details;
    if (details !== null && typeof details === "object") {
      const currentVersion = (details as Record<string, unknown>)["currentVersion"];
      if (typeof currentVersion === "number" || currentVersion === null) {
        return `内容已变化：当前最新版本为 v${String(currentVersion ?? "（无）")}，请重新加载后重试`;
      }
    }
    return "内容已变化，请重新加载后重试";
  }
  return partialErrorText(error, "恢复失败");
}

export function PartialsPage() {
  usePageTitle("提示词片段");
  const toast = useToast();
  const [partialsRes, { refetch, mutate }] = createResource(() =>
    api.partials({ includeDeleted: true }),
  );
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(partialsRes, markUpdated);

  const handleRefresh = async () => {
    const data = hasResourceData(partialsRes)
      ? await api.partials({ includeDeleted: true })
      : await refetchOrThrow(partialsRes, refetch);
    mutate(data);
    markUpdated();
  };

  // Editor state: editingPath === null means "create new".
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [editingPath, setEditingPath] = createSignal<string | null>(null);
  const [formPath, setFormPath] = createSignal("");
  const [formContent, setFormContent] = createSignal("");
  const [formNote, setFormNote] = createSignal("");
  const [formVersion, setFormVersion] = createSignal<number | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [editorError, setEditorError] = createSignal<string | null>(null);

  const openCreate = () => {
    setEditingPath(null);
    setFormPath("");
    setFormContent("");
    setFormNote("");
    setFormVersion(null);
    setEditorError(null);
    setEditorOpen(true);
  };

  const openEdit = async (summary: PartialSummary) => {
    setEditingPath(summary.path);
    setFormPath(summary.path);
    setFormContent("");
    setFormNote("");
    setFormVersion(summary.version);
    setEditorError(null);
    setEditorOpen(true);
    try {
      const detail = await api.partial(summary.path);
      // The user may have closed/reopened another editor meanwhile; only
      // hydrate when this is still the open edit target.
      if (editingPath() === summary.path && editorOpen()) {
        setFormContent(detail.content);
        setFormVersion(detail.version);
      }
    } catch (error) {
      if (editingPath() === summary.path) {
        setEditorError(partialErrorText(error, "片段内容加载失败"));
      }
    }
  };

  const doSave = async () => {
    setEditorError(null);
    const isCreate = editingPath() === null;
    const path = isCreate ? formPath().trim() : (editingPath() as string);
    if (path === "") {
      setEditorError("请填写片段路径，例如 partials/pr-review.md");
      return;
    }
    setSaving(true);
    try {
      const saved = await api.putPartial(path, {
        content: formContent(),
        baseVersion: isCreate ? null : formVersion(),
        note: formNote().trim() !== "" ? formNote() : null,
      });
      toast.success(`片段已保存为版本 ${saved.version}`);
      setEditorOpen(false);
      void refetch();
    } catch (error) {
      setEditorError(partialErrorText(error, "保存失败"));
    } finally {
      setSaving(false);
    }
  };

  // Delete confirmation state.
  const [deleteTarget, setDeleteTarget] = createSignal<PartialSummary | null>(null);
  const [deleting, setDeleting] = createSignal(false);
  const [deleteError, setDeleteError] = createSignal<string | null>(null);

  const doDelete = async () => {
    const target = deleteTarget();
    if (target === null) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      await api.deletePartial(target.path, target.version);
      toast.success("片段已删除");
      setDeleteTarget(null);
      void refetch();
    } catch (error) {
      setDeleteError(partialErrorText(error, "删除失败"));
    } finally {
      setDeleting(false);
    }
  };

  // History / restore state. currentVersion is null while the partial is
  // deleted (or not yet loaded); currentContent is "" in that case.
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [historyPath, setHistoryPath] = createSignal<string | null>(null);
  const [historyRevisions, setHistoryRevisions] = createSignal<PartialRevisionSummary[]>([]);
  const [historyLoading, setHistoryLoading] = createSignal(false);
  const [historyError, setHistoryError] = createSignal<string | null>(null);
  const [currentVersion, setCurrentVersion] = createSignal<number | null>(null);
  const [currentContent, setCurrentContent] = createSignal("");
  const [selectedVersion, setSelectedVersion] = createSignal<number | null>(null);
  const [selectedRevision, setSelectedRevision] = createSignal<PartialRevisionResponse | null>(
    null,
  );
  const [selectionError, setSelectionError] = createSignal<string | null>(null);

  const selectedDiff = createMemo(() =>
    diffLines(currentContent(), selectedRevision()?.content ?? ""),
  );

  const loadHistory = async (path: string) => {
    setHistoryPath(path);
    setHistoryOpen(true);
    setHistoryRevisions([]);
    setHistoryError(null);
    setCurrentVersion(null);
    setCurrentContent("");
    setSelectedVersion(null);
    setSelectedRevision(null);
    setSelectionError(null);
    setHistoryLoading(true);
    const stillCurrent = () => historyPath() === path && historyOpen();
    try {
      const revisions = await api.partialRevisions(path);
      if (!stillCurrent()) return;
      setHistoryRevisions(revisions.revisions);
      try {
        const detail = await api.partial(path);
        if (!stillCurrent()) return;
        setCurrentContent(detail.content);
        setCurrentVersion(detail.version);
      } catch (error) {
        if (!stillCurrent()) return;
        if (error instanceof ApiError && error.status === 404) {
          // Currently deleted: diff/restore operate against "no content".
          setCurrentContent("");
          setCurrentVersion(null);
        } else {
          setHistoryError(partialErrorText(error, "当前内容加载失败"));
        }
      }
    } catch (error) {
      if (stillCurrent()) {
        setHistoryError(partialErrorText(error, "历史版本加载失败"));
      }
    } finally {
      if (stillCurrent()) setHistoryLoading(false);
    }
  };

  const selectRevision = async (version: number) => {
    const path = historyPath();
    if (path === null) return;
    setSelectedVersion(version);
    setSelectedRevision(null);
    setSelectionError(null);
    try {
      const revision = await api.partialRevision(path, version);
      if (historyPath() === path && selectedVersion() === version) {
        setSelectedRevision(revision);
      }
    } catch (error) {
      if (historyPath() === path && selectedVersion() === version) {
        setSelectionError(partialErrorText(error, "版本内容加载失败"));
      }
    }
  };

  // Restore confirmation state.
  const [restoreTarget, setRestoreTarget] = createSignal<{
    path: string;
    version: number;
    baseVersion: number | null;
  } | null>(null);
  const [restoring, setRestoring] = createSignal(false);
  const [restoreError, setRestoreError] = createSignal<string | null>(null);

  const doRestore = async () => {
    const target = restoreTarget();
    if (target === null) return;
    setRestoreError(null);
    setRestoring(true);
    try {
      const restored = await api.restorePartial(target.path, {
        version: target.version,
        baseVersion: target.baseVersion,
      });
      toast.success(`片段已恢复为版本 ${restored.version}`);
      setRestoreTarget(null);
      void refetch();
      await loadHistory(target.path);
    } catch (error) {
      setRestoreError(restoreErrorText(error));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <>
      <PageHeader
        title="提示词片段"
        description="全局片段库：所有项目的配置都可通过 prompt 的 include 引用；编辑后下一次分发立即生效。片段只能使用静态模板变量（不能用 inputs.* 和 routing.*）。"
        onRefresh={() => void handleRefresh()}
        updatedAt={updatedAt()}
        actions={
          <Button variant="primary" onClick={openCreate}>
            <Plus size={16} />
            新建片段
          </Button>
        }
      />
      <Switch>
        <Match when={partialsRes.loading && partialsRes.latest === undefined}>
          <Table
            loading
            caption="提示词片段"
            columns={[
              { label: "路径" },
              { label: "版本" },
              { label: "大小" },
              { label: "更新时间" },
              { label: "更新者" },
              { label: "操作" },
            ]}
          />
        </Match>
        <Match when={partialsRes.error !== undefined}>
          <ErrorState
            message={errorMessage(partialsRes.error, "片段列表加载失败")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={partialsRes() !== undefined}>
          <Show when={partialsRes()}>
            {(data) => (
              <>
                <Table
                  caption="提示词片段"
                  empty={data().partials.length === 0}
                  emptyTitle="暂无片段"
                  emptyDescription="点击「新建片段」创建第一篇全局片段，然后在配置的 prompt 里用 include 引用它。"
                  columns={[
                    { label: "路径" },
                    { label: "版本" },
                    { label: "大小" },
                    { label: "更新时间" },
                    { label: "更新者" },
                    { label: "操作" },
                  ]}
                >
                  <For each={data().partials}>
                    {(partial) => (
                      <tr>
                        <td>{partial.path}</td>
                        <td>v{partial.version}</td>
                        <td>{partial.bytes.toLocaleString()} B</td>
                        <td>
                          <RelativeTime time={partial.updatedAt} />
                        </td>
                        <td>{partial.updatedBy}</td>
                        <td>
                          <span class="cell-actions">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void loadHistory(partial.path)}
                            >
                              <History size={14} />
                              历史
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void openEdit(partial)}
                            >
                              <Pencil size={14} />
                              编辑
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setDeleteError(null);
                                setDeleteTarget(partial);
                              }}
                            >
                              <Trash2 size={14} />
                              删除
                            </Button>
                          </span>
                        </td>
                      </tr>
                    )}
                  </For>
                </Table>
                <Show when={(data().deleted ?? []).length > 0}>
                  <h2>已删除片段</h2>
                  <p class="muted">
                    以下片段当前已删除；打开历史后选择任一未删除版本即可恢复（恢复会生成新版本）。
                  </p>
                  <Table
                    caption="已删除片段"
                    columns={[
                      { label: "路径" },
                      { label: "删除版本" },
                      { label: "删除时间" },
                      { label: "删除者" },
                      { label: "操作" },
                    ]}
                  >
                    <For each={data().deleted ?? []}>
                      {(partial) => (
                        <tr>
                          <td>{partial.path}</td>
                          <td>v{partial.version}（已删除）</td>
                          <td>
                            <RelativeTime time={partial.updatedAt} />
                          </td>
                          <td>{partial.updatedBy ?? "—"}</td>
                          <td>
                            <span class="cell-actions">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void loadHistory(partial.path)}
                              >
                                <History size={14} />
                                历史
                              </Button>
                            </span>
                          </td>
                        </tr>
                      )}
                    </For>
                  </Table>
                </Show>
              </>
            )}
          </Show>
        </Match>
      </Switch>

      <Dialog
        open={editorOpen()}
        title={editingPath() === null ? "新建片段" : `编辑片段 · ${editingPath() ?? ""}`}
        description="片段为全局共享：保存后所有引用它的项目在下一次分发时立即使用新内容。只能使用静态模板变量，例如 ${{ event.title }}、${{ paseo.prompt }}；不能使用 inputs.* 或 routing.*。"
        wide
        onClose={() => setEditorOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditorOpen(false)}>
              取消
            </Button>
            <Button loading={saving()} disabled={saving()} onClick={() => void doSave()}>
              保存
            </Button>
          </>
        }
      >
        <Show when={editorError() !== null}>
          <p class="banner banner-error" role="alert">
            {editorError()}
          </p>
        </Show>
        <Show
          when={editingPath() === null}
          fallback={
            <p class="muted">
              路径：<span>{editingPath() ?? ""}</span>
              {formVersion() !== null ? ` · 当前版本 v${formVersion()}` : ""}
            </p>
          }
        >
          <Field
            label="路径"
            id="partial-path"
            help="相对路径，如 partials/pr-review.md；不能以 / 开头，也不能包含 . 或 .. 段"
          >
            <Input
              id="partial-path"
              class="mono-area"
              value={formPath()}
              placeholder="partials/pr-review.md"
              onInput={(event) => setFormPath(event.currentTarget.value)}
            />
          </Field>
        </Show>
        <Field label="内容" id="partial-content">
          <Textarea
            id="partial-content"
            rows={14}
            class="mono-area"
            value={formContent()}
            placeholder={"# 审查要求\n检查 ${{ event.title }} …"}
            onInput={(event) => setFormContent(event.currentTarget.value)}
          />
        </Field>
        <Field label="备注（可选）" id="partial-note">
          <Input
            id="partial-note"
            value={formNote()}
            placeholder="本次修改说明"
            onInput={(event) => setFormNote(event.currentTarget.value)}
          />
        </Field>
      </Dialog>

      <Dialog
        open={deleteTarget() !== null}
        title="删除片段"
        description={`确定删除 ${deleteTarget()?.path ?? ""}？正在引用它的生效配置会阻止删除。`}
        onClose={() => setDeleteTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={deleting()}
              disabled={deleting()}
              onClick={() => void doDelete()}
            >
              确认删除
            </Button>
          </>
        }
      >
        <Show when={deleteError() !== null}>
          <p class="banner banner-error" role="alert">
            {deleteError()}
          </p>
        </Show>
      </Dialog>

      <Dialog
        open={historyOpen()}
        title={`历史版本 · ${historyPath() ?? ""}`}
        description="选择任意历史版本查看内容，并可将其恢复为新的当前版本；恢复后下一次分发立即生效。删除版本不能恢复。"
        wide
        onClose={() => setHistoryOpen(false)}
        footer={
          <Button variant="ghost" onClick={() => setHistoryOpen(false)}>
            关闭
          </Button>
        }
      >
        <Show when={historyError() !== null}>
          <p class="banner banner-error" role="alert">
            {historyError()}
          </p>
        </Show>
        <Show when={!historyLoading()} fallback={<p class="muted">正在加载历史版本…</p>}>
          <div class="stack">
            <ul>
              <For each={historyRevisions()}>
                {(revision) => (
                  <li>
                    <Button
                      variant={selectedVersion() === revision.version ? "primary" : "ghost"}
                      size="sm"
                      onClick={() => void selectRevision(revision.version)}
                    >
                      v{revision.version}
                      {revision.deleted ? " · 已删除" : ""}
                      {!revision.deleted && currentVersion() === revision.version ? " · 当前" : ""}
                    </Button>{" "}
                    <span class="muted">
                      {revision.createdBy ?? "—"} · <RelativeTime time={revision.createdAt} /> ·{" "}
                      {revision.bytes.toLocaleString()} B
                    </span>
                  </li>
                )}
              </For>
            </ul>
            <Show when={selectionError() !== null}>
              <p class="banner banner-error" role="alert">
                {selectionError()}
              </p>
            </Show>
            <Show
              when={selectedRevision()}
              fallback={<p class="muted">选择上方版本查看内容，并与当前内容进行比较。</p>}
            >
              {(revision) => (
                <div class="stack">
                  <h3>
                    版本内容 v{revision().version}
                    {revision().deleted ? "（已删除）" : ""}
                  </h3>
                  <pre class="diff-box">{revision().content ?? ""}</pre>
                  <h3>与当前内容的差异</h3>
                  <p class="muted">
                    {currentVersion() === null
                      ? "当前片段已删除，以下差异即该版本相对空内容的全部新增行。"
                      : `相对当前版本 v${currentVersion()}：「+」为该版本新增、「-」为当前版本独有。`}
                  </p>
                  <section class="diff-box" aria-label="与当前内容的差异">
                    <For each={selectedDiff()}>
                      {(line) => (
                        <div
                          class={`diff-line ${line.op === "+" ? "diff-add" : line.op === "-" ? "diff-del" : ""}`}
                        >
                          {`${line.op === " " ? " " : line.op} ${line.line}`}
                        </div>
                      )}
                    </For>
                  </section>
                  <Show
                    when={!revision().deleted && selectedVersion() !== currentVersion()}
                    fallback={
                      <p class="muted">
                        {revision().deleted
                          ? "删除版本不能恢复，请选择其他版本。"
                          : "已是当前版本，无需恢复。"}
                      </p>
                    }
                  >
                    <div>
                      <Button
                        variant="primary"
                        onClick={() => {
                          setRestoreError(null);
                          setRestoreTarget({
                            path: historyPath() ?? "",
                            version: selectedVersion() as number,
                            baseVersion: currentVersion(),
                          });
                        }}
                      >
                        恢复此版本
                      </Button>
                    </div>
                  </Show>
                </div>
              )}
            </Show>
          </div>
        </Show>
      </Dialog>

      <Dialog
        open={restoreTarget() !== null}
        title="恢复片段版本"
        description={`确定将 ${restoreTarget()?.path ?? ""} 恢复到版本 v${restoreTarget()?.version ?? ""}？恢复会生成一个新版本，当前内容保持不变；下一次分发立即生效。`}
        onClose={() => setRestoreTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRestoreTarget(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={restoring()}
              disabled={restoring()}
              onClick={() => void doRestore()}
            >
              确认恢复
            </Button>
          </>
        }
      >
        <Show when={restoreError() !== null}>
          <p class="banner banner-error" role="alert">
            {restoreError()}
          </p>
        </Show>
      </Dialog>
    </>
  );
}
