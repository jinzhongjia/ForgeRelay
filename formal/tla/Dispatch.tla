------------------------------- MODULE Dispatch -------------------------------
(* L2 state-machine model of ForgeRelay dispatch (paseo-hub-cloudflare-plan
   sections 2, 3, 4, 9 and docs/implementation-plan section 7), matched to:
     ingest: receipt claim + pending_work in one transaction, duplicate
       delivery returns the existing receipt (src/hub/ingest.ts);
     process: classify, match (sender allowlist default-deny in match.ts),
       route once and store the decision, accept run/steps/wakeup in one
       transaction (src/hub/process.ts, src/hub/routing.ts);
     scheduler: wakeup dispatch, startup timeout, retry after 60s
       (src/hub/scheduler.ts);
     dispatcher: gate on active + connected + matching generation,
       claim execution, mint token lease, persist+send create_agent with
       idempotencyKey = executionId, resend spawning executions on
       reconnect (src/daemons/dispatcher.ts);
     rpc: pending_rpc persisted BEFORE the frame is sent, watch/subscribe
       (fetch_agents, timeline, fetch_agent snapshot) BEFORE the prompt,
       responses matched by requestId + generation + sent status
       (src/daemons/rpc.ts);
     session: generation fencing, stale generations ignored, permission
       mismatch / revoked closes 4403, pending RPCs of a dead generation
       marked lost (src/daemons/session.ts);
     lifecycle: live idle arms the (uncapped) idle deadline, running /
       stream activity stamps lastActivity, startup/idle deadlines fail
       the execution, and at the hard deadline an eligible execution
       extends (run deadline raised with it) instead of failing —
       issue #29; terminal states are stable
       (src/executions/lifecycle.ts);
     leases: lease persisted before the token enters the agent env,
       release on terminal, backoff revocation, expiry deletes the row
       (src/executions/leases.ts).

   One receipt, one run, one execution, one daemon: the smallest system in
   which every listed invariant can be violated. Volatile DO memory is
   modelled by volatilePhase/volatileDecision (the pre-accept routing
   scratch), lost on EvictDO; everything named pendingRpc, decision,
   wakeup, lease is DO SQLite state and survives eviction, as in the code.
   The daemon side is modelled as daemonAgentExists/daemonSeenKeys (dedupe
   by idempotency key) and daemonPromptSeen (dedupe by messageId).

   Bounds are cfg constants (abstract ticks; see Dispatch.cfg). Checker
   flags named CHECK_x / USE_x are at their correct values in
   Dispatch.cfg; a broken cfg flips exactly one. *)

EXTENDS Naturals, FiniteSets

CONSTANTS
    TIME_MAX, RUN_TTL, STARTUP_TTL, HARD_TTL, IDLE_TTL, RPC_TTL,
    LEASE_TTL,
    CHECK_GENERATION, USE_IDEMPOTENCY_KEY, CHECK_ALLOWLIST,
    CHECK_ROUTING_IMMUTABLE, CHECK_RECEIPT_DEDUP,
    CHECK_PROMPT_AFTER_WATCH, CHECK_REVOKED_BEFORE_CREATE,
    CHECK_COMPLETION_BINDING

CANDIDATES == {"linux", "win"}
KEYS == {"none", "kfixed", "k1", "k2", "k3"}
GENS == {0, 1, 2}

VARIABLES now, receiptCount, receiptStatus, pendingWork, receiptSender,
           receiptAdmitted, receiptHubMarker, allowlistDeclared,
           replayCount, runCount, runStatus, runFinalStatus, decision,
           firstDecision, decisionCount, volatileDecision, volatilePhase,
           wakeup, runDeadline, runStartupDeadline, executionStatus,
           execFinalStatus, hubAgentKnown, daemonAgentExists,
           daemonAgentCount, daemonSeenKeys, sendSeq, createKey,
           createRpcState, createRpcGen, createRpcDeadline,
           createRpcPersisted, daemonState, daemonConnected, daemonGen,
           socketGen, watchPhase, watchDoneGen, promptRpcState,
           promptRpcDeadline, currentPromptGen, promptAcked,
           daemonPromptSeen, daemonPromptCount, startupDeadline,
           hardDeadline, idleDeadline, idleArmed, leaseState,
           leaseCreatedAt, leaseExpires, leaseAttempts, leaseNextAttempt,
           evictCount, staleApplied, badRevokedCreate, badFinishOther,
           leaseBeforeAgent, lastActivity

vars == <<now, receiptCount, receiptStatus, pendingWork, receiptSender,
           receiptAdmitted, receiptHubMarker, allowlistDeclared,
           replayCount, runCount, runStatus, runFinalStatus, decision,
           firstDecision, decisionCount, volatileDecision, volatilePhase,
           wakeup, runDeadline, runStartupDeadline, executionStatus,
           execFinalStatus, hubAgentKnown, daemonAgentExists,
           daemonAgentCount, daemonSeenKeys, sendSeq, createKey,
           createRpcState, createRpcGen, createRpcDeadline,
           createRpcPersisted, daemonState, daemonConnected, daemonGen,
           socketGen, watchPhase, watchDoneGen, promptRpcState,
           promptRpcDeadline, currentPromptGen, promptAcked,
           daemonPromptSeen, daemonPromptCount, startupDeadline,
           hardDeadline, idleDeadline, idleArmed, leaseState,
           leaseCreatedAt, leaseExpires, leaseAttempts, leaseNextAttempt,
           evictCount, staleApplied, badRevokedCreate, badFinishOther,
           leaseBeforeAgent, lastActivity>>

Min2(a, b) == IF a < b THEN a ELSE b

Max2(a, b) == IF a < b THEN b ELSE a

(* Issue #29 deadline extension, in abstract ticks scaled like the other
   TTLs: the activity window and the extension length are both HARD_TTL
   ticks, and the model caps times at TIME_MAX (the code caps nothing).
   Activity (lastActivity) is stamped at dispatch (the created_at
   baseline), by AgentRunningUpdate and by StreamActivity; idle updates
   are NOT activity. EligibleToExtend is the shared predicate from
   src/executions/lifecycle.ts executionEligibleForExtension: a due
   startup or idle deadline wins over extension; otherwise recent
   activity OR an idle deadline still armed in the future wins. *)
StartupDue == executionStatus = "spawning" /\ now >= startupDeadline

IdleDue == idleArmed /\ now >= idleDeadline

EligibleToExtend ==
    /\ ~StartupDue
    /\ ~IdleDue
    /\ (now - lastActivity <= HARD_TTL
        \/ (idleArmed /\ idleDeadline > now))

CanExtend ==
    /\ executionStatus \in {"spawning", "running"}
    /\ now >= hardDeadline
    /\ hardDeadline < TIME_MAX
    /\ EligibleToExtend

ComputeAdmitted(sender, marker) ==
    ~marker /\ ((sender = "owner" /\ allowlistDeclared)
                \/ ~CHECK_ALLOWLIST)

SemanticallyAdmitted ==
    receiptSender = "owner" /\ allowlistDeclared /\ ~receiptHubMarker

Dispatchable ==
    daemonState = "active" /\ daemonConnected
    /\ socketGen = daemonGen /\ daemonGen > 0

KeyForSeq(n) ==
    IF USE_IDEMPOTENCY_KEY THEN "kfixed"
    ELSE IF n = 1 THEN "k1" ELSE IF n = 2 THEN "k2" ELSE "k3"

Backoff(a) == IF a <= 1 THEN 1 ELSE IF a = 2 THEN 2 ELSE 3

DaemonCreateApply ==
    IF createKey \notin daemonSeenKeys
    THEN /\ daemonSeenKeys' = daemonSeenKeys \cup {createKey}
         /\ daemonAgentCount' = daemonAgentCount + 1
         /\ daemonAgentExists' = TRUE
         /\ leaseBeforeAgent' =
              (leaseBeforeAgent \/ (leaseState /= "none"))
    ELSE /\ daemonSeenKeys' = daemonSeenKeys
         /\ daemonAgentCount' = daemonAgentCount
         /\ daemonAgentExists' = daemonAgentExists
         /\ leaseBeforeAgent' = leaseBeforeAgent

FinalizeNext(finalExec) ==
    /\ executionStatus' = finalExec
    /\ execFinalStatus' = finalExec
    /\ runStatus' = IF finalExec = "succeeded" THEN "succeeded" ELSE "failed"
    /\ runFinalStatus' =
         IF finalExec = "succeeded" THEN "succeeded" ELSE "failed"
    /\ wakeup' = FALSE
    /\ leaseState' = IF leaseState = "active" THEN "revoking" ELSE leaseState
    /\ leaseNextAttempt' =
         IF leaseState = "active" THEN now ELSE leaseNextAttempt

Init ==
    /\ now = 0
    /\ receiptCount = 0
    /\ receiptStatus = "absent"
    /\ pendingWork = FALSE
    /\ receiptSender = "none"
    /\ receiptAdmitted = FALSE
    /\ receiptHubMarker = FALSE
    /\ allowlistDeclared \in {TRUE, FALSE}
    /\ replayCount = 0
    /\ runCount = 0
    /\ runStatus = "absent"
    /\ runFinalStatus = "none"
    /\ decision = "none"
    /\ firstDecision = "none"
    /\ decisionCount = 0
    /\ volatileDecision = "none"
    /\ volatilePhase = "idle"
    /\ wakeup = FALSE
    /\ runDeadline = 0
    /\ runStartupDeadline = 0
    /\ executionStatus = "absent"
    /\ execFinalStatus = "none"
    /\ hubAgentKnown = FALSE
    /\ daemonAgentExists = FALSE
    /\ daemonAgentCount = 0
    /\ daemonSeenKeys = {}
    /\ sendSeq = 0
    /\ createKey = "none"
    /\ createRpcState = "none"
    /\ createRpcGen = 0
    /\ createRpcDeadline = 0
    /\ createRpcPersisted = FALSE
    /\ daemonState = "active"
    /\ daemonConnected = TRUE
    /\ daemonGen = 1
    /\ socketGen = 1
    /\ watchPhase = "none"
    /\ watchDoneGen = 0
    /\ promptRpcState = "none"
    /\ promptRpcDeadline = 0
    /\ currentPromptGen = 0
    /\ promptAcked = FALSE
    /\ daemonPromptSeen = FALSE
    /\ daemonPromptCount = 0
    /\ startupDeadline = 0
    /\ hardDeadline = 0
    /\ idleDeadline = 0
    /\ idleArmed = FALSE
    /\ leaseState = "none"
    /\ leaseCreatedAt = 0
    /\ leaseExpires = 0
    /\ leaseAttempts = 0
    /\ leaseNextAttempt = 0
    /\ evictCount = 0
    /\ staleApplied = FALSE
    /\ badRevokedCreate = FALSE
    /\ badFinishOther = FALSE
    /\ leaseBeforeAgent = FALSE
    /\ lastActivity = 0

(* Signed webhook ingest (Worker HMAC is layer L3; GitHub itself signs
   outsider events too, the allowlist below is the authorization gate).
   A payload carrying the hub reply marker is never admitted (loop guard). *)
DeliverWebhook(sender, marker) ==
    /\ receiptCount = 0
    /\ now = 0
    /\ sender \in {"owner", "outsider"}
    /\ marker \in BOOLEAN
    /\ receiptCount' = 1
    /\ receiptStatus' = "received"
    /\ pendingWork' = TRUE
    /\ receiptSender' = sender
    /\ receiptHubMarker' = marker
    /\ receiptAdmitted' = ComputeAdmitted(sender, marker)
    /\ UNCHANGED <<now, allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseState,
                   leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Duplicate delivery of the same GitHub delivery id. Correct code returns
   the existing receipt untouched; this action is enabled only in the
   broken variant where the dedupe check is removed. *)
DuplicateWebhook ==
    /\ receiptCount = 1
    /\ ~CHECK_RECEIPT_DEDUP
    /\ receiptCount' = 2
    /\ receiptStatus' = "received"
    /\ pendingWork' = TRUE
    /\ UNCHANGED <<now, receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseState,
                   leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Reconciliation redelivery / panel replay requeues pending_work. *)
ReplayReceipt ==
    /\ receiptCount >= 1
    /\ replayCount < 1
    /\ pendingWork' = TRUE
    /\ replayCount' = replayCount + 1
    /\ UNCHANGED <<now, receiptCount, receiptStatus, receiptSender,
                   receiptAdmitted, receiptHubMarker, allowlistDeclared,
                   runCount, runStatus, runFinalStatus, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, wakeup, runDeadline, runStartupDeadline,
                   executionStatus, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Alarm processing of pending_work: not admitted means dropped with no
   run (allowlist default-deny and the hub-marker loop guard). Admitted
   means routing scratch begins; a stored decision short-circuits straight
   to accepting (the AI is never called twice for one run). *)
BeginProcess ==
    /\ pendingWork
    /\ volatilePhase = "idle"
    /\ receiptStatus \in {"received", "processed", "dropped"}
    /\ IF ~receiptAdmitted
       THEN /\ receiptStatus' = "dropped"
            /\ pendingWork' = FALSE
            /\ UNCHANGED <<volatileDecision, volatilePhase>>
       ELSE /\ volatilePhase' =
                 IF decision /= "none" /\ CHECK_ROUTING_IMMUTABLE
                 THEN "accepting" ELSE "routing"
            /\ volatileDecision' = "none"
            /\ UNCHANGED <<receiptStatus, pendingWork>>
    /\ UNCHANGED <<now, receiptCount, receiptSender, receiptAdmitted,
                   receiptHubMarker, allowlistDeclared, replayCount,
                   runCount, runStatus, runFinalStatus, decision,
                   firstDecision, decisionCount, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseState,
                   leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Routing: the classifier (possibly prompt-injected through the issue
   body) may pick any value, but the hub only ever stores a candidate. *)
RouteStep(c) ==
    /\ volatilePhase = "routing"
    /\ c \in CANDIDATES
    /\ volatileDecision' = c
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatilePhase, wakeup, runDeadline, runStartupDeadline,
                   executionStatus, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

RouteStepAny == \E c \in CANDIDATES: RouteStep(c)

(* The accept transaction: run + decision + steps + wakeup, inserted with
   ON CONFLICT DO NOTHING. A crash before it loses only the volatile
   routing scratch; a crash after it is replayed through accepting. *)
AcceptTransaction ==
    /\ volatilePhase \in {"routing", "accepting"}
    /\ (volatilePhase = "accepting" \/ volatileDecision /= "none")
    /\ IF runCount = 0
       THEN /\ runCount' = 1
            /\ runStatus' = "accepted"
            /\ decision' = volatileDecision
            /\ firstDecision' = volatileDecision
            /\ decisionCount' = 1
            /\ wakeup' = TRUE
            /\ runDeadline' = Min2(now + RUN_TTL, TIME_MAX)
            /\ runStartupDeadline' = Min2(now + STARTUP_TTL, TIME_MAX)
            /\ UNCHANGED <<runFinalStatus>>
       ELSE /\ decision' =
                 IF CHECK_ROUTING_IMMUTABLE THEN decision
                 ELSE volatileDecision
            /\ decisionCount' =
                 IF CHECK_ROUTING_IMMUTABLE THEN decisionCount
                 ELSE Min2(decisionCount + 1, 2)
            /\ UNCHANGED <<runCount, runStatus, runFinalStatus,
                           firstDecision, wakeup, runDeadline,
                           runStartupDeadline>>
    /\ receiptStatus' = "processed"
    /\ pendingWork' = FALSE
    /\ volatilePhase' = "idle"
    /\ volatileDecision' = "none"
    /\ UNCHANGED <<now, receiptCount, receiptSender, receiptAdmitted,
                   receiptHubMarker, allowlistDeclared, replayCount,
                   executionStatus, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* DO eviction / crash between any two steps: volatile memory is lost,
   persisted state (receipts, decisions, pending RPCs, leases) survives.
   Bounded at 1 so the retry paths stay finite. *)
EvictDO ==
    /\ receiptCount >= 1
    /\ evictCount < 1
    /\ evictCount' = evictCount + 1
    /\ volatilePhase' = "idle"
    /\ volatileDecision' = "none"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   wakeup, runDeadline, runStartupDeadline,
                   executionStatus, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   staleApplied, badRevokedCreate, badFinishOther,
                   leaseBeforeAgent, lastActivity>>

Tick ==
    /\ receiptCount >= 1
    /\ now < TIME_MAX
    /\ now' = now + 1
    /\ UNCHANGED <<receiptCount, receiptStatus, pendingWork, receiptSender,
                   receiptAdmitted, receiptHubMarker, allowlistDeclared,
                   replayCount, runCount, runStatus, runFinalStatus,
                   decision, firstDecision, decisionCount, volatileDecision,
                   volatilePhase, wakeup, runDeadline, runStartupDeadline,
                   executionStatus, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Scheduler/dispatcher claim: gate rechecked in the claim transaction
   (active, hub.execute assumed encoded by Dispatchable, connected,
   generation match, features assumed recorded by server_info). *)
TryDispatchClaim ==
    /\ wakeup
    /\ runStatus \in {"accepted", "queued", "running"}
    /\ executionStatus = "absent"
    /\ Dispatchable
    /\ executionStatus' = "spawning"
    /\ startupDeadline' = Min2(now + STARTUP_TTL, TIME_MAX)
    /\ hardDeadline' = Min2(now + HARD_TTL, TIME_MAX)
    /\ runDeadline' = Max2(runDeadline, hardDeadline')
    /\ lastActivity' = now
    /\ idleArmed' = FALSE
    /\ idleDeadline' = 0
    /\ runStatus' = "running"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup,
                   runStartupDeadline, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent>>

(* Scoped token minted and lease persisted BEFORE the token can enter an
   agent environment (this modelled step always has GitHub permissions). *)
MintLease ==
    /\ executionStatus = "spawning"
    /\ ~daemonAgentExists
    /\ leaseState = "none"
    /\ leaseState' = "active"
    /\ leaseCreatedAt' = now
    /\ leaseExpires' = Min2(now + LEASE_TTL, TIME_MAX)
    /\ leaseAttempts' = 0
    /\ leaseNextAttempt' = 0
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, evictCount,
                   staleApplied, badRevokedCreate, badFinishOther,
                   leaseBeforeAgent, lastActivity>>

(* Persist the pending RPC row, then send the frame. The daemon receive
   is a separate step, so a crash/eviction between persist and send, a
   lost ack, a timeout resend and a reconnect resend are all modelled:
   every resend reuses the same idempotency key unless the flag is off. *)
SendCreate ==
    /\ executionStatus = "spawning"
    /\ ~hubAgentKnown
    /\ createRpcState \in {"none", "lost", "timed_out"}
    /\ Dispatchable
    /\ leaseState = "active"
    /\ sendSeq < 2
    /\ sendSeq' = sendSeq + 1
    /\ createKey' = KeyForSeq(sendSeq + 1)
    /\ createRpcState' = "sent"
    /\ createRpcGen' = daemonGen
    /\ createRpcDeadline' = Min2(now + RPC_TTL, TIME_MAX)
    /\ createRpcPersisted' = TRUE
    /\ wakeup' = FALSE
    /\ runStatus' = "running"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, daemonState, daemonConnected, daemonGen,
                   socketGen, watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseState,
                   leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Daemon receives create_agent and dedupes by idempotency key. Requires
   a live socket of the same generation and an active daemon: a revoked
   daemon's socket is closed 4403, so in-flight frames never arrive. *)
DaemonReceiveCreate ==
    /\ createRpcState = "sent"
    /\ daemonState = "active"
    /\ daemonConnected
    /\ socketGen = createRpcGen
    /\ daemonGen = createRpcGen
    /\ DaemonCreateApply
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseState,
                   leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, lastActivity>>

(* Broken-variant-only path: a revoked daemon receives create_agent. *)
DaemonReceiveCreateRevoked ==
    /\ ~CHECK_REVOKED_BEFORE_CREATE
    /\ daemonState = "revoked"
    /\ createRpcState = "sent"
    /\ badRevokedCreate' = TRUE
    /\ DaemonCreateApply
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseState,
                   leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badFinishOther, lastActivity>>

ReceiveCreateResponse ==
    /\ createRpcState = "sent"
    /\ daemonAgentExists
    /\ ~hubAgentKnown
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ createRpcGen = daemonGen
    /\ createRpcState' = "answered"
    /\ createRpcGen' = 0
    /\ createRpcDeadline' = 0
    /\ createKey' = "none"
    /\ hubAgentKnown' = TRUE
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* A frame from a stale socket generation. handleFrame drops it on the
   generation check before any state is touched; enabled only when that
   check is removed, in which case it wrongly advances the execution. *)
StaleCreateResponse(gen) ==
    /\ ~CHECK_GENERATION
    /\ createRpcState = "sent"
    /\ daemonAgentExists
    /\ ~hubAgentKnown
    /\ gen \in GENS
    /\ gen /= daemonGen
    /\ staleApplied' = TRUE
    /\ createRpcState' = "answered"
    /\ createRpcGen' = 0
    /\ createRpcDeadline' = 0
    /\ createKey' = "none"
    /\ hubAgentKnown' = TRUE
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, badRevokedCreate, badFinishOther,
                   leaseBeforeAgent, lastActivity>>

CreateRpcTimeout ==
    /\ createRpcState = "sent"
    /\ now >= createRpcDeadline
    /\ createRpcState' = "timed_out"
    /\ createRpcGen' = 0
    /\ createRpcDeadline' = 0
    /\ createKey' = "none"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Socket close (current generation): connected=0 and that generation's
   sent RPCs are marked lost. A superseded socket closing changes
   nothing, so Disconnect models only the current socket. *)
DisconnectDaemon ==
    /\ receiptCount >= 1
    /\ daemonConnected
    /\ daemonConnected' = FALSE
    /\ socketGen' = 0
    /\ createRpcState' =
         IF createRpcState = "sent" THEN "lost" ELSE createRpcState
    /\ createRpcGen' =
         IF createRpcState = "sent" THEN 0 ELSE createRpcGen
    /\ createRpcDeadline' =
         IF createRpcState = "sent" THEN 0 ELSE createRpcDeadline
    /\ createKey' =
         IF createRpcState = "sent" THEN "none" ELSE createKey
    /\ promptRpcState' =
         IF promptRpcState = "sent" THEN "lost" ELSE promptRpcState
    /\ promptRpcDeadline' =
         IF promptRpcState = "sent" THEN 0 ELSE promptRpcDeadline
    /\ currentPromptGen' =
         IF promptRpcState = "sent" THEN 0 ELSE currentPromptGen
    /\ watchPhase' = IF promptAcked THEN watchPhase ELSE "none"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createRpcPersisted, daemonState,
                   daemonGen, watchDoneGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Reconnect: acceptSession bumps the generation, marks previous sent
   RPCs lost at close already, and server_info makes the session ready;
   onConnected resubscribes live executions and resends spawning ones.
   Generation is capped at 2 to keep the model finite. *)
ReconnectDaemon ==
    /\ receiptCount >= 1
    /\ ~daemonConnected
    /\ daemonState = "active"
    /\ daemonGen < 2
    /\ daemonGen' = daemonGen + 1
    /\ socketGen' = daemonGen + 1
    /\ daemonConnected' = TRUE
    /\ watchPhase' = IF promptAcked THEN "watched" ELSE "none"
    /\ currentPromptGen' =
         IF promptAcked THEN currentPromptGen ELSE 0
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, watchDoneGen, promptRpcState,
                   promptRpcDeadline, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Revoke closes the socket 4403 and fences its sent RPCs to lost. With
   CHECK_REVOKED_BEFORE_CREATE off (broken variant) the fence is omitted:
   the already-sent create frame stays deliverable to the revoked daemon,
   which is exactly the failure DaemonReceiveCreateRevoked records. *)
RevokeDaemon ==
    /\ receiptCount >= 1
    /\ daemonState = "active"
    /\ daemonState' = "revoked"
    /\ daemonConnected' = FALSE
    /\ socketGen' = 0
    /\ createRpcState' =
         IF createRpcState = "sent" /\ CHECK_REVOKED_BEFORE_CREATE
         THEN "lost" ELSE createRpcState
    /\ createRpcGen' =
         IF createRpcState = "sent" /\ CHECK_REVOKED_BEFORE_CREATE
         THEN 0 ELSE createRpcGen
    /\ createRpcDeadline' =
         IF createRpcState = "sent" /\ CHECK_REVOKED_BEFORE_CREATE
         THEN 0 ELSE createRpcDeadline
    /\ createKey' =
         IF createRpcState = "sent" /\ CHECK_REVOKED_BEFORE_CREATE
         THEN "none" ELSE createKey
    /\ promptRpcState' =
         IF promptRpcState = "sent" THEN "lost" ELSE promptRpcState
    /\ promptRpcDeadline' =
         IF promptRpcState = "sent" THEN 0 ELSE promptRpcDeadline
    /\ currentPromptGen' =
         IF promptRpcState = "sent" THEN 0 ELSE currentPromptGen
    /\ watchPhase' = IF promptAcked THEN watchPhase ELSE "none"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createRpcPersisted, daemonGen,
                   watchDoneGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Watch sequence (rpc.ts continueWatch): fetch_agents once per session,
   timeline subscription, fetch_agent snapshot, and only then the prompt.
   Every step is a persisted pending RPC, answered on the current
   generation; a lost step restarts from its persisted phase. *)
SendFetchAgents ==
    /\ hubAgentKnown
    /\ executionStatus = "spawning"
    /\ watchPhase = "none"
    /\ watchDoneGen /= daemonGen
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ watchPhase' = "fetch_agents_sent"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

AnswerFetchAgents ==
    /\ watchPhase = "fetch_agents_sent"
    /\ daemonConnected
    /\ daemonState = "active"
    /\ socketGen = daemonGen
    /\ watchPhase' = "observe_done"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

SendTimeline ==
    /\ watchPhase = "observe_done"
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ watchPhase' = "timeline_sent"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

AnswerTimeline ==
    /\ watchPhase = "timeline_sent"
    /\ daemonConnected
    /\ daemonState = "active"
    /\ socketGen = daemonGen
    /\ watchPhase' = "subscribed"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

SendFetchAgent ==
    /\ watchPhase = "subscribed"
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ watchPhase' = "fetch_agent_sent"
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

AnswerFetchAgent ==
    /\ watchPhase = "fetch_agent_sent"
    /\ daemonConnected
    /\ daemonState = "active"
    /\ socketGen = daemonGen
    /\ watchPhase' = "watched"
    /\ watchDoneGen' = daemonGen
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   promptRpcState, promptRpcDeadline, currentPromptGen,
                   promptAcked, daemonPromptSeen, daemonPromptCount,
                   startupDeadline, hardDeadline, idleDeadline, idleArmed,
                   leaseState, leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* The prompt (messageId = executionId, daemon dedupes) is sent only
   after the watch completed for the current generation. *)
SendPrompt ==
    /\ hubAgentKnown
    /\ executionStatus = "spawning"
    /\ ~promptAcked
    /\ promptRpcState \in {"none", "lost", "timed_out"}
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ daemonGen > 0
    /\ (CHECK_PROMPT_AFTER_WATCH =>
          (watchPhase = "watched" /\ watchDoneGen = daemonGen))
    /\ promptRpcState' = "sent"
    /\ promptRpcDeadline' = Min2(now + RPC_TTL, TIME_MAX)
    /\ currentPromptGen' = daemonGen
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

DaemonReceivePrompt ==
    /\ promptRpcState = "sent"
    /\ daemonConnected
    /\ socketGen = currentPromptGen
    /\ currentPromptGen = daemonGen
    /\ IF ~daemonPromptSeen
       THEN /\ daemonPromptSeen' = TRUE
            /\ daemonPromptCount' = 1
       ELSE /\ daemonPromptSeen' = daemonPromptSeen
            /\ daemonPromptCount' = daemonPromptCount
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   startupDeadline, hardDeadline, idleDeadline, idleArmed,
                   leaseState, leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

ReceivePromptResponse ==
    /\ promptRpcState = "sent"
    /\ daemonPromptSeen
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ currentPromptGen = daemonGen
    /\ executionStatus = "spawning"
    /\ promptRpcState' = "answered"
    /\ promptRpcDeadline' = 0
    /\ promptAcked' = TRUE
    /\ executionStatus' = "running"
    /\ idleArmed' = FALSE
    /\ idleDeadline' = 0
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, currentPromptGen, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   leaseState, leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

PromptRpcTimeout ==
    /\ promptRpcState = "sent"
    /\ now >= promptRpcDeadline
    /\ promptRpcState' = "timed_out"
    /\ promptRpcDeadline' = 0
    /\ currentPromptGen' = 0
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Live agent updates on the current generation. A live idle starts a
   spawning execution and arms the idle deadline; running clears it. The
   pre-prompt fetch_agent snapshot is not live and changes none of this. *)
AgentRunningUpdate ==
    /\ executionStatus = "spawning"
    /\ hubAgentKnown
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ executionStatus' = "running"
    /\ idleArmed' = FALSE
    /\ idleDeadline' = 0
    /\ lastActivity' = now
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   leaseState, leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent>>

AgentIdleUpdate ==
    /\ executionStatus \in {"spawning", "running"}
    /\ hubAgentKnown
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ (executionStatus = "spawning"
        \/ idleDeadline /= Min2(now + IDLE_TTL, TIME_MAX))
    /\ executionStatus' = "running"
    /\ idleArmed' = TRUE
    /\ idleDeadline' = Min2(now + IDLE_TTL, TIME_MAX)
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   leaseState, leaseCreatedAt, leaseExpires, leaseAttempts,
                   leaseNextAttempt, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

StreamActivity ==
    /\ executionStatus = "running"
    /\ idleArmed
    /\ now < idleDeadline
    /\ idleDeadline /= Min2(now + IDLE_TTL, TIME_MAX)
    /\ idleDeadline' = Min2(now + IDLE_TTL, TIME_MAX)
    /\ lastActivity' = now
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent>>

(* MCP finish_execution: the completion token is derived from the secret
   bound to this executionId, so a token for another execution is useless.
   tokenGood TRUE stands for the bound token, FALSE for any other. *)
FinishExecution(tokenGood) ==
    /\ executionStatus \in {"spawning", "running"}
    /\ hubAgentKnown
    /\ (tokenGood \/ ~CHECK_COMPLETION_BINDING)
    /\ FinalizeNext("succeeded")
    /\ badFinishOther' = (badFinishOther \/ ~tokenGood)
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseCreatedAt,
                   leaseExpires, leaseAttempts, evictCount, staleApplied,
                   badRevokedCreate, leaseBeforeAgent, lastActivity>>

AgentErrorUpdate ==
    /\ executionStatus \in {"spawning", "running"}
    /\ hubAgentKnown
    /\ daemonConnected
    /\ socketGen = daemonGen
    /\ FinalizeNext("failed")
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseCreatedAt,
                   leaseExpires, leaseAttempts, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

ExpireStartupExecution ==
    /\ executionStatus = "spawning"
    /\ now >= startupDeadline
    /\ FinalizeNext("failed")
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseCreatedAt,
                   leaseExpires, leaseAttempts, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Issue #29: at the hard deadline an eligible execution is extended
   (hard deadline + HARD_TTL ticks, run deadline raised in the same
   step) instead of failed — repeatedly, no overall cap in the code;
   the model cap TIME_MAX bounds the state space and, with the
   hardDeadline < TIME_MAX guard, keeps extension progressing. *)
ExtendHardDeadline ==
    /\ CanExtend
    /\ hardDeadline' = Min2(now + HARD_TTL, TIME_MAX)
    /\ runDeadline' = Max2(runDeadline, hardDeadline')
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

ExpireHardDeadline ==
    /\ executionStatus \in {"spawning", "running"}
    /\ now >= hardDeadline
    /\ ~CanExtend
    /\ FinalizeNext("failed")
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseCreatedAt,
                   leaseExpires, leaseAttempts, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

ExpireIdleDeadline ==
    /\ executionStatus \in {"spawning", "running"}
    /\ idleArmed
    /\ now >= idleDeadline
    /\ FinalizeNext("failed")
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseCreatedAt,
                   leaseExpires, leaseAttempts, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Scheduler startup timeout for a run that never dispatched. *)
ExpireRunStartup ==
    /\ runStatus \in {"accepted", "queued"}
    /\ wakeup
    /\ executionStatus = "absent"
    /\ now >= runStartupDeadline
    /\ runStatus' = "timed_out"
    /\ runFinalStatus' = "timed_out"
    /\ wakeup' = FALSE
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   executionStatus, execFinalStatus, hubAgentKnown,
                   daemonAgentExists, daemonAgentCount, daemonSeenKeys,
                   sendSeq, createKey, createRpcState, createRpcGen,
                   createRpcDeadline, createRpcPersisted, daemonState,
                   daemonConnected, daemonGen, socketGen, watchPhase,
                   watchDoneGen, promptRpcState, promptRpcDeadline,
                   currentPromptGen, promptAcked, daemonPromptSeen,
                   daemonPromptCount, startupDeadline, hardDeadline,
                   idleDeadline, idleArmed, leaseState, leaseCreatedAt,
                   leaseExpires, leaseAttempts, leaseNextAttempt,
                   evictCount, staleApplied, badRevokedCreate,
                   badFinishOther, leaseBeforeAgent, lastActivity>>

(* Run deadline sweep: claim timed_out conditionally, fail live
   executions, delete the wakeup, release the lease. Issue #29: a run
   whose live execution can currently be extended is not timed out —
   ExtendHardDeadline (same shared predicate) raises the run deadline
   first, so sweep order does not matter. *)
ExpireRunDeadline ==
    /\ runStatus \in {"accepted", "queued", "running"}
    /\ now >= runDeadline
    /\ ~CanExtend
    /\ runStatus' = "timed_out"
    /\ runFinalStatus' = "timed_out"
    /\ wakeup' = FALSE
    /\ executionStatus' =
         IF executionStatus \in {"spawning", "running"} THEN "failed"
         ELSE executionStatus
    /\ execFinalStatus' =
         IF executionStatus \in {"spawning", "running"} THEN "failed"
         ELSE execFinalStatus
    /\ leaseState' = IF leaseState = "active" THEN "revoking" ELSE leaseState
    /\ leaseNextAttempt' =
         IF leaseState = "active" THEN now ELSE leaseNextAttempt
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, decision,
                   firstDecision, decisionCount, volatileDecision,
                   volatilePhase, runDeadline, runStartupDeadline,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, leaseCreatedAt,
                   leaseExpires, leaseAttempts, evictCount, staleApplied,
                   badRevokedCreate, badFinishOther, leaseBeforeAgent, lastActivity>>

(* Lease revocation: success or expiry deletes the row; failure backs
   off exponentially, capped, never past leaseExpires. Deleted rows are
   canonicalized to zero fields. *)
RevokeLeaseAttempt(success) ==
    /\ leaseState = "revoking"
    /\ leaseNextAttempt <= now
    /\ IF now >= leaseExpires \/ success
       THEN /\ leaseState' = "deleted"
            /\ leaseCreatedAt' = 0
            /\ leaseExpires' = 0
            /\ leaseAttempts' = 0
            /\ leaseNextAttempt' = 0
       ELSE /\ leaseState' = "revoking"
            /\ leaseAttempts' = Min2(leaseAttempts + 1, 2)
            /\ leaseNextAttempt' =
                 Min2(leaseExpires, now + Backoff(leaseAttempts + 1))
            /\ UNCHANGED <<leaseCreatedAt, leaseExpires>>
    /\ UNCHANGED <<now, receiptCount, receiptStatus, pendingWork,
                   receiptSender, receiptAdmitted, receiptHubMarker,
                   allowlistDeclared, replayCount, runCount, runStatus,
                   runFinalStatus, decision, firstDecision, decisionCount,
                   volatileDecision, volatilePhase, wakeup, runDeadline,
                   runStartupDeadline, executionStatus, execFinalStatus,
                   hubAgentKnown, daemonAgentExists, daemonAgentCount,
                   daemonSeenKeys, sendSeq, createKey, createRpcState,
                   createRpcGen, createRpcDeadline, createRpcPersisted,
                   daemonState, daemonConnected, daemonGen, socketGen,
                   watchPhase, watchDoneGen, promptRpcState,
                   promptRpcDeadline, currentPromptGen, promptAcked,
                   daemonPromptSeen, daemonPromptCount, startupDeadline,
                   hardDeadline, idleDeadline, idleArmed, evictCount,
                   staleApplied, badRevokedCreate, badFinishOther,
                   leaseBeforeAgent, lastActivity>>

RevokeLeaseAttemptAny == \E b \in BOOLEAN: RevokeLeaseAttempt(b)

Next ==
    \/ Tick
    \/ EvictDO
    \/ \E sd \in {"owner", "outsider"}, mk \in BOOLEAN:
         DeliverWebhook(sd, mk)
    \/ DuplicateWebhook
    \/ ReplayReceipt
    \/ BeginProcess
    \/ RouteStepAny
    \/ AcceptTransaction
    \/ TryDispatchClaim
    \/ MintLease
    \/ SendCreate
    \/ DaemonReceiveCreate
    \/ DaemonReceiveCreateRevoked
    \/ ReceiveCreateResponse
    \/ \E g \in GENS: StaleCreateResponse(g)
    \/ CreateRpcTimeout
    \/ DisconnectDaemon
    \/ ReconnectDaemon
    \/ RevokeDaemon
    \/ SendFetchAgents
    \/ AnswerFetchAgents
    \/ SendTimeline
    \/ AnswerTimeline
    \/ SendFetchAgent
    \/ AnswerFetchAgent
    \/ SendPrompt
    \/ DaemonReceivePrompt
    \/ ReceivePromptResponse
    \/ PromptRpcTimeout
    \/ AgentRunningUpdate
    \/ AgentIdleUpdate
    \/ StreamActivity
    \/ \E b \in BOOLEAN: FinishExecution(b)
    \/ AgentErrorUpdate
    \/ ExpireStartupExecution
    \/ ExtendHardDeadline
    \/ ExpireHardDeadline
    \/ ExpireIdleDeadline
    \/ ExpireRunStartup
    \/ ExpireRunDeadline
    \/ RevokeLeaseAttemptAny

(* Fairness assumptions, all instances of weak fairness on the alarm:
   time advances; due pending work is begun and routed and accepted;
   the run-deadline sweep and due hard-deadline extensions fire when
   due; lease revocation is attempted when due. This mirrors runDue
   (timers first) plus the cron fallback that re-arms the alarm. No
   fairness is assumed for daemon replies, agent progress or GitHub
   calls: deadlines alone force termination. *)
Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ WF_vars(Tick)
    /\ WF_vars(BeginProcess)
    /\ WF_vars(RouteStepAny)
    /\ WF_vars(AcceptTransaction)
    /\ WF_vars(ExtendHardDeadline)
    /\ WF_vars(ExpireRunDeadline)
    /\ WF_vars(RevokeLeaseAttemptAny)

TypeOK ==
    /\ now \in 0..TIME_MAX
    /\ receiptCount \in 0..2
    /\ receiptStatus \in {"absent", "received", "processed", "dropped"}
    /\ pendingWork \in BOOLEAN
    /\ receiptSender \in {"none", "owner", "outsider"}
    /\ receiptAdmitted \in BOOLEAN
    /\ receiptHubMarker \in BOOLEAN
    /\ allowlistDeclared \in BOOLEAN
    /\ replayCount \in 0..2
    /\ runCount \in 0..2
    /\ runStatus \in {"absent", "accepted", "queued", "running",
                     "succeeded", "failed", "timed_out", "rejected"}
    /\ runFinalStatus \in {"none", "succeeded", "failed", "timed_out",
                           "rejected"}
    /\ decision \in {"none", "linux", "win"}
    /\ firstDecision \in {"none", "linux", "win"}
    /\ decisionCount \in 0..2
    /\ volatileDecision \in {"none", "linux", "win"}
    /\ volatilePhase \in {"idle", "routing", "accepting"}
    /\ wakeup \in BOOLEAN
    /\ runDeadline \in 0..TIME_MAX
    /\ runStartupDeadline \in 0..TIME_MAX
    /\ executionStatus \in {"absent", "spawning", "running",
                            "succeeded", "failed"}
    /\ execFinalStatus \in {"none", "succeeded", "failed"}
    /\ hubAgentKnown \in BOOLEAN
    /\ daemonAgentExists \in BOOLEAN
    /\ daemonAgentCount \in 0..3
    /\ daemonSeenKeys \subseteq KEYS
    /\ sendSeq \in 0..3
    /\ createKey \in KEYS
    /\ createRpcState \in {"none", "sent", "answered", "timed_out", "lost"}
    /\ createRpcGen \in GENS
    /\ createRpcDeadline \in 0..TIME_MAX
    /\ createRpcPersisted \in BOOLEAN
    /\ daemonState \in {"active", "revoked"}
    /\ daemonConnected \in BOOLEAN
    /\ daemonGen \in GENS
    /\ socketGen \in GENS
    /\ watchPhase \in {"none", "fetch_agents_sent", "observe_done",
                       "timeline_sent", "subscribed", "fetch_agent_sent",
                       "watched"}
    /\ watchDoneGen \in GENS
    /\ promptRpcState \in {"none", "sent", "answered", "timed_out", "lost"}
    /\ promptRpcDeadline \in 0..TIME_MAX
    /\ currentPromptGen \in GENS
    /\ promptAcked \in BOOLEAN
    /\ daemonPromptSeen \in BOOLEAN
    /\ daemonPromptCount \in 0..2
    /\ startupDeadline \in 0..TIME_MAX
    /\ hardDeadline \in 0..TIME_MAX
    /\ idleDeadline \in 0..TIME_MAX
    /\ idleArmed \in BOOLEAN
    /\ leaseState \in {"none", "active", "revoking", "deleted"}
    /\ leaseCreatedAt \in 0..TIME_MAX
    /\ leaseExpires \in 0..TIME_MAX
    /\ leaseAttempts \in 0..3
    /\ leaseNextAttempt \in 0..TIME_MAX
    /\ evictCount \in 0..2
    /\ staleApplied \in BOOLEAN
    /\ badRevokedCreate \in BOOLEAN
    /\ badFinishOther \in BOOLEAN
    /\ leaseBeforeAgent \in BOOLEAN
    /\ lastActivity \in 0..TIME_MAX

(* Bounded fault model for the cfg CONSTRAINT: at most two simultaneous
   disturbances (eviction, replay, reconnect generation, resend, daemon
   revocation) per run. Every invariant is also violated by a single
   disturbance in its broken variant, so this pruning loses no
   counterexample shape, only unrelated fault combinations. *)
FaultBudget ==
    evictCount + replayCount + (daemonGen - 1) + sendSeq
    + (IF daemonState = "revoked" THEN 1 ELSE 0) <= 2

ReceiptAtMostOnce == receiptCount <= 1

RunAtMostOnce == runCount <= 1

AgentAtMostOncePerExecution == daemonAgentCount <= 1

RoutingImmutable ==
    /\ decisionCount <= 1
    /\ (decision = "none" \/ decision = firstDecision)

RoutingDecisionInCandidates ==
    decision = "none" \/ decision \in CANDIDATES

AllowlistDefaultDeny ==
    runCount >= 1 => SemanticallyAdmitted

StaleGenerationNeverApplies == ~staleApplied

RevokedDaemonNeverReceivesCreate == ~badRevokedCreate

CompletionTokenBinding == ~badFinishOther

PromptOnlyAfterWatch ==
    currentPromptGen = 0 \/ currentPromptGen = watchDoneGen

PromptEffectAtMostOnce == daemonPromptCount <= 1

RpcPersistedBeforeAgent ==
    ~daemonAgentExists \/ createRpcPersisted

LeaseBeforeAgent ==
    ~daemonAgentExists \/ leaseBeforeAgent

LeaseBounded ==
    /\ leaseState = "none"
       \/ leaseExpires <= leaseCreatedAt + LEASE_TTL
    /\ leaseAttempts <= 3
    /\ leaseNextAttempt <= TIME_MAX

TerminalExecutionStable ==
    execFinalStatus = "none" \/ executionStatus = execFinalStatus

TerminalRunStable ==
    runFinalStatus = "none" \/ runStatus = runFinalStatus

WakeupConsistent ==
    runFinalStatus = "none" \/ ~wakeup

AcceptedRunEventuallyTerminal ==
    (runStatus = "accepted") ~>
      (runStatus \in {"succeeded", "failed", "timed_out", "rejected"})

RunningExecutionEventuallyTerminal ==
    (executionStatus \in {"spawning", "running"}) ~>
      (executionStatus \in {"succeeded", "failed"})

LeaseEventuallyDeleted ==
    (leaseState = "revoking") ~> (leaseState = "deleted")

ReceiptEventuallyProcessed ==
    pendingWork ~> (~pendingWork /\ receiptStatus /= "received")

=============================================================================
