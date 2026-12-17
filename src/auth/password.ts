import {
  base64urlDecode,
  base64urlEncode,
  hmacSha256Bytes,
  timingSafeEqual,
  timingSafeEqualBytes,
} from "../security/crypto";

// Password hashing (docs/auth-plan.md §3): PBKDF2-SHA256 with a 16-byte
// random salt, then HMAC-SHA256 with the server PEPPER over the derived
// key, so a database leak alone cannot be brute-forced offline.
//
// Iteration evidence (verified 2026-12-15): the Cloudflare Web Crypto docs
// page lists PBKDF2 as supported but states no iteration cap. The workerd
// source does: src/workerd/io/limit-enforcer.h defines
// `DEFAULT_MAX_PBKDF2_ITERATIONS = 100'000` and `checkPbkdfIterations`
// rejects any count above it; src/workerd/api/crypto/impl.c++
// (`checkPbkdfLimits`, called from pbkdf2.c++) throws a DOMNotSupportedError
// "iteration counts above 100000 are not supported". 100,000 is therefore
// the Workers runtime cap and the count used here (the PEPPER HMAC is the
// compensating control for a leaked database).

/** Workers PBKDF2 iteration cap (see evidence above). Default for new hashes. */
export const PBKDF2_ITERATIONS = 100_000;

const SALT_BYTES = 16;
const DERIVED_BYTES = 32;
/** Stored hashes claiming more iterations than this are rejected outright
 * (corrupt/tampered rows must not become a CPU denial of service). */
const MAX_STORED_ITERATIONS = 1_000_000;
const FORMAT = "pbkdf2-sha256";

export interface PasswordHashInfo {
  iterations: number;
  salt: Uint8Array;
  hash: Uint8Array;
}

export interface VerifyPasswordResult {
  ok: boolean;
  /** Iteration count parsed from the stored hash (0 when unparseable). */
  iterations: number;
  /** True when the password matched but the stored count is below `target`. */
  needsUpgrade: boolean;
}

function encoder(): TextEncoder {
  return new TextEncoder();
}

async function pbkdf2Derive(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    baseKey,
    DERIVED_BYTES * 8,
  );
  return new Uint8Array(bits);
}

async function pepperedDerive(
  password: string,
  salt: Uint8Array,
  iterations: number,
  pepper: string,
): Promise<Uint8Array> {
  const derived = await pbkdf2Derive(password, salt, iterations);
  return hmacSha256Bytes(pepper, derived);
}

/** Parse a stored hash; returns null for anything malformed (never throws). */
export function parsePasswordHash(stored: string): PasswordHashInfo | null {
  try {
    const parts = stored.split("$");
    if (parts.length !== 4 || parts[0] !== FORMAT) return null;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations <= 0 || iterations > MAX_STORED_ITERATIONS) {
      return null;
    }
    const salt = base64urlDecode(parts[2] as string);
    const hash = base64urlDecode(parts[3] as string);
    if (salt.length !== SALT_BYTES || hash.length !== DERIVED_BYTES) return null;
    return { iterations, salt, hash };
  } catch {
    return null;
  }
}

export interface HashPasswordOptions {
  iterations?: number;
  randomBytes?: (n: number) => Uint8Array;
}

/**
 * Hash a password into `pbkdf2-sha256$<iter>$<salt b64url>$<hash b64url>`.
 * `randomBytes` is injectable (HubContext.randomBytes in production); the
 * default falls back to WebCrypto randomness.
 */
export async function hashPassword(
  password: string,
  pepper: string,
  options: HashPasswordOptions = {},
): Promise<string> {
  const iterations = options.iterations ?? PBKDF2_ITERATIONS;
  const random = options.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  const salt = random(SALT_BYTES);
  const hash = await pepperedDerive(password, salt, iterations, pepper);
  return `${FORMAT}$${iterations}$${base64urlEncode(salt)}$${base64urlEncode(hash)}`;
}

/**
 * Verify a password against a stored hash (constant-time comparison of the
 * peppered derived keys). Malformed stored values simply fail. When the
 * password matches and the stored iteration count is below
 * `targetIterations`, `needsUpgrade` asks the caller to rehash on login.
 */
export async function verifyPassword(
  password: string,
  stored: string,
  pepper: string,
  targetIterations: number = PBKDF2_ITERATIONS,
): Promise<VerifyPasswordResult> {
  const parsed = parsePasswordHash(stored);
  if (parsed === null) return { ok: false, iterations: 0, needsUpgrade: false };
  let candidate: Uint8Array;
  try {
    candidate = await pepperedDerive(password, parsed.salt, parsed.iterations, pepper);
  } catch {
    return { ok: false, iterations: parsed.iterations, needsUpgrade: false };
  }
  const ok = timingSafeEqualBytes(candidate, parsed.hash);
  return {
    ok,
    iterations: parsed.iterations,
    needsUpgrade: ok && parsed.iterations < targetIterations,
  };
}

/**
 * A syntactically valid dummy hash used for unknown usernames (§3): login
 * runs the full PBKDF2 + HMAC path against it and discards the result, so
 * response timing does not reveal whether the account exists. The fixed
 * salt/hash bytes are not a credential for anything.
 */
export function dummyPasswordHash(iterations: number = PBKDF2_ITERATIONS): string {
  const salt = new Uint8Array(SALT_BYTES).fill(0x5a);
  const hash = new Uint8Array(DERIVED_BYTES).fill(0x3c);
  return `${FORMAT}$${iterations}$${base64urlEncode(salt)}$${base64urlEncode(hash)}`;
}

/**
 * Constant-time string equality that does not leak length: both sides are
 * hashed first (used for the SETUP_TOKEN comparison).
 */
export async function secureCompareStrings(a: string, b: string): Promise<boolean> {
  const ha = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder().encode(a)));
  const hb = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder().encode(b)));
  return timingSafeEqualBytes(ha, hb);
}

export { timingSafeEqual };

// ---------------------------------------------------------------------------
// Password policy (§3): 12–256 chars, not the username, not a common password.
// ---------------------------------------------------------------------------

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/**
 * Small built-in blocklist of the most common passwords (the spec's
 * "top ~1,000 is enough"; entries are lowercase, compared case-insensitively).
 * Deliberately kept to widely-known entries; length + peppered PBKDF2 do
 * the heavy lifting.
 */
export const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  "password",
  "password1",
  "password12",
  "password123",
  "password1234",
  "password12345",
  "password123456",
  "password1234567",
  "password12345678",
  "password123456789",
  "passw0rd",
  "passw0rd123",
  "p@ssw0rd",
  "p@ssword",
  "p@ssword123",
  "123456",
  "1234567",
  "12345678",
  "123456789",
  "1234567890",
  "12345678901",
  "123456789012",
  "1234567890123",
  "123123",
  "123123123",
  "111111",
  "11111111",
  "111111111111",
  "000000",
  "00000000",
  "654321",
  "987654321",
  "123qwe",
  "qwe123",
  "qwerty",
  "qwerty123",
  "qwerty1234",
  "qwerty12345",
  "qwerty123456",
  "qwertyuiop",
  "qwertyuiop123",
  "asdfgh",
  "asdfghjkl",
  "zxcvbnm",
  "1q2w3e4r",
  "1q2w3e4r5t",
  "1qaz2wsx",
  "qazwsx",
  "qazwsx123",
  "abcd1234",
  "abc123",
  "abc123456",
  "iloveyou",
  "iloveyou1",
  "iloveyou123",
  "iloveyou1234",
  "iloveyou123456",
  "letmein",
  "letmein123",
  "letmein1234",
  "letmein123456",
  "shadow",
  "shadow123",
  "shadow1234",
  "sunshine",
  "sunshine1",
  "sunshine123",
  "master",
  "master123",
  "master1234",
  "dragon",
  "dragon123",
  "dragon1234",
  "football",
  "football1",
  "football123",
  "monkey",
  "monkey123",
  "monkey1234",
  "superman",
  "superman1",
  "superman123",
  "batman123",
  "batman1234",
  "trustno1",
  "welcome",
  "welcome1",
  "welcome123",
  "welcome1234",
  "changeme",
  "changeme123",
  "admin",
  "admin123",
  "admin1234",
  "admin12345",
  "admin123456",
  "administrator",
  "root123456",
  "guest123456",
  "test123456",
  "demo123456",
  "user123456",
  "default123",
  "login123456",
  "hello123456",
  "world123456",
  "star123456",
  "god1234567",
  "sex1234567",
  "love123456",
  "love1234",
  "god123456",
  "angel123456",
  "angel1234567",
  "princess",
  "princess1",
  "princess123",
  "charlie123",
  "thomas123",
  "jordan123",
  "michael1",
  "michael123",
  "ashley123",
  "bailey123",
  "buster123",
  "george123",
  "jennifer",
  "jennifer1",
  "computer",
  "computer1",
  "computer123",
  "michelle",
  "michelle1",
  "pepper1234",
  "1111",
  "1234",
  "12345",
  "123456a",
  "aaaaaa",
  "aaaaaaaaaaaa",
  "abc1234567",
  "1qaz2wsx3edc",
  "zxcvbnm123",
  "qwertyui",
  "football1234",
  "baseball1",
  "baseball123",
  "soccer1234",
  "hockey1234",
  "killer1234",
  "hunter1234",
  "buster1",
  "buster12",
  "charlie1",
  "andrew123",
  "joshua123",
  "daniel123",
  "matthew1",
  "matthew12",
  "robert123",
  "richard1",
  "joseph123",
  "thomas1",
  "samantha",
  "samantha1",
  "ashley1",
  "ashley12",
  "bailey1",
  "bailey12",
  "mickey123",
  "mickey1234",
  "donald123",
  "ranger123",
  "cookie123",
  "cookie1234",
  "summer123",
  "winter123",
  "spring123",
  "autumn123",
  "purple123",
  "orange123",
  "banana123",
  "strawberry",
  "chocolate",
  "chocolate1",
  "cheese123",
  "coffee123",
  "coffee1234",
  "flower123",
  "flower1234",
  "happy123",
  "happy1234",
  "smile1234",
  "happy12345",
  "tiger1234",
  "tiger12345",
  "puppy1234",
  "kitten123",
  "kitten1234",
  "lion12345",
  "eagle1234",
  "falcon123",
  "samsung123",
  "apple1234",
  "apple12345",
  "google123",
  "google1234",
  "yahoo12345",
  "hotmail123",
  "gmail12345",
  "facebook",
  "facebook1",
  "instagram",
  "twitter123",
  "linkedin1",
  "netflix123",
  "spotify123",
  "amazon1234",
  "ebay12345",
  "paypal123",
  "paypa1123",
  "qwerty1",
  "qwerty12",
  "qwerty1234567",
  "qwerty12345678",
  "asdf123456",
  "asdfgh123",
  "asdfgh1234",
  "zxcv123456",
  "zxcvbn123",
  "123abc123",
  "abc123abc",
  "1q2w3e",
  "1q2w3e4r5t6y",
  "qaz123456",
  "wsx123456",
  "edc123456",
  "iloveyou12",
  "iloveyou12345",
  "5201314",
  "5201314520",
  "5201314abc",
  "woaini520",
  "woaini123456",
  "iloveyou520",
  "1314520",
  "123456789a",
  "a123456789",
  "a123456",
  "a1234567",
  "a12345678",
  "a1234567890",
  "aa123456",
  "aaa123456",
  "abc123123",
  "password!",
  "password2023",
  "password2024",
  "letmein2023",
  "welcome2023",
  "admin2023",
  "qwerty2023",
  "1234562023",
  "1111112023",
  "dragon2023",
  "monkey2023",
  "football2023",
  "baseball12",
  "superman12",
  "batman12345",
  "master2023",
  "sunshine12",
  "shadow12345",
  "princess12",
  "computer12",
  "michelle12",
  "jennifer12",
  "charlie12",
  "andrew12",
  "matthew123",
  "joshua12",
  "daniel12",
  "welcome12",
  "changeme12",
  "loginpass1",
  "pass123456",
  "pass1234567",
  "pass12345678",
  "mypassword",
  "mypassword1",
  "mypassword123",
  "secret123",
  "secret1234",
  "secret12345",
  "hidden1234",
  "private123",
  "public1234",
  "forge2023",
  "forgerelay",
  "jinzhongjia",
  "nvimer1234",
  "paseo12345",
  "hub1234567",
  "relay12345",
  "worker1234",
  "docker1234",
  "linux12345",
  "ubuntu1234",
  "windows123",
  "macos12345",
  "android123",
  "iphone1234",
]);

export type PasswordPolicyCode = "too_short" | "too_long" | "same_as_username" | "common_password";

export interface PasswordPolicyIssue {
  path: (string | number)[];
  /** Stable machine-readable reason; clients should localize this code. */
  code: PasswordPolicyCode;
  /** English fallback prose for non-localizing API clients. */
  message: string;
}

/**
 * Validate a candidate password. Returns policy issues (never echoing the
 * password itself) or an empty array when acceptable. The candidate is
 * compared to the username case-insensitively and to the blocklist
 * case-insensitively.
 */
export function validatePasswordPolicy(password: string, username: string): PasswordPolicyIssue[] {
  const issues: PasswordPolicyIssue[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) {
    issues.push({
      path: ["password"],
      code: "too_short",
      message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters`,
    });
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    issues.push({
      path: ["password"],
      code: "too_long",
      message: `Password must be at most ${PASSWORD_MAX_LENGTH} characters`,
    });
  }
  if (username !== "" && password.toLowerCase() === username.toLowerCase()) {
    issues.push({
      path: ["password"],
      code: "same_as_username",
      message: "Password cannot be the same as the username",
    });
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    issues.push({
      path: ["password"],
      code: "common_password",
      message: "This password is too common; choose a different one",
    });
  }
  return issues;
}

export function isPasswordAcceptable(password: string, username: string): boolean {
  return validatePasswordPolicy(password, username).length === 0;
}
