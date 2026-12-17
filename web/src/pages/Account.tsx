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

// 账户与安全 (docs/auth-plan.md §4): password change, recovery-code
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
  return (
    <Dialog
      open={props.open}
      title={props.title}
      onClose={props.onClose}
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose} disabled={props.pending === true}>
            取消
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
  { value: "3600", label: "1 小时" },
  { value: "28800", label: "8 小时" },
  { value: "86400", label: "1 天" },
  { value: "604800", label: "7 天" },
  { value: "2592000", label: "30 天" },
  { value: "7776000", label: "90 天" },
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
      setError("请输入密钥名称");
      return;
    }
    if (!API_KEY_EXPIRY_OPTIONS.some((option) => option.value === expiresSeconds())) {
      setError("请选择有效期");
      return;
    }
    if (!debugScope()) {
      setError("至少需要选择 debug:read 作用域");
      return;
    }
    if (code() === "") {
      setError("请输入验证器验证码");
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
      setError(authErrorMessage(caught, "创建密钥失败，请稍后重试"));
      toast.error(`创建密钥失败：${authErrorMessage(caught)}`);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      title="创建 API 密钥"
      description="用于本机拉取只读调试数据（pnpm data:pull），不能登录面板或修改任何数据。"
      onClose={handleClose}
      footer={
        <Show
          when={result() !== null}
          fallback={
            <>
              <Button variant="ghost" onClick={handleClose}>
                取消
              </Button>
              <Button loading={pending()} disabled={pending()} onClick={() => void create()}>
                <KeyRound size={14} />
                创建密钥
              </Button>
            </>
          }
        >
          <Button onClick={handleClose}>关闭</Button>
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
              label="密钥名称"
              id="api-key-name"
              required
              help="便于识别用途，如“本机调试导出”。"
            >
              <Input
                id="api-key-name"
                name="name"
                type="text"
                value={name()}
                placeholder="如 本机调试导出"
                maxLength={100}
                disabled={pending()}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </Field>
            <Field label="作用域" id="api-key-scopes">
              <span class="stack-tight">
                <Checkbox
                  checked={debugScope()}
                  onChange={setDebugScope}
                  label="debug:read（只读调试数据导出）"
                  id="api-key-scope-debug-read"
                />
              </span>
            </Field>
            <Field label="有效期" id="api-key-expiry" required help="到期后自动失效。">
              <Select
                id="api-key-expiry"
                name="expiresInSeconds"
                value={expiresSeconds()}
                disabled={pending()}
                onChange={(event) => setExpiresSeconds(event.currentTarget.value)}
              >
                <For each={API_KEY_EXPIRY_OPTIONS}>
                  {(option) => <option value={option.value}>{option.label}</option>}
                </For>
              </Select>
            </Field>
            <Field
              label="验证器验证码"
              id="api-key-code"
              required
              help="创建密钥需要新鲜的 6 位验证码。"
            >
              <Input
                id="api-key-code"
                name="code"
                type="text"
                value={code()}
                placeholder="6 位验证码"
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
              API
              密钥仅显示一次，关闭对话框后无法再查看。请立即保存到本机钥匙串，不要写入日志、截图分享或提交到代码仓库。
            </p>
            <CodeBlock code={created().apiKey} title="API 密钥（仅显示一次）" wrap />
            <p class="muted">
              在本机终端运行以下命令存入 macOS 钥匙串（之后 pnpm data:pull 会从钥匙串读取）：
            </p>
            <CodeBlock code={keychainCommandFor(created().apiKey)} title="存入 macOS 钥匙串" wrap />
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
  usePageTitle("账户与安全");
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
    const problem = passwordPolicyProblem(newPassword());
    if (problem !== null) {
      setPasswordError(problem);
      return;
    }
    if (confirmPassword() !== newPassword()) {
      setPasswordError("两次输入的新密码不一致");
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
      toast.success("密码已修改；其他会话已退出登录");
      void refetchSessions();
    } catch (caught) {
      setPasswordError(authErrorMessage(caught, "修改密码失败，请稍后重试"));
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
      setRegenError(authErrorMessage(caught, "重新生成恢复码失败，请稍后重试"));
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
      setResetError(authErrorMessage(caught, "开始重置验证器失败，请稍后重试"));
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
      toast.success("验证器已重置；旧验证器失效，其他会话已退出登录");
      void refetchSessions();
    } catch (caught) {
      setResetError(authErrorMessage(caught, "确认重置失败，请稍后重试"));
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
      toast.success("会话已退出");
      setRevokeSessionTarget(null);
      void refetchSessions();
    } catch (caught) {
      toast.error(`退出会话失败：${errorMessage(caught)}`);
    } finally {
      setSessionPending(false);
    }
  };

  const confirmRevokeOthers = async () => {
    if (sessionPending()) return;
    setSessionPending(true);
    try {
      const result = await client.revokeOtherSessions();
      toast.success(`已退出其他 ${result.revoked} 个会话`);
      setRevokeOthersOpen(false);
      void refetchSessions();
    } catch (caught) {
      toast.error(`退出其他会话失败：${errorMessage(caught)}`);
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
      toast.success(`API 密钥“${target.name}”已吊销`);
      setRevokeKeyTarget(null);
      void refetchApiKeys();
    } catch (caught) {
      toast.error(`吊销密钥失败：${errorMessage(caught)}`);
    } finally {
      setApiKeyPending(false);
    }
  };

  const sessions = () => sessionsRes()?.sessions ?? [];
  const apiKeys = () => apiKeysRes()?.apiKeys ?? [];

  return (
    <>
      <PageHeader
        title="账户与安全"
        description="密码、双因素验证、恢复码、登录会话与 API 密钥。"
        onRefresh={refreshAll}
        updatedAt={updatedAt()}
      />

      <Show when={auth.username() !== null}>
        <p class="muted">
          当前账户：<strong>{auth.username()}</strong>
        </p>
      </Show>

      <Card title="修改密码">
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
          <Field label="当前密码" id="account-current-password" required>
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
            label="新密码"
            id="account-new-password"
            required
            help={
              newPassword() === ""
                ? "12–256 个字符，不要与用户名相同。"
                : passwordHint(newPassword())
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
          <Field label="确认新密码" id="account-new-password-confirm" required>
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
            label="验证器验证码"
            id="account-password-code"
            required
            help="修改密码需要新鲜的 6 位验证码；成功后其他会话会被退出。"
          >
            <Input
              id="account-password-code"
              name="code"
              type="text"
              value={passwordCode()}
              placeholder="6 位验证码"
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
              修改密码
            </Button>
          </div>
        </form>
      </Card>

      <Card title="恢复码">
        <p class="muted">重新生成后旧恢复码立即失效，新恢复码仅显示一次，请当场保存。</p>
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
              <Field label="验证器验证码" id="account-regen-code" required>
                <Input
                  id="account-regen-code"
                  name="code"
                  type="text"
                  value={regenCode()}
                  placeholder="6 位验证码"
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
                  重新生成恢复码
                </Button>
              </div>
            </form>
          }
        >
          <RecoveryCodes
            codes={newRecoveryCodes()}
            doneLabel="完成"
            onDone={() => setNewRecoveryCodes([])}
            onClear={() => setNewRecoveryCodes([])}
          />
        </Show>
      </Card>

      <Card title="重置双因素认证">
        <p class="muted">
          两步重置：先用密码与当前验证码（或恢复码）开始重置并保存新验证器到
          App，再输入新验证器显示的验证码确认启用。确认前旧验证器仍有效，关闭/取消流程后旧验证器保持有效；确认后旧密钥失效，其他会话会被退出。
        </p>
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
                  <Field label="密码" id="account-reset-password" required>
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
                      <Field label="恢复码" id="account-reset-recovery" required>
                        <Input
                          id="account-reset-recovery"
                          name="recoveryCode"
                          type="text"
                          value={resetRecoveryCode()}
                          placeholder="输入一次性恢复码"
                          autocomplete="off"
                          maxLength={128}
                          disabled={resetPending()}
                          onInput={(event) => setResetRecoveryCode(event.currentTarget.value)}
                        />
                      </Field>
                    }
                  >
                    <Field label="验证码" id="account-reset-code" required>
                      <Input
                        id="account-reset-code"
                        name="code"
                        type="text"
                        value={resetCode()}
                        placeholder="6 位验证码"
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
                      开始重置验证器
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
                      {resetMode() === "totp" ? "使用恢复码代替验证码" : "使用验证码"}
                    </Button>
                  </div>
                </form>
              }
            >
              <div class="stack">
                <p>验证器重置完成：新的验证器已生效，旧验证码立即失效，其他会话已退出登录。</p>
                <div>
                  <Button onClick={() => setResetDone(false)}>完成</Button>
                </div>
              </div>
            </Show>
          }
        >
          {(pending) => (
            <div class="stack">
              <p class="banner banner-warning" role="alert">
                新的验证器尚未生效：确认前旧验证器仍有效。关闭或取消此流程后，旧验证器保持有效，此处显示的新密钥随即失效、需要重新开始。请立即扫描二维码（或保存手动密钥）到验证器
                App，再输入新验证器显示的验证码确认启用（有效期至{" "}
                {formatDateTime(pending().expiresAt)}，过期后需重新开始）。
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
                  label="新验证器验证码"
                  id="account-reset-confirm-code"
                  required
                  help="输入新验证器 App 显示的 6 位验证码以确认启用；确认后旧验证器失效。"
                >
                  <Input
                    id="account-reset-confirm-code"
                    name="code"
                    type="text"
                    value={resetConfirmCode()}
                    placeholder="6 位验证码"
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
                    确认启用新验证器
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={resetPending()}
                    onClick={() => cancelTotpReset()}
                  >
                    取消重置
                  </Button>
                </div>
              </form>
            </div>
          )}
        </Show>
      </Card>

      <Card title="登录会话">
        <p class="muted">当前会话不可在此吊销（可退出登录）；吊销其他会话后对方需重新登录。</p>
        <Switch>
          <Match when={sessionsRes.loading && sessionsRes.latest === undefined}>
            <Table
              loading
              caption="登录会话"
              columns={[
                { label: "状态" },
                { label: "创建时间" },
                { label: "最后活动" },
                { label: "IP" },
                { label: "设备" },
                { label: "操作" },
              ]}
            />
          </Match>
          <Match when={sessionsRes.error !== undefined}>
            <ErrorState
              message={errorMessage(sessionsRes.error, "会话列表加载失败")}
              onRetry={() => void refetchSessions()}
            />
          </Match>
          <Match when={sessions() !== undefined}>
            <Table
              caption="登录会话"
              empty={sessions().length === 0}
              emptyTitle="暂无会话"
              emptyDescription="登录后，这里会列出本账户的全部会话。"
              columns={[
                { label: "状态" },
                { label: "创建时间" },
                { label: "最后活动" },
                { label: "IP" },
                { label: "设备" },
                { label: "操作" },
              ]}
            >
              <For each={sessions()}>
                {(session) => (
                  <tr>
                    <td>
                      <Show when={session.current} fallback={<span class="muted">其他会话</span>}>
                        <span class="pill pill-info">当前会话</span>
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
                          吊销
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
            退出其他所有会话
          </Button>
        </div>
      </Card>

      <Card title="API 密钥">
        <p class="muted">
          在本页创建的账户 API 密钥仍然只能获得 debug:read
          作用域，仅用于本机只读拉取调试数据（Authorization:
          Bearer），不能登录面板或修改任何数据。通过设备授权签发的令牌（名称以 “device: ”
          开头）可获得 config:read / config:write 作用域；其中 config:write
          令牌可以读取并修改项目配置，保存后立即生效。这类设备令牌同样可在此吊销，密钥本身仅在创建/签发时显示一次。
        </p>
        <Switch>
          <Match when={apiKeysRes.loading && apiKeysRes.latest === undefined}>
            <Table
              loading
              caption="API 密钥"
              columns={[
                { label: "名称" },
                { label: "前缀" },
                { label: "作用域" },
                { label: "过期" },
                { label: "上次使用" },
                { label: "创建时间" },
                { label: "状态" },
                { label: "操作" },
              ]}
            />
          </Match>
          <Match when={apiKeysRes.error !== undefined}>
            <ErrorState
              message={errorMessage(apiKeysRes.error, "API 密钥列表加载失败")}
              onRetry={() => void refetchApiKeys()}
            />
          </Match>
          <Match when={apiKeys() !== undefined}>
            <Table
              caption="API 密钥"
              empty={apiKeys().length === 0}
              emptyTitle="暂无 API 密钥"
              emptyDescription="点击右上方“创建密钥”生成一个用于本机调试数据拉取的密钥。"
              columns={[
                { label: "名称" },
                { label: "前缀" },
                { label: "作用域" },
                { label: "过期" },
                { label: "上次使用" },
                { label: "创建时间" },
                { label: "状态" },
                { label: "操作" },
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
                            <span class="pill pill-warning">设备令牌</span>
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
                        fallback={<span class="muted">从未使用</span>}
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
                            fallback={<span class="pill pill-success">有效</span>}
                          >
                            <span class="pill pill-warning">已过期</span>
                          </Show>
                        }
                      >
                        <span class="pill pill-danger">已吊销</span>
                      </Show>
                    </td>
                    <td>
                      <Show when={key.revokedAt === null}>
                        <Button variant="danger" size="sm" onClick={() => setRevokeKeyTarget(key)}>
                          吊销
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
            创建密钥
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
        title="吊销会话"
        description={
          revokeSessionTarget() !== null
            ? `吊销该会话后，对方需要重新登录。创建时间：${new Date(revokeSessionTarget()!.createdAt).toLocaleString()}`
            : ""
        }
        confirmLabel="确认吊销"
        danger
        pending={sessionPending()}
        onClose={() => setRevokeSessionTarget(null)}
        onConfirm={() => void confirmRevokeSession()}
      />
      <ConfirmDialog
        open={revokeOthersOpen()}
        title="退出其他所有会话"
        description="除当前会话外的全部会话都会被退出，对方需要重新登录。当前会话不受影响。"
        confirmLabel="退出其他所有会话"
        danger
        pending={sessionPending()}
        onClose={() => setRevokeOthersOpen(false)}
        onConfirm={() => void confirmRevokeOthers()}
      />
      <ConfirmDialog
        open={revokeKeyTarget() !== null}
        title="吊销 API 密钥"
        description={
          revokeKeyTarget() !== null
            ? `吊销“${revokeKeyTarget()!.name}”（${revokeKeyTarget()!.prefix}…）后，该密钥立即失效，无法再用于调用 API。`
            : ""
        }
        confirmLabel="确认吊销"
        danger
        pending={apiKeyPending()}
        onClose={() => setRevokeKeyTarget(null)}
        onConfirm={() => void confirmRevokeApiKey()}
      />
    </>
  );
}
