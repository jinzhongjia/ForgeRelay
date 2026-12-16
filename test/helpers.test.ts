import { describe, expect, it } from "vitest";
import { audit } from "../src/hub/audit";
import { makeTestContext, TEST_EPOCH_MS } from "./helpers";

describe("makeTestContext", () => {
  it("builds a migrated context with fixed identity fields", () => {
    const { ctx } = makeTestContext();
    expect(ctx.publicUrl).toBe("https://hub.test");
    expect(ctx.secrets.webhookSecret).toBe("test-webhook-secret");
    expect(ctx.secrets.pepper).toBe("test-pepper");
    const meta = ctx.sql.one<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'schema_version'",
    );
    expect(meta?.value).toBe("12");
  });

  it("clock advances and sets ctx.now()", () => {
    const { ctx, clock } = makeTestContext();
    expect(ctx.now()).toBe(TEST_EPOCH_MS);
    clock.advance(60_000);
    expect(ctx.now()).toBe(TEST_EPOCH_MS + 60_000);
    expect(clock.now()).toBe(TEST_EPOCH_MS + 60_000);
    clock.set(42);
    expect(ctx.now()).toBe(42);
  });

  it("also exposes clock/fakes on the context object itself", () => {
    const testCtx = makeTestContext();
    expect(testCtx.ctx).toBe(testCtx);
    testCtx.clock.advance(5);
    expect(testCtx.now()).toBe(TEST_EPOCH_MS + 5);
    expect(testCtx.fakes.github).toBeDefined();
  });

  it("uuid() and randomBytes() are deterministic per context", () => {
    const a = makeTestContext();
    const b = makeTestContext();
    expect(a.ctx.uuid()).toBe(b.ctx.uuid());
    expect(a.ctx.uuid()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(Array.from(a.ctx.randomBytes(8))).toEqual(
      Array.from(b.ctx.randomBytes(8)),
    );
    expect(a.ctx.randomBytes(4)).not.toEqual(a.ctx.randomBytes(4));
  });

  it("fake GitHubClient records calls and returns configurable values", async () => {
    const { ctx, fakes } = makeTestContext();
    fakes.github.results.createComment = { id: 99, url: "https://github.test/r/99" };

    // The fake returns deterministic reaction ids (first is 1000).
    await expect(
      ctx.github.addReaction(7, "o/r", { kind: "issue", number: 3 }, "eyes"),
    ).resolves.toBe(1000);
    await ctx.github.deleteReaction(7, "o/r", { kind: "issue", number: 3 }, 1000);
    const comment = await ctx.github.createComment(7, "o/r", 3, "hello");

    expect(comment).toEqual({ id: 99, url: "https://github.test/r/99" });
    expect(fakes.github.calls.map((call) => call.method)).toEqual([
      "addReaction",
      "deleteReaction",
      "createComment",
    ]);
    expect(fakes.github.calls[1]?.args).toEqual([
      7,
      "o/r",
      { kind: "issue", number: 3 },
      1000,
    ]);
    expect(fakes.github.calls[2]?.args).toEqual([7, "o/r", 3, "hello"]);
  });

  it("fake classifier records inputs and returns a configurable result", async () => {
    const { ctx, fakes } = makeTestContext({
      classifierResult: {
        device: "win-box",
        confidence: 0.9,
        reason: "mentions PowerShell",
        model: "fake-model",
      },
    });
    const input = {
      repo: "o/r",
      eventType: "issue_comment_created",
      title: "path bug",
      body: "PowerShell breaks paths",
      labels: [],
      files: [],
      candidates: [{ name: "win-box", profile: "windows", queueDepth: 0 }],
    };
    const result = await ctx.classifier.classify(input);
    expect(result.device).toBe("win-box");
    expect(fakes.classifier.inputs).toEqual([input]);
    expect(fakes.classifier.calls).toEqual([input]);

    fakes.classifier.result = {
      device: "unsure",
      confidence: 0.1,
      reason: "changed",
      model: "fake-model",
    };
    expect((await ctx.classifier.classify(input)).device).toBe("unsure");
    expect(fakes.classifier.inputs).toHaveLength(2);
  });

  it("fake SocketTransport records frames per daemon and honors connection state", () => {
    const { ctx, fakes } = makeTestContext();
    expect(ctx.sockets.send("daemon-1", "frame-1")).toBe(false);
    expect(ctx.sockets.connected("daemon-1")).toBeUndefined();
    expect(fakes.sockets.framesFor("daemon-1")).toEqual([]);

    fakes.sockets.setConnected("daemon-1", 3);
    expect(ctx.sockets.connected("daemon-1")).toEqual({ generation: 3 });
    expect(ctx.sockets.send("daemon-1", "frame-2")).toBe(true);
    expect(ctx.sockets.send("daemon-1", "frame-3")).toBe(true);
    expect(fakes.sockets.framesFor("daemon-1")).toEqual(["frame-2", "frame-3"]);
    expect(fakes.sockets.attempts).toHaveLength(3);

    ctx.sockets.close("daemon-1", 4403, "revoked");
    expect(ctx.sockets.connected("daemon-1")).toBeUndefined();
    expect(fakes.sockets.closed).toEqual([
      { daemonId: "daemon-1", code: 4403, reason: "revoked" },
    ]);
  });

  it("fake Dispatcher records calls and returns a configurable outcome", async () => {
    const { ctx, fakes } = makeTestContext();
    expect(await ctx.dispatcher.tryDispatch(ctx, "run-1")).toBe("dispatched");
    fakes.dispatcher.outcome = "queued";
    expect(await ctx.dispatcher.tryDispatch(ctx, "run-2")).toBe("queued");
    expect(fakes.dispatcher.tryDispatchCalls).toEqual(["run-1", "run-2"]);
    expect(ctx.dispatcher.nextTimerAt(ctx)).toBeNull();
    fakes.dispatcher.nextTimer = 123_456;
    expect(ctx.dispatcher.nextTimerAt(ctx)).toBe(123_456);
  });

  it("ctx.log records entries with the current clock time", () => {
    const { ctx, clock, fakes } = makeTestContext();
    ctx.log("info", "test.event", { runId: "run-1" });
    clock.advance(1000);
    ctx.log("warn", "test.other");
    expect(fakes.logs).toEqual([
      {
        level: "info",
        event: "test.event",
        fields: { runId: "run-1" },
        at: TEST_EPOCH_MS,
      },
      { level: "warn", event: "test.other", fields: undefined, at: TEST_EPOCH_MS + 1000 },
    ]);
  });

  it("overrides replace context fields", () => {
    const { ctx } = makeTestContext({
      publicUrl: "https://example.test",
      secrets: {
        webhookSecret: "s",
        pepper: "p",
        completionSecret: "c",
        appId: "42",
        appPrivateKeyPem: "pem",
      },
    });
    expect(ctx.publicUrl).toBe("https://example.test");
    expect(ctx.secrets.appId).toBe("42");
  });

  it("audit() appends rows an audit consumer can read back", () => {
    const { ctx, clock } = makeTestContext();
    audit(ctx, "panel:user", "daemon.revoke", "daemon-1", { reason: "test" });
    clock.advance(10);
    audit(ctx, "system", "config.save");
    const rows = ctx.sql.all<{ actor: string; action: string; target: string | null; detail: string | null }>(
      "SELECT actor, action, target, detail FROM audit_log ORDER BY id",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.target).toBe("daemon-1");
    expect(rows[0]?.detail).toContain("test");
    expect(rows[1]?.target).toBeNull();
    expect(rows[1]?.detail).toBeNull();
  });
});
