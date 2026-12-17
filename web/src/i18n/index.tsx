import type { Accessor, JSX } from "solid-js";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  useContext,
} from "solid-js";
import {
  DEFAULT_LOCALE,
  LOCALE_METADATA,
  SUPPORTED_LOCALES,
  localeDirection,
  negotiateLocale,
  type SupportedLocale,
} from "../../../src/i18n/core/locales";
import { translateMessage, type MessageParams } from "../../../src/i18n/core/messages";
import type { I18nSettings, PanelLocalePreference } from "../../../src/panel/api/types";
import { setLocaleHeaderProvider } from "../api/client";
import { en, zhCN } from "./catalogs";
import type { Catalog, TranslationKey } from "./catalogs/en";
import { collatorFor, formatDateTimeMs, formatNumberValue, formatRelativeTimeMs } from "./format";

export type { SupportedLocale, PanelLocalePreference };
export { SUPPORTED_LOCALES, LOCALE_METADATA };
export type { TranslationKey };

const catalogs: Record<SupportedLocale, Catalog> = {
  en,
  "zh-CN": zhCN,
};

export interface I18nApi {
  locale: Accessor<SupportedLocale>;
  panelPreference: Accessor<PanelLocalePreference>;
  githubLocale: Accessor<SupportedLocale>;
  /** Whether an explicit in-memory choice currently overrides the stored preference. */
  hasManualLocale: Accessor<boolean>;
  /** Explicit in-memory locale selection (used pre-login and by the account page). */
  setLocale: (locale: SupportedLocale) => void;
  /** Explicitly follow the stored/system preference again. */
  setPanelPreference: (preference: PanelLocalePreference) => void;
  /** Merge the server bootstrap preference without overriding an in-memory choice. */
  applyServerI18n: (settings: I18nSettings) => void;
  t: (key: TranslationKey, params?: MessageParams) => string;
  formatDateTime: (ms: number | null | undefined) => string;
  formatRelativeTime: (ms: number | null | undefined, nowMs: number) => string;
  formatNumber: (value: number) => string;
  collator: () => Intl.Collator;
}

const I18nContext = createContext<I18nApi | null>(null);

function browserLocale(): SupportedLocale {
  if (typeof navigator !== "undefined" && Array.isArray(navigator.languages)) {
    return negotiateLocale(navigator.languages);
  }
  if (typeof navigator !== "undefined") return negotiateLocale(navigator.language);
  return DEFAULT_LOCALE;
}

// Isolated unit tests historically render components without the provider;
// use the legacy Chinese UI there. Production always mounts I18nProvider.
const fallbackApi: I18nApi = {
  locale: () => "zh-CN",
  panelPreference: () => "system",
  githubLocale: () => "zh-CN",
  hasManualLocale: () => false,
  setLocale: () => undefined,
  setPanelPreference: () => undefined,
  applyServerI18n: () => undefined,
  t: (key, params) => translateMessage(catalogs, DEFAULT_LOCALE, "zh-CN", key, params),
  formatDateTime: (ms) => formatDateTimeMs(ms, "zh-CN"),
  formatRelativeTime: (ms, now) =>
    formatRelativeTimeMs(ms, now, "zh-CN", zhCN["time.justNow"] as string, (value) =>
      formatDateTimeMs(value, "zh-CN"),
    ),
  formatNumber: (value) => formatNumberValue(value, "zh-CN"),
  collator: () => collatorFor("zh-CN"),
};

/** Translate outside a component tree (tests and pure helpers) with the same
 * English fallback chain as the provider. */
export function translateForLocale(
  locale: SupportedLocale,
  key: TranslationKey,
  params: MessageParams = {},
): string {
  return translateMessage(catalogs, DEFAULT_LOCALE, locale, key, params);
}

export function useI18n(): I18nApi {
  return useContext(I18nContext) ?? fallbackApi;
}

export function I18nProvider(props: { children: JSX.Element }) {
  const [serverPreference, setServerPreference] = createSignal<PanelLocalePreference>("system");
  const [githubLocale, setGithubLocale] = createSignal<SupportedLocale>(DEFAULT_LOCALE);
  const [manualLocale, setManualLocale] = createSignal<SupportedLocale | null>(null);
  const [systemLocale, setSystemLocale] = createSignal<SupportedLocale>(browserLocale());
  const locale = createMemo<SupportedLocale>(() => {
    const manual = manualLocale();
    if (manual !== null) return manual;
    const preference = serverPreference();
    return preference === "system" ? systemLocale() : preference;
  });

  const t = (key: TranslationKey, params: MessageParams = {}) =>
    translateMessage(catalogs, DEFAULT_LOCALE, locale(), key, params);

  const api: I18nApi = {
    locale,
    panelPreference: serverPreference,
    githubLocale,
    hasManualLocale: () => manualLocale() !== null,
    setLocale: (next) => setManualLocale(next),
    setPanelPreference: (preference) => {
      setManualLocale(null);
      setServerPreference(preference);
    },
    applyServerI18n: (settings) => {
      setServerPreference(settings.panelPreference);
      setGithubLocale(settings.githubLocale);
    },
    t,
    formatDateTime: (ms) => formatDateTimeMs(ms, locale()),
    formatRelativeTime: (ms, now) =>
      formatRelativeTimeMs(ms, now, locale(), t("time.justNow"), (value) =>
        formatDateTimeMs(value, locale()),
      ),
    formatNumber: (value) => formatNumberValue(value, locale()),
    collator: () => collatorFor(locale()),
  };

  createEffect(() => {
    document.documentElement.lang = locale();
    document.documentElement.dir = localeDirection(locale());
  });

  const updateSystemLocale = () => setSystemLocale(browserLocale());
  if (typeof window !== "undefined") window.addEventListener("languagechange", updateSystemLocale);

  setLocaleHeaderProvider(() => locale());
  onCleanup(() => {
    if (typeof window !== "undefined")
      window.removeEventListener("languagechange", updateSystemLocale);
    setLocaleHeaderProvider(null);
  });

  return <I18nContext.Provider value={api}>{props.children}</I18nContext.Provider>;
}
