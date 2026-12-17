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
import { useI18n } from "../i18n";
import { closeParenFor, openParenFor } from "../i18n/format";

/* ------------------------------------------------------------------ */
/* Pairing dialog: the one-time key lives only in this dialog's local  */
/* state and is cleared the moment the dialog closes (any path).       */
/* ------------------------------------------------------------------ */

function meterBucket(percent: number): number {
  const clamped = Math.max(0, Math.min(100, Math.round(percent / 10) * 10));
  return clamped;
}

export function PairingDialog(props: { open: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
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
      toast.error(
        t("devices.generateFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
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
            {t("action.cancel")}
          </Button>
          <Button loading={pending()} onClick={() => void generate()}>
            <Plus size={16} />
            {t("devices.generate")}
          </Button>
        </>
      }
    >
      <Button onClick={handleClose}>{t("devices.close")}</Button>
    </Show>
  );

  return (
    <Dialog
      open={props.open}
      title={t("devices.pairingTitle")}
      description={t("devices.pairingDescription")}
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
              label={t("devices.pairingExecute")}
              id="pairing-execute"
            />
            <p class="muted">{t("devices.pairingNote")}</p>
          </div>
        }
      >
        {(created) => (
          <div class="stack">
            <p>
              {t("devices.pairingCodeIntro", {
                time: formatDateTime(created().expiresAt, locale()),
              })}
            </p>
            <CodeBlock code={created().command} title={t("devices.commandTitle")} wrap />
            <div class="stack">
              <span class="inline-flex">
                <span class="muted">{t("devices.remainingTime")}</span>
                <strong>{countdownText(remainingMs())}</strong>
                <span class="muted">
                  {openParenFor(locale())}
                  {t("devices.countdown10")}
                  {closeParenFor(locale())}
                </span>
              </span>
              <div
                class="meter"
                role="progressbar"
                aria-valuenow={Math.round(percent())}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={t("devices.pairingRemainingAria")}
              >
                <div class={`meter-fill meter-fill-${meterBucket(percent())}`} />
              </div>
            </div>
            <KeyValue
              items={[
                {
                  label: t("devices.expiresAt"),
                  value: <RelativeTime time={created().expiresAt} />,
                },
                { label: t("devices.time"), value: formatDateTime(created().expiresAt, locale()) },
              ]}
            />
            <p class="muted">{t("devices.pairingOneTimeNote")}</p>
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
  const { t } = useI18n();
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
      toast.success(t("devices.renamed", { from: device.slug, to: trimmed() }));
      props.onDone();
      props.onClose();
    } catch (error) {
      toast.error(
        t("devices.renameFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={props.open && props.device !== null}
      title={t("devices.renameTitle")}
      description={
        props.device !== null ? t("devices.currentSlug", { slug: props.device.slug }) : undefined
      }
      onClose={props.onClose}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>
            {t("action.cancel")}
          </Button>
          <Button
            loading={pending()}
            disabled={!valid() || unchanged()}
            onClick={() => void submit()}
          >
            {t("devices.saveNewSlug")}
          </Button>
        </>
      }
    >
      <Field
        label={t("devices.newSlug")}
        id="rename-slug"
        help={t("devices.slugHelp")}
        error={slug() !== "" && !valid() ? t("devices.slugError") : undefined}
      >
        <Input
          id="rename-slug"
          value={slug()}
          autocomplete="off"
          placeholder={t("devices.slugPlaceholder")}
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
  const { t } = useI18n();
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
      toast.success(t("devices.revoked", { slug: device.slug }));
      props.onDone();
      props.onClose();
    } catch (error) {
      toast.error(
        t("devices.revokeFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={props.open && props.device !== null}
      title={t("devices.revokeTitle")}
      description={
        props.device !== null
          ? t("devices.revokeDescription", { slug: props.device.slug })
          : undefined
      }
      onClose={props.onClose}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>
            {t("action.cancel")}
          </Button>
          <Button
            variant="danger"
            loading={pending()}
            disabled={!canRevoke()}
            onClick={() => void submit()}
          >
            {t("devices.revokeConfirm")}
          </Button>
        </>
      }
    >
      <Field label={t("devices.revokeConfirmLabel")} id="revoke-confirm-slug">
        <Input
          id="revoke-confirm-slug"
          value={typed()}
          autocomplete="off"
          placeholder={slug()}
          ariaLabel={t("devices.revokeConfirmLabel")}
          onInput={(event) => setTyped(event.currentTarget.value)}
        />
      </Field>
      <p class="muted">{t("devices.revokeNote")}</p>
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
  const { t } = useI18n();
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
      toast.success(
        t("devices.executeUpdated", {
          slug: device().slug,
          state: enabled ? t("state.enabled") : t("state.disabled"),
        }),
      );
      props.onChanged();
    } catch (error) {
      toast.error(
        t("devices.executeSettingFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
    } finally {
      setExecutePending(false);
    }
  };

  const saveMax = async () => {
    const value = draftMax();
    if (!Number.isInteger(value) || value < 0 || value > 100) {
      toast.error(t("devices.invalidMax"));
      return;
    }
    setMaxPending(true);
    try {
      await api.setDeviceMaxConcurrent(device().id, value);
      toast.success(t("devices.maxUpdated", { slug: device().slug, value }));
      props.onChanged();
    } catch (error) {
      toast.error(
        t("devices.saveMaxFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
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
          ariaLabel={t("devices.executePermission", { slug: device().slug })}
          onChange={(value) => void setExecute(value)}
        />
      </td>
      <td>
        <span class="inline-flex">
          {/* biome-ignore lint/a11y/useSemanticElements: inline stepper inside a table cell, not a form fieldset */}
          <span
            class="stepper"
            role="group"
            aria-label={t("devices.maxConcurrencyFor", { slug: device().slug })}
          >
            <button
              type="button"
              class="stepper-btn"
              aria-label={t("devices.stepperDecrease")}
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
              aria-label={t("devices.maxConcurrency")}
              disabled={maxPending()}
              onChange={(event) => {
                const parsed = Number(event.currentTarget.value);
                if (Number.isInteger(parsed)) setDraftMax(parsed);
              }}
            />
            <button
              type="button"
              class="stepper-btn"
              aria-label={t("devices.stepperIncrease")}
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
            {t("action.save")}
          </Button>
        </span>
      </td>
      <td>
        {t("devices.runningQueuedValue", {
          running: device().runningCount,
          queued: device().queuedCount,
        })}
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
            {props.expanded ? t("devices.queueCollapse") : t("devices.queue")}
          </Button>
          <Button variant="secondary" size="sm" onClick={props.onRename}>
            {t("devices.rename")}
          </Button>
          <Button variant="danger" size="sm" onClick={props.onRevoke}>
            {t("devices.revoke")}
          </Button>
        </span>
      </td>
    </tr>
  );
}

export function DevicesPage() {
  const { t } = useI18n();
  usePageTitle(() => t("devices.title"));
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
      toast.success(t("devices.runCancelled", { runId: shortId(runId) }));
      refreshAll();
    } catch (error) {
      toast.error(
        t("devices.cancelQueueFailed", { message: errorMessage(error, t("error.unknown"), t) }),
      );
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
            <span class="bad-text">
              {errorMessage(queueRes.error, t("devices.queueLoadFailed"), t)}
            </span>
            <Button variant="secondary" size="sm" onClick={() => void refetchQueue()}>
              {t("action.retry")}
            </Button>
          </Show>
        }
      >
        {(queue) => (
          <div class="stack">
            <strong>
              {t("devices.queueCount", { slug: queue().slug, count: queue().queuedRuns.length })}
            </strong>
            <Show
              when={queue().queuedRuns.length > 0}
              fallback={<p class="muted">{t("devices.noQueued")}</p>}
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
                          <span>{t("devices.waitingForPush")}</span>
                          <span class="cell-sub">
                            {t("devices.expectedStart")}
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
                        {t("devices.cancelQueue")}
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
        title={t("devices.title")}
        description={t("devices.description")}
        onRefresh={handleRefresh}
        updatedAt={updatedAt()}
        actions={
          <Button onClick={() => setPairingOpen(true)}>
            <Plus size={16} />
            {t("devices.pair")}
          </Button>
        }
      />
      <Switch>
        <Match when={devicesRes.loading && devicesRes.latest === undefined}>
          <Table
            loading
            caption={t("devices.deviceList")}
            columns={[
              { label: t("table.device") },
              { label: t("devices.platformVersion") },
              { label: t("devices.executeSwitch") },
              { label: t("devices.maxConcurrency") },
              { label: t("devices.runningQueued") },
              { label: t("table.status") },
              { label: t("devices.lastSeen") },
              { label: t("table.actions") },
            ]}
          />
        </Match>
        <Match when={devicesRes.error !== undefined}>
          <ErrorState
            message={errorMessage(devicesRes.error, t("devices.loadFailed"), t)}
            onRetry={() => void refetch()}
          />
        </Match>
        <Match when={devices() !== undefined}>
          <Table
            caption={t("devices.deviceList")}
            empty={devices().length === 0}
            emptyTitle={t("devices.emptyTitle")}
            emptyDescription={t("devices.emptyDescription")}
            emptyAction={
              <Button onClick={() => setPairingOpen(true)}>
                <Plus size={16} />
                {t("devices.pair")}
              </Button>
            }
            columns={[
              { label: t("table.device") },
              { label: t("devices.platformVersion") },
              { label: t("devices.executeSwitch") },
              { label: t("devices.maxConcurrency") },
              { label: t("devices.runningQueued") },
              { label: t("table.status") },
              { label: t("devices.lastSeen") },
              { label: t("table.actions") },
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
