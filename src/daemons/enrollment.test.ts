import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import {
  authenticateDaemon,
  createEnrollmentToken,
  credentialVerifierFor,
  handleDaemonDelete,
  handleDaemonPatch,
  handleEnroll,
} from "./enrollment";
import { base64urlEncode, sha256Bytes } from "../security/crypto";
import { revokeDaemon } from "./admin";

async function upstreamVerifier(credential: string): Promise<string> {
  return base64urlEncode(await sha256Bytes(credential));
}

async function enrollBody(ctx: TestContext, credential: string, overrides: Record<string, unknown> = {}) {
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

async function enrollOk(ctx: TestContext, credential = "daemon-secret-1", overrides: Record<string, unknown> = {}) {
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
    const tokenRow = ctx.sql.one<{ verifier: string }>(
      "SELECT verifier FROM enrollment_tokens",
    );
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

  it("PATCH updates permissions for the authenticated daemon only", async () => {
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
    expect(await ok.json()).toEqual({ permissions: ["hub.execute", "extra.perm"] });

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
});
