import { applyPanelSecurityHeaders, panelSecurityHeaders } from "./security-headers";
import type { AssetsFetcher } from "./services";

// SPA static serving for /panel (docs/panel-spa-plan.md §1/§2, P3).
//
// The Worker runs first for every request (`run_worker_first: true`).
// The SPA shell and hashed assets are public (docs/auth-plan.md §5 —
// they contain no data; every data endpoint under /panel/api/* requires
// a session), so this module may touch env.ASSETS for /panel paths:
// - `/panel/assets/<file>` -> the file under web/dist/assets/<file>;
//   GET/HEAD only, traversal rejected, a missing file is a plain 404 —
//   never the SPA shell.
// - every other /panel* GET -> the SPA index.html shell.
// Non-panel paths never reach this module (router.ts returns null), so
// they can never be served from assets.

export const PANEL_ASSETS_PREFIX = "/panel/assets";

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

export function isPanelAssetPath(pathname: string): boolean {
  return pathname === PANEL_ASSETS_PREFIX || pathname.startsWith(`${PANEL_ASSETS_PREFIX}/`);
}

/**
 * True when the last path segment looks like a file name (contains a
 * "."). SPA client routes (devices, config/:projectId, activity/:runId,
 * …) are extensionless, so file-like /panel paths are never shell
 * routes. This also catches traversal collapsed by URL normalization
 * before the Worker sees it — e.g. a literal
 * /panel/assets/../wrangler.jsonc request arrives in workerd/miniflare
 * as /panel/wrangler.jsonc (observed in wrangler dev logs): without this
 * guard it would fall back to the shell instead of a 404.
 */
export function looksLikeFilePath(pathname: string): boolean {
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  return lastSegment.includes(".");
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Extract the raw path from a request URL string WITHOUT WHATWG URL
 * normalization (which would silently collapse dot segments before we
 * can reject them). Returns the path portion (no query/fragment), or
 * "" when the URL has no path component.
 */
export function rawPathnameFromUrl(requestUrl: string): string {
  const schemeEnd = requestUrl.indexOf("://");
  const pathStart = schemeEnd === -1 ? 0 : requestUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "";
  const raw = requestUrl.slice(pathStart);
  const queryStart = raw.search(/[?#]/u);
  return queryStart === -1 ? raw : raw.slice(0, queryStart);
}

/**
 * True when the raw (pre-normalization) /panel/assets/ path contains a
 * dot segment or an encoded separator — e.g. a literal
 * `/panel/assets/../wrangler.jsonc` request target preserved by the
 * runtime. Defense in depth alongside parsePanelAssetPath, which sees
 * the normalized pathname.
 */
export function rawAssetPathHasTraversal(requestUrl: string): boolean {
  const rawPath = rawPathnameFromUrl(requestUrl);
  if (!rawPath.startsWith(`${PANEL_ASSETS_PREFIX}/`) && rawPath !== PANEL_ASSETS_PREFIX) {
    return false;
  }
  for (const segment of rawPath.split("/")) {
    if (segment === "") continue;
    const decoded = decodeSegment(segment);
    if (decoded === null) return true;
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return true;
    }
  }
  return false;
}

export type PanelAssetParse =
  | { kind: "asset"; name: string }
  | { kind: "invalid" }
  | null;

/**
 * Parse `/panel/assets/<file>` against the NORMALIZED pathname.
 * Returns null for non-asset paths, "invalid" for traversal/malformed
 * names (caller answers a plain 404 and never calls ASSETS), or the
 * decoded asset name to serve from web/dist/assets/.
 */
export function parsePanelAssetPath(pathname: string): PanelAssetParse {
  if (!isPanelAssetPath(pathname)) return null;
  const remainder = pathname.slice(PANEL_ASSETS_PREFIX.length).replace(/^\//u, "");
  if (remainder === "") return { kind: "invalid" };
  const decodedSegments: string[] = [];
  for (const segment of remainder.split("/")) {
    const decoded = decodeSegment(segment);
    if (
      decoded === null ||
      decoded === "" ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return { kind: "invalid" };
    }
    decodedSegments.push(decoded);
  }
  return { kind: "asset", name: decodedSegments.join("/") };
}

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

export function contentTypeForAsset(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return CONTENT_TYPES[name.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

/** Plain (JSON-free) response with the §2 headers and `no-store`. */
export function plainPanelResponse(
  status: number,
  text: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...panelSecurityHeaders(),
      ...extraHeaders,
    },
  });
}

function methodAllowed(request: Request): boolean {
  const method = request.method.toUpperCase();
  return method === "GET" || method === "HEAD";
}

function methodNotAllowed(): Response {
  return plainPanelResponse(405, "method not allowed\n", { allow: "GET, HEAD" });
}

function originOf(requestUrl: string): string {
  try {
    return new URL(requestUrl).origin;
  } catch {
    return "http://localhost";
  }
}

/**
 * Serve one built asset (`/panel/assets/<name>` -> ASSETS `/assets/<name>`).
 * Only GET/HEAD; a missing file is a plain 404 (never the SPA shell).
 */
export async function servePanelAsset(
  request: Request,
  assets: AssetsFetcher | undefined,
  assetName: string,
): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  if (assets === undefined) return plainPanelResponse(404, "not found\n");
  const encodedName = assetName.split("/").map(encodeURIComponent).join("/");
  let assetResponse: Response;
  try {
    assetResponse = await assets.fetch(
      new Request(`${originOf(request.url)}/assets/${encodedName}`, {
        method: request.method.toUpperCase(),
      }),
    );
  } catch {
    return plainPanelResponse(404, "not found\n");
  }
  if (assetResponse.status !== 200) {
    return plainPanelResponse(404, "not found\n");
  }
  const headers = new Headers(assetResponse.headers);
  applyPanelSecurityHeaders(headers, { cacheControl: IMMUTABLE_CACHE_CONTROL });
  if (!headers.has("content-type") || headers.get("content-type") === "application/octet-stream") {
    headers.set("content-type", contentTypeForAsset(assetName));
  }
  return new Response(assetResponse.body, { status: 200, headers });
}

/** Serve the SPA shell (index.html) with `cache-control: no-store`. */
export async function serveSpaShell(
  request: Request,
  assets: AssetsFetcher | undefined,
): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  if (assets === undefined) return plainPanelResponse(404, "not found\n");
  let shellResponse: Response;
  try {
    shellResponse = await assets.fetch(
      new Request(`${originOf(request.url)}/index.html`, {
        method: request.method.toUpperCase(),
      }),
    );
  } catch {
    return plainPanelResponse(404, "not found\n");
  }
  if (shellResponse.status !== 200) {
    return plainPanelResponse(404, "not found\n");
  }
  const headers = new Headers(shellResponse.headers);
  applyPanelSecurityHeaders(headers);
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(shellResponse.body, { status: 200, headers });
}

