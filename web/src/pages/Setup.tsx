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
import { useAuth } from "../auth/context";
import { Button } from "../ui/Button";
import { Field, Input } from "../ui/Form";
import { RecoveryCodes } from "../ui/RecoveryCodes";
import { TotpSecretDisplay } from "../ui/TotpSecret";
import { formatDateTime } from "../ui/time";
import { usePageTitle } from "./format";

// First-time setup (docs/auth-plan.md §4): only reachable while no account
// exists. Step 1 collects the one-off setup token + password; step 2 binds
// TOTP (QR + grouped secret + a live 6-digit code); step 3 shows the 10
// recovery codes exactly once behind the “我已保存恢复码” checkbox. Every
// secret signal (token, passwords, TOTP secret, codes) is cleared as soon
// as its step completes and again on unmount.

type SetupStep = "credentials" | "totp" | "recovery";

export function SetupPage(props: { client?: ApiClient }) {
  usePageTitle("初始化设置");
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

  const policyProblem = () => passwordPolicyProblem(password());
  const confirmMismatch = () =>
    confirmPassword() !== "" && confirmPassword() !== password()
      ? "两次输入的密码不一致"
      : undefined;

  const submitCredentials = async () => {
    if (pending()) return;
    const problem = policyProblem();
    if (problem !== null) {
      setError(problem);
      return;
    }
    if (confirmPassword() !== password()) {
      setError("两次输入的密码不一致");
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
      setError(authErrorMessage(caught, "初始化失败，请稍后重试"));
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
      setError(authErrorMessage(caught, "验证码不正确，请重试"));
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
            <span class="brand-sub">首次初始化设置</span>
          </span>
        </div>

        <ol class="auth-steps" aria-label="初始化步骤">
          <li class={step() === "credentials" ? "is-current" : ""}>1. 设置密码</li>
          <li class={step() === "totp" ? "is-current" : ""}>2. 绑定验证器</li>
          <li class={step() === "recovery" ? "is-current" : ""}>3. 保存恢复码</li>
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
                  <ShieldCheck size={20} aria-hidden="true" /> 创建管理员账户
                </span>
              </h1>
              <p class="page-desc">
                这是首次初始化：输入部署时设置的 SETUP_TOKEN 与管理员密码。密码长度 12–256
                个字符。设置完成后请删除 SETUP_TOKEN secret。
              </p>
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
                  label="密码"
                  id="setup-password"
                  required
                  help={
                    password() === ""
                      ? "12–256 个字符，不要与用户名相同。"
                      : passwordHint(password())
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
                  label="确认密码"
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
                  继续绑定验证器
                </Button>
              </form>
            </div>
          </Match>

          <Match when={step() === "totp"}>
            <div class="stack">
              <h1 class="auth-title">绑定双因素验证器</h1>
              <p class="page-desc">
                账户 <strong>{accountUsername()}</strong> 将使用密码 + 验证器验证码登录。
                <Show when={enrollmentExpiresAt() !== null}>
                  {" "}
                  本次绑定材料有效至 {formatDateTime(enrollmentExpiresAt())}，过期后需重新开始。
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
                  label="验证器验证码"
                  id="setup-totp-code"
                  required
                  help="输入验证器 App 显示的 6 位验证码确认绑定。"
                >
                  <Input
                    id="setup-totp-code"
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
                <Button type="submit" loading={pending()} disabled={pending()}>
                  验证并完成设置
                </Button>
              </form>
            </div>
          </Match>

          <Match when={step() === "recovery"}>
            <div class="stack">
              <h1 class="auth-title">保存恢复码</h1>
              <p class="page-desc">
                无法使用验证器时可用恢复码登录或重置双因素认证。妥善保存后即可进入面板。
              </p>
              <RecoveryCodes
                codes={recoveryCodes()}
                doneLabel="进入面板"
                onDone={finish}
                onClear={() => setRecoveryCodes([])}
              />
            </div>
          </Match>
        </Switch>
      </div>
    </main>
  );
}
