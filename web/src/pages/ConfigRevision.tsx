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
import { useI18n } from "../i18n";
import { closeParenFor, openParenFor } from "../i18n/format";

export function ConfigRevisionPage() {
  const { t, locale } = useI18n();
  const params = useParams<{ projectId: string; version: string }>();
  const projectId = () => params.projectId ?? "";
  const version = () => Number(params.version ?? "");
  const toast = useToast();
  const navigate = useNavigate();
  const [confirmOpen, setConfirmOpen] = createSignal(false);
  const [activating, setActivating] = createSignal(false);

  usePageTitle(() => t("configRevision.title"));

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
      toast.success(
        t("configRevision.activated", {
          sourceVersion: result.sourceVersion,
          version: result.version,
        }),
      );
      setConfirmOpen(false);
      navigate(`/config/${seg(projectId())}`);
    } catch (error) {
      toast.error(
        t("configRevision.activateFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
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
            message={errorMessage(revisionRes.error, t("configRevision.notFound"), t)}
            onRetry={() => void refetchRevision()}
          />
          <p>
            <A href="/config">{t("configRevision.backToConfigList")}</A>
          </p>
        </Match>
        <Match when={revisionRes() !== undefined}>
          <Show when={revisionRes()}>
            {(revision) => (
              <>
                <PageHeader
                  title={t("configRevision.titleVersion", { version: revision().version })}
                  description={t("configRevision.description")}
                  actions={
                    <>
                      <Show when={!isActive()}>
                        <Button onClick={() => setConfirmOpen(true)}>
                          {t("configRevision.activate")}
                        </Button>
                      </Show>
                      <a
                        href={configExportUrl(projectId(), revision().version)}
                        class={buttonClass({ variant: "secondary" })}
                      >
                        <Download size={16} />
                        {t("configRevision.exportYaml")}
                      </a>
                      <A
                        href={`/config/${seg(projectId())}`}
                        class={buttonClass({ variant: "ghost" })}
                      >
                        {t("configRevision.backToEdit")}
                      </A>
                    </>
                  }
                />
                <KeyValue
                  items={[
                    {
                      label: t("config.projectRepository"),
                      value: (
                        <A href={`/config/${seg(projectId())}`}>
                          {detailRes()?.project.repo ?? projectId()}
                        </A>
                      ),
                    },
                    { label: t("configRevision.author"), value: revision().author },
                    {
                      label: t("configRevision.time"),
                      value: (
                        <span>
                          <RelativeTime time={revision().createdAt} />
                          {openParenFor(locale())}
                          {formatDateTime(revision().createdAt, locale())}
                          {closeParenFor(locale())}
                        </span>
                      ),
                    },
                    { label: t("configRevision.note"), value: revision().note ?? "—" },
                    {
                      label: t("configRevision.baseVersion"),
                      value: revision().baseVersion === null ? "—" : `v${revision().baseVersion}`,
                    },
                    {
                      label: t("configRevision.status"),
                      value: isActive() ? (
                        <StatusPill value="active" />
                      ) : (
                        <span class="muted">{t("configRevision.inactive")}</span>
                      ),
                    },
                  ]}
                />
                <CodeBlock
                  code={revision().yaml}
                  title={t("configRevision.yamlTitle", { version: revision().version })}
                  lang="yaml"
                />

                <section class="stack" aria-label={t("configRevision.compareTitle")}>
                  <h2 class="section-title">{t("configRevision.compareTitle")}</h2>
                  <Show
                    when={activeVersion() !== null}
                    fallback={<p class="muted">{t("configRevision.noActive")}</p>}
                  >
                    <Show
                      when={!isActive()}
                      fallback={<p class="muted">{t("configRevision.sameActive")}</p>}
                    >
                      <Switch>
                        <Match when={diffRes.loading}>
                          <span class="skeleton skeleton-line" aria-hidden="true" />
                        </Match>
                        <Match when={diffRes.error !== undefined}>
                          <p class="banner banner-error" role="alert">
                            {t("configRevision.diffFailed", {
                              message: errorMessage(diffRes.error, t("error.unknown"), t),
                            })}
                          </p>
                        </Match>
                        <Match when={diffRes() !== undefined}>
                          <Show when={diffRes()}>
                            {(diff) => (
                              <>
                                <p class="muted">
                                  {t("configRevision.comparison", {
                                    fromVersion: diff().fromVersion,
                                    toVersion: diff().toVersion,
                                  })}
                                </p>
                                <section class="diff-box" aria-label={t("configRevision.diffAria")}>
                                  <For each={diff().lines}>
                                    {(line) => (
                                      <div
                                        class={`diff-line ${line.op === "+" ? "diff-add" : line.op === "-" ? "diff-del" : ""}`}
                                      >
                                        {`${line.op === " " ? " " : line.op} ${line.line}`}
                                      </div>
                                    )}
                                  </For>
                                </section>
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
                  title={t("configRevision.activateTitle")}
                  description={t("configRevision.activateDescription", {
                    version: revision().version,
                  })}
                  onClose={() => setConfirmOpen(false)}
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setConfirmOpen(false)}>
                        {t("action.cancel")}
                      </Button>
                      <Button loading={activating()} onClick={() => void doActivate()}>
                        {t("configRevision.activateConfirm")}
                      </Button>
                    </>
                  }
                >
                  <p class="muted">{t("configRevision.activeNote")}</p>
                </Dialog>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
