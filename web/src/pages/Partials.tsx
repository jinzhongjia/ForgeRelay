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
import type { MessageParams } from "../../../src/i18n/core/messages";
import { useI18n, type TranslationKey } from "../i18n";
import { closeParenFor, colonFor, listSeparatorFor, openParenFor } from "../i18n/format";
import type { SupportedLocale } from "../../../src/i18n/core/locales";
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
function partialErrorText(
  error: unknown,
  fallback: string,
  t: (key: TranslationKey, params?: MessageParams) => string,
  locale: SupportedLocale,
): string {
  const separator = listSeparatorFor(locale);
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
          .join(separator);
        return t("partials.errorInUse", { list });
      }
      if (typeof record["currentVersion"] === "number" || record["currentVersion"] === null) {
        return t("partials.errorConflictVersion", {
          version:
            record["currentVersion"] === null ? t("config.none") : String(record["currentVersion"]),
        });
      }
      const errors = record["errors"];
      if (Array.isArray(errors) && errors.length > 0) {
        return errors
          .map((issue) => {
            const i = issue as { path?: readonly (string | number)[]; message?: string };
            const path = (i.path ?? []).map(String).join(".");
            return path !== "" ? `${path}${colonFor(locale)}${i.message ?? ""}` : (i.message ?? "");
          })
          .join(separator);
      }
    }
    return error.message;
  }
  return errorMessage(error, fallback, t);
}

/** Restore errors: a 409 means the partial changed meanwhile — say so plainly. */
function restoreErrorText(
  error: unknown,
  t: (key: TranslationKey, params?: MessageParams) => string,
  locale: SupportedLocale,
): string {
  if (error instanceof ApiError && error.status === 409) {
    const details = error.details;
    if (details !== null && typeof details === "object") {
      const currentVersion = (details as Record<string, unknown>)["currentVersion"];
      if (typeof currentVersion === "number" || currentVersion === null) {
        return t("partials.errorChangedVersion", {
          version: currentVersion === null ? t("config.none") : String(currentVersion),
        });
      }
    }
    return t("partials.errorChanged");
  }
  return partialErrorText(error, t("partials.restoreFailed"), t, locale);
}

export function PartialsPage() {
  const { t, locale, formatNumber } = useI18n();
  usePageTitle(() => t("partials.title"));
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
        setEditorError(partialErrorText(error, t("partials.contentLoadFailed"), t, locale()));
      }
    }
  };

  const doSave = async () => {
    setEditorError(null);
    const isCreate = editingPath() === null;
    const path = isCreate ? formPath().trim() : (editingPath() as string);
    if (path === "") {
      setEditorError(t("partials.pathRequired"));
      return;
    }
    setSaving(true);
    try {
      const saved = await api.putPartial(path, {
        content: formContent(),
        baseVersion: isCreate ? null : formVersion(),
        note: formNote().trim() !== "" ? formNote() : null,
      });
      toast.success(t("partials.saved", { version: saved.version }));
      setEditorOpen(false);
      void refetch();
    } catch (error) {
      setEditorError(partialErrorText(error, t("partials.saveFailed"), t, locale()));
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
      toast.success(t("partials.deleted"));
      setDeleteTarget(null);
      void refetch();
    } catch (error) {
      setDeleteError(partialErrorText(error, t("partials.deleteFailed"), t, locale()));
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
          setHistoryError(
            partialErrorText(error, t("partials.currentContentLoadFailed"), t, locale()),
          );
        }
      }
    } catch (error) {
      if (stillCurrent()) {
        setHistoryError(partialErrorText(error, t("partials.historyLoadFailed"), t, locale()));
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
        setSelectionError(partialErrorText(error, t("partials.versionLoadFailed"), t, locale()));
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
      toast.success(t("partials.restored", { version: restored.version }));
      setRestoreTarget(null);
      void refetch();
      await loadHistory(target.path);
    } catch (error) {
      setRestoreError(restoreErrorText(error, t, locale()));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <>
      <PageHeader
        title={t("partials.title")}
        description={t("partials.description")}
        onRefresh={() => void handleRefresh()}
        updatedAt={updatedAt()}
        actions={
          <Button variant="primary" onClick={openCreate}>
            <Plus size={16} />
            {t("partials.new")}
          </Button>
        }
      />
      <Switch>
        <Match when={partialsRes.loading && partialsRes.latest === undefined}>
          <Table
            loading
            caption={t("partials.title")}
            columns={[
              { label: t("partials.path") },
              { label: t("partials.version") },
              { label: t("partials.size") },
              { label: t("common.updatedAtLabel") },
              { label: t("partials.updatedBy") },
              { label: t("table.actions") },
            ]}
          />
        </Match>
        <Match when={partialsRes.error !== undefined}>
          <ErrorState
            message={errorMessage(partialsRes.error, t("partials.listLoadFailed"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={partialsRes() !== undefined}>
          <Show when={partialsRes()}>
            {(data) => (
              <>
                <Table
                  caption={t("partials.title")}
                  empty={data().partials.length === 0}
                  emptyTitle={t("partials.emptyTitle")}
                  emptyDescription={t("partials.emptyDescription")}
                  columns={[
                    { label: t("partials.path") },
                    { label: t("partials.version") },
                    { label: t("partials.size") },
                    { label: t("common.updatedAtLabel") },
                    { label: t("partials.updatedBy") },
                    { label: t("table.actions") },
                  ]}
                >
                  <For each={data().partials}>
                    {(partial) => (
                      <tr>
                        <td>{partial.path}</td>
                        <td>v{partial.version}</td>
                        <td>{formatNumber(partial.bytes)} B</td>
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
                              {t("partials.history")}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void openEdit(partial)}
                            >
                              <Pencil size={14} />
                              {t("partials.edit")}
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
                              {t("partials.delete")}
                            </Button>
                          </span>
                        </td>
                      </tr>
                    )}
                  </For>
                </Table>
                <Show when={(data().deleted ?? []).length > 0}>
                  <h2>{t("partials.deletedPartial")}</h2>
                  <p class="muted">{t("partials.deletedPartialDescription")}</p>
                  <Table
                    caption={t("partials.deletedPartial")}
                    columns={[
                      { label: t("partials.path") },
                      { label: t("partials.deletedVersion") },
                      { label: t("partials.deletedAt") },
                      { label: t("partials.deletedBy") },
                      { label: t("table.actions") },
                    ]}
                  >
                    <For each={data().deleted ?? []}>
                      {(partial) => (
                        <tr>
                          <td>{partial.path}</td>
                          <td>
                            v{partial.version}
                            {openParenFor(locale())}
                            {t("partials.deleted")}
                            {closeParenFor(locale())}
                          </td>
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
                                {t("partials.history")}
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
        title={
          editingPath() === null
            ? t("partials.new")
            : t("partials.editTitle", { path: editingPath() ?? "" })
        }
        description={t("partials.editorDescription")}
        wide
        onClose={() => setEditorOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditorOpen(false)}>
              {t("action.cancel")}
            </Button>
            <Button loading={saving()} disabled={saving()} onClick={() => void doSave()}>
              {t("action.save")}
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
              {t("partials.pathCurrent", {
                path: editingPath() ?? "",
                version:
                  formVersion() !== null
                    ? t("partials.versionSuffix", { version: formVersion()! })
                    : "",
              })}
            </p>
          }
        >
          <Field label={t("partials.path")} id="partial-path" help={t("partials.pathHelp")}>
            <Input
              id="partial-path"
              class="mono-area"
              value={formPath()}
              placeholder="partials/pr-review.md"
              onInput={(event) => setFormPath(event.currentTarget.value)}
            />
          </Field>
        </Show>
        <Field label={t("partials.content")} id="partial-content">
          <Textarea
            id="partial-content"
            rows={14}
            class="mono-area"
            value={formContent()}
            placeholder={t("partials.contentPlaceholder")}
            onInput={(event) => setFormContent(event.currentTarget.value)}
          />
        </Field>
        <Field label={t("config.importNote")} id="partial-note">
          <Input
            id="partial-note"
            value={formNote()}
            placeholder={t("partials.notePlaceholder")}
            onInput={(event) => setFormNote(event.currentTarget.value)}
          />
        </Field>
      </Dialog>

      <Dialog
        open={deleteTarget() !== null}
        title={t("partials.deleteTitle")}
        description={t("partials.deleteDescription", { path: deleteTarget()?.path ?? "" })}
        onClose={() => setDeleteTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t("action.cancel")}
            </Button>
            <Button
              variant="danger"
              loading={deleting()}
              disabled={deleting()}
              onClick={() => void doDelete()}
            >
              {t("partials.confirmDelete")}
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
        title={t("partials.historyTitle", { path: historyPath() ?? "" })}
        description={t("partials.historyDescription")}
        wide
        onClose={() => setHistoryOpen(false)}
        footer={
          <Button variant="ghost" onClick={() => setHistoryOpen(false)}>
            {t("action.close")}
          </Button>
        }
      >
        <Show when={historyError() !== null}>
          <p class="banner banner-error" role="alert">
            {historyError()}
          </p>
        </Show>
        <Show
          when={!historyLoading()}
          fallback={<p class="muted">{t("partials.historyLoading")}</p>}
        >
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
                      {revision.deleted ? ` · ${t("partials.deleted")}` : ""}
                      {!revision.deleted && currentVersion() === revision.version
                        ? ` · ${t("partials.current")}`
                        : ""}
                    </Button>{" "}
                    <span class="muted">
                      {revision.createdBy ?? "—"} · <RelativeTime time={revision.createdAt} /> ·{" "}
                      {formatNumber(revision.bytes)} B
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
              fallback={<p class="muted">{t("partials.selectPrompt")}</p>}
            >
              {(revision) => (
                <div class="stack">
                  <h3>
                    {t("partials.versionContent", { version: revision().version })}
                    {revision().deleted
                      ? `${openParenFor(locale())}${t("partials.deleted")}${closeParenFor(locale())}`
                      : ""}
                  </h3>
                  <pre class="diff-box">{revision().content ?? ""}</pre>
                  <h3>{t("partials.diffAgainstCurrent")}</h3>
                  <p class="muted">
                    {currentVersion() === null
                      ? t("partials.diffDeleted")
                      : t("partials.diffVersions", { version: currentVersion()! })}
                  </p>
                  <section class="diff-box" aria-label={t("partials.diffAgainstCurrent")}>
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
                          ? t("partials.noRestoreDeleted")
                          : t("partials.noRestoreCurrent")}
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
                        {t("partials.restore")}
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
        title={t("partials.restoreTitle")}
        description={t("partials.restoreDescription", {
          path: restoreTarget()?.path ?? "",
          version: restoreTarget()?.version ?? "",
        })}
        onClose={() => setRestoreTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRestoreTarget(null)}>
              {t("action.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={restoring()}
              disabled={restoring()}
              onClick={() => void doRestore()}
            >
              {t("partials.confirmRestore")}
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
