import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { getDaemonById } from "./enrollment";
import { acceptSession, handleFrame } from "./session";
import { requestDaemonProjects } from "./projects";

async function seedSession(
  ctx: TestContext,
  options: { protocol?: "session-v1" | "legacy"; connected?: boolean } = {},
): Promise<{ daemonId: string; generation: number }> {
  const daemonId = ctx.uuid();
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, " +
      "credential_verifier, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 1, ?, ?, ?)",
    daemonId,
    `box-${daemonId.slice(0, 4)}`,
    daemonId,
    "Box",
    "box.local",
    "linux",
    "1.0.0",
    JSON.stringify(["hub.execute"]),
    "verifier",
    options.connected === false ? 0 : 1,
    ctx.now(),
    ctx.now(),
  );
  const accepted = acceptSession(ctx, daemonId, {
    sessionProtocol: options.protocol ?? "session-v1",
  });
  if (options.connected !== false) {
    ctx.fakes.sockets.setConnected(daemonId, accepted.generation);
  }
  return { daemonId, generation: accepted.generation };
}

function sentProjectRequest(
  ctx: TestContext,
  daemonId: string,
): {
  requestId: string;
  message: Record<string, unknown>;
} {
  const frames = ctx.fakes.sockets.framesFor(daemonId);
  const last = frames[frames.length - 1];
  if (last === undefined) throw new Error("no frame sent");
  const parsed = JSON.parse(last) as { message: Record<string, unknown> };
  return { requestId: String(parsed.message["requestId"]), message: parsed.message };
}

describe("daemon project list", () => {
  it("sends project.list.request and maps project.list.response into suggestions", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedSession(ctx);
    const pending = requestDaemonProjects(ctx, daemonId);
    const { requestId, message } = sentProjectRequest(ctx, daemonId);
    expect(message).toEqual({ type: "project.list.request", requestId });
    expect(getDaemonById(ctx, daemonId)?.generation).toBe(generation);

    await handleFrame(
      ctx,
      daemonId,
      generation,
      JSON.stringify({
        type: "session",
        message: {
          type: "project.list.response",
          payload: {
            requestId,
            projects: [
              {
                projectId: "p1",
                projectDisplayName: "hub",
                projectCustomName: null,
                projectRootPath: "/home/dev/hub",
              },
              {
                projectId: "p2",
                projectDisplayName: "notes",
                projectCustomName: "Paseo Notes",
                projectRootPath: "/home/dev/notes",
              },
              { projectId: "bad", projectRootPath: "" },
            ],
          },
        },
      }),
    );
    await expect(pending).resolves.toEqual([
      { id: "p1", name: "hub", rootPath: "/home/dev/hub" },
      { id: "p2", name: "Paseo Notes", rootPath: "/home/dev/notes" },
    ]);
    const row = ctx.sql.one<{ status: string }>(
      "SELECT status FROM pending_rpcs WHERE request_id = ?",
      requestId,
    );
    expect(row?.status).toBe("answered");
  });

  it("returns no suggestions for legacy sessions, offline daemons and withheld rpc_error replies", async () => {
    const legacyCtx = makeTestContext();
    const legacy = await seedSession(legacyCtx, { protocol: "legacy" });
    expect(await requestDaemonProjects(legacyCtx, legacy.daemonId)).toEqual([]);
    expect(legacyCtx.fakes.sockets.framesFor(legacy.daemonId)).toEqual([]);

    const offlineCtx = makeTestContext();
    const offline = await seedSession(offlineCtx, { connected: false });
    expect(await requestDaemonProjects(offlineCtx, offline.daemonId)).toEqual([]);

    const ctx = makeTestContext();
    const { daemonId, generation } = await seedSession(ctx);
    const pending = requestDaemonProjects(ctx, daemonId);
    const { requestId } = sentProjectRequest(ctx, daemonId);
    await handleFrame(
      ctx,
      daemonId,
      generation,
      JSON.stringify({
        type: "session",
        message: {
          type: "rpc_error",
          payload: { requestId, error: "access denied", code: "access_denied" },
        },
      }),
    );
    await expect(pending).resolves.toEqual([]);
  });

  it("times out an unanswered request and marks its pending row timed_out", async () => {
    const ctx = makeTestContext();
    const { daemonId } = await seedSession(ctx);
    const result = await requestDaemonProjects(ctx, daemonId, 5);
    expect(result).toEqual([]);
    const row = ctx.sql.one<{ status: string }>(
      "SELECT status FROM pending_rpcs ORDER BY created_at DESC LIMIT 1",
    );
    expect(row?.status).toBe("timed_out");
  });
});
