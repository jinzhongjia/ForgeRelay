# Formal verification plan

Goal: machine-checked evidence that ForgeRelay's security logic is correct, connected back to the real code. Human-only proofs are not accepted as evidence; every property must be checked by a tool or by exhaustive tests over the real implementation.

Layout: `formal/` (models, tool runner scripts, results), `docs/security/` (threat model, proof report). Tool binaries go under `tools/` (gitignored); scripts download pinned versions and verify SHA-256 checksums.

## L1 — Threat model (`docs/security/threat-model.md`)

Assets, trust boundaries, attacker capabilities (network attacker with full control of messages to/from the Worker; non-allowlisted GitHub user; someone with a read-only copy of the DO database; holder of a leaked API key; holder of a stolen session cookie; a malicious or compromised daemon; a prompt-injected agent; a cross-site web page in the owner's browser), trust assumptions (WebCrypto primitives, Cloudflare platform semantics: DO input serialization, Alarm durability, `cf-connecting-ip` integrity; GitHub webhook signing), and the numbered list of security properties (S-…) and safety/liveness properties (L-…) that L2–L5 must establish. Each property states which layer proves it.

## L2 — State-machine models (TLA+, checked with TLC)

`formal/tla/`:
- `Auth.tla`: setup (single-shot), login → MFA challenge → session, TOTP counter replay protection, recovery codes, lockout with capped backoff, sessions (idle/absolute expiry, revoke, password-change revokes others), API keys (scope, expiry, revoke), break-glass reset. Invariants: no session without password AND (TOTP or unused recovery code) in the same challenge; setup at most once unless break-glass; a TOTP counter or recovery code is accepted at most once; revoked/expired sessions and keys never authorize; API-key principals never perform mutations; lockout duration ≤ max.
- `Dispatch.tla`: webhook receipt ingest, processing with crashes/retries, run acceptance, routing decision stored once, execution creation, create_agent RPC with timeouts/resends, DO eviction (loss of all volatile state), daemon disconnect/reconnect with generations, finish/idle/deadlines (including issue #29 automatic hard-deadline extension while the agent is active), token lease release/revoke (manual panel stop / owed agent cancel deltas are covered by focused L4 schema/auth classification and unit/acceptance tests rather than a separate TLA model). Invariants: ≤1 receipt per delivery; ≤1 run per (receipt, trigger); ≤1 agent per execution at the daemon (daemon dedupes by idempotency key); routing decision immutable; messages from stale generations never change state; revoked daemon never receives create_agent; allowlist default-deny. Liveness (with weak fairness on the alarm): every accepted run eventually reaches a terminal state; every lease is eventually deleted.
Each model has a `.cfg` with explicit bounds; record state counts and run time. Include at least one deliberately broken variant per model (e.g. remove the replay check) and show TLC finds the counterexample — this proves the property is not vacuous.

## L3 — Protocol models (ProVerif, Dolev-Yao attacker)

`formal/proverif/`: webhook HMAC authenticity; daemon enrollment (pairing key → enrollment token → credential verifier) and credential authentication; completion token binding (token for execution A cannot finish B; derived from secret + executionId); login (password → MFA challenge cookie → TOTP → session cookie) including session-fixation resistance; API key authentication and scope. Queries: secrecy of secrets/tokens, injective correspondence (authentication) assertions. Include sanity queries that must FAIL (e.g. attacker learns the token if the secret is leaked) to show the models are not vacuous.

## L4 — Exhaustive checks on the real code (vitest)

`test/formal/`:
- Authorization table: enumerate every route registered in the panel API router (read them from the router, not a hand list) × methods × principal states {none, valid session, expired session, revoked session, MFA-challenge-only, API key valid/expired/revoked/wrong scope} × CSRF variants {json+header+origin ok, missing header, wrong origin, form content-type, text/plain}; compare the actual decision with the spec table in docs/auth-plan.md §5. Any mismatch fails.
- Data exposure: for every table/column in `src/db/schema.ts`, assert it appears in API responses / debug export / logs iff it is allowlisted.
- Canary: seed every secret-bearing field with unique canary strings, call every endpoint (all principals), run the dispatch flow, and assert no canary appears in any response body, header, log line, audit row, or GitHub request body.

## L5 — Model-based tests (fast-check)

`test/formal/model-based/`: command-based property tests that drive the REAL implementation (auth module, dispatcher/lifecycle with the test harness, including simulated eviction and reconnect) with random operation sequences and assert the same invariants as `Auth.tla` and `Dispatch.tla` after every step. Deterministic seeds recorded; ≥ 1,000 runs each in CI time budget.

## Report

`docs/security/proof-report.md`: per property → layer, artifact, tool + version, bounds, result, counterexample-sanity check, and the trust assumptions it depends on. Plus a "gaps" section listing what is NOT covered. `pnpm verify:formal` runs L2–L3 (needs Java/ProVerif) and `pnpm test` includes L4–L5.
