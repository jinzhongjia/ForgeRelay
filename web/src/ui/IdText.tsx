import { useI18n } from "../i18n";
import { CopyButton } from "./CopyButton";

/** Middle-truncate a long identifier: head + ellipsis + tail. */
export function truncateMiddle(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

export interface IdTextProps {
  value: string;
  head?: number;
  tail?: number;
  class?: string;
}

/** Monospace identifier, middle-truncated, full value on hover, copy button. */
export function IdText(props: IdTextProps) {
  const { t } = useI18n();
  const display = () => truncateMiddle(props.value, props.head ?? 8, props.tail ?? 6);
  return (
    <span class={`id-text ${props.class ?? ""}`} title={props.value}>
      <span class="id-text-main">{display()}</span>
      <CopyButton text={props.value} iconOnly ariaLabel={t("common.copyFullId")} />
    </span>
  );
}
