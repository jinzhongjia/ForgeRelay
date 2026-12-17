import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import {
  LINUX_CWD,
  REPO,
  TESTER,
  createHarness,
  issueCommentPayload,
  type Harness,
} from "./harness";
import { handleMcp } from "../../src/executions/mcp";
import { deriveCompletionToken } from "../../src/executions/completion";
import { stopRun } from "../../src/executions/stop";

const KIND_SCHEMA = {
  type: "object",
  required: ["kind"],
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ["question", "code"] },
  },
};

interface ConditionalConfigOptions {
  includeFix?: boolean;
  answerPrompt?: string;
  classifyGithub?: boolean;
  offlineFirstStep?: boolean;
  inputFirstStep?: boolean;
  classifyContinuation?: Record<string, unknown>;
}

function conditionalYaml(options: ConditionalConfigOptions = {}): string {
  const steps: Array<Record<string, unknown>> = [];
  if (options.offlineFirstStep === true) {
    steps.push({
      id: "maybe-win",
      environment: "win",
      max_runtime: "10m",
      idle_timeout: "5m",
      agent: { provider: "claude", mode: "bypassPermissions" },
      if: "${{ event.number == 999 }}",
      prompt: [{ text: "Never runs" }],
    });
  }
  if (options.inputFirstStep === true) {
    steps.push({
      id: "input-step",
      environment: "linux",
      max_runtime: "10m",
      idle_timeout: "5m",
      agent: { provider: "claude", mode: "bypassPermissions" },
      if: "${{ inputs.go == 'yes' }}",
      prompt: [{ text: "Input step ran: ${{ inputs.go }}" }],
    });
  } else {
    steps.push({
      id: "classify",
      environment: "linux",
      max_runtime: "10m",
      idle_timeout: "5m",
      agent: { provider: "claude", model: "cheap", mode: "bypassPermissions" },
      ...(options.classifyContinuation !== undefined
        ? { continuation: options.classifyContinuation }
        : {}),
      prompt: [{ text: "Classify: ${{ paseo.prompt }}" }],
      output: { schema: KIND_SCHEMA },
      ...(options.classifyGithub === true ? { github: { permissions: { contents: "read" } } } : {}),
    });
    steps.push({
      id: "answer",
      environment: "linux",
      max_runtime: "1h",
      idle_timeout: "10m",
      agent: { provider: "claude", model: "answer", mode: "bypassPermissions" },
      if: "${{ steps.classify.outputs.kind == 'question' }}",
      prompt: [
        {
          text:
            options.answerPrompt ??
            "Answer kind=${{ steps.classify.outputs.kind }}: ${{ paseo.prompt }}",
        },
      ],
    });
    if (options.includeFix !== false) {
      steps.push({
        id: "fix",
        environment: "win",
        max_runtime: "1h",
        idle_timeout: "10m",
        agent: { provider: "claude", model: "strong", mode: "bypassPermissions" },
        if: "${{ steps.classify.outputs.kind == 'code' }}",
        prompt: [{ text: "Fix kind=${{ steps.classify.outputs.kind }}: ${{ paseo.prompt }}" }],
        github: {
          permissions: { contents: "write", issues: "write", pull_requests: "write" },
        },
      });
    }
  }
  return stringify({
    repo: REPO,
    environments: [
      { name: "linux", kind: "daemon", daemon: "linux-box", cwd: LINUX_CWD },
      { name: "win", kind: "daemon", daemon: "win-box", cwd: "D:\\src\\repo" },
    ],
    triggers: [
      {
        name: "fix",
        on: "github.issue_comment_created",
        max_runtime: "2h",
        filters: { pattern: "@forge", from_users: [TESTER] },
        ...(options.inputFirstStep === true
          ? { inputs: { go: { type: "string", required: false, default: "no" } } }
          : {}),
        steps,
      },
    ],
  });
}

async function deliver(
  h: Harness,
  deliveryId: string,
  options: Parameters<typeof issueCommentPayload>[0] = {},
): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload({ body: "@forge go", issueNumber: 7, ...options }),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
}

function executionsForStep(
  h: Harness,
  runId: string,
  stepId: string,
): Array<Record<string, unknown>> {
  return h.ctx.sql.all<Record<string, unknown>>(
    "SELECT e.* FROM executions e JOIN step_runs sr ON sr.id = e.step_run_id " +
      "WHERE e.run_id = ? AND sr.step_id = ? ORDER BY sr.ordinal ASC",
    runId,
    stepId,
  );
}

function stepRun(h: Harness, runId: string, stepId: string): Record<string, unknown> {
  const row = h.ctx.sql.one<Record<string, unknown>>(
    "SELECT * FROM step_runs WHERE run_id = ? AND step_id = ?",
    runId,
    stepId,
  );
  if (row === undefined) throw new Error(`step ${stepId} missing`);
  return row;
}

async function mcpCall(
  h: Harness,
  executionId: string,
  args: Record<string, unknown>,
  options: {
    token?: string;
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
  } = {},
): Promise<{ text: string; isError?: boolean; raw: Record<string, unknown> }> {
  const token =
    options.token ?? (await deriveCompletionToken(h.ctx.secrets.completionSecret, executionId));
  const response = await handleMcp(
    h.ctx,
    executionId,
    new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(
        options.body ?? {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "finish_execution", arguments: args },
        },
      ),
    }),
  );
  const json = (await response.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  const result = json.result;
  return {
    text: result?.content?.[0]?.text ?? "",
    ...(result?.isError === true ? { isError: true } : {}),
    raw: json as Record<string, unknown>,
  };
}

async function startAgent(
  h: Harness,
  executionId: string,
  agentId: string,
  daemon = "linux",
): Promise<void> {
  await h.replyCreateAgent(daemon, executionId, agentId);
  await h.replyPrompt(daemon, executionId);
  await h.sendAgentUpdate(daemon, agentId, "running");
  await h.sendAgentUpdate(daemon, agentId, "idle");
}

async function finishStep(
  h: Harness,
  executionId: string,
  args: Record<string, unknown>,
  agentId: string,
  daemon = "linux",
): Promise<{ text: string; isError?: boolean; raw: Record<string, unknown> }> {
  await startAgent(h, executionId, agentId, daemon);
  return mcpCall(h, executionId, args);
}

describe("conditional steps acceptance (issue #23)", () => {
  it("question routes to classify + answer only; fix creates no agent and no GitHub token", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-q", { body: "@forge question please", commentId: 11 });
    await h.tick();

    const run = h.onlyRun();
    expect(run.status).toBe("running");
    const classifyRows = executionsForStep(h, run.id, "classify");
    expect(classifyRows).toHaveLength(1);
    const classifyExecutionId = String(classifyRows[0]!["id"]);
    const classifyIntent = JSON.parse(String(classifyRows[0]!["launch_intent"])) as Record<
      string,
      unknown
    >;
    expect(classifyIntent["outputSchema"]).toEqual(KIND_SCHEMA);
    expect(executionsForStep(h, run.id, "answer")).toHaveLength(0);
    expect(executionsForStep(h, run.id, "fix")).toHaveLength(0);

    const classifyResult = await mcpCall(h, classifyExecutionId, {
      status: "succeeded",
      summary: "question classified",
      output: { kind: "question" },
    });
    expect(classifyResult.isError).toBeUndefined();
    expect(classifyResult.text).toBe("Execution finished");
    expect(stepRun(h, run.id, "classify")["status"]).toBe("succeeded");
    expect(stepRun(h, run.id, "answer")["status"]).toBe("spawning");

    const answerRows = executionsForStep(h, run.id, "answer");
    expect(answerRows).toHaveLength(1);
    expect(answerRows[0]!["status"]).toBe("spawning");
    expect(executionsForStep(h, run.id, "fix")).toHaveLength(0);
    const answerExecutionId = String(answerRows[0]!["id"]);

    // Prompt rendering saw the stored output, and no GitHub token was minted.
    const createFrames = h.framesOfType("linux", "create_agent_request");
    const answerFrame = createFrames.find((frame) => frame["idempotencyKey"] === answerExecutionId);
    expect(answerFrame).toBeDefined();
    await startAgent(h, answerExecutionId, "agent-answer");
    const promptFrame = h
      .framesOfType("linux", "send_agent_message_request")
      .find((frame) => frame["messageId"] === answerExecutionId);
    expect(String(promptFrame?.["text"])).toContain("Answer kind=question:");
    expect(h.githubCalls("mintScopedToken")).toEqual([]);
    expect(h.ctx.sql.one("SELECT COUNT(*) AS c FROM token_leases")?.c).toBe(0);

    // Finish answer: trailing fix is skipped, run succeeds with answer summary.
    const answerDone = await mcpCall(h, answerExecutionId, {
      status: "succeeded",
      summary: "The answer is 42",
    });
    expect(answerDone.isError).toBeUndefined();
    expect(stepRun(h, run.id, "fix")).toMatchObject({
      status: "skipped",
      reason: "condition_false",
    });
    expect(h.onlyRun().status).toBe("succeeded");
    // No execution/RPC/session/token lease was created for the skipped fix.
    expect(executionsForStep(h, run.id, "fix")).toHaveLength(0);
    expect(h.framesOfType("win", "create_agent_request")).toHaveLength(0);
    expect(h.ctx.sql.one("SELECT COUNT(*) AS c FROM token_leases")?.c).toBe(0);

    const completionComments = h
      .commentBodies()
      .filter((body) => body.includes("The answer is 42"));
    expect(completionComments).toHaveLength(1);
    expect(completionComments[0]).toContain("ForgeRelay");
    const finalReaction = h.ctx.sql.one<{ reaction_content: string | null }>(
      "SELECT reaction_content FROM trigger_runs WHERE id = ?",
      run.id,
    );
    expect(finalReaction?.reaction_content).toBe("+1");

    // Running the finish again never duplicates the comment or changes state.
    const second = await mcpCall(h, answerExecutionId, {
      status: "succeeded",
      summary: "duplicate",
    });
    expect(second.isError).toBe(true);
    expect(h.commentBodies().filter((body) => body.includes("The answer is 42"))).toHaveLength(1);
    expect(h.ctx.sql.one("SELECT COUNT(*) AS c FROM executions WHERE run_id = ?", run.id)?.c).toBe(
      2,
    );
  });

  it("code routes to classify + fix; answer is skipped", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux", "win"],
      includeReview: false,
    });
    await deliver(h, "d-code", { body: "@forge please fix the bug", commentId: 12 });
    await h.tick();

    const run = h.onlyRun();
    const classifyExecutionId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    await startAgent(h, classifyExecutionId, "agent-classify");
    const classifyResult = await mcpCall(h, classifyExecutionId, {
      status: "succeeded",
      summary: "needs code",
      output: { kind: "code" },
    });
    expect(classifyResult.isError).toBeUndefined();
    expect(stepRun(h, run.id, "answer")).toMatchObject({
      status: "skipped",
      reason: "condition_false",
    });
    expect(executionsForStep(h, run.id, "answer")).toHaveLength(0);
    expect(executionsForStep(h, run.id, "fix")).toHaveLength(1);
    const fixRows = executionsForStep(h, run.id, "fix");
    const fixExecutionId = String(fixRows[0]!["id"]);
    expect(fixRows[0]!["daemon_id"]).toBe(h.daemonIdForSlug("win"));
    await startAgent(h, fixExecutionId, "agent-fix", "win");
    const fixPrompt = h
      .framesOfType("win", "send_agent_message_request")
      .find((frame) => frame["messageId"] === fixExecutionId);
    expect(String(fixPrompt?.["text"])).toContain("Fix kind=code:");
    expect(h.githubCalls("mintScopedToken")).toHaveLength(1);

    const fixDone = await mcpCall(h, fixExecutionId, {
      status: "succeeded",
      summary: "Bug fixed",
    });
    expect(fixDone.isError).toBeUndefined();
    expect(h.onlyRun().status).toBe("succeeded");
    expect(h.commentBodies().filter((body) => body.includes("Bug fixed"))).toHaveLength(1);
  });

  it("invalid output is a tool error that leaves the execution running; corrected output succeeds", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-retry", { commentId: 13 });
    await h.tick();
    const run = h.onlyRun();
    const executionId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    await startAgent(h, executionId, "agent-classify");

    const missing = await mcpCall(h, executionId, {
      status: "succeeded",
      summary: "no output",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("output is required");
    expect(h.executionForRun(run.id).status).toBe("running");

    const wrongEnum = await mcpCall(h, executionId, {
      status: "succeeded",
      summary: "bad",
      output: { kind: "other" },
    });
    expect(wrongEnum.isError).toBe(true);
    expect(wrongEnum.text).toContain("output.kind must be one of: question, code");
    expect(wrongEnum.text).not.toContain("other");
    expect(h.executionForRun(run.id).status).toBe("running");

    const extraField = await mcpCall(h, executionId, {
      status: "succeeded",
      summary: "bad",
      output: { kind: "question", extra: 1 },
    });
    expect(extraField.isError).toBe(true);
    expect(extraField.text).toContain("not allowed");
    expect(extraField.text).not.toContain("extra");
    expect(h.executionForRun(run.id).status).toBe("running");
    expect(h.ctx.sql.one("SELECT output FROM executions WHERE id = ?", executionId)).toEqual({
      output: null,
    });

    // Oversized output is also rejected without changing state.
    const oversized = await mcpCall(h, executionId, {
      status: "succeeded",
      summary: "big",
      output: { kind: "question", padding: "x".repeat(20_000) },
    });
    expect(oversized.isError).toBe(true);
    expect(oversized.text).toMatch(/maximum size|16384|16/i);
    expect(h.executionForRun(run.id).status).toBe("running");

    const corrected = await mcpCall(h, executionId, {
      status: "succeeded",
      summary: "ok now",
      output: { kind: "question" },
    });
    expect(corrected.isError).toBeUndefined();
    const stored = h.ctx.sql.one<{ output: string | null }>(
      "SELECT output FROM executions WHERE id = ?",
      executionId,
    );
    expect(JSON.parse(stored?.output ?? "null")).toEqual({ kind: "question" });
    expect(stepRun(h, run.id, "classify")["status"]).toBe("succeeded");
  });

  it("status failed on a schema step needs no output and fails the run as today", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-fail", { commentId: 14 });
    await h.tick();
    const run = h.onlyRun();
    const executionId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    const failed = await finishStep(
      h,
      executionId,
      { status: "failed", summary: "cannot classify", output: { invalid: true } },
      "agent-fail",
    );
    expect(failed.isError).toBeUndefined();
    expect(h.onlyRun().status).toBe("failed");
    expect(h.onlyRun().error).toBe("cannot classify");
    expect(h.ctx.sql.one("SELECT output FROM executions WHERE id = ?", executionId)).toEqual({
      output: null,
    });
  });

  it("trailing skip after an unconditional last executed step uses that step's summary once", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-trailing", { commentId: 15 });
    await h.tick();
    const run = h.onlyRun();
    const classifyId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    await startAgent(h, classifyId, "agent-c");
    await mcpCall(h, classifyId, {
      status: "succeeded",
      summary: "classified",
      output: { kind: "question" },
    });
    const answerId = String(executionsForStep(h, run.id, "answer")[0]!["id"]);
    await finishStep(
      h,
      answerId,
      { status: "succeeded", summary: "Last executed summary" },
      "agent-a",
    );
    expect(h.onlyRun().status).toBe("succeeded");
    expect(stepRun(h, run.id, "fix")["status"]).toBe("skipped");
    const bodies = h.commentBodies();
    const matching = bodies.filter((body) => body.includes("Last executed summary"));
    expect(matching).toHaveLength(1);
    expect(matching[0]).toContain("Completed");
    expect(matching[0]).not.toContain("classified");
    expect(
      h.ctx.sql.one(
        "SELECT COUNT(*) AS c FROM pending_notifications WHERE run_id = ? AND type = 'final_comment'",
        run.id,
      )?.c,
    ).toBe(1);
    expect(
      h.ctx.sql.one<{ reaction_content: string | null }>(
        "SELECT reaction_content FROM trigger_runs WHERE id = ?",
        run.id,
      )?.reaction_content,
    ).toBe("+1");
  });

  it("all steps skipped: run succeeds, no comment, only clears the 👀 reaction", async () => {
    const h = await createHarness({
      yaml: conditionalYaml({ inputFirstStep: true }),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-all-skipped", {
      body: "@forge go=no",
      commentId: 16,
    });
    await h.tick();
    // input default is "no", so the only step is skipped.
    const run = h.onlyRun();
    expect(run.status).toBe("succeeded");
    expect(stepRun(h, run.id, "input-step")).toMatchObject({
      status: "skipped",
      reason: "condition_false",
    });
    expect(h.count("executions")).toBe(0);
    expect(h.commentBodies()).toEqual([]);
    const runRow = h.ctx.sql.one<{
      reaction_content: string | null;
      reaction_id: number | null;
    }>("SELECT reaction_content, reaction_id FROM trigger_runs WHERE id = ?", run.id);
    expect(runRow).toEqual({ reaction_content: null, reaction_id: null });
    expect(h.githubCalls("addReaction")).toHaveLength(1);
    expect(h.githubCalls("deleteReaction")).toHaveLength(1);
    expect(
      h.ctx.sql.one("SELECT COUNT(*) AS c FROM pending_notifications WHERE run_id = ?", run.id)?.c,
    ).toBe(0);
  });

  it("first step if on an input can run or be skipped", async () => {
    const h = await createHarness({
      yaml: conditionalYaml({ inputFirstStep: true }),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-input-yes", { body: "@forge go=yes please", commentId: 17 });
    await h.tick();
    const run = h.onlyRun();
    expect(run.status).toBe("running");
    expect(executionsForStep(h, run.id, "input-step")).toHaveLength(1);
    const executionId = String(executionsForStep(h, run.id, "input-step")[0]!["id"]);
    await startAgent(h, executionId, "agent-input");
    const frame = h
      .framesOfType("linux", "send_agent_message_request")
      .find((entry) => entry["messageId"] === executionId);
    expect(String(frame?.["text"])).toContain("Input step ran: yes");
    const done = await mcpCall(h, executionId, {
      status: "succeeded",
      summary: "input done",
    });
    expect(done.isError).toBeUndefined();
    expect(h.onlyRun().status).toBe("succeeded");
  });

  it("skips conditional steps whose device is offline without a queued notice or blocking", async () => {
    const h = await createHarness({
      yaml: conditionalYaml({ offlineFirstStep: true }),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-offline-skip", { commentId: 18 });
    await h.tick();
    const run = h.onlyRun();
    // maybe-win is on offline win-box with a false condition; classify runs on linux.
    expect(stepRun(h, run.id, "maybe-win")).toMatchObject({
      status: "skipped",
      reason: "condition_false",
    });
    expect(run.status).toBe("running");
    expect(executionsForStep(h, run.id, "maybe-win")).toHaveLength(0);
    expect(executionsForStep(h, run.id, "classify")).toHaveLength(1);
    expect(h.commentBodies().some((body) => body.includes("Device offline"))).toBe(false);
    const classifyId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    await finishStep(
      h,
      classifyId,
      { status: "succeeded", summary: "classified", output: { kind: "question" } },
      "agent-offline",
    );
    const answerId = String(executionsForStep(h, run.id, "answer")[0]!["id"]);
    await finishStep(
      h,
      answerId,
      { status: "succeeded", summary: "answered offline skip" },
      "agent-answer-offline",
    );
    expect(h.onlyRun().status).toBe("succeeded");
    expect(h.commentBodies().some((body) => body.includes("Device offline"))).toBe(false);
  });

  it("runtime condition evaluation failure (skipped output reference) fails the run once with 👎", async () => {
    // Build a valid two-step config where the second condition references
    // the first step's output; then simulate the first step being skipped by
    // a handler-free stale config row is unnecessary: use a condition on the
    // first step that is false, plus a second step whose condition references
    // the first step's field (valid because first declares output.schema).
    const yaml = stringify({
      repo: REPO,
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: LINUX_CWD }],
      triggers: [
        {
          name: "fix",
          on: "github.issue_comment_created",
          max_runtime: "2h",
          filters: { pattern: "@forge", from_users: [TESTER] },
          steps: [
            {
              id: "classify",
              environment: "linux",
              max_runtime: "10m",
              idle_timeout: "5m",
              agent: { provider: "claude", mode: "bypassPermissions" },
              if: "${{ event.number == 999 }}",
              prompt: [{ text: "classify" }],
              output: { schema: KIND_SCHEMA },
            },
            {
              id: "second",
              environment: "linux",
              max_runtime: "10m",
              idle_timeout: "5m",
              agent: { provider: "claude", mode: "bypassPermissions" },
              if: "${{ steps.classify.outputs.kind == 'code' }}",
              prompt: [{ text: "second" }],
            },
          ],
        },
      ],
    });
    const h = await createHarness({ yaml, connect: ["linux"], includeReview: false });
    await deliver(h, "d-skipped-ref", { commentId: 19 });
    await h.tick();
    const run = h.onlyRun();
    expect(run.status).toBe("failed");
    expect(run.error).toBe("condition_evaluation_failed");
    expect(stepRun(h, run.id, "classify")["status"]).toBe("skipped");
    expect(executionsForStep(h, run.id, "classify")).toHaveLength(0);
    expect(executionsForStep(h, run.id, "second")).toHaveLength(0);
    expect(h.onlyRun().status).toBe("failed");
    expect(h.commentBodies().filter((body) => body.includes("failed"))).toHaveLength(1);
    expect(
      h.ctx.sql.one<{ reaction_content: string | null }>(
        "SELECT reaction_content FROM trigger_runs WHERE id = ?",
        run.id,
      )?.reaction_content,
    ).toBe("-1");
    expect(h.ctx.sql.one("SELECT run_id FROM wakeups WHERE run_id = ?", run.id)).toBeUndefined();
  });

  it("restart (new context over the same DB) between steps resumes without duplicate execution", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux"],
      includeReview: false,
    });
    await deliver(h, "d-restart", { commentId: 20 });
    await h.tick();
    const run = h.onlyRun();
    const classifyId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    await finishStep(
      h,
      classifyId,
      { status: "succeeded", summary: "classified", output: { kind: "question" } },
      "agent-restart-c",
    );
    expect(stepRun(h, run.id, "answer")["status"]).toBe("spawning");
    const before = h.executions().length;
    h.evict();
    await h.tick();
    expect(h.executions().length).toBe(before);
    expect(executionsForStep(h, run.id, "answer")).toHaveLength(1);
    const answerId = String(executionsForStep(h, run.id, "answer")[0]!["id"]);
    const done = await finishStep(
      h,
      answerId,
      { status: "succeeded", summary: "restart ok" },
      "agent-restart-a",
    );
    expect(done.isError).toBeUndefined();
    expect(h.onlyRun().status).toBe("succeeded");
    expect(h.commentBodies().filter((body) => body.includes("restart ok"))).toHaveLength(1);
  });

  it("stopping during step 1 prevents later steps and preserves skipped status", async () => {
    const h = await createHarness({
      yaml: conditionalYaml(),
      connect: ["linux", "win"],
      includeReview: false,
    });
    await deliver(h, "d-stop", { commentId: 21 });
    await h.tick();
    const run = h.onlyRun();
    const classifyId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    await startAgent(h, classifyId, "agent-stop");
    expect(await stopRun(h.ctx, run.id, "panel")).toBe(true);
    expect(h.onlyRun().status).toBe("cancelled");
    expect(h.onlyRun().error).toBe("stopped_by_user");
    expect(executionsForStep(h, run.id, "answer")).toHaveLength(0);
    expect(executionsForStep(h, run.id, "fix")).toHaveLength(0);
    // Double stop / finish after stop never runs later steps or posts another comment.
    expect(await stopRun(h.ctx, run.id, "panel")).toBe(false);
    const late = await mcpCall(h, classifyId, {
      status: "succeeded",
      summary: "late",
      output: { kind: "code" },
    });
    expect(late.isError).toBe(true);
    expect(h.onlyRun().status).toBe("cancelled");
    expect(executionsForStep(h, run.id, "fix")).toHaveLength(0);
  });

  it("output containing template syntax and quotes is rendered as plain text", async () => {
    const schema = {
      type: "object",
      required: ["kind", "note"],
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["question", "code"] },
        note: { type: "string" },
      },
    };
    const yaml = stringify({
      repo: REPO,
      environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: LINUX_CWD }],
      triggers: [
        {
          name: "fix",
          on: "github.issue_comment_created",
          max_runtime: "2h",
          filters: { pattern: "@forge", from_users: [TESTER] },
          steps: [
            {
              id: "classify",
              environment: "linux",
              max_runtime: "10m",
              idle_timeout: "5m",
              agent: { provider: "claude", mode: "bypassPermissions" },
              prompt: [{ text: "Classify ${{ paseo.prompt }}" }],
              output: { schema },
            },
            {
              id: "answer",
              environment: "linux",
              max_runtime: "10m",
              idle_timeout: "5m",
              agent: { provider: "claude", mode: "bypassPermissions" },
              if: "${{ steps.classify.outputs.kind == 'question' }}",
              prompt: [
                {
                  text: "Note=${{ steps.classify.outputs.note }} kind=${{ steps.classify.outputs.kind }}",
                },
              ],
            },
          ],
        },
      ],
    });
    const h = await createHarness({ yaml, connect: ["linux"], includeReview: false });
    await deliver(h, "d-inject", { commentId: 23 });
    await h.tick();
    const run = h.onlyRun();
    const classifyId = String(executionsForStep(h, run.id, "classify")[0]!["id"]);
    const injected = '${{ event.repo }} and "}} and ${{ paseo.prompt }}';
    const result = await finishStep(
      h,
      classifyId,
      {
        status: "succeeded",
        summary: "classified",
        output: { kind: "question", note: injected },
      },
      "agent-inject",
    );
    expect(result.isError).toBeUndefined();
    const answerRows = executionsForStep(h, run.id, "answer");
    expect(answerRows).toHaveLength(1);
    const answerId = String(answerRows[0]!["id"]);
    await startAgent(h, answerId, "agent-inject-answer");
    const answerFrame = h
      .framesOfType("linux", "send_agent_message_request")
      .find((frame) => frame["messageId"] === answerId);
    const text = String(answerFrame?.["text"]);
    expect(text).toContain(`Note=${injected} kind=question`);
    expect(text).toContain("${{ event.repo }}");
    expect(h.onlyRun().status).toBe("running");
    const answerDone = await mcpCall(h, answerId, {
      status: "succeeded",
      summary: "answer done",
    });
    expect(answerDone.isError).toBeUndefined();
    expect(h.onlyRun().status).toBe("succeeded");
  });
});
