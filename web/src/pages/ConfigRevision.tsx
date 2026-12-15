import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { A, useNavigate, useParams } from "@solidjs/router";
import { Download } from "lucide-solid";
import { api, configExportUrl } from "../api/client";
import {
  Button,
  CodeBlock,
  Dialog,
  ErrorState,
  KeyValue,
  PageHeader,
  RelativeTime,
  StatusPill,
  useToast,
} from "../ui";
import { buttonClass } from "../ui/Button";
import { errorMessage, seg, usePageTitle } from "./format";
import { formatDateTime } from "../ui/time";

export function ConfigRevisionPage() {
  const params = useParams<{ projectId: string; version: string }>();
  const projectId = () => params.projectId ?? "";
  const version = () => Number(params.version ?? "");
  const toast = useToast();
  const navigate = useNavigate();
  const [confirmOpen, setConfirmOpen] = createSignal(false);
  const [activating, setActivating] = createSignal(false);

  usePageTitle("配置版本");

  const [revisionRes, { refetch: refetchRevision }] = createResource(
    () => `${projectId()}:${version()}`,
    async () => api.configRevision(projectId(), version()),
  );
  const [detailRes] = createResource(
    () => projectId(),
    async (id) => api.config(id),
  );

  const activeVersion = createMemo(() => detailRes()?.activeVersion ?? null);
  const isActive = createMemo(() => activeVersion() !== null && version() === activeVersion());

  const [diffRes] = createResource(
    () => {
      const to = activeVersion();
      if (to === null || to === version()) return null;
      return `${projectId()}:${version()}->${to}`;
    },
    async () => api.configDiff(projectId(), version(), activeVersion() ?? undefined),
  );

  const doActivate = async () => {
    setActivating(true);
    try {
      const result = await api.activateConfig(projectId(), version());
      toast.success(`版本 ${result.sourceVersion} 已设为生效（新版本 ${result.version}）`);
      setConfirmOpen(false);
      navigate(`/config/${seg(projectId())}`);
    } catch (error) {
      toast.error(`设为生效失败：${errorMessage(error)}`);
    } finally {
      setActivating(false);
    }
  };

  return (
    <>
      <Switch>
        <Match when={revisionRes.loading}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={revisionRes.error !== undefined}>
          <ErrorState
            message={errorMessage(revisionRes.error, "未找到该版本")}
            onRetry={() => void refetchRevision()}
          />
          <p>
            <A href="/config">返回配置列表</A>
          </p>
        </Match>
        <Match when={revisionRes() !== undefined}>
          <Show when={revisionRes()}>
            {(revision) => (
              <>
                <PageHeader
                  title={`查看版本 v${revision().version}`}
                  description="该版本为只读历史记录。将其设为生效会复制为一个新的生效版本，历史只增不改。"
                  actions={
                    <>
                      <Show when={!isActive()}>
                        <Button onClick={() => setConfirmOpen(true)}>设为生效</Button>
                      </Show>
                      <a
                        href={configExportUrl(projectId(), revision().version)}
                        class={buttonClass({ variant: "secondary" })}
                      >
                        <Download size={16} />
                        导出此版本 YAML
                      </a>
                      <A href={`/config/${seg(projectId())}`} class={buttonClass({ variant: "ghost" })}>
                        返回编辑
                      </A>
                    </>
                  }
                />
                <KeyValue
                  items={[
                    {
                      label: "仓库项目",
                      value: (
                        <A href={`/config/${seg(projectId())}`}>{detailRes()?.project.repo ?? projectId()}</A>
                      ),
                    },
                    { label: "作者", value: revision().author },
                    {
                      label: "时间",
                      value: (
                        <span>
                          <RelativeTime time={revision().createdAt} />（{formatDateTime(revision().createdAt)}）
                        </span>
                      ),
                    },
                    { label: "备注", value: revision().note ?? "—" },
                    {
                      label: "基线版本",
                      value: revision().baseVersion === null ? "—" : `v${revision().baseVersion}`,
                    },
                    {
                      label: "状态",
                      value: isActive() ? <StatusPill value="active" /> : <span class="muted">非生效版本</span>,
                    },
                  ]}
                />
                <CodeBlock code={revision().yaml} title={`v${revision().version} YAML`} />

                <section class="stack" aria-label="与当前生效版本比较">
                  <h2 class="section-title">与当前生效版本比较</h2>
                  <Show
                    when={activeVersion() !== null}
                    fallback={<p class="muted">当前没有生效版本，无法比较。</p>}
                  >
                    <Show
                      when={!isActive()}
                      fallback={<p class="muted">该版本即当前生效版本，无需比较。</p>}
                    >
                      <Switch>
                        <Match when={diffRes.loading}>
                          <span class="skeleton skeleton-line" aria-hidden="true" />
                        </Match>
                        <Match when={diffRes.error !== undefined}>
                          <p class="banner banner-error" role="alert">
                            差异加载失败：{errorMessage(diffRes.error)}
                          </p>
                        </Match>
                        <Match when={diffRes() !== undefined}>
                          <Show when={diffRes()}>
                            {(diff) => (
                              <>
                                <p class="muted">
                                  比较 v{diff().fromVersion}（此版本）与 v{diff().toVersion}（当前生效版本）：绿色加号行是后一版本新增，红色减号行是后一版本删除。
                                </p>
                                <div class="diff-box" aria-label="配置差异">
                                  <For each={diff().lines}>
                                    {(line) => (
                                      <div
                                        class={`diff-line ${line.op === "+" ? "diff-add" : line.op === "-" ? "diff-del" : ""}`}
                                      >
                                        {`${line.op === " " ? " " : line.op} ${line.line}`}
                                      </div>
                                    )}
                                  </For>
                                </div>
                              </>
                            )}
                          </Show>
                        </Match>
                      </Switch>
                    </Show>
                  </Show>
                </section>

                <Dialog
                  open={confirmOpen()}
                  title="设为生效版本"
                  description={`将版本 v${revision().version} 复制为新的生效版本。`}
                  onClose={() => setConfirmOpen(false)}
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setConfirmOpen(false)}>
                        取消
                      </Button>
                      <Button loading={activating()} onClick={() => void doActivate()}>
                        确认设为生效
                      </Button>
                    </>
                  }
                >
                  <p class="muted">生效后，后续触发将使用这个版本；原版本仍保留在历史中。</p>
                </Dialog>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
