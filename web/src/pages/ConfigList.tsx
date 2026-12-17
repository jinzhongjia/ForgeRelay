import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { Download, Pencil, Plus, Upload } from "lucide-solid";
import { api, configExportUrl } from "../api/client";
import { ApiError } from "../api/client";
import {
  Button,
  CodeBlock,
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
import { buttonClass } from "../ui/Button";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  seg,
  trackResourceUpdated,
  usePageTitle,
} from "./format";
import { useI18n } from "../i18n";

/** Extract the repo from a YAML document's top-level `repo:` line (import helper). */
export function repoFromYaml(yaml: string): string | null {
  const match = yaml.match(/^\s*repo:\s*(\S+)\s*$/m);
  return match !== null ? match[1]! : null;
}

export function ConfigListPage() {
  const { t } = useI18n();
  usePageTitle(() => t("config.title"));
  const toast = useToast();
  const navigate = useNavigate();
  const [configsRes, { refetch, mutate }] = createResource(() => api.configs());
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(configsRes, markUpdated);

  // Manual refresh: swap in only on success so the old list stays
  // visible while refetching and survives a failed refresh.
  const handleRefresh = async () => {
    const data = hasResourceData(configsRes)
      ? await api.configs()
      : await refetchOrThrow(configsRes, refetch);
    mutate(data);
    markUpdated();
  };

  const [importOpen, setImportOpen] = createSignal(false);
  const [importText, setImportText] = createSignal("");
  const [importNote, setImportNote] = createSignal("");
  const [importFile, setImportFile] = createSignal<File | null>(null);
  const [importFileText, setImportFileText] = createSignal("");
  const [importing, setImporting] = createSignal(false);
  const [importError, setImportError] = createSignal<string | null>(null);
  /** Read-only preview text for the import dialog (paste wins unless a file is chosen). */
  const importPreview = createMemo(() => (importFile() !== null ? importFileText() : importText()));

  const doImport = async () => {
    setImportError(null);
    let yaml = importText();
    const file = importFile();
    if (file !== null) {
      try {
        yaml = await file.text();
      } catch {
        setImportError(t("config.importReadFailed"));
        return;
      }
    }
    if (yaml.trim() === "") {
      setImportError(t("config.importEmpty"));
      return;
    }
    setImporting(true);
    try {
      const repo = repoFromYaml(yaml);
      const projects = configsRes()?.projects ?? [];
      const existing =
        repo !== null ? projects.find((project) => project.repo === repo) : undefined;
      const saved = await api.saveConfig({
        yaml,
        baseVersion: existing !== undefined ? existing.activeVersion : null,
        note: importNote().trim() !== "" ? importNote() : null,
        ...(existing !== undefined ? { projectId: existing.id } : {}),
      });
      toast.success(t("config.importSaved", { version: saved.version }));
      setImportOpen(false);
      void refetch();
      navigate(`/config/${seg(saved.projectId)}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setImportError(t("config.importConflict"));
      } else if (
        error instanceof ApiError &&
        error.details !== null &&
        typeof error.details === "object" &&
        "errors" in error.details
      ) {
        const errors = (
          error.details as {
            errors?: Array<{ path: readonly (string | number)[]; message: string }>;
          }
        ).errors;
        const first = errors?.[0];
        setImportError(
          first !== undefined
            ? t("config.importValidationFailedAt", {
                path: first.path.join("."),
                message: first.message,
              })
            : t("config.importValidationFailed"),
        );
      } else {
        setImportError(errorMessage(error, t("config.importFailed"), t));
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <PageHeader
        title={t("config.title")}
        description={t("config.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setImportError(null);
                setImportOpen(true);
              }}
            >
              <Upload size={16} />
              {t("config.import")}
            </Button>
            <A href="/config/new" class={buttonClass({ variant: "primary" })}>
              <Plus size={16} />
              {t("config.new")}
            </A>
          </>
        }
      />
      <Switch>
        <Match when={configsRes.loading && configsRes.latest === undefined}>
          <Table
            loading
            caption={t("config.list")}
            columns={[
              { label: t("table.repository") },
              { label: t("config.activeVersion") },
              { label: t("common.updatedAtLabel") },
              { label: t("table.actions") },
            ]}
          />
        </Match>
        <Match when={configsRes.error !== undefined}>
          <ErrorState
            message={errorMessage(configsRes.error, t("config.loadFailed"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={configsRes() !== undefined}>
          <Show when={configsRes()}>
            {(data) => (
              <Table
                caption={t("config.list")}
                empty={data().projects.length === 0}
                emptyTitle={t("config.noProjects")}
                emptyDescription={t("config.noProjectsDescription")}
                columns={[
                  { label: t("table.repository") },
                  { label: t("config.activeVersion") },
                  { label: t("common.updatedAtLabel") },
                  { label: t("table.actions") },
                ]}
              >
                <For each={data().projects}>
                  {(project) => (
                    <tr>
                      <td>
                        <A href={`/config/${seg(project.id)}`}>{project.repo}</A>
                      </td>
                      <td>
                        {project.activeVersion === null
                          ? t("config.none")
                          : `v${project.activeVersion}`}
                      </td>
                      <td>
                        <RelativeTime time={project.updatedAt} />
                      </td>
                      <td>
                        <span class="cell-actions">
                          <A
                            href={`/config/${seg(project.id)}`}
                            class={buttonClass({ variant: "ghost", size: "sm" })}
                          >
                            <Pencil size={14} />
                            {t("config.edit")}
                          </A>
                          <a
                            href={configExportUrl(project.id)}
                            class={buttonClass({ variant: "ghost", size: "sm" })}
                          >
                            <Download size={14} />
                            {t("config.export")}
                          </a>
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
        open={importOpen()}
        title={t("config.import")}
        description={t("config.importDescription")}
        wide
        onClose={() => setImportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)}>
              {t("action.cancel")}
            </Button>
            <Button loading={importing()} disabled={importing()} onClick={() => void doImport()}>
              <Upload size={16} />
              {t("config.importAndSave")}
            </Button>
          </>
        }
      >
        <Show when={importError() !== null}>
          <p class="banner banner-error" role="alert">
            {importError()}
          </p>
        </Show>
        <Field label={t("config.pasteYaml")} id="list-import-yaml">
          <Textarea
            id="list-import-yaml"
            rows={8}
            class="mono-area"
            value={importText()}
            placeholder={t("config.yamlPlaceholder")}
            onInput={(event) => setImportText(event.currentTarget.value)}
          />
        </Field>
        <Show when={importPreview().trim() !== ""}>
          <Field label={t("config.preview")}>
            <CodeBlock code={importPreview()} title={t("config.previewTitle")} lang="yaml" wrap />
          </Field>
        </Show>
        <Field label={t("config.uploadFile")} id="list-import-file">
          <input
            id="list-import-file"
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
        <Field label={t("config.importNote")} id="list-import-note">
          <Input
            id="list-import-note"
            value={importNote()}
            placeholder={t("config.importNotePlaceholder")}
            onInput={(event) => setImportNote(event.currentTarget.value)}
          />
        </Field>
      </Dialog>
    </>
  );
}
