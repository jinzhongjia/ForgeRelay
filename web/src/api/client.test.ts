import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient } from "./client";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("api client mutations", () => {
  it("sends JSON + x-forge-csrf on POST with same-origin credentials", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fakeResponse(200, { key: "k", expiresAt: 1, command: "paseo hub connect --api-key k" });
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

  it("GET sends no CSRF header and no body", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return fakeResponse(200, { email: "a@example.com", publicUrl: "https://hub.example.com" });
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
      fakeResponse(401, { error: { code: "unauthorized", message: "authentication required" } })) as typeof fetch;
    const onUnauthorized = vi.fn();
    const client = createApiClient({ fetchFn, onUnauthorized });

    await expect(client.devices()).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "unauthorized",
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("reloads the page by default on 401 so Access can re-authenticate", async () => {
    const fetchFn = (async () =>
      fakeResponse(401, { error: { code: "unauthorized", message: "authentication required" } })) as typeof fetch;
    const reload = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      value: { href: originalLocation.href, reload },
      configurable: true,
    });
    try {
      const client = createApiClient({ fetchFn });
      await expect(client.me()).rejects.toBeInstanceOf(ApiError);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", {
        value: originalLocation,
        configurable: true,
      });
    }
  });
});
