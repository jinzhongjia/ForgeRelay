import { describe, expect, it } from "vitest";
import { formatCatalogMessage, interpolate, placeholderNames, translateMessage } from "./messages";

describe("message formatting", () => {
  it("interpolates named values without positional concatenation", () => {
    expect(interpolate("Hello {name}, you have {count} items", { name: "Ada", count: 3 })).toBe(
      "Hello Ada, you have 3 items",
    );
  });

  it("interpolates in a single pass so values containing placeholders are never expanded again", () => {
    expect(interpolate("Hello {name}", { name: "{other}" })).toBe("Hello {other}");
    expect(interpolate("{a} and {b}", { a: "{b}", b: "{a}" })).toBe("{b} and {a}");
  });

  it("keeps missing placeholders visible for catalog tests to catch", () => {
    expect(interpolate("Hello {name}")).toBe("Hello {name}");
  });

  it("selects CLDR plural categories with Intl.PluralRules", () => {
    const message = { one: "{count} minute ago", other: "{count} minutes ago" };
    expect(formatCatalogMessage(message, "en", { count: 1 })).toBe("1 minute ago");
    expect(formatCatalogMessage(message, "en", { count: 2 })).toBe("2 minutes ago");
  });

  it("translates with locale fallback and reports missing keys", () => {
    const catalogs = {
      en: { "x.y": "English {name}" },
      "zh-CN": { "x.y": "中文 {name}" },
    } as const;
    expect(translateMessage(catalogs, "en", "zh-CN", "x.y", { name: "test" })).toBe("中文 test");
    expect(translateMessage(catalogs, "en", "zh-CN", "missing")).toBe("missing");
  });

  it("extracts placeholder names from string and plural messages", () => {
    expect(placeholderNames("{count} by {name}")).toEqual(["count", "name"]);
    expect(placeholderNames({ one: "{count} item", other: "{count} items for {name}" })).toEqual([
      "count",
      "name",
    ]);
  });
});
