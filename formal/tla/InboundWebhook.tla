------------------------------- MODULE InboundWebhook -------------------------------
(* L2 state-machine model of inbound webhook triggers (`webhook.received`,
   issue #7; src/webhooks/inbound.ts + src/webhooks/process.ts).

   Modelled pipeline (one endpoint, one staged request at a time so that an
   admin rotate/disable/delete can interleave between the pre-body auth
   check and the accepting SQLite transaction, exactly as awaits allow):
     1. Stage: POST /webhooks/:endpointId + Bearer secret. Unknown endpoint
        and wrong secret fail the same way (no state change). Disabled
        endpoint is rejected by the route (403) in the real handler; the
        fresh re-check inside the accept transaction covers a disable that
        lands while the body/hash awaits complete.
     2. Commit (one synchronous transaction):
          - re-read endpoint row: same secret hash (rotation invalidates the
            staged request -> 401) and still enabled (trigger presence was
            checked before the body read and is outside this endpoint model);
          - Idempotency-Key: existing key + same body -> 200 same run, no
            new writes; existing key + different body -> 409 conflict;
          - per-endpoint fixed-window rate limit (LIMIT accepted/window);
            429 above it;
          - otherwise write receipt + pending_work + (endpoint,key)->
            runId ledger in ONE step (Accept is atomic). The run id is
            pre-assigned; the concrete trigger_runs row is created later
            by the ordinary pending-work pipeline. This accept-path model
            tracks that pre-assigned run as a logical run counter.
     Admin actions: Rotate (secret version 1 -> 2; old secret stops
     working), Disable/Enable, Delete, and NewWindow (fixed-window reset).

   Checker flags are TRUE in InboundWebhook.cfg; a broken .cfg flips
   exactly one check to FALSE and TLC must find the named violation:
     CHECK_AUTH        -> UnauthorizedNeverAccepted
     CHECK_ACTIVE      -> InactiveEndpointNeverAccepts
     CHECK_ROTATE_FRESH-> RotatedSecretNeverAccepted
     CHECK_RATE_LIMIT  -> RateBounded
     CHECK_IDEMPOTENCY -> LedgerAtMostOneRunPerKey
     CHECK_KEY_CONFLICT-> KeyReuseRejected

   Bounds: LIMIT=2 (code 60/min), MAX_ACCEPTS=3, secrets {v1,v2},
   keys {k1,k2} + automatic key, bodies {A,B}. *)

EXTENDS Naturals, FiniteSets

CONSTANTS LIMIT, MAX_ACCEPTS,
          CHECK_AUTH, CHECK_ACTIVE, CHECK_ROTATE_FRESH,
          CHECK_IDEMPOTENCY, CHECK_KEY_CONFLICT, CHECK_RATE_LIMIT

KEYS == {"k1", "k2"}
BODIES == {"A", "B"}
CREDS == {"v1", "v2", "wrong"}
AUTO == "auto"
ALL_KEYS == KEYS \cup {AUTO}
NO_LEDGER == "none"

VARIABLES endpointState, endpointVersion, pending, pendingCred, pendingBody,
          pendingKey, pendingAuthVersion, ledger, runFor, acceptedInWindow,
          acceptedCount, receiptCount, runCount, badUnauthorized,
          badInactive, badRotated, badKeyReuse

vars == <<endpointState, endpointVersion, pending, pendingCred, pendingBody,
           pendingKey, pendingAuthVersion, ledger, runFor, acceptedInWindow,
           acceptedCount, receiptCount, runCount, badUnauthorized,
           badInactive, badRotated, badKeyReuse>>

Secret(v) == IF v = 1 THEN "v1" ELSE "v2"

IncrementRun(n) == IF n < 2 THEN n + 1 ELSE 2

AuthPass == (~CHECK_AUTH) \/ (pendingCred = Secret(pendingAuthVersion))
ActivePass == (endpointState = "active") \/ (~CHECK_ACTIVE)
FreshPass == (endpointVersion = pendingAuthVersion) \/ (~CHECK_ROTATE_FRESH)
Keyed == pendingKey \in KEYS
KeyExists == Keyed /\ (ledger[pendingKey] /= NO_LEDGER)
Duplicate == CHECK_IDEMPOTENCY /\ KeyExists /\ (ledger[pendingKey] = pendingBody)
Conflict == KeyExists /\ (ledger[pendingKey] /= pendingBody)
ConflictReject == CHECK_KEY_CONFLICT /\ Conflict
NewAcceptable == (~Duplicate) /\ (~ConflictReject)
RateLimited == acceptedInWindow >= LIMIT
RateReject == CHECK_RATE_LIMIT /\ RateLimited

Init ==
    /\ endpointState = "active"
    /\ endpointVersion = 1
    /\ pending = "none"
    /\ pendingCred = "v1"
    /\ pendingBody = "A"
    /\ pendingKey = AUTO
    /\ pendingAuthVersion = 1
    /\ ledger = [k \in KEYS |-> NO_LEDGER]
    /\ runFor = [k \in KEYS |-> 0]
    /\ acceptedInWindow = 0
    /\ acceptedCount = 0
    /\ receiptCount = 0
    /\ runCount = 0
    /\ badUnauthorized = FALSE
    /\ badInactive = FALSE
    /\ badRotated = FALSE
    /\ badKeyReuse = FALSE

(* Pre-body route: unknown/deleted rows fail closed; auth against the
   current endpoint secret; disabled endpoints are refused unless the
   CHECK_ACTIVE flag is deliberately broken. *)
Stage(cred, body, key) ==
    /\ pending = "none"
    /\ endpointState /= "deleted"
    /\ ((~CHECK_AUTH) \/ (cred = Secret(endpointVersion)))
    /\ ((~CHECK_ACTIVE) \/ (endpointState = "active"))
    /\ pending' = "staged"
    /\ pendingCred' = cred
    /\ pendingBody' = body
    /\ pendingKey' = key
    /\ pendingAuthVersion' = endpointVersion
    /\ UNCHANGED <<endpointState, endpointVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

(* Commit rejected: rotation/disable/delete landed after stage, or auth
   failed (when CHECK_AUTH is off the later accept records the violation). *)
CommitReject ==
    /\ pending = "staged"
    /\ ~(AuthPass /\ ActivePass /\ FreshPass)
    /\ pending' = "none"
    /\ UNCHANGED <<endpointState, endpointVersion, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

(* Idempotent replay or key-conflict rejection: no receipt/run writes. *)
CommitNoop ==
    /\ pending = "staged"
    /\ AuthPass /\ ActivePass /\ FreshPass
    /\ (Duplicate \/ ConflictReject)
    /\ pending' = "none"
    /\ UNCHANGED <<endpointState, endpointVersion, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

(* Over the per-endpoint window: 429, no receipt/run writes. *)
CommitRateReject ==
    /\ pending = "staged"
    /\ AuthPass /\ ActivePass /\ FreshPass
    /\ ~(Duplicate \/ ConflictReject)
    /\ RateReject
    /\ pending' = "none"
    /\ UNCHANGED <<endpointState, endpointVersion, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

(* Accept transaction: ledger check, rate step, and receipt/pending_work/
   ledger inserts happen in one atomic step. runCount/runFor model the
   pre-assigned logical run id carried by that ledger row, not the later
   trigger_runs insert. The acceptedInWindow guard caps the broken-rate
   variant at LIMIT+1 states (enough to violate RateBounded). *)
CommitAccept ==
    /\ pending = "staged"
    /\ AuthPass /\ ActivePass /\ FreshPass
    /\ NewAcceptable
    /\ ~RateReject
    /\ acceptedInWindow < LIMIT + 1
    /\ acceptedCount < MAX_ACCEPTS
    /\ pending' = "none"
    /\ acceptedInWindow' = acceptedInWindow + 1
    /\ acceptedCount' = acceptedCount + 1
    /\ receiptCount' = receiptCount + 1
    /\ runCount' = runCount + 1
    /\ runFor' =
         IF Keyed
         THEN [k \in KEYS |-> IF k = pendingKey
                              THEN IncrementRun(runFor[k])
                              ELSE runFor[k]]
         ELSE runFor
    /\ ledger' =
         IF Keyed /\ (ledger[pendingKey] = NO_LEDGER)
         THEN [ledger EXCEPT ![pendingKey] = pendingBody]
         ELSE ledger
    /\ badUnauthorized' = (badUnauthorized \/ (pendingCred /= Secret(pendingAuthVersion)))
    /\ badInactive' = (badInactive \/ (endpointState /= "active"))
    /\ badRotated' = (badRotated \/ (endpointVersion /= pendingAuthVersion))
    /\ badKeyReuse' = (badKeyReuse \/ Conflict)
    /\ UNCHANGED <<endpointState, endpointVersion, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion>>

Rotate ==
    /\ endpointState /= "deleted"
    /\ endpointVersion = 1
    /\ endpointVersion' = 2
    /\ UNCHANGED <<endpointState, pending, pendingCred, pendingBody, pendingKey,
                   pendingAuthVersion, ledger, runFor, acceptedInWindow,
                   acceptedCount, receiptCount, runCount, badUnauthorized,
                   badInactive, badRotated, badKeyReuse>>

Disable ==
    /\ endpointState = "active"
    /\ endpointState' = "disabled"
    /\ UNCHANGED <<endpointVersion, pending, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

Enable ==
    /\ endpointState = "disabled"
    /\ endpointState' = "active"
    /\ UNCHANGED <<endpointVersion, pending, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

Delete ==
    /\ endpointState /= "deleted"
    /\ endpointState' = "deleted"
    /\ UNCHANGED <<endpointVersion, pending, pendingCred, pendingBody,
                   pendingKey, pendingAuthVersion, ledger, runFor,
                   acceptedInWindow, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

NewWindow ==
    /\ acceptedInWindow > 0
    /\ acceptedInWindow' = 0
    /\ UNCHANGED <<endpointState, endpointVersion, pending, pendingCred,
                   pendingBody, pendingKey, pendingAuthVersion, ledger,
                   runFor, acceptedCount, receiptCount, runCount,
                   badUnauthorized, badInactive, badRotated, badKeyReuse>>

Next ==
    \/ \E cred \in CREDS, body \in BODIES, key \in ALL_KEYS :
         Stage(cred, body, key)
    \/ CommitReject
    \/ CommitNoop
    \/ CommitRateReject
    \/ CommitAccept
    \/ Rotate
    \/ Disable
    \/ Enable
    \/ Delete
    \/ NewWindow
    \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ endpointState \in {"active", "disabled", "deleted"}
    /\ endpointVersion \in {1, 2}
    /\ pending \in {"none", "staged"}
    /\ pendingCred \in CREDS
    /\ pendingBody \in BODIES
    /\ pendingKey \in ALL_KEYS
    /\ pendingAuthVersion \in {1, 2}
    /\ ledger \in [KEYS -> ({NO_LEDGER} \cup BODIES)]
    /\ runFor \in [KEYS -> 0..2]
    /\ acceptedInWindow \in 0..(LIMIT + 1)
    /\ acceptedCount \in 0..MAX_ACCEPTS
    /\ receiptCount \in 0..MAX_ACCEPTS
    /\ runCount \in 0..MAX_ACCEPTS
    /\ badUnauthorized \in BOOLEAN
    /\ badInactive \in BOOLEAN
    /\ badRotated \in BOOLEAN
    /\ badKeyReuse \in BOOLEAN

UnauthorizedNeverAccepted == badUnauthorized = FALSE
InactiveEndpointNeverAccepts == badInactive = FALSE
RotatedSecretNeverAccepted == badRotated = FALSE
RateBounded == acceptedInWindow <= LIMIT
LedgerAtMostOneRunPerKey == \A k \in KEYS : runFor[k] <= 1
KeyReuseRejected == badKeyReuse = FALSE
AcceptIsAtomic ==
    (acceptedCount = receiptCount) /\ (acceptedCount = runCount)
LedgerMatchesRuns ==
    \A k \in KEYS : (ledger[k] /= NO_LEDGER) <=> (runFor[k] = 1)

=============================================================================
