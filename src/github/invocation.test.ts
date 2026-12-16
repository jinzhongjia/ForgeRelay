import { describe, expect, it } from "vitest";
import type { NormalizedGitHubEvent } from "./events";
import {
  defaultInputs,
  formatInvocationRejection,
  matchesInputFilters,
  parseInvocation,
  parseInvocationInputs,
  parseInvocationRejection,
  readGitHubInvocationParserMessage,
  readGitHubMention,
  type InvocationInputDefinitions,
} from "./invocation";

/** Adapted from upstream `.reference/hub/src/triggers/invocation.test.ts`. */
const inputs: InvocationInputDefinitions = {
  repo: { type: "string", choices: ["paseo", "hub"] },
  agent: { type: "string", default: "codex", choices: ["codex", "opus"] },
  count: { type: "number" },
};

const requiredInputs: InvocationInputDefinitions = {
  ...inputs,
  dry: { type: "boolean", required: true },
};

const deviceInputs: InvocationInputDefinitions = {
  device: { type: "string", required: true, choices: ["linux", "win"] },
};

describe("parseInvocation (ported upstream)", () => {
  it.each([
    {
      name: "parses after the mention without changing the prompt",
      message: "  @Paseo   repo=hub investigate",
      mention: "@Paseo",
      expected: {
        prompt: "  @Paseo   repo=hub investigate",
        inputs: { repo: "hub", agent: "codex" },
      },
    },
    {
      name: "accepts zero inputs",
      message: "investigate the failed sync",
      expected: {
        prompt: "investigate the failed sync",
        inputs: { agent: "codex" },
      },
    },
    {
      name: "accepts multiple consecutive inputs",
      message: "repo=hub agent=opus investigate",
      expected: {
        prompt: "repo=hub agent=opus investigate",
        inputs: { repo: "hub", agent: "opus" },
      },
    },
    {
      name: "preserves whitespace in the prompt remainder",
      message: "repo=hub   investigate   the sync  ",
      expected: {
        prompt: "repo=hub   investigate   the sync  ",
        inputs: { repo: "hub", agent: "codex" },
      },
    },
    {
      name: "requires a mention boundary before removing the provider mention",
      message: "@PaseoBot repo=hub investigate",
      mention: "@Paseo",
      expected: {
        prompt: "@PaseoBot repo=hub investigate",
        inputs: { agent: "codex" },
      },
    },
    {
      name: "does not remove an embedded provider mention",
      message: "request @Paseo repo=hub investigate",
      mention: "@Paseo",
      expected: {
        prompt: "request @Paseo repo=hub investigate",
        inputs: { agent: "codex" },
      },
    },
    {
      name: "stops at an undeclared key and preserves the entire remainder",
      message: "unknown=value repo=hub investigate",
      expected: {
        prompt: "unknown=value repo=hub investigate",
        inputs: { agent: "codex" },
      },
    },
  ])("$name", ({ message, mention, expected }) => {
    expect(parseInvocation(message, inputs, mention)).toEqual({
      status: "accepted",
      ...expected,
    });
  });

  it("parses `@forge device=win fix it` into device=win with the prompt preserved", () => {
    const result = parseInvocation("@forge device=win fix it", deviceInputs, "@forge");
    expect(result).toEqual({
      status: "accepted",
      prompt: "@forge device=win fix it",
      inputs: { device: "win" },
    });
  });

  it.each([
    {
      name: "invalid choice",
      message: "repo=unknown investigate",
      reason: /repo.*choice/iu,
    },
    {
      name: "duplicate key",
      message: "repo=hub repo=paseo investigate",
      reason: /duplicate.*repo/iu,
    },
  ])(
    "preserves the complete prompt after a $name control-token rejection",
    ({ message, reason }) => {
      const result = parseInvocation(message, inputs);
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.prompt).toBe(message);
        expect(result.reason).toMatch(reason);
        expect(typeof result.rejection.code).toBe("string");
      }
    },
  );

  it.each([
    ["required", "repo=hub investigate", /required input.*dry/iu],
    ["invalid choice", "repo=other investigate", /repo.*choice/iu],
    ["invalid number", "count=not-a-number investigate", /count.*number/iu],
    ["invalid boolean", "dry=sometimes investigate", /dry.*boolean/iu],
    ["duplicate key", "repo=hub repo=paseo investigate", /duplicate.*repo/iu],
  ] as const)("rejects %s values before execution", (name, message, error) => {
    const result = parseInvocation(
      message,
      name === "required" || name === "invalid boolean" ? requiredInputs : inputs,
    );
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toMatch(error);
      expect(result.prompt).toBe(message);
    }
  });

  it("does not implement a delimiter grammar", () => {
    expect(parseInvocation("-- repo=hub investigate", inputs)).toEqual({
      status: "accepted",
      prompt: "-- repo=hub investigate",
      inputs: { agent: "codex" },
    });
  });

  it("rejects an undeclared device choice with an invalid_choice rejection (design §3.1)", () => {
    const result = parseInvocation("@forge device=mac fix it", deviceInputs, "@forge");
    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") return;
    expect(result.rejection).toEqual({
      code: "invalid_choice",
      inputName: "device",
      value: "mac",
      choices: ["linux", "win"],
    });
    expect(result.reason).toMatch(/device.*choice/iu);
    expect(formatInvocationRejection(result.rejection)).toBe(
      "input device must be one of the declared choices",
    );
    expect(result.prompt).toBe("@forge device=mac fix it");
  });
});

describe("invocation helpers", () => {
  it("defaultInputs returns declared defaults only", () => {
    expect(defaultInputs(inputs)).toEqual({ agent: "codex" });
    expect(defaultInputs({})).toEqual({});
  });

  it("matchesInputFilters requires every filter value to match", () => {
    const parsed = parseInvocation("repo=hub investigate", inputs);
    expect(parsed.status).toBe("accepted");
    if (parsed.status !== "accepted") return;
    expect(matchesInputFilters(parsed.inputs, undefined)).toBe(true);
    expect(matchesInputFilters(parsed.inputs, { repo: "hub" })).toBe(true);
    expect(matchesInputFilters(parsed.inputs, { repo: "paseo" })).toBe(false);
    expect(matchesInputFilters(parsed.inputs, { missing: "x" })).toBe(false);
  });

  it("formatInvocationRejection covers every rejection code", () => {
    expect(formatInvocationRejection({ code: "duplicate_input", inputName: "x" })).toBe(
      "duplicate input x",
    );
    expect(formatInvocationRejection({ code: "missing_required", inputName: "x" })).toBe(
      "required input x is missing",
    );
    expect(
      formatInvocationRejection({ code: "invalid_type", inputName: "x", expectedType: "number" }),
    ).toBe("input x must be a number");
    expect(
      formatInvocationRejection({
        code: "invalid_default_type",
        inputName: "x",
        expectedType: "boolean",
      }),
    ).toBe("input x default does not match type boolean");
    expect(formatInvocationRejection({ code: "invalid_default_choice", inputName: "x" })).toBe(
      "input x default is not one of the declared choices",
    );
  });

  it("parseInvocationRejection and parseInvocationInputs round-trip valid values", () => {
    const rejection = { code: "duplicate_input" as const, inputName: "repo" };
    expect(parseInvocationRejection(rejection)).toEqual(rejection);
    expect(() => parseInvocationRejection({ code: "bogus" })).toThrow();
    expect(parseInvocationInputs({ device: "win", retries: 2 })).toEqual({
      device: "win",
      retries: 2,
    });
  });
});

function commentEvent(body: string): NormalizedGitHubEvent {
  return {
    id: "delivery-1",
    type: "issue_comment",
    repo: "owner/repo",
    repositoryId: 7,
    installationId: 42,
    payload: {
      action: "created",
      sender: { login: "me" },
      issue: { number: 1 },
      comment: { id: 5, body, user: { login: "me" } },
    },
  };
}

describe("GitHub invocation text helpers", () => {
  it("readGitHubMention returns the pattern/contains candidate only when present", () => {
    const event = commentEvent("@forge device=win fix it");
    expect(readGitHubMention(event, { pattern: "@forge" })).toBe("@forge");
    expect(readGitHubMention(event, { contains: "@forge" })).toBe("@forge");
    expect(readGitHubMention(event, { pattern: "@other" })).toBeUndefined();
    expect(readGitHubMention(event, undefined)).toBeUndefined();
  });

  it("readGitHubInvocationParserMessage slices from the contains marker", () => {
    const event = commentEvent("hey there @forge device=win fix it");
    expect(readGitHubInvocationParserMessage(event, { contains: "@forge" })).toBe(
      "@forge device=win fix it",
    );
    // No contains filter, or a marker that is absent: the full text is the parser message.
    expect(readGitHubInvocationParserMessage(event, undefined)).toBe(
      "hey there @forge device=win fix it",
    );
    expect(readGitHubInvocationParserMessage(event, { contains: "@absent" })).toBe(
      "hey there @forge device=win fix it",
    );
  });

  it("composes: mention + parser message feed parseInvocation", () => {
    const event = commentEvent("hey there @forge device=win fix it");
    const filter = { contains: "@forge" };
    const mention = readGitHubMention(event, filter);
    const parserMessage = readGitHubInvocationParserMessage(event, filter);
    const result = parseInvocation(
      "@forge device=win fix it",
      deviceInputs,
      mention,
      parserMessage,
    );
    expect(result).toEqual({
      status: "accepted",
      prompt: "@forge device=win fix it",
      inputs: { device: "win" },
    });
  });
});
