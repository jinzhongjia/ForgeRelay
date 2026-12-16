import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../helpers";
import {
  concretize,
  makeFormalClient,
  makePrincipals,
  parseRouterRoutes,
  PRINCIPAL_NAMES,
  type Principal,
} from "../helpers";

// L4.1 — Authorization table (docs/security/formal-plan.md L4; spec:
// docs/auth-plan.md §5 + docs/panel-spa-plan.md §2).
//
// The route list is PARSED from src/panel/api/router.ts dispatch() (see
// parseRouterRoutes) and must match the spec table below exactly — a new
// route fails this suite until it is classified here. Every parsed route
// is crossed with every principal state and every method; mutations are
// additionally crossed with every CSRF variant. The expected status is
// computed by the §5 decision procedure mirroring the router's order:
//   1. any Authorization header that is not a valid debug:read API key on
//      a GET /panel/api/debug/* route is a hard 401 (even on public
//      routes, even alongside a valid session cookie);
//   2. the §5 gate (public auth routes pass anonymously; debug accepts a
//      session; everything else needs a session) — invalid/expired/
//      revoked/MFA-only/malformed session cookies resolve to anonymous;
//   3. method check (405) BEFORE the CSRF gate;
//   4. mutation CSRF gate (403): application/json + x-forge-csrf: 1 +
//      Origin == PUBLIC_URL (or Sec-Fetch-Site: same-origin);
//   5. handler outcome with an empty {} body, per route (`allow` below).
// GET requests collapse the CSRF dimension (no gate applies); POST-ok is
// always exercised LAST within a principal so handler side effects
// (logout, revoke-others) cannot poison earlier cells. A fresh context
// per route isolates rate-limit counters; distinct IPs per principal
// isolate the per-IP limits within a route.

type Access = "public" | "publicMe" | "debug" | "session";

interface RouteSpec {
  access: Access;
  methods: string[];
  /** Exact statuses acceptable once gate+method+CSRF all pass ({} body). */
  allow: number[];
}

const SPEC: Record<string, RouteSpec> = {
  "/panel/api/me": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/auth/me": { access: "publicMe", methods: ["GET"], allow: [200] },
  "/panel/api/auth/setup/start": { access: "public", methods: ["POST"], allow: [404] },
  "/panel/api/auth/setup/finish": { access: "public", methods: ["POST"], allow: [404] },
  "/panel/api/auth/login": { access: "public", methods: ["POST"], allow: [400] },
  "/panel/api/auth/mfa": { access: "public", methods: ["POST"], allow: [400] },
  "/panel/api/auth/reset": { access: "public", methods: ["POST"], allow: [400] },
  "/panel/api/auth/logout": { access: "session", methods: ["POST"], allow: [200] },
  "/panel/api/account/sessions": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/account/sessions/revoke-others": {
    access: "session",
    methods: ["POST"],
    allow: [200],
  },
  "/panel/api/account/sessions/:sessionOrKeyId/revoke": {
    access: "session",
    methods: ["POST"],
    allow: [404],
  },
  "/panel/api/account/password": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/account/recovery-codes/regenerate": {
    access: "session",
    methods: ["POST"],
    allow: [400],
  },
  "/panel/api/account/totp/reset/start": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/account/totp/reset/confirm": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/account/api-keys": { access: "session", methods: ["GET", "POST"], allow: [200, 400] },
  "/panel/api/account/api-keys/:sessionOrKeyId/revoke": {
    access: "session",
    methods: ["POST"],
    allow: [404],
  },
  "/panel/api/device/lookup": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/device/approve": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/device/deny": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/debug/tables": { access: "debug", methods: ["GET"], allow: [200] },
  // Bare snapshot (no ?table=) is a handler-level 404 once authorized.
  "/panel/api/debug/snapshot": { access: "debug", methods: ["GET"], allow: [404] },
  "/panel/api/overview": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/devices": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/devices/pairing-keys": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/devices/:deviceId/execute": { access: "session", methods: ["POST"], allow: [404] },
  "/panel/api/devices/:deviceId/max-concurrent": {
    access: "session",
    methods: ["POST"],
    allow: [404],
  },
  "/panel/api/devices/:deviceId/rename": { access: "session", methods: ["POST"], allow: [404] },
  "/panel/api/devices/:deviceId/revoke": { access: "session", methods: ["POST"], allow: [404] },
  "/panel/api/devices/:deviceId/queue": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/devices/:deviceId/projects": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/devices/:deviceId/providers": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/devices/:deviceId/providers/refresh": {
    access: "session",
    methods: ["POST"],
    allow: [404],
  },
  "/panel/api/runs": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/runs/:runId/cancel": { access: "session", methods: ["POST"], allow: [200] },
  "/panel/api/runs/:runId": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/github": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/github/sync": { access: "session", methods: ["POST"], allow: [200] },
  "/panel/api/github/repositories/:installationId/:repositoryId/enabled": {
    access: "session",
    methods: ["POST"],
    allow: [400],
  },
  "/panel/api/receipts": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/receipts/:receiptId/replay": { access: "session", methods: ["POST"], allow: [200] },
  "/panel/api/receipts/:receiptId": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/configs": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/configs/starter": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/configs/validate": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/configs/save": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/configs/generate": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/configs/:projectId": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/configs/:projectId/activate": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/configs/:projectId/export": { access: "session", methods: ["GET"], allow: [404] },
  "/panel/api/configs/:projectId/diff": { access: "session", methods: ["GET"], allow: [400] },
  "/panel/api/configs/:projectId/revisions/:version": {
    access: "session",
    methods: ["GET"],
    allow: [404],
  },
  "/panel/api/partials": { access: "session", methods: ["GET"], allow: [200] },
  // GET missing -> 404; PUT {} -> 400 (schema); DELETE missing -> 404;
  // POST without ?restore -> 405 (restore itself needs ?restore + a
  // {version, baseVersion} body, so {} can never reach it here).
  "/panel/api/partials/:partialPath": {
    access: "session",
    methods: ["DELETE", "GET", "POST", "PUT"],
    allow: [400, 404, 405],
  },
  "/panel/api/simulate": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/inbox": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/webhooks": { access: "session", methods: ["GET", "POST"], allow: [200, 400] },
  "/panel/api/webhooks/:endpointId/rotate": { access: "session", methods: ["POST"], allow: [404] },
  "/panel/api/webhooks/:endpointId/enabled": { access: "session", methods: ["POST"], allow: [400] },
  "/panel/api/webhooks/:endpointId": { access: "session", methods: ["DELETE"], allow: [404] },
  "/panel/api/system": { access: "session", methods: ["GET"], allow: [200] },
  "/panel/api/audit": { access: "session", methods: ["GET"], allow: [200] },
};

const CSRF_VARIANTS = [
  "ok",
  "missingHeader",
  "crossOrigin",
  "noOrigin",
  "formUrlEncoded",
  "textPlain",
] as const;
type CsrfVariant = (typeof CSRF_VARIANTS)[number];

/** §5 decision procedure (see header). Returns the exact expected status set. */
function expectedStatuses(
  spec: RouteSpec,
  principal: Principal,
  method: string,
  csrf: CsrfVariant | "none",
): number[] {
  const hasBearer = principal.authorization !== undefined;
  if (hasBearer) {
    if (spec.access === "debug" && method === "GET" && principal.category === "bearerValid") {
      return spec.allow;
    }
    return [401];
  }
  const isSession = principal.category === "session";
  switch (spec.access) {
    case "public": {
      // isPublicAuthRoute is method-specific: a wrong-method call to a
      // public POST endpoint is NOT public, so the §5 gate demands a
      // session (401 anonymous / 405 once past the gate).
      if (!spec.methods.includes(method)) return isSession ? [405] : [401];
      if (method !== "GET" && csrf !== "ok") return [403];
      return spec.allow;
    }
    case "publicMe": {
      if (method === "GET") return isSession ? [200] : [401];
      return isSession ? [405] : [401];
    }
    case "debug": {
      if (!isSession) return [401];
      if (!spec.methods.includes(method)) return [405];
      return spec.allow;
    }
    case "session": {
      if (!isSession) return [401];
      if (!spec.methods.includes(method)) return [405];
      if (method !== "GET" && csrf !== "ok") return [403];
      return spec.allow;
    }
  }
}

function csrfOptions(variant: CsrfVariant): {
  csrf?: boolean;
  contentType?: string;
  origin?: string | null;
} {
  switch (variant) {
    case "ok":
      return {};
    case "missingHeader":
      return { csrf: false };
    case "crossOrigin":
      return { origin: "https://evil.example" };
    case "noOrigin":
      return { origin: null };
    case "formUrlEncoded":
      return { contentType: "application/x-www-form-urlencoded" };
    case "textPlain":
      return { contentType: "text/plain" };
  }
}

describe("L4 authorization table", () => {
  it("parsed router routes match the spec table exactly (new routes must be classified)", () => {
    const parsed = parseRouterRoutes();
    const parsedByTemplate = new Map(parsed.map((r) => [r.template, r.methods]));
    const missing = parsed.filter((r) => SPEC[r.template] === undefined).map((r) => r.template);
    const extra = Object.keys(SPEC).filter((t) => !parsedByTemplate.has(t));
    expect(missing, "routes parsed from router.ts but missing from spec table").toEqual([]);
    expect(extra, "spec entries with no parsed route").toEqual([]);
    for (const route of parsed) {
      expect([...(SPEC[route.template] as RouteSpec).methods].sort(), route.template).toEqual(
        route.methods,
      );
    }
  });

  it("every route × principal × method × CSRF cell matches the §5 spec", async () => {
    const started = Date.now();
    const parsed = parseRouterRoutes();
    const mismatches: string[] = [];
    let cells = 0;

    for (const route of parsed) {
      const spec = SPEC[route.template] as RouteSpec;
      const ctx = makeTestContext();
      const client = makeFormalClient(ctx);
      const { principals } = await makePrincipals(client, ctx);
      const path = concretize(route.template);

      // Order per principal: GET, then PUT/DELETE/PATCH (all CSRF variants),
      // then POST with bad variants first and the ok variant LAST so
      // handler side effects (logout) cannot poison earlier cells.
      interface Cell {
        method: string;
        csrf: CsrfVariant | "none";
      }
      const cellsForPrincipal: Cell[] = [{ method: "GET", csrf: "none" }];
      for (const method of ["PUT", "DELETE", "PATCH"]) {
        for (const csrf of CSRF_VARIANTS) cellsForPrincipal.push({ method, csrf });
      }
      for (const csrf of CSRF_VARIANTS) {
        if (csrf !== "ok") cellsForPrincipal.push({ method: "POST", csrf });
      }
      cellsForPrincipal.push({ method: "POST", csrf: "ok" });

      for (const name of PRINCIPAL_NAMES) {
        const principal = principals[name];
        for (const cell of cellsForPrincipal) {
          const expected = expectedStatuses(spec, principal, cell.method, cell.csrf);
          const res = await client.request(
            cell.method,
            path,
            {},
            {
              cookie: principal.cookie ?? null,
              authorization: principal.authorization ?? null,
              ip: principal.ip,
              ...(cell.method !== "GET" ? csrfOptions(cell.csrf as CsrfVariant) : {}),
            },
          );
          await res.text();
          cells += 1;
          if (!expected.includes(res.status)) {
            mismatches.push(
              `${route.template} ${name} ${cell.method}/${cell.csrf}: got ${res.status}, expected ${expected.join("|")}`,
            );
          }
        }
      }
    }

    const elapsed = Date.now() - started;
    console.log(
      `[L4 authz] routes=${parsed.length} principals=${PRINCIPAL_NAMES.length} cells=${cells} elapsedMs=${elapsed}`,
    );
    expect(cells).toBe(parsed.length * PRINCIPAL_NAMES.length * 25);
    if (mismatches.length > 0) {
      console.log(
        `[L4 authz] ${mismatches.length} mismatches:\n${mismatches.slice(0, 60).join("\n")}`,
      );
    }
    expect(mismatches).toEqual([]);
  }, 300_000);
});
