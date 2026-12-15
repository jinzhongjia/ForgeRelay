// CSRF origin check for the panel (docs/auth-plan.md §5, panel-spa-plan §2).
//
// Cloudflare Access verification used to live here; it was removed entirely
// (docs/auth-plan.md §1) — authentication is now the session/API-key model
// in src/auth/* enforced by src/panel/api/router.ts. What remains is the
// mutation Origin check, shared by every POST under /panel/api/*.

export type NowOption = (() => number) | number | undefined;

export function resolveNow(now: NowOption): number {
  if (typeof now === "function") return now();
  if (typeof now === "number") return now;
  return Date.now();
}

/**
 * CSRF check for state-changing panel requests (design §4.2): safe methods
 * always pass; for non-GET requests the Origin header must equal the public
 * URL's origin, or — when Origin is absent — Sec-Fetch-Site must be
 * "same-origin". Anything else is rejected. (The full mutation gate —
 * JSON content type + `x-forge-csrf: 1` + this check — lives in
 * src/panel/api/http.ts.)
 */
export function checkCsrf(request: Request, publicUrl: string): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return true;

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(publicUrl).origin;
  } catch {
    try {
      expectedOrigin = new URL(request.url).origin;
    } catch {
      return false;
    }
  }

  const origin = request.headers.get("Origin");
  if (origin !== null && origin.trim() !== "") {
    try {
      return new URL(origin).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}
