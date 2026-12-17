import { describe, expect, it } from "vitest";
import {
  base64urlDecode,
  base64urlEncode,
  decryptToken,
  encryptToken,
  hexDecode,
  hexEncode,
  hmacSha256Hex,
  randomToken,
  sha256Hex,
  sha256HexSync,
  timingSafeEqual,
} from "./crypto";

describe("hmacSha256Hex", () => {
  it("matches the known HMAC-SHA256 test vector", async () => {
    const digest = await hmacSha256Hex("key", "The quick brown fox jumps over the lazy dog");
    expect(digest).toBe("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });
});

describe("sha256Hex", () => {
  it("sha256HexSync matches WebCrypto for ASCII and Unicode", async () => {
    for (const text of ["", "abc", "ForgeRelay 定时触发 🚀", "a".repeat(1000)]) {
      expect(sha256HexSync(text)).toBe(await sha256Hex(text));
    }
  });

  it("hashes the empty string and 'abc' to known digests", async () => {
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("encryptToken / decryptToken", () => {
  it("round-trips a token", async () => {
    const ciphertext = await encryptToken("test-pepper", "gho_secret_token_123");
    expect(ciphertext).not.toContain("gho_secret_token_123");
    expect(await decryptToken("test-pepper", ciphertext)).toBe("gho_secret_token_123");
  });

  it("produces different ciphertexts for the same plaintext (random IV)", async () => {
    const a = await encryptToken("test-pepper", "same-value");
    const b = await encryptToken("test-pepper", "same-value");
    expect(a).not.toBe(b);
    expect(await decryptToken("test-pepper", a)).toBe("same-value");
    expect(await decryptToken("test-pepper", b)).toBe("same-value");
  });

  it("fails to decrypt with the wrong pepper", async () => {
    const ciphertext = await encryptToken("right-pepper", "secret");
    await expect(decryptToken("wrong-pepper", ciphertext)).rejects.toThrow();
  });

  it("fails on tampered ciphertext", async () => {
    const ciphertext = await encryptToken("test-pepper", "secret");
    const bytes = base64urlDecode(ciphertext);
    (bytes[bytes.length - 1] as number) ^= 0xff;
    await expect(decryptToken("test-pepper", base64urlEncode(bytes))).rejects.toThrow();
  });
});

describe("timingSafeEqual", () => {
  it("is true for equal strings", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("", "")).toBe(true);
    expect(timingSafeEqual("f7bc83f4", "f7bc83f4")).toBe(true);
  });

  it("is false for different strings of the same length", () => {
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "xbc")).toBe(false);
  });

  it("is false on length mismatch", () => {
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("abcd", "abc")).toBe(false);
    expect(timingSafeEqual("", "a")).toBe(false);
  });
});

describe("base64url and hex", () => {
  it("round-trips arbitrary bytes without padding or URL-unsafe chars", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255, 10, 20]);
    const encoded = base64urlEncode(bytes);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(Array.from(base64urlDecode(encoded))).toEqual(Array.from(bytes));
  });

  it("round-trips hex", () => {
    const bytes = new Uint8Array([0x00, 0x0f, 0x10, 0xff, 0xa5]);
    expect(hexEncode(bytes)).toBe("000f10ffa5");
    expect(Array.from(hexDecode("000f10ffa5"))).toEqual(Array.from(bytes));
    expect(() => hexDecode("xyz")).toThrow();
  });
});

describe("randomToken", () => {
  it("defaults to 32 bytes (43 base64url chars) and varies per call", () => {
    const a = randomToken();
    const b = randomToken();
    expect(a).toHaveLength(43);
    expect(a).not.toBe(b);
    expect(base64urlDecode(a)).toHaveLength(32);
    expect(randomToken(16)).toHaveLength(22);
  });
});
