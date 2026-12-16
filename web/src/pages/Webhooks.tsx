import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { Plus, RotateCw, Trash2 } from "lucide-solid";
import { api } from "../api/client";
import type { WebhookEndpoint, WebhookSecretResponse } from "../../../src/panel/api/types";
import {
  Button,
  Card,
  CodeBlock,
  CopyButton,
  Dialog,
  ErrorState,
  PageHeader,
  RelativeTime,
  Switch as FormSwitch,
  Table,
  useToast,
} from "../ui";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  trackResourceUpdated,
  usePageTitle,
} from "./format";

function curlExample(endpoint: WebhookEndpoint, secret: string): string {
  const body = JSON.stringify({
    prompt: "Hello from an inbound webhook",
    title: "Webhook run",
    inputs: {},
    context: { source: "curl" },
  });
  return [
    `curl -X POST '${endpoint.url}' \\`,
    `  -H 'Authorization: Bearer ${secret}' \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -H 'Idempotency-Key: example-1' \\`,
    `  -d '${body}'`,
  ].join("\n");
}

type Reveal = WebhookSecretResponse & { mode: "created" | "rotated" };

export function WebhooksPage() {
  usePageTitle("Webhooks");
  const toast = useToast();
  const [dataRes, { refetch, mutate }] = createResource(() => api.webhooks());
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(dataRes, markUpdated);

  const [busyKey, setBusyKey] = createSignal<string | null>(null);
  const [reveal, setReveal] = createSignal<Reveal | null>(null);

  const endpoints = () => dataRes()?.endpoints ?? [];
  const pendingTriggers = () =>
    (dataRes()?.triggers ?? []).filter((trigger) => trigger.endpointId === null);

  const refresh = async () => {
    const next = await refetchOrThrow(dataRes, refetch);
    mutate(next);
  };

  const createEndpoint = async (projectId: string, triggerName: string) => {
    const key = `create:${projectId}:${triggerName}`;
    setBusyKey(key);
    try {
      const result = await api.createWebhook(projectId, triggerName);
      setReveal({ ...result, mode: "created" });
      toast.success("Webhook endpoint 已创建");
      await refresh();
    } catch (error) {
      toast.error(`创建 webhook endpoint 失败：${errorMessage(error)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const rotateEndpoint = async (endpoint: WebhookEndpoint) => {
    setBusyKey(`rotate:${endpoint.endpointId}`);
    try {
      const result = await api.rotateWebhook(endpoint.endpointId);
      setReveal({ ...result, mode: "rotated" });
      toast.success("Webhook secret 已轮换，旧 secret 立即失效");
      await refresh();
    } catch (error) {
      toast.error(`轮换 secret 失败：${errorMessage(error)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const setEnabled = async (endpoint: WebhookEndpoint, enabled: boolean) => {
    setBusyKey(`enabled:${endpoint.endpointId}`);
    try {
      await api.setWebhookEnabled(endpoint.endpointId, enabled);
      toast.success(`Webhook endpoint 已${enabled ? "启用" : "禁用"}`);
      await refresh();
    } catch (error) {
      toast.error(`更新启用状态失败：${errorMessage(error)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const removeEndpoint = async (endpoint: WebhookEndpoint) => {
    setBusyKey(`delete:${endpoint.endpointId}`);
    try {
      await api.deleteWebhook(endpoint.endpointId);
      toast.success("Webhook endpoint 已删除");
      await refresh();
    } catch (error) {
      toast.error(`删除 webhook endpoint 失败：${errorMessage(error)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const closeReveal = () => setReveal(null);

  const handleRefresh = async () => {
    if (hasResourceData(dataRes)) await refresh();
    else await refetch();
  };

  return (
    <>
      <PageHeader
        title="Webhooks"
        description="Inbound Webhook 触发器（webhook.received）：为每个触发器生成独立的 Endpoint URL 与 Bearer secret。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Switch>
        <Match when={dataRes.loading && dataRes.latest === undefined}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={dataRes.error !== undefined}>
          <ErrorState
            message={errorMessage(dataRes.error, "Webhook 配置加载失败")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={dataRes() !== undefined}>
          <div class="stack">
            <Card title="已配置的 Endpoint">
              <Table
                caption="Webhook endpoints"
                empty={endpoints().length === 0}
                emptyTitle="暂无 webhook endpoint"
                emptyDescription="先在配置中添加 on: webhook.received 的触发器并激活，然后在下方为它创建 endpoint。"
                columns={[
                  { label: "项目 / 触发器" },
                  { label: "Endpoint URL" },
                  { label: "状态" },
                  { label: "最近使用" },
                  { label: "操作" },
                ]}
              >
                <For each={endpoints()}>
                  {(endpoint) => (
                    <tr>
                      <td>
                        <span class="cell-stack">
                          <strong>{endpoint.triggerName}</strong>
                          <span class="muted">{endpoint.repo ?? endpoint.projectId}</span>
                          <Show when={!endpoint.triggerActive}>
                            <span class="muted">
                              （当前激活配置中无此 webhook.received 触发器）
                            </span>
                          </Show>
                        </span>
                      </td>
                      <td>
                        <span class="inline-flex">
                          <code>{endpoint.url}</code>
                          <CopyButton text={endpoint.url} />
                        </span>
                      </td>
                      <td>
                        <span class="cell-stack">
                          <FormSwitch
                            checked={endpoint.enabled}
                            disabled={busyKey() !== null}
                            label={endpoint.enabled ? "已启用" : "已禁用"}
                            ariaLabel={`${endpoint.triggerName} 启用开关`}
                            onChange={(value) => void setEnabled(endpoint, value)}
                          />
                        </span>
                      </td>
                      <td>
                        <Show
                          when={endpoint.lastUsedAt !== null}
                          fallback={<span class="muted">从未使用</span>}
                        >
                          <RelativeTime time={endpoint.lastUsedAt as number} />
                        </Show>
                      </td>
                      <td>
                        <span class="inline-flex">
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busyKey() === `rotate:${endpoint.endpointId}`}
                            disabled={busyKey() !== null}
                            onClick={() => void rotateEndpoint(endpoint)}
                          >
                            <RotateCw size={14} />
                            轮换 secret
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            loading={busyKey() === `delete:${endpoint.endpointId}`}
                            disabled={busyKey() !== null}
                            onClick={() => void removeEndpoint(endpoint)}
                          >
                            <Trash2 size={14} />
                            删除
                          </Button>
                        </span>
                      </td>
                    </tr>
                  )}
                </For>
              </Table>
            </Card>

            <Card title="待创建 Endpoint 的触发器">
              <Show
                when={pendingTriggers().length > 0}
                fallback={
                  <p class="muted">
                    没有待创建的 webhook.received 触发器。请在配置页添加 on: webhook.received
                    的触发器并激活后刷新本页。
                  </p>
                }
              >
                <Table
                  caption="待创建的 webhook 触发器"
                  columns={[{ label: "项目" }, { label: "触发器" }, { label: "操作" }]}
                >
                  <For each={pendingTriggers()}>
                    {(trigger) => (
                      <tr>
                        <td>{trigger.repo}</td>
                        <td>{trigger.triggerName}</td>
                        <td>
                          <Button
                            variant="primary"
                            size="sm"
                            loading={
                              busyKey() === `create:${trigger.projectId}:${trigger.triggerName}`
                            }
                            disabled={busyKey() !== null}
                            onClick={() =>
                              void createEndpoint(trigger.projectId, trigger.triggerName)
                            }
                          >
                            <Plus size={14} />
                            生成 Endpoint 与 secret
                          </Button>
                        </td>
                      </tr>
                    )}
                  </For>
                </Table>
              </Show>
            </Card>
          </div>
        </Match>
      </Switch>

      <Dialog
        open={reveal() !== null}
        wide
        title={reveal()?.mode === "created" ? "Webhook endpoint 已创建" : "Webhook secret 已轮换"}
        description="secret 仅在本次对话框中显示一次，关闭后无法再次查看；服务端只保存校验哈希。"
        onClose={closeReveal}
        footer={<Button onClick={closeReveal}>我已保存，关闭</Button>}
      >
        <Show when={reveal()}>
          {(current) => (
            <div class="stack">
              <div class="stack">
                <strong>Endpoint URL</strong>
                <CodeBlock code={current().endpoint.url} wrap />
              </div>
              <div class="stack">
                <strong>Bearer secret（仅显示一次）</strong>
                <CodeBlock code={current().secret} wrap />
              </div>
              <div class="stack">
                <strong>可复制的 curl 示例</strong>
                <CodeBlock code={curlExample(current().endpoint, current().secret)} wrap />
              </div>
              <p class="muted">
                请求体为 JSON：<code>prompt</code>、<code>title</code>、<code>inputs</code>、
                <code>context</code>， 大小上限 64 KiB。支持 <code>Idempotency-Key</code> 幂等键。
              </p>
            </div>
          )}
        </Show>
      </Dialog>
    </>
  );
}
