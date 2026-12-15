import type { Sql } from "../db/sql";

// Fixed-window rate limits stored IN the Durable Object (rate_limits
// table, docs/auth-plan.md §2) so they survive isolate churn — unlike the
// Worker in-memory limiter, which is only a cheap first line of defence.

export const RATE_WINDOW_MS = 60_000;

export interface RateLimitDecision {
  limited: boolean;
  /** Seconds until the current window resets (only meaningful when limited). */
  retryAfterSeconds: number;
}

interface RateLimitRow {
  window_start: number;
  count: number;
}

/**
 * Count one hit against `key` and report whether it exceeds `limit` within
 * the current fixed window. Every call counts (including rejected ones),
 * so hammering keeps the window busy. Runs in a transaction so concurrent
 * requests in the DO cannot lose an increment.
 */
export function checkRateLimit(
  sql: Sql,
  key: string,
  limit: number,
  windowMs: number,
  nowMs: number,
): RateLimitDecision {
  return sql.transaction<RateLimitDecision>(() => {
    const row = sql.one<RateLimitRow>(
      "SELECT window_start, count FROM rate_limits WHERE key = ?",
      key,
    );
    if (row === undefined || nowMs - row.window_start >= windowMs) {
      sql.run(
        "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) " +
          "ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1",
        key,
        nowMs,
      );
      return { limited: false, retryAfterSeconds: 0 };
    }
    const count = row.count + 1;
    sql.run("UPDATE rate_limits SET count = ? WHERE key = ?", count, key);
    if (count > limit) {
      return {
        limited: true,
        retryAfterSeconds: Math.max(1, Math.ceil((row.window_start + windowMs - nowMs) / 1000)),
      };
    }
    return { limited: false, retryAfterSeconds: 0 };
  });
}

/**
 * Client IP for rate limiting / audit: `cf-connecting-ip` first (the real
 * Cloudflare edge value), then the first x-forwarded-for hop, else
 * "unknown". Never trust anything else.
 */
export function clientIp(request: Request): string {
  const connecting = request.headers.get("cf-connecting-ip");
  if (connecting !== null && connecting.trim() !== "") return connecting.trim().slice(0, 128);
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded !== null && forwarded.trim() !== "") {
    const first = forwarded.split(",")[0]?.trim();
    if (first !== undefined && first !== "") return first.slice(0, 128);
  }
  return "unknown";
}

export function userAgentOf(request: Request): string {
  return (request.headers.get("user-agent") ?? "").slice(0, 256);
}
