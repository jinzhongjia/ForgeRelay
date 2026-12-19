import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { buildConfigYaml, createHarness, issueCommentPayload, type Harness } from "./harness";
import { deriveCompletionToken } from "../../src/executions/completion";
import { handleMcp } from "../../src/executions/mcp";

function configYaml(options: { successComment?: boolean; skippedTail?: boolean } = {}): string {
  const doc = parse(buildConfigYaml({ includeReview: false, fixGithub: false })) as Record<
    string,
    unknown
  >;
  const triggers = doc["triggers"] as Array<Record<string, unknown>>;
  const trigger = triggers[0]!;
  if (options.successComment === undefined) delete trigger["success_comment"];
  else trigger["success_comment"] = options.successComment;
  if (options.skippedTail === true) {
    const steps = trigger["steps"] as Array<Record<string, unknown>>;
    const first = steps[0]!;
    first["id"] = "first";
    const second = JSON.parse(JSON.stringify(first)) as Record<string, unknown>;
    second["id"] = "second";
    second["title"] = "Never runs";
    second["if"] = "${{ event.number == 999 }}";
    second["prompt"] = [{ text: "never" }];
    trigger["steps"] = [first, second];
  }
  return stringify(doc);
}

async function deliver(h: Harness, deliveryId: string, body: string): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload({ body, issueNumber: 7 }),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
  await h.tick();
}

async function startExecution(h: Harness, executionId: string, agentId = "agent-1"): Promise<void> {
  await h.replyCreateAgent("linux", executionId, agentId);
  await h.replyPrompt("linux", executionId);
  await h.sendAgentUpdate("linux", agentId, "running");
}

async function callTool(
  h: Harness,
  executionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Response> {
  const token = await deriveCompletionToken(h.ctx.secrets.completionSecret, executionId);
  return handleMcp(
    h.ctx,
    executionId,
    new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
}

async function finishExecution(
  h: Harness,
  executionId: string,
  status: "succeeded" | "failed",
  summary: string,
): Promise<void> {
  const response = await callTool(h, executionId, "finish_execution", { status, summary });
  expect(response.status).toBe(200);
}

function runExecution(
  h: Harness,
  runId: string,
): {
  status: string;
  error: string | null;
  summary: string | null;
} {
  const row = h.ctx.sql.one<{ status: string; error: string | null; summary: string | null }>(
    "SELECT status, error, summary FROM executions WHERE run_id = ? ORDER BY created_at ASC LIMIT 1",
    runId,
  );
  if (row === undefined) throw new Error(`execution for ${runId} missing`);
  return row;
}

function runReaction(h: Harness, runId: string): string | null {
  const row = h.ctx.sql.one<{ reaction_content: string | null }>(
    "SELECT reaction_content FROM trigger_runs WHERE id = ?",
    runId,
  );
  return row?.reaction_content ?? null;
}

describe("trigger success_comment", () => {
  it("success_comment: false suppresses only the terminal success comment; reaction and summary remain", async () => {
    const h = await createHarness({
      connect: ["linux"],
      yaml: configYaml({ successComment: false }),
    });
    await deliver(h, "d-1", "@forge review");
    const run = h.onlyRun();
    const execution = h.executions()[0]!;
    await startExecution(h, execution.id, "agent-1");

    // Agent replies are not terminal comments and still post.
    const reply = await callTool(h, execution.id, "reply", { body: "Still working on it" });
    expect(reply.status).toBe(200);
    expect(h.commentBodies().some((body) => body.includes("Still working on it"))).toBe(true);

    await finishExecution(h, execution.id, "succeeded", "Reviewed cleanly");

    expect(runExecution(h, run.id)).toMatchObject({
      status: "succeeded",
      error: null,
      summary: "Reviewed cleanly",
    });
    expect(h.runs()[0]?.status).toBe("succeeded");
    expect(runReaction(h, run.id)).toBe("+1");
    expect(h.githubCalls("addReaction").some((args) => args[3] === "+1")).toBe(true);
    expect(h.githubCalls("deleteReaction").length).toBeGreaterThan(0);
    const terminalComments = h.commentBodies().filter((body) => body.includes("Reviewed cleanly"));
    expect(terminalComments).toEqual([]);
    expect(
      h.ctx.sql.one(
        "SELECT id FROM pending_notifications WHERE run_id = ? AND type = 'final_comment'",
        run.id,
      ),
    ).toBeUndefined();
  });

  it("success_comment: false suppresses the last-executed-step summary when trailing steps are skipped", async () => {
    const h = await createHarness({
      connect: ["linux"],
      yaml: configYaml({ successComment: false, skippedTail: true }),
    });
    await deliver(h, "d-1", "@forge classify");
    const run = h.onlyRun();
    const execution = h.executions()[0]!;
    await startExecution(h, execution.id, "agent-1");
    await finishExecution(h, execution.id, "succeeded", "First step summary");

    expect(h.runs()[0]?.status).toBe("succeeded");
    expect(runExecution(h, run.id)).toMatchObject({
      status: "succeeded",
      summary: "First step summary",
    });
    const steps = h.ctx.sql.all<{ step_id: string; status: string; reason: string | null }>(
      "SELECT step_id, status, reason FROM step_runs WHERE run_id = ? ORDER BY ordinal ASC",
      run.id,
    );
    expect(steps).toEqual([
      { step_id: "first", status: "succeeded", reason: null },
      { step_id: "second", status: "skipped", reason: "condition_false" },
    ]);
    expect(h.executions()).toHaveLength(1);
    expect(h.commentBodies()).toEqual([]);
    expect(runReaction(h, run.id)).toBe("+1");
    expect(h.githubCalls("addReaction").some((args) => args[3] === "+1")).toBe(true);
  });

  it("failure and hard timeout with success_comment: false still post exactly one failure comment", async () => {
    const failed = await createHarness({
      connect: ["linux"],
      yaml: configYaml({ successComment: false }),
    });
    await deliver(failed, "d-fail", "@forge fail");
    const failedRun = failed.onlyRun();
    const failedExecution = failed.executions()[0]!;
    await startExecution(failed, failedExecution.id, "agent-fail");
    await finishExecution(failed, failedExecution.id, "failed", "review failed");

    expect(failed.runs()[0]?.status).toBe("failed");
    expect(runReaction(failed, failedRun.id)).toBe("-1");
    const failureComments = failed
      .commentBodies()
      .filter((body) => body.includes("Execution failed"));
    expect(failureComments).toHaveLength(1);
    expect(failureComments[0]).toContain("review failed");

    const timedOut = await createHarness({
      connect: ["linux"],
      yaml: configYaml({ successComment: false }),
    });
    await deliver(timedOut, "d-timeout", "@forge hang");
    const timeoutRun = timedOut.onlyRun();
    const timeoutExecution = timedOut.executions()[0]!;
    await startExecution(timedOut, timeoutExecution.id, "agent-hang");
    // Inactive past the 30-minute activity window at the 2-hour hard deadline.
    timedOut.advance(2 * 60 * 60_000 + 1_000);
    await timedOut.tick();
    await timedOut.tick();

    expect(timedOut.runs()[0]?.status).toBe("failed");
    expect(timedOut.executions()[0]?.error).toBe("step_hard_timeout");
    expect(runReaction(timedOut, timeoutRun.id)).toBe("-1");
    const timeoutComments = timedOut
      .commentBodies()
      .filter((body) => body.includes("Execution failed"));
    expect(timeoutComments).toHaveLength(1);
    expect(timeoutComments[0]).toContain(
      "step timed out: the agent stopped responding (the device may be offline or asleep)",
    );
  });

  it("uses the run's own config version when the active config is edited mid-run", async () => {
    const h = await createHarness({
      connect: ["linux"],
      yaml: configYaml({ successComment: false }),
    });
    await deliver(h, "d-1", "@forge first");
    const firstRun = h.runs()[0]!;
    const firstExecution = h.executions()[0]!;
    await startExecution(h, firstExecution.id, "agent-first");

    const toTrue = h.saveConfigYaml(configYaml({ successComment: true }), h.configVersion);
    expect(toTrue.ok).toBe(true);
    if (!toTrue.ok) return;
    expect(firstRun.config_version).toBe(h.configVersion);

    await finishExecution(h, firstExecution.id, "succeeded", "First summary");
    expect(h.commentBodies().filter((body) => body.includes("First summary"))).toEqual([]);

    await deliver(h, "d-2", "@forge second");
    const secondRun = h.runs()[1]!;
    const secondExecution = h.executions().find((row) => row.run_id === secondRun.id)!;
    expect(secondRun.config_version).toBe(toTrue.version);
    await startExecution(h, secondExecution.id, "agent-second");

    const toFalse = h.saveConfigYaml(configYaml({ successComment: false }), toTrue.version);
    expect(toFalse.ok).toBe(true);
    if (!toFalse.ok) return;

    await finishExecution(h, secondExecution.id, "succeeded", "Second summary");
    const secondComments = h.commentBodies().filter((body) => body.includes("Second summary"));
    expect(secondComments).toHaveLength(1);
  });
});
