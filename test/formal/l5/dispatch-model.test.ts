import { describe, it } from "vitest";
import fc from "fast-check";
import {
  createHarness,
  issueCommentPayload,
  pullRequestPayload,
  type Harness,
} from "../../acceptance/harness";
import { handleMcp } from "../../../src/executions/mcp";
import { revokeDaemon } from "../../../src/daemons/admin";

// L5 — Dispatch model-based test (docs/security/formal-plan.md L5;
// invariants mirror formal/tla/Dispatch.tla): random command sequences
// drive the REAL ingest/processing/routing/scheduler/dispatcher/session/
// RPC/lease/MCP stack through the acceptance harness (real dispatcher,
// recording sockets, simulated eviction + reconnect). After every
// command the Dispatch.tla invariants are checked:
//   - <=1 receipt per delivery; <=1 run per (receipt, trigger);
//   - <=1 executions row per (run, step); the daemon never sees two
//     different idempotency keys for one execution's create_agent;
//   - routing decisions are immutable once stored;
//   - stale-generation frames never change state (asserted in-command);
//   - a revoked daemon never receives a new create_agent (frames and
//     execution ids are snapshotted at revocation);
//   - bounded liveness: after all deadlines pass, repeated ticks (with
//     an eviction) drive every run to a terminal state exactly once and
//     every token lease is eventually deleted. Issue #29: the liveness
//     loop advances the clock 48h/2h per tick, which ages any activity
//     stamp past the 30 min extension window, so active executions
//     stop being extended and still terminate.
// Deterministic: fixed seed, 1000 runs.

const DISPATCH_SEED = 202_612_16;
const DISPATCH_NUM_RUNS = 1000;
const MAX_COMMANDS = 16;
const TERMINAL_RUN = new Set(["succeeded", "failed", "timed_out", "rejected", "cancelled"]);

type Cmd =
  | { kind: "deliver"; idx: 0 | 1 | 2 }
  | { kind: "tick" }
  | { kind: "advance"; ms: number }
  | { kind: "connect"; daemon: 0 | 1 }
  | { kind: "disconnect"; daemon: 0 | 1 }
  | { kind: "evict" }
  | { kind: "deliverCreate" }
  | { kind: "agentUpdate"; status: "running" | "idle" }
  | { kind: "mcpFinish"; wrongToken: boolean }
  | { kind: "staleFrame" }
  | { kind: "revokeDaemon"; daemon: 0 | 1 };

const commandArb: fc.Arbitrary<Cmd> = fc.oneof(
  fc.record({
    kind: fc.constant<"deliver">("deliver"),
    idx: fc.constantFrom(0 as const, 1 as const, 2 as const),
  }),
  fc.record({
    kind: fc.constant<"deliver">("deliver"),
    idx: fc.constantFrom(0 as const, 1 as const, 2 as const),
  }),
  fc.constant({ kind: "tick" } as Cmd),
  fc.constant({ kind: "tick" } as Cmd),
  fc.record({
    kind: fc.constant<"advance">("advance"),
    ms: fc.constantFrom(60_000, 31 * 60_000, 3_600_000, 24 * 3_600_000),
  }),
  fc.record({
    kind: fc.constant<"connect">("connect"),
    daemon: fc.constantFrom(0 as const, 1 as const),
  }),
  fc.record({
    kind: fc.constant<"disconnect">("disconnect"),
    daemon: fc.constantFrom(0 as const, 1 as const),
  }),
  fc.constant({ kind: "evict" } as Cmd),
  fc.constant({ kind: "deliverCreate" } as Cmd),
  fc.constant({ kind: "deliverCreate" } as Cmd),
  fc.record({
    kind: fc.constant<"agentUpdate">("agentUpdate"),
    status: fc.constantFrom("running" as const, "idle" as const),
  }),
  fc.record({ kind: fc.constant<"mcpFinish">("mcpFinish"), wrongToken: fc.boolean() }),
  fc.constant({ kind: "staleFrame" } as Cmd),
  fc.record({
    kind: fc.constant<"revokeDaemon">("revokeDaemon"),
    daemon: fc.constantFrom(0 as const, 1 as const),
  }),
);

const SLUGS = ["linux-box", "win-box"] as const;

async function deliver(h: Harness, idx: 0 | 1 | 2): Promise<void> {
  if (idx === 2) {
    await h.deliverWebhook({
      deliveryId: "model-delivery-pr",
      eventName: "pull_request",
      payload: pullRequestPayload({ number: 5, headSha: "abc123" }),
    });
  } else {
    await h.deliverWebhook({
      deliveryId: `model-delivery-c${idx}`,
      eventName: "issue_comment",
      payload: issueCommentPayload({
        body: `@forge model task ${idx}`,
        commentId: 101 + idx,
        issueNumber: 7 + idx,
      }),
    });
  }
}

function snapshotState(h: Harness): string {
  const executions = h.ctx.sql.all(
    "SELECT id, run_id, step_run_id, daemon_id, status, agent_id, workspace_id FROM executions ORDER BY id ASC",
  );
  const stepRuns = h.ctx.sql.all(
    "SELECT id, run_id, ordinal, status, execution_id FROM step_runs ORDER BY id ASC",
  );
  const runs = h.ctx.sql.all("SELECT id, status FROM trigger_runs ORDER BY id ASC");
  const decisions = h.ctx.sql.all(
    "SELECT run_id, source, environment, daemon_slug, reason, model, created_at FROM routing_decisions ORDER BY run_id ASC",
  );
  return JSON.stringify({ executions, stepRuns, runs, decisions });
}

async function runSequence(maxConcurrent: number, commands: Cmd[]): Promise<void> {
  const h = await createHarness({ maxConcurrent });
  const decisionsSeen = new Map<string, string>();
  const revokedBaseline = new Map<string, { frames: number; executionIds: Set<string> }>();

  const daemonRow = (
    slug: string,
  ): { id: string; status: string; connected: number; generation: number } | undefined =>
    h.ctx.sql.one("SELECT id, status, connected, generation FROM daemons WHERE slug = ?", slug);

  const checkInvariants = (where: string): void => {
    const fail = (msg: string): never => {
      throw new Error(`invariant violated after ${where}: ${msg}`);
    };
    const dupReceipts = h.ctx.sql.all<{ c: number }>(
      "SELECT COUNT(*) AS c FROM receipts GROUP BY delivery_id HAVING COUNT(*) > 1",
    );
    if (dupReceipts.length > 0) fail("duplicate receipt per delivery_id");
    const dupRuns = h.ctx.sql.all(
      "SELECT receipt_id, project_id, trigger_name, COUNT(*) AS c FROM trigger_runs GROUP BY receipt_id, project_id, trigger_name HAVING c > 1",
    );
    if (dupRuns.length > 0) fail("more than one run per (receipt, project, trigger)");
    const dupExec = h.ctx.sql.all(
      "SELECT run_id, step_run_id, COUNT(*) AS c FROM executions GROUP BY run_id, step_run_id HAVING c > 1",
    );
    if (dupExec.length > 0) fail("more than one execution per (run, step)");
    // Routing decisions immutable.
    for (const row of h.ctx.sql.all<{
      run_id: string;
      source: string;
      environment: string;
      daemon_slug: string;
      reason: string | null;
      model: string | null;
      created_at: number;
    }>(
      "SELECT run_id, source, environment, daemon_slug, reason, model, created_at FROM routing_decisions",
    )) {
      const text = JSON.stringify(row);
      const prev = decisionsSeen.get(row.run_id);
      if (prev !== undefined && prev !== text)
        fail(`routing decision changed for run ${row.run_id}`);
      decisionsSeen.set(row.run_id, text);
    }
    // One idempotency key per execution's create_agent, per daemon.
    for (const slug of SLUGS) {
      const row = daemonRow(slug);
      if (row === undefined) continue;
      const byBase = new Map<string, Set<string>>();
      for (const frame of h.framesOfType(row.id, "create_agent_request")) {
        const key = String(frame["idempotencyKey"] ?? "");
        const base = key.replace(/:without-tool-policy$/u, "");
        const set = byBase.get(base) ?? new Set<string>();
        set.add(key);
        byBase.set(base, set);
      }
      for (const [base, keys] of byBase) {
        if (keys.size > 1)
          fail(`daemon ${slug} saw idempotency keys ${[...keys].join(",")} for execution ${base}`);
      }
      // Revoked daemon: no new create frames or executions after revocation.
      const baseline = revokedBaseline.get(row.id);
      if (baseline !== undefined) {
        const nowFrames = h.framesOfType(row.id, "create_agent_request").length;
        if (nowFrames !== baseline.frames)
          fail(`revoked daemon ${slug} received create_agent after revocation`);
        const execRows = h.ctx.sql.all<{ id: string }>(
          "SELECT id FROM executions WHERE daemon_id = ?",
          row.id,
        );
        for (const e of execRows) {
          if (!baseline.executionIds.has(e.id))
            fail(`revoked daemon ${slug} gained execution ${e.id} after revocation`);
        }
      }
    }
    // Leases only for known executions.
    const orphanLeases = h.ctx.sql.all(
      "SELECT l.execution_id AS execution_id FROM token_leases l LEFT JOIN executions e ON e.id = l.execution_id WHERE e.id IS NULL",
    );
    if (orphanLeases.length > 0) fail("token lease without execution");
  };

  for (const cmd of commands) {
    switch (cmd.kind) {
      case "deliver": {
        await deliver(h, cmd.idx);
        break;
      }
      case "tick": {
        await h.tick();
        break;
      }
      case "advance": {
        h.advance(cmd.ms);
        break;
      }
      case "connect": {
        const slug = SLUGS[cmd.daemon] as string;
        const row = daemonRow(slug);
        if (row !== undefined && row.status === "active") {
          await h.connectDaemon(slug);
        }
        break;
      }
      case "disconnect": {
        const slug = SLUGS[cmd.daemon] as string;
        const row = daemonRow(slug);
        if (row !== undefined && row.connected === 1) {
          await h.disconnectDaemon(slug);
        }
        break;
      }
      case "evict": {
        h.evict();
        break;
      }
      case "deliverCreate": {
        const rpc = h.ctx.sql.one<{ execution_id: string; daemon_id: string }>(
          "SELECT execution_id, daemon_id FROM pending_rpcs pr JOIN daemons d ON d.id = pr.daemon_id " +
            "WHERE pr.kind = 'create_agent' AND pr.status = 'sent' AND d.connected = 1 ORDER BY pr.rowid ASC LIMIT 1",
        );
        if (rpc !== undefined) {
          await h.replyCreateAgent(
            rpc.daemon_id,
            rpc.execution_id,
            `agent-${rpc.execution_id.slice(0, 8)}`,
          );
        }
        break;
      }
      case "agentUpdate": {
        const exec = h.ctx.sql.one<{ id: string; daemon_id: string; agent_id: string }>(
          "SELECT e.id, e.daemon_id, e.agent_id FROM executions e JOIN daemons d ON d.id = e.daemon_id " +
            "WHERE e.agent_id IS NOT NULL AND e.status IN ('spawning', 'running') AND d.connected = 1 ORDER BY e.rowid ASC LIMIT 1",
        );
        if (exec !== undefined) {
          await h.sendAgentUpdate(exec.daemon_id, exec.agent_id, cmd.status);
        }
        break;
      }
      case "mcpFinish": {
        const exec = h.ctx.sql.one<{ id: string; daemon_id: string }>(
          "SELECT e.id, e.daemon_id FROM executions e WHERE e.agent_id IS NOT NULL AND e.status IN ('spawning', 'running') ORDER BY e.rowid ASC LIMIT 1",
        );
        if (exec !== undefined) {
          const frame = h
            .framesOfType(exec.daemon_id, "create_agent_request")
            .find(
              (f) =>
                String(f["idempotencyKey"] ?? "").replace(/:without-tool-policy$/u, "") === exec.id,
            );
          if (frame !== undefined) {
            const config = frame["config"] as Record<string, unknown>;
            const mcpServers = config["mcpServers"] as Record<string, Record<string, unknown>>;
            const headers = mcpServers["hub"]?.["headers"] as Record<string, string>;
            const authorization = headers["Authorization"] ?? "";
            const token = authorization.startsWith("Bearer ")
              ? authorization.slice("Bearer ".length)
              : authorization;
            const response = await handleMcp(
              h.ctx,
              exec.id,
              new Request(`${h.ctx.publicUrl}/agent-executions/${exec.id}/mcp`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${cmd.wrongToken ? `${token}-wrong` : token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "finish_execution",
                    arguments: { status: "succeeded", summary: "model finish" },
                  },
                }),
              }),
            );
            const expected = cmd.wrongToken ? 401 : 200;
            if (response.status !== expected) {
              throw new Error(
                `mcpFinish wrongToken=${cmd.wrongToken}: expected ${expected}, got ${response.status}`,
              );
            }
            await response.text().catch(() => "");
          }
        }
        break;
      }
      case "staleFrame": {
        const exec = h.ctx.sql.one<{ id: string; daemon_id: string; agent_id: string | null }>(
          "SELECT id, daemon_id, agent_id FROM executions WHERE status IN ('spawning', 'running') ORDER BY rowid ASC LIMIT 1",
        );
        if (exec !== undefined) {
          const genRow = h.ctx.sql.one<{ generation: number }>(
            "SELECT generation FROM daemons WHERE id = ?",
            exec.daemon_id,
          );
          const staleGen = (genRow?.generation ?? 1) - 1;
          const before = snapshotState(h);
          const pending = h.ctx.sql.one<{ request_id: string }>(
            "SELECT request_id FROM pending_rpcs WHERE execution_id = ? AND kind = 'create_agent' AND status = 'sent' LIMIT 1",
            exec.id,
          );
          await h.sendFrame(exec.daemon_id, staleGen, {
            type: "status",
            payload: {
              status: "agent_created",
              accepted: true,
              requestId: pending?.request_id ?? "stale-request",
              agent: { id: "stale-agent", workspaceId: "ws-stale", status: "idle" },
            },
          });
          const after = snapshotState(h);
          if (before !== after) {
            throw new Error(`stale-generation frame changed state (execution ${exec.id})`);
          }
        }
        break;
      }
      case "revokeDaemon": {
        const slug = SLUGS[cmd.daemon] as string;
        const row = daemonRow(slug);
        if (row !== undefined && row.status === "active") {
          revokeDaemon(h.ctx, row.id, "model-test");
          const execRows = h.ctx.sql.all<{ id: string }>(
            "SELECT id FROM executions WHERE daemon_id = ?",
            row.id,
          );
          revokedBaseline.set(row.id, {
            frames: h.framesOfType(row.id, "create_agent_request").length,
            executionIds: new Set(execRows.map((e) => e.id)),
          });
        }
        break;
      }
    }
    checkInvariants(JSON.stringify(cmd));
  }

  // Bounded liveness: pass every deadline, tick (with an eviction), and
  // every run must reach a terminal state; leases must be deleted.
  h.advance(48 * 3_600_000);
  for (let i = 0; i < 20; i += 1) {
    // Advance between ticks: runs first processed during this loop get
    // deadlines relative to the (already advanced) clock, so time must
    // keep moving for bounded liveness to be observable.
    h.advance(2 * 3_600_000);
    await h.tick();
    if (i === 5) h.evict();
    const runs = h.runs();
    if (runs.every((r) => TERMINAL_RUN.has(r.status))) break;
  }
  const finalRuns = h.runs();
  for (const run of finalRuns) {
    if (!TERMINAL_RUN.has(run.status)) {
      throw new Error(
        `run ${run.id} (${run.trigger_name}) not terminal after deadlines+ticks: status=${run.status}`,
      );
    }
  }
  for (let i = 0; i < 4; i += 1) {
    await h.tick();
    if (h.count("token_leases") === 0) break;
    h.advance(11 * 60_000);
  }
  const leases = h.count("token_leases");
  if (leases !== 0) {
    const rows = h.ctx.sql.all(
      "SELECT execution_id, revoking, attempts, expires_at FROM token_leases",
    );
    throw new Error(
      `token_leases not eventually deleted: ${leases} remain ${JSON.stringify(rows)}`,
    );
  }
  checkInvariants("liveness");
}

describe("L5 dispatch model (fast-check)", () => {
  it("random dispatch command sequences preserve the Dispatch.tla invariants", async () => {
    const started = Date.now();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(1, 2, 5),
        fc.array(commandArb, { minLength: 4, maxLength: MAX_COMMANDS }),
        async (maxConcurrent, commands) => {
          await runSequence(maxConcurrent, commands);
        },
      ),
      { seed: DISPATCH_SEED, numRuns: DISPATCH_NUM_RUNS },
    );
    console.log(
      `[L5 dispatch] seed=${DISPATCH_SEED} numRuns=${DISPATCH_NUM_RUNS} maxCommandsPerRun=${MAX_COMMANDS} elapsedMs=${Date.now() - started}`,
    );
  }, 900_000);
});
