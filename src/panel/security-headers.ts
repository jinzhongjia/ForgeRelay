// Browser-hardening headers for the panel (docs/panel-spa-plan.md §2).
// One exported helper so the JSON API now, and the HTML shell / static
// assets in P3, all reuse exactly the same header set.
//
// The default cache policy is `no-store` (API responses and the HTML
// shell); P3 passes an immutable policy for content-hashed assets.

export const PANEL_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; " +
  "form-action 'self'; frame-ancestors 'none'; object-src 'none'";

export interface PanelSecurityHeaderOptions {
  /** Overrides the default `cache-control: no-store`. */
  cacheControl?: string;
}

/** The full §2 header set as a plain record suitable for `new Response`. */
export function panelSecurityHeaders(
  options: PanelSecurityHeaderOptions = {},
): Record<string, string> {
  return {
    "content-security-policy": PANEL_CONTENT_SECURITY_POLICY,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "strict-transport-security": "max-age=31536000",
    "cache-control": options.cacheControl ?? "no-store",
  };
}

/** Apply the §2 header set onto an existing Headers instance (in place). */
export function applyPanelSecurityHeaders(
  headers: Headers,
  options: PanelSecurityHeaderOptions = {},
): Headers {
  for (const [name, value] of Object.entries(panelSecurityHeaders(options))) {
    headers.set(name, value);
  }
  return headers;
}
