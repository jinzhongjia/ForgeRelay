import { handlePanelApi, resolveSecretFlags } from "./api/router";
import {
  isPanelAssetPath,
  looksLikeFilePath,
  parsePanelAssetPath,
  plainPanelResponse,
  rawAssetPathHasTraversal,
  servePanelAsset,
  serveSpaShell,
} from "./serve";
import type { PanelDeps } from "./services";

export { handlePanelApi, resolveSecretFlags };
export type { PanelDeps } from "./services";

// Panel router (design §8, panel-spa-plan §1/§2, auth-plan §5). Owns
// `/panel` (exact) and `/panel/*`; `GET /` is a bare 302 to `/panel`.
// Returns null for every other path so the Worker/DO can route elsewhere
// — non-panel paths never read from ASSETS.
//
// Cloudflare Access is gone (auth-plan §1): the SPA shell and hashed
// assets under /panel are PUBLIC (they contain no data — the SPA shows
// the login/setup page when /panel/api/auth/me answers 401). All data
// stays behind the session/API-key auth that handlePanelApi enforces for
// /panel/api/*; the shell/assets are served with no authentication check.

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

  // `GET /` is a bare 302 to `/panel`; it serves no data.
  if (path === "/") {
    if (method !== "GET" && method !== "HEAD") {
      return plainPanelResponse(405, "method not allowed\n", { allow: "GET, HEAD" });
    }
    return new Response(null, { status: 302, headers: { location: "/panel" } });
  }

  // 1. JSON API: handlePanelApi resolves the session/API-key principal
  // itself, enforces the §5 authorization model, then the §2 mutation
  // CSRF gate inside dispatch. It always answers JSON (401 never a
  // redirect or HTML page).
  const isApi = path === "/panel/api" || path.startsWith("/panel/api/");
  if (isApi) {
    return handlePanelApi(request, deps);
  }

  // 2. Static assets: GET/HEAD only, traversal rejected before ASSETS is
  // touched (both on the raw request target and the decoded segments),
  // missing files are a plain 404 — never the SPA shell.
  if (isPanelAssetPath(path)) {
    const parsed = parsePanelAssetPath(path);
    if (parsed === null || parsed.kind === "invalid" || rawAssetPathHasTraversal(request.url)) {
      return plainPanelResponse(404, "not found\n");
    }
    return servePanelAsset(request, deps.assets, parsed.name);
  }

  // 3. SPA shell: every other extensionless /panel* GET/HEAD serves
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
