import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceApprovePage, normalizeUserCode } from "./DeviceApprove";

const now = Date.now();
const CREATED_AT = now - 60_000;
const EXPIRES_AT = now + 540_000;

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

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
  csrf: string | undefined;
}

function stubDeviceApi(overrides: {
  scopes?: string[];
  lookupStatus?: number;
  lookupBody?: unknown;
  approveStatus?: number;
  approveBody?: unknown;
  denyStatus?: number;
  denyBody?: unknown;
}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body !== undefined ? JSON.parse(String(init.body)) : null,
        csrf: headers["x-forge-csrf"],
      });
      if (url === "/panel/api/device/lookup") {
        if (overrides.lookupStatus !== undefined && overrides.lookupStatus !== 200) {
          return fakeResponse(
            overrides.lookupStatus,
            overrides.lookupBody ?? { error: { code: "not_found", message: "not found" } },
          );
        }
        return fakeResponse(200, {
          clientName: "Claude Code",
          scopes: overrides.scopes ?? ["config:read", "config:write"],
          clientIp: "203.0.113.7",
          createdAt: CREATED_AT,
          expiresAt: EXPIRES_AT,
        });
      }
      if (url === "/panel/api/device/approve") {
        return fakeResponse(overrides.approveStatus ?? 200, overrides.approveBody ?? { ok: true });
      }
      if (url === "/panel/api/device/deny") {
        return fakeResponse(overrides.denyStatus ?? 200, overrides.denyBody ?? { ok: true });
      }
      return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
    }),
  );
  return calls;
}

async function lookupCode(code = "bcdfghjk") {
  fireEvent.input(inputById("device-user-code"), { target: { value: code } });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => {
    expect(screen.getByText("Claude Code")).not.toBeNull();
  });
}

afterEach(() => {
  cleanup();
  window.history.pushState({}, "", "/panel/device");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("normalizeUserCode", () => {
  it("uppercases and formats pasted codes with or without the dash", () => {
    expect(normalizeUserCode("bcdfghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF-GHJK")).toBe("BCDF-GHJK");
    expect(normalizeUserCode(" bcdf ghjk ")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("bcd")).toBe("BCD");
  });
});

describe("DeviceApprovePage", () => {
  it("never reads the user code from URL query params (anti-phishing)", async () => {
    const calls = stubDeviceApi({});
    window.history.pushState({}, "", "/panel/device?code=BCDF-GHJK&userCode=BCDF-GHJK");

    render(() => <DeviceApprovePage />);

    expect(inputById("device-user-code").value).toBe("");
    // No lookup is fired on mount either: the user must type the code.
    await waitFor(() => {
      expect(screen.getByText("授权设备 / AI 客户端")).not.toBeNull();
    });
    expect(calls).toHaveLength(0);
  });

  it("formats the pasted code, shows lookup details and the config:write warning, then approves", async () => {
    const calls = stubDeviceApi({ scopes: ["config:read", "config:write"] });
    render(() => <DeviceApprovePage />);

    fireEvent.input(inputById("device-user-code"), { target: { value: " bcdf-ghjk " } });
    expect(inputById("device-user-code").value).toBe("BCDF-GHJK");

    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(screen.getByText("Claude Code")).not.toBeNull();
    });

    const lookupCall = calls.find((c) => c.url === "/panel/api/device/lookup");
    expect(lookupCall?.method).toBe("POST");
    expect(lookupCall?.csrf).toBe("1");
    expect(lookupCall?.body).toEqual({ userCode: "BCDF-GHJK" });

    // Details: client name, scopes, IP, created/expiry times.
    expect(screen.getByText("config:read")).not.toBeNull();
    const writePill = screen.getByText("config:write");
    expect(writePill.className).toContain("pill-danger");
    expect(document.body.textContent).toContain("203.0.113.7");
    expect(document.body.textContent).toContain("申请权限");
    expect(document.body.textContent).toContain("创建时间");
    expect(document.body.textContent).toContain("过期时间");

    // Prominent red warning for config:write requests.
    const warning = document.body.textContent ?? "";
    expect(warning).toContain("AI 可以读取并修改所有项目配置，保存后立即生效");
    expect(warning).toContain("等同于在你的设备上执行代码的权限");
    expect(warning).toContain("只批准你自己刚刚发起的请求");

    fireEvent.input(inputById("device-totp-code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "批准" }));

    await waitFor(() => {
      expect(screen.getByText("已授权，可以回到 AI 客户端")).not.toBeNull();
    });
    const approveCall = calls.find((c) => c.url === "/panel/api/device/approve");
    expect(approveCall?.body).toEqual({
      userCode: "BCDF-GHJK",
      totpCode: "123456",
      expiresInSeconds: 604800,
    });
    expect(approveCall?.csrf).toBe("1");
  });

  it("shows 令牌有效期 above TOTP, sends the chosen lifetime, and resets to 7 天 for every new lookup and restart", async () => {
    const calls = stubDeviceApi({ scopes: ["config:read"] });
    render(() => <DeviceApprovePage />);

    await lookupCode("BCDFGHJK");
    const select = document.getElementById("device-token-lifetime") as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.value).toBe("604800");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      "1 小时",
      "8 小时",
      "1 天",
      "7 天",
      "30 天",
    ]);
    expect(document.body.textContent).toContain("到期后自动失效，需要重新授权");
    const totp = document.getElementById("device-totp-code")!;
    expect(select.compareDocumentPosition(totp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.change(select, { target: { value: "3600" } });
    expect(select.value).toBe("3600");
    // Editing the code clears the lookup and resets the lifetime to 7 天.
    fireEvent.input(inputById("device-user-code"), { target: { value: "BCDFGHJM" } });
    await lookupCode("BCDFGHJK");
    const selectAfterRelookup = document.getElementById(
      "device-token-lifetime",
    ) as HTMLSelectElement;
    expect(selectAfterRelookup.value).toBe("604800");

    fireEvent.change(selectAfterRelookup, { target: { value: "28800" } });
    fireEvent.input(inputById("device-totp-code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    await waitFor(() => {
      expect(screen.getByText("已授权，可以回到 AI 客户端")).not.toBeNull();
    });
    const approveCall = calls.find((c) => c.url === "/panel/api/device/approve");
    expect(approveCall?.body).toEqual({
      userCode: "BCDF-GHJK",
      totpCode: "123456",
      expiresInSeconds: 28800,
    });

    // Restart resets the lifetime for the next lookup too.
    fireEvent.click(screen.getByRole("button", { name: "重新开始" }));
    await lookupCode("BCDFGHJK");
    expect((document.getElementById("device-token-lifetime") as HTMLSelectElement).value).toBe(
      "604800",
    );
  });

  it("denies a read-only request without the config:write warning", async () => {
    const calls = stubDeviceApi({ scopes: ["config:read"] });
    render(() => <DeviceApprovePage />);

    await lookupCode("BCDFGHJK");
    expect(document.body.textContent).not.toContain("等同于在你的设备上执行代码的权限");

    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await waitFor(() => {
      expect(screen.getByText("已拒绝该授权请求，可以回到 AI 客户端")).not.toBeNull();
    });
    const denyCall = calls.find((c) => c.url === "/panel/api/device/deny");
    expect(denyCall?.body).toEqual({ userCode: "BCDF-GHJK" });
  });

  it("maps a lookup 404 not_found to 验证码无效或已过期", async () => {
    stubDeviceApi({
      lookupStatus: 404,
      lookupBody: { error: { code: "not_found", message: "not found" } },
    });
    render(() => <DeviceApprovePage />);

    fireEvent.input(inputById("device-user-code"), { target: { value: "BCDF-GHJK" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));

    await waitFor(() => {
      expect(screen.getByText("验证码无效或已过期")).not.toBeNull();
    });
    expect(document.getElementById("device-totp-code")).toBeNull();
  });

  it("maps invalid_totp to 动态验证码错误, keeps the lookup, and allows a retry to succeed", async () => {
    let approveAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/panel/api/device/lookup") {
          return fakeResponse(200, {
            clientName: "Claude Code",
            scopes: ["config:read"],
            clientIp: "203.0.113.7",
            createdAt: CREATED_AT,
            expiresAt: EXPIRES_AT,
          });
        }
        if (url === "/panel/api/device/approve") {
          approveAttempts += 1;
          if (approveAttempts === 1) {
            return fakeResponse(401, {
              error: { code: "invalid_totp", message: "invalid totp" },
            });
          }
          return fakeResponse(200, { ok: true });
        }
        return fakeResponse(404, { error: { code: "not_found", message: "not found" } });
      }),
    );
    render(() => <DeviceApprovePage />);

    await lookupCode();
    fireEvent.input(inputById("device-totp-code"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "批准" }));

    await waitFor(() => {
      expect(screen.getByText("动态验证码错误")).not.toBeNull();
    });
    // Lookup details stay so the user can retry with a fresh code.
    expect(screen.getByText("Claude Code")).not.toBeNull();

    fireEvent.input(inputById("device-totp-code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    await waitFor(() => {
      expect(screen.getByText("已授权，可以回到 AI 客户端")).not.toBeNull();
    });
    expect(approveAttempts).toBe(2);
  });

  it("maps 429 to 请求过于频繁", async () => {
    stubDeviceApi({
      lookupStatus: 429,
      lookupBody: { error: { code: "rate_limited", message: "请求过于频繁，请稍后再试" } },
    });
    render(() => <DeviceApprovePage />);

    fireEvent.input(inputById("device-user-code"), { target: { value: "BCDF-GHJK" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));

    await waitFor(() => {
      expect(screen.getByText(/请求过于频繁/)).not.toBeNull();
    });
  });

  it("rejects a short code locally without calling the API", async () => {
    const calls = stubDeviceApi({});
    render(() => <DeviceApprovePage />);

    fireEvent.input(inputById("device-user-code"), { target: { value: "BCD" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));

    await waitFor(() => {
      expect(screen.getByText("请输入 8 位用户验证码（XXXX-XXXX）")).not.toBeNull();
    });
    expect(calls).toHaveLength(0);
  });
});
