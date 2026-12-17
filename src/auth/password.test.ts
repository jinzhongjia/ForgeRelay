import { describe, expect, it } from "vitest";
import {
  COMMON_PASSWORDS,
  PBKDF2_ITERATIONS,
  dummyPasswordHash,
  hashPassword,
  parsePasswordHash,
  secureCompareStrings,
  validatePasswordPolicy,
  verifyPassword,
} from "./password";

const PEPPER = "test-pepper-value";
const PASSWORD = "correct horse battery staple 42";

describe("password hashing", () => {
  it("hashes and verifies (low iterations for speed), wrong password fails", async () => {
    const stored = await hashPassword(PASSWORD, PEPPER, { iterations: 1000 });
    expect(stored).toMatch(/^pbkdf2-sha256\$1000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    const ok = await verifyPassword(PASSWORD, stored, PEPPER, 1000);
    expect(ok).toEqual({ ok: true, iterations: 1000, needsUpgrade: false });
    const bad = await verifyPassword("wrong password value", stored, PEPPER, 1000);
    expect(bad.ok).toBe(false);
    expect(bad.needsUpgrade).toBe(false);
  });

  it("the pepper is required: a different pepper never verifies", async () => {
    const stored = await hashPassword(PASSWORD, PEPPER, { iterations: 1000 });
    expect((await verifyPassword(PASSWORD, stored, "other-pepper", 1000)).ok).toBe(false);
  });

  it("defaults to the verified Workers PBKDF2 cap of 100,000 iterations", async () => {
    expect(PBKDF2_ITERATIONS).toBe(100_000);
    const stored = await hashPassword(PASSWORD, PEPPER);
    const parsed = parsePasswordHash(stored);
    expect(parsed?.iterations).toBe(100_000);
    expect((await verifyPassword(PASSWORD, stored, PEPPER)).ok).toBe(true);
  });

  it("flags needsUpgrade when the stored count is below the target", async () => {
    const stored = await hashPassword(PASSWORD, PEPPER, { iterations: 1000 });
    const result = await verifyPassword(PASSWORD, stored, PEPPER, 2000);
    expect(result).toEqual({ ok: true, iterations: 1000, needsUpgrade: true });
    // A failed verify never asks for an upgrade.
    expect((await verifyPassword("nope-nope-nope", stored, PEPPER, 2000)).needsUpgrade).toBe(false);
  });

  it("malformed stored hashes fail closed instead of throwing", async () => {
    for (const stored of [
      "",
      "garbage",
      "pbkdf2-sha256$abc$x$y",
      "pbkdf2-sha256$0$x$y",
      "md5$1$a$b",
    ]) {
      expect((await verifyPassword(PASSWORD, stored, PEPPER, 1000)).ok).toBe(false);
      expect(parsePasswordHash(stored)).toBeNull();
    }
  });

  it("salts differ between hashes of the same password", async () => {
    const a = await hashPassword(PASSWORD, PEPPER, { iterations: 100 });
    const b = await hashPassword(PASSWORD, PEPPER, { iterations: 100 });
    expect(a).not.toBe(b);
    expect(parsePasswordHash(a)?.salt).not.toEqual(parsePasswordHash(b)?.salt);
  });

  it("the dummy hash parses and never verifies (unknown-user timing path)", async () => {
    const dummy = dummyPasswordHash(1000);
    expect(parsePasswordHash(dummy)?.iterations).toBe(1000);
    expect((await verifyPassword(PASSWORD, dummy, PEPPER, 1000)).ok).toBe(false);
    expect((await verifyPassword("", dummy, PEPPER, 1000)).ok).toBe(false);
  });

  it("secureCompareStrings matches only identical strings", async () => {
    expect(await secureCompareStrings("same-token-value", "same-token-value")).toBe(true);
    expect(await secureCompareStrings("same-token-value", "diff-token-value")).toBe(false);
    expect(await secureCompareStrings("short", "a much longer string")).toBe(false);
  });
});

describe("password policy", () => {
  it("accepts a long uncommon password", () => {
    expect(validatePasswordPolicy(PASSWORD, "jinzhongjia")).toEqual([]);
    expect(validatePasswordPolicy("Tr0ub4dor&3xtra-long-passphrase!", "jinzhongjia")).toEqual([]);
  });

  it("rejects passwords shorter than 12 and longer than 256 chars", () => {
    expect(validatePasswordPolicy("short-pass1", "jinzhongjia").length).toBeGreaterThan(0);
    const long = `Aa1!${"x".repeat(300)}`;
    const issues = validatePasswordPolicy(long, "jinzhongjia");
    expect(issues.some((issue) => issue.code === "too_long" && issue.message.includes("256"))).toBe(
      true,
    );
  });

  it("rejects a password equal to the username (case-insensitive)", () => {
    const issues = validatePasswordPolicy("JinZhongJia", "jinzhongjia");
    expect(issues.some((issue) => issue.code === "same_as_username")).toBe(true);
  });

  it("rejects common passwords at valid lengths, case-insensitively", () => {
    expect(COMMON_PASSWORDS.size).toBeGreaterThan(100);
    for (const candidate of ["password123456", "Qwertyuiop123", "iloveyou123456", "123456789012"]) {
      const issues = validatePasswordPolicy(candidate, "jinzhongjia");
      expect(
        issues.some((issue) => issue.code === "common_password"),
        candidate,
      ).toBe(true);
    }
  });

  it("policy issues never echo the password itself", () => {
    const candidate = "password123456";
    const text = JSON.stringify(validatePasswordPolicy(candidate, "jinzhongjia"));
    expect(text).not.toContain(candidate);
  });
});
