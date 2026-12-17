import { createSignal, For, onCleanup, Show } from "solid-js";
import { ApiError, api as defaultApi } from "../api/client";
import type { ApiClient, DeviceLookupResponse } from "../api/client";
import { normalizeTotpCode, retryDelayText } from "../auth/helpers";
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
export function deviceApprovalErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return error.retryAfterSeconds !== undefined
        ? `请求过于频繁，请在${retryDelayText(error.retryAfterSeconds)}后重试`
        : "请求过于频繁";
    }
    if (error.code === "not_found" || error.status === 404) return "验证码无效或已过期";
    if (error.code === "invalid_totp" || error.code === "invalid_credentials") {
      return "动态验证码错误";
    }
    if (error.code === "invalid_user_code") {
      return "验证码格式不正确，请输入 8 位用户验证码（XXXX-XXXX）";
    }
    return error.message !== "" && error.message !== error.code
      ? error.message
      : "操作失败，请稍后重试";
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return "操作失败，请稍后重试";
}

const DEVICE_TOKEN_LIFETIME_OPTIONS = [
  { value: "3600", label: "1 小时" },
  { value: "28800", label: "8 小时" },
  { value: "86400", label: "1 天" },
  { value: "604800", label: "7 天" },
  { value: "2592000", label: "30 天" },
] as const;
const DEFAULT_DEVICE_TOKEN_LIFETIME = "604800";

function scopePillClass(scope: string): string {
  return scope === "config:write" ? "pill pill-danger" : "pill pill-info";
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "not_found" || error.status === 404);
}

export function DeviceApprovePage(props: { client?: ApiClient }) {
  usePageTitle("授权设备 / AI 客户端");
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
      setError("请输入 8 位用户验证码（XXXX-XXXX）");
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
      setError(deviceApprovalErrorMessage(caught));
    } finally {
      setLookupPending(false);
    }
  };

  const submitApprove = async () => {
    if (lookup() === null || approvePending()) return;
    setError(null);
    if (totpCode().length !== 6) {
      setError("请输入 6 位动态验证码");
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
      setError(deviceApprovalErrorMessage(caught));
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
      setError(deviceApprovalErrorMessage(caught));
    } finally {
      setDenyPending(false);
    }
  };

  return (
    <>
      <PageHeader
        title="授权设备 / AI 客户端"
        description="输入 AI 客户端显示的用户验证码，确认申请权限后再批准或拒绝。验证码必须在此手动输入，不能通过链接参数传入。"
      />

      <Show when={error() !== null}>
        <p class="banner banner-error" role="alert">
          {error()}
        </p>
      </Show>

      <Card title="输入用户验证码">
        <form
          class="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submitLookup();
          }}
        >
          <Field
            label="用户验证码"
            id="device-user-code"
            required
            help="AI 客户端上显示的 8 位验证码（XXXX-XXXX），可粘贴（带或不带连字符均可）；为防钓鱼，请在此手动输入。"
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
              查询
            </Button>
          </div>
        </form>
      </Card>

      <Show when={lookup() !== null && outcome() === null}>
        <Card title="确认授权请求">
          <div class="stack">
            <KeyValue
              items={[
                { label: "客户端名称", value: lookup()?.clientName ?? "—" },
                {
                  label: "申请权限",
                  value: (
                    <span class="inline-flex">
                      <For each={lookup()?.scopes ?? []}>
                        {(scope) => <span class={scopePillClass(scope)}>{scope}</span>}
                      </For>
                    </span>
                  ),
                },
                {
                  label: "客户端 IP",
                  value: <span class="mono">{lookup()?.clientIp ?? "—"}</span>,
                },
                { label: "创建时间", value: formatDateTime(lookup()?.createdAt) },
                { label: "过期时间", value: formatDateTime(lookup()?.expiresAt) },
              ]}
            />
            <Show
              when={hasConfigWrite()}
              fallback={<p class="muted">该客户端不请求修改项目配置的权限。</p>}
            >
              <p class="banner banner-error" role="alert">
                {
                  "AI 可以读取并修改所有项目配置，保存后立即生效；配置决定 agent 在你设备上的运行方式（包括 bypassPermissions 和 GitHub 权限），等同于在你的设备上执行代码的权限。只批准你自己刚刚发起的请求。"
                }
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
                label="令牌有效期"
                id="device-token-lifetime"
                required
                help="到期后自动失效，需要重新授权。"
              >
                <Select
                  id="device-token-lifetime"
                  name="expiresInSeconds"
                  value={tokenLifetimeSeconds()}
                  disabled={pending()}
                  onChange={(event) => setTokenLifetimeSeconds(event.currentTarget.value)}
                >
                  <For each={DEVICE_TOKEN_LIFETIME_OPTIONS}>
                    {(option) => <option value={option.value}>{option.label}</option>}
                  </For>
                </Select>
              </Field>
              <Field
                label="动态验证码"
                id="device-totp-code"
                required
                help="批准授权需要输入验证器 App 中的新鲜 6 位验证码。"
              >
                <Input
                  id="device-totp-code"
                  name="totpCode"
                  type="text"
                  value={totpCode()}
                  placeholder="6 位验证码"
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
                  批准
                </Button>
                <Button
                  variant="danger"
                  loading={denyPending()}
                  disabled={pending()}
                  onClick={() => void submitDeny()}
                >
                  拒绝
                </Button>
              </div>
            </form>
          </div>
        </Card>
      </Show>

      <Show when={outcome() !== null}>
        <Card title={outcome() === "approved" ? "已授权" : "已拒绝"}>
          <div class="stack">
            <Show
              when={outcome() === "approved"}
              fallback={
                <p class="banner banner-warning" role="alert">
                  已拒绝该授权请求，可以回到 AI 客户端
                </p>
              }
            >
              <p class="banner banner-ok" role="status">
                已授权，可以回到 AI 客户端
              </p>
            </Show>
            <div>
              <Button variant="secondary" onClick={() => resetAll()}>
                重新开始
              </Button>
            </div>
          </div>
        </Card>
      </Show>
    </>
  );
}
