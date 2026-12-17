import type { JSX } from "solid-js";
import { createContext, createSignal, For, onCleanup, useContext } from "solid-js";
import { CircleCheck, CircleX, Info, X } from "lucide-solid";
import { useI18n } from "../i18n";
import { Button } from "./Button";

export type ToastKind = "success" | "error" | "info";

interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

export interface ToastApi {
  push: (message: string, kind?: ToastKind) => void;
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const noopToast: ToastApi = {
  push: () => undefined,
  success: () => undefined,
  error: () => undefined,
  info: () => undefined,
};

/** Toast hook; falls back to a no-op outside the provider (unit tests). */
export function useToast(): ToastApi {
  return useContext(ToastContext) ?? noopToast;
}

export function ToastProvider(props: { children: JSX.Element }) {
  const { t } = useI18n();
  const [toasts, setToasts] = createSignal<ToastItem[]>([]);
  let nextId = 1;
  const timers = new Map<number, number>();

  const dismiss = (id: number) => {
    setToasts((items) => items.filter((item) => item.id !== id));
    const timer = timers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.delete(id);
    }
  };

  const push = (message: string, kind: ToastKind = "success") => {
    const id = nextId;
    nextId += 1;
    setToasts((items) => [...items, { id, kind, message }]);
    const timer = window.setTimeout(() => dismiss(id), 4500);
    timers.set(id, timer);
  };

  const api: ToastApi = {
    push,
    success: (message) => push(message, "success"),
    error: (message) => push(message, "error"),
    info: (message) => push(message, "info"),
  };

  onCleanup(() => {
    for (const timer of timers.values()) window.clearTimeout(timer);
    timers.clear();
  });

  return (
    <ToastContext.Provider value={api}>
      {props.children}
      <div class="toast-stack" aria-live="polite">
        <For each={toasts()}>
          {(toast) => (
            <div
              class={`toast toast-${toast.kind}`}
              role={toast.kind === "error" ? "alert" : "status"}
            >
              <span class="toast-icon" aria-hidden="true">
                {toast.kind === "success" ? (
                  <CircleCheck size={16} />
                ) : toast.kind === "error" ? (
                  <CircleX size={16} />
                ) : (
                  <Info size={16} />
                )}
              </span>
              <span class="toast-message">{toast.message}</span>
              <Button
                variant="ghost"
                size="sm"
                ariaLabel={t("common.closeToast")}
                onClick={() => dismiss(toast.id)}
              >
                <X size={14} />
              </Button>
            </div>
          )}
        </For>
      </div>
    </ToastContext.Provider>
  );
}
