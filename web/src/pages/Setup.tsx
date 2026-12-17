import { createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { ShieldCheck, Zap } from "lucide-solid";
import { api as defaultApi } from "../api/client";
import type { ApiClient } from "../api/client";
import {
  authErrorMessage,
  normalizeTotpCode,
  passwordHint,
  passwordPolicyProblem,
} from "../auth/helpers";
import { AuthLocaleSelect } from "../auth/AuthLocaleSelect";
import { useAuth } from "../auth/context";
import { useI18n } from "../i18n";
import { Button } from "../ui/Button";
import { Field, Input } from "../ui/Form";
import { RecoveryCodes } from "../ui/RecoveryCodes";
import { TotpSecretDisplay } from "../ui/TotpSecret";
import { formatDateTime } from "../ui/time";
import { usePageTitle } from "./format";

// First-time setup (docs/auth-plan.md §4): only reachable while no account
// exists. Step 1 collects the one-off setup token + password; step 2 binds
// TOTP (QR + grouped secret + a live 6-digit code); step 3 shows the 10
// recovery codes exactly once behind the "I have saved the recovery codes" checkbox. Every
// secret signal (token, passwords, TOTP secret, codes) is cleared as soon
// as its step completes and again on unmount.

type SetupStep = "credentials" | "totp" | "recovery";

export function SetupPage(props: { client?: ApiClient }) {
  const { t, locale } = useI18n();
  usePageTitle(() => t("setup.title"));
  const client = props.client ?? defaultApi;
  const auth = useAuth();
  const navigate = useNavigate();

  const [step, setStep] = createSignal<SetupStep>("credentials");
  const [setupToken, setSetupToken] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [confirmPassword, setConfirmPassword] = createSignal("");
  const [secret, setSecret] = createSignal("");
  const [otpauthUrl, setOtpauthUrl] = createSignal("");
  const [enrollmentExpiresAt, setEnrollmentExpiresAt] = createSignal<number | null>(null);
  const [code, setCode] = createSignal("");
  const [recoveryCodes, setRecoveryCodes] = createSignal<string[]>([]);
  const [accountUsername, setAccountUsername] = createSignal("jinzhongjia");
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const clearSecrets = () => {
    setSetupToken("");
    setPassword("");
    setConfirmPassword("");
    setSecret("");
    setOtpauthUrl("");
    setCode("");
    setRecoveryCodes([]);
  };

  onCleanup(clearSecrets);

  const policyProblem = () => passwordPolicyProblem(password(), "jinzhongjia", t);
  const confirmMismatch = () =>
    confirmPassword() !== "" && confirmPassword() !== password() ? t("setup.mismatch") : undefined;

  const submitCredentials = async () => {
    if (pending()) return;
    const problem = policyProblem();
    if (problem !== null) {
      setError(problem);
      return;
    }
    if (confirmPassword() !== password()) {
      setError(t("setup.mismatch"));
      return;
    }
    setError(null);
    setPending(true);
    try {
      const started = await client.setupStart({
        setupToken: setupToken(),
        password: password(),
      });
      setAccountUsername(started.username);
      setSecret(started.secret);
      setOtpauthUrl(started.otpauthUrl);
      setEnrollmentExpiresAt(started.expiresAt);
      // One-time secrets leave memory as soon as step 1 completes.
      setSetupToken("");
      setPassword("");
      setConfirmPassword("");
      setStep("totp");
    } catch (caught) {
      setError(authErrorMessage(caught, t("setup.initFailed"), t, locale()));
    } finally {
      setPending(false);
    }
  };

  const submitCode = async (submittedCode?: string) => {
    if (pending()) return;
    setError(null);
    setPending(true);
    try {
      const finished = await client.setupFinish({ code: submittedCode ?? code() });
      setRecoveryCodes(finished.recoveryCodes);
      setAccountUsername(finished.username);
      // The enrollment secret is no longer needed once the account exists.
      setSecret("");
      setOtpauthUrl("");
      setCode("");
      setStep("recovery");
    } catch (caught) {
      setError(authErrorMessage(caught, t("setup.codeIncorrect"), t, locale()));
    } finally {
      setPending(false);
    }
  };

  const onCodeInput = (value: string) => {
    const cleaned = normalizeTotpCode(value);
    setCode(cleaned);
    if (cleaned.length === 6) void submitCode(cleaned);
  };

  const finish = () => {
    const name = accountUsername();
    clearSecrets();
    auth.markAuthenticated(name);
    navigate("/", { replace: true });
  };

  return (
    <main class="auth-shell">
      <div class="auth-card auth-card-wide">
        <div class="brand auth-brand">
          <span class="brand-mark" aria-hidden="true">
            <Zap size={18} />
          </span>
          <span class="brand-text">
            <span class="brand-name">ForgeRelay</span>
            <span class="brand-sub">{t("setup.brandSubtitle")}</span>
          </span>
        </div>

        <ol class="auth-steps" aria-label={t("setup.stepsAria")}>
          <li class={step() === "credentials" ? "is-current" : ""}>{t("setup.stepCredentials")}</li>
          <li class={step() === "totp" ? "is-current" : ""}>{t("setup.stepTotp")}</li>
          <li class={step() === "recovery" ? "is-current" : ""}>{t("setup.stepRecovery")}</li>
        </ol>

        <Show when={error() !== null}>
          <p class="banner banner-error" role="alert">
            {error()}
          </p>
        </Show>

        <Switch>
          <Match when={step() === "credentials"}>
            <div class="stack">
              <h1 class="auth-title">
                <span class="inline-flex">
                  <ShieldCheck size={20} aria-hidden="true" /> {t("setup.createTitle")}
                </span>
              </h1>
              <p class="page-desc">{t("setup.credentialsDescription")}</p>
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitCredentials();
                }}
              >
                <Field label="SETUP_TOKEN" id="setup-token" required>
                  <Input
                    id="setup-token"
                    name="setupToken"
                    type="password"
                    value={setupToken()}
                    autocomplete="off"
                    maxLength={1024}
                    disabled={pending()}
                    onInput={(event) => setSetupToken(event.currentTarget.value)}
                  />
                </Field>
                <Field
                  label={t("auth.password")}
                  id="setup-password"
                  required
                  help={
                    password() === ""
                      ? t("setup.passwordHelp")
                      : passwordHint(password(), "jinzhongjia", t)
                  }
                >
                  <Input
                    id="setup-password"
                    name="password"
                    type="password"
                    value={password()}
                    autocomplete="new-password"
                    maxLength={1024}
                    disabled={pending()}
                    onInput={(event) => setPassword(event.currentTarget.value)}
                  />
                </Field>
                <Field
                  label={t("setup.confirmPassword")}
                  id="setup-password-confirm"
                  required
                  error={confirmMismatch()}
                >
                  <Input
                    id="setup-password-confirm"
                    name="passwordConfirm"
                    type="password"
                    value={confirmPassword()}
                    autocomplete="new-password"
                    maxLength={1024}
                    disabled={pending()}
                    onInput={(event) => setConfirmPassword(event.currentTarget.value)}
                  />
                </Field>
                <Button type="submit" loading={pending()} disabled={pending()}>
                  {t("setup.continueTotp")}
                </Button>
              </form>
            </div>
          </Match>

          <Match when={step() === "totp"}>
            <div class="stack">
              <h1 class="auth-title">{t("setup.totpTitle")}</h1>
              <p class="page-desc">
                {t("setup.totpDescription", { username: accountUsername() })}
                <Show when={enrollmentExpiresAt() !== null}>
                  {" "}
                  {t("setup.enrollmentValidUntil", {
                    time: formatDateTime(enrollmentExpiresAt(), locale()),
                  })}
                </Show>
              </p>
              <TotpSecretDisplay secret={secret()} otpauthUrl={otpauthUrl()} />
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitCode();
                }}
              >
                <Field
                  label={t("auth.verificationCode")}
                  id="setup-totp-code"
                  required
                  help={t("setup.totpCodeHelp")}
                >
                  <Input
                    id="setup-totp-code"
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
                <Button type="submit" loading={pending()} disabled={pending()}>
                  {t("setup.totpSubmit")}
                </Button>
              </form>
            </div>
          </Match>

          <Match when={step() === "recovery"}>
            <div class="stack">
              <h1 class="auth-title">{t("setup.recoveryTitle")}</h1>
              <p class="page-desc">{t("setup.recoveryDescription")}</p>
              <RecoveryCodes
                codes={recoveryCodes()}
                doneLabel={t("setup.enterPanel")}
                onDone={finish}
                onClear={() => setRecoveryCodes([])}
              />
            </div>
          </Match>
        </Switch>
        <AuthLocaleSelect id="setup-locale" />
      </div>
    </main>
  );
}
