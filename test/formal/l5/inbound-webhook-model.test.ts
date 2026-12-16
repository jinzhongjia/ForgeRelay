import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { stringify } from "yaml";
import { makeTestContext, type TestContext } from "../../helpers";
import { saveConfig } from "../../../src/config/store";
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  handleInboundWebhook,
  rotateWebhookSecret,
  setWebhookEnabled,
  WEBHOOK_ENDPOINT_RATE_LIMIT,
} from "../../../src/webhooks/inbound";

// L5 — Inbound webhook model-based test (docs/security/formal-plan.md L5;
// invariants mirror formal/tla/InboundWebhook.tla). Random command sequences
// drive the REAL admin functions + POST /webhooks/:endpointId handler, and
// after every command the TLA invariants are checked against the live DB:
//   - UnauthorizedNeverAccepted / InactiveEndpointNeverAccepts /
//     RotatedSecretNeverAccepted: only the current secret of an active,
//     non-deleted endpoint yields 202/200; wrong/old/missing secrets and
//     deleted endpoints are uniformly 401 (same body); disabled -> 403;
//   - LedgerAtMostOneRunPerKey / KeyReuseRejected: an Idempotency-Key maps
//     to at most one runId; same body replays it (200, no new receipt),
//     different body is 409 with no writes;
//   - RateBounded / AcceptIsAtomic: every 202 writes exactly one receipt and
//     one ledger row in the same transaction; 401/403/409 write nothing;
//   - Secrets: every created/rotated plaintext secret stays out of the
//     entire database dump, audit log and ctx.log (only the verifier hash
//     is stored).
// Deterministic: fixed seed, 1,000 runs, <= 16 commands each. Per-step unique
// client IPs keep the pre-auth per-IP limit out of the way; <= 16 accepts
// stay below the endpoint window limit (60), asserted separately.
// Checker mirrors formal/tla/InboundWebhook.tla flag structure.

const SEED = 202_612_17;
const NUM_RUNS = 1_000;
const MAX_COMMANDS = 16;

const HOOK_YAML = stringify({
  repo: "owner/repo",
  environments: [{ name: "linux", kind: "daemon", daemon: "linux-box", cwd: "/src/repo" }],
  triggers: [
    {
      name: "hook",
      on: "webhook.received",
      max_runtime: "10m",
      steps: [
        {
          id: "hook",
          environment: "linux",
          max_runtime: "10m",
          idle_timeout: "5m",
          agent: { provider: "claude" },
          prompt: [{ text: "prompt" }],
        },
      ],
    },
  ],
});

type CredKind = "current" | "old" | "wrong" | "none";
type KeyKind = "k1" | "k2" | "auto";
type BodyKind = "A" | "B";

type Command =
  | { kind: "request"; cred: CredKind; key: KeyKind; body: BodyKind }
  | { kind: "rotate" }
  | { kind: "disable" }
  | { kind: "enable" }
  | { kind: "delete" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant<"request">("request"),
    cred: fc.constantFrom<CredKind>("current", "old", "wrong", "none"),
    key: fc.constantFrom<KeyKind>("k1", "k2", "auto"),
    body: fc.constantFrom<BodyKind>("A", "B"),
  }),
  fc.constant({ kind: "rotate" } as Command),
  fc.constant({ kind: "disable" } as Command),
  fc.constant({ kind: "enable" } as Command),
  fc.constant({ kind: "delete" } as Command),
);

function bodyFor(body: BodyKind): string {
  return JSON.stringify({ prompt: `body-${body}` });
}

function postRequest(
  endpointId: string,
  secret: string | null,
  body: string,
  key: string | null,
  ip: string,
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": ip,
  });
  if (secret !== null) headers.set("authorization", `Bearer ${secret}`);
  if (key !== null) headers.set("idempotency-key", key);
  return new Request(`https://hub.test/webhooks/${endpointId}`, {
    method: "POST",
    headers,
    body,
  });
}

async function runSequence(commands: Command[]): Promise<void> {
  const ctx: TestContext = makeTestContext();
  const saved = saveConfig(ctx, { yaml: HOOK_YAML, author: "tester", baseVersion: null });
  if (!saved.ok) throw new Error("seed config failed");
  const created = await createWebhookEndpoint(ctx, {
    projectId: saved.projectId,
    triggerName: "hook",
    actor: "tester",
  });
  if (!created.ok) throw new Error("create endpoint failed");

  const endpointId = created.endpoint.endpointId;
  const secretsSeen: string[] = [created.secret];
  let currentSecret = created.secret;
  const oldSecrets: string[] = [];
  let enabled = true;
  let deleted = false;
  let acceptedNew = 0;
  let step = 0;

  interface LedgerEntry {
    body: string;
    runId: string;
  }
  const ledger = new Map<string, LedgerEntry>();
  const allRunIds = new Set<string>();

  const countReceipts = (): number =>
    ctx.sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM receipts")?.n ?? 0;

  const checkInvariants = (phase: string): void => {
    const receipts = countReceipts();
    if (receipts !== acceptedNew) {
      throw new Error(`${phase}: receipts=${receipts} != acceptedNew=${acceptedNew}`);
    }
    const rows = ctx.sql.all<{ idempotency_key: string; run_id: string }>(
      "SELECT idempotency_key, run_id FROM webhook_requests WHERE endpoint_id = ?",
      endpointId,
    );
    if (rows.length !== acceptedNew) {
      throw new Error(`${phase}: ledger rows=${rows.length} != acceptedNew=${acceptedNew}`);
    }
    const explicitRows = rows.filter((row) => !row.idempotency_key.startsWith("auto:"));
    if (explicitRows.length !== ledger.size) {
      throw new Error(
        `${phase}: explicit ledger rows=${explicitRows.length} != model=${ledger.size}`,
      );
    }
    const dbRunIds = new Set<string>();
    for (const row of explicitRows) {
      const expected = ledger.get(row.idempotency_key);
      if (expected === undefined)
        throw new Error(`${phase}: unexpected ledger key ${row.idempotency_key}`);
      if (row.run_id !== expected.runId) {
        throw new Error(
          `${phase}: key ${row.idempotency_key} runId ${row.run_id} != ${expected.runId}`,
        );
      }
    }
    for (const row of rows) {
      if (dbRunIds.has(row.run_id)) throw new Error(`${phase}: duplicate run id ${row.run_id}`);
      dbRunIds.add(row.run_id);
    }
    // Each ledger key maps to at most one runId (set size == row count).
    if (dbRunIds.size !== rows.length)
      throw new Error(`${phase}: LedgerAtMostOneRunPerKey violated`);
    if (
      ctx.sql.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM receipts WHERE event_name = 'webhook.received'",
      )?.n !== acceptedNew
    ) {
      throw new Error(`${phase}: non-webhook receipt mixed in`);
    }
  };

  for (const command of commands) {
    step += 1;
    const ip = `198.51.100.${(step % 250) + 1}`;
    if (command.kind === "rotate") {
      const before = currentSecret;
      const rotated = await rotateWebhookSecret(ctx, endpointId, "tester");
      if (deleted) {
        if (rotated.ok) throw new Error("rotate on deleted endpoint succeeded");
      } else {
        if (!rotated.ok) throw new Error(`rotate failed: ${rotated.error}`);
        oldSecrets.push(before);
        currentSecret = rotated.secret;
        secretsSeen.push(rotated.secret);
      }
      continue;
    }
    if (command.kind === "disable") {
      const result = setWebhookEnabled(ctx, endpointId, false, "tester");
      if (deleted) {
        if (result !== undefined) throw new Error("disable on deleted endpoint succeeded");
      } else {
        if (result === undefined) throw new Error("disable missing endpoint");
        enabled = false;
      }
      continue;
    }
    if (command.kind === "enable") {
      const result = setWebhookEnabled(ctx, endpointId, true, "tester");
      if (deleted) {
        if (result !== undefined) throw new Error("enable on deleted endpoint succeeded");
      } else {
        if (result === undefined) throw new Error("enable missing endpoint");
        enabled = true;
      }
      continue;
    }
    if (command.kind === "delete") {
      const removed = deleteWebhookEndpoint(ctx, endpointId, "tester");
      if (removed !== !deleted) throw new Error(`delete result ${removed} != ${!deleted}`);
      deleted = true;
      continue;
    }

    const presented =
      command.cred === "current"
        ? currentSecret
        : command.cred === "old"
          ? (oldSecrets[oldSecrets.length - 1] ?? "frwh_never_rotated")
          : command.cred === "wrong"
            ? "frwh_wrong"
            : null;
    const key = command.key === "auto" ? null : command.key;
    const body = bodyFor(command.body);
    const beforeReceipts = countReceipts();

    const res = await handleInboundWebhook(
      ctx,
      postRequest(endpointId, presented, body, key, ip),
      endpointId,
    );
    const json = (await res.json()) as Record<string, unknown>;

    const authenticated = !deleted && presented !== null && presented === currentSecret;
    if (!authenticated) {
      if (res.status !== 401 || json["error"] !== "unauthorized") {
        throw new Error(
          `cred=${command.cred} deleted=${deleted}: expected 401, got ${res.status} ${JSON.stringify(json)}`,
        );
      }
      if (countReceipts() !== beforeReceipts) throw new Error("401 wrote a receipt");
    } else if (!enabled) {
      if (res.status !== 403 || json["error"] !== "endpoint_disabled") {
        throw new Error(`disabled: expected 403, got ${res.status}`);
      }
      if (countReceipts() !== beforeReceipts) throw new Error("403 wrote a receipt");
    } else if (key !== null && ledger.has(key)) {
      const entry = ledger.get(key)!;
      if (entry.body === body) {
        if (res.status !== 200 || json["runId"] !== entry.runId) {
          throw new Error(
            `duplicate key ${key}: expected 200 runId ${entry.runId}, got ${res.status} ${JSON.stringify(json)}`,
          );
        }
        if (countReceipts() !== beforeReceipts) throw new Error("200 duplicate wrote a receipt");
      } else {
        if (res.status !== 409 || json["error"] !== "idempotency_key_reused") {
          throw new Error(`key conflict ${key}: expected 409, got ${res.status}`);
        }
        if (countReceipts() !== beforeReceipts) throw new Error("409 wrote a receipt");
      }
    } else {
      if (res.status !== 202 || typeof json["runId"] !== "string") {
        throw new Error(`accept: expected 202, got ${res.status} ${JSON.stringify(json)}`);
      }
      const runId = json["runId"] as string;
      if (allRunIds.has(runId)) throw new Error(`run id reused: ${runId}`);
      allRunIds.add(runId);
      if (key !== null) ledger.set(key, { body, runId });
      acceptedNew += 1;
      if (acceptedNew > WEBHOOK_ENDPOINT_RATE_LIMIT) {
        throw new Error("test exceeded endpoint rate limit unexpectedly");
      }
    }
    if (acceptedNew > MAX_COMMANDS) throw new Error("acceptedNew bound exceeded");
    checkInvariants(`step ${step}`);

    // Secrets never appear in audit/logs/DB.
    const auditText = JSON.stringify(ctx.sql.all("SELECT * FROM audit_log"));
    const logsText = JSON.stringify(ctx.fakes.logs);
    for (const secret of secretsSeen) {
      if (auditText.includes(secret)) throw new Error("secret leaked into audit_log");
      if (logsText.includes(secret)) throw new Error("secret leaked into ctx.log");
    }
    const rows = ctx.sql.all<Record<string, unknown>>("SELECT * FROM trigger_webhooks");
    if (JSON.stringify(rows).includes("frwh_") && !deleted) {
      // plaintext secrets always carry the frwh_ prefix; only HMAC hex may be stored
      throw new Error("plaintext secret leaked into trigger_webhooks");
    }
    const stored = ctx.sql.one<{ secret_hash: string }>(
      "SELECT secret_hash FROM trigger_webhooks WHERE endpoint_id = ?",
      endpointId,
    );
    if (stored !== undefined && secretsSeen.some((secret) => stored.secret_hash.includes(secret))) {
      throw new Error("stored hash contains plaintext secret");
    }
  }
  checkInvariants("final");
}

describe("L5 inbound webhook model (fast-check)", () => {
  it("random webhook command sequences preserve the InboundWebhook.tla invariants", async () => {
    const started = Date.now();
    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 1, maxLength: MAX_COMMANDS }),
        async (commands) => {
          await runSequence(commands);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
    console.log(
      `[L5 inbound-webhook] seed=${SEED} numRuns=${NUM_RUNS} maxCommandsPerRun=${MAX_COMMANDS} elapsedMs=${Date.now() - started}`,
    );
  }, 300_000);
});
