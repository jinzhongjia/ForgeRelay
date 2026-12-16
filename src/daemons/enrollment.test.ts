import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  authenticateDaemon,
  createEnrollmentToken,
  createPairingKey,
  credentialVerifierFor,
  handleDaemonDelete,
  handleDaemonPatch,
  handleEnroll,
  handleIssueEnrollmentToken,
} from "./enrollment";
import { base64urlEncode, sha256Bytes } from "../security/crypto";
import { revokeDaemon, setDaemonExecute } from "./admin";

async function upstreamVerifier(credential: string): Promise<string> {
  return base64urlEncode(await sha256Bytes(credential));
}

async function enrollBody(
  ctx: TestContext,
  credential: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    daemonId: ctx.uuid(),
    idempotencyKey: ctx.uuid(),
    hostname: "Linux Box",
    serverId: ctx.uuid(),
    credentialVerifier: await upstreamVerifier(credential),
    permissions: ["hub.execute"],
    ...overrides,
  };
}

function enrollRequest(token: string, body: unknown): Request {
  return new Request("https://hub.test/api/daemons/enroll", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface DaemonDbRow {
  id: string;
  slug: string;
  credential_verifier: string;
  status: string;
  permissions: string;
}

async function enrollOk(
  ctx: TestContext,
  credential = "daemon-secret-1",
  overrides: Record<string, unknown> = {},
) {
  const { token } = await createEnrollmentToken(ctx);
  const body = await enrollBody(ctx, credential, overrides);
  const response = await handleEnroll(ctx, enrollRequest(token, body));
  expect(response.status).toBe(200);
  const json = (await response.json()) as { daemonId: string; slug: string };
  return { response, json, body, token, daemonId: json.daemonId };
}

describe("enrollment", () => {
  it("enrolls a daemon, slugifies the hostname, and stores only an HMAC verifier", async () => {
    const ctx = makeTestContext();
    const { token, expiresAt } = await createEnrollmentToken(ctx);
    expect(token.length).toBeGreaterThan(20);
    expect(expiresAt).toBe(ctx.now() + 10 * 60_000);
    const tokenRow = ctx.sql.one<{ verifier: string }>("SELECT verifier FROM enrollment_tokens");
    expect(tokenRow?.verifier).not.toContain(token);

    const body = await enrollBody(ctx, "daemon-secret-1");
    const response = await handleEnroll(ctx, enrollRequest(token, body));
    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, unknown>;
    expect(json["daemonId"]).toBe(body.daemonId);
    expect(json["slug"]).toBe("linux-box");
    expect(json["webSocketUrl"]).toBe("wss://hub.test/api/daemons/socket");
    expect(json["permissions"]).toEqual(["hub.execute"]);

    const row = ctx.sql.one<DaemonDbRow>("SELECT * FROM daemons WHERE id = ?", body.daemonId);
    expect(row?.slug).toBe("linux-box");
    expect(row?.status).toBe("active");
    expect(row?.credential_verifier).not.toContain("daemon-secret-1");
    // Stored verifier = HMAC-SHA256(pepper, submitted upstream verifier).
    expect(row?.credential_verifier).toBe(
      await credentialVerifierFor(ctx, body.credentialVerifier as string),
    );
    // Token consumed in the same transaction.
    expect(ctx.sql.one("SELECT verifier FROM enrollment_tokens")).toBeUndefined();
  });

  it("rejects a bad enrollment token with 401 and creates nothing", async () => {
    const ctx = makeTestContext();
    const body = await enrollBody(ctx, "daemon-secret-1");
    const response = await handleEnroll(ctx, enrollRequest("not-a-real-token", body));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid enrollment token" });
    expect(ctx.sql.one("SELECT id FROM daemons")).toBeUndefined();
  });

  it("rejects an expired enrollment token", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    ctx.clock.advance(10 * 60_000 + 1);
    const body = await enrollBody(ctx, "daemon-secret-1");
    const response = await handleEnroll(ctx, enrollRequest(token, body));
    expect(response.status).toBe(401);
  });

  it("rejects enrollment token reuse for a second daemon", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    const first = await enrollBody(ctx, "daemon-secret-1");
    expect((await handleEnroll(ctx, enrollRequest(token, first))).status).toBe(200);
    const second = await enrollBody(ctx, "daemon-secret-2");
    const response = await handleEnroll(ctx, enrollRequest(token, second));
    expect(response.status).toBe(401);
    expect(ctx.sql.one("SELECT id FROM daemons WHERE id = ?", second.daemonId)).toBeUndefined();
  });

  it("replays the same enrollment idempotently but not under a different token", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    const body = await enrollBody(ctx, "daemon-secret-1");
    expect((await handleEnroll(ctx, enrollRequest(token, body))).status).toBe(200);
    // Same daemon + same token after a lost response: replay succeeds.
    const replay = await handleEnroll(ctx, enrollRequest(token, body));
    expect(replay.status).toBe(200);
    expect((await replay.json()) as { daemonId: string }).toMatchObject({
      daemonId: body.daemonId,
    });
    // Same daemon under a different (unknown) token: rejected.
    const impostor = await handleEnroll(ctx, enrollRequest("some-other-token", body));
    expect(impostor.status).toBe(401);
  });

  it("requires the bearer token and a valid body", async () => {
    const ctx = makeTestContext();
    const body = await enrollBody(ctx, "daemon-secret-1");
    const noAuth = await handleEnroll(
      ctx,
      new Request("https://hub.test/api/daemons/enroll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(noAuth.status).toBe(401);

    const { token } = await createEnrollmentToken(ctx);
    const badBody = await handleEnroll(ctx, enrollRequest(token, { daemonId: "nope" }));
    expect(badBody.status).toBe(400);
    expect(await badBody.json()).toEqual({ error: "invalid enrollment" });
  });

  it("de-duplicates slugs from identical hostnames", async () => {
    const ctx = makeTestContext();
    const first = await enrollOk(ctx, "daemon-secret-1");
    const second = await enrollOk(ctx, "daemon-secret-2");
    expect(first.json.slug).toBe("linux-box");
    expect(second.json.slug).toBe(`linux-box-${second.daemonId.slice(0, 8)}`);
  });

  it("maps legacy scopes to permissions like upstream", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    const body = await enrollBody(ctx, "daemon-secret-1", {
      permissions: undefined,
      scopes: ["hub.execution.*"],
    });
    const response = await handleEnroll(ctx, enrollRequest(token, body));
    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, unknown>;
    expect(json["scopes"]).toEqual(["hub.execution.*"]);
    expect(json["permissions"]).toBeUndefined();
  });

  it("authenticates a daemon by bearer credential + daemon id header", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    const headers = new Headers({
      authorization: "Bearer daemon-secret-1",
      "x-paseo-daemon-id": daemonId,
    });
    const daemon = await authenticateDaemon(ctx, headers);
    expect(daemon?.id).toBe(daemonId);
    expect(daemon?.permissions).toEqual(["hub.execute"]);

    const wrong = await authenticateDaemon(
      ctx,
      new Headers({ authorization: "Bearer wrong", "x-paseo-daemon-id": daemonId }),
    );
    expect(wrong).toBeNull();

    // Plain-object headers work too.
    const plain = await authenticateDaemon(ctx, {
      Authorization: "Bearer daemon-secret-1",
      "X-Paseo-Daemon-Id": daemonId,
    });
    expect(plain?.id).toBe(daemonId);
  });

  it("PATCH updates permissions for the authenticated daemon only (removals only, F10)", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    const url = `https://hub.test/api/daemons/${daemonId}`;
    const ok = await handleDaemonPatch(
      ctx,
      new Request(url, {
        method: "PATCH",
        headers: { authorization: "Bearer daemon-secret-1", "content-type": "application/json" },
        body: JSON.stringify({ permissions: ["hub.execute", "hub.execute", "extra.perm"] }),
      }),
    );
    expect(ok.status).toBe(200);
    // F10: PATCH may only remove — "extra.perm" was never granted, so it is
    // intersected away instead of being added.
    expect(await ok.json()).toEqual({ permissions: ["hub.execute"] });

    const bad = await handleDaemonPatch(
      ctx,
      new Request(url, {
        method: "PATCH",
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: JSON.stringify({ permissions: [] }),
      }),
    );
    expect(bad.status).toBe(401);
  });

  it("DELETE revokes the daemon and closes its socket with 4403", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    ctx.fakes.sockets.setConnected(daemonId, 3);
    const response = await handleDaemonDelete(
      ctx,
      new Request(`https://hub.test/api/daemons/${daemonId}`, {
        method: "DELETE",
        headers: { authorization: "Bearer daemon-secret-1" },
      }),
    );
    expect(response.status).toBe(204);
    const row = ctx.sql.one<DaemonDbRow>("SELECT * FROM daemons WHERE id = ?", daemonId);
    expect(row?.status).toBe("revoked");
    expect(ctx.fakes.sockets.closed).toContainEqual({
      daemonId,
      code: 4403,
      reason: "revoked",
    });
    // A revoked daemon no longer authenticates.
    const after = await authenticateDaemon(
      ctx,
      new Headers({ authorization: "Bearer daemon-secret-1", "x-paseo-daemon-id": daemonId }),
    );
    expect(after).toBeNull();
  });

  it("panel revoke also closes with 4403 and audits", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    const revoked = revokeDaemon(ctx, daemonId, "panel");
    expect(revoked?.status).toBe("revoked");
    expect(ctx.fakes.sockets.closed).toContainEqual({
      daemonId,
      code: 4403,
      reason: "revoked",
    });
    const audit = ctx.sql.one<{ actor: string; action: string }>(
      "SELECT actor, action FROM audit_log WHERE action = 'daemon.revoke' ORDER BY id DESC LIMIT 1",
    );
    expect(audit).toEqual({ actor: "panel", action: "daemon.revoke" });
  });

  it("F1: the submitted verifier itself never works as a bearer credential", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    const verifierAsBearer = await authenticateDaemon(
      ctx,
      new Headers({
        authorization: `Bearer ${await upstreamVerifier("daemon-secret-1")}`,
        "x-paseo-daemon-id": daemonId,
      }),
    );
    expect(verifierAsBearer).toBeNull();
    const rawCredential = await authenticateDaemon(
      ctx,
      new Headers({
        authorization: "Bearer daemon-secret-1",
        "x-paseo-daemon-id": daemonId,
      }),
    );
    expect(rawCredential?.id).toBe(daemonId);
  });

  it("F1: enrollment rejects the non-upstream raw credential field", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    const body = await enrollBody(ctx, "daemon-secret-1", {
      credentialVerifier: undefined,
      credential: "daemon-secret-1",
    });
    const response = await handleEnroll(ctx, enrollRequest(token, body));
    expect(response.status).toBe(400);
    expect(ctx.sql.one("SELECT id FROM daemons")).toBeUndefined();
  });

  it("F2: empty pepper refuses enrollment with 503 and token creation", async () => {
    const ctx = makeTestContext();
    ctx.secrets.pepper = "";
    await expect(createEnrollmentToken(ctx)).rejects.toThrow(/hub_secrets_unconfigured/);
    await expect(credentialVerifierFor(ctx, "anything")).rejects.toThrow(/pepper/);

    const body = {
      daemonId: ctx.uuid(),
      idempotencyKey: ctx.uuid(),
      serverId: ctx.uuid(),
      credentialVerifier: await upstreamVerifier("daemon-secret-1"),
      permissions: ["hub.execute"],
    };
    const response = await handleEnroll(ctx, enrollRequest("some-token", body));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "hub_secrets_unconfigured" });
    expect(ctx.sql.one("SELECT id FROM daemons")).toBeUndefined();
  });

  it("F10: enrollment grants only the intersection with the token-approved set", async () => {
    const ctx = makeTestContext();
    // Panel approved nothing on this pairing code.
    const { token } = await createEnrollmentToken(ctx, { permissions: [] });
    const tokenRow = ctx.sql.one<{ permissions: string }>(
      "SELECT permissions FROM enrollment_tokens",
    );
    expect(tokenRow?.permissions).toBe("[]");
    const body = await enrollBody(ctx, "daemon-secret-1");
    const response = await handleEnroll(ctx, enrollRequest(token, body));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ permissions: [] });
    const row = ctx.sql.one<DaemonDbRow>("SELECT * FROM daemons WHERE id = ?", body.daemonId);
    expect(JSON.parse(row?.permissions ?? "null") as unknown).toEqual([]);
  });

  it("F10: PATCH cannot re-add hub.execute; only the panel (setDaemonExecute) can", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    const url = `https://hub.test/api/daemons/${daemonId}`;
    const headers = {
      authorization: "Bearer daemon-secret-1",
      "content-type": "application/json",
    };
    const remove = await handleDaemonPatch(
      ctx,
      new Request(url, { method: "PATCH", headers, body: JSON.stringify({ permissions: [] }) }),
    );
    expect(remove.status).toBe(200);
    expect(await remove.json()).toEqual({ permissions: [] });

    const reAdd = await handleDaemonPatch(
      ctx,
      new Request(url, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ permissions: ["hub.execute"] }),
      }),
    );
    expect(reAdd.status).toBe(200);
    expect(await reAdd.json()).toEqual({ permissions: [] });

    const restored = setDaemonExecute(ctx, daemonId, true, "panel");
    expect(restored?.permissions).toEqual(["hub.execute"]);
  });

  it("F16: replay requires the stored idempotency key and an active daemon", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    const body = await enrollBody(ctx, "daemon-secret-1");
    expect((await handleEnroll(ctx, enrollRequest(token, body))).status).toBe(200);
    const row = ctx.sql.one<{ idempotency_key: string | null }>(
      "SELECT idempotency_key FROM daemons WHERE id = ?",
      body.daemonId,
    );
    expect(row?.idempotency_key).toBe(body.idempotencyKey);

    // Same everything: replay succeeds.
    expect((await handleEnroll(ctx, enrollRequest(token, body))).status).toBe(200);
    // Different idempotency key: no replay (token already consumed) => 401.
    const otherKey = { ...body, idempotencyKey: ctx.uuid() };
    expect((await handleEnroll(ctx, enrollRequest(token, otherKey))).status).toBe(401);

    // After revocation the same replay is refused (status must be active).
    revokeDaemon(ctx, body.daemonId, "panel");
    expect((await handleEnroll(ctx, enrollRequest(token, body))).status).toBe(401);
  });

  it("Fix 1: pairing key exchanges for a 201 enrollment token that enrolls with the approved permissions", async () => {
    const ctx = makeTestContext();
    const { token: pairingKey, expiresAt } = await createPairingKey(ctx, {
      permissions: ["hub.execute"],
    });
    expect(pairingKey.length).toBeGreaterThanOrEqual(32);
    expect(expiresAt).toBe(ctx.now() + 10 * 60_000);
    // Only a verifier is stored.
    const stored = ctx.sql.one<{ verifier: string }>("SELECT verifier FROM pairing_keys");
    expect(stored?.verifier).not.toContain(pairingKey);

    const exchange = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${pairingKey}` },
      }),
    );
    expect(exchange.status).toBe(201);
    const issued = (await exchange.json()) as { token: string; expiresAt: string };
    expect(Object.keys(issued).sort()).toEqual(["expiresAt", "token"]);
    expect(issued.token.length).toBeGreaterThanOrEqual(32);
    expect(issued.expiresAt).toBe(new Date(ctx.now() + 10 * 60_000).toISOString());
    // Pairing key consumed; enrollment token row carries approved permissions.
    expect(ctx.sql.one("SELECT id FROM pairing_keys")).toBeUndefined();
    const tokenRow = ctx.sql.one<{ permissions: string }>(
      "SELECT permissions FROM enrollment_tokens",
    );
    expect(JSON.parse(tokenRow?.permissions ?? "null")).toEqual(["hub.execute"]);

    // The issued token enrolls exactly like a directly created one.
    const body = await enrollBody(ctx, "daemon-secret-1");
    const enrolled = await handleEnroll(ctx, enrollRequest(issued.token, body));
    expect(enrolled.status).toBe(200);
    expect(await enrolled.json()).toMatchObject({ permissions: ["hub.execute"] });

    // One-time: the pairing key cannot be exchanged twice.
    const replay = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${pairingKey}` },
      }),
    );
    expect(replay.status).toBe(401);
  });

  it("Fix 1: exchange rejects missing/invalid/expired keys with 401 and empty pepper with 503", async () => {
    const ctx = makeTestContext();
    const missing = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", { method: "POST" }),
    );
    expect(missing.status).toBe(401);

    const invalid = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: "Bearer not-a-pairing-key" },
      }),
    );
    expect(invalid.status).toBe(401);

    const { token } = await createPairingKey(ctx);
    ctx.clock.advance(10 * 60_000 + 1);
    const expired = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(expired.status).toBe(401);

    const noPepper = makeTestContext();
    noPepper.secrets.pepper = "";
    const unconfigured = await handleIssueEnrollmentToken(
      noPepper,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: "Bearer whatever" },
      }),
    );
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ error: "hub_secrets_unconfigured" });
  });

  it("Fix 2: PUBLIC_URL mismatch returns 409 in both handlers without consuming the credential", async () => {
    const ctx = makeTestContext();
    // Enrollment via the wrong origin: token survives for the right origin.
    const { token } = await createEnrollmentToken(ctx);
    const body = await enrollBody(ctx, "daemon-secret-1");
    const wrongOriginEnroll = await handleEnroll(
      ctx,
      new Request("https://wrong.test/api/daemons/enroll", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(wrongOriginEnroll.status).toBe(409);
    expect(await wrongOriginEnroll.json()).toEqual({
      error: "public_url_mismatch",
      expected: "https://hub.test",
    });
    expect(ctx.sql.one("SELECT verifier FROM enrollment_tokens")).toBeDefined();
    const rightOriginEnroll = await handleEnroll(ctx, enrollRequest(token, body));
    expect(rightOriginEnroll.status).toBe(200);

    // Exchange via the wrong origin: pairing key survives.
    const { token: pairingKey } = await createPairingKey(ctx);
    const wrongOriginExchange = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://wrong.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${pairingKey}` },
      }),
    );
    expect(wrongOriginExchange.status).toBe(409);
    expect(await wrongOriginExchange.json()).toEqual({
      error: "public_url_mismatch",
      expected: "https://hub.test",
    });
    expect(ctx.sql.one("SELECT verifier FROM pairing_keys")).toBeDefined();
    const rightOriginExchange = await handleIssueEnrollmentToken(
      ctx,
      new Request("https://hub.test/api/v1/daemons/enrollment-tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${pairingKey}` },
      }),
    );
    expect(rightOriginExchange.status).toBe(201);
  });

  it("F11: enroll and PATCH reject bodies over 64 KiB with 413", async () => {
    const ctx = makeTestContext();
    const { token } = await createEnrollmentToken(ctx);
    const huge = JSON.stringify({ pad: "x".repeat(70 * 1024) });
    const enrollResponse = await handleEnroll(
      ctx,
      new Request("https://hub.test/api/daemons/enroll", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: huge,
      }),
    );
    expect(enrollResponse.status).toBe(413);

    const { daemonId } = await enrollOk(ctx, "daemon-secret-1");
    const patchResponse = await handleDaemonPatch(
      ctx,
      new Request(`https://hub.test/api/daemons/${daemonId}`, {
        method: "PATCH",
        headers: { authorization: "Bearer daemon-secret-1", "content-type": "application/json" },
        body: huge,
      }),
    );
    expect(patchResponse.status).toBe(413);
  });
});
