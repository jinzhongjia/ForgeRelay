------------------------------- MODULE AlarmDedupe -------------------------------
(* L2 state-machine model of HubDO alarm write dedupe, matched to:
     src/hub/alarm-dedupe.ts (the pure skip/write decision) and
     src/hub/durable-object.ts (tri-state memory, getAlarm read-back,
     invalidation on alarm(), serialized writes, unknown-on-failure).

   Abstract scaling: one tick represents the 50 ms arming floor. Times are
   integer ticks, bounded by TIME_MAX; NONE is the absence of an alarm or
   scheduled work. `next` is the abstract result of nextAlarmAt(). It may
   change arbitrarily only through a bounded number of entry-point events;
   FrameNoChange models the common agent_stream frame that leaves it fixed.

   Arm is atomic in this model because the implementation serializes alarm
   writes through alarmWriteQueue, and Cloudflare input gates prevent other
   DO events from interleaving inside storage operations. A later entry
   point can still set needsArm again immediately after an Arm completes;
   that ordering is represented explicitly.

   Checker flags in the correct cfg are TRUE. Broken cfgs flip exactly one:
   INVALIDATE_ON_ALARM, CHECK_SKIP_CONDITION, TRACK_WRITE_FAILURE or
   HONOR_SKIP. *)

EXTENDS Integers

CONSTANTS
    TIME_MAX, CLAMP, MAX_CHANGES, MAX_FAULTS, MAX_EVICTIONS, WRITE_CAP,
    INVALIDATE_ON_ALARM, CHECK_SKIP_CONDITION, TRACK_WRITE_FAILURE,
    HONOR_SKIP

NONE == -1
Times == 0..(TIME_MAX + 2)
TimesOrNone == {NONE} \cup Times
UnknownMemory == [state |-> "unknown", at |-> 0]
MemoryValues ==
    [state: {"unknown", "none"}, at: {0}]
    \cup [state: {"set"}, at: Times]

VARIABLES now, next, actual, memory, needsArm, unrecoveredFailure,
           changes, faults, evictions, stable, writeCount, stableWriteCount

vars == <<now, next, actual, memory, needsArm, unrecoveredFailure,
          changes, faults, evictions, stable, writeCount, stableWriteCount>>

MemoryFor(alarm) ==
    IF alarm = NONE
    THEN [state |-> "none", at |-> 0]
    ELSE [state |-> "set", at |-> alarm]

Max2(a, b) == IF a < b THEN b ELSE a

TargetAt(nw, nx) == Max2(nx, nw + CLAMP)

CoversFor(nw, nx, alarm) ==
    IF nx = NONE
    THEN alarm = NONE
    ELSE alarm /= NONE /\ alarm <= TargetAt(nw, nx)

CorrectSetSkip(mem, nw, nx) ==
    \/ mem["at"] = TargetAt(nw, nx)
    \/ /\ nx <= nw + CLAMP
       /\ mem["at"] <= TargetAt(nw, nx)

SkipFor(mem, nw, nx) ==
    IF ~HONOR_SKIP THEN FALSE
    ELSE IF nx = NONE THEN mem["state"] = "none"
    ELSE mem["state"] = "set" /\
         (~CHECK_SKIP_CONDITION \/ CorrectSetSkip(mem, nw, nx))

ReadMemory ==
    IF memory["state"] = "unknown" THEN MemoryFor(actual) ELSE memory

DesiredActual ==
    IF next = NONE THEN NONE ELSE TargetAt(now, next)

SkipDecision ==
    SkipFor(ReadMemory, now, next)

Init ==
    /\ now = 0
    /\ next \in TimesOrNone
    /\ actual \in TimesOrNone
    /\ memory = UnknownMemory
    /\ needsArm = TRUE
    /\ unrecoveredFailure = FALSE
    /\ changes = 0
    /\ faults = 0
    /\ evictions = 0
    /\ stable = FALSE
    /\ writeCount = 0
    /\ stableWriteCount = 0

(* A known-covered state can skip the write. If memory was unknown, the
   getAlarm() read-back is still part of the arm operation and becomes the
   new memory. A skip after a partially applied failed write also confirms
   that storage is already correct, clearing unrecoveredFailure. *)
ArmSkip ==
    /\ needsArm
    /\ SkipDecision
    /\ memory' = ReadMemory
    /\ needsArm' = FALSE
    /\ unrecoveredFailure' = FALSE
    /\ UNCHANGED <<now, next, actual, changes, faults, evictions, stable,
                   writeCount, stableWriteCount>>

ArmWriteSuccess ==
    /\ needsArm
    /\ ~SkipDecision
    /\ writeCount < WRITE_CAP
    /\ actual' = DesiredActual
    /\ memory' = MemoryFor(DesiredActual)
    /\ needsArm' = FALSE
    /\ unrecoveredFailure' = FALSE
    /\ writeCount' = writeCount + 1
    /\ stableWriteCount' = IF stable THEN stableWriteCount + 1 ELSE stableWriteCount
    /\ UNCHANGED <<now, next, changes, faults, evictions, stable>>

(* A throwing write is ambiguous: it may or may not have been applied. The
   implementation therefore never retains a concrete memory after failure;
   it records unknown and lets the next arm read back or retry. In the
   broken variant the stale pre-write memory is kept, which is unsafe when
   applied = TRUE. Failures are outside the stable regime used for the
   write-minimization invariant. *)
ArmWriteFailure ==
    /\ needsArm
    /\ ~SkipDecision
    /\ ~stable
    /\ faults < MAX_FAULTS
    /\ writeCount < WRITE_CAP
    /\ \E applied \in BOOLEAN:
        /\ actual' = IF applied THEN DesiredActual ELSE actual
        /\ memory' = IF TRACK_WRITE_FAILURE THEN UnknownMemory ELSE ReadMemory
    /\ needsArm' = FALSE
    /\ unrecoveredFailure' = TRUE
    /\ faults' = faults + 1
    /\ writeCount' = writeCount + 1
    /\ stableWriteCount' = IF stable THEN stableWriteCount + 1 ELSE stableWriteCount
    /\ UNCHANGED <<now, next, changes, evictions, stable>>

(* Any entry point whose work does not change nextAlarmAt(): daemon stream
   frames are the hot case. It only schedules the mandatory final arm. *)
FrameNoChange ==
    /\ needsArm' = TRUE
    /\ UNCHANGED <<now, next, actual, memory, unrecoveredFailure, changes,
                   faults, evictions, stable, writeCount, stableWriteCount>>

(* An entry point that changes the earliest desired time (new earlier work,
   delayed work, or deletion of all work), then reaches its finally-arm. *)
FrameChange ==
    /\ ~stable
    /\ changes < MAX_CHANGES
    /\ \E newNext \in TimesOrNone:
        /\ newNext /= next
        /\ next' = newNext
    /\ changes' = changes + 1
    /\ needsArm' = TRUE
    /\ UNCHANGED <<now, actual, memory, unrecoveredFailure, faults,
                   evictions, stable, writeCount, stableWriteCount>>

(* The runtime consumes a non-repeating alarm before invoking alarm(). The
   correct implementation invalidates memory before every other alarm()
   statement, including the migration-gate throw path. *)
AlarmFire ==
    /\ actual /= NONE
    /\ actual <= now
    /\ ~stable
    /\ actual' = NONE
    /\ memory' = IF INVALIDATE_ON_ALARM THEN UnknownMemory ELSE memory
    /\ needsArm' = TRUE
    /\ UNCHANGED <<now, next, unrecoveredFailure, changes, faults,
                   evictions, stable, writeCount, stableWriteCount>>

(* DO eviction/reconstruction loses volatile memory but not storage. The
   constructor arm then reads getAlarm() instead of assuming either none
   or a particular existing alarm. *)
EvictDO ==
    /\ ~stable
    /\ evictions < MAX_EVICTIONS
    /\ memory' = UnknownMemory
    /\ evictions' = evictions + 1
    /\ needsArm' = TRUE
    /\ UNCHANGED <<now, next, actual, unrecoveredFailure, changes, faults,
                   stable, writeCount, stableWriteCount>>

Tick ==
    /\ now < TIME_MAX
    /\ now' = now + 1
    /\ UNCHANGED <<next, actual, memory, needsArm, unrecoveredFailure,
                   changes, faults, evictions, stable, writeCount,
                   stableWriteCount>>

(* Stable means no further schedule mutations, evictions, write failures or
   alarm firings. It is the regime of the 100-identical-frames acceptance
   test; time itself may still advance, exercising the moving now+clamp
   target for already-due work. *)
EnterStable ==
    /\ ~stable
    /\ stable' = TRUE
    /\ stableWriteCount' = 0
    /\ UNCHANGED <<now, next, actual, memory, needsArm, unrecoveredFailure,
                   changes, faults, evictions, writeCount>>

Next ==
    \/ ArmSkip
    \/ ArmWriteSuccess
    \/ ArmWriteFailure
    \/ FrameNoChange
    \/ FrameChange
    \/ AlarmFire
    \/ EvictDO
    \/ Tick
    \/ EnterStable

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ now \in Times
    /\ next \in TimesOrNone
    /\ actual \in TimesOrNone
    /\ memory \in MemoryValues
    /\ needsArm \in BOOLEAN
    /\ unrecoveredFailure \in BOOLEAN
    /\ changes \in 0..MAX_CHANGES
    /\ faults \in 0..MAX_FAULTS
    /\ evictions \in 0..MAX_EVICTIONS
    /\ stable \in BOOLEAN
    /\ writeCount \in 0..WRITE_CAP
    /\ stableWriteCount \in 0..WRITE_CAP

(* The central memory discipline: a concrete memory is an exact mirror of
   storage. Unknown is always safe because it never authorizes a skip. *)
MemoryAccurate ==
    memory["state"] = "unknown" \/ memory = MemoryFor(actual)

(* Decision soundness: whenever the pure decision would skip in the current
   state, the real storage alarm already covers the desired target. For a
   future target this is usually equality; for due/clamped work an earlier
   pending alarm is sufficient and therefore never gets pushed later. *)
SkipDecisionSound ==
    SkipFor(memory, now, next) => CoversFor(now, next, actual)

(* Every entry point arms before it is considered settled. Excluding an
   unrecovered storage failure, a settled state always has either no work
   and no alarm, or an alarm no later than the required target. This is the
   no-missed-alarm safety property. *)
SettledCoverage ==
    (~needsArm /\ ~unrecoveredFailure) => CoversFor(now, next, actual)

FailureStateUnknown ==
    unrecoveredFailure => memory["state"] = "unknown"

(* Write minimization in a stable regime. One write may be necessary to
   converge after the last disturbance; after that exact-target and
   moving-clamp skips are inductive, so repeated no-change frames cannot
   keep producing setAlarm() writes. *)
StableWritesBounded ==
    stable => stableWriteCount <= 1

=============================================================================
