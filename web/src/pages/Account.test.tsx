import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPage, CreateApiKeyDialog } from "./Account";
import { ToastProvider } from "../ui/Toast";

const API_KEY = "frk_test_secret_key_0123456789abcdef";
const LONG_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36";
const now = Date.now();

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function inputById(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CreateApiKeyDialog", () => {
  it("shows the key once with the exact Keychain command and clears it on close", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          body: init?.body !== undefined ? JSON.parse(String(init.body)) : null,
        });
        if (url === "/panel/api/account/api-keys" && init?.method === "POST") {
          return fakeResponse(200, {
            ok: true,
            apiKey: API_KEY,
            id: "key-1",
            prefix: API_KEY.slice(0, 12),
            name: "本机调试",
            scopes: ["debug:read"],
            expiresAt: now + 30 * 86_400_000,
            createdAt: now,
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    const onClose = vi.fn();
    const onCreated = vi.fn();
    render(() => <CreateApiKeyDialog open={true} onClose={onClose} onCreated={onCreated} />);

    fireEvent.input(inputById("api-key-name"), { target: { value: "本机调试" } });
    fireEvent.input(inputById("api-key-code"), { target: { value: "123456" } });
    // Scope checkbox is checked by default; expiry defaults to 30 days.
    const scope = screen.getByLabelText(/debug:read/) as HTMLInputElement;
    expect(scope.checked).toBe(true);
    const expiry = inputById("api-key-expiry") as unknown as HTMLSelectElement;
    expect(expiry.value).toBe("2592000");
    expect(Array.from(expiry.options).map((option) => option.textContent)).toEqual([
      "1 小时",
      "8 小时",
      "1 天",
      "7 天",
      "30 天",
      "90 天",
    ]);

    fireEvent.click(screen.getByRole("button", { name: /创建密钥/ }));

    await waitFor(() => {
      expect(document.body.textContent).toContain(API_KEY);
    });
    expect(document.body.textContent).toContain(
      `security add-generic-password -U -s forge-relay -a debug-api-key -w '${API_KEY}'`,
    );
    expect(calls[0]!.body).toEqual({ name: "本机调试", code: "123456", expiresInSeconds: 2592000 });
    expect(onCreated).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain(API_KEY);
    expect(document.body.textContent).not.toContain("security add-generic-password");
  });

  it("sends the selected Select lifetime in seconds", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          body: init?.body !== undefined ? JSON.parse(String(init.body)) : null,
        });
        if (url === "/panel/api/account/api-keys") {
          return fakeResponse(200, {
            ok: true,
            apiKey: API_KEY,
            id: "key-1",
            prefix: API_KEY.slice(0, 12),
            name: "short",
            scopes: ["debug:read"],
            expiresAt: now + 3_600_000,
            createdAt: now,
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );
    render(() => <CreateApiKeyDialog open={true} onClose={() => undefined} />);
    fireEvent.input(inputById("api-key-name"), { target: { value: "short" } });
    fireEvent.input(inputById("api-key-code"), { target: { value: "123456" } });
    const expiry = inputById("api-key-expiry") as unknown as HTMLSelectElement;
    fireEvent.change(expiry, { target: { value: "3600" } });
    expect(expiry.value).toBe("3600");
    fireEvent.click(screen.getByRole("button", { name: /创建密钥/ }));
    await waitFor(() => {
      expect(calls.some((c) => c.url === "/panel/api/account/api-keys")).toBe(true);
    });
    expect(calls[0]!.body).toEqual({ name: "short", code: "123456", expiresInSeconds: 3600 });
  });
});

describe("AccountPage data sections", () => {
  it("lists sessions (current marked, UA shortened) and API keys (prefix, scopes, expiry)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/panel/api/account/sessions") {
          return fakeResponse(200, {
            sessions: [
              {
                id: "hash-current",
                createdAt: now - 3_600_000,
                lastSeenAt: now - 60_000,
                idleExpiresAt: now + 3_600_000,
                expiresAt: now + 86_400_000,
                ip: "203.0.113.7",
                userAgent: LONG_UA,
                current: true,
              },
              {
                id: "hash-other",
                createdAt: now - 86_400_000,
                lastSeenAt: now - 3_600_000,
                idleExpiresAt: now + 3_600_000,
                expiresAt: now + 86_400_000,
                ip: "198.51.100.2",
                userAgent: "curl/8.0",
                current: false,
              },
            ],
          });
        }
        if (url === "/panel/api/account/api-keys") {
          return fakeResponse(200, {
            apiKeys: [
              {
                id: "key-1",
                name: "本机调试",
                prefix: "frk_test_sec",
                scopes: ["debug:read"],
                expiresAt: now + 30 * 86_400_000,
                lastUsedAt: null,
                lastUsedIp: null,
                createdAt: now - 86_400_000,
                revokedAt: null,
              },
            ],
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => <AccountPage />);

    await waitFor(() => {
      expect(screen.getByText("当前会话")).not.toBeNull();
    });
    expect(document.body.textContent).toContain("203.0.113.7");
    // Full UA stays available via title; the cell shows a shortened form.
    const uaCell = screen.getByTitle(LONG_UA);
    expect(uaCell.textContent).not.toBe(LONG_UA);
    expect((uaCell.textContent ?? "").endsWith("…")).toBe(true);

    await waitFor(() => {
      expect(screen.getByText("debug:read")).not.toBeNull();
    });
    expect(document.body.textContent).toContain("frk_test_sec");
    expect(document.body.textContent).toContain("从未使用");
    expect(screen.getByText("退出其他所有会话")).not.toBeNull();
  });

  it("saves independent panel and GitHub language preferences", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          init?.body !== undefined && init?.body !== null ? JSON.parse(String(init.body)) : null;
        calls.push({ url, method: init?.method ?? "GET", body });
        if (url === "/panel/api/account/sessions") return fakeResponse(200, { sessions: [] });
        if (url === "/panel/api/account/api-keys") return fakeResponse(200, { apiKeys: [] });
        if (url === "/panel/api/account/locale" && init?.method === "POST") {
          return fakeResponse(200, {
            ok: true,
            i18n: {
              panelPreference: "zh-CN",
              githubLocale: "zh-CN",
              resolvedPanelLocale: "zh-CN",
              availableLocales: ["en", "zh-CN"],
            },
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => (
      <ToastProvider>
        <AccountPage />
      </ToastProvider>
    ));
    await waitFor(() => {
      expect(document.getElementById("account-panel-locale")).not.toBeNull();
    });

    fireEvent.change(document.getElementById("account-panel-locale") as HTMLSelectElement, {
      target: { value: "zh-CN" },
    });
    fireEvent.change(document.getElementById("account-github-locale") as HTMLSelectElement, {
      target: { value: "zh-CN" },
    });
    const saveButton = screen.getByRole("button", { name: "保存语言设置" });
    fireEvent.submit(saveButton.closest("form") as HTMLFormElement);

    await waitFor(() => {
      expect(
        calls.some((call) => call.url === "/panel/api/account/locale" && call.method === "POST"),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(document.body.textContent).toContain("语言设置已保存");
    });
    const update = calls.find(
      (call) => call.url === "/panel/api/account/locale" && call.method === "POST",
    );
    expect(update?.body).toEqual({ panelLocale: "zh-CN", githubLocale: "zh-CN" });
  });
});

describe("AccountPage API key expiry display", () => {
  it("shows sub-day lifetimes in hours/minutes and marks expired keys as expired", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/panel/api/account/sessions") return fakeResponse(200, { sessions: [] });
        if (url === "/panel/api/account/api-keys") {
          return fakeResponse(200, {
            apiKeys: [
              {
                id: "key-hour",
                name: "one-hour",
                prefix: "frk_hour_sec",
                scopes: ["debug:read"],
                expiresAt: Date.now() + 3_600_000,
                lastUsedAt: null,
                lastUsedIp: null,
                createdAt: Date.now() - 60_000,
                revokedAt: null,
              },
              {
                id: "key-expired",
                name: "expired-key",
                prefix: "frk_expired_",
                scopes: ["config:read"],
                expiresAt: Date.now() - 3_600_000,
                lastUsedAt: null,
                lastUsedIp: null,
                createdAt: Date.now() - 2 * 86_400_000,
                revokedAt: null,
              },
            ],
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );
    render(() => <AccountPage />);
    await waitFor(() => {
      expect(screen.getByText("one-hour")).not.toBeNull();
    });
    const text = document.body.textContent ?? "";
    expect(text).toContain("已过期");
    expect(text).not.toContain("0 天");
    expect(/分钟前|分钟后|小时前|小时后/.test(text)).toBe(true);
    expect(screen.getByText("已过期").className).toContain("pill-warning");
  });
});

describe("AccountPage device-issued tokens", () => {
  it("shows device: tokens with scopes, danger pill for config:write, updated text, and revokes them here", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? "GET" });
        if (url === "/panel/api/account/sessions") return fakeResponse(200, { sessions: [] });
        if (url === "/panel/api/account/api-keys") {
          return fakeResponse(200, {
            apiKeys: [
              {
                id: "key-debug",
                name: "本机调试",
                prefix: "frk_debug_sec",
                scopes: ["debug:read"],
                expiresAt: now + 30 * 86_400_000,
                lastUsedAt: null,
                lastUsedIp: null,
                createdAt: now - 86_400_000,
                revokedAt: null,
              },
              {
                id: "key-device",
                name: "device: Claude Code",
                prefix: "frk_device_se",
                scopes: ["config:read", "config:write"],
                expiresAt: now + 30 * 86_400_000,
                lastUsedAt: now - 60_000,
                lastUsedIp: "203.0.113.7",
                createdAt: now - 3_600_000,
                revokedAt: null,
              },
            ],
          });
        }
        if (url === "/panel/api/account/api-keys/key-device/revoke") {
          return fakeResponse(200, { ok: true, id: "key-device", revokedAt: now });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => <AccountPage />);

    await waitFor(() => {
      expect(screen.getByText("device: Claude Code")).not.toBeNull();
    });
    // Device-issued tokens are labelled as such and keep their scopes.
    expect(screen.getByText("设备令牌")).not.toBeNull();
    expect(screen.getByText("config:read")).not.toBeNull();
    const writePill = screen.getByText("config:write");
    expect(writePill.className).toContain("pill-danger");

    // Updated explanatory text: account-created keys stay debug:read only,
    // device tokens may carry config scopes and are revocable here.
    const body = document.body.textContent ?? "";
    expect(body).toContain("仍然只能获得 debug:read 作用域");
    expect(body).toContain("device: ");
    expect(body).toContain("可获得 config:read");
    expect(body).toContain("同样可在此吊销");
    expect(body).not.toContain(
      "API 密钥仅用于本机只读拉取调试数据（debug:read，Authorization: Bearer），不能登录面板或修改数据。",
    );

    // Revoke the device token from this page (two keys => two 吊销 buttons).
    const revokeButtons = screen.getAllByRole("button", { name: "吊销" });
    expect(revokeButtons).toHaveLength(2);
    fireEvent.click(revokeButtons[1]!);
    await waitFor(() => {
      expect(screen.getByText("吊销 API 密钥")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "确认吊销" }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.url === "/panel/api/account/api-keys/key-device/revoke" && c.method === "POST",
        ),
      ).toBe(true);
    });
  });
});

describe("AccountPage TOTP reset (two-step)", () => {
  const NEW_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const FORMATTED_SECRET = "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP";

  it("start → QR/secret → confirm code → success; cancelling before confirm clears the secret and keeps the old authenticator flow", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          init?.body !== undefined && init?.body !== null ? JSON.parse(String(init.body)) : null;
        calls.push({ url, body });
        if (url === "/panel/api/account/sessions") return fakeResponse(200, { sessions: [] });
        if (url === "/panel/api/account/api-keys") return fakeResponse(200, { apiKeys: [] });
        if (url === "/panel/api/account/totp/reset/start" && init?.method === "POST") {
          return fakeResponse(200, {
            username: "jinzhongjia",
            secret: NEW_SECRET,
            otpauthUrl: `otpauth://totp/ForgeRelay:jinzhongjia?secret=${NEW_SECRET}&issuer=ForgeRelay&algorithm=SHA1&digits=6&period=30`,
            expiresAt: now + 600_000,
          });
        }
        if (url === "/panel/api/account/totp/reset/confirm" && init?.method === "POST") {
          if ((body as { code?: string } | null)?.code === "654321") {
            return fakeResponse(200, { ok: true, username: "jinzhongjia" });
          }
          return fakeResponse(401, {
            error: { code: "invalid_credentials", message: "用户名、密码或验证码错误" },
          });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );

    render(() => <AccountPage />);

    await waitFor(() => {
      expect(inputById("account-reset-password")).not.toBeNull();
    });
    // Start stage explains the old authenticator stays valid until confirm.
    expect(document.body.textContent).toContain("确认前旧验证器仍有效");

    const fillStartForm = () => {
      fireEvent.input(inputById("account-reset-password"), {
        target: { value: "pw-for-test-1234" },
      });
      fireEvent.input(inputById("account-reset-code"), { target: { value: "111111" } });
    };
    const startCalls = () => calls.filter((c) => c.url === "/panel/api/account/totp/reset/start");
    const confirmCalls = () =>
      calls.filter((c) => c.url === "/panel/api/account/totp/reset/confirm");

    // --- Start (1st time), then cancel before confirm. ---
    fillStartForm();
    fireEvent.click(screen.getByRole("button", { name: "开始重置验证器" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain(FORMATTED_SECRET);
    });
    expect(startCalls()).toHaveLength(1);
    expect(startCalls()[0]!.body).toEqual({ password: "pw-for-test-1234", code: "111111" });
    expect(document.body.textContent).toContain("确认前旧验证器仍有效");
    expect(document.body.textContent).toContain("关闭或取消此流程后，旧验证器保持有效");
    expect(inputById("account-reset-confirm-code")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "取消重置" }));
    // Secret cleared from the UI/signals; back at the start form; no confirm sent.
    expect(document.body.textContent).not.toContain(FORMATTED_SECRET);
    expect(document.getElementById("account-reset-confirm-code")).toBeNull();
    expect(inputById("account-reset-password")).not.toBeNull();
    expect(confirmCalls()).toHaveLength(0);

    // --- Start again, wrong confirm code (secret stays for retry), then correct confirm. ---
    fillStartForm();
    fireEvent.click(screen.getByRole("button", { name: "开始重置验证器" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain(FORMATTED_SECRET);
    });
    expect(startCalls()).toHaveLength(2);

    fireEvent.input(inputById("account-reset-confirm-code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "确认启用新验证器" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("用户名、密码或验证码错误");
    });
    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0]!.body).toEqual({ code: "123456" });
    // Still pending: the secret remains so the user can retry/cancel.
    expect(document.body.textContent).toContain(FORMATTED_SECRET);

    fireEvent.input(inputById("account-reset-confirm-code"), { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "确认启用新验证器" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("验证器重置完成");
    });
    expect(confirmCalls()).toHaveLength(2);
    expect(confirmCalls()[1]!.body).toEqual({ code: "654321" });
    // Success clears the pending secret from the UI.
    expect(document.body.textContent).not.toContain(FORMATTED_SECRET);
    expect(document.body.textContent).toContain("新的验证器已生效，旧验证码立即失效");

    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(inputById("account-reset-password")).not.toBeNull();
  });
});
