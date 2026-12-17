import { describe, expect, it } from "vitest";
import { extractVariables, renderTemplate, validateTemplate } from "./template";

describe("extractVariables", () => {
  it("extracts names in order of first appearance, deduplicated", () => {
    expect(
      extractVariables("Fix ${{event.number}} on ${{ inputs.device }} again ${{ event.number }}"),
    ).toEqual(["event.number", "inputs.device"]);
  });

  it("tolerates whitespace inside the braces", () => {
    expect(extractVariables("${{   routing.environment   }}")).toEqual(["routing.environment"]);
    expect(extractVariables("${{inputs.device}}")).toEqual(["inputs.device"]);
  });

  it("returns [] when there are no expressions", () => {
    expect(extractVariables("plain text")).toEqual([]);
  });

  it("ignores an unterminated trailing expression", () => {
    expect(extractVariables("oops ${{ event.number")).toEqual([]);
  });
});

describe("validateTemplate", () => {
  it("accepts every static variable and declared inputs", () => {
    const template = [
      "${{ paseo.prompt }}",
      "${{ paseo.context }}",
      "${{ event.repo }}",
      "${{ event.number }}",
      "${{ event.title }}",
      "${{ event.url }}",
      "${{ event.actor }}",
      "${{ event.head_sha }}",
      "${{ event.workflow_name }}",
      "${{ event.workflow_run_id }}",
      "${{ event.workflow_run_url }}",
      "${{ event.workflow_run_attempt }}",
      "${{ routing.environment }}",
      "${{ routing.daemon }}",
      "${{ inputs.device }}",
    ].join(" ");
    expect(validateTemplate(template, ["device"])).toEqual([]);
  });

  it("rejects an unknown variable", () => {
    const errors = validateTemplate("hi ${{ event.bogus }}", ["device"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path).toEqual([]);
    expect(errors[0]!.message).toContain("unknown template variable: event.bogus");
  });

  it("rejects inputs that were not declared", () => {
    const errors = validateTemplate("${{ inputs.other }}", ["device"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("unknown template variable: inputs.other");
  });

  it("rejects expressions with operators", () => {
    const errors = validateTemplate("${{ event.number == 1 }}", []);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("unknown template variable");
  });

  it("reports unterminated and empty expressions", () => {
    expect(validateTemplate("oops ${{ event.number", [])[0]!.message).toContain(
      "unterminated template expression",
    );
    expect(validateTemplate("oops ${{  }}", [])[0]!.message).toContain("empty template expression");
  });

  it("collects one issue per bad variable", () => {
    const errors = validateTemplate("${{ a }} ${{ b }}", []);
    expect(errors).toHaveLength(2);
  });
});

describe("renderTemplate", () => {
  it("renders flat dotted keys", () => {
    expect(
      renderTemplate("Fix #${{ event.number }} on ${{inputs.device}}", {
        "event.number": 7,
        "inputs.device": "win",
      }),
    ).toBe("Fix #7 on win");
  });

  it("renders nested objects when no flat key matches", () => {
    expect(renderTemplate("${{ event.title }}", { event: { title: "Boom" } })).toBe("Boom");
  });

  it("renders empty string for missing, unknown, null and object values", () => {
    expect(renderTemplate("[${{ event.number }}]", {})).toBe("[]");
    expect(renderTemplate("[${{ nope.nope }}]", { nope: { nope: 1 } })).toBe("[1]");
    expect(renderTemplate("[${{ event.number }}]", { "event.number": null })).toBe("[]");
    expect(renderTemplate("[${{ event.number }}]", { "event.number": { x: 1 } })).toBe("[]");
  });

  it("stringifies numbers and booleans", () => {
    expect(
      renderTemplate("${{ event.number }}/${{ inputs.flag }}", {
        "event.number": 42,
        "inputs.flag": true,
      }),
    ).toBe("42/true");
  });

  it("leaves an unterminated expression as literal text", () => {
    expect(renderTemplate("oops ${{ event.number", { "event.number": 1 })).toBe(
      "oops ${{ event.number",
    );
  });

  it("renders step outputs single-pass: scalars as text, objects/arrays as JSON, missing as empty", () => {
    const vars = {
      steps: {
        classify: {
          status: "succeeded",
          output: {
            kind: "question",
            count: 2,
            flag: true,
            nothing: null,
            note: '${{ event.repo }} and "}}',
            nested: { a: [1, 2] },
          },
        },
        skipped: { status: "skipped", output: null },
      },
      "event.repo": "owner/repo",
    };
    expect(
      renderTemplate(
        "k=${{ steps.classify.outputs.kind }} c=${{ steps.classify.outputs.count }} f=${{ steps.classify.outputs.flag }} z=${{ steps.classify.outputs.nothing }} n=${{ steps.classify.outputs.note }} m=[${{ steps.classify.outputs.missing }}] o=${{ steps.classify.outputs.nested }}",
        vars,
      ),
    ).toBe('k=question c=2 f=true z=null n=${{ event.repo }} and "}} m=[] o={"a":[1,2]}');
    expect(() => renderTemplate("${{ steps.skipped.outputs.kind }}", vars)).toThrow(
      /output from step skipped is unavailable/,
    );
    expect(() => renderTemplate("${{ steps.unknown.outputs.kind }}", vars)).toThrow(
      /output from step unknown is unavailable/,
    );
  });

  it("renders a missing steps map as empty string (legacy total rendering)", () => {
    expect(renderTemplate("[${{ steps.x.outputs.f }}]", {})).toBe("[]");
  });
});
