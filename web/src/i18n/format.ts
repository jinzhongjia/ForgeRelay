import type { SupportedLocale } from "../../../src/i18n/core/locales";

/** Locale-aware date/time formatting used by the panel. Missing input is an em dash. */
export function formatDateTimeMs(ms: number | null | undefined, locale: SupportedLocale): string {
  if (ms === null || ms === undefined) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatNumberValue(value: number, locale: SupportedLocale): string {
  return new Intl.NumberFormat(locale).format(value);
}

export function collatorFor(locale: SupportedLocale): Intl.Collator {
  return new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
}

/** Relative label for past/future timestamps; far-out dates use the full date. */
export function formatRelativeTimeMs(
  ms: number | null | undefined,
  nowMs: number,
  locale: SupportedLocale,
  justNow: string,
  fullDate: (value: number) => string,
): string {
  if (ms === null || ms === undefined) return "—";
  const diff = ms - nowMs;
  const abs = Math.abs(diff);
  if (abs < 60_000) return justNow;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  if (abs < 3_600_000) {
    const value = Math.floor(abs / 60_000);
    return rtf.format(diff > 0 ? value : -value, "minute");
  }
  if (abs < 86_400_000) {
    const value = Math.floor(abs / 3_600_000);
    return rtf.format(diff > 0 ? value : -value, "hour");
  }
  if (abs < 30 * 86_400_000) {
    const value = Math.floor(abs / 86_400_000);
    return rtf.format(diff > 0 ? value : -value, "day");
  }
  return fullDate(ms);
}

/** Locale-appropriate opening parenthesis. English gets a separating space; CJK does not. */
export function openParenFor(locale: SupportedLocale): string {
  return locale === "zh-CN" ? "（" : " (";
}

/** Locale-appropriate closing parenthesis. */
export function closeParenFor(locale: SupportedLocale): string {
  return locale === "zh-CN" ? "）" : ")";
}

/** Locale-appropriate colon punctuation between a label/path and detail. */
export function colonFor(locale: SupportedLocale): string {
  return locale === "zh-CN" ? "：" : ": ";
}

/** Locale-appropriate separator for short inline lists. */
export function listSeparatorFor(locale: SupportedLocale): string {
  return locale === "zh-CN" ? "；" : "; ";
}
