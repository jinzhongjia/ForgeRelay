import { createSignal, For, Match, onMount, Show, Switch } from "solid-js";
import { A } from "@solidjs/router";
import { api } from "../api/client";
import type { InboxItem } from "../../../src/panel/api/types";
import {
  Button,
  DropReasonPill,
  ErrorState,
  PageHeader,
  RelativeTime,
  Table,
  useToast,
} from "../ui";
import { buttonClass } from "../ui/Button";
import { createLastUpdated, errorMessage, seg, usePageTitle } from "./format";

export function InboxPage() {
  usePageTitle("未匹配");
  const toast = useToast();

  const [items, setItems] = createSignal<InboxItem[]>([]);
  const [nextCursor, setNextCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [hasLoaded, setHasLoaded] = createSignal(false);
  const { updatedAt, markUpdated } = createLastUpdated();

  // `refresh` loads keep the current rows on screen: no skeleton, no
  // error state — the failure is rethrown to PageHeader (error toast)
  // and the previous items stay put. Success swaps in the first page.
  const load = async (cursor: string | null, append: boolean, opts?: { refresh?: boolean }) => {
    const isRefresh = opts?.refresh === true;
    if (append) setLoadingMore(true);
    else if (!isRefresh) setLoading(true);
    if (!isRefresh) setLoadError(null);
    try {
      const page = await api.inbox(cursor !== null ? { cursor } : {});
      setItems((current) => (append ? [...current, ...page.receipts] : page.receipts));
      setNextCursor(page.nextCursor);
      setHasLoaded(true);
      setLoadError(null);
      markUpdated();
    } catch (error) {
      const message = errorMessage(error, "未匹配列表加载失败");
      if (!isRefresh || !hasLoaded()) setLoadError(message);
      if (append) toast.error(message);
      if (isRefresh) throw error;
    } finally {
      // A refresh never raised `loading`, so it must not clear a
      // concurrent initial load's skeleton either.
      if (!isRefresh) setLoading(false);
      setLoadingMore(false);
    }
  };

  onMount(() => void load(null, false));

  const handleRefresh = async () => {
    await load(null, false, { refresh: true });
  };

  return (
    <>
      <PageHeader
        title="未匹配"
        description="未匹配而被丢弃的回执，可在模拟器中打开复现。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Show when={loadError() !== null}>
        <ErrorState message={loadError()!} onRetry={() => void load(null, false)} />
      </Show>
      <Switch>
        <Match when={loading()}>
          <Table
            loading
            caption="未匹配回执"
            columns={[
              { label: "事件" },
              { label: "丢弃原因" },
              { label: "发送者" },
              { label: "仓库" },
              { label: "接收时间" },
              { label: "操作" },
            ]}
          />
        </Match>
        <Match when={loading() === false && loadError() === null}>
          <Table
            caption="未匹配回执"
            empty={items().length === 0}
            emptyTitle="暂无被丢弃的回执"
            emptyDescription="所有收到的事件都已匹配或正在处理；新的丢弃回执会出现在这里。"
            columns={[
              { label: "事件" },
              { label: "丢弃原因" },
              { label: "发送者" },
              { label: "仓库" },
              { label: "接收时间" },
              { label: "操作" },
            ]}
          >
            <For each={items()}>
              {(item) => (
                <tr>
                  <td>
                    {item.eventName}
                    {item.action !== null ? <span class="muted">（{item.action}）</span> : null}
                  </td>
                  <td>
                    <Show when={item.dropReason} fallback={<span>—</span>}>
                      <DropReasonPill value={item.dropReason!} />
                    </Show>
                  </td>
                  <td>{item.senderLogin ?? "—"}</td>
                  <td>{item.repositoryFullName ?? "—"}</td>
                  <td>
                    <RelativeTime time={item.receivedAt} />
                  </td>
                  <td>
                    <A
                      href={`/simulator?receipt_id=${seg(item.id)}`}
                      class={buttonClass({ variant: "secondary", size: "sm" })}
                    >
                      在模拟器中打开
                    </A>
                  </td>
                </tr>
              )}
            </For>
          </Table>
          <Show when={nextCursor() !== null}>
            <p>
              <Button
                variant="secondary"
                loading={loadingMore()}
                disabled={loadingMore()}
                onClick={() => void load(nextCursor(), true)}
              >
                加载更多
              </Button>
            </p>
          </Show>
        </Match>
      </Switch>
    </>
  );
}
