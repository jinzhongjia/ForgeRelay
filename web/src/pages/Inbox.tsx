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
import { useI18n } from "../i18n";
import { closeParenFor, openParenFor } from "../i18n/format";
import { createLastUpdated, errorMessage, seg, usePageTitle } from "./format";

export function InboxPage() {
  const { t, locale } = useI18n();
  usePageTitle(() => t("inbox.title"));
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
      const message = errorMessage(error, t("inbox.loadFailed"), t);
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
        title={t("inbox.title")}
        description={t("inbox.description")}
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
            caption={t("inbox.receipts")}
            columns={[
              { label: t("table.event") },
              { label: t("table.dropReason") },
              { label: t("table.sender") },
              { label: t("table.repository") },
              { label: t("table.receivedAt") },
              { label: t("table.actions") },
            ]}
          />
        </Match>
        <Match when={loading() === false && loadError() === null}>
          <Table
            caption={t("inbox.receipts")}
            empty={items().length === 0}
            emptyTitle={t("inbox.emptyTitle")}
            emptyDescription={t("inbox.emptyDescription")}
            columns={[
              { label: t("table.event") },
              { label: t("table.dropReason") },
              { label: t("table.sender") },
              { label: t("table.repository") },
              { label: t("table.receivedAt") },
              { label: t("table.actions") },
            ]}
          >
            <For each={items()}>
              {(item) => (
                <tr>
                  <td>
                    {item.eventName}
                    {item.action !== null ? (
                      <span class="muted">
                        {openParenFor(locale())}
                        {item.action}
                        {closeParenFor(locale())}
                      </span>
                    ) : null}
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
                      {t("home.openInSimulator")}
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
                {t("common.loadMore")}
              </Button>
            </p>
          </Show>
        </Match>
      </Switch>
    </>
  );
}
