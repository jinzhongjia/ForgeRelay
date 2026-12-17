import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { handlePanel } from "./router";
import type { AssetsFetcher, PanelDeps, PanelServices } from "./services";

// Panel router tests after the own-auth rewrite (docs/auth-plan.md §5):
// routing ownership, the unauthenticated `/` redirect, and the public
// SPA shell/assets (no Access check any more — the shell contains no
// data). API authentication itself is covered by api/api.test.ts and
// api/auth.test.ts; SPA asset serving details by serve.test.ts.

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
  overrides: { setupToken?: string } = {},
): PanelDeps {
  return {
    ctx,
    services: {} as PanelServices,
    assets,
    env: {},
    setupToken: overrides.setupToken ?? "",
    passwordIterations: 1000,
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

describe("handlePanel routing (own-auth era)", () => {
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

  it("GET / is a 302 to /panel and is not auth-checked", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await panel(get("/"), deps);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/panel");
    expect(calls).toEqual([]);

    const head = await panel(new Request(`${BASE}/`, { method: "HEAD" }), deps);
    expect(head.status).toBe(302);

    const post = await panel(new Request(`${BASE}/`, { method: "POST" }), deps);
    expect(post.status).toBe(405);
  });

  it("serves the SPA shell publicly (no session, no 401 page)", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await panel(get("/panel"), deps);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<title>shell</title>");
    expect(calls).toEqual(["https://hub.test/index.html"]);
  });

  it("unauthenticated legacy /me is 401 JSON; auth/me is 401 with setupRequired", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);

    const legacy = await panel(get("/panel/api/me"), deps);
    expect(legacy.status).toBe(401);
    expect(legacy.headers.get("content-type")).toContain("application/json");
    expect(legacy.headers.get("location")).toBeNull();
    expect(await legacy.json()).toEqual({
      error: { code: "unauthorized", message: "authentication required" },
    });

    const authMe = await panel(get("/panel/api/auth/me"), deps);
    expect(authMe.status).toBe(401);
    expect(await authMe.json()).toMatchObject({ username: null, setupRequired: true });

    const overview = await panel(get("/panel/api/overview"), deps);
    expect(overview.status).toBe(401);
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
