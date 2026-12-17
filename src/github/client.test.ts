import { beforeAll, describe, expect, it } from "vitest";
import { createGitHubClient, GitHubApiError } from "./client";
import { nodeSql } from "../../test/sql-node";
import { migrate } from "../db/schema";
import type { FetchLike } from "./app-auth";

const NOW = Date.parse("2026-07-28T12:00:00.000Z");

async function makePem(): Promise<string> {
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
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

let pem: string;
beforeAll(async () => {
  pem = await makePem();
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

type Handler = (request: RecordedRequest) => Response | Promise<Response>;

function makeFetch(handler: Handler): { fetchFn: FetchLike; recorded: RecordedRequest[] } {
  const recorded: RecordedRequest[] = [];
  const fetchFn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const request: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: rawBody !== undefined ? (JSON.parse(rawBody) as unknown) : undefined,
    };
    recorded.push(request);
    const parsed = new URL(url);
    if (
      request.method === "POST" &&
      /^\/app\/installations\/\d+\/access_tokens$/.test(parsed.pathname)
    ) {
      return Response.json({
        token: "inst-token",
        expires_at: new Date(NOW + 3600_000).toISOString(),
      });
    }
    return handler(request);
  };
  return { fetchFn: fetchFn as unknown as FetchLike, recorded };
}

function makeClient(fetchFn: FetchLike) {
  return createGitHubClient({
    appId: "12345",
    privateKeyPem: pem,
    fetch: fetchFn,
    now: () => NOW,
  });
}

function requestsTo(recorded: RecordedRequest[], pathname: string): RecordedRequest[] {
  return recorded.filter((r) => new URL(r.url).pathname === pathname);
}

describe("reactions and comments", () => {
  it("addReaction posts to the issue reactions endpoint with an installation token and returns the reaction id", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json({ id: 501, content: "eyes" }, { status: 201 }),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.addReaction(9, "owner/repo", { kind: "issue", number: 7 }, "eyes"),
    ).resolves.toBe(501);

    const calls = requestsTo(recorded, "/repos/owner/repo/issues/7/reactions");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({ content: "eyes" });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer inst-token");
    expect(calls[0]?.headers.get("x-github-api-version")).toBe("2022-11-28");
  });

  it("addReaction posts to the issue-comment reactions endpoint for comments and returns the id", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json({ id: 502, content: "rocket" }, { status: 200 }),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.addReaction(9, "owner/repo", { kind: "comment", id: 55 }, "rocket"),
    ).resolves.toBe(502);

    const calls = requestsTo(recorded, "/repos/owner/repo/issues/comments/55/reactions");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ content: "rocket" });
  });

  it("addReaction posts to the pulls/comments reactions endpoint for review comments (R10)", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json({ id: 503, content: "eyes" }, { status: 200 }),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.addReaction(9, "owner/repo", { kind: "review_comment", id: 77 }, "eyes"),
    ).resolves.toBe(503);

    const calls = requestsTo(recorded, "/repos/owner/repo/pulls/comments/77/reactions");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({ content: "eyes" });
    // And NOT the issue-comment endpoint, which 404s for review comments.
    expect(requestsTo(recorded, "/repos/owner/repo/issues/comments/77/reactions")).toHaveLength(0);
  });

  it("addReaction surfaces 404 so notification retry classification can treat it as permanent", async () => {
    const { fetchFn } = makeFetch(() => Response.json({ message: "Not Found" }, { status: 404 }));
    const client = makeClient(fetchFn);
    const failure = await client
      .addReaction(9, "owner/repo", { kind: "issue", number: 7 }, "eyes")
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).status).toBe(404);
  });

  it("addReaction returns null when the response carries no reaction id", async () => {
    const { fetchFn } = makeFetch(() => new Response(null, { status: 201 }));
    const client = makeClient(fetchFn);
    await expect(
      client.addReaction(9, "owner/repo", { kind: "issue", number: 7 }, "-1"),
    ).resolves.toBeNull();
  });

  it("deleteReaction hits the matching DELETE endpoint per target kind", async () => {
    const { fetchFn, recorded } = makeFetch(() => new Response(null, { status: 204 }));
    const client = makeClient(fetchFn);

    await client.deleteReaction(9, "owner/repo", { kind: "issue", number: 7 }, 501);
    await client.deleteReaction(9, "owner/repo", { kind: "comment", id: 55 }, 502);
    await client.deleteReaction(9, "owner/repo", { kind: "review_comment", id: 77 }, 503);

    const expectations: Array<[string, string]> = [
      ["/repos/owner/repo/issues/7/reactions/501", "DELETE"],
      ["/repos/owner/repo/issues/comments/55/reactions/502", "DELETE"],
      ["/repos/owner/repo/pulls/comments/77/reactions/503", "DELETE"],
    ];
    for (const [pathname, method] of expectations) {
      const calls = requestsTo(recorded, pathname);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe(method);
      expect(calls[0]?.headers.get("authorization")).toBe("Bearer inst-token");
    }
    // Review-comment deletes must not use the issue-comment endpoint (R10).
    expect(requestsTo(recorded, "/repos/owner/repo/issues/comments/77/reactions/503")).toHaveLength(
      0,
    );
  });

  it("deleteReaction treats 404 as success", async () => {
    const { fetchFn } = makeFetch(() => Response.json({ message: "Not Found" }, { status: 404 }));
    const client = makeClient(fetchFn);
    await expect(
      client.deleteReaction(9, "owner/repo", { kind: "comment", id: 55 }, 502),
    ).resolves.toBeUndefined();
  });

  it("deleteReaction throws GitHubApiError on other failures", async () => {
    const { fetchFn } = makeFetch(() => Response.json({ message: "server boom" }, { status: 500 }));
    const client = makeClient(fetchFn);
    const failure = await client
      .deleteReaction(9, "owner/repo", { kind: "issue", number: 7 }, 501)
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).status).toBe(500);
  });

  it("addReaction throws GitHubApiError on other failures", async () => {
    const { fetchFn } = makeFetch(() => Response.json({ message: "server boom" }, { status: 500 }));
    const client = makeClient(fetchFn);
    const failure = await client
      .addReaction(9, "owner/repo", { kind: "issue", number: 7 }, "eyes")
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).status).toBe(500);
  });

  it("createComment posts the body and maps id/html_url", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json({ id: 123, html_url: "https://github.test/comments/123" }, { status: 201 }),
    );
    const client = makeClient(fetchFn);

    await expect(client.createComment(9, "owner/repo", 7, "hello there")).resolves.toEqual({
      id: 123,
      url: "https://github.test/comments/123",
    });
    const calls = requestsTo(recorded, "/repos/owner/repo/issues/7/comments");
    expect(calls[0]?.body).toEqual({ body: "hello there" });
  });

  it("listIssueComments maps authors and follows Link pagination", async () => {
    const { fetchFn, recorded } = makeFetch((request) => {
      const url = new URL(request.url);
      if (url.searchParams.get("page") === "2") {
        return Response.json([
          { id: 2, body: "second", user: { login: "forge-relay[bot]", type: "Bot" } },
        ]);
      }
      return Response.json([{ id: 1, body: "first", user: { login: "octocat", type: "User" } }], {
        headers: {
          Link: '<https://api.github.com/repos/owner/repo/issues/7/comments?page=2&per_page=100>; rel="next"',
        },
      });
    });
    const client = makeClient(fetchFn);

    await expect(client.listIssueComments(9, "owner/repo", 7)).resolves.toEqual([
      { id: 1, body: "first", authorLogin: "octocat", authorType: "User" },
      { id: 2, body: "second", authorLogin: "forge-relay[bot]", authorType: "Bot" },
    ]);
    expect(requestsTo(recorded, "/repos/owner/repo/issues/7/comments")).toHaveLength(2);
  });

  it("getAppBotLogin derives <slug>[bot] from GET /app and caches successful lookups", async () => {
    const { fetchFn, recorded } = makeFetch(() => Response.json({ slug: "forge-relay" }));
    const client = makeClient(fetchFn);

    await expect(client.getAppBotLogin()).resolves.toBe("forge-relay[bot]");
    await expect(client.getAppBotLogin()).resolves.toBe("forge-relay[bot]");
    const calls = requestsTo(recorded, "/app");
    expect(calls).toHaveLength(1);
    const auth = calls[0]?.headers.get("authorization") ?? "";
    expect(auth.slice("Bearer ".length).split(".")).toHaveLength(3);
  });
});

describe("pull request files and listings", () => {
  it("listPullRequestFiles returns filenames capped at max", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json([{ filename: "src/a.ts" }, { filename: "src/b.ts" }, { filename: "src/c.ts" }]),
    );
    const client = makeClient(fetchFn);

    await expect(client.listPullRequestFiles(9, "owner/repo", 3, 2)).resolves.toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    const calls = requestsTo(recorded, "/repos/owner/repo/pulls/3/files");
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]?.url ?? "").searchParams.get("per_page")).toBe("100");
  });

  it("listInstallations maps account login and suspension", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json([
        {
          id: 1,
          account: { login: "acme" },
          suspended_at: null,
          permissions: { contents: "write", issues: "write", metadata: "read" },
          events: ["issues", "pull_request", "workflow_run"],
        },
        {
          id: 2,
          account: { login: "globex" },
          suspended_at: "2026-07-01T00:00:00Z",
          permissions: {},
          events: [],
        },
      ]),
    );
    const client = makeClient(fetchFn);

    await expect(client.listInstallations()).resolves.toEqual([
      {
        id: 1,
        account: "acme",
        suspended: false,
        permissions: { contents: "write", issues: "write", metadata: "read" },
        events: ["issues", "pull_request", "workflow_run"],
      },
      { id: 2, account: "globex", suspended: true, permissions: {}, events: [] },
    ]);
    const calls = requestsTo(recorded, "/app/installations");
    expect(calls).toHaveLength(1);
    // App endpoints authenticate with the app JWT (three parts).
    const auth = calls[0]?.headers.get("authorization") ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    expect(auth.slice("Bearer ".length).split(".")).toHaveLength(3);
  });

  it("listInstallationRepos follows Link pagination", async () => {
    const { fetchFn, recorded } = makeFetch((request) => {
      const url = new URL(request.url);
      if (url.searchParams.get("page") === "2") {
        return Response.json({
          total_count: 2,
          repositories: [{ id: 22, full_name: "owner/second" }],
        });
      }
      return Response.json(
        { total_count: 2, repositories: [{ id: 11, full_name: "owner/first" }] },
        {
          headers: {
            Link: '<https://api.github.com/installation/repositories?page=2>; rel="next", <https://api.github.com/installation/repositories?page=2>; rel="last"',
          },
        },
      );
    });
    const client = makeClient(fetchFn);

    await expect(client.listInstallationRepos(9)).resolves.toEqual([
      { id: 11, fullName: "owner/first" },
      { id: 22, fullName: "owner/second" },
    ]);
    expect(requestsTo(recorded, "/installation/repositories")).toHaveLength(2);
  });
});

describe("delivery reconciliation", () => {
  it("listFailedDeliveries filters failures, excludes redeliveries, paginates by cursor until sinceMs", async () => {
    const sinceMs = NOW - 60 * 60 * 1000;
    const at = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();
    const { fetchFn, recorded } = makeFetch((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/app/hook/deliveries");
      if (url.searchParams.get("cursor") === "abc123") {
        return Response.json([
          {
            id: 3,
            guid: "guid-3",
            delivered_at: at(50 * 60_000),
            redelivery: true,
            status_code: 404,
            event: "issues",
          },
          {
            id: 4,
            guid: "guid-4",
            delivered_at: at(2 * 3600_000),
            redelivery: false,
            status_code: 500,
            event: "issues",
          },
        ]);
      }
      return Response.json(
        [
          {
            id: 10,
            guid: "guid-10",
            delivered_at: at(5 * 60_000),
            redelivery: false,
            status_code: 200,
            event: "issues",
          },
          {
            id: 11,
            guid: "guid-11",
            delivered_at: at(10 * 60_000),
            redelivery: false,
            status_code: 500,
            event: "issues",
          },
          {
            id: 12,
            guid: "guid-12",
            delivered_at: at(20 * 60_000),
            redelivery: false,
            status_code: 0,
            status: "failed",
            event: "pull_request",
          },
          {
            id: 13,
            guid: "guid-13",
            delivered_at: at(30 * 60_000),
            redelivery: false,
            status_code: 301,
            event: "issues",
          },
          // F21: skipped — null status_code, 0 with a non-terminal status,
          // 0 with no status string, and a missing status_code entirely.
          {
            id: 14,
            guid: "guid-14",
            delivered_at: at(35 * 60_000),
            redelivery: false,
            status_code: null,
            status: "failed",
            event: "issues",
          },
          {
            id: 15,
            guid: "guid-15",
            delivered_at: at(40 * 60_000),
            redelivery: false,
            status_code: 0,
            status: "pending",
            event: "issues",
          },
          {
            id: 16,
            guid: "guid-16",
            delivered_at: at(45 * 60_000),
            redelivery: false,
            status_code: 0,
            event: "issues",
          },
          {
            id: 17,
            guid: "guid-17",
            delivered_at: at(50 * 60_000),
            redelivery: false,
            event: "issues",
          },
        ],
        {
          headers: {
            Link: '<https://api.github.com/app/hook/deliveries?cursor=abc123&per_page=100>; rel="next"',
          },
        },
      );
    });
    const client = makeClient(fetchFn);

    const failed = await client.listFailedDeliveries(sinceMs);

    // Included: 500, 0 with terminal status "failed", and 301 (not 2xx).
    // Excluded: the 200, the redelivered 404 on page 2, the pre-cutoff
    // delivery on page 2, and the F21 cases (null/missing status_code, and
    // status_code 0 without a terminal status string).
    expect(failed.map((d) => d.id)).toEqual([11, 12, 13]);
    expect(failed[0]).toEqual({
      id: 11,
      guid: "guid-11",
      deliveredAt: NOW - 10 * 60_000,
      statusCode: 500,
      event: "issues",
    });
    expect(failed[1]?.statusCode).toBe(0);
    expect(failed[1]?.event).toBe("pull_request");

    const calls = requestsTo(recorded, "/app/hook/deliveries");
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]?.url ?? "").searchParams.get("per_page")).toBe("100");
    expect(new URL(calls[1]?.url ?? "").searchParams.get("cursor")).toBe("abc123");
    // Deliveries use the app JWT.
    const auth = calls[0]?.headers.get("authorization") ?? "";
    expect(auth.slice("Bearer ".length).split(".")).toHaveLength(3);
  });

  it("listFailedDeliveries stops paginating after 10 pages (F14)", async () => {
    const sinceMs = NOW - 60 * 60 * 1000;
    const { fetchFn, recorded } = makeFetch((request) => {
      const url = new URL(request.url);
      const cursor = url.searchParams.get("cursor");
      const page = cursor === null ? 1 : Number(cursor) + 1;
      return Response.json(
        [
          {
            id: page,
            guid: `guid-page-${page}`,
            delivered_at: new Date(NOW - page * 60_000).toISOString(),
            redelivery: false,
            status_code: 500,
            event: "issues",
          },
        ],
        {
          headers: {
            Link: `<https://api.github.com/app/hook/deliveries?cursor=${page}&per_page=100>; rel="next"`,
          },
        },
      );
    });
    const client = makeClient(fetchFn);

    const failed = await client.listFailedDeliveries(sinceMs);

    expect(failed.map((d) => d.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(requestsTo(recorded, "/app/hook/deliveries")).toHaveLength(10);
  });

  /** The client's user lookup must send an installation token, never the App JWT. */
  function rejectsJwt(authorization: string | null): boolean {
    if (authorization === null || !authorization.startsWith("Bearer ")) return false;
    return authorization.slice("Bearer ".length).split(".").length === 3;
  }

  it("getBotIdentity uses /app with JWT, /users with the installation token, and caches in memory", async () => {
    let appCalls = 0;
    let userCalls = 0;
    const { fetchFn, recorded } = makeFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/users/my-app%5Bbot%5D" && rejectsJwt(request.headers.get("authorization"))) {
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      if (path === "/app") {
        appCalls += 1;
        return Response.json({ slug: "my-app" });
      }
      if (path === "/users/my-app%5Bbot%5D") {
        userCalls += 1;
        return Response.json({ id: 314159 });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    });
    const client = makeClient(fetchFn);
    await expect(client.getBotIdentity(142)).resolves.toEqual({
      slug: "my-app",
      userId: 314159,
    });
    await expect(client.getBotIdentity(142)).resolves.toEqual({
      slug: "my-app",
      userId: 314159,
    });
    expect(appCalls).toBe(1);
    expect(userCalls).toBe(1);
    const appCall = recorded.find((r) => new URL(r.url).pathname === "/app");
    const userCall = recorded.find((r) => new URL(r.url).pathname === "/users/my-app%5Bbot%5D");
    expect(rejectsJwt(appCall?.headers.get("authorization") ?? null)).toBe(true);
    expect(userCall?.headers.get("authorization")).toBe("Bearer inst-token");
    expect(rejectsJwt(userCall?.headers.get("authorization") ?? null)).toBe(false);
  });

  it("getBotIdentity caches in meta bound to the appId so a fresh same-app client reuses it", async () => {
    const sql = nodeSql();
    migrate(sql);
    let calls = 0;
    const firstFetch = makeFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/users/meta-app%5Bbot%5D" && rejectsJwt(request.headers.get("authorization"))) {
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      calls += 1;
      if (path === "/app") return Response.json({ slug: "meta-app" });
      if (path === "/users/meta-app%5Bbot%5D") return Response.json({ id: 2718 });
      return Response.json({ message: "not found" }, { status: 404 });
    }).fetchFn;
    const options = {
      appId: "12345",
      privateKeyPem: pem,
      now: () => NOW,
      sql,
      pepper: "test-pepper",
    };
    const first = createGitHubClient({ ...options, fetch: firstFetch });
    await expect(first.getBotIdentity(142)).resolves.toEqual({
      slug: "meta-app",
      userId: 2718,
    });
    expect(calls).toBe(2);
    const metaRow = sql.one<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'github_app_bot_identity'",
    );
    expect(JSON.parse(metaRow?.value ?? "{}")).toEqual({
      appId: "12345",
      slug: "meta-app",
      userId: 2718,
    });

    const neverFetch: FetchLike = async () => {
      throw new Error("must not fetch when meta cache is populated");
    };
    const second = createGitHubClient({ ...options, fetch: neverFetch });
    await expect(second.getBotIdentity(142)).resolves.toEqual({
      slug: "meta-app",
      userId: 2718,
    });
  });

  it("ignores a cached bot identity from a different appId and refetches", async () => {
    const sql = nodeSql();
    migrate(sql);
    const makeBotFetch = (slug: string, userId: number, onCall: () => void): FetchLike =>
      makeFetch((request) => {
        const path = new URL(request.url).pathname;
        if (
          path === `/users/${encodeURIComponent(`${slug}[bot]`)}` &&
          rejectsJwt(request.headers.get("authorization"))
        ) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        onCall();
        if (path === "/app") return Response.json({ slug });
        if (path === `/users/${encodeURIComponent(`${slug}[bot]`)}`) {
          return Response.json({ id: userId });
        }
        return Response.json({ message: "not found" }, { status: 404 });
      }).fetchFn;
    let oldCalls = 0;
    const oldClient = createGitHubClient({
      appId: "12345",
      privateKeyPem: pem,
      now: () => NOW,
      sql,
      pepper: "test-pepper",
      fetch: makeBotFetch("old-app", 100, () => {
        oldCalls += 1;
      }),
    });
    await expect(oldClient.getBotIdentity(1)).resolves.toEqual({ slug: "old-app", userId: 100 });
    expect(oldCalls).toBe(2);

    // Same meta row belongs to appId 12345; app 99999 must not reuse it.
    let newCalls = 0;
    const newClient = createGitHubClient({
      appId: "99999",
      privateKeyPem: pem,
      now: () => NOW,
      sql,
      pepper: "test-pepper",
      fetch: makeBotFetch("new-app", 200, () => {
        newCalls += 1;
      }),
    });
    await expect(newClient.getBotIdentity(1)).resolves.toEqual({
      slug: "new-app",
      userId: 200,
    });
    expect(newCalls).toBe(2);
    const metaRow = sql.one<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'github_app_bot_identity'",
    );
    expect(JSON.parse(metaRow?.value ?? "{}")).toMatchObject({
      appId: "99999",
      slug: "new-app",
      userId: 200,
    });
  });

  it("getBotIdentity failures propagate like a failed mint", async () => {
    const { fetchFn } = makeFetch(() =>
      Response.json({ message: "bad credentials" }, { status: 401 }),
    );
    const client = makeClient(fetchFn);
    const failure = await client.getBotIdentity(1).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).status).toBe(401);
  });

  it("redeliver posts to the delivery attempts endpoint with the app JWT", async () => {
    const { fetchFn, recorded } = makeFetch(() => new Response(null, { status: 202 }));
    const client = makeClient(fetchFn);

    await client.redeliver(42);

    const calls = requestsTo(recorded, "/app/hook/deliveries/42/attempts");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    const auth = calls[0]?.headers.get("authorization") ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    expect(auth.slice("Bearer ".length).split(".")).toHaveLength(3);
    expect(auth).not.toContain("inst-token");
  });
});

describe("pull request lookup for workflow_run resolution", () => {
  const prResponse = {
    number: 590,
    title: "Fix analyzer",
    body: "body",
    html_url: "https://github.test/owner/repo/pull/590",
    user: { login: "forker" },
    author_association: "CONTRIBUTOR",
    draft: false,
    state: "open",
    labels: [],
    head: {
      ref: "feature",
      sha: "abc123",
      repo: { full_name: "forker/repo" },
    },
  };

  it("getPullRequest maps the current PR facts and preserves the raw object", async () => {
    const { fetchFn, recorded } = makeFetch(() => Response.json(prResponse));
    const client = makeClient(fetchFn);

    const result = await client.getPullRequest(9, "owner/repo", 590);

    expect(result).toMatchObject({
      number: 590,
      title: "Fix analyzer",
      authorLogin: "forker",
      authorAssociation: "CONTRIBUTOR",
      state: "open",
      headSha: "abc123",
      headRef: "feature",
      headRepoFullName: "forker/repo",
    });
    expect(result?.raw).toEqual(prResponse);
    const calls = requestsTo(recorded, "/repos/owner/repo/pulls/590");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer inst-token");
  });

  it("getPullRequest returns null on 404 and propagates other errors", async () => {
    const missing = makeClient(makeFetch(() => Response.json({}, { status: 404 })).fetchFn);
    await expect(missing.getPullRequest(9, "owner/repo", 590)).resolves.toBeNull();

    const failing = makeClient(makeFetch(() => Response.json({}, { status: 500 })).fetchFn);
    await expect(failing.getPullRequest(9, "owner/repo", 590)).rejects.toBeInstanceOf(
      GitHubApiError,
    );
  });

  it("listOpenPullRequestsByHead queries head owner+branch and paginates", async () => {
    const { fetchFn, recorded } = makeFetch((request) => {
      const url = new URL(request.url);
      if (url.searchParams.get("page") === "2") {
        return Response.json([{ ...prResponse, number: 591 }]);
      }
      return Response.json([prResponse], {
        headers: {
          link: '<https://api.github.com/repos/owner/repo/pulls?page=2>; rel="next"',
        },
      });
    });
    const client = makeClient(fetchFn);

    const result = await client.listOpenPullRequestsByHead(9, "owner/repo", "forker", "feature/x");

    expect(result.map((pr) => pr.number)).toEqual([590, 591]);
    const calls = requestsTo(recorded, "/repos/owner/repo/pulls");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const first = new URL(calls[0]!.url);
    expect(first.searchParams.get("state")).toBe("open");
    expect(first.searchParams.get("head")).toBe("forker:feature/x");
    expect(first.searchParams.get("per_page")).toBe("100");
  });
});

describe("workflow run lookup and hub CI rerun call", () => {
  const runResponse = {
    id: 980001,
    status: "completed",
    conclusion: "failure",
    event: "pull_request",
    head_sha: "1f85d4b0cde0c50c65c6498c7691a8f87d67a0ba",
    run_attempt: 2,
    workflow_id: 555,
    path: ".github/workflows/ci.yml",
    name: "CI",
  };

  it("getWorkflowRun validates and maps the REST shape; 404 and malformed become null", async () => {
    const { fetchFn, recorded } = makeFetch(() => Response.json(runResponse));
    const client = makeClient(fetchFn);

    const result = await client.getWorkflowRun(9, "owner/repo", 980001);
    expect(result).toEqual({
      id: 980001,
      status: "completed",
      conclusion: "failure",
      event: "pull_request",
      headSha: "1f85d4b0cde0c50c65c6498c7691a8f87d67a0ba",
      runAttempt: 2,
      workflowId: 555,
      path: ".github/workflows/ci.yml",
      name: "CI",
    });
    const calls = requestsTo(recorded, "/repos/owner/repo/actions/runs/980001");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer inst-token");

    const notFound = makeFetch(() => Response.json({ message: "Not Found" }, { status: 404 }));
    await expect(makeClient(notFound.fetchFn).getWorkflowRun(9, "owner/repo", 1)).resolves.toBe(
      null,
    );

    const malformed = makeFetch(() =>
      Response.json({ id: 1, status: "completed", head_sha: "", run_attempt: 0 }),
    );
    await expect(makeClient(malformed.fetchFn).getWorkflowRun(9, "owner/repo", 1)).resolves.toBe(
      null,
    );
  });

  it("rerunFailedJobs makes exactly one POST with the supplied scoped token (no retry)", async () => {
    const { fetchFn, recorded } = makeFetch(() => new Response(null, { status: 201 }));
    const client = makeClient(fetchFn);

    await client.rerunFailedJobs("owner/repo", 980001, "scoped-actions-token");

    const calls = requestsTo(recorded, "/repos/owner/repo/actions/runs/980001/rerun-failed-jobs");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer scoped-actions-token");
    expect(calls[0]?.headers.get("authorization")).not.toContain("inst-token");
    // Only the scoped-token POST reached GitHub; the client never minted or cached.
    expect(recorded.filter((r) => r.url.endsWith("/access_tokens"))).toEqual([]);
  });

  it("rerunFailedJobs propagates a 4xx/5xx as GitHubApiError without retrying", async () => {
    const { fetchFn, recorded } = makeFetch(() =>
      Response.json({ message: "nope" }, { status: 403 }),
    );
    const client = makeClient(fetchFn);
    const failure = await client.rerunFailedJobs("owner/repo", 980001, "scoped-actions-token").then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GitHubApiError);
    expect((failure as GitHubApiError).status).toBe(403);
    expect(
      requestsTo(recorded, "/repos/owner/repo/actions/runs/980001/rerun-failed-jobs"),
    ).toHaveLength(1);
  });
});
