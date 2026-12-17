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
import { buttonClass } from "../ui/Button";
import { errorCodeLabelFor } from "../ui/status";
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
  label: string;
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
  // device therefore shows 已派发/运行中 as not reached.
  const dispatchedAt = run.dispatchedAt;
  const startedAt = run.startedAt;
  const finishedAt = run.finishedAt;
  const terminal = TERMINAL_STATUSES.has(run.status);

  const runningState: TimelineStep["state"] =
    startedAt === null ? "todo" : terminal || run.status !== "running" ? "done" : "current";
  const finishedState: TimelineStep["state"] = finishedAt !== null ? "done" : "todo";

  return [
    { label: "已受理", at: run.createdAt, state: "done" },
    { label: "已路由", at: routedAt, state: routedAt !== null ? "done" : "todo" },
    { label: "已派发", at: dispatchedAt, state: dispatchedAt !== null ? "done" : "todo" },
    {
      label: "运行中",
      at: startedAt,
      state: runningState,
    },
    {
      label: "已完成",
      at: finishedAt,
      state: finishedState,
      // Only a terminal run has a final status to show; a still-queued
      // or accepted run must not stamp its initial status (已受理) onto
      // the final step.
      detail: terminal ? run.status : undefined,
    },
  ];
}

/** Human summary of the configured/dispatched agent selection. */
export function agentLabel(agent: AgentSelection | null | undefined): string {
  if (agent === null || agent === undefined) return "—";
  const parts: string[] = [];
  if (agent.provider !== null) parts.push(agent.provider);
  parts.push(agent.model ?? "默认模型");
  if (agent.mode !== null) parts.push(agent.mode);
  if (agent.thinkingOptionId !== null) parts.push(`思考:${agent.thinkingOptionId}`);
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

/** Muted hint under the main "在 Paseo 中打开" button. */
export function paseoOpenHint(
  execution: Pick<ExecutionSummary, "status" | "background" | "autoArchive">,
): string {
  const parts = ["需要在这台电脑上安装 Paseo 应用，并已连接到该设备。"];
  if (execution.background) {
    parts.push("该任务在 Paseo 中默认隐藏，需要打开“显示后台任务”。");
  }
  if (execution.autoArchive && TERMINAL_STATUSES.has(execution.status)) {
    parts.push("工作区可能已自动归档。");
  }
  return parts.join(" ");
}

/** Distinct agent summaries in input order. */
export function uniqueAgentLabels(
  entries: ReadonlyArray<{ agent: AgentSelection | null }>,
): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of entries) {
    if (entry.agent === null) continue;
    const label = agentLabel(entry.agent);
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
  const view = createMemo(() => parseRunContext(props.context));
  return (
    <>
      <Show when={view().text} fallback={<p class="muted">没有上下文正文</p>}>
        {(text) => <CodeBlock code={text()} title="上下文正文" wrap />}
      </Show>
      <Show when={view().raw !== ""}>
        <details class="raw-json">
          <summary>查看完整数据</summary>
          <CodeBlock
            code={view().raw}
            title={view().isJson ? "上下文 JSON" : "上下文原文"}
            lang={view().isJson ? "json" : undefined}
            wrap
          />
        </details>
      </Show>
    </>
  );
}

function Timeline(props: { detail: RunDetailResponse }) {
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
              <span class="timeline-label">{step.label}</span>
              <span class="timeline-meta">
                <Show when={step.at !== null} fallback={<span>尚未到达</span>}>
                  <RelativeTime time={step.at} />（{formatDateTime(step.at)}）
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
  const [expanded, setExpanded] = createSignal(false);
  const isLong = () => props.text.length > SENT_PROMPT_LONG_CHARS;
  return (
    <div class="stack">
      <div class="section-head">
        <strong>{props.label}</strong>
        <Show when={isLong()}>
          <Button variant="ghost" size="sm" onClick={() => setExpanded((value) => !value)}>
            {expanded() ? "收起" : "展开"}
          </Button>
        </Show>
      </div>
      <Show when={props.text !== ""} fallback={<p class="muted">（无）</p>}>
        <Show
          when={!isLong() || expanded()}
          fallback={
            <p class="muted">内容较长（{props.text.length} 字符），已折叠。点击「展开」查看。</p>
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
      <summary>实际发送的提示词 · {props.executionId}</summary>
      <Switch>
        <Match when={props.sentPrompt.status === "not_sent"}>
          <p class="muted">未发送</p>
        </Match>
        <Match when={props.sentPrompt.status === "no_record"}>
          <p class="muted">无记录（升级前的执行）</p>
        </Match>
        <Match when={sent() !== null}>
          <div class="stack">
            <div class="section-head">
              <span class="field-help">
                以下为实际发给 agent 的完整文本，逐字一致；仅以纯文本显示。
              </span>
              <CopyButton
                text={`${sent()!.prefix}${sent()!.step}${sent()!.suffix}`}
                label="复制完整提示词"
                copiedLabel="已复制完整提示词"
              />
            </div>
            <SentPromptPart label="Hub 附加内容（开头）" text={sent()!.prefix} />
            <SentPromptPart label="步骤提示词" text={sent()!.step} />
            <SentPromptPart label="Hub 附加内容（结尾）" text={sent()!.suffix} />
          </div>
        </Match>
      </Switch>
    </details>
  );
}

export function ActivityDetailPage() {
  const params = useParams<{ runId: string }>();
  const runId = () => params.runId ?? "";
  const toast = useToast();
  const [confirmCancel, setConfirmCancel] = createSignal(false);
  const [cancelling, setCancelling] = createSignal(false);
  const [confirmStop, setConfirmStop] = createSignal(false);
  const [stopping, setStopping] = createSignal(false);

  usePageTitle("运行详情");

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
      toast.success("已停止运行");
      setConfirmStop(false);
      await refetch();
    } catch (error) {
      toast.error(`停止失败：${errorMessage(error)}`);
    } finally {
      setStopping(false);
    }
  };

  const doCancel = async () => {
    setCancelling(true);
    try {
      await api.cancelRun(runId());
      toast.success("已取消排队");
      setConfirmCancel(false);
      void refetch();
    } catch (error) {
      toast.error(`取消排队失败：${errorMessage(error)}`);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <>
      <PageHeader
        title="运行详情"
        description="查看运行进度、路由决策、步骤与执行明细。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <A href="/activity" class={buttonClass({ variant: "ghost" })}>
            返回活动列表
          </A>
        }
      />
      <Switch>
        <Match when={detailRes.loading && detailRes.latest === undefined}>
          <span class="skeleton skeleton-block" aria-hidden="true" />
        </Match>
        <Match when={detailRes.error !== undefined}>
          <ErrorState
            message={errorMessage(detailRes.error, "未找到该运行")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={detailRes() !== undefined}>
          <Show when={detailRes()}>
            {(detail) => (
              <>
                <Card title="时间线">
                  <Timeline detail={detail()} />
                  <div class="inline-flex paseo-actions">
                    <Show when={mainPaseoExecution()}>
                      {(execution) => (
                        <a
                          class={buttonClass({ variant: "secondary" })}
                          href={paseoHref(execution().paseoLink)!}
                          rel="noreferrer"
                        >
                          在 Paseo 中打开
                        </a>
                      )}
                    </Show>
                    <Show when={canCancel()}>
                      <Button variant="danger" onClick={() => setConfirmCancel(true)}>
                        取消排队
                      </Button>
                    </Show>
                    <Show when={canStop()}>
                      <Button variant="danger" onClick={() => setConfirmStop(true)}>
                        停止
                      </Button>
                    </Show>
                  </div>
                  <Show when={mainPaseoExecution()}>
                    {(execution) => <p class="muted paseo-hint">{paseoOpenHint(execution())}</p>}
                  </Show>
                </Card>

                <Card title="触发来源">
                  <KeyValue
                    items={[
                      {
                        label: "GitHub 事件",
                        value:
                          detail().trigger.eventName === null
                            ? "—"
                            : detail().trigger.action === null
                              ? detail().trigger.eventName!
                              : `${detail().trigger.eventName} · ${detail().trigger.action}`,
                      },
                      {
                        label: "Issue / PR",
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
                      { label: "标题", value: detail().trigger.title ?? "—" },
                      {
                        label: "触发者",
                        value: detail().trigger.actor ?? detail().trigger.senderLogin ?? "—",
                      },
                      {
                        label: "标签",
                        value:
                          detail().trigger.labels.length > 0
                            ? detail().trigger.labels.join("、")
                            : "—",
                      },
                      {
                        label: "Commit",
                        value:
                          detail().trigger.headSha === null ? (
                            "—"
                          ) : (
                            <IdText value={detail().trigger.headSha!} head={10} tail={6} />
                          ),
                      },
                      {
                        label: "触发评论 ID",
                        value:
                          detail().run.commentId === null ? "—" : String(detail().run.commentId),
                      },
                      {
                        label: "收到时间",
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

                <Card title="运行信息">
                  <KeyValue
                    items={[
                      { label: "运行 ID", value: <IdText value={detail().run.id} /> },
                      {
                        label: "状态",
                        value:
                          detail().run.debounceUntil != null ? (
                            <span>等待推送稳定</span>
                          ) : (
                            <StatusPill value={detail().run.status} />
                          ),
                      },
                      ...(detail().run.debounceUntil != null
                        ? [
                            {
                              label: "预计开始",
                              value: (
                                <span>
                                  <RelativeTime time={detail().run.debounceUntil} />（
                                  {formatDateTime(detail().run.debounceUntil)}）
                                </span>
                              ),
                            },
                          ]
                        : []),
                      { label: "触发器", value: detail().run.triggerName },
                      {
                        label: "仓库 #编号",
                        value: repoRef(detail().run.repoFullName, detail().run.itemNumber),
                      },
                      {
                        label: "执行模型",
                        value: uniqueAgentLabels(detail().executions).join("；") || "—",
                      },
                      {
                        label: "项目",
                        value: (
                          <span>
                            <A href={`/config/${seg(detail().run.projectId)}`}>
                              {detail().run.repoFullName}
                            </A>{" "}
                            （v{detail().run.configVersion}）
                          </span>
                        ),
                      },
                      {
                        label: "错误",
                        value:
                          detail().run.error === null
                            ? "—"
                            : errorCodeLabelFor(detail().run.error!),
                      },
                      {
                        label: "启动截止期",
                        value: <RelativeTime time={detail().run.startupDeadlineAt} />,
                      },
                      {
                        label: "总截止期",
                        value: <RelativeTime time={detail().run.deadlineAt} />,
                      },
                      {
                        label: "创建时间",
                        value: <RelativeTime time={detail().run.createdAt} />,
                      },
                      {
                        label: "更新时间",
                        value: <RelativeTime time={detail().run.updatedAt} />,
                      },
                    ]}
                  />
                  <details class="raw-json">
                    <summary>技术细节</summary>
                    <KeyValue
                      items={[
                        { label: "项目 ID", value: <IdText value={detail().run.projectId} /> },
                        { label: "回执 ID", value: <IdText value={detail().run.receiptId} /> },
                        { label: "安装 ID", value: String(detail().run.installationId) },
                        {
                          label: "评论 ID",
                          value:
                            detail().run.commentId === null ? "—" : String(detail().run.commentId),
                        },
                        {
                          label: "排队通知已发送",
                          value: detail().run.queuedNoticeSent ? "是" : "否",
                        },
                      ]}
                    />
                  </details>
                </Card>

                <Card title="触发内容">
                  <CodeBlock code={detail().run.prompt} title="触发内容原文" wrap />
                </Card>

                <Card title="输入">
                  <CodeBlock
                    code={stringifyUnknown(detail().run.inputs)}
                    title="输入 JSON"
                    lang="json"
                    wrap
                  />
                </Card>

                <Card title="上下文">
                  <RunContext context={detail().run.context} />
                </Card>

                <Card title="路由决策">
                  <Show when={detail().routing} fallback={<p class="muted">暂无路由决策记录</p>}>
                    {(routing) => (
                      <KeyValue
                        items={[
                          {
                            label: "路由来源",
                            value: <RoutingSourcePill value={routing().source} />,
                          },
                          { label: "设备", value: routing().daemonSlug },
                          { label: "环境", value: routing().environment },
                          {
                            label: "置信度",
                            value:
                              routing().confidence === null ? "—" : String(routing().confidence),
                          },
                          { label: "原因", value: routing().reason ?? "—" },
                          { label: "AI 路由模型", value: routing().model ?? "—" },
                          {
                            label: "决策时间",
                            value: <RelativeTime time={routing().createdAt} />,
                          },
                        ]}
                      />
                    )}
                  </Show>
                </Card>

                <section class="stack">
                  <h2 class="section-title">步骤</h2>
                  <Table
                    caption="步骤运行"
                    empty={detail().stepRuns.length === 0}
                    emptyTitle="暂无步骤记录"
                    emptyDescription="运行进入执行阶段后，步骤明细会显示在这里。"
                    columns={[
                      { label: "序号", align: "right" },
                      { label: "步骤" },
                      { label: "Agent / 模型" },
                      { label: "步骤运行 ID" },
                      { label: "执行 ID" },
                      { label: "状态" },
                      { label: "创建" },
                      { label: "更新" },
                    ]}
                  >
                    <For each={detail().stepRuns}>
                      {(step) => (
                        <tr>
                          <td class="num">{step.ordinal}</td>
                          <td>{step.stepId}</td>
                          <td>{agentLabel(step.agent)}</td>
                          <td>
                            <IdText value={step.id} />
                          </td>
                          <td>
                            <IdText value={step.executionId} />
                          </td>
                          <td>
                            <StatusPill value={step.status} />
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
                  <h2 class="section-title">执行记录</h2>
                  <Table
                    caption="执行记录"
                    empty={detail().executions.length === 0}
                    emptyTitle="暂无执行记录"
                    emptyDescription="设备开始执行后，执行明细会显示在这里。"
                    columns={[
                      { label: "执行 ID" },
                      { label: "状态" },
                      { label: "设备" },
                      { label: "Agent / 模型" },
                      { label: "Agent ID / 工作区" },
                      { label: "截止时间（启动 / 空闲 / 硬截止）" },
                      { label: "摘要" },
                      { label: "错误" },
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
                          <td>{agentLabel(execution.agent)}</td>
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
                                    在 Paseo 中打开
                                  </a>
                                )}
                              </Show>
                              <Show when={execution.workspaceId !== null}>
                                <span class="cell-sub">
                                  工作区 <IdText value={execution.workspaceId!} />
                                </span>
                              </Show>
                            </span>
                          </td>
                          <td>
                            <span class="cell-stack">
                              <span>
                                启动 <RelativeTime time={execution.startupDeadlineAt} />
                              </span>
                              <span class="cell-sub">
                                空闲 <RelativeTime time={execution.idleDeadlineAt} /> · 硬截止{" "}
                                <RelativeTime time={execution.hardDeadlineAt} />
                              </span>
                            </span>
                          </td>
                          <td>{execution.summary ?? "—"}</td>
                          <td>
                            {execution.error === null ? "—" : errorCodeLabelFor(execution.error)}
                          </td>
                        </tr>
                      )}
                    </For>
                  </Table>
                  <Show when={detail().executions.length > 0}>
                    <div class="stack">
                      <For each={detail().executions}>
                        {(execution) => (
                          <SentPromptDetails
                            executionId={execution.id}
                            sentPrompt={execution.sentPrompt}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                </section>

                <Dialog
                  open={confirmCancel()}
                  title="取消排队"
                  description="取消后该运行不会再被派发到设备执行。"
                  onClose={() => setConfirmCancel(false)}
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setConfirmCancel(false)}>
                        返回
                      </Button>
                      <Button
                        variant="danger"
                        loading={cancelling()}
                        onClick={() => void doCancel()}
                      >
                        确认取消排队
                      </Button>
                    </>
                  }
                >
                  <p class="muted">运行 ID：{detail().run.id}</p>
                </Dialog>

                <Dialog
                  open={confirmStop()}
                  title="停止运行"
                  description="停止后 Agent 会被中断，未完成的工作会保留在工作区，后续步骤不会再启动。"
                  onClose={() => setConfirmStop(false)}
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setConfirmStop(false)}>
                        返回
                      </Button>
                      <Button variant="danger" loading={stopping()} onClick={() => void doStop()}>
                        确认停止
                      </Button>
                    </>
                  }
                >
                  <p class="muted">运行 ID：{detail().run.id}</p>
                </Dialog>
              </>
            )}
          </Show>
        </Match>
      </Switch>
    </>
  );
}
