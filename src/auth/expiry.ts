// Selectable credential lifetimes (seconds). The server is the authority:
// these are exact allowlists, not ranges, and every request is validated
// against them before any credential is minted or approved.
//
// Account API keys (debug:read): 1h / 8h / 1d / 7d / 30d / 90d, default 30d.
// Device-flow tokens (config:*): 1h / 8h / 1d / 7d / 30d, default 7d;
// 90d is deliberately not allowed for device tokens.

export const API_KEY_EXPIRY_SECONDS = [
  3_600, 28_800, 86_400, 604_800, 2_592_000, 7_776_000,
] as const;
export const API_KEY_DEFAULT_EXPIRY_SECONDS = 2_592_000;

export const DEVICE_TOKEN_EXPIRY_SECONDS = [3_600, 28_800, 86_400, 604_800, 2_592_000] as const;
export const DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS = 604_800;

export function isAllowedApiKeyExpirySeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    (API_KEY_EXPIRY_SECONDS as readonly number[]).includes(value)
  );
}

export function isAllowedDeviceTokenExpirySeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    (DEVICE_TOKEN_EXPIRY_SECONDS as readonly number[]).includes(value)
  );
}

/**
 * Effective device-token lifetime from an approved device_authorizations
 * row. NULL (row approved before migration v18) or any value outside the
 * device allowlist falls back to the 7d default, never longer.
 */
export function effectiveDeviceTokenLifetimeSeconds(value: unknown): number {
  return isAllowedDeviceTokenExpirySeconds(value) ? value : DEVICE_TOKEN_DEFAULT_EXPIRY_SECONDS;
}
