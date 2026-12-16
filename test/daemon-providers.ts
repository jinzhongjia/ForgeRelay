import type { TestContext } from "./helpers";
import { acceptSession, handleFrame, recordDaemonFeatures } from "../src/daemons/session";

// Shared fixtures for provider-snapshot / agent-validation tests: a
// session-v1 daemon advertising `providersSnapshot`, frame inspection, and
// daemon replies driven through the real session.handleFrame.

export async function seedProviderDaemon(
  ctx: TestContext,
  options: {
    protocol?: "session-v1" | "legacy";
    connected?: boolean;
    providersSnapshot?: boolean;
    execute?: boolean;
    slug?: string;
  } = {},
): Promise<{ daemonId: string; generation: number; slug: string }> {
  const daemonId = ctx.uuid();
  const slug = options.slug ?? `box-${daemonId.slice(-4)}`;
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, machine_id, name, hostname, platform, version, permissions, " +
      "credential_verifier, status, generation, max_concurrent, connected, last_seen_at, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 1, ?, ?, ?)",
    daemonId,
    slug,
    daemonId,
    "Box",
    "box.local",
    "linux",
    "1.0.0",
    JSON.stringify(options.execute === false ? [] : ["hub.execute"]),
    "verifier-secret-canary",
    options.connected === false ? 0 : 1,
    ctx.now(),
    ctx.now(),
  );
  const accepted = acceptSession(ctx, daemonId, {
    sessionProtocol: options.protocol ?? "session-v1",
  });
  if (options.providersSnapshot !== false) {
    recordDaemonFeatures(ctx, daemonId, {
      hubAgentRpc: true,
      agentRequestReceipts: true,
      providersSnapshot: true,
    });
  }
  if (options.connected !== false) ctx.fakes.sockets.setConnected(daemonId, accepted.generation);
  return { daemonId, generation: accepted.generation, slug };
}

export function lastSent(ctx: TestContext, daemonId: string): Record<string, unknown> | undefined {
  const frames = ctx.fakes.sockets.framesFor(daemonId);
  const last = frames[frames.length - 1];
  if (last === undefined) return undefined;
  return (JSON.parse(last) as { message: Record<string, unknown> }).message;
}

/** Wait (microtask/timer ticks) until a new frame of `type` is sent; returns its message. */
export async function nextSent(
  ctx: TestContext,
  daemonId: string,
  type: string,
  after = 0,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const frames = ctx.fakes.sockets.framesFor(daemonId);
    for (const frame of frames.slice(after)) {
      const message = (JSON.parse(frame) as { message: Record<string, unknown> }).message;
      if (message["type"] === type) return message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`no ${type} frame sent`);
}

export async function reply(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await handleFrame(
    ctx,
    daemonId,
    generation,
    JSON.stringify({ type: "session", message: { type, payload } }),
  );
}
