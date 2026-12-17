import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { Plus, RotateCw, Trash2 } from "lucide-solid";
import { api } from "../api/client";
import type { WebhookEndpoint, WebhookSecretResponse } from "../../../src/panel/api/types";
import { useI18n } from "../i18n";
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
  const { t } = useI18n();
  usePageTitle(() => t("nav.webhooks"));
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
      toast.success(t("webhooks.created"));
      await refresh();
    } catch (error) {
      toast.error(
        t("webhooks.createFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setBusyKey(null);
    }
  };

  const rotateEndpoint = async (endpoint: WebhookEndpoint) => {
    setBusyKey(`rotate:${endpoint.endpointId}`);
    try {
      const result = await api.rotateWebhook(endpoint.endpointId);
      setReveal({ ...result, mode: "rotated" });
      toast.success(t("webhooks.rotated"));
      await refresh();
    } catch (error) {
      toast.error(
        t("webhooks.rotateFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setBusyKey(null);
    }
  };

  const setEnabled = async (endpoint: WebhookEndpoint, enabled: boolean) => {
    setBusyKey(`enabled:${endpoint.endpointId}`);
    try {
      await api.setWebhookEnabled(endpoint.endpointId, enabled);
      toast.success(
        t("webhooks.enabled", { state: enabled ? t("state.enabled") : t("state.disabled") }),
      );
      await refresh();
    } catch (error) {
      toast.error(
        t("webhooks.updateFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setBusyKey(null);
    }
  };

  const removeEndpoint = async (endpoint: WebhookEndpoint) => {
    setBusyKey(`delete:${endpoint.endpointId}`);
    try {
      await api.deleteWebhook(endpoint.endpointId);
      toast.success(t("webhooks.deleted"));
      await refresh();
    } catch (error) {
      toast.error(
        t("webhooks.deleteFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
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
        title={t("webhooks.title")}
        description={t("webhooks.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Switch>
        <Match when={dataRes.loading && dataRes.latest === undefined}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={dataRes.error !== undefined}>
          <ErrorState
            message={errorMessage(dataRes.error, t("webhooks.loadFailed"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={dataRes() !== undefined}>
          <div class="stack">
            <Card title={t("webhooks.endpoints")}>
              <Table
                caption={t("webhooks.endpointsCaption")}
                empty={endpoints().length === 0}
                emptyTitle={t("webhooks.emptyTitle")}
                emptyDescription={t("webhooks.emptyDescription")}
                columns={[
                  { label: t("webhooks.projectTrigger") },
                  { label: t("webhooks.endpointUrl") },
                  { label: t("webhooks.status") },
                  { label: t("webhooks.lastUsed") },
                  { label: t("webhooks.actions") },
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
                            <span class="muted">{t("webhooks.inactiveTrigger")}</span>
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
                            label={endpoint.enabled ? t("status.enabled") : t("status.disabled")}
                            ariaLabel={t("webhooks.enableSwitchAria", {
                              trigger: endpoint.triggerName,
                            })}
                            onChange={(value) => void setEnabled(endpoint, value)}
                          />
                        </span>
                      </td>
                      <td>
                        <Show
                          when={endpoint.lastUsedAt !== null}
                          fallback={<span class="muted">{t("webhooks.neverUsed")}</span>}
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
                            {t("webhooks.rotate")}
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            loading={busyKey() === `delete:${endpoint.endpointId}`}
                            disabled={busyKey() !== null}
                            onClick={() => void removeEndpoint(endpoint)}
                          >
                            <Trash2 size={14} />
                            {t("webhooks.delete")}
                          </Button>
                        </span>
                      </td>
                    </tr>
                  )}
                </For>
              </Table>
            </Card>

            <Card title={t("webhooks.pendingCard")}>
              <Show
                when={pendingTriggers().length > 0}
                fallback={<p class="muted">{t("webhooks.noPending")}</p>}
              >
                <Table
                  caption={t("webhooks.pendingCaption")}
                  columns={[
                    { label: t("webhooks.project") },
                    { label: t("webhooks.trigger") },
                    { label: t("webhooks.actions") },
                  ]}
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
                            {t("webhooks.generate")}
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
        title={
          reveal()?.mode === "created" ? t("webhooks.createdTitle") : t("webhooks.rotatedTitle")
        }
        description={t("webhooks.secretDialogDescription")}
        onClose={closeReveal}
        footer={<Button onClick={closeReveal}>{t("webhooks.savedClose")}</Button>}
      >
        <Show when={reveal()}>
          {(current) => (
            <div class="stack">
              <div class="stack">
                <strong>{t("webhooks.endpointUrl")}</strong>
                <CodeBlock code={current().endpoint.url} wrap />
              </div>
              <div class="stack">
                <strong>{t("webhooks.secretOnce")}</strong>
                <CodeBlock code={current().secret} wrap />
              </div>
              <div class="stack">
                <strong>{t("webhooks.curlExample")}</strong>
                <CodeBlock code={curlExample(current().endpoint, current().secret)} wrap />
              </div>
              <p class="muted">{t("webhooks.requestBodyNote")}</p>
            </div>
          )}
        </Show>
      </Dialog>
    </>
  );
}
