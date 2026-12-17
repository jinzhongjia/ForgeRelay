import type { JSX } from "solid-js";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { ChevronDown, Plus } from "lucide-solid";
import { api } from "../api/client";
import type {
  CreatePairingKeyResponse,
  DeviceQueueResponse,
  DeviceSummary,
} from "../../../src/panel/api/types";
import {
  Button,
  Checkbox,
  CodeBlock,
  Dialog,
  ErrorState,
  Field,
  Input,
  KeyValue,
  PageHeader,
  RelativeTime,
  StatusPill,
  Switch as FormSwitch,
  Table,
  useToast,
} from "../ui";
import { countdownText, formatDateTime } from "../ui/time";
import {
  createLastUpdated,
  errorMessage,
  hasResourceData,
  refetchOrThrow,
  seg,
  shortId,
  trackResourceUpdated,
  usePageTitle,
} from "./format";

/* ------------------------------------------------------------------ */
/* Pairing dialog: the one-time key lives only in this dialog's local  */
/* state and is cleared the moment the dialog closes (any path).       */
/* ------------------------------------------------------------------ */

function meterBucket(percent: number): number {
  const clamped = Math.max(0, Math.min(100, Math.round(percent / 10) * 10));
  return clamped;
}

export function PairingDialog(props: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const [execute, setExecute] = createSignal(true);
  const [pending, setPending] = createSignal(false);
  const [result, setResult] = createSignal<CreatePairingKeyResponse | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());
  let timer: number | undefined;

  const stopTimer = () => {
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };

  const handleClose = () => {
    stopTimer();
    // Clear the one-time credential before the dialog unmounts.
    setResult(null);
    setPending(false);
    props.onClose();
  };

  onCleanup(() => {
    stopTimer();
    setResult(null);
  });

  const remainingMs = () => {
    const current = result();
    if (current === null) return 0;
    return Math.max(0, current.expiresAt - nowMs());
  };
  const totalMs = () => {
    const current = result();
    if (current === null) return 0;
    return Math.max(1, current.expiresAt - (Date.now() - 600_000));
  };
  const percent = () => {
    const total = totalMs();
    return total > 0 ? (remainingMs() / total) * 100 : 0;
  };

  const generate = async () => {
    setPending(true);
    try {
      const created = await api.createPairingKey({ execute: execute() });
      setResult(created);
      setNowMs(Date.now());
      stopTimer();
      timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    } catch (error) {
      toast.error(`生成配对码失败：${errorMessage(error)}`);
    } finally {
      setPending(false);
    }
  };

  const footer = () => (
    <Show
      when={result() !== null}
      fallback={
        <>
          <Button variant="ghost" onClick={handleClose}>
            取消
          </Button>
          <Button loading={pending()} onClick={() => void generate()}>
            <Plus size={16} />
            生成配对码
          </Button>
        </>
      }
    >
      <Button onClick={handleClose}>关闭</Button>
    </Show>
  );

  return (
    <Dialog
      open={props.open}
      title="配对新设备"
      description="生成一次性配对码后，在设备上运行页面显示的 paseo hub connect 命令完成配对。"
      onClose={handleClose}
      footer={footer()}
    >
      <Show
        when={result()}
        fallback={
          <div class="stack">
            <Checkbox
              checked={execute()}
              onChange={setExecute}
              label="允许执行 Hub 任务（hub.execute）"
              id="pairing-execute"
            />
            <p class="muted">
              配对码只在本次对话框显示一次，关闭后不可见，请妥善保存并勿写入日志。有效期 10 分钟。
            </p>
          </div>
        }
      >
        {(created) => (
          <div class="stack">
            <p>
              配对码（仅显示一次，有效期至 {formatDateTime(created().expiresAt)}
              ）。请在设备上运行以下命令完成配对：
            </p>
            <CodeBlock code={created().command} title="配对命令" wrap />
            <div class="stack">
              <span class="inline-flex">
                <span class="muted">剩余时间</span>
                <strong>{countdownText(remainingMs())}</strong>
                <span class="muted">（10:00 倒计时）</span>
              </span>
              <div
                class="meter"
                role="progressbar"
                aria-valuenow={Math.round(percent())}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="配对码剩余有效期"
              >
                <div class={`meter-fill meter-fill-${meterBucket(percent())}`} />
              </div>
            </div>
            <KeyValue
              items={[
                { label: "过期时间", value: <RelativeTime time={created().expiresAt} /> },
                { label: "时刻", value: formatDateTime(created().expiresAt) },
              ]}
            />
            <p class="muted">配对码只在本次对话框显示一次，关闭后不可见；页面刷新后不再出现。</p>
          </div>
        )}
      </Show>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Rename dialog                                                       */
/* ------------------------------------------------------------------ */

const SLUG_HINT = /^[a-z0-9][a-z0-9-]*$/;

export function RenameDialog(props: {
  device: DeviceSummary | null;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [slug, setSlug] = createSignal("");
  const [pending, setPending] = createSignal(false);

  createEffect(
    on(
      () => props.open,
      (isOpen) => {
        if (isOpen && props.device !== null) setSlug(props.device.slug);
      },
    ),
  );

  const currentSlug = () => props.device?.slug ?? "";
  const trimmed = () => slug().trim();
  const valid = () => {
    const value = trimmed();
    return value.length >= 1 && value.length <= 72 && SLUG_HINT.test(value);
  };
  const unchanged = () => trimmed() === currentSlug();

  const submit = async () => {
    const device = props.device;
    if (device === null) return;
    setPending(true);
    try {
      await api.renameDevice(device.id, trimmed());
      toast.success(`设备已重命名：${device.slug} → ${trimmed()}`);
      props.onDone();
      props.onClose();
    } catch (error) {
      toast.error(`重命名失败：${errorMessage(error)}`);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={props.open && props.device !== null}
      title="重命名设备"
      description={props.device !== null ? `当前 slug：${props.device.slug}` : undefined}
      onClose={props.onClose}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>
            取消
          </Button>
          <Button
            loading={pending()}
            disabled={!valid() || unchanged()}
            onClick={() => void submit()}
          >
            保存新 slug
          </Button>
        </>
      }
    >
      <Field
        label="新 slug"
        id="rename-slug"
        help="小写字母、数字与连字符，长度 1–72；保存后设备原 slug 立即失效。"
        error={
          slug() !== "" && !valid() ? "slug 格式无效（小写字母/数字/连字符，长度 1-72）" : undefined
        }
      >
        <Input
          id="rename-slug"
          value={slug()}
          autocomplete="off"
          placeholder="如 linux-box-2"
          onInput={(event) => setSlug(event.currentTarget.value)}
        />
      </Field>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Revoke dialog: the confirm button stays disabled until the typed    */
/* slug matches the device slug exactly.                               */
/* ------------------------------------------------------------------ */

export function RevokeDialog(props: {
  device: DeviceSummary | null;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [typed, setTyped] = createSignal("");
  const [pending, setPending] = createSignal(false);

  createEffect(
    on(
      () => props.open,
      (isOpen) => {
        if (isOpen) setTyped("");
      },
    ),
  );

  const slug = () => props.device?.slug ?? "";
  const canRevoke = () => props.device !== null && typed() === slug() && slug() !== "";

  const submit = async () => {
    const device = props.device;
    if (device === null || !canRevoke()) return;
    setPending(true);
    try {
      await api.revokeDevice(device.id, typed());
      toast.success(`设备 ${device.slug} 已吊销`);
      props.onDone();
      props.onClose();
    } catch (error) {
      toast.error(`吊销失败：${errorMessage(error)}`);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={props.open && props.device !== null}
      title="吊销设备"
      description={
        props.device !== null
          ? `吊销后设备 ${props.device.slug} 将无法再连接。请再次输入设备 slug「${props.device.slug}」确认。`
          : undefined
      }
      onClose={props.onClose}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={pending()}
            disabled={!canRevoke()}
            onClick={() => void submit()}
          >
            确认吊销
          </Button>
        </>
      }
    >
      <Field label="输入设备 slug 确认吊销" id="revoke-confirm-slug">
        <Input
          id="revoke-confirm-slug"
          value={typed()}
          autocomplete="off"
          placeholder={slug()}
          ariaLabel="输入设备 slug 确认吊销"
          onInput={(event) => setTyped(event.currentTarget.value)}
        />
      </Field>
      <p class="muted">删除入口已关闭：必须键入与设备 slug 完全一致的文本后才能吊销。</p>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Devices page                                                        */
/* ------------------------------------------------------------------ */

function DeviceRow(props: {
  device: DeviceSummary;
  expanded: boolean;
  onToggleQueue: () => void;
  onRename: () => void;
  onRevoke: () => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [executePending, setExecutePending] = createSignal(false);
  const [draftMax, setDraftMax] = createSignal(props.device.maxConcurrent);
  const [maxPending, setMaxPending] = createSignal(false);

  // Keep the stepper draft in sync when the server value refreshes.
  createEffect(() => {
    setDraftMax(props.device.maxConcurrent);
  });

  const device = () => props.device;

  const setExecute = async (enabled: boolean) => {
    setExecutePending(true);
    try {
      await api.setDeviceExecute(device().id, enabled);
      toast.success(`设备 ${device().slug} 的执行权限已${enabled ? "启用" : "禁用"}`);
      props.onChanged();
    } catch (error) {
      toast.error(`设置执行权限失败：${errorMessage(error)}`);
    } finally {
      setExecutePending(false);
    }
  };

  const saveMax = async () => {
    const value = draftMax();
    if (!Number.isInteger(value) || value < 0 || value > 100) {
      toast.error("最大并发数必须是 0 到 100 之间的整数");
      return;
    }
    setMaxPending(true);
    try {
      await api.setDeviceMaxConcurrent(device().id, value);
      toast.success(`设备 ${device().slug} 的最大并发已设置为 ${value}`);
      props.onChanged();
    } catch (error) {
      toast.error(`设置最大并发失败：${errorMessage(error)}`);
    } finally {
      setMaxPending(false);
    }
  };

  return (
    <tr>
      <td>
        <span class="cell-stack">
          <span class="inline-flex">
            <span class={`dot ${device().connected ? "dot-on" : "dot-off"}`} aria-hidden="true" />
            <strong>{device().slug}</strong>
          </span>
          <span class="cell-sub">{device().name}</span>
        </span>
      </td>
      <td>
        <span class="cell-stack">
          <span>{device().platform ?? "—"}</span>
          <span class="cell-sub">{device().version ?? "—"}</span>
        </span>
      </td>
      <td>
        <FormSwitch
          checked={device().canExecute}
          disabled={executePending()}
          ariaLabel={`允许设备 ${device().slug} 执行任务`}
          onChange={(value) => void setExecute(value)}
        />
      </td>
      <td>
        <span class="inline-flex">
          {/* biome-ignore lint/a11y/useSemanticElements: inline stepper inside a table cell, not a form fieldset */}
          <span class="stepper" role="group" aria-label={`设备 ${device().slug} 的最大并发`}>
            <button
              type="button"
              class="stepper-btn"
              aria-label="减少最大并发"
              disabled={maxPending()}
              onClick={() => setDraftMax((value) => Math.max(0, value - 1))}
            >
              −
            </button>
            <input
              class="stepper-input"
              type="number"
              min={0}
              max={100}
              value={draftMax()}
              aria-label="最大并发数"
              disabled={maxPending()}
              onChange={(event) => {
                const parsed = Number(event.currentTarget.value);
                if (Number.isInteger(parsed)) setDraftMax(parsed);
              }}
            />
            <button
              type="button"
              class="stepper-btn"
              aria-label="增加最大并发"
              disabled={maxPending()}
              onClick={() => setDraftMax((value) => Math.min(100, value + 1))}
            >
              +
            </button>
          </span>
          <Button
            variant="secondary"
            size="sm"
            loading={maxPending()}
            onClick={() => void saveMax()}
          >
            保存
          </Button>
        </span>
      </td>
      <td>
        运行中 {device().runningCount} / 排队 {device().queuedCount}
      </td>
      <td>
        <StatusPill value={device().status} />
      </td>
      <td>
        <RelativeTime time={device().lastSeenAt} />
      </td>
      <td>
        <span class="cell-actions">
          <Button variant="ghost" size="sm" onClick={props.onToggleQueue}>
            <ChevronDown size={14} />
            {props.expanded ? "收起队列" : "队列"}
          </Button>
          <Button variant="secondary" size="sm" onClick={props.onRename}>
            重命名
          </Button>
          <Button variant="danger" size="sm" onClick={props.onRevoke}>
            吊销
          </Button>
        </span>
      </td>
    </tr>
  );
}

export function DevicesPage() {
  usePageTitle("设备");
  const toast = useToast();
  const [devicesRes, { refetch, mutate: mutateDevices }] = createResource(() => api.devices());
  const { updatedAt, markUpdated } = createLastUpdated();
  trackResourceUpdated(devicesRes, markUpdated);
  const [pairingOpen, setPairingOpen] = createSignal(false);
  const [renameTarget, setRenameTarget] = createSignal<DeviceSummary | null>(null);
  const [revokeTarget, setRevokeTarget] = createSignal<DeviceSummary | null>(null);
  const [expandedId, setExpandedId] = createSignal<string | null>(null);
  const [searchParams] = useSearchParams();
  const [cancelPendingId, setCancelPendingId] = createSignal<string | null>(null);

  // Home quick link: /devices?pair=1 opens the pairing dialog once.
  onMount(() => {
    if (searchParams.pair === "1") setPairingOpen(true);
  });

  const [queueRes, { refetch: refetchQueue, mutate: mutateQueue }] = createResource(
    expandedId,
    async (deviceId) => {
      return api.deviceQueue(deviceId);
    },
  );

  // Manual refresh: refetch the device list plus any expanded queue and
  // only swap both in on success, so the old rows stay visible while
  // refetching and survive a failed refresh (error → PageHeader toast).
  const handleRefresh = async () => {
    const deviceId = expandedId();
    const [devicesData, queueData] = await Promise.all([
      hasResourceData(devicesRes) ? api.devices() : refetchOrThrow(devicesRes, refetch),
      deviceId !== null
        ? hasResourceData(queueRes)
          ? api.deviceQueue(deviceId)
          : refetchOrThrow(queueRes, refetchQueue)
        : Promise.resolve<DeviceQueueResponse | undefined>(undefined),
    ]);
    mutateDevices(devicesData);
    if (queueData !== undefined) mutateQueue(queueData);
    markUpdated();
  };

  const refreshAll = () => {
    void refetch();
    if (expandedId() !== null) void refetchQueue();
  };

  const cancelRun = async (runId: string) => {
    setCancelPendingId(runId);
    try {
      await api.cancelRun(runId);
      toast.success(`运行 ${shortId(runId)} 已取消排队`);
      refreshAll();
    } catch (error) {
      toast.error(`取消排队失败：${errorMessage(error)}`);
    } finally {
      setCancelPendingId(null);
    }
  };

  const devices = createMemo(() => devicesRes()?.devices ?? []);
  const queueDeviceId = () => expandedId();

  const validQueue = createMemo(() => {
    const deviceId = expandedId();
    const queue = queueRes();
    if (deviceId === null || queue === undefined || queue.deviceId !== deviceId) return undefined;
    return queue;
  });

  const queuePanel = (): JSX.Element => {
    const deviceId = queueDeviceId();
    if (deviceId === null) return null;
    return (
      <Show
        when={validQueue()}
        fallback={
          <Show
            when={queueRes.error !== undefined}
            fallback={<span class="skeleton skeleton-line" aria-hidden="true" />}
          >
            <span class="bad-text">{errorMessage(queueRes.error, "队列加载失败")}</span>
            <Button variant="secondary" size="sm" onClick={() => void refetchQueue()}>
              重试
            </Button>
          </Show>
        }
      >
        {(queue) => (
          <div class="stack">
            <strong>
              设备 {queue().slug} 的排队任务（{queue().queuedRuns.length}）
            </strong>
            <Show
              when={queue().queuedRuns.length > 0}
              fallback={<p class="muted">该设备当前没有排队任务。</p>}
            >
              <ul>
                <For each={queue().queuedRuns}>
                  {(run) => (
                    <li class="inline-flex">
                      <A href={`/activity/${seg(run.id)}`} title={run.id} class="mono">
                        {shortId(run.id)}
                      </A>
                      <Show
                        when={run.debounceUntil != null}
                        fallback={<StatusPill value={run.status} />}
                      >
                        <span class="cell-stack">
                          <span>等待推送稳定</span>
                          <span class="cell-sub">
                            预计开始：
                            <RelativeTime time={run.debounceUntil!} />
                          </span>
                        </span>
                      </Show>
                      <span>{run.triggerName}</span>
                      <span>
                        {run.itemNumber !== null
                          ? `${run.repoFullName}#${run.itemNumber}`
                          : run.repoFullName}
                      </span>
                      <RelativeTime time={run.createdAt} />
                      <Button
                        variant="danger"
                        size="sm"
                        loading={cancelPendingId() === run.id}
                        onClick={() => void cancelRun(run.id)}
                      >
                        取消排队
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>
        )}
      </Show>
    );
  };

  return (
    <>
      <PageHeader
        title="设备"
        description="已配对设备：在线状态、执行开关、并发上限与排队任务。"
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <Button onClick={() => setPairingOpen(true)}>
            <Plus size={16} />
            配对新设备
          </Button>
        }
      />
      <Switch>
        <Match when={devicesRes.loading && devicesRes.latest === undefined}>
          <Table
            loading
            caption="设备列表"
            columns={[
              { label: "设备" },
              { label: "平台 / 版本" },
              { label: "执行开关" },
              { label: "最大并发" },
              { label: "运行中 / 排队" },
              { label: "状态" },
              { label: "最后在线" },
              { label: "操作" },
            ]}
          />
        </Match>
        <Match when={devicesRes.error !== undefined}>
          <ErrorState
            message={errorMessage(devicesRes.error, "设备列表加载失败")}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={devices() !== undefined}>
          <Table
            caption="设备列表"
            empty={devices().length === 0}
            emptyTitle="暂无设备"
            emptyDescription="请先配对新设备：在设备上运行配对对话框生成的 paseo hub connect 命令。"
            emptyAction={
              <Button onClick={() => setPairingOpen(true)}>
                <Plus size={16} />
                配对新设备
              </Button>
            }
            columns={[
              { label: "设备" },
              { label: "平台 / 版本" },
              { label: "执行开关" },
              { label: "最大并发" },
              { label: "运行中 / 排队" },
              { label: "状态" },
              { label: "最后在线" },
              { label: "操作" },
            ]}
          >
            <For each={devices()}>
              {(device) => (
                <>
                  <DeviceRow
                    device={device}
                    expanded={expandedId() === device.id}
                    onToggleQueue={() =>
                      setExpandedId(expandedId() === device.id ? null : device.id)
                    }
                    onRename={() => setRenameTarget(device)}
                    onRevoke={() => setRevokeTarget(device)}
                    onChanged={refreshAll}
                  />
                  <Show when={expandedId() === device.id}>
                    <tr>
                      <td colspan={8}>{queuePanel()}</td>
                    </tr>
                  </Show>
                </>
              )}
            </For>
          </Table>
        </Match>
      </Switch>
      <PairingDialog open={pairingOpen()} onClose={() => setPairingOpen(false)} />
      <RenameDialog
        device={renameTarget()}
        open={renameTarget() !== null}
        onClose={() => setRenameTarget(null)}
        onDone={refreshAll}
      />
      <RevokeDialog
        device={revokeTarget()}
        open={revokeTarget() !== null}
        onClose={() => setRevokeTarget(null)}
        onDone={refreshAll}
      />
    </>
  );
}
