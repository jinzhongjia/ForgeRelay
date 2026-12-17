import { z } from "zod";
import type { HubContext } from "../hub/context";
import { audit } from "../hub/audit";
import { checkRateLimit, clientIp } from "../auth/ratelimit";
import { insertApiKeyRow, mintApiKey, type ApiKeyScope, type CreatedApiKey } from "../auth/apikeys";
import {
  createDeviceAuthorization,
  deleteDeviceAuthorization,
  deviceRowScopes,
  effectiveDeviceTokenLifetimeSeconds,
  evaluateDevicePoll,
  formatUserCode,
  getDeviceAuthorizationByDeviceCodeHash,
  getDeviceAuthorizationById,
  hashDeviceCode,
  parseDeviceScopes,
  recordDevicePoll,
  validateClientName,
  DEVICE_POLL_INTERVAL_MS,
  type DevicePollDecision,
} from "../auth/device";
import { apiErrorResponse, apiJsonResponse, readBoundedJsonBody } from "./http";

// Public device authorization endpoints (spec §2, RFC 8628 style):
//   POST /api/device/code   -> {device_code, user_code, verification_uri,
//                               expires_in, interval}
//   POST /api/device/token  -> poll; 400 RFC errors or a scoped frk_ token.
// Handled inside HubDO.fetch (never under /panel). Raw device/user codes
// are never stored, logged or audited — only their HMACs (src/auth/device).

const BODY_LIMIT_DEVICE = 4 * 1024;
const CODE_RATE_LIMIT_PER_MIN = 10;
const TOKEN_RATE_LIMIT_PER_MIN = 60;

const codeBodySchema = z.strictObject({
  client_name: z.string().max(512),
  scopes: z.array(z.string()).max(8),
});

const tokenBodySchema = z.strictObject({
  device_code: z.string().min(1).max(512),
});

function verificationUri(ctx: HubContext, request: Request): string {
  const base = ctx.publicUrl.replace(/\/+$/, "");
  if (base !== "") return `${base}/panel/device`;
  try {
    return `${new URL(request.url).origin}/panel/device`;
  } catch {
    return "/panel/device";
  }
}

/** RFC 8628 error body: {error, error_description} with HTTP 400. */
function deviceError(status: number, error: string, description: string): Response {
  return apiJsonResponse({ error, error_description: description }, status);
}

function rateLimitedResponse(retryAfterSeconds: number): Response {
  return apiJsonResponse({ error: "rate_limited" }, 429, {
    "retry-after": String(Math.max(1, retryAfterSeconds)),
  });
}

function hubSecretsUnconfigured(ctx: HubContext): Response | null {
  if (ctx.secrets.pepper !== "") return null;
  return deviceError(503, "hub_secrets_unconfigured", "hub secrets are not configured");
}

type BodyReadOutcome = { ok: true; value: unknown } | { ok: false; response: Response };

async function readDeviceBody(
  request: Request,
  schema: z.ZodType<unknown>,
): Promise<BodyReadOutcome> {
  const read = await readBoundedJsonBody(request, BODY_LIMIT_DEVICE);
  if (read.kind === "wrong_content_type") {
    return {
      ok: false,
      response: deviceError(400, "invalid_request", "request body must be JSON"),
    };
  }
  if (read.kind === "too_large") {
    return {
      ok: false,
      response: deviceError(413, "payload_too_large", "request body is too large"),
    };
  }
  if (read.kind === "invalid_json") {
    return {
      ok: false,
      response: deviceError(400, "invalid_request", "request body must be valid JSON"),
    };
  }
  if (!schema.safeParse(read.value).success) {
    return { ok: false, response: deviceError(400, "invalid_request", "request body is invalid") };
  }
  return { ok: true, value: schema.parse(read.value) as unknown };
}

export async function handleDeviceCode(ctx: HubContext, request: Request): Promise<Response> {
  const secrets = hubSecretsUnconfigured(ctx);
  if (secrets !== null) return secrets;
  const now = ctx.now();
  const ip = clientIp(request);
  const rate = checkRateLimit(ctx.sql, `device_code:${ip}`, CODE_RATE_LIMIT_PER_MIN, 60_000, now);
  if (rate.limited) return rateLimitedResponse(rate.retryAfterSeconds);

  const body = await readDeviceBody(request, codeBodySchema);
  if (!body.ok) return body.response;
  const input = body.value as z.infer<typeof codeBodySchema>;

  const clientName = validateClientName(input.client_name);
  if (clientName === null) {
    return deviceError(400, "invalid_request", "client_name must be 1..64 printable characters");
  }
  const scopes = parseDeviceScopes(input.scopes);
  if (scopes === null) {
    return deviceError(
      400,
      "invalid_request",
      'scopes must be ["config:read"] or ["config:read","config:write"]',
    );
  }

  const created = await createDeviceAuthorization(ctx.sql, {
    pepper: ctx.secrets.pepper,
    nowMs: now,
    uuid: () => ctx.uuid(),
    randomBytes: (n) => ctx.randomBytes(n),
    clientName,
    scopes,
    clientIp: ip,
  });
  if (created.kind === "too_many_pending") {
    return apiJsonResponse({ error: "too_many_pending" }, 429, { "retry-after": "60" });
  }
  // Deliberately NO verification_uri_complete: the user must type the
  // code into the panel manually (anti-phishing, spec §2).
  return apiJsonResponse({
    device_code: created.deviceCode,
    user_code: formatUserCode(created.userCode),
    verification_uri: verificationUri(ctx, request),
    expires_in: 600,
    interval: DEVICE_POLL_INTERVAL_MS / 1000,
  });
}

type TokenOutcome =
  | { kind: "invalid_grant" }
  | { kind: "expired_token" }
  | { kind: "access_denied" }
  | { kind: "slow_down" }
  | { kind: "authorization_pending" }
  | {
      kind: "approved";
      minted: CreatedApiKey;
      scopes: string[];
      expiresInSeconds: number;
    };

export async function handleDeviceToken(ctx: HubContext, request: Request): Promise<Response> {
  const secrets = hubSecretsUnconfigured(ctx);
  if (secrets !== null) return secrets;
  const ip = clientIp(request);
  const rate = checkRateLimit(
    ctx.sql,
    `device_token:${ip}`,
    TOKEN_RATE_LIMIT_PER_MIN,
    60_000,
    ctx.now(),
  );
  if (rate.limited) return rateLimitedResponse(rate.retryAfterSeconds);

  const body = await readDeviceBody(request, tokenBodySchema);
  if (!body.ok) return body.response;
  const input = body.value as z.infer<typeof tokenBodySchema>;

  const pepper = ctx.secrets.pepper;
  const hash = await hashDeviceCode(pepper, input.device_code);
  const peek = getDeviceAuthorizationByDeviceCodeHash(ctx.sql, hash);
  const peekDecision = evaluateDevicePoll(peek, ctx.now());

  // Mint BEFORE the transaction (HMAC is async); the minted key is only
  // inserted — atomically with the device-row delete — when the fresh
  // in-transaction re-read still says "approved". A lost race discards
  // the minted key unreturned, so issuance stays exactly-once.
  let minted: CreatedApiKey | undefined;
  let mintedLifetimeSeconds: number | undefined;
  if (peekDecision.kind === "approved" && peek !== undefined && peek.account_id !== null) {
    const scopes = deviceRowScopes(peek);
    if (scopes.length > 0) {
      const lifetimeSeconds = effectiveDeviceTokenLifetimeSeconds(peek.token_lifetime_seconds);
      mintedLifetimeSeconds = lifetimeSeconds;
      minted = await mintApiKey({
        accountId: peek.account_id,
        name: `device: ${peek.client_name}`,
        expiresInSeconds: lifetimeSeconds,
        nowMs: ctx.now(),
        pepper,
        uuid: () => ctx.uuid(),
        randomBytes: (n) => ctx.randomBytes(n),
        scopes: scopes as ApiKeyScope[],
      });
    }
  }

  const outcome = ctx.sql.transaction((): TokenOutcome => {
    const now = ctx.now();
    const fresh = getDeviceAuthorizationById(ctx.sql, peek?.id ?? "");
    const decision: DevicePollDecision = evaluateDevicePoll(fresh, now);
    switch (decision.kind) {
      case "invalid_grant":
        return { kind: "invalid_grant" };
      case "expired_token":
        deleteDeviceAuthorization(ctx.sql, fresh!.id);
        return { kind: "expired_token" };
      case "access_denied":
        deleteDeviceAuthorization(ctx.sql, fresh!.id);
        return { kind: "access_denied" };
      case "slow_down":
        recordDevicePoll(ctx.sql, fresh!.id, {
          intervalMs: decision.intervalMs,
          lastPollAt: decision.lastPollAt,
        });
        return { kind: "slow_down" };
      case "authorization_pending":
        recordDevicePoll(ctx.sql, fresh!.id, { lastPollAt: decision.lastPollAt });
        return { kind: "authorization_pending" };
      case "approved": {
        if (
          minted === undefined ||
          fresh!.account_id === null ||
          mintedLifetimeSeconds === undefined
        ) {
          return { kind: "invalid_grant" };
        }
        const scopes = deviceRowScopes(fresh!);
        // The freshly re-read row is authoritative. If its lifetime changed
        // between the peek and this transaction, never issue the pre-minted
        // row with the stale expiry: re-anchor it to the fresh lifetime.
        const expiresInSeconds = effectiveDeviceTokenLifetimeSeconds(fresh!.token_lifetime_seconds);
        if (expiresInSeconds !== mintedLifetimeSeconds) {
          minted.row.created_at = now;
          minted.row.expires_at = now + expiresInSeconds * 1000;
        }
        insertApiKeyRow(ctx.sql, minted.row);
        deleteDeviceAuthorization(ctx.sql, fresh!.id);
        // Audit carries the display prefix only — never the token.
        audit(ctx, `token:${minted.row.prefix}`, "device.token_issued", minted.row.id, {
          prefix: minted.row.prefix,
          clientName: fresh!.client_name,
          scopes,
          expiresInSeconds,
          expiresAt: minted.row.expires_at,
          ip,
        });
        return { kind: "approved", minted, scopes, expiresInSeconds };
      }
    }
  });

  switch (outcome.kind) {
    case "approved":
      return apiJsonResponse({
        access_token: outcome.minted.key,
        token_type: "Bearer",
        expires_in: outcome.expiresInSeconds,
        scope: outcome.scopes.join(" "),
      });
    case "authorization_pending":
      return deviceError(400, "authorization_pending", "the user has not completed approval yet");
    case "slow_down":
      return deviceError(
        400,
        "slow_down",
        "poll at most once per interval; the interval has increased",
      );
    case "access_denied":
      return deviceError(400, "access_denied", "the user denied this authorization");
    case "expired_token":
      return deviceError(400, "expired_token", "the device authorization has expired");
    case "invalid_grant":
      return deviceError(400, "invalid_grant", "the device code is unknown or already used");
  }
}

/** Dispatcher for /api/device/{code,token} (POST only). */
export async function handleDeviceRequest(ctx: HubContext, request: Request): Promise<Response> {
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return deviceError(404, "not_found", "route not found");
  }
  if (pathname !== "/api/device/code" && pathname !== "/api/device/token") {
    return deviceError(404, "not_found", "route not found");
  }
  if (request.method.toUpperCase() !== "POST") {
    return apiErrorResponse(405, "method_not_allowed", "method not allowed");
  }
  return pathname === "/api/device/code"
    ? handleDeviceCode(ctx, request)
    : handleDeviceToken(ctx, request);
}
