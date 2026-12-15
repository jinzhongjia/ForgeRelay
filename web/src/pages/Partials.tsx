import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { Pencil, Plus, Trash2 } from "lucide-solid";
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
import type { PartialSummary } from "../../../src/panel/api/types";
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

export function PartialsPage() {
  usePageTitle("提示词片段");
  const toast = useToast();
  const [partialsRes, { refetch, mutate }] = createResource(() => api.partials());
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(partialsRes, markUpdated);

  const handleRefresh = async () => {
    const data = hasResourceData(partialsRes)
      ? await api.partials()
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
            columns={[{ label: "路径" }, { label: "版本" }, { label: "大小" }, { label: "更新时间" }, { label: "更新者" }, { label: "操作" }]}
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
            <Button variant="danger" loading={deleting()} disabled={deleting()} onClick={() => void doDelete()}>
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
    </>
  );
}
