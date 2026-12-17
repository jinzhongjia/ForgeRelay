import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, setUnauthorizedHandler } from "./client";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  } as unknown as Response;
}

afterEach(() => {
  setUnauthorizedHandler(null);
  vi.restoreAllMocks();
});

describe("api client mutations", () => {
  it("sends JSON + x-forge-csrf on POST with same-origin credentials", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fakeResponse(200, {
        key: "k",
        expiresAt: 1,
        command: "paseo hub connect --api-key k",
      });
    }) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    const created = await client.createPairingKey({ execute: true });
    expect(created.key).toBe("k");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/panel/api/devices/pairing-keys");
    const init = calls[0]!.init;
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    const headers = init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-forge-csrf"]).toBe("1");
    expect(JSON.parse(String(init.body))).toEqual({ execute: true });
  });

  it("stopRun posts to /runs/:id/stop with JSON + CSRF", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fakeResponse(200, { ok: true, runId: "run/1" });
    }) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    await expect(client.stopRun("run/1")).resolves.toEqual({ ok: true, runId: "run/1" });
    expect(calls[0]!.url).toBe("/panel/api/runs/run%2F1/stop");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
    expect((calls[0]!.init.headers as Record<string, string>)["x-forge-csrf"]).toBe("1");
  });

  it("GET sends no CSRF header and no body", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fakeResponse(200, { username: "jinzhongjia", setupRequired: false });
    }) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    await client.me();
    const init = calls[0]!.init;
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    const headers = (init.headers ?? {}) as Record<string, string>;
    expect(headers["x-forge-csrf"]).toBeUndefined();
    expect(calls[0]!.url).toBe("/panel/api/me");
  });

  it("authMe returns the 401 body without invoking the unauthorized handler", async () => {
    const onUnauthorized = vi.fn();
    const fetchFn = (async () =>
      fakeResponse(401, { username: null, setupRequired: true })) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized });

    const result = await client.authMe();
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ username: null, setupRequired: true });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("surfaces credential 401s with the server message and no navigation", async () => {
    const onUnauthorized = vi.fn();
    const fetchFn = (async () =>
      fakeResponse(401, {
        error: { code: "invalid_credentials", message: "用户名、密码或验证码错误" },
      })) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized });

    await expect(
      client.login({ username: "jinzhongjia", password: "wrong" }),
    ).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "invalid_credentials",
      message: "用户名、密码或验证码错误",
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("carries Retry-After on 429 responses", async () => {
    const fetchFn = (async () =>
      ({
        status: 429,
        ok: false,
        headers: { get: (name: string) => (name === "retry-after" ? "42" : null) },
        text: async () =>
          JSON.stringify({
            error: { code: "rate_limited", message: "请求过于频繁，请稍后再试" },
          }),
      }) as unknown as Response) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    await expect(client.mfa({ code: "123456" })).rejects.toMatchObject({
      name: "ApiError",
      status: 429,
      code: "rate_limited",
      retryAfterSeconds: 42,
    });
  });

  it("surfaces the server error envelope as a typed ApiError", async () => {
    const fetchFn = (async () =>
      fakeResponse(400, {
        error: {
          code: "validation_failed",
          message: "slug must be lowercase",
          details: { issues: [{ path: ["slug"], message: "bad slug" }] },
        },
      })) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    await expect(client.renameDevice("d1", "Bad_Slug")).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "validation_failed",
      message: "slug must be lowercase",
    });
  });
});

describe("api client 401 handling", () => {
  it("calls the unauthorized handler and throws ApiError on 401", async () => {
    const fetchFn = (async () =>
      fakeResponse(401, {
        error: { code: "unauthorized", message: "authentication required" },
      })) as typeof fetch;
    const onUnauthorized = vi.fn();
    const client = createApiClient({ fetchFn, onUnauthorized });

    await expect(client.devices()).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "unauthorized",
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("invokes the registered unauthorized handler (auth gate) instead of reloading", async () => {
    const fetchFn = (async () =>
      fakeResponse(401, {
        error: { code: "unauthorized", message: "authentication required" },
      })) as typeof fetch;
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    const client = createApiClient({ fetchFn });

    await expect(client.devices()).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps a 401 invalid_totp on the page (credential failure, not session expiry)", async () => {
    const fetchFn = (async () =>
      fakeResponse(401, {
        error: { code: "invalid_totp", message: "动态验证码错误" },
      })) as typeof fetch;
    const onUnauthorized = vi.fn();
    const client = createApiClient({ fetchFn, onUnauthorized });

    await expect(client.approveDevice("BCDF-GHJK", "000000")).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "invalid_totp",
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("without a registered handler, navigates to /panel/login preserving the path", async () => {
    const fetchFn = (async () =>
      fakeResponse(401, {
        error: { code: "unauthorized", message: "authentication required" },
      })) as typeof fetch;
    const originalLocation = window.location;
    const location = {
      pathname: "/panel/devices",
      search: "?pair=1",
      href: "http://localhost/panel/devices?pair=1",
    };
    Object.defineProperty(window, "location", { value: location, configurable: true });
    try {
      const client = createApiClient({ fetchFn });
      await expect(client.devices()).rejects.toBeInstanceOf(ApiError);
      expect(location.href).toBe("/panel/login?next=%2Fpanel%2Fdevices%3Fpair%3D1");
    } finally {
      Object.defineProperty(window, "location", {
        value: originalLocation,
        configurable: true,
      });
    }
  });
});

describe("api client device approval", () => {
  it("posts lookup/approve/deny to the panel device endpoints with CSRF and JSON bodies", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (String(input).endsWith("/device/lookup")) {
        return fakeResponse(200, {
          clientName: "Claude Code",
          scopes: ["config:read", "config:write"],
          clientIp: "203.0.113.7",
          createdAt: 1000,
          expiresAt: 601000,
        });
      }
      return fakeResponse(200, { ok: true });
    }) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    const looked = await client.lookupDevice("BCDF-GHJK");
    expect(looked).toEqual({
      clientName: "Claude Code",
      scopes: ["config:read", "config:write"],
      clientIp: "203.0.113.7",
      createdAt: 1000,
      expiresAt: 601000,
    });
    await expect(client.approveDevice("BCDF-GHJK", "123456")).resolves.toEqual({ ok: true });
    await expect(client.denyDevice("BCDF-GHJK")).resolves.toEqual({ ok: true });

    expect(calls.map((c) => c.url)).toEqual([
      "/panel/api/device/lookup",
      "/panel/api/device/approve",
      "/panel/api/device/deny",
    ]);
    for (const call of calls) {
      expect(call.init.method).toBe("POST");
      expect(call.init.credentials).toBe("same-origin");
      const headers = call.init.headers as Record<string, string>;
      expect(headers["content-type"]).toBe("application/json");
      expect(headers["x-forge-csrf"]).toBe("1");
    }
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ userCode: "BCDF-GHJK" });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      userCode: "BCDF-GHJK",
      totpCode: "123456",
    });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ userCode: "BCDF-GHJK" });
  });

  it('surfaces a plain-string error code ({error: "not_found"}) as the ApiError code', async () => {
    const fetchFn = (async () => fakeResponse(404, { error: "not_found" })) as typeof fetch;
    const client = createApiClient({ fetchFn, onUnauthorized: () => undefined });

    await expect(client.lookupDevice("BCDF-GHJK")).rejects.toMatchObject({
      name: "ApiError",
      status: 404,
      code: "not_found",
    });
  });
});
