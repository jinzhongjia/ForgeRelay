import type { Component, JSX } from "solid-js";
import { Show } from "solid-js";
import { Info } from "lucide-solid";

export interface EmptyStateProps {
  icon?: Component<{ class?: string; size?: number }>;
  title: string;
  description?: string;
  action?: JSX.Element;
  compact?: boolean;
}

export function EmptyState(props: EmptyStateProps) {
  const Icon = props.icon ?? Info;
  return (
    <div class={`empty-state ${props.compact === true ? "empty-state-compact" : ""}`}>
      <span class="empty-state-icon" aria-hidden="true">
        <Icon size={28} />
      </span>
      <p class="empty-state-title">{props.title}</p>
      <Show when={props.description !== undefined}>
        <p class="empty-state-desc">{props.description}</p>
      </Show>
      <Show when={props.action !== undefined}>
        <div class="empty-state-action">{props.action}</div>
      </Show>
    </div>
  );
}
