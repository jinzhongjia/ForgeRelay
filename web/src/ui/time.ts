// Pure time formatting helpers (epoch ms in, display strings out).

import type { SupportedLocale } from "../../../src/i18n/core/locales";
import { formatDateTimeMs, formatRelativeTimeMs } from "../i18n/format";

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Locale-aware full timestamp, or "—" for missing/invalid input. */
export function formatDateTime(ms: number | null | undefined, locale: SupportedLocale): string {
  return formatDateTimeMs(ms, locale);
}

/** Locale-aware relative label for past AND future timestamps (deadlines are in the future). */
export function relativeText(
  ms: number | null | undefined,
  nowMs: number,
  locale: SupportedLocale,
  justNow: string,
): string {
  return formatRelativeTimeMs(ms, nowMs, locale, justNow, (value) =>
    formatDateTimeMs(value, locale),
  );
}

/** "MM:SS" countdown label for a remaining-milliseconds value. */
export function countdownText(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${pad2(minutes)}:${pad2(seconds)}`;
}
