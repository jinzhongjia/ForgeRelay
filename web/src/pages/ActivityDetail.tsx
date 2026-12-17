import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { A, useParams } from "@solidjs/router";
import { api } from "../api/client";
import type {
  AgentSelection,
  ExecutionSentPrompt,
  ExecutionSummary,
  RunDetailResponse,
  RunTriggerInfo,
} from "../../../src/panel/api/types";
import {
  Button,
  Card,
  CodeBlock,
  CopyButton,
  Dialog,
  ErrorState,
  IdText,
  KeyValue,
  PageHeader,
  RelativeTime,
  RoutingSourcePill,
  StatusPill,
  Table,
  useToast,
} from "../ui";
import { formatDateTime } from "../ui/time";
import { translateForLocale, useI18n, type TranslationKey } from "../i18n";
import type { MessageParams } from "../../../src/i18n/core/messages";
import { closeParenFor, colonFor, openParenFor } from "../i18n/format";
import { buttonClass } from "../ui/Button";
import { errorCodeLabelFor, stepReasonLabelFor } from "../ui/status";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  repoRef,
  safeHttpsUrl,
  seg,
  stringifyUnknown,
  trackResourceUpdated,
  usePageTitle,
} from "./format";

const TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "canceled",
  "rejected",
]);

interface TimelineStep {
  labelKey: TranslationKey;
  at: number | null;
  state: "done" | "current" | "todo";
  detail?: string;
}

export function buildTimeline(detail: RunDetailResponse): TimelineStep[] {
  const { run, routing } = detail;
  const routedAt = routing?.createdAt ?? null;
  // Server-computed anchors (RunDetail.dispatchedAt/startedAt/finishedAt,
  // S2): dispatchedAt is null until an execution exists, startedAt is
  // null until an execution actually reached running, finishedAt is
  // null until the run is terminal. A queued run waiting on an offline
  // device therefore shows dispatched/running as not reached.
  const dispatchedAt = run.dispatchedAt;
  const startedAt = run.startedAt;
  const finishedAt = run.finishedAt;
  const terminal = TERMINAL_STATUSES.has(run.status);

  const runningState: TimelineStep["state"] =
    startedAt === null ? "todo" : terminal || run.status !== "running" ? "done" : "current";
  const finishedState: TimelineStep["state"] = finishedAt !== null ? "done" : "todo";

  return [
    { labelKey: "activityDetail.timelineAccepted", at: run.createdAt, state: "done" },
    {
      labelKey: "activityDetail.timelineRouted",
      at: routedAt,
      state: routedAt !== null ? "done" : "todo",
    },
    {
      labelKey: "activityDetail.timelineDispatched",
      at: dispatchedAt,
      state: dispatchedAt !== null ? "done" : "todo",
    },
    {
      labelKey: "activityDetail.timelineRunning",
      at: startedAt,
      state: runningState,
    },
    {
      labelKey: "activityDetail.timelineFinished",
      at: finishedAt,
      state: finishedState,
      // Only a terminal run has a final status to show; a still-queued
      // or accepted run must not stamp its initial status (accepted) onto
      // the final step.
      detail: terminal ? run.status : undefined,
    },
  ];
}

type Translate = (key: TranslationKey, params?: MessageParams) => string;

const fallbackT: Translate = (key, params) => translateForLocale("zh-CN", key, params);

/** Human summary of the configured/dispatched agent selection. */
export function agentLabel(
  agent: AgentSelection | null | undefined,
  t: Translate = fallbackT,
): string {
  if (agent === null || agent === undefined) return "—";
  const parts: string[] = [];
  if (agent.provider !== null) parts.push(agent.provider);
  parts.push(agent.model ?? t("activityDetail.defaultModel"));
  if (agent.mode !== null) parts.push(agent.mode);
  if (agent.thinkingOptionId !== null) {
    parts.push(t("activityDetail.thinkingPrefix", { value: agent.thinkingOptionId }));
  }
  return parts.join(" · ");
}

const LIVE_EXECUTION_STATUSES = new Set(["pending", "spawning", "running"]);
const PASEO_LINK_PREFIX = "paseo://h/";

/** Render a Paseo link only when it has the exact custom-scheme prefix. */
export function paseoHref(link: string | null | undefined): string | null {
  if (typeof link !== "string" || !link.startsWith(PASEO_LINK_PREFIX)) return null;
  return link;
}

/**
 * Main overview link target: prefer a live execution with a valid link,
 * then the newest by createdAt (ties: later in the API's ASC list).
 */
export function selectMainPaseoExecution(
  executions: ReadonlyArray<ExecutionSummary>,
): ExecutionSummary | null {
  const linked = executions.filter((execution) => paseoHref(execution.paseoLink) !== null);
  if (linked.length === 0) return null;
  const live = linked.filter((execution) => LIVE_EXECUTION_STATUSES.has(execution.status));
  const pool = live.length > 0 ? live : linked;
  return pool.reduce((newest, execution) =>
    execution.createdAt >= newest.createdAt ? execution : newest,
  );
}

/** Muted hint under the main "Open in Paseo" button. */
export function paseoOpenHint(
  execution: Pick<ExecutionSummary, "status" | "background" | "autoArchive">,
  t: Translate = fallbackT,
): string {
  const parts = [t("activityDetail.paseoHintInstall")];
  if (execution.background) {
    parts.push(t("activityDetail.paseoHintBackground"));
  }
  if (execution.autoArchive && TERMINAL_STATUSES.has(execution.status)) {
    parts.push(t("activityDetail.paseoHintArchived"));
  }
  return parts.join(" ");
}

/** Distinct agent summaries in input order. */
export function uniqueAgentLabels(
  entries: ReadonlyArray<{ agent: AgentSelection | null }>,
  t: Translate = fallbackT,
): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of entries) {
    if (entry.agent === null) continue;
    const label = agentLabel(entry.agent, t);
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

/** Display label for the triggering issue/PR, preferring a safe https link. */
export function triggerItemText(trigger: RunTriggerInfo, repoFullName: string): string {
  const ref = repoRef(repoFullName, trigger.itemNumber);
  if (trigger.itemType === "pull_request") return `PR · ${ref}`;
  if (trigger.itemType === "issue") return `Issue · ${ref}`;
  return ref;
}

export interface RunContextView {
  /** `contextText`: the readable text behind `${{ paseo.context }}`. */
  text: string | null;
  /** Stored context, indented when it is JSON and verbatim otherwise. */
  raw: string;
  isJson: boolean;
}

/** Split the stored context into its readable text and the full record. */
export function parseRunContext(context: string): RunContextView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(context) as unknown;
  } catch {
    return { text: null, raw: context, isJson: false };
  }
  const text =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)["contextText"]
      : undefined;
  return {
    text: typeof text === "string" && text.trim() !== "" ? text : null,
    raw: JSON.stringify(parsed, null, 2),
    isJson: true,
  };
}

export function RunContext(props: { context: string }) {
  const { t } = useI18n();
  const view = createMemo(() => parseRunContext(props.context));
  return (
    <>
      <Show when={view().text} fallback={<p class="muted">{t("activityDetail.contextEmpty")}</p>}>
        {(text) => <CodeBlock code={text()} title={t("activityDetail.contextText")} wrap />}
      </Show>
      <Show when={view().raw !== ""}>
        <details class="raw-json">
          <summary>{t("activityDetail.contextViewFull")}</summary>
          <CodeBlock
            code={view().raw}
            title={view().isJson ? t("activityDetail.contextJson") : t("activityDetail.contextRaw")}
            lang={view().isJson ? "json" : undefined}
            wrap
          />
        </details>
      </Show>
    </>
  );
}

function Timeline(props: { detail: RunDetailResponse }) {
  const { t, locale } = useI18n();
  const steps = createMemo(() => buildTimeline(props.detail));
  return (
    <ol class="timeline">
      <For each={steps()}>
        {(step) => (
          <li
            class={`timeline-item ${step.state === "done" ? "is-done" : step.state === "current" ? "is-current" : "is-todo"}`}
          >
            <span class="timeline-dot" aria-hidden="true" />
            <span class="timeline-body">
              <span class="timeline-label">{t(step.labelKey)}</span>
              <span class="timeline-meta">
                <Show
                  when={step.at !== null}
                  fallback={<span>{t("activityDetail.notReached")}</span>}
                >
                  <RelativeTime time={step.at} />
                  {openParenFor(locale())}
                  {formatDateTime(step.at, locale())}
                  {closeParenFor(locale())}
                </Show>
                <Show when={step.detail !== undefined}>
                  {" "}
                  · <StatusPill value={step.detail!} />
                </Show>
              </span>
            </span>
          </li>
        )}
      </For>
    </ol>
  );
}

/** Prompt parts longer than this are collapsed behind an expand action. */
export const SENT_PROMPT_LONG_CHARS = 4000;

function SentPromptPart(props: { label: string; text: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = createSignal(false);
  const isLong = () => props.text.length > SENT_PROMPT_LONG_CHARS;
  return (
    <div class="stack">
      <div class="section-head">
        <strong>{props.label}</strong>
        <Show when={isLong()}>
          <Button variant="ghost" size="sm" onClick={() => setExpanded((value) => !value)}>
            {expanded() ? t("activityDetail.collapse") : t("activityDetail.expand")}
          </Button>
        </Show>
      </div>
      <Show when={props.text !== ""} fallback={<p class="muted">{t("activityDetail.none")}</p>}>
        <Show
          when={!isLong() || expanded()}
          fallback={
            <p class="muted">{t("activityDetail.longCollapsed", { count: props.text.length })}</p>
          }
        >
          <CodeBlock code={props.text} wrap />
        </Show>
      </Show>
    </div>
  );
}

/**
 * Per-execution actual sent prompt (issue #35): plain text only, parts in
 * order, with one copy action copying the exact concatenation.
 */
export function SentPromptDetails(props: { executionId: string; sentPrompt: ExecutionSentPrompt }) {
  const { t } = useI18n();
  const sent = () =>
    props.sentPrompt.status === "sent"
      ? {
          prefix: props.sentPrompt.prefix,
          step: props.sentPrompt.step,
          suffix: props.sentPrompt.suffix,
        }
      : null;
  return (
    <details class="raw-json" data-testid={`sent-prompt-${props.executionId}`}>
      <summary>{t("activityDetail.sentPromptSummary", { executionId: props.executionId })}</summary>
      <Switch>
        <Match when={props.sentPrompt.status === "not_sent"}>
          <p class="muted">{t("activityDetail.notSent")}</p>
        </Match>
        <Match when={props.sentPrompt.status === "no_record"}>
          <p class="muted">{t("activityDetail.noRecord")}</p>
        </Match>
        <Match when={sent() !== null}>
          <div class="stack">
            <div class="section-head">
              <span class="field-help">{t("activityDetail.sentPromptHelp")}</span>
              <CopyButton
                text={`${sent()!.prefix}${sent()!.step}${sent()!.suffix}`}
                label={t("activityDetail.copyFullPrompt")}
                copiedLabel={t("activityDetail.copiedFullPrompt")}
              />
            </div>
            <SentPromptPart label={t("activityDetail.hubPrefix")} text={sent()!.prefix} />
            <SentPromptPart label={t("activityDetail.stepPrompt")} text={sent()!.step} />
            <SentPromptPart label={t("activityDetail.hubSuffix")} text={sent()!.suffix} />
          </div>
        </Match>
      </Switch>
    </details>
  );
}

export function ActivityDetailPage() {
  const { t, locale } = useI18n();
  const params = useParams<{ runId: string }>();
  const runId = () => params.runId ?? "";
  const toast = useToast();
  const [confirmCancel, setConfirmCancel] = createSignal(false);
  const [cancelling, setCancelling] = createSignal(false);
  const [confirmStop, setConfirmStop] = createSignal(false);
  const [stopping, setStopping] = createSignal(false);

  usePageTitle(() => t("activityDetail.title"));

  const [detailRes, { refetch, mutate }] = createResource(
    () => runId(),
    async (id) => api.run(id),
  );
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(detailRes, markUpdated);

  // Manual refresh: swap in only on success so the timeline/detail stay
  // visible while refetching and survive a failed refresh.
  const handleRefresh = async () => {
    const data = hasResourceData(detailRes)
      ? await api.run(runId())
      : await refetchOrThrow(detailRes, refetch);
    mutate(data);
    markUpdated();
  };

  const hasLiveExecution = createMemo(() => {
    const detail = detailRes();
    if (detail === undefined) return false;
    return detail.executions.some(
      (execution) =>
        execution.status === "pending" ||
        execution.status === "spawning" ||
        execution.status === "running",
    );
  });

  const canStop = createMemo(() => {
    const detail = detailRes();
    if (detail === undefined) return false;
    if (detail.run.status === "running") return true;
    return (
      (detail.run.status === "queued" || detail.run.status === "accepted") && hasLiveExecution()
    );
  });

  const canCancel = createMemo(() => {
    const detail = detailRes();
    return (
      detail !== undefined &&
      (detail.run.status === "queued" || detail.run.status === "accepted") &&
      !hasLiveExecution()
    );
  });

  const mainPaseoExecution = createMemo(() => {
    const detail = detailRes();
    return detail === undefined ? null : selectMainPaseoExecution(detail.executions);
  });

  const doStop = async () => {
    setStopping(true);
    try {
      await api.stopRun(runId());
      toast.success(t("activityDetail.stopped"));
      setConfirmStop(false);
      await refetch();
    } catch (error) {
      toast.error(
        t("activityDetail.stopFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setStopping(false);
    }
  };

  const doCancel = async () => {
    setCancelling(true);
    try {
      await api.cancelRun(runId());
      toast.success(t("activityDetail.cancelled"));
      setConfirmCancel(false);
      void refetch();
    } catch (error) {
      toast.error(
        t("activityDetail.cancelFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setCancelling(false);
    }
  };

  return (
    <>
      <PageHeader
        title={t("activityDetail.title")}
        description={t("activityDetail.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <A href="/activity" class={buttonClass({ variant: "ghost" })}>
            {t("activityDetail.backToActivity")}
          </A>
        }
      />
      <Switch>
        <Match when={detailRes.loading && detailRes.latest === undefined}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={detailRes.error !== undefined}>
          <ErrorState
            message={errorMessage(detailRes.error, t("activityDetail.runNotFound"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={detailRes() !== undefined}>
          <Show when={detailRes()}>
            {(detail) => (
              <>
                <Card title={t("activityDetail.timeline")}>
                  <Timeline detail={detail()} />
                  <div class="inline-flex paseo-actions">
                    <Show when={mainPaseoExecution()}>
                      {(execution) => (
                        <a
                          class={buttonClass({ variant: "secondary" })}
                          href={paseoHref(execution().paseoLink)!}
                          rel="noreferrer"
                        >
                          {t("activityDetail.paseoOpen")}
                        </a>
                      )}
                    </Show>
                    <Show when={canCancel()}>
                      <Button variant="danger" onClick={() => setConfirmCancel(true)}>
                        {t("activityDetail.cancel")}
                      </Button>
                    </Show>
                    <Show when={canStop()}>
                      <Button variant="danger" onClick={() => setConfirmStop(true)}>
                        {t("activityDetail.stop")}
                      </Button>
                    </Show>
                  </div>
                  <Show when={mainPaseoExecution()}>
                    {(execution) => <p class="muted paseo-hint">{paseoOpenHint(execution(), t)}</p>}
                  </Show>
                </Card>

                <Card title={t("activityDetail.triggerSource")}>
                  <KeyValue
                    items={[
                      {
                        label:
                          detail().trigger.eventName === "schedule.tick"
                            ? t("activityDetail.scheduleSource")
                            : t("activityDetail.githubEvent"),
                        value:
                          detail().trigger.eventName === null
                            ? "—"
                            : detail().trigger.eventName === "schedule.tick"
                              ? t("event.schedule.tick")
                              : detail().trigger.action === null
                                ? detail().trigger.eventName!
                                : `${detail().trigger.eventName} · ${detail().trigger.action}`,
                      },
                      {
                        label: t("activityDetail.issueOrPr"),
                        value: (
                          <Show
                            when={safeHttpsUrl(detail().trigger.url)}
                            fallback={triggerItemText(detail().trigger, detail().run.repoFullName)}
                          >
                            <a
                              href={safeHttpsUrl(detail().trigger.url)!}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {triggerItemText(detail().trigger, detail().run.repoFullName)}
                            </a>
                          </Show>
                        ),
                      },
                      {
                        label: t("activityDetail.titleField"),
                        value: detail().trigger.title ?? "—",
                      },
                      {
                        label: t("activityDetail.actor"),
                        value: detail().trigger.actor ?? detail().trigger.senderLogin ?? "—",
                      },
                      {
                        label: t("activityDetail.labels"),
                        value:
                          detail().trigger.labels.length > 0
                            ? detail().trigger.labels.join(locale() === "zh-CN" ? "、" : ", ")
                            : "—",
                      },
                      {
                        label: t("activityDetail.commit"),
                        value:
                          detail().trigger.headSha === null ? (
                            "—"
                          ) : (
                            <IdText value={detail().trigger.headSha!} head={10} tail={6} />
                          ),
                      },
                      {
                        label: t("activityDetail.triggerCommentId"),
                        value:
                          detail().run.commentId === null ? "—" : String(detail().run.commentId),
                      },
                      {
                        label: t("activityDetail.receivedAt"),
                        value:
                          detail().trigger.receivedAt === null ? (
                            "—"
                          ) : (
                            <RelativeTime time={detail().trigger.receivedAt} />
                          ),
                      },
                    ]}
                  />
                </Card>

                <Card title={t("activityDetail.runInfo")}>
                  <KeyValue
                    items={[
                      { label: t("table.runId"), value: <IdText value={detail().run.id} /> },
                      {
                        label: t("table.status"),
                        value:
                          detail().run.debounceUntil != null ? (
                            <span>{t("activityDetail.debounceWaiting")}</span>
                          ) : (
                            <StatusPill value={detail().run.status} />
                          ),
                      },
                      ...(detail().run.debounceUntil != null
                        ? [
                            {
                              label: t("activityDetail.expectedStart"),
                              value: (
                                <span>
                                  <RelativeTime time={detail().run.debounceUntil} />
                                  {openParenFor(locale())}
                                  {formatDateTime(detail().run.debounceUntil, locale())}
                                  {closeParenFor(locale())}
                                </span>
                              ),
                            },
                          ]
                        : []),
                      { label: t("table.trigger"), value: detail().run.triggerName },
                      {
                        label: t("table.repoItem"),
                        value: repoRef(detail().run.repoFullName, detail().run.itemNumber),
                      },
                      {
                        label: t("table.agentModel"),
                        value:
                          uniqueAgentLabels(detail().executions, t).join(
                            locale() === "zh-CN" ? "；" : "; ",
                          ) || "—",
                      },
                      {
                        label: t("activityDetail.project"),
                        value: (
                          <span>
                            <A href={`/config/${seg(detail().run.projectId)}`}>
                              {detail().run.repoFullName}
                            </A>
                            {openParenFor(locale())}v{detail().run.configVersion}
                            {closeParenFor(locale())}
                          </span>
                        ),
                      },
                      {
                        label: t("activityDetail.error"),
                        value:
                          detail().run.error === null
                            ? "—"
                            : errorCodeLabelFor(detail().run.error!, t),
                      },
                      {
                        label: t("activityDetail.startupDeadline"),
                        value: <RelativeTime time={detail().run.startupDeadlineAt} />,
                      },
                      {
                        label: t("activityDetail.totalDeadline"),
                        value: <RelativeTime time={detail().run.deadlineAt} />,
                      },
                      {
                        label: t("table.createdAt"),
                        value: <RelativeTime time={detail().run.createdAt} />,
                      },
                      {
                        label: t("common.updatedAtLabel"),
                        value: <RelativeTime time={detail().run.updatedAt} />,
                      },
                    ]}
                  />
                  <details class="raw-json">
                    <summary>{t("activityDetail.technicalDetails")}</summary>
                    <KeyValue
                      items={[
                        {
                          label: t("activityDetail.projectId"),
                          value: <IdText value={detail().run.projectId} />,
                        },
                        {
                          label: t("activityDetail.receiptId"),
                          value: <IdText value={detail().run.receiptId} />,
                        },
                        {
                          label: t("activityDetail.installationId"),
                          value: String(detail().run.installationId),
                        },
                        {
                          label: t("activityDetail.commentId"),
                          value:
                            detail().run.commentId === null ? "—" : String(detail().run.commentId),
                        },
                        {
                          label: t("activityDetail.queuedNoticeSent"),
                          value: detail().run.queuedNoticeSent
                            ? t("activityDetail.yes")
                            : t("activityDetail.no"),
                        },
                      ]}
                    />
                  </details>
                </Card>

                <Card title={t("activityDetail.prompt")}>
                  <CodeBlock
                    code={detail().run.prompt}
                    title={t("activityDetail.promptRaw")}
                    wrap
                  />
                </Card>

                <Card title={t("activityDetail.input")}>
                  <CodeBlock
                    code={stringifyUnknown(detail().run.inputs)}
                    title={t("activityDetail.inputJson")}
                    lang="json"
                    wrap
                  />
                </Card>

                <Card title={t("activityDetail.context")}>
                  <RunContext context={detail().run.context} />
                </Card>

                <Card title={t("activityDetail.routingDecision")}>
                  <Show
                    when={detail().routing}
                    fallback={<p class="muted">{t("activityDetail.noRouting")}</p>}
                  >
                    {(routing) => (
                      <KeyValue
                        items={[
                          {
                            label: t("table.routingSource"),
                            value: <RoutingSourcePill value={routing().source} />,
                          },
                          { label: t("table.device"), value: routing().daemonSlug },
                          { label: t("common.environment"), value: routing().environment },
                          {
                            label: t("activityDetail.confidence"),
                            value:
                              routing().confidence === null ? "—" : String(routing().confidence),
                          },
                          { label: t("activityDetail.reason"), value: routing().reason ?? "—" },
                          { label: t("activityDetail.model"), value: routing().model ?? "—" },
                          {
                            label: t("activityDetail.decisionTime"),
                            value: <RelativeTime time={routing().createdAt} />,
                          },
                        ]}
                      />
                    )}
                  </Show>
                </Card>

                <section class="stack">
                  <h2 class="section-title">{t("activityDetail.steps")}</h2>
                  <Table
                    caption={t("activityDetail.steps")}
                    empty={detail().stepRuns.length === 0}
                    emptyTitle={t("activityDetail.noSteps")}
                    emptyDescription={t("activityDetail.noStepsDescription")}
                    columns={[
                      { label: t("activityDetail.ordinal"), align: "right" },
                      { label: t("activityDetail.step") },
                      { label: t("activityDetail.agentModel") },
                      { label: t("activityDetail.stepRunId") },
                      { label: t("activityDetail.executionId") },
                      { label: t("table.status") },
                      { label: t("activityDetail.created") },
                      { label: t("activityDetail.updated") },
                    ]}
                  >
                    <For each={detail().stepRuns}>
                      {(step) => (
                        <tr>
                          <td class="num">{step.ordinal}</td>
                          <td>{step.stepId}</td>
                          <td>{agentLabel(step.agent, t)}</td>
                          <td>
                            <IdText value={step.id} />
                          </td>
                          <td>
                            <IdText value={step.executionId} />
                          </td>
                          <td>
                            <span class="cell-stack">
                              <StatusPill value={step.status} />
                              <Show when={step.reason !== null}>
                                <span class="cell-sub">{stepReasonLabelFor(step.reason!, t)}</span>
                              </Show>
                            </span>
                          </td>
                          <td>
                            <RelativeTime time={step.createdAt} />
                          </td>
                          <td>
                            <RelativeTime time={step.updatedAt} />
                          </td>
                        </tr>
                      )}
                    </For>
                  </Table>
                </section>

                <section class="stack">
                  <h2 class="section-title">{t("activityDetail.executions")}</h2>
                  <Table
                    caption={t("activityDetail.executions")}
                    empty={detail().executions.length === 0}
                    emptyTitle={t("activityDetail.noExecutions")}
                    emptyDescription={t("activityDetail.noExecutionsDescription")}
                    columns={[
                      { label: t("activityDetail.executionId") },
                      { label: t("table.status") },
                      { label: t("table.device") },
                      { label: t("activityDetail.agentModel") },
                      { label: t("activityDetail.agentWorkspace") },
                      { label: t("activityDetail.deadlines") },
                      { label: t("common.summary") },
                      { label: t("activityDetail.error") },
                    ]}
                  >
                    <For each={detail().executions}>
                      {(execution) => (
                        <tr>
                          <td>
                            <IdText value={execution.id} />
                          </td>
                          <td>
                            <StatusPill value={execution.status} />
                          </td>
                          <td title={execution.daemonId}>{execution.daemonId}</td>
                          <td>{agentLabel(execution.agent, t)}</td>
                          <td>
                            <span class="cell-stack">
                              <span>
                                <Show when={execution.agentId !== null} fallback="—">
                                  <IdText value={execution.agentId!} />
                                </Show>
                              </span>
                              <Show when={paseoHref(execution.paseoLink)}>
                                {(href) => (
                                  <a class="paseo-link-small" href={href()} rel="noreferrer">
                                    {t("activityDetail.paseoOpen")}
                                  </a>
                                )}
                              </Show>
                              <Show when={execution.workspaceId !== null}>
                                <span class="cell-sub">
                                  {t("activityDetail.workspace")}{" "}
                                  <IdText value={execution.workspaceId!} />
                                </span>
                              </Show>
                            </span>
                          </td>
                          <td>
                            <span class="cell-stack">
                              <span>
                                {t("activityDetail.startup")}{" "}
                                <RelativeTime time={execution.startupDeadlineAt} />
                              </span>
                              <span class="cell-sub">
                                {t("activityDetail.idle")}{" "}
                                <RelativeTime time={execution.idleDeadlineAt} /> ·{" "}
                                {t("activityDetail.hardDeadline")}{" "}
                                <RelativeTime time={execution.hardDeadlineAt} />
                              </span>
                            </span>
                          </td>
                          <td>{execution.summary ?? "—"}</td>
                          <td>
                            {execution.error === null ? "—" : errorCodeLabelFor(execution.error, t)}
                          </td>
                        </tr>
                      )}
                    </For>
                  </Table>
                  <Show when={detail().executions.length > 0}>
                    <div class="stack">
                      <For each={detail().executions}>
                        {(execution) => (
                          <>
                            <Show
                              when={execution.output !== null && execution.output !== undefined}
                            >
                              <details
                                class="raw-json"
                                data-testid={`execution-output-${execution.id}`}
                              >
                                <summary>
                                  {t("activityDetail.output")} · {execution.id}
                                </summary>
                                <CodeBlock
                                  code={
                                    typeof execution.output === "string"
                                      ? execution.output
                                      : (JSON.stringify(execution.output, null, 2) ?? "")
                                  }
                                  title={t("activityDetail.output")}
                                  lang="json"
                                  wrap
                                />
                              </details>
                            </Show>
                            <SentPromptDetails
                              executionId={execution.id}
                              sentPrompt={execution.sentPrompt}
                            />
                          </>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>

                <Dialog
                  open={confirmCancel()}
                  title={t("activityDetail.cancel")}
                  description={t("activityDetail.cancelDescription")}
                  onClose={() => setConfirmCancel(false)}
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setConfirmCancel(false)}>
                        {t("activityDetail.return")}
                      </Button>
                      <Button
                        variant="danger"
                        loading={cancelling()}
                        onClick={() => void doCancel()}
                      >
                        {t("activityDetail.cancelConfirm")}
                      </Button>
                    </>
                  }
                >
                  <p class="muted">
                    {t("table.runId")}
                    {colonFor(locale())}
                    {detail().run.id}
                  </p>
                </Dialog>

                <Dialog
                  open={confirmStop()}
                  title={t("activityDetail.stopTitle")}
                  description={t("activityDetail.stopDescription")}
                  onClose={() => setConfirmStop(false)}
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setConfirmStop(false)}>
                        {t("activityDetail.return")}
                      </Button>
                      <Button variant="danger" loading={stopping()} onClick={() => void doStop()}>
                        {t("activityDetail.stopConfirm")}
                      </Button>
                    </>
                  }
                >
                  <p class="muted">
                    {t("table.runId")}
                    {colonFor(locale())}
                    {detail().run.id}
                  </p>
                </Dialog>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
