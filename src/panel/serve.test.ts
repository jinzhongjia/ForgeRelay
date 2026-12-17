import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { handlePanel } from "./router";
import {
  contentTypeForAsset,
  looksLikeFilePath,
  parsePanelAssetPath,
  rawAssetPathHasTraversal,
} from "./serve";
import { PANEL_CONTENT_SECURITY_POLICY } from "./security-headers";
import type { AssetsFetcher, PanelDeps, PanelServices } from "./services";

// SPA serving tests (docs/panel-spa-plan.md §2 gates, auth-plan §5): the
// shell and hashed assets are PUBLIC (no data, no auth check); ASSETS is
// only ever called for /panel paths; traversal and missing assets are
// plain 404s (never the shell); shell/assets carry the §2 headers with
// the right cache policy. API auth is covered in api/*.test.ts.

const BASE = "https://hub.test";
const SHELL =
  '<!doctype html><html><head><title>ForgeRelay</title></head><body><div id="root"></div></body></html>';
const JS_BODY = "console.log('spa');";
const CSS_BODY = "body { margin: 0; }";

function makeAssetsFake() {
  const calls: string[] = [];
  const files = new Map<string, { body: string; contentType?: string }>([
    ["/index.html", { body: SHELL, contentType: "text/html" }],
    ["/assets/index-abc.js", { body: JS_BODY, contentType: "text/javascript; charset=utf-8" }],
    // No content-type from the fake ASSETS layer: serve.ts must infer it.
    ["/assets/style-xyz.css", { body: CSS_BODY }],
  ]);
  const assets: AssetsFetcher = {
    async fetch(input) {
      const request = input instanceof Request ? input : new Request(input as string);
      const pathname = new URL(request.url).pathname;
      calls.push(pathname);
      const entry = files.get(pathname);
      if (entry === undefined) {
        return new Response("Not Found", { status: 404 });
      }
      // Uint8Array body: avoids Response's automatic text/plain content-type
      // so the css entry truly arrives without one.
      return new Response(request.method === "HEAD" ? null : new TextEncoder().encode(entry.body), {
        status: 200,
        headers: entry.contentType !== undefined ? { "content-type": entry.contentType } : {},
      });
    },
  };
  return { assets, calls };
}

function makeDeps(ctx: TestContext, assets: AssetsFetcher): PanelDeps {
  return {
    ctx,
    services: {} as PanelServices,
    assets,
    env: {},
    setupToken: "",
    passwordIterations: 1000,
    fetch: (async () => Response.json({ keys: [] })) as never,
  };
}

function expectPanelSecurityHeaders(response: Response, cacheControl: string): void {
  expect(response.headers.get("content-security-policy")).toBe(PANEL_CONTENT_SECURITY_POLICY);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("cache-control")).toBe(cacheControl);
}

describe("SPA serving: public shell and assets (auth-plan §5)", () => {
  it("CSP does not restrict custom-scheme navigation or break the Paseo deep link", () => {
    // CSP `default-src` does not govern top-level navigations; only an
    // explicit navigate-to (none here) could block `paseo://` links.
    expect(PANEL_CONTENT_SECURITY_POLICY).not.toMatch(/\bnavigate-to\b/u);
    expect(PANEL_CONTENT_SECURITY_POLICY).not.toContain("paseo:");
  });

  it("unauthenticated shell requests serve the SPA (no 401 page, no session needed)", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel/devices`), deps);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe(SHELL);
    expect(calls).toEqual(["/index.html"]);
  });

  it("unauthenticated asset requests serve the asset bytes", async () => {
    const ctx = makeTestContext();
    const { assets } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel/assets/index-abc.js`), deps);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe(JS_BODY);
  });

  it("unauthenticated API requests are still 401 JSON (data stays behind auth)", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel/api/overview`), deps);
    expect(response?.status).toBe(401);
    expect(response?.headers.get("content-type")).toContain("application/json");
    expect(calls).toEqual([]);
  });
});

describe("SPA serving: shell", () => {
  it.each([
    "/panel",
    "/panel/",
    "/panel/devices",
    "/panel/config/some-project",
    "/panel/activity/run-1",
  ])("GET %s serves the SPA shell with §2 headers and no-store", async (path) => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}${path}`), deps);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/html");
    expectPanelSecurityHeaders(response!, "no-store");
    expect(await response!.text()).toBe(SHELL);
    expect(calls).toEqual(["/index.html"]);
  });

  it("HEAD shell returns 200 with no body semantics from ASSETS", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel`, { method: "HEAD" }), deps);
    expect(response?.status).toBe(200);
    expect(calls).toEqual(["/index.html"]);
  });

  it("file-like /panel paths are a plain 404, never the shell (collapsed traversal)", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    // /panel/wrangler.jsonc is what /panel/assets/../wrangler.jsonc
    // collapses to after URL normalization in workerd/miniflare.
    for (const path of ["/panel/wrangler.jsonc", "/panel/favicon.ico"]) {
      const response = await handlePanel(new Request(`${BASE}${path}`), deps);
      expect(response?.status).toBe(404);
      expect(await response!.text()).not.toContain('id="root"');
    }
    expect(calls).toEqual([]);
    expect(looksLikeFilePath("/panel/wrangler.jsonc")).toBe(true);
    expect(looksLikeFilePath("/panel/activity/run-1")).toBe(false);
    expect(looksLikeFilePath("/panel")).toBe(false);
  });

  it("POST to a shell path is 405 and ASSETS is not called", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(
      new Request(`${BASE}/panel/devices`, { method: "POST" }),
      deps,
    );
    expect(response?.status).toBe(405);
    expect(calls).toEqual([]);
  });
});

describe("SPA serving: assets", () => {
  it("serves a JS asset with immutable cache-control and §2 headers", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel/assets/index-abc.js`), deps);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/javascript");
    expectPanelSecurityHeaders(response!, "public, max-age=31536000, immutable");
    expect(await response!.text()).toBe(JS_BODY);
    expect(calls).toEqual(["/assets/index-abc.js"]);
  });

  it("infers content-type when ASSETS sends none", async () => {
    const ctx = makeTestContext();
    const { assets } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel/assets/style-xyz.css`), deps);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/css");
    expect(await response!.text()).toBe(CSS_BODY);
  });

  it("missing asset -> plain 404, never the shell", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}/panel/assets/missing.js`), deps);
    expect(response?.status).toBe(404);
    expect(response?.headers.get("content-type")).toContain("text/plain");
    const body = await response!.text();
    expect(body).not.toContain('id="root"');
    expectPanelSecurityHeaders(response!, "no-store");
    expect(calls).toEqual(["/assets/missing.js"]);
  });

  it("POST to an asset path is 405 and ASSETS is not called", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(
      new Request(`${BASE}/panel/assets/index-abc.js`, { method: "POST" }),
      deps,
    );
    expect(response?.status).toBe(405);
    expect(calls).toEqual([]);
  });

  // Note: a lone "%2e%2e" segment is collapsed by URL parsing before the
  // handler ever sees it; the raw-target check (rawAssetPathHasTraversal,
  // unit-tested below) covers runtimes that preserve dot segments.
  it.each([
    "/panel/assets/%2e%2e%2fwrangler.jsonc",
    "/panel/assets/..%2fsecret.txt",
    "/panel/assets/%5c..%5csecret.txt",
  ])("encoded traversal %s -> 404 and ASSETS is never called", async (path) => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    const response = await handlePanel(new Request(`${BASE}${path}`), deps);
    expect(response?.status).toBe(404);
    const body = await response!.text();
    expect(body).not.toContain('id="root"');
    expect(calls).toEqual([]);
  });

  it.each(["/panel/assets", "/panel/assets/"])(
    "empty asset path %s -> 404, ASSETS not called",
    async (path) => {
      const ctx = makeTestContext();
      const { assets, calls } = makeAssetsFake();
      const deps = makeDeps(ctx, assets);
      const response = await handlePanel(new Request(`${BASE}${path}`), deps);
      expect(response?.status).toBe(404);
      expect(calls).toEqual([]);
    },
  );
});

describe("SPA serving: non-panel paths", () => {
  it("never calls ASSETS and returns null (Worker/DO routing owns them)", async () => {
    const ctx = makeTestContext();
    const { assets, calls } = makeAssetsFake();
    const deps = makeDeps(ctx, assets);
    for (const path of ["/webhook", "/health", "/api/daemons/socket", "/assets/index-abc.js"]) {
      await expect(handlePanel(new Request(`${BASE}${path}`), deps)).resolves.toBeNull();
    }
    expect(calls).toEqual([]);
  });
});

describe("serve helpers", () => {
  it("parsePanelAssetPath accepts nested names and rejects traversal", () => {
    expect(parsePanelAssetPath("/panel/assets/index-abc.js")).toEqual({
      kind: "asset",
      name: "index-abc.js",
    });
    expect(parsePanelAssetPath("/panel/assets/fonts/a.woff2")).toEqual({
      kind: "asset",
      name: "fonts/a.woff2",
    });
    expect(parsePanelAssetPath("/panel/assets/../wrangler.jsonc")).toEqual({ kind: "invalid" });
    expect(parsePanelAssetPath("/panel/assets/%2e%2e%2fx")).toEqual({ kind: "invalid" });
    expect(parsePanelAssetPath("/panel/assets")).toEqual({ kind: "invalid" });
    expect(parsePanelAssetPath("/panel/devices")).toBeNull();
    expect(parsePanelAssetPath("/webhook")).toBeNull();
  });

  it("rawAssetPathHasTraversal catches literal dot segments in the raw target", () => {
    expect(rawAssetPathHasTraversal("https://hub.test/panel/assets/../wrangler.jsonc")).toBe(true);
    expect(rawAssetPathHasTraversal("https://hub.test/panel/assets/index-abc.js")).toBe(false);
    expect(rawAssetPathHasTraversal("https://hub.test/panel/devices")).toBe(false);
  });

  it("contentTypeForAsset covers the built file kinds", () => {
    expect(contentTypeForAsset("a.js")).toContain("text/javascript");
    expect(contentTypeForAsset("a.css")).toContain("text/css");
    expect(contentTypeForAsset("a.woff2")).toBe("font/woff2");
    expect(contentTypeForAsset("a.bin")).toBe("application/octet-stream");
  });
});
