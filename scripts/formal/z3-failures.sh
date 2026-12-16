#!/bin/sh
# Z3 proof runner for the pure failure taxonomy/retry arithmetic (issue #22).
# The real model must produce exactly 15 unsat results; the broken model must
# produce exactly 2 sat results (non-vacuity). Requires z3 on PATH.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
REAL="$ROOT_DIR/formal/z3/failures.smt2"
BROKEN="$ROOT_DIR/formal/z3/failures-broken.smt2"

if ! command -v z3 >/dev/null 2>&1; then
  echo "ERROR: z3 not found on PATH" >&2
  exit 2
fi

echo "z3-failures: $(z3 --version | head -n 1)"

real_out=$(z3 "$REAL" 2>&1)
printf '%s\n' "$real_out"
unsat_count=$(printf '%s\n' "$real_out" | awk '$0 == "unsat" { n += 1 } END { print n + 0 }')
sat_count=$(printf '%s\n' "$real_out" | awk '$0 == "sat" { n += 1 } END { print n + 0 }')
if [ "$unsat_count" -ne 15 ] || [ "$sat_count" -ne 0 ]; then
  echo "z3-failures: FAILED (real model: unsat=$unsat_count sat=$sat_count, want 15/0)" >&2
  exit 1
fi

broken_out=$(z3 "$BROKEN" 2>&1)
printf '%s\n' "$broken_out"
broken_sat=$(printf '%s\n' "$broken_out" | awk '$0 == "sat" { n += 1 } END { print n + 0 }')
broken_unsat=$(printf '%s\n' "$broken_out" | awk '$0 == "unsat" { n += 1 } END { print n + 0 }')
if [ "$broken_sat" -ne 2 ] || [ "$broken_unsat" -ne 0 ]; then
  echo "z3-failures: FAILED (broken model: sat=$broken_sat unsat=$broken_unsat, want 2/0)" >&2
  exit 1
fi

echo "z3-failures: OK (15 proof obligations unsat; 2 broken variants sat as required)"
