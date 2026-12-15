import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { handlePanel } from "./router";
import type { AssetsFetcher, PanelDeps, PanelServices } from "./services";
import { PANEL_CONTENT_SECURITY_POLICY } from "./security-headers";

// Panel router tests after the SPA rewrite (P3): routing ownership, the
// unauthenticated `/` redirect, and the single Access verification path
// gating shell/assets/API alike. SPA asset serving itself lives in
// serve.test.ts; the JSON API surface (incl. CSRF) is covered by
// api/api.test.ts. The old server-rendered page tests were removed with
// src/panel/pages/**.

const BASE = "https://hub.test";

function makeAssetsFake() {
  const calls: string[] = [];
  const assets: AssetsFetcher = {
    async fetch(input) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      return new Response("<!doctype html><title>shell</title>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
  };
  return { assets, calls };
}

function makeDeps(
  ctx: TestContext,
  assets?: AssetsFetcher,
  envOverrides: Partial<PanelDeps["env"]> = {},
): PanelDeps {
  return {
    ctx,
    services: {} as PanelServices,
    assets,
    env: {
      ACCESS_TEAM_DOMAIN: "team.example.com",
      ACCESS_AUD: "test-aud",
      DEV_ALLOW_UNAUTHENTICATED: "1",
      ...envOverrides,
    },
    fetch: (async () => Response.json({ keys: [] })) as never,
  };
}

function get(path: string): Request {
  return new Request(`${BASE}${path}`);
}

async function panel(request: Request, deps: PanelDeps): Promise<Response> {
  const response = await handlePanel(request, deps);
  if (response === null) throw new Error(`handlePanel returned null for ${request.url}`);
  return response;
}

describe("handlePanel routing & auth (SPA era)", () => {
  it("returns null for paths it does not own (ASSETS never consulted)", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    await expect(handlePanel(get("/webhook"), deps)).resolves.toBeNull();
    await expect(handlePanel(get("/api/daemons/enroll"), deps)).resolves.toBeNull();
    await expect(handlePanel(get("/agent-executions/x/mcp"), deps)).resolves.toBeNull();
    await expect(handlePanel(get("/health"), deps)).resolves.toBeNull();
    await expect(handlePanel(get("/assets/index-abc.js"), deps)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("GET / is a 302 to /panel and is not access-checked", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    // No dev bypass and no JWT: /panel would 401, but / must still redirect.
    const deps = makeDeps(ctx, assets, { DEV_ALLOW_UNAUTHENTICATED: undefined });
    const response = await panel(get("/"), deps);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/panel");
    expect(calls).toEqual([]);

    const head = await panel(new Request(`${BASE}/`, { method: "HEAD" }), deps);
    expect(head.status).toBe(302);

    const post = await panel(new Request(`${BASE}/`, { method: "POST" }), deps);
    expect(post.status).toBe(405);
  });

  it("answers 401 (never the shell) when Access auth fails, and logs the sanitized reason", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets, { DEV_ALLOW_UNAUTHENTICATED: undefined });
    const response = await panel(get("/panel"), deps);
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(body).toContain("未登录");
    // The browser hint at the two commonly-mismatched config values stays.
    expect(body).toContain("ACCESS_TEAM_DOMAIN");
    expect(body).toContain("ACCESS_AUD");
    expect(response.headers.get("content-security-policy")).toBe(PANEL_CONTENT_SECURITY_POLICY);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(calls).toEqual([]);
    expect(
      ctx.fakes.logs.some(
        (entry) => entry.event === "panel.access_auth_failed" && entry.fields?.["reason"] === "missing_header",
      ),
    ).toBe(true);
  });

  it("unauthenticated API requests are 401 JSON, never a redirect or HTML", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets, { DEV_ALLOW_UNAUTHENTICATED: undefined });
    const response = await panel(get("/panel/api/me"), deps);
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("location")).toBeNull();
    expect(await response.json()).toEqual({
      error: { code: "unauthorized", message: "authentication required" },
    });
    expect(calls).toEqual([]);
  });

  it("without an ASSETS binding the shell is a plain 404 (no server-rendered fallback)", async () => {
    const ctx = makeTestContext();
    const deps = makeDeps(ctx, undefined);
    const response = await panel(get("/panel/devices"), deps);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).not.toContain("<title>");
  });
});
