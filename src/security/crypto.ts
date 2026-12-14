// WebCrypto-only helpers (design §4.2). No node:* imports, no Node globals:
// this module runs inside a Cloudflare Worker.
//
// Stored credentials/tokens:
// - daemon credential verifier = HMAC-SHA256(pepper, credential)
// - completion token           = HMAC-SHA256(completion_secret, executionId)
// - *_ciphertext columns       = AES-GCM-256 under a key derived with
//                                HKDF-SHA256(info "forge-token-v1") from secrets.pepper

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBytes(input: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof input === "string") return encoder.encode(input);
  if (input instanceof Uint8Array) return input;
  return new Uint8Array(input);
}

// ---------------------------------------------------------------------------
// base64url (RFC 4648 §5, unpadded)
// ---------------------------------------------------------------------------

const B64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const B64URL_VALUES: ReadonlyMap<string, number> = new Map(
  Array.from(B64URL_ALPHABET, (ch, i) => [ch, i] as const),
);

export function base64urlEncode(data: Uint8Array | string): string {
  const bytes = toBytes(data as Uint8Array);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] as number;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? (bytes[i + 1] as number) : 0;
    const b2 = has2 ? (bytes[i + 2] as number) : 0;
    out += B64URL_ALPHABET[b0 >> 2];
    out += B64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) out += B64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (has2) out += B64URL_ALPHABET[b2 & 0x3f];
  }
  return out;
}

export function base64urlDecode(input: string): Uint8Array {
  const clean = input.replace(/=+$/, "");
  const bytes: number[] = [];
  let acc = 0;
  let accBits = 0;
  for (const ch of clean) {
    const value = B64URL_VALUES.get(ch);
    if (value === undefined) {
      throw new Error(`invalid base64url character: ${JSON.stringify(ch)}`);
    }
    acc = (acc << 6) | value;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      bytes.push((acc >> accBits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

// ---------------------------------------------------------------------------
// hex
// ---------------------------------------------------------------------------

export function hexEncode(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

/** Alias for hexEncode. */
export const bytesToHex = hexEncode;
/** Alias for hexEncode. */
export const toHex = hexEncode;
/** Bytes -> lowercase hex string. */
export function hex(bytes: Uint8Array): string {
  return hexEncode(bytes);
}

export function hexDecode(text: string): Uint8Array {
  if (text.length % 2 !== 0) throw new Error("hex string has odd length");
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    const byteText = text.slice(i * 2, i * 2 + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(byteText)) {
      throw new Error(`invalid hex byte: ${JSON.stringify(byteText)}`);
    }
    bytes[i] = Number.parseInt(byteText, 16);
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Digests / HMAC
// ---------------------------------------------------------------------------

export async function sha256Bytes(
  input: string | Uint8Array | ArrayBuffer,
): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", toBytes(input));
  return new Uint8Array(digest);
}

export async function sha256Hex(text: string): Promise<string> {
  return hexEncode(await sha256Bytes(text));
}

export async function hmacSha256Bytes(
  key: string | Uint8Array,
  message: string | Uint8Array,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    toBytes(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, toBytes(message));
  return new Uint8Array(signature);
}

export async function hmacSha256Hex(
  key: string | Uint8Array,
  message: string | Uint8Array,
): Promise<string> {
  return hexEncode(await hmacSha256Bytes(key, message));
}

// ---------------------------------------------------------------------------
// Constant-time comparison
// ---------------------------------------------------------------------------

/**
 * Constant-time equality for equal-length strings. Returns false immediately
 * on length mismatch (length is not secret here: signatures/hashes are
 * fixed-length). Never use `===` for MAC/verifier comparisons.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a.charCodeAt(i) ^ b.charCodeAt(i)) & 0xff;
    // charCodeAt can exceed 0xff for non-ASCII; fold the high bits in too so
    // e.g. "Ā" vs "A" do not compare equal after masking.
    diff |= ((a.charCodeAt(i) ^ b.charCodeAt(i)) >> 8) & 0xff;
  }
  return diff === 0;
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Randomness
// ---------------------------------------------------------------------------

export function randomBytes(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error("randomBytes length must be a non-negative integer");
  }
  return crypto.getRandomValues(new Uint8Array(length));
}

/** Cryptographically random token, base64url-encoded (32 bytes by default). */
export function randomToken(bytes = 32): string {
  return base64urlEncode(randomBytes(bytes));
}

// ---------------------------------------------------------------------------
// AES-GCM token encryption (HKDF-SHA256 -> AES-GCM-256)
// ---------------------------------------------------------------------------

export const TOKEN_ENCRYPTION_INFO = "forge-token-v1";

async function deriveTokenKey(pepper: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      // RFC 5869: an absent salt is a string of HashLen zeros.
      salt: new Uint8Array(32),
      info: encoder.encode(TOKEN_ENCRYPTION_INFO),
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export async function encryptTokenBytes(
  pepper: string,
  plaintext: Uint8Array,
): Promise<string> {
  const key = await deriveTokenKey(pepper);
  const iv = randomBytes(12);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext),
  );
  return base64urlEncode(concatBytes([iv, ciphertext]));
}

export async function decryptTokenBytes(
  pepper: string,
  ciphertext: string,
): Promise<Uint8Array> {
  const combined = base64urlDecode(ciphertext);
  if (combined.length <= 12) {
    throw new Error("token ciphertext too short");
  }
  const key = await deriveTokenKey(pepper);
  const iv = combined.subarray(0, 12);
  const ct = combined.subarray(12);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new Uint8Array(plaintext);
}

/** Encrypt a token string; output is base64url(iv || ciphertext). */
export async function encryptToken(pepper: string, plaintext: string): Promise<string> {
  return encryptTokenBytes(pepper, encoder.encode(plaintext));
}

/** Decrypt a value produced by encryptToken. Throws on wrong pepper/tampering. */
export async function decryptToken(pepper: string, ciphertext: string): Promise<string> {
  return decoder.decode(await decryptTokenBytes(pepper, ciphertext));
}
