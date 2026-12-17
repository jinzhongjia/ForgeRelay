import { For } from "solid-js";
import { useI18n } from "../i18n";

export interface TabItem {
  id: string;
  label: string;
}

export interface TabsProps {
  tabs: TabItem[];
  active: string;
  onChange: (id: string) => void;
}

export function Tabs(props: TabsProps) {
  const { t } = useI18n();
  return (
    <div class="tabs" role="tablist" aria-label={t("common.tabsLabel")}>
      <For each={props.tabs}>
        {(tab) => (
          <button
            type="button"
            role="tab"
            aria-selected={props.active === tab.id}
            class={`tab ${props.active === tab.id ? "is-active" : ""}`}
            onClick={() => props.onChange(tab.id)}
          >
            {tab.label}
          </button>
        )}
      </For>
    </div>
  );
}
