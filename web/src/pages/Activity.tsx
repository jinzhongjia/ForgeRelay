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

export function ActivityPage() {
  const { t, locale } = useI18n();
  usePageTitle(() => t("activity.title"));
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
      const message = errorMessage(error, t("activity.loadFailed"), t);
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
        title={t("activity.title")}
        description={t("activity.description")}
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
          <Field label={t("table.status")} id="activity-status">
            <Select
              id="activity-status"
              value={statusFilter()}
              onChange={(event) => setStatusFilter(event.currentTarget.value)}
            >
              <option value="">{t("common.all")}</option>
              <For each={RUN_STATUSES}>
                {(status) => (
                  <option value={status}>
                    {statusLabelFor(status, t)}
                    {openParenFor(locale())}
                    {status}
                    {closeParenFor(locale())}
                  </option>
                )}
              </For>
            </Select>
          </Field>
        </div>
        <div class="filter-repo">
          <Field label={t("table.repository")} id="activity-repo">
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
            {t("common.filter")}
          </Button>
          <Button variant="ghost" onClick={clearFilters}>
            {t("common.clear")}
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
            caption={t("activity.runList")}
            columns={[
              { label: t("table.runId") },
              { label: t("table.status") },
              { label: t("table.trigger") },
              { label: t("table.repoItem") },
              { label: t("table.device") },
              { label: t("table.routingSource") },
              { label: t("table.createdAt") },
            ]}
          />
        </Match>
        <Match when={loading() === false && loadError() === null}>
          <Table
            caption={t("activity.runList")}
            empty={items().length === 0}
            emptyTitle={t("home.noRuns")}
            emptyDescription={t("activity.emptyDescription")}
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
                        <span>{t("devices.waitingForPush")}</span>
                        <span class="cell-sub">
                          {t("devices.expectedStart")}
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
                {t("common.loadMore")}
              </Button>
            </p>
          </Show>
        </Match>
      </Switch>
    </>
  );
}
