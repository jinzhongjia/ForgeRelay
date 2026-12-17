// Prompt/title template variables (implementation plan §4).
//
// Syntax: `${{ name }}` with whitespace tolerance around the name. The only
// supported variables are the static names below plus `inputs.<declared>`
// for inputs declared on the trigger. This is a deliberate restriction of
// upstream's expression language (`.reference/hub/src/workflows/expression.ts`):
// no operators, no step outputs, no `values.*` — those upstream features are
// rejected at compile time (see compile.ts).

export interface ConfigIssue {
  path: (string | number)[];
  message: string;
}

export interface StepOutputReference {
  stepId: string;
  path: readonly string[];
}

const STEP_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Parse a simple `steps.<id>.outputs.<field>[.<nested>...]` template variable.
 * Returns null for anything else (including expressions with operators).
 */
export function parseStepOutputPath(name: string): StepOutputReference | null {
  const parts = name.split(".");
  if (parts.length < 4) return null;
  if (parts[0] !== "steps" || parts[2] !== "outputs") return null;
  for (const part of parts) {
    if (!STEP_SEGMENT.test(part)) return null;
    if (RESERVED_SEGMENTS.has(part)) return null;
  }
  return { stepId: parts[1]!, path: parts.slice(3) };
}

export interface TemplateValidationOptions {
  /** Inline step prompts only: allow `steps.<id>.outputs.<field>` references. */
  allowStepOutputs?: boolean;
  /** Validate one step output reference; returns issue messages (empty = ok). */
  checkStepOutput?: (reference: StepOutputReference) => string[];
  /** Allow `schedule.*` variables (only schedule.tick triggers). */
  allowSchedule?: boolean;
}

/** Variables that are always allowed, regardless of the trigger's inputs. */
export const STATIC_TEMPLATE_VARIABLES = [
  "paseo.prompt",
  "paseo.context",
  "event.repo",
  "event.number",
  "event.title",
  "event.url",
  "event.actor",
  "event.head_sha",
  "event.workflow_name",
  "event.workflow_run_id",
  "event.workflow_run_url",
  "event.workflow_run_attempt",
  "routing.environment",
  "routing.daemon",
  "schedule.triggerName",
  "schedule.scheduledAt",
  "schedule.timezone",
  "schedule.trigger_name",
  "schedule.scheduled_at",
] as const;

export type StaticTemplateVariable = (typeof STATIC_TEMPLATE_VARIABLES)[number];

const STATIC_SET: ReadonlySet<string> = new Set(STATIC_TEMPLATE_VARIABLES);

/** Variables that only exist for GitHub item triggers. */
export const GITHUB_ITEM_TEMPLATE_VARIABLES = [
  "event.number",
  "event.title",
  "event.url",
  "event.actor",
  "event.head_sha",
  "event.workflow_name",
  "event.workflow_run_id",
  "event.workflow_run_url",
  "event.workflow_run_attempt",
  "paseo.prompt",
] as const;

export function isScheduleTemplateVariable(name: string): boolean {
  return name.startsWith("schedule.");
}

const EXPRESSION_START = "${{";
const EXPRESSION_END = "}}";

/**
 * The bound `unknown` may be a flat record keyed by full variable name
 * (`{ "event.number": 7 }`) and/or nested objects (`{ event: { number: 7 } }`);
 * flat keys win. Rendering an unknown name or a missing/null/object value
 * yields "" — compile-time validation (see compileConfig) is what prevents
 * unknown names from reaching rendering in practice.
 */
export type TemplateVars = Readonly<Record<string, unknown>>;

interface TemplatePart {
  kind: "text" | "variable";
  value: string;
}

/** Split a template into literal text and `${{ ... }}` variable parts. */
function scanTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let cursor = 0;
  while (cursor < template.length) {
    const start = template.indexOf(EXPRESSION_START, cursor);
    if (start < 0) {
      parts.push({ kind: "text", value: template.slice(cursor) });
      break;
    }
    if (start > cursor) {
      parts.push({ kind: "text", value: template.slice(cursor, start) });
    }
    const end = template.indexOf(EXPRESSION_END, start + EXPRESSION_START.length);
    if (end < 0) {
      // Unterminated expression: keep the remainder as literal text so
      // rendering stays total; validateTemplate reports the error.
      parts.push({ kind: "text", value: template.slice(start) });
      break;
    }
    parts.push({
      kind: "variable",
      value: template.slice(start + EXPRESSION_START.length, end).trim(),
    });
    cursor = end + EXPRESSION_END.length;
  }
  return parts;
}

/**
 * Variable names used by a template, in order of first appearance,
 * deduplicated. An unterminated trailing expression contributes nothing.
 */
export function extractVariables(template: string): string[] {
  const seen = new Set<string>();
  const variables: string[] = [];
  for (const part of scanTemplate(template)) {
    if (part.kind !== "variable" || part.value === "") continue;
    if (!seen.has(part.value)) {
      seen.add(part.value);
      variables.push(part.value);
    }
  }
  return variables;
}

function isAllowedVariable(
  name: string,
  allowedInputs: readonly string[],
  allowSchedule: boolean,
): boolean {
  if (isScheduleTemplateVariable(name)) return allowSchedule && STATIC_SET.has(name);
  if (STATIC_SET.has(name)) return true;
  if (name.startsWith("inputs.")) {
    const inputName = name.slice("inputs.".length);
    return inputName !== "" && !inputName.includes(".") && allowedInputs.includes(inputName);
  }
  return false;
}

/**
 * Validate every `${{ ... }}` in a template against the static variable list
 * and `allowedInputs` (the trigger's declared input names). Returned issues
 * always carry an empty `path`; the caller (compile.ts) prefixes the field
 * path it was validating.
 */
export function validateTemplate(
  template: string,
  allowedInputs: readonly string[],
  options: TemplateValidationOptions = {},
): ConfigIssue[] {
  const errors: ConfigIssue[] = [];
  let cursor = 0;
  while (cursor < template.length) {
    const start = template.indexOf(EXPRESSION_START, cursor);
    if (start < 0) break;
    const end = template.indexOf(EXPRESSION_END, start + EXPRESSION_START.length);
    if (end < 0) {
      errors.push({ path: [], message: "unterminated template expression" });
      break;
    }
    const name = template.slice(start + EXPRESSION_START.length, end).trim();
    if (name === "") {
      errors.push({ path: [], message: "empty template expression" });
    } else if (options.allowStepOutputs === true) {
      const reference = parseStepOutputPath(name);
      if (reference !== null) {
        for (const message of options.checkStepOutput?.(reference) ?? []) {
          errors.push({ path: [], message });
        }
      } else if (!isAllowedVariable(name, allowedInputs, options.allowSchedule ?? true)) {
        errors.push({
          path: [],
          message: isScheduleTemplateVariable(name)
            ? `template variable ${name} is only available for schedule.tick triggers`
            : `unknown template variable: ${name}`,
        });
      }
    } else if (!isAllowedVariable(name, allowedInputs, options.allowSchedule ?? true)) {
      errors.push({
        path: [],
        message: isScheduleTemplateVariable(name)
          ? `template variable ${name} is only available for schedule.tick triggers`
          : `unknown template variable: ${name}`,
      });
    }
    cursor = end + EXPRESSION_END.length;
  }
  return errors;
}

function lookupVariable(name: string, vars: TemplateVars): unknown {
  if (Object.hasOwn(vars, name)) return vars[name];
  let current: unknown = vars;
  for (const segment of name.split(".")) {
    if (RESERVED_SEGMENTS.has(segment)) return undefined;
    if (typeof current !== "object" || current === null) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function stringifyStepOutputValue(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function readStepOutputVariable(
  reference: StepOutputReference,
  vars: TemplateVars,
): { found: boolean; value: unknown } {
  const steps = Object.hasOwn(vars, "steps") ? vars["steps"] : undefined;
  if (typeof steps !== "object" || steps === null || Array.isArray(steps)) {
    return { found: false, value: undefined };
  }
  if (!Object.hasOwn(steps, reference.stepId)) {
    throw new Error(`output from step ${reference.stepId} is unavailable`);
  }
  const step = (steps as Record<string, unknown>)[reference.stepId];
  let output: unknown;
  if (typeof step === "object" && step !== null && !Array.isArray(step)) {
    const record = step as Record<string, unknown>;
    if (Object.hasOwn(record, "status")) {
      if (record["status"] !== "succeeded") {
        throw new Error(`output from step ${reference.stepId} is unavailable`);
      }
      output = Object.hasOwn(record, "output") ? record["output"] : undefined;
    } else if (Object.hasOwn(record, "outputs")) {
      output = record["outputs"];
    } else if (Object.hasOwn(record, "output")) {
      output = record["output"];
    }
  }
  if (output === null || output === undefined) {
    throw new Error(`output from step ${reference.stepId} is unavailable`);
  }
  let current: unknown = output;
  for (const segment of reference.path) {
    if (RESERVED_SEGMENTS.has(segment)) return { found: true, value: undefined };
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, segment)) {
      return { found: true, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function stringifyTemplateValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

/**
 * Render a template. Unknown variable names, missing values, and
 * null/object values render as "". An unterminated `${{` is left as literal
 * text (validateTemplate flags it at compile time).
 */
export function renderTemplate(template: string, vars: TemplateVars): string {
  let out = "";
  for (const part of scanTemplate(template)) {
    if (part.kind === "text") {
      out += part.value;
      continue;
    }
    const stepReference = parseStepOutputPath(part.value);
    if (stepReference !== null) {
      const result = readStepOutputVariable(stepReference, vars);
      out += result.found
        ? stringifyStepOutputValue(result.value)
        : stringifyTemplateValue(lookupVariable(part.value, vars));
      continue;
    }
    out += stringifyTemplateValue(lookupVariable(part.value, vars));
  }
  return out;
}
