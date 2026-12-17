import { describe, expect, it } from "vitest";
import {
  negotiateLocale,
  negotiateRequestLocale,
  normalizeSupportedLocale,
  parseAcceptLanguage,
} from "./locales";

describe("locale normalization", () => {
  it("matches enabled locales exactly and case-insensitively", () => {
    expect(normalizeSupportedLocale("en")).toBe("en");
    expect(normalizeSupportedLocale("ZH-cn")).toBe("zh-CN");
  });

  it("falls back from regions to the enabled base language", () => {
    expect(normalizeSupportedLocale("en-US")).toBe("en");
    expect(normalizeSupportedLocale("en_GB")).toBe("en");
    expect(normalizeSupportedLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(normalizeSupportedLocale("zh")).toBe("zh-CN");
  });

  it("does not map explicit Traditional Chinese regions/scripts to Simplified Chinese", () => {
    expect(normalizeSupportedLocale("zh-TW")).toBeNull();
    expect(normalizeSupportedLocale("zh-Hant")).toBeNull();
    expect(normalizeSupportedLocale("zh-HK")).toBeNull();
  });

  it("rejects unsupported and malformed input", () => {
    expect(normalizeSupportedLocale("fr-FR")).toBeNull();
    expect(normalizeSupportedLocale("not a locale")).toBeNull();
    expect(normalizeSupportedLocale("")).toBeNull();
  });
});

describe("Accept-Language parsing and negotiation", () => {
  it("parses q values and keeps stable order for ties", () => {
    expect(
      parseAcceptLanguage("fr;q=0.4, zh-CN;q=0.9, en;q=0.8").map((range) => range.tag),
    ).toEqual(["zh-CN", "en", "fr"]);
  });

  it("negotiates the first supported range", () => {
    expect(negotiateLocale("fr-FR;q=0.9,zh-Hans;q=0.8,en;q=0.1")).toBe("zh-CN");
    expect(negotiateLocale("zh-TW;q=0.9,en-US;q=0.8")).toBe("en");
  });

  it("ignores an invalid x-forge-locale and falls back to Accept-Language", () => {
    expect(negotiateRequestLocale("../evil", "zh-CN,zh;q=0.8")).toBe("zh-CN");
    expect(negotiateRequestLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(negotiateRequestLocale(null, "zh-TW")).toBe("en");
  });

  it("uses browser language arrays in order", () => {
    expect(negotiateLocale(["fr-FR", "zh-Hans", "en"])).toBe("zh-CN");
    expect(negotiateLocale(["fr-FR", "de-DE"])).toBe("en");
  });
});
