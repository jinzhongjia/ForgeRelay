import { verifyAccessJwtDetailed } from "./auth";
import { handlePanelApi, resolveSecretFlags } from "./api/router";
import { errorBody, jsonResponse } from "./api/http";
import {
  isPanelAssetPath,
  looksLikeFilePath,
  parsePanelAssetPath,
  plainPanelResponse,
  rawAssetPathHasTraversal,
  servePanelAsset,
  serveSpaShell,
  unauthorizedHtmlResponse,
} from "./serve";
import type { PanelDeps } from "./services";

export { handlePanelApi, resolveSecretFlags };
export type { PanelDeps } from "./services";

// Panel router (design §8, panel-spa-plan §1/§2, P3). Owns `/panel` (exact)
// and `/panel/*`; `GET /` is a bare 302 to `/panel` with NO Access check
// (it serves no data) so Cloudflare Access can protect only the `panel`
// path and never covers /webhook, /api/daemons/*, /agent-executions/* or
// /health. Returns null for every other path so the Worker/DO can route
// elsewhere — non-panel paths never read from ASSETS.
//
// Order on every owned /panel* request: the single Access verification
// path (verifyAccessJwtDetailed) FIRST, then exactly one of:
// - /panel/api/*  -> JSON API (401 JSON on auth failure, never a redirect);
// - /panel/assets/<file> -> ASSETS file (GET/HEAD only, traversal 404);
// - every other /panel* GET -> the SPA index.html shell.
// Unauthenticated browser requests get a plain 401 page; without a valid
// JWT the shell and assets are never served (Access at the edge handles
// the login flow itself).

export async function handlePanel(request: Request, deps: PanelDeps): Promise<Response | null> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const path = url.pathname;

  const owns =
    path === "/" ||
    path === "/panel" ||
    path.startsWith("/panel/");
  if (!owns) return null;

  const method = request.method.toUpperCase();

  // `GET /` is a bare 302 to `/panel` and is NOT access-checked — it
  // serves no data, and keeping `/` outside Access is what lets Access
  // cover only the `panel` path (webhooks/daemons/MCP stay reachable).
  if (path === "/") {
    if (method !== "GET" && method !== "HEAD") {
      return plainPanelResponse(405, "method not allowed\n", { allow: "GET, HEAD" });
    }
    return new Response(null, { status: 302, headers: { location: "/panel" } });
  }

  const { ctx } = deps;
  const env = deps.env ?? {};
  const fetchFn = deps.fetch ?? deps.fetchFn;

  // 1. Access authentication — the single verification path for the API,
  // the SPA shell and static assets alike.
  const auth = await verifyAccessJwtDetailed(request, {
    teamDomain: env.ACCESS_TEAM_DOMAIN ?? "",
    aud: env.ACCESS_AUD ?? "",
    fetch: fetchFn,
    now: ctx.now,
    env: { DEV_ALLOW_UNAUTHENTICATED: env.DEV_ALLOW_UNAUTHENTICATED },
  });
  const user = auth.user;
  const isApi = path === "/panel/api" || path.startsWith("/panel/api/");
  if (user === null) {
    // Log only the sanitized failure category (never token material).
    ctx.log("warn", "panel.access_auth_failed", { reason: auth.reason, path });
    if (isApi) {
      // §2: API auth failures are 401 JSON, never a redirect or HTML page.
      return jsonResponse(errorBody("unauthorized", "authentication required"), 401);
    }
    return unauthorizedHtmlResponse();
  }

  // 2. JSON API: runs after the Access check above (with the verified
  // email); the API applies its own stricter §2 mutation gate (JSON
  // content type + x-forge-csrf + Origin) and always answers JSON.
  if (isApi) {
    return handlePanelApi(request, { ...deps, email: user.email });
  }

  // 3. Static assets: GET/HEAD only, traversal rejected before ASSETS is
  // touched (both on the raw request target and the decoded segments),
  // missing files are a plain 404 — never the SPA shell.
  if (isPanelAssetPath(path)) {
    const parsed = parsePanelAssetPath(path);
    if (parsed === null || parsed.kind === "invalid" || rawAssetPathHasTraversal(request.url)) {
      return plainPanelResponse(404, "not found\n");
    }
    return servePanelAsset(request, deps.assets, parsed.name);
  }

  // 4. SPA shell: every other extensionless /panel* GET/HEAD serves
  // index.html for client-side routing; other methods are 405. File-like
  // paths (last segment contains a ".") are a plain 404 — they are never
  // shell routes, and this catches traversal collapsed by URL
  // normalization (e.g. /panel/assets/../wrangler.jsonc arriving as
  // /panel/wrangler.jsonc).
  if (looksLikeFilePath(path)) {
    return plainPanelResponse(404, "not found\n");
  }
  return serveSpaShell(request, deps.assets);
}
