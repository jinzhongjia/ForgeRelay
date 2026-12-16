import { beforeAll, describe, expect, it } from "vitest";
import {
  createAppJwt,
  fetchAppBotIdentity,
  GitHubApiError,
  InstallationTokens,
  githubFetchJson,
} from "./app-auth";
import { UpstreamFailure, retryAdvice } from "../failures";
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
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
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
      JSON.parse(new TextDecoder().decode(base64urlDecode(part))) as Record<string, unknown>;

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

describe("fetchAppBotIdentity (issue #26)", () => {
  /** A JWT is three base64url parts separated by dots (App JWT shape). */
  function looksLikeJwt(authorization: string | null | undefined): boolean {
    if (
      authorization === null ||
      authorization === undefined ||
      !authorization.startsWith("Bearer ")
    ) {
      return false;
    }
    return authorization.slice("Bearer ".length).split(".").length === 3;
  }

  function botGithubFetch(
    handler: (request: RecordedRequest) => Response | undefined,
    recorded: RecordedRequest[],
  ): FetchLike {
    return makeFakeFetch((request) => {
      const path = new URL(request.url).pathname;
      const auth = request.headers.get("authorization");
      if (path === "/users/forge-relay%5Bbot%5D" && looksLikeJwt(auth)) {
        // Real GitHub: an App JWT is accepted only on App endpoints.
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      return handler(request) ?? Response.json({ message: "not found" }, { status: 404 });
    }, recorded);
  }

  it("uses the App JWT only on GET /app and an installation token for GET /users/<slug>[bot]", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = botGithubFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/app") {
        return Response.json({ id: 1, slug: "forge-relay" });
      }
      if (path === "/users/forge-relay%5Bbot%5D") {
        return Response.json({ id: 4815162342, login: "forge-relay[bot]" });
      }
      return undefined;
    }, recorded);

    const identity = await fetchAppBotIdentity({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
      installationToken: "ghs_installation_token_1",
    });
    expect(identity).toEqual({ slug: "forge-relay", userId: 4815162342 });
    expect(recorded).toHaveLength(2);
    expect(new URL(recorded[0]?.url ?? "").pathname).toBe("/app");
    expect(new URL(recorded[1]?.url ?? "").pathname).toBe("/users/forge-relay%5Bbot%5D");
    for (const request of recorded) {
      expect(request.method).toBe("GET");
    }
    const appAuth = recorded[0]?.headers.get("authorization") ?? "";
    expect(looksLikeJwt(appAuth)).toBe(true);
    const userAuth = recorded[1]?.headers.get("authorization");
    expect(userAuth).toBe("Bearer ghs_installation_token_1");
    expect(looksLikeJwt(userAuth ?? undefined)).toBe(false);
  });

  it("fails when the user lookup is attempted with an App JWT (fake GitHub answers 401)", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchFn = botGithubFetch((request) => {
      if (new URL(request.url).pathname === "/app") {
        return Response.json({ slug: "forge-relay" });
      }
      return Response.json({ id: 1 });
    }, recorded);
    await expect(
      fetchAppBotIdentity({
        appId: "12345",
        privateKeyPem: keyPair.pem,
        fetch: fetchFn,
        now: () => NOW,
        installationToken: "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjM0NSJ9.c2ln",
      }),
    ).rejects.toMatchObject({ name: "GitHubApiError", status: 401 });
  });

  it("throws like a failed mint when /app has no slug or the bot user has no id", async () => {
    const recorded: RecordedRequest[] = [];
    const noSlug = makeFakeFetch(() => Response.json({ id: 1 }), recorded);
    await expect(
      fetchAppBotIdentity({
        appId: "12345",
        privateKeyPem: keyPair.pem,
        fetch: noSlug,
        installationToken: "ghs_installation_token_1",
      }),
    ).rejects.toMatchObject({ name: "GitHubApiError", status: 200, kind: "upstreamUnavailable" });

    const noId = botGithubFetch((request) => {
      if (new URL(request.url).pathname === "/app") {
        return Response.json({ slug: "forge-relay" });
      }
      return Response.json({ login: "forge-relay[bot]" });
    }, []);
    await expect(
      fetchAppBotIdentity({
        appId: "12345",
        privateKeyPem: keyPair.pem,
        fetch: noId,
        installationToken: "ghs_installation_token_1",
      }),
    ).rejects.toBeInstanceOf(GitHubApiError);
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
    expect(new URL(recorded[0]?.url ?? "").pathname).toBe("/app/installations/142/access_tokens");
    expect(recorded[0]?.body).toEqual({
      repositories: ["app", "docs"],
      permissions: { contents: "write", pull_requests: "write", issues: "read" },
    });
  });

  it("mintScoped fails closed when repositories or permissions are empty (no fetch)", async () => {
    let fetchCalls = 0;
    const fetchFn = makeFakeFetch(() => {
      fetchCalls += 1;
      return tokenResponse("ghs_should_not_mint", NOW);
    }, []);
    const tokens = new InstallationTokens({
      appId: "12345",
      privateKeyPem: keyPair.pem,
      fetch: fetchFn,
      now: () => NOW,
    });
    await expect(tokens.mintScoped(142, [], { contents: "read" })).rejects.toThrow(
      /at least one repository/,
    );
    await expect(tokens.mintScoped(142, ["acme/app"], {})).rejects.toThrow(
      /at least one permission/,
    );
    expect(fetchCalls).toBe(0);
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
      retryAtMs: resetAt,
      retryAfterAt: resetAt,
      rateLimitResetAt: resetAt,
    });
    expect((limited as GitHubApiError).retryAfterMs).toBeUndefined();

    const forbidden = await tokens.get(143).then(
      () => null,
      (error: unknown) => error,
    );
    expect(forbidden).toBeInstanceOf(GitHubApiError);
    expect(forbidden).toMatchObject({ status: 403, rateLimited: false });
    expect((forbidden as GitHubApiError).retryAfterAt).toBeUndefined();
  });
});

async function githubFetchFailure(response: Response): Promise<unknown> {
  const recorded: RecordedRequest[] = [];
  const fetchFn = makeFakeFetch(() => response, recorded);
  return githubFetchJson({
    fetchFn,
    url: "https://api.github.test/example",
    token: "test-token-never-logged",
  }).then(
    () => null,
    (error: unknown) => error,
  );
}

async function githubThrowFailure(thrown: unknown): Promise<unknown> {
  const recorded: RecordedRequest[] = [];
  const fetchFn = makeFakeFetch(() => {
    throw thrown;
  }, recorded);
  return githubFetchJson({
    fetchFn,
    url: "https://api.github.test/example",
    token: "test-token-never-logged",
  }).then(
    () => null,
    (error: unknown) => error,
  );
}

describe("githubFetchJson failure classification", () => {
  it.each([
    [401, "authentication"],
    [404, "notFound"],
    [410, "notFound"],
    [409, "conflict"],
    [422, "validation"],
    [500, "upstreamUnavailable"],
    [503, "upstreamUnavailable"],
  ] as const)("GitHub status %i becomes kind %s", async (status, kind) => {
    const failure = await githubFetchFailure(
      Response.json({ message: "github failure" }, { status }),
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).kind).toBe(kind);
    expect((failure as GitHubApiError).status).toBe(status);
    expect((failure as GitHubApiError).statusCode).toBe(status);
  });

  it("classifies a rate-limit-shaped 403 as rateLimited and converts x-ratelimit-reset", async () => {
    const resetSeconds = Math.floor((NOW + 90_000) / 1000);
    const failure = await githubFetchFailure(
      Response.json(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetSeconds),
          },
        },
      ),
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    const apiError = failure as GitHubApiError;
    expect(apiError.kind).toBe("rateLimited");
    expect(apiError.retryAtMs).toBe(resetSeconds * 1000);
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 90_000 });
  });

  it("classifies a plain 403 as forbidden even when ordinary rate-limit headers exist", async () => {
    const resetSeconds = Math.floor((NOW + 90_000) / 1000);
    const failure = await githubFetchFailure(
      Response.json(
        { message: "Resource not accessible by integration" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "4999",
            "x-ratelimit-reset": String(resetSeconds),
          },
        },
      ),
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    const apiError = failure as GitHubApiError;
    expect(apiError.kind).toBe("forbidden");
    expect(apiError.retryAtMs).toBeUndefined();
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: false });
  });

  it("parses Retry-After delta seconds on a secondary-rate-limit 403", async () => {
    const failure = await githubFetchFailure(
      Response.json(
        { message: "You have exceeded a secondary rate limit" },
        { status: 403, headers: { "retry-after": "60" } },
      ),
    );
    const apiError = failure as GitHubApiError;
    expect(apiError.kind).toBe("rateLimited");
    expect(apiError.retryAfterMs).toBe(60_000);
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 60_000 });
    const wrapped = new Error("outer wrapper", { cause: apiError });
    expect(retryAdvice(wrapped, NOW)).toEqual({ retryable: true, retryAfterMs: 60_000 });
  });

  it("does not use the primary reset window as a secondary-rate-limit retry bound", async () => {
    const resetSeconds = Math.floor((NOW + 3_600_000) / 1000);
    const failure = await githubFetchFailure(
      Response.json(
        { message: "You have exceeded a secondary rate limit" },
        {
          status: 403,
          headers: {
            "retry-after": "60",
            "x-ratelimit-remaining": "4999",
            "x-ratelimit-reset": String(resetSeconds),
          },
        },
      ),
    );
    const apiError = failure as GitHubApiError;
    expect(apiError.kind).toBe("rateLimited");
    expect(apiError.retryAfterMs).toBe(60_000);
    expect(apiError.retryAtMs).toBeUndefined();
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 60_000 });
  });

  it("parses Retry-After HTTP dates on a secondary-rate-limit 403", async () => {
    const retryAt = NOW + 120_000;
    const failure = await githubFetchFailure(
      Response.json(
        { message: "You have exceeded a secondary rate limit" },
        { status: 403, headers: { "retry-after": new Date(retryAt).toUTCString() } },
      ),
    );
    const apiError = failure as GitHubApiError;
    expect(apiError.kind).toBe("rateLimited");
    expect(apiError.retryAtMs).toBe(retryAt);
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 120_000 });
  });

  it("classifies 429 as rateLimited without requiring proof headers", async () => {
    const failure = await githubFetchFailure(
      Response.json({ message: "too many requests" }, { status: 429 }),
    );
    expect((failure as GitHubApiError).kind).toBe("rateLimited");
  });

  it("keeps Retry-After timing on retryable upstream 5xx failures", async () => {
    const failure = await githubFetchFailure(
      Response.json(
        { message: "service unavailable" },
        { status: 503, headers: { "retry-after": "30" } },
      ),
    );
    const apiError = failure as GitHubApiError;
    expect(apiError.kind).toBe("upstreamUnavailable");
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 30_000 });
  });

  it("uses the later of Retry-After and x-ratelimit-reset", async () => {
    const resetSeconds = Math.floor((NOW + 90_000) / 1000);
    const failure = await githubFetchFailure(
      Response.json(
        { message: "too many requests" },
        {
          status: 429,
          headers: {
            "retry-after": "60",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetSeconds),
          },
        },
      ),
    );
    const apiError = failure as GitHubApiError;
    expect(apiError.retryAfterMs).toBe(60_000);
    expect(apiError.retryAtMs).toBe(resetSeconds * 1000);
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 90_000 });
  });

  it("invalid and expired retry metadata never yields negative or NaN advice", async () => {
    const failure = await githubFetchFailure(
      Response.json(
        { message: "too many requests" },
        {
          status: 429,
          headers: {
            "retry-after": "not-a-timeout",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "invalid",
          },
        },
      ),
    );
    const apiError = failure as GitHubApiError;
    expect(apiError.retryAfterMs).toBeUndefined();
    expect(apiError.retryAtMs).toBeUndefined();
    expect(retryAdvice(apiError, NOW)).toEqual({ retryable: true, retryAfterMs: 0 });

    const expired = await githubFetchFailure(
      Response.json(
        { message: "too many requests" },
        {
          status: 429,
          headers: {
            "retry-after": new Date(NOW - 1_000).toUTCString(),
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor((NOW - 1_000) / 1000)),
          },
        },
      ),
    );
    const advice = retryAdvice(expired as GitHubApiError, NOW);
    expect(advice).toEqual({ retryable: true, retryAfterMs: 0 });
    if (advice.retryable) {
      expect(Number.isNaN(advice.retryAfterMs)).toBe(false);
      expect(advice.retryAfterMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("converts connection failure to network and preserves the original cause", async () => {
    const cause = Object.assign(new TypeError("connect failed"), { code: "ECONNRESET" });
    const failure = await githubThrowFailure(cause);
    expect(failure).toBeInstanceOf(UpstreamFailure);
    const upstream = failure as UpstreamFailure;
    expect(upstream.kind).toBe("network");
    expect(upstream.cause).toBe(cause);
    expect(retryAdvice(upstream, NOW)).toEqual({ retryable: true, retryAfterMs: 0 });
  });

  it("converts fetch timeout errors to timeout and preserves the original cause", async () => {
    const cause = new DOMException("The operation timed out", "TimeoutError");
    const failure = await githubThrowFailure(cause);
    expect(failure).toBeInstanceOf(UpstreamFailure);
    const upstream = failure as UpstreamFailure;
    expect(upstream.kind).toBe("timeout");
    expect(upstream.cause).toBe(cause);
    expect(retryAdvice(upstream, NOW)).toEqual({ retryable: true, retryAfterMs: 0 });
  });

  it("converts response body read failures to network failures with a cause", async () => {
    const cause = Object.assign(new TypeError("stream reset"), { code: "ECONNRESET" });
    const response = {
      status: 200,
      ok: true,
      headers: new Headers(),
      text: async () => {
        throw cause;
      },
    } as unknown as Response;
    const failure = await githubFetchFailure(response);
    expect(failure).toBeInstanceOf(UpstreamFailure);
    const upstream = failure as UpstreamFailure;
    expect(upstream.kind).toBe("network");
    expect(upstream.cause).toBe(cause);
  });
});
