import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { A, useParams } from "@solidjs/router";
import { api } from "../api/client";
import type { RunDetailResponse } from "../../../src/panel/api/types";
import {
  Button,
  Card,
  CodeBlock,
  Dialog,
  ErrorState,
  IdText,
  KeyValue,
  PageHeader,
  RelativeTime,
  StatusPill,
  Table,
  useToast,
} from "../ui";
import { formatDateTime } from "../ui/time";
import { buttonClass } from "../ui/Button";
import { errorMessage, repoRef, stringifyUnknown, usePageTitle } from "./format";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "timed_out", "cancelled", "canceled", "rejected"]);

interface TimelineStep {
  label: string;
  at: number | null;
  state: "done" | "current" | "todo";
  detail?: string;
}

export function buildTimeline(detail: RunDetailResponse): TimelineStep[] {
  const { run, routing } = detail;
  const routedAt = routing?.createdAt ?? null;
  // Explicit server-computed anchors (RunDetail.dispatchedAt/startedAt/
  // finishedAt, derived from executions/step_runs/run rows) — no more
  // client-side approximations from the first execution/step timestamps.
  const dispatchedAt = run.dispatchedAt;
  const startedAt = run.startedAt;
  const finishedAt = run.finishedAt;
  const terminal = TERMINAL_STATUSES.has(run.status);

  const runningState: TimelineStep["state"] = terminal
    ? "done"
    : run.status === "running"
      ? "current"
      : "todo";
  const finishedState: TimelineStep["state"] = finishedAt !== null ? "done" : "todo";

  return [
    { label: "已受理", at: run.createdAt, state: "done" },
    { label: "已路由", at: routedAt, state: routedAt !== null ? "done" : "todo" },
    { label: "已派发", at: dispatchedAt, state: dispatchedAt !== null ? "done" : "todo" },
    {
      label: "运行中",
      at: startedAt,
      state: runningState,
      detail: terminal ? run.status : undefined,
    },
    {
      label: "已完成",
      at: finishedAt,
      state: finishedState,
      detail: run.status,
    },
  ];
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

export function ActivityDetailPage() {
  const params = useParams<{ runId: string }>();
  const runId = () => params.runId ?? "";
  const toast = useToast();
  const [confirmCancel, setConfirmCancel] = createSignal(false);
  const [cancelling, setCancelling] = createSignal(false);

  usePageTitle("运行详情");

  const [detailRes, { refetch }] = createResource(
    () => runId(),
    async (id) => api.run(id),
  );

  const canCancel = createMemo(() => {
    const detail = detailRes();
    return detail !== undefined && (detail.run.status === "queued" || detail.run.status === "accepted");
  });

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
        description="运行时间线（受理 → 路由 → 派发 → 运行 → 完成）与路由决策、步骤、执行明细。输入与上下文均为原文展示。"
        actions={
          <A href="/activity" class={buttonClass({ variant: "ghost" })}>
            返回活动列表
          </A>
        }
      />
      <Switch>
        <Match when={detailRes.loading}>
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
                  <Show when={canCancel()}>
                    <p>
                      <Button variant="danger" onClick={() => setConfirmCancel(true)}>
                        取消排队
                      </Button>
                    </p>
                  </Show>
                </Card>

                <Card title="运行信息">
                  <KeyValue
                    items={[
                      { label: "运行 ID", value: <IdText value={detail().run.id} /> },
                      {
                        label: "状态",
                        value: <StatusPill value={detail().run.status} />,
                      },
                      { label: "触发器", value: detail().run.triggerName },
                      {
                        label: "仓库 #编号",
                        value: repoRef(detail().run.repoFullName, detail().run.itemNumber),
                      },
                      {
                        label: "项目",
                        value: `${detail().run.projectId}（v${detail().run.configVersion}）`,
                      },
                      { label: "回执 ID", value: <IdText value={detail().run.receiptId} /> },
                      { label: "安装 ID", value: String(detail().run.installationId) },
                      {
                        label: "评论 ID",
                        value: detail().run.commentId === null ? "—" : String(detail().run.commentId),
                      },
                      { label: "错误", value: detail().run.error ?? "—" },
                      {
                        label: "排队通知已发送",
                        value: detail().run.queuedNoticeSent ? "是" : "否",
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
                </Card>

                <Card title="Prompt">
                  <CodeBlock code={detail().run.prompt} title="Prompt 原文" wrap />
                </Card>

                <Card title="输入（inputs）">
                  <CodeBlock code={stringifyUnknown(detail().run.inputs)} title="inputs JSON" wrap />
                </Card>

                <Card title="上下文（context）">
                  <details class="raw-json">
                    <summary>展开上下文原文</summary>
                    <CodeBlock code={detail().run.context} title="context 原文" wrap />
                  </details>
                </Card>

                <Card title="路由决策">
                  <Show when={detail().routing} fallback={<p class="muted">暂无路由决策记录</p>}>
                    {(routing) => (
                      <KeyValue
                        items={[
                          { label: "来源（source）", value: routing().source },
                          { label: "设备（daemon）", value: routing().daemonSlug },
                          { label: "环境（environment）", value: routing().environment },
                          {
                            label: "置信度（confidence）",
                            value: routing().confidence === null ? "—" : String(routing().confidence),
                          },
                          { label: "原因（reason）", value: routing().reason ?? "—" },
                          { label: "模型（model）", value: routing().model ?? "—" },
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
                  <h2 class="section-title">步骤（step_runs）</h2>
                  <Table
                    caption="步骤运行"
                    empty={detail().stepRuns.length === 0}
                    emptyTitle="暂无步骤记录"
                    emptyDescription="运行进入执行阶段后，步骤明细会显示在这里。"
                    columns={[
                      { label: "序号", align: "right" },
                      { label: "步骤" },
                      { label: "step_run ID" },
                      { label: "execution ID" },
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
                  <h2 class="section-title">执行（executions）</h2>
                  <Table
                    caption="执行记录"
                    empty={detail().executions.length === 0}
                    emptyTitle="暂无执行记录"
                    emptyDescription="设备开始执行后，execution 明细会显示在这里。"
                    columns={[
                      { label: "执行 ID" },
                      { label: "状态" },
                      { label: "设备" },
                      { label: "agent_id" },
                      { label: "截止期（启动 / 空闲 / 硬截止）" },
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
                          <td title={execution.daemonId}>
                            {execution.daemonId}
                          </td>
                          <td>{execution.agentId ?? "—"}</td>
                          <td>
                            <span class="cell-stack">
                              <span>
                                启动 <RelativeTime time={execution.startupDeadlineAt} />
                              </span>
                              <span class="cell-sub">
                                idle <RelativeTime time={execution.idleDeadlineAt} /> · hard{" "}
                                <RelativeTime time={execution.hardDeadlineAt} />
                              </span>
                            </span>
                          </td>
                          <td>{execution.summary ?? "—"}</td>
                          <td>{execution.error ?? "—"}</td>
                        </tr>
                      )}
                    </For>
                  </Table>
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
                      <Button variant="danger" loading={cancelling()} onClick={() => void doCancel()}>
                        确认取消排队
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
