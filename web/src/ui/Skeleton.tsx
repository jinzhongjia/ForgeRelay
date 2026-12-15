import { For, Show } from "solid-js";

export interface SkeletonProps {
  rows?: number;
  block?: boolean;
  class?: string;
}

export function Skeleton(props: SkeletonProps) {
  return (
    <div class={`skeleton-rows ${props.class ?? ""}`} aria-hidden="true">
      <Show
        when={props.block === true}
        fallback={
          <For each={Array.from({ length: props.rows ?? 3 }, (_, i) => i)}>
            {() => <span class="skeleton skeleton-line" />}
          </For>
        }
      >
        <span class="skeleton skeleton-block" />
      </Show>
    </div>
  );
}
