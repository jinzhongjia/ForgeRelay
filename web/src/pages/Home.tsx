import { createResource, For, Match, Show, Switch } from "solid-js";
import { A } from "@solidjs/router";
import { MonitorSmartphone, SlidersHorizontal } from "lucide-solid";
import { api } from "../api/client";
import type { RunSummary } from "../../../src/panel/api/types";
import {
  DropReasonPill,
  ErrorState,
  PageHeader,
  RelativeTime,
  RoutingSourcePill,
  StatusPill,
  Table,
} from "../ui";
import { buttonClass } from "../ui/Button";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  repoRef,
  seg,
  shortId,
  trackResourceUpdated,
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

export function HomePage() {
  usePageTitle("首页");
  const [overview, { refetch, mutate: mutateOverview }] = createResource(() => api.overview());
  const [inboxRes, { refetch: refetchInbox, mutate: mutateInbox }] = createResource(() =>
    api.inbox({ limit: 5 }),
  );
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(overview, markUpdated);

  // Manual refresh: fetch everything first and only swap the resources
  // in on success, so the previous stats/tables stay on screen while
  // refetching and survive a failed refresh (the error propagates to
  // PageHeader, which toasts it).
  const handleRefresh = async () => {
    const [overviewData, inboxData] = await Promise.all([
      hasResourceData(overview) ? api.overview() : refetchOrThrow(overview, refetch),
      hasResourceData(inboxRes) ? api.inbox({ limit: 5 }) : refetchOrThrow(inboxRes, refetchInbox),
    ]);
    mutateOverview(overviewData);
    mutateInbox(inboxData);
    markUpdated();
  };

  return (
    <>
      <PageHeader
        title="首页"
        description="设备与最近运行概览。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <>
            <A href="/devices?pair=1" class={buttonClass({ variant: "primary" })}>
              <MonitorSmartphone size={16} />
              配对新设备
            </A>
            <A href="/config/new" class={buttonClass({ variant: "secondary" })}>
              <SlidersHorizontal size={16} />
              新建配置
            </A>
          </>
        }
      />
      <Switch>
        <Match when={overview.loading && overview.latest === undefined}>
          <div class="stats-row" aria-hidden="true">
            <For each={[0, 1, 2, 3, 4]}>
              {() => (
                <div class="stat-card">
                  <span class="skeleton skeleton-line" />
                </div>
              )}
            </For>
          </div>
        </Match>
        <Match when={overview.error !== undefined}>
          <ErrorState
            message={errorMessage(overview.error, "概览加载失败")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={overview() !== undefined}>
          <Show when={overview()}>
            {(data) => (
              <>
                <div class="stats-row">
                  <div class="stat-card">
                    <div class="stat-value">
                      {data().devicesOnline}
                      <span class="muted"> / {data().devicesTotal}</span>
                    </div>
                    <div class="stat-label">设备在线 / 总数</div>
                  </div>
                  <div class="stat-card">
                    <div class="stat-value">{data().runningToday}</div>
                    <div class="stat-label">今日运行中</div>
                  </div>
                  <div class="stat-card">
                    <div class="stat-value">{data().queuedToday}</div>
                    <div class="stat-label">今日排队中</div>
                  </div>
                  <div class="stat-card">
                    <div class="stat-value">{data().todayRuns}</div>
                    <div class="stat-label">今日运行总数</div>
                  </div>
                  <div class="stat-card">
                    <div class="stat-value">{data().unmatched7d}</div>
                    <div class="stat-label">
                      近 7 天未匹配回执（<A href="/inbox">查看</A>）
                    </div>
                  </div>
                </div>
                <section class="stack">
                  <div class="section-head">
                    <h2 class="section-title">最近运行</h2>
                    <A href="/activity">查看全部活动</A>
                  </div>
                  <Table
                    caption="最近运行"
                    empty={data().recentRuns.length === 0}
                    emptyTitle="暂无运行记录"
                    emptyDescription="产生第一条触发运行后会显示在这里。"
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
                    <For each={data().recentRuns}>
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
                </section>
                <section class="stack">
                  <div class="section-head">
                    <h2 class="section-title">最近未匹配</h2>
                    <A href="/inbox">查看全部未匹配</A>
                  </div>
                  <Switch>
                    <Match when={inboxRes.loading && inboxRes.latest === undefined}>
                      <Table
                        loading
                        caption="最近未匹配"
                        columns={[
                          { label: "事件" },
                          { label: "仓库" },
                          { label: "发送者" },
                          { label: "丢弃原因" },
                          { label: "接收时间" },
                          { label: "操作" },
                        ]}
                      />
                    </Match>
                    <Match when={inboxRes.error !== undefined}>
                      <p class="muted">
                        未匹配列表加载失败，可前往<A href="/inbox">未匹配页</A>查看。
                      </p>
                    </Match>
                    <Match when={inboxRes() !== undefined}>
                      <Show when={inboxRes()}>
                        {(inbox) => (
                          <Table
                            caption="最近未匹配"
                            empty={inbox().receipts.length === 0}
                            emptyTitle="暂无未匹配回执"
                            emptyDescription="所有收到的事件都已匹配或正在处理。"
                            columns={[
                              { label: "事件" },
                              { label: "仓库" },
                              { label: "发送者" },
                              { label: "丢弃原因" },
                              { label: "接收时间" },
                              { label: "操作" },
                            ]}
                          >
                            <For each={inbox().receipts}>
                              {(item) => (
                                <tr>
                                  <td>
                                    {item.eventName}
                                    {item.action !== null ? (
                                      <span class="muted">（{item.action}）</span>
                                    ) : null}
                                  </td>
                                  <td>{item.repositoryFullName ?? "—"}</td>
                                  <td>{item.senderLogin ?? "—"}</td>
                                  <td>
                                    <Show when={item.dropReason} fallback={<span>—</span>}>
                                      <DropReasonPill value={item.dropReason!} />
                                    </Show>
                                  </td>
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
                        )}
                      </Show>
                    </Match>
                  </Switch>
                </section>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
