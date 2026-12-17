import { DEFAULT_LOCALE, type SupportedLocale } from "../core/locales";
import { translateMessage, type Message, type MessageParams } from "../core/messages";
import { panelEn, type PanelMessageKey } from "./en";
import { panelZhCN } from "./zh-CN";

const catalogs: Record<SupportedLocale, Record<PanelMessageKey, Message>> = {
  en: panelEn,
  "zh-CN": panelZhCN,
};

export function translatePanelMessage(
  locale: SupportedLocale,
  key: PanelMessageKey,
  params: MessageParams = {},
): string {
  return translateMessage(catalogs, DEFAULT_LOCALE, locale, key, params);
}
