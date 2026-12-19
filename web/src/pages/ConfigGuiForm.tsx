import type { JSX } from "solid-js";
import { createEffect, createResource, createSignal, For, Index, onCleanup, Show } from "solid-js";
import { Button, Checkbox, Field, Input, Select, Textarea } from "../ui";
import { api } from "../api/client";
import type { DeviceProject } from "../../../src/panel/api/types";
import { composeAgentPrompt } from "../../../src/executions/prompt";
import { AgentFields, type ProviderCatalogState } from "./AgentFields";
import { useI18n } from "../i18n";
import {
  defaultScheduleDraft,
  defaultScheduleStart,
  defaultScheduleTimezone,
  ensureRecord,
  isRecord,
  parseCsvList,
  projectScheduleRule,
  scheduleRuleFromDraft,
  SCHEDULE_DAY_CODES,
  type ScheduleDraft,
  pruneEmptyRecord,
  readArray,
  readBoolean,
  readNumberString,
  readRecord,
  readString,
  readStringList,
  setOptionalBoolean,
  setOptionalNumber,
  setOptionalString,
  setRequiredString,
  setStringList,
  type JsonRecord,
} from "../config/gui";

const SEMANTIC_EVENTS = [
  "github.issue_comment_created",
  "github.pull_request_comment_created",
  "github.issue_created",
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.issue_label_added",
  "github.pull_request_label_added",
  "github.pull_request_ci_failed",
  "webhook.received",
  "schedule.tick",
] as const;

const SCHEDULE_CHECKS = ["default_branch", "open_pull_requests", "open_issues"] as const;
const SCHEDULE_DAYS = [
  ["MO", "gui.scheduleDay.MO"],
  ["TU", "gui.scheduleDay.TU"],
  ["WE", "gui.scheduleDay.WE"],
  ["TH", "gui.scheduleDay.TH"],
  ["FR", "gui.scheduleDay.FR"],
  ["SA", "gui.scheduleDay.SA"],
  ["SU", "gui.scheduleDay.SU"],
] as const;

const PERMISSION_OPTIONS = [
  "contents",
  "issues",
  "pull_requests",
  "actions",
  "checks",
  "deployments",
  "discussions",
  "packages",
  "pages",
  "statuses",
  "workflows",
  "metadata",
  "environments",
  "secrets",
  "security_events",
  "vulnerability_alerts",
] as const;

const AUTHOR_ASSOCIATIONS = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
] as const;

/** Wait for the author to stop typing a cwd before asking the daemon. */
export const PROVIDER_FETCH_DEBOUNCE_MS = 400;

export interface ConfigGuiFormProps {
  doc: JsonRecord;
  onChange: (mutator: (draft: JsonRecord) => void) => void;
}

function recordArray(parent: JsonRecord, key: string): JsonRecord[] {
  return readArray(parent, key).map((item) => (isRecord(item) ? item : {}));
}

function triggerAt(parent: JsonRecord, index: number): JsonRecord | undefined {
  const raw = readArray(parent, "triggers")[index];
  return isRecord(raw) ? raw : undefined;
}

function stepAt(trigger: JsonRecord, index: number): JsonRecord | undefined {
  const raw = readArray(trigger, "steps")[index];
  return isRecord(raw) ? raw : undefined;
}

function numberText(record: JsonRecord, key: string): string {
  const value = record[key];
  if (typeof value === "number") return readNumberString(record, key);
  return readString(record, key);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function promptBlockText(block: () => unknown): string {
  const value = block();
  return isRecord(value) ? readString(value, "text") : "";
}

/** The include path when the block is an `{ include }` partial block, else null. */
function promptBlockInclude(block: () => unknown): string | null {
  const value = block();
  if (!isRecord(value)) return null;
  return typeof value["include"] === "string" ? value["include"] : null;
}

/**
 * Mirrors the dispatcher's `githubPermissionsFromIntent({ github }) !== null`:
 * a step with `github` gets the GitHub instructions unless its permissions
 * object has no valid read/write/admin entry (empty permissions -> null).
 * `github: {}` compiles to the default `contents: read` and therefore counts.
 */
function stepHasGithubAuthority(step: JsonRecord): boolean {
  const github = step["github"];
  if (!isRecord(github)) return false;
  const permissions = github["permissions"];
  if (permissions === undefined) return true;
  if (!isRecord(permissions)) return false;
  return Object.values(permissions).some(
    (level) => level === "read" || level === "write" || level === "admin",
  );
}

/** Mirrors resolveContinuationKey: conversation always, key only when non-blank. */
function stepUsesContinuationSession(step: JsonRecord): boolean {
  const continuation = readRecord(step, "continuation");
  const mode = readString(continuation, "mode");
  if (mode === "conversation") return true;
  if (mode === "key") return readString(continuation, "key").trim() !== "";
  return false;
}

function CsvField(props: {
  id: string;
  label: string;
  value: readonly string[];
  onChange: (values: string[]) => void;
  help?: string;
  placeholder?: string;
}): JSX.Element {
  const { t } = useI18n();
  const [raw, setRaw] = createSignal(props.value.join(", "));

  createEffect(() => {
    const incoming = props.value;
    const current = parseCsvList(raw());
    if (!sameStrings(incoming, current)) {
      setRaw(incoming.join(", "));
    }
  });

  return (
    <Field label={props.label} id={props.id} help={props.help}>
      <Input
        id={props.id}
        value={raw()}
        placeholder={props.placeholder ?? t("gui.csvPlaceholder")}
        onInput={(event) => {
          const next = event.currentTarget.value;
          setRaw(next);
          props.onChange(parseCsvList(next));
        }}
      />
    </Field>
  );
}

function NumberField(props: {
  id: string;
  label: string;
  valueText: string;
  integer?: boolean;
  onChange: (raw: string) => void;
  help?: string;
  placeholder?: string;
}): JSX.Element {
  const [raw, setRaw] = createSignal(props.valueText);

  const numeric = (text: string): number | null => {
    const trimmed = text.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    if (props.integer === true && !Number.isInteger(parsed)) return null;
    return parsed;
  };

  createEffect(() => {
    const incoming = props.valueText;
    const incomingNumber = numeric(incoming);
    const rawNumber = numeric(raw());
    if (incomingNumber !== rawNumber || (incomingNumber === null && incoming !== raw())) {
      setRaw(incoming);
    }
  });

  return (
    <Field label={props.label} id={props.id} help={props.help}>
      <Input
        id={props.id}
        type="text"
        inputMode={props.integer === true ? "numeric" : "decimal"}
        value={raw()}
        placeholder={props.placeholder}
        onInput={(event) => {
          const next = event.currentTarget.value;
          setRaw(next);
          if (next.trim() === "") props.onChange("");
          else if (numeric(next) !== null) props.onChange(next);
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setRaw(next);
          props.onChange(next);
        }}
      />
    </Field>
  );
}

function scheduleDefaultForTrigger(): JsonRecord {
  const start = defaultScheduleStart();
  const draft = defaultScheduleDraft(start);
  return {
    start,
    timezone: defaultScheduleTimezone(),
    rule: scheduleRuleFromDraft(draft),
  };
}

function nextUnusedScheduleTime(times: readonly string[]): string {
  if (!times.includes("17:00")) return "17:00";
  for (let hour = 0; hour < 24; hour += 1) {
    const candidate = `${String(hour).padStart(2, "0")}:00`;
    if (!times.includes(candidate)) return candidate;
  }
  return "09:00";
}

function ScheduleFields(props: {
  triggerIndex: number;
  schedule: () => JsonRecord;
  onChange: (fn: (schedule: JsonRecord) => void) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [error, setError] = createSignal<string | null>(null);
  const start = () => readString(props.schedule(), "start");
  const rule = () => readString(props.schedule(), "rule");
  const projected = () => projectScheduleRule(rule(), start());
  const [draft, setDraft] = createSignal<ScheduleDraft>(
    projected() ?? defaultScheduleDraft(start()),
  );
  createEffect(() => {
    const next = projected();
    if (next === null) return;
    if (JSON.stringify(next) !== JSON.stringify(draft())) setDraft(next);
    setError(null);
  });
  const changeDraft = (next: ScheduleDraft) => {
    setDraft(next);
    try {
      const ruleText = scheduleRuleFromDraft(next);
      setError(null);
      props.onChange((schedule) => {
        schedule.rule = ruleText;
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("gui.scheduleInvalid"));
    }
  };
  const mutate = (fn: (schedule: JsonRecord) => void) => props.onChange(fn);
  const timezone = () => readString(props.schedule(), "timezone");
  const maxConcurrencyText = () => {
    const value = props.schedule()["max_concurrency"];
    return typeof value === "number"
      ? readNumberString(props.schedule(), "max_concurrency")
      : typeof value === "string"
        ? value
        : "";
  };
  const checks = () => readStringList(props.schedule(), "only_if_changed");
  const toggleCheck = (name: (typeof SCHEDULE_CHECKS)[number], checked: boolean) => {
    mutate((schedule) => {
      const next = new Set(readStringList(schedule, "only_if_changed"));
      if (checked) next.add(name);
      else next.delete(name);
      const ordered = SCHEDULE_CHECKS.filter((entry) => next.has(entry));
      if (ordered.length === 0) delete schedule.only_if_changed;
      else schedule.only_if_changed = ordered;
    });
  };
  const idPrefix = `gui-trigger-${props.triggerIndex}`;
  return (
    <fieldset class="config-fieldset">
      <legend>{t("gui.schedule")}</legend>
      <Show
        when={projected() !== null}
        fallback={
          <Field
            label={t("gui.customScheduleRule")}
            id={`${idPrefix}-schedule-rule`}
            help={t("gui.customScheduleRuleHelp")}
          >
            <Input
              id={`${idPrefix}-schedule-rule`}
              class="mono"
              value={rule()}
              placeholder="FREQ=DAILY;BYHOUR=9,17"
              onInput={(event) => {
                const value = event.currentTarget.value;
                mutate((schedule) => {
                  schedule.rule = value;
                });
              }}
            />
          </Field>
        }
      >
        <div class="field-row">
          <Field label={t("gui.scheduleFrequency")} id={`${idPrefix}-schedule-frequency`}>
            <Select
              id={`${idPrefix}-schedule-frequency`}
              value={draft().frequency}
              onChange={(event) => {
                const value = event.currentTarget.value as ScheduleDraft["frequency"];
                changeDraft({ ...draft(), frequency: value });
              }}
            >
              <option value="HOURLY">{t("gui.scheduleHourly")}</option>
              <option value="DAILY">{t("gui.scheduleDaily")}</option>
              <option value="WEEKLY">{t("gui.scheduleWeekly")}</option>
            </Select>
          </Field>
        </div>
        <Show when={draft().frequency === "WEEKLY"}>
          <div class="field-row">
            <For each={SCHEDULE_DAYS}>
              {([code, labelKey]) => (
                <Checkbox
                  id={`${idPrefix}-schedule-day-${code}`}
                  label={t(labelKey)}
                  checked={draft().days.includes(code)}
                  onChange={(checked) =>
                    changeDraft({
                      ...draft(),
                      days: checked
                        ? SCHEDULE_DAY_CODES.filter(
                            (day) => day === code || draft().days.includes(day),
                          )
                        : draft().days.filter((day) => day !== code),
                    })
                  }
                />
              )}
            </For>
          </div>
        </Show>
        <Show when={draft().frequency !== "HOURLY"}>
          <div class="stack">
            <For each={draft().times}>
              {(time, index) => (
                <div class="field-row">
                  <Field
                    label={t("gui.scheduleTime", { index: index() + 1 })}
                    id={`${idPrefix}-schedule-time-${index()}`}
                  >
                    <Input
                      id={`${idPrefix}-schedule-time-${index()}`}
                      type="time"
                      value={time}
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        changeDraft({
                          ...draft(),
                          times: draft().times.map((old, ordinal) =>
                            ordinal === index() ? value : old,
                          ),
                        });
                      }}
                    />
                  </Field>
                  <Show when={draft().times.length > 1}>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        changeDraft({
                          ...draft(),
                          times: draft().times.filter((_, ordinal) => ordinal !== index()),
                        })
                      }
                    >
                      {t("gui.delete")}
                    </Button>
                  </Show>
                </div>
              )}
            </For>
            <div>
              <Button
                variant="secondary"
                size="sm"
                disabled={draft().times.length >= 24}
                onClick={() =>
                  changeDraft({
                    ...draft(),
                    times: [...draft().times, nextUnusedScheduleTime(draft().times)],
                  })
                }
              >
                {t("gui.scheduleAddTime")}
              </Button>
            </div>
          </div>
        </Show>
      </Show>
      <Show when={error() !== null}>
        <p class="field-error" role="alert">
          {error()}
        </p>
      </Show>
      <div class="field-row">
        <Field label={t("gui.scheduleStart")} id={`${idPrefix}-schedule-start`} required>
          <Input
            id={`${idPrefix}-schedule-start`}
            type="datetime-local"
            step="1"
            value={start()}
            placeholder="2026-09-09T09:00:00"
            onInput={(event) => {
              let value = event.currentTarget.value;
              if (value.length === 16) value = `${value}:00`;
              mutate((schedule) => {
                schedule.start = value;
              });
            }}
          />
        </Field>
        <Field
          label={t("gui.scheduleTimezone")}
          id={`${idPrefix}-schedule-timezone`}
          required
          help={t("gui.scheduleTimezoneHelp")}
        >
          <Input
            id={`${idPrefix}-schedule-timezone`}
            class="mono"
            value={timezone()}
            placeholder="Europe/Berlin"
            onInput={(event) => {
              const value = event.currentTarget.value;
              mutate((schedule) => {
                schedule.timezone = value;
              });
            }}
          />
        </Field>
        <Field
          label={t("gui.scheduleMaxConcurrency")}
          id={`${idPrefix}-schedule-max-concurrency`}
          help={t("gui.scheduleMaxConcurrencyHelp")}
        >
          <Input
            id={`${idPrefix}-schedule-max-concurrency`}
            type="text"
            inputMode="numeric"
            value={maxConcurrencyText()}
            placeholder="1"
            onInput={(event) => {
              const value = event.currentTarget.value;
              mutate((schedule) => setOptionalNumber(schedule, "max_concurrency", value, true));
            }}
          />
        </Field>
      </div>
      <div class="stack">
        <strong>{t("gui.scheduleOnlyIfChanged")}</strong>
        <p class="field-help">{t("gui.scheduleOnlyIfChangedHelp")}</p>
        <For each={SCHEDULE_CHECKS}>
          {(name) => (
            <Checkbox
              id={`${idPrefix}-schedule-check-${name}`}
              label={t(`gui.scheduleCheck.${name}`)}
              checked={checks().includes(name)}
              onChange={(checked) => toggleCheck(name, checked)}
            />
          )}
        </For>
      </div>
    </fieldset>
  );
}

function TriggerCard(props: {
  doc: JsonRecord;
  trigger: JsonRecord;
  triggerIndex: number;
  environmentNames: string[];
  onChange: ConfigGuiFormProps["onChange"];
  /** Provider catalog for a literal environment name (undefined: no daemon catalog). */
  providersFor: (environmentName: string) => ProviderCatalogState | undefined;
  refreshProviders: (environmentName: string) => void;
}): JSX.Element {
  const { t } = useI18n();
  const trigger = () => props.trigger;
  const filters = () => readRecord(trigger(), "filters");
  const routing = () => readRecord(trigger(), "routing");
  const steps = () => recordArray(trigger(), "steps");
  const triggerName = () => readString(trigger(), "name") || `trigger-${props.triggerIndex + 1}`;

  const mutateTrigger = (fn: (trigger: JsonRecord) => void) => {
    props.onChange((draft) => {
      const target = triggerAt(draft, props.triggerIndex);
      if (target !== undefined) fn(target);
    });
  };

  const mutateFilters = (fn: (filters: JsonRecord) => void) => {
    mutateTrigger((target) => {
      const targetFilters = ensureRecord(target, "filters");
      fn(targetFilters);
    });
  };

  const mutateRouting = (fn: (routing: JsonRecord) => void) => {
    mutateTrigger((target) => {
      const targetRouting = ensureRecord(target, "routing");
      fn(targetRouting);
    });
  };

  const mutateSchedule = (fn: (schedule: JsonRecord) => void) => {
    mutateTrigger((target) => {
      const targetSchedule = ensureRecord(target, "schedule");
      fn(targetSchedule);
    });
  };

  const mutateAuto = (fn: (auto: JsonRecord) => void) => {
    mutateRouting((targetRouting) => {
      const auto = ensureRecord(targetRouting, "auto");
      fn(auto);
      pruneEmptyRecord(targetRouting, "auto");
    });
  };

  const mutateStep = (stepIndex: number, fn: (step: JsonRecord) => void) => {
    props.onChange((draft) => {
      const target = triggerAt(draft, props.triggerIndex);
      if (target === undefined) return;
      const step = stepAt(target, stepIndex);
      if (step !== undefined) fn(step);
    });
  };

  const mutatePrompt = (
    stepIndex: number,
    promptIndex: number,
    fn: (block: JsonRecord, blocks: unknown[]) => void,
  ) => {
    mutateStep(stepIndex, (step) => {
      const blocks = Array.isArray(step.prompt) ? step.prompt : [];
      const block = blocks[promptIndex];
      if (isRecord(block)) fn(block, blocks);
    });
  };

  const onValue = (key: string, value: string) => {
    mutateTrigger((target) => setRequiredString(target, key, value));
  };

  const enabledRouting = () => isRecord(trigger().routing);

  const setRoutingEnabled = (enabled: boolean) => {
    mutateTrigger((target) => {
      if (!enabled) {
        delete target.routing;
        return;
      }
      const targetRouting = ensureRecord(target, "routing");
      const candidates = readStringList(targetRouting, "candidates");
      if (candidates.length === 0) {
        targetRouting.candidates =
          props.environmentNames.length > 0 ? [props.environmentNames[0]!] : [];
      }
      if (readString(targetRouting, "default") === "") {
        targetRouting.default = props.environmentNames[0] ?? "";
      }
      if (readString(targetRouting, "input") === "") {
        targetRouting.input = "device";
      }
    });
  };

  const onEventOptions = () => {
    const current = readString(trigger(), "on");
    return current !== "" && !SEMANTIC_EVENTS.includes(current as (typeof SEMANTIC_EVENTS)[number])
      ? [current, ...SEMANTIC_EVENTS]
      : [...SEMANTIC_EVENTS];
  };
  const eventLabel = (eventName: string) =>
    eventName === "schedule.tick" ? t("gui.eventSchedule") : eventName;
  const canPostSuccessComment = () => readString(trigger(), "on").startsWith("github.");

  const envOptions = (current: string) => {
    const options = [...props.environmentNames];
    if (current.startsWith("${{") && !options.includes(current)) options.push(current);
    if (current !== "" && !options.includes(current)) options.push(current);
    return options;
  };

  const permissionEntries = (stepIndex: number): Array<[string, string]> => {
    const step = steps()[stepIndex];
    if (step === undefined) return [];
    const github = readRecord(step, "github");
    const permissions = readRecord(github, "permissions");
    return Object.entries(permissions)
      .filter(([, level]) => typeof level === "string")
      .map(([name, level]) => [name, String(level)]);
  };

  const mutatePermissions = (
    stepIndex: number,
    fn: (permissions: JsonRecord, github: JsonRecord) => void,
  ) => {
    mutateStep(stepIndex, (step) => {
      const github = ensureRecord(step, "github");
      const permissions = ensureRecord(github, "permissions");
      fn(permissions, github);
      pruneEmptyRecord(github, "permissions");
      if (Object.keys(github).length === 0) delete step.github;
    });
  };

  return (
    <div class="config-array-item stack">
      <div class="section-head">
        <strong>{t("gui.triggerTitle", { name: triggerName() })}</strong>
        <Button
          variant="ghost"
          size="sm"
          disabled={recordArray(props.doc, "triggers").length <= 1}
          onClick={() => {
            props.onChange((draft) => {
              const triggers = readArray(draft, "triggers");
              triggers.splice(props.triggerIndex, 1);
              draft.triggers = triggers;
            });
          }}
        >
          {t("gui.deleteTrigger")}
        </Button>
      </div>

      <div class="field-row">
        <Field label={t("gui.name")} id={`gui-trigger-${props.triggerIndex}-name`} required>
          <Input
            id={`gui-trigger-${props.triggerIndex}-name`}
            value={readString(trigger(), "name")}
            onInput={(event) => onValue("name", event.currentTarget.value)}
          />
        </Field>
        <Field
          label={t("gui.triggerEvent")}
          id={`gui-trigger-${props.triggerIndex}-on`}
          help={t("gui.triggerEventHelp")}
          required
        >
          <Select
            id={`gui-trigger-${props.triggerIndex}-on`}
            value={readString(trigger(), "on")}
            onChange={(event) => {
              const value = event.currentTarget.value;
              mutateTrigger((target) => {
                setRequiredString(target, "on", value);
                if (value === "schedule.tick") {
                  delete target.filters;
                  delete target.review_dedup;
                  delete target.debounce;
                  if (isRecord(target["routing"])) {
                    const targetRouting = target["routing"];
                    delete targetRouting["input"];
                    delete targetRouting["label_prefix"];
                    pruneEmptyRecord(target, "routing");
                  }
                  if (!isRecord(target["schedule"])) {
                    target["schedule"] = scheduleDefaultForTrigger();
                  }
                  for (const rawStep of readArray(target, "steps")) {
                    if (isRecord(rawStep)) delete rawStep["rerun_failed_ci"];
                  }
                  return;
                }
                delete target.schedule;
                if (value === "github.pull_request_ci_failed") {
                  delete target.review_dedup;
                } else {
                  const targetFilters = readRecord(target, "filters");
                  delete targetFilters["workflows"];
                  if (isRecord(target["filters"])) {
                    pruneEmptyRecord(target, "filters");
                  }
                }
                if (value !== "github.pull_request_synchronized") {
                  delete target.debounce;
                }
                if (value !== "github.pull_request_ci_failed") {
                  for (const rawStep of readArray(target, "steps")) {
                    if (isRecord(rawStep)) delete rawStep["rerun_failed_ci"];
                  }
                }
              });
            }}
          >
            <For each={onEventOptions()}>
              {(eventName) => <option value={eventName}>{eventLabel(eventName)}</option>}
            </For>
          </Select>
        </Field>
        <Field
          label={t("gui.maxRuntime")}
          id={`gui-trigger-${props.triggerIndex}-max-runtime`}
          required
          help={t("gui.maxRuntimeHelp")}
        >
          <Input
            id={`gui-trigger-${props.triggerIndex}-max-runtime`}
            value={readString(trigger(), "max_runtime")}
            placeholder="2h"
            onInput={(event) => onValue("max_runtime", event.currentTarget.value)}
          />
        </Field>
      </div>

      <Show when={readString(trigger(), "on") === "schedule.tick"}>
        <ScheduleFields
          triggerIndex={props.triggerIndex}
          schedule={() => readRecord(trigger(), "schedule")}
          onChange={mutateSchedule}
        />
      </Show>

      <Show
        when={
          readString(trigger(), "on") !== "github.pull_request_ci_failed" &&
          readString(trigger(), "on") !== "schedule.tick"
        }
      >
        <Checkbox
          id={`gui-trigger-${props.triggerIndex}-review-dedup`}
          label={t("gui.reviewDedupe")}
          checked={readBoolean(trigger(), "review_dedup")}
          onChange={(checked) =>
            mutateTrigger((target) => setOptionalBoolean(target, "review_dedup", checked))
          }
        />
      </Show>

      <Show when={canPostSuccessComment()}>
        <Checkbox
          id={`gui-trigger-${props.triggerIndex}-success-comment`}
          label={t("gui.successComment")}
          checked={trigger()["success_comment"] !== false}
          onChange={(checked) =>
            mutateTrigger((target) => {
              // Default is true: keep the YAML clean by omitting the key when
              // checked and writing an explicit false only when unchecked.
              if (checked) delete target.success_comment;
              else target.success_comment = false;
            })
          }
        />
      </Show>

      <Show when={readString(trigger(), "on") === "github.pull_request_synchronized"}>
        <Field
          label={t("gui.debounce")}
          id={`gui-trigger-${props.triggerIndex}-debounce`}
          help={t("gui.debounceHelp")}
        >
          <Input
            id={`gui-trigger-${props.triggerIndex}-debounce`}
            value={readString(trigger(), "debounce")}
            placeholder="30s"
            onInput={(event) => {
              const value = event.currentTarget.value;
              mutateTrigger((target) => setOptionalString(target, "debounce", value));
            }}
          />
        </Field>
      </Show>

      <Show when={readString(trigger(), "on") !== "schedule.tick"}>
        <fieldset class="config-fieldset">
          <legend>{t("gui.filterConditions")}</legend>
          <div class="field-row">
            <Field
              label={t("gui.issuePattern")}
              id={`gui-trigger-${props.triggerIndex}-pattern`}
              help={t("gui.issuePatternHelp")}
            >
              <Input
                id={`gui-trigger-${props.triggerIndex}-pattern`}
                value={readString(filters(), "pattern")}
                placeholder="@forge"
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  mutateFilters((target) => setOptionalString(target, "pattern", value));
                }}
              />
            </Field>
            <Field
              label={t("gui.issueContains")}
              id={`gui-trigger-${props.triggerIndex}-contains`}
              help={t("gui.issueContainsHelp")}
            >
              <Input
                id={`gui-trigger-${props.triggerIndex}-contains`}
                value={readString(filters(), "contains")}
                placeholder="!ask"
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  mutateFilters((target) => setOptionalString(target, "contains", value));
                }}
              />
            </Field>
            <Field
              label={t("gui.excludeContains")}
              id={`gui-trigger-${props.triggerIndex}-exclude-contains`}
            >
              <Input
                id={`gui-trigger-${props.triggerIndex}-exclude-contains`}
                value={readString(filters(), "exclude_contains")}
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  mutateFilters((target) => setOptionalString(target, "exclude_contains", value));
                }}
              />
            </Field>
          </div>
          <div class="field-row">
            <CsvField
              id={`gui-trigger-${props.triggerIndex}-from-users`}
              label={t("gui.allowedUsers")}
              help={t("gui.allowedUsersHelp")}
              value={readStringList(filters(), "from_users")}
              onChange={(values) =>
                mutateFilters((target) => setStringList(target, "from_users", values))
              }
            />
            <CsvField
              id={`gui-trigger-${props.triggerIndex}-author-associations`}
              label={t("gui.allowedAssociations")}
              help={t("gui.allowedAssociationsHelp")}
              value={readStringList(filters(), "author_associations")}
              onChange={(values) =>
                mutateFilters((target) => setStringList(target, "author_associations", values))
              }
            />
          </div>
          <Show when={readString(trigger(), "on") === "github.pull_request_ci_failed"}>
            <div class="field-row">
              <CsvField
                id={`gui-trigger-${props.triggerIndex}-workflows`}
                label={t("gui.workflows")}
                help={t("gui.workflowsHelp")}
                placeholder="CI, Lint"
                value={readStringList(filters(), "workflows")}
                onChange={(values) =>
                  mutateFilters((target) => setStringList(target, "workflows", values))
                }
              />
            </div>
          </Show>
          <div class="field-row">
            <Field label={t("gui.label")} id={`gui-trigger-${props.triggerIndex}-label`}>
              <Input
                id={`gui-trigger-${props.triggerIndex}-label`}
                value={readString(filters(), "label")}
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  mutateFilters((target) => setOptionalString(target, "label", value));
                }}
              />
            </Field>
            <CsvField
              id={`gui-trigger-${props.triggerIndex}-labels`}
              label={t("gui.requiredLabels")}
              value={readStringList(filters(), "labels")}
              onChange={(values) =>
                mutateFilters((target) => setStringList(target, "labels", values))
              }
            />
            <Field label={t("gui.repo")} id={`gui-trigger-${props.triggerIndex}-repo`}>
              <Input
                id={`gui-trigger-${props.triggerIndex}-repo`}
                value={readString(filters(), "repo")}
                placeholder="owner/name"
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  mutateFilters((target) => setOptionalString(target, "repo", value));
                }}
              />
            </Field>
          </div>
          <p class="field-help">
            {t("gui.advancedAssociations", { list: AUTHOR_ASSOCIATIONS.join(", ") })}
          </p>
        </fieldset>
      </Show>

      <Checkbox
        id={`gui-trigger-${props.triggerIndex}-routing-enabled`}
        label={t("gui.routingEnable")}
        checked={enabledRouting()}
        onChange={setRoutingEnabled}
      />

      <Show when={enabledRouting()}>
        <fieldset class="config-fieldset">
          <legend>{t("gui.routing")}</legend>
          <div class="field-row">
            <Show when={readString(trigger(), "on") !== "schedule.tick"}>
              <Field
                label={t("gui.routingDeviceInput")}
                id={`gui-trigger-${props.triggerIndex}-routing-input`}
              >
                <Input
                  id={`gui-trigger-${props.triggerIndex}-routing-input`}
                  value={readString(routing(), "input")}
                  placeholder="device"
                  onInput={(event) => {
                    const value = event.currentTarget.value;
                    mutateRouting((target) => setOptionalString(target, "input", value));
                  }}
                />
              </Field>
              <Field
                label={t("gui.labelPrefix")}
                id={`gui-trigger-${props.triggerIndex}-label-prefix`}
              >
                <Input
                  id={`gui-trigger-${props.triggerIndex}-label-prefix`}
                  value={readString(routing(), "label_prefix")}
                  placeholder="device:"
                  onInput={(event) => {
                    const value = event.currentTarget.value;
                    mutateRouting((target) => setOptionalString(target, "label_prefix", value));
                  }}
                />
              </Field>
            </Show>
            <CsvField
              id={`gui-trigger-${props.triggerIndex}-candidates`}
              label={t("gui.candidates")}
              value={readStringList(routing(), "candidates")}
              placeholder={props.environmentNames.join(", ") || "linux, win"}
              onChange={(values) =>
                mutateRouting((target) => setStringList(target, "candidates", values))
              }
            />
            <Field
              label={t("gui.defaultEnvironment")}
              id={`gui-trigger-${props.triggerIndex}-routing-default`}
            >
              <Select
                id={`gui-trigger-${props.triggerIndex}-routing-default`}
                value={readString(routing(), "default")}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  mutateRouting((target) => setRequiredString(target, "default", value));
                }}
              >
                <option value="">{t("gui.choose")}</option>
                <For each={envOptions(readString(routing(), "default"))}>
                  {(name) => <option value={name}>{name}</option>}
                </For>
              </Select>
            </Field>
          </div>
          <Checkbox
            id={`gui-trigger-${props.triggerIndex}-routing-auto`}
            label={t("gui.aiRouting")}
            checked={readBoolean(readRecord(routing(), "auto"), "enabled")}
            onChange={(checked) =>
              mutateAuto((auto) => setOptionalBoolean(auto, "enabled", checked))
            }
          />
          <div class="field-row">
            <NumberField
              id={`gui-trigger-${props.triggerIndex}-routing-confidence`}
              label={t("gui.minConfidence")}
              valueText={numberText(readRecord(routing(), "auto"), "min_confidence")}
              onChange={(raw) =>
                mutateAuto((auto) => setOptionalNumber(auto, "min_confidence", raw))
              }
              placeholder="0.6"
            />
          </div>
        </fieldset>
      </Show>

      <div class="stack">
        <div class="section-head">
          <strong>{t("gui.steps")}</strong>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              props.onChange((draft) => {
                const target = triggerAt(draft, props.triggerIndex);
                if (target === undefined) return;
                const targetSteps = readArray(target, "steps");
                const firstEnv =
                  props.environmentNames[0] ??
                  (enabledRouting() ? "${{ routing.environment }}" : "linux");
                targetSteps.push({
                  id: `step-${targetSteps.length + 1}`,
                  environment: firstEnv,
                  max_runtime: "1h",
                  idle_timeout: "10m",
                  agent: { provider: "claude" },
                  prompt: [{ text: "${{ paseo.prompt }}" }],
                  // New steps opt into workspace auto-archive explicitly.
                  // Existing configs that omit the field keep compiling to
                  // false (backward compatible; see src/config/schema.ts).
                  auto_archive: true,
                });
                target.steps = targetSteps;
              });
            }}
          >
            {t("gui.addStep")}
          </Button>
        </div>

        <Index each={steps()}>
          {(step, stepIndex) => {
            const si = () => stepIndex;
            const agent = () => readRecord(step(), "agent");
            const promptBlocks = () => {
              const blocks = readArray(step(), "prompt");
              return blocks.length > 0 ? blocks : [];
            };
            const envValue = () => readString(step(), "environment");
            const continuation = () => readRecord(step(), "continuation");
            const continuationMode = () => readString(continuation(), "mode") || "new";
            const permissions = () => permissionEntries(si());
            const stepOutputSchema = () => {
              const output = readRecord(step(), "output");
              return output["schema"];
            };
            const hasAdvancedFields = () =>
              step()["if"] !== undefined || step()["output"] !== undefined;
            const hubAttachmentPreview = () => {
              const repo = readString(props.doc, "repo") || "owner/repo";
              const composed = composeAgentPrompt({
                executionId: t("gui.previewExecutionId"),
                hasSession: stepUsesContinuationSession(step()),
                stepPrompt: "",
                repo: t("gui.previewRepoItem", { repo }),
                itemNumber: null,
                github: stepHasGithubAuthority(step()),
                rerunFailedCi: readBoolean(step(), "rerun_failed_ci"),
                ...(stepOutputSchema() !== undefined ? { outputSchema: stepOutputSchema() } : {}),
              });
              return { prefix: composed.prefix, suffix: composed.suffix };
            };
            return (
              <div class="config-subcard stack">
                <div class="section-head">
                  <strong>
                    {t("gui.stepTitle", { name: readString(step(), "id") || `step-${si() + 1}` })}
                  </strong>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={steps().length <= 1}
                    onClick={() => {
                      props.onChange((draft) => {
                        const target = triggerAt(draft, props.triggerIndex);
                        if (target === undefined) return;
                        const targetSteps = readArray(target, "steps");
                        targetSteps.splice(si(), 1);
                        target.steps = targetSteps;
                      });
                    }}
                  >
                    {t("gui.deleteStep")}
                  </Button>
                </div>
                <Show when={hasAdvancedFields()}>
                  <p
                    class="field-help"
                    data-testid={`gui-step-${props.triggerIndex}-${si()}-advanced-hint`}
                  >
                    {t("gui.stepAdvancedReadonly")}
                  </p>
                </Show>
                <div class="field-row">
                  <Field
                    label={t("gui.stepId")}
                    id={`gui-step-${props.triggerIndex}-${si()}-id`}
                    required
                  >
                    <Input
                      id={`gui-step-${props.triggerIndex}-${si()}-id`}
                      value={readString(step(), "id")}
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateStep(si(), (target) => setRequiredString(target, "id", value));
                      }}
                    />
                  </Field>
                  <Field
                    label={t("gui.environment")}
                    id={`gui-step-${props.triggerIndex}-${si()}-env`}
                    required
                  >
                    <Select
                      id={`gui-step-${props.triggerIndex}-${si()}-env`}
                      value={envValue()}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        mutateStep(si(), (target) =>
                          setRequiredString(target, "environment", value),
                        );
                      }}
                    >
                      <option value="">{t("gui.choose")}</option>
                      <For each={envOptions(envValue())}>
                        {(name) => <option value={name}>{name}</option>}
                      </For>
                    </Select>
                  </Field>
                  <Field
                    label={t("gui.maxRuntime")}
                    id={`gui-step-${props.triggerIndex}-${si()}-max`}
                    required
                    help={t("gui.maxRuntimeHelp")}
                  >
                    <Input
                      id={`gui-step-${props.triggerIndex}-${si()}-max`}
                      value={readString(step(), "max_runtime")}
                      placeholder="1h"
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateStep(si(), (target) =>
                          setRequiredString(target, "max_runtime", value),
                        );
                      }}
                    />
                  </Field>
                  <Field
                    label={t("gui.idleTimeout")}
                    id={`gui-step-${props.triggerIndex}-${si()}-idle`}
                    required
                  >
                    <Input
                      id={`gui-step-${props.triggerIndex}-${si()}-idle`}
                      value={readString(step(), "idle_timeout")}
                      placeholder="10m"
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateStep(si(), (target) =>
                          setRequiredString(target, "idle_timeout", value),
                        );
                      }}
                    />
                  </Field>
                  <Field
                    label={t("gui.startupTimeout")}
                    id={`gui-step-${props.triggerIndex}-${si()}-startup`}
                  >
                    <Input
                      id={`gui-step-${props.triggerIndex}-${si()}-startup`}
                      value={readString(step(), "startup_timeout")}
                      placeholder="30m"
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateStep(si(), (target) =>
                          setOptionalString(target, "startup_timeout", value),
                        );
                      }}
                    />
                  </Field>
                </div>
                <Field
                  label={t("gui.titleOptional")}
                  id={`gui-step-${props.triggerIndex}-${si()}-title`}
                >
                  <Input
                    id={`gui-step-${props.triggerIndex}-${si()}-title`}
                    value={readString(step(), "title")}
                    placeholder="Fix #${{ event.number }}"
                    onInput={(event) => {
                      const value = event.currentTarget.value;
                      mutateStep(si(), (target) => setOptionalString(target, "title", value));
                    }}
                  />
                </Field>
                <AgentFields
                  idPrefix={`gui-step-${props.triggerIndex}-${si()}`}
                  agent={agent()}
                  catalog={props.providersFor(envValue())}
                  onAgentChange={(fn) =>
                    mutateStep(si(), (target) => {
                      fn(ensureRecord(target, "agent"));
                    })
                  }
                  onRefresh={() => props.refreshProviders(envValue())}
                />

                <div class="stack">
                  <div class="section-head">
                    <strong>{t("gui.promptBlocks")}</strong>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        mutateStep(si(), (target) => {
                          const blocks = Array.isArray(target.prompt) ? target.prompt : [];
                          blocks.push({ text: "" });
                          target.prompt = blocks;
                        });
                      }}
                    >
                      {t("gui.addPromptBlock")}
                    </Button>
                  </div>
                  <Index each={promptBlocks()}>
                    {(block, blockIndex) => (
                      <div class="field-row config-prompt-row">
                        <Show
                          when={promptBlockInclude(block) !== null}
                          fallback={
                            <Field
                              label={t("gui.promptBlockLabel", { index: blockIndex + 1 })}
                              id={`gui-step-${props.triggerIndex}-${si()}-prompt-${blockIndex}`}
                            >
                              <Textarea
                                id={`gui-step-${props.triggerIndex}-${si()}-prompt-${blockIndex}`}
                                rows={2}
                                class="mono-area"
                                value={promptBlockText(block)}
                                onInput={(event) => {
                                  const value = event.currentTarget.value;
                                  mutatePrompt(si(), blockIndex, (target) => {
                                    delete target["include"];
                                    setRequiredString(target, "text", value);
                                  });
                                }}
                              />
                            </Field>
                          }
                        >
                          <Field
                            label={t("gui.includePromptLabel", { index: blockIndex + 1 })}
                            id={`gui-step-${props.triggerIndex}-${si()}-prompt-${blockIndex}-include`}
                            help={t("gui.includePromptHelp")}
                          >
                            <Input
                              id={`gui-step-${props.triggerIndex}-${si()}-prompt-${blockIndex}-include`}
                              class="mono-area"
                              value={promptBlockInclude(block) ?? ""}
                              placeholder="partials/x.md"
                              onInput={(event) => {
                                const value = event.currentTarget.value;
                                mutatePrompt(si(), blockIndex, (target) => {
                                  delete target["text"];
                                  setRequiredString(target, "include", value);
                                });
                              }}
                            />
                          </Field>
                        </Show>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={promptBlocks().length <= 1}
                          onClick={() => {
                            mutateStep(si(), (target) => {
                              const blocks = readArray(target, "prompt");
                              blocks.splice(blockIndex, 1);
                              target.prompt = blocks;
                            });
                          }}
                        >
                          {t("gui.delete")}
                        </Button>
                      </div>
                    )}
                  </Index>
                </div>

                <details
                  class="raw-json"
                  data-testid={`gui-step-${props.triggerIndex}-${si()}-hub-attachment`}
                >
                  <summary>{t("gui.hubAttachmentSummary")}</summary>
                  <div class="stack">
                    <p class="field-help">{t("gui.hubAttachmentHelp")}</p>
                    <div>
                      <strong>{t("gui.hubAttachmentPrefix")}</strong>
                      <Show
                        when={hubAttachmentPreview().prefix !== ""}
                        fallback={<p class="muted">{t("gui.hubAttachmentPrefixEmpty")}</p>}
                      >
                        <pre class="code-block code-wrap">{hubAttachmentPreview().prefix}</pre>
                      </Show>
                    </div>
                    <div>
                      <strong>{t("gui.hubAttachmentSuffix")}</strong>
                      <pre class="code-block code-wrap">{hubAttachmentPreview().suffix}</pre>
                    </div>
                  </div>
                </details>

                <Checkbox
                  id={`gui-step-${props.triggerIndex}-${si()}-background`}
                  label={t("gui.thinkingHide")}
                  checked={readBoolean(step(), "background")}
                  onChange={(checked) =>
                    mutateStep(si(), (target) => setOptionalBoolean(target, "background", checked))
                  }
                />

                <Checkbox
                  id={`gui-step-${props.triggerIndex}-${si()}-auto-archive`}
                  label={t("gui.autoArchive")}
                  checked={readBoolean(step(), "auto_archive")}
                  onChange={(checked) =>
                    mutateStep(si(), (target) =>
                      setOptionalBoolean(target, "auto_archive", checked),
                    )
                  }
                />

                <Show when={readString(trigger(), "on") === "github.pull_request_ci_failed"}>
                  <Checkbox
                    id={`gui-step-${props.triggerIndex}-${si()}-rerun-failed-ci`}
                    label={t("gui.rerunFailedCi")}
                    checked={readBoolean(step(), "rerun_failed_ci")}
                    onChange={(checked) =>
                      mutateStep(si(), (target) =>
                        setOptionalBoolean(target, "rerun_failed_ci", checked),
                      )
                    }
                  />
                </Show>

                <fieldset class="config-fieldset">
                  <legend>{t("gui.continuation")}</legend>
                  <div class="field-row">
                    <Field
                      label={t("gui.mode")}
                      id={`gui-step-${props.triggerIndex}-${si()}-continuation-mode`}
                      help={t("gui.continuationModeHelp")}
                    >
                      <Select
                        id={`gui-step-${props.triggerIndex}-${si()}-continuation-mode`}
                        value={continuationMode()}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          mutateStep(si(), (target) => {
                            if (value === "new") {
                              delete target.continuation;
                              return;
                            }
                            if (value === "conversation") {
                              target.continuation = { mode: "conversation" };
                              return;
                            }
                            const existing = readRecord(target, "continuation");
                            target.continuation = {
                              mode: "key",
                              key: typeof existing["key"] === "string" ? existing["key"] : "",
                            };
                          });
                        }}
                      >
                        <option value="new">{t("gui.newConversation")}</option>
                        <option value="conversation">{t("gui.sameConversation")}</option>
                        <option value="key">{t("gui.customKey")}</option>
                      </Select>
                    </Field>
                    <Show when={continuationMode() === "key"}>
                      <Field
                        label={t("gui.continuationKey")}
                        id={`gui-step-${props.triggerIndex}-${si()}-continuation-key`}
                        help={t("gui.continuationKeyHelp")}
                      >
                        <Input
                          id={`gui-step-${props.triggerIndex}-${si()}-continuation-key`}
                          class="mono"
                          value={readString(continuation(), "key")}
                          placeholder="same-thread"
                          onInput={(event) => {
                            const value = event.currentTarget.value;
                            mutateStep(si(), (target) => {
                              const existing = readRecord(target, "continuation");
                              target.continuation = {
                                ...existing,
                                mode: "key",
                                key: value,
                              };
                            });
                          }}
                        />
                      </Field>
                    </Show>
                  </div>
                </fieldset>

                <fieldset class="config-fieldset">
                  <legend>{t("gui.githubPermissions")}</legend>
                  <div class="section-head">
                    <span class="field-help">{t("gui.permissionsDefault")}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        mutatePermissions(si(), (permissions) => {
                          const used = new Set(Object.keys(permissions));
                          const key =
                            PERMISSION_OPTIONS.find((candidate) => !used.has(candidate)) ??
                            "contents";
                          permissions[key] = "read";
                        });
                      }}
                    >
                      {t("gui.addPermission")}
                    </Button>
                  </div>
                  <Show when={permissions().length === 0}>
                    <p class="muted">{t("gui.noPermissions")}</p>
                  </Show>
                  <Show when={permissions().length > 0}>
                    <div class="config-permission-grid config-permission-head">
                      <span class="field-label">{t("gui.permission")}</span>
                      <span class="field-label">{t("gui.level")}</span>
                      <span aria-hidden="true" />
                    </div>
                  </Show>
                  <Index each={permissions()}>
                    {(entry) => {
                      const name = () => entry()[0];
                      const level = () => entry()[1];
                      return (
                        <div class="config-permission-grid">
                          <Select
                            ariaLabel={t("gui.permissionAria", { name: name() })}
                            id={`gui-step-${props.triggerIndex}-${si()}-perm-${name()}-key`}
                            value={name()}
                            onChange={(event) => {
                              const nextKey = event.currentTarget.value;
                              if (nextKey === name()) return;
                              mutatePermissions(si(), (targetPermissions) => {
                                const currentLevel = targetPermissions[name()];
                                delete targetPermissions[name()];
                                if (typeof currentLevel === "string") {
                                  targetPermissions[nextKey] = currentLevel;
                                }
                              });
                            }}
                          >
                            <For
                              each={
                                PERMISSION_OPTIONS.includes(
                                  name() as (typeof PERMISSION_OPTIONS)[number],
                                )
                                  ? [...PERMISSION_OPTIONS]
                                  : [name(), ...PERMISSION_OPTIONS]
                              }
                            >
                              {(option) => <option value={option}>{option}</option>}
                            </For>
                          </Select>
                          <Select
                            ariaLabel={t("gui.permissionLevelAria", { name: name() })}
                            id={`gui-step-${props.triggerIndex}-${si()}-perm-${name()}-level`}
                            value={level()}
                            onChange={(event) => {
                              const nextLevel = event.currentTarget.value;
                              mutatePermissions(si(), (targetPermissions) => {
                                targetPermissions[name()] = nextLevel;
                              });
                            }}
                          >
                            <option value="read">read</option>
                            <option value="write">write</option>
                            <option value="admin">admin</option>
                          </Select>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              mutatePermissions(si(), (targetPermissions) => {
                                delete targetPermissions[name()];
                              });
                            }}
                          >
                            {t("gui.delete")}
                          </Button>
                        </div>
                      );
                    }}
                  </Index>
                </fieldset>
              </div>
            );
          }}
        </Index>
      </div>
    </div>
  );
}

export function ConfigGuiForm(props: ConfigGuiFormProps): JSX.Element {
  const { t } = useI18n();
  const doc = () => props.doc;
  const environments = () => recordArray(doc(), "environments");
  const triggers = () => recordArray(doc(), "triggers");
  const [devicesRes] = createResource(() => api.devices());
  const devices = () => devicesRes()?.devices ?? [];
  const [projectsBySlug, setProjectsBySlug] = createSignal<Record<string, DeviceProject[]>>({});
  const [projectsLoading, setProjectsLoading] = createSignal<Record<string, boolean>>({});
  const projectFetchInFlight = new Set<string>();

  createEffect(() => {
    const deviceList = devices();
    const slugs = environments()
      .map((env) => readString(env, "daemon"))
      .filter((slug) => slug.length > 0);
    for (const slug of new Set(slugs)) {
      if (projectsBySlug()[slug] !== undefined || projectFetchInFlight.has(slug)) continue;
      const device = deviceList.find((candidate) => candidate.slug === slug);
      if (device === undefined) continue;
      projectFetchInFlight.add(slug);
      setProjectsLoading((previous) => ({ ...previous, [slug]: true }));
      void api
        .deviceProjects(device.id)
        .then((response) => {
          setProjectsBySlug((previous) => ({ ...previous, [slug]: response.projects }));
        })
        .catch(() => {
          setProjectsBySlug((previous) => ({ ...previous, [slug]: [] }));
        })
        .finally(() => {
          projectFetchInFlight.delete(slug);
          setProjectsLoading((previous) => ({ ...previous, [slug]: false }));
        });
    }
  });

  // Provider catalogs, keyed by daemon slug + cwd. Fetched (debounced so
  // typing a cwd does not fan out requests) once a literal environment
  // names a known device; a failure only means "no pickers" — the free-text
  // fields keep working and the page never waits on a daemon.
  const [catalogs, setCatalogs] = createSignal<Record<string, ProviderCatalogState>>({});
  const catalogKey = (slug: string, cwd: string) => `${slug}\u0000${cwd}`;
  const catalogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  onCleanup(() => {
    for (const timer of catalogTimers.values()) clearTimeout(timer);
    catalogTimers.clear();
  });

  const environmentByName = (name: string): JsonRecord | undefined =>
    environments().find((env) => readString(env, "name") === name);

  const deviceForSlug = (slug: string) => devices().find((candidate) => candidate.slug === slug);

  const loadCatalog = (slug: string, cwd: string, refresh: boolean) => {
    const device = deviceForSlug(slug);
    if (device === undefined) return;
    const key = catalogKey(slug, cwd);
    setCatalogs((previous) => ({ ...previous, [key]: { status: "loading" } }));
    const request = refresh
      ? api.refreshDeviceProviders(device.id, cwd)
      : api.deviceProviders(device.id, cwd);
    void request
      .then((response) =>
        setCatalogs((previous) => ({ ...previous, [key]: { status: "loaded", response } })),
      )
      .catch(() => setCatalogs((previous) => ({ ...previous, [key]: { status: "failed" } })));
  };

  createEffect(() => {
    const wanted = new Set<string>();
    for (const env of environments()) {
      const slug = readString(env, "daemon");
      const cwd = readString(env, "cwd");
      if (slug === "" || deviceForSlug(slug) === undefined) continue;
      wanted.add(catalogKey(slug, cwd));
    }
    for (const [key, timer] of catalogTimers) {
      if (!wanted.has(key)) {
        clearTimeout(timer);
        catalogTimers.delete(key);
      }
    }
    const known = catalogs();
    for (const key of wanted) {
      if (known[key] !== undefined || catalogTimers.has(key)) continue;
      const [slug, cwd] = key.split("\u0000") as [string, string];
      catalogTimers.set(
        key,
        setTimeout(() => {
          catalogTimers.delete(key);
          loadCatalog(slug, cwd, false);
        }, PROVIDER_FETCH_DEBOUNCE_MS),
      );
    }
  });

  const providersFor = (environmentName: string): ProviderCatalogState | undefined => {
    const env = environmentByName(environmentName);
    if (env === undefined) return undefined;
    const slug = readString(env, "daemon");
    if (slug === "" || deviceForSlug(slug) === undefined) return undefined;
    return catalogs()[catalogKey(slug, readString(env, "cwd"))] ?? { status: "loading" };
  };

  const refreshProviders = (environmentName: string) => {
    const env = environmentByName(environmentName);
    if (env === undefined) return;
    loadCatalog(readString(env, "daemon"), readString(env, "cwd"), true);
  };

  const environmentNames = () =>
    environments()
      .map((env) => readString(env, "name"))
      .filter((name) => name.length > 0);

  const mutateEnvironment = (index: number, fn: (env: JsonRecord) => void) => {
    props.onChange((draft) => {
      const raw = readArray(draft, "environments")[index];
      if (isRecord(raw)) fn(raw);
    });
  };

  return (
    <div class="stack config-gui-form">
      <Field label={t("gui.repo")} id="gui-repo" required help={t("gui.repoHelp")}>
        <Input
          id="gui-repo"
          value={readString(doc(), "repo")}
          onInput={(event) => {
            const value = event.currentTarget.value;
            props.onChange((draft) => setRequiredString(draft, "repo", value));
          }}
        />
      </Field>

      <section class="stack">
        <div class="section-head">
          <h2 class="section-title">{t("gui.environments")}</h2>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              props.onChange((draft) => {
                const list = readArray(draft, "environments");
                list.push({
                  name: `env-${list.length + 1}`,
                  kind: "daemon",
                  daemon: "",
                  cwd: "",
                });
                draft.environments = list;
              });
            }}
          >
            {t("gui.addEnvironment")}
          </Button>
        </div>
        <Index each={environments()}>
          {(env, envIndex) => {
            const ei = () => envIndex;
            const worktree = () => readRecord(env(), "worktree");
            const mode = () => readString(worktree(), "mode");
            const daemonSlug = () => readString(env(), "daemon");
            const projects = () => projectsBySlug()[daemonSlug()] ?? [];
            const setWorktreeMode = (next: string) => {
              mutateEnvironment(ei(), (target) => {
                if (next === "") {
                  delete target.worktree;
                  return;
                }
                const nextWorktree: JsonRecord = { mode: next };
                if (next === "branch-off") {
                  nextWorktree.newBranch =
                    readString(worktree(), "newBranch") || "forge/issue-${{ event.number }}";
                  const base = readString(worktree(), "base");
                  if (base !== "") nextWorktree.base = base;
                } else if (next === "checkout-branch") {
                  nextWorktree.branch = readString(worktree(), "branch") || "";
                } else {
                  nextWorktree.prNumber = 1;
                }
                target.worktree = nextWorktree;
              });
            };
            return (
              <div class="config-array-item stack">
                <div class="section-head">
                  <strong>
                    {t("gui.environmentTitle", {
                      name: readString(env(), "name") || `env-${ei() + 1}`,
                    })}
                  </strong>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={environments().length <= 1}
                    onClick={() => {
                      props.onChange((draft) => {
                        const list = readArray(draft, "environments");
                        list.splice(ei(), 1);
                        draft.environments = list;
                      });
                    }}
                  >
                    {t("gui.deleteEnvironment")}
                  </Button>
                </div>
                <div class="field-row">
                  <Field label={t("gui.nameField")} id={`gui-env-${ei()}-name`} required>
                    <Input
                      id={`gui-env-${ei()}-name`}
                      value={readString(env(), "name")}
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateEnvironment(ei(), (target) =>
                          setRequiredString(target, "name", value),
                        );
                      }}
                    />
                  </Field>
                  <Field
                    label={t("gui.deviceSlug")}
                    id={`gui-env-${ei()}-daemon`}
                    required
                    help={t("gui.deviceSlugHelp")}
                  >
                    <Show
                      when={
                        !devicesRes.loading &&
                        devicesRes.error === undefined &&
                        devices().length > 0
                      }
                      fallback={
                        <Input
                          id={`gui-env-${ei()}-daemon`}
                          value={readString(env(), "daemon")}
                          placeholder={t("gui.deviceSlugPlaceholder")}
                          onInput={(event) => {
                            const value = event.currentTarget.value;
                            mutateEnvironment(ei(), (target) =>
                              setRequiredString(target, "daemon", value),
                            );
                          }}
                        />
                      }
                    >
                      <Select
                        id={`gui-env-${ei()}-daemon`}
                        value={readString(env(), "daemon")}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          mutateEnvironment(ei(), (target) =>
                            setRequiredString(target, "daemon", value),
                          );
                        }}
                      >
                        <option value="">{t("gui.chooseDevice")}</option>
                        <Show
                          when={
                            readString(env(), "daemon") !== "" &&
                            !devices().some((device) => device.slug === readString(env(), "daemon"))
                          }
                        >
                          <option value={readString(env(), "daemon")}>
                            {t("gui.currentValueNotInDevices", {
                              value: readString(env(), "daemon"),
                            })}
                          </option>
                        </Show>
                        <For each={devices()}>
                          {(device) => (
                            <option value={device.slug}>
                              {device.slug} · {device.name}
                              {device.status !== "active"
                                ? t("gui.environmentRevoked")
                                : device.connected
                                  ? ""
                                  : t("gui.environmentOffline")}
                            </option>
                          )}
                        </For>
                      </Select>
                    </Show>
                    <Show when={devicesRes.error !== undefined}>
                      <span class="field-error">{t("gui.deviceListFailed")}</span>
                    </Show>
                  </Field>
                  <Field
                    label={t("gui.cwd")}
                    id={`gui-env-${ei()}-cwd`}
                    required
                    help={t("gui.worktreeCwdHelp")}
                  >
                    <Show when={projectsLoading()[daemonSlug()] === true}>
                      <span class="field-help">{t("gui.loadingProjects")}</span>
                    </Show>
                    <Show when={projects().length > 0}>
                      <Select
                        id={`gui-env-${ei()}-cwd-project`}
                        ariaLabel={t("gui.selectCwdAria")}
                        value={
                          projects().some(
                            (project) => project.rootPath === readString(env(), "cwd"),
                          )
                            ? readString(env(), "cwd")
                            : ""
                        }
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          if (value === "") return;
                          mutateEnvironment(ei(), (target) =>
                            setRequiredString(target, "cwd", value),
                          );
                        }}
                      >
                        <option value="">{t("gui.selectCwd", { count: projects().length })}</option>
                        <For each={projects()}>
                          {(project) => (
                            <option value={project.rootPath}>
                              {project.name} — {project.rootPath}
                            </option>
                          )}
                        </For>
                      </Select>
                    </Show>
                    <Input
                      id={`gui-env-${ei()}-cwd`}
                      class="mono"
                      value={readString(env(), "cwd")}
                      placeholder="/Users/you/src/repo"
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateEnvironment(ei(), (target) =>
                          setRequiredString(target, "cwd", value),
                        );
                      }}
                    />
                  </Field>
                </div>
                <Field
                  label={t("gui.deviceDescription")}
                  id={`gui-env-${ei()}-profile`}
                  help={t("gui.deviceDescriptionHelp")}
                >
                  <Input
                    id={`gui-env-${ei()}-profile`}
                    value={readString(env(), "profile")}
                    onInput={(event) => {
                      const value = event.currentTarget.value;
                      mutateEnvironment(ei(), (target) =>
                        setOptionalString(target, "profile", value),
                      );
                    }}
                  />
                </Field>
                <fieldset class="config-fieldset">
                  <legend>{t("gui.worktree")}</legend>
                  <Field label={t("gui.mode")} id={`gui-env-${ei()}-worktree-mode`}>
                    <Select
                      id={`gui-env-${ei()}-worktree-mode`}
                      value={mode()}
                      onChange={(event) => setWorktreeMode(event.currentTarget.value)}
                    >
                      <option value="">{t("gui.worktreeNone")}</option>
                      <option value="branch-off">{t("gui.worktreeBranchOff")}</option>
                      <option value="checkout-branch">{t("gui.worktreeCheckoutBranch")}</option>
                      <option value="checkout-pr">{t("gui.worktreeCheckoutPr")}</option>
                    </Select>
                  </Field>
                  <Show when={mode() === "branch-off"}>
                    <div class="field-row">
                      <Field
                        label={t("gui.newBranchName")}
                        id={`gui-env-${ei()}-new-branch`}
                        required
                      >
                        <Input
                          id={`gui-env-${ei()}-new-branch`}
                          value={readString(worktree(), "newBranch")}
                          placeholder="forge/issue-${{ event.number }}"
                          onInput={(event) => {
                            const value = event.currentTarget.value;
                            mutateEnvironment(ei(), (target) => {
                              const targetWorktree = ensureRecord(target, "worktree");
                              setRequiredString(targetWorktree, "newBranch", value);
                            });
                          }}
                        />
                      </Field>
                      <Field label={t("gui.baseBranch")} id={`gui-env-${ei()}-base`}>
                        <Input
                          id={`gui-env-${ei()}-base`}
                          value={readString(worktree(), "base")}
                          onInput={(event) => {
                            const value = event.currentTarget.value;
                            mutateEnvironment(ei(), (target) => {
                              const targetWorktree = ensureRecord(target, "worktree");
                              setOptionalString(targetWorktree, "base", value);
                            });
                          }}
                        />
                      </Field>
                    </div>
                  </Show>
                  <Show when={mode() === "checkout-branch"}>
                    <Field label={t("gui.branchName")} id={`gui-env-${ei()}-branch`} required>
                      <Input
                        id={`gui-env-${ei()}-branch`}
                        value={readString(worktree(), "branch")}
                        onInput={(event) => {
                          const value = event.currentTarget.value;
                          mutateEnvironment(ei(), (target) => {
                            const targetWorktree = ensureRecord(target, "worktree");
                            setRequiredString(targetWorktree, "branch", value);
                          });
                        }}
                      />
                    </Field>
                  </Show>
                  <Show when={mode() === "checkout-pr"}>
                    <NumberField
                      id={`gui-env-${ei()}-pr-number`}
                      label={t("gui.prNumber")}
                      valueText={numberText(worktree(), "prNumber")}
                      integer
                      onChange={(raw) =>
                        mutateEnvironment(ei(), (target) => {
                          const targetWorktree = ensureRecord(target, "worktree");
                          setOptionalNumber(targetWorktree, "prNumber", raw, true);
                        })
                      }
                    />
                  </Show>
                </fieldset>
              </div>
            );
          }}
        </Index>
      </section>

      <section class="stack">
        <div class="section-head">
          <h2 class="section-title">{t("gui.triggers")}</h2>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              props.onChange((draft) => {
                const list = readArray(draft, "triggers");
                let suffix = list.length + 1;
                const names = new Set(
                  list.filter(isRecord).map((item) => readString(item, "name")),
                );
                while (names.has(`trigger-${suffix}`)) suffix += 1;
                const firstEnv = environmentNames()[0] ?? "linux";
                list.push({
                  name: `trigger-${suffix}`,
                  on: "github.issue_comment_created",
                  max_runtime: "2h",
                  filters: { pattern: "@forge", from_users: ["me"] },
                  steps: [
                    {
                      id: "fix",
                      environment: firstEnv,
                      max_runtime: "1h",
                      idle_timeout: "10m",
                      agent: { provider: "claude" },
                      prompt: [{ text: "${{ paseo.prompt }}" }, { text: "${{ paseo.context }}" }],
                    },
                  ],
                });
                draft.triggers = list;
              });
            }}
          >
            {t("gui.addTrigger")}
          </Button>
        </div>
        <p class="muted">{t("gui.formPreservation")}</p>
        <Show when={triggers().length === 0}>
          <p class="muted">{t("gui.noTriggers")}</p>
        </Show>
        <Index each={triggers()}>
          {(trigger, index) => (
            <TriggerCard
              doc={doc()}
              trigger={trigger()}
              triggerIndex={index}
              environmentNames={environmentNames()}
              onChange={props.onChange}
              providersFor={providersFor}
              refreshProviders={refreshProviders}
            />
          )}
        </Index>
      </section>
    </div>
  );
}
