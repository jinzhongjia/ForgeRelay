import { describe, expect, it } from "vitest";
import {
  colorClassFor,
  DEFAULT_TOKEN_CLASS,
  normalizeColorHex,
  tokenClassName,
} from "./tokenClasses";
import { SHIKI_DEFAULT_FOREGROUND_HEX } from "./themeColors";

const DEFAULT = SHIKI_DEFAULT_FOREGROUND_HEX;

describe("normalizeColorHex", () => {
  it("lowercases 6-hex colors (with or without #)", () => {
    expect(normalizeColorHex("#22863A")).toBe("22863a");
    expect(normalizeColorHex("#005cc5")).toBe("005cc5");
    expect(normalizeColorHex("24292E")).toBe("24292e");
  });

  it("drops the alpha channel of 8-hex colors", () => {
    expect(normalizeColorHex("#22863AFF")).toBe("22863a");
    expect(normalizeColorHex("#032f6280")).toBe("032f62");
  });

  it("falls back to the default foreground for unknown/malformed colors", () => {
    expect(normalizeColorHex("#123456")).toBe(DEFAULT);
    expect(normalizeColorHex("#abc")).toBe(DEFAULT);
    expect(normalizeColorHex("red")).toBe(DEFAULT);
    expect(normalizeColorHex("")).toBe(DEFAULT);
    expect(normalizeColorHex(undefined)).toBe(DEFAULT);
    expect(normalizeColorHex(null)).toBe(DEFAULT);
    expect(normalizeColorHex(123456)).toBe(DEFAULT);
  });
});

describe("colorClassFor / tokenClassName", () => {
  it("maps known theme colors to their own classes", () => {
    expect(colorClassFor("#22863A")).toBe("shk-c-22863a");
    expect(colorClassFor("#24292e")).toBe(DEFAULT_TOKEN_CLASS);
    expect(DEFAULT_TOKEN_CLASS).toBe(`shk-c-${DEFAULT}`);
  });

  it("maps unknown colors to the default foreground class", () => {
    expect(colorClassFor("#ffffff")).toBe(DEFAULT_TOKEN_CLASS);
    expect(colorClassFor(undefined)).toBe(DEFAULT_TOKEN_CLASS);
    expect(tokenClassName({ content: "x" })).toBe(DEFAULT_TOKEN_CLASS);
  });

  it("adds font-style classes from the FontStyle bitmask", () => {
    const base = { content: "x", color: "#005CC5" };
    expect(tokenClassName({ ...base, fontStyle: 0 })).toBe("shk-c-005cc5");
    expect(tokenClassName({ ...base, fontStyle: 1 })).toContain("shk-it");
    expect(tokenClassName({ ...base, fontStyle: 2 })).toContain("shk-bd");
    expect(tokenClassName({ ...base, fontStyle: 4 })).toContain("shk-ul");
    expect(tokenClassName({ ...base, fontStyle: 8 })).toContain("shk-st");
    const both = tokenClassName({ ...base, fontStyle: 3 });
    expect(both).toContain("shk-it");
    expect(both).toContain("shk-bd");
    expect(both).not.toContain("shk-ul");
  });

  it("never produces a style-like class (no inline styles, ever)", () => {
    const samples = [
      tokenClassName({ content: "x", color: "#b31d28", fontStyle: 15 }),
      tokenClassName({ content: "x" }),
      colorClassFor("#e36209"),
      colorClassFor("url(javascript:alert(1))"),
    ];
    for (const cls of samples) {
      expect(cls).not.toMatch(/style/i);
      expect(cls).not.toContain(":");
      expect(cls).not.toContain(";");
      expect(cls.split(" ")).toContain(
        `shk-c-${normalizeColorHex(cls.includes("shk-c-") ? cls.split(" ")[0]!.slice(6) : "")}`,
      );
    }
  });
});
