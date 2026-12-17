// Environment-neutral locale negotiation shared by the Worker and the SPA.
// Keep this file free of DOM, Node and Workers APIs so web/ may import it
// without pulling runtime server code into the browser bundle.

export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = "en";

export interface LocaleMetadata {
  code: SupportedLocale;
  /** English display name, used in language selectors. */
  label: string;
  /** Display name in the language itself. */
  nativeLabel: string;
  direction: "ltr" | "rtl";
}

export const LOCALE_METADATA: Record<SupportedLocale, LocaleMetadata> = {
  en: { code: "en", label: "English", nativeLabel: "English", direction: "ltr" },
  "zh-CN": {
    code: "zh-CN",
    label: "Simplified Chinese",
    nativeLabel: "简体中文",
    direction: "ltr",
  },
};

const supportedCanonical = new Map<string, SupportedLocale>(
  SUPPORTED_LOCALES.map((locale) => [locale.toLowerCase(), locale]),
);

function canonicalizeTag(value: string): string | null {
  const trimmed = value.trim().replace(/_/gu, "-");
  if (trimmed === "" || trimmed.length > 64 || /[\s;,]/u.test(trimmed)) return null;
  const parts = trimmed.split("-").filter((part) => part !== "");
  if (parts.length === 0) return null;
  const language = parts[0]!.toLowerCase();
  if (!/^[a-z]{2,3}$/u.test(language)) return null;
  const rest = parts.slice(1).map((part) => {
    if (/^[a-z]{4}$/iu.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
    if (/^([a-z]{2}|\d{3})$/iu.test(part)) return part.toUpperCase();
    return part.toLowerCase();
  });
  return [language, ...rest].join("-");
}

function tagParts(tag: string): { language: string; script?: string; region?: string } {
  const parts = tag.split("-");
  const language = (parts[0] ?? "").toLowerCase();
  let script: string | undefined;
  let region: string | undefined;
  for (const part of parts.slice(1)) {
    if (/^[A-Z][a-z]{3}$/u.test(part) && script === undefined) {
      script = part.toLowerCase();
    } else if (/^([A-Z]{2}|\d{3})$/u.test(part) && region === undefined) {
      region = part.toUpperCase();
    }
  }
  return {
    language,
    ...(script !== undefined ? { script } : {}),
    ...(region !== undefined ? { region } : {}),
  };
}

/**
 * Normalize a single user-supplied BCP-47-ish tag to an enabled locale.
 * Chinese needs script-aware handling: without a contrary script/region,
 * `zh` means Simplified Chinese for this product; explicit Traditional
 * script/regions are unsupported rather than silently shown the wrong script.
 */
export function normalizeSupportedLocale(value: string | null | undefined): SupportedLocale | null {
  if (value === null || value === undefined) return null;
  const tag = canonicalizeTag(value);
  if (tag === null) return null;
  const exact = supportedCanonical.get(tag.toLowerCase());
  if (exact !== undefined) return exact;

  const { language, script, region } = tagParts(tag);
  if (language === "zh") {
    if (script === "hant" || region === "TW" || region === "HK" || region === "MO") return null;
    return "zh-CN";
  }
  for (const supported of SUPPORTED_LOCALES) {
    if (supported.split("-")[0]!.toLowerCase() === language) return supported;
  }
  return null;
}

export function isSupportedLocale(value: string | null | undefined): value is SupportedLocale {
  return normalizeSupportedLocale(value) === value;
}

export interface LanguageRange {
  tag: string;
  quality: number;
  index: number;
}

/** Parse an Accept-Language header into q-sorted language ranges. */
export function parseAcceptLanguage(header: string | null | undefined): LanguageRange[] {
  if (header === null || header === undefined || header.trim() === "") return [];
  const ranges: LanguageRange[] = [];
  header.split(",").forEach((entry, index) => {
    const [rawTag, ...parameters] = entry
      .trim()
      .split(";")
      .map((part) => part.trim());
    if (rawTag === undefined || rawTag === "") return;
    let quality = 1;
    for (const parameter of parameters) {
      const match = /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/iu.exec(parameter);
      if (match !== null) quality = Number(parameter.slice(2));
    }
    if (quality > 0) ranges.push({ tag: rawTag, quality, index });
  });
  ranges.sort((a, b) => b.quality - a.quality || a.index - b.index);
  return ranges;
}

/**
 * Resolve the locale for a panel request. `x-forge-locale` is a controlled
 * canonical enum value sent by the SPA; anything else is ignored rather than
 * treated as free-form input, then normal Accept-Language negotiation applies.
 */
export function negotiateRequestLocale(
  explicitLocaleHeader: string | null | undefined,
  acceptLanguageHeader: string | null | undefined,
): SupportedLocale {
  const explicit = explicitLocaleHeader?.trim();
  if (isSupportedLocale(explicit)) return explicit;
  return negotiateLocale(acceptLanguageHeader);
}

/**
 * Resolve the best enabled locale from navigator.languages, a single tag,
 * or an Accept-Language header. Unsupported/invalid input never escapes;
 * callers always receive a supported locale.
 */
export function negotiateLocale(
  input: string | readonly string[] | null | undefined,
  fallback: SupportedLocale = DEFAULT_LOCALE,
): SupportedLocale {
  if (typeof input === "string") {
    const looksLikeHeader = input.includes(",") || /;\s*q=/iu.test(input);
    const tags = looksLikeHeader ? parseAcceptLanguage(input).map((range) => range.tag) : [input];
    for (const tag of tags) {
      const matched = normalizeSupportedLocale(tag);
      if (matched !== null) return matched;
    }
    return fallback;
  }
  for (const tag of input ?? []) {
    const matched = normalizeSupportedLocale(tag);
    if (matched !== null) return matched;
  }
  return fallback;
}

export function localeDirection(locale: SupportedLocale): "ltr" | "rtl" {
  return LOCALE_METADATA[locale].direction;
}
