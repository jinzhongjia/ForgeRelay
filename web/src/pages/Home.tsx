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
import { activityHref, clearActivityFilters, utcDayStart } from "./activityFilters";
import { errorCodeLabelFor } from "../ui/status";
import { useI18n } from "../i18n";
import { closeParenFor, openParenFor } from "../i18n/format";

function RunIdCell(props: { run: RunSummary }) {
  const { t } = useI18n();
  return (
    <span class="id-cell">
      <A href={`/activity/${seg(props.run.id)}`} title={props.run.id} class="mono">
        {shortId(props.run.id)}
      </A>
      <CopyButton text={props.run.id} iconOnly ariaLabel={t("common.copyFullId")} />
    </span>
  );
}

export function HomePage() {
  const { t, locale, formatNumber } = useI18n();
  usePageTitle(() => t("home.title"));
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
        title={t("home.title")}
        description={t("home.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <>
            <A href="/devices?pair=1" class={buttonClass({ variant: "primary" })}>
              <MonitorSmartphone size={16} />
              {t("home.pairDevice")}
            </A>
            <A href="/config/new" class={buttonClass({ variant: "secondary" })}>
              <SlidersHorizontal size={16} />
              {t("home.newConfig")}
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
            message={errorMessage(overview.error, t("home.overviewLoadFailed"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={overview() !== undefined}>
          <Show when={overview()}>
            {(data) => (
              <>
                <div class="stats-row">
                  <A href="/devices" class="stat-card">
                    <div class="stat-value">
                      {formatNumber(data().devicesOnline)}
                      <span class="muted"> / {formatNumber(data().devicesTotal)}</span>
                    </div>
                    <div class="stat-label">{t("home.devicesOnline")}</div>
                  </A>
                  <A
                    href={activityHref({
                      ...clearActivityFilters(),
                      status: "running",
                      from: utcDayStart(Date.now()),
                    })}
                    class="stat-card"
                  >
                    <div class="stat-value">{formatNumber(data().runningToday)}</div>
                    <div class="stat-label">{t("home.runningToday")}</div>
                  </A>
                  <A
                    href={activityHref({
                      ...clearActivityFilters(),
                      status: "queued,accepted",
                      from: utcDayStart(Date.now()),
                    })}
                    class="stat-card"
                  >
                    <div class="stat-value">{formatNumber(data().queuedToday)}</div>
                    <div class="stat-label">{t("home.queuedToday")}</div>
                  </A>
                  <A
                    href={activityHref({
                      ...clearActivityFilters(),
                      from: utcDayStart(Date.now()),
                    })}
                    class="stat-card"
                  >
                    <div class="stat-value">{formatNumber(data().todayRuns)}</div>
                    <div class="stat-label">{t("home.todayRuns")}</div>
                  </A>
                  <div class="stat-card">
                    <div class="stat-value">{formatNumber(data().unmatched7d)}</div>
                    <div class="stat-label">
                      {t("home.unmatched7dPrefix")}
                      {openParenFor(locale())}
                      <A href="/inbox">{t("home.view")}</A>
                      {closeParenFor(locale())}
                    </div>
                  </div>
                </div>
                <section class="stack">
                  <div class="section-head">
                    <h2 class="section-title">{t("home.recentRuns")}</h2>
                    <A href="/activity">{t("home.viewAllActivity")}</A>
                  </div>
                  <Table
                    caption={t("home.recentRuns")}
                    empty={data().recentRuns.length === 0}
                    emptyTitle={t("home.noRuns")}
                    emptyDescription={t("home.noRunsDescription")}
                    columns={[
                      { label: t("table.runId") },
                      { label: t("table.status") },
                      { label: t("table.trigger") },
                      { label: t("table.repoItem") },
                      { label: t("table.device") },
                      { label: t("table.routingSource") },
                      { label: t("table.createdAt") },
                    ]}
                  >
                    <For each={data().recentRuns}>
                      {(run) => (
                        <tr>
                          <td>
                            <RunIdCell run={run} />
                          </td>
                          <td>
                            <span class="cell-stack">
                              <StatusPill value={run.status} />
                              <Show when={run.error}>
                                <span class="cell-sub">{errorCodeLabelFor(run.error!, t)}</span>
                              </Show>
                            </span>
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
                    <h2 class="section-title">{t("home.recentUnmatched")}</h2>
                    <A href="/inbox">{t("home.viewAllUnmatched")}</A>
                  </div>
                  <Switch>
                    <Match when={inboxRes.loading && inboxRes.latest === undefined}>
                      <Table
                        loading
                        caption={t("home.recentUnmatched")}
                        columns={[
                          { label: t("table.event") },
                          { label: t("table.repository") },
                          { label: t("table.sender") },
                          { label: t("table.dropReason") },
                          { label: t("table.receivedAt") },
                          { label: t("table.actions") },
                        ]}
                      />
                    </Match>
                    <Match when={inboxRes.error !== undefined}>
                      <p class="muted">
                        {t("home.inboxLoadFailed")} <A href="/inbox">{t("home.inboxPage")}</A>
                      </p>
                    </Match>
                    <Match when={inboxRes() !== undefined}>
                      <Show when={inboxRes()}>
                        {(inbox) => (
                          <Table
                            caption={t("home.recentUnmatched")}
                            empty={inbox().receipts.length === 0}
                            emptyTitle={t("home.noUnmatched")}
                            emptyDescription={t("home.noUnmatchedDescription")}
                            columns={[
                              { label: t("table.event") },
                              { label: t("table.repository") },
                              { label: t("table.sender") },
                              { label: t("table.dropReason") },
                              { label: t("table.receivedAt") },
                              { label: t("table.actions") },
                            ]}
                          >
                            <For each={inbox().receipts}>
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
                                      {t("home.openInSimulator")}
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
