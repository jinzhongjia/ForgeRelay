import { describe, expect, it } from "vitest";
import { migrate } from "../db/schema";
import { nodeSql } from "../../test/sql-node";
import {
  GITHUB_LOCALE_META_KEY,
  PANEL_LOCALE_META_KEY,
  i18nPreferenceSnapshot,
  readI18nPreferences,
  writeI18nPreferences,
} from "./preferences";

function sqlWithMeta() {
  const sql = nodeSql();
  migrate(sql);
  return sql;
}

describe("i18n preferences", () => {
  it("defaults to system panel locale and English GitHub locale", () => {
    const sql = sqlWithMeta();
    expect(readI18nPreferences(sql)).toEqual({ panelPreference: "system", githubLocale: "en" });
    expect(i18nPreferenceSnapshot(sql, "zh-CN,zh;q=0.8")).toEqual({
      panelPreference: "system",
      githubLocale: "en",
      resolvedPanelLocale: "zh-CN",
      availableLocales: ["en", "zh-CN"],
    });
  });

  it("persists validated values in meta", () => {
    const sql = sqlWithMeta();
    writeI18nPreferences(sql, { panelPreference: "zh-CN", githubLocale: "zh-CN" });
    expect(readI18nPreferences(sql)).toEqual({ panelPreference: "zh-CN", githubLocale: "zh-CN" });
    expect(sql.one("SELECT value FROM meta WHERE key = ?", PANEL_LOCALE_META_KEY)).toEqual({
      value: "zh-CN",
    });
    expect(sql.one("SELECT value FROM meta WHERE key = ?", GITHUB_LOCALE_META_KEY)).toEqual({
      value: "zh-CN",
    });
  });

  it("ignores corrupted meta values instead of exposing free-form text", () => {
    const sql = sqlWithMeta();
    sql.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
      PANEL_LOCALE_META_KEY,
      "evil",
    );
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", GITHUB_LOCALE_META_KEY, "fr");
    expect(readI18nPreferences(sql)).toEqual({ panelPreference: "system", githubLocale: "en" });
  });
});
