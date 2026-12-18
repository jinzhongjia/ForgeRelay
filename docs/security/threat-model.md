# ForgeRelay threat model (L1)

Status: L1 of the formal verification plan (`docs/security/formal-plan.md`).
Authoritative designs: `docs/auth-plan.md` (authentication),
`paseo-hub-cloudflare-plan.md` §2–§4, §9 (dispatch, invariants I1–I11),
`docs/implementation-plan.md` §7 (T4/T5 ownership boundary). Where upstream
Paseo Hub behavior and the design disagree, the design wins (AGENTS.md rule 8).

Layers referenced below, per property:

- **L2** — TLA+ state-machine models checked with TLC: `formal/tla/Auth.tla`,
  `formal/tla/Dispatch.tla`, `formal/tla/InboundWebhook.tla`,
  `formal/tla/AlarmDedupe.tla`, run by `scripts/formal/tlc.sh`.
- **L3** — ProVerif protocol models (Dolev–Yao attacker):
  `formal/proverif/` (GitHub webhook HMAC, inbound-webhook Bearer auth,
  daemon enrollment/credential auth, completion-token binding,
  login/MFA/session fixation, API-key auth/scope).
- **L4** — Exhaustive checks on the real code (`test/formal/`): authorization
  table over every registered route × principal × CSRF variant, schema
  data-exposure allowlist, secret-canary sweep over endpoints/logs/audit.
- **L5** — Model-based tests (`test/formal/l5/`, fast-check):
  random operation sequences against the real auth/dispatcher code
  (including simulated eviction/reconnect/crashes) asserting the L2
  invariants after every step.

L2 results in this change are checked by TLC (see `formal/README.md` for
bounds, state counts, and broken-variant evidence). L3–L5 are assigned
owners/artifacts per the formal plan; this document states what each layer
must prove, not that it already has.

## 1. System in one paragraph

A stateless Cloudflare Worker verifies GitHub webhooks (HMAC), inbound
webhook trigger requests (per-endpoint Bearer secret), and panel requests,
then calls the single `HubDO` Durable Object, which owns all
state in SQLite (receipts, runs, routing decisions, executions, persisted
pending RPCs, daemon registry, token leases, config revisions, webhook
endpoint/idempotency tables, audit log)
and all timers via one Alarm (plus a 10-minute Cron reconcile fallback).
Owner devices run an unmodified Paseo daemon that dials out over a
hibernatable WebSocket (Bearer credential, generation-fenced session,
persisted `pending_rpcs`). The single owner (`jinzhongjia`) uses the panel
with password + mandatory TOTP sessions; scripts use scoped, expiring,
revocable API keys for the read-only debug export only. Agents on daemons
finish via an MCP endpoint authenticated by a per-execution completion
token; GitHub-triggered agents may also hold a scoped GitHub App
installation token under a lease, while `webhook.received` runs never mint one.

## 2. Assets

| Asset | Why it matters | Storage rule (design) |
|---|---|---|
| Owner password | Full panel control | PBKDF2-SHA256 (100k, Workers cap) + HMAC(PEPPER); never logged |
| TOTP secret, recovery codes | Second factor / account recovery | TOTP secret AES-GCM(pepper-derived); codes only as HMAC(pepper), shown once |
| Session & MFA-challenge tokens | Authenticated principal | 32 random bytes, only SHA-256 stored; `__Host-` Secure HttpOnly SameSite=Strict cookies |
| API keys (`frk_…`) | Debug-read principal | Only HMAC(pepper) stored; prefix is display-only; shown once |
| Inbound webhook endpoint secrets (`frwh_…`) | Capability to launch one configured trigger | 32 random bytes; only HMAC-SHA256(pepper, domain + secret) stored; plaintext shown exactly once on create/rotate |
| `SETUP_TOKEN`, `PEPPER`, webhook secret, completion secret, GitHub App private key | Root secrets | Cloudflare secrets only, never in DO SQLite, config, logs, or responses |
| Daemon credentials, enrollment tokens | Device identity | Only HMAC-SHA256(pepper, credential) verifiers stored; enrollment tokens 10-min, single-use, verifier-only |
| GitHub installation tokens | Repo write access as the App | App-level permission is the ceiling, each token is scoped: trigger repo × declared permissions, ≤1 h, AES-GCM encrypted in leases, revoked at terminal; the Hub's `rerun_failed_ci` token is minted per call for exactly one repo × `{actions:"write"}`, never cached/stored/logged, revoked in `finally` |
| Hub CI rerun ledger (`ci_reruns`) | At-most-once re-run claim per repo/head/workflow | Ids, lower-case repo/SHA, workflow key, status, timestamps only; no token; 90-day retention; debug-exported |
| Agent GitHub credential capability | Lets an agent fetch a fresh scoped installation token | HMAC-SHA256(completionSecret, `github-credential:<scope>:<id>`) derived, never stored; Bearer only, no-store, live execution/run only, id/outcome-only logs |
| Completion tokens | “This agent finished this execution” | `HMAC(completionSecret, executionId)`, only hash stored |
| Dispatch integrity (receipts, runs, routing decisions, wakeups, pending RPCs, config revisions) | Exactly-once, stable, auditable automation | DO SQLite transactions + unique keys; decisions/config version pinned per run |
| Audit log | Attribution of admin/auth/dispatch actions | Append-only in DO; no secrets ever written |

## 3. Trust boundaries

- **TB1 GitHub → Worker (`POST /webhook`).** Anyone can send arbitrary
  bytes; only HMAC-SHA256 with the configured secret (constant-time,
  bounded 1 MiB body, 503 fail-closed when unconfigured) crosses into the
  DO. GitHub-signed events from *outsiders* are authentic but not
  authorized — the sender allowlist is a second, separate gate (S4).
- **TB2 Worker → HubDO.** Trusted only with already-verified input;
  every DO entry point still treats calls as untrusted-shaped data.
  A single DO instance serializes all state transitions
  (`transactionSync`), which the exactly-once arguments rely on.
- **TB3 Owner browser → panel API.** Session cookie + CSRF gate
  (JSON + `x-forge-csrf: 1` + `Origin = PUBLIC_URL`) on every mutation.
  A cross-site page is inside the browser but outside the trust zone (S22).
- **TB4 Daemon ⇄ HubDO (WebSocket).** Credential-verified, generation-
  fenced. The hub must tolerate stale, duplicated, reordered, or
  permission-mismatched frames from a buggy/compromised daemon (S7, S8).
- **TB5 HubDO → GitHub API.** Outbound only, with short-lived scoped
  App installation tokens (the App-level permission is the ceiling, each
  token is scoped); GitHub responses are untrusted input.
- **TB6 HubDO → Workers AI classifier.** Untrusted output: it may only
  choose among allowlisted candidate environments (S5).
- **TB7 DO SQLite at rest / backups / debug export.** A read-only copy is
  assumed leakable: verifiers/hashes/ciphertext only, export allowlist
  default-deny (S21, S23).
- **TB8 HubDO → agent environment on a daemon.** Prompt text (attacker-
  influenced issue/comment/PR bodies) plus attacker-influenced data the
  agent may read while running (notably PR-controlled CI logs), scoped
  GitHub token/credential capability, git/gh config, completion-token MCP config. The agent is
  prompt-injectable; containment is token scope, mode, and the completion
  binding (S12, S13), not prompt hygiene. The env/git config steers
  well-behaved git/gh away from device-owner personal credentials; it is
  NOT isolation (the agent runs as that OS user and can clear the
  variables or edit the config).
- **TB9 Operator ↔ Cloudflare secrets.** `SETUP_TOKEN`/`PEPPER`/webhook
  and completion secrets, GitHub App key. Compromise here is out of scope
  (§5); presence/absence of `SETUP_TOKEN` is itself security-relevant (S14).
- **TB10 External caller → Worker (`POST /webhooks/:endpointId`).** Anyone
  can send arbitrary bytes; only a request carrying the endpoint's current
  Bearer secret may enter the accept transaction. Even after authentication,
  prompt/title/inputs/context are attacker-controlled input to the configured
  trigger; the secret authorizes launch, it is not evidence that the content
  is benign or GitHub-authored.

## 4. Attacker capabilities

- **C1 Network attacker (full Dolev–Yao on Worker-facing traffic).**
  Controls messages to/from the Worker: can forge, replay, drop, delay,
  and reorder HTTP/WS frames, attempt webhook forgeries, credential
  stuffing, and denial of service. Cannot break WebCrypto, cannot read
  Cloudflare secrets, cannot speak to the DO except through the Worker.
- **C2 Non-allowlisted GitHub user.** Can create real issues/comments/PRs
  (validly GitHub-signed webhooks) with arbitrary bodies — including
  prompt-injection text aimed at routing (TB6) and at agents (TB8).
  Is stopped only by the sender allowlist (S4) and comment parsing.
- **C3 Holder of a read-only DO database copy.** Offline attacks only:
  dictionary/brute-force against stored verifiers, ciphertext theft.
  Defeated by peppered/slow storage (S21) assuming `PEPPER` is not in the
  copy. Also learns non-secret operational data (accepted residual risk).
- **C4 Holder of a leaked API key.** Possesses one valid `debug:read` key
  until expiry/revocation. Must gain nothing else: no panel, no mutation,
  no key creation (S20). Revocation/expiry are the containment.
- **C5 Holder of a stolen session cookie.** Possesses the owner principal
  until idle/absolute expiry or revocation. Containment: HttpOnly/Secure/
  Strict transport, idle+absolute expiry, revoke/list, password-change
  revocation of other sessions (S19). A *fixated* cookie planted before
  login must be worthless (S15).
- **C6 Malicious or compromised daemon.** Holds a valid daemon credential
  (or a revoked one) and can send arbitrary frames: stale generations,
  replayed RPC responses, wrong `server_info` permissions, agent updates
  for other executions, floods. Must never move hub state except through
  the current generation of its own session (S7, S8, S11). It inherently
  runs its own agents locally — hub guarantees are about hub state and
  about what the hub asks it to create (S6).
- **C7 Prompt-injected agent.** Reads attacker text (issue/comment/PR
  bodies via `paseo.context`, or PR-controlled CI logs/output when a
  CI-analysis step reads them) with a scoped GitHub token and a completion
  token. Worst cases bounded by S5 (routing), S12 (cannot finish another
  execution), S13 (token scope/TTL/revocation), S25 (bot-loop guard), and
  the operator's isolation of the daemon environment.
- **C8 Cross-site web page in the owner's browser.** Can cause the browser
  to issue requests (forms, fetches) but cannot read responses or set
  cookies for the hub origin. Must not be able to mutate state without
  the CSRF header/Origin (S22) or fixate a session (S15).
- **C9 Holder of a leaked inbound endpoint secret.** Can invoke only that
  endpoint's currently configured trigger, within its body/rate limits,
  until the endpoint is disabled, deleted, or rotated. The secret is not a
  panel, session, API-key, daemon, or GitHub credential and must never mint
  a GitHub installation token; containment is per-trigger scope, endpoint
  limits, and rotation/deletion.

Out of scope: Cloudflare account compromise, owner GitHub account theft,
a fully compromised owner device *outside* its daemon protocol role
(C6 covers the protocol surface), physical access, and compromise of the
`paseo` daemon binary itself beyond C6's message-level powers.

## 5. Trust assumptions

- **T1 WebCrypto primitives** (PBKDF2, HMAC, SHA-256, AES-GCM, RS256
  signing for the GitHub App JWT) are correct and constant-time compare
  helpers are used for every secret comparison.
- **T2 Cloudflare platform semantics:** single-threaded DO execution,
  input/output-gate semantics, and atomic synchronous SQLite
  transactions/compare-and-swap updates; Alarm durability (a set alarm
  eventually fires — L2's weak-fairness assumption; the 10-min Cron
  reconcile is the backstop, L8); hibernatable WebSocket delivery tagged
  by daemon; `cf-connecting-ip` integrity for rate-limit keys *only*
  because requests arrive through the Cloudflare edge (auth-plan §4).
- **T3 GitHub** correctly HMAC-signs webhooks with the configured secret,
  RS256-verifies App JWTs, honors installation-token scope/revocation,
  and redelivers only via the reconciliation API. For terminal-notification
  recovery it also correctly reports comment author login/type, makes a
  successfully created comment visible to a later list call, and implements
  the documented same-user/target/content reaction idempotency. Secret
  confidentiality is the operator's (TB9).
- **T4 Honest daemon implementation** (unmodified Paseo daemon) dedupes
  `create_agent` by `idempotencyKey` and prompt delivery by `messageId`.
  A *malicious* daemon (C6) voids agent-effect uniqueness on that device;
  hub-side send dedupe still holds (S6/S7).
- **T5 Owner browser + OS keychain** protect cookies at rest and the
  locally pulled debug key (Keychain/env, `.debug-data/` 0700/0600).
- **T6 Workers AI output is untrusted** (TB6); only its *choice among
  candidates* is used, and only when the trigger enables `auto`.
- **T7 Time** from `ctx.now()` is monotonic enough for deadlines/expiry;
  no invariant depends on wall-clock precision beyond tick ordering.

## 6. Security properties (S)

| ID | Property | Layers |
|---|---|---|
| S1 | **Webhook fail-closed authenticity.** Only requests passing bounded read + HMAC-SHA256 verification (secret configured; 503 otherwise, 401 on failure) reach `hub.ingest`; a tampered body/signature creates no receipt, run, or any state. | L3 primary; L4 (tamper tests); L2 assumes verified ingest |
| S2 | **Receipt at most once.** Per `delivery_id` (and `signature_hash`) at most one receipt exists; duplicates, GitHub redeliveries, reconciliation redeliveries, and manual replays never create a second receipt or pending-work row. | L2 `ReceiptAtMostOnce`; L5 |
| S3 | **Run at most once.** Per `(receipt_id, project_id, trigger_name)` at most one run (plus steps/wakeup) is created; concurrent/replayed processing converges. Review triggers additionally dedup on `(repo, PR, head_sha, trigger)`; PR CI failure triggers inherently dedup on `(repo, PR, head SHA, workflow, trigger)`. | L2 `RunAtMostOnce`; L5 |
| S4 | **Sender allowlist default-deny.** A trigger with neither `from_users` nor `author_associations` admits nobody (compile-time rejected; runtime `admitsActor` denies); a non-allowlisted sender, and any event containing the hub reply marker, creates no run. The App bot is admitted only where explicitly listed. For `workflow_run` CI events the allowlisted actor is the resolved PR author, never the possibly unrelated sender/rerun actor. | L2 `AllowlistDefaultDeny`; L4 (compile checks); L5 |
| S5 | **Routing is stable, in-candidates, and non-escalating.** The routing decision is written once per run and never recomputed (retries/replays read it); its environment is always a configured candidate (`device=`/label validated against choices); AI output is revalidated hub-side and cannot change permissions, agent mode, prompt, repo scope, or whether to dispatch. Prompt injection can at worst pick another allowed device. | L2 `RoutingImmutable`, `RoutingDecisionInCandidates`; L5 (injection cases) |
| S6 | **Agent created at most once per execution (honest daemon).** `executionId` is a deterministic function of the persisted intent and is persisted before any `create_agent`; resends (timeout, disconnect, eviction, reconnect) reuse `idempotencyKey = executionId` (tool-policy fallback suffix only after a no-agent failure), and the daemon dedupes; prompt resends reuse `messageId = executionId`. | L2 `AgentAtMostOncePerExecution`, `PromptEffectAtMostOnce`; L5 (simulated daemon) |
| S7 | **Generation fencing.** Messages from a stale socket generation never change hub state: frames are dropped unless generation matches the daemon row, and RPC responses additionally require the persisted row to be `sent` for that generation/daemon. Closing a superseded socket is a no-op. | L2 `StaleGenerationNeverApplies`; L5 |
| S8 | **Revoked / unauthorized daemon gate.** `create_agent` is sent only if, rechecked at dispatch and again after every await before sending, the daemon is `active`, has `hub.execute`, is connected on the current generation, and negotiated agent-RPC features. Revocation closes 4403 and wins over in-flight frames; `server_info` permission mismatch closes 4403; a daemon cannot re-add `hub.execute` to itself (panel-only). | L2 `RevokedDaemonNeverReceivesCreate` (+ Dispatchable gate); L3 (credential auth); L5 |
| S9 | **Persist-before-send RPC reconciliation.** Every daemon RPC row is written to `pending_rpcs` before its frame is sent, with tokens redacted from storage (re-derived on resend); responses are matched from the row after DO eviction, never from in-memory promises. | L2 `RpcPersistedBeforeAgent`; L5 (eviction cases) |
| S10 | **Prompt only after watch.** The agent prompt is sent only after the per-generation watch sequence (fetch_agents → timeline subscription → fetch_agent snapshot) has been answered; a lost prompt RPC is resent only after re-watching on the new generation. | L2 `PromptOnlyAfterWatch`; L5 |
| S11 | **Terminal stability.** Once an execution/run is terminal (`succeeded`/`failed`/`timed_out`/`rejected`/`cancelled`, including a manual panel stop with `stopped_by_user`), no late, stale, or duplicate message (agent update, RPC response, MCP finish, event replay) changes its status; owed `cancel_agent_request` retries never change run/execution state or post comments, and skip permanently when a newer/live execution shares the agent session (bounded 5 attempts / 30 min). | L2 `TerminalExecutionStable`, `TerminalRunStable`; L5; issue #25 unit/acceptance tests; L4 route/column classification |
| S12 | **Completion-token binding.** `finish_execution` succeeds only with the token derived from `completionSecret` for that `executionId` (hash compared); a token for execution A cannot finish B, and a leaked database hash cannot be replayed as a token. The MCP `2026-07-28` era (issue #4) keeps Bearer authentication first before any body parsing or protocol decision, validates Origin against `PUBLIC_URL` and the mirrored `Mcp-Method`/`Mcp-Name`/protocol headers before dispatch, shares the execution/session ownership and live checks with the legacy era, and does not persist protocol-era state; authenticated non-POST (GET/DELETE) returns 405 without recording activity. | L3 primary (binding/secrecy); L2 `CompletionTokenBinding`; L4/L5; issue #4 unit tests |
| S13 | **Least-privilege GitHub tokens under lease (on-demand for agents, issue #26).** The installation token minted per execution is scoped to the trigger repository and the trigger's declared permissions (compile-checked against installation permissions), lives ≤1 h, is lease-persisted (encrypted) before it can enter an agent environment, and is revoked on terminal state — deletion on revoke success or expiry, with capped backoff between. Agents fetch fresh tokens from `POST /agent-{executions,sessions}/{id}/github-credential` with an HMAC capability under its own label (never stored; distinct from MCP completion tokens), no-store, rate-limited, single-flight, only for a live execution/run and revoked if the execution finishes during the mint; responses ignore the request body so repo/installation/permissions come only from server state. `contents: read` steps cannot push via personal credentials, `.github/workflows` changes need `workflows: write`, and fork branches are outside the App installation scope. App-level permission is the ceiling, each token is scoped; requesting `github.permissions.actions: write` compiles with a warning. The git config is not isolation: an agent running as the owner's OS user can clear the env/config. | L2 `LeaseBeforeAgent`, `LeaseBounded`; L4 (scope/compile/authorization/data exposure); L5 |
| S32 | **Structured step output and conditional routing are not a permission boundary (issue #23).** `output` comes from a model that read untrusted text (C7); the hub validates it against the step's frozen `output.schema` subset without code generation, caps it at 16 KB/depth 10, stores it only after validation in the same transaction as the terminal state, and rejects missing/invalid succeeded output as a tool error without changing state. `executions.output` and `step_runs.reason` are classified in the debug allowlist like `executions.summary`; the panel renders output as escaped text only. `if` evaluates only stored scalar/step-output values with own-property lookup (no `__proto__`/`constructor`/`prototype`), and a skipped step creates no execution/RPC/session/token lease. Because model output read untrusted text can be induced, `if` merely chooses a route and saves money; it never grants permissions — invocation authorization still comes only from `from_users`/`author_associations` and each step's own `github` permissions. | Unit/compile/schema/MCP/acceptance tests (issue #23); L4 data-exposure classification |
| S31 | **Hub-owned `rerun_failed_ci` tool (PR CI failure only).** The agent never receives `actions: write`; the step option is valid only on `github.pull_request_ci_failed` triggers and frozen into launch intent/toolPolicy/fingerprint only when true. The tool has no arguments, is listed only when allowed, and every call re-checks the target execution's own frozen intent (without it the call behaves exactly like an unknown tool). All decisions come from server state (execution → trigger_runs row + context) with live checks, positive-safe-integer/hex-SHA validation, fresh PR open/head-SHA check ("the PR has newer commits"), and strict `getWorkflowRun` checks (completed, failure/timed_out, pull_request, same head SHA and same run_attempt). The unique `ci_reruns` claim is taken in a transaction (re-checking liveness) before the API call, so concurrent/repeated calls never send a second POST; the admin credential is never used: a token minted with exactly `{actions:"write"}` for exactly this repo is used for one POST with no automatic retry and revoked in `finally` (best effort, never stored/logged/audited/returned; a revoke failure does not change the result). Definite 4xx releases the claim with fixed copy (403/permission mint → App lacks Actions write permission); network/timeout/5xx keeps the claim `failed` as outcome unknown so it can never run twice; only fixed texts through the failure helpers are returned, never upstream bodies; audit row `ci.rerun` records actor/target/repo/workflowRunId/status without tokens. The agent GitHub credential endpoint still mints only the step's configured permissions (e.g. `actions: read`). | Unit/integration tests (`ci-rerun.test.ts`, MCP both eras/endpoints, client, compile/dispatch); L4 data-exposure classification |
| S33 | **Scheduled triggers are clock-owned and change-check tokens are least-privilege (issue #8).** Only the HubDO clock (`processDueSchedules`) creates `schedule.tick` runs; a forged GitHub delivery with that event name, inbound webhooks, the simulator and receipt replay create no scheduled run, and deterministic receipt ids (`schedule:<projectId>:<hash(triggerName)>:<scheduledAt>`) are a second uniqueness guard. The run's installation comes only from the project repository's enabled `github_repositories` row (with a non-suspended installation), never from payload data; `item_number`/`comment_id` stay NULL so no GitHub comment/reaction path is called. Each occurrence is claimed by transaction 1 (short `checking_token` lease), re-validated in transaction 2 on token/next_at/recurrence_key/check_key plus a second active-run count, and accepted in one transaction with receipt/run/decisions/steps/wakeup/schedule_runs. `only_if_changed` reads GitHub with a temporary token scoped to exactly the project repo with only the read permissions required by the configured checks, parsed strictly with zod and revoked in `finally`, never logged/stored; list reads are capped at 10 pages and ~20 s (AbortSignal, shorter than lease), and hitting a cap or failure starts the run with a warning and never becomes a baseline. Only a successful run promotes its candidate hash, and only while check_key matches and scheduled_at is newer than baseline_scheduled_at; the baseline stores only a SHA-256 hash of versioned canonical JSON. Schedule drift/recovery after downtime yields at most one catch-up occurrence; skipped occurrences never queue or create runs/receipts/comments. Because a change hash compares repository state, the agent's own pushes or issue replies can count as a change and cause one more run; external reasons (dependency updates, advisories) should not use `only_if_changed`. | Unit/acceptance/schema/L4 data-exposure tests (issue #8); A6/A7/A9/S21 |
| S14 | **Setup is single-shot; break-glass is the only reopening.** `setup/start|finish` work only while no account exists (404 forever after, even with the correct token) and only with a configured `SETUP_TOKEN`. Break-glass `POST /auth/reset` requires a freshly configured token, atomically deletes account/sessions/keys/codes/challenges, and is audited; with no token configured it does not exist. | L2 `SetupAtMostOnce`; L4 (endpoint table); L5 |
| S15 | **Password + MFA in the same challenge; no fixation.** No session is created without a correct password *and* a fresh TOTP or unused recovery code within the same live MFA challenge (5-min TTL, ≤5 attempts, superseded by any newer password login, consumed on success). MFA-challenge-only principals authorize nothing else. Every login mints a brand-new session id. | L2 `NoSessionWithoutPasswordAndMfa`, `DistinctChallengePerActiveSession`; L3 (fixation); L4 (principal table) |
| S16 | **TOTP replay protection.** RFC 6238 codes are accepted only in the ±1-step window and only with counter strictly greater than `totp_last_counter`; every counter is accepted at most once across login/step-up operations (MFA, password change, recovery regeneration, TOTP reset, API-key creation). | L2 `TotpCounterAcceptedAtMostOnce`; L5 |
| S17 | **Recovery codes are single-use.** Each HMAC-stored code authenticates at most once (marked used atomically); regeneration (session + fresh TOTP) replaces the whole set; malformed codes never match. | L2 `RecoveryCodeAcceptedAtMostOnce`, `RecoveryUsedConsistent`; L5 |
| S18 | **Brute-force resistance with generic errors.** DO-backed rate limits (login/MFA/setup per IP + global), account lockout after 10 consecutive failures doubling 1 min → 1 h cap and resetting on success, dummy full-cost PBKDF2 for unknown usernames, one generic credential error, 429s that never reveal account existence. | L2 `LockoutBounded`, `MfaAttemptsBounded` (scaled bounds); L4 (timing/error-shape checks where feasible); L5 |
| S19 | **Session validity lifecycle.** A session authorizes only while unrevoked and within idle (12 h, sliding on touch, capped) and absolute (7 d) expiry; logout/revoke and “sign out everywhere else” take effect immediately; password change (current password + TOTP) revokes all other sessions. | L2 `RevokedExpiredSessionNeverAuthorizes`, `SessionExpiryOrdered`; L4 (expired/revoked rows in the authorization table); L5 |
| S20 | **API keys and device tokens have bounded, selected expiry; keys are debug-read-only.** An API key authenticates only `GET /panel/api/debug/*` with scope `debug:read`, while unexpired and unrevoked, presented as `Authorization: Bearer frk_…`. It can never use the panel API, mutate anything, or create/revoke keys. Key creation requires a session + fresh TOTP; expiry is mandatory from the exact server allowlist (1 h / 8 h / 1 d / 7 d / 30 d / 90 d, default 30 d) and keys cease to work exactly at `expires_at`. Device-flow `config:*` tokens are approved by a human with a fresh TOTP; their lifetime is chosen only at approval from 1 h / 8 h / 1 d / 7 d / 30 d (default 7 d; 90 d rejected), the requesting client cannot supply a lifetime (`/api/device/code` strict schema), the token exchange derives it only from the approved row (NULL or tampered values fall back to 7 d, never longer; the issuing transaction re-reads the row and never issues a stale lifetime), and `expires_in`, stored `expires_at` and audit agree. Existing keys/tokens keep their `expires_at`. | L2 `ValidApiKeyOnlyAuthorizesDebug`, `ApiKeyNeverMutates`; L3 primary (auth/scope); L4 (route × principal table, schema/exposure inventories); unit/integration expiry tests |
| S21 | **Database leak resistance.** Stored values are verifiers/ciphertext only: peppered PBKDF2 password hashes, SHA-256 session/MFA token hashes, HMAC(pepper) recovery/API-key/daemon-credential verifiers, enrollment verifiers, completion-token hashes, AES-GCM-encrypted TOTP secret and installation tokens. No raw secret is stored, logged, audited, or returned after its one-time creation response. | L4 primary (canary + exposure enumeration); L3 (secrecy queries); L2 assumes hash abstraction |
| S22 | **CSRF / cross-site resistance.** Every panel mutation requires a valid session plus JSON content-type, `x-forge-csrf: 1`, and `Origin = PUBLIC_URL`; cookies are `__Host-` (prod) `Secure; HttpOnly; SameSite=Strict; Path=/`. Cross-site forms/fetches (C8) and API-key principals (GET-only) cannot mutate. | L4 primary (CSRF-variant table); L5 |
| S23 | **Debug export allowlist.** Export serves only allowlisted tables/columns, never the secret tables or listed secret columns (`credential_verifier`, `idempotency_key`, `completion_token_hash`, launch-intent `env`, `pending_rpcs.payload`, `device_authorizations.token_lifetime_seconds` (whole table never exported), the v16 `executions.cancel_*` bookkeeping columns, the v17 `trigger_runs.debounce_*` / `push_*` internal ordering columns, …), never new columns by default; per-key rate-limited (60/min) and every call audited. `ci_reruns` (v20) is explicitly classified and contains no tokens. `executions.output` (v22) is classified like `executions.summary` and `step_runs.reason` is exported with its step row. `trigger_schedules`/`schedule_runs` (v23) are classified: debug exports hashes/codes/timestamps/ids only (no token or raw repository content), while the panel schedule status returns only trigger name, next/last times, result/reason/warning codes and last run id. The local pull keeps the raw key in the OS keychain and files at 0600. | L4 primary (schema enumeration); L5 |
| S24 | **Auditability without leakage.** Setup, login success/failure, lockout, logout, revokes, password/TOTP/recovery/key operations, break-glass, config saves, daemon pairing/revocation, and debug exports append audit rows with actor/IP/target — never passwords, codes, tokens, keys, or the setup token. | L4 (canary over audit rows/logs); L5 |
| S25 | **Bot-loop and injection containment.** Hub-posted comments carry the `<!-- forge:reply -->` marker and are dropped before matching; bot-authored events trigger only triggers that explicitly allow the bot login (with a compile warning when a bot-admitting trigger's steps hold a write permission that can emit the trigger's own event); non-`created` comment edits never trigger; review dedup (S3) prevents re-review loops on one SHA. | L2 `AllowlistDefaultDeny` (marker/outsider abstraction); L4 (compile warnings); L5 |
| S26 | **Daemon enrollment & credential authentication.** Enrollment consumes a single-use, 10-min, verifier-only token bound to the panel-approved permission set; the issued credential is 32 random bytes stored only as HMAC(pepper); thereafter WS/PATCH/DELETE authenticate by verifier comparison, and permission changes by the daemon itself cannot grant `hub.execute`. | L3 primary; L5; L4 (enrollment endpoint checks) |
| S27 | **Config integrity and version pinning.** A run forever uses the config revision and routing decision captured at acceptance (later edits, rollbacks, or simulator runs do not affect it); saves carry `base_version` (stale writers rejected), compile rejects empty allowlists, non-candidate routing, and permissions beyond the App installation. | L4 (compile/store checks); L5; L2 assumes fixed declared allowlist |
| S28 | **Bounded abuse surface.** Webhook bodies, enroll/login/MFA/setup/debug rates, RPC/process retry counts (process drops after capped backoff attempts), and dispatch concurrency are all bounded so C1/C6 floods cannot starve the single DO or grow state without limit. | L4 (limits exist on every public route); L5 (retry caps); L2 (finite retry/send bounds) |
| S29 | **Daemon provider snapshots and validation replies are untrusted input.** Replies are accepted only for the same request id, daemon, connection generation, and response type; output is allowlisted with count/length bounds; daemon-reported errors can point only at fields of that step's agent; only an explicit `valid: false` blocks saving, while offline/timeout/error produces warnings; daemon-returned errors, descriptions, and validation messages are redacted for common credential formats before display. | L4 `provider-catalog.test.ts`; L5 |
| S30 | **PR push debounce payload validation (issue #32).** Untrusted `pull_request.updated_at`, top-level `before`, and `after` are accepted only as finite time and 40/64-hex SHA; invalid values become NULL/missing and are never logged; debounce/ordering columns are bound SQL parameters; superseding never increments extra executions/reactions and `stale_push` drops are side-effect free. | unit/acceptance tests (`comparePush`, debounce accept/dispatch); L4 data-exposure classification |
| S34 | **PR close/merge only cancels automatic work.** A `pull_request` `closed` delivery needs a valid GitHub signature and a repository full name + positive integer PR number from the signed payload; the sender still needs GitHub permission to close the PR. It can only cancel unfinished runs whose pinned trigger is an automatic PR event for that exact repository + PR number (same lifecycle as manual stop, no comment or 👎, 👀 removed, one audit row per cancelled run) — it can never start work, affect explicit runs, other PRs/repos, terminal runs, or runs accepted after the close; invalid payloads, redeliveries, replays and reopening are inert. | unit/acceptance tests; webhook signature verification (S1); L4 data-exposure classification |
| S-WH-1 | **Inbound endpoint Bearer authentication and rotation.** Only the current Bearer secret of an existing, enabled webhook endpoint may enter the accept path; unknown endpoint, missing/malformed secret, and wrong secret have one uniform 401 shape, while disabled/deleted endpoints never accept new work. A rotate/disable/delete that commits before the accepting transaction is re-checked inside that transaction and wins even over an already-authenticated in-flight request or idempotent replay. | L2 `UnauthorizedNeverAccepted`, `InactiveEndpointNeverAccepts`, `RotatedSecretNeverAccepted`; L3 `inbound-webhook.pv`; L4/L5 |
| S-WH-2 | **Webhook-secret secrecy at rest and in panel flows.** Endpoint secrets are 32 random bytes, are returned only in the create/rotate response, and are stored only as `HMAC-SHA256(pepper, domain + secret)`; plaintext and stored verifiers never appear in logs, audit rows, panel lists, or debug exports, and a database verifier cannot itself be replayed as the Bearer secret. | L3 primary (secrecy and verifier-as-credential broken model); L4 (canary/exposure); L5 |
| S-WH-3 | **Inbound idempotency and atomic accept.** For each `(endpoint, Idempotency-Key)` at most one run id exists: same-body replay returns that run without another receipt/pending-work row, different-body reuse is rejected, and the receipt, pending work, ledger row, and pre-assigned run id are written in one DO transaction. Requests without a caller key always receive a fresh automatic key. | L2 `LedgerAtMostOneRunPerKey`, `KeyReuseRejected`, `AcceptIsAtomic`; L4/L5 |
| S-WH-4 | **Inbound abuse and privilege confinement.** Bodies are bounded at 64 KiB, pre-auth requests are IP-limited, accepted requests are endpoint-limited, and compile rejects GitHub-only filters/review dedup/label routing and every `step.github` permission on `webhook.received`; webhook runs therefore carry `installation_id = 0`, mint no installation token, and cannot gain GitHub authority merely because the endpoint secret is valid. | L2 `RateBounded`; L4 (compile/authorization/exposure checks); L5 |

## 7. Safety / liveness properties (L)

All liveness statements are under the fairness assumptions named in the
L2 models: weak fairness on time/alarm actions (Cloudflare Alarm
durability + Cron re-arm, T2). No fairness is assumed for daemon replies,
agent progress, GitHub, or the AI classifier — deadlines force
termination without them.

| ID | Property | Layers |
|---|---|---|
| L1 | **Every accepted run eventually reaches a terminal state** (`succeeded`/`failed`/`timed_out`/`rejected`), bounded by its startup and run deadlines even if the target daemon never comes online. | L2 `AcceptedRunEventuallyTerminal`; L5 |
| L2 | **Every non-terminal execution eventually terminates** via finish/fail, agent error, or expiry of the earliest of startup/idle/hard deadlines (idle expiry without `finish_execution` fails, it never succeeds). Issue #29: the hard deadline auto-extends by 30 min at a time while the agent had activity in the last 30 min (no overall cap), so termination then requires activity to cease — or the startup/idle deadlines, which still fire — after which L2 holds as before. | L2 `RunningExecutionEventuallyTerminal`; L5 |
| L3 | **Every token lease is eventually deleted** — revocation succeeds, or the lease expires and is deleted with the dead token. | L2 `LeaseEventuallyDeleted`; L5 |
| L4 | **Every pending receipt is eventually processed or dropped** (Alarm-driven; failures back off and are dropped only after the capped attempt count). | L2 `ReceiptEventuallyProcessed`; L5 |
| L5 | **No accepted event is lost.** Receipt + pending-work commit in one transaction before the Worker returns 200; a crash before commit ⇒ GitHub records a failed delivery and reconciliation redelivers; a crash after commit ⇒ Alarm/Cron re-drive. At-least-once delivery outside, at-most-once inside (S2/S3). | L2 (ingest/process abstraction); L5 |
| L6 | **Offline queueing progresses or times out.** A run for an offline/overloaded daemon waits on a wakeup (`waiting_for_daemon_id`), is dispatched on reconnect/space, and is `timed_out` with a notice at its startup deadline — never stuck silently. | L2 (wakeup + `ExpireRunStartup`); L5 |
| L7 | **RPC timeouts resend and resume.** `create_agent` (same idempotency key), watch steps, and prompt sends time out and are resent/resumed from persisted state while deadlines allow, across eviction and reconnect; after the relevant deadline the execution fails instead of retrying forever. | L2 (timeout/resend actions + L2); L5 |
| L8 | **The alarm eventually fires for the earliest due work.** `nextAlarmAt` is the minimum of pending work, wakeups, startup/RPC/execution/run deadlines, durable terminal-notification retry/lease times, token-lease retries, and scheduled triggers (MIN(next_at), or `checking_until` while a check/routing claim is active so a claimed due row cannot spin); the 10-min Cron re-arms it if a bug ever leaves it unset. (Weak fairness on due alarm actions in L2.) | L2 Spec fairness; L5 |
| L9 | **Per-daemon concurrency bound with FIFO progress.** At most `max_concurrent` live executions per daemon; queued wakeups dispatch oldest-first when a slot frees (subject to L1 deadlines). | L5 primary; L2 single-execution abstraction |
| L10 | **Accepted work is pinned.** Decisions (S5) and config versions (S27) captured at acceptance govern all retries/resends of that run, so progress never restarts from changed inputs. | L2 `RoutingImmutable`; L5 |
| L11 | **Auth artifacts expire.** Pending setups, MFA challenges, and sessions (idle and absolute) eventually cease to be usable; lockouts lift after their bounded duration. | L2 `PendingSetupEventuallyEnds`, `ChallengeEventuallyEnds`, `SessionS1/S2EventuallyExpires`, `LockoutEventuallyLifts` |
| L12 | **Setup/login progress is possible.** With a configured `SETUP_TOKEN` and no account, setup can complete; with correct password + fresh second factor, login can complete and failures reset — safety properties above are not vacuously true because these paths are dead. (Non-vacuity is also enforced mechanically by the broken-variant runs in L2/L3.) | L2 (reachable-state counts > 0, broken variants); L5 |
| L13 | **Terminal notifications are durable, bounded, and convergent.** Each terminal run has at most one `pending_notifications` row per terminal-notification type, inserted atomically with the terminal transition; delivery attempts never affect run outcome, never exceed eight, honor `Retry-After`/rate-limit reset, and end in `delivered` or reasoned `abandoned`. A final comment is deduplicated by its per-notification hidden marker only when authored by this App's bot; mutating calls must first win an atomic lease compare-and-swap refresh, and a delivery commit is rejected if that lease expired or was lost. The terminal reaction is recorded locally only after the remote terminal reaction add and 👀 delete succeed. Under fairness of the alarm, the bounded GitHub-client timeout, and eventual non-permanent GitHub success before the attempt cap, the intended final comment/reaction is delivered; permanent failure abandons immediately instead of retrying forever. | L5 `terminal-notifications-model.test.ts` primary; focused implementation/migration tests; L4 exposure classification |

## 8. Residual risks and explicit gaps

- **L2 abstractions (read before citing):** one receipt/run/execution/
  daemon and one step; threshold/time bounds scaled as in the cfgs; a bounded
  fault budget. Non-terminal GitHub side effects (routing/queued/progress
  notices and the initial 👀) remain ordinary best-effort side effects.
  Terminal final comments and terminal reactions are outside that residual
  window: their intent is committed before the first API call, final-comment
  retries scan for the app-authored per-notification marker before reposting,
  and terminal reactions rely on GitHub's same-app/target/content idempotency
  plus add-before-delete ordering (L13). The remaining assumptions are DO
  SQLite compare-and-swap atomicity/alarm fairness (T2), the bounded
  GitHub-client timeout underlying the mutation lease, GitHub author
  attribution and reaction idempotency (T3), and a permanent
  permission/target failure being a correct reason to abandon rather than
  retry forever.
- **Malicious daemon (C6)** can lie about agent state for *its own*
  executions and can run arbitrary local agents; S7/S8/S11 bound the
  damage to hub integrity and to tokens scoped per S13. Device-local
  compromise remains the owner's residual risk.
- **DB-copy holder (C3)** still learns operational metadata and can
  grief offline; S21 bounds credential recovery, it does not hide that
  the hub exists or its run history.
- **ProVerif (L3) and code-level layers (L4/L5)** are required to close
  S1, S12, S20, S21–S24, S26, S27 end-to-end; L2 alone never proves
  cryptography, HTTP routing, or schema exposure. The proof report
  (`docs/security/proof-report.md`, per the formal plan) must record, per
  property, the layer, artifact, tool/version, bounds, result, and the
  trust assumptions (T1–T7) it depends on.
