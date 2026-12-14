import { describe, expect, it } from "vitest";
import {
  deriveCompletionToken,
  hashCompletionToken,
  verifyCompletionToken,
} from "./completion";

describe("completion tokens", () => {
  it("derives deterministically and verifies against the stored hash", async () => {
    const token = await deriveCompletionToken("secret", "exec-1");
    expect(token).toBe(await deriveCompletionToken("secret", "exec-1"));
    expect(token).not.toBe(await deriveCompletionToken("secret", "exec-2"));
    const hash = await hashCompletionToken(token);
    expect(await verifyCompletionToken(token, hash)).toBe(true);
    expect(await verifyCompletionToken("wrong", hash)).toBe(false);
    expect(await verifyCompletionToken("", hash)).toBe(false);
  });

  it("F2: an empty completion secret refuses derivation and verification", async () => {
    await expect(deriveCompletionToken("", "exec-1")).rejects.toThrow(
      /hub_secrets_unconfigured/,
    );
    const token = await deriveCompletionToken("secret", "exec-1");
    const hash = await hashCompletionToken(token);
    expect(await verifyCompletionToken(token, hash, "")).toBe(false);
    expect(await verifyCompletionToken(token, hash, "secret")).toBe(true);
  });
});
