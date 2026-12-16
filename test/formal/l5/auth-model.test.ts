import { describe, it } from "vitest";
import fc from "fast-check";
import { makeTestContext, type TestContext } from "../../helpers";
import {
  FORMAL_NEW_PASSWORD,
  FORMAL_PASSWORD,
  FORMAL_SETUP_TOKEN,
  FORMAL_USERNAME,
  makeFormalClient,
  mfaCookieFrom,
  sessionCookieFrom,
  totpFor,
  wrongTotpFor,
  type FormalClient,
} from "../helpers";
import { hashSessionToken, SESSION_ABSOLUTE_MS } from "../../../src/auth/sessions";
import { sha256Hex } from "../../../src/security/crypto";
import { counterForTime } from "../../../src/auth/totp";
import { LOCKOUT_MAX_MS, LOCKOUT_THRESHOLD } from "../../../src/auth/setup";

// L5 — Auth model-based test (docs/security/formal-plan.md L5; invariants
// mirror formal/tla/Auth.tla): random command sequences drive the REAL
// panel API (setup/login/MFA/sessions/password/API keys) and after every
// command the Auth.tla invariants are checked against the shadow model
// and the live DB:
//   - no session without password AND (TOTP or recovery) in one challenge
//     (DB session rows correspond 1:1 to both-factor issuances);
//   - setup at most once (no break-glass command: accounts <= 1);
//   - TOTP counters and recovery codes accepted at most once
//     (totp_last_counter equals the model's last accepted counter;
//     used recovery rows == model's used set);
//   - revoked/expired sessions and keys never authorize (command
//     outcomes + a final probe of every issued session cookie);
//   - API-key principals never mutate (pairing-key stub call count is
//     unchanged by API-key commands; non-debug/mutation calls are 401);
//   - lockout duration <= max (locked_until - now <= LOCKOUT_MAX_MS).
// Deterministic: fixed seed, 1000 runs. Per-command IPs are unique so the
// per-IP rate limits never fire spuriously; the login global limit
// (30/min) cannot fire within 28 commands.

const AUTH_SEED = 202_612_15;
const AUTH_NUM_RUNS = 1000;
const MAX_COMMANDS = 28;

type Cmd =
  | { kind: "setupStart"; tokenOk: boolean }
  | { kind: "setupFinish"; codeKind: "right" | "wrong" }
  | { kind: "login"; passwordOk: boolean }
  | { kind: "mfa"; codeKind: "right" | "wrong" | "replay" | "recoveryFresh" | "recoveryUsed" }
  | { kind: "advance"; ms: number }
  | { kind: "logout" }
  | { kind: "revokeSession"; target: "current" | "other" | "stale" }
  | { kind: "changePassword"; variant: "ok" | "wrongCurrent" | "wrongCode" }
  | { kind: "createApiKey"; codeOk: boolean }
  | { kind: "revokeApiKey" }
  | { kind: "useApiKey"; target: "debug" | "nonDebug" | "mutation" }
  | { kind: "useStaleCookie"; staleKind: "session" | "mfa" | "garbage" };

const commandArb: fc.Arbitrary<Cmd> = fc.oneof(
  fc.record({ kind: fc.constant<"setupStart">("setupStart"), tokenOk: fc.boolean() }),
  fc.record({
    kind: fc.constant<"setupFinish">("setupFinish"),
    codeKind: fc.constantFrom("right" as const, "wrong" as const),
  }),
  fc.record({ kind: fc.constant<"login">("login"), passwordOk: fc.boolean() }),
  fc.record({ kind: fc.constant<"login">("login"), passwordOk: fc.boolean() }),
  fc.record({
    kind: fc.constant<"mfa">("mfa"),
    codeKind: fc.constantFrom(
      "right" as const,
      "wrong" as const,
      "replay" as const,
      "recoveryFresh" as const,
      "recoveryUsed" as const,
    ),
  }),
  fc.record({
    kind: fc.constant<"mfa">("mfa"),
    codeKind: fc.constantFrom(
      "right" as const,
      "wrong" as const,
      "replay" as const,
      "recoveryFresh" as const,
      "recoveryUsed" as const,
    ),
  }),
  fc.record({
    kind: fc.constant<"advance">("advance"),
    ms: fc.constantFrom(
      31_000,
      61_000,
      301_000,
      3_600_000,
      13 * 3_600_000,
      2 * 86_400_000,
      8 * 86_400_000,
    ),
  }),
  fc.constant({ kind: "logout" } as Cmd),
  fc.record({
    kind: fc.constant<"revokeSession">("revokeSession"),
    target: fc.constantFrom("current" as const, "other" as const, "stale" as const),
  }),
  fc.record({
    kind: fc.constant<"changePassword">("changePassword"),
    variant: fc.constantFrom("ok" as const, "wrongCurrent" as const, "wrongCode" as const),
  }),
  fc.record({ kind: fc.constant<"createApiKey">("createApiKey"), codeOk: fc.boolean() }),
  fc.constant({ kind: "revokeApiKey" } as Cmd),
  fc.record({
    kind: fc.constant<"useApiKey">("useApiKey"),
    target: fc.constantFrom("debug" as const, "nonDebug" as const, "mutation" as const),
  }),
  fc.record({
    kind: fc.constant<"useStaleCookie">("useStaleCookie"),
    staleKind: fc.constantFrom("session" as const, "mfa" as const, "garbage" as const),
  }),
);

interface SessionModel {
  cookie: string;
  token: string;
  idHash: string;
  via: "setup" | "totp" | "recovery";
  revoked: boolean;
  createdAt: number;
}
interface ChallengeModel {
  cookie: string;
  token: string;
  idHash: string;
  expiresAt: number;
  attempts: number;
  consumed: boolean;
}
interface KeyModel {
  id: string;
  key: string;
  revoked: boolean;
  expiresAt: number;
}
interface Model {
  accountExists: boolean;
  pendingSecret: string | null;
  pendingExpiresAt: number;
  totpSecret: string | null;
  password: string;
  recoveryCodes: string[];
  usedRecovery: Set<string>;
  sessions: SessionModel[];
  currentSession: number;
  challenges: ChallengeModel[];
  keys: KeyModel[];
  lastCounter: number | null;
  lastCode: string | null;
  setupsCompleted: number;
  ipSeq: number;
}

interface SessionRow {
  id_hash: string;
  account_id: string;
  created_at: number;
  last_seen_at: number;
  idle_expires_at: number;
  expires_at: number;
  revoked_at: number | null;
}
interface AccountRow {
  id: string;
  username: string;
  totp_last_counter: number | null;
  failed_logins: number;
  locked_until: number | null;
}

async function runSequence(commands: Cmd[]): Promise<void> {
  const ctx: TestContext = makeTestContext();
  const client: FormalClient = makeFormalClient(ctx);
  const model: Model = {
    accountExists: false,
    pendingSecret: null,
    pendingExpiresAt: 0,
    totpSecret: null,
    password: FORMAL_PASSWORD,
    recoveryCodes: [],
    usedRecovery: new Set(),
    sessions: [],
    currentSession: -1,
    challenges: [],
    keys: [],
    lastCounter: null,
    lastCode: null,
    setupsCompleted: 0,
    ipSeq: 0,
  };
  const now = (): number => ctx.now();
  const nextIp = (): string => {
    model.ipSeq = (model.ipSeq % 250) + 1;
    return `203.0.113.${model.ipSeq}`;
  };
  const accountRow = (): AccountRow | undefined =>
    ctx.sql.one<AccountRow>(
      "SELECT id, username, totp_last_counter, failed_logins, locked_until FROM accounts LIMIT 1",
    );
  const isLocked = (): boolean => {
    const a = accountRow();
    return a !== undefined && a.locked_until !== null && now() < a.locked_until;
  };
  const sessionRow = (idHash: string): SessionRow | undefined =>
    ctx.sql.one<SessionRow>("SELECT * FROM sessions WHERE id_hash = ?", idHash);
  const sessionValidNow = (s: SessionModel): boolean => {
    const row = sessionRow(s.idHash);
    return (
      row !== undefined &&
      row.revoked_at === null &&
      now() < row.expires_at &&
      now() < row.idle_expires_at
    );
  };
  const currentSession = (): SessionModel | undefined =>
    model.currentSession >= 0 ? model.sessions[model.currentSession] : undefined;
  const actorCookie = (): string | undefined => {
    const s = currentSession();
    return s !== undefined && sessionValidNow(s) ? s.cookie : undefined;
  };
  const request = async (
    method: string,
    path: string,
    body: unknown,
    opts: { cookie?: string; authorization?: string } = {},
  ): Promise<Response> =>
    client.request(method, path, body, {
      ip: nextIp(),
      cookie: opts.cookie ?? null,
      authorization: opts.authorization ?? null,
    });

  const expectStatus = (cmd: Cmd, res: Response, expected: number): void => {
    if (res.status !== expected) {
      throw new Error(
        `cmd ${JSON.stringify(cmd)} at t=${now()}: expected HTTP ${expected}, got ${res.status}`,
      );
    }
  };
  const pushSession = async (res: Response, via: SessionModel["via"]): Promise<void> => {
    const cookie = sessionCookieFrom(res, ctx.publicUrl);
    if (cookie === null) throw new Error("expected a session cookie");
    const token = cookie.split("=")[1] ?? "";
    model.sessions.push({
      cookie,
      token,
      idHash: await hashSessionToken(token),
      via,
      revoked: false,
      createdAt: now(),
    });
    model.currentSession = model.sessions.length - 1;
  };
  const latestChallenge = (): ChallengeModel | undefined =>
    model.challenges[model.challenges.length - 1];
  const challengePending = (c: ChallengeModel): boolean =>
    !c.consumed && now() < c.expiresAt && c.attempts < 5;
  const failMfaAttempt = (c: ChallengeModel): void => {
    c.attempts += 1;
    if (c.attempts >= 5) c.consumed = true; // recordMfaFailure deletes the row
  };

  const checkInvariants = (where: string): void => {
    const fail = (msg: string): never => {
      throw new Error(`invariant violated after ${where} at t=${now()}: ${msg}`);
    };
    // Setup at most once; account count agrees with the model.
    const accounts = ctx.sql.all("SELECT id FROM accounts");
    if (accounts.length !== (model.accountExists ? 1 : 0))
      fail(`accounts=${accounts.length} model=${model.accountExists}`);
    if (model.setupsCompleted > 1) fail(`setupsCompleted=${model.setupsCompleted}`);
    const acct = accountRow();
    if (acct !== undefined) {
      if (acct.username !== FORMAL_USERNAME) fail("username mismatch");
      if (acct.totp_last_counter !== model.lastCounter) {
        fail(
          `totp_last_counter=${acct.totp_last_counter} model=${model.lastCounter} (counter accepted twice or lost)`,
        );
      }
      if (acct.locked_until !== null && acct.locked_until > now() + LOCKOUT_MAX_MS) {
        fail(`locked_until=${acct.locked_until} exceeds now+MAX (lockout bound)`);
      }
      if (
        acct.locked_until !== null &&
        now() < acct.locked_until &&
        acct.failed_logins < LOCKOUT_THRESHOLD
      ) {
        fail(`locked with failed_logins=${acct.failed_logins} < ${LOCKOUT_THRESHOLD}`);
      }
      // Recovery codes: 10 rows, used count agrees, plaintext never stored.
      const recRows = ctx.sql.all<{ code_hash: string; used_at: number | null }>(
        "SELECT code_hash, used_at FROM recovery_codes",
      );
      if (recRows.length !== 10) fail(`recovery_codes=${recRows.length}`);
      const usedCount = recRows.filter((r) => r.used_at !== null).length;
      if (usedCount !== model.usedRecovery.size)
        fail(`recovery used=${usedCount} model=${model.usedRecovery.size}`);
      const recDump = JSON.stringify(recRows);
      for (const code of model.recoveryCodes)
        if (recDump.includes(code)) fail("plaintext recovery code stored");
    }
    // Sessions: DB rows correspond 1:1 to both-factor issuances; flags agree.
    const sessRows = ctx.sql.all<SessionRow>("SELECT * FROM sessions");
    if (sessRows.length !== model.sessions.length) {
      fail(
        `sessions db=${sessRows.length} model=${model.sessions.length} (phantom or lost session)`,
      );
    }
    const byHash = new Map(model.sessions.map((s) => [s.idHash, s]));
    for (const row of sessRows) {
      const m = byHash.get(row.id_hash);
      if (m === undefined) fail(`unknown session row ${row.id_hash.slice(0, 12)}`);
      if ((row.revoked_at !== null) !== (m as SessionModel).revoked)
        fail(`session revoked flag diverged for ${row.id_hash.slice(0, 12)}`);
      if (row.expires_at !== (m as SessionModel).createdAt + SESSION_ABSOLUTE_MS)
        fail("absolute expiry mismatch");
      if (row.idle_expires_at > row.expires_at) fail("idle expiry beyond absolute");
      if ((m as SessionModel).via === undefined) fail("session without factor provenance");
    }
    // MFA challenges: pending model challenges are present in DB with the
    // modelled attempt count; consumed ones are absent.
    const chalRows = ctx.sql.all<{ id_hash: string; attempts: number; expires_at: number }>(
      "SELECT id_hash, attempts, expires_at FROM mfa_challenges",
    );
    const chalByHash = new Map(model.challenges.map((c) => [c.idHash, c]));
    for (const row of chalRows) {
      if (!chalByHash.has(row.id_hash))
        fail(`unknown mfa challenge row ${row.id_hash.slice(0, 12)}`);
    }
    for (const c of model.challenges) {
      const row = chalRows.find((r) => r.id_hash === c.idHash);
      if (challengePending(c)) {
        if (row === undefined) fail("pending challenge missing from DB");
        else if (row.attempts !== c.attempts)
          fail(`challenge attempts db=${row.attempts} model=${c.attempts}`);
      } else if (c.consumed && row !== undefined) {
        fail("consumed challenge still present in DB");
      }
    }
    // API keys: rows, revocation flags, and no plaintext keys stored.
    const keyRows = ctx.sql.all<{ id: string; key_hash: string; revoked_at: number | null }>(
      "SELECT id, key_hash, revoked_at FROM api_keys",
    );
    if (keyRows.length !== model.keys.length)
      fail(`api_keys db=${keyRows.length} model=${model.keys.length}`);
    const keyById = new Map(model.keys.map((k) => [k.id, k]));
    for (const row of keyRows) {
      const m = keyById.get(row.id);
      if (m === undefined) fail("unknown api key row");
      if (((row.revoked_at !== null) as boolean) !== (m as KeyModel).revoked)
        fail("api key revoked flag diverged");
      if (row.key_hash === (m as KeyModel).key) fail("plaintext api key stored");
    }
  };

  for (const cmd of commands) {
    switch (cmd.kind) {
      case "setupStart": {
        const res = await request("POST", "/panel/api/auth/setup/start", {
          setupToken: cmd.tokenOk ? FORMAL_SETUP_TOKEN : "wrong-setup-token-987654321",
          password: FORMAL_PASSWORD,
        });
        if (model.accountExists) {
          expectStatus(cmd, res, 404);
        } else if (!cmd.tokenOk) {
          expectStatus(cmd, res, 401);
        } else {
          expectStatus(cmd, res, 200);
          const body = (await res
            .clone()
            .json()
            .catch(() => ({}))) as { secret?: string };
          // res body was not consumed above (we cloned before reading in expect path) —
          // read the real body now:
          const text = await res.text().catch(() => "");
          const secret = (JSON.parse(text || "{}") as { secret?: string }).secret ?? body.secret;
          if (typeof secret !== "string") throw new Error("setup/start 200 without secret");
          model.pendingSecret = secret;
          model.pendingExpiresAt = now() + 600_000;
        }
        await res.text().catch(() => "");
        break;
      }
      case "setupFinish": {
        const pendingOk =
          model.pendingSecret !== null && now() < model.pendingExpiresAt && !model.accountExists;
        const code =
          model.pendingSecret !== null
            ? cmd.codeKind === "right"
              ? await totpFor(model.pendingSecret, now())
              : await wrongTotpFor(model.pendingSecret, now())
            : "000000";
        const res = await request("POST", "/panel/api/auth/setup/finish", { code });
        if (!pendingOk || model.accountExists) {
          expectStatus(cmd, res, model.accountExists ? 404 : 401);
          await res.text();
        } else if (cmd.codeKind === "wrong") {
          expectStatus(cmd, res, 401);
          await res.text();
        } else {
          expectStatus(cmd, res, 200);
          const body = (await res.json()) as { recoveryCodes: string[] };
          model.accountExists = true;
          model.setupsCompleted += 1;
          model.totpSecret = model.pendingSecret;
          model.pendingSecret = null;
          model.recoveryCodes = body.recoveryCodes;
          model.usedRecovery = new Set();
          model.lastCounter = counterForTime(now());
          model.lastCode = code;
          await pushSession(res, "setup");
        }
        break;
      }
      case "login": {
        const lockedBefore = isLocked();
        const res = await request("POST", "/panel/api/auth/login", {
          username: FORMAL_USERNAME,
          password: cmd.passwordOk ? model.password : "wrong-password-42!x",
        });
        if (!model.accountExists) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else if (lockedBefore) {
          expectStatus(cmd, res, 429);
          await res.text();
        } else if (!cmd.passwordOk) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else {
          expectStatus(cmd, res, 200);
          const mfaCookie = mfaCookieFrom(res, ctx.publicUrl);
          if (mfaCookie === null) throw new Error("login 200 without MFA cookie");
          await res.text();
          // A fresh login supersedes every earlier challenge.
          for (const c of model.challenges) c.consumed = true;
          const token = mfaCookie.split("=")[1] ?? "";
          model.challenges.push({
            cookie: mfaCookie,
            token,
            idHash: await sha256Hex(token),
            expiresAt: now() + 300_000,
            attempts: 0,
            consumed: false,
          });
        }
        break;
      }
      case "mfa": {
        const ch = latestChallenge();
        const bodyFor = async (): Promise<Record<string, string>> => {
          const secret = model.totpSecret ?? "";
          switch (cmd.codeKind) {
            case "right":
              return { code: secret !== "" ? await totpFor(secret, now()) : "000000" };
            case "wrong":
              return { code: secret !== "" ? await wrongTotpFor(secret, now()) : "000000" };
            case "replay":
              return { code: model.lastCode ?? "000000" };
            case "recoveryFresh": {
              const fresh = model.recoveryCodes.find((c) => !model.usedRecovery.has(c));
              return fresh !== undefined
                ? { recoveryCode: fresh }
                : { recoveryCode: "AAAAA-AAAAA" };
            }
            case "recoveryUsed": {
              const used = [...model.usedRecovery][0];
              return { recoveryCode: used ?? "AAAAA-AAAAA" };
            }
          }
        };
        const presented = ch !== undefined && challengePending(ch) ? ch : undefined;
        const lockedBefore = isLocked();
        const res = await request("POST", "/panel/api/auth/mfa", await bodyFor(), {
          cookie: ch?.cookie,
        });
        if (presented === undefined || !model.accountExists) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else if (lockedBefore) {
          expectStatus(cmd, res, 429);
          await res.text();
        } else if (
          cmd.codeKind === "recoveryFresh" &&
          model.recoveryCodes.some((c) => !model.usedRecovery.has(c))
        ) {
          expectStatus(cmd, res, 200);
          const body = await (async (): Promise<Record<string, string>> => {
            const b = await bodyFor();
            return b;
          })();
          void body;
          presented.consumed = true;
          const fresh = model.recoveryCodes.find((c) => !model.usedRecovery.has(c)) as string;
          model.usedRecovery.add(fresh);
          await pushSession(res, "recovery");
        } else if (cmd.codeKind === "recoveryUsed" && model.usedRecovery.size > 0) {
          expectStatus(cmd, res, 401);
          await res.text();
          failMfaAttempt(presented);
        } else if (cmd.codeKind === "right") {
          const counter = counterForTime(now());
          if (
            model.totpSecret !== null &&
            (model.lastCounter === null || counter > model.lastCounter)
          ) {
            expectStatus(cmd, res, 200);
            presented.consumed = true;
            model.lastCounter = counter;
            model.lastCode = await totpFor(model.totpSecret, now());
            await res.text();
            await pushSession(res, "totp");
          } else {
            expectStatus(cmd, res, 401);
            await res.text();
            failMfaAttempt(presented);
          }
        } else {
          // wrong / replay / recoveryFresh-with-none-fresh / recoveryUsed-with-none-used
          expectStatus(cmd, res, 401);
          await res.text();
          failMfaAttempt(presented);
        }
        break;
      }
      case "advance": {
        ctx.clock.advance(cmd.ms);
        break;
      }
      case "logout": {
        const actor = actorCookie();
        const res = await request("POST", "/panel/api/auth/logout", {}, { cookie: actor });
        if (actor === undefined) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else {
          expectStatus(cmd, res, 200);
          await res.text();
          const s = currentSession() as SessionModel;
          s.revoked = true;
          model.currentSession = -1;
        }
        break;
      }
      case "revokeSession": {
        const actor = actorCookie();
        let target: SessionModel | undefined;
        let targetId = "x-no-such-session";
        if (cmd.target === "current") {
          target = currentSession();
        } else if (cmd.target === "other") {
          target = model.sessions.find((s) => s !== currentSession()) ?? currentSession();
        } else {
          target = model.sessions.find((s) => s.revoked || !sessionValidNow(s)) ?? currentSession();
        }
        if (target !== undefined) targetId = target.idHash;
        const targetRowRevokedAt =
          target !== undefined ? sessionRow(target.idHash)?.revoked_at : undefined;
        const res = await request(
          "POST",
          `/panel/api/account/sessions/${encodeURIComponent(targetId)}/revoke`,
          {},
          { cookie: actor },
        );
        if (actor === undefined) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else if (target !== undefined && !target.revoked && targetRowRevokedAt === null) {
          expectStatus(cmd, res, 200);
          await res.text();
          target.revoked = true;
          if (target === currentSession()) model.currentSession = -1;
        } else {
          expectStatus(cmd, res, 404);
          await res.text();
        }
        break;
      }
      case "changePassword": {
        const actor = actorCookie();
        const secret = model.totpSecret ?? "";
        const code =
          secret === ""
            ? "000000"
            : cmd.variant === "wrongCode"
              ? await wrongTotpFor(secret, now())
              : await totpFor(secret, now());
        const currentPassword =
          cmd.variant === "wrongCurrent" ? "wrong-current-pw-42" : model.password;
        const res = await request(
          "POST",
          "/panel/api/account/password",
          { currentPassword, newPassword: FORMAL_NEW_PASSWORD, code },
          { cookie: actor },
        );
        if (actor === undefined) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else if (cmd.variant === "ok") {
          const counter = counterForTime(now());
          if (model.lastCounter === null || counter > model.lastCounter) {
            expectStatus(cmd, res, 200);
            await res.text();
            model.password = FORMAL_NEW_PASSWORD;
            model.lastCounter = counter;
            model.lastCode = code;
            for (const s of model.sessions) {
              if (s !== currentSession()) s.revoked = true;
            }
          } else {
            expectStatus(cmd, res, 401);
            await res.text();
          }
        } else {
          expectStatus(cmd, res, 401);
          await res.text();
        }
        break;
      }
      case "createApiKey": {
        const actor = actorCookie();
        const secret = model.totpSecret ?? "";
        const code =
          secret === ""
            ? "000000"
            : cmd.codeOk
              ? await totpFor(secret, now())
              : await wrongTotpFor(secret, now());
        const res = await request(
          "POST",
          "/panel/api/account/api-keys",
          { name: "model-key", code },
          { cookie: actor },
        );
        if (actor === undefined) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else if (!cmd.codeOk) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else {
          const counter = counterForTime(now());
          if (model.lastCounter === null || counter > model.lastCounter) {
            expectStatus(cmd, res, 200);
            const body = (await res.json()) as { apiKey: string; id: string; expiresAt: number };
            model.lastCounter = counter;
            model.lastCode = code;
            model.keys.push({
              id: body.id,
              key: body.apiKey,
              revoked: false,
              expiresAt: body.expiresAt,
            });
          } else {
            expectStatus(cmd, res, 401);
            await res.text();
          }
        }
        break;
      }
      case "revokeApiKey": {
        const actor = actorCookie();
        const target = model.keys[model.keys.length - 1];
        const res = await request(
          "POST",
          `/panel/api/account/api-keys/${encodeURIComponent(target?.id ?? "x-no-such-key")}/revoke`,
          {},
          { cookie: actor },
        );
        if (actor === undefined) {
          expectStatus(cmd, res, 401);
          await res.text();
        } else if (target !== undefined && !target.revoked) {
          expectStatus(cmd, res, 200);
          await res.text();
          target.revoked = true;
        } else {
          expectStatus(cmd, res, 404);
          await res.text();
        }
        break;
      }
      case "useApiKey": {
        const key = model.keys[model.keys.length - 1];
        const authorization = `Bearer ${key?.key ?? "frk_bogus00000000000000000000000000"}`;
        const valid = key !== undefined && !key.revoked && now() < key.expiresAt;
        const pairingBefore = client.services.calls.createPairingKey;
        let res: Response;
        let expected: number;
        if (cmd.target === "debug") {
          res = await request("GET", "/panel/api/debug/tables", undefined, { authorization });
          expected = valid ? 200 : 401;
        } else if (cmd.target === "nonDebug") {
          res = await request("GET", "/panel/api/overview", undefined, { authorization });
          expected = 401;
        } else {
          res = await request(
            "POST",
            "/panel/api/devices/pairing-keys",
            { execute: true },
            { authorization },
          );
          expected = 401;
        }
        expectStatus(cmd, res, expected);
        await res.text();
        if (client.services.calls.createPairingKey !== pairingBefore) {
          throw new Error(`API-key principal mutated state on ${cmd.target} (pairing-keys called)`);
        }
        break;
      }
      case "useStaleCookie": {
        let cookie: string | undefined;
        if (cmd.staleKind === "session") {
          const stale = model.sessions.find((s) => s.revoked || !sessionValidNow(s));
          cookie = stale?.cookie;
        } else if (cmd.staleKind === "mfa") {
          const ch = [...model.challenges].reverse().find((c) => c.consumed);
          cookie = ch?.cookie;
        }
        const res = await request("GET", "/panel/api/me", undefined, { cookie });
        expectStatus(cmd, res, 401);
        await res.text();
        break;
      }
    }
    checkInvariants(JSON.stringify(cmd));
  }

  // Final probe: every issued session cookie authorizes iff the DB row is
  // currently valid (revoked/expired never authorize).
  for (const s of model.sessions) {
    const res = await request("GET", "/panel/api/auth/me", undefined, { cookie: s.cookie });
    const row = sessionRow(s.idHash);
    const valid =
      row !== undefined &&
      row.revoked_at === null &&
      now() < row.expires_at &&
      now() < row.idle_expires_at;
    expectStatus({ kind: "useStaleCookie", staleKind: "session" }, res, valid ? 200 : 401);
    await res.text();
  }
  checkInvariants("final-probe");
}

describe("L5 auth model (fast-check)", () => {
  it("random auth command sequences preserve the Auth.tla invariants", async () => {
    const started = Date.now();
    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 6, maxLength: MAX_COMMANDS }),
        async (commands) => {
          await runSequence(commands);
        },
      ),
      { seed: AUTH_SEED, numRuns: AUTH_NUM_RUNS },
    );
    console.log(
      `[L5 auth] seed=${AUTH_SEED} numRuns=${AUTH_NUM_RUNS} maxCommandsPerRun=${MAX_COMMANDS} elapsedMs=${Date.now() - started}`,
    );
  }, 900_000);
});
