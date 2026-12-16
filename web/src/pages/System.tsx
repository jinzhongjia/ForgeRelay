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
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  stringifyUnknown,
  trackResourceUpdated,
  usePageTitle,
} from "./format";

const COUNT_LABELS: Readonly<Record<string, string>> = {
  meta: "系统信息",
  receipts: "回执",
  pending_work: "待处理工作",
  projects: "配置项目",
  config_revisions: "配置版本",
  trigger_runs: "运行记录",
  routing_decisions: "路由决策",
  step_runs: "步骤运行",
  wakeups: "唤醒记录",
  executions: "执行记录",
  pending_rpcs: "待发请求",
  daemons: "设备",
  enrollments: "注册记录",
  pairings: "配对记录",
  github_installations: "GitHub 安装",
  github_repositories: "GitHub 仓库",
  leases: "令牌租约",
  installationCache: "安装令牌缓存",
  delivery_checks: "投递校验",
  audit_log: "审计日志",
};

function countLabel(alias: string): string {
  return COUNT_LABELS[alias] ?? alias;
}

export function SystemPage() {
  usePageTitle("系统");
  const toast = useToast();
  const [systemRes, { refetch, mutate: mutateSystem }] = createResource(() => api.system());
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
      const message = errorMessage(error, "审计日志加载失败");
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
        title="系统"
        description="安全检查清单、数据行数与审计日志。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Switch>
        <Match when={systemRes.loading && systemRes.latest === undefined}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={systemRes.error !== undefined}>
          <ErrorState
            message={errorMessage(systemRes.error, "系统状态加载失败")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={systemRes() !== undefined}>
          <Show when={systemRes()}>
            {(data) => (
              <>
                <Card title="安全检查清单">
                  <Table caption="安全检查清单" columns={[{ label: "检查项" }, { label: "结果" }]}>
                    <For each={data().checklist}>
                      {(item) => (
                        <tr>
                          <td>
                            <span class="inline-flex">
                              {item.ok ? (
                                <CircleCheck size={16} class="ok-text" aria-label="通过" />
                              ) : (
                                <CircleX size={16} class="bad-text" aria-label="失败" />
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

                <Card title="数据行数">
                  <Table
                    caption="数据行数"
                    columns={[{ label: "类型" }, { label: "行数", align: "right" }]}
                  >
                    <For each={Object.keys(data().counts).sort()}>
                      {(alias) => (
                        <tr>
                          <td>
                            <code class="mono">{countLabel(alias)}</code>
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

      <section class="stack" aria-label="审计日志">
        <h2 class="section-title">审计日志</h2>
        <form
          class="filter-bar"
          onSubmit={(event) => {
            event.preventDefault();
            void loadAudit(null, false);
          }}
        >
          <div class="filter-repo">
            <Field label="按动作筛选" id="audit-action">
              <Input
                id="audit-action"
                value={actionFilter()}
                placeholder="如 config.save"
                onInput={(event) => setActionFilter(event.currentTarget.value)}
              />
            </Field>
          </div>
          <div class="filter-actions">
            <Button type="submit" variant="secondary">
              筛选
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setActionFilter("");
                void loadAudit(null, false);
              }}
            >
              清除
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
              caption="审计日志"
              columns={[
                { label: "时间" },
                { label: "操作者" },
                { label: "动作" },
                { label: "目标" },
                { label: "详情" },
              ]}
            />
          </Match>
          <Match when={auditLoading() === false && auditError() === null}>
            <Table
              caption="审计日志"
              empty={auditItems().length === 0}
              emptyTitle="暂无审计记录"
              emptyDescription="所有写操作（保存配置、吊销设备等）都会记录在这里。"
              columns={[
                { label: "时间" },
                { label: "操作者" },
                { label: "动作" },
                { label: "目标" },
                { label: "详情" },
              ]}
            >
              <For each={auditItems()}>
                {(row) => (
                  <tr>
                    <td title={formatDateTime(row.at)}>
                      <RelativeTime time={row.at} />
                    </td>
                    <td>{row.actor}</td>
                    <td class="mono">{row.action}</td>
                    <td class="mono">{row.target ?? "—"}</td>
                    <td>
                      <details class="raw-json">
                        <summary>查看详情</summary>
                        <CodeBlock
                          code={stringifyUnknown(row.detail)}
                          title="审计详情"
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
                  加载更多
                </Button>
              </p>
            </Show>
          </Match>
        </Switch>
      </section>
    </>
  );
}
