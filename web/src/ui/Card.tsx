import type { JSX } from "solid-js";
import { Show } from "solid-js";

export interface CardProps {
  title?: string;
  class?: string;
  children?: JSX.Element;
}

export function Card(props: CardProps) {
  return (
    <section class={`card ${props.class ?? ""}`}>
      <Show when={props.title !== undefined}>
        <h2 class="card-title">{props.title}</h2>
      </Show>
      {props.children}
    </section>
  );
}
