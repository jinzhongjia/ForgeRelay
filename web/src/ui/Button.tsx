import type { JSX } from "solid-js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  /** Busy state without the loading spinner (e.g. a spinning icon). */
  ariaBusy?: boolean;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  onClick?: (event: MouseEvent) => void;
  id?: string;
  title?: string;
  ariaLabel?: string;
  class?: string;
  children?: JSX.Element;
}

export function buttonClass(props: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  class?: string;
}): string {
  const variant = props.variant ?? "primary";
  const size = props.size ?? "md";
  const parts = ["btn"];
  if (variant !== "primary") parts.push(`btn-${variant}`);
  if (size !== "md") parts.push(`btn-${size}`);
  if (props.class) parts.push(props.class);
  return parts.join(" ");
}

export function Button(props: ButtonProps) {
  return (
    <button
      id={props.id}
      title={props.title}
      aria-label={props.ariaLabel}
      aria-busy={props.loading === true || props.ariaBusy === true ? true : undefined}
      type={props.type ?? "button"}
      class={buttonClass(props)}
      disabled={props.disabled === true || props.loading === true}
      onClick={(event) => props.onClick?.(event)}
    >
      {props.loading === true ? <span class="btn-spinner" aria-hidden="true" /> : null}
      {props.children}
    </button>
  );
}
