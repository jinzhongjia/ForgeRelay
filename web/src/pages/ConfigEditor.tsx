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
  ProjectScheduleItem,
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
import { useI18n } from "../i18n";
import { colonFor } from "../i18n/format";
import { ConfigGuiForm } from "./ConfigGuiForm";
import { formatGuiConfig, parseGuiConfig, type JsonRecord } from "../config/gui";

function DiffLines(props: { lines: readonly { op: " " | "+" | "-"; line: string }[] }) {
  const { t } = useI18n();
  return (
    <section class="diff-box" aria-label={t("editor.conflictDiff")}>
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
  const { t, locale } = useI18n();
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
                  title={t("editor.issueFocusTitle")}
                  onClick={() => props.onFocusIssue(issue)}
                >
                  <code>{issuePathText(issue.path, t("editor.rootPath"))}</code>
                  {colonFor(locale())}
                  {issue.message}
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
  /** Controlled by the page header's "Import YAML" button (P6). */
  importOpen: () => boolean;
  setImportOpen: (open: boolean) => void;
}

function EditorForm(props: EditorFormProps) {
  const { t, locale } = useI18n();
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
        toast.error(
          t("editor.formSwitchParseFailed", {
            message:
              parsed.error === "config_not_object" ? t("editor.parseObjectRequired") : parsed.error,
          }),
        );
        return;
      }
    }
    setMode(next);
  };

  const updateGuiDoc = (mutator: (draft: JsonRecord) => void) => {
    const parsed = parseGuiConfig(yaml());
    if (!parsed.ok) {
      toast.error(t("editor.formUnavailable"));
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
      toast.error(
        t("editor.validateRequestFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
      return false;
    }
  };

  const doValidate = async () => {
    setBusy("validate");
    const ok = await runValidate(yaml());
    setBusy(null);
    if (ok) toast.success(t("editor.validatePassed"));
    else toast.error(t("editor.validateFailed"));
  };

  const doSave = async (text: string, noteOverride?: string | null): Promise<boolean> => {
    setBusy("save");
    try {
      // Validate on demand is separate; saving always re-validates first.
      const check = await api.validateConfig(text);
      setErrors(check.errors);
      setWarnings(check.warnings);
      if (!check.ok) {
        toast.error(t("editor.validateNotSaved"));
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
      const warningNote = saved.warnings.length > 0 ? t("editor.warningNote") : "";
      toast.success(t("editor.saved", { version: saved.version, warning: warningNote }));
      if (props.projectId === undefined) {
        navigate(`/config/${seg(saved.projectId)}`);
      }
      return true;
    } catch (error) {
      if (error instanceof ApiError) {
        const found = conflictFromError(error);
        if (error.status === 409 && found !== undefined) {
          setConflict(found);
          toast.error(t("editor.conflictToast"));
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
          toast.error(t("editor.saveValidationFailed"));
          return false;
        }
      }
      toast.error(t("editor.saveFailed", { message: errorMessage(error, t("error.unknown"), t) }));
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
    toast.info(t("editor.conflictLoaded"));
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
      toast.error(t("editor.aiRequireDescription"));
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
      setAiError(errorMessage(error, t("editor.aiFailed"), t));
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
    toast.success(t("editor.aiApplied"));
  };

  const readImport = async (): Promise<string | null> => {
    const file = importFile();
    if (file !== null) {
      try {
        return await file.text();
      } catch {
        toast.error(t("config.importReadFailed"));
        return null;
      }
    }
    return importText();
  };

  const loadImportIntoEditor = async () => {
    const text = await readImport();
    if (text === null) return;
    if (text.trim() === "") {
      toast.error(t("editor.importEmpty"));
      return;
    }
    setYaml(text);
    setMode("yaml");
    props.setImportOpen(false);
    toast.success(t("editor.importLoaded"));
  };

  const importAndSave = async () => {
    const text = await readImport();
    if (text === null) return;
    if (text.trim() === "") {
      toast.error(t("editor.importEmpty"));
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
              {t("editor.conflictBanner", {
                version:
                  active().currentVersion === null
                    ? t("editor.noActiveVersion")
                    : `v${active().currentVersion}`,
              })}
            </p>
            <section class="stack" aria-label={t("editor.conflictDiff")}>
              <h2 class="section-title">{t("editor.diffTitle")}</h2>
              <DiffLines lines={active().diff} />
              <details class="raw-json">
                <summary>{t("editor.currentActiveYaml")}</summary>
                <CodeBlock
                  code={active().currentYaml.replace(/\s+$/, "")}
                  title={t("editor.currentYaml")}
                  lang="yaml"
                  wrap
                />
              </details>
              <p class="inline-flex">
                <Button onClick={saveOnLatestBase}>{t("editor.saveOnLatest")}</Button>
                <Button variant="secondary" onClick={loadConflictCurrent}>
                  {t("editor.saveConflictReload")}
                </Button>
              </p>
            </section>
          </div>
        )}
      </Show>

      <IssueList
        title={t("editor.errors")}
        kind="error"
        issues={errors()}
        onFocusIssue={focusIssue}
      />
      <IssueList
        title={t("editor.warnings")}
        kind="warning"
        issues={warnings()}
        onFocusIssue={focusIssue}
      />

      <p class="muted">
        {t("editor.baseVersion", {
          version: baseVersion() === null ? t("editor.newBaseline") : `v${baseVersion()}`,
          repo:
            props.repoLabel !== undefined ? t("editor.repoSuffix", { repo: props.repoLabel }) : "",
        })}
      </p>

      <section class="stack" aria-label={t("config.title")}>
        <Tabs
          tabs={[
            { id: "form", label: t("editor.form") },
            { id: "yaml", label: "YAML" },
          ]}
          active={mode()}
          onChange={(id) => switchMode(id === "form" ? "form" : "yaml")}
        />
        <Show
          when={mode() === "form"}
          fallback={
            <Field
              label={t("editor.configYaml")}
              id="config-yaml"
              help={t("editor.configYamlHelp")}
            >
              <YamlEditor
                id="config-yaml"
                value={yaml()}
                ariaLabel={t("editor.configYaml")}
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
                {t("editor.formParseError")}
              </p>
            }
          >
            {(doc) => <ConfigGuiForm doc={doc()} onChange={updateGuiDoc} />}
          </Show>
        </Show>
      </section>

      <Field label={t("config.importNote")} id="config-note">
        <Input
          id="config-note"
          value={note()}
          placeholder={t("editor.notePlaceholder")}
          onInput={(event) => setNote(event.currentTarget.value)}
        />
      </Field>

      <p class="inline-flex">
        <Button variant="secondary" disabled={busy() !== null} onClick={openAiDialog}>
          <Sparkles size={16} />
          {t("editor.ai")}
        </Button>
        <Button
          variant="secondary"
          loading={busy() === "validate"}
          disabled={busy() !== null}
          onClick={() => void doValidate()}
        >
          {t("editor.validate")}
        </Button>
        <Button
          loading={busy() === "save"}
          disabled={busy() !== null}
          onClick={() => void doSave(yaml())}
        >
          {t("editor.saveAsNewVersion")}
        </Button>
      </p>

      <Dialog
        open={aiOpen()}
        title={t("editor.aiTitle")}
        description={t("editor.aiDescription")}
        wide
        onClose={() => {
          if (!aiBusy()) setAiOpen(false);
        }}
        footer={
          <>
            <Button variant="ghost" disabled={aiBusy()} onClick={() => setAiOpen(false)}>
              {t("action.close")}
            </Button>
            <Button
              variant="secondary"
              loading={aiBusy()}
              disabled={aiBusy()}
              onClick={() => void generateWithAi()}
            >
              {aiResult() === null ? t("editor.aiGenerate") : t("editor.aiRegenerate")}
            </Button>
            <Button disabled={aiBusy() || aiResult() === null} onClick={applyAiResult}>
              {t("editor.aiLoaded")}
            </Button>
          </>
        }
      >
        <Field
          label={t("editor.aiDescriptionLabel")}
          id="ai-config-description"
          help={t("editor.aiHelp")}
        >
          <Textarea
            id="ai-config-description"
            rows={5}
            value={aiDescription()}
            placeholder={t("editor.aiPlaceholder")}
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
            <strong>{t("editor.aiIssues")}</strong>
            <ul>
              <For each={aiIssues()}>
                {(issue) => (
                  <li>
                    <code>{issuePathText(issue.path, t("editor.rootPath"))}</code>
                    {colonFor(locale())}
                    {issue.message}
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
                {t("editor.aiModel", { model: result().model, attempts: result().attempts })}
              </p>
              <Show when={result().explanation.trim() !== ""}>
                <p>{result().explanation}</p>
              </Show>
              <Show when={result().warnings.length > 0}>
                <div class="issue-list issue-list-warning">
                  <strong>{t("editor.warnings")}</strong>
                  <ul>
                    <For each={result().warnings}>
                      {(issue) => (
                        <li>
                          <code>{issuePathText(issue.path, t("editor.rootPath"))}</code>
                          {colonFor(locale())}
                          {issue.message}
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
              <section class="stack" aria-label={t("editor.aiDiff")}>
                <h3 class="section-title">{t("editor.diffAgainstEditor")}</h3>
                <DiffLines lines={result().diff} />
              </section>
              <details class="raw-json">
                <summary>{t("editor.generateYaml")}</summary>
                <CodeBlock
                  code={result().yaml.replace(/\s+$/, "")}
                  title={t("editor.aiYaml")}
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
        title={t("config.import")}
        description={t("editor.importDescription")}
        wide
        onClose={() => props.setImportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => props.setImportOpen(false)}>
              {t("action.cancel")}
            </Button>
            <Button variant="secondary" onClick={() => void loadImportIntoEditor()}>
              <Upload size={16} />
              {t("editor.aiLoaded")}
            </Button>
            <Button
              loading={importingSave()}
              disabled={importingSave()}
              onClick={() => void importAndSave()}
            >
              {t("config.importAndSave")}
            </Button>
          </>
        }
      >
        <Field label={t("config.pasteYaml")} id="editor-import-yaml">
          <Textarea
            id="editor-import-yaml"
            rows={8}
            class="mono-area"
            value={importText()}
            onInput={(event) => setImportText(event.currentTarget.value)}
          />
        </Field>
        <Show when={importPreview().trim() !== ""}>
          <Field label={t("config.preview")}>
            <CodeBlock code={importPreview()} title={t("config.previewTitle")} lang="yaml" wrap />
          </Field>
        </Show>
        <Field label={t("config.uploadFile")} id="editor-import-file">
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
        <Field label={t("config.importNote")} id="editor-import-note">
          <Input
            id="editor-import-note"
            value={importNote()}
            placeholder={t("config.importNotePlaceholder")}
            onInput={(event) => setImportNote(event.currentTarget.value)}
          />
        </Field>
      </Dialog>
    </div>
  );
}

function formatInZone(ms: number, timeZone: string | undefined, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      ...(timeZone === undefined ? {} : { timeZone }),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function ScheduleStatusCard(props: { schedule: ProjectScheduleItem }) {
  const { t, locale } = useI18n();
  const item = () => props.schedule;
  const resultLabel = (value: string | null): string => {
    if (value === null) return "—";
    if (value === "started") return t("schedules.result.started");
    if (value === "skipped") return t("schedules.result.skipped");
    return value;
  };
  const reasonLabel = (value: string | null): string => {
    if (value === null) return "—";
    if (value === "previous_run_active") return t("schedules.reason.previous_run_active");
    if (value === "no_changes") return t("schedules.reason.no_changes");
    if (value === "repo_unavailable") return t("schedules.reason.repo_unavailable");
    return value;
  };
  const warningLabel = (value: string | null): string => {
    if (value === null) return "—";
    if (value === "change_check_failed") return t("schedules.warning.change_check_failed");
    if (value === "change_list_too_long") return t("schedules.warning.change_list_too_long");
    return value;
  };
  const checkLabel = (name: string): string => {
    if (name === "default_branch") return t("schedules.check.default_branch");
    if (name === "open_pull_requests") return t("schedules.check.open_pull_requests");
    if (name === "open_issues") return t("schedules.check.open_issues");
    return name;
  };
  return (
    <div class="config-array-item stack" data-testid={`schedule-${item().triggerName}`}>
      <div class="section-head">
        <strong>{item().triggerName}</strong>
        <code>{item().rule}</code>
      </div>
      <p class="muted">
        {t("schedules.meta", {
          start: item().start,
          timezone: item().timezone,
          maxConcurrency: item().maxConcurrency,
        })}
      </p>
      <p class="muted">
        {item().onlyIfChanged.length > 0
          ? t("schedules.checks", {
              list: item()
                .onlyIfChanged.map(checkLabel)
                .join(locale() === "zh-CN" ? "、" : ", "),
            })
          : t("schedules.checksNone")}
      </p>
      <Show
        when={!item().exhausted && item().nextAt !== null}
        fallback={
          <p data-testid={`schedule-${item().triggerName}-next`}>
            <strong>{t("schedules.exhausted")}</strong>
          </p>
        }
      >
        <p data-testid={`schedule-${item().triggerName}-next`}>
          <strong>{t("schedules.nextAt")}</strong>{" "}
          <time dateTime={new Date(item().nextAt!).toISOString()}>
            {formatInZone(item().nextAt!, item().timezone, locale())}
          </time>{" "}
          {t("schedules.nextAtTimezone", { timezone: item().timezone })}
          {" · "}
          {t("schedules.nextAtLocal", {
            time: formatInZone(item().nextAt!, undefined, locale()),
          })}
        </p>
      </Show>
      <div class="field-row">
        <span>
          <strong>{t("schedules.lastCheckedAt")}</strong>{" "}
          {item().lastCheckedAt === null
            ? t("schedules.neverChecked")
            : formatInZone(item().lastCheckedAt!, undefined, locale())}
        </span>
        <span>
          <strong>{t("schedules.lastResult")}</strong> {resultLabel(item().lastResult)}
        </span>
        <span>
          <strong>{t("schedules.lastReason")}</strong> {reasonLabel(item().lastReason)}
        </span>
        <span>
          <strong>{t("schedules.lastWarning")}</strong> {warningLabel(item().lastWarning)}
        </span>
      </div>
      <p>
        <Show
          when={item().lastRunId !== null}
          fallback={<span class="muted">{t("schedules.noRuns")}</span>}
        >
          <A href={`/activity/${seg(item().lastRunId!)}`}>{t("schedules.viewLastRun")}</A>
        </Show>
      </p>
    </div>
  );
}

function SchedulesSection(props: { projectId: string; version: number | null }) {
  const { t } = useI18n();
  const [schedulesRes] = createResource(
    // Saving or restoring a revision changes the next occurrence: reload then.
    () => ({ projectId: props.projectId, version: props.version }),
    ({ projectId }) => api.configSchedules(projectId),
  );
  return (
    <section class="stack" aria-label={t("schedules.title")}>
      <h2 class="section-title">{t("schedules.title")}</h2>
      <Show when={schedulesRes.loading}>
        <span class="skeleton skeleton-block" aria-hidden="true" />
      </Show>
      <Show when={schedulesRes.error !== undefined}>
        <p class="banner banner-error" role="alert">
          {t("schedules.loadFailed")}
        </p>
      </Show>
      <Show when={schedulesRes.error === undefined && schedulesRes() !== undefined}>
        <Show
          when={(schedulesRes()?.schedules.length ?? 0) > 0}
          fallback={<p class="muted">{t("schedules.empty")}</p>}
        >
          <For each={schedulesRes()!.schedules}>
            {(schedule) => <ScheduleStatusCard schedule={schedule} />}
          </For>
        </Show>
      </Show>
    </section>
  );
}

function HistoryTable(props: { detail: ConfigDetailResponse; onActivated: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [activateTarget, setActivateTarget] = createSignal<number | null>(null);
  const [activating, setActivating] = createSignal(false);

  const doActivate = async () => {
    const version = activateTarget();
    if (version === null) return;
    setActivating(true);
    try {
      const result = await api.activateConfig(props.detail.project.id, version);
      toast.success(
        t("editor.activationSuccess", {
          sourceVersion: result.sourceVersion,
          version: result.version,
        }),
      );
      setActivateTarget(null);
      props.onActivated();
    } catch (error) {
      toast.error(
        t("editor.activateFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setActivating(false);
    }
  };

  const activeVersion = () => props.detail.activeVersion;

  return (
    <section class="stack">
      <h2 class="section-title">{t("editor.versionHistory")}</h2>
      <Table
        caption={t("editor.versionHistory")}
        empty={props.detail.revisions.length === 0}
        emptyTitle={t("editor.historyEmpty")}
        emptyDescription={t("editor.historyEmptyDescription")}
        columns={[
          { label: t("partials.version") },
          { label: t("editor.author") },
          { label: t("editor.time") },
          { label: t("editor.note") },
          { label: t("table.actions") },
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
                      {t("editor.view")}
                    </A>
                    <A
                      href={`/config/${seg(props.detail.project.id)}/revisions/${revision.version}`}
                    >
                      {t("editor.compareActive")}
                    </A>
                    <a
                      href={configExportUrl(props.detail.project.id, revision.version)}
                      class="inline-flex"
                    >
                      <Download size={14} />
                      {t("editor.exportYaml")}
                    </a>
                    <Show when={!isActive()}>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setActivateTarget(revision.version)}
                      >
                        {t("editor.activate")}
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
        title={t("editor.activateTitle")}
        description={
          activateTarget() !== null
            ? t("editor.activateDescription", { version: activateTarget()! })
            : undefined
        }
        onClose={() => setActivateTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setActivateTarget(null)}>
              {t("action.cancel")}
            </Button>
            <Button loading={activating()} onClick={() => void doActivate()}>
              {t("editor.activateConfirm")}
            </Button>
          </>
        }
      >
        <p class="muted">{t("editor.activateNote")}</p>
      </Dialog>
    </section>
  );
}

export function ConfigNewPage() {
  const { t } = useI18n();
  usePageTitle(() => t("editor.newTitle"));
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
        title={t("editor.newTitle")}
        description={t("editor.newDescription")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setImportOpen(true)}>
              <Upload size={16} />
              {t("config.import")}
            </Button>
            <A href="/config" class={buttonClass({ variant: "ghost" })}>
              {t("editor.backToConfigList")}
            </A>
          </>
        }
      />
      <Switch>
        <Match when={starter.loading}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={starter.error !== undefined}>
          <ErrorState message={errorMessage(starter.error, t("editor.templateLoadFailed"), t)} />
        </Match>
        <Match when={starter() !== undefined}>
          <Show when={starter()}>
            {(data) => (
              <EditorForm
                heading={t("editor.newTitle")}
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
  const { t } = useI18n();
  const params = useParams<{ projectId: string }>();
  const projectId = () => params.projectId ?? "";
  const [detailRes, { refetch }] = createResource(
    () => projectId(),
    async (id) => api.config(id),
  );
  const [importOpen, setImportOpen] = createSignal(false);
  usePageTitle(() =>
    detailRes()?.project.repo !== undefined
      ? t("editor.detailTitle", { repo: detailRes()!.project.repo })
      : t("config.title"),
  );

  return (
    <>
      <Switch>
        <Match when={detailRes.loading}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={detailRes.error !== undefined}>
          <ErrorState
            message={errorMessage(detailRes.error, t("editor.detailLoadFailed"), t)}
            onRetry={() => void refetch()}
          />
          <p>
            <A href="/config">{t("editor.backToConfigList")}</A>
          </p>
        </Match>
        <Match when={detailRes() !== undefined}>
          <Show when={detailRes()}>
            {(detail) => (
              <>
                <PageHeader
                  title={t("editor.detailTitle", { repo: detail().project.repo })}
                  description={t("editor.detailDescription")}
                  actions={
                    <>
                      <Button variant="secondary" onClick={() => setImportOpen(true)}>
                        <Upload size={16} />
                        {t("config.import")}
                      </Button>
                      <Show when={detail().activeVersion !== null}>
                        <a
                          href={configExportUrl(detail().project.id)}
                          class={buttonClass({ variant: "secondary" })}
                        >
                          <Download size={16} />
                          {t("config.export")}
                        </a>
                      </Show>
                      <A href="/config" class={buttonClass({ variant: "ghost" })}>
                        {t("editor.backToConfigList")}
                      </A>
                    </>
                  }
                />
                <EditorForm
                  projectId={detail().project.id}
                  heading={t("editor.detailTitle", { repo: detail().project.repo })}
                  repoLabel={detail().project.repo}
                  initialYaml={detail().activeYaml ?? ""}
                  baseVersion={detail().activeVersion}
                  importOpen={importOpen}
                  setImportOpen={setImportOpen}
                />
                <SchedulesSection
                  projectId={detail().project.id}
                  version={detail().activeVersion}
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
