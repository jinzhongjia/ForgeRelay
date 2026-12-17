import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";
import type { MemoryHistory } from "@solidjs/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginPage } from "./Login";
import { I18nProvider } from "../i18n";

/** Memory history starting at a given entry (createMemoryHistory always starts at "/"). */
function makeHistory(initial: string): MemoryHistory {
  let current = initial;
  const listeners = new Set<(value: string) => void>();
  return {
    get: () => current,
    set: ({ value }) => {
      current = value;
      for (const listener of listeners) listener(value);
    },
    go: () => undefined,
    listen: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function fakeResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => headers?.[name.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function renderLogin(initial = "/login") {
  render(() => (
    <MemoryRouter history={makeHistory(initial)}>
      <Route path="/login" component={LoginPage} />
      <Route path="/" component={() => <p>首页完成页</p>} />
      <Route path="/devices" component={() => <p>设备完成页</p>} />
    </MemoryRouter>
  ));
}

function inputById(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

function standardFetch(loginStatus = 200) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as unknown) : null;
    calls.push({ url, body });
    if (url === "/panel/api/auth/login") {
      if (loginStatus === 429) {
        return fakeResponse(
          429,
          { error: { code: "rate_limited", message: "请求过于频繁，请稍后再试" } },
          { "retry-after": "90" },
        );
      }
      if ((body as { password?: string }).password === "correct-horse-12") {
        return fakeResponse(200, { ok: true, mfaRequired: true, username: "jinzhongjia" });
      }
      return fakeResponse(401, {
        error: { code: "invalid_credentials", message: "用户名、密码或验证码错误" },
      });
    }
    if (url === "/panel/api/auth/mfa") {
      const b = body as { code?: string; recoveryCode?: string };
      if (b.code === "123456" || b.recoveryCode === "RECOVERY-CODE-1") {
        return fakeResponse(200, { ok: true, username: "jinzhongjia" });
      }
      return fakeResponse(401, {
        error: { code: "invalid_credentials", message: "用户名、密码或验证码错误" },
      });
    }
    return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LoginPage two-step flow", () => {
  it("switches the pre-login panel language in memory without a reload", () => {
    render(() => (
      <I18nProvider>
        <MemoryRouter history={makeHistory("/login")}>
          <Route path="/login" component={LoginPage} />
        </MemoryRouter>
      </I18nProvider>
    ));

    expect(screen.getByRole("heading", { name: /Sign in/ })).not.toBeNull();
    const select = document.getElementById("login-locale") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "zh-CN" } });

    expect(screen.getByRole("heading", { name: /登录/ })).not.toBeNull();
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByRole("button", { name: "继续" })).not.toBeNull();
  });

  it("password then TOTP (auto-submit at 6 digits) lands on the validated next path", async () => {
    const { calls } = standardFetch();
    renderLogin("/login?next=%2Fpanel%2Fdevices");

    fireEvent.input(inputById("login-password"), { target: { value: "correct-horse-12" } });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));

    await waitFor(() => {
      expect(inputById("login-totp-code")).not.toBeNull();
    });
    expect(inputById("login-totp-code").getAttribute("autocomplete")).toBe("one-time-code");
    expect(inputById("login-totp-code").getAttribute("inputmode")).toBe("numeric");

    fireEvent.input(inputById("login-totp-code"), { target: { value: "123456" } });

    await waitFor(() => {
      expect(screen.getByText("设备完成页")).not.toBeNull();
    });
    expect(calls.map((c) => c.url)).toEqual(["/panel/api/auth/login", "/panel/api/auth/mfa"]);
    expect(calls[1]!.body).toEqual({ code: "123456" });
  });

  it("supports the recovery-code path in the MFA step", async () => {
    standardFetch();
    renderLogin("/login");

    fireEvent.input(inputById("login-password"), { target: { value: "correct-horse-12" } });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() => expect(inputById("login-totp-code")).not.toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "使用恢复码代替验证码" }));
    fireEvent.input(inputById("login-recovery-code"), { target: { value: "RECOVERY-CODE-1" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并登录" }));

    await waitFor(() => {
      expect(screen.getByText("首页完成页")).not.toBeNull();
    });
  });

  it("shows the generic server error for a wrong password and stays put", async () => {
    standardFetch();
    renderLogin("/login");

    fireEvent.input(inputById("login-password"), { target: { value: "wrong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("用户名、密码或验证码错误");
    });
    expect(screen.queryByText("首页完成页")).toBeNull();
  });

  it("shows the 429 rate-limit message with the retry delay", async () => {
    standardFetch(429);
    renderLogin("/login");

    fireEvent.input(inputById("login-password"), { target: { value: "correct-horse-12" } });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("请求过于频繁");
      expect(alert.textContent).toContain("2分钟");
    });
  });
});
