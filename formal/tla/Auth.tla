------------------------------- MODULE Auth -------------------------------
(* L2 state-machine model of ForgeRelay authentication (docs/auth-plan.md).
   Abstracts away cryptography (password/TOTP/recovery values are presented
   as abstract correct/wrong/counter/code choices) and keeps the state
   predicates the code actually enforces:
     setup single-shot + break-glass (src/auth/setup.ts, panel/api/auth.ts),
     password -> MFA challenge -> session (two slots for the two-session
     cases), TOTP counter replay (verifyTotpCode: window +-1 and
     counter > totp_last_counter), single-use recovery codes
     (consumeRecoveryCode), lockout doubling capped (lockDurationMs),
     sessions idle/absolute expiry + revoke + password-change revokes
     others (src/auth/sessions.ts), API keys debug:read-only
     (src/auth/apikeys.ts; router enforcement modelled as the
     ALLOW_APIKEY_MUTATION / CHECK_APIKEY_VALIDITY attacker actions).

   Bounds are cfg constants (abstract tick = one lockout base unit;
   thresholds scaled down: LOCK_THRESHOLD 3 ~ code 10, MFA_MAX_ATTEMPTS 2
   ~ code 5; see Auth.cfg). Checker flags (CHECK_x) are TRUE in the real
   model; setting one FALSE in a broken .cfg removes exactly that check. *)

EXTENDS Naturals, FiniteSets

CONSTANTS
    TIME_MAX, LOCK_THRESHOLD, LOCK_BASE, LOCK_MAX,
    MFA_TTL, MFA_MAX_ATTEMPTS, SESSION_IDLE, SESSION_ABSOLUTE, SETUP_TTL,
    APIKEY_TTL,
    CHECK_TOTP_REPLAY, CHECK_RECOVERY_SINGLE_USE, CHECK_SETUP_SINGLETON,
    CHECK_SESSION_VALIDITY, CHECK_APIKEY_VALIDITY, ALLOW_APIKEY_MUTATION

SID == {"s1", "s2"}
COUNTERS == {1, 2, 3}
RECOVERY == {"r1", "r2"}

Min2(a, b) == IF a < b THEN a ELSE b

VARIABLES now, accountExists, setupTokenSet, pendingSetup, pendingExp,
           setupsSinceReset, totpNow, totpLast, totpAcceptCount,
           recoveryUsed, recoveryAcceptCount, failedLogins, lockedUntil,
           lockSetAt, lastLockDuration, challengeState, challengeExp,
           challengeAttempts, challengeSeq, challengePasswordOk,
           sessState, sessAbsExp, sessIdleExp, sessLastSeen, sessPwdOk,
           sessMfa, sessChallengeSeq, apiKeyState, apiKeyExp, apiKeyScope,
           badSessionAuth, badApiKeyAuth, badApiKeyMutation

vars == <<now, accountExists, setupTokenSet, pendingSetup, pendingExp,
           setupsSinceReset, totpNow, totpLast, totpAcceptCount,
           recoveryUsed, recoveryAcceptCount, failedLogins, lockedUntil,
           lockSetAt, lastLockDuration, challengeState, challengeExp,
           challengeAttempts, challengeSeq, challengePasswordOk,
           sessState, sessAbsExp, sessIdleExp, sessLastSeen, sessPwdOk,
           sessMfa, sessChallengeSeq, apiKeyState, apiKeyExp, apiKeyScope,
           badSessionAuth, badApiKeyAuth, badApiKeyMutation>>

ZeroTotpCounts == [c \in COUNTERS |-> 0]
ZeroRecoveryCounts == [r \in RECOVERY |-> 0]
ZeroTimeFn == [s \in SID |-> 0]

IsLocked == lockedUntil > now
WindowContains(c) == c = totpNow \/ c + 1 = totpNow \/ totpNow + 1 = c
TotpAcceptable(c) ==
    WindowContains(c) /\ ((~CHECK_TOTP_REPLAY) \/ c > totpLast)
ValidSession(s) ==
    sessState[s] = "active" /\ now < sessAbsExp[s] /\ now < sessIdleExp[s]
ValidApiKey ==
    apiKeyState = "active" /\ apiKeyScope = "debug:read" /\ now < apiKeyExp
SlotReusable(s) == ~ValidSession(s)
AbsExpNow == Min2(now + SESSION_ABSOLUTE, TIME_MAX)
IdleExpNow == Min2(Min2(now + SESSION_IDLE, TIME_MAX), AbsExpNow)

LockDurationFor(f) ==
    IF f < LOCK_THRESHOLD THEN 0
    ELSE LET d == LOCK_BASE * (2 ^ (f - LOCK_THRESHOLD))
         IN IF d < LOCK_MAX THEN d ELSE LOCK_MAX
NextFailedValue ==
    IF failedLogins < LOCK_THRESHOLD + 2 THEN failedLogins + 1 ELSE failedLogins
DurNext == LockDurationFor(NextFailedValue)
(* Inactive lock fields are canonicalized to 0 (a past locked_until is
   indistinguishable from NULL to isAccountLocked); this only collapses
   equivalent states, it does not change any guard. *)
FailureNext ==
    /\ failedLogins' = NextFailedValue
    /\ lockedUntil' = IF DurNext > 0 THEN Min2(now + DurNext, TIME_MAX)
                      ELSE 0
    /\ lockSetAt' = IF DurNext > 0 THEN now ELSE 0
    /\ lastLockDuration' = DurNext
ResetFailuresNext ==
    /\ failedLogins' = 0
    /\ lockedUntil' = 0
    /\ lockSetAt' = 0
    /\ lastLockDuration' = 0

TotpAcceptNext(c) ==
    /\ totpLast' = c
    /\ totpAcceptCount' =
         [cc \in COUNTERS |->
            IF cc = c THEN (IF totpAcceptCount[cc] < 2 THEN totpAcceptCount[cc] + 1 ELSE 2)
            ELSE totpAcceptCount[cc]]

CreateSessionNext(s, mfaKind, pwdOk, chalSeq) ==
    /\ sessState' = [t \in SID |-> IF t = s THEN "active" ELSE sessState[t]]
    /\ sessAbsExp' = [t \in SID |-> IF t = s THEN AbsExpNow ELSE sessAbsExp[t]]
    /\ sessIdleExp' = [t \in SID |-> IF t = s THEN IdleExpNow ELSE sessIdleExp[t]]
    /\ sessLastSeen' = [t \in SID |-> IF t = s THEN now ELSE sessLastSeen[t]]
    /\ sessPwdOk' = [t \in SID |-> IF t = s THEN pwdOk ELSE sessPwdOk[t]]
    /\ sessMfa' = [t \in SID |-> IF t = s THEN mfaKind ELSE sessMfa[t]]
    /\ sessChallengeSeq' =
         [t \in SID |-> IF t = s THEN chalSeq ELSE sessChallengeSeq[t]]

(* Canonicalize a revoked slot's fields to zero-values (state remains
   "revoked", so reuse-of-revoked is still modelled; only irrelevant
   retained history is collapsed). *)
RevokeSlotFn(fn, s, zeroVal) ==
    [t \in SID |-> IF t = s THEN zeroVal ELSE fn[t]]
RevokeOtherSlotsFn(fn, s, zeroVal) ==
    [t \in SID |->
       IF t /= s /\ sessState[t] = "active" THEN zeroVal ELSE fn[t]]

Init ==
    /\ now = 0
    /\ accountExists = FALSE
    /\ setupTokenSet \in {TRUE, FALSE}
    /\ pendingSetup = FALSE
    /\ pendingExp = 0
    /\ setupsSinceReset = 0
    /\ totpNow = 1
    /\ totpLast = 0
    /\ totpAcceptCount = ZeroTotpCounts
    /\ recoveryUsed = {}
    /\ recoveryAcceptCount = ZeroRecoveryCounts
    /\ failedLogins = 0
    /\ lockedUntil = 0
    /\ lockSetAt = 0
    /\ lastLockDuration = 0
    /\ challengeState = "none"
    /\ challengeExp = 0
    /\ challengeAttempts = 0
    /\ challengeSeq = 0
    /\ challengePasswordOk = FALSE
    /\ sessState = [s \in SID |-> "absent"]
    /\ sessAbsExp = ZeroTimeFn
    /\ sessIdleExp = ZeroTimeFn
    /\ sessLastSeen = ZeroTimeFn
    /\ sessPwdOk = [s \in SID |-> FALSE]
    /\ sessMfa = [s \in SID |-> "none"]
    /\ sessChallengeSeq = [s \in SID |-> 0]
    /\ apiKeyState = "absent"
    /\ apiKeyExp = 0
    /\ apiKeyScope = "none"
    /\ badSessionAuth = FALSE
    /\ badApiKeyAuth = FALSE
    /\ badApiKeyMutation = FALSE

(* Operator configures / removes the SETUP_TOKEN secret (Cloudflare secret,
   checklist: remove after setup). Break-glass and setup both need it. *)
SetSetupToken ==
    /\ ~setupTokenSet
    /\ setupTokenSet' = TRUE
    /\ UNCHANGED <<now, accountExists, pendingSetup, pendingExp,
                   setupsSinceReset, totpNow, totpLast, totpAcceptCount,
                   recoveryUsed, recoveryAcceptCount, failedLogins,
                   lockedUntil, lockSetAt, lastLockDuration, challengeState,
                   challengeExp, challengeAttempts, challengeSeq,
                   challengePasswordOk, sessState, sessAbsExp, sessIdleExp,
                   sessLastSeen, sessPwdOk, sessMfa, sessChallengeSeq,
                   apiKeyState, apiKeyExp, apiKeyScope, badSessionAuth,
                   badApiKeyAuth, badApiKeyMutation>>

ClearSetupToken ==
    /\ setupTokenSet
    /\ setupTokenSet' = FALSE
    /\ UNCHANGED <<now, accountExists, pendingSetup, pendingExp,
                   setupsSinceReset, totpNow, totpLast, totpAcceptCount,
                   recoveryUsed, recoveryAcceptCount, failedLogins,
                   lockedUntil, lockSetAt, lastLockDuration, challengeState,
                   challengeExp, challengeAttempts, challengeSeq,
                   challengePasswordOk, sessState, sessAbsExp, sessIdleExp,
                   sessLastSeen, sessPwdOk, sessMfa, sessChallengeSeq,
                   apiKeyState, apiKeyExp, apiKeyScope, badSessionAuth,
                   badApiKeyAuth, badApiKeyMutation>>

(* POST setup/start: correct token + policy-ok password opens the 10-min
   pending row. Wrong guesses cause no state change (audit only) and are
   omitted. Singleton row: overwritten only once expired. *)
SetupStart(tokenCorrect, passwordOk) ==
    /\ setupTokenSet
    /\ now < TIME_MAX
    /\ tokenCorrect
    /\ passwordOk
    /\ (~CHECK_SETUP_SINGLETON \/ ~accountExists)
    /\ (~pendingSetup \/ now >= pendingExp)
    /\ pendingSetup' = TRUE
    /\ pendingExp' = Min2(now + SETUP_TTL, TIME_MAX)
    /\ UNCHANGED <<now, accountExists, setupTokenSet, setupsSinceReset,
                   totpNow, totpLast, totpAcceptCount, recoveryUsed,
                   recoveryAcceptCount, failedLogins, lockedUntil, lockSetAt,
                   lastLockDuration, challengeState, challengeExp,
                   challengeAttempts, challengeSeq, challengePasswordOk,
                   sessState, sessAbsExp, sessIdleExp, sessLastSeen,
                   sessPwdOk, sessMfa, sessChallengeSeq, apiKeyState,
                   apiKeyExp, apiKeyScope, badSessionAuth, badApiKeyAuth,
                   badApiKeyMutation>>

(* POST setup/finish: verifies TOTP against the pending secret with
   lastCounter = null (panel/api/auth.ts), creates the account (password
   from the pending row), issues fresh recovery codes, starts a session. *)
SetupFinish(c, s) ==
    /\ pendingSetup
    /\ now < pendingExp
    /\ (~CHECK_SETUP_SINGLETON \/ ~accountExists)
    /\ c \in COUNTERS
    /\ WindowContains(c)
    /\ s \in SID
    /\ SlotReusable(s)
    /\ accountExists' = TRUE
    /\ setupsSinceReset' =
         IF setupsSinceReset < 2 THEN setupsSinceReset + 1 ELSE 2
    /\ pendingSetup' = FALSE
    /\ totpLast' = c
    /\ totpAcceptCount' =
         [cc \in COUNTERS |->
            IF cc = c THEN (IF totpAcceptCount[cc] < 2 THEN totpAcceptCount[cc] + 1 ELSE 2)
            ELSE totpAcceptCount[cc]]
    /\ recoveryUsed' = {}
    /\ recoveryAcceptCount' = ZeroRecoveryCounts
    /\ failedLogins' = 0
    /\ lockedUntil' = 0
    /\ lockSetAt' = 0
    /\ lastLockDuration' = 0
    /\ challengeState' = "none"
    /\ challengeExp' = 0
    /\ challengeAttempts' = 0
    /\ challengePasswordOk' = FALSE
    /\ pendingExp' = 0
    /\ CreateSessionNext(s, "totp", TRUE, challengeSeq)
    /\ UNCHANGED <<now, setupTokenSet, totpNow, challengeSeq,
                   apiKeyState, apiKeyExp, apiKeyScope, badSessionAuth,
                   badApiKeyAuth, badApiKeyMutation>>

(* POST login: wrong guess = attacker password guess (failure counted,
   generic error, no challenge). Correct = challenge created, failures
   reset (auth.ts handleLogin). While locked: 429, no state change.
   challengeSeq cap 2 bounds session-fixation exploration. *)
LoginPassword(correct) ==
    /\ accountExists
    /\ ~IsLocked
    /\ IF correct
       THEN /\ challengeSeq < 2
            /\ now < TIME_MAX
            /\ challengeState' = "pending"
            /\ challengeExp' = Min2(now + MFA_TTL, TIME_MAX)
            /\ challengeAttempts' = 0
            /\ challengeSeq' = challengeSeq + 1
            /\ challengePasswordOk' = TRUE
            /\ ResetFailuresNext
            /\ UNCHANGED <<setupTokenSet, pendingSetup, pendingExp,
                           setupsSinceReset, totpNow, totpLast,
                           totpAcceptCount, recoveryUsed,
                           recoveryAcceptCount, sessState, sessAbsExp,
                           sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                           sessChallengeSeq, apiKeyState, apiKeyExp,
                           apiKeyScope, badSessionAuth, badApiKeyAuth,
                           badApiKeyMutation>>
       ELSE /\ FailureNext
            /\ UNCHANGED <<setupTokenSet, pendingSetup, pendingExp,
                           setupsSinceReset, totpNow, totpLast,
                           totpAcceptCount, recoveryUsed,
                           recoveryAcceptCount, challengeState, challengeExp,
                           challengeAttempts, challengeSeq,
                           challengePasswordOk, sessState, sessAbsExp,
                           sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                           sessChallengeSeq, apiKeyState, apiKeyExp,
                           apiKeyScope, badSessionAuth, badApiKeyAuth,
                           badApiKeyMutation>>
    /\ UNCHANGED <<now, accountExists>>

MfaFailNext ==
    /\ challengeAttempts' =
         IF challengeAttempts + 1 < MFA_MAX_ATTEMPTS THEN challengeAttempts + 1
         ELSE 0
    /\ challengeState' =
         IF challengeAttempts + 1 >= MFA_MAX_ATTEMPTS THEN "none" ELSE "pending"
    /\ challengeExp' =
         IF challengeAttempts + 1 >= MFA_MAX_ATTEMPTS THEN 0 ELSE challengeExp
    /\ challengePasswordOk' =
         IF challengeAttempts + 1 >= MFA_MAX_ATTEMPTS THEN FALSE
         ELSE challengePasswordOk

(* POST mfa with a TOTP code: accepted only inside +-1 window and, unless
   the replay check is removed, counter > totp_last_counter. Replays and
   wrong codes count against the challenge (max attempts, then deleted)
   and the account lockout counter. Success consumes the challenge and
   always creates a brand-new session (fixation resistance). *)
MfaTotp(c, s) ==
    /\ accountExists
    /\ challengeState = "pending"
    /\ now < challengeExp
    /\ ~IsLocked
    /\ c \in COUNTERS
    /\ s \in SID
    /\ SlotReusable(s)
    /\ IF TotpAcceptable(c)
       THEN /\ TotpAcceptNext(c)
            /\ challengeState' = "none"
            /\ challengeAttempts' = 0
            /\ challengeExp' = 0
            /\ challengePasswordOk' = FALSE
            /\ CreateSessionNext(s, "totp", challengePasswordOk, challengeSeq)
            /\ ResetFailuresNext
            /\ UNCHANGED <<setupTokenSet, pendingSetup, pendingExp,
                           setupsSinceReset, totpNow, recoveryUsed,
                           recoveryAcceptCount, apiKeyState, apiKeyExp,
                           apiKeyScope, badSessionAuth, badApiKeyAuth,
                           badApiKeyMutation>>
       ELSE /\ MfaFailNext
            /\ FailureNext
            /\ UNCHANGED <<setupTokenSet, pendingSetup, pendingExp,
                           setupsSinceReset, totpNow, totpLast,
                           totpAcceptCount, recoveryUsed,
                           recoveryAcceptCount, sessState, sessAbsExp,
                           sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                           sessChallengeSeq, apiKeyState, apiKeyExp,
                           apiKeyScope, badSessionAuth, badApiKeyAuth,
                           badApiKeyMutation>>
    /\ UNCHANGED <<now, accountExists, challengeSeq>>

(* POST mfa with a recovery code: single use unless the check is removed.
   Reuse attempts count as MFA + account failures like a bad TOTP. *)
MfaRecovery(r, s) ==
    /\ accountExists
    /\ challengeState = "pending"
    /\ now < challengeExp
    /\ ~IsLocked
    /\ r \in RECOVERY
    /\ s \in SID
    /\ SlotReusable(s)
    /\ IF (r \notin recoveryUsed \/ ~CHECK_RECOVERY_SINGLE_USE)
       THEN /\ recoveryUsed' = recoveryUsed \cup {r}
            /\ recoveryAcceptCount' =
                 [rr \in RECOVERY |->
                    IF rr = r THEN (IF recoveryAcceptCount[rr] < 2
                                    THEN recoveryAcceptCount[rr] + 1 ELSE 2)
                    ELSE recoveryAcceptCount[rr]]
            /\ challengeState' = "none"
            /\ challengeAttempts' = 0
            /\ challengeExp' = 0
            /\ challengePasswordOk' = FALSE
            /\ CreateSessionNext(s, "recovery", challengePasswordOk, challengeSeq)
            /\ ResetFailuresNext
            /\ UNCHANGED <<setupTokenSet, pendingSetup, pendingExp,
                           setupsSinceReset, totpNow, totpLast,
                           totpAcceptCount, apiKeyState, apiKeyExp,
                           apiKeyScope, badSessionAuth, badApiKeyAuth,
                           badApiKeyMutation>>
       ELSE /\ MfaFailNext
            /\ FailureNext
            /\ UNCHANGED <<setupTokenSet, pendingSetup, pendingExp,
                           setupsSinceReset, totpNow, totpLast,
                           totpAcceptCount, recoveryUsed,
                           recoveryAcceptCount, sessState, sessAbsExp,
                           sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                           sessChallengeSeq, apiKeyState, apiKeyExp,
                           apiKeyScope, badSessionAuth, badApiKeyAuth,
                           badApiKeyMutation>>
    /\ UNCHANGED <<now, accountExists, challengeSeq>>

(* Time; lazy expiry of the pending-setup row and MFA challenge mirrors
   getPendingSetup / getMfaChallengeByToken deleting expired rows on
   lookup. totpNow saturates at 3 (abstract 30 s steps). Session expiry
   itself is derived by comparison (isSessionRowValid), no row change. *)
Tick ==
    /\ now < TIME_MAX
    /\ now' = now + 1
    /\ totpNow' = IF totpNow < 3 THEN totpNow + 1 ELSE 3
    /\ pendingSetup' =
         IF pendingSetup /\ now + 1 >= pendingExp THEN FALSE ELSE pendingSetup
    /\ pendingExp' =
         IF pendingSetup /\ now + 1 >= pendingExp THEN 0 ELSE pendingExp
    /\ challengeState' =
         IF challengeState = "pending" /\ now + 1 >= challengeExp
         THEN "none" ELSE challengeState
    /\ challengeExp' =
         IF challengeState = "pending" /\ now + 1 >= challengeExp
         THEN 0 ELSE challengeExp
    /\ challengeAttempts' =
         IF challengeState = "pending" /\ now + 1 >= challengeExp
         THEN 0 ELSE challengeAttempts
    /\ challengePasswordOk' =
         IF challengeState = "pending" /\ now + 1 >= challengeExp
         THEN FALSE ELSE challengePasswordOk
    /\ lockedUntil' =
         IF lockedUntil > 0 /\ now + 1 >= lockedUntil THEN 0 ELSE lockedUntil
    /\ lockSetAt' =
         IF lockedUntil > 0 /\ now + 1 >= lockedUntil THEN 0 ELSE lockSetAt
    /\ lastLockDuration' =
         IF lockedUntil > 0 /\ now + 1 >= lockedUntil THEN 0
         ELSE lastLockDuration
    /\ UNCHANGED <<accountExists, setupTokenSet,
                   setupsSinceReset, totpLast, totpAcceptCount, recoveryUsed,
                   recoveryAcceptCount, failedLogins,
                   challengeSeq, sessState, sessAbsExp,
                   sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                   sessChallengeSeq, apiKeyState, apiKeyExp, apiKeyScope,
                   badSessionAuth, badApiKeyAuth, badApiKeyMutation>>

TouchSession(s) ==
    /\ s \in SID
    /\ ValidSession(s)
    /\ now - sessLastSeen[s] >= 1
    /\ sessLastSeen' = [t \in SID |-> IF t = s THEN now ELSE sessLastSeen[t]]
    /\ sessIdleExp' =
         [t \in SID |->
            IF t = s THEN Min2(now + SESSION_IDLE, sessAbsExp[t])
            ELSE sessIdleExp[t]]
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, totpLast,
                   totpAcceptCount, recoveryUsed, recoveryAcceptCount,
                   failedLogins, lockedUntil, lockSetAt, lastLockDuration,
                   challengeState, challengeExp, challengeAttempts,
                   challengeSeq, challengePasswordOk, sessState, sessAbsExp,
                   sessPwdOk, sessMfa, sessChallengeSeq, apiKeyState,
                   apiKeyExp, apiKeyScope, badSessionAuth, badApiKeyAuth,
                   badApiKeyMutation>>

RevokeSession(s) ==
    /\ s \in SID
    /\ sessState[s] = "active"
    /\ sessState' = [t \in SID |-> IF t = s THEN "revoked" ELSE sessState[t]]
    /\ sessAbsExp' = RevokeSlotFn(sessAbsExp, s, 0)
    /\ sessIdleExp' = RevokeSlotFn(sessIdleExp, s, 0)
    /\ sessLastSeen' = RevokeSlotFn(sessLastSeen, s, 0)
    /\ sessPwdOk' = RevokeSlotFn(sessPwdOk, s, FALSE)
    /\ sessMfa' = RevokeSlotFn(sessMfa, s, "none")
    /\ sessChallengeSeq' = RevokeSlotFn(sessChallengeSeq, s, 0)
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, totpLast,
                   totpAcceptCount, recoveryUsed, recoveryAcceptCount,
                   failedLogins, lockedUntil, lockSetAt, lastLockDuration,
                   challengeState, challengeExp, challengeAttempts,
                   challengeSeq, challengePasswordOk,
                   apiKeyState, apiKeyExp, apiKeyScope,
                   badSessionAuth, badApiKeyAuth, badApiKeyMutation>>

(* Change password (account.ts): valid session + fresh TOTP; every other
   session revoked, failures reset. *)
PasswordChange(s, c) ==
    /\ accountExists
    /\ s \in SID
    /\ ValidSession(s)
    /\ c \in COUNTERS
    /\ TotpAcceptable(c)
    /\ TotpAcceptNext(c)
    /\ sessState' =
         [t \in SID |->
            IF t = s THEN sessState[t]
            ELSE IF sessState[t] = "active" THEN "revoked" ELSE sessState[t]]
    /\ sessAbsExp' = RevokeOtherSlotsFn(sessAbsExp, s, 0)
    /\ sessIdleExp' = RevokeOtherSlotsFn(sessIdleExp, s, 0)
    /\ sessLastSeen' = RevokeOtherSlotsFn(sessLastSeen, s, 0)
    /\ sessPwdOk' = RevokeOtherSlotsFn(sessPwdOk, s, FALSE)
    /\ sessMfa' = RevokeOtherSlotsFn(sessMfa, s, "none")
    /\ sessChallengeSeq' = RevokeOtherSlotsFn(sessChallengeSeq, s, 0)
    /\ ResetFailuresNext
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, recoveryUsed,
                   recoveryAcceptCount, challengeState, challengeExp,
                   challengeAttempts, challengeSeq, challengePasswordOk,
                   apiKeyState, apiKeyExp, apiKeyScope,
                   badSessionAuth, badApiKeyAuth, badApiKeyMutation>>

RegenerateRecovery(s, c) ==
    /\ accountExists
    /\ s \in SID
    /\ ValidSession(s)
    /\ c \in COUNTERS
    /\ TotpAcceptable(c)
    /\ TotpAcceptNext(c)
    /\ recoveryUsed' = {}
    /\ recoveryAcceptCount' = ZeroRecoveryCounts
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, failedLogins,
                   lockedUntil, lockSetAt, lastLockDuration, challengeState,
                   challengeExp, challengeAttempts, challengeSeq,
                   challengePasswordOk, sessState, sessAbsExp, sessIdleExp,
                   sessLastSeen, sessPwdOk, sessMfa, sessChallengeSeq,
                   apiKeyState, apiKeyExp, apiKeyScope, badSessionAuth,
                   badApiKeyAuth, badApiKeyMutation>>

ResetTotp(s, c) ==
    /\ accountExists
    /\ s \in SID
    /\ ValidSession(s)
    /\ c \in COUNTERS
    /\ TotpAcceptable(c)
    /\ TotpAcceptNext(c)
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, recoveryUsed,
                   recoveryAcceptCount, failedLogins, lockedUntil, lockSetAt,
                   lastLockDuration, challengeState, challengeExp,
                   challengeAttempts, challengeSeq, challengePasswordOk,
                   sessState, sessAbsExp, sessIdleExp, sessLastSeen,
                   sessPwdOk, sessMfa, sessChallengeSeq, apiKeyState,
                   apiKeyExp, apiKeyScope, badSessionAuth, badApiKeyAuth,
                   badApiKeyMutation>>

(* API key create (valid session + fresh TOTP in account.ts) / revoke. *)
CreateApiKey(s, c) ==
    /\ accountExists
    /\ s \in SID
    /\ ValidSession(s)
    /\ c \in COUNTERS
    /\ TotpAcceptable(c)
    /\ TotpAcceptNext(c)
    /\ apiKeyState' = "active"
    /\ apiKeyExp' = Min2(now + APIKEY_TTL, TIME_MAX)
    /\ apiKeyScope' = "debug:read"
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, recoveryUsed,
                   recoveryAcceptCount, failedLogins, lockedUntil, lockSetAt,
                   lastLockDuration, challengeState, challengeExp,
                   challengeAttempts, challengeSeq, challengePasswordOk,
                   sessState, sessAbsExp, sessIdleExp, sessLastSeen,
                   sessPwdOk, sessMfa, sessChallengeSeq, badSessionAuth,
                   badApiKeyAuth, badApiKeyMutation>>

RevokeApiKey ==
    /\ apiKeyState = "active"
    /\ apiKeyState' = "revoked"
    /\ apiKeyExp' = 0
    /\ apiKeyScope' = "none"
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, totpLast,
                   totpAcceptCount, recoveryUsed, recoveryAcceptCount,
                   failedLogins, lockedUntil, lockSetAt, lastLockDuration,
                   challengeState, challengeExp, challengeAttempts,
                   challengeSeq, challengePasswordOk, sessState, sessAbsExp,
                   sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                   sessChallengeSeq, badSessionAuth,
                   badApiKeyAuth, badApiKeyMutation>>

(* Attacker reuses a stolen session token. A rejected attempt changes no
   state (omitted); only a GRANT to an invalid session is recorded, which
   the real router/session check prevents. Enabled only when the validity
   check is removed (broken variant). *)
AttackerUseSession(s) ==
    /\ s \in SID
    /\ sessState[s] /= "absent"
    /\ ~ValidSession(s)
    /\ ~CHECK_SESSION_VALIDITY
    /\ badSessionAuth' = TRUE
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, totpLast,
                   totpAcceptCount, recoveryUsed, recoveryAcceptCount,
                   failedLogins, lockedUntil, lockSetAt, lastLockDuration,
                   challengeState, challengeExp, challengeAttempts,
                   challengeSeq, challengePasswordOk, sessState, sessAbsExp,
                   sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                   sessChallengeSeq, apiKeyState, apiKeyExp, apiKeyScope,
                   badApiKeyAuth, badApiKeyMutation>>

(* Leaked API key presented for a debug read / attempted for a mutation.
   Reads are granted only to a valid key; mutations are never granted to
   an API-key principal in the real router. *)
AttackerApiKeyDebug ==
    /\ apiKeyState /= "absent"
    /\ ~ValidApiKey
    /\ ~CHECK_APIKEY_VALIDITY
    /\ badApiKeyAuth' = TRUE
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, totpLast,
                   totpAcceptCount, recoveryUsed, recoveryAcceptCount,
                   failedLogins, lockedUntil, lockSetAt, lastLockDuration,
                   challengeState, challengeExp, challengeAttempts,
                   challengeSeq, challengePasswordOk, sessState, sessAbsExp,
                   sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                   sessChallengeSeq, apiKeyState, apiKeyExp, apiKeyScope,
                   badSessionAuth, badApiKeyMutation>>

AttackerApiKeyMutation ==
    /\ ALLOW_APIKEY_MUTATION
    /\ apiKeyState = "active"
    /\ badApiKeyMutation' = TRUE
    /\ UNCHANGED <<now, accountExists, setupTokenSet, pendingSetup,
                   pendingExp, setupsSinceReset, totpNow, totpLast,
                   totpAcceptCount, recoveryUsed, recoveryAcceptCount,
                   failedLogins, lockedUntil, lockSetAt, lastLockDuration,
                   challengeState, challengeExp, challengeAttempts,
                   challengeSeq, challengePasswordOk, sessState, sessAbsExp,
                   sessIdleExp, sessLastSeen, sessPwdOk, sessMfa,
                   sessChallengeSeq, apiKeyState, apiKeyExp, apiKeyScope,
                   badSessionAuth, badApiKeyAuth>>

(* Break-glass reset (auth.ts handleBreakGlassReset): only with a freshly
   configured SETUP_TOKEN; wipes account + sessions + keys + codes and
   reopens setup. This is the ONLY way setupsSinceReset returns to 0. *)
BreakGlassReset(tokenCorrect) ==
    /\ setupTokenSet
    /\ tokenCorrect
    /\ accountExists' = FALSE
    /\ pendingSetup' = FALSE
    /\ setupsSinceReset' = 0
    /\ totpLast' = 0
    /\ totpAcceptCount' = ZeroTotpCounts
    /\ recoveryUsed' = {}
    /\ recoveryAcceptCount' = ZeroRecoveryCounts
    /\ failedLogins' = 0
    /\ lockedUntil' = 0
    /\ lockSetAt' = 0
    /\ lastLockDuration' = 0
    /\ challengeState' = "none"
    /\ challengeAttempts' = 0
    /\ challengeExp' = 0
    /\ challengeSeq' = 0
    /\ pendingExp' = 0
    /\ challengePasswordOk' = FALSE
    /\ sessState' = [s \in SID |-> "absent"]
    /\ sessAbsExp' = ZeroTimeFn
    /\ sessIdleExp' = ZeroTimeFn
    /\ sessLastSeen' = ZeroTimeFn
    /\ sessPwdOk' = [s \in SID |-> FALSE]
    /\ sessMfa' = [s \in SID |-> "none"]
    /\ sessChallengeSeq' = [s \in SID |-> 0]
    /\ apiKeyState' = "absent"
    /\ apiKeyExp' = 0
    /\ apiKeyScope' = "none"
    /\ UNCHANGED <<now, setupTokenSet, totpNow,
                   badSessionAuth, badApiKeyAuth,
                   badApiKeyMutation>>

Next ==
    \/ Tick
    \/ \E tc \in BOOLEAN, pw \in BOOLEAN: SetupStart(tc, pw)
    \/ \E c \in COUNTERS, s \in SID: SetupFinish(c, s)
    \/ \E b \in BOOLEAN: LoginPassword(b)
    \/ \E c \in COUNTERS, s \in SID: MfaTotp(c, s)
    \/ \E r \in RECOVERY, s \in SID: MfaRecovery(r, s)
    \/ \E s \in SID: TouchSession(s)
    \/ \E s \in SID: RevokeSession(s)
    \/ \E s \in SID, c \in COUNTERS: PasswordChange(s, c)
    \/ \E s \in SID, c \in COUNTERS: RegenerateRecovery(s, c)
    \/ \E s \in SID, c \in COUNTERS: CreateApiKey(s, c)
    \/ RevokeApiKey
    \/ \E s \in SID: AttackerUseSession(s)
    \/ AttackerApiKeyDebug
    \/ AttackerApiKeyMutation
    \/ \E b \in BOOLEAN: BreakGlassReset(b)

(* Fairness: time always advances (weak fairness on Tick). Every expiry
   is a function of `now` against a value <= TIME_MAX, so Tick fairness
   alone drives lockout lift, challenge/pending expiry and session
   expiry, even if other actions keep recreating them (values are capped
   at TIME_MAX, so a state with the consequent true is always reached). *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick)

TypeOK ==
    /\ now \in 0..TIME_MAX
    /\ accountExists \in BOOLEAN
    /\ setupTokenSet \in BOOLEAN
    /\ pendingSetup \in BOOLEAN
    /\ pendingExp \in 0..TIME_MAX
    /\ setupsSinceReset \in 0..2
    /\ totpNow \in COUNTERS
    /\ totpLast \in 0..3
    /\ totpAcceptCount \in [COUNTERS -> 0..2]
    /\ recoveryUsed \subseteq RECOVERY
    /\ recoveryAcceptCount \in [RECOVERY -> 0..2]
    /\ failedLogins \in 0..(LOCK_THRESHOLD + 2)
    /\ lockedUntil \in 0..TIME_MAX
    /\ lockSetAt \in 0..TIME_MAX
    /\ lastLockDuration \in 0..LOCK_MAX
    /\ challengeState \in {"none", "pending"}
    /\ challengeExp \in 0..TIME_MAX
    /\ challengeAttempts \in 0..MFA_MAX_ATTEMPTS
    /\ challengeSeq \in 0..4
    /\ challengePasswordOk \in BOOLEAN
    /\ sessState \in [SID -> {"absent", "active", "revoked"}]
    /\ sessAbsExp \in [SID -> 0..TIME_MAX]
    /\ sessIdleExp \in [SID -> 0..TIME_MAX]
    /\ sessLastSeen \in [SID -> 0..TIME_MAX]
    /\ sessPwdOk \in [SID -> BOOLEAN]
    /\ sessMfa \in [SID -> {"none", "totp", "recovery"}]
    /\ sessChallengeSeq \in [SID -> 0..4]
    /\ apiKeyState \in {"absent", "active", "revoked"}
    /\ apiKeyExp \in 0..TIME_MAX
    /\ apiKeyScope \in {"debug:read", "none"}
    /\ badSessionAuth \in BOOLEAN
    /\ badApiKeyAuth \in BOOLEAN
    /\ badApiKeyMutation \in BOOLEAN

SetupAtMostOnce == setupsSinceReset <= 1

NoSessionWithoutPasswordAndMfa ==
    \A s \in SID:
      sessState[s] = "active" =>
        sessPwdOk[s] /\ sessMfa[s] /= "none"

DistinctChallengePerActiveSession ==
    \A s, t \in SID:
      (s /= t /\ sessState[s] = "active" /\ sessState[t] = "active") =>
        sessChallengeSeq[s] /= sessChallengeSeq[t]

TotpCounterAcceptedAtMostOnce ==
    \A c \in COUNTERS: totpAcceptCount[c] <= 1

RecoveryCodeAcceptedAtMostOnce ==
    \A r \in RECOVERY: recoveryAcceptCount[r] <= 1

RecoveryUsedConsistent ==
    \A r \in RECOVERY: (r \in recoveryUsed) = (recoveryAcceptCount[r] > 0)

RevokedExpiredSessionNeverAuthorizes == ~badSessionAuth
ValidApiKeyOnlyAuthorizesDebug == ~badApiKeyAuth
ApiKeyNeverMutates == ~badApiKeyMutation

LockoutBounded ==
    /\ lastLockDuration <= LOCK_MAX
    /\ lockedUntil <= TIME_MAX
    /\ (lockedUntil > 0 => lockedUntil <= lockSetAt + LOCK_MAX)
    /\ failedLogins <= LOCK_THRESHOLD + 2

MfaAttemptsBounded == challengeAttempts <= MFA_MAX_ATTEMPTS

SessionExpiryOrdered ==
    \A s \in SID: sessIdleExp[s] <= sessAbsExp[s] /\ sessAbsExp[s] <= TIME_MAX

LockoutEventuallyLifts == (lockedUntil > now) ~> (lockedUntil <= now)
PendingSetupEventuallyEnds == pendingSetup ~> ~pendingSetup
ChallengeEventuallyEnds ==
    (challengeState = "pending") ~> (challengeState = "none")
SessionS1EventuallyExpires ==
    (sessState["s1"] = "active") ~>
      (sessState["s1"] /= "active" \/ now >= sessAbsExp["s1"])
SessionS2EventuallyExpires ==
    (sessState["s2"] = "active") ~>
      (sessState["s2"] /= "active" \/ now >= sessAbsExp["s2"])

=============================================================================
