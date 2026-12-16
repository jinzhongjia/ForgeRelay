import type { JSX } from "solid-js";
import { createSignal, Show } from "solid-js";
import { RotateCw } from "lucide-solid";
import { Button } from "./Button";
import { RelativeTime } from "./RelativeTime";
import { useToast } from "./Toast";

export interface PageHeaderProps {
  title: string;
  description?: string;
  actions?: JSX.Element;
  /**
   * When set, a "刷新" button is rendered at the start of the header
   * actions. It is disabled (and the icon spins) while the returned
   * promise is pending; a rejection keeps the page's previous data and
   * surfaces as an error toast here, so handlers should throw on failure
   * instead of swallowing the error.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: sync handlers return void
  onRefresh?: () => Promise<unknown> | void;
  /**
   * When the page's data was last successfully loaded (epoch ms), shown
   * as "更新于 <RelativeTime>" next to the refresh button. Pages that
   * track this themselves pass it in; when omitted, the header records
   * the time of its own mount and of each successful manual refresh.
   */
  updatedAt?: number | null;
}

export function PageHeader(props: PageHeaderProps) {
  const toast = useToast();
  const [refreshing, setRefreshing] = createSignal(false);
  const [internalUpdatedAt, setInternalUpdatedAt] = createSignal<number | null>(Date.now());

  const updatedAt = () => (props.updatedAt !== undefined ? props.updatedAt : internalUpdatedAt());

  const handleRefresh = async () => {
    if (props.onRefresh === undefined || refreshing()) return;
    setRefreshing(true);
    try {
      await props.onRefresh();
      if (props.updatedAt === undefined) setInternalUpdatedAt(Date.now());
    } catch (error) {
      const message = error instanceof Error && error.message !== "" ? error.message : "未知错误";
      toast.error(`刷新失败：${message}`);
    } finally {
      setRefreshing(false);
    }
  };

  const hasActions = () => props.actions !== undefined || props.onRefresh !== undefined;

  return (
    <header class="page-header">
      <div>
        <h1>{props.title}</h1>
        <Show when={props.description !== undefined}>
          <p class="page-desc">{props.description}</p>
        </Show>
      </div>
      <Show when={hasActions()}>
        <div class="page-actions">
          <Show when={props.onRefresh !== undefined}>
            <Button
              variant="secondary"
              disabled={refreshing()}
              ariaBusy={refreshing()}
              title="重新加载本页数据"
              onClick={() => void handleRefresh()}
            >
              <RotateCw
                size={16}
                class={refreshing() ? "refresh-icon refresh-icon-spin" : "refresh-icon"}
                aria-hidden="true"
              />
              刷新
            </Button>
            <Show when={updatedAt() ?? undefined}>
              {(ts) => (
                <span class="muted page-refresh-updated">
                  更新于 <RelativeTime time={ts()} />
                </span>
              )}
            </Show>
          </Show>
          {props.actions}
        </div>
      </Show>
    </header>
  );
}
