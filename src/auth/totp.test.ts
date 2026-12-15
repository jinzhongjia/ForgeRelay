import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  counterForTime,
  hotpCode,
  otpauthUrl,
  totpCodeAt,
  verifyTotpCode,
} from "./totp";
import { randomBytes } from "../security/crypto";

// RFC 4226/6238 test secret: ASCII "12345678901234567890".
const SECRET = new TextEncoder().encode("12345678901234567890");

describe("totp", () => {
  it("matches the RFC 4226 HOTP vectors (counter 0..2)", async () => {
    expect(await hotpCode(SECRET, 0)).toBe("755224");
    expect(await hotpCode(SECRET, 1)).toBe("287082");
    expect(await hotpCode(SECRET, 2)).toBe("359152");
  });

  it("matches RFC 6238 at T=59s (SHA-1, counter 1)", async () => {
    expect(counterForTime(59_000)).toBe(1);
    expect(await totpCodeAt(SECRET, 59_000)).toBe("287082");
  });

  it("base32 round-trips arbitrary bytes and the RFC secret", () => {
    expect(base32Encode(SECRET)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")).toEqual(SECRET);
    for (const length of [1, 10, 20, 32]) {
      const bytes = randomBytes(length);
      expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    }
    // Lowercase + padding tolerated.
    expect(base32Decode("gezdgnbvgy3tqojqgezdgnbvgy3tqojq======")).toEqual(SECRET);
    expect(() => base32Decode("not base32!!")).toThrow();
  });

  it("accepts the ±1 step window and rejects steps outside it", async () => {
    const now = 30_000 * 100;
    for (const delta of [-1, 0, 1]) {
      const code = await totpCodeAt(SECRET, now + delta * 30_000);
      expect(await verifyTotpCode(SECRET, code, now, null), `delta ${delta}`).toBe(100 + delta);
    }
    for (const delta of [-2, 2]) {
      const code = await totpCodeAt(SECRET, now + delta * 30_000);
      expect(await verifyTotpCode(SECRET, code, now, null), `delta ${delta}`).toBeNull();
    }
  });

  it("rejects replay: a counter at or below totp_last_counter never matches again", async () => {
    const now = 30_000 * 200;
    const codeNow = await totpCodeAt(SECRET, now);
    expect(await verifyTotpCode(SECRET, codeNow, now, 200)).toBeNull();
    expect(await verifyTotpCode(SECRET, codeNow, now, 199)).toBe(200);
    // Older step code stays rejected even though it is inside the window.
    const codePrev = await totpCodeAt(SECRET, now - 30_000);
    expect(await verifyTotpCode(SECRET, codePrev, now, 200)).toBeNull();
    expect(await verifyTotpCode(SECRET, codePrev, now, 199)).toBeNull();
  });

  it("rejects malformed and wrong codes", async () => {
    const now = 30_000 * 300;
    for (const bad of ["", "12345", "1234567", "abcdef", "12 456"]) {
      expect(await verifyTotpCode(SECRET, bad, now, null)).toBeNull();
    }
    const good = await totpCodeAt(SECRET, now);
    const wrong = good === "000000" ? "111111" : "000000";
    expect(await verifyTotpCode(SECRET, wrong, now, null)).toBeNull();
  });

  it("builds an otpauth URL with issuer, account and secret", () => {
    const url = otpauthUrl("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "jinzhongjia");
    expect(url.startsWith("otpauth://totp/ForgeRelay:jinzhongjia?")).toBe(true);
    expect(url).toContain("secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(url).toContain("issuer=ForgeRelay");
    expect(url).toContain("algorithm=SHA1");
    expect(url).toContain("digits=6");
    expect(url).toContain("period=30");
  });
});
