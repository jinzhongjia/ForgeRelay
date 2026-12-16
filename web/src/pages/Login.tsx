import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { KeyRound, ShieldCheck, Zap } from "lucide-solid";
import { api as defaultApi } from "../api/client";
import type { ApiClient } from "../api/client";
import { authErrorMessage, normalizeTotpCode } from "../auth/helpers";
import { useAuth } from "../auth/context";
import { nextToInternalPath } from "../auth/returnPath";
import { Button } from "../ui/Button";
import { Field, Input } from "../ui/Form";
import { usePageTitle } from "./format";

// Login (docs/auth-plan.md §4): password first, then the MFA step (TOTP or
// a single-use recovery code). Errors are the server's generic messages;
// 429s append the Retry-After delay. The password signal is cleared as
// soon as the password step succeeds, and every field is cleared on
// unmount. On success the user returns to the validated `next` panel path.

type LoginStep = "password" | "mfa";
type MfaMode = "totp" | "recovery";

export function LoginPage(props: { client?: ApiClient }) {
  usePageTitle("登录");
  const client = props.client ?? defaultApi;
  const auth = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const [step, setStep] = createSignal<LoginStep>("password");
  const [mfaMode, setMfaMode] = createSignal<MfaMode>("totp");
  const [username, setUsername] = createSignal("jinzhongjia");
  const [password, setPassword] = createSignal("");
  const [code, setCode] = createSignal("");
  const [recoveryCode, setRecoveryCode] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  let codeInputRef: HTMLInputElement | undefined;

  onCleanup(() => {
    setPassword("");
    setCode("");
    setRecoveryCode("");
  });

  createEffect(() => {
    if (step() === "mfa") {
      // Focus the MFA input when the second step appears.
      queueMicrotask(() => codeInputRef?.focus());
    }
  });

  const submitPassword = async () => {
    if (pending()) return;
    setError(null);
    setPending(true);
    try {
      await client.login({ username: username().trim(), password: password() });
      setPassword("");
      setStep("mfa");
    } catch (caught) {
      setError(authErrorMessage(caught, "登录失败，请稍后重试"));
    } finally {
      setPending(false);
    }
  };

  const submitMfa = async (submittedCode?: string) => {
    if (pending()) return;
    setError(null);
    setPending(true);
    try {
      const response =
        mfaMode() === "recovery"
          ? await client.mfa({ recoveryCode: recoveryCode().trim() })
          : await client.mfa({ code: submittedCode ?? code() });
      setCode("");
      setRecoveryCode("");
      auth.markAuthenticated(response.username);
      const nextRaw = searchParams.next;
      const next = Array.isArray(nextRaw) ? nextRaw[0] : nextRaw;
      navigate(nextToInternalPath(next), { replace: true });
    } catch (caught) {
      setError(authErrorMessage(caught, "验证失败，请稍后重试"));
    } finally {
      setPending(false);
    }
  };

  const onCodeInput = (value: string) => {
    const cleaned = normalizeTotpCode(value);
    setCode(cleaned);
    if (cleaned.length === 6) {
      // Auto-submit the moment the 6th digit lands (one-time-code autofill
      // and manual typing share this path).
      void submitMfa(cleaned);
    }
  };

  return (
    <main class="auth-shell">
      <div class="auth-card">
        <div class="brand auth-brand">
          <span class="brand-mark" aria-hidden="true">
            <Zap size={18} />
          </span>
          <span class="brand-text">
            <span class="brand-name">ForgeRelay</span>
            <span class="brand-sub">Paseo Hub 管理面板</span>
          </span>
        </div>

        <Show
          when={step() === "password"}
          fallback={
            <div class="stack">
              <h1 class="auth-title">
                <span class="inline-flex">
                  <ShieldCheck size={20} aria-hidden="true" /> 双因素验证
                </span>
              </h1>
              <p class="page-desc">
                输入验证器 App 中的 6 位验证码
                {mfaMode() === "recovery" ? "，或使用恢复码" : ""}，完成登录。
              </p>
              <Show when={error() !== null}>
                <p class="banner banner-error" role="alert">
                  {error()}
                </p>
              </Show>
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitMfa();
                }}
              >
                <Show
                  when={mfaMode() === "totp"}
                  fallback={
                    <Field label="恢复码" id="login-recovery-code" required>
                      <Input
                        ref={codeInputRef}
                        id="login-recovery-code"
                        name="recoveryCode"
                        type="text"
                        value={recoveryCode()}
                        placeholder="输入一次性恢复码"
                        autocomplete="off"
                        maxLength={128}
                        disabled={pending()}
                        onInput={(event) => setRecoveryCode(event.currentTarget.value)}
                      />
                    </Field>
                  }
                >
                  <Field
                    label="验证码"
                    id="login-totp-code"
                    required
                    help="验证码每 30 秒刷新一次。"
                  >
                    <Input
                      ref={codeInputRef}
                      id="login-totp-code"
                      name="code"
                      type="text"
                      value={code()}
                      placeholder="6 位验证码"
                      autocomplete="one-time-code"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={6}
                      disabled={pending()}
                      onInput={(event) => onCodeInput(event.currentTarget.value)}
                    />
                  </Field>
                </Show>
                <Button type="submit" loading={pending()} disabled={pending()}>
                  验证并登录
                </Button>
              </form>
              <div class="inline-flex">
                <Button
                  variant="ghost"
                  onClick={() => {
                    setError(null);
                    setCode("");
                    setRecoveryCode("");
                    setMfaMode((mode) => (mode === "totp" ? "recovery" : "totp"));
                  }}
                >
                  {mfaMode() === "totp" ? "使用恢复码代替验证码" : "使用验证码登录"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setError(null);
                    setCode("");
                    setRecoveryCode("");
                    setStep("password");
                  }}
                >
                  返回上一步
                </Button>
              </div>
            </div>
          }
        >
          <div class="stack">
            <h1 class="auth-title">
              <span class="inline-flex">
                <KeyRound size={20} aria-hidden="true" /> 登录
              </span>
            </h1>
            <p class="page-desc">使用您的 ForgeRelay 账户登录管理面板。</p>
            <Show when={error() !== null}>
              <p class="banner banner-error" role="alert">
                {error()}
              </p>
            </Show>
            <form
              class="stack"
              onSubmit={(event) => {
                event.preventDefault();
                void submitPassword();
              }}
            >
              <Field label="用户名" id="login-username" required>
                <Input
                  id="login-username"
                  name="username"
                  type="text"
                  value={username()}
                  autocomplete="username"
                  maxLength={128}
                  disabled={pending()}
                  onInput={(event) => setUsername(event.currentTarget.value)}
                />
              </Field>
              <Field label="密码" id="login-password" required>
                <Input
                  id="login-password"
                  name="password"
                  type="password"
                  value={password()}
                  autocomplete="current-password"
                  maxLength={1024}
                  disabled={pending()}
                  onInput={(event) => setPassword(event.currentTarget.value)}
                />
              </Field>
              <Button type="submit" loading={pending()} disabled={pending()}>
                继续
              </Button>
            </form>
          </div>
        </Show>
      </div>
    </main>
  );
}
