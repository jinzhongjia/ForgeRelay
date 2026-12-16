#!/bin/sh
# L2 TLA+ runner: model-checks formal/tla/Auth.tla, Dispatch.tla,
# InboundWebhook.tla and AlarmDedupe.tla with TLC, then asserts every deliberately broken variant
# FAILS with its named invariant violated (non-vacuity). Exit non-zero if
# any expectation fails.
#
# Tool: TLA+ tools v1.8.0
#   Source: https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0
#   SHA-256 (verified against the official GitHub release asset):
#     23fd7a13617b05a86f2ed3de0d86776968fa1f4096bbff2f5db98190728d091d
#   (Same bytes as the `rolling` pre-release of 2026-10-23.)
# The digest is re-verified before EVERY TLC invocation; on mismatch this
# script refuses to run. Nothing is downloaded.
#
# TLC state (metadir) and logs go to tools/tla/states/<model> (gitignored
# via tools/). Usage: scripts/formal/tlc.sh
#   TLC_WORKERS=8 scripts/formal/tlc.sh   (default 4)
set -u

EXPECTED_SHA256="23fd7a13617b05a86f2ed3de0d86776968fa1f4096bbff2f5db98190728d091d"
SOURCE_URL="https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0"
TOOL_VERSION="TLA+ tools v1.8.0"

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
JAR="$ROOT_DIR/tools/tla/tla2tools.jar"
TLA_DIR="$ROOT_DIR/formal/tla"
STATES_ROOT="$ROOT_DIR/tools/tla/states"
WORKERS="${TLC_WORKERS:-4}"

failures=0
runs=0

verify_jar() {
    if [ ! -f "$JAR" ]; then
        echo "ERROR: TLC jar not found at $JAR" >&2
        echo "Expected $TOOL_VERSION from $SOURCE_URL (already installed by orchestrator; not downloading)." >&2
        exit 2
    fi
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$JAR" | awk '{print $1}')
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 "$JAR" | awk '{print $1}')
    else
        echo "ERROR: neither sha256sum nor shasum available to verify TLC jar" >&2
        exit 2
    fi
    if [ "$actual" != "$EXPECTED_SHA256" ]; then
        echo "ERROR: TLC jar SHA-256 mismatch, refusing to run" >&2
        echo "  expected: $EXPECTED_SHA256" >&2
        echo "  actual:   $actual" >&2
        echo "  jar:      $JAR" >&2
        exit 2
    fi
}

# run_model <name> <spec.tla> <cfg> <expect-pass|expect-fail> <invariant-regex>
run_model() {
    name=$1 spec=$2 cfg=$3 expect=$4 invariant=$5
    verify_jar
    runs=$((runs + 1))
    metadir="$STATES_ROOT/$name"
    case "$metadir" in
        "$STATES_ROOT"/*) ;;
        *) echo "ERROR: unsafe metadir $metadir" >&2; exit 2 ;;
    esac
    rm -rf "$metadir"
    mkdir -p "$metadir"
    log="$STATES_ROOT/$name.log"
    start=$(date +%s)
    java -XX:+UseParallelGC -jar "$JAR" -deadlock -workers "$WORKERS" \
        -metadir "$metadir" -config "$cfg" "$spec" >"$log" 2>&1
    rc=$?
    end=$(date +%s)
    elapsed=$((end - start))
    # TLC drops trace dumps next to the spec; they are run artifacts only.
    rm -f "$TLA_DIR"/*_TTrace_* 2>/dev/null || true

    stats=$(grep -E "[0-9,]+ states generated, [0-9,]+ distinct states found" "$log" | tail -n 1)
    generated=$(printf '%s' "$stats" | awk -F' states generated,' '{print $1}' | tr -d ',')
    distinct=$(printf '%s' "$stats" | awk -F'distinct states found' '{print $1}' | awk -F', ' '{print $NF}' | tr -d ', ')

    ok=1
    reason=""
    if [ -z "$generated" ] || [ -z "$distinct" ] || [ "$distinct" -eq 0 ] 2>/dev/null; then
        ok=0; reason="no states generated (vacuous or crashed before search)"
    fi
    if [ "$expect" = "pass" ]; then
        if [ "$rc" -ne 0 ]; then ok=0; reason="expected PASS, TLC exit $rc"; fi
        if ! grep -q "Model checking completed. No error has been found." "$log"; then
            ok=0; reason="expected PASS, completion line missing"
        fi
    else
        if [ "$rc" -eq 0 ]; then ok=0; reason="expected TLC failure, got exit 0 (broken variant passed!)"; fi
        if ! grep -Eq "Invariant ($invariant) is violated|Temporal property ($invariant) was violated" "$log"; then
            ok=0; reason="expected invariant ($invariant) violated, not found in log"
        fi
    fi

    if [ "$ok" -eq 1 ]; then
        printf 'PASS %-32s expect=%s  generated=%s distinct=%s  %ss  (log: %s)\n' \
            "$name" "$expect" "$generated" "$distinct" "$elapsed" "$log"
    else
        failures=$((failures + 1))
        printf 'FAIL %-32s expect=%s  rc=%s generated=%s distinct=%s  %ss  (%s; log: %s)\n' \
            "$name" "$expect" "$rc" "$generated" "$distinct" "$elapsed" "$reason" "$log"
    fi
}

command -v java >/dev/null 2>&1 || { echo "ERROR: java not found (Java 21 required)" >&2; exit 2; }
verify_jar

echo "tlc.sh: $TOOL_VERSION"
echo "  source: $SOURCE_URL"
echo "  jar:    $JAR"
echo "  sha256: $EXPECTED_SHA256 (re-verified before every run)"
echo "  workers: $WORKERS"
echo

run_model "Auth" "$TLA_DIR/Auth.tla" "$TLA_DIR/Auth.cfg" pass ""
run_model "Dispatch" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/Dispatch.cfg" pass ""
run_model "InboundWebhook" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhook.cfg" pass ""
run_model "AlarmDedupe" "$TLA_DIR/AlarmDedupe.tla" "$TLA_DIR/AlarmDedupe.cfg" pass ""

run_model "AuthBrokenTotp" "$TLA_DIR/Auth.tla" "$TLA_DIR/AuthBrokenTotp.cfg" fail "TotpCounterAcceptedAtMostOnce"
run_model "AuthBrokenRecovery" "$TLA_DIR/Auth.tla" "$TLA_DIR/AuthBrokenRecovery.cfg" fail "RecoveryCodeAcceptedAtMostOnce"
run_model "AuthBrokenSetup" "$TLA_DIR/Auth.tla" "$TLA_DIR/AuthBrokenSetup.cfg" fail "SetupAtMostOnce"
run_model "AuthBrokenSession" "$TLA_DIR/Auth.tla" "$TLA_DIR/AuthBrokenSession.cfg" fail "RevokedExpiredSessionNeverAuthorizes"
run_model "AuthBrokenApiKey" "$TLA_DIR/Auth.tla" "$TLA_DIR/AuthBrokenApiKey.cfg" fail "ApiKeyNeverMutates|ValidApiKeyOnlyAuthorizesDebug"

run_model "DispatchBrokenGeneration" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenGeneration.cfg" fail "StaleGenerationNeverApplies"
run_model "DispatchBrokenIdempotency" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenIdempotency.cfg" fail "AgentAtMostOncePerExecution"
run_model "DispatchBrokenAllowlist" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenAllowlist.cfg" fail "AllowlistDefaultDeny"
run_model "DispatchBrokenRouting" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenRouting.cfg" fail "RoutingImmutable"
run_model "DispatchBrokenReceipt" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenReceipt.cfg" fail "ReceiptAtMostOnce"
run_model "DispatchBrokenPrompt" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenPrompt.cfg" fail "PromptOnlyAfterWatch"
run_model "DispatchBrokenRevoked" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenRevoked.cfg" fail "RevokedDaemonNeverReceivesCreate"
run_model "DispatchBrokenCompletion" "$TLA_DIR/Dispatch.tla" "$TLA_DIR/DispatchBrokenCompletion.cfg" fail "CompletionTokenBinding"

run_model "InboundWebhookBrokenAuth" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhookBrokenAuth.cfg" fail "UnauthorizedNeverAccepted"
run_model "InboundWebhookBrokenActive" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhookBrokenActive.cfg" fail "InactiveEndpointNeverAccepts"
run_model "InboundWebhookBrokenRotate" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhookBrokenRotate.cfg" fail "RotatedSecretNeverAccepted"
run_model "InboundWebhookBrokenRateLimit" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhookBrokenRateLimit.cfg" fail "RateBounded"
run_model "InboundWebhookBrokenIdempotency" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhookBrokenIdempotency.cfg" fail "LedgerAtMostOneRunPerKey"
run_model "InboundWebhookBrokenKeyConflict" "$TLA_DIR/InboundWebhook.tla" "$TLA_DIR/InboundWebhookBrokenKeyConflict.cfg" fail "KeyReuseRejected"
run_model "AlarmDedupeBrokenNoInvalidate" "$TLA_DIR/AlarmDedupe.tla" "$TLA_DIR/AlarmDedupeBrokenNoInvalidate.cfg" fail "MemoryAccurate"
run_model "AlarmDedupeBrokenLooseSkip" "$TLA_DIR/AlarmDedupe.tla" "$TLA_DIR/AlarmDedupeBrokenLooseSkip.cfg" fail "SkipDecisionSound"
run_model "AlarmDedupeBrokenFailureNotUnknown" "$TLA_DIR/AlarmDedupe.tla" "$TLA_DIR/AlarmDedupeBrokenFailureNotUnknown.cfg" fail "FailureStateUnknown|MemoryAccurate"
run_model "AlarmDedupeBrokenAlwaysWrite" "$TLA_DIR/AlarmDedupe.tla" "$TLA_DIR/AlarmDedupeBrokenAlwaysWrite.cfg" fail "StableWritesBounded"

echo
if [ "$failures" -ne 0 ]; then
    echo "tlc.sh: FAILED ($failures of $runs runs did not meet expectations)" >&2
    exit 1
fi
echo "tlc.sh: OK ($runs runs: 4 real models pass, 23 broken variants fail as required)"
