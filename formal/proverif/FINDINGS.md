# ProVerif findings (L3)

Summary: **no query failed on the real design.** Every real-design
model (`webhook.pv`, `daemon.pv`, `completion.pv`, `login.pv`,
`apikey.pv`) proves all of its queries; every broken/sanity variant
fails exactly the query it is designed to break (this is asserted by
`scripts/formal/proverif.sh`, not just observed once).

Two entries below are *tool-modelling limitations*, not code defects.
They are recorded here because the corresponding ideal queries
(injective replay-freedom in unbounded replicated models) cannot be
proved by ProVerif 2.05 under the encodings tried — including the
attack trace ProVerif produces for the parallel encoding, and why
that trace is unrealizable in the real system.

---

## L3-1. Webhook injective correspondence is not provable in ProVerif (tool limitation)

**Ideal query (not in `webhook.pv`):**
`inj-event(accepted(x)) ==> inj-event(sent(x))` — at-most-once
acceptance per GitHub send, in addition to authenticity.

**What `webhook.pv` proves instead:**
non-injective correspondence `event(accepted(x)) ==> event(sent(x))`
(Hub accepts P ⇒ GitHub sent P) plus secrecy of the webhook secret,
with unbounded replicated GitHub/Hub processes.

**Evidence (ProVerif 2.05, opam switch `proverif`):**

1. *Parallel Hub copies + delivery table* (`get deliveries(p) in …
   else insert…`): query is **false**. ProVerif's trace: two Hub
   copies receive the same replayed `(P, sig)`; copy a_1 takes
   “else branch (not seen)” at its `get`, copy a_2 also takes the
   else branch before either `insert` executes, and both emit
   `accepted(P)`. The check-then-insert is not atomic across the
   parallel copies in the model's interleaving semantics, so one
   `sent(P)` maps to two `accepted(P)`.
2. *Sequential bounded Hub + delivery table* (single Hub thread,
   two receives, table dedupe): **“cannot be proved”** (non-injective
   correspondence still true). ProVerif's negative table test
   (`get … else`) is over-approximated in the Horn encoding.
3. *Sequential bounded Hub + state-as-value dedupe* (last-accepted
   values threaded through steps, several variants incl. sequential
   GitHub and pattern-free equality checks): **“cannot be proved.”**
4. *Channel-token sequentializer* (private token channel serializing
   replicated Hub copies, DO-style): **“cannot be proved”** (proof
   search diverges through the token circulation).

**Why the trace in (1) is not a code bug.** The real Hub is a single
Durable Object: inputs to a DO are serialized by the platform, and
the receipt is inserted in one SQLite transaction against
`receipts.delivery_id … UNIQUE` (`src/db/schema.ts`). A replayed
delivery therefore cannot pass the dedupe check twice: the second
insert violates the constraint inside the same serialized
transaction. The parallel-copy race exists only in the ProVerif
encoding, whose process replication has no equivalent of DO input
serialization + transactional uniqueness.

**Coverage of the property elsewhere.** At-most-once receipt per
delivery is a state invariant proved unboundedly by L2
(`formal/tla/Dispatch.tla`: ≤1 receipt per delivery) and is
exercisable against the real implementation in L4/L5 tests. L3
covers the cryptographic half (no forged acceptance without the
secret), which is the part the signature actually provides.

**Affected code:** none. `src/github/webhook.ts` (signature check
before parsing, fail-closed) is exactly the modelled protocol.
No model was weakened to make a real-design query pass: the
injective query is simply not claimed at L3, for the reasons above.

---

## L3-2. Login TOTP-replay injectivity needs sequential encoding (tool limitation, mitigated in-model)

**Ideal query in unbounded scenario A of `login.pv`:**
`inj-event(totpAccepted(chal,counter)) ==> inj-event(codeGenerated(counter))`
with replicated Hub MFA listeners (honest HTTPS channel + public
channel) sharing a `usedCounters` table.

**Result in that encoding:** “cannot be proved” (non-injective
correspondence true). Root cause is the same negative-table-test
precision limit as L3-1(2): under parallel handler copies ProVerif
cannot show the second `get usedCounters(counter)` must succeed.

**Mitigation (not a weakening):** `login.pv` scenario B is a bounded
sequential model of the same protocol (one honest login, then an
attacker login with the stolen password and a replay of the captured
code; Hub is a single sequential thread with the last-accepted
counter as threaded state — the sequential counterpart of
`counter > totp_last_counter`). There the injective replay query
**proves true**, together with both-factors correspondences.
Scenario A retains the unbounded proofs (both factors same
challenge, fixation, TOTP-secret secrecy) that do not depend on the
negative test.

**Related modelling note (event ordering).** Scenario A's first
draft inserted the challenge row *before* emitting `passwordOk`;
ProVerif then correctly reported the correspondence false, because
a concurrent MFA handler can read the row in the window between
insert and event. In the real code the challenge creation (password
verified ⇒ row inserted) is one DO transaction, so event+insert are
atomic; the model emits `passwordOk` before `insert` to represent
that atomicity, after which the same-challenge correspondence
proves. If the real implementation ever split “create challenge
row” from “password verification” across awaits/transactions, this
finding would become a real bug — worth an L4 assertion (no session
may be created for a challenge whose password step did not complete
in the same transaction).

**Affected code:** none found. Design reference:
`docs/auth-plan.md` §3 (reject reuse of counter ≤ `totp_last_counter`).

---

## Intentional broken variant (not a finding against the code)

`daemon-broken.pv` models the previously fixed bug class —
accepting `HMAC(pepper, bearer)` directly, which lets a leaked
submitted verifier (`b64url(sha256(credential))`, modelled as
transcript-leaked) authenticate as the bearer. ProVerif breaks the
authentication correspondence in that variant, as required
(script asserts `is false`). The real code,
`matchesStoredVerifier()` in `src/daemons/enrollment.ts`, is the
fixed form modelled in `daemon.pv` (recomputes
`HMAC(pepper, b64url(sha256(bearer)))`); no change recommended.
