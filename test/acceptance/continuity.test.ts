import { describe, expect, it } from "vitest";
import {
  INSTALLATION_ID,
  REPO,
  buildConfigYaml,
  createHarness,
  issueCommentPayload,
  type Harness,
} from "./harness";
import { handleSessionMcp } from "../../src/executions/mcp";
import {
  deriveGitHubCredentialToken,
  handleSessionGitHubCredential,
} from "../../src/executions/github-credential";

async function deliver(h: Harness, deliveryId: string, body: string): Promise<void> {
  const result = await h.deliverWebhook({
    deliveryId,
    eventName: "issue_comment",
    payload: issueCommentPayload({ body, issueNumber: 7 }),
  });
  expect(result).toMatchObject({ ok: true, status: "accepted" });
}

function sessionInfoFromCreateFrame(
  h: Harness,
  daemonSlug: string,
): { sessionId: string; token: string; url: string } {
  const frames = h.framesOfType(daemonSlug, "create_agent_request");
  const frame = frames[frames.length - 1];
  if (frame === undefined) throw new Error("no create_agent_request frame");
  const config = frame["config"] as Record<string, unknown>;
  const hub = (config["mcpServers"] as Record<string, Record<string, unknown>>)["hub"]!;
  const url = String(hub["url"]);
  const match = /\/agent-sessions\/([^/]+)\/mcp$/u.exec(url);
  if (match === null) throw new Error(`not a session MCP url: ${url}`);
  const headers = hub["headers"] as Record<string, string>;
  const auth = headers["Authorization"] ?? "";
  return {
    sessionId: decodeURIComponent(match[1]!),
    token: auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : auth,
    url,
  };
}

async function callSessionTool(
  h: Harness,
  sessionId: string,
  token: string,
  executionId: string,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError?: boolean }> {
  const res = await handleSessionMcp(
    h.ctx,
    sessionId,
    new Request(`https://hub.test/agent-sessions/${sessionId}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool, arguments: { executionId, ...args } },
      }),
    }),
  );
  expect(res.status).toBe(200);
  const json = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return {
    text: json.result.content[0]?.text ?? "",
    ...(json.result.isError === true ? { isError: true } : {}),
  };
}

async function answerWatch(
  h: Harness,
  daemonSlug: string,
  executionId: string,
  agentId: string,
): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    let progressed = false;
    for (const kind of ["fetch_agents", "timeline_subscription", "fetch_agent"]) {
      let requestId: string;
      try {
        requestId = h.pendingRequestId(executionId, kind);
      } catch {
        continue;
      }
      await h.reply(
        daemonSlug,
        requestId,
        {
          accepted: true,
          ...(kind === "fetch_agent"
            ? { agent: { id: agentId, workspaceId: `ws-${agentId}`, status: "idle" } }
            : {}),
        },
        `${kind}_response`,
      );
      progressed = true;
      break;
    }
    if (!progressed) return;
  }
}

describe("conversation continuity", () => {
  it("reuses one agent for follow-ups in the same issue and routes session MCP tools by executionId", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "conversation" },
    });
    await deliver(h, "d-1", "@forge first question");
    await h.tick();

    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    expect(session.url).toContain(`/agent-sessions/${session.sessionId}/mcp`);
    expect(h.count("agent_sessions")).toBe(1);
    await h.replyCreateAgent("linux", first.id, "agent-shared");
    await h.replyPrompt("linux", first.id);
    await h.sendAgentUpdate("linux", "agent-shared", "running");

    const prompt1 = h.framesOfType("linux", "send_agent_message_request").at(-1)?.[
      "text"
    ] as string;
    expect(prompt1).toContain(`Hub execution: ${first.id}`);
    // fixGithub:false here: no github instructions and no credential env.
    expect(prompt1).not.toContain("git forge-gh");
    const noGithubEnv = (h.framesOfType("linux", "create_agent_request").at(-1)?.["env"] ??
      {}) as Record<string, string>;
    expect(noGithubEnv["GH_TOKEN"]).toBeUndefined();
    expect(noGithubEnv["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toBeUndefined();

    // Session MCP requires the executionId argument in tools/list.
    const listRes = await handleSessionMcp(
      h.ctx,
      session.sessionId,
      new Request(`https://hub.test/agent-sessions/${session.sessionId}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ inputSchema: { required: string[] } }> };
    };
    for (const tool of listJson.result.tools) {
      expect(tool.inputSchema.required).toContain("executionId");
    }

    const wrongToken = await handleSessionMcp(
      h.ctx,
      session.sessionId,
      new Request(`https://hub.test/agent-sessions/${session.sessionId}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(wrongToken.status).toBe(401);

    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "first answer",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[0]?.status).toBe("succeeded");

    // Follow-up in the same issue continues the same agent (no second create).
    await deliver(h, "d-2", "@forge second question");
    await h.tick();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);
    const second = h.executions()[1]!;
    expect(second.agent_id).toBe("agent-shared");
    expect(second.id).not.toBe(first.id);
    const sessionRow = h.ctx.sql.one<{ id: string; agent_id: string | null }>(
      "SELECT id, agent_id FROM agent_sessions",
    );
    expect(sessionRow).toEqual({ id: session.sessionId, agent_id: "agent-shared" });

    await answerWatch(h, "linux", second.id, "agent-shared");
    await h.replyPrompt("linux", second.id);
    const prompts = h
      .framesOfType("linux", "send_agent_message_request")
      .map((frame) => String(frame["text"]));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(`Hub execution: ${second.id}`);
    expect(prompts[1]).toContain("@forge second question");
    const secondMessage = h.framesOfType("linux", "send_agent_message_request").at(-1)!;
    expect(secondMessage["agentId"]).toBe("agent-shared");
    expect(secondMessage["activeTurnBehavior"]).toBe("steer");

    // The old execution is terminal: its executionId cannot be reused.
    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "late",
      }),
    ).toMatchObject({ isError: true });

    expect(
      await callSessionTool(h, session.sessionId, session.token, second.id, "finish_execution", {
        status: "succeeded",
        summary: "second answer",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs().map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("steers an active agent by superseding the older execution, keeps the lease until the last turn finishes, then reuses the finished session (refreshable credentials)", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixContinuation: { mode: "conversation" },
    });
    await deliver(h, "d-1", "@forge first task");
    await h.tick();
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    await h.replyCreateAgent("linux", first.id, "agent-1");
    await h.replyPrompt("linux", first.id);
    expect(h.executionForRun(first.run_id).status).toBe("running");

    // Second comment arrives while the first agent is still active: steer,
    // no new create_agent, no new scoped token/lease, and the older live
    // execution/run is cancelled (not failed, no failure comment or 👎).
    // Issue #29: time passes before the steering dispatch.
    h.advance(5 * 60_000);
    await deliver(h, "d-2", "@forge follow-up while running");
    await h.tick();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);
    expect(h.fakes.github.calls.filter((call) => call.method === "mintScopedToken")).toHaveLength(
      1,
    );
    expect(h.count("token_leases")).toBe(1);
    const second = h.executions()[1]!;
    expect(second.agent_id).toBe("agent-1");
    expect(second.id).not.toBe(first.id);

    // The creation env carries the session credential URL + capability;
    // the steered execution's stored intent carries the frozen github
    // permissions and the refreshable mark.
    const createEnv = (h.framesOfType("linux", "create_agent_request")[0]?.["env"] ?? {}) as Record<
      string,
      string
    >;
    const sessionCapability = await deriveGitHubCredentialToken(h.ctx.secrets.completionSecret, {
      kind: "session",
      id: session.sessionId,
    });
    expect(createEnv["FORGE_RELAY_GITHUB_CREDENTIAL_URL"]).toBe(
      `https://hub.test/agent-sessions/${session.sessionId}/github-credential`,
    );
    expect(createEnv["FORGE_RELAY_GITHUB_CREDENTIAL_TOKEN"]).toBe(sessionCapability);
    expect(createEnv["GH_TOKEN"]).toBe("test-installation-token");
    const secondIntent = JSON.parse(
      h.ctx.sql.one<{ launch_intent: string }>(
        "SELECT launch_intent FROM executions WHERE id = ?",
        second.id,
      )?.launch_intent ?? "{}",
    ) as Record<string, unknown>;
    expect(secondIntent["refreshableCredentials"]).toBe(true);
    expect(secondIntent["github"]).toEqual({
      permissions: { contents: "write", issues: "write", pull_requests: "write" },
    });
    expect(h.runs()[0]).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_message",
    });
    expect(h.executionForRun(first.run_id)).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_message",
    });
    expect(
      h.ctx.sql.one<{ status: string }>(
        "SELECT status FROM step_runs WHERE id = ?",
        first.step_run_id,
      )?.status,
    ).toBe("cancelled");
    expect(h.commentBodies().filter((body) => body.includes("Execution failed"))).toEqual([]);
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toEqual([]);
    expect(h.githubCalls("deleteReaction")).toEqual([
      [INSTALLATION_ID, REPO, { kind: "comment", id: 99 }, 1000],
    ]);
    const firstRow = h.ctx.sql.one<{ hard_deadline_at: number }>(
      "SELECT hard_deadline_at FROM executions WHERE id = ?",
      first.id,
    );
    const secondRow = h.ctx.sql.one<{ hard_deadline_at: number }>(
      "SELECT hard_deadline_at FROM executions WHERE id = ?",
      second.id,
    );
    // Issue #29: the steered execution gets its FULL step max_runtime
    // from its own dispatch (5 min later here) — it no longer inherits
    // the older execution's earliest deadline.
    expect(secondRow?.hard_deadline_at).toBe((firstRow?.hard_deadline_at ?? 0) + 5 * 60_000);

    await answerWatch(h, "linux", second.id, "agent-1");
    await h.replyPrompt("linux", second.id);
    // Continued/steered turns get the github instructions too.
    const steeredPrompt = String(
      h.framesOfType("linux", "send_agent_message_request").at(-1)?.["text"] ?? "",
    );
    expect(steeredPrompt).toContain(`Hub execution: ${second.id}`);
    expect(steeredPrompt).toContain("git forge-gh");
    expect(steeredPrompt).toContain("already authenticated as the ForgeRelay GitHub App");

    // The superseded turn is terminal: its executionId cannot finish.
    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "first done",
      }),
    ).toMatchObject({ isError: true, text: "Execution is not live in this agent session" });
    // The shared token stays valid while turn 2 runs.
    expect(
      h.ctx.sql.one<{ revoking: number }>("SELECT revoking FROM token_leases LIMIT 1"),
    ).toEqual({ revoking: 0 });

    expect(
      await callSessionTool(h, session.sessionId, session.token, second.id, "finish_execution", {
        status: "succeeded",
        summary: "second done",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[1]?.status).toBe("succeeded");
    expect(
      h.ctx.sql.one<{ revoking: number }>("SELECT revoking FROM token_leases LIMIT 1"),
    ).toEqual({ revoking: 1 });
    await h.tick();
    expect(h.count("token_leases")).toBe(0);

    // Issue #26: a finished session whose executions carry
    // refreshableCredentials IS reused — no fresh agent and no mint at
    // dispatch; the credential endpoint mints on demand instead. (This
    // replaces the pre-#26 expectation that a finished credentialed
    // session always reset.)
    await deliver(h, "d-3", "@forge after completion");
    await h.tick();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);
    expect(h.fakes.github.calls.filter((call) => call.method === "mintScopedToken")).toHaveLength(
      1,
    );
    const third = h.executions()[2]!;
    const sameSession = h.ctx.sql.one<{ id: string }>("SELECT id FROM agent_sessions");
    expect(sameSession?.id).toBe(session.sessionId);
    expect(third.agent_id).toBe("agent-1");
    // The session MCP token remains valid for the reused session.
    const sessionStillValid = await handleSessionMcp(
      h.ctx,
      session.sessionId,
      new Request(`https://hub.test/agent-sessions/${session.sessionId}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(sessionStillValid.status).toBe(200);
    await sessionStillValid.text();
    // On-demand mint through the credential endpoint (the old lease was
    // revoked and deleted when turn 2 finished).
    const capability = await deriveGitHubCredentialToken(h.ctx.secrets.completionSecret, {
      kind: "session",
      id: session.sessionId,
    });
    const credentialRes = await handleSessionGitHubCredential(
      h.ctx,
      session.sessionId,
      new Request(`https://hub.test/agent-sessions/${session.sessionId}/github-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${capability}` },
      }),
    );
    expect(credentialRes.status).toBe(200);
    expect(await credentialRes.text()).toBe(
      "username=x-access-token\npassword=test-installation-token\n",
    );
    const mints = h.fakes.github.calls.filter((call) => call.method === "mintScopedToken");
    expect(mints).toHaveLength(2);
    expect(mints[1]?.args).toEqual([
      INSTALLATION_ID,
      [REPO],
      { contents: "write", issues: "write", pull_requests: "write" },
    ]);
    expect(h.ctx.sql.one("SELECT execution_id FROM token_leases")).toEqual({
      execution_id: third.id,
    });
    expect(third.id).not.toBe(first.id);
  });

  it("supersedes earlier waiters when steering arrives while the agent is still being created", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixContinuation: { mode: "conversation" },
    });
    await deliver(h, "d-1", "@forge first while creating");
    await h.tick();
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    expect(first.status).toBe("spawning");

    // Second comment arrives before create_agent is answered: it waits for
    // the same session agent instead of issuing a second create.
    await deliver(h, "d-2", "@forge second while creating");
    await h.tick();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);
    const second = h.executions()[1]!;
    expect(second.id).not.toBe(first.id);
    expect(h.executionForRun(second.run_id).agent_id).toBeNull();

    // The agent is created for the first execution; the newest waiter wins,
    // the older execution/run is cancelled without a failure comment.
    await h.replyCreateAgent("linux", first.id, "agent-late");
    expect(h.executionForRun(first.run_id)).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_message",
    });
    expect(h.runs()[0]).toMatchObject({
      status: "cancelled",
      error: "superseded_by_newer_message",
    });
    expect(h.executionForRun(second.run_id).agent_id).toBe("agent-late");
    expect(h.runs()[1]?.status).toBe("running");
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toEqual([]);
    expect(h.commentBodies().filter((body) => body.includes("Execution failed"))).toEqual([]);

    await answerWatch(h, "linux", second.id, "agent-late");
    await h.replyPrompt("linux", second.id);
    const prompts = h
      .framesOfType("linux", "send_agent_message_request")
      .map((frame) => String(frame["text"]));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`Hub execution: ${second.id}`);
    expect(
      await callSessionTool(h, session.sessionId, session.token, second.id, "finish_execution", {
        status: "succeeded",
        summary: "second done",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[1]?.status).toBe("succeeded");
  });

  it("restores an archived continued workspace before delivering the next turn", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "conversation" },
    });
    await deliver(h, "d-1", "@forge first");
    await h.tick();
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    await h.replyCreateAgent("linux", first.id, "agent-restore");
    await h.replyPrompt("linux", first.id);
    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "done",
      }),
    ).toEqual({ text: "Execution finished" });

    await deliver(h, "d-2", "@forge continue archived");
    await h.tick();
    const second = h.executions()[1]!;
    let archivedReplied = false;
    for (let i = 0; i < 10 && !archivedReplied; i += 1) {
      let progressed = false;
      for (const kind of ["fetch_agents", "timeline_subscription", "fetch_agent"]) {
        let requestId: string;
        try {
          requestId = h.pendingRequestId(second.id, kind);
        } catch {
          continue;
        }
        await h.reply(
          "linux",
          requestId,
          kind === "fetch_agent"
            ? {
                accepted: true,
                agent: {
                  id: "agent-restore",
                  workspaceId: "ws-agent-restore",
                  status: "idle",
                  archivedAt: "2026-12-15T00:00:00.000Z",
                },
              }
            : { accepted: true },
          `${kind}_response`,
        );
        if (kind === "fetch_agent") archivedReplied = true;
        progressed = true;
        break;
      }
      if (!progressed) break;
    }
    expect(archivedReplied).toBe(true);

    const inspectId = h.pendingRequestId(second.id, "workspace_recovery_inspect");
    await h.reply(
      "linux",
      inspectId,
      {
        state: {
          kind: "recoverable",
          workspaceId: "ws-agent-restore",
          workspaceName: "fix",
          action: "restore",
          branch: null,
        },
      },
      "workspace.recovery.inspect.response",
    );
    const restoreId = h.pendingRequestId(second.id, "workspace_recovery_restore");
    // Restoring publishes the stored agent as "closed" before the response;
    // that state belongs to the earlier turn and must not fail this one.
    await h.sendAgentUpdate("linux", "agent-restore", "closed");
    expect(h.executions()[1]?.status).toBe("spawning");
    await h.reply(
      "linux",
      restoreId,
      { workspaceId: "ws-agent-restore", accepted: true, error: null },
      "workspace.recovery.restore.response",
    );
    const promptId = h.pendingRequestId(second.id, "send_agent_message");
    expect(promptId).toBeTruthy();
    await h.replyPrompt("linux", second.id);
    expect(
      await callSessionTool(h, session.sessionId, session.token, second.id, "finish_execution", {
        status: "succeeded",
        summary: "restored and answered",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[1]?.status).toBe("succeeded");
  });

  it("supports a templated custom continuation key", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "key", key: "thread-${{ event.number }}" },
    });
    await deliver(h, "d-1", "@forge one");
    await h.tick();
    const session = h.ctx.sql.one<{ continuation_key: string }>(
      "SELECT continuation_key FROM agent_sessions",
    );
    expect(session?.continuation_key).toBe("custom:thread-7");
    const first = h.executions()[0]!;
    await h.replyCreateAgent("linux", first.id, "agent-keyed");
    await h.replyPrompt("linux", first.id);
    // Different issue number produces a different session key.
    const result = await h.deliverWebhook({
      deliveryId: "d-other-issue",
      eventName: "issue_comment",
      payload: issueCommentPayload({ body: "@forge other issue", issueNumber: 8 }),
    });
    expect(result.status).toBe("accepted");
    await h.tick();
    const keys = h.ctx.sql
      .all<{ continuation_key: string }>(
        "SELECT continuation_key FROM agent_sessions ORDER BY rowid",
      )
      .map((row) => row.continuation_key);
    expect(keys).toEqual(["custom:thread-7", "custom:thread-8"]);
  });

  it("resets the continuation session when settings change after the old execution finished", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "key", key: "stable-key" },
    });
    await deliver(h, "d-1", "@forge first");
    await h.tick();
    expect(h.executions()).toHaveLength(1);
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    const oldSession = h.ctx.sql.one<{ id: string; compatibility: string }>(
      "SELECT id, compatibility FROM agent_sessions WHERE id = ?",
      session.sessionId,
    );
    expect(oldSession?.id).toBe(session.sessionId);

    // Finish the first turn so no execution of the old session is active.
    await h.replyCreateAgent("linux", first.id, "agent-old");
    await h.replyPrompt("linux", first.id);
    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "first done",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[0]?.status).toBe("succeeded");

    // Change the compiled config (different provider) for the same key.
    const changed = buildConfigYaml({
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "key", key: "stable-key" },
      fixProvider: "codex",
    });
    const saved = h.saveConfigYaml(changed, h.configVersion);
    expect(saved.ok).toBe(true);

    await deliver(h, "d-2", "@forge second");
    await h.tick();

    const secondRun = h.runs()[1]!;
    const second = h.executions().find((execution) => execution.run_id === secondRun.id);
    expect(second?.status).toBe("spawning");
    expect(second?.error).toBeNull();
    expect(second?.agent_id).toBeNull();

    // Fresh agent under the new settings, not a steer of the old agent:
    // a second create_agent_request (with the new provider) and no new
    // prompt frame for the second run yet.
    const creates = h.framesOfType("linux", "create_agent_request");
    expect(creates).toHaveLength(2);
    const secondConfig = creates[1]?.["config"] as Record<string, unknown>;
    expect(secondConfig["provider"]).toBe("codex");
    expect(h.framesOfType("linux", "send_agent_message_request")).toHaveLength(1);

    // Old session row gone; the new session is stored with the new
    // compatibility fingerprint and owns the new execution.
    expect(h.count("agent_sessions")).toBe(1);
    expect(
      h.ctx.sql.one("SELECT id FROM agent_sessions WHERE id = ?", session.sessionId),
    ).toBeUndefined();
    const newSession = h.ctx.sql.one<{
      id: string;
      compatibility: string;
      agent_id: string | null;
    }>("SELECT id, compatibility, agent_id FROM agent_sessions");
    expect(newSession?.id).not.toBe(session.sessionId);
    expect(newSession?.compatibility).not.toBe(oldSession?.compatibility);
    expect(newSession?.agent_id).toBeNull();
    const secondRow = h.ctx.sql.one<{ agent_session_id: string | null; agent_id: string | null }>(
      "SELECT agent_session_id, agent_id FROM executions WHERE id = ?",
      second!.id,
    );
    expect(secondRow).toEqual({ agent_session_id: newSession?.id, agent_id: null });

    const resetLog = h.fakes.logs.find((entry) => entry.event === "dispatcher.continuation_reset");
    expect(resetLog).toMatchObject({
      level: "info",
      fields: { runId: secondRun.id, reason: "settings_changed" },
    });
  });

  it("resets a finished credentialed session that lacks the refreshableCredentials mark (pre-#26 sessions)", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixContinuation: { mode: "conversation" },
    });
    await deliver(h, "d-1", "@forge first old session");
    await h.tick();
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    await h.replyCreateAgent("linux", first.id, "agent-old");
    await h.replyPrompt("linux", first.id);
    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "first done",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[0]?.status).toBe("succeeded");
    // Simulate a session created before issue #26: temporary credentials
    // without the refreshable mark.
    const row = h.ctx.sql.one<{ launch_intent: string }>(
      "SELECT launch_intent FROM executions WHERE id = ?",
      first.id,
    );
    const intent = JSON.parse(row?.launch_intent ?? "{}") as Record<string, unknown>;
    delete intent["refreshableCredentials"];
    expect(intent["temporaryCredentials"]).toBe(true);
    h.ctx.sql.run(
      "UPDATE executions SET launch_intent = ? WHERE id = ?",
      JSON.stringify(intent),
      first.id,
    );
    await h.ctx.dispatcher.runTimers(h.ctx);

    await deliver(h, "d-2", "@forge second fresh");
    await h.tick();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(2);
    expect(h.fakes.github.calls.filter((call) => call.method === "mintScopedToken")).toHaveLength(
      2,
    );
    const second = h.executions()[1]!;
    expect(second.agent_id).toBeNull();
    const sessions = h.ctx.sql.all<{ id: string }>("SELECT id FROM agent_sessions");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).not.toBe(session.sessionId);
    const newCreate = h.framesOfType("linux", "create_agent_request").at(-1)!;
    expect(newCreate["idempotencyKey"]).toBe(sessions[0]?.id);
  });

  it("resets the continuation session when github permissions change (fingerprint includes github)", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixContinuation: { mode: "conversation" },
      fixPermissions: { contents: "write" },
    });
    await deliver(h, "d-1", "@forge first permissions");
    await h.tick();
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");
    await h.replyCreateAgent("linux", first.id, "agent-perm");
    await h.replyPrompt("linux", first.id);
    expect(
      await callSessionTool(h, session.sessionId, session.token, first.id, "finish_execution", {
        status: "succeeded",
        summary: "first done",
      }),
    ).toEqual({ text: "Execution finished" });
    expect(h.runs()[0]?.status).toBe("succeeded");
    await h.tick();
    expect(h.count("token_leases")).toBe(0);

    const changed = buildConfigYaml({
      includeReview: false,
      fixContinuation: { mode: "conversation" },
      fixPermissions: { contents: "read" },
    });
    const saved = h.saveConfigYaml(changed, h.configVersion);
    expect(saved.ok).toBe(true);

    await deliver(h, "d-2", "@forge second changed permissions");
    await h.tick();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(2);
    const mints = h.fakes.github.calls.filter((call) => call.method === "mintScopedToken");
    expect(mints).toHaveLength(2);
    expect(mints[1]?.args).toEqual([INSTALLATION_ID, [REPO], { contents: "read" }]);
    const second = h.executions()[1]!;
    expect(second.agent_id).toBeNull();
    const sessions = h.ctx.sql.all<{ id: string }>("SELECT id FROM agent_sessions");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).not.toBe(session.sessionId);
    expect(
      h.fakes.logs.find((entry) => entry.event === "dispatcher.continuation_reset"),
    ).toMatchObject({ fields: { reason: "settings_changed" } });
  });

  it("rejects incompatible settings for the same continuation key while the old execution is still active", async () => {
    const h = await createHarness({
      connect: ["linux"],
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "key", key: "stable-key" },
    });
    await deliver(h, "d-1", "@forge first");
    await h.tick();
    expect(h.executions()).toHaveLength(1);
    const first = h.executions()[0]!;
    const session = sessionInfoFromCreateFrame(h, "linux");

    // Leave the first execution active (running): it must not be steered
    // or replaced under the new settings.
    await h.replyCreateAgent("linux", first.id, "agent-old");
    await h.replyPrompt("linux", first.id);
    expect(h.executions()[0]?.status).toBe("running");

    // Change the compiled config (different provider) for the same key.
    const changed = buildConfigYaml({
      includeReview: false,
      fixGithub: false,
      fixContinuation: { mode: "key", key: "stable-key" },
      fixProvider: "codex",
    });
    const saved = h.saveConfigYaml(changed, h.configVersion);
    expect(saved.ok).toBe(true);

    await deliver(h, "d-2", "@forge second");
    await h.tick();
    const failed = h.executions().find((execution) => execution.run_id === h.runs()[1]?.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("continuation_settings_mismatch");

    // Dispatch-failure reaction lifecycle: the second run's 👀 (second fake
    // reaction id, 1001) is deleted and replaced with 👎, exactly once.
    expect(h.githubCalls("deleteReaction")).toEqual([
      [INSTALLATION_ID, REPO, { kind: "comment", id: 99 }, 1001],
    ]);
    expect(h.githubCalls("addReaction").filter((args) => args[3] === "-1")).toEqual([
      [INSTALLATION_ID, REPO, { kind: "comment", id: 99 }, "-1"],
    ]);
    const secondRunRow = h.ctx.sql.one<{
      reaction_content: string | null;
    }>("SELECT reaction_content FROM trigger_runs WHERE id = ?", h.runs()[1]?.id);
    expect(secondRunRow?.reaction_content).toBe("-1");

    // The old session is untouched: no reset, no fresh create, no steer.
    expect(h.count("agent_sessions")).toBe(1);
    expect(
      h.ctx.sql.one("SELECT id FROM agent_sessions WHERE id = ?", session.sessionId),
    ).toBeDefined();
    expect(h.framesOfType("linux", "create_agent_request")).toHaveLength(1);
    expect(h.framesOfType("linux", "send_agent_message_request")).toHaveLength(1);
    expect(
      h.fakes.logs.find((entry) => entry.event === "dispatcher.continuation_reset"),
    ).toBeUndefined();
  });
});
