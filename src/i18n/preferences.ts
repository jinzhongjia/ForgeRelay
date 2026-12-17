import type { Sql } from "../db/sql";
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  negotiateLocale,
  normalizeSupportedLocale,
  type SupportedLocale,
} from "./core/locales";

// Locale preference persistence. ForgeRelay is single-operator, so the
// existing meta table is sufficient; no schema migration is required.
// Values are validated against the enabled-locale enum on every read and
// write because meta is otherwise free-form TEXT.

export const PANEL_LOCALE_META_KEY = "i18n.panel_locale";
export const GITHUB_LOCALE_META_KEY = "i18n.github_locale";

export type PanelLocalePreference = "system" | SupportedLocale;

export interface I18nPreferences {
  panelPreference: PanelLocalePreference;
  githubLocale: SupportedLocale;
}

export interface I18nPreferenceSnapshot extends I18nPreferences {
  resolvedPanelLocale: SupportedLocale;
  availableLocales: readonly SupportedLocale[];
}

function metaValue(sql: Sql, key: string): string | undefined {
  const row = sql.one<{ value: string | null }>("SELECT value FROM meta WHERE key = ?", key);
  return typeof row?.value === "string" ? row.value : undefined;
}

function readPanelPreference(value: string | undefined): PanelLocalePreference {
  if (value === "system" || value === undefined) return "system";
  return normalizeSupportedLocale(value) ?? "system";
}

function readGithubLocale(value: string | undefined): SupportedLocale {
  return normalizeSupportedLocale(value) ?? DEFAULT_LOCALE;
}

export function readI18nPreferences(sql: Sql): I18nPreferences {
  return {
    panelPreference: readPanelPreference(metaValue(sql, PANEL_LOCALE_META_KEY)),
    githubLocale: readGithubLocale(metaValue(sql, GITHUB_LOCALE_META_KEY)),
  };
}

export function resolvePanelLocale(
  preference: PanelLocalePreference,
  languageInput: string | readonly string[] | null | undefined,
): SupportedLocale {
  return preference === "system" ? negotiateLocale(languageInput) : preference;
}

export function i18nPreferenceSnapshot(
  sql: Sql,
  languageInput: string | readonly string[] | null | undefined,
): I18nPreferenceSnapshot {
  const preferences = readI18nPreferences(sql);
  return {
    ...preferences,
    resolvedPanelLocale: resolvePanelLocale(preferences.panelPreference, languageInput),
    availableLocales: SUPPORTED_LOCALES,
  };
}

export function githubLocaleOf(sql: Sql): SupportedLocale {
  return readI18nPreferences(sql).githubLocale;
}

export function writeI18nPreferences(sql: Sql, preferences: I18nPreferences): void {
  sql.transaction(() => {
    sql.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
      PANEL_LOCALE_META_KEY,
      preferences.panelPreference,
    );
    sql.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
      GITHUB_LOCALE_META_KEY,
      preferences.githubLocale,
    );
  });
}
