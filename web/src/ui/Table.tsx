import type { JSX } from "solid-js";
import { For, Match, Show, Switch } from "solid-js";
import { useI18n } from "../i18n";
import { EmptyState } from "./EmptyState";

export interface TableColumn {
  label: string;
  align?: "left" | "center" | "right";
  class?: string;
}

export interface TableProps {
  columns: TableColumn[];
  loading?: boolean;
  empty?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyAction?: JSX.Element;
  caption?: string;
  children?: JSX.Element;
}

function alignClass(column: TableColumn): string {
  if (column.align === "right") return "num";
  return "";
}

/**
 * Table shell with sticky header (CSS), zebra/hover rows, a skeleton
 * loading state, and a single empty-state row.
 */
export function Table(props: TableProps) {
  const { t } = useI18n();
  const colCount = () => Math.max(1, props.columns.length);
  return (
    <div class="table-wrap">
      <table class="table">
        <Show when={props.caption !== undefined}>
          <caption class="sr-only">{props.caption}</caption>
        </Show>
        <thead>
          <tr>
            <For each={props.columns}>
              {(column) => (
                <th class={`${alignClass(column)} ${column.class ?? ""}`}>{column.label}</th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <Switch>
            <Match when={props.loading === true}>
              <For each={[0, 1, 2]}>
                {() => (
                  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: skeleton rows contain nothing focusable
                  <tr aria-hidden="true">
                    <For each={props.columns}>
                      {() => (
                        <td>
                          <span class="skeleton skeleton-line" />
                        </td>
                      )}
                    </For>
                  </tr>
                )}
              </For>
            </Match>
            <Match when={props.empty === true}>
              <tr>
                <td colspan={colCount()}>
                  <EmptyState
                    compact
                    title={props.emptyTitle ?? t("common.emptyData")}
                    description={props.emptyDescription}
                    action={props.emptyAction}
                  />
                </td>
              </tr>
            </Match>
            <Match when={true}>{props.children}</Match>
          </Switch>
        </tbody>
      </table>
    </div>
  );
}
