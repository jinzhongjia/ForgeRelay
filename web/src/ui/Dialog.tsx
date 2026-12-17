import type { JSX } from "solid-js";
import { createEffect, on, onCleanup, Show } from "solid-js";
import { X } from "lucide-solid";
import { useI18n } from "../i18n";
import { Button } from "./Button";

export interface DialogProps {
  open: boolean;
  title: string;
  description?: string;
  wide?: boolean;
  onClose: () => void;
  children?: JSX.Element;
  footer?: JSX.Element;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog: Escape closes, Tab is trapped inside the panel, focus is
 * restored to the previously focused element on close. Rendering is via
 * text/element nodes only.
 */
export function Dialog(props: DialogProps) {
  const { t } = useI18n();
  let panelRef: HTMLDivElement | undefined;
  let restoreTo: Element | null = null;

  const focusables = (): HTMLElement[] => {
    if (panelRef === undefined) return [];
    return Array.from(panelRef.querySelectorAll<HTMLElement>(FOCUSABLE));
  };

  createEffect(
    on(
      () => props.open,
      (isOpen) => {
        if (!isOpen || panelRef === undefined) return;
        restoreTo = document.activeElement;
        const targets = focusables();
        const first = targets[0];
        if (first !== undefined) first.focus();
      },
    ),
  );

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      props.onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const targets = focusables();
    if (targets.length === 0) return;
    const first = targets[0]!;
    const last = targets[targets.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  onCleanup(() => {
    if (restoreTo instanceof HTMLElement) restoreTo.focus();
  });

  return (
    <Show when={props.open}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop click is a mouse shortcut; Escape closes for keyboard users */}
      <div
        class="dialog-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) props.onClose();
        }}
      >
        <div
          ref={panelRef}
          class={`dialog-panel ${props.wide === true ? "dialog-panel-wide" : ""}`}
          role="dialog"
          aria-modal="true"
          aria-label={props.title}
          onKeyDown={onKeyDown}
        >
          <div class="dialog-header">
            <div>
              <h2 class="dialog-title">{props.title}</h2>
              <Show when={props.description !== undefined}>
                <p class="dialog-desc">{props.description}</p>
              </Show>
            </div>
            <Button
              variant="ghost"
              size="sm"
              ariaLabel={t("common.closeDialog")}
              class="dialog-close"
              onClick={() => props.onClose()}
            >
              <X size={16} />
            </Button>
          </div>
          <div class="dialog-body">{props.children}</div>
          <Show when={props.footer !== undefined}>
            <div class="dialog-footer">{props.footer}</div>
          </Show>
        </div>
      </div>
    </Show>
  );
}
