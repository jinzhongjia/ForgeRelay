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
} as never;

const fetchWorker = worker.fetch as (request: Request, envArg: unknown) => Promise<Response>;

function request(path: string, ip: string, method = "GET"): Request {
  return new Request(`https://hub.test${path}`, {
    method,
    headers: { "cf-connecting-ip": ip },
  });
}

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
    const limited = await fetchWorker(
      request("/api/daemons/enroll", "203.0.113.10", "POST"),
      env,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    await expect(limited.json()).resolves.toEqual({ error: "rate_limited" });

    // A different IP has its own window.
    const other = await fetchWorker(
      request("/api/daemons/enroll", "203.0.113.11", "POST"),
      env,
    );
    expect(other.status).toBe(200);
  });

  it("allows 30 socket requests/min/IP and answers 429 after that", async () => {
    for (let i = 0; i < 30; i += 1) {
      const response = await fetchWorker(
        request("/api/daemons/socket", "198.51.100.7"),
        env,
      );
      expect(response.status).toBe(200);
    }
    const limited = await fetchWorker(
      request("/api/daemons/socket", "198.51.100.7"),
      env,
    );
    expect(limited.status).toBe(429);
  });

  it("does not rate-limit other paths", async () => {
    for (let i = 0; i < 15; i += 1) {
      const response = await fetchWorker(request("/health", "192.0.2.1"), env);
      expect(response.status).toBe(200);
    }
  });
});
