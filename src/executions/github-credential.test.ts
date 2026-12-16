import { beforeEach, describe, expect, it } from "vitest";
import { makeTestContext, type TestContext } from "../../test/helpers";
import { deriveCompletionToken } from "./completion";
import {
  GITHUB_CREDENTIAL_RATE_LIMIT_PER_MIN,
  __resetGitHubCredentialFlightsForTests,
  deriveGitHubCredentialToken,
  githubCredentialUrl,
  handleExecutionGitHubCredential,
  handleSessionGitHubCredential,
  toInstallationPermissions,
} from "./github-credential";
import { getLease, createLease, runLeaseRevocations } from "./leases";
import { finishExecution } from "./lifecycle";
import { handleMcp, handleSessionMcp } from "./mcp";

const DAEMON_ID = "daemon-1";
const CAPABILITY = "capability-canary-never-logged";

interface SeedOptions {
  executionId?: string;
  runId?: string;
  runStatus?: string;
  executionStatus?: string;
  intent?: unknown;
  sessionId?: string | null;
  daemonStatus?: string;
  installId?: number;
  repo?: string;
  createdAt?: number;
  leaseToken?: string;
  leaseExpiresAt?: number;
  agentId?: string | null;
}

interface Seeded {
  executionId: string;
  runId: string;
  sessionId: string | null;
}

function seedDaemon(ctx: TestContext, status = "active"): void {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO daemons (id, slug, machine_id, name, permissions, credential_verifier, status, generation, max_concurrent, connected, created_at) " +
      "VALUES (?, 'box', 'machine-1', 'Box', '[\"hub.execute\"]', 'verifier', ?, 1, 1, 1, ?)",
    DAEMON_ID,
    status,
    now,
  );
}

function seedExecution(ctx: TestContext, options: SeedOptions = {}): Seeded {
  const now = ctx.now();
  const executionId = options.executionId ?? "exec-1";
  const runId = options.runId ?? `run-${executionId}`;
  const sessionId = options.sessionId ?? null;
  if (ctx.sql.one("SELECT id FROM daemons WHERE id = ?", DAEMON_ID) === undefined) {
    seedDaemon(ctx, options.daemonStatus ?? "active");
  }
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, repo_full_name, installation_id, item_number, inputs, prompt, context, deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, 'project-1', 1, 'fix', ?, ?, ?, 7, '{}', 'prompt', '{}', ?, ?, ?)",
    runId,
    `receipt-${runId}`,
    options.runStatus ?? "running",
    options.repo ?? "owner/repo",
    options.installId ?? 42,
    now + 3_600_000,
    now,
    now,
  );
  if (
    sessionId !== null &&
    ctx.sql.one("SELECT id FROM agent_sessions WHERE id = ?", sessionId) === undefined
  ) {
    ctx.sql.run(
      "INSERT INTO agent_sessions (id, project_id, continuation_key, daemon_id, agent_id, workspace_id, compatibility, capability_token_hash, created_at, updated_at) " +
        "VALUES (?, 'project-1', ?, ?, ?, NULL, 'compat', 'hash', ?, ?)",
      sessionId,
      `conversation:${sessionId}`,
      DAEMON_ID,
      options.agentId ?? "agent-1",
      now,
      now,
    );
  }
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) VALUES (?, ?, 0, 'fix', ?, 'running', ?, ?)",
    `step-${executionId}`,
    runId,
    executionId,
    now,
    now,
  );
  const intent =
    options.intent !== undefined
      ? options.intent
      : { github: { permissions: { contents: "write", issues: "read" } } };
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id, agent_session_id, launch_intent, completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'hash', ?, ?, ?)",
    executionId,
    runId,
    `step-${executionId}`,
    DAEMON_ID,
    options.executionStatus ?? "running",
    options.agentId ?? (sessionId !== null ? "agent-1" : null),
    sessionId,
    JSON.stringify(intent),
    now + 3_600_000,
    options.createdAt ?? now,
    options.createdAt ?? now,
  );
  return { executionId, runId, sessionId };
}

function request(
  path: string,
  token?: string,
  init: { method?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers["authorization"] = `Bearer ${token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://hub.test${path}`, {
    method: init.method ?? "POST",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function callExecution(
  ctx: TestContext,
  executionId: string,
  token?: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return handleExecutionGitHubCredential(
    ctx,
    executionId,
    request(`/agent-executions/${executionId}/github-credential`, token, init),
  );
}

async function callSession(
  ctx: TestContext,
  sessionId: string,
  token?: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return handleSessionGitHubCredential(
    ctx,
    sessionId,
    request(`/agent-sessions/${sessionId}/github-credential`, token, init),
  );
}

async function executionCapability(ctx: TestContext, executionId: string): Promise<string> {
  return deriveGitHubCredentialToken(ctx.secrets.completionSecret, {
    kind: "execution",
    id: executionId,
  });
}

async function sessionCapability(ctx: TestContext, sessionId: string): Promise<string> {
  return deriveGitHubCredentialToken(ctx.secrets.completionSecret, {
    kind: "session",
    id: sessionId,
  });
}

function setMintSequence(ctx: TestContext, prefix = "ghs_minted"): string[] {
  const tokens: string[] = [];
  let seq = 0;
  const originalCalls = ctx.fakes.github.calls;
  ctx.github.mintScopedToken = async (installationId, repos, permissions) => {
    seq += 1;
    const token = `${prefix}_${seq}`;
    tokens.push(token);
    originalCalls.push({
      method: "mintScopedToken",
      args: [installationId, repos, permissions],
    });
    return { token, expiresAt: ctx.now() + 3_600_000 };
  };
  return tokens;
}

function revokedTokens(ctx: TestContext): string[] {
  return ctx.fakes.github.calls
    .filter((call) => call.method === "revokeToken")
    .map((call) => call.args[0] as string);
}

describe("github credential endpoint", () => {
  beforeEach(() => {
    __resetGitHubCredentialFlightsForTests();
  });

  it("issues a scoped token in git credential format with no-store and id-only logs", async () => {
    const ctx = makeTestContext();
    const tokens = setMintSequence(ctx);
    const { executionId } = seedExecution(ctx);
    const capability = await executionCapability(ctx, executionId);

    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(`username=x-access-token\npassword=${tokens[0]}\n`);
    expect(tokens[0]).toBeDefined();
    const mint = ctx.fakes.github.calls.find((c) => c.method === "mintScopedToken");
    expect(mint?.args).toEqual([42, ["owner/repo"], { contents: "write", issues: "read" }]);

    const lease = getLease(ctx, executionId);
    expect(lease).toBeDefined();
    expect(lease?.tokenCiphertext).not.toContain(tokens[0] ?? "");
    expect(lease?.installationId).toBe(42);
    expect(lease?.revoking).toBe(false);

    const logs = JSON.stringify(ctx.fakes.logs);
    expect(logs).not.toContain(tokens[0] ?? "");
    expect(logs).not.toContain(capability);
    expect(logs).toContain("github_credential.issued");
  });

  it("reuses a fresh lease token (>10 min left) without minting", async () => {
    const ctx = makeTestContext();
    const { executionId } = seedExecution(ctx);
    await createLease(ctx, executionId, 42, "fresh_lease_token", ctx.now() + 11 * 60_000);
    const capability = await executionCapability(ctx, executionId);

    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("username=x-access-token\npassword=fresh_lease_token\n");
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
    expect(revokedTokens(ctx)).toEqual([]);
  });

  it("refreshes a lease near expiry and best-effort revokes the old token", async () => {
    const ctx = makeTestContext();
    const tokens = setMintSequence(ctx);
    const { executionId } = seedExecution(ctx);
    await createLease(ctx, executionId, 42, "old_leaking_token", ctx.now() + 9 * 60_000);
    const capability = await executionCapability(ctx, executionId);

    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`username=x-access-token\npassword=${tokens[0]}\n`);
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toHaveLength(1);
    expect(revokedTokens(ctx)).toEqual(["old_leaking_token"]);
    const lease = getLease(ctx, executionId);
    expect(lease?.tokenCiphertext).not.toContain("old_leaking_token");
  });

  it("succeeds even when revoking the replaced-token fails (failure only logged)", async () => {
    const ctx = makeTestContext();
    const tokens = setMintSequence(ctx);
    const { executionId } = seedExecution(ctx);
    await createLease(ctx, executionId, 42, "old_leaking_token", ctx.now() + 9 * 60_000);
    ctx.github.revokeToken = async () => {
      throw new Error("github unavailable");
    };
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(tokens[0] ?? "");
    expect(
      ctx.fakes.logs.some((entry) => entry.event === "github_credential.old_token_revoke_failed"),
    ).toBe(true);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain("old_leaking_token");
  });

  it("rejects missing, wrong and MCP capabilities, and never accepts the credential capability on MCP", async () => {
    const ctx = makeTestContext();
    const { executionId, sessionId } = seedExecution(ctx, { sessionId: "sess-1" });
    const session = "sess-1";
    const mcpExecutionToken = await deriveCompletionToken(
      ctx.secrets.completionSecret,
      executionId,
    );
    const mcpSessionToken = await deriveCompletionToken(
      ctx.secrets.completionSecret,
      `session:${session}`,
    );
    const execCap = await executionCapability(ctx, executionId);
    void sessionId;

    const missing = await callExecution(ctx, executionId);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    const missingBody = await missing.text();

    const wrong = await callExecution(ctx, executionId, "wrong-capability");
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toBe(missingBody);

    const mcpAsCredential = await callExecution(ctx, executionId, mcpExecutionToken);
    expect(mcpAsCredential.status).toBe(401);
    expect(await mcpAsCredential.text()).toBe(missingBody);

    const sessionMcpExec = await callSession(ctx, session, mcpSessionToken);
    expect(sessionMcpExec.status).toBe(401);
    await sessionMcpExec.text();

    const sessionMissing = await callSession(ctx, session);
    expect(sessionMissing.status).toBe(401);
    const sessionWrong = await callSession(ctx, session, "wrong-capability");
    expect(sessionWrong.status).toBe(401);

    // Credential capability is a foreign bearer token for both MCP endpoints.
    const mcpRes = await handleMcp(
      ctx,
      executionId,
      request(`/agent-executions/${executionId}/mcp`, execCap, {
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      }),
    );
    expect(mcpRes.status).toBe(401);
    await mcpRes.text();
    const sessCap = await sessionCapability(ctx, session);
    const sessionMcpRes = await handleSessionMcp(
      ctx,
      session,
      request(`/agent-sessions/${session}/mcp`, sessCap, {
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      }),
    );
    expect(sessionMcpRes.status).toBe(401);
    await sessionMcpRes.text();
  });

  it("rejects the capability of another session or execution with the same generic 401", async () => {
    const ctx = makeTestContext();
    setMintSequence(ctx);
    seedExecution(ctx, { executionId: "exec-a", sessionId: "sess-a", createdAt: 1 });
    seedExecution(ctx, {
      executionId: "exec-b",
      runId: "run-b",
      sessionId: "sess-b",
      createdAt: 2,
    });
    const capA = await sessionCapability(ctx, "sess-a");
    const res = await callSession(ctx, "sess-b", capA);
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe('{"error":"unauthorized"}');

    const execCapA = await executionCapability(ctx, "exec-a");
    const resExec = await callExecution(ctx, "exec-b", execCapA);
    expect(resExec.status).toBe(401);
    await resExec.text();
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
  });

  it("unknown id gives the same 401 as a wrong capability", async () => {
    const ctx = makeTestContext();
    seedExecution(ctx, { executionId: "exec-known", sessionId: "sess-known" });
    const knownCap = await executionCapability(ctx, "exec-known");
    const wrong = await callExecution(ctx, "exec-known", "wrong");
    const wrongBody = await wrong.text();
    const unknown = await callExecution(ctx, "exec-does-not-exist", knownCap);
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe(wrongBody);

    const unknownCap = await executionCapability(ctx, "exec-does-not-exist");
    const unknownWithOwnCap = await callExecution(ctx, "exec-does-not-exist", unknownCap);
    expect(unknownWithOwnCap.status).toBe(401);
    expect(await unknownWithOwnCap.text()).toBe(wrongBody);

    const sessKnownCap = await sessionCapability(ctx, "sess-known");
    const unknownSession = await callSession(ctx, "sess-missing", sessKnownCap);
    expect(unknownSession.status).toBe(401);
    expect(await unknownSession.text()).toBe(wrongBody);
  });

  it("refuses terminal or non-live executions, terminal runs and revoked daemons", async () => {
    const ctx = makeTestContext();
    seedExecution(ctx, { executionId: "exec-terminal", executionStatus: "succeeded" });
    const terminalCap = await executionCapability(ctx, "exec-terminal");
    const terminal = await callExecution(ctx, "exec-terminal", terminalCap);
    expect(terminal.status).toBe(409);
    expect(terminal.headers.get("cache-control")).toBe("no-store");
    expect(await terminal.json()).toEqual({ error: "conflict" });

    seedExecution(ctx, { executionId: "exec-dead-run", runStatus: "failed" });
    const deadRun = await callExecution(
      ctx,
      "exec-dead-run",
      await executionCapability(ctx, "exec-dead-run"),
    );
    expect(deadRun.status).toBe(409);
    await deadRun.text();

    const ctxRevoked = makeTestContext();
    seedExecution(ctxRevoked, { executionId: "exec-daemon-gone", daemonStatus: "revoked" });
    const daemonGone = await callExecution(
      ctxRevoked,
      "exec-daemon-gone",
      await executionCapability(ctxRevoked, "exec-daemon-gone"),
    );
    expect(daemonGone.status).toBe(409);
    expect(daemonGone.headers.get("cache-control")).toBe("no-store");
    await daemonGone.text();
    expect(ctxRevoked.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);

    // Session endpoint refuses when every execution is terminal.
    const s = seedExecution(ctx, {
      executionId: "exec-session-done",
      runId: "run-session-done",
      sessionId: "sess-done",
      executionStatus: "succeeded",
    });
    const sessionRes = await callSession(
      ctx,
      s.sessionId as string,
      await sessionCapability(ctx, s.sessionId as string),
    );
    expect(sessionRes.status).toBe(409);
    await sessionRes.text();
  });

  it("finish during mint: revokes the new token and never returns or leases it", async () => {
    const ctx = makeTestContext();
    const { executionId } = seedExecution(ctx);
    const secretToken = "ghs_finish_during_mint";
    const originalMint = ctx.github.mintScopedToken;
    ctx.github.mintScopedToken = async (installationId, repos, permissions) => {
      await originalMint(installationId, repos, permissions);
      await finishExecution(ctx, executionId, "succeeded", "finished while minting");
      return { token: secretToken, expiresAt: ctx.now() + 3_600_000 };
    };
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(409);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toContain(secretToken);
    expect(revokedTokens(ctx)).toEqual([secretToken]);
    expect(getLease(ctx, executionId)).toBeUndefined();
    const logs = JSON.stringify(ctx.fakes.logs);
    expect(logs).not.toContain(secretToken);
    expect(logs).not.toContain(capability);
  });

  it("returns 403 when the execution has no github block", async () => {
    const ctx = makeTestContext();
    const { executionId } = seedExecution(ctx, { intent: { prompt: "no github" } });
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
  });

  it("returns 403 when the frozen github block has empty permissions", async () => {
    const ctx = makeTestContext();
    const { executionId } = seedExecution(ctx, { intent: { github: { permissions: {} } } });
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
    expect(getLease(ctx, executionId)).toBeUndefined();
  });

  it("uses only server state for repo, installation and permissions (hostile body/query ignored)", async () => {
    const ctx = makeTestContext();
    setMintSequence(ctx);
    const { executionId } = seedExecution(ctx, {
      repo: "owner/repo",
      installId: 42,
      intent: { github: { permissions: { contents: "read", pull_requests: "write" } } },
    });
    const capability = await executionCapability(ctx, executionId);
    const hostileBody = {
      repo: "evil/other",
      repository: "evil/other",
      installationId: 999,
      installation_id: 999,
      permissions: { administration: "write", contents: "write" },
      permissionsOverride: { contents: "write" },
    };
    const res = await handleExecutionGitHubCredential(
      ctx,
      executionId,
      new Request(
        `https://hub.test/agent-executions/${executionId}/github-credential?repo=evil/other&installationId=999&permissions=write`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${capability}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(hostileBody),
        },
      ),
    );
    expect(res.status).toBe(200);
    await res.text();
    const mint = ctx.fakes.github.calls.find((c) => c.method === "mintScopedToken");
    expect(mint?.args).toEqual([42, ["owner/repo"], { contents: "read", pull_requests: "write" }]);
  });

  it("maps permission levels like the dispatcher (admin/write -> write, read -> read) at mint", async () => {
    expect(
      toInstallationPermissions({ contents: "admin", issues: "read", pull_requests: "write" }),
    ).toEqual({ contents: "write", issues: "read", pull_requests: "write" });
    const ctx = makeTestContext();
    setMintSequence(ctx);
    const { executionId } = seedExecution(ctx, {
      intent: {
        github: { permissions: { contents: "admin", issues: "read", pull_requests: "write" } },
      },
    });
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(200);
    await res.text();
    const mint = ctx.fakes.github.calls.find((c) => c.method === "mintScopedToken");
    expect(mint?.args).toEqual([
      42,
      ["owner/repo"],
      { contents: "write", issues: "read", pull_requests: "write" },
    ]);
  });

  it("concurrent requests for one execution share a single mint", async () => {
    const ctx = makeTestContext();
    const { executionId } = seedExecution(ctx);
    let mintCount = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.github.mintScopedToken = async () => {
      mintCount += 1;
      await gate;
      return { token: "ghs_single_flight", expiresAt: ctx.now() + 3_600_000 };
    };
    const capability = await executionCapability(ctx, executionId);
    const first = callExecution(ctx, executionId, capability);
    const second = callExecution(ctx, executionId, capability);
    // Let both reach the single-flight map before releasing the mint.
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.text()).toBe("username=x-access-token\npassword=ghs_single_flight\n");
    expect(await b.text()).toBe("username=x-access-token\npassword=ghs_single_flight\n");
    expect(mintCount).toBe(1);
    expect(ctx.sql.all("SELECT execution_id FROM token_leases")).toHaveLength(1);
  });

  it("rate limits per session/execution at 30/min with 429, no-store and Retry-After", async () => {
    const ctx = makeTestContext();
    const { executionId, sessionId } = seedExecution(ctx, { sessionId: "sess-rate" });
    await createLease(ctx, executionId, 42, "rate_token", ctx.now() + 3_600_000);
    const cap = await executionCapability(ctx, executionId);
    for (let i = 0; i < GITHUB_CREDENTIAL_RATE_LIMIT_PER_MIN; i += 1) {
      const res = await callExecution(ctx, executionId, cap);
      expect(res.status).toBe(200);
      await res.text();
    }
    const limited = await callExecution(ctx, executionId, cap);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    // The session endpoint has its own bucket.
    const sessCap = await sessionCapability(ctx, sessionId as string);
    const sessionRes = await callSession(ctx, sessionId as string, sessCap);
    expect(sessionRes.status).toBe(200);
    await sessionRes.text();
  });

  it("storage failure revokes the freshly minted token and fails generically", async () => {
    const ctx = makeTestContext();
    const tokens = setMintSequence(ctx);
    const { executionId } = seedExecution(ctx);
    ctx.secrets = { ...ctx.secrets, pepper: "" };
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(tokens).toHaveLength(1);
    expect(revokedTokens(ctx)).toEqual([tokens[0]]);
    expect(getLease(ctx, executionId)).toBeUndefined();
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(tokens[0] ?? "");
  });

  it("rejects other methods with 405 and no-store", async () => {
    const ctx = makeTestContext();
    const { executionId, sessionId } = seedExecution(ctx, { sessionId: "sess-method" });
    const capability = await executionCapability(ctx, executionId);
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await callExecution(ctx, executionId, capability, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("cache-control")).toBe("no-store");
      await res.text();
      const sessRes = await callSession(ctx, sessionId as string, undefined, { method });
      expect(sessRes.status).toBe(405);
      expect(sessRes.headers.get("cache-control")).toBe("no-store");
      await sessRes.text();
    }
  });

  it("session endpoint picks the newest live execution and stores the lease under it", async () => {
    const ctx = makeTestContext();
    const tokens = setMintSequence(ctx);
    seedExecution(ctx, {
      executionId: "exec-old",
      runId: "run-old",
      sessionId: "sess-1",
      intent: { github: { permissions: { contents: "write", issues: "write" } } },
      executionStatus: "succeeded",
      createdAt: 1,
    });
    seedExecution(ctx, {
      executionId: "exec-live",
      runId: "run-live",
      sessionId: "sess-1",
      intent: { github: { permissions: { contents: "read" } } },
      createdAt: 2,
    });
    const capability = await sessionCapability(ctx, "sess-1");
    const res = await callSession(ctx, "sess-1", capability);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`username=x-access-token\npassword=${tokens[0]}\n`);
    const mint = ctx.fakes.github.calls.find((c) => c.method === "mintScopedToken");
    expect(mint?.args).toEqual([42, ["owner/repo"], { contents: "read" }]);
    expect(getLease(ctx, "exec-live")).toBeDefined();
    expect(getLease(ctx, "exec-old")).toBeUndefined();
  });

  it("session endpoint reuses a fresh sibling lease for a continued execution without minting", async () => {
    const ctx = makeTestContext();
    const { executionId } = seedExecution(ctx, {
      executionId: "exec-continued",
      sessionId: "sess-cont",
      createdAt: 5,
    });
    seedExecution(ctx, {
      executionId: "exec-origin",
      runId: "run-origin",
      sessionId: "sess-cont",
      executionStatus: "succeeded",
      createdAt: 1,
    });
    await createLease(ctx, "exec-origin", 42, "shared_session_token", ctx.now() + 30 * 60_000);
    const capability = await sessionCapability(ctx, "sess-cont");
    const res = await callSession(ctx, "sess-cont", capability);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("username=x-access-token\npassword=shared_session_token\n");
    expect(ctx.fakes.github.calls.filter((c) => c.method === "mintScopedToken")).toEqual([]);
    void executionId;
  });

  it("session endpoint replaces a near-expiry sibling lease, revoking the old token after storing the new one", async () => {
    const ctx = makeTestContext();
    const tokens = setMintSequence(ctx);
    seedExecution(ctx, {
      executionId: "exec-origin",
      runId: "run-origin",
      sessionId: "sess-replace",
      executionStatus: "succeeded",
      createdAt: 1,
    });
    seedExecution(ctx, {
      executionId: "exec-live",
      runId: "run-live",
      sessionId: "sess-replace",
      createdAt: 2,
    });
    await createLease(ctx, "exec-origin", 42, "old_sibling_token", ctx.now() + 5 * 60_000);
    const capability = await sessionCapability(ctx, "sess-replace");
    const res = await callSession(ctx, "sess-replace", capability);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`username=x-access-token\npassword=${tokens[0]}\n`);
    expect(revokedTokens(ctx)).toEqual(["old_sibling_token"]);
    expect(getLease(ctx, "exec-live")).toBeDefined();
    expect(getLease(ctx, "exec-origin")).toBeUndefined();
  });

  it("releasing a terminal session also revokes leases of superseded executions and retries failures", async () => {
    const ctx = makeTestContext();
    seedExecution(ctx, {
      executionId: "exec-superseded",
      runId: "run-superseded",
      sessionId: "sess-lease",
      executionStatus: "cancelled",
      createdAt: 1,
    });
    seedExecution(ctx, {
      executionId: "exec-current",
      runId: "run-current",
      sessionId: "sess-lease",
      createdAt: 2,
    });
    await createLease(ctx, "exec-superseded", 42, "superseded_token", ctx.now() + 3_600_000);
    await createLease(ctx, "exec-current", 42, "current_token", ctx.now() + 3_600_000);

    await finishExecution(ctx, "exec-current", "succeeded", "done");
    await runLeaseRevocations(ctx);
    expect(revokedTokens(ctx).sort()).toEqual(["current_token", "superseded_token"]);
    expect(getLease(ctx, "exec-current")).toBeUndefined();
    expect(getLease(ctx, "exec-superseded")).toBeUndefined();
  });

  it("builds credential URLs for both scopes", () => {
    expect(githubCredentialUrl("https://hub.test/", { kind: "session", id: "sess 1" })).toBe(
      "https://hub.test/agent-sessions/sess%201/github-credential",
    );
    expect(githubCredentialUrl("https://hub.test", { kind: "execution", id: "exec-1" })).toBe(
      "https://hub.test/agent-executions/exec-1/github-credential",
    );
  });

  it("capability canary never appears in responses or logs", async () => {
    const ctx = makeTestContext();
    setMintSequence(ctx);
    const { executionId } = seedExecution(ctx);
    const capability = await executionCapability(ctx, executionId);
    const res = await callExecution(ctx, executionId, capability);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(capability);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(capability);
    expect(JSON.stringify(ctx.fakes.logs)).not.toContain(CAPABILITY);
  });
});
