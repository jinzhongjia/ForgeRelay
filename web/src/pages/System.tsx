import { createResource, createSignal, For, Match, onMount, Show, Switch } from "solid-js";
import { CircleCheck, CircleX } from "lucide-solid";
import { api } from "../api/client";
import type { AuditItem } from "../../../src/panel/api/types";
import {
  Button,
  Card,
  CodeBlock,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RelativeTime,
  Table,
  useToast,
} from "../ui";
import { formatDateTime } from "../ui/time";
import { useI18n, type TranslationKey } from "../i18n";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  stringifyUnknown,
  trackResourceUpdated,
  usePageTitle,
} from "./format";

const COUNT_LABEL_KEYS: Readonly<Record<string, TranslationKey>> = {
  meta: "system.count.meta",
  receipts: "system.count.receipts",
  pending_work: "system.count.pending_work",
  projects: "system.count.projects",
  config_revisions: "system.count.config_revisions",
  trigger_runs: "system.count.trigger_runs",
  routing_decisions: "system.count.routing_decisions",
  step_runs: "system.count.step_runs",
  wakeups: "system.count.wakeups",
  executions: "system.count.executions",
  pending_rpcs: "system.count.pending_rpcs",
  daemons: "system.count.daemons",
  enrollments: "system.count.enrollments",
  pairings: "system.count.pairings",
  github_installations: "system.count.github_installations",
  github_repositories: "system.count.github_repositories",
  leases: "system.count.leases",
  installationCache: "system.count.installationCache",
  delivery_checks: "system.count.delivery_checks",
  audit_log: "system.count.audit_log",
};

function countLabel(alias: string, t: (key: TranslationKey) => string): string {
  const key = COUNT_LABEL_KEYS[alias];
  return key === undefined ? alias : t(key);
}

export function SystemPage() {
  const { t, locale } = useI18n();
  usePageTitle(() => t("system.title"));
  const toast = useToast();
  // The checklist is localized server-side; tracking locale makes a language
  // switch refetch it with the updated x-forge-locale header without a page reload.
  const [systemRes, { refetch, mutate: mutateSystem }] = createResource(locale, () => api.system());
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(systemRes, markUpdated);

  const [actionFilter, setActionFilter] = createSignal("");
  const [auditItems, setAuditItems] = createSignal<AuditItem[]>([]);
  const [auditCursor, setAuditCursor] = createSignal<string | null>(null);
  const [auditLoading, setAuditLoading] = createSignal(true);
  const [auditLoadingMore, setAuditLoadingMore] = createSignal(false);
  const [auditError, setAuditError] = createSignal<string | null>(null);

  const fetchAuditPage = async (cursor: string | null) => {
    const params: { action?: string; cursor?: string } = {};
    if (actionFilter().trim() !== "") params.action = actionFilter().trim();
    if (cursor !== null) params.cursor = cursor;
    return api.audit(params);
  };

  const loadAudit = async (cursor: string | null, append: boolean) => {
    if (append) setAuditLoadingMore(true);
    else setAuditLoading(true);
    setAuditError(null);
    try {
      const page = await fetchAuditPage(cursor);
      setAuditItems((current) => (append ? [...current, ...page.audit] : page.audit));
      setAuditCursor(page.nextCursor);
      markUpdated();
    } catch (error) {
      const message = errorMessage(error, t("system.auditLoadFailed"), t);
      setAuditError(message);
      if (append) toast.error(message);
    } finally {
      setAuditLoading(false);
      setAuditLoadingMore(false);
    }
  };

  onMount(() => void loadAudit(null, false));

  // Manual refresh: refetch system state and the audit log's first page
  // (keeping the action filter) and only swap both in on success, so
  // the checklist/counts/audit rows stay visible while refetching and
  // survive a failed refresh (error → PageHeader toast).
  const handleRefresh = async () => {
    const [systemData, auditData] = await Promise.all([
      hasResourceData(systemRes) ? api.system() : refetchOrThrow(systemRes, refetch),
      fetchAuditPage(null),
    ]);
    mutateSystem(systemData);
    setAuditItems(auditData.audit);
    setAuditCursor(auditData.nextCursor);
    setAuditError(null);
    markUpdated();
  };

  return (
    <>
      <PageHeader
        title={t("system.title")}
        description={t("system.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Switch>
        <Match when={systemRes.loading && systemRes.latest === undefined}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={systemRes.error !== undefined}>
          <ErrorState
            message={errorMessage(systemRes.error, t("system.loadFailed"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={systemRes() !== undefined}>
          <Show when={systemRes()}>
            {(data) => (
              <>
                <Card title={t("system.checklist")}>
                  <Table
                    caption={t("system.checklist")}
                    columns={[{ label: t("system.checkItem") }, { label: t("system.result") }]}
                  >
                    <For each={data().checklist}>
                      {(item) => (
                        <tr>
                          <td>
                            <span class="inline-flex">
                              {item.ok ? (
                                <CircleCheck
                                  size={16}
                                  class="ok-text"
                                  aria-label={t("system.passed")}
                                />
                              ) : (
                                <CircleX
                                  size={16}
                                  class="bad-text"
                                  aria-label={t("system.failed")}
                                />
                              )}
                              <span class={item.ok ? "" : "bad-text"}>{item.label}</span>
                            </span>
                          </td>
                          <td class={item.ok ? "ok-text" : "bad-text"}>{item.detail}</td>
                        </tr>
                      )}
                    </For>
                  </Table>
                </Card>

                <Card title={t("system.rowCounts")}>
                  <Table
                    caption={t("system.rowCounts")}
                    columns={[
                      { label: t("system.type") },
                      { label: t("system.rowCount"), align: "right" },
                    ]}
                  >
                    <For each={Object.keys(data().counts).sort()}>
                      {(alias) => (
                        <tr>
                          <td>
                            <code class="mono">{countLabel(alias, t)}</code>
                          </td>
                          <td class="num">{data().counts[alias]}</td>
                        </tr>
                      )}
                    </For>
                  </Table>
                </Card>
              </>
            )}
          </Show>
        </Match>
      </Switch>

      <section class="stack" aria-label={t("system.audit")}>
        <h2 class="section-title">{t("system.audit")}</h2>
        <form
          class="filter-bar"
          onSubmit={(event) => {
            event.preventDefault();
            void loadAudit(null, false);
          }}
        >
          <div class="filter-repo">
            <Field label={t("system.filterAction")} id="audit-action">
              <Input
                id="audit-action"
                value={actionFilter()}
                placeholder={t("system.auditPlaceholder")}
                onInput={(event) => setActionFilter(event.currentTarget.value)}
              />
            </Field>
          </div>
          <div class="filter-actions">
            <Button type="submit" variant="secondary">
              {t("common.filter")}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setActionFilter("");
                void loadAudit(null, false);
              }}
            >
              {t("common.clear")}
            </Button>
          </div>
        </form>

        <Show when={auditError() !== null}>
          <ErrorState message={auditError()!} onRetry={() => void loadAudit(null, false)} />
        </Show>

        <Switch>
          <Match when={auditLoading()}>
            <Table
              loading
              caption={t("system.audit")}
              columns={[
                { label: t("system.time") },
                { label: t("system.actor") },
                { label: t("system.action") },
                { label: t("system.target") },
                { label: t("system.detail") },
              ]}
            />
          </Match>
          <Match when={auditLoading() === false && auditError() === null}>
            <Table
              caption={t("system.audit")}
              empty={auditItems().length === 0}
              emptyTitle={t("system.auditEmpty")}
              emptyDescription={t("system.auditEmptyDescription")}
              columns={[
                { label: t("system.time") },
                { label: t("system.actor") },
                { label: t("system.action") },
                { label: t("system.target") },
                { label: t("system.detail") },
              ]}
            >
              <For each={auditItems()}>
                {(row) => (
                  <tr>
                    <td title={formatDateTime(row.at, locale())}>
                      <RelativeTime time={row.at} />
                    </td>
                    <td>{row.actor}</td>
                    <td class="mono">{row.action}</td>
                    <td class="mono">{row.target ?? "—"}</td>
                    <td>
                      <details class="raw-json">
                        <summary>{t("system.viewDetail")}</summary>
                        <CodeBlock
                          code={stringifyUnknown(row.detail)}
                          title={t("system.auditDetail")}
                          lang="json"
                        />
                      </details>
                    </td>
                  </tr>
                )}
              </For>
            </Table>
            <Show when={auditCursor() !== null}>
              <p>
                <Button
                  variant="secondary"
                  loading={auditLoadingMore()}
                  disabled={auditLoadingMore()}
                  onClick={() => void loadAudit(auditCursor(), true)}
                >
                  {t("common.loadMore")}
                </Button>
              </p>
            </Show>
          </Match>
        </Switch>
      </section>
    </>
  );
}
