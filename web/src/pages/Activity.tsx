import { createSignal, For, Match, onMount, Show, Switch } from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { api } from "../api/client";
import type { RunSummary } from "../../../src/panel/api/types";
import {
  Button,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RelativeTime,
  RoutingSourcePill,
  Select,
  StatusPill,
  Table,
  useToast,
} from "../ui";
import { RUN_STATUSES, statusLabelFor } from "../ui/status";
import {
  createLastUpdated,
  errorMessage,
  paramText,
  repoRef,
  seg,
  shortId,
  usePageTitle,
} from "./format";
import { CopyButton } from "../ui/CopyButton";

function RunIdCell(props: { run: RunSummary }) {
  return (
    <span class="id-cell">
      <A href={`/activity/${seg(props.run.id)}`} title={props.run.id} class="mono">
        {shortId(props.run.id)}
      </A>
      <CopyButton text={props.run.id} iconOnly ariaLabel="复制完整 ID" />
    </span>
  );
}

export function ActivityPage() {
  usePageTitle("活动");
  const toast = useToast();
  const [searchParams] = useSearchParams();

  const [statusFilter, setStatusFilter] = createSignal(paramText(searchParams.status));
  const [repoFilter, setRepoFilter] = createSignal(paramText(searchParams.repo));

  const [items, setItems] = createSignal<RunSummary[]>([]);
  const [nextCursor, setNextCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [hasLoaded, setHasLoaded] = createSignal(false);
  const { updatedAt, markUpdated } = createLastUpdated();

  // `refresh` loads keep the current rows on screen: no skeleton, no
  // error state — the failure is rethrown to PageHeader (error toast)
  // and the previous items stay put. Success swaps in the first page
  // for the current filters.
  const load = async (cursor: string | null, append: boolean, opts?: { refresh?: boolean }) => {
    const isRefresh = opts?.refresh === true;
    if (append) setLoadingMore(true);
    else if (!isRefresh) setLoading(true);
    if (!isRefresh) setLoadError(null);
    try {
      const params: { status?: string; repo?: string; cursor?: string } = {};
      if (statusFilter() !== "") params.status = statusFilter();
      if (repoFilter().trim() !== "") params.repo = repoFilter().trim();
      if (cursor !== null) params.cursor = cursor;
      const page = await api.runs(params);
      setItems((current) => (append ? [...current, ...page.runs] : page.runs));
      setNextCursor(page.nextCursor);
      setHasLoaded(true);
      setLoadError(null);
      markUpdated();
    } catch (error) {
      const message = errorMessage(error, "运行列表加载失败");
      if (!isRefresh || !hasLoaded()) setLoadError(message);
      if (append) toast.error(message);
      if (isRefresh) throw error;
    } finally {
      // A refresh never raised `loading`, so it must not clear a
      // concurrent initial/filter load's skeleton either.
      if (!isRefresh) setLoading(false);
      setLoadingMore(false);
    }
  };

  onMount(() => void load(null, false));

  const handleRefresh = async () => {
    await load(null, false, { refresh: true });
  };

  const applyFilters = () => void load(null, false);
  const clearFilters = () => {
    setStatusFilter("");
    setRepoFilter("");
    void load(null, false);
  };

  return (
    <>
      <PageHeader
        title="活动"
        description="查看全部运行记录，可按状态与仓库筛选。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <form
        class="filter-bar"
        onSubmit={(event) => {
          event.preventDefault();
          applyFilters();
        }}
      >
        <div class="filter-status">
          <Field label="状态" id="activity-status">
            <Select
              id="activity-status"
              value={statusFilter()}
              onChange={(event) => setStatusFilter(event.currentTarget.value)}
            >
              <option value="">全部</option>
              <For each={RUN_STATUSES}>
                {(status) => (
                  <option value={status}>
                    {statusLabelFor(status)}（{status}）
                  </option>
                )}
              </For>
            </Select>
          </Field>
        </div>
        <div class="filter-repo">
          <Field label="仓库" id="activity-repo">
            <Input
              id="activity-repo"
              value={repoFilter()}
              placeholder="owner/repo"
              onInput={(event) => setRepoFilter(event.currentTarget.value)}
            />
          </Field>
        </div>
        <div class="filter-actions">
          <Button type="submit" variant="secondary">
            筛选
          </Button>
          <Button variant="ghost" onClick={clearFilters}>
            清除
          </Button>
        </div>
      </form>

      <Show when={loadError() !== null}>
        <ErrorState message={loadError()!} onRetry={() => void load(null, false)} />
      </Show>

      <Switch>
        <Match when={loading()}>
          <Table
            loading
            caption="运行列表"
            columns={[
              { label: "运行 ID" },
              { label: "状态" },
              { label: "触发器" },
              { label: "仓库 #编号" },
              { label: "设备" },
              { label: "路由来源" },
              { label: "创建时间" },
            ]}
          />
        </Match>
        <Match when={loading() === false && loadError() === null}>
          <Table
            caption="运行列表"
            empty={items().length === 0}
            emptyTitle="暂无运行记录"
            emptyDescription="调整筛选条件，或等待第一条触发运行产生。"
            columns={[
              { label: "运行 ID" },
              { label: "状态" },
              { label: "触发器" },
              { label: "仓库 #编号" },
              { label: "设备" },
              { label: "路由来源" },
              { label: "创建时间" },
            ]}
          >
            <For each={items()}>
              {(run) => (
                <tr>
                  <td>
                    <RunIdCell run={run} />
                  </td>
                  <td>
                    <Show
                      when={run.debounceUntil != null}
                      fallback={<StatusPill value={run.status} />}
                    >
                      <span class="cell-stack">
                        <span>等待推送稳定</span>
                        <span class="cell-sub">
                          预计开始：
                          <RelativeTime time={run.debounceUntil!} />
                        </span>
                      </span>
                    </Show>
                  </td>
                  <td>{run.triggerName}</td>
                  <td>{repoRef(run.repoFullName, run.itemNumber)}</td>
                  <td>{run.daemonSlug ?? run.environment ?? "—"}</td>
                  <td>
                    <Show when={run.routingSource} fallback={<span>—</span>}>
                      <RoutingSourcePill value={run.routingSource!} />
                    </Show>
                  </td>
                  <td>
                    <RelativeTime time={run.createdAt} />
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
