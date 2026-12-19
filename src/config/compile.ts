import { parse as parseYaml } from "yaml";
import {
  AuthoredHubConfigSchema,
  DEFAULT_GITHUB_PERMISSIONS,
  type ContinuationPolicy,
  parseDurationMs,
  validateGitHubPermissions,
  type AgentConfig,
  type AuthoredHubConfig,
  type AuthoredTrigger,
  type GitHubPermissionLevel,
  type InputValue,
  type ScheduleChangeCheck,
  type WorktreeTarget,
} from "./schema";
import { nextOccurrence, parseRecurrence, validateRecurrence } from "./recurrence";
import {
  extractVariables,
  GITHUB_ITEM_TEMPLATE_VARIABLES,
  isScheduleTemplateVariable,
  parseStepOutputPath,
  validateTemplate,
  type ConfigIssue,
  type StepOutputReference,
} from "./template";
import { validatePromptPartialPath } from "./partials";
import {
  ExpressionSyntaxError,
  expressionPaths,
  parseExpression,
  type Expression,
  type ExpressionPath,
} from "./expression";
import {
  collectOutputSchemaErrors,
  compileOutputSchema,
  finiteOutputChoicesAtPath,
  outputSchemaAtPath,
  type OutputSchema,
  type OutputSchemaScalar,
  type OutputSchemaType,
} from "./output-schema";

export type { ConfigIssue } from "./template";

// Compiler for the authored hub YAML (implementation plan §4, design §3.3/§4.3).
//
// Upstream `.reference/hub/src/config/compiler.ts` throws on the first error
// with a path attached; ForgeRelay instead collects every issue into
// `errors` (and non-fatal `warnings`) so the panel can mark all bad fields in
// one pass. Paths are structural locations in the authored document, e.g.
// ["triggers", 0, "steps", 1, "idle_timeout"].

export type CompileResult =
  | { ok: true; config: CompiledConfig; warnings: ConfigIssue[] }
  | { ok: false; errors: ConfigIssue[]; warnings: ConfigIssue[] };

export interface CompiledEnvironment {
  name: string;
  kind: "daemon";
  daemon: string;
  cwd: string;
  profile?: string;
  worktree?: WorktreeTarget;
}

export interface CompiledInput {
  type: "string" | "number" | "boolean";
  required: boolean;
  default?: InputValue;
  choices?: InputValue[];
}

/** Compiled filters keep the authored (upstream) key names. */
export type CompiledTriggerFilter = NonNullable<AuthoredTrigger["filters"]>;

export interface CompiledRouting {
  input?: string;
  labelPrefix?: string;
  candidates: string[];
  default: string;
  auto: { enabled: boolean; minConfidence: number };
}

export interface CompiledGitHubAuthority {
  permissions: Record<string, GitHubPermissionLevel>;
}

/**
 * A compiled prompt block. `include` keeps only the (validated, normalized)
 * hub partial path — never the content: upstream pins partial content into
 * the compiled config (`.reference/hub/src/config/compiler.ts`
 * `compilePromptBlocks`), but ForgeRelay partials are hub-stored and read
 * live at dispatch, so edits take effect without a new config version
 * (documented deviation).
 */
export type CompiledPromptBlock =
  { kind: "text"; value: string } | { kind: "include"; path: string };

export interface CompiledStep {
  id: string;
  environment: string;
  maxRuntimeMs: number;
  idleTimeoutMs: number;
  startupTimeoutMs?: number;
  agent: AgentConfig;
  continuation?: ContinuationPolicy;
  title?: string;
  prompt: CompiledPromptBlock[];
  env?: Record<string, string>;
  /** Upstream step `background` (default false): hide agent in the Paseo UI. */
  background: boolean;
  /** Step `auto_archive` (default false when omitted; see schema.ts). */
  autoArchive: boolean;
  /** Step `rerun_failed_ci` (default false; old compiled configs omit it = false). */
  rerunFailedCi: boolean;
  /** Issue #23: conditional expression source (`if`), omitted when unset. */
  condition?: string;
  /** Issue #23: normalized output schema declaration, omitted when unset. */
  output?: { schema: OutputSchema };
  github?: CompiledGitHubAuthority;
}

export interface CompiledSchedule {
  start: string;
  timezone: string;
  rule: string;
  maxConcurrency: number;
  onlyIfChanged: ScheduleChangeCheck[];
}

export interface CompiledTrigger {
  name: string;
  on: string;
  maxRuntimeMs: number;
  filters?: CompiledTriggerFilter;
  inputs: Record<string, CompiledInput>;
  routing?: CompiledRouting;
  reviewDedup: boolean;
  /** Trigger `success_comment` (default true; omitted when true, absent = true). */
  successComment?: boolean;
  /** Issue #32: push debounce delay; null when omitted (absent in older compiled configs = null). */
  debounceMs: number | null;
  /** Issue #8: schedule recurrence; absent on non-schedule triggers and old compiled configs. */
  schedule?: CompiledSchedule;
  steps: CompiledStep[];
}

export interface CompiledConfig {
  repo: string;
  environments: CompiledEnvironment[];
  triggers: CompiledTrigger[];
}

/** The semantic GitHub events (classification.ts GITHUB_SEMANTIC_TRIGGER_EVENT_NAMES). */
export const GITHUB_SEMANTIC_EVENTS = [
  "github.issue_created",
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.issue_comment_created",
  "github.pull_request_comment_created",
  "github.issue_label_added",
  "github.pull_request_label_added",
  "github.pull_request_ci_failed",
] as const;

export type GitHubSemanticEvent = (typeof GITHUB_SEMANTIC_EVENTS)[number];

const SEMANTIC_EVENT_SET: ReadonlySet<string> = new Set(GITHUB_SEMANTIC_EVENTS);

/** Step permissions whose write access can make a step emit each event itself. */
const RETRIGGER_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  // Only new commits emit a push; comments and reviews do not.
  "github.pull_request_synchronized": ["contents"],
  "github.pull_request_ci_failed": ["contents", "pull_requests"],
};
const DEFAULT_RETRIGGER_PERMISSIONS: readonly string[] = ["issues", "pull_requests"];

/**
 * Bot-loop rule (design §4.3), shared by the compiler warning and the panel
 * checklist: the write permissions of a step that could emit the event its
 * own trigger listens to. Empty when the step cannot retrigger itself.
 */
export function selfRetriggerPermissions(
  event: string,
  permissions: Readonly<Record<string, string>>,
): string[] {
  const relevant = RETRIGGER_PERMISSIONS[event] ?? DEFAULT_RETRIGGER_PERMISSIONS;
  return relevant.filter((name) => permissions[name] === "write" || permissions[name] === "admin");
}

/**
 * Inbound webhook trigger (upstream hub 0.12 `webhook.received`): started by
 * `POST /webhooks/:endpointId` with a per-trigger Bearer secret instead of
 * a GitHub event. The secret IS the launch authorization, so the GitHub
 * sender allowlist does not apply; GitHub-only filters are rejected.
 */
export const WEBHOOK_RECEIVED_EVENT = "webhook.received";

/** Scheduled trigger event (issue #8): only the Hub clock creates these runs. */
export const SCHEDULE_TICK_EVENT = "schedule.tick";

/** Every supported trigger `on` value. */
export const SUPPORTED_TRIGGER_EVENTS: readonly string[] = [
  ...GITHUB_SEMANTIC_EVENTS,
  WEBHOOK_RECEIVED_EVENT,
  SCHEDULE_TICK_EVENT,
];

/** Filter keys that only make sense for GitHub events. */
const GITHUB_ONLY_FILTER_KEYS = [
  "pattern",
  "contains",
  "exclude_contains",
  "label",
  "labels",
  "repo",
  "from_users",
  "author_associations",
] as const;

/**
 * Events whose payload reliably carries the PR head SHA that review dedup
 * keys on (design §4.3). Comment/review events have no head SHA in the
 * payload, so `review_dedup: true` on them could never dedup (R9).
 */
const REVIEW_DEDUP_EVENTS: readonly string[] = [
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
];

export const DEBOUNCE_MIN_MS = 10_000;
export const DEBOUNCE_MAX_MS = 15 * 60_000;

const IDENTIFIER = /^[a-z][a-z0-9_-]*$/u;
export const ROUTING_ENVIRONMENT_REF = /^\$\{\{\s*routing\.environment\s*\}\}$/u;
export const INPUT_ENVIRONMENT_REF = /^\$\{\{\s*inputs\.([a-z][a-z0-9_-]*)\s*\}\}$/u;
/** Exactly `${{ event.number }}` (whitespace inside the braces tolerated). */
const EVENT_NUMBER_REF = /^\$\{\{\s*event\.number\s*\}\}$/u;

/** Pull-request events: the only triggers that may use a templated prNumber. */
const PULL_REQUEST_EVENTS: readonly string[] = [
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.pull_request_comment_created",
  "github.pull_request_label_added",
  "github.pull_request_ci_failed",
];
const PULL_REQUEST_EVENT_SET: ReadonlySet<string> = new Set(PULL_REQUEST_EVENTS);
const DEFAULT_MIN_CONFIDENCE = 0.6;

// Reserved env keys owned by the step-level github authority (upstream
// github-authority.ts RESERVED_ENVIRONMENT_KEYS / INDEXED_GIT_CONFIG_KEY).
const RESERVED_ENVIRONMENT_KEYS = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
  // Issue #26: Hub-owned on-demand credential coordinates; the Hub
  // values also win over authored env at launch.
  "FORGE_RELAY_GITHUB_CREDENTIAL_URL",
  "FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN",
]);
const INDEXED_GIT_CONFIG_KEY = /^GIT_CONFIG_(?:KEY|VALUE)_[0-9]+$/u;

function isGitHubAuthorityEnvironmentKey(key: string): boolean {
  return RESERVED_ENVIRONMENT_KEYS.has(key) || INDEXED_GIT_CONFIG_KEY.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function matchesInputType(
  value: InputValue | undefined,
  type: "string" | "number" | "boolean",
): boolean {
  if (value === undefined) return true;
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "boolean";
}

/**
 * Upstream features ForgeRelay does not support (plan §4). Checked on the raw
 * parsed document before the zod schema so the message names the feature
 * instead of surfacing a generic "unrecognized key" schema error.
 */
function findUnsupportedFeatures(raw: unknown): ConfigIssue[] {
  const errors: ConfigIssue[] = [];
  if (!isRecord(raw)) return errors;

  const environments: unknown = raw["environments"];
  if (Array.isArray(environments)) {
    environments.forEach((environment: unknown, index) => {
      if (!isRecord(environment)) return;
      const kind: unknown = environment["kind"];
      if (kind !== undefined && kind !== "daemon") {
        errors.push({
          path: ["environments", index, "kind"],
          message: `environment kind "${String(kind)}" is not supported; only "daemon" environments are supported`,
        });
      }
    });
  }

  const triggers: unknown = raw["triggers"];
  if (!Array.isArray(triggers)) return errors;
  triggers.forEach((trigger: unknown, triggerIndex) => {
    if (!isRecord(trigger)) return;
    const triggerPath: (string | number)[] = ["triggers", triggerIndex];
    if ("values" in trigger) {
      errors.push({
        path: [...triggerPath, "values"],
        message: 'unsupported feature: trigger "values" are not supported',
      });
    }
    const steps: unknown = trigger["steps"];
    if (!Array.isArray(steps)) return;
    steps.forEach((step: unknown, stepIndex) => {
      if (!isRecord(step)) return;
      const stepPath: (string | number)[] = [...triggerPath, "steps", stepIndex];
      if ("tools" in step) {
        errors.push({
          path: [...stepPath, "tools"],
          message: 'unsupported feature: step "tools" is not supported',
        });
      }
      // Prompt `{ include }` blocks are supported (hub-stored partials);
      // they are validated against the partial map in compileConfig below.
    });
  });
  return errors;
}

function parseDurationOrError(
  value: string,
  fieldLabel: string,
  path: (string | number)[],
  errors: ConfigIssue[],
): number | undefined {
  try {
    return parseDurationMs(value, fieldLabel);
  } catch (error) {
    errors.push({
      path,
      message: error instanceof Error ? error.message : "invalid duration",
    });
    return undefined;
  }
}

/**
 * Validate one template-bearing field: allowed names per template.ts, plus
 * `routing.*` gating (routing variables only resolve when the trigger has a
 * routing block; environment worktree templates never have one).
 */
function validateFieldTemplate(
  template: string,
  path: (string | number)[],
  declaredInputs: readonly string[],
  routingAllowed: boolean,
  errors: ConfigIssue[],
  options: {
    allowStepOutputs?: boolean;
    checkStepOutput?: (reference: StepOutputReference) => string[];
    allowSchedule?: boolean;
    rejectGitHubItemVars?: boolean;
  } = {},
): void {
  for (const issue of validateTemplate(template, declaredInputs, options)) {
    errors.push({ path, message: issue.message });
  }
  for (const variable of extractVariables(template)) {
    if (!routingAllowed && (variable === "routing.environment" || variable === "routing.daemon")) {
      errors.push({
        path,
        message: `routing variable ${variable} is not available here; it requires a trigger routing block`,
      });
    }
    if (
      options.rejectGitHubItemVars === true &&
      (GITHUB_ITEM_TEMPLATE_VARIABLES as readonly string[]).includes(variable)
    ) {
      errors.push({
        path,
        message: `template variable ${variable} is only available for GitHub item triggers`,
      });
    }
  }
}

export interface CompileConfigOptions {
  /**
   * Current hub partial library (path -> content). When given, every
   * `{ include }` block must resolve in it and the partial's templates are
   * validated with that step's rules. Callers compiling for validate/save
   * MUST pass this; callers compiling without a partial source omit it and
   * includes are accepted on path validity alone (existence is then a
   * dispatch-time concern, never a load-time failure).
   */
  partials?: ReadonlyMap<string, string>;
  /** Current time (epoch ms) for time-dependent warnings such as an exhausted finite rule. */
  now?: number;
}

function scheduleExhaustionWarningsFor(authored: AuthoredHubConfig, now: number): ConfigIssue[] {
  const warnings: ConfigIssue[] = [];
  authored.triggers.forEach((trigger, triggerIndex) => {
    if (trigger.on !== SCHEDULE_TICK_EVENT || trigger.schedule === undefined) return;
    const schedule = trigger.schedule;
    try {
      const next = nextOccurrence(
        { start: schedule.start, timezone: schedule.timezone, rule: schedule.rule },
        now,
      );
      if (next === null) {
        warnings.push({
          path: ["triggers", triggerIndex, "schedule", "rule"],
          message: `trigger ${trigger.name} schedule rule is already exhausted; it has no future occurrence`,
        });
      }
    } catch {
      // Reachability/parse errors are reported as errors above.
    }
  });
  return warnings;
}

export function compileConfig(yamlText: string, options?: CompileConfigOptions): CompileResult {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    return {
      ok: false,
      errors: [{ path: [], message: error instanceof Error ? error.message : "invalid YAML" }],
      warnings: [],
    };
  }

  const unsupported = findUnsupportedFeatures(raw);
  if (unsupported.length > 0) {
    return { ok: false, errors: unsupported, warnings: [] };
  }

  const parsed = AuthoredHubConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => ({
        path: [...issue.path] as (string | number)[],
        message: issue.message,
      })),
      warnings: [],
    };
  }

  const authored: AuthoredHubConfig = parsed.data;
  const errors: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];

  // --- environments ---------------------------------------------------------
  const environmentNames = new Set<string>();
  const hasScheduleTrigger = authored.triggers.some(
    (trigger) => trigger.on === SCHEDULE_TICK_EVENT,
  );
  // Environments whose checkout-pr prNumber is the `${{ event.number }}`
  // template; only pull-request triggers may use these (checked per step).
  const templatedPrEnvironmentNames = new Set<string>();
  authored.environments.forEach((environment, index) => {
    const path: (string | number)[] = ["environments", index, "name"];
    if (!IDENTIFIER.test(environment.name)) {
      errors.push({ path, message: `invalid environment name: ${environment.name}` });
    }
    if (environmentNames.has(environment.name)) {
      errors.push({ path, message: `duplicate environment id: ${environment.name}` });
    }
    environmentNames.add(environment.name);

    // cwd / daemon are literal identifiers, never templates (R6): a
    // `${{ ... }}` here would silently never resolve at dispatch time.
    if (environment.cwd.includes("${{")) {
      errors.push({
        path: ["environments", index, "cwd"],
        message: `environment ${environment.name} cwd must be a literal path; template expressions (\${{ ... }}) are not supported in cwd`,
      });
    }
    if (environment.daemon.includes("${{")) {
      errors.push({
        path: ["environments", index, "daemon"],
        message: `environment ${environment.name} daemon must be a literal daemon slug; template expressions (\${{ ... }}) are not supported in daemon`,
      });
    }

    if (environment.worktree?.mode === "branch-off") {
      validateFieldTemplate(
        environment.worktree.newBranch,
        ["environments", index, "worktree", "newBranch"],
        [],
        false,
        errors,
        { allowSchedule: hasScheduleTrigger },
      );
      if (environment.worktree.base !== undefined) {
        validateFieldTemplate(
          environment.worktree.base,
          ["environments", index, "worktree", "base"],
          [],
          false,
          errors,
          { allowSchedule: hasScheduleTrigger },
        );
      }
    } else if (environment.worktree?.mode === "checkout-branch") {
      validateFieldTemplate(
        environment.worktree.branch,
        ["environments", index, "worktree", "branch"],
        [],
        false,
        errors,
        { allowSchedule: hasScheduleTrigger },
      );
    } else if (environment.worktree?.mode === "checkout-pr") {
      const prNumber = environment.worktree.prNumber;
      if (typeof prNumber === "string") {
        if (EVENT_NUMBER_REF.test(prNumber)) {
          templatedPrEnvironmentNames.add(environment.name);
        } else {
          errors.push({
            path: ["environments", index, "worktree", "prNumber"],
            message:
              `environment ${environment.name} worktree.prNumber "${prNumber}" is invalid: ` +
              `a string prNumber must be exactly \${{ event.number }} ` +
              `(pull-request triggers only), or a positive integer`,
          });
        }
      }
    }
  });

  // --- triggers -------------------------------------------------------------
  const triggerNames = new Set<string>();
  const allCompiledStepSchemas: Array<Array<OutputSchema | undefined>> = [];
  const allCompiledConditions: Array<Array<string | undefined>> = [];
  const allCompiledSchedules: Array<CompiledSchedule | undefined> = [];
  authored.triggers.forEach((trigger, triggerIndex) => {
    const triggerPath: (string | number)[] = ["triggers", triggerIndex];

    if (!IDENTIFIER.test(trigger.name)) {
      errors.push({
        path: [...triggerPath, "name"],
        message: `invalid trigger name: ${trigger.name}`,
      });
    }
    if (triggerNames.has(trigger.name)) {
      errors.push({
        path: [...triggerPath, "name"],
        message: `duplicate trigger id: ${trigger.name}`,
      });
    }
    triggerNames.add(trigger.name);

    const isWebhookTrigger = trigger.on === WEBHOOK_RECEIVED_EVENT;
    const isScheduleTrigger = trigger.on === SCHEDULE_TICK_EVENT;
    if (!SEMANTIC_EVENT_SET.has(trigger.on) && !isWebhookTrigger && !isScheduleTrigger) {
      errors.push({
        path: [...triggerPath, "on"],
        message: `unsupported trigger event: ${trigger.on}; must be one of ${SUPPORTED_TRIGGER_EVENTS.join(", ")}`,
      });
    }
    let compiledSchedule: CompiledSchedule | undefined;
    if (isScheduleTrigger) {
      if (trigger.filters !== undefined) {
        errors.push({
          path: [...triggerPath, "filters"],
          message: `trigger ${trigger.name} filters are not supported for schedule.tick triggers`,
        });
      }
      if (trigger.review_dedup !== undefined) {
        errors.push({
          path: [...triggerPath, "review_dedup"],
          message: `trigger ${trigger.name} review_dedup is not supported for schedule.tick triggers`,
        });
      }
      if (trigger.debounce !== undefined) {
        errors.push({
          path: [...triggerPath, "debounce"],
          message: `trigger ${trigger.name} debounce is not supported for schedule.tick triggers`,
        });
      }
      if (trigger.routing?.input !== undefined) {
        errors.push({
          path: [...triggerPath, "routing", "input"],
          message: `trigger ${trigger.name} routing.input requires an invocation source; schedule.tick triggers have no comment to read it from`,
        });
      }
      if (trigger.routing?.label_prefix !== undefined) {
        errors.push({
          path: [...triggerPath, "routing", "label_prefix"],
          message: `trigger ${trigger.name} routing.label_prefix needs GitHub labels; schedule.tick triggers have none`,
        });
      }
      for (const [name, input] of Object.entries(trigger.inputs ?? {})) {
        if (input.required === true) {
          errors.push({
            path: [...triggerPath, "inputs", name],
            message: `trigger ${trigger.name} input ${name} must not be required: schedule.tick supplies no inputs and uses defaults`,
          });
        }
      }
      if (trigger.schedule === undefined) {
        errors.push({
          path: [...triggerPath, "schedule"],
          message: `trigger ${trigger.name} on schedule.tick requires a schedule block`,
        });
      } else {
        const schedule = trigger.schedule;
        const recurrence = {
          start: schedule.start,
          timezone: schedule.timezone,
          rule: schedule.rule,
        };
        const recurrenceError = validateRecurrence(recurrence);
        if (recurrenceError !== null) {
          const field = /^start\b/u.test(recurrenceError)
            ? "start"
            : /^timezone\b/u.test(recurrenceError)
              ? "timezone"
              : "rule";
          errors.push({
            path: [...triggerPath, "schedule", field],
            message: `trigger ${trigger.name} schedule.${field}: ${recurrenceError}`,
          });
        } else {
          try {
            parseRecurrence(recurrence);
          } catch (error) {
            errors.push({
              path: [...triggerPath, "schedule", "rule"],
              message: `trigger ${trigger.name} schedule.rule: ${error instanceof Error ? error.message : "Invalid recurrence rule."}`,
            });
          }
          compiledSchedule = {
            start: schedule.start,
            timezone: schedule.timezone,
            rule: schedule.rule,
            maxConcurrency: schedule.max_concurrency ?? 1,
            onlyIfChanged: [...(schedule.only_if_changed ?? [])],
          };
          allCompiledSchedules[triggerIndex] = compiledSchedule;
        }
      }
    } else if (trigger.schedule !== undefined) {
      errors.push({
        path: [...triggerPath, "schedule"],
        message: `trigger ${trigger.name} schedule is only valid with on: ${SCHEDULE_TICK_EVENT}`,
      });
    }
    if (isWebhookTrigger) {
      for (const key of GITHUB_ONLY_FILTER_KEYS) {
        if (trigger.filters?.[key] !== undefined) {
          errors.push({
            path: [...triggerPath, "filters", key],
            message: `trigger ${trigger.name} filters.${key} applies to GitHub events only; webhook.received triggers are authorized by their endpoint secret (only filters.inputs is allowed)`,
          });
        }
      }
      if (trigger.routing?.label_prefix !== undefined) {
        errors.push({
          path: [...triggerPath, "routing", "label_prefix"],
          message: `trigger ${trigger.name} routing.label_prefix needs GitHub labels; webhook.received requests carry none`,
        });
      }
      trigger.steps.forEach((step, stepIndex) => {
        if (step.github !== undefined) {
          errors.push({
            path: [...triggerPath, "steps", stepIndex, "github"],
            message: `trigger ${trigger.name} step ${step.id} cannot request github permissions: webhook.received triggers have no GitHub installation`,
          });
        }
      });
    }

    if (
      !isScheduleTrigger &&
      trigger.filters?.workflows !== undefined &&
      trigger.on !== "github.pull_request_ci_failed"
    ) {
      errors.push({
        path: [...triggerPath, "filters", "workflows"],
        message: `trigger ${trigger.name} filters.workflows is only valid with on: github.pull_request_ci_failed`,
      });
    }

    if (isScheduleTrigger) {
      // Schedule-specific restrictions were reported above.
    } else if (trigger.review_dedup === true && trigger.on === "github.pull_request_ci_failed") {
      errors.push({
        path: [...triggerPath, "review_dedup"],
        message:
          `trigger ${trigger.name} review_dedup must not be set on github.pull_request_ci_failed; ` +
          `CI failure dedup is inherent and keys on PR + head SHA + workflow`,
      });
    } else if (trigger.review_dedup === true && !REVIEW_DEDUP_EVENTS.includes(trigger.on)) {
      errors.push({
        path: [...triggerPath, "review_dedup"],
        message:
          `trigger ${trigger.name} review_dedup: true requires on to be one of ` +
          `${REVIEW_DEDUP_EVENTS.join(", ")} because review dedup keys on the PR head SHA, ` +
          `which only those events carry in the payload; on "${trigger.on}" there is no head SHA to dedup on`,
      });
    }

    if (!isScheduleTrigger && trigger.debounce !== undefined) {
      const debouncePath: (string | number)[] = [...triggerPath, "debounce"];
      if (trigger.on !== "github.pull_request_synchronized") {
        errors.push({
          path: debouncePath,
          message: `trigger ${trigger.name} debounce requires on to be github.pull_request_synchronized`,
        });
      }
      const debounceMs = parseDurationOrError(
        trigger.debounce,
        `trigger ${trigger.name} debounce`,
        debouncePath,
        errors,
      );
      if (debounceMs !== undefined) {
        if (debounceMs < DEBOUNCE_MIN_MS) {
          errors.push({
            path: debouncePath,
            message: `trigger ${trigger.name} debounce must be at least 10s`,
          });
        } else if (debounceMs > DEBOUNCE_MAX_MS) {
          errors.push({
            path: debouncePath,
            message: `trigger ${trigger.name} debounce must not exceed 15m`,
          });
        }
      }
    }

    parseDurationOrError(
      trigger.max_runtime,
      `trigger ${trigger.name} max_runtime`,
      [...triggerPath, "max_runtime"],
      errors,
    );

    // Inputs (ported compileInputs).
    const declaredInputs = trigger.inputs ?? {};
    const declaredInputNames = Object.keys(declaredInputs);
    for (const [name, input] of Object.entries(declaredInputs)) {
      const inputPath: (string | number)[] = [...triggerPath, "inputs", name];
      if (!IDENTIFIER.test(name)) {
        errors.push({ path: inputPath, message: `invalid input name: ${name}` });
      }
      if (input.required === true && input.default !== undefined) {
        errors.push({
          path: inputPath,
          message: `trigger ${trigger.name} input ${name} cannot be both required and defaulted`,
        });
      }
      if (!matchesInputType(input.default, input.type)) {
        errors.push({
          path: inputPath,
          message: `trigger ${trigger.name} input ${name} default does not match type`,
        });
      }
      if (input.choices !== undefined) {
        if (input.choices.some((choice) => !matchesInputType(choice, input.type))) {
          errors.push({
            path: inputPath,
            message: `trigger ${trigger.name} input ${name} choices do not match type`,
          });
        }
        if (
          input.default !== undefined &&
          !input.choices.some((choice) => choice === input.default)
        ) {
          errors.push({
            path: inputPath,
            message: `trigger ${trigger.name} input ${name} default is not an allowed choice`,
          });
        }
      }
    }

    // Filter input references must name declared inputs (ported
    // validateInputFilters).
    for (const [name, value] of Object.entries(trigger.filters?.inputs ?? {})) {
      const filterInputPath: (string | number)[] = [...triggerPath, "filters", "inputs", name];
      const definition = declaredInputs[name];
      if (definition === undefined) {
        errors.push({
          path: filterInputPath,
          message: `trigger ${trigger.name} input filter references undeclared input ${name}`,
        });
      } else if (!matchesInputType(value, definition.type)) {
        errors.push({
          path: filterInputPath,
          message: `trigger ${trigger.name} input filter ${name} does not match type`,
        });
      } else if (
        definition.choices !== undefined &&
        !definition.choices.some((choice) => choice === value)
      ) {
        errors.push({
          path: filterInputPath,
          message: `trigger ${trigger.name} input filter ${name} is not an allowed choice`,
        });
      }
    }

    // Sender allowlist required for external events (ported
    // validateTriggerLaunchSecurity, GitHub-only simplification of upstream
    // compiler.ts ~1457-1486: every supported event reports an author
    // association and none is hub-originated, so from_users alone suffices
    // and author_associations alone suffices).
    const hasFromUsers = (trigger.filters?.from_users?.length ?? 0) > 0;
    const hasAssociations = (trigger.filters?.author_associations?.length ?? 0) > 0;
    if (!isWebhookTrigger && !isScheduleTrigger && !hasFromUsers && !hasAssociations) {
      errors.push({
        path: [...triggerPath, "filters"],
        message: `trigger ${trigger.name} requires a non-empty filters.from_users or filters.author_associations allowlist for externally sourced events`,
      });
    }

    // Routing block (design §3.3).
    if (trigger.routing !== undefined) {
      const routing = trigger.routing;
      const routingPath: (string | number)[] = [...triggerPath, "routing"];
      if (routing.input !== undefined && routing.input in declaredInputs) {
        errors.push({
          path: [...routingPath, "input"],
          message: `trigger ${trigger.name} routing.input "${routing.input}" must not also be declared in inputs`,
        });
      }
      if (routing.candidates.length === 0) {
        errors.push({
          path: [...routingPath, "candidates"],
          message: `trigger ${trigger.name} routing.candidates must name at least one environment`,
        });
      }
      routing.candidates.forEach((candidate, candidateIndex) => {
        if (!environmentNames.has(candidate)) {
          errors.push({
            path: [...routingPath, "candidates", candidateIndex],
            message: `trigger ${trigger.name} routing candidate "${candidate}" is not a configured environment`,
          });
        }
      });
      if (!routing.candidates.includes(routing.default)) {
        errors.push({
          path: [...routingPath, "default"],
          message: `trigger ${trigger.name} routing.default "${routing.default}" must be one of routing.candidates`,
        });
      }
    }

    // Issue #23: step reference/expression helpers for this trigger.
    const stepOrdinals = new Map<string, number>();
    trigger.steps.forEach((candidate, ordinal) => {
      if (!stepOrdinals.has(candidate.id)) stepOrdinals.set(candidate.id, ordinal);
    });
    const compiledStepSchemas: Array<OutputSchema | undefined> = [];
    const compiledConditions: Array<string | undefined> = [];
    allCompiledStepSchemas[triggerIndex] = compiledStepSchemas;
    allCompiledConditions[triggerIndex] = compiledConditions;

    const stepReferenceMessages = (
      reference: StepOutputReference | Extract<ExpressionPath, { namespace: "steps" }>,
      currentOrdinal: number,
    ): string[] => {
      const stepId = "stepId" in reference ? reference.stepId : "";
      const fieldPath = reference.path;
      const referencedOrdinal = stepOrdinals.get(stepId);
      if (referencedOrdinal === undefined) {
        return [`references unknown step ${stepId}`];
      }
      if (referencedOrdinal === currentOrdinal) {
        return [`cannot reference its own output (step ${stepId})`];
      }
      if (referencedOrdinal > currentOrdinal) {
        return [`cannot reference later step ${stepId}`];
      }
      const referencedStep = trigger.steps[referencedOrdinal];
      if (referencedStep?.output === undefined) {
        return [`references output from step ${stepId} without an output schema`];
      }
      const schema = compiledStepSchemas[referencedOrdinal];
      if (schema === undefined) return [];
      if (outputSchemaAtPath(schema, fieldPath) === undefined) {
        return [
          `references output field steps.${stepId}.outputs.${fieldPath.join(".")} which is not in step ${stepId} output.schema`,
        ];
      }
      return [];
    };

    const validateExpressionAt = (
      expression: Expression,
      currentOrdinal: number,
      issuePath: (string | number)[],
      errorsList: ConfigIssue[],
    ): void => {
      for (const path of expressionPaths(expression)) {
        if (path.namespace === "static") {
          if (
            (path.name === "routing.environment" || path.name === "routing.daemon") &&
            trigger.routing === undefined
          ) {
            errorsList.push({
              path: issuePath,
              message: `routing variable ${path.name} is not available here; it requires a trigger routing block`,
            });
          }
          if (isScheduleTrigger) {
            if ((GITHUB_ITEM_TEMPLATE_VARIABLES as readonly string[]).includes(path.name)) {
              errorsList.push({
                path: issuePath,
                message: `template variable ${path.name} is only available for GitHub item triggers`,
              });
            }
          } else if (isScheduleTemplateVariable(path.name)) {
            errorsList.push({
              path: issuePath,
              message: `template variable ${path.name} is only available for schedule.tick triggers`,
            });
          }
          continue;
        }
        if (path.namespace === "inputs") {
          if (!Object.hasOwn(declaredInputs, path.name)) {
            errorsList.push({
              path: issuePath,
              message: `references undeclared input ${path.name}`,
            });
          }
          continue;
        }
        for (const message of stepReferenceMessages(path, currentOrdinal)) {
          errorsList.push({ path: issuePath, message });
        }
      }
      validateComparisons(expression, currentOrdinal, issuePath, errorsList);
    };

    const literalTypeName = (value: unknown): string => {
      if (value === null) return "null";
      if (Array.isArray(value)) return "array";
      return typeof value;
    };

    const literalMatchesType = (type: OutputSchemaType, value: unknown): boolean => {
      switch (type) {
        case "string":
          return typeof value === "string";
        case "number":
          return typeof value === "number" && Number.isFinite(value);
        case "integer":
          return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
        case "boolean":
          return typeof value === "boolean";
        case "null":
          return value === null;
        case "object":
          return typeof value === "object" && value !== null && !Array.isArray(value);
        case "array":
          return Array.isArray(value);
      }
    };

    const literalMatchesChoice = (choice: OutputSchemaScalar, value: unknown): boolean =>
      typeof choice === typeof value && choice === value;

    const validateComparisons = (
      expression: Expression,
      currentOrdinal: number,
      issuePath: (string | number)[],
      errorsList: ConfigIssue[],
    ): void => {
      if (expression.kind === "not") {
        validateComparisons(expression.value, currentOrdinal, issuePath, errorsList);
        return;
      }
      if (expression.kind !== "binary") return;
      validateComparisons(expression.left, currentOrdinal, issuePath, errorsList);
      validateComparisons(expression.right, currentOrdinal, issuePath, errorsList);
      if (expression.operator !== "==" && expression.operator !== "!=") return;
      const pairs: Array<[Expression, Expression]> = [
        [expression.left, expression.right],
        [expression.right, expression.left],
      ];
      for (const [candidate, other] of pairs) {
        if (candidate.kind !== "path" || candidate.value.namespace !== "steps") continue;
        if (other.kind !== "literal") continue;
        const referencedOrdinal = stepOrdinals.get(candidate.value.stepId);
        if (referencedOrdinal === undefined || referencedOrdinal >= currentOrdinal) continue;
        const schema = compiledStepSchemas[referencedOrdinal];
        if (schema === undefined) continue;
        const node = outputSchemaAtPath(schema, candidate.value.path);
        if (node === undefined) continue;
        const fieldLabel = `steps.${candidate.value.stepId}.outputs.${candidate.value.path.join(".")}`;
        const literal = other.value;
        const choices = finiteOutputChoicesAtPath(schema, candidate.value.path);
        if (choices !== undefined) {
          if (!choices.some((choice) => literalMatchesChoice(choice, literal))) {
            errorsList.push({
              path: issuePath,
              message: `${fieldLabel} can be compared with one of its enum/const values: ${choices
                .map((choice) => JSON.stringify(choice))
                .join(", ")}; got ${JSON.stringify(literal)}`,
            });
          }
          continue;
        }
        if (node.type !== undefined && !literalMatchesType(node.type, literal)) {
          errorsList.push({
            path: issuePath,
            message: `cannot compare field ${fieldLabel} of type ${node.type} with a ${literalTypeName(literal)} literal`,
          });
        }
      }
    };

    // Steps.
    const stepIds = new Set<string>();
    let admitsBot = false;
    const retriggerPermissions = new Set<string>();
    trigger.steps.forEach((step, stepIndex) => {
      const stepPath: (string | number)[] = [...triggerPath, "steps", stepIndex];

      if (!IDENTIFIER.test(step.id)) {
        errors.push({
          path: [...stepPath, "id"],
          message: `invalid step id: ${step.id}`,
        });
      }
      if (isScheduleTrigger && step.rerun_failed_ci !== undefined) {
        errors.push({
          path: [...stepPath, "rerun_failed_ci"],
          message: `trigger ${trigger.name} step ${step.id} rerun_failed_ci is not supported for schedule.tick triggers`,
        });
      } else if (step.rerun_failed_ci === true && trigger.on !== "github.pull_request_ci_failed") {
        errors.push({
          path: [...stepPath, "rerun_failed_ci"],
          message: `trigger ${trigger.name} step ${step.id} rerun_failed_ci: true is only valid with on: github.pull_request_ci_failed`,
        });
      }
      if (stepIds.has(step.id)) {
        errors.push({
          path: [...stepPath, "id"],
          message: `duplicate step id: ${step.id}`,
        });
      }
      stepIds.add(step.id);

      // Issue #23: structured output schema (normalized into compiled form).
      if (step.output !== undefined) {
        const outputIssues = collectOutputSchemaErrors(step.output.schema, "output.schema");
        if (outputIssues.length > 0) {
          for (const message of outputIssues) {
            errors.push({ path: [...stepPath, "output", "schema"], message });
          }
        } else {
          compiledStepSchemas[stepIndex] = compileOutputSchema(
            step.output.schema,
            `step ${step.id} output.schema`,
          );
        }
      }

      // Issue #23: condition expression (syntax, references, comparisons).
      if (step.if !== undefined) {
        const conditionSource = step.if.trim();
        try {
          const expression = parseExpression(step.if);
          validateExpressionAt(expression, stepIndex, [...stepPath, "if"], errors);
          compiledConditions[stepIndex] = conditionSource;
        } catch (error) {
          if (!(error instanceof ExpressionSyntaxError)) throw error;
          errors.push({ path: [...stepPath, "if"], message: error.message });
        }
      }

      const maxRuntimeMs = parseDurationOrError(
        step.max_runtime,
        `trigger ${trigger.name} step ${step.id} max_runtime`,
        [...stepPath, "max_runtime"],
        errors,
      );
      const idleTimeoutMs = parseDurationOrError(
        step.idle_timeout,
        `trigger ${trigger.name} step ${step.id} idle_timeout`,
        [...stepPath, "idle_timeout"],
        errors,
      );
      if (step.startup_timeout !== undefined) {
        parseDurationOrError(
          step.startup_timeout,
          `trigger ${trigger.name} step ${step.id} startup_timeout`,
          [...stepPath, "startup_timeout"],
          errors,
        );
      }
      if (
        maxRuntimeMs !== undefined &&
        idleTimeoutMs !== undefined &&
        idleTimeoutMs > maxRuntimeMs
      ) {
        errors.push({
          path: [...stepPath, "idle_timeout"],
          message: `step ${step.id} idle_timeout must not exceed max_runtime`,
        });
      }

      // Step environment: literal daemon environment, exactly
      // `${{ routing.environment }}` (routing triggers only), or
      // `${{ inputs.X }}` where X declares finite environment choices
      // (ported upstream validation).
      const environmentPath: (string | number)[] = [...stepPath, "environment"];
      const environmentRef = step.environment;
      if (ROUTING_ENVIRONMENT_REF.test(environmentRef)) {
        if (trigger.routing === undefined) {
          errors.push({
            path: environmentPath,
            message: `step ${step.id} environment uses routing.environment but trigger ${trigger.name} has no routing block`,
          });
        }
      } else {
        const inputRef = INPUT_ENVIRONMENT_REF.exec(environmentRef);
        if (inputRef !== null) {
          const inputName = inputRef[1]!;
          const input = declaredInputs[inputName];
          if (input === undefined) {
            errors.push({
              path: environmentPath,
              message: `step ${step.id} environment references undeclared input ${inputName}`,
            });
          } else if (input.choices === undefined) {
            errors.push({
              path: environmentPath,
              message: `step ${step.id} environment uses input ${inputName} without finite choices; declare choices naming the allowed environments`,
            });
          } else {
            for (const choice of input.choices) {
              if (typeof choice !== "string" || !environmentNames.has(choice)) {
                errors.push({
                  path: environmentPath,
                  message: `step ${step.id} environment choice ${String(choice)} is not a configured environment`,
                });
              }
            }
          }
        } else if (environmentRef.includes("${{")) {
          errors.push({
            path: environmentPath,
            message: `step ${step.id} environment "${environmentRef}" is invalid: use a literal environment name, \${{ routing.environment }}, or \${{ inputs.<name> }} with finite environment choices`,
          });
        } else if (!environmentNames.has(environmentRef)) {
          errors.push({
            path: environmentPath,
            message: `step ${step.id} references unknown environment ${environmentRef}`,
          });
        }
      }

      // Resolve every environment the step can select (literal name, every
      // routing candidate, or every finite input choice) so PR-only schema
      // and schedule template restrictions can be checked per trigger.
      const referencedEnvironments: string[] = [];
      if (ROUTING_ENVIRONMENT_REF.test(environmentRef)) {
        if (trigger.routing !== undefined) {
          referencedEnvironments.push(...trigger.routing.candidates);
        }
      } else {
        const inputRef = INPUT_ENVIRONMENT_REF.exec(environmentRef);
        if (inputRef !== null) {
          const choices = declaredInputs[inputRef[1]!]?.choices;
          if (choices !== undefined) {
            for (const choice of choices) {
              if (typeof choice === "string") referencedEnvironments.push(choice);
            }
          }
        } else if (!environmentRef.includes("${{")) {
          referencedEnvironments.push(environmentRef);
        }
      }
      // A templated checkout-pr prNumber (${{ event.number }}) only resolves
      // on pull-request events, so an environment using it may only be
      // referenced by steps of pull-request triggers.
      if (!PULL_REQUEST_EVENT_SET.has(trigger.on) && !isScheduleTrigger) {
        const templatedUsed = referencedEnvironments.filter((name) =>
          templatedPrEnvironmentNames.has(name),
        );
        if (templatedUsed.length > 0) {
          errors.push({
            path: environmentPath,
            message:
              `step ${step.id} environment ${templatedUsed.join(", ")} has worktree checkout-pr ` +
              `with prNumber \${{ event.number }}, which is only allowed on pull-request triggers ` +
              `(${PULL_REQUEST_EVENTS.join(", ")}); trigger ${trigger.name} on "${trigger.on}" is not a pull-request event`,
          });
        }
      }
      if (isScheduleTrigger) {
        for (const name of referencedEnvironments) {
          const environment = authored.environments.find((entry) => entry.name === name);
          const worktree = environment?.worktree;
          if (worktree === undefined) continue;
          if (worktree.mode === "checkout-pr") {
            errors.push({
              path: environmentPath,
              message: `step ${step.id} environment ${name} uses PR-only worktree checkout-pr, which is not supported for schedule.tick triggers`,
            });
          }
          const worktreeTemplates: string[] = [];
          if (worktree.mode === "branch-off") {
            worktreeTemplates.push(worktree.newBranch);
            if (worktree.base !== undefined) worktreeTemplates.push(worktree.base);
          } else if (worktree.mode === "checkout-branch") {
            worktreeTemplates.push(worktree.branch);
          }
          for (const template of worktreeTemplates) {
            for (const variable of extractVariables(template)) {
              if (
                (GITHUB_ITEM_TEMPLATE_VARIABLES as readonly string[]).includes(variable) ||
                (![
                  "schedule.triggerName",
                  "schedule.scheduledAt",
                  "schedule.timezone",
                  "schedule.trigger_name",
                  "schedule.scheduled_at",
                  "routing.environment",
                  "routing.daemon",
                ].includes(variable) &&
                  !variable.startsWith("inputs."))
              ) {
                errors.push({
                  path: environmentPath,
                  message: `template variable ${variable} is only available for GitHub item triggers or not supported on schedule.tick worktrees`,
                });
              }
            }
          }
        }
      }

      // Templates in title / prompt / env / continuation key.
      const routingAllowed = trigger.routing !== undefined;
      const templateOptions = {
        allowSchedule: isScheduleTrigger,
        rejectGitHubItemVars: isScheduleTrigger,
      } as const;
      if (step.continuation?.mode === "key") {
        validateFieldTemplate(
          step.continuation.key,
          [...stepPath, "continuation", "key"],
          declaredInputNames,
          routingAllowed,
          errors,
          templateOptions,
        );
      }
      if (step.title !== undefined) {
        validateFieldTemplate(
          step.title,
          [...stepPath, "title"],
          declaredInputNames,
          routingAllowed,
          errors,
          templateOptions,
        );
      }
      step.prompt.forEach((block, blockIndex) => {
        const blockPath: (string | number)[] = [...stepPath, "prompt", blockIndex];
        if ("text" in block) {
          validateFieldTemplate(block.text, blockPath, declaredInputNames, routingAllowed, errors, {
            ...templateOptions,
            allowStepOutputs: true,
            checkStepOutput: (reference) => stepReferenceMessages(reference, stepIndex),
          });
          if (step.if === undefined) {
            const warned = new Set<string>();
            for (const variable of extractVariables(block.text)) {
              const reference = parseStepOutputPath(variable);
              if (reference === null || warned.has(reference.stepId)) continue;
              const referencedOrdinal = stepOrdinals.get(reference.stepId);
              if (
                referencedOrdinal === undefined ||
                referencedOrdinal >= stepIndex ||
                trigger.steps[referencedOrdinal]?.if === undefined
              ) {
                continue;
              }
              warned.add(reference.stepId);
              warnings.push({
                path: blockPath,
                message: `step ${step.id} prompt uses output from conditional step ${reference.stepId}, which may be skipped and fail the run`,
              });
            }
          }
          return;
        }
        // `{ include }`: validate the hub-relative path, then (when the
        // caller supplied the partial library) require the partial to
        // exist and validate its templates with this step's text-block
        // rules. All include errors report at the include path. Stored
        // partials are static-only (see partials-store), so this is a
        // second line of defence for this trigger's context.
        const includePath: (string | number)[] = [...blockPath, "include"];
        let normalized: string;
        try {
          normalized = validatePromptPartialPath(block.include);
        } catch (error) {
          errors.push({
            path: includePath,
            message: error instanceof Error ? error.message : "invalid prompt partial path",
          });
          return;
        }
        if (options?.partials !== undefined) {
          const content = options.partials.get(normalized);
          if (content === undefined) {
            errors.push({
              path: includePath,
              message: `prompt partial not found: ${normalized}`,
            });
          } else {
            validateFieldTemplate(
              content,
              includePath,
              declaredInputNames,
              routingAllowed,
              errors,
              templateOptions,
            );
          }
        }
      });
      for (const [key, value] of Object.entries(step.env ?? {})) {
        validateFieldTemplate(
          value,
          [...stepPath, "env", key],
          declaredInputNames,
          routingAllowed,
          errors,
          templateOptions,
        );
      }

      // Fix 5: unattended runs block on provider permission prompts when
      // no explicit mode is set — warn (never error) so operators set one
      // (e.g. mode: bypassPermissions, or acceptEdits for Claude).
      if (step.agent.mode === undefined || step.agent.mode.trim() === "") {
        warnings.push({
          path: [...stepPath, "agent", "mode"],
          message:
            `trigger ${trigger.name} step ${step.id} agent has no mode; ` +
            `unattended runs may block on permission prompts — set an explicit mode such as bypassPermissions or acceptEdits`,
        });
      }

      // Dynamic inline agent fields are not supported (upstream rejects
      // templates in agent scalar fields; named-agent selection is out of
      // scope for ForgeRelay's schema).
      for (const [field, value] of [
        ["provider", step.agent.provider],
        ["model", step.agent.model],
        ["mode", step.agent.mode],
        ["thinkingOptionId", step.agent.thinkingOptionId],
      ] as const) {
        if (value?.includes("${{")) {
          errors.push({
            path: [...stepPath, "agent", field],
            message: `trigger ${trigger.name} step ${step.id} agent.${field}: dynamic agent templates are not supported`,
          });
        }
      }

      // GitHub permission vocabulary + reserved env keys (upstream
      // validateGitHubPermissions / validateStepEnvironmentContract).
      const permissions = step.github?.permissions;
      if (permissions !== undefined && Object.keys(permissions).length === 0) {
        // Explicit `permissions: {}` must not compile: GitHub may treat an
        // empty permissions object on a token request as "all permissions
        // of the installation". Omit the field to get the default instead.
        errors.push({
          path: [...stepPath, "github", "permissions"],
          message: `trigger ${trigger.name} step ${step.id} github.permissions must not be empty; omit permissions to use the default (${Object.entries(
            DEFAULT_GITHUB_PERMISSIONS,
          )
            .map(([name, level]) => `${name}: ${level}`)
            .join(", ")})`,
        });
      }
      if (permissions !== undefined) {
        for (const [name, level] of Object.entries(permissions)) {
          try {
            validateGitHubPermissions(
              { [name]: level },
              `trigger ${trigger.name} step ${step.id} github.permissions`,
            );
          } catch (error) {
            errors.push({
              path: [...stepPath, "github", "permissions", name],
              message: error instanceof Error ? error.message : "invalid GitHub permission",
            });
          }
        }
        for (const name of selfRetriggerPermissions(trigger.on, permissions)) {
          retriggerPermissions.add(name);
        }
        if (permissions["actions"] === "write") {
          warnings.push({
            path: [...stepPath, "github", "permissions", "actions"],
            message:
              `trigger ${trigger.name} step ${step.id} requests github.permissions.actions: write; ` +
              `the agent itself would be able to cancel or delete workflow runs, disable and dispatch workflows — ` +
              `use rerun_failed_ci: true on the step instead when the goal is re-running failed PR CI`,
          });
        }
      }
      if (step.github !== undefined) {
        for (const key of Object.keys(step.env ?? {})) {
          if (isGitHubAuthorityEnvironmentKey(key)) {
            errors.push({
              path: [...stepPath, "env", key],
              message: `trigger ${trigger.name} step ${step.id} env.${key}: reserved by the step-level github authority; remove it from env`,
            });
          }
        }
      }
    });

    // Bot-loop warning (design §4.3): admitting a "[bot]" login while a step
    // can emit this trigger's own event may let the agent retrigger itself.
    admitsBot = (trigger.filters?.from_users ?? []).some((login) => login.endsWith("[bot]"));
    if (admitsBot && retriggerPermissions.size > 0) {
      warnings.push({
        path: [...triggerPath, "filters", "from_users"],
        message: `trigger ${trigger.name} admits a bot login and a step requests ${[...retriggerPermissions].join(", ")} write permission; this may create a bot loop`,
      });
    }
  });

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  if (options?.now !== undefined) {
    warnings.push(...scheduleExhaustionWarningsFor(authored, options.now));
  }

  // Build the plain JSON-serializable compiled config. Durations were
  // validated above, so re-parsing here cannot throw.
  const config: CompiledConfig = {
    repo: authored.repo,
    environments: authored.environments.map((environment) => ({
      name: environment.name,
      kind: "daemon" as const,
      daemon: environment.daemon,
      cwd: environment.cwd,
      ...(environment.profile !== undefined ? { profile: environment.profile } : {}),
      ...(environment.worktree !== undefined ? { worktree: cloneJson(environment.worktree) } : {}),
    })),
    triggers: authored.triggers.map((trigger, triggerIndex) => ({
      name: trigger.name,
      on: trigger.on,
      maxRuntimeMs: parseDurationMs(trigger.max_runtime, `trigger ${trigger.name} max_runtime`),
      ...(trigger.filters !== undefined ? { filters: cloneJson(trigger.filters) } : {}),
      inputs: Object.fromEntries(
        Object.entries(trigger.inputs ?? {}).map(([name, input]) => [
          name,
          {
            type: input.type,
            required: input.required ?? false,
            ...(input.default !== undefined ? { default: input.default } : {}),
            ...(input.choices !== undefined ? { choices: [...input.choices] } : {}),
          },
        ]),
      ) as Record<string, CompiledInput>,
      ...(trigger.routing !== undefined
        ? {
            routing: {
              ...(trigger.routing.input !== undefined ? { input: trigger.routing.input } : {}),
              ...(trigger.routing.label_prefix !== undefined
                ? { labelPrefix: trigger.routing.label_prefix }
                : {}),
              candidates: [...trigger.routing.candidates],
              default: trigger.routing.default,
              auto: {
                enabled: trigger.routing.auto?.enabled ?? false,
                minConfidence: trigger.routing.auto?.min_confidence ?? DEFAULT_MIN_CONFIDENCE,
              },
            },
          }
        : {}),
      reviewDedup: trigger.review_dedup ?? false,
      ...(trigger.success_comment === false ? { successComment: false } : {}),
      debounceMs:
        trigger.debounce !== undefined
          ? parseDurationMs(trigger.debounce, `trigger ${trigger.name} debounce`)
          : null,
      ...(allCompiledSchedules[triggerIndex] !== undefined
        ? { schedule: allCompiledSchedules[triggerIndex] }
        : {}),
      steps: trigger.steps.map((step, stepIndex) => ({
        id: step.id,
        environment: step.environment,
        maxRuntimeMs: parseDurationMs(
          step.max_runtime,
          `trigger ${trigger.name} step ${step.id} max_runtime`,
        ),
        idleTimeoutMs: parseDurationMs(
          step.idle_timeout,
          `trigger ${trigger.name} step ${step.id} idle_timeout`,
        ),
        ...(step.startup_timeout !== undefined
          ? {
              startupTimeoutMs: parseDurationMs(
                step.startup_timeout,
                `trigger ${trigger.name} step ${step.id} startup_timeout`,
              ),
            }
          : {}),
        agent: cloneJson(step.agent),
        ...(step.continuation !== undefined
          ? { continuation: cloneJson(step.continuation) as ContinuationPolicy }
          : {}),
        ...(step.title !== undefined ? { title: step.title } : {}),
        prompt: step.prompt.map(
          (block): CompiledPromptBlock =>
            "text" in block
              ? { kind: "text", value: block.text }
              : { kind: "include", path: validatePromptPartialPath(block.include) },
        ),
        ...(step.env !== undefined ? { env: { ...step.env } } : {}),
        background: step.background ?? false,
        autoArchive: step.auto_archive ?? false,
        rerunFailedCi: step.rerun_failed_ci === true,
        ...(allCompiledConditions[triggerIndex]?.[stepIndex] !== undefined
          ? { condition: allCompiledConditions[triggerIndex]![stepIndex]! }
          : {}),
        ...(allCompiledStepSchemas[triggerIndex]?.[stepIndex] !== undefined
          ? { output: { schema: allCompiledStepSchemas[triggerIndex]![stepIndex]! } }
          : {}),
        ...(step.github !== undefined
          ? {
              github: {
                permissions: {
                  ...(step.github.permissions ?? DEFAULT_GITHUB_PERMISSIONS),
                } as Record<string, GitHubPermissionLevel>,
              },
            }
          : {}),
      })),
    })),
  };

  return { ok: true, config, warnings };
}
