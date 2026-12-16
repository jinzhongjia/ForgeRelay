import { describe, expect, it } from "vitest";
import { makeTestContext } from "../../test/helpers";
import { lastSent, nextSent, reply, seedProviderDaemon } from "../../test/daemon-providers";
import {
  LIMITS,
  normalizeCwd,
  parseProviderSnapshot,
  refreshProviderSnapshot,
  requestAgentValidation,
  requestProviderSnapshot,
} from "./providers";

const SNAPSHOT_PAYLOAD = {
  entries: [
    {
      provider: "claude",
      label: "Claude",
      status: "ready",
      enabled: true,
      defaultModeId: "default",
      models: [
        {
          provider: "claude",
          id: "sonnet",
          label: "Sonnet",
          isDefault: true,
          metadata: { apiKey: "sk-should-never-leave" },
          thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
          defaultThinkingOptionId: "high",
        },
      ],
      modes: [
        { id: "default", label: "Default" },
        { id: "bypassPermissions", label: "Bypass" },
      ],
    },
    { provider: "codex", status: "error", error: "codex not installed" },
  ],
  generatedAt: "2026-12-15T00:00:00.000Z",
};

describe("provider snapshot", () => {
  it("sends get_providers_snapshot_request with cwd and returns a bounded, metadata-free snapshot", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    const pending = requestProviderSnapshot(ctx, daemonId, { cwd: "/srv/repo" });
    const sent = lastSent(ctx, daemonId)!;
    expect(sent).toEqual({
      type: "get_providers_snapshot_request",
      cwd: "/srv/repo",
      requestId: sent["requestId"],
    });
    await reply(ctx, daemonId, generation, "get_providers_snapshot_response", {
      requestId: sent["requestId"],
      ...SNAPSHOT_PAYLOAD,
    });
    const outcome = await pending;
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.snapshot.entries.map((entry) => entry.provider)).toEqual(["claude", "codex"]);
    expect(outcome.snapshot.entries[0]!.models[0]).toEqual({
      id: "sonnet",
      label: "Sonnet",
      description: null,
      aliases: [],
      isDefault: true,
      isSelectable: true,
      thinkingOptions: [{ id: "high", label: "High", description: null, isDefault: true }],
      defaultThinkingOptionId: "high",
    });
    expect(outcome.snapshot.entries[1]).toMatchObject({
      status: "error",
      enabled: true,
      error: "codex not installed",
    });
    expect(JSON.stringify(outcome)).not.toContain("sk-should-never-leave");
    // The daemon reply body is never persisted.
    const row = ctx.sql.one<{ status: string; response: string | null }>(
      "SELECT status, response FROM pending_rpcs WHERE request_id = ?",
      String(sent["requestId"]),
    );
    expect(row).toEqual({ status: "answered", response: null });
  });

  it("serves a cached snapshot for the same daemon/generation/cwd and re-asks after refresh", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    const first = requestProviderSnapshot(ctx, daemonId);
    await reply(ctx, daemonId, generation, "get_providers_snapshot_response", {
      requestId: lastSent(ctx, daemonId)!["requestId"],
      ...SNAPSHOT_PAYLOAD,
    });
    expect((await first).ok).toBe(true);
    const framesBefore = ctx.fakes.sockets.framesFor(daemonId).length;
    expect((await requestProviderSnapshot(ctx, daemonId)).ok).toBe(true);
    expect(ctx.fakes.sockets.framesFor(daemonId).length).toBe(framesBefore);

    const refreshed = refreshProviderSnapshot(ctx, daemonId);
    const refresh = await nextSent(
      ctx,
      daemonId,
      "refresh_providers_snapshot_request",
      framesBefore,
    );
    await reply(ctx, daemonId, generation, "refresh_providers_snapshot_response", {
      requestId: refresh["requestId"],
      acknowledged: true,
    });
    const get = await nextSent(ctx, daemonId, "get_providers_snapshot_request", framesBefore + 1);
    await reply(ctx, daemonId, generation, "get_providers_snapshot_response", {
      requestId: get["requestId"],
      entries: [],
      generatedAt: "later",
    });
    const outcome = await refreshed;
    expect(outcome).toEqual({ ok: true, snapshot: { entries: [], generatedAt: "later" } });
  });

  it("degrades without sending for offline, legacy and feature-less daemons", async () => {
    const offline = makeTestContext();
    const a = await seedProviderDaemon(offline, { connected: false });
    expect(await requestProviderSnapshot(offline, a.daemonId)).toEqual({
      ok: false,
      reason: "offline",
    });

    const legacy = makeTestContext();
    const b = await seedProviderDaemon(legacy, { protocol: "legacy" });
    expect(await requestProviderSnapshot(legacy, b.daemonId)).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(legacy.fakes.sockets.framesFor(b.daemonId)).toEqual([]);

    const old = makeTestContext();
    const c = await seedProviderDaemon(old, { providersSnapshot: false });
    expect(await requestProviderSnapshot(old, c.daemonId)).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(old.fakes.sockets.framesFor(c.daemonId).filter((f) => f.includes("providers"))).toEqual(
      [],
    );
  });

  it("times out and maps rpc_error / unacknowledged refresh to error", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    expect(await requestProviderSnapshot(ctx, daemonId, { timeoutMs: 5 })).toEqual({
      ok: false,
      reason: "timeout",
    });

    const pending = requestProviderSnapshot(ctx, daemonId, { cwd: "/x" });
    await reply(ctx, daemonId, generation, "rpc_error", {
      requestId: lastSent(ctx, daemonId)!["requestId"],
      error: "boom",
    });
    expect(await pending).toEqual({ ok: false, reason: "error" });

    const refresh = refreshProviderSnapshot(ctx, daemonId);
    await reply(ctx, daemonId, generation, "refresh_providers_snapshot_response", {
      requestId: lastSent(ctx, daemonId)!["requestId"],
      acknowledged: false,
    });
    expect(await refresh).toEqual({ ok: false, reason: "error" });
  });

  it("ignores replies from another generation or with the wrong response type", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    const pending = requestProviderSnapshot(ctx, daemonId, { timeoutMs: 30 });
    const requestId = lastSent(ctx, daemonId)!["requestId"];
    await reply(ctx, daemonId, generation + 1, "get_providers_snapshot_response", {
      requestId,
      ...SNAPSHOT_PAYLOAD,
    });
    await reply(ctx, daemonId, generation, "hub.execution.agent.validate.response", {
      requestId,
      valid: true,
      issues: [],
      error: null,
    });
    expect(await pending).toEqual({ ok: false, reason: "timeout" });
  });
});

describe("credential masking (issue #1, option 2)", () => {
  it("masks credentials in provider errors and validation messages from the daemon", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    const snapshot = requestProviderSnapshot(ctx, daemonId);
    await reply(ctx, daemonId, generation, "get_providers_snapshot_response", {
      requestId: lastSent(ctx, daemonId)!["requestId"],
      entries: [
        {
          provider: "claude",
          status: "error",
          error: "Invalid API key: sk-ant-api03-SECRETsecret1234567890",
        },
      ],
    });
    const outcome = await snapshot;
    expect(outcome.ok && outcome.snapshot.entries[0]!.error).toBe("Invalid API key: ***");

    const validation = requestAgentValidation(ctx, daemonId, { provider: "claude" }, "/x");
    await reply(ctx, daemonId, generation, "hub.execution.agent.validate.response", {
      requestId: lastSent(ctx, daemonId)!["requestId"],
      valid: false,
      issues: [
        { path: ["provider"], message: "proxy https://bot:hunter2pass@proxy.local refused" },
      ],
      error: null,
    });
    expect(await validation).toEqual({
      ok: true,
      valid: false,
      issues: [{ path: ["provider"], message: "proxy https://***@proxy.local refused" }],
    });
  });
});

describe("agent validation request", () => {
  it("sends the agent with modeId/providerOptions and returns daemon issues", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    const pending = requestAgentValidation(
      ctx,
      daemonId,
      {
        provider: "claude",
        model: "nope",
        mode: "weird",
        thinkingOptionId: "high",
        options: { a: 1 },
      },
      "/srv/repo",
    );
    const sent = lastSent(ctx, daemonId)!;
    expect(sent).toEqual({
      type: "hub.execution.agent.validate.request",
      requestId: sent["requestId"],
      cwd: "/srv/repo",
      provider: "claude",
      model: "nope",
      modeId: "weird",
      thinkingOptionId: "high",
      providerOptions: { a: 1 },
    });
    await reply(ctx, daemonId, generation, "hub.execution.agent.validate.response", {
      requestId: sent["requestId"],
      valid: false,
      issues: [
        { path: ["model"], message: "Model 'nope' is not available" },
        { path: ["modeId"], message: "Mode 'weird' is not available" },
      ],
      error: null,
    });
    expect(await pending).toEqual({
      ok: true,
      valid: false,
      issues: [
        { path: ["model"], message: "Model 'nope' is not available" },
        { path: ["modeId"], message: "Mode 'weird' is not available" },
      ],
    });
  });

  it("refuses daemons without hub.execute and degrades on daemon error", async () => {
    const noExec = makeTestContext();
    const a = await seedProviderDaemon(noExec, { execute: false });
    expect(await requestAgentValidation(noExec, a.daemonId, { provider: "claude" }, "/x")).toEqual({
      ok: false,
      reason: "not_executable",
      message: null,
    });

    const ctx = makeTestContext();
    const { daemonId, generation } = await seedProviderDaemon(ctx);
    const pending = requestAgentValidation(ctx, daemonId, { provider: "claude" }, "/x");
    await reply(ctx, daemonId, generation, "hub.execution.agent.validate.response", {
      requestId: lastSent(ctx, daemonId)!["requestId"],
      valid: false,
      issues: [],
      error: "catalog unavailable",
    });
    expect(await pending).toEqual({ ok: false, reason: "error", message: "catalog unavailable" });
  });
});

describe("parsing limits", () => {
  it("caps entries/models and drops malformed records", () => {
    const entries = Array.from({ length: LIMITS.entries + 10 }, (_, index) => ({
      provider: `p${index}`,
      status: "ready",
      models: Array.from({ length: LIMITS.modelsPerEntry + 5 }, (_, m) => ({
        id: `m${m}`,
        label: "x".repeat(10_000),
      })),
    }));
    const snapshot = parseProviderSnapshot({
      entries: [
        { provider: "", status: "ready" },
        { provider: "bad", status: "weird" },
        ...entries,
      ],
    });
    // The cap bounds raw input (work), so the two malformed leaders count.
    expect(snapshot.entries.length).toBe(LIMITS.entries - 2);
    expect(snapshot.entries[0]!.models.length).toBe(LIMITS.modelsPerEntry);
    expect(snapshot.entries[0]!.models[0]!.label.length).toBe(LIMITS.labelChars);
  });

  it("normalizes cwd", () => {
    expect(normalizeCwd(null)).toBeUndefined();
    expect(normalizeCwd("")).toBeUndefined();
    expect(normalizeCwd("/srv/repo")).toBe("/srv/repo");
    expect(normalizeCwd("/srv/\nrepo")).toBeNull();
    expect(normalizeCwd("/".repeat(5000))).toBeNull();
  });
});
