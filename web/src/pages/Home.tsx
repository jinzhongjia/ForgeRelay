import { createResource, For, Match, Show, Switch } from "solid-js";
import { A } from "@solidjs/router";
import { MonitorSmartphone, SlidersHorizontal } from "lucide-solid";
import { api } from "../api/client";
import type { RunSummary } from "../../../src/panel/api/types";
import { Card, EmptyState, ErrorState, PageHeader, RelativeTime, StatusPill, Table } from "../ui";
import { buttonClass } from "../ui/Button";
import { errorMessage, repoRef, seg, shortId, usePageTitle } from "./format";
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
  const [overview, { refetch }] = createResource(() => api.overview());

  return (
    <>
      <PageHeader
        title="首页"
        description="设备与最近运行的概览。所有数字统计自 Hub 数据库，点击卡片或链接可进入对应页面。"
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
        <Match when={overview.loading}>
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
          <ErrorState message={errorMessage(overview.error, "概览加载失败")} onRetry={() => void refetch()} />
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
                            <StatusPill value={run.status} />
                          </td>
                          <td>{run.triggerName}</td>
                          <td>{repoRef(run.repoFullName, run.itemNumber)}</td>
                          <td>{run.daemonSlug ?? run.environment ?? "—"}</td>
                          <td>{run.routingSource ?? "—"}</td>
                          <td>
                            <RelativeTime time={run.createdAt} />
                          </td>
                        </tr>
                      )}
                    </For>
                  </Table>
                </section>
                <Card title="快捷入口">
                  <p class="inline-flex">
                    <A href="/devices?pair=1" class={buttonClass({ variant: "secondary" })}>
                      配对新设备
                    </A>
                    <A href="/config/new" class={buttonClass({ variant: "secondary" })}>
                      新建配置
                    </A>
                    <A href="/simulator" class={buttonClass({ variant: "ghost" })}>
                      打开模拟器
                    </A>
                  </p>
                </Card>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
