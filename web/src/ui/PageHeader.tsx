import type { JSX } from "solid-js";
import { Show } from "solid-js";

export interface PageHeaderProps {
  title: string;
  description?: string;
  actions?: JSX.Element;
}

export function PageHeader(props: PageHeaderProps) {
  return (
    <header class="page-header">
      <div>
        <h1>{props.title}</h1>
        <Show when={props.description !== undefined}>
          <p class="page-desc">{props.description}</p>
        </Show>
      </div>
      <Show when={props.actions !== undefined}>
        <div class="page-actions">{props.actions}</div>
      </Show>
    </header>
  );
}
