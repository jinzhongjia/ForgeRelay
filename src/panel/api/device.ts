import { z } from "zod";
import { parseScopes } from "../../auth/apikeys";
import { checkRateLimit, clientIp } from "../../auth/ratelimit";
import { getAccountById, resetAuthFailures } from "../../auth/setup";
import {
  approveDeviceAuthorization,
  denyDeviceAuthorization,
  findPendingByUserCodeHash,
  hashUserCode,
  normalizeUserCode,
  DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS,
  DEVICE_TOKEN_EXPIRY_SECONDS,
  isAllowedDeviceTokenExpirySeconds,
  type DeviceAuthorizationRow,
} from "../../auth/device";
import { audit } from "../../hub/audit";
import { failAccountAuth, rateLimitedError, verifyAccountTotp } from "./auth";
import { ApiError, jsonResponse, notFound, parseWith, type PanelApiContext } from "./http";

// Device authorization approval (spec §3): the human types the agent's
// user_code into the panel (/panel/device), inspects the requesting
// client, and approves (fresh TOTP required) or denies. Session + CSRF
// are enforced by the panel router before these handlers run; lookup /
// approve / deny share one per-account rate-limit bucket. Raw user
// codes are never stored, audited or logged — only their HMAC is read.

const RATE_LIMIT_PER_MIN = 10;

const lookupSchema = z.strictObject({
  userCode: z.string().min(1).max(64),
});

const approveSchema = z.strictObject({
  userCode: z.string().min(1).max(64),
  totpCode: z.string().min(1).max(64),
  expiresInSeconds: z
    .number()
    .int()
    .refine(isAllowedDeviceTokenExpirySeconds, {
      message: `expiresInSeconds must be one of ${DEVICE_TOKEN_EXPIRY_SECONDS.join(", ")}`,
    })
    .optional(),
});

const denySchema = z.strictObject({
  userCode: z.string().min(1).max(64),
});

function requireSessionAccount(ac: PanelApiContext): { accountId: string; username: string } {
  if (ac.principal.kind !== "session") {
    throw new ApiError(401, "invalid_credentials", "authentication required");
  }
  return { accountId: ac.principal.accountId, username: ac.principal.username };
}

function checkDeviceRateLimit(ac: PanelApiContext, accountId: string): void {
  const rate = checkRateLimit(
    ac.ctx.sql,
    `device_approve:${accountId}`,
    RATE_LIMIT_PER_MIN,
    60_000,
    ac.ctx.now(),
  );
  if (rate.limited) throw rateLimitedError(rate.retryAfterSeconds);
}

function normalizeOrThrow(userCode: string): string {
  const normalized = normalizeUserCode(userCode);
  if (normalized === null) {
    throw new ApiError(400, "invalid_user_code", "user code format is invalid");
  }
  return normalized;
}

async function pendingRowFor(
  ac: PanelApiContext,
  userCode: string,
): Promise<DeviceAuthorizationRow> {
  const normalized = normalizeOrThrow(userCode);
  const hash = await hashUserCode(ac.ctx.secrets.pepper, normalized);
  const row = findPendingByUserCodeHash(ac.ctx.sql, hash, ac.ctx.now());
  if (row === undefined) throw notFound("device authorization not found");
  return row;
}

function auditDevice(
  ac: PanelApiContext,
  username: string,
  action: string,
  row: DeviceAuthorizationRow,
  tokenLifetimeSeconds?: number,
): void {
  audit(ac.ctx, username, action, row.id, {
    clientName: row.client_name,
    scopes: parseScopes(row.scopes),
    ip: clientIp(ac.request),
    ...(tokenLifetimeSeconds === undefined ? {} : { tokenLifetimeSeconds }),
  });
}

export async function handleDeviceLookup(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const { accountId } = requireSessionAccount(ac);
  checkDeviceRateLimit(ac, accountId);
  const input = parseWith(lookupSchema, rawBody);
  const row = await pendingRowFor(ac, input.userCode);
  return jsonResponse({
    clientName: row.client_name,
    scopes: parseScopes(row.scopes),
    clientIp: row.client_ip,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  });
}

export async function handleDeviceApprove(
  ac: PanelApiContext,
  rawBody: unknown,
): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  checkDeviceRateLimit(ac, accountId);
  const input = parseWith(approveSchema, rawBody);
  const tokenLifetimeSeconds = input.expiresInSeconds ?? DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS;
  const row = await pendingRowFor(ac, input.userCode);
  const account = getAccountById(ac.ctx.sql, accountId);
  if (account === undefined) throw notFound("account not found");
  const ip = clientIp(ac.request);
  if (!(await verifyAccountTotp(ac, account, input.totpCode))) {
    failAccountAuth(ac, account, ip, "device.approve_failure");
    throw new ApiError(401, "invalid_totp", "invalid TOTP code");
  }
  const now = ac.ctx.now();
  const approved = ac.ctx.sql.transaction(() =>
    approveDeviceAuthorization(ac.ctx.sql, row.id, accountId, now, tokenLifetimeSeconds),
  );
  if (!approved) throw notFound("device authorization not found");
  resetAuthFailures(ac.ctx.sql, accountId);
  auditDevice(
    ac,
    username,
    "device.approve",
    {
      ...row,
      status: "approved",
      account_id: accountId,
      token_lifetime_seconds: tokenLifetimeSeconds,
    },
    tokenLifetimeSeconds,
  );
  return jsonResponse({ ok: true });
}

export async function handleDeviceDeny(ac: PanelApiContext, rawBody: unknown): Promise<Response> {
  const { accountId, username } = requireSessionAccount(ac);
  checkDeviceRateLimit(ac, accountId);
  const input = parseWith(denySchema, rawBody);
  const row = await pendingRowFor(ac, input.userCode);
  const now = ac.ctx.now();
  const denied = ac.ctx.sql.transaction(() => denyDeviceAuthorization(ac.ctx.sql, row.id, now));
  if (!denied) throw notFound("device authorization not found");
  auditDevice(ac, username, "device.deny", { ...row, status: "denied" });
  return jsonResponse({ ok: true });
}
