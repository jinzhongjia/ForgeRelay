import { STATIC_TEMPLATE_VARIABLES } from "./template";

// ForgeRelay workflow expression language (issue #23).
//
// Ported from upstream `.reference/hub/src/workflows/expression.ts` with the
// restricted surface documented in task #23:
//   - operators `== != && || ?? !` and parentheses only
//   - scalar literals only (no array/object literals, no functions)
//   - paths: the existing static template variables, `inputs.<name>` and
//     `steps.<id>.outputs.<field>[.<nested>...]`
//   - no `values.*`
//
// Caps: source 2000 chars, nesting 32, 200 tokens; exceeding any cap is a
// compile (syntax) error. The tokeniser scans character by character so it
// is linear time and has no regex backtracking risk.

export const EXPRESSION_MAX_SOURCE_CHARS = 2000;
export const EXPRESSION_MAX_NESTING = 32;
export const EXPRESSION_MAX_TOKENS = 200;

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { readonly [key: string]: JsonValue };

export type ExpressionPath =
  | { namespace: "static"; name: string }
  | { namespace: "inputs"; name: string }
  | { namespace: "steps"; stepId: string; path: readonly string[] };

export type Expression =
  | { kind: "literal"; value: JsonValue }
  | { kind: "path"; value: ExpressionPath }
  | { kind: "not"; value: Expression }
  | {
      kind: "binary";
      operator: "==" | "!=" | "&&" | "||" | "??";
      left: Expression;
      right: Expression;
    };

export interface ExpressionStepValue {
  status: string;
  output: unknown;
}

export interface ExpressionContext {
  /** Flat template variables as built by `buildTemplateVars`. */
  vars?: Readonly<Record<string, unknown>>;
  /** Status + stored output of each step run of this trigger run. */
  steps?: Readonly<Record<string, ExpressionStepValue>>;
  /** Upstream-compatible direct fields (used by unit tests / callers). */
  prompt?: string;
  context?: unknown;
  inputs?: Readonly<Record<string, unknown>>;
}

export class ExpressionSyntaxError extends Error {
  constructor(message: string) {
    super(`invalid workflow expression: ${message}`);
    this.name = "ExpressionSyntaxError";
  }
}

export class ExpressionEvaluationError extends Error {
  constructor(message: string) {
    super(`workflow expression could not be evaluated: ${message}`);
    this.name = "ExpressionEvaluationError";
  }
}

type Token =
  | { kind: "literal"; value: JsonValue }
  | { kind: "identifier"; value: string }
  | { kind: "operator"; value: "!" | "==" | "!=" | "&&" | "||" | "??" }
  | { kind: "dot" }
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "end" };

type BinaryOperator = "==" | "!=" | "&&" | "||" | "??";

const STATIC_SET: ReadonlySet<string> = new Set(STATIC_TEMPLATE_VARIABLES);
const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isReservedPathSegment(segment: string): boolean {
  return RESERVED_SEGMENTS.has(segment);
}

function isIdentifierStart(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 // _
  );
}

function isIdentifierPart(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    isIdentifierStart(char) || (code >= 48 && code <= 57) || code === 45 // -
  );
}

function isDigit(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  const push = (token: Token): void => {
    if (tokens.length >= EXPRESSION_MAX_TOKENS) {
      throw new ExpressionSyntaxError(`expression exceeds ${EXPRESSION_MAX_TOKENS} tokens`);
    }
    tokens.push(token);
  };

  while (index < source.length) {
    const char = source[index]!;
    if (isWhitespace(char)) {
      index += 1;
      continue;
    }
    // string literal
    if (char === '"' || char === "'") {
      const start = index;
      const quote = char;
      index += 1;
      let closed = false;
      while (index < source.length) {
        const current = source[index]!;
        if (current === "\\") {
          index += 2;
          continue;
        }
        if (current === quote) {
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) throw new ExpressionSyntaxError("unterminated string literal");
      const raw = source.slice(start, index);
      push({ kind: "literal", value: parseStringLiteral(raw) });
      continue;
    }
    // number literal
    if (
      isDigit(char) ||
      (char === "-" && index + 1 < source.length && isDigit(source[index + 1]!))
    ) {
      const start = index;
      if (source[index] === "-") index += 1;
      if (source[index] === "0") {
        index += 1;
      } else {
        while (index < source.length && isDigit(source[index]!)) index += 1;
      }
      if (source[index] === ".") {
        index += 1;
        if (index >= source.length || !isDigit(source[index]!)) {
          throw new ExpressionSyntaxError("invalid number literal");
        }
        while (index < source.length && isDigit(source[index]!)) index += 1;
      }
      if (source[index] === "e" || source[index] === "E") {
        index += 1;
        if (source[index] === "+" || source[index] === "-") index += 1;
        if (index >= source.length || !isDigit(source[index]!)) {
          throw new ExpressionSyntaxError("invalid number literal");
        }
        while (index < source.length && isDigit(source[index]!)) index += 1;
      }
      const value = Number(source.slice(start, index));
      if (!Number.isFinite(value)) throw new ExpressionSyntaxError("invalid number literal");
      push({ kind: "literal", value });
      continue;
    }
    // identifiers / keywords
    if (isIdentifierStart(char)) {
      const start = index;
      index += 1;
      while (index < source.length && isIdentifierPart(source[index]!)) index += 1;
      const word = source.slice(start, index);
      if (word === "true") push({ kind: "literal", value: true });
      else if (word === "false") push({ kind: "literal", value: false });
      else if (word === "null") push({ kind: "literal", value: null });
      else push({ kind: "identifier", value: word });
      continue;
    }
    // two-character operators
    const two = source.slice(index, index + 2);
    if (two === "==" || two === "!=" || two === "&&" || two === "||" || two === "??") {
      push({ kind: "operator", value: two });
      index += 2;
      continue;
    }
    if (char === "!") {
      push({ kind: "operator", value: "!" });
      index += 1;
      continue;
    }
    if (char === ".") {
      push({ kind: "dot" });
      index += 1;
      continue;
    }
    if (char === "(") {
      push({ kind: "left" });
      index += 1;
      continue;
    }
    if (char === ")") {
      push({ kind: "right" });
      index += 1;
      continue;
    }
    throw new ExpressionSyntaxError(`unexpected character ${JSON.stringify(char)}`);
  }
  tokens.push({ kind: "end" });
  return tokens;
}

function parseStringLiteral(raw: string): string {
  if (raw.startsWith('"')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ExpressionSyntaxError("invalid string literal");
    }
    if (typeof parsed !== "string") throw new ExpressionSyntaxError("invalid string literal");
    return parsed;
  }
  const body = raw.slice(1, -1);
  let result = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === "\\" && index + 1 < body.length) {
      const next = body[index + 1]!;
      if (next === "'" || next === "\\") {
        result += next;
        index += 1;
        continue;
      }
    }
    result += char;
  }
  return result;
}

function unwrapExpression(source: string): string {
  if (source.length > EXPRESSION_MAX_SOURCE_CHARS) {
    throw new ExpressionSyntaxError(`expression exceeds ${EXPRESSION_MAX_SOURCE_CHARS} characters`);
  }
  const trimmed = source.trim();
  if (!trimmed.startsWith("${{")) return trimmed;
  if (!trimmed.endsWith("}}")) throw new ExpressionSyntaxError("unterminated expression");
  return trimmed.slice(3, -2).trim();
}

function operatorPrecedence(operator: BinaryOperator): number {
  if (operator === "??") return 1;
  if (operator === "||") return 2;
  if (operator === "&&") return 3;
  return 4;
}

export function parseExpression(source: string): Expression {
  const text = unwrapExpression(source);
  const tokens = tokenize(text);
  let index = 0;

  const parse = (minimumPrecedence: number, depth: number): Expression => {
    if (depth > EXPRESSION_MAX_NESTING) {
      throw new ExpressionSyntaxError(`expression nesting exceeds ${EXPRESSION_MAX_NESTING}`);
    }
    let left = parsePrefix(depth);
    while (true) {
      const token = tokens[index];
      if (token?.kind !== "operator" || token.value === "!") break;
      const operator = token.value as BinaryOperator;
      const precedence = operatorPrecedence(operator);
      if (precedence < minimumPrecedence) break;
      index += 1;
      const right = parse(precedence + 1, depth + 1);
      left = { kind: "binary", operator, left, right };
    }
    return left;
  };

  const parsePrefix = (depth: number): Expression => {
    if (depth > EXPRESSION_MAX_NESTING) {
      throw new ExpressionSyntaxError(`expression nesting exceeds ${EXPRESSION_MAX_NESTING}`);
    }
    const token = tokens[index];
    index += 1;
    if (token === undefined || token.kind === "end") {
      throw new ExpressionSyntaxError("expression ended unexpectedly");
    }
    if (token.kind === "literal") return { kind: "literal", value: token.value };
    if (token.kind === "operator" && token.value === "!") {
      return { kind: "not", value: parsePrefix(depth + 1) };
    }
    if (token.kind === "left") {
      const value = parse(0, depth + 1);
      if (tokens[index]?.kind !== "right") throw new ExpressionSyntaxError("missing ')'");
      index += 1;
      return value;
    }
    if (token.kind !== "identifier") throw new ExpressionSyntaxError("expected a value");
    return parsePath(token.value);
  };

  function parsePath(first: string): Expression {
    const parts = [first];
    while (tokens[index]?.kind === "dot") {
      index += 1;
      const next = tokens[index];
      index += 1;
      if (next?.kind !== "identifier") throw new ExpressionSyntaxError("expected path segment");
      parts.push(next.value);
    }
    for (const part of parts) {
      if (RESERVED_SEGMENTS.has(part)) {
        throw new ExpressionSyntaxError(`reserved path segment ${part}`);
      }
    }
    if (parts[0] === "steps") {
      if (parts.length >= 4 && parts[2] === "outputs") {
        return {
          kind: "path",
          value: { namespace: "steps", stepId: parts[1]!, path: parts.slice(3) },
        };
      }
      throw new ExpressionSyntaxError(`unsupported path ${parts.join(".")}`);
    }
    if (parts[0] === "inputs") {
      if (parts.length === 2) {
        return { kind: "path", value: { namespace: "inputs", name: parts[1]! } };
      }
      throw new ExpressionSyntaxError(`unsupported path ${parts.join(".")}`);
    }
    const joined = parts.join(".");
    if (STATIC_SET.has(joined)) {
      return { kind: "path", value: { namespace: "static", name: joined } };
    }
    throw new ExpressionSyntaxError(`unsupported path ${joined}`);
  }

  const result = parse(0, 0);
  if (tokens[index]?.kind !== "end") throw new ExpressionSyntaxError("unexpected token");
  return result;
}

export function expressionPaths(expression: Expression): ExpressionPath[] {
  switch (expression.kind) {
    case "literal":
      return [];
    case "path":
      return [expression.value];
    case "not":
      return expressionPaths(expression.value);
    case "binary":
      return [...expressionPaths(expression.left), ...expressionPaths(expression.right)];
  }
}

export function isTruthy(value: JsonValue): boolean {
  return value !== false && value !== null && value !== 0 && value !== "";
}

export function strictJsonEqual(left: JsonValue, right: JsonValue): boolean {
  if (left === null || right === null) return left === right;
  if (typeof left !== typeof right) return false;
  if (typeof left === "object") {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return left === right;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }
  return false;
}

function ownLookup(record: unknown, key: string): unknown {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  if (!Object.hasOwn(record, key)) return undefined;
  return (record as Record<string, unknown>)[key];
}

function readNestedVar(vars: Record<string, unknown>, name: string): unknown {
  let current: unknown = vars;
  for (const segment of name.split(".")) {
    if (RESERVED_SEGMENTS.has(segment)) return undefined;
    current = ownLookup(current, segment);
    if (current === undefined) return undefined;
  }
  return current;
}

function readStatic(name: string, context: ExpressionContext): JsonValue {
  const vars = context.vars;
  if (vars !== undefined && Object.hasOwn(vars, name)) {
    const flat = vars[name];
    if (flat === undefined) return null;
    if (!isJsonValue(flat)) throw new ExpressionEvaluationError("value is not JSON");
    return flat;
  }
  if (vars !== undefined) {
    const nested = readNestedVar(vars, name);
    if (nested !== undefined) {
      if (!isJsonValue(nested)) throw new ExpressionEvaluationError("value is not JSON");
      return nested;
    }
  }
  if (name === "paseo.prompt" && context.prompt !== undefined) return context.prompt;
  if (name === "paseo.context" && context.context !== undefined) {
    if (context.context === null) return null;
    if (!isJsonValue(context.context)) throw new ExpressionEvaluationError("value is not JSON");
    return context.context;
  }
  return null;
}

function readInput(name: string, context: ExpressionContext): JsonValue {
  const vars = context.vars;
  if (vars !== undefined) {
    const flatKey = `inputs.${name}`;
    if (Object.hasOwn(vars, flatKey)) {
      const value = vars[flatKey];
      if (value === undefined) return null;
      if (!isJsonValue(value)) throw new ExpressionEvaluationError("value is not JSON");
      return value;
    }
    const nested = readNestedVar(vars, flatKey);
    if (nested !== undefined) {
      if (!isJsonValue(nested)) throw new ExpressionEvaluationError("value is not JSON");
      return nested;
    }
  }
  if (context.inputs !== undefined) {
    const value = ownLookup(context.inputs, name);
    if (value !== undefined) {
      if (!isJsonValue(value)) throw new ExpressionEvaluationError("value is not JSON");
      return value;
    }
  }
  return null;
}

function readStepOutput(
  stepId: string,
  path: readonly string[],
  context: ExpressionContext,
): JsonValue {
  const steps = context.steps;
  const step = steps !== undefined && Object.hasOwn(steps, stepId) ? steps[stepId] : undefined;
  if (step === undefined || step.status !== "succeeded") {
    throw new ExpressionEvaluationError(`output from step ${stepId} is unavailable`);
  }
  if (step.output === null || step.output === undefined) {
    throw new ExpressionEvaluationError(`output from step ${stepId} is unavailable`);
  }
  let value: unknown = step.output;
  for (const segment of path) {
    if (RESERVED_SEGMENTS.has(segment)) {
      throw new ExpressionEvaluationError(`output path ${segment} is unavailable`);
    }
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, segment)) {
      // Missing optional field: `??` can fall through on it.
      return null;
    }
    value = (value as Record<string, unknown>)[segment];
  }
  if (!isJsonValue(value)) {
    throw new ExpressionEvaluationError("output contains a non-JSON value");
  }
  return value;
}

export function evaluateExpression(expression: Expression, context: ExpressionContext): JsonValue {
  switch (expression.kind) {
    case "literal":
      return expression.value;
    case "path": {
      const path = expression.value;
      if (path.namespace === "static") return readStatic(path.name, context);
      if (path.namespace === "inputs") return readInput(path.name, context);
      return readStepOutput(path.stepId, path.path, context);
    }
    case "not":
      return !isTruthy(evaluateExpression(expression.value, context));
    case "binary": {
      if (expression.operator === "&&") {
        const left = evaluateExpression(expression.left, context);
        return isTruthy(left) ? evaluateExpression(expression.right, context) : left;
      }
      if (expression.operator === "||") {
        const left = evaluateExpression(expression.left, context);
        return isTruthy(left) ? left : evaluateExpression(expression.right, context);
      }
      if (expression.operator === "??") {
        const left = evaluateExpression(expression.left, context);
        return left === null || left === undefined
          ? evaluateExpression(expression.right, context)
          : left;
      }
      const left = evaluateExpression(expression.left, context);
      const right = evaluateExpression(expression.right, context);
      if (expression.operator === "==") return strictJsonEqual(left, right);
      return !strictJsonEqual(left, right);
    }
  }
}

/** Evaluate a full `if` expression (`${{ ... }}` wrapper or bare). */
export function evaluateConditionExpression(source: string, context: ExpressionContext): JsonValue {
  return evaluateExpression(parseExpression(source), context);
}
