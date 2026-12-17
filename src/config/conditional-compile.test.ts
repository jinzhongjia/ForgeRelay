import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { compileConfig, type CompileResult, type ConfigIssue } from "./compile";

type Doc = Record<string, unknown>;

function conditionalDoc(): Doc {
  return {
    repo: "owner/repo",
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" },
      { name: "win", kind: "daemon", daemon: "win-box", cwd: "D:\\src\\repo" },
    ],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: ["me"] },
        inputs: { go: { type: "string", required: false } },
        routing: { candidates: ["linux"], default: "linux" },
        steps: [
          {
            id: "classify",
            environment: "${{ routing.environment }}",
            max_runtime: "30m",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "bypassPermissions" },
            prompt: [{ text: "Classify: ${{ paseo.prompt }}" }],
            output: {
              schema: {
                type: "object",
                required: ["kind"],
                additionalProperties: false,
                properties: { kind: { type: "string", enum: ["question", "code"] } },
              },
            },
          },
          {
            id: "answer",
            environment: "linux",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "bypassPermissions" },
            if: "${{ steps.classify.outputs.kind == 'question' }}",
            prompt: [{ text: "Answer ${{ steps.classify.outputs.kind }}" }],
          },
          {
            id: "fix",
            environment: "win",
            max_runtime: "1h",
            idle_timeout: "10m",
            agent: { provider: "claude", mode: "bypassPermissions" },
            if: "${{ steps.classify.outputs.kind == 'code' && inputs.go == 'yes' }}",
            prompt: [{ text: "Fix it" }],
          },
        ],
      },
    ],
  };
}

function stepsOf(doc: Doc): Record<string, unknown>[] {
  return ((doc["triggers"] as Record<string, unknown>[])[0]!["steps"] ?? []) as Record<
    string,
    unknown
  >[];
}

function compileDoc(doc: unknown): CompileResult {
  return compileConfig(stringify(doc));
}

function errorsOf(doc: unknown): ConfigIssue[] {
  const result = compileDoc(doc);
  if (result.ok) throw new Error("expected compile errors");
  return result.errors;
}

function expectIssue(errors: ConfigIssue[], path: (string | number)[], pattern: RegExp): void {
  const found = errors.some(
    (issue) =>
      issue.path.length === path.length &&
      issue.path.every((segment, index) => segment === path[index]) &&
      pattern.test(issue.message),
  );
  expect(found, `errors: ${JSON.stringify(errors)}`).toBe(true);
}

describe("compileConfig: conditional steps and output schema (issue #23)", () => {
  it("compiles the classify/answer/fix example into normalized schema + expression source", () => {
    const result = compileDoc(conditionalDoc());
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const steps = result.config.triggers[0]!.steps;
    expect(steps[0]!.condition).toBeUndefined();
    expect(steps[0]!.output?.schema).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["question", "code"] },
      },
      required: ["kind"],
      additionalProperties: false,
    });
    expect(steps[1]!.condition).toBe("${{ steps.classify.outputs.kind == 'question' }}");
    expect(steps[2]!.condition).toBe(
      "${{ steps.classify.outputs.kind == 'code' && inputs.go == 'yes' }}",
    );
    // JSON-serializable compiled form.
    expect(JSON.parse(JSON.stringify(result.config))).toEqual(result.config);
  });

  it("rejects syntax errors, unknown/self/later step references, missing schemas and fields", () => {
    const cases: Array<{ mutate: (doc: Doc) => void; path: (string | number)[]; pattern: RegExp }> =
      [
        {
          mutate: (doc) => {
            stepsOf(doc)[1]!["if"] = "${{ event.number == }}";
          },
          path: ["triggers", 0, "steps", 1, "if"],
          pattern: /invalid workflow expression/,
        },
        {
          mutate: (doc) => {
            stepsOf(doc)[1]!["if"] = "${{ steps.nope.outputs.kind == 'question' }}";
          },
          path: ["triggers", 0, "steps", 1, "if"],
          pattern: /unknown step nope/,
        },
        {
          mutate: (doc) => {
            stepsOf(doc)[0]!["output"] = undefined;
          },
          path: ["triggers", 0, "steps", 1, "if"],
          pattern: /without an output schema/,
        },
        {
          mutate: (doc) => {
            stepsOf(doc)[0]!["if"] = "${{ steps.classify.outputs.kind == 'question' }}";
          },
          path: ["triggers", 0, "steps", 0, "if"],
          pattern: /own output/,
        },
        {
          mutate: (doc) => {
            stepsOf(doc)[1]!["if"] = "${{ steps.fix.outputs.kind == 'question' }}";
          },
          path: ["triggers", 0, "steps", 1, "if"],
          pattern: /later step fix/,
        },
        {
          mutate: (doc) => {
            stepsOf(doc)[1]!["if"] = "${{ steps.classify.outputs.nope == 'question' }}";
          },
          path: ["triggers", 0, "steps", 1, "if"],
          pattern: /not in step classify output\.schema/,
        },
        {
          mutate: (doc) => {
            stepsOf(doc)[1]!["if"] = "${{ inputs.missing == 'x' }}";
          },
          path: ["triggers", 0, "steps", 1, "if"],
          pattern: /undeclared input missing/,
        },
      ];
    for (const testCase of cases) {
      const doc = conditionalDoc();
      testCase.mutate(doc);
      expectIssue(errorsOf(doc), testCase.path, testCase.pattern);
    }
    // A reference to a step without output.schema also fails in prompt text.
    const doc = conditionalDoc();
    delete stepsOf(doc)[0]!["output"];
    delete stepsOf(doc)[1]!["if"];
    expectIssue(
      errorsOf(doc),
      ["triggers", 0, "steps", 1, "prompt", 0],
      /without an output schema/,
    );
  });

  it("rejects enum typos in ==/!= both operand orders and impossible literal types", () => {
    const enumTypo = conditionalDoc();
    stepsOf(enumTypo)[1]!["if"] = "${{ steps.classify.outputs.kind == 'queston' }}";
    expectIssue(
      errorsOf(enumTypo),
      ["triggers", 0, "steps", 1, "if"],
      /enum\/const values.*question.*code/,
    );
    const swapped = conditionalDoc();
    stepsOf(swapped)[1]!["if"] = "${{ 'queston' != steps.classify.outputs.kind }}";
    expectIssue(errorsOf(swapped), ["triggers", 0, "steps", 1, "if"], /enum\/const values/);
    const typed = conditionalDoc();
    stepsOf(typed)[0]!["output"] = {
      schema: {
        type: "object",
        properties: { count: { type: "integer" }, flag: { type: "boolean" } },
      },
    };
    stepsOf(typed)[1]!["if"] = "${{ steps.classify.outputs.count == 'three' }}";
    expectIssue(
      errorsOf(typed),
      ["triggers", 0, "steps", 1, "if"],
      /of type integer with a string literal/,
    );
    const integerFraction = conditionalDoc();
    stepsOf(integerFraction)[0]!["output"] = {
      schema: { type: "object", properties: { count: { type: "integer" } } },
    };
    stepsOf(integerFraction)[1]!["if"] = "${{ 1.5 == steps.classify.outputs.count }}";
    expectIssue(
      errorsOf(integerFraction),
      ["triggers", 0, "steps", 1, "if"],
      /of type integer with a number literal/,
    );
  });

  it("rejects unsupported output schema keywords and malformed schemas at the saved path", () => {
    const pattern = conditionalDoc();
    stepsOf(pattern)[0]!["output"] = {
      schema: {
        type: "object",
        properties: { kind: { type: "string", pattern: "^a" } },
      },
    };
    expectIssue(
      errorsOf(pattern),
      ["triggers", 0, "steps", 0, "output", "schema"],
      /properties\.kind\.pattern.*unsupported keyword/,
    );
    const root = conditionalDoc();
    stepsOf(root)[0]!["output"] = { schema: { type: "string" } };
    expectIssue(
      errorsOf(root),
      ["triggers", 0, "steps", 0, "output", "schema"],
      /root output schema must have type "object"/,
    );
    const contradiction = conditionalDoc();
    stepsOf(contradiction)[0]!["output"] = {
      schema: {
        type: "object",
        properties: { n: { type: "number", minimum: 2, maximum: 1 } },
      },
    };
    expectIssue(
      errorsOf(contradiction),
      ["triggers", 0, "steps", 0, "output", "schema"],
      /must not exceed maximum/,
    );
  });

  it("allows steps outputs only in inline prompt text and if; other fields stay unknown variables", () => {
    const doc = conditionalDoc();
    const answer = stepsOf(doc)[1]!;
    answer["title"] = "Answer ${{ steps.classify.outputs.kind }}";
    answer["env"] = { K: "${{ steps.classify.outputs.kind }}" };
    answer["continuation"] = {
      mode: "key",
      key: "${{ steps.classify.outputs.kind }}",
    };
    (doc["environments"] as Record<string, unknown>[])[0]!["worktree"] = {
      mode: "branch-off",
      newBranch: "${{ steps.classify.outputs.kind }}",
    };
    const errors = errorsOf(doc);
    expectIssue(errors, ["triggers", 0, "steps", 1, "title"], /unknown template variable/);
    expectIssue(errors, ["triggers", 0, "steps", 1, "env", "K"], /unknown template variable/);
    expectIssue(
      errors,
      ["triggers", 0, "steps", 1, "continuation", "key"],
      /unknown template variable/,
    );
    expectIssue(errors, ["environments", 0, "worktree", "newBranch"], /unknown template variable/);

    const operators = conditionalDoc();
    stepsOf(operators)[1]!["prompt"] = [
      { text: "${{ steps.classify.outputs.kind == 'question' }}" },
    ];
    expectIssue(
      errorsOf(operators),
      ["triggers", 0, "steps", 1, "prompt", 0],
      /unknown template variable/,
    );

    const partial = conditionalDoc();
    stepsOf(partial)[1]!["prompt"] = [{ include: "partials/a.md" }];
    const result = compileConfig(stringify(partial), {
      partials: new Map([["partials/a.md", "Kind ${{ steps.classify.outputs.kind }}"]]),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expectIssue(
        result.errors,
        ["triggers", 0, "steps", 1, "prompt", 0, "include"],
        /unknown template variable/,
      );
    }
  });

  it("warns when an unconditional later step prompt uses a conditional step output", () => {
    // Guarded later step: no warning about the conditional earlier output.
    const guarded = conditionalDoc();
    const guardedResult = compileDoc(guarded);
    if (!guardedResult.ok) throw new Error(JSON.stringify(guardedResult.errors));
    expect(
      guardedResult.warnings.filter((warning) => warning.message.includes("conditional step")),
    ).toEqual([]);

    const doc = conditionalDoc();
    delete stepsOf(doc)[1]!["if"];
    // Make classify itself conditional too.
    stepsOf(doc)[0]!["if"] = "${{ event.number == 7 }}";
    const result = compileDoc(doc);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const warning = result.warnings.find((candidate) =>
      candidate.message.includes("conditional step classify"),
    );
    expect(warning).toBeDefined();
    expect(warning?.path).toEqual(["triggers", 0, "steps", 1, "prompt", 0]);
  });

  it("keeps if/output strict objects in the authored schema", () => {
    const badOutput = conditionalDoc();
    (stepsOf(badOutput)[0]!["output"] as Record<string, unknown>)["extra"] = 1;
    expect(compileDoc(badOutput).ok).toBe(false);
    const badIf = conditionalDoc();
    stepsOf(badIf)[1]!["if"] = 123;
    expect(compileDoc(badIf).ok).toBe(false);
  });
});
