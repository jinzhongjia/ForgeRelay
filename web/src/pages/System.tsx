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
  StatusPill,
  Table,
  useToast,
} from "../ui";
import { formatDateTime } from "../ui/time";
import { errorMessage, stringifyUnknown, usePageTitle } from "./format";

const COUNT_LABELS: Readonly<Record<string, string>> = {
  meta: "meta",
  receipts: "receipts（回执）",
  pending_work: "pending_work（待处理工作）",
  projects: "projects（配置项目）",
  config_revisions: "config_revisions（配置版本）",
  trigger_runs: "trigger_runs（运行）",
  routing_decisions: "routing_decisions（路由决策）",
  step_runs: "step_runs（步骤运行）",
  wakeups: "wakeups（唤醒）",
  executions: "executions（执行）",
  pending_rpcs: "pending_rpcs（待发 RPC）",
  daemons: "daemons（设备）",
  enrollments: "enrollments（注册令牌）",
  pairings: "pairings（配对码）",
  github_installations: "github_installations（安装）",
  github_repositories: "github_repositories（仓库）",
  leases: "leases（令牌租约）",
  installationCache: "installationCache（安装令牌缓存）",
  delivery_checks: "delivery_checks（投递校验）",
  audit_log: "audit_log（审计日志）",
};

function countLabel(alias: string): string {
  return COUNT_LABELS[alias] ?? alias;
}

export function SystemPage() {
  usePageTitle("系统");
  const toast = useToast();
  const [systemRes, { refetch }] = createResource(() => api.system());

  const [actionFilter, setActionFilter] = createSignal("");
  const [auditItems, setAuditItems] = createSignal<AuditItem[]>([]);
  const [auditCursor, setAuditCursor] = createSignal<string | null>(null);
  const [auditLoading, setAuditLoading] = createSignal(true);
  const [auditLoadingMore, setAuditLoadingMore] = createSignal(false);
  const [auditError, setAuditError] = createSignal<string | null>(null);

  const loadAudit = async (cursor: string | null, append: boolean) => {
    if (append) setAuditLoadingMore(true);
    else setAuditLoading(true);
    setAuditError(null);
    try {
      const params: { action?: string; cursor?: string } = {};
      if (actionFilter().trim() !== "") params.action = actionFilter().trim();
      if (cursor !== null) params.cursor = cursor;
      const page = await api.audit(params);
      setAuditItems((current) => (append ? [...current, ...page.audit] : page.audit));
      setAuditCursor(page.nextCursor);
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

  return (
    <>
      <PageHeader
        title="系统"
        description="安全检查清单、上次 GitHub 同步、数据库行数与审计日志。此处只展示配置状态，不显示任何密钥值。"
      />
      <Switch>
        <Match when={systemRes.loading}>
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
                  <Table
                    caption="安全检查清单"
                    columns={[{ label: "检查项" }, { label: "结果" }]}
                  >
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
                  <Show when={data().lastSync}>
                    {(sync) => (
                      <p class="inline-flex">
                        <span class="muted">上次同步：</span>
                        <StatusPill value={sync().ok ? "succeeded" : "failed"} />
                        <span>
                          {sync().installations} 个安装，{sync().repositories} 个仓库
                        </span>
                        <RelativeTime time={sync().at} />
                        <Show when={sync().error !== undefined}>
                          <span class="bad-text">错误：{sync().error}</span>
                        </Show>
                      </p>
                    )}
                  </Show>
                </Card>

                <Card title="数据库行数">
                  <Table
                    caption="数据库行数"
                    columns={[{ label: "表" }, { label: "行数", align: "right" }]}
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
          class="field-row"
          onSubmit={(event) => {
            event.preventDefault();
            void loadAudit(null, false);
          }}
        >
          <Field label="按动作筛选" id="audit-action">
            <Input
              id="audit-action"
              value={actionFilter()}
              placeholder="如 config.save"
              onInput={(event) => setActionFilter(event.currentTarget.value)}
            />
          </Field>
          <div class="field field-auto">
            <Button type="submit" variant="secondary">
              筛选
            </Button>
          </div>
          <div class="field field-auto">
            <Button
              variant="ghost"
              onClick={() => {
                setActionFilter("");
                void loadAudit(null, false);
              }}
            >
              清除筛选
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
                        <CodeBlock code={stringifyUnknown(row.detail)} title="审计详情" />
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
