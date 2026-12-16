import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import worker, { __resetWorkerRateLimitsForTests } from "./worker";

const stub = {
  fetch: async (): Promise<Response> => Response.json({ via: "do" }),
  ingest: async (): Promise<{ status: string }> => ({ status: "received" }),
  reconcile: async (): Promise<void> => undefined,
};

const env = {
  HUB: { getByName: () => stub },
  WEBHOOK_SECRET: "test-secret",
  PEPPER: "test-pepper",
  COMPLETION_SECRET: "test-completion-secret",
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
} as never;

const fetchWorker = worker.fetch as (request: Request, envArg: unknown) => Promise<Response>;

function request(path: string, ip: string, method = "GET"): Request {
  return new Request(`https://hub.test${path}`, {
    method,
    headers: { "cf-connecting-ip": ip },
  });
}

describe("worker /health (Fix 10)", () => {
  it("returns 200 with boolean secret flags when all required secrets are set", async () => {
    const response = await fetchWorker(request("/health", "192.0.2.9"), env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      secrets: {
        WEBHOOK_SECRET: true,
        PEPPER: true,
        COMPLETION_SECRET: true,
        GITHUB_APP_ID: true,
        GITHUB_APP_PRIVATE_KEY: true,
      },
    });
  });

  it("returns 503 with booleans only when a secret is missing (never values)", async () => {
    const partial = {
      HUB: { getByName: () => stub },
      WEBHOOK_SECRET: "test-secret",
      PEPPER: "",
    } as never;
    const response = await fetchWorker(request("/health", "192.0.2.9"), partial);
    expect(response.status).toBe(503);
    const payload = await response.json();
    expect(payload).toEqual({
      ok: false,
      secrets: {
        WEBHOOK_SECRET: true,
        PEPPER: false,
        COMPLETION_SECRET: false,
        GITHUB_APP_ID: false,
        GITHUB_APP_PRIVATE_KEY: false,
      },
    });
    expect(JSON.stringify(payload)).not.toContain("test-secret");
  });
});

describe("worker rate limiting (F11)", () => {
  beforeEach(() => {
    __resetWorkerRateLimitsForTests();
  });

  it("allows 10 enroll POSTs/min/IP and answers 429 with Retry-After after that", async () => {
    for (let i = 0; i < 10; i += 1) {
      const response = await fetchWorker(
        request("/api/daemons/enroll", "203.0.113.10", "POST"),
        env,
      );
      expect(response.status).toBe(200);
    }
    const limited = await fetchWorker(request("/api/daemons/enroll", "203.0.113.10", "POST"), env);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    await expect(limited.json()).resolves.toEqual({ error: "rate_limited" });

    // A different IP has its own window.
    const other = await fetchWorker(request("/api/daemons/enroll", "203.0.113.11", "POST"), env);
    expect(other.status).toBe(200);
  });

  it("allows 30 socket requests/min/IP and answers 429 after that", async () => {
    for (let i = 0; i < 30; i += 1) {
      const response = await fetchWorker(request("/api/daemons/socket", "198.51.100.7"), env);
      expect(response.status).toBe(200);
    }
    const limited = await fetchWorker(request("/api/daemons/socket", "198.51.100.7"), env);
    expect(limited.status).toBe(429);
  });

  it("rate-limits POST /api/v1/daemons/enrollment-tokens like enroll (Fix 1)", async () => {
    for (let i = 0; i < 10; i += 1) {
      const response = await fetchWorker(
        request("/api/v1/daemons/enrollment-tokens", "203.0.113.99", "POST"),
        env,
      );
      expect(response.status).toBe(200);
    }
    const limited = await fetchWorker(
      request("/api/v1/daemons/enrollment-tokens", "203.0.113.99", "POST"),
      env,
    );
    expect(limited.status).toBe(429);
  });

  it("forwards POST /webhooks/:endpointId untouched to the DO (auth boundary is in the DO)", async () => {
    let seen: Request | undefined;
    const capturing = {
      fetch: async (request: Request): Promise<Response> => {
        seen = request;
        return Response.json({ ok: true, status: "accepted" }, { status: 202 });
      },
    };
    const customEnv = {
      HUB: { getByName: () => capturing },
      WEBHOOK_SECRET: "test-secret",
      PEPPER: "test-pepper",
      COMPLETION_SECRET: "test-completion-secret",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
    } as never;
    const request = new Request("https://hub.test/webhooks/whk_abc123", {
      method: "POST",
      headers: { authorization: "Bearer frwh_test", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    const response = await fetchWorker(request, customEnv);
    expect(response.status).toBe(202);
    expect(seen).toBeDefined();
    expect(new URL(seen!.url).pathname).toBe("/webhooks/whk_abc123");
    expect(seen!.headers.get("authorization")).toBe("Bearer frwh_test");
  });

  it("forwards the github-credential routes to the DO untouched (issue #26)", async () => {
    const seen: Array<{ path: string; method: string; authorization: string | null }> = [];
    const capturing = {
      fetch: async (request: Request): Promise<Response> => {
        seen.push({
          path: new URL(request.url).pathname,
          method: request.method,
          authorization: request.headers.get("authorization"),
        });
        return new Response("username=x-access-token\npassword=tok\n", {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      },
    };
    const customEnv = {
      HUB: { getByName: () => capturing },
      WEBHOOK_SECRET: "test-secret",
      PEPPER: "test-pepper",
      COMPLETION_SECRET: "test-completion-secret",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
    } as never;
    for (const path of [
      "/agent-executions/exec-1/github-credential",
      "/agent-sessions/sess-1/github-credential",
    ]) {
      const response = await fetchWorker(
        new Request(`https://hub.test${path}`, {
          method: "POST",
          headers: { authorization: "Bearer capability-1" },
        }),
        customEnv,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await response.text();
    }
    expect(seen).toEqual([
      {
        path: "/agent-executions/exec-1/github-credential",
        method: "POST",
        authorization: "Bearer capability-1",
      },
      {
        path: "/agent-sessions/sess-1/github-credential",
        method: "POST",
        authorization: "Bearer capability-1",
      },
    ]);
  });

  it("does not rate-limit other paths", async () => {
    for (let i = 0; i < 15; i += 1) {
      const response = await fetchWorker(request("/health", "192.0.2.1"), env);
      expect(response.status).toBe(200);
    }
  });
});
