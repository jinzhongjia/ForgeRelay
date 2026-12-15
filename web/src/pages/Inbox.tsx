import { createSignal, For, Match, onMount, Show, Switch } from "solid-js";
import { A } from "@solidjs/router";
import { api } from "../api/client";
import type { InboxItem } from "../../../src/panel/api/types";
import {
  Button,
  ErrorState,
  PageHeader,
  RelativeTime,
  StatusPill,
  Table,
  useToast,
} from "../ui";
import { buttonClass } from "../ui/Button";
import { errorMessage, seg, usePageTitle } from "./format";

export function InboxPage() {
  usePageTitle("未匹配");
  const toast = useToast();

  const [items, setItems] = createSignal<InboxItem[]>([]);
  const [nextCursor, setNextCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);

  const load = async (cursor: string | null, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setLoadError(null);
    try {
      const page = await api.inbox(cursor !== null ? { cursor } : {});
      setItems((current) => (append ? [...current, ...page.receipts] : page.receipts));
      setNextCursor(page.nextCursor);
    } catch (error) {
      const message = errorMessage(error, "未匹配列表加载失败");
      setLoadError(message);
      if (append) toast.error(message);
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  onMount(() => void load(null, false));

  return (
    <>
      <PageHeader
        title="未匹配"
        description="被丢弃（dropped）的回执及丢弃原因。点击链接会在模拟器中载入该回执的 payload，方便复现匹配问题。"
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
                    <span class="cell-stack">
                      <Show when={item.dropReason !== null} fallback={<span>—</span>}>
                        <StatusPill value={item.dropReason!} />
                      </Show>
                    </span>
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
