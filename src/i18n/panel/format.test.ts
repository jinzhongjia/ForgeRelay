import { describe, expect, it } from "vitest";
import { placeholderNames } from "../core/messages";
import { panelEn, type PanelMessageKey } from "./en";
import { panelZhCN } from "./zh-CN";
import { translatePanelMessage } from "./format";

describe("panel server-generated text catalogs", () => {
  it("has identical keys and placeholder parity in English and Chinese", () => {
    const keys = Object.keys(panelEn).sort() as PanelMessageKey[];
    expect(Object.keys(panelZhCN).sort()).toEqual(keys);
    for (const key of keys) {
      for (const value of [panelEn[key], panelZhCN[key]]) {
        if (typeof value === "string") {
          expect(value.trim(), key).not.toBe("");
        } else {
          const leaves = Object.values(value);
          expect(leaves.length, key).toBeGreaterThan(0);
          for (const leaf of leaves) expect((leaf ?? "").trim(), key).not.toBe("");
        }
      }
      expect(placeholderNames(panelZhCN[key])).toEqual(placeholderNames(panelEn[key]));
    }
  });

  it("formats dynamic diagnostics in both launch locales", () => {
    expect(
      translatePanelMessage("en", "panel.check.publicUrl.mismatch", {
        expectedOrigin: "https://hub.example.com",
        requestOrigin: "https://panel.example.com",
      }),
    ).toContain("https://hub.example.com");
    expect(translatePanelMessage("zh-CN", "panel.check.allowlist.pass", { count: 2 })).toBe(
      "已检查 2 个生效配置，全部通过",
    );
  });
});
