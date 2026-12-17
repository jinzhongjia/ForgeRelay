import { createSignal, onCleanup, Show } from "solid-js";
import { Check, Copy } from "lucide-solid";
import { useI18n } from "../i18n";
import { Button } from "./Button";

export interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  iconOnly?: boolean;
  ariaLabel?: string;
}

/**
 * Copy-to-clipboard button with brief confirmation feedback. Clipboard
 * failures are swallowed (the field stays selectable); nothing is stored.
 */
export function CopyButton(props: CopyButtonProps) {
  const { t } = useI18n();
  const [copied, setCopied] = createSignal(false);
  let timer: number | undefined;

  onCleanup(() => {
    if (timer !== undefined) window.clearTimeout(timer);
  });

  const copy = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
        await navigator.clipboard.writeText(props.text);
      }
    } catch {
      return;
    }
    setCopied(true);
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(() => setCopied(false), 1800);
  };

  const label = () =>
    copied() ? (props.copiedLabel ?? t("action.copied")) : (props.label ?? t("action.copy"));

  return (
    <Button
      variant="ghost"
      size="sm"
      ariaLabel={props.ariaLabel ?? (props.iconOnly === true ? t("action.copy") : undefined)}
      title={props.iconOnly === true ? t("action.copy") : undefined}
      onClick={() => void copy()}
    >
      <Show when={copied()} fallback={<Copy size={14} />}>
        <Check size={14} />
      </Show>
      <Show when={props.iconOnly !== true}>
        <span aria-live="polite">{label()}</span>
      </Show>
    </Button>
  );
}
