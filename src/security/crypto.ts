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

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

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

export async function sha256Bytes(input: string | Uint8Array | ArrayBuffer): Promise<Uint8Array> {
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
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(pepper), "HKDF", false, [
    "deriveKey",
  ]);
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

export async function encryptTokenBytes(pepper: string, plaintext: Uint8Array): Promise<string> {
  const key = await deriveTokenKey(pepper);
  const iv = randomBytes(12);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext),
  );
  return base64urlEncode(concatBytes([iv, ciphertext]));
}

export async function decryptTokenBytes(pepper: string, ciphertext: string): Promise<Uint8Array> {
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

// ---------------------------------------------------------------------------
// Synchronous SHA-256 (pure JS) for deterministic keys computed inside
// synchronous SQLite transactions (schedule recurrence/check keys).
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** Synchronous SHA-256 of a UTF-8 string, lowercase hex. */
export function sha256HexSync(text: string): string {
  const input = new TextEncoder().encode(text);
  const bitLength = input.length * 8;
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  // Write the 64-bit big-endian bit length (only low 32 bits needed here).
  const lengthHigh = Math.floor(bitLength / 0x1_0000_0000);
  const lengthLow = bitLength >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, lengthHigh, false);
  view.setUint32(paddedLength - 4, lengthLow, false);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15]!, 7) ^ rotr32(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr32(w[i - 2]!, 17) ^ rotr32(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = hash[0]!;
    let b = hash[1]!;
    let c = hash[2]!;
    let d = hash[3]!;
    let e = hash[4]!;
    let f = hash[5]!;
    let g = hash[6]!;
    let h = hash[7]!;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }
  return Array.from(hash, (value) => value.toString(16).padStart(8, "0")).join("");
}
