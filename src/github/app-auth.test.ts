import { beforeAll, describe, expect, it } from "vitest";
import { createAppJwt, GitHubApiError, InstallationTokens } from "./app-auth";
import type { FetchLike } from "./app-auth";
import { base64urlDecode, decryptToken } from "../security/crypto";
import { migrate } from "../db/schema";
import { nodeSql } from "../../test/sql-node";

const NOW = Date.parse("2026-07-28T00:00:00.000Z");

async function makeKeyPair(): Promise<{ pem: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let binary = "";
  for (let i = 0; i < der.length; i += 0x8000) {
    binary += String.fromCharCode(...der.subarray(i, i + 0x8000));
  }
  const b64 = btoa(binary);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return {
    pem: `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`,
    publicKey: pair.publicKey,
  };
}

let keyPair: { pem: string; publicKey: CryptoKey };
beforeAll(async () => {
  keyPair = await makeKeyPair();
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal | null;
}

function makeFakeFetch(
  handler: (request: RecordedRequest) => Response | Promise<Response>,
  recorded: RecordedRequest[],
): FetchLike {
  const fetchFn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const request: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: rawBody !== undefined ? (JSON.parse(rawBody) as unknown) : undefined,
      signal: init?.signal ?? null,
    };
    recorded.push(request);
    return handler(request);
  };
  return fetchFn as unknown as FetchLike;
}

function tokenResponse(token: string, nowMs: number): Response {
  return Response.json({
    token,
    expires_at: new Date(nowMs + 60 * 60 * 1000).toISOString(),
  });
}

describe("createAppJwt", () => {
  it("produces a verifiable RS256 JWT with upstream iat/exp/iss claims", async () => {
    const jwt = await createAppJwt("12345", keyPair.pem, NOW);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);

    const decode = (part: string): Record<string, unknown> =>
      JSON.parse(
        new TextDecoder().decode(base64urlDecode(part)),
      ) as Record<string, unknown>;

    expect(decode(parts[0] as string)).toEqual({ alg: "RS256", typ: "JWT" });
    const nowSeconds = Math.floor(NOW / 1000);
    expect(decode(parts[1] as string)).toEqual({
      iat: nowSeconds - 60,
      exp: nowSeconds + 600,
      iss: "12345",
    });

    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keyPair.publicKey,
      base64urlDecode(parts[2] as string) as BufferSource,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    expect(verified).toBe(true);
  });

  it("rejects PKCS#1 PEMs with conversion instructions", async () => {
    const pkcs1 =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfake\n-----END RSA PRIVATE KEY-----\n";
    await expect(createAppJwt("12345", pkcs1, NOW)).rejects.toThrow(
      /openssl pkcs8 -topk8 -nocrypt/,
    );
  });
});

describe("InstallationTokens", () => {
  it("caches tokens in memory and refreshes inside the 60s window", async () => {
    let nowMs = NOW;
    const recorded: RecordedRequest[] = [];
    let mintCount = 0;
    const fetchFn = makeFakeFetch((request) => {
      expect(new URL(request.url).pathname).toBe("/app/installations/142/access_tokens");
      mintCount += 1;
      return tokenResponse(`ghs_installation_${mintCount}`, nowMs);
    }, recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => nowMs,
    });

    const first = await tokens.get(142);
    const cached = await tokens.get(142);
    nowMs += 59 * 60 * 1000 + 1;
    const refreshed = await tokens.get(142);

    expect([first, cached, refreshed]).toEqual([
      "ghs_installation_1",
      "ghs_installation_1",
      "ghs_installation_2",
    ]);
    expect(mintCount).toBe(2);
    // Minting authenticates with an app JWT, not a plain token.
    const auth = recorded[0]?.headers.get("authorization") ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    expect(auth.slice("Bearer ".length).split(".")).toHaveLength(3);
  });

  it("persists an encrypted cache row that a fresh instance can reuse", async () => {
    const sql = nodeSql();
    migrate(sql);
    let nowMs = NOW;
    let mintCount = 0;
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(() => {
      mintCount += 1;
      return tokenResponse(`ghs_sql_${mintCount}`, nowMs);
    }, recorded);
    const options = {
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => nowMs,
      sql,
      pepper: "test-pepper",
    };

    const first = new InstallationTokens(options);
    await expect(first.get(7)).resolves.toBe("ghs_sql_1");

    const row = sql.one<{ token_ciphertext: string; expires_at: number }>(
      "SELECT token_ciphertext, expires_at FROM installation_token_cache WHERE installation_id = ?",
      7,
    );
    expect(row).toBeDefined();
    expect(row?.token_ciphertext).not.toContain("ghs_sql_1");
    expect(await decryptToken("test-pepper", row?.token_ciphertext ?? "")).toBe("ghs_sql_1");

    const second = new InstallationTokens(options);
    await expect(second.get(7)).resolves.toBe("ghs_sql_1");
    expect(mintCount).toBe(1);

    nowMs += 59 * 60 * 1000 + 1;
    await expect(second.get(7)).resolves.toBe("ghs_sql_2");
    expect(mintCount).toBe(2);
  });

  it("mintScoped strips owners from full repo names and sends permissions", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(() => tokenResponse("ghs_scoped", NOW), recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });

    const minted = await tokens.mintScoped(142, ["acme/app", "acme/docs"], {
      contents: "write",
      pull_requests: "write",
      issues: "read",
    });

    expect(minted.token).toBe("ghs_scoped");
    expect(minted.expiresAt).toBe(NOW + 60 * 60 * 1000);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.method).toBe("POST");
    expect(new URL(recorded[0]?.url ?? "").pathname).toBe(
      "/app/installations/142/access_tokens",
    );
    expect(recorded[0]?.body).toEqual({
      repositories: ["app", "docs"],
      permissions: { contents: "write", pull_requests: "write", issues: "read" },
    });
  });

  it("revoke uses DELETE /installation/token with the token itself as auth", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(() => new Response(null, { status: 204 }), recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });

    await tokens.revoke("ghs_to_revoke");

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.method).toBe("DELETE");
    expect(new URL(recorded[0]?.url ?? "").pathname).toBe("/installation/token");
    expect(recorded[0]?.headers.get("authorization")).toBe("Bearer ghs_to_revoke");
    expect(recorded[0]?.headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(recorded[0]?.headers.get("accept")).toBe("application/vnd.github+json");
    expect(recorded[0]?.headers.get("user-agent")).toBe("forge-relay");
  });

  it("every fetch carries a 10s AbortSignal timeout (F14)", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(() => tokenResponse("ghs_timeout", NOW), recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });
    await tokens.get(5);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("concurrent get() calls share one in-flight mint (F20 single-flight)", async () => {
    let mintCount = 0;
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(() => {
      mintCount += 1;
      const token = `ghs_flight_${mintCount}`;
      return new Promise<Response>((resolve) => {
        setTimeout(() => resolve(tokenResponse(token, NOW)), 25);
      });
    }, recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });

    const results = await Promise.all([tokens.get(99), tokens.get(99), tokens.get(99)]);
    expect(results).toEqual(["ghs_flight_1", "ghs_flight_1", "ghs_flight_1"]);
    expect(mintCount).toBe(1);

    // And the minted token is cached for later callers.
    await expect(tokens.get(99)).resolves.toBe("ghs_flight_1");
    expect(mintCount).toBe(1);
  });

  it("surfaces non-2xx mint failures as GitHubApiError", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(
      () => Response.json({ message: "boom from github" }, { status: 500 }),
      recorded,
    );
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });

    const failure = await tokens.get(1).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).status).toBe(500);
    expect((failure as GitHubApiError).message).toContain("boom from github");
  });

  it("attaches Retry-After metadata to a 429 rate-limit error", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(
      () =>
        Response.json(
          { message: "API rate limit exceeded" },
          { status: 429, headers: { "Retry-After": "37" } },
        ),
      recorded,
    );
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });

    const failure = await tokens.get(1).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect(failure).toMatchObject({
      status: 429,
      rateLimited: true,
      retryAfterMs: 37_000,
      retryAfterAt: NOW + 37_000,
    });
  });

  it("interprets Retry-After from the injected response-time clock, not the request start time", async () => {
    let nowMs = NOW;
    const recorded: RecordedRequest[] = [];
    const fetchFn = makeFakeFetch(() => {
      nowMs += 5_000; // network/response latency
      return Response.json(
        { message: "API rate limit exceeded" },
        { status: 429, headers: { "Retry-After": "10" } },
      );
    }, recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => nowMs,
    });

    const failure = await tokens.get(1).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      rateLimited: true,
      retryAfterMs: 10_000,
      retryAfterAt: NOW + 15_000,
    });
  });

  it("treats GitHub 403 rate-limit responses as retryable metadata, unlike ordinary forbidden errors", async () => {
    const recorded: RecordedRequest[] = [];
    const resetAt = NOW + 120_000;
    const fetchFn = makeFakeFetch((request) => {
      if (new URL(request.url).pathname.endsWith("/142/access_tokens")) {
        return Response.json(
          { message: "You have exceeded a secondary rate limit" },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.floor(resetAt / 1000)),
            },
          },
        );
      }
      return Response.json({ message: "Forbidden" }, { status: 403 });
    }, recorded);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });

    const limited = await tokens.get(142).then(
      () => null,
      (error: unknown) => error,
    );
    expect(limited).toBeInstanceOf(GitHubApiError);
    expect(limited).toMatchObject({
      status: 403,
      rateLimited: true,
      retryAfterMs: 120_000,
      retryAfterAt: resetAt,
      rateLimitResetAt: resetAt,
    });

    const forbidden = await tokens.get(143).then(
      () => null,
      (error: unknown) => error,
    );
    expect(forbidden).toBeInstanceOf(GitHubApiError);
    expect(forbidden).toMatchObject({ status: 403, rateLimited: false });
    expect((forbidden as GitHubApiError).retryAfterAt).toBeUndefined();
  });
});
