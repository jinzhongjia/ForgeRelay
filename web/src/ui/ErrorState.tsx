import { Show } from "solid-js";
import { OctagonX, RefreshCw } from "lucide-solid";
import { useI18n } from "../i18n";
import { Button } from "./Button";

export interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState(props: ErrorStateProps) {
  const { t } = useI18n();
  return (
    <div class="error-state" role="alert">
      <span class="error-state-icon" aria-hidden="true">
        <OctagonX size={28} />
      </span>
      <p class="error-state-title">{props.title ?? t("error.loadFailed")}</p>
      <p class="error-state-message">{props.message}</p>
      <Show when={props.onRetry !== undefined}>
        <div class="error-state-action">
          <Button variant="secondary" onClick={() => props.onRetry?.()}>
            <RefreshCw size={14} />
            {props.retryLabel ?? t("action.retry")}
          </Button>
        </div>
      </Show>
    </div>
  );
}
