import { Show } from "solid-js";
import { OctagonX, RefreshCw } from "lucide-solid";
import { Button } from "./Button";

export interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState(props: ErrorStateProps) {
  return (
    <div class="error-state" role="alert">
      <span class="error-state-icon" aria-hidden="true">
        <OctagonX size={28} />
      </span>
      <p class="error-state-title">{props.title ?? "加载失败"}</p>
      <p class="error-state-message">{props.message}</p>
      <Show when={props.onRetry !== undefined}>
        <div class="error-state-action">
          <Button variant="secondary" onClick={() => props.onRetry?.()}>
            <RefreshCw size={14} />
            {props.retryLabel ?? "重试"}
          </Button>
        </div>
      </Show>
    </div>
  );
}
