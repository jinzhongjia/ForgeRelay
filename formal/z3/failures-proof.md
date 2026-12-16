# Formal proof: failure taxonomy and retry arithmetic (issue #22)

This artifact proves the pure integer decision core of `src/failures/`
(classification, kind partition, and retry arithmetic); it does not attempt to
model GitHub, fetch, or the JavaScript string universe inside Z3. The evidence
is deliberately split between an SMT proof of that integer decision core and
exhaustive/property checks of the real TypeScript implementation. Parser
safety is stated separately below as implementation evidence, not as an SMT
theorem.

## Theorems

### T1 — HTTP failure classification is exactly the issue table

For every integer HTTP status `s` and every Boolean `rateLimitSignal`:

- `s = 429`, or `s = 403 ∧ rateLimitSignal` ⇒ `rateLimited`
- `s = 403 ∧ ¬rateLimitSignal` ⇒ `forbidden`
- `s = 401` ⇒ `authentication`
- `s ∈ {404, 410}` ⇒ `notFound`
- `s = 409` ⇒ `conflict`
- every other `400 ≤ s < 500` ⇒ `validation`
- `s ≥ 500` ⇒ `upstreamUnavailable`
- `s < 400` ⇒ no failure classification
- the signal changes the result only for `s = 403`

### T2 — permanent/retryable kinds form an exact partition

`{authentication, forbidden, notFound, conflict, validation}` are exactly the
non-retryable kinds. `{rateLimited, network, timeout, upstreamUnavailable,
internal}` are exactly the retryable kinds.

### T3 — retry delay is the earliest time obeying every lower bound

For optional relative bound `r`, optional absolute bound `a`, and current time
`n`, all integer milliseconds in `[0, 2^53-1]`, absence encoded as no
constraint:

```
delay = max(r, max(0, a - n))
```

Consequently `delay` is finite, integral, non-negative, at least every
applicable lower bound, and no smaller non-negative integer satisfies all of
them. Missing or invalid metadata imposes no constraint rather than producing
`NaN` or a negative delay.

## Parser validation — evidence, not an SMT theorem

### Safety property

For every string input, `parseRetryAfterHeader`,
`parseRateLimitResetHeader`, and `parseRateLimitRemainingHeader` either return
no value or return a finite non-negative safe millisecond/integer value. A
`Retry-After` value is accepted only as decimal delta-seconds or as a strict
HTTP-date (IMF-fixdate, RFC 850 date, or asctime date); invalid weekdays,
impossible calendar dates, and impossible clock values are rejected. RFC 850
two-digit years use the RFC 9110 rolling 50-year rule with `now` supplied
explicitly by the caller.

Proof by construction: every non-empty parser output passes through exactly
one guarded constructor. Delta-seconds and rate-limit resets are digit-only,
safe-integer, and at most `floor((2^53-1)/1000)` seconds before multiplication
by 1000. HTTP dates pass strict round-trip validation and finite/safe epoch
checks; conversion to `Retry-After` metadata then clamps the epoch lower bound
at zero. Every other input takes the empty-result branch. Therefore the output
space contains only finite non-negative safe values, independently of the
input string. F5/F6 are the executable checks of the accepted-format and
totality portions of that argument.

## Machine-checked evidence

### Z3 universal proof of T1–T3

Command:

```sh
scripts/formal/z3-failures.sh
```

Recorded result with Z3 5.5.0:

```text
z3-failures: OK (15 proof obligations unsat; 2 broken variants sat as required)
```

Each of the 15 proof obligations in `formal/z3/failures.smt2` is encoded as a
counterexample in quantifier-free integer arithmetic; `unsat` means no such
counterexample exists. P1–P9 are the status table and 403-signal scope, P10
is the permanent/retryable partition, and P11–P15 are non-negativity, both
lower bounds, minimality, and the safe upper bound for retry delay.
`formal/z3/failures-broken.smt2` is the non-vacuity check: two deliberately
broken implementations (ignoring the absolute retry bound; ignoring the 403
rate-limit signal) must yield `sat` counterexamples, and do.

### Real-code exhaustive and property checks (L4)

Command:

```sh
pnpm vitest run test/formal/l4/failures.test.ts
```

Recorded result:

```text
Test Files  1 passed (1)
     Tests  7 passed (7)
```

The test drives the real implementation, not the Z3 model:

- F1/F2 enumerate 2,014 `(status, signal)` cases: every integer in the branch
  quotient `[-2, 1000]`, plus representatives outside both ends, times both
  Boolean signal values.
- F3 checks 448 boundary-lattice combinations of present/absent relative and
  absolute retry bounds and boundary clock values, and 2,000 deterministic
  fast-check cases involving fractional/invalid numeric inputs.
- F4 checks all ten `FailureKind` values against the required partition.
- F5 checks all 3,652,425 valid calendar days in the complete accepted
  four-digit year domain `0000..9999` and all 86,400 seconds in a day on the
  real parser, plus wrong weekdays, impossible leap dates, impossible clock
  values, the RFC 850 rolling pivot at both sides of the 50-year boundary,
  asctime, and year `0000`. Since a valid timestamp decomposes as
  `date midnight + second-of-day`, exhaustive coverage of the two axes and
  round-trip rejection of overflow cover the Cartesian construction. This
  decomposition is the stated model correspondence, not a claim that Z3
  verified JavaScript strings.
- F6 checks 3,000 deterministic arbitrary-string cases for the parser safety
  invariant (no negative, NaN, or infinite output).

### Boundary integration checks

The non-formal unit/integration suites additionally verify the points where
the pure core is used:

- `src/github/app-auth.test.ts`: GitHub 403/429 classification,
  `Retry-After` in both formats, `x-ratelimit-reset`, invalid/expired values,
  network/timeout conversion, and preservation of `cause` and `status`.
- `src/executions/mcp.test.ts` and `src/panel/api/api.test.ts`: the same
  random reference appears in the structured log and the user-visible fixed
  message; token-bearing error text is redacted from the log and never
  reaches the user.

## Correspondence assumptions and limits

1. Z3 reasons about mathematical integers. The connection to JavaScript is
   valid only because the implementation first discards non-finite, negative,
   fractional, and greater-than-`2^53-1` retry metadata, normalizes the
   clock to an integer in the same range, and ForgeRelay stores times as
   integer epoch milliseconds. L4 checks those sanitizers on the real code.
2. HTTP status codes at the boundary are integers. Non-integer numeric status
   values are outside the integer model; the implementation rejects them to
   the same no-classification result as statuses below 400, and a compliant
   fetch `Response` cannot produce them.
3. An absent optional retry constraint is encoded as `0`. This is exact for
   non-negative constraints: it adds no lower bound.
4. The Z3 expression uses `max(r, max(0, a-n))`; the implementation evaluates
   the same result as `max(0, r, a-n)`. These are identical because `r ≥ 0`.
5. The machine proof covers pure classification and timing arithmetic. Parser
   correctness/safety is validated as described above but is not a complete
   proof over the infinite string universe. This artifact does not prove that
   GitHub will always send these headers, nor any retry persistence/backoff
   policy (that is issue #21).
