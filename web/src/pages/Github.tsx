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

const PERMISSION_RANK: Readonly<Record<string, number>> = { read: 1, write: 2, admin: 3 };

function hasActionsRead(installation: GithubInstallation): boolean {
  const level = installation.permissions?.["actions"];
  return level !== undefined && (PERMISSION_RANK[level] ?? 0) >= PERMISSION_RANK["read"]!;
}

function permissionSummary(installation: GithubInstallation): string {
  const entries = Object.entries(installation.permissions ?? {});
  if (entries.length === 0) return "未同步权限";
  return entries.map(([name, level]) => `${name}:${level}`).join("，");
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
  const toast = useToast();
  const [pending, setPending] = createSignal(false);
  const repo = () => props.repository;

  const setEnabled = async (enabled: boolean) => {
    setPending(true);
    try {
      await api.setRepositoryEnabled(repo().installationId, repo().repositoryId, enabled);
      toast.success(`仓库 ${repo().fullName} 已${enabled ? "启用" : "禁用"}`);
      props.onChanged();
    } catch (error) {
      toast.error(`设置仓库启用状态失败：${errorMessage(error)}`);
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
          label={repo().enabled ? "已启用" : "已禁用"}
          ariaLabel={`${repo().fullName} 启用开关`}
          onChange={(value) => void setEnabled(value)}
        />
      </td>
    </tr>
  );
}

function ReceiptRow(props: { receipt: ReceiptSummary; onChanged: () => void }) {
  const toast = useToast();
  const [pending, setPending] = createSignal(false);
  const receipt = () => props.receipt;

  const replay = async () => {
    setPending(true);
    try {
      await api.replayReceipt(receipt().id);
      toast.success(`回执已重放：${receipt().eventName}`);
      props.onChanged();
    } catch (error) {
      toast.error(`重放失败：${errorMessage(error)}`);
    } finally {
      setPending(false);
    }
  };

  return (
    <tr>
      <td>
        {receipt().eventName}
        {receipt().action !== null ? <span class="muted">（{receipt().action}）</span> : null}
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
          重放
        </Button>
      </td>
    </tr>
  );
}

export function GithubPage() {
  usePageTitle("GitHub");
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
          `GitHub 同步成功：${result.installations} 个安装，${result.repositories} 个仓库`,
        );
      } else {
        toast.error(`GitHub 同步失败：${result.error ?? "未知错误"}`);
      }
      void refetch();
    } catch (error) {
      toast.error(`GitHub 同步失败：${errorMessage(error)}`);
    } finally {
      setSyncing(false);
    }
  };

  const refresh = () => void refetch();

  return (
    <>
      <PageHeader
        title="GitHub"
        description="Webhook 地址、密钥设置状态、安装与仓库，以及最近收到的回执。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
      />
      <Switch>
        <Match when={githubRes.loading && githubRes.latest === undefined}>
          <Table loading caption="GitHub 数据加载中" columns={[{ label: "加载中" }]} />
        </Match>
        <Match when={githubRes.error !== undefined}>
          <ErrorState
            message={errorMessage(githubRes.error, "GitHub 数据加载失败")}
            onRetry={refresh}
          />
        </Match>
        <Match when={githubRes() !== undefined}>
          <Show when={githubRes()}>
            {(data) => (
              <>
                <Card title="Webhook">
                  <div class="stack">
                    <div>
                      <span class="muted">Webhook URL：</span>
                      <code class="mono">{data().webhookUrl}</code>
                      <span class="inline-flex">
                        <CopyButton text={data().webhookUrl} />
                        <Show when={safeHttpsUrl(data().webhookUrl) !== null}>
                          <a
                            href={safeHttpsUrl(data().webhookUrl)!}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            打开 <ExternalLink size={14} />
                          </a>
                        </Show>
                      </span>
                    </div>
                    <Table caption="密钥设置状态" columns={[{ label: "密钥" }, { label: "状态" }]}>
                      <SecretFlagRow label="Webhook secret" configured={data().webhookConfigured} />
                      <SecretFlagRow
                        label="Pepper（设备凭证）"
                        configured={data().pepperConfigured}
                      />
                      <SecretFlagRow
                        label="Completion secret（执行完成回调）"
                        configured={data().completionConfigured}
                      />
                    </Table>
                    <p class="muted">此处只显示密钥是否已设置，不显示密钥本身。</p>
                    <KeyValue
                      items={[
                        {
                          label: "上次同步",
                          value: (
                            <Show when={data().lastSync} fallback={<span>从未同步</span>}>
                              {(sync) => (
                                <span class="inline-flex">
                                  <StatusPill value={sync().ok ? "succeeded" : "failed"} />
                                  <span>
                                    {sync().installations} 个安装，{sync().repositories} 个仓库
                                  </span>
                                  <RelativeTime time={sync().at} />
                                  <Show when={sync().error !== undefined}>
                                    <span class="bad-text">错误：{sync().error}</span>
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
                    <h2 class="section-title">安装</h2>
                    <Button loading={syncing()} onClick={() => void syncNow()}>
                      <RefreshCw size={16} />
                      立即同步
                    </Button>
                  </div>
                  <Show when={installationsMissingActions(data().installations).length > 0}>
                    <p class="banner banner-warning" role="alert">
                      以下安装未授予 <code>Actions: read</code>（或尚未同步权限）：
                      {installationsMissingActions(data().installations).join("、")}。PR CI
                      失败自动分析需要该权限读取日志；请在 GitHub App 中添加权限，到安装页接受更新，
                      然后回到这里重新同步。
                    </p>
                  </Show>
                  <Show when={installationsMissingWorkflowRun(data().installations).length > 0}>
                    <p class="banner banner-warning" role="alert">
                      以下安装未订阅 <code>Workflow run</code> webhook（或尚未同步事件）：
                      {installationsMissingWorkflowRun(data().installations).join("、")}。请在
                      GitHub App 的 webhook 订阅中启用该事件，接受安装更新后重新同步。
                    </p>
                  </Show>
                  <Table
                    caption="GitHub 安装"
                    empty={data().installations.length === 0}
                    emptyTitle="暂无安装记录"
                    emptyDescription="点击「立即同步」从 GitHub 拉取安装与仓库信息。"
                    columns={[
                      { label: "安装 ID", align: "right" },
                      { label: "账号" },
                      { label: "状态" },
                      { label: "权限 / CI 日志" },
                      { label: "更新时间" },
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
                              <span class="muted" title={permissionSummary(installation)}>
                                {permissionSummary(installation)}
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
                    <h2 class="section-title">仓库</h2>
                  </div>
                  <Table
                    caption="GitHub 仓库"
                    empty={data().repositories.length === 0}
                    emptyTitle="暂无仓库记录"
                    emptyDescription="同步安装后，仓库列表会显示在这里，并可逐个启用或禁用。"
                    columns={[
                      { label: "安装 ID", align: "right" },
                      { label: "仓库 ID", align: "right" },
                      { label: "全名" },
                      { label: "启用开关" },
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
                    <h2 class="section-title">最近回执</h2>
                  </div>
                  <Table
                    caption="最近回执"
                    empty={data().recentReceipts.length === 0}
                    emptyTitle="暂无回执记录"
                    emptyDescription="收到 webhook 事件后，最近的回执会显示在这里。"
                    columns={[
                      { label: "事件" },
                      { label: "仓库" },
                      { label: "发送者" },
                      { label: "状态" },
                      { label: "接收时间" },
                      { label: "操作" },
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
