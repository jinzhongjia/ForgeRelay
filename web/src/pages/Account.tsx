import type { JSX } from "solid-js";
import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { KeyRound, Plus } from "lucide-solid";
import { api as defaultApi } from "../api/client";
import type { ApiClient } from "../api/client";
import type { ApiKeyItem, CreateApiKeyResponse, SessionItem } from "../../../src/panel/api/types";
import {
  authErrorMessage,
  normalizeTotpCode,
  passwordHint,
  passwordPolicyProblem,
  shortenUserAgent,
} from "../auth/helpers";
import { useAuth } from "../auth/context";
import { useI18n, LOCALE_METADATA, SUPPORTED_LOCALES } from "../i18n";
import type { PanelLocalePreference, SupportedLocale } from "../i18n";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Checkbox, Field, Input, Select } from "../ui/Form";
import { CodeBlock } from "../ui/CodeBlock";
import { Dialog } from "../ui/Dialog";
import { ErrorState } from "../ui/ErrorState";
import { IdText } from "../ui/IdText";
import { PageHeader } from "../ui/PageHeader";
import { RecoveryCodes } from "../ui/RecoveryCodes";
import { RelativeTime } from "../ui/RelativeTime";
import { Table } from "../ui/Table";
import { TotpSecretDisplay } from "../ui/TotpSecret";
import { useToast } from "../ui/Toast";
import { formatDateTime } from "../ui/time";
import { createLastUpdated, errorMessage, trackResourceUpdated, usePageTitle } from "./format";

// Account and security (docs/auth-plan.md §4): password change, recovery-code
// regeneration, TOTP reset, sessions, and per-account API keys. Sensitive
// operations require a fresh TOTP code (or recovery code) server-side;
// one-time secrets (new recovery codes, new TOTP secret, new API key)
// live only in local signals and are cleared on close/unmount.

/* ------------------------------------------------------------------ */
/* Generic confirm dialog                                              */
/* ------------------------------------------------------------------ */

function ConfirmDialog(props: {
  open: boolean;
  title: string;
  description: JSX.Element;
  confirmLabel: string;
  danger?: boolean;
  pending?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      open={props.open}
      title={props.title}
      onClose={props.onClose}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose} disabled={props.pending === true}>
            {t("action.cancel")}
          </Button>
          <Button
            variant={props.danger === true ? "danger" : "primary"}
            loading={props.pending === true}
            disabled={props.pending === true}
            onClick={() => props.onConfirm()}
          >
            {props.confirmLabel}
          </Button>
        </>
      }
    >
      <div>{props.description}</div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* API key create dialog: the key is shown once and cleared on close  */
/* ------------------------------------------------------------------ */

export const KEYCHAIN_COMMAND_PREFIX =
  "security add-generic-password -U -s forge-relay -a debug-api-key -w";

const API_KEY_EXPIRY_OPTIONS = [
  { value: "3600", labelKey: "account.expiry.hour1" },
  { value: "28800", labelKey: "account.expiry.hours8" },
  { value: "86400", labelKey: "account.expiry.day1" },
  { value: "604800", labelKey: "account.expiry.days7" },
  { value: "2592000", labelKey: "account.expiry.days30" },
  { value: "7776000", labelKey: "account.expiry.days90" },
] as const;
const DEFAULT_API_KEY_EXPIRY_SECONDS = "2592000";

export function keychainCommandFor(apiKey: string): string {
  return `${KEYCHAIN_COMMAND_PREFIX} '${apiKey}'`;
}

export function CreateApiKeyDialog(props: {
  open: boolean;
  onClose: () => void;
  onCreated?: () => void;
  client?: ApiClient;
}) {
  const client = props.client ?? defaultApi;
  const { t, locale } = useI18n();
  const toast = useToast();
  const [name, setName] = createSignal("");
  const [expiresSeconds, setExpiresSeconds] = createSignal(DEFAULT_API_KEY_EXPIRY_SECONDS);
  const [code, setCode] = createSignal("");
  const [debugScope, setDebugScope] = createSignal(true);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [result, setResult] = createSignal<CreateApiKeyResponse | null>(null);

  const clearSensitive = () => {
    setResult(null);
    setCode("");
    setError(null);
    setPending(false);
  };

  const handleClose = () => {
    // The one-time key never outlives the dialog.
    clearSensitive();
    props.onClose();
  };

  onCleanup(clearSensitive);

  const create = async () => {
    if (pending()) return;
    const trimmedName = name().trim();
    if (trimmedName === "") {
      setError(t("account.enterKeyName"));
      return;
    }
    if (!API_KEY_EXPIRY_OPTIONS.some((option) => option.value === expiresSeconds())) {
      setError(t("account.invalidExpiry"));
      return;
    }
    if (!debugScope()) {
      setError(t("account.debugScopeRequired"));
      return;
    }
    if (code() === "") {
      setError(t("account.enterTotp"));
      return;
    }
    setError(null);
    setPending(true);
    try {
      const created = await client.createApiKey({
        name: trimmedName,
        code: code(),
        expiresInSeconds: Number(expiresSeconds()),
      });
      setResult(created);
      setCode("");
      props.onCreated?.();
    } catch (caught) {
      const detail = authErrorMessage(caught, t("account.createKeyFailed"), t, locale());
      setError(detail);
      toast.error(t("account.createKeyFailedMessage", { message: detail }));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      title={t("account.createKeyTitle")}
      description={t("account.createKeyDescription")}
      onClose={handleClose}
      footer={
        <Show
          when={result() !== null}
          fallback={
            <>
              <Button variant="ghost" onClick={handleClose}>
                {t("action.cancel")}
              </Button>
              <Button loading={pending()} disabled={pending()} onClick={() => void create()}>
                <KeyRound size={14} />
                {t("account.create")}
              </Button>
            </>
          }
        >
          <Button onClick={handleClose}>{t("action.close")}</Button>
        </Show>
      }
    >
      <Show
        when={result()}
        fallback={
          <div class="stack">
            <Show when={error() !== null}>
              <p class="banner banner-error" role="alert">
                {error()}
              </p>
            </Show>
            <Field
              label={t("account.keyName")}
              id="api-key-name"
              required
              help={t("account.keyNameHelp")}
            >
              <Input
                id="api-key-name"
                name="name"
                type="text"
                value={name()}
                placeholder={t("account.keyNamePlaceholder")}
                maxLength={100}
                disabled={pending()}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </Field>
            <Field label={t("account.keyScopes")} id="api-key-scopes">
              <span class="stack-tight">
                <Checkbox
                  checked={debugScope()}
                  onChange={setDebugScope}
                  label={t("account.debugReadScope")}
                  id="api-key-scope-debug-read"
                />
              </span>
            </Field>
            <Field
              label={t("account.expiryLabel")}
              id="api-key-expiry"
              required
              help={t("account.expiryHelp")}
            >
              <Select
                id="api-key-expiry"
                name="expiresInSeconds"
                value={expiresSeconds()}
                disabled={pending()}
                onChange={(event) => setExpiresSeconds(event.currentTarget.value)}
              >
                <For each={API_KEY_EXPIRY_OPTIONS}>
                  {(option) => <option value={option.value}>{t(option.labelKey)}</option>}
                </For>
              </Select>
            </Field>
            <Field
              label={t("auth.verificationCode")}
              id="api-key-code"
              required
              help={t("account.keyCodeHelp")}
            >
              <Input
                id="api-key-code"
                name="code"
                type="text"
                value={code()}
                placeholder={t("login.totpPlaceholder")}
                autocomplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                disabled={pending()}
                onInput={(event) => setCode(normalizeTotpCode(event.currentTarget.value))}
              />
            </Field>
          </div>
        }
      >
        {(created) => (
          <div class="stack">
            <p class="banner banner-warning" role="alert">
              {t("account.apiKeyWarning")}
            </p>
            <CodeBlock code={created().apiKey} title={t("account.apiKeyOneTime")} wrap />
            <p class="muted">{t("account.keychainInstructions")}</p>
            <CodeBlock
              code={keychainCommandFor(created().apiKey)}
              title={t("account.keychainCommand")}
              wrap
            />
          </div>
        )}
      </Show>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Account page                                                        */
/* ------------------------------------------------------------------ */

export function AccountPage(props: { client?: ApiClient }) {
  const i18n = useI18n();
  const t = i18n.t;
  const locale = i18n.locale;
  usePageTitle(() => t("nav.account"));
  const client = props.client ?? defaultApi;
  const auth = useAuth();
  const toast = useToast();
  const { updatedAt, markUpdated } = createLastUpdated();

  const [sessionsRes, { refetch: refetchSessions }] = createResource(() => client.sessions());
  const [apiKeysRes, { refetch: refetchApiKeys }] = createResource(() => client.apiKeys());
  trackResourceUpdated(sessionsRes, markUpdated);
  trackResourceUpdated(apiKeysRes, markUpdated);

  // Password change
  const [currentPassword, setCurrentPassword] = createSignal("");
  const [newPassword, setNewPassword] = createSignal("");
  const [confirmPassword, setConfirmPassword] = createSignal("");
  const [passwordCode, setPasswordCode] = createSignal("");
  const [passwordPending, setPasswordPending] = createSignal(false);
  const [passwordError, setPasswordError] = createSignal<string | null>(null);

  // Recovery-code regeneration
  const [regenCode, setRegenCode] = createSignal("");
  const [regenPending, setRegenPending] = createSignal(false);
  const [regenError, setRegenError] = createSignal<string | null>(null);
  const [newRecoveryCodes, setNewRecoveryCodes] = createSignal<string[]>([]);

  // TOTP reset (two-step): start verifies the current factors and
  // stages a PENDING secret; confirm (a code from the new authenticator)
  // is what actually activates it. Until confirm the old authenticator
  // keeps working, and cancelling/closing the flow clears the pending
  // secret from these signals and leaves the old one active.
  const [resetPassword, setResetPassword] = createSignal("");
  const [resetMode, setResetMode] = createSignal<"totp" | "recovery">("totp");
  const [resetCode, setResetCode] = createSignal("");
  const [resetRecoveryCode, setResetRecoveryCode] = createSignal("");
  const [resetPending, setResetPending] = createSignal(false);
  const [resetError, setResetError] = createSignal<string | null>(null);
  const [resetPendingSecret, setResetPendingSecret] = createSignal<{
    secret: string;
    otpauthUrl: string;
    expiresAt: number;
  } | null>(null);
  const [resetConfirmCode, setResetConfirmCode] = createSignal("");
  const [resetDone, setResetDone] = createSignal(false);

  // Sessions
  const [revokeSessionTarget, setRevokeSessionTarget] = createSignal<SessionItem | null>(null);
  const [revokeOthersOpen, setRevokeOthersOpen] = createSignal(false);
  const [sessionPending, setSessionPending] = createSignal(false);

  // API keys
  const [createKeyOpen, setCreateKeyOpen] = createSignal(false);
  const [revokeKeyTarget, setRevokeKeyTarget] = createSignal<ApiKeyItem | null>(null);
  const [apiKeyPending, setApiKeyPending] = createSignal(false);

  // Language preferences
  const [panelChoice, setPanelChoice] = createSignal<PanelLocalePreference>(i18n.panelPreference());
  const [githubChoice, setGithubChoice] = createSignal<SupportedLocale>(i18n.githubLocale());
  const [localePending, setLocalePending] = createSignal(false);
  const [localeError, setLocaleError] = createSignal<string | null>(null);

  onCleanup(() => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setPasswordCode("");
    setRegenCode("");
    setNewRecoveryCodes([]);
    setResetPassword("");
    setResetCode("");
    setResetRecoveryCode("");
    setResetPendingSecret(null);
    setResetConfirmCode("");
    setResetDone(false);
  });

  const refreshAll = async () => {
    await Promise.all([refetchSessions(), refetchApiKeys()]);
  };

  const submitPasswordChange = async () => {
    if (passwordPending()) return;
    setPasswordError(null);
    const problem = passwordPolicyProblem(newPassword(), auth.username() ?? "jinzhongjia", t);
    if (problem !== null) {
      setPasswordError(problem);
      return;
    }
    if (confirmPassword() !== newPassword()) {
      setPasswordError(t("account.passwordMismatch"));
      return;
    }
    setPasswordPending(true);
    try {
      await client.changePassword({
        currentPassword: currentPassword(),
        newPassword: newPassword(),
        code: passwordCode(),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordCode("");
      toast.success(t("account.passwordChanged"));
      void refetchSessions();
    } catch (caught) {
      setPasswordError(authErrorMessage(caught, t("account.passwordChangeFailed"), t, locale()));
    } finally {
      setPasswordPending(false);
    }
  };

  const submitRegenerate = async () => {
    if (regenPending()) return;
    setRegenError(null);
    setRegenPending(true);
    try {
      const result = await client.regenerateRecoveryCodes({ code: regenCode() });
      setRegenCode("");
      setNewRecoveryCodes(result.recoveryCodes);
    } catch (caught) {
      setRegenError(authErrorMessage(caught, t("account.regenerateFailed"), t, locale()));
    } finally {
      setRegenPending(false);
    }
  };

  /** Step 1: verify current factors; the server stages a pending secret. */
  const submitTotpResetStart = async () => {
    if (resetPending()) return;
    setResetError(null);
    setResetPending(true);
    try {
      const result =
        resetMode() === "recovery"
          ? await client.startTotpReset({
              password: resetPassword(),
              recoveryCode: resetRecoveryCode().trim(),
            })
          : await client.startTotpReset({ password: resetPassword(), code: resetCode() });
      setResetPassword("");
      setResetCode("");
      setResetRecoveryCode("");
      setResetConfirmCode("");
      setResetDone(false);
      setResetPendingSecret({
        secret: result.secret,
        otpauthUrl: result.otpauthUrl,
        expiresAt: result.expiresAt,
      });
    } catch (caught) {
      setResetError(authErrorMessage(caught, t("account.startResetFailed"), t, locale()));
    } finally {
      setResetPending(false);
    }
  };

  /** Step 2: a code from the NEW authenticator activates the pending secret. */
  const submitTotpResetConfirm = async () => {
    if (resetPending() || resetPendingSecret() === null) return;
    setResetError(null);
    setResetPending(true);
    try {
      await client.confirmTotpReset({ code: resetConfirmCode() });
      // The pending secret is spent: clear it from signals at once.
      setResetPendingSecret(null);
      setResetConfirmCode("");
      setResetDone(true);
      toast.success(t("account.totpResetDone"));
      void refetchSessions();
    } catch (caught) {
      setResetError(authErrorMessage(caught, t("account.confirmResetFailed"), t, locale()));
    } finally {
      setResetPending(false);
    }
  };

  /**
   * Close/cancel the flow BEFORE confirm: the pending secret is cleared
   * from signals and the OLD authenticator remains active (the server
   * never swapped it in). The pending row itself expires server-side.
   */
  const cancelTotpReset = () => {
    setResetPendingSecret(null);
    setResetConfirmCode("");
    setResetPassword("");
    setResetCode("");
    setResetRecoveryCode("");
    setResetError(null);
    setResetDone(false);
  };

  const confirmRevokeSession = async () => {
    const target = revokeSessionTarget();
    if (target === null || sessionPending()) return;
    setSessionPending(true);
    try {
      await client.revokeSession(target.id);
      toast.success(t("account.sessionRevoked"));
      setRevokeSessionTarget(null);
      void refetchSessions();
    } catch (caught) {
      toast.error(
        t("account.sessionRevokeFailed", { message: errorMessage(caught, t("error.unknown"), t) }),
      );
    } finally {
      setSessionPending(false);
    }
  };

  const confirmRevokeOthers = async () => {
    if (sessionPending()) return;
    setSessionPending(true);
    try {
      const result = await client.revokeOtherSessions();
      toast.success(t("account.otherSessionsRevoked", { count: result.revoked }));
      setRevokeOthersOpen(false);
      void refetchSessions();
    } catch (caught) {
      toast.error(
        t("account.otherSessionsFailed", { message: errorMessage(caught, t("error.unknown"), t) }),
      );
    } finally {
      setSessionPending(false);
    }
  };

  const confirmRevokeApiKey = async () => {
    const target = revokeKeyTarget();
    if (target === null || apiKeyPending()) return;
    setApiKeyPending(true);
    try {
      await client.revokeApiKey(target.id);
      toast.success(t("account.apiKeyRevoked", { name: target.name }));
      setRevokeKeyTarget(null);
      void refetchApiKeys();
    } catch (caught) {
      toast.error(
        t("account.apiKeyRevokeFailed", { message: errorMessage(caught, t("error.unknown"), t) }),
      );
    } finally {
      setApiKeyPending(false);
    }
  };

  const submitLocale = async () => {
    if (localePending()) return;
    setLocaleError(null);
    setLocalePending(true);
    try {
      const response = await client.updateLocale({
        panelLocale: panelChoice(),
        githubLocale: githubChoice(),
      });
      i18n.applyServerI18n(response.i18n);
      // Saving is an explicit panel-language choice: clear any pre-login
      // in-memory override so the visible UI switches to the saved preference.
      i18n.setPanelPreference(response.i18n.panelPreference);
      setPanelChoice(response.i18n.panelPreference);
      setGithubChoice(response.i18n.githubLocale);
      toast.success(t("account.locale.saved"));
    } catch (caught) {
      setLocaleError(errorMessage(caught, t("error.operationFailed"), t));
    } finally {
      setLocalePending(false);
    }
  };

  const sessions = () => sessionsRes()?.sessions ?? [];
  const apiKeys = () => apiKeysRes()?.apiKeys ?? [];

  return (
    <>
      <PageHeader
        title={t("nav.account")}
        description={t("account.description")}
        onRefresh={refreshAll}
        updatedAt={updatedAt()}
      />

      <Show when={auth.username() !== null}>
        <p class="muted">
          {t("account.currentAccount")} <strong>{auth.username()}</strong>
        </p>
      </Show>

      <Card title={t("account.locale.title")}>
        <Show when={localeError() !== null}>
          <p class="banner banner-error" role="alert">
            {localeError()}
          </p>
        </Show>
        <form
          class="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submitLocale();
          }}
        >
          <Field
            label={t("account.locale.panelLabel")}
            id="account-panel-locale"
            help={t("account.locale.panelHelp")}
          >
            <Select
              id="account-panel-locale"
              value={panelChoice()}
              disabled={localePending()}
              onChange={(event) =>
                setPanelChoice(event.currentTarget.value as PanelLocalePreference)
              }
            >
              <option value="system">{t("account.locale.system")}</option>
              <For each={SUPPORTED_LOCALES}>
                {(localeOption) => (
                  <option value={localeOption}>{LOCALE_METADATA[localeOption].nativeLabel}</option>
                )}
              </For>
            </Select>
          </Field>
          <Field
            label={t("account.locale.githubLabel")}
            id="account-github-locale"
            help={t("account.locale.githubHelp")}
          >
            <Select
              id="account-github-locale"
              value={githubChoice()}
              disabled={localePending()}
              onChange={(event) => setGithubChoice(event.currentTarget.value as SupportedLocale)}
            >
              <For each={SUPPORTED_LOCALES}>
                {(localeOption) => (
                  <option value={localeOption}>{LOCALE_METADATA[localeOption].nativeLabel}</option>
                )}
              </For>
            </Select>
          </Field>
          <div>
            <Button type="submit" loading={localePending()} disabled={localePending()}>
              {t("account.locale.save")}
            </Button>
          </div>
        </form>
      </Card>

      <Card title={t("account.changePassword")}>
        <Show when={passwordError() !== null}>
          <p class="banner banner-error" role="alert">
            {passwordError()}
          </p>
        </Show>
        <form
          class="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submitPasswordChange();
          }}
        >
          <Field label={t("account.currentPassword")} id="account-current-password" required>
            <Input
              id="account-current-password"
              name="currentPassword"
              type="password"
              value={currentPassword()}
              autocomplete="current-password"
              maxLength={1024}
              disabled={passwordPending()}
              onInput={(event) => setCurrentPassword(event.currentTarget.value)}
            />
          </Field>
          <Field
            label={t("account.newPassword")}
            id="account-new-password"
            required
            help={
              newPassword() === ""
                ? t("setup.passwordHelp")
                : passwordHint(newPassword(), auth.username() ?? "jinzhongjia", t)
            }
          >
            <Input
              id="account-new-password"
              name="newPassword"
              type="password"
              value={newPassword()}
              autocomplete="new-password"
              maxLength={1024}
              disabled={passwordPending()}
              onInput={(event) => setNewPassword(event.currentTarget.value)}
            />
          </Field>
          <Field label={t("account.confirmNewPassword")} id="account-new-password-confirm" required>
            <Input
              id="account-new-password-confirm"
              name="newPasswordConfirm"
              type="password"
              value={confirmPassword()}
              autocomplete="new-password"
              maxLength={1024}
              disabled={passwordPending()}
              onInput={(event) => setConfirmPassword(event.currentTarget.value)}
            />
          </Field>
          <Field
            label={t("auth.verificationCode")}
            id="account-password-code"
            required
            help={t("account.passwordCodeHelp")}
          >
            <Input
              id="account-password-code"
              name="code"
              type="text"
              value={passwordCode()}
              placeholder={t("login.totpPlaceholder")}
              autocomplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              disabled={passwordPending()}
              onInput={(event) => setPasswordCode(normalizeTotpCode(event.currentTarget.value))}
            />
          </Field>
          <div>
            <Button type="submit" loading={passwordPending()} disabled={passwordPending()}>
              {t("account.changePassword")}
            </Button>
          </div>
        </form>
      </Card>

      <Card title={t("account.recoveryCodes")}>
        <p class="muted">{t("account.recoveryCodesDescription")}</p>
        <Show when={regenError() !== null}>
          <p class="banner banner-error" role="alert">
            {regenError()}
          </p>
        </Show>
        <Show
          when={newRecoveryCodes().length > 0}
          fallback={
            <form
              class="stack"
              onSubmit={(event) => {
                event.preventDefault();
                void submitRegenerate();
              }}
            >
              <Field label={t("auth.verificationCode")} id="account-regen-code" required>
                <Input
                  id="account-regen-code"
                  name="code"
                  type="text"
                  value={regenCode()}
                  placeholder={t("login.totpPlaceholder")}
                  autocomplete="one-time-code"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  disabled={regenPending()}
                  onInput={(event) => setRegenCode(normalizeTotpCode(event.currentTarget.value))}
                />
              </Field>
              <div>
                <Button
                  type="submit"
                  variant="secondary"
                  loading={regenPending()}
                  disabled={regenPending()}
                >
                  {t("account.regenerate")}
                </Button>
              </div>
            </form>
          }
        >
          <RecoveryCodes
            codes={newRecoveryCodes()}
            doneLabel={t("account.done")}
            onDone={() => setNewRecoveryCodes([])}
            onClear={() => setNewRecoveryCodes([])}
          />
        </Show>
      </Card>

      <Card title={t("account.resetTotp")}>
        <p class="muted">{t("account.resetTotpDescription")}</p>
        <Show when={resetError() !== null}>
          <p class="banner banner-error" role="alert">
            {resetError()}
          </p>
        </Show>
        <Show
          when={resetPendingSecret()}
          fallback={
            <Show
              when={resetDone()}
              fallback={
                <form
                  class="stack"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitTotpResetStart();
                  }}
                >
                  <Field label={t("auth.password")} id="account-reset-password" required>
                    <Input
                      id="account-reset-password"
                      name="password"
                      type="password"
                      value={resetPassword()}
                      autocomplete="current-password"
                      maxLength={1024}
                      disabled={resetPending()}
                      onInput={(event) => setResetPassword(event.currentTarget.value)}
                    />
                  </Field>
                  <Show
                    when={resetMode() === "totp"}
                    fallback={
                      <Field label={t("auth.recoveryCode")} id="account-reset-recovery" required>
                        <Input
                          id="account-reset-recovery"
                          name="recoveryCode"
                          type="text"
                          value={resetRecoveryCode()}
                          placeholder={t("login.recoveryPlaceholder")}
                          autocomplete="off"
                          maxLength={128}
                          disabled={resetPending()}
                          onInput={(event) => setResetRecoveryCode(event.currentTarget.value)}
                        />
                      </Field>
                    }
                  >
                    <Field label={t("auth.verificationCode")} id="account-reset-code" required>
                      <Input
                        id="account-reset-code"
                        name="code"
                        type="text"
                        value={resetCode()}
                        placeholder={t("login.totpPlaceholder")}
                        autocomplete="one-time-code"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={6}
                        disabled={resetPending()}
                        onInput={(event) =>
                          setResetCode(normalizeTotpCode(event.currentTarget.value))
                        }
                      />
                    </Field>
                  </Show>
                  <div class="inline-flex">
                    <Button
                      type="submit"
                      variant="danger"
                      loading={resetPending()}
                      disabled={resetPending()}
                    >
                      {t("account.startReset")}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setResetError(null);
                        setResetCode("");
                        setResetRecoveryCode("");
                        setResetMode((mode) => (mode === "totp" ? "recovery" : "totp"));
                      }}
                    >
                      {resetMode() === "totp" ? t("login.useRecovery") : t("account.useTotp")}
                    </Button>
                  </div>
                </form>
              }
            >
              <div class="stack">
                <p>{t("account.resetDone")}</p>
                <div>
                  <Button onClick={() => setResetDone(false)}>{t("account.done")}</Button>
                </div>
              </div>
            </Show>
          }
        >
          {(pending) => (
            <div class="stack">
              <p class="banner banner-warning" role="alert">
                {t("account.resetPendingWarning", {
                  time: formatDateTime(pending().expiresAt, locale()),
                })}
              </p>
              <TotpSecretDisplay secret={pending().secret} otpauthUrl={pending().otpauthUrl} />
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitTotpResetConfirm();
                }}
              >
                <Field
                  label={t("account.newTotpCode")}
                  id="account-reset-confirm-code"
                  required
                  help={t("account.newTotpCodeHelp")}
                >
                  <Input
                    id="account-reset-confirm-code"
                    name="code"
                    type="text"
                    value={resetConfirmCode()}
                    placeholder={t("login.totpPlaceholder")}
                    autocomplete="one-time-code"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    disabled={resetPending()}
                    onInput={(event) =>
                      setResetConfirmCode(normalizeTotpCode(event.currentTarget.value))
                    }
                  />
                </Field>
                <div class="inline-flex">
                  <Button
                    type="submit"
                    variant="danger"
                    loading={resetPending()}
                    disabled={resetPending()}
                  >
                    {t("account.confirmNewTotp")}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={resetPending()}
                    onClick={() => cancelTotpReset()}
                  >
                    {t("account.cancelReset")}
                  </Button>
                </div>
              </form>
            </div>
          )}
        </Show>
      </Card>

      <Card title={t("account.sessions")}>
        <p class="muted">{t("account.sessionsDescription")}</p>
        <Switch>
          <Match when={sessionsRes.loading && sessionsRes.latest === undefined}>
            <Table
              loading
              caption={t("account.sessions")}
              columns={[
                { label: t("table.status") },
                { label: t("table.createdAt") },
                { label: t("account.lastActivity") },
                { label: "IP" },
                { label: t("account.device") },
                { label: t("table.actions") },
              ]}
            />
          </Match>
          <Match when={sessionsRes.error !== undefined}>
            <ErrorState
              message={errorMessage(sessionsRes.error, t("account.sessionsLoadFailed"), t)}
              onRetry={() => void refetchSessions()}
            />
          </Match>
          <Match when={sessions() !== undefined}>
            <Table
              caption={t("account.sessions")}
              empty={sessions().length === 0}
              emptyTitle={t("account.noSessions")}
              emptyDescription={t("account.noSessionsDescription")}
              columns={[
                { label: t("table.status") },
                { label: t("table.createdAt") },
                { label: t("account.lastActivity") },
                { label: "IP" },
                { label: t("account.device") },
                { label: t("table.actions") },
              ]}
            >
              <For each={sessions()}>
                {(session) => (
                  <tr>
                    <td>
                      <Show
                        when={session.current}
                        fallback={<span class="muted">{t("account.otherSession")}</span>}
                      >
                        <span class="pill pill-info">{t("account.currentSession")}</span>
                      </Show>
                    </td>
                    <td>
                      <RelativeTime time={session.createdAt} />
                    </td>
                    <td>
                      <RelativeTime time={session.lastSeenAt} />
                    </td>
                    <td class="mono">{session.ip ?? "—"}</td>
                    <td>
                      <span title={session.userAgent ?? ""}>
                        {shortenUserAgent(session.userAgent)}
                      </span>
                    </td>
                    <td>
                      <Show when={!session.current}>
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => setRevokeSessionTarget(session)}
                        >
                          {t("account.revoke")}
                        </Button>
                      </Show>
                    </td>
                  </tr>
                )}
              </For>
            </Table>
          </Match>
        </Switch>
        <div>
          <Button variant="secondary" onClick={() => setRevokeOthersOpen(true)}>
            {t("account.revokeOthers")}
          </Button>
        </div>
      </Card>

      <Card title={t("account.apiKeys")}>
        <p class="muted">{t("account.apiKeysDescription")}</p>
        <Switch>
          <Match when={apiKeysRes.loading && apiKeysRes.latest === undefined}>
            <Table
              loading
              caption={t("account.apiKeys")}
              columns={[
                { label: t("common.name") },
                { label: t("common.prefix") },
                { label: t("common.scopes") },
                { label: t("common.expires") },
                { label: t("common.lastUsed") },
                { label: t("table.createdAt") },
                { label: t("common.status") },
                { label: t("table.actions") },
              ]}
            />
          </Match>
          <Match when={apiKeysRes.error !== undefined}>
            <ErrorState
              message={errorMessage(apiKeysRes.error, t("account.apiKeysLoadFailed"), t)}
              onRetry={() => void refetchApiKeys()}
            />
          </Match>
          <Match when={apiKeys() !== undefined}>
            <Table
              caption={t("account.apiKeys")}
              empty={apiKeys().length === 0}
              emptyTitle={t("account.apiKeysEmpty")}
              emptyDescription={t("account.apiKeysEmptyDescription")}
              columns={[
                { label: t("common.name") },
                { label: t("common.prefix") },
                { label: t("common.scopes") },
                { label: t("common.expires") },
                { label: t("common.lastUsed") },
                { label: t("table.createdAt") },
                { label: t("common.status") },
                { label: t("table.actions") },
              ]}
            >
              <For each={apiKeys()}>
                {(key) => (
                  <tr>
                    <td>
                      <span class="cell-stack">
                        <span>{key.name}</span>
                        <Show when={key.name.startsWith("device: ")}>
                          <span>
                            <span class="pill pill-warning">{t("account.deviceToken")}</span>
                          </span>
                        </Show>
                      </span>
                    </td>
                    <td>
                      <IdText value={key.prefix} />
                    </td>
                    <td>
                      <span class="inline-flex">
                        <For each={key.scopes}>
                          {(scope) => (
                            <span
                              class={
                                scope === "config:write" ? "pill pill-danger" : "pill pill-info"
                              }
                            >
                              {scope}
                            </span>
                          )}
                        </For>
                      </span>
                    </td>
                    <td>
                      <RelativeTime time={key.expiresAt} />
                    </td>
                    <td>
                      <Show
                        when={key.lastUsedAt !== null}
                        fallback={<span class="muted">{t("account.neverUsed")}</span>}
                      >
                        <span class="cell-stack">
                          <RelativeTime time={key.lastUsedAt} />
                          <span class="cell-sub mono">{key.lastUsedIp ?? "—"}</span>
                        </span>
                      </Show>
                    </td>
                    <td>
                      <RelativeTime time={key.createdAt} />
                    </td>
                    <td>
                      <Show
                        when={key.revokedAt !== null}
                        fallback={
                          <Show
                            when={key.expiresAt <= Date.now()}
                            fallback={<span class="pill pill-success">{t("account.valid")}</span>}
                          >
                            <span class="pill pill-warning">{t("account.expired")}</span>
                          </Show>
                        }
                      >
                        <span class="pill pill-danger">{t("account.revoked")}</span>
                      </Show>
                    </td>
                    <td>
                      <Show when={key.revokedAt === null}>
                        <Button variant="danger" size="sm" onClick={() => setRevokeKeyTarget(key)}>
                          {t("account.revoke")}
                        </Button>
                      </Show>
                    </td>
                  </tr>
                )}
              </For>
            </Table>
          </Match>
        </Switch>
        <div>
          <Button onClick={() => setCreateKeyOpen(true)}>
            <Plus size={16} />
            {t("account.createKey")}
          </Button>
        </div>
      </Card>

      <CreateApiKeyDialog
        open={createKeyOpen()}
        client={client}
        onClose={() => setCreateKeyOpen(false)}
        onCreated={() => void refetchApiKeys()}
      />

      <ConfirmDialog
        open={revokeSessionTarget() !== null}
        title={t("account.revokeSessionTitle")}
        description={
          revokeSessionTarget() !== null
            ? t("account.revokeSessionDescription", {
                time: formatDateTime(revokeSessionTarget()!.createdAt, locale()),
              })
            : ""
        }
        confirmLabel={t("account.revokeConfirm")}
        danger
        pending={sessionPending()}
        onClose={() => setRevokeSessionTarget(null)}
        onConfirm={() => void confirmRevokeSession()}
      />
      <ConfirmDialog
        open={revokeOthersOpen()}
        title={t("account.revokeOthersTitle")}
        description={t("account.revokeOthersDescription")}
        confirmLabel={t("account.revokeOthers")}
        danger
        pending={sessionPending()}
        onClose={() => setRevokeOthersOpen(false)}
        onConfirm={() => void confirmRevokeOthers()}
      />
      <ConfirmDialog
        open={revokeKeyTarget() !== null}
        title={t("account.revokeApiKeyTitle")}
        description={
          revokeKeyTarget() !== null
            ? t("account.revokeApiKeyDescription", {
                name: revokeKeyTarget()!.name,
                prefix: revokeKeyTarget()!.prefix,
              })
            : ""
        }
        confirmLabel={t("account.revokeConfirm")}
        danger
        pending={apiKeyPending()}
        onClose={() => setRevokeKeyTarget(null)}
        onConfirm={() => void confirmRevokeApiKey()}
      />
    </>
  );
}
