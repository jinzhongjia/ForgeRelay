# Formal verification (formal/)

Machine-checked evidence for ForgeRelay's security logic, per
`docs/security/formal-plan.md`. Human-only proofs are not evidence:
every property is checked by a tool (L2–L3) or by exhaustive tests
over the real implementation (L4–L5).

- L2 state machines (TLA+/TLC): `formal/tla/` (F1)
- L3 protocol models (ProVerif): `formal/proverif/` (below)
- L4/L5: `test/formal/` (see `docs/security/formal-plan.md`)

---

## L3 — ProVerif protocol models (`formal/proverif/`, F2)

Dolev–Yao (network-attacker) models of the five security protocols.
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
→ opam switch `proverif`), checks the version string, runs all ten
models, and asserts 28 per-query expectations parsed from ProVerif
`RESULT` lines (ProVerif itself exits 0 even when attacks are found).

### Models, properties, results

All “true” below are real-design models; all “false” are the
sanity/broken variants that must fail (non-vacuity).

| Model | Property | Result |
|---|---|---|
| `webhook.pv` | authenticity: `accepted(P) ⇒ sent(P)` (event correspondence); secrecy of webhook secret | true / true |
| `webhook-sanity.pv` | same, secret leaked | false / false |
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
# proverif.sh: OK — all 28 checks passed (Proverif 2.05. ...)
```
