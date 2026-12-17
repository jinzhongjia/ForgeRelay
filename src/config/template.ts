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
] as const;

export type StaticTemplateVariable = (typeof STATIC_TEMPLATE_VARIABLES)[number];

const STATIC_SET: ReadonlySet<string> = new Set(STATIC_TEMPLATE_VARIABLES);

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

function isAllowedVariable(name: string, allowedInputs: readonly string[]): boolean {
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
    } else if (!isAllowedVariable(name, allowedInputs)) {
      errors.push({ path: [], message: `unknown template variable: ${name}` });
    }
    cursor = end + EXPRESSION_END.length;
  }
  return errors;
}

function lookupVariable(name: string, vars: TemplateVars): unknown {
  if (Object.hasOwn(vars, name)) return vars[name];
  let current: unknown = vars;
  for (const segment of name.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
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
    out +=
      part.kind === "text" ? part.value : stringifyTemplateValue(lookupVariable(part.value, vars));
  }
  return out;
}
