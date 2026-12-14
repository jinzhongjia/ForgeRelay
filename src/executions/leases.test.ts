import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import {
  createLease,
  decryptLeaseToken,
  getLease,
  releaseLease,
  runLeaseRevocations,
} from "./leases";

describe("token leases", () => {
  it("stores only ciphertext and revokes on release via runTimers", async () => {
    const ctx = makeTestContext();
    await createLease(ctx, "exec-1", 42, "secret-token-value", ctx.now() + 3_600_000);
    const lease = getLease(ctx, "exec-1");
    expect(lease).toBeDefined();
    expect(lease?.tokenCiphertext).not.toContain("secret-token-value");
    expect(lease?.revoking).toBe(false);

    releaseLease(ctx, "exec-1");
    const releasing = getLease(ctx, "exec-1");
    expect(releasing?.revoking).toBe(true);
    expect(releasing?.nextAttemptAt).toBe(ctx.now());

    await runLeaseRevocations(ctx);
    expect(ctx.fakes.github.calls.filter((c) => c.method === "revokeToken")).toEqual([
      { method: "revokeToken", args: ["secret-token-value"] },
    ]);
    expect(getLease(ctx, "exec-1")).toBeUndefined();
  });

  it("backs off exponentially (30s, 60s, ...) when revocation keeps failing", async () => {
    const ctx = makeTestContext();
    let revokeCalls = 0;
    ctx.github.revokeToken = async (): Promise<void> => {
      revokeCalls += 1;
      throw new Error("github unavailable");
    };
    await createLease(ctx, "exec-1", 42, "secret-token-value", ctx.now() + 3_600_000);
    releaseLease(ctx, "exec-1");
    const t0 = ctx.now();

    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(1);
    let lease = getLease(ctx, "exec-1");
    expect(lease?.attempts).toBe(1);
    expect(lease?.nextAttemptAt).toBe(t0 + 30_000);

    // Not due yet.
    ctx.clock.advance(29_000);
    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(1);

    // Due at +30s: second failure backs off 60s.
    ctx.clock.advance(1_000);
    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(2);
    lease = getLease(ctx, "exec-1");
    expect(lease?.attempts).toBe(2);
    expect(lease?.nextAttemptAt).toBe(t0 + 30_000 + 60_000);
  });

  it("retries until success, then deletes the row", async () => {
    const ctx = makeTestContext();
    let revokeCalls = 0;
    ctx.github.revokeToken = async (): Promise<void> => {
      revokeCalls += 1;
      if (revokeCalls === 1) throw new Error("flaky");
    };
    await createLease(ctx, "exec-1", 42, "secret-token-value", ctx.now() + 3_600_000);
    releaseLease(ctx, "exec-1");
    await runLeaseRevocations(ctx);
    expect(getLease(ctx, "exec-1")).toBeDefined();
    ctx.clock.advance(30_000);
    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(2);
    expect(getLease(ctx, "exec-1")).toBeUndefined();
  });

  it("deletes the row at expiry without another revoke attempt", async () => {
    const ctx = makeTestContext();
    let revokeCalls = 0;
    ctx.github.revokeToken = async (): Promise<void> => {
      revokeCalls += 1;
      throw new Error("github unavailable");
    };
    const expiresAt = ctx.now() + 45_000;
    await createLease(ctx, "exec-1", 42, "secret-token-value", expiresAt);
    releaseLease(ctx, "exec-1");
    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(1);
    // Next attempt would be +30s (before expiry) and fails again; the
    // following backoff lands past expiry, so the row is dropped there.
    ctx.clock.advance(30_000);
    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(2);
    ctx.clock.advance(60_000); // now past expiresAt
    await runLeaseRevocations(ctx);
    expect(revokeCalls).toBe(2);
    expect(getLease(ctx, "exec-1")).toBeUndefined();
  });

  it("capping: backoff never exceeds 10 minutes and never passes expires_at", async () => {
    const ctx = makeTestContext();
    ctx.github.revokeToken = async (): Promise<void> => {
      throw new Error("github unavailable");
    };
    const expiresAt = ctx.now() + 24 * 3_600_000;
    await createLease(ctx, "exec-1", 42, "tok", expiresAt);
    releaseLease(ctx, "exec-1");
    // Burn through attempts by repeatedly forcing due times.
    for (let i = 0; i < 8; i += 1) {
      await runLeaseRevocations(ctx);
      const lease = getLease(ctx, "exec-1");
      expect(lease).toBeDefined();
      const delay = (lease?.nextAttemptAt ?? 0) - ctx.now();
      expect(delay).toBeLessThanOrEqual(10 * 60_000);
      ctx.clock.advance(delay);
    }
    expect(getLease(ctx, "exec-1")?.attempts).toBe(8);
  });

  it("F2: empty pepper refuses encrypt/decrypt of lease tokens", async () => {
    const ctx = makeTestContext();
    await createLease(ctx, "exec-1", 42, "secret-token-value", ctx.now() + 3_600_000);
    const lease = getLease(ctx, "exec-1");
    expect(lease).toBeDefined();
    await expect(decryptLeaseToken(ctx, lease as NonNullable<typeof lease>)).resolves.toBe(
      "secret-token-value",
    );

    ctx.secrets.pepper = "";
    await expect(
      createLease(ctx, "exec-2", 42, "another-token", ctx.now() + 3_600_000),
    ).rejects.toThrow(/hub_secrets_unconfigured/);
    await expect(decryptLeaseToken(ctx, lease as NonNullable<typeof lease>)).rejects.toThrow(
      /pepper/,
    );
  });
});
