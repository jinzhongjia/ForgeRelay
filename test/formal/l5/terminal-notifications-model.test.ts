import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { makeTestContext, type TestContext } from "../../helpers";
import { GitHubApiError } from "../../../src/github/app-auth";
import type { ReactionTarget } from "../../../src/github/types";
import { HUB_REPLY_MARKER, hubNotificationMarker } from "../../../src/hub/comment-format";
import {
  NOTIFICATION_MAX_ATTEMPTS,
  nextNotificationAlarmAt,
} from "../../../src/hub/notifications";
import { runDue } from "../../../src/hub/scheduler";
import { failExecution, succeedExecution } from "../../../src/executions/lifecycle";

// L5 — Terminal-notification model-based test (issue #21). Random command
// sequences drive the REAL lifecycle/notification/scheduler implementation
// against a stateful GitHub fake. The fake is a remote-system model, not a
// stub of the hub logic: comments and reactions are mutated independently of
// whether the response is later lost, reaction creation is idempotent for
// the same app/user/target/content (as GitHub documents), and copied markers
// can be authored by an attacker but never by the app bot.
//
// Checked after every command:
//   - exactly one durable row per (run, terminal-notification type);
//   - attempts are in 0..8, terminal notification states are absorbing, and
//     abandonment always records a reason;
//   - a terminal run never exists without its durable notification rows;
//   - at most one app-bot comment carries the per-notification marker, and a
//     delivered final_comment implies exactly one such visible comment;
//   - marker comments authored by a non-bot user never satisfy delivery;
//   - local terminal reaction state implies the remote terminal reaction is
//     present AND the remote 👀 is gone (the old claim-first bug shape);
//   - no GitHub call gated by Retry-After is reissued before that time;
//   - no stored error or log contains test credentials.
// After the random prefix, time is driven through nextNotificationAlarmAt:
// every row must settle, and a row with no permanent failure and fewer than
// eight retryable failures must be delivered. Deterministic: seed below,
// 1000 runs.

const NOTIFICATION_SEED = 202_612_21;
const NOTIFICATION_NUM_RUNS = 1000;
const MAX_COMMANDS = 24;
const FUTURE = 4_102_444_800_000;

type FaultOp =
  | "createComment"
  | "listIssueComments"
  | "getAppBotLogin"
  | "addReaction"
  | "deleteReaction";
type FaultMode = "network" | "server" | "rateLimit" | "permanent" | "lost";
type Scope = "comment" | "reaction";

interface Fault {
  op: FaultOp;
  mode: FaultMode;
  retryAfterMs: number;
}

type Cmd =
  | { kind: "fault"; fault: Fault }
  | { kind: "process" }
  | { kind: "advance"; ms: number }
  | { kind: "evict" }
  | { kind: "copyForeignMarker" };

interface RemoteReaction {
  id: number;
  key: string;
  content: string;
}

interface NotificationRow {
  id: string;
  run_id: string;
  type: "final_comment" | "terminal_reaction";
  payload: string;
  attempts: number;
  next_attempt_at: number;
  lease_expires_at: number | null;
  status: "pending" | "delivered" | "abandoned";
  last_error: string | null;
  abandon_reason: string | null;
}

function seedRunAndExecution(ctx: TestContext): { runId: string; executionId: string } {
  const now = ctx.now();
  ctx.sql.run(
    "INSERT INTO trigger_runs (id, receipt_id, project_id, config_version, trigger_name, status, " +
      "repo_full_name, installation_id, item_number, comment_id, comment_kind, inputs, prompt, context, " +
      "reaction_id, reaction_content, deadline_at, created_at, updated_at) " +
      "VALUES ('run-model', 'receipt-model', 'project-1', 1, 'fix', 'running', 'owner/repo', 42, 7, 99, 'comment', " +
      "'{}', 'do it', '{}', 900, 'eyes', ?, ?, ?)",
    FUTURE,
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO step_runs (id, run_id, ordinal, step_id, execution_id, status, created_at, updated_at) " +
      "VALUES ('step-model', 'run-model', 0, 'fix', 'exec-model', 'running', ?, ?)",
    now,
    now,
  );
  ctx.sql.run(
    "INSERT INTO executions (id, run_id, step_run_id, daemon_id, status, launch_intent, " +
      "completion_token_hash, hard_deadline_at, created_at, updated_at) " +
      "VALUES ('exec-model', 'run-model', 'step-model', 'daemon-1', 'running', '{}', 'hash', ?, ?, ?)",
    FUTURE,
    now,
    now,
  );
  return { runId: "run-model", executionId: "exec-model" };
}

function targetKey(target: ReactionTarget): string {
  if (target.kind === "issue") return `issue:${target.number}`;
  if (target.kind === "comment") return `comment:${target.id}`;
  return `review_comment:${target.id}`;
}

function scopeForOp(op: FaultOp): Scope {
  return op === "addReaction" || op === "deleteReaction" ? "reaction" : "comment";
}

function targetKeyFromArgs(args: unknown[]): string {
  return targetKey(args[2] as ReactionTarget);
}

interface RemoteGitHub {
  violations: string[];
  activeFault: Fault | undefined;
  consumedFaults: Array<Fault & { scope: Scope }>;
  reactions: RemoteReaction[];
  foreignCommentId: number;
  arm(fault: Fault): void;
  copyForeignMarker(runId: string): void;
}

function installRemoteGitHub(ctx: TestContext): RemoteGitHub {
  const base = ctx.fakes.github;
  const violations: string[] = [];
  const consumedFaults: Array<Fault & { scope: Scope }> = [];
  const reactions: RemoteReaction[] = [
    { id: 900, key: "comment:99:eyes", content: "eyes" },
  ];
  let activeFault: Fault | undefined;
  let nextCommentId = 1;
  let nextReactionId = 1000;
  const notBefore: Record<Scope, number> = { comment: 0, reaction: 0 };

  const record = (method: string, args: unknown[]): void => {
    base.calls.push({ method, args });
  };
  const checkGate = (scope: Scope, method: string): void => {
    if (ctx.now() < notBefore[scope]) {
      violations.push(
        `${method} for ${scope} at ${ctx.now()} before Retry-After gate ${notBefore[scope]}`,
      );
    }
  };
  const mutateCreateComment = (body: unknown): { id: number; url: string } => {
    const id = nextCommentId;
    nextCommentId += 1;
    base.results.issueComments.push({
      id,
      body: String(body),
      authorLogin: base.results.appBotLogin,
      authorType: "Bot",
    });
    return { id, url: `https://github.test/comments/${id}` };
  };
  const mutateAddReaction = (target: ReactionTarget, content: string): number => {
    const key = `${targetKey(target)}:${content}`;
    const existing = reactions.find((reaction) => reaction.key === key);
    if (existing !== undefined) return existing.id;
    const id = nextReactionId;
    nextReactionId += 1;
    reactions.push({ id, key, content });
    return id;
  };
  const mutateDeleteReaction = (reactionId: number): void => {
    const index = reactions.findIndex((reaction) => reaction.id === reactionId);
    if (index >= 0) reactions.splice(index, 1);
  };
  const faultError = (fault: Fault, scope: Scope): Error => {
    if (fault.mode === "server") return new GitHubApiError(503, "injected upstream 503");
    if (fault.mode === "permanent") return new GitHubApiError(403, "injected ordinary forbidden");
    if (fault.mode === "rateLimit") {
      const retryAfterAt = ctx.now() + fault.retryAfterMs;
      notBefore[scope] = Math.max(notBefore[scope], retryAfterAt);
      return new GitHubApiError(429, "injected rate limit", {
        retryAfterMs: fault.retryAfterMs,
        retryAfterAt,
        rateLimited: true,
      });
    }
    return new TypeError("injected network/response failure");
  };
  const matchingFault = (op: FaultOp): Fault | undefined => {
    if (activeFault?.op !== op) return undefined;
    const fault = activeFault;
    activeFault = undefined;
    consumedFaults.push({ ...fault, scope: scopeForOp(op) });
    return fault;
  };

  ctx.github.createComment = async (installationId, repo, issueNumber, body) => {
    record("createComment", [installationId, repo, issueNumber, body]);
    checkGate("comment", "createComment");
    const fault = matchingFault("createComment");
    if (fault !== undefined) {
      if (fault.mode === "lost") mutateCreateComment(body);
      throw faultError(fault, "comment");
    }
    return mutateCreateComment(body);
  };
  ctx.github.listIssueComments = async (installationId, repo, issueNumber, max) => {
    record("listIssueComments", [installationId, repo, issueNumber, max]);
    checkGate("comment", "listIssueComments");
    const fault = matchingFault("listIssueComments");
    if (fault !== undefined) throw faultError(fault, "comment");
    return base.results.issueComments.slice(0, max ?? Number.POSITIVE_INFINITY);
  };
  ctx.github.getAppBotLogin = async () => {
    record("getAppBotLogin", []);
    checkGate("comment", "getAppBotLogin");
    const fault = matchingFault("getAppBotLogin");
    if (fault !== undefined) throw faultError(fault, "comment");
    return base.results.appBotLogin;
  };
  ctx.github.addReaction = async (installationId, repo, target, content) => {
    record("addReaction", [installationId, repo, target, content]);
    checkGate("reaction", "addReaction");
    const fault = matchingFault("addReaction");
    if (fault !== undefined) {
      if (fault.mode === "lost") mutateAddReaction(target, content);
      throw faultError(fault, "reaction");
    }
    return mutateAddReaction(target, content);
  };
  ctx.github.deleteReaction = async (installationId, repo, target, reactionId) => {
    record("deleteReaction", [installationId, repo, target, reactionId]);
    checkGate("reaction", "deleteReaction");
    const fault = matchingFault("deleteReaction");
    if (fault !== undefined) {
      if (fault.mode === "lost") mutateDeleteReaction(reactionId);
      throw faultError(fault, "reaction");
    }
    mutateDeleteReaction(reactionId);
  };

  return {
    violations,
    get activeFault() {
      return activeFault;
    },
    consumedFaults,
    reactions,
    foreignCommentId: 9000,
    arm(fault: Fault): void {
      if (activeFault === undefined) activeFault = fault;
    },
    copyForeignMarker(runId: string): void {
      const row = ctx.sql.one<{ id: string }>(
        "SELECT id FROM pending_notifications WHERE run_id = ? AND type = 'final_comment'",
        runId,
      );
      if (row === undefined) return;
      this.foreignCommentId += 1;
      base.results.issueComments.push({
        id: this.foreignCommentId,
        body: `copied marker\n${hubNotificationMarker(row.id)}`,
        authorLogin: "attacker",
        authorType: "User",
      });
    },
  };
}

function notificationRows(ctx: TestContext, runId: string): NotificationRow[] {
  return ctx.sql.all<NotificationRow>(
    "SELECT id, run_id, type, payload, attempts, next_attempt_at, lease_expires_at, status, " +
      "last_error, abandon_reason FROM pending_notifications WHERE run_id = ? ORDER BY type ASC",
    runId,
  );
}

function assertNotificationInvariants(
  ctx: TestContext,
  runId: string,
  remote: RemoteGitHub,
  settled: Map<string, string>,
  where: string,
): void {
  const fail = (message: string): never => {
    throw new Error(`terminal-notification invariant violated ${where}: ${message}`);
  };
  if (remote.violations.length > 0) fail(remote.violations.join("; "));

  const run = ctx.sql.one<{
    status: string;
    reaction_id: number | null;
    reaction_content: string | null;
  }>("SELECT status, reaction_id, reaction_content FROM trigger_runs WHERE id = ?", runId);
  if (run === undefined) throw new Error(`terminal-notification invariant violated ${where}: run missing`);
  const runRow = run;
  const rows = notificationRows(ctx, runId);
  if (rows.length !== 2) fail(`expected two durable rows, saw ${rows.length}`);
  if (new Set(rows.map((row) => row.type)).size !== rows.length) fail("duplicate type rows");

  let commentRow: NotificationRow | undefined;
  let reactionRow: NotificationRow | undefined;
  for (const row of rows) {
    if (row.attempts < 0 || row.attempts > NOTIFICATION_MAX_ATTEMPTS) {
      fail(`${row.type} attempts=${row.attempts}`);
    }
    if (row.status !== "pending" && row.status !== "delivered" && row.status !== "abandoned") {
      fail(`${row.type} invalid status ${row.status}`);
    }
    if (row.status === "abandoned" && (row.abandon_reason === null || row.abandon_reason === "")) {
      fail(`${row.type} abandoned without a reason`);
    }
    const prior = settled.get(row.type);
    if (prior !== undefined && prior !== row.status) {
      fail(`${row.type} terminal state changed ${prior} -> ${row.status}`);
    }
    if (row.status !== "pending") settled.set(row.type, row.status);
    for (const secret of [
      ctx.secrets.webhookSecret,
      ctx.secrets.pepper,
      ctx.secrets.completionSecret,
      "test-installation-token",
      "test-key",
    ]) {
      if ((row.last_error ?? "").includes(secret)) fail(`${row.type} stored a secret in last_error`);
    }
    if (row.type === "final_comment") commentRow = row;
    if (row.type === "terminal_reaction") reactionRow = row;
  }
  if (commentRow === undefined || reactionRow === undefined) {
    throw new Error(`terminal-notification invariant violated ${where}: missing a terminal notification type`);
  }
  const finalCommentRow = commentRow;
  const terminalReactionRow = reactionRow;

  const payload = JSON.parse(finalCommentRow.payload) as { body?: unknown };
  const payloadBody = payload.body;
  if (typeof payloadBody !== "string") {
    throw new Error(`terminal-notification invariant violated ${where}: final_comment payload has no body string`);
  }
  const finalCommentBody = payloadBody;
  const marker = hubNotificationMarker(finalCommentRow.id);
  if (!finalCommentBody.includes(marker)) fail("stored final comment lacks its per-notification marker");
  if (!finalCommentBody.includes(HUB_REPLY_MARKER)) fail("stored final comment lost the loop-guard marker");
  const botMarked = ctx.fakes.github.results.issueComments.filter(
    (comment) =>
      comment.body.includes(marker) &&
      comment.authorLogin === ctx.fakes.github.results.appBotLogin &&
      comment.authorType === "Bot",
  );
  if (botMarked.length > 1) fail(`${botMarked.length} app-bot copies of the final comment`);
  if (finalCommentRow.status === "delivered" && botMarked.length !== 1) {
    fail(`delivered final_comment but ${botMarked.length} app-bot marked comments exist`);
  }

  const expectedTerminalContent = runRow.status === "succeeded" ? "+1" : "-1";
  const terminalKey = `comment:99:${expectedTerminalContent}`;
  const terminalReactions = remote.reactions.filter((reaction) => reaction.key === terminalKey);
  const eyesPresent = remote.reactions.some(
    (reaction) => reaction.key === "comment:99:eyes" && reaction.id === 900,
  );
  if (terminalReactions.length > 1) fail("duplicate remote terminal reaction");
  if (runRow.reaction_content === expectedTerminalContent) {
    if (terminalReactions.length !== 1 || eyesPresent) {
      fail("local terminal reaction recorded before the remote terminal state was complete");
    }
    if (runRow.reaction_id !== terminalReactions[0]?.id) fail("local terminal reaction id mismatch");
  }
  if (terminalReactionRow.status === "delivered") {
    if (
      runRow.reaction_content !== expectedTerminalContent ||
      terminalReactions.length !== 1 ||
      eyesPresent
    ) {
      fail("delivered terminal_reaction without complete remote/local replacement");
    }
  }

  for (const entry of ctx.fakes.logs) {
    const rendered = JSON.stringify(entry);
    for (const secret of [
      ctx.secrets.webhookSecret,
      ctx.secrets.pepper,
      ctx.secrets.completionSecret,
      "test-installation-token",
      "test-key",
    ]) {
      if (rendered.includes(secret)) fail(`log ${entry.event} contains a secret`);
    }
  }
}

async function drainAlarms(
  ctx: TestContext,
  runId: string,
  remote: RemoteGitHub,
  settled: Map<string, string>,
): Promise<void> {
  for (let step = 0; step < 48; step += 1) {
    const at = nextNotificationAlarmAt(ctx);
    if (at === null) return;
    if (at > ctx.now()) ctx.clock.set(at);
    await runDue(ctx);
    assertNotificationInvariants(ctx, runId, remote, settled, `drain step ${step}`);
  }
  if (nextNotificationAlarmAt(ctx) !== null) {
    throw new Error("terminal-notification invariant violated drain: work still pending after 48 alarm jumps");
  }
}

async function runSequence(
  finalSuccess: boolean,
  initialFault: Fault,
  commands: Cmd[],
): Promise<void> {
  const ctx = makeTestContext();
  const remote = installRemoteGitHub(ctx);
  const { runId, executionId } = seedRunAndExecution(ctx);
  const settled = new Map<string, string>();

  remote.arm(initialFault);
  if (finalSuccess) {
    await succeedExecution(ctx, executionId, "model finish");
  } else {
    await failExecution(ctx, executionId, "model_failure", "model finish failed");
  }
  assertNotificationInvariants(ctx, runId, remote, settled, "after terminal transition");

  for (const [index, cmd] of commands.entries()) {
    const where = `after command ${index}:${cmd.kind}`;
    if (cmd.kind === "fault") {
      remote.arm(cmd.fault);
    } else if (cmd.kind === "process") {
      await runDue(ctx);
    } else if (cmd.kind === "advance") {
      ctx.clock.advance(cmd.ms);
    } else if (cmd.kind === "copyForeignMarker") {
      remote.copyForeignMarker(runId);
    }
    // "evict" has no durable effect by design: pending_notifications, the
    // terminal run state, attempt counts, leases, and remote mutations are
    // exactly the state that must survive. Mutation-then-response-loss above
    // is the same durable shape as eviction inside the GitHub call.
    assertNotificationInvariants(ctx, runId, remote, settled, where);
  }

  await drainAlarms(ctx, runId, remote, settled);
  const rows = notificationRows(ctx, runId);
  for (const row of rows) {
    if (row.status === "pending") {
      throw new Error(`terminal-notification invariant violated final: ${row.type} still pending`);
    }
    const scope: Scope = row.type === "final_comment" ? "comment" : "reaction";
    const consumed = remote.consumedFaults.filter((fault) => fault.scope === scope);
    const permanent = consumed.some((fault) => fault.mode === "permanent");
    const retryable = consumed.filter((fault) => fault.mode !== "permanent").length;
    if (!permanent && retryable < NOTIFICATION_MAX_ATTEMPTS && row.status !== "delivered") {
      throw new Error(
        `terminal-notification invariant violated final: ${row.type} had ${retryable} retryable faults, no permanent fault, yet was ${row.status}`,
      );
    }
  }
}

const faultArb: fc.Arbitrary<Fault> = fc.record({
  op: fc.constantFrom(
    "createComment" as const,
    "createComment" as const,
    "listIssueComments" as const,
    "getAppBotLogin" as const,
    "addReaction" as const,
    "addReaction" as const,
    "deleteReaction" as const,
  ),
  mode: fc.constantFrom(
    "network" as const,
    "server" as const,
    "rateLimit" as const,
    "permanent" as const,
    "lost" as const,
    "lost" as const,
  ),
  retryAfterMs: fc.constantFrom(1_000, 15_000, 60_000),
});

const commandArb: fc.Arbitrary<Cmd> = fc.oneof(
  fc.record({ kind: fc.constant<"fault">("fault"), fault: faultArb }),
  fc.record({ kind: fc.constant<"fault">("fault"), fault: faultArb }),
  fc.constant({ kind: "process" } as Cmd),
  fc.constant({ kind: "process" } as Cmd),
  fc.constant({ kind: "process" } as Cmd),
  fc.record({
    kind: fc.constant<"advance">("advance"),
    ms: fc.constantFrom(0, 1_000, 14_999, 15_000, 30_000, 60_000, 15 * 60_000),
  }),
  fc.record({
    kind: fc.constant<"advance">("advance"),
    ms: fc.constantFrom(0, 1_000, 14_999, 15_000, 30_000, 60_000, 15 * 60_000),
  }),
  fc.constant({ kind: "evict" } as Cmd),
  fc.constant({ kind: "copyForeignMarker" } as Cmd),
);

describe("L5 terminal-notification model", () => {
  it("preserves atomicity, bounded retry, dedupe and replacement invariants across random failures", async () => {
    const started = Date.now();
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        faultArb,
        fc.array(commandArb, { minLength: 4, maxLength: MAX_COMMANDS }),
        runSequence,
      ),
      { seed: NOTIFICATION_SEED, numRuns: NOTIFICATION_NUM_RUNS },
    );
    console.log(
      `[L5 terminal-notifications] seed=${NOTIFICATION_SEED} numRuns=${NOTIFICATION_NUM_RUNS} maxCommandsPerRun=${MAX_COMMANDS} elapsedMs=${Date.now() - started}`,
    );
  }, 120_000);
  it("non-vacuity: the checker rejects the old claim-first reaction shape", async () => {
    const ctx = makeTestContext();
    const remote = installRemoteGitHub(ctx);
    const { runId, executionId } = seedRunAndExecution(ctx);
    await succeedExecution(ctx, executionId, "model finish");
    const settled = new Map<string, string>();
    assertNotificationInvariants(ctx, runId, remote, settled, "non-vacuity baseline");

    // Recreate the pre-issue-#21 shape: the hub recorded +1 even though the
    // remote terminal reaction is absent and 👀 is still present.
    const terminalIndex = remote.reactions.findIndex((reaction) => reaction.key === "comment:99:+1");
    if (terminalIndex >= 0) remote.reactions.splice(terminalIndex, 1);
    remote.reactions.push({ id: 900, key: "comment:99:eyes", content: "eyes" });
    expect(() => assertNotificationInvariants(ctx, runId, remote, settled, "non-vacuity")).toThrow(
      /local terminal reaction recorded before the remote terminal state was complete/u,
    );
  });

  it("non-vacuity: the checker rejects a duplicated app-bot final comment", async () => {
    const ctx = makeTestContext();
    const remote = installRemoteGitHub(ctx);
    const { runId, executionId } = seedRunAndExecution(ctx);
    await succeedExecution(ctx, executionId, "model finish");
    const settled = new Map<string, string>();
    assertNotificationInvariants(ctx, runId, remote, settled, "non-vacuity baseline");

    const original = ctx.fakes.github.results.issueComments[0];
    ctx.fakes.github.results.issueComments.push({ ...original, id: 4242 });
    expect(() => assertNotificationInvariants(ctx, runId, remote, settled, "non-vacuity")).toThrow(
      /app-bot copies of the final comment/u,
    );
  });

});
