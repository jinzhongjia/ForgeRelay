# Formal verification (formal/)

Machine-checked evidence for ForgeRelay's security and correctness logic,
per `docs/security/formal-plan.md`. Human-only proofs are not evidence:
every property is checked by a tool (L2–L3) or by exhaustive tests
over the real implementation (L4–L5).

- L2 state machines (TLA+/TLC): `formal/tla/` (F1)
- L3 protocol models (ProVerif): `formal/proverif/` (below)
- L4/L5: `test/formal/` (see `docs/security/formal-plan.md`)
- Z3 pure-function proofs: `formal/z3/` (failure taxonomy, issue #22)

---

## L2 — TLA+ state-machine models (`formal/tla/`, F1)

Tool: **TLA+ tools v1.8.0**, Java 21.

- Source: https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0
- SHA-256: `23fd7a13617b05a86f2ed3de0d86776968fa1f4096bbff2f5db98190728d091d`
  (verified against the official GitHub release asset; same bytes as the
  `rolling` pre-release of 2026-10-23)

Run everything:

```sh
scripts/formal/tlc.sh                  # TLC_WORKERS=8 for the timings below
```

The script re-verifies the jar digest before **every** TLC invocation and
refuses to run on mismatch, model-checks all four real models (must pass),
then asserts all 23 deliberately broken variants **fail** with their named
invariant violated (non-vacuity). Any unmet expectation exits non-zero.
TLC state/logs go to the gitignored `tools/tla/states/<model>` via
`-metadir`. Nothing is downloaded.

### Models and bounds

| Model | Covers | Bounds (cfg constants) |
|---|---|---|
| `Auth.tla` / `Auth.cfg` | single-shot setup + break-glass reset, password → MFA challenge → session, TOTP ±1-window replay, single-use recovery codes, capped lockout backoff, session idle/absolute expiry + revoke + password-change-revokes-others, API-key scope/expiry/revoke, attacker password guesses / TOTP & recovery replays / revoked-expired credential reuse / API-key mutation attempts | `TIME_MAX=5` ticks; lockout threshold 3 (code: 10), base 1, max 3 (code: 1 min doubling to 1 h); MFA TTL 2 ticks (code: 5 min), max attempts 2 (code: 5); session idle 2 / absolute 3 (code: 12 h / 7 d); setup TTL 2 (code: 10 min); API-key TTL 3 (code: exact allowlist 1 h / 8 h / 1 d / 7 d / 30 d / 90 d, default 30 d; device-token lifetimes are covered by unit/integration/L4 tests); TOTP counters `{1,2,3}`; recovery codes `{r1,r2}`; 2 session slots; ≤2 correct password logins per account episode (challenge-seq cap, fixation distinctness) |
| `Dispatch.tla` / `Dispatch.cfg` | webhook ingest + duplicate deliveries, processing with crash-before/after-accept, routing stored once, run acceptance, wakeup dispatch, token-lease mint, persisted `create_agent` RPC with timeout/resend/reconnect, generation fencing (stale frames), daemon revoke, watch-before-prompt sequence, live idle/running/stream (activity stamps), startup/idle/hard/run deadlines with issue #29 hard-deadline extension (shared `EligibleToExtend` predicate; due startup/idle win over extension), lease revocation backoff/expiry; DO eviction loses only volatile routing scratch | `TIME_MAX=5` ticks (clock starts at first delivery); run TTL 4, startup 2, hard 3, idle 1, RPC 1, lease TTL 3 ticks (code: 30 min startup / 2 h run / 30 s RPC windows, scaled); generations `{1,2}` (one reconnect); evictions ≤1, replays ≤1, create sends ≤2; **fault budget ≤2 simultaneous disturbances** (`CONSTRAINT FaultBudget`: evict+replay+reconnect+resend+revoked) — every broken variant needs only one disturbance, so no counterexample shape is pruned |
| `InboundWebhook.tla` / `InboundWebhook.cfg` | inbound `webhook.received` endpoint accept path (`src/webhooks/inbound.ts`): staged request after Bearer-secret auth, rotate/disable/delete interleaving before the accepting SQLite transaction, fresh re-check of secret hash + enabled state, Idempotency-Key ledger (same body replay vs different-body conflict), per-endpoint fixed-window rate limit, atomic receipt+pending_work+ledger writes carrying the pre-assigned logical run id (the concrete `trigger_runs` row is asynchronous pipeline state outside this accept-path model); admin secret rotation, enable/disable/delete and window reset | `LIMIT=2` (code 60/min), `MAX_ACCEPTS=3`, secret versions `{1,2}`, keys `{k1,k2}` + automatic key, bodies `{A,B}`, credentials `{v1,v2,wrong}`; one staged request at a time so admin actions can interleave between auth and commit |
| `AlarmDedupe.tla` / `AlarmDedupe.cfg` | tri-state alarm memory (`unknown`/none/set), exact-target and moving-`now+50`-clamp skip rules, `getAlarm()` read-back after eviction, invalidation when the consumed alarm fires, ambiguous set/delete failure recovery, serialized arming, no-missed-alarm coverage after settlement, stable-regime write minimization | `TIME_MAX=3` abstract ticks with `CLAMP=1` tick standing for 50 ms; schedule mutations ≤2, write failures ≤1, evictions ≤1, writes capped at 6 only to keep the finite search small; stable regime excludes further mutations/faults/evictions/alarm firings and isolates repeated no-change frames |

Fairness (liveness is only claimed under these, per the formal plan):
Auth — weak fairness on `Tick` (all expiries are `now`-comparisons
against values ≤ `TIME_MAX`). Dispatch — weak fairness on `Tick`,
`BeginProcess`, `RouteStepAny`, `AcceptTransaction`,
`ExpireRunDeadline`, `RevokeLeaseAttemptAny` (the alarm firing each due
job, with the Cron fallback as backstop). No fairness is assumed for
daemon replies, agent progress, GitHub, or the AI classifier.
`AlarmDedupe` proves safety invariants only; it does not re-prove the
Cloudflare runtime's at-least-once alarm dispatch or the Hub invariant
that every entry point finally arms the alarm — those are explicit model
assumptions represented by `AlarmFire`/`needsArm`.

Abstractions to read before citing: crypto is abstract
correct/wrong/counter presentations; scaled thresholds/ticks as above;
Dispatch is one receipt/run/execution/daemon/one step with
`max_concurrent = 1`; AlarmDedupe compresses 50 ms to one tick and treats
each serialized arm operation as atomic; inactive fields are canonicalized
to zero (equivalent-state collapse only); rejected no-op attempts that
change no state are omitted except where the code counts them (auth
failures).

### Results (recorded run, `TLC_WORKERS=8`)

| Model | Result | States generated | Distinct states | Time |
|---|---|---|---|---|
| `Auth` | **pass** (13 invariants + 5 temporal properties) | 7,924,035 | 1,260,665 | 117 s |
| `Dispatch` | **pass** (18 invariants + 4 temporal properties; includes issue #29 hard-deadline extension) | 19,684,745 | 3,048,204 | 358 s |
| `InboundWebhook` | **pass** (9 invariants) | 32,779 | 7,020 | <1 s |
| `AlarmDedupe` | **pass** (6 invariants) | 180,407 | 38,026 | <1 s |

Broken variants (checker flag flipped in cfg; TLC must fail — all do):

| Variant | Removed check | Violated invariant |
|---|---|---|
| `AuthBrokenTotp` | TOTP replay (`counter > totp_last_counter`) | `TotpCounterAcceptedAtMostOnce` |
| `AuthBrokenRecovery` | recovery single-use | `RecoveryCodeAcceptedAtMostOnce` |
| `AuthBrokenSetup` | setup singleton (`accountExists` guard) | `SetupAtMostOnce` |
| `AuthBrokenSession` | session validity (revoked/expired) | `RevokedExpiredSessionNeverAuthorizes` |
| `AuthBrokenApiKey` | API-key validity + mutation gate | `ApiKeyNeverMutates` |
| `DispatchBrokenGeneration` | generation fencing | `StaleGenerationNeverApplies` |
| `DispatchBrokenIdempotency` | `idempotencyKey = executionId` | `AgentAtMostOncePerExecution` |
| `DispatchBrokenAllowlist` | sender allowlist | `AllowlistDefaultDeny` |
| `DispatchBrokenRouting` | routing-decision immutability | `RoutingImmutable` |
| `DispatchBrokenReceipt` | receipt dedupe by delivery id | `ReceiptAtMostOnce` |
| `DispatchBrokenPrompt` | prompt-after-watch gate | `PromptOnlyAfterWatch` |
| `DispatchBrokenRevoked` | revoke fence (sent create frame delivered to revoked daemon) | `RevokedDaemonNeverReceivesCreate` |
| `DispatchBrokenCompletion` | completion-token execution binding | `CompletionTokenBinding` |
| `InboundWebhookBrokenAuth` | Bearer-secret check (`CHECK_AUTH`) | `UnauthorizedNeverAccepted` |
| `InboundWebhookBrokenActive` | active/enabled re-check (`CHECK_ACTIVE`) | `InactiveEndpointNeverAccepts` |
| `InboundWebhookBrokenRotate` | secret-version re-check after awaits (`CHECK_ROTATE_FRESH`) | `RotatedSecretNeverAccepted` |
| `InboundWebhookBrokenRateLimit` | per-endpoint rate limit (`CHECK_RATE_LIMIT`) | `RateBounded` |
| `InboundWebhookBrokenIdempotency` | Idempotency-Key ledger replay (`CHECK_IDEMPOTENCY`) | `LedgerAtMostOneRunPerKey` |
| `InboundWebhookBrokenKeyConflict` | Idempotency-Key body conflict (`CHECK_KEY_CONFLICT`) | `KeyReuseRejected` |
| `AlarmDedupeBrokenNoInvalidate` | memory invalidation at `alarm()` entry | `MemoryAccurate` |
| `AlarmDedupeBrokenLooseSkip` | exact/clamped skip condition (any remembered alarm may skip) | `SkipDecisionSound` |
| `AlarmDedupeBrokenFailureNotUnknown` | unknown-on-failure discipline | `FailureStateUnknown` |
| `AlarmDedupeBrokenAlwaysWrite` | skip honored at all (unconditional rewrite) | `StableWritesBounded` |

`AlarmDedupe` is connected back to the real implementation by
`test/formal/l5/alarm-dedupe-model.test.ts` (fast-check seed 20261216,
1,000 runs per property), which drives the production `decideAlarmAction`
and checks skip coverage plus stable-regime convergence, and by the
entry-point integration tests in `src/hub/durable-object.test.ts`.

For the security models, property-by-property mapping to the threat model
(`docs/security/threat-model.md` §6–§7) is in that document's tables.
No L2 design/code findings: no counterexample against the real models
was found. (Two model-encoding bugs were caught by TLC during
development — a primed-boolean precedence slip and the dropped-receipt
replay guard — both fixed in the model; neither reflects the code.)

---

## L3 — ProVerif protocol models (`formal/proverif/`, F2)

Dolev–Yao (network-attacker) models of the security protocols (GitHub webhook, inbound webhook triggers, daemon auth, completion token, login, API key).
Tool: **ProVerif 2.05** (pinned), installed reproducibly via opam:

```sh
brew install opam expat pkgconf gtk+
opam init --bare -y
opam switch create proverif ocaml-base-compiler.5.2.0
eval $(opam env --switch=proverif)
opam install -y proverif.2.05
```

Run everything (fails on any unexpected query result, including
“cannot be proved” where a proof is expected):

```sh
bash scripts/formal/proverif.sh
```

The script locates the pinned binary (PATH → `~/.opam/proverif/bin`
→ opam switch `proverif`), checks the version string, runs all twelve
models, and asserts 34 per-query expectations parsed from ProVerif
`RESULT` lines (ProVerif itself exits 0 even when attacks are found).

### Models, properties, results

All “true” below are real-design models; all “false” are the
sanity/broken variants that must fail (non-vacuity).

| Model | Property | Result |
|---|---|---|
| `webhook.pv` | authenticity: `accepted(P) ⇒ sent(P)` (event correspondence); secrecy of webhook secret | true / true |
| `webhook-sanity.pv` | same, secret leaked | false / false |
| `inbound-webhook.pv` | `webhook.received` Bearer-secret auth: `accepted(ep, s) ⇒ clientSent(ep, s)`; secrecy of webhook secret and pepper (with endpoint id + stored verifier leaked) | true / true / true |
| `inbound-webhook-broken.pv` | bug class: Hub compares bearer directly to stored verifier ⇒ leaked verifier authenticates | **false** (attack found, as required); secret/pepper secrecy still true |
| `daemon.pv` | bearer auth only if honest daemon presented the credential (with transcript-leaked verifier **and** DB-leaked `HMAC(pepper, verifier)` published); secrecy of credential and of pepper | true / true / true |
| `daemon-broken.pv` | bug class: Hub accepts `HMAC(pepper, bearer)` directly ⇒ leaked verifier authenticates | **false** (attack found, as required); credential secrecy still true |
| `completion.pv` | token for execution A (stolen, published) cannot finish execution B; secrecy of completion secret | true / true |
| `completion-sanity.pv` | same, completion secret leaked | false / false |
| `login.pv` A | session ⇒ passwordOk **and** totpAccepted for the *same* challenge (password modelled public/stolen: factor 1 alone never yields a session); fixation: injective `sessionIssued ⇒ hubGeneratedSid`; secrecy of TOTP secret | true (all) |
| `login.pv` B | replay: injective `totpAcceptedB ⇒ codeGeneratedB` (bounded sequential model, see FINDINGS L3-2); both-factors in B | true (all) |
| `login-sanity.pv` | replay check removed ⇒ captured code replays | replay query **false**; both-factors still true |
| `apikey.pv` | debug read only for honest holder; `debug:read`-scoped key can never authorize a mutation (`mutationViaKey ⇒ neverHappens`); secrecy of key and pepper | true (all) |
| `apikey-sanity.pv` | key leaked + scope check removed ⇒ mutation authorized | **false** |

Code/design references per model are in each `.pv` header.
Limitations that are *not* code findings (webhook injective
at-most-once replay-freedom is unprovable in ProVerif encodings;
login replay needs the sequential encoding) are documented with
evidence in `formal/proverif/FINDINGS.md`.

### Abstractions and trust assumptions (explicit)

These apply across models; per-file headers repeat the specifics.

- **Cryptography = Dolev–Yao free functions.** HMAC-SHA256, SHA-256,
  base64url, PBKDF2 are modelled as one-way/injective free functions:
  the symbolic attacker cannot invert them, cannot forge a MAC
  without the key, and cannot guess fresh names. Collision
  resistance, truncation (TOTP 6 digits), iteration counts, and
  constant-time comparison are outside the DY property language
  (they are implementation/test concerns — L4 — not symbolic ones).
  PBKDF2 is modelled as a single one-way function `pbkdf2/1`
  (pepper-HMAC folded in for login; pepper modelled explicitly in
  `daemon.pv`/`apikey.pv`, where DB-leak-without-pepper is the
  tested property). Brute-force resistance of a leaked verifier DB
  is *not* a DY claim; it rests on pepper secrecy + iteration count,
  stated in `docs/auth-plan.md` §3.
- **HTTPS = private channel to the Worker.** Honest parties talk on
  `new` channels never output to the public channel; the attacker
  reaches the *same* Hub handlers on the public channel with its own
  connections (whose contents it knows by construction). This is the
  standard modelling of TLS: confidentiality + server authentication
  for honest sessions, no protection assumed for attacker-initiated
  ones. **Trust assumption:** Cloudflare TLS termination and the
  Worker as endpoint are trusted (a compromised edge sees plaintext
  — out of scope, cf. threat model). Where the protocol does not
  need TLS for its claim (webhook HMAC), the public channel is used
  end-to-end and the signature alone authenticates.
- **Secrets are private names** (`free x [private]`): webhook secret,
  pepper, daemon credential, enrollment token, completion secret,
  TOTP secret, API key. Stored hashes/verifiers are published to the
  attacker exactly where the threat model assumes a DB leak
  (daemon stored verifier; transcript verifier), never the pepper.
- **TOTP** = `MAC(totpSecret, counter)` with the counter explicit
  (real code derives candidates from the time window ±1 step;
  modelling it explicitly is attacker-stronger). Used codes are
  published after use (capture device) so replay protection is
  tested against a fully informed attacker.
- **Bounds.** Models are unbounded (replicated attacker-facing
  handlers, fresh honest sends) except login scenario B, which is
  explicitly bounded (one honest login + one replay attempt,
  sequential Hub) for the reason in FINDINGS L3-2. State that needs
  atomicity (DO-transaction semantics) is modelled with
  event-before-insert ordering or sequential threading, as noted
  per file.

### Reproducing

```sh
bash scripts/formal/proverif.sh
# expected last line:
# proverif.sh: OK — all 34 checks passed (Proverif 2.05. ...)
```

---

## Z3 — pure-function arithmetic proofs (`formal/z3/`)

Tool: **Z3** on PATH (recorded with 5.5.0). These are not part of the L1–L5
security model; they prove small pure decision cores where integer arithmetic
is the hard part. The first artifact is the issue #22 failure taxonomy/retry proof:

```sh
scripts/formal/z3-failures.sh
# expected last line:
# z3-failures: OK (15 proof obligations unsat; 2 broken variants sat as required)
```

`formal/z3/failures-proof.md` states the theorems, the exact model
correspondence, the exhaustive real-code checks, and the limits of the proof.
