import { timingSafeEqual } from "../security/crypto";

// TOTP (RFC 6238, docs/auth-plan.md §3): HMAC-SHA1, 6 digits, 30 s step,
// accept ±1 step, reject any counter <= totp_last_counter (replay).
// Secrets are 20 random bytes, shown to the user as base32 (the otpauth
// convention) and stored encrypted with the pepper-derived AES-GCM helper.

export const TOTP_STEP_MS = 30_000;
export const TOTP_DIGITS = 6;
export const TOTP_SECRET_BYTES = 20;
export const TOTP_ISSUER = "ForgeRelay";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >> bits) & 0x1f];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  return out;
}

/** Decode base32 (case/separators tolerant, padding optional). Throws on bad input. */
export function base32Decode(text: string): Uint8Array {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    const value = BASE32_ALPHABET.indexOf(ch);
    if (value === -1) throw new Error("invalid base32 character");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

export function generateTotpSecret(randomBytes: (n: number) => Uint8Array): {
  bytes: Uint8Array;
  base32: string;
} {
  const bytes = randomBytes(TOTP_SECRET_BYTES);
  return { bytes, base32: base32Encode(bytes) };
}

export function counterForTime(nowMs: number): number {
  return Math.floor(nowMs / TOTP_STEP_MS);
}

/** RFC 4226 HOTP over an explicit counter, zero-padded to 6 digits. */
export async function hotpCode(secretBytes: Uint8Array, counter: number): Promise<string> {
  const counterBytes = new Uint8Array(8);
  new DataView(counterBytes.buffer).setBigUint64(0, BigInt(counter));
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes as BufferSource,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, counterBytes as BufferSource),
  );
  const offset = (signature[19] as number) & 0x0f;
  const binary =
    (((signature[offset] as number) & 0x7f) << 24) |
    (((signature[offset + 1] as number) & 0xff) << 16) |
    (((signature[offset + 2] as number) & 0xff) << 8) |
    ((signature[offset + 3] as number) & 0xff);
  return String(binary % 1_000_000).padStart(TOTP_DIGITS, "0");
}

export async function totpCodeAt(secretBytes: Uint8Array, nowMs: number): Promise<string> {
  return hotpCode(secretBytes, counterForTime(nowMs));
}

/**
 * Verify a 6-digit code against counters [now-1, now, now+1] (each strictly
 * greater than `lastCounter`). Returns the matched counter (the caller
 * persists it as totp_last_counter) or null. All candidate comparisons are
 * constant-time; malformed codes never match.
 */
export async function verifyTotpCode(
  secretBytes: Uint8Array,
  code: string,
  nowMs: number,
  lastCounter: number | null,
): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const current = counterForTime(nowMs);
  for (const counter of [current - 1, current, current + 1]) {
    if (counter < 0) continue;
    if (lastCounter !== null && counter <= lastCounter) continue;
    const expected = await hotpCode(secretBytes, counter);
    if (timingSafeEqual(expected, code)) return counter;
  }
  return null;
}

export function otpauthUrl(secretBase32: string, accountName: string): string {
  const label = `${encodeURIComponent(TOTP_ISSUER)}:${encodeURIComponent(accountName)}`;
  const query = new URLSearchParams({
    secret: secretBase32,
    issuer: TOTP_ISSUER,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: "30",
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
