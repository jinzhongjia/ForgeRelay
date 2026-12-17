import { describe, expect, it } from "vitest";
import {
  OUTPUT_SCHEMA_MAX_BYTES,
  OUTPUT_VALUE_MAX_BYTES,
  compileOutputSchema,
  collectOutputSchemaErrors,
  finiteOutputChoicesAtPath,
  outputSchemaAtPath,
  validateOutput,
  type OutputSchema,
} from "./output-schema";

const kindSchema = compileOutputSchema({
  type: "object",
  required: ["kind"],
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ["question", "code"] },
  },
});

describe("output schema compilation (issue #23)", () => {
  it("normalizes the supported subset and keeps annotations", () => {
    const schema = compileOutputSchema({
      title: "Result",
      description: "Classification",
      type: "object",
      required: ["count", "tags"],
      additionalProperties: false,
      properties: {
        count: { type: "integer", minimum: 1, maximum: 5 },
        ratio: { type: "number" },
        kind: { type: "string", enum: ["a", "b"], minLength: 1, maxLength: 3 },
        fixed: { const: null },
        flag: { type: "boolean" },
        tags: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 3,
        },
      },
    });
    expect(schema.title).toBe("Result");
    expect(outputSchemaAtPath(schema, ["count"])?.type).toBe("integer");
    expect(outputSchemaAtPath(schema, ["tags"])?.items?.type).toBe("string");
    expect(outputSchemaAtPath(schema, ["missing"])).toBeUndefined();
    expect(finiteOutputChoicesAtPath(schema, ["kind"])).toEqual(["a", "b"]);
    expect(finiteOutputChoicesAtPath(schema, ["fixed"])).toEqual([null]);
    expect(finiteOutputChoicesAtPath(schema, ["count"])).toBeUndefined();
  });

  it("rejects unknown keywords naming their path (never silently ignores)", () => {
    for (const keyword of ["pattern", "$ref", "oneOf", "format"]) {
      const errors = collectOutputSchemaErrors({
        type: "object",
        properties: {
          kind: { type: "string", [keyword]: keyword === "$ref" ? "#/x" : "x" },
        },
      });
      expect(errors.join("\n")).toContain(`output.schema.properties.kind.${keyword}`);
      expect(errors.join("\n")).toContain("unsupported keyword");
      expect(() =>
        compileOutputSchema({
          type: "object",
          properties: { kind: { type: "string", [keyword]: "x" } },
        }),
      ).toThrow();
    }
  });

  it("requires a type: object root and valid keyword shapes", () => {
    expect(collectOutputSchemaErrors({}).join("\n")).toContain(
      'root output schema must have type "object"',
    );
    expect(collectOutputSchemaErrors({ type: "string" }).join("\n")).toContain(
      'root output schema must have type "object"',
    );
    expect(
      collectOutputSchemaErrors({ type: "object", additionalProperties: "no" }).join("\n"),
    ).toContain("additionalProperties");
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: { a: { type: ["string", "null"] } },
      }).join("\n"),
    ).toContain("one string");
    expect(collectOutputSchemaErrors({ type: "object", items: [] }).join("\n")).toContain("items");
  });

  it("enforces property names, reserved names, required existence and 50 properties", () => {
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: { "bad name": { type: "string" } },
      }).join("\n"),
    ).toContain("property name");
    for (const reserved of ["__proto__", "constructor", "prototype"]) {
      expect(
        collectOutputSchemaErrors({
          type: "object",
          properties: { [reserved]: { type: "string" } },
        }).join("\n"),
      ).toContain("not allowed");
    }
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["b"],
      }).join("\n"),
    ).toContain("not in properties");
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 51; i += 1) many[`p${i}`] = { type: "string" };
    expect(collectOutputSchemaErrors({ type: "object", properties: many }).join("\n")).toContain(
      "more than 50 properties",
    );
  });

  it("rejects contradictions, non-scalar enum/const, and schema/value caps", () => {
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: {
          n: { type: "number", minimum: 5, maximum: 1 },
          s: { type: "string", minLength: 4, maxLength: 2 },
          a: { type: "array", items: {}, minItems: 3, maxItems: 1 },
        },
      }).join("\n"),
    ).toMatch(/must not exceed maxLength/);
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: { a: { enum: [] } },
      }).join("\n"),
    ).toContain("non-empty");
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: { a: { const: { x: 1 } } },
      }).join("\n"),
    ).toContain("scalar");
    expect(
      collectOutputSchemaErrors({
        type: "object",
        properties: { a: { type: "string", description: "x".repeat(OUTPUT_SCHEMA_MAX_BYTES) } },
      }).join("\n"),
    ).toContain("bytes");
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 8; i += 1) {
      deep = { type: "object", properties: { child: deep } };
    }
    expect(collectOutputSchemaErrors(deep).join("\n")).toContain("depth");
  });
});

describe("validateOutput (issue #23)", () => {
  it("formats enum errors from schema values and never leaks submitted values", () => {
    const errors = validateOutput(kindSchema, { kind: "secret-submitted-value" });
    expect(errors).toEqual(["output.kind must be one of: question, code"]);
    expect(errors.join("\n")).not.toContain("secret-submitted-value");
    expect(validateOutput(kindSchema, { kind: "question" })).toEqual([]);
  });

  it("validates required, additionalProperties, types and nested paths", () => {
    expect(validateOutput(kindSchema, {})).toEqual(["output.kind is required"]);
    expect(validateOutput(kindSchema, { kind: "question", secretExtra: 1 })).toEqual([
      "output contains properties that are not allowed",
    ]);
    expect(validateOutput(kindSchema, { kind: "question", extra: 1 }).join("\n")).not.toContain(
      "extra",
    );
    expect(validateOutput(kindSchema, []).join("\n")).toContain("must be an object");
    expect(validateOutput(kindSchema, null).join("\n")).toContain("must be an object");
    expect(validateOutput(kindSchema, { kind: 2 })[0]).toContain("must be a string");
  });

  it("supports arrays, ranges, lengths and const", () => {
    const schema: OutputSchema = {
      type: "object",
      required: ["items", "name", "score"],
      additionalProperties: false,
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "integer", minimum: 1 },
        },
        name: { type: "string", minLength: 2, maxLength: 4 },
        score: { type: "number", minimum: 0, maximum: 1 },
        mode: { const: "fast" },
      },
    };
    expect(validateOutput(schema, { items: [1, 2, 3], name: "a", score: 2, mode: "slow" })).toEqual(
      [
        "output.items must have at most 2 items",
        "output.name must be at least 2 characters long",
        "output.score must be at most 1",
        "output.mode must equal fast",
      ],
    );
    expect(validateOutput(schema, { items: [1], name: "abc", score: 0.5 })).toEqual([]);
  });

  it("caps errors at 10 and rejects oversized or too-deep values", () => {
    const required = Array.from({ length: 15 }, (_, i) => `f${i}`);
    const schema: OutputSchema = {
      type: "object",
      required,
      properties: Object.fromEntries(required.map((name) => [name, { type: "string" }])),
      additionalProperties: false,
    };
    expect(validateOutput(schema, {})).toHaveLength(10);
    expect(validateOutput(kindSchema, undefined)).toEqual(["output is required"]);
    expect(validateOutput(kindSchema, { kind: "question" }).length).toBe(0);
    const big = validateOutput(kindSchema, {
      kind: "question",
      padding: "x".repeat(OUTPUT_VALUE_MAX_BYTES + 100),
    });
    expect(big.join("\n")).toContain("maximum size");
    let deep: unknown = { kind: "question" };
    for (let i = 0; i < 11; i += 1) deep = { next: deep };
    expect(validateOutput(kindSchema, deep).join("\n")).toContain("depth");
  });

  it("handles __proto__ keys safely via own properties", () => {
    const parsed = JSON.parse('{"kind":"question","__proto__":{"polluted":true}}') as unknown;
    expect(validateOutput(kindSchema, parsed)).toEqual([
      "output contains properties that are not allowed",
    ]);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    const value = JSON.parse('{"kind":"question"}') as unknown;
    expect(Object.hasOwn(value as object, "__proto__")).toBe(false);
    expect(validateOutput(kindSchema, value)).toEqual([]);
  });
});
