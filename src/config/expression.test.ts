import { describe, expect, it } from "vitest";
import {
  EXPRESSION_MAX_NESTING,
  EXPRESSION_MAX_SOURCE_CHARS,
  EXPRESSION_MAX_TOKENS,
  ExpressionEvaluationError,
  ExpressionSyntaxError,
  evaluateConditionExpression,
  evaluateExpression,
  expressionPaths,
  parseExpression,
  type ExpressionContext,
} from "./expression";

const context: ExpressionContext = {
  vars: {
    "paseo.prompt": "please fix",
    "paseo.context": "Issue body",
    "event.repo": "owner/repo",
    "event.number": 7,
    "event.title": "Bug",
    "routing.environment": "linux",
    "inputs.go": "yes",
    "inputs.count": 2,
  },
  steps: {
    classify: {
      status: "succeeded",
      output: { kind: "question", nested: { n: 3 }, list: [1, 2] },
    },
    skipped: { status: "skipped", output: null },
    empty: { status: "succeeded", output: null },
  },
};

function evalExpr(source: string, ctx: ExpressionContext = context): unknown {
  return evaluateConditionExpression(source, ctx);
}

describe("expression parser and evaluator (issue #23)", () => {
  it("supports ${{ }} wrappers and bare expressions", () => {
    expect(evalExpr("${{ event.number == 7 }}")).toBe(true);
    expect(evalExpr("  event.number == 7  ")).toBe(true);
    expect(parseExpression("${{ steps.classify.outputs.kind }}")).toMatchObject({ kind: "path" });
  });

  it("evaluates strict equality without type coercion and swapped operands", () => {
    expect(evalExpr("event.number == 7")).toBe(true);
    expect(evalExpr("event.number == '7'")).toBe(false);
    expect(evalExpr("event.number != '7'")).toBe(true);
    expect(evalExpr("inputs.count == 2")).toBe(true);
    expect(evalExpr("inputs.go == 'yes'")).toBe(true);
    expect(evalExpr("steps.classify.outputs.kind == 'question'")).toBe(true);
    expect(evalExpr("'question' == steps.classify.outputs.kind")).toBe(true);
    expect(evalExpr("true == 1")).toBe(false);
    expect(evalExpr("null == false")).toBe(false);
  });

  it("supports &&, ||, ??, !, parentheses and precedence", () => {
    expect(evalExpr("event.number == 7 && inputs.go == 'yes'")).toBe(true);
    expect(evalExpr("event.number == 8 || inputs.go == 'yes'")).toBe(true);
    expect(evalExpr("!(event.number == 8)")).toBe(true);
    expect(evalExpr("(event.number == 7 || event.number == 8) && true")).toBe(true);
    expect(evalExpr("steps.classify.outputs.missing ?? 'fallback'")).toBe("fallback");
    expect(evalExpr("steps.classify.outputs.kind ?? 'fallback'")).toBe("question");
    expect(evalExpr("null ?? 5")).toBe(5);
    expect(evalExpr("false && inputs.missing")).toBe(false);
    expect(evalExpr("event.title || 'other'")).toBe("Bug");
  });

  it("reads nested step outputs through own properties only", () => {
    expect(evalExpr("steps.classify.outputs.nested.n")).toBe(3);
    expect(evalExpr("steps.classify.outputs.missing")).toBeNull();
    expect(evalExpr("steps.classify.outputs.missing ?? 'fallback'")).toBe("fallback");
  });

  it("never resolves prototype properties", () => {
    expect(() => parseExpression("steps.classify.outputs.__proto__")).toThrow(
      ExpressionSyntaxError,
    );
    expect(() => parseExpression("steps.classify.outputs.constructor")).toThrow(
      ExpressionSyntaxError,
    );
    expect(() => parseExpression("steps.classify.outputs.prototype")).toThrow(
      ExpressionSyntaxError,
    );
    // Own-property lookup only: inherited names are missing, not resolved.
    const ctx: ExpressionContext = {
      steps: {
        s: { status: "succeeded", output: Object.create({ inherited: "secret" }) as unknown },
      },
    };
    expect(evalExpr("steps.s.outputs.inherited ?? 'missing'", ctx)).toBe("missing");
  });

  it("collects all paths in source order", () => {
    const expression = parseExpression(
      "${{ event.number == 7 && steps.classify.outputs.kind != inputs.go }}",
    );
    expect(expressionPaths(expression)).toEqual([
      { namespace: "static", name: "event.number" },
      { namespace: "steps", stepId: "classify", path: ["kind"] },
      { namespace: "inputs", name: "go" },
    ]);
  });

  it("fails on skipped or output-less steps and reports evaluation errors", () => {
    expect(() => evalExpr("steps.skipped.outputs.kind == 'question'")).toThrow(
      ExpressionEvaluationError,
    );
    expect(() => evalExpr("steps.empty.outputs.kind == 'question'")).toThrow(
      ExpressionEvaluationError,
    );
    expect(() => evalExpr("steps.unknown.outputs.kind == 'question'")).toThrow(
      ExpressionEvaluationError,
    );
  });

  it("rejects array/object literals, functions, values.* and bare paths", () => {
    expect(() => parseExpression('["a"]')).toThrow(ExpressionSyntaxError);
    expect(() => parseExpression("{ a: 1 }")).toThrow(ExpressionSyntaxError);
    expect(() => parseExpression("fn()")).toThrow(ExpressionSyntaxError);
    expect(() => parseExpression("values.branch == 'main'")).toThrow(ExpressionSyntaxError);
    expect(() => parseExpression("event.number == ")).toThrow(ExpressionSyntaxError);
    expect(() => parseExpression("(event.number == 7")).toThrow(ExpressionSyntaxError);
    expect(() => parseExpression("'unterminated")).toThrow(ExpressionSyntaxError);
  });

  it("enforces source, token and nesting caps", () => {
    expect(() => parseExpression(" ".repeat(EXPRESSION_MAX_SOURCE_CHARS + 1))).toThrow(
      ExpressionSyntaxError,
    );
    const manyTokens = Array.from({ length: EXPRESSION_MAX_TOKENS + 5 }, () => "true").join(" ");
    expect(() => parseExpression(manyTokens)).toThrow(/tokens/);
    const nestedParens = `${"(".repeat(EXPRESSION_MAX_NESTING + 1)}true${")".repeat(
      EXPRESSION_MAX_NESTING + 1,
    )}`;
    expect(() => parseExpression(nestedParens)).toThrow(/nesting/);
  });

  it("supports single and double quoted strings with escapes", () => {
    expect(evalExpr("'it\\'s' == \"it's\"")).toBe(true);
    expect(evalExpr('inputs.go == "yes"')).toBe(true);
    expect(evaluateExpression(parseExpression("42"), {})).toBe(42);
    expect(evaluateExpression(parseExpression("false"), {})).toBe(false);
  });
});
