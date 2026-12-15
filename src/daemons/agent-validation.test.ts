import { describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { nextSent, reply, seedProviderDaemon } from "../../test/daemon-providers";
import { compileConfig, type CompiledConfig } from "../config/compile";
import {
  agentValidationTargets,
  mapDaemonIssuePath,
  stableStringify,
} from "../config/agent-targets";
import { validateAgentsWithDaemons } from "./agent-validation";

function configYaml(options: { slugA: string; slugB?: string; routing?: boolean }): string {
  const envB =
    options.slugB === undefined
      ? ""
      : `
  - name: beta
    kind: daemon
    daemon: ${options.slugB}
    cwd: /srv/beta`;
  const environmentRef = options.routing === true ? "${{ routing.environment }}" : "alpha";
  const routing =
    options.routing === true
      ? `
    routing:
      candidates: [alpha, beta]
      default: alpha`
      : "";
  return `repo: acme/widgets
environments:
  - name: alpha
    kind: daemon
    daemon: ${options.slugA}
    cwd: /srv/alpha${envB}
triggers:
  - name: fix
    on: github.issue_comment_created
    max_runtime: 2h
    filters:
      from_users: [octocat]${routing}
    steps:
      - id: work
        environment: "${environmentRef}"
        max_runtime: 1h
        idle_timeout: 10m
        agent:
          provider: claude
          model: imaginary
          mode: bypassPermissions
        prompt:
          - text: hi
`;
}

function compiled(yaml: string): CompiledConfig {
  const result = compileConfig(yaml);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

async function answerValidations(
  ctx: TestContext,
  daemonId: string,
  generation: number,
  respond: (request: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const request = await nextSent(ctx, daemonId, "hub.execution.agent.validate.request");
  await reply(ctx, daemonId, generation, "hub.execution.agent.validate.response", {
    requestId: request["requestId"],
    ...respond(request),
  });
}

describe("agent validation targets", () => {
  it("resolves literal and routing environments", () => {
    const literal = agentValidationTargets(compiled(configYaml({ slugA: "a", slugB: "b" })));
    expect(literal.map((t) => [t.environmentName, t.daemonSlug, t.cwd])).toEqual([
      ["alpha", "a", "/srv/alpha"],
    ]);
    expect(literal[0]!.agentPath).toEqual(["triggers", 0, "steps", 0, "agent"]);
    const routed = agentValidationTargets(
      compiled(configYaml({ slugA: "a", slugB: "b", routing: true })),
    );
    expect(routed.map((t) => t.environmentName)).toEqual(["alpha", "beta"]);
  });

  it("maps daemon issue paths only onto agent fields", () => {
    expect(mapDaemonIssuePath(["modeId"])).toEqual(["mode"]);
    expect(mapDaemonIssuePath(["model", "x"])).toEqual(["model"]);
    expect(mapDaemonIssuePath(["providerOptions", "effort"])).toEqual(["options", "effort"]);
    expect(mapDaemonIssuePath(["repo"])).toEqual([]);
    expect(mapDaemonIssuePath(["__proto__"])).toEqual([]);
    expect(mapDaemonIssuePath([3])).toEqual([]);
  });

  it("stableStringify ignores key order", () => {
    expect(stableStringify({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(
      stableStringify({ a: [{ c: 3, d: 2 }], b: 1 }),
    );
  });
});

describe("validateAgentsWithDaemons", () => {
  it("turns daemon issues into field-level errors on the step agent", async () => {
    const ctx = makeTestContext();
    const { daemonId, generation, slug } = await seedProviderDaemon(ctx);
    const pending = validateAgentsWithDaemons(ctx, compiled(configYaml({ slugA: slug })));
    await answerValidations(ctx, daemonId, generation, (request) => {
      expect(request).toMatchObject({
        cwd: "/srv/alpha",
        provider: "claude",
        model: "imaginary",
        modeId: "bypassPermissions",
      });
      return {
        valid: false,
        issues: [{ path: ["model"], message: "Model 'imaginary' is not available" }],
        error: null,
      };
    });
    const result = await pending;
    expect(result.warnings).toEqual([]);
    expect(result.errors).toEqual([
      {
        path: ["triggers", 0, "steps", 0, "agent", "model"],
        message: `trigger step work on environment alpha (device ${slug}): Model 'imaginary' is not available`,
      },
    ]);
  });

  it("passes valid agents and warns (never errors) for offline, old, or slow daemons", async () => {
    const ctx = makeTestContext();
    const online = await seedProviderDaemon(ctx, { slug: "online" });
    await seedProviderDaemon(ctx, { slug: "old", providersSnapshot: false });
    const yaml = configYaml({ slugA: "online", slugB: "old", routing: true });
    const pending = validateAgentsWithDaemons(ctx, compiled(yaml));
    await answerValidations(ctx, online.daemonId, online.generation, () => ({
      valid: true,
      issues: [],
      error: null,
    }));
    const result = await pending;
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.path).toEqual(["environments", 1, "daemon"]);
    expect(result.warnings[0]!.message).toContain("does not support provider validation");

    const slow = makeTestContext();
    const s = await seedProviderDaemon(slow, { slug: "slow" });
    const timedOut = await validateAgentsWithDaemons(
      slow,
      compiled(configYaml({ slugA: s.slug })),
      { timeoutMs: 5 },
    );
    expect(timedOut.errors).toEqual([]);
    expect(timedOut.warnings[0]!.path).toEqual(["triggers", 0, "steps", 0, "agent"]);
    expect(timedOut.warnings[0]!.message).toContain("did not answer in time");

    const offline = makeTestContext();
    await seedProviderDaemon(offline, { slug: "gone", connected: false });
    const offlineResult = await validateAgentsWithDaemons(
      offline,
      compiled(configYaml({ slugA: "gone" })),
    );
    expect(offlineResult.errors).toEqual([]);
    expect(offlineResult.warnings[0]!.message).toContain("is offline");
  });

  it("skips unknown daemon slugs and dedupes identical requests", async () => {
    const ctx = makeTestContext();
    const unknown = await validateAgentsWithDaemons(
      ctx,
      compiled(configYaml({ slugA: "missing" })),
    );
    expect(unknown).toEqual({ errors: [], warnings: [] });

    const { daemonId, generation, slug } = await seedProviderDaemon(ctx);
    const twoSteps = configYaml({ slugA: slug }).replace(
      "        prompt:\n          - text: hi\n",
      "        prompt:\n          - text: hi\n      - id: again\n        environment: alpha\n        max_runtime: 1h\n        idle_timeout: 10m\n        agent:\n          model: imaginary\n          provider: claude\n          mode: bypassPermissions\n        prompt:\n          - text: hi\n",
    );
    const pending = validateAgentsWithDaemons(ctx, compiled(twoSteps));
    await answerValidations(ctx, daemonId, generation, () => ({
      valid: false,
      issues: [{ path: ["modeId"], message: "bad mode" }],
      error: null,
    }));
    const result = await pending;
    const sent = ctx.fakes.sockets
      .framesFor(daemonId)
      .filter((frame) => frame.includes("hub.execution.agent.validate.request"));
    expect(sent).toHaveLength(1);
    expect(result.errors.map((error) => error.path)).toEqual([
      ["triggers", 0, "steps", 0, "agent", "mode"],
      ["triggers", 0, "steps", 1, "agent", "mode"],
    ]);
  });
});
