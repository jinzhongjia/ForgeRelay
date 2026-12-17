import { createSignal, For, onCleanup, Show } from "solid-js";
import { ApiError, api as defaultApi } from "../api/client";
import type { ApiClient, DeviceLookupResponse } from "../api/client";
import { normalizeTotpCode, retryDelayText } from "../auth/helpers";
import type { SupportedLocale } from "../../../src/i18n/core/locales";
import type { MessageParams } from "../../../src/i18n/core/messages";
import { useI18n, type TranslationKey } from "../i18n";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Field, Input, Select } from "../ui/Form";
import { KeyValue } from "../ui/KeyValue";
import { PageHeader } from "../ui/PageHeader";
import { formatDateTime } from "../ui/time";
import { usePageTitle } from "./format";

// Device / AI-client authorization (spec §3): the user types the code shown
// by the client (never taken from URL query params — anti-phishing), looks
// up the pending request, then approves it with a fresh TOTP code or denies
// it. The TOTP signal is cleared after every attempt and on unmount.

/** Uppercase, strip separators, and render as XXXX-XXXX while typing/pasting. */
export function normalizeUserCode(value: string): string {
  const cleaned = value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
  return cleaned.length > 4 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

export function userCodeDigits(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Map a device-approval API failure to the panel's fixed user-facing text. */
export function deviceApprovalErrorMessage(
  error: unknown,
  t: (key: TranslationKey, params?: MessageParams) => string,
  locale: SupportedLocale,
): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      if (error.retryAfterSeconds !== undefined) {
        const delay = retryDelayText(error.retryAfterSeconds, locale);
        return t("device.errorRateLimitedRetry", { delay });
      }
      return t("device.errorRateLimited");
    }
    if (error.code === "not_found" || error.status === 404) return t("device.errorExpired");
    if (error.code === "invalid_totp" || error.code === "invalid_credentials") {
      return t("device.errorTotp");
    }
    if (error.code === "invalid_user_code") {
      return t("device.errorFormat");
    }
    return error.message !== "" && error.message !== error.code
      ? error.message
      : t("error.operationFailed");
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return t("error.operationFailed");
}

const DEVICE_TOKEN_LIFETIME_OPTIONS = [
  { value: "3600", labelKey: "device.tokenLifetime.hour1" },
  { value: "28800", labelKey: "device.tokenLifetime.hours8" },
  { value: "86400", labelKey: "device.tokenLifetime.day1" },
  { value: "604800", labelKey: "device.tokenLifetime.days7" },
  { value: "2592000", labelKey: "device.tokenLifetime.days30" },
] as const;
const DEFAULT_DEVICE_TOKEN_LIFETIME = "604800";

function scopePillClass(scope: string): string {
  return scope === "config:write" ? "pill pill-danger" : "pill pill-info";
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "not_found" || error.status === 404);
}

export function DeviceApprovePage(props: { client?: ApiClient }) {
  const { t, locale } = useI18n();
  usePageTitle(() => t("device.title"));
  const client = props.client ?? defaultApi;

  const [userCode, setUserCode] = createSignal("");
  const [totpCode, setTotpCode] = createSignal("");
  const [tokenLifetimeSeconds, setTokenLifetimeSeconds] = createSignal(
    DEFAULT_DEVICE_TOKEN_LIFETIME,
  );
  const [lookup, setLookup] = createSignal<DeviceLookupResponse | null>(null);
  const [outcome, setOutcome] = createSignal<"approved" | "denied" | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [lookupPending, setLookupPending] = createSignal(false);
  const [approvePending, setApprovePending] = createSignal(false);
  const [denyPending, setDenyPending] = createSignal(false);
  const pending = () => lookupPending() || approvePending() || denyPending();

  onCleanup(() => {
    setTotpCode("");
    setUserCode("");
  });

  const hasConfigWrite = () => lookup()?.scopes.includes("config:write") ?? false;

  const resetTokenLifetime = () => {
    setTokenLifetimeSeconds(DEFAULT_DEVICE_TOKEN_LIFETIME);
  };

  const resetAll = () => {
    setUserCode("");
    setTotpCode("");
    setTokenLifetimeSeconds(DEFAULT_DEVICE_TOKEN_LIFETIME);
    setLookup(null);
    setOutcome(null);
    setError(null);
  };

  const onUserCodeInput = (value: string) => {
    setUserCode(normalizeUserCode(value));
    // A new code means the previous lookup/outcome no longer applies.
    if (lookup() !== null) {
      setLookup(null);
      setTotpCode("");
      resetTokenLifetime();
    }
    setOutcome(null);
    setError(null);
  };

  const submitLookup = async () => {
    if (lookupPending()) return;
    setError(null);
    setOutcome(null);
    resetTokenLifetime();
    if (userCodeDigits(userCode()).length !== 8) {
      setLookup(null);
      setTotpCode("");
      setError(t("device.enterUserCode"));
      return;
    }
    setLookupPending(true);
    try {
      const result = await client.lookupDevice(userCode());
      setLookup(result);
      setTotpCode("");
    } catch (caught) {
      setLookup(null);
      setTotpCode("");
      setError(deviceApprovalErrorMessage(caught, t, locale()));
    } finally {
      setLookupPending(false);
    }
  };

  const submitApprove = async () => {
    if (lookup() === null || approvePending()) return;
    setError(null);
    if (totpCode().length !== 6) {
      setError(t("device.enterTotp"));
      return;
    }
    setApprovePending(true);
    try {
      await client.approveDevice(userCode(), totpCode(), Number(tokenLifetimeSeconds()));
      setTotpCode("");
      setOutcome("approved");
    } catch (caught) {
      setTotpCode("");
      if (isNotFound(caught)) setLookup(null);
      setError(deviceApprovalErrorMessage(caught, t, locale()));
    } finally {
      setApprovePending(false);
    }
  };

  const submitDeny = async () => {
    if (lookup() === null || denyPending()) return;
    setError(null);
    setDenyPending(true);
    try {
      await client.denyDevice(userCode());
      setTotpCode("");
      setOutcome("denied");
    } catch (caught) {
      setTotpCode("");
      if (isNotFound(caught)) setLookup(null);
      setError(deviceApprovalErrorMessage(caught, t, locale()));
    } finally {
      setDenyPending(false);
    }
  };

  return (
    <>
      <PageHeader title={t("device.title")} description={t("device.description")} />

      <Show when={error() !== null}>
        <p class="banner banner-error" role="alert">
          {error()}
        </p>
      </Show>

      <Card title={t("device.inputCard")}>
        <form
          class="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submitLookup();
          }}
        >
          <Field
            label={t("device.userCodeLabel")}
            id="device-user-code"
            required
            help={t("device.userCodeHelp")}
          >
            <Input
              id="device-user-code"
              name="userCode"
              type="text"
              value={userCode()}
              placeholder="XXXX-XXXX"
              autocomplete="off"
              maxLength={9}
              disabled={lookupPending()}
              onInput={(event) => onUserCodeInput(event.currentTarget.value)}
            />
          </Field>
          <div>
            <Button type="submit" loading={lookupPending()} disabled={lookupPending()}>
              {t("device.lookup")}
            </Button>
          </div>
        </form>
      </Card>

      <Show when={lookup() !== null && outcome() === null}>
        <Card title={t("device.confirmCard")}>
          <div class="stack">
            <KeyValue
              items={[
                { label: t("device.clientName"), value: lookup()?.clientName ?? "—" },
                {
                  label: t("device.requestedScopes"),
                  value: (
                    <span class="inline-flex">
                      <For each={lookup()?.scopes ?? []}>
                        {(scope) => <span class={scopePillClass(scope)}>{scope}</span>}
                      </For>
                    </span>
                  ),
                },
                {
                  label: t("device.clientIp"),
                  value: <span class="mono">{lookup()?.clientIp ?? "—"}</span>,
                },
                {
                  label: t("device.createdAt"),
                  value: formatDateTime(lookup()?.createdAt, locale()),
                },
                {
                  label: t("device.expiresAt"),
                  value: formatDateTime(lookup()?.expiresAt, locale()),
                },
              ]}
            />
            <Show
              when={hasConfigWrite()}
              fallback={<p class="muted">{t("device.noConfigWrite")}</p>}
            >
              <p class="banner banner-error" role="alert">
                {t("device.configWriteWarning")}
              </p>
            </Show>
            <form
              class="stack"
              onSubmit={(event) => {
                event.preventDefault();
                void submitApprove();
              }}
            >
              <Field
                label={t("device.tokenLifetimeLabel")}
                id="device-token-lifetime"
                required
                help={t("device.tokenLifetimeHelp")}
              >
                <Select
                  id="device-token-lifetime"
                  name="expiresInSeconds"
                  value={tokenLifetimeSeconds()}
                  disabled={pending()}
                  onChange={(event) => setTokenLifetimeSeconds(event.currentTarget.value)}
                >
                  <For each={DEVICE_TOKEN_LIFETIME_OPTIONS}>
                    {(option) => <option value={option.value}>{t(option.labelKey)}</option>}
                  </For>
                </Select>
              </Field>
              <Field
                label={t("device.totpLabel")}
                id="device-totp-code"
                required
                help={t("device.totpHelp")}
              >
                <Input
                  id="device-totp-code"
                  name="totpCode"
                  type="text"
                  value={totpCode()}
                  placeholder={t("login.totpPlaceholder")}
                  autocomplete="one-time-code"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  disabled={pending()}
                  onInput={(event) => setTotpCode(normalizeTotpCode(event.currentTarget.value))}
                />
              </Field>
              <div class="inline-flex">
                <Button type="submit" loading={approvePending()} disabled={pending()}>
                  {t("device.approve")}
                </Button>
                <Button
                  variant="danger"
                  loading={denyPending()}
                  disabled={pending()}
                  onClick={() => void submitDeny()}
                >
                  {t("device.deny")}
                </Button>
              </div>
            </form>
          </div>
        </Card>
      </Show>

      <Show when={outcome() !== null}>
        <Card
          title={outcome() === "approved" ? t("device.approvedTitle") : t("device.deniedTitle")}
        >
          <div class="stack">
            <Show
              when={outcome() === "approved"}
              fallback={
                <p class="banner banner-warning" role="alert">
                  {t("device.deniedBody")}
                </p>
              }
            >
              <p class="banner banner-ok" role="status">
                {t("device.approvedBody")}
              </p>
            </Show>
            <div>
              <Button variant="secondary" onClick={() => resetAll()}>
                {t("device.restart")}
              </Button>
            </div>
          </div>
        </Card>
      </Show>
    </>
  );
}
