import { describe, expect, it } from "vitest";
import { createWorkersAiClassifier } from "./classifier";
import type { WorkersAiLike, WorkersAiRunInput } from "./classifier";
import type { ClassifyInput } from "./types";

interface RecordedRun {
  model: string;
  input: WorkersAiRunInput;
}

function recordingAi(
  respond: (input: WorkersAiRunInput) => unknown,
  calls: RecordedRun[],
): WorkersAiLike {
  return {
    async run(model: string, input: WorkersAiRunInput): Promise<unknown> {
      calls.push({ model, input });
      return respond(input);
    },
  };
}

function makeInput(overrides: Partial<ClassifyInput> = {}): ClassifyInput {
  return {
    repo: "owner/repo",
    eventType: "issues.opened",
    title: "Broken widget on Windows",
    body: "The widget crashes when launched from PowerShell.",
    labels: ["windows", "crash"],
    files: ["src/widget.ts"],
    candidates: [
      { name: "linux", profile: "Ubuntu dev box, general fixes", queueDepth: 0 },
      { name: "win", profile: "Windows 11 with MSVC and PowerShell", queueDepth: 2 },
    ],
    ...overrides,
  };
}

describe("createWorkersAiClassifier", () => {
  it("passes through a valid structured result and builds a constrained prompt", async () => {
    const calls: RecordedRun[] = [];
    const ai = recordingAi(
      () => ({
        response: { device: "win", confidence: 0.92, reason: "PowerShell and Windows crash" },
      }),
      calls,
    );
    const classifier = createWorkersAiClassifier({ ai, model: "test-model", timeoutMs: 1000 });

    const result = await classifier.classify(makeInput({ body: "x".repeat(2500) }));

    expect(result).toEqual({
      device: "win",
      confidence: 0.92,
      reason: "PowerShell and Windows crash",
      model: "test-model",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("test-model");

    const input = calls[0]?.input;
    expect(input?.response_format.type).toBe("json_schema");
    const schema = input?.response_format.json_schema as {
      properties: { device: { enum: string[] } };
    };
    expect(schema.properties.device.enum).toEqual(["linux", "win", "unsure"]);

    const system = input?.messages.find((m) => m.role === "system")?.content ?? "";
    expect(system).toContain("linux");
    expect(system).toContain("Ubuntu dev box, general fixes");
    expect(system).toContain("queue depth: 0");
    expect(system).toContain("win");
    expect(system).toContain("Windows 11 with MSVC and PowerShell");
    expect(system).toContain("queue depth: 2");
    expect(system).toMatch(/untrusted/i);
    expect(system).toContain("JSON");

    const user = input?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain("owner/repo");
    expect(user).toContain("issues.opened");
    expect(user).toContain("Broken widget on Windows");
    expect(user).toContain("windows");
    expect(user).toContain("src/widget.ts");
    // Body is truncated to 2000 chars.
    expect(user).toContain("x".repeat(2000));
    expect(user).not.toContain("x".repeat(2001));
  });

  it("caps file paths at 100 in the prompt", async () => {
    const calls: RecordedRun[] = [];
    const ai = recordingAi(
      () => ({ response: { device: "unsure", confidence: 0.1, reason: "unclear" } }),
      calls,
    );
    const classifier = createWorkersAiClassifier({ ai, model: "m", timeoutMs: 1000 });
    const files = Array.from({ length: 150 }, (_, i) => `src/file-${i}.ts`);

    await classifier.classify(makeInput({ files }));

    const user = calls[0]?.input.messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain("src/file-99.ts");
    expect(user).not.toContain("src/file-100.ts");
  });

  it("parses a JSON string response", async () => {
    const calls: RecordedRun[] = [];
    const ai = recordingAi(
      () => ({
        response: JSON.stringify({ device: "linux", confidence: 0.8, reason: "generic linux fix" }),
      }),
      calls,
    );
    const classifier = createWorkersAiClassifier({ ai, model: "m", timeoutMs: 1000 });

    await expect(classifier.classify(makeInput())).resolves.toEqual({
      device: "linux",
      confidence: 0.8,
      reason: "generic linux fix",
      model: "m",
    });
  });

  it("maps a device outside the candidates to unsure", async () => {
    const calls: RecordedRun[] = [];
    const ai = recordingAi(
      () => ({ response: { device: "mac", confidence: 0.99, reason: "mac vibes" } }),
      calls,
    );
    const classifier = createWorkersAiClassifier({ ai, model: "m", timeoutMs: 1000 });

    const result = await classifier.classify(makeInput());
    expect(result.device).toBe("unsure");
    expect(result.confidence).toBe(0);
    expect(result.model).toBe("m");
  });

  it("maps malformed output to unsure", async () => {
    const calls: RecordedRun[] = [];
    const ai = recordingAi(() => ({ response: "this is not json at all" }), calls);
    const classifier = createWorkersAiClassifier({ ai, model: "m", timeoutMs: 1000 });

    const result = await classifier.classify(makeInput());
    expect(result.device).toBe("unsure");
    expect(result.confidence).toBe(0);
    expect(result.reason.length).toBeGreaterThan(0);
    expect(result.reason.length).toBeLessThanOrEqual(100);
  });

  it("maps schema-invalid output (confidence out of range) to unsure", async () => {
    const calls: RecordedRun[] = [];
    const ai = recordingAi(
      () => ({ response: { device: "linux", confidence: 1.7, reason: "too sure" } }),
      calls,
    );
    const classifier = createWorkersAiClassifier({ ai, model: "m", timeoutMs: 1000 });

    const result = await classifier.classify(makeInput());
    expect(result.device).toBe("unsure");
    expect(result.confidence).toBe(0);
  });

  it("times out to unsure when the model never resolves", async () => {
    const ai: WorkersAiLike = {
      run: () => new Promise<unknown>(() => undefined),
    };
    const classifier = createWorkersAiClassifier({ ai, model: "slow-model", timeoutMs: 25 });

    const result = await classifier.classify(makeInput());
    expect(result.device).toBe("unsure");
    expect(result.confidence).toBe(0);
    expect(result.model).toBe("slow-model");
    expect(result.reason).toMatch(/timeout/i);
  });

  it("never throws when the AI binding rejects", async () => {
    const ai: WorkersAiLike = {
      run: async () => {
        throw new Error("workers ai exploded");
      },
    };
    const classifier = createWorkersAiClassifier({ ai, model: "m", timeoutMs: 1000 });

    const result = await classifier.classify(makeInput());
    expect(result.device).toBe("unsure");
    expect(result.confidence).toBe(0);
    expect(result.reason).toContain("workers ai exploded");
  });
});
