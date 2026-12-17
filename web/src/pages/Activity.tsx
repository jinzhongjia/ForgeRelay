import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { A, useLocation, useNavigate } from "@solidjs/router";
import { api } from "../api/client";
import type { RunFiltersResponse, RunSummary } from "../../../src/panel/api/types";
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
import { RUN_ERROR_CODES, RUN_STATUSES, errorCodeLabelFor, statusLabelFor } from "../ui/status";
import { createLastUpdated, errorMessage, repoRef, seg, shortId, usePageTitle } from "./format";
import {
  ACTIVITY_RANGES,
  activityQueryString,
  applyActivityFilterPatch,
  clearActivityFilters,
  hasActiveActivityFilters,
  parseActivityFilters,
  type ActivityFilters,
  type ActivityRange,
} from "./activityFilters";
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

function sortedOptions(values: readonly string[], selected: string): string[] {
  const set = new Set(values);
  if (selected !== "") set.add(selected);
  return [...set].sort((a, b) => a.localeCompare(b));
}

const EVENT_FILTER_OPTIONS = [
  "schedule.tick",
  "issue_comment",
  "issues",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "workflow_run",
  "webhook.received",
  "installation",
  "installation_repositories",
] as const;

function eventFilterLabel(eventName: string, t: (key: "event.schedule.tick") => string): string {
  return eventName === "schedule.tick" ? t("event.schedule.tick") : eventName;
}

function hasAdvancedFilters(filters: ActivityFilters): boolean {
  return (
    filters.trigger !== "" ||
    filters.daemon !== "" ||
    filters.reason !== "" ||
    (filters.event ?? "") !== "" ||
    filters.q !== ""
  );
}

export function ActivityPage() {
  const { t, locale, formatDateTime } = useI18n();
  usePageTitle(() => t("activity.title"));
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();

  // The URL query is the single source of truth for filters; the cursor is
  // transient component state and is never written into the URL.
  const filters = createMemo(() => parseActivityFilters(new URLSearchParams(location.search)));
  const initial = filters();
  const [repoInput, setRepoInput] = createSignal(initial.repo);
  const [qInput, setQInput] = createSignal(initial.q);
  const [filterOptions, setFilterOptions] = createSignal<RunFiltersResponse>({
    triggers: [],
    repos: [],
    daemons: [],
  });

  const [items, setItems] = createSignal<RunSummary[]>([]);
  const [nextCursor, setNextCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [hasLoaded, setHasLoaded] = createSignal(false);
  const { updatedAt, markUpdated } = createLastUpdated();

  let requestSeq = 0;
  let filtersAlive = true;
  let repoTimer: number | undefined;
  let qTimer: number | undefined;
  let ownTargetSearch: string | null = null;

  const clearTextTimers = () => {
    if (repoTimer !== undefined) {
      window.clearTimeout(repoTimer);
      repoTimer = undefined;
    }
    if (qTimer !== undefined) {
      window.clearTimeout(qTimer);
      qTimer = undefined;
    }
  };

  onCleanup(() => {
    clearTextTimers();
    requestSeq += 1;
    filtersAlive = false;
  });

  // Typed text replaces the history entry; a deliberate choice (select,
  // clear) adds one so Back returns to the previous filters.
  const navigateWith = (next: ActivityFilters, replace = true) => {
    const query = activityQueryString(next);
    const search = query === "" ? "" : `?${query}`;
    ownTargetSearch = search;
    navigate(`/activity${search}`, { replace, scroll: false });
  };

  const updateFilters = (patch: Partial<ActivityFilters>) => {
    clearTextTimers();
    // Selects apply immediately; any typed-but-not-yet-debounced text is
    // carried along so changing a select never discards pending input.
    const textPatch: Partial<ActivityFilters> = {};
    if (repoInput().trim() !== filters().repo) textPatch.repo = repoInput().trim();
    if (qInput().trim() !== filters().q) textPatch.q = qInput().trim().slice(0, 100);
    navigateWith(applyActivityFilterPatch(filters(), { ...textPatch, ...patch }), false);
  };

  const commitRepo = (value: string) => {
    if (repoTimer !== undefined) {
      window.clearTimeout(repoTimer);
      repoTimer = undefined;
    }
    const trimmed = value.trim();
    const next = applyActivityFilterPatch(filters(), { repo: trimmed });
    if (activityQueryString(next) !== activityQueryString(filters())) navigateWith(next);
  };

  const commitQ = (value: string) => {
    if (qTimer !== undefined) {
      window.clearTimeout(qTimer);
      qTimer = undefined;
    }
    const trimmed = value.trim().slice(0, 100);
    const next = applyActivityFilterPatch(filters(), { q: trimmed });
    if (activityQueryString(next) !== activityQueryString(filters())) navigateWith(next);
  };

  const onRepoInput = (value: string) => {
    setRepoInput(value);
    if (repoTimer !== undefined) window.clearTimeout(repoTimer);
    repoTimer = window.setTimeout(() => {
      repoTimer = undefined;
      commitRepo(value);
    }, 400);
  };

  const onQInput = (value: string) => {
    setQInput(value);
    if (qTimer !== undefined) window.clearTimeout(qTimer);
    qTimer = window.setTimeout(() => {
      qTimer = undefined;
      commitQ(value);
    }, 400);
  };

  const applyTextFilters = () => {
    clearTextTimers();
    const next = applyActivityFilterPatch(filters(), {
      repo: repoInput().trim(),
      q: qInput().trim().slice(0, 100),
    });
    navigateWith(next);
  };

  const clearFilters = () => {
    clearTextTimers();
    setRepoInput("");
    setQInput("");
    navigateWith(clearActivityFilters(), false);
  };

  // Back/forward or an externally changed URL resets local inputs and
  // cancels pending debounce timers; our own replace navigations keep
  // unrelated timers alive.
  createEffect(
    on(
      () => location.search,
      (search) => {
        const currentSearch = search === "" || search.startsWith("?") ? search : `?${search}`;
        if (ownTargetSearch !== null && ownTargetSearch === currentSearch) {
          ownTargetSearch = null;
          return;
        }
        ownTargetSearch = null;
        clearTextTimers();
        const current = filters();
        setRepoInput(current.repo);
        setQInput(current.q);
      },
      { defer: true },
    ),
  );

  onMount(() => {
    api
      .runsFilters()
      .then((options) => {
        if (filtersAlive) setFilterOptions(options);
      })
      .catch(() => {
        // Dropdown suggestions are optional; filters typed in the URL still work.
      });
  });

  // `refresh` loads keep the current rows on screen: no skeleton, no
  // error state — the failure is rethrown to PageHeader (error toast)
  // and the previous items stay put. Success swaps in the first page
  // for the current filters.
  const load = async (cursor: string | null, append: boolean, opts?: { refresh?: boolean }) => {
    const isRefresh = opts?.refresh === true;
    const seq = ++requestSeq;
    const requested = filters();
    const requestedQuery = activityQueryString(requested);
    if (append) setLoadingMore(true);
    else {
      setLoadingMore(false);
      if (!isRefresh) setLoading(true);
    }
    if (!isRefresh) setLoadError(null);
    try {
      const params: Parameters<typeof api.runs>[0] = {};
      if (requested.status !== "") params.status = requested.status;
      if (requested.repo !== "") params.repo = requested.repo;
      if (requested.range !== "") params.range = requested.range;
      if (requested.from !== null) params.from = requested.from;
      if (requested.to !== null) params.to = requested.to;
      if (requested.trigger !== "") params.trigger = requested.trigger;
      if (requested.daemon !== "") params.daemon = requested.daemon;
      if (requested.reason !== "") params.reason = requested.reason;
      if (requested.event !== "") params.event = requested.event;
      if (requested.q !== "") params.q = requested.q;
      if (cursor !== null) params.cursor = cursor;
      const page = await api.runs(params);
      // Newer request wins: ignore stale initial/load-more responses, and
      // never accept a response whose filters are no longer current.
      if (seq !== requestSeq || requestedQuery !== activityQueryString(filters())) return;
      setItems((current) => (append ? [...current, ...page.runs] : page.runs));
      setNextCursor(page.nextCursor);
      setHasLoaded(true);
      setLoadError(null);
      markUpdated();
    } catch (error) {
      if (seq !== requestSeq || requestedQuery !== activityQueryString(filters())) return;
      const message = errorMessage(error, t("activity.loadFailed"), t);
      // A refresh that replaced a pending load has no valid rows to keep.
      if (!isRefresh || !hasLoaded() || loading()) setLoadError(message);
      if (append) toast.error(message);
      if (isRefresh) throw error;
    } finally {
      // The newest request settles every indicator: it also replaced any
      // pending load, whose own response is ignored.
      if (seq === requestSeq) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  createEffect(
    on(filters, () => {
      // Filter changes always reload from the first page (cursor reset).
      void load(null, false);
    }),
  );

  const handleRefresh = async () => {
    await load(null, false, { refresh: true });
  };

  const activeFilters = () => hasActiveActivityFilters(filters());
  const customRange = () => filters().from !== null || filters().to !== null;
  const rangeValue = () => (customRange() ? "__custom" : filters().range);
  const combinedStatusLabel = () =>
    filters()
      .status.split(",")
      .map((status) => statusLabelFor(status, t))
      .join(" / ");
  const triggerOptions = () => sortedOptions(filterOptions().triggers, filters().trigger);
  const daemonOptions = () => sortedOptions(filterOptions().daemons, filters().daemon);
  const reasonOptions = () => sortedOptions(RUN_ERROR_CODES, filters().reason);
  const eventOptions = () => sortedOptions(EVENT_FILTER_OPTIONS, filters().event);
  const copyLink = () => {
    const query = activityQueryString(filters());
    const origin =
      typeof window !== "undefined" && typeof window.location?.origin === "string"
        ? window.location.origin
        : "";
    const base =
      origin === "" || origin === "null" ? "/panel/activity" : `${origin}/panel/activity`;
    return `${base}${query === "" ? "" : `?${query}`}`;
  };

  return (
    <>
      <PageHeader
        title={t("activity.title")}
        description={t("activity.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={<CopyButton text={copyLink()} label={t("activity.copyLink")} />}
      />
      <form
        class="filter-bar"
        onSubmit={(event) => {
          event.preventDefault();
          applyTextFilters();
        }}
      >
        <div class="filter-status">
          <Field label={t("table.status")} id="activity-status">
            <Select
              id="activity-status"
              value={filters().status}
              onChange={(event) => updateFilters({ status: event.currentTarget.value })}
            >
              <option value="">{t("common.all")}</option>
              <Show when={filters().status.includes(",")}>
                <option value={filters().status}>
                  {combinedStatusLabel()}
                  {openParenFor(locale())}
                  {filters().status}
                  {closeParenFor(locale())}
                </option>
              </Show>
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
        <div class="filter-range">
          <Field label={t("activity.timeRange")} id="activity-range">
            <Select
              id="activity-range"
              value={rangeValue()}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === "__custom") return;
                updateFilters({
                  range: value === "" ? "" : (value as ActivityRange),
                  from: null,
                  to: null,
                });
              }}
            >
              <option value="">{t("activity.allTime")}</option>
              <For each={ACTIVITY_RANGES}>
                {(range) => (
                  <option value={range}>
                    {t(
                      range === "24h"
                        ? "activity.range24h"
                        : range === "7d"
                          ? "activity.range7d"
                          : "activity.range30d",
                    )}
                  </option>
                )}
              </For>
              <Show when={customRange()}>
                <option value="__custom">{t("activity.customRange")}</option>
              </Show>
            </Select>
          </Field>
        </div>
        <div class="filter-repo">
          <Field label={t("table.repository")} id="activity-repo">
            <Input
              id="activity-repo"
              value={repoInput()}
              placeholder="owner/repo"
              maxLength={200}
              onInput={(event) => onRepoInput(event.currentTarget.value)}
            />
          </Field>
        </div>
        <details class="raw-json filter-more" open={hasAdvancedFilters(filters())}>
          <summary>{t("activity.moreFilters")}</summary>
          <div class="filter-more-grid">
            <Field label={t("activity.trigger")} id="activity-trigger">
              <Select
                id="activity-trigger"
                value={filters().trigger}
                onChange={(event) => updateFilters({ trigger: event.currentTarget.value })}
              >
                <option value="">{t("common.all")}</option>
                <For each={triggerOptions()}>
                  {(trigger) => <option value={trigger}>{trigger}</option>}
                </For>
              </Select>
            </Field>
            <Field label={t("activity.device")} id="activity-daemon">
              <Select
                id="activity-daemon"
                value={filters().daemon}
                onChange={(event) => updateFilters({ daemon: event.currentTarget.value })}
              >
                <option value="">{t("common.all")}</option>
                <For each={daemonOptions()}>
                  {(daemon) => <option value={daemon}>{daemon}</option>}
                </For>
              </Select>
            </Field>
            <Field label={t("activity.reason")} id="activity-reason">
              <Select
                id="activity-reason"
                value={filters().reason}
                onChange={(event) => updateFilters({ reason: event.currentTarget.value })}
              >
                <option value="">{t("common.all")}</option>
                <For each={reasonOptions()}>
                  {(reason) => <option value={reason}>{errorCodeLabelFor(reason, t)}</option>}
                </For>
              </Select>
            </Field>
            <Field label={t("activity.event")} id="activity-event">
              <Select
                id="activity-event"
                value={filters().event}
                onChange={(event) => updateFilters({ event: event.currentTarget.value })}
              >
                <option value="">{t("common.all")}</option>
                <For each={eventOptions()}>
                  {(eventName) => (
                    <option value={eventName}>{eventFilterLabel(eventName, t)}</option>
                  )}
                </For>
              </Select>
            </Field>
            <Field label={t("activity.search")} id="activity-q">
              <Input
                id="activity-q"
                value={qInput()}
                placeholder={t("activity.searchPlaceholder")}
                maxLength={100}
                onInput={(event) => onQInput(event.currentTarget.value)}
              />
            </Field>
          </div>
        </details>
        <div class="filter-actions">
          <Button type="submit" variant="secondary">
            {t("common.filter")}
          </Button>
          <Show when={activeFilters()}>
            <Button variant="ghost" onClick={clearFilters}>
              {t("common.clear")}
            </Button>
          </Show>
        </div>
      </form>
      <Show when={filters().from !== null || filters().to !== null}>
        <div class="filter-chips">
          <Show when={filters().from !== null}>
            <span class="filter-chip">
              {t("activity.fromChip", { time: formatDateTime(filters().from) })}
              <button
                type="button"
                class="filter-chip-remove"
                aria-label={t("activity.removeFilter")}
                onClick={() => updateFilters({ from: null })}
              >
                ×
              </button>
            </span>
          </Show>
          <Show when={filters().to !== null}>
            <span class="filter-chip">
              {t("activity.toChip", { time: formatDateTime(filters().to) })}
              <button
                type="button"
                class="filter-chip-remove"
                aria-label={t("activity.removeFilter")}
                onClick={() => updateFilters({ to: null })}
              >
                ×
              </button>
            </span>
          </Show>
        </div>
      </Show>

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
            emptyTitle={activeFilters() ? t("activity.emptyFilteredTitle") : t("home.noRuns")}
            emptyDescription={
              activeFilters()
                ? t("activity.emptyFilteredDescription")
                : t("activity.emptyDescription")
            }
            emptyAction={
              activeFilters() ? (
                <Button variant="secondary" onClick={clearFilters}>
                  {t("activity.clearFilters")}
                </Button>
              ) : undefined
            }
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
                      fallback={
                        <span class="cell-stack">
                          <StatusPill value={run.status} />
                          <Show when={run.error}>
                            <span class="cell-sub">{errorCodeLabelFor(run.error!, t)}</span>
                          </Show>
                        </span>
                      }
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
