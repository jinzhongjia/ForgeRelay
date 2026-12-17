// Environment-neutral message selection and interpolation. Catalogs are
// plain objects owned by the Worker or the SPA; this module only knows how
// to choose plural forms and substitute named placeholders.

import type { SupportedLocale } from "./locales";

export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";
export type PluralMessage = Partial<Record<PluralCategory, string>>;
export type Message = string | PluralMessage;
export type MessageCatalog = Record<string, Message>;
export type MessageParams = Record<string, string | number | boolean | null | undefined>;

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/gu;

export function interpolate(message: string, params: MessageParams = {}): string {
  return message.replace(PLACEHOLDER, (original, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? original : String(value);
  });
}

export function placeholderNames(message: Message): string[] {
  const text = typeof message === "string" ? message : Object.values(message).join("\n");
  const names = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER)) names.add(match[1]!);
  return [...names].sort();
}

function selectPluralText(
  message: PluralMessage,
  locale: SupportedLocale,
  count: number | undefined,
): string {
  const category = count === undefined ? "other" : new Intl.PluralRules(locale).select(count);
  return (
    message[category] ??
    message.other ??
    message.one ??
    Object.values(message).find(
      (value): value is string => typeof value === "string" && value !== "",
    ) ??
    ""
  );
}

/** Resolve one catalog message with plural selection and named interpolation. */
export function formatCatalogMessage(
  message: Message | undefined,
  locale: SupportedLocale,
  params: MessageParams = {},
): string {
  if (message === undefined) return "";
  const count = typeof params["count"] === "number" ? params["count"] : undefined;
  const text = typeof message === "string" ? message : selectPluralText(message, locale, count);
  return interpolate(text, params);
}

/**
 * Translate a key using the requested locale first and the fallback catalog
 * second. Missing keys return the key itself during development; catalog
 * parity tests are the gate that prevents that from reaching production.
 */
export function translateMessage(
  catalogs: Record<SupportedLocale, MessageCatalog>,
  fallbackLocale: SupportedLocale,
  locale: SupportedLocale,
  key: string,
  params: MessageParams = {},
): string {
  const localized = catalogs[locale][key];
  if (localized !== undefined) return formatCatalogMessage(localized, locale, params);
  const fallback = catalogs[fallbackLocale][key];
  if (fallback !== undefined) return formatCatalogMessage(fallback, fallbackLocale, params);
  return key;
}
