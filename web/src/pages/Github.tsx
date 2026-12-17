import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { ExternalLink, RefreshCw, RotateCcw } from "lucide-solid";
import { api } from "../api/client";
import type {
  GithubInstallation,
  GithubRepository,
  ReceiptSummary,
} from "../../../src/panel/api/types";
import {
  Button,
  Card,
  CopyButton,
  DropReasonPill,
  ErrorState,
  KeyValue,
  PageHeader,
  RelativeTime,
  StatusPill,
  Switch as FormSwitch,
  Table,
  useToast,
} from "../ui";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  safeHttpsUrl,
  trackResourceUpdated,
  usePageTitle,
} from "./format";
import { useI18n } from "../i18n";
import { closeParenFor, openParenFor } from "../i18n/format";

const PERMISSION_RANK: Readonly<Record<string, number>> = { read: 1, write: 2, admin: 3 };

function hasActionsRead(installation: GithubInstallation): boolean {
  const level = installation.permissions?.["actions"];
  return level !== undefined && (PERMISSION_RANK[level] ?? 0) >= PERMISSION_RANK["read"]!;
}

function permissionSummary(
  installation: GithubInstallation,
  locale: "en" | "zh-CN",
  t: ReturnType<typeof useI18n>["t"],
): string {
  const entries = Object.entries(installation.permissions ?? {});
  if (entries.length === 0) return t("github.permissionsNotSynced");
  return entries.map(([name, level]) => `${name}:${level}`).join(locale === "zh-CN" ? "，" : ", ");
}

function hasWorkflowRunEvent(installation: GithubInstallation): boolean {
  return installation.events?.includes("workflow_run") === true;
}

function installationsMissingActions(installations: readonly GithubInstallation[]): string[] {
  return installations
    .filter((installation) => !installation.suspended && !hasActionsRead(installation))
    .map((installation) => `${installation.accountLogin} (#${installation.installationId})`);
}

function installationsMissingWorkflowRun(installations: readonly GithubInstallation[]): string[] {
  return installations
    .filter((installation) => !installation.suspended && !hasWorkflowRunEvent(installation))
    .map((installation) => `${installation.accountLogin} (#${installation.installationId})`);
}

function SecretFlagRow(props: { label: string; configured: boolean }) {
  return (
    <tr>
      <td>{props.label}</td>
      <td>
        <StatusPill value={props.configured ? "configured" : "unconfigured"} />
      </td>
    </tr>
  );
}

function RepositoryRow(props: { repository: GithubRepository; onChanged: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [pending, setPending] = createSignal(false);
  const repo = () => props.repository;

  const setEnabled = async (enabled: boolean) => {
    setPending(true);
    try {
      await api.setRepositoryEnabled(repo().installationId, repo().repositoryId, enabled);
      toast.success(
        t("github.repositoryUpdated", {
          repo: repo().fullName,
          state: enabled ? t("state.enabled") : t("state.disabled"),
        }),
      );
      props.onChanged();
    } catch (error) {
      toast.error(
        t("github.enableFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <tr>
      <td class="num">{repo().installationId}</td>
      <td class="num">{repo().repositoryId}</td>
      <td>{repo().fullName}</td>
      <td>
        <FormSwitch
          checked={repo().enabled}
          disabled={pending()}
          label={repo().enabled ? t("status.enabled") : t("status.disabled")}
          ariaLabel={t("github.enableSwitch", { repo: repo().fullName })}
          onChange={(value) => void setEnabled(value)}
        />
      </td>
    </tr>
  );
}

function ReceiptRow(props: { receipt: ReceiptSummary; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const [pending, setPending] = createSignal(false);
  const receipt = () => props.receipt;

  const replay = async () => {
    setPending(true);
    try {
      await api.replayReceipt(receipt().id);
      toast.success(t("github.replayed", { event: receipt().eventName }));
      props.onChanged();
    } catch (error) {
      toast.error(
        t("github.replayFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <tr>
      <td>
        {receipt().eventName}
        {receipt().action !== null ? (
          <span class="muted">
            {openParenFor(locale())}
            {receipt().action}
            {closeParenFor(locale())}
          </span>
        ) : null}
      </td>
      <td>{receipt().repositoryFullName ?? "—"}</td>
      <td>{receipt().senderLogin ?? "—"}</td>
      <td>
        <span class="cell-stack">
          <StatusPill value={receipt().status} />
          <Show when={receipt().dropReason !== null}>
            <DropReasonPill value={receipt().dropReason!} />
          </Show>
        </span>
      </td>
      <td>
        <RelativeTime time={receipt().receivedAt} />
      </td>
      <td>
        <Button variant="secondary" size="sm" loading={pending()} onClick={() => void replay()}>
          <RotateCcw size={14} />
          {t("github.replay")}
        </Button>
      </td>
    </tr>
  );
}

export function GithubPage() {
  const { t, locale } = useI18n();
  usePageTitle(() => "GitHub");
  const toast = useToast();
  const [githubRes, { refetch, mutate }] = createResource(() => api.github());
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(githubRes, markUpdated);
  const [syncing, setSyncing] = createSignal(false);

  // Manual refresh: swap the new data in only on success, so the old
  // webhook/installation/repository/receipt data stays visible while
  // refetching and survives a failed refresh (error → toast).
  const handleRefresh = async () => {
    const data = hasResourceData(githubRes)
      ? await api.github()
      : await refetchOrThrow(githubRes, refetch);
    mutate(data);
    markUpdated();
  };

  const syncNow = async () => {
    setSyncing(true);
    try {
      const result = await api.syncGithub();
      if (result.ok) {
        toast.success(
          t("github.syncSucceeded", {
            installations: t("github.installationCount", { count: result.installations }),
            repositories: t("github.repositoryCount", { count: result.repositories }),
          }),
        );
      } else {
        toast.error(t("github.syncFailed", { message: result.error ?? t("github.unknownError") }));
      }
      void refetch();
    } catch (error) {
      toast.error(t("github.syncFailed", { message: errorMessage(error, t("error.unknown"), t) }));
    } finally {
      setSyncing(false);
    }
  };

  const refresh = () => void refetch();

  return (
    <>
      <PageHeader
        title="GitHub"
        description={t("github.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Switch>
        <Match when={githubRes.loading && githubRes.latest === undefined}>
          <Table loading caption={t("github.loading")} columns={[{ label: t("common.loading") }]} />
        </Match>
        <Match when={githubRes.error !== undefined}>
          <ErrorState
            message={errorMessage(githubRes.error, t("github.loadFailed"), t)}
            onRetry={refresh}
          />
        </Match>
        <Match when={githubRes() !== undefined}>
          <Show when={githubRes()}>
            {(data) => (
              <>
                <Card title={t("github.webhook")}>
                  <div class="stack">
                    <div>
                      <span class="muted">{t("github.webhookUrl")}</span>
                      <code class="mono">{data().webhookUrl}</code>
                      <span class="inline-flex">
                        <CopyButton text={data().webhookUrl} />
                        <Show when={safeHttpsUrl(data().webhookUrl) !== null}>
                          <a
                            href={safeHttpsUrl(data().webhookUrl)!}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t("github.open")} <ExternalLink size={14} />
                          </a>
                        </Show>
                      </span>
                    </div>
                    <Table
                      caption={t("github.secretsStatus")}
                      columns={[{ label: t("github.secret") }, { label: t("table.status") }]}
                    >
                      <SecretFlagRow
                        label={t("github.webhookSecret")}
                        configured={data().webhookConfigured}
                      />
                      <SecretFlagRow
                        label={t("github.pepperDescription")}
                        configured={data().pepperConfigured}
                      />
                      <SecretFlagRow
                        label={t("github.completionDescription")}
                        configured={data().completionConfigured}
                      />
                    </Table>
                    <p class="muted">{t("github.secretNote")}</p>
                    <KeyValue
                      items={[
                        {
                          label: t("github.lastSync"),
                          value: (
                            <Show
                              when={data().lastSync}
                              fallback={<span>{t("github.neverSynced")}</span>}
                            >
                              {(sync) => (
                                <span class="inline-flex">
                                  <StatusPill value={sync().ok ? "succeeded" : "failed"} />
                                  <span>
                                    {t("github.syncResult", {
                                      installations: t("github.installationCount", {
                                        count: sync().installations,
                                      }),
                                      repositories: t("github.repositoryCount", {
                                        count: sync().repositories,
                                      }),
                                    })}
                                  </span>
                                  <RelativeTime time={sync().at} />
                                  <Show when={sync().error !== undefined}>
                                    <span class="bad-text">
                                      {t("github.errorPrefix", { message: sync().error ?? "" })}
                                    </span>
                                  </Show>
                                </span>
                              )}
                            </Show>
                          ),
                        },
                      ]}
                    />
                  </div>
                </Card>

                <section class="stack">
                  <div class="section-head">
                    <h2 class="section-title">{t("github.installations")}</h2>
                    <Button loading={syncing()} onClick={() => void syncNow()}>
                      <RefreshCw size={16} />
                      {t("github.syncNow")}
                    </Button>
                  </div>
                  <Show when={installationsMissingActions(data().installations).length > 0}>
                    <p class="banner banner-warning" role="alert">
                      {t("github.missingActionsBefore")}
                      <code>Actions: read</code>
                      {t("github.missingActionsAfter", {
                        list: installationsMissingActions(data().installations).join(
                          locale() === "zh-CN" ? "、" : ", ",
                        ),
                      })}
                    </p>
                  </Show>
                  <Show when={installationsMissingWorkflowRun(data().installations).length > 0}>
                    <p class="banner banner-warning" role="alert">
                      {t("github.missingWorkflowRunBefore")}
                      <code>Workflow run</code>
                      {t("github.missingWorkflowRunAfter", {
                        list: installationsMissingWorkflowRun(data().installations).join(
                          locale() === "zh-CN" ? "、" : ", ",
                        ),
                      })}
                    </p>
                  </Show>
                  <Table
                    caption={t("github.installations")}
                    empty={data().installations.length === 0}
                    emptyTitle={t("github.installationsEmpty")}
                    emptyDescription={t("github.installationsEmptyDescription")}
                    columns={[
                      { label: t("github.installationId"), align: "right" },
                      { label: t("github.account") },
                      { label: t("table.status") },
                      { label: t("github.permissionsColumn") },
                      { label: t("common.updatedAtLabel") },
                    ]}
                  >
                    <For each={data().installations}>
                      {(installation) => (
                        <tr>
                          <td class="num">{installation.installationId}</td>
                          <td>{installation.accountLogin}</td>
                          <td>
                            <StatusPill value={installation.suspended ? "suspended" : "active"} />
                          </td>
                          <td>
                            <span class="cell-stack">
                              <span class="inline-flex">
                                <span>Actions: read</span>
                                <StatusPill
                                  value={
                                    hasActionsRead(installation) ? "configured" : "unconfigured"
                                  }
                                />
                              </span>
                              <span class="inline-flex">
                                <span>Workflow run</span>
                                <StatusPill
                                  value={
                                    hasWorkflowRunEvent(installation)
                                      ? "configured"
                                      : "unconfigured"
                                  }
                                />
                              </span>
                              <span
                                class="muted"
                                title={permissionSummary(installation, locale(), t)}
                              >
                                {permissionSummary(installation, locale(), t)}
                              </span>
                            </span>
                          </td>
                          <td>
                            <RelativeTime time={installation.updatedAt} />
                          </td>
                        </tr>
                      )}
                    </For>
                  </Table>
                </section>

                <section class="stack">
                  <div class="section-head">
                    <h2 class="section-title">{t("github.repositories")}</h2>
                  </div>
                  <Table
                    caption={t("github.repositories")}
                    empty={data().repositories.length === 0}
                    emptyTitle={t("github.repositoriesEmpty")}
                    emptyDescription={t("github.repositoriesEmptyDescription")}
                    columns={[
                      { label: t("github.installationId"), align: "right" },
                      { label: t("github.repositoryId"), align: "right" },
                      { label: t("github.repositoryFullName") },
                      { label: t("github.enabledSwitch") },
                    ]}
                  >
                    <For each={data().repositories}>
                      {(repository) => (
                        <RepositoryRow repository={repository} onChanged={refresh} />
                      )}
                    </For>
                  </Table>
                </section>

                <section class="stack">
                  <div class="section-head">
                    <h2 class="section-title">{t("github.recentReceipts")}</h2>
                  </div>
                  <Table
                    caption={t("github.recentReceipts")}
                    empty={data().recentReceipts.length === 0}
                    emptyTitle={t("github.receiptsEmpty")}
                    emptyDescription={t("github.receiptsEmptyDescription")}
                    columns={[
                      { label: t("table.event") },
                      { label: t("table.repository") },
                      { label: t("table.sender") },
                      { label: t("table.status") },
                      { label: t("table.receivedAt") },
                      { label: t("table.actions") },
                    ]}
                  >
                    <For each={data().recentReceipts}>
                      {(receipt) => <ReceiptRow receipt={receipt} onChanged={refresh} />}
                    </For>
                  </Table>
                </section>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
