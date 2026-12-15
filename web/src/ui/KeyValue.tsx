import type { JSX } from "solid-js";
import { For } from "solid-js";

export interface KeyValueItem {
  label: string;
  value: JSX.Element;
}

export interface KeyValueProps {
  items: KeyValueItem[];
  class?: string;
}

export function KeyValue(props: KeyValueProps) {
  return (
    <dl class={`kv ${props.class ?? ""}`}>
      <For each={props.items}>
        {(item) => (
          <>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </>
        )}
      </For>
    </dl>
  );
}
