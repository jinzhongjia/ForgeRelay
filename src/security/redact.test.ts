import { describe, expect, it } from "vitest";
import { REDACTED, redactSecrets } from "./redact";

describe("redactSecrets", () => {
  it.each([
    ["Invalid API key: sk-ant-api03-AbCdEfGh1234567890", "Invalid API key: ***"],
    ["OPENAI key sk-proj-abcDEF1234567890xyz rejected", "OPENAI key *** rejected"],
    ["request to https://user:hunter2@proxy.example.com failed", "request to https://***@proxy.example.com failed"],
    ["Authorization: Bearer abc.def-ghi_jkl123", "Authorization: Bearer ***"],
    ["token ghp_0123456789abcdefABCDEF0123 expired", "token *** expired"],
    ["github_pat_11ABCDEFG0123456789_abcdefghijk is invalid", "*** is invalid"],
    ["aws AKIAIOSFODNN7EXAMPLE denied", "aws *** denied"],
    ["key AIzaSyA-1234567890abcdefghijklmnopqrst bad", "key *** bad"],
    ["slack xoxb-1234-5678-abcdefgh failed", "slack *** failed"],
    ["glpat-ABCDEFGHIJ0123456789 nope", "*** nope"],
    ["hf_ABCDEFGHIJKLMNOPQRSTUV01 nope", "*** nope"],
    ["npm_ABCDEFGHIJKLMNOPQRSTUV01 nope", "*** nope"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_part-1 used", "jwt *** used"],
    ["config api_key=abc123def; retry", "config api_key=***; retry"],
    ['{"password": "s3cr3t!"}', '{"password": "***"}'],
    ["client_secret: zzz-top", "client_secret: ***"],
    ["hex 0123456789abcdef0123456789abcdef01 leaked", "hex *** leaked"],
    [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY----- tail",
      "*** tail",
    ],
  ])("masks %j", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it.each([
    "codex binary not found",
    "Not logged in. Run `claude login`.",
    "model claude-sonnet-4-5-20250929-extended-thinking is not available",
    "spawn /Users/jin/.local/share/paseo/providers/opencode/bin/opencode ENOENT",
    "token expired, please re-authenticate",
    "Mode 'bypassPermissions' is not available for provider 'claude'",
    "request id 3f1c2b9a-8d7e-4f6a-9b0c-1d2e3f4a5b6c failed",
  ])("keeps ordinary diagnostics: %j", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it("is idempotent", () => {
    const once = redactSecrets("Bearer abcdefgh12345678 and sk-ant-abcdefgh1234 and password=x");
    expect(redactSecrets(once)).toBe(once);
    expect(once).toContain(REDACTED);
  });

  it("stays fast on hostile input", () => {
    const hostile = `${"https://".repeat(5_000)}${"a:".repeat(5_000)}${"-----BEGIN PRIVATE KEY-----".repeat(500)}`;
    const started = performance.now();
    redactSecrets(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
