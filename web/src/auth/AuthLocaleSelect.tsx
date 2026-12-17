import { For } from "solid-js";
import { LOCALE_METADATA, SUPPORTED_LOCALES, useI18n } from "../i18n";
import type { SupportedLocale } from "../i18n";
import { Select } from "../ui/Form";

/** Pre-login locale override. It is intentionally in-memory only: the
 * durable preference lives in Account settings after authentication. */
export function AuthLocaleSelect(props: { id: string }) {
  const { t, locale, setLocale } = useI18n();
  return (
    <div class="auth-locale">
      <Select
        id={props.id}
        ariaLabel={t("account.locale.title")}
        value={locale()}
        onChange={(event) => setLocale(event.currentTarget.value as SupportedLocale)}
      >
        <For each={SUPPORTED_LOCALES}>
          {(candidate) => (
            <option value={candidate}>{LOCALE_METADATA[candidate].nativeLabel}</option>
          )}
        </For>
      </Select>
    </div>
  );
}
