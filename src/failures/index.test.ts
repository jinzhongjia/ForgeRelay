import { describe, expect, it } from "vitest";
import {
  UpstreamFailure,
  classifyFailure,
  classifyHttpStatus,
  failureReference,
  mergeRetryTiming,
  parseRateLimitRemainingHeader,
  parseRateLimitResetHeader,
  parseRetryAfterHeader,
  reportFailure,
  retryAdvice,
  retryDelayMs,
  withReference,
  type FailureKind,
} from "./index";

const HTTP_DATE = "Wed, 21 Oct 2099 07:28:00 GMT";
const HTTP_DATE_MS = Date.parse(HTTP_DATE);

describe("failure classification table", () => {
  it.each([
    [429, "rateLimited"],
    [401, "authentication"],
    [403, "forbidden"],
    [404, "notFound"],
    [410, "notFound"],
    [409, "conflict"],
    [400, "validation"],
    [422, "validation"],
    [499, "validation"],
    [500, "upstreamUnavailable"],
    [502, "upstreamUnavailable"],
    [503, "upstreamUnavailable"],
    [599, "upstreamUnavailable"],
  ] as const)("status %i is %s", (status, expected) => {
    expect(classifyHttpStatus(status)).toBe(expected);
    expect(classifyFailure(new Error("boom"), status)).toBe(expected);
    expect(classifyFailure(Object.assign(new Error("boom"), { status }))).toBe(expected);
  });

  it.each([
    ["rateLimited", { code: "rateLimited" }],
    ["network", { code: "ENOTFOUND" }],
    ["timeout", { code: "ETIMEDOUT" }],
    ["upstreamUnavailable", { code: "upstreamUnavailable" }],
    ["authentication", { code: "unauthorized" }],
    ["forbidden", { code: "forbidden" }],
    ["notFound", { code: "not_found" }],
    ["conflict", { code: "conflict" }],
    ["validation", { code: "invalid_request" }],
    ["internal", {}],
  ] as const)("kind %s is classified from stable error properties", (expected, properties) => {
    expect(classifyFailure(Object.assign(new Error("boom"), properties))).toBe(expected);
  });

  it("prefers an explicit UpstreamFailure kind and classifies nested transport causes", () => {
    expect(classifyFailure(new UpstreamFailure("limited", "rateLimited"))).toBe("rateLimited");
    const cause = Object.assign(new Error("connect"), { code: "ECONNRESET" });
    expect(classifyFailure(new TypeError("fetch failed", { cause }))).toBe("network");
    const timeoutCause = Object.assign(new Error("timed out"), { code: "UND_ERR_HEADERS_TIMEOUT" });
    expect(classifyFailure(new TypeError("fetch failed", { cause: timeoutCause }))).toBe("timeout");
    expect(classifyFailure(new DOMException("timeout", "TimeoutError"))).toBe("timeout");
    expect(classifyFailure(new Error("plain"))).toBe("internal");
  });

  it("hostile error objects fall back to internal rather than throwing", () => {
    const hostile = {};
    Object.defineProperty(hostile, "kind", {
      get() {
        throw new Error("bad getter");
      },
    });
    expect(classifyFailure(hostile)).toBe("internal");
  });
});

describe("retry timing parsing", () => {
  it("parses Retry-After delta seconds", () => {
    expect(parseRetryAfterHeader("120")).toEqual({ retryAfterMs: 120_000 });
    expect(parseRetryAfterHeader(" 0 ")).toEqual({ retryAfterMs: 0 });
  });

  it("parses Retry-After HTTP dates as absolute epoch milliseconds", () => {
    expect(parseRetryAfterHeader(HTTP_DATE)).toEqual({ retryAtMs: HTTP_DATE_MS });
    expect(parseRetryAfterHeader("Sunday, 06-Nov-94 08:49:37 GMT", Date.UTC(2026, 0, 1))).toEqual({
      retryAtMs: Date.UTC(1994, 10, 6, 8, 49, 37),
    });
    expect(parseRetryAfterHeader("Sun Nov  6 08:49:37 1994")).toEqual({
      retryAtMs: Date.UTC(1994, 10, 6, 8, 49, 37),
    });
  });

  it.each([
    "",
    "later",
    "-1",
    "1.5",
    "999999999999999999999",
    "not a date",
    "Thu, 21 Oct 2099 07:28:00 GMT", // weekday inconsistent with the date
    "Wed, 30 Feb 2099 07:28:00 GMT",
    "Wed, 21 Oct 2099 24:00:00 GMT",
    "Wed, 21 Oct 2099 07:60:00 GMT",
  ])("rejects invalid Retry-After value %j without NaN", (value) => {
    const parsed = parseRetryAfterHeader(value);
    expect(parsed).toEqual({});
  });

  it("parses rate-limit reset epoch seconds and remaining counts", () => {
    expect(parseRateLimitResetHeader("1893456000")).toBe(1_893_456_000_000);
    expect(parseRateLimitResetHeader("invalid")).toBeUndefined();
    expect(parseRateLimitResetHeader("-1")).toBeUndefined();
    expect(parseRateLimitRemainingHeader("0")).toBe(0);
    expect(parseRateLimitRemainingHeader("42")).toBe(42);
    expect(parseRateLimitRemainingHeader("-1")).toBeUndefined();
    expect(parseRateLimitRemainingHeader("1.5")).toBeUndefined();
  });

  it("merges independent lower bounds by maximum and ignores invalid metadata", () => {
    expect(
      mergeRetryTiming(
        { retryAfterMs: 1_000, retryAtMs: 10_000 },
        { retryAfterMs: 5_000, retryAtMs: 8_000 },
      ),
    ).toEqual({ retryAfterMs: 5_000, retryAtMs: 10_000 });
    expect(mergeRetryTiming({ retryAfterMs: -1, retryAtMs: 1.5 })).toEqual({});
  });
});

describe("retryAdvice", () => {
  it.each([["authentication"], ["forbidden"], ["notFound"], ["conflict"], ["validation"]] as const)(
    "permanent kind %s is not retryable",
    (kind) => {
      expect(retryAdvice(new UpstreamFailure("no", kind), 1_000)).toEqual({ retryable: false });
    },
  );

  it.each([
    ["rateLimited"],
    ["network"],
    ["timeout"],
    ["upstreamUnavailable"],
    ["internal"],
  ] as const)("transient kind %s is retryable", (kind) => {
    expect(retryAdvice(new UpstreamFailure("yes", kind), 1_000)).toEqual({
      retryable: true,
      retryAfterMs: 0,
    });
  });

  it("uses the maximum of relative and absolute lower bounds", () => {
    const error = new UpstreamFailure("limited", "rateLimited", {
      retryAfterMs: 5_000,
      retryAtMs: 10_000,
    });
    expect(retryAdvice(error, 7_000)).toEqual({ retryable: true, retryAfterMs: 5_000 });
    expect(retryAdvice(error, 1_000)).toEqual({ retryable: true, retryAfterMs: 9_000 });
  });

  it("collects retry metadata through a wrapped cause chain", () => {
    const cause = new UpstreamFailure("limited", "rateLimited", {
      retryAfterMs: 60_000,
      retryAtMs: 70_000,
    });
    const wrapped = new Error("outer wrapper", { cause });
    expect(classifyFailure(wrapped)).toBe("rateLimited");
    expect(retryAdvice(wrapped, 5_000)).toEqual({ retryable: true, retryAfterMs: 65_000 });

    const outer = new UpstreamFailure("outer", "network", {
      retryAfterMs: 2_000,
      cause: new UpstreamFailure("inner", "rateLimited", { retryAfterMs: 9_000 }),
    });
    expect(retryAdvice(outer, 1_000)).toEqual({ retryable: true, retryAfterMs: 9_000 });
  });

  it("cause cycles do not loop or duplicate retry constraints", () => {
    const first = new UpstreamFailure("first", "rateLimited", { retryAfterMs: 4_000 });
    const second = new UpstreamFailure("second", "rateLimited", {
      retryAfterMs: 8_000,
      cause: first,
    });
    Object.defineProperty(first, "cause", { value: second, configurable: true });
    expect(retryAdvice(first, 1_000)).toEqual({ retryable: true, retryAfterMs: 8_000 });
  });

  it("expired or invalid timing never yields a negative number or NaN", () => {
    const expired = new UpstreamFailure("limited", "rateLimited", { retryAtMs: 1_000 });
    expect(retryAdvice(expired, 2_000)).toEqual({ retryable: true, retryAfterMs: 0 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(retryDelayMs({ retryAfterMs: bad, retryAtMs: bad }, 1_000)).toBe(0);
    }
    const advice = retryAdvice(expired, Number.NaN);
    expect(advice).toEqual({ retryable: true, retryAfterMs: 1_000 });
    if (advice.retryable) {
      expect(Number.isNaN(advice.retryAfterMs)).toBe(false);
      expect(advice.retryAfterMs).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("failure reporting and references", () => {
  it("withReference appends the actionable correlation instruction", () => {
    expect(withReference("Output delivery failed.", "abc123")).toBe(
      "Output delivery failed. If it happens again, quote reference abc123 when reporting it.",
    );
    expect(withReference("internal error", "abc123")).toBe(
      "internal error. If it happens again, quote reference abc123 when reporting it.",
    );
  });

  it("failureReference uses injected randomness as hex", () => {
    expect(failureReference(() => new Uint8Array([0, 1, 16, 127, 128, 200, 254, 255]))).toBe(
      "0001107f80c8feff",
    );
  });

  it("reportFailure writes one structured redacted record without stack text", () => {
    const records: Array<{
      level: string;
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
    const token = "ghp_0123456789abcdefABCDEF0123";
    const error = new Error(`token ${token} rejected`);
    error.stack = `Error: token ${token}\n    at secret-frame`;
    const report = reportFailure(error, {
      log: (level, event, fields) => records.push({ level, event, fields }),
      event: "test.failure",
      reference: "ref-1",
      fields: { operation: "test" },
    });
    expect(report).toEqual({ kind: "internal", reference: "ref-1" });
    expect(records).toHaveLength(1);
    const serialized = JSON.stringify(records[0]);
    expect(serialized).toContain('"failureKind":"internal"');
    expect(serialized).toContain('"reference":"ref-1"');
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("secret-frame");
    expect(serialized).not.toContain("stack-secret-line");
    expect(records[0]?.fields?.["error"]).toBe("Error: token *** rejected");
  });

  it("permanent failures are warnings and transient failures are errors", () => {
    const levels: string[] = [];
    const log = (level: string): void => {
      levels.push(level);
    };
    for (const kind of [
      "authentication",
      "forbidden",
      "notFound",
      "conflict",
      "validation",
      "rateLimited",
      "network",
      "timeout",
      "upstreamUnavailable",
      "internal",
    ] as FailureKind[]) {
      reportFailure(new UpstreamFailure("x", kind), {
        log,
        event: "test.failure",
        reference: "ref",
      });
    }
    expect(levels).toEqual([
      "warn",
      "warn",
      "warn",
      "warn",
      "warn",
      "error",
      "error",
      "error",
      "error",
      "error",
    ]);
  });
});
