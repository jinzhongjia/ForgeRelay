import { describe, expect, it } from "vitest";
import {
  MAX_PROMPT_PARTIAL_CONTENT_BYTES,
  MAX_PROMPT_PARTIAL_PATH_LENGTH,
  hashPromptPartialContent,
  isValidPromptPartialPath,
  promptPartialByteLength,
  validatePartialContent,
  validatePromptPartialPath,
} from "./partials";

// Path-validation cases ported from upstream
// `.reference/hub/src/config/prompt-partials.test.ts` (adapted: ForgeRelay
// paths are hub-relative with no `.paseo/workflows/` root prefix).

describe("validatePromptPartialPath", () => {
  it("accepts relative paths and normalizes separators/encoding", () => {
    expect(validatePromptPartialPath("partials/docs/safety.md")).toBe("partials/docs/safety.md");
    expect(validatePromptPartialPath("partials\\docs\\safety.md")).toBe("partials/docs/safety.md");
    expect(validatePromptPartialPath("partials/safety%2emd")).toBe("partials/safety.md");
    expect(validatePromptPartialPath("a.md")).toBe("a.md");
  });

  it.each([
    "../secret.md",
    "nested/../../secret.md",
    "%2e%2e/secret.md",
    "%252e%252e/secret.md",
    "/etc/passwd",
    "\\\\server\\share\\secret.md",
    "C:\\secret.md",
    "docs/./safety.md",
    "",
    "partials//double.md",
    "partials/",
    "./partials/x.md",
    "a\0b.md",
    "%zz.md",
  ])("rejects unsafe partial path %j", (path) => {
    expect(() => validatePromptPartialPath(path)).toThrow(/invalid prompt partial/iu);
    expect(isValidPromptPartialPath(path)).toBe(false);
  });

  it("rejects paths longer than 512 characters", () => {
    const tooLong = `${"a/".repeat(300)}x.md`;
    expect(tooLong.length).toBeGreaterThan(MAX_PROMPT_PARTIAL_PATH_LENGTH);
    expect(() => validatePromptPartialPath(tooLong)).toThrow(/512-character limit/);
    const exact = `${"a".repeat(MAX_PROMPT_PARTIAL_PATH_LENGTH - 3)}.md`;
    expect(exact.length).toBe(MAX_PROMPT_PARTIAL_PATH_LENGTH);
    expect(validatePromptPartialPath(exact)).toBe(exact);
  });
});

describe("hashPromptPartialContent / promptPartialByteLength", () => {
  it("hashes UTF-8 content as SHA-256 hex", async () => {
    // SHA-256("") and SHA-256("abc") well-known vectors.
    expect(await hashPromptPartialContent("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await hashPromptPartialContent("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const hash = await hashPromptPartialContent("partial body");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashPromptPartialContent("partial body")).toBe(hash);
    expect(await hashPromptPartialContent("partial body ")).not.toBe(hash);
  });

  it("measures bytes, not UTF-16 code units", () => {
    expect(promptPartialByteLength("abc")).toBe(3);
    expect(promptPartialByteLength("é")).toBe(2);
    expect(promptPartialByteLength("中文")).toBe(6);
    expect(promptPartialByteLength("x".repeat(MAX_PROMPT_PARTIAL_CONTENT_BYTES))).toBe(
      MAX_PROMPT_PARTIAL_CONTENT_BYTES,
    );
  });
});

describe("validatePartialContent", () => {
  it("allows static variables except routing.*", () => {
    expect(validatePartialContent("Fix ${{ event.title }} for ${{ paseo.prompt }}")).toEqual([]);
    expect(validatePartialContent("plain text, no templates")).toEqual([]);
  });

  it("rejects routing.* and inputs.* variables", () => {
    expect(validatePartialContent("on ${{ routing.environment }}")).toEqual([
      expect.stringContaining("routing.environment"),
    ]);
    expect(validatePartialContent("v=${{ inputs.device }}")).toEqual([
      expect.stringContaining("inputs.device"),
    ]);
  });

  it("rejects unknown variables and unterminated expressions", () => {
    expect(validatePartialContent("${{ event.bogus }}")).toEqual([
      "unknown template variable: event.bogus",
    ]);
    expect(validatePartialContent("${{ event.number")).toEqual([
      "unterminated template expression",
    ]);
    expect(validatePartialContent("${{ }}")).toEqual(["empty template expression"]);
  });
});
