import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { createEnrollmentToken, getDaemonById, handleEnroll } from "./enrollment";
import { acceptSession, closeSession, getDaemonFeatures, handleFrame } from "./session";
import { sendRpc } from "./rpc";
import { base64urlEncode, sha256Bytes } from "../security/crypto";

async function makeDaemon(ctx: TestContext): Promise<string> {
  const { token } = await createEnrollmentToken(ctx);
  const credential = "daemon-secret-1";
  const daemonId = ctx.uuid();
  const response = await handleEnroll(
    ctx,
    new Request("https://hub.test/api/daemons/enroll", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        daemonId,
        idempotencyKey: ctx.uuid(),
        hostname: "linux-box",
        serverId: ctx.uuid(),
        credentialVerifier: base64urlEncode(await sha256Bytes(credential)),
        permissions: ["hub.execute"],
      }),
    }),
  );
  expect(response.status).toBe(200);
  return daemonId;
}

function serverInfoFrame(permissions: string[] = ["hub.execute"]): string {
  return JSON.stringify({
    type: "session",
    message: {
      type: "status",
      payload: {
        status: "server_info",
        permissions,
        features: { hubAgentRpc: true, agentRequestReceipts: true },
      },
    },
  });
}

describe("daemon sessions", () => {
  it("acceptSession bumps the generation, marks old RPCs lost, and builds the upstream hello", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const daemon = getDaemonById(ctx, daemonId);
    expect(daemon?.generation).toBe(0);

    const first = acceptSession(ctx, daemonId);
    expect(first.generation).toBe(1);
    expect(JSON.parse(first.helloFrame)).toEqual({
      type: "hello",
      clientId: `hub:${daemonId}`,
      clientType: "hub",
      capabilities: {
        all_providers: true,
        selective_agent_timeline: true,
        background_agents: true,
      },
      protocolVersion: 1,
    });

    // A sent RPC on generation 1…
    ctx.fakes.sockets.setConnected(daemonId, 1);
    const requestId = sendRpc(ctx, daemonId, "create_agent", {
      type: "create_agent_request",
      idempotencyKey: "exec-1",
    }, "exec-1");
    expect(requestId).not.toBeNull();
    const before = ctx.sql.one<{ status: string }>(
      "SELECT status FROM pending_rpcs WHERE request_id = ?",
      requestId as string,
    );
    expect(before?.status).toBe("sent");

    // …is lost when a new session replaces it.
    const second = acceptSession(ctx, daemonId);
    expect(second.generation).toBe(2);
    const after = ctx.sql.one<{ status: string }>(
      "SELECT status FROM pending_rpcs WHERE request_id = ?",
      requestId as string,
    );
    expect(after?.status).toBe("lost");
    expect(getDaemonById(ctx, daemonId)?.generation).toBe(2);
  });

  it("server_info with matching permissions marks connected, records features, calls onConnected", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const { generation } = acceptSession(ctx, daemonId);
    ctx.fakes.sockets.setConnected(daemonId, generation);
    await handleFrame(ctx, daemonId, generation, serverInfoFrame());
    const daemon = getDaemonById(ctx, daemonId);
    expect(daemon?.connected).toBe(true);
    expect(daemon?.lastSeenAt).toBe(ctx.now());
    expect(getDaemonFeatures(ctx, daemonId)).toMatchObject({
      hubAgentRpc: true,
      agentRequestReceipts: true,
    });
    expect(ctx.fakes.dispatcher.calls).toContainEqual({
      method: "onConnected",
      args: [daemonId, generation],
    });
  });

  it("server_info permission mismatch closes with 4403", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const { generation } = acceptSession(ctx, daemonId);
    ctx.fakes.sockets.setConnected(daemonId, generation);
    await handleFrame(ctx, daemonId, generation, serverInfoFrame([]));
    expect(ctx.fakes.sockets.closed).toContainEqual({
      daemonId,
      code: 4403,
      reason: "daemon session permissions do not match enrollment",
    });
    expect(getDaemonById(ctx, daemonId)?.connected).toBe(false);
  });

  it("ignores frames from a stale generation entirely", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const { generation } = acceptSession(ctx, daemonId);
    await handleFrame(ctx, daemonId, generation + 99, serverInfoFrame());
    expect(getDaemonById(ctx, daemonId)?.connected).toBe(false);
    expect(ctx.fakes.sockets.closed).toEqual([]);
    // Even malformed JSON from a stale generation does not close anything.
    await handleFrame(ctx, daemonId, generation + 99, "not json");
    expect(ctx.fakes.sockets.closed).toEqual([]);
  });

  it("invalid JSON on the current generation closes with 4400", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const { generation } = acceptSession(ctx, daemonId);
    ctx.fakes.sockets.setConnected(daemonId, generation);
    await handleFrame(ctx, daemonId, generation, serverInfoFrame());
    await handleFrame(ctx, daemonId, generation, "{broken");
    expect(ctx.fakes.sockets.closed).toContainEqual({
      daemonId,
      code: 4400,
      reason: "invalid daemon message",
    });
    expect(getDaemonById(ctx, daemonId)?.connected).toBe(false);
  });

  it("closeSession only disconnects the current generation", async () => {
    const ctx = makeTestContext();
    const daemonId = await makeDaemon(ctx);
    const { generation } = acceptSession(ctx, daemonId);
    ctx.fakes.sockets.setConnected(daemonId, generation);
    await handleFrame(ctx, daemonId, generation, serverInfoFrame());
    expect(getDaemonById(ctx, daemonId)?.connected).toBe(true);
    closeSession(ctx, daemonId, generation + 5);
    expect(getDaemonById(ctx, daemonId)?.connected).toBe(true);
    closeSession(ctx, daemonId, generation);
    expect(getDaemonById(ctx, daemonId)?.connected).toBe(false);
  });
});
