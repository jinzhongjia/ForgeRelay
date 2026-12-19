import { describe, expect, it } from "vitest";
import {
  buildConfigGenerationMessages,
  CONFIG_SCHEMA_REFERENCE,
  createWorkersAiConfigGenerator,
  DEFAULT_CONFIG_AI_MODEL,
  generateConfigWithWorkersAi,
  type WorkersAiConfigGeneratorOptions,
} from "./config-generator";
import type { WorkersAiLike, WorkersAiRunInput } from "./classifier";

const VALID_YAML = `repo: owner/repo
environments:
  - name: linux
    kind: daemon
    daemon: linux-box
    cwd: /src/repo
triggers:
  - name: ask
    on: github.issue_comment_created
    max_runtime: 1h
    filters: { pattern: "/ask", from_users: [me] }
    steps:
      - id: ask
        environment: linux
        max_runtime: 30m
        idle_timeout: 5m
        background: true
        agent: { provider: claude, mode: acceptEdits }
        prompt:
          - text: "\${{ paseo.prompt }}"
`;

interface Call {
  model: string;
  input: WorkersAiRunInput;
}

function fakeAi(
  handler: (
    model: string,
    input: WorkersAiRunInput,
    callIndex: number,
  ) => Promise<unknown> | unknown,
): { ai: WorkersAiLike; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    ai: {
      async run(model, input) {
        calls.push({ model, input });
        return await handler(model, input, calls.length);
      },
    },
  };
}

function generatorWith(
  handler: (
    model: string,
    input: WorkersAiRunInput,
    callIndex: number,
  ) => Promise<unknown> | unknown,
  options: Partial<WorkersAiConfigGeneratorOptions> = {},
) {
  const { ai, calls } = fakeAi(handler);
  const generator = createWorkersAiConfigGenerator({
    ai,
    ...options,
  });
  return { generator, calls };
}

describe("config generator prompt", () => {
  it("includes the schema, available daemon slugs, current YAML and request", () => {
    const messages = buildConfigGenerationMessages({
      description: "在 issue 评论里用 /ask 触发只读回答，隐藏侧边栏",
      currentYaml: VALID_YAML,
      repo: "owner/repo",
      daemons: [
        { slug: "linux-box", name: "Linux", platform: "linux", connected: true },
        { slug: "mac-box", name: "Mac", platform: "darwin", connected: false },
      ],
    });
    expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
    const system = messages[0]!.content;
    expect(system).toContain("background");
    expect(system).toContain(CONFIG_SCHEMA_REFERENCE);
    expect(system).toContain("filters.from_users");
    expect(system).toContain("github.issue_comment_created");
    expect(system).toContain("Never include passwords");
    const user = messages[1]!.content;
    expect(user).toContain("owner/repo");
    expect(user).toContain("- linux-box");
    expect(user).toContain("- mac-box");
    expect(user).toContain("在 issue 评论里用 /ask 触发只读回答，隐藏侧边栏");
    expect(user).toContain("Current YAML");
    expect(user).toContain("daemon: linux-box");
  });

  it("the shared schema reference documents continuation, title, background and auto_archive", () => {
    expect(CONFIG_SCHEMA_REFERENCE).toContain("continuation");
    expect(CONFIG_SCHEMA_REFERENCE).toContain('"new"');
    expect(CONFIG_SCHEMA_REFERENCE).toContain('"conversation"');
    expect(CONFIG_SCHEMA_REFERENCE).toContain('"key"');
    expect(CONFIG_SCHEMA_REFERENCE).toContain("- title:");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("- background:");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("- auto_archive:");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("- rerun_failed_ci:");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("- success_comment:");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("actions: write");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("default false");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("github.issue_comment_created");
  });

  it("the shared schema reference documents prompt include partials as global hub storage", () => {
    expect(CONFIG_SCHEMA_REFERENCE).toContain("- debounce:");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("10s");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("15m");
    expect(CONFIG_SCHEMA_REFERENCE).toContain('{ include: "partials/x.md" }');
    expect(CONFIG_SCHEMA_REFERENCE).toContain(
      "stored in the hub (a global library shared by all projects)",
    );
    expect(CONFIG_SCHEMA_REFERENCE).toContain("not in the repository");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("take effect immediately");
    expect(CONFIG_SCHEMA_REFERENCE).toContain("static template variables minus routing.*");
  });

  it("truncates an oversized current YAML and notes the truncation", () => {
    const messages = buildConfigGenerationMessages({
      description: "tweak",
      currentYaml: "x".repeat(13_000),
    });
    const user = messages[1]!.content;
    expect(user).toContain("(truncated; 13000 chars total)");
    expect(user.length).toBeLessThan(14_000);
  });
});

describe("Workers AI config generator", () => {
  it("uses DeepSeek V4.1 Flash by default and returns a compiled draft", async () => {
    const { generator, calls } = generatorWith(() => ({
      response: JSON.stringify({ yaml: VALID_YAML, explanation: "  added ask trigger  " }),
    }));
    const result = await generator.generate({
      description: "add ask trigger",
      currentYaml: VALID_YAML,
      daemons: [{ slug: "linux-box" }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe(DEFAULT_CONFIG_AI_MODEL);
    expect(calls[0]!.model).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    expect(calls[0]!.input.response_format.type).toBe("json_schema");
    expect(result).toEqual({
      ok: true,
      yaml: VALID_YAML.trim(),
      explanation: "added ask trigger",
      model: DEFAULT_CONFIG_AI_MODEL,
      attempts: 1,
    });
  });

  it("unwraps OpenAI-style choices and fenced YAML strings", async () => {
    const fenced = `\`\`\`yaml\n${VALID_YAML}\`\`\``;
    const { generator } = generatorWith(() => ({
      choices: [{ message: { content: fenced } }],
    }));
    const result = await generator.generate({ description: "make config" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.yaml).toContain("repo: owner/repo");
      expect(result.explanation).toBe("");
    }
  });

  it("falls back to the configured AI_MODEL when the primary model fails", async () => {
    const { generator, calls } = generatorWith(
      (_model, _input, index) => {
        if (index === 1) throw new Error("primary unavailable");
        return { yaml: VALID_YAML, explanation: "fallback ok" };
      },
      { fallbackModel: "@cf/meta/llama-3.1-8b-instruct" },
    );
    const result = await generator.generate({ description: "make config" });
    expect(calls.map((call) => call.model)).toEqual([
      DEFAULT_CONFIG_AI_MODEL,
      "@cf/meta/llama-3.1-8b-instruct",
    ]);
    expect(result).toMatchObject({
      ok: true,
      model: "@cf/meta/llama-3.1-8b-instruct",
      attempts: 2,
      explanation: "fallback ok",
    });
  });

  it("retries on the fallback model with validation feedback when generated YAML is invalid", async () => {
    const { generator, calls } = generatorWith(
      (_model, _input, index) =>
        index === 1
          ? { response: JSON.stringify({ yaml: "repo: [broken", explanation: "bad" }) }
          : { response: JSON.stringify({ yaml: VALID_YAML, explanation: "fixed" }) },
      { fallbackModel: "fallback-model" },
    );
    const result = await generator.generate({ description: "add ask trigger" });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input.messages[1]!.content).toContain("Previous attempt failed");
    expect(calls[1]!.input.messages[1]!.content).toContain("repo");
    expect(result).toMatchObject({ ok: true, model: "fallback-model", attempts: 2 });
  });

  it("returns validation issues when every model fails validation", async () => {
    const { generator, calls } = generatorWith(
      () => ({ response: JSON.stringify({ yaml: "repo: [broken", explanation: "bad" }) }),
      { fallbackModel: "fallback-model" },
    );
    const result = await generator.generate({ description: "add trigger" });
    expect(calls).toHaveLength(2);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("AI generated invalid config");
      expect(result.attempts).toBe(2);
      expect(result.issues?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("reports invalid output and timeouts without leaking raw errors", async () => {
    const { generator: invalid } = generatorWith(() => "not json or yaml");
    const invalidResult = await invalid.generate({ description: "x" });
    expect(invalidResult).toMatchObject({ ok: false, attempts: 1 });
    if (!invalidResult.ok) expect(invalidResult.error).toMatch(/^AI /);

    const { generator: timedOut } = generatorWith(() => new Promise(() => {}), {
      fallbackModel: "fallback-model",
      timeoutMs: 5,
    });
    const timeoutResult = await timedOut.generate({ description: "x" });
    expect(timeoutResult).toMatchObject({
      ok: false,
      error: "config AI timed out",
      attempts: 2,
    });
  });

  it("returns unavailable when no AI binding is passed", async () => {
    const result = await generateConfigWithWorkersAi({
      ai: null,
      description: "x",
    });
    expect(result).toEqual({
      ok: false,
      error: "config AI binding unavailable",
      attempts: 0,
    });
  });

  it("validates generated includes against the supplied partial library", async () => {
    const includeYaml = VALID_YAML.replace(
      '- text: "${{ paseo.prompt }}"',
      '- include: "partials/shared.md"',
    );
    const handler = () => ({ yaml: includeYaml, explanation: "" });

    const missing = generatorWith(handler, { partials: new Map() });
    const missingResult = await missing.generator.generate({ description: "use shared partial" });
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.issues?.some((i) => /prompt partial not found/.test(i.message))).toBe(
        true,
      );
    }

    const present = generatorWith(handler, {
      partials: new Map([["partials/shared.md", "shared body"]]),
    });
    const presentResult = await present.generator.generate({ description: "use shared partial" });
    expect(presentResult.ok).toBe(true);
  });

  it("does not duplicate the fallback when it equals the primary model", async () => {
    const { generator, calls } = generatorWith(
      () => ({ response: JSON.stringify({ yaml: "repo: [broken", explanation: "" }) }),
      { fallbackModel: DEFAULT_CONFIG_AI_MODEL },
    );
    const result = await generator.generate({ description: "x" });
    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
  });
});
