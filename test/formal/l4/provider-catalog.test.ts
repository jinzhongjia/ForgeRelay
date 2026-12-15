import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { makeTestContext } from "../../helpers";
import { reply, seedProviderDaemon } from "../../daemon-providers";
import {
  LIMITS,
  parseProviderSnapshot,
  parseValidationIssues,
  requestProviderSnapshot,
} from "../../../src/daemons/providers";
import { mapDaemonIssuePath } from "../../../src/config/agent-targets";
import { validateAgentsWithDaemons } from "../../../src/daemons/agent-validation";
import { compileConfig, type CompiledConfig } from "../../../src/config/compile";

// L4.3 — Daemon provider catalog & agent validation (issue #1).
// Daemon replies are untrusted. Property-checked invariants:
//   P1 (shape)    parseProviderSnapshot never throws on ANY JSON, emits
//                 only allowlisted keys (no daemon `metadata` or unknown
//                 fields reach the browser) and respects every size cap.
//   P2 (binding)  a waiter resolves only from a frame with its own
//                 requestId, daemonId, socket generation, and response
//                 type (or rpc_error); anything else is ignored.
//   P3 (scope)    a daemon issue path can only land on the step agent's
//                 own fields: mapped paths are [] or start with an agent
//                 field, so errors never point outside
//                 ["triggers", t, "steps", s, "agent", ...].
//   P4 (gate)     for ANY validate reply, save-blocking errors exist iff
//                 the daemon answered exactly `valid: false` with no
//                 error; every other reply (garbage, error, valid:true,
//                 timeout) yields zero errors — an unreachable or broken
//                 daemon can never block offline editing, and only the
//                 daemon named by the environment is asked.
//   P5 (redact)   a credential of any recognised format embedded anywhere
//                 in daemon free text (provider error, description,
//                 validation message) never survives parsing.
// Deterministic seeds; runs sized to keep the suite fast.

const ENTRY_KEYS = [
  "provider",
  "label",
  "description",
  "status",
  "enabled",
  "error",
  "models",
  "modes",
  "defaultModeId",
];
const MODEL_KEYS = [
  "id",
  "label",
  "description",
  "aliases",
  "isDefault",
  "isSelectable",
  "thinkingOptions",
  "defaultThinkingOptionId",
];
const MODE_KEYS = ["id", "label", "description"];
const OPTION_KEYS = ["id", "label", "description", "isDefault"];
const AGENT_FIELDS = new Set(["provider", "model", "mode", "thinkingOptionId", "options"]);

// Arbitrary daemon-ish payloads: structured entries mixed with junk.
const junk = fc.jsonValue({ maxDepth: 3 });
const optionArb = fc.oneof(
  fc.record(
    { id: fc.oneof(fc.string(), junk), label: fc.oneof(fc.string(), junk), metadata: junk },
    { requiredKeys: [] },
  ),
  junk,
);
const modelArb = fc.oneof(
  fc.record(
    {
      id: fc.oneof(fc.string({ maxLength: 300 }), junk),
      label: fc.oneof(fc.string({ maxLength: 300 }), junk),
      aliases: fc.oneof(fc.array(fc.oneof(fc.string(), junk), { maxLength: 20 }), junk),
      thinkingOptions: fc.oneof(fc.array(optionArb, { maxLength: 40 }), junk),
      metadata: junk,
      secret: fc.constant("sk-canary"),
    },
    { requiredKeys: [] },
  ),
  junk,
);
const entryArb = fc.oneof(
  fc.record(
    {
      provider: fc.oneof(fc.string({ maxLength: 300 }), junk),
      status: fc.oneof(fc.constantFrom("ready", "loading", "error", "unavailable", "bogus"), junk),
      enabled: fc.oneof(fc.boolean(), junk),
      error: fc.oneof(fc.string({ maxLength: 1_200 }), junk),
      models: fc.oneof(fc.array(modelArb, { maxLength: 8 }), junk),
      modes: fc.oneof(fc.array(optionArb, { maxLength: 8 }), junk),
      apiKey: fc.constant("sk-canary"),
    },
    { requiredKeys: [] },
  ),
  junk,
);
const payloadArb = fc.oneof(
  fc.record(
    { entries: fc.oneof(fc.array(entryArb, { maxLength: 80 }), junk), generatedAt: junk },
    { requiredKeys: [] },
  ),
  fc.dictionary(fc.string(), junk),
);

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

describe("L4.3 provider catalog: untrusted daemon replies", () => {
  it("P1: snapshot parsing is total, allowlisted, and bounded", () => {
    fc.assert(
      fc.property(payloadArb, (payload) => {
        const snapshot = parseProviderSnapshot(payload as Record<string, unknown>);
        expect(sortedKeys(snapshot)).toEqual(["entries", "generatedAt"]);
        expect(snapshot.entries.length).toBeLessThanOrEqual(LIMITS.entries);
        expect(JSON.stringify(snapshot)).not.toContain("sk-canary");
        const providers = new Set<string>();
        for (const entry of snapshot.entries) {
          expect(sortedKeys(entry)).toEqual([...ENTRY_KEYS].sort());
          expect(providers.has(entry.provider)).toBe(false);
          providers.add(entry.provider);
          expect(entry.provider.length).toBeGreaterThan(0);
          expect(entry.provider.length).toBeLessThanOrEqual(LIMITS.idChars);
          expect(["ready", "loading", "error", "unavailable"]).toContain(entry.status);
          expect((entry.error ?? "").length).toBeLessThanOrEqual(LIMITS.errorChars);
          expect(entry.models.length).toBeLessThanOrEqual(LIMITS.modelsPerEntry);
          expect(entry.modes.length).toBeLessThanOrEqual(LIMITS.modesPerEntry);
          for (const model of entry.models) {
            expect(sortedKeys(model)).toEqual([...MODEL_KEYS].sort());
            expect(model.label.length).toBeLessThanOrEqual(LIMITS.labelChars);
            expect(model.aliases.length).toBeLessThanOrEqual(LIMITS.aliasesPerModel);
            expect(model.thinkingOptions.length).toBeLessThanOrEqual(LIMITS.thinkingPerModel);
            for (const option of model.thinkingOptions)
              expect(sortedKeys(option)).toEqual([...OPTION_KEYS].sort());
          }
          for (const mode of entry.modes) expect(sortedKeys(mode)).toEqual([...MODE_KEYS].sort());
        }
      }),
      { seed: 0x15_51, numRuns: 400 },
    );
  });

  it("P2: a reply resolves a request only on exact (requestId, daemon, generation, type) match", async () => {
    const frameArb = fc.record({
      sameRequest: fc.boolean(),
      sameDaemon: fc.boolean(),
      generationDelta: fc.constantFrom(0, 0, 1, -1),
      type: fc.constantFrom(
        "get_providers_snapshot_response",
        "rpc_error",
        "refresh_providers_snapshot_response",
        "hub.execution.agent.validate.response",
        "project.list.response",
      ),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(frameArb, { maxLength: 6 }), async (frames) => {
        const ctx = makeTestContext();
        const target = await seedProviderDaemon(ctx, { slug: "target" });
        const other = await seedProviderDaemon(ctx, { slug: "other" });
        const pending = requestProviderSnapshot(ctx, target.daemonId, { timeoutMs: 5 });
        const sent = JSON.parse(ctx.fakes.sockets.framesFor(target.daemonId).at(-1)!) as {
          message: { requestId: string };
        };
        let expected: "ok" | "error" | "timeout" = "timeout";
        for (const frame of frames) {
          const daemon = frame.sameDaemon ? target : other;
          const generation =
            (frame.sameDaemon ? target.generation : other.generation) + frame.generationDelta;
          const requestId = frame.sameRequest ? sent.message.requestId : "forged-request-id";
          const matches =
            frame.sameRequest &&
            frame.sameDaemon &&
            frame.generationDelta === 0 &&
            (frame.type === "get_providers_snapshot_response" || frame.type === "rpc_error");
          if (matches && expected === "timeout") {
            expected = frame.type === "rpc_error" ? "error" : "ok";
          }
          await reply(ctx, daemon.daemonId, generation, frame.type, {
            requestId,
            entries: [],
            ...(frame.type === "rpc_error" ? { error: "x" } : {}),
          });
        }
        const outcome = await pending;
        if (expected === "ok") expect(outcome.ok).toBe(true);
        else expect(outcome).toEqual({ ok: false, reason: expected });
      }),
      { seed: 0x15_52, numRuns: 150 },
    );
  });

  it("P3: daemon issue paths only ever map onto agent fields", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.string(),
            fc.integer(),
            fc.constantFrom("modeId", "providerOptions", "model"),
          ),
          { maxLength: 6 },
        ),
        (path) => {
          const mapped = mapDaemonIssuePath(path);
          if (mapped.length === 0) return;
          expect(AGENT_FIELDS.has(String(mapped[0]))).toBe(true);
          if (mapped[0] !== "options") expect(mapped).toHaveLength(1);
        },
      ),
      { seed: 0x15_53, numRuns: 1_000 },
    );
  });

  it("P4: only an explicit valid:false blocks; errors stay inside the step agent; only the named daemon is asked", async () => {
    const yaml = [
      "repo: owner/repo",
      "environments:",
      "  - { name: linux, kind: daemon, daemon: target, cwd: /src/repo }",
      "triggers:",
      "  - name: ask",
      "    on: github.issue_comment_created",
      "    max_runtime: 1h",
      "    filters: { from_users: [me] }",
      "    steps:",
      "      - id: ask",
      "        environment: linux",
      "        max_runtime: 30m",
      "        idle_timeout: 5m",
      "        agent: { provider: claude, model: m, mode: acceptEdits }",
      "        prompt: [{ text: hi }]",
    ].join("\n");
    const compiled = compileConfig(yaml);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.errors));
    const config: CompiledConfig = compiled.config;

    const replyArb = fc.oneof(
      fc.constant(null), // daemon never answers
      fc.record(
        {
          valid: fc.oneof(fc.boolean(), junk),
          issues: fc.oneof(
            fc.array(
              fc.record(
                {
                  path: fc.oneof(
                    fc.array(fc.oneof(fc.string(), fc.integer()), { maxLength: 5 }),
                    junk,
                  ),
                  message: fc.oneof(fc.string(), junk),
                },
                { requiredKeys: [] },
              ),
              { maxLength: 5 },
            ),
            junk,
          ),
          error: fc.oneof(fc.constant(null), fc.string(), junk),
        },
        { requiredKeys: [] },
      ),
    );
    await fc.assert(
      fc.asyncProperty(
        replyArb,
        fc.constantFrom(
          "get_providers_snapshot_response",
          "hub.execution.agent.validate.response",
          "rpc_error",
        ),
        async (payload, type) => {
          const ctx = makeTestContext();
          const target = await seedProviderDaemon(ctx, { slug: "target" });
          const bystander = await seedProviderDaemon(ctx, { slug: "bystander" });
          const pending = validateAgentsWithDaemons(ctx, config, { timeoutMs: 5 });
          expect(ctx.fakes.sockets.framesFor(bystander.daemonId)).toEqual([]);
          const sent = ctx.fakes.sockets.framesFor(target.daemonId);
          expect(sent).toHaveLength(1);
          const requestId = (JSON.parse(sent[0]!) as { message: { requestId: string } }).message
            .requestId;
          if (payload !== null) {
            await reply(ctx, target.daemonId, target.generation, type, { ...payload, requestId });
          }
          const result = await pending;
          const blocks =
            payload !== null &&
            type === "hub.execution.agent.validate.response" &&
            payload.valid === false &&
            !(typeof payload.error === "string" && payload.error !== "");
          expect(result.errors.length > 0).toBe(blocks);
          for (const error of result.errors) {
            expect(error.path.slice(0, 5)).toEqual(["triggers", 0, "steps", 0, "agent"]);
            expect(error.path.length === 5 || AGENT_FIELDS.has(String(error.path[5]))).toBe(true);
          }
        },
      ),
      { seed: 0x15_54, numRuns: 200 },
    );
  });

  it("P5: recognised credentials never survive into displayed daemon text", () => {
    const alnum = (min: number, max: number) =>
      fc.stringMatching(new RegExp(`^[A-Za-z0-9]{${min},${max}}$`, "u"));
    // [credential as it appears, secret body that must not survive]
    const secretArb = fc.oneof(
      alnum(16, 40).map((body) => [`sk-ant-api03-${body}`, body] as const),
      alnum(16, 40).map((body) => [`sk-proj-${body}`, body] as const),
      alnum(20, 40).map((body) => [`ghp_${body}`, body] as const),
      alnum(20, 40).map((body) => [`github_pat_${body}`, body] as const),
      alnum(20, 40).map((body) => [`glpat-${body}`, body] as const),
      alnum(20, 40).map((body) => [`hf_${body}`, body] as const),
      fc.stringMatching(/^[0-9A-Z]{16}$/u).map((body) => [`AKIA${body}`, `AKIA${body}`] as const),
      alnum(12, 40).map((body) => [`Bearer ${body}`, body] as const),
      alnum(12, 40).map((body) => [`https://u:${body}@proxy.example.com`, body] as const),
      fc
        .tuple(
          fc.constantFrom("api_key", "API-KEY", "password", "token", "client_secret"),
          fc.constantFrom("=", ": ", ":"),
          alnum(12, 40),
        )
        .map(([key, sep, body]) => [`${key}${sep}${body}`, body] as const),
      fc
        .tuple(fc.stringMatching(/^[a-f]{8}$/u), fc.stringMatching(/^[0-9a-f]{30,40}$/u))
        .map(([head, tail]) => [`${head}1${tail}`, `${head}1${tail}`] as const),
    );
    const textArb = fc.string({ maxLength: 60 });
    const sepArb = fc.constantFrom(" ", ": ", "\n", " '", ' "', "(", "\t");
    fc.assert(
      fc.property(
        textArb,
        sepArb,
        secretArb,
        sepArb,
        textArb,
        (before, sepA, [secret, body], sepB, after) => {
          const text = `${before}${sepA}${secret}${sepB}${after}`;
          const snapshot = parseProviderSnapshot({
            entries: [{ provider: "p", status: "error", error: text, description: text }],
          });
          const [issue] = parseValidationIssues([{ path: ["model"], message: text }]);
          for (const shown of [
            snapshot.entries[0]!.error,
            snapshot.entries[0]!.description,
            issue!.message,
          ]) {
            expect(shown ?? "").not.toContain(body);
          }
        },
      ),
      { seed: 0x15_55, numRuns: 2_000 },
    );
  });
});
