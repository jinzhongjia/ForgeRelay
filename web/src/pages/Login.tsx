import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { KeyRound, ShieldCheck, Zap } from "lucide-solid";
import { api as defaultApi } from "../api/client";
import type { ApiClient } from "../api/client";
import { authErrorMessage, normalizeTotpCode } from "../auth/helpers";
import { AuthLocaleSelect } from "../auth/AuthLocaleSelect";
import { useAuth } from "../auth/context";
import { nextToInternalPath } from "../auth/returnPath";
import { useI18n } from "../i18n";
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
  const { t, locale } = useI18n();
  usePageTitle(() => t("login.title"));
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
      setError(authErrorMessage(caught, t("auth.loginFailed"), t, locale()));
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
      setError(authErrorMessage(caught, t("auth.mfaFailed"), t, locale()));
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
            <span class="brand-sub">{t("nav.brandSubtitle")}</span>
          </span>
        </div>

        <Show
          when={step() === "password"}
          fallback={
            <div class="stack">
              <h1 class="auth-title">
                <span class="inline-flex">
                  <ShieldCheck size={20} aria-hidden="true" /> {t("login.mfaTitle")}
                </span>
              </h1>
              <p class="page-desc">
                {mfaMode() === "recovery"
                  ? t("login.mfaDescriptionRecovery")
                  : t("login.mfaDescriptionTotp")}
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
                    <Field label={t("auth.recoveryCode")} id="login-recovery-code" required>
                      <Input
                        ref={codeInputRef}
                        id="login-recovery-code"
                        name="recoveryCode"
                        type="text"
                        value={recoveryCode()}
                        placeholder={t("login.recoveryPlaceholder")}
                        autocomplete="off"
                        maxLength={128}
                        disabled={pending()}
                        onInput={(event) => setRecoveryCode(event.currentTarget.value)}
                      />
                    </Field>
                  }
                >
                  <Field
                    label={t("auth.verificationCode")}
                    id="login-totp-code"
                    required
                    help={t("login.totpHelp")}
                  >
                    <Input
                      ref={codeInputRef}
                      id="login-totp-code"
                      name="code"
                      type="text"
                      value={code()}
                      placeholder={t("login.totpPlaceholder")}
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
                  {t("login.submitMfa")}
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
                  {mfaMode() === "totp" ? t("login.useRecovery") : t("login.useTotp")}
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
                  {t("login.backStep")}
                </Button>
              </div>
            </div>
          }
        >
          <div class="stack">
            <h1 class="auth-title">
              <span class="inline-flex">
                <KeyRound size={20} aria-hidden="true" /> {t("login.title")}
              </span>
            </h1>
            <p class="page-desc">{t("login.description")}</p>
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
              <Field label={t("auth.username")} id="login-username" required>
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
              <Field label={t("auth.password")} id="login-password" required>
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
                {t("login.continue")}
              </Button>
            </form>
          </div>
        </Show>
        <AuthLocaleSelect id="login-locale" />
      </div>
    </main>
  );
}
