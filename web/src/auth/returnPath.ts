// Return-path handling for the auth gate (docs/auth-plan.md §5, panel-spa-plan
// §2: nothing secret in the URL — a same-origin panel path is not secret).
// After login the SPA returns the user to the page they originally wanted,
// but only when that path is provably a same-origin `/panel/...` path:
// absolute URLs, protocol-relative URLs, backslash tricks and dot-segment
// escapes are all rejected and fall back to the panel root.

const PANEL_PREFIX = "/panel";
const MAX_RETURN_PATH_LENGTH = 2048;

/**
 * Validate a candidate return path. Returns the normalized full panel path
 * (`/panel/...` including any query string, hash dropped) or null when the
 * input is not a safe same-origin panel path.
 */
export function validateReturnPath(input: unknown): string | null {
  if (typeof input !== "string") return null;
  if (input.length === 0 || input.length > MAX_RETURN_PATH_LENGTH) return null;
  // Whitespace, control characters and backslashes never belong in an SPA
  // path and are classic parser-confusion vectors (`/\evil.com`, tabs).
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  if (/[\s\\\u0000-\u001f\u007f]/.test(input)) return null;
  // Must be an absolute panel path: `/panel`, `/panel/...`, `/panel?...`.
  // This alone rejects `//evil.com`, `https://evil.com/x` and `/other`.
  if (!input.startsWith(PANEL_PREFIX)) return null;
  const afterPrefix = input.charAt(PANEL_PREFIX.length);
  if (afterPrefix !== "" && afterPrefix !== "/" && afterPrefix !== "?" && afterPrefix !== "#") {
    return null;
  }

  // Inspect the raw path segments (before `?`/`#`) for dot segments and
  // encoded separators that could smuggle a traversal past the prefix
  // check (`/panel/../x`, `/panel/%2e%2e/x`, `/panel//evil.com`).
  const rawPath = input.split(/[?#]/, 1)[0] ?? "";
  if (rawPath.includes("//")) return null;
  for (const segment of rawPath.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === ".." || decoded === ".") return null;
    if (decoded.includes("/") || decoded.includes("\\")) return null;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
    if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  }

  let url: URL;
  try {
    url = new URL(input, "https://forge-relay.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "https://forge-relay.invalid") return null;
  if (url.pathname !== PANEL_PREFIX && !url.pathname.startsWith(`${PANEL_PREFIX}/`)) return null;
  // Never bounce back into the public auth pages (login loop).
  if (
    url.pathname === `${PANEL_PREFIX}/login` ||
    url.pathname === `${PANEL_PREFIX}/setup` ||
    url.pathname.startsWith(`${PANEL_PREFIX}/login/`) ||
    url.pathname.startsWith(`${PANEL_PREFIX}/setup/`)
  ) {
    return null;
  }
  return `${url.pathname}${url.search}`;
}

/** Strip the `/panel` router base, yielding the internal route path. */
export function internalPathForPanelPath(panelPath: string): string {
  const stripped = panelPath.startsWith(PANEL_PREFIX)
    ? panelPath.slice(PANEL_PREFIX.length)
    : panelPath;
  return stripped === "" ? "/" : stripped;
}

/** Internal route path for a validated panel path (or "/" when invalid). */
export function nextToInternalPath(raw: unknown): string {
  const validated = validateReturnPath(raw);
  return validated === null ? "/" : internalPathForPanelPath(validated);
}

/** Full panel path for an internal route ("/" -> "/panel"). */
export function panelPathForInternal(internalPath: string): string {
  if (internalPath === "" || internalPath === "/") return PANEL_PREFIX;
  return internalPath.startsWith("/")
    ? `${PANEL_PREFIX}${internalPath}`
    : `${PANEL_PREFIX}/${internalPath}`;
}

/**
 * The panel path for the current browser location (pathname may or may not
 * carry the `/panel` base depending on the router integration).
 */
export function panelPathForLocation(pathname: string, search: string): string {
  const path = pathname.startsWith(PANEL_PREFIX) ? pathname : panelPathForInternal(pathname);
  const query = search === "" ? "" : search.startsWith("?") ? search : `?${search}`;
  const candidate = `${path}${query}`;
  return validateReturnPath(candidate) ?? PANEL_PREFIX;
}

/** Internal login route carrying a validated `next` panel path. */
export function loginPathWithNext(panelPath: string | null): string {
  const validated = panelPath === null ? null : validateReturnPath(panelPath);
  return validated === null ? "/login" : `/login?next=${encodeURIComponent(validated)}`;
}
