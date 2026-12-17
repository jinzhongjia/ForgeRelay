import type { JSX } from "solid-js";
import { createEffect, createResource, createSignal, For, Index, onCleanup, Show } from "solid-js";
import { Button, Checkbox, Field, Input, Select, Textarea } from "../ui";
import { api } from "../api/client";
import type { DeviceProject } from "../../../src/panel/api/types";
import { composeAgentPrompt } from "../../../src/executions/prompt";
import { AgentFields, type ProviderCatalogState } from "./AgentFields";
import {
  ensureRecord,
  isRecord,
  parseCsvList,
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
        placeholder={props.placeholder ?? "用逗号分隔"}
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
        <strong>触发器 · {triggerName()}</strong>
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
          删除触发器
        </Button>
      </div>

      <div class="field-row">
        <Field label="名称" id={`gui-trigger-${props.triggerIndex}-name`} required>
          <Input
            id={`gui-trigger-${props.triggerIndex}-name`}
            value={readString(trigger(), "name")}
            onInput={(event) => onValue("name", event.currentTarget.value)}
          />
        </Field>
        <Field label="触发事件" id={`gui-trigger-${props.triggerIndex}-on`} required>
          <Select
            id={`gui-trigger-${props.triggerIndex}-on`}
            value={readString(trigger(), "on")}
            onChange={(event) => {
              const value = event.currentTarget.value;
              mutateTrigger((target) => {
                setRequiredString(target, "on", value);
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
              {(eventName) => <option value={eventName}>{eventName}</option>}
            </For>
          </Select>
        </Field>
        <Field
          label="最大运行时长"
          id={`gui-trigger-${props.triggerIndex}-max-runtime`}
          required
          help="首次截止检查时长；agent 近 30 分钟内有活动时，每次自动延长 30 分钟（无总上限）"
        >
          <Input
            id={`gui-trigger-${props.triggerIndex}-max-runtime`}
            value={readString(trigger(), "max_runtime")}
            placeholder="2h"
            onInput={(event) => onValue("max_runtime", event.currentTarget.value)}
          />
        </Field>
      </div>

      <Show when={readString(trigger(), "on") !== "github.pull_request_ci_failed"}>
        <Checkbox
          id={`gui-trigger-${props.triggerIndex}-review-dedup`}
          label="Review 去重（同一 PR head SHA 只运行一次）"
          checked={readBoolean(trigger(), "review_dedup")}
          onChange={(checked) =>
            mutateTrigger((target) => setOptionalBoolean(target, "review_dedup", checked))
          }
        />
      </Show>

      <Show when={readString(trigger(), "on") === "github.pull_request_synchronized"}>
        <Field
          label="推送防抖（debounce）"
          id={`gui-trigger-${props.triggerIndex}-debounce`}
          help="仅 PR 同步推送事件可用，10s–15m；连续推送合并为最后一次推送后启动"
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

      <fieldset class="config-fieldset">
        <legend>筛选条件</legend>
        <div class="field-row">
          <Field
            label="开头唤醒词（pattern）"
            id={`gui-trigger-${props.triggerIndex}-pattern`}
            help="评论必须以这个字符串开头。例如 @forge 或 !ask"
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
            label="包含唤醒词（contains）"
            id={`gui-trigger-${props.triggerIndex}-contains`}
            help="评论任意位置包含即可触发；前面的文字也会保留在 paseo.prompt 中"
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
          <Field label="排除包含" id={`gui-trigger-${props.triggerIndex}-exclude-contains`}>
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
            label="允许的用户（from_users）"
            help="GitHub 登录名，逗号分隔；* 表示所有用户"
            value={readStringList(filters(), "from_users")}
            onChange={(values) =>
              mutateFilters((target) => setStringList(target, "from_users", values))
            }
          />
          <CsvField
            id={`gui-trigger-${props.triggerIndex}-author-associations`}
            label="允许的关联身份（author_associations）"
            help="OWNER、MEMBER、COLLABORATOR 等，逗号分隔"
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
              label="允许的 workflow（workflows）"
              help="GitHub Actions workflow 显示名称，精确匹配，逗号分隔；留空表示不过滤"
              placeholder="CI, Lint"
              value={readStringList(filters(), "workflows")}
              onChange={(values) =>
                mutateFilters((target) => setStringList(target, "workflows", values))
              }
            />
          </div>
        </Show>
        <div class="field-row">
          <Field label="标签（label）" id={`gui-trigger-${props.triggerIndex}-label`}>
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
            label="必须包含的标签（labels）"
            value={readStringList(filters(), "labels")}
            onChange={(values) =>
              mutateFilters((target) => setStringList(target, "labels", values))
            }
          />
          <Field label="仓库（repo）" id={`gui-trigger-${props.triggerIndex}-repo`}>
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
          可选关联身份列表：
          <code>{AUTHOR_ASSOCIATIONS.join(", ")}</code>。未在表单展示的高级字段（
          <code>filters.inputs</code>、<code>inputs</code>）会保留。对
          <code>github.pull_request_ci_failed</code>，用户与关联身份按 PR
          作者判断，不按点击重跑的人判断。
        </p>
      </fieldset>

      <Checkbox
        id={`gui-trigger-${props.triggerIndex}-routing-enabled`}
        label="启用路由（显式指定设备或 AI 自动选择）"
        checked={enabledRouting()}
        onChange={setRoutingEnabled}
      />

      <Show when={enabledRouting()}>
        <fieldset class="config-fieldset">
          <legend>路由</legend>
          <div class="field-row">
            <Field
              label="设备参数名（input）"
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
              label="标签前缀（label_prefix）"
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
            <CsvField
              id={`gui-trigger-${props.triggerIndex}-candidates`}
              label="候选环境（candidates）"
              value={readStringList(routing(), "candidates")}
              placeholder={props.environmentNames.join(", ") || "linux, win"}
              onChange={(values) =>
                mutateRouting((target) => setStringList(target, "candidates", values))
              }
            />
            <Field
              label="默认环境（default）"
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
                <option value="">请选择</option>
                <For each={envOptions(readString(routing(), "default"))}>
                  {(name) => <option value={name}>{name}</option>}
                </For>
              </Select>
            </Field>
          </div>
          <Checkbox
            id={`gui-trigger-${props.triggerIndex}-routing-auto`}
            label="启用 AI 自动路由"
            checked={readBoolean(readRecord(routing(), "auto"), "enabled")}
            onChange={(checked) =>
              mutateAuto((auto) => setOptionalBoolean(auto, "enabled", checked))
            }
          />
          <div class="field-row">
            <NumberField
              id={`gui-trigger-${props.triggerIndex}-routing-confidence`}
              label="最低置信度（min_confidence）"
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
          <strong>步骤</strong>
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
            添加步骤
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
            const hubAttachmentPreview = () => {
              const repo = readString(props.doc, "repo") || "owner/repo";
              const composed = composeAgentPrompt({
                executionId: "<执行 ID>",
                hasSession: stepUsesContinuationSession(step()),
                stepPrompt: "",
                repo: `${repo}#编号`,
                itemNumber: null,
                github: stepHasGithubAuthority(step()),
                rerunFailedCi: readBoolean(step(), "rerun_failed_ci"),
              });
              return { prefix: composed.prefix, suffix: composed.suffix };
            };
            return (
              <div class="config-subcard stack">
                <div class="section-head">
                  <strong>步骤 · {readString(step(), "id") || `step-${si() + 1}`}</strong>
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
                    删除步骤
                  </Button>
                </div>
                <div class="field-row">
                  <Field label="步骤 ID" id={`gui-step-${props.triggerIndex}-${si()}-id`} required>
                    <Input
                      id={`gui-step-${props.triggerIndex}-${si()}-id`}
                      value={readString(step(), "id")}
                      onInput={(event) => {
                        const value = event.currentTarget.value;
                        mutateStep(si(), (target) => setRequiredString(target, "id", value));
                      }}
                    />
                  </Field>
                  <Field label="环境" id={`gui-step-${props.triggerIndex}-${si()}-env`} required>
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
                      <option value="">请选择</option>
                      <For each={envOptions(envValue())}>
                        {(name) => <option value={name}>{name}</option>}
                      </For>
                    </Select>
                  </Field>
                  <Field
                    label="最大运行时长"
                    id={`gui-step-${props.triggerIndex}-${si()}-max`}
                    required
                    help="首次截止检查时长；agent 近 30 分钟内有活动时，每次自动延长 30 分钟（无总上限）"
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
                    label="空闲超时"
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
                  <Field label="启动超时" id={`gui-step-${props.triggerIndex}-${si()}-startup`}>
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
                <Field label="标题（可选）" id={`gui-step-${props.triggerIndex}-${si()}-title`}>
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
                    <strong>Prompt 块</strong>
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
                      添加 Prompt 块
                    </Button>
                  </div>
                  <Index each={promptBlocks()}>
                    {(block, blockIndex) => (
                      <div class="field-row config-prompt-row">
                        <Show
                          when={promptBlockInclude(block) !== null}
                          fallback={
                            <Field
                              label={`Prompt #${blockIndex + 1}`}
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
                            label={`Prompt #${blockIndex + 1}（include 片段）`}
                            id={`gui-step-${props.triggerIndex}-${si()}-prompt-${blockIndex}-include`}
                            help="引用全局提示词片段库中的路径（如 partials/pr-review.md），分发时实时读取最新内容"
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
                          删除
                        </Button>
                      </div>
                    )}
                  </Index>
                </div>

                <details
                  class="raw-json"
                  data-testid={`gui-step-${props.triggerIndex}-${si()}-hub-attachment`}
                >
                  <summary>Hub 自动附加内容</summary>
                  <div class="stack">
                    <p class="field-help">
                      Hub 发送时会自动附加在步骤提示词前后（只读）。下面的
                      <code>{"<执行 ID>"}</code> 与 <code>仓库#编号</code> 是占位符。
                    </p>
                    <div>
                      <strong>Hub 附加内容（开头）</strong>
                      <Show
                        when={hubAttachmentPreview().prefix !== ""}
                        fallback={<p class="muted">（无；仅在使用会话延续时添加）</p>}
                      >
                        <pre class="code-block code-wrap">{hubAttachmentPreview().prefix}</pre>
                      </Show>
                    </div>
                    <div>
                      <strong>Hub 附加内容（结尾）</strong>
                      <pre class="code-block code-wrap">{hubAttachmentPreview().suffix}</pre>
                    </div>
                  </div>
                </details>

                <Checkbox
                  id={`gui-step-${props.triggerIndex}-${si()}-background`}
                  label="在 Paseo 界面中隐藏（background）"
                  checked={readBoolean(step(), "background")}
                  onChange={(checked) =>
                    mutateStep(si(), (target) => setOptionalBoolean(target, "background", checked))
                  }
                />

                <Checkbox
                  id={`gui-step-${props.triggerIndex}-${si()}-auto-archive`}
                  label="执行结束后自动归档 workspace（auto_archive）"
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
                    label="允许 agent 请求 Hub 重跑失败的 CI（rerun_failed_ci）"
                    checked={readBoolean(step(), "rerun_failed_ci")}
                    onChange={(checked) =>
                      mutateStep(si(), (target) =>
                        setOptionalBoolean(target, "rerun_failed_ci", checked),
                      )
                    }
                  />
                </Show>

                <fieldset class="config-fieldset">
                  <legend>会话延续（continuation）</legend>
                  <div class="field-row">
                    <Field
                      label="模式"
                      id={`gui-step-${props.triggerIndex}-${si()}-continuation-mode`}
                      help="沿用同一 Paseo agent；带 GitHub token 的运行结束后会为下一轮新建 agent"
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
                        <option value="new">每次新建 agent（new，默认）</option>
                        <option value="conversation">同一 issue/PR 沿用（conversation）</option>
                        <option value="key">自定义 key 沿用（key）</option>
                      </Select>
                    </Field>
                    <Show when={continuationMode() === "key"}>
                      <Field
                        label="延续 key（支持模板变量）"
                        id={`gui-step-${props.triggerIndex}-${si()}-continuation-key`}
                        help="例如 same-thread 或 ${{ event.repo }}-${{ event.number }}"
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
                  <legend>GitHub 权限</legend>
                  <div class="section-head">
                    <span class="field-help">未设置时默认 contents: read</span>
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
                      添加权限
                    </Button>
                  </div>
                  <Show when={permissions().length === 0}>
                    <p class="muted">暂无显式权限设置。</p>
                  </Show>
                  <Show when={permissions().length > 0}>
                    <div class="config-permission-grid config-permission-head">
                      <span class="field-label">权限</span>
                      <span class="field-label">级别</span>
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
                            ariaLabel={`${name()} 权限`}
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
                            ariaLabel={`${name()} 权限级别`}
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
                            删除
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
      <Field label="仓库（repo）" id="gui-repo" required help="格式为 owner/name">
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
          <h2 class="section-title">环境</h2>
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
            添加环境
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
                  <strong>环境 · {readString(env(), "name") || `env-${ei() + 1}`}</strong>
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
                    删除环境
                  </Button>
                </div>
                <div class="field-row">
                  <Field label="名称（name）" id={`gui-env-${ei()}-name`} required>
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
                    label="设备 slug（daemon）"
                    id={`gui-env-${ei()}-daemon`}
                    required
                    help="从已配对设备中选择；对应 YAML 的 environments[].daemon"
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
                          placeholder="例如 jin-macbook-pro"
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
                        <option value="">请选择设备</option>
                        <Show
                          when={
                            readString(env(), "daemon") !== "" &&
                            !devices().some((device) => device.slug === readString(env(), "daemon"))
                          }
                        >
                          <option value={readString(env(), "daemon")}>
                            {readString(env(), "daemon")}（当前值，不在设备列表）
                          </option>
                        </Show>
                        <For each={devices()}>
                          {(device) => (
                            <option value={device.slug}>
                              {device.slug} · {device.name}
                              {device.status !== "active"
                                ? "（已撤销）"
                                : device.connected
                                  ? ""
                                  : "（离线）"}
                            </option>
                          )}
                        </For>
                      </Select>
                    </Show>
                    <Show when={devicesRes.error !== undefined}>
                      <span class="field-error">设备列表加载失败，已改为手动输入</span>
                    </Show>
                  </Field>
                  <Field
                    label="工作目录（cwd）"
                    id={`gui-env-${ei()}-cwd`}
                    required
                    help="仓库必须已克隆在该设备上，填设备上的绝对路径；可从该设备的 Paseo 已有项目选择，也可手动填写。Hub 不会 clone 仓库"
                  >
                    <Show when={projectsLoading()[daemonSlug()] === true}>
                      <span class="field-help">正在加载该设备的 Paseo 项目…</span>
                    </Show>
                    <Show when={projects().length > 0}>
                      <Select
                        id={`gui-env-${ei()}-cwd-project`}
                        ariaLabel="从 Paseo 项目选择工作目录"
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
                        <option value="">从 Paseo 项目选择（{projects().length}）…</option>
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
                  label="设备描述（profile，可选）"
                  id={`gui-env-${ei()}-profile`}
                  help="仅用于 AI 路由判断"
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
                  <legend>Worktree（可选）</legend>
                  <Field label="模式" id={`gui-env-${ei()}-worktree-mode`}>
                    <Select
                      id={`gui-env-${ei()}-worktree-mode`}
                      value={mode()}
                      onChange={(event) => setWorktreeMode(event.currentTarget.value)}
                    >
                      <option value="">不使用 worktree（直接在 cwd 运行）</option>
                      <option value="branch-off">branch-off（新建分支）</option>
                      <option value="checkout-branch">checkout-branch（切换已有分支）</option>
                      <option value="checkout-pr">checkout-pr（检出 PR）</option>
                    </Select>
                  </Field>
                  <Show when={mode() === "branch-off"}>
                    <div class="field-row">
                      <Field
                        label="新分支名（newBranch）"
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
                      <Field label="基础分支（base，可选）" id={`gui-env-${ei()}-base`}>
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
                    <Field label="分支名（branch）" id={`gui-env-${ei()}-branch`} required>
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
                      label="PR 编号（prNumber）"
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
          <h2 class="section-title">触发器</h2>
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
            添加触发器
          </Button>
        </div>
        <p class="muted">
          表单编辑会重新生成 YAML，原有注释和排版不会保留；未在表单展示的高级字段（如
          <code>inputs</code>、<code>agent.options</code>、<code>step.env</code>）会原样保留，可在
          YAML 模式编辑。
        </p>
        <Show when={triggers().length === 0}>
          <p class="muted">暂无触发器，点击「添加触发器」创建。</p>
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
