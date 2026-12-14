import type { Env } from "./env";
import { verifyGitHubWebhook } from "./github/webhook";

// Worker entry (design §2): stateless routing only. GitHub webhook HMAC
// verification happens HERE, before the request touches the Durable Object
// (design I1); everything else is forwarded to the single HubDO instance.

export { HubDO } from "./hub/durable-object";

// ---------------------------------------------------------------------------
// Best-effort per-IP fixed-window rate limiting (F11)
//
// An in-memory Map in this Worker isolate: counters reset whenever the
// isolate is evicted and are not shared across isolates/colos, so this is
// only a cheap first line of defence. THE real control is Cloudflare WAF
// rate limiting rules in front of the Worker (see README §4: POST
// /api/daemons/enroll 10/min/IP, /api/daemons/socket 30/min/IP).
// ---------------------------------------------------------------------------

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

/** POST /api/daemons/enroll — pairing attempts. */
export const ENROLL_RATE_LIMIT: RateLimitRule = { limit: 10, windowMs: 60_000 };
/** /api/daemons/socket — WebSocket/auth attempts. */
export const SOCKET_RATE_LIMIT: RateLimitRule = { limit: 30, windowMs: 60_000 };

interface WindowState {
  windowStart: number;
  count: number;
}

const rateWindows = new Map<string, WindowState>();

/** Test helper: drop all limiter state. Not used in production paths. */
export function __resetWorkerRateLimitsForTests(): void {
  rateWindows.clear();
}

function clientIp(request: Request): string {
  const connecting = request.headers.get("cf-connecting-ip");
  if (connecting !== null && connecting.trim() !== "") return connecting.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded !== null && forwarded.trim() !== "") {
    const first = forwarded.split(",")[0]?.trim();
    if (first !== undefined && first !== "") return first;
  }
  return "unknown";
}

/**
 * Fixed-window check. Returns null when the request is allowed, or the
 * Retry-After seconds when it exceeds `rule.limit` within the window.
 * Counts every call (allowed or not), so hammering keeps the window busy.
 */
export function checkRateLimit(
  key: string,
  rule: RateLimitRule,
  nowMs: number,
): number | null {
  let state = rateWindows.get(key);
  if (state === undefined || nowMs - state.windowStart >= rule.windowMs) {
    state = { windowStart: nowMs, count: 0 };
    rateWindows.set(key, state);
    // Opportunistic sweep so the map cannot grow without bound.
    if (rateWindows.size > 10_000) {
      for (const [candidate, value] of rateWindows) {
        if (nowMs - value.windowStart >= rule.windowMs) rateWindows.delete(candidate);
      }
    }
  }
  state.count += 1;
  if (state.count > rule.limit) {
    return Math.max(1, Math.ceil((state.windowStart + rule.windowMs - nowMs) / 1000));
  }
  return null;
}

function rateLimited(retryAfterSeconds: number): Response {
  return Response.json(
    { error: "rate_limited" },
    { status: 429, headers: { "retry-after": String(retryAfterSeconds) } },
  );
}

/** Secret names reported (booleans only) by /health — never values. */
export const REQUIRED_SECRET_NAMES = [
  "WEBHOOK_SECRET",
  "PEPPER",
  "COMPLETION_SECRET",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
] as const;

export function healthPayload(
  env: Partial<Record<(typeof REQUIRED_SECRET_NAMES)[number], string | undefined>>,
): { ok: boolean; secrets: Record<string, boolean> } {
  const secrets: Record<string, boolean> = {};
  let ok = true;
  for (const name of REQUIRED_SECRET_NAMES) {
    const value = env[name];
    const isSet = value !== undefined && value !== "";
    secrets[name] = isSet;
    if (!isSet) ok = false;
  }
  return { ok, secrets };
}

const worker: ExportedHandler<Env> = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      // Fix 10: 200 only when every required secret is set; booleans only.
      const payload = healthPayload(env);
      return Response.json(payload, { status: payload.ok ? 200 : 503 });
    }

    // F11: per-IP fixed-window limits, checked before the DO is touched.
    const nowMs = Date.now();
    if (
      (url.pathname === "/api/daemons/enroll" ||
        url.pathname === "/api/v1/daemons/enrollment-tokens") &&
      request.method === "POST"
    ) {
      const retryAfter = checkRateLimit(
        `enroll:${clientIp(request)}`,
        ENROLL_RATE_LIMIT,
        nowMs,
      );
      if (retryAfter !== null) return rateLimited(retryAfter);
    } else if (url.pathname === "/api/daemons/socket") {
      const retryAfter = checkRateLimit(
        `socket:${clientIp(request)}`,
        SOCKET_RATE_LIMIT,
        nowMs,
      );
      if (retryAfter !== null) return rateLimited(retryAfter);
    }

    const stub = env.HUB.getByName("hub");

    if (url.pathname === "/webhook") {
      if (request.method !== "POST") {
        return Response.json({ ok: false, reason: "method_not_allowed" }, { status: 405 });
      }
      const verified = await verifyGitHubWebhook(request, env.WEBHOOK_SECRET);
      if (!verified.ok) {
        return Response.json(
          { ok: false, reason: verified.reason },
          { status: verified.status },
        );
      }
      try {
        const result = await stub.ingest({
          deliveryId: verified.deliveryId,
          eventName: verified.eventName,
          signatureHash: verified.signatureHash,
          payload: verified.payload,
        });
        return Response.json({ ok: true, status: result.status }, { status: 200 });
      } catch (error) {
        // The receipt was not committed: answer 500 so GitHub marks the
        // delivery failed; the */10 cron reconciliation redelivers it (§6).
        console.log(
          JSON.stringify({
            level: "error",
            event: "worker.ingest_failed",
            deliveryId: verified.deliveryId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return Response.json({ ok: false, error: "ingest_failed" }, { status: 500 });
      }
    }

    return stub.fetch(request);
  },

  async scheduled(_controller, env) {
    // Cron backstop (§6): just re-arm the DO alarm (and bootstrap
    // next_reconcile_at if it is missing).
    const stub = env.HUB.getByName("hub");
    await stub.reconcile();
  },
};

export default worker;
