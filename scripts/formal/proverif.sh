#!/usr/bin/env bash
# =====================================================================
# scripts/formal/proverif.sh — run all L3 ProVerif models and check
# every query against its expected result (true for the real-design
# models, false for the sanity/broken variants).
#
# ProVerif is pinned: version 2.05, installed via opam switch
# `proverif` (OCaml 5.2.0). Install (once, reproducible):
#   brew install opam expat pkgconf gtk+
#   opam init --bare -y
#   opam switch create proverif ocaml-base-compiler.5.2.0
#   eval $(opam env --switch=proverif)
#   opam install -y proverif.2.05
# The script locates the binary via PATH, then ~/.opam/proverif/bin,
# then the opam switch environment. It fails (exit 1) if:
#   - proverif is missing or not version 2.05
#   - proverif exits non-zero (syntax error etc.)
#   - an expected RESULT line is missing, has the wrong polarity
#     (true vs false), or is "cannot be proved"
# ProVerif exits 0 even when attacks are found, so RESULT lines are
# the source of truth here (parenthetical "(but ...)" lines and the
# verification summary are ignored).
# =====================================================================
set -u

PINNED_VERSION="2.05"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT" || exit 1

PV=""
if command -v proverif >/dev/null 2>&1; then
  PV="$(command -v proverif)"
elif [ -x "$HOME/.opam/proverif/bin/proverif" ]; then
  PV="$HOME/.opam/proverif/bin/proverif"
elif command -v opam >/dev/null 2>&1; then
  eval "$(opam env --switch=proverif 2>/dev/null)"
  PV="$(command -v proverif || true)"
fi

if [ -z "$PV" ] || [ ! -x "$PV" ]; then
  echo "ERROR: proverif not found. Install pinned ProVerif $PINNED_VERSION:" >&2
  echo "  brew install opam expat pkgconf gtk+" >&2
  echo "  opam init --bare -y" >&2
  echo "  opam switch create proverif ocaml-base-compiler.5.2.0" >&2
  echo "  eval \$(opam env --switch=proverif) && opam install -y proverif.$PINNED_VERSION" >&2
  exit 1
fi

VERSION_LINE="$("$PV" -version 2>&1 | grep -E '^Proverif ' | head -1 || true)"
case "$VERSION_LINE" in
  *"Proverif $PINNED_VERSION."*) ;;
  *)
    echo "ERROR: expected Proverif $PINNED_VERSION, got: ${VERSION_LINE:-<none>}" >&2
    echo "Install with: opam install -y proverif.$PINNED_VERSION (switch: proverif)" >&2
    exit 1
    ;;
esac

failures=0
checks=0
OUTFILE=""

# check <pv-file> <pattern> <expected:true|false>
# Asserts the RESULT line matching <pattern> (ERE over the query text)
# ends with "is <expected>."
check() {
  local file="$1" pattern="$2" expected="$3"
  checks=$((checks + 1))
  local line
  line="$(grep -E '^RESULT ' "$OUTFILE" | grep -v '^RESULT (' | grep -E "$pattern" | head -1 || true)"
  if [ -z "$line" ]; then
    echo "  FAIL ($file): no RESULT line matching /$pattern/"
    failures=$((failures + 1))
    return
  fi
  case "$line" in
    *" is $expected.")
      echo "  ok   ($file): $line"
      ;;
    *)
      echo "  FAIL ($file): expected 'is $expected.' but got: $line"
      failures=$((failures + 1))
      ;;
  esac
}

run_model() {
  local file="$1"
  echo "== $file"
  OUTFILE="$(mktemp)"
  if ! "$PV" "$file" >"$OUTFILE" 2>&1; then
    echo "  FAIL ($file): proverif exited non-zero"
    grep -E 'Error' "$OUTFILE" | head -5 || true
    failures=$((failures + 1))
    rm -f "$OUTFILE"
    OUTFILE=""
    return 1
  fi
  return 0
}

done_model() {
  [ -n "$OUTFILE" ] && rm -f "$OUTFILE"
  OUTFILE=""
}

echo "Using $VERSION_LINE ($PV)"
echo

# --- webhook ---------------------------------------------------------
if run_model formal/proverif/webhook.pv; then
  check formal/proverif/webhook.pv 'event\(accepted\(.*\)\) ==> event\(sent\(.*\)\)' true
  check formal/proverif/webhook.pv 'not attacker\(webhookSecret' true
  done_model
fi
if run_model formal/proverif/webhook-sanity.pv; then
  check formal/proverif/webhook-sanity.pv 'event\(accepted\(.*\)\) ==> event\(sent\(.*\)\)' false
  check formal/proverif/webhook-sanity.pv 'not attacker\(webhookSecret' false
  done_model
fi

# --- inbound webhook triggers (issue #7) -----------------------------
if run_model formal/proverif/inbound-webhook.pv; then
  check formal/proverif/inbound-webhook.pv 'event\(accepted\(.*\)\) ==> event\(clientSent\(.*\)\)' true
  check formal/proverif/inbound-webhook.pv 'not attacker\(webhookSecret' true
  check formal/proverif/inbound-webhook.pv 'not attacker\(pepper' true
  done_model
fi
if run_model formal/proverif/inbound-webhook-broken.pv; then
  check formal/proverif/inbound-webhook-broken.pv 'event\(accepted\(.*\)\) ==> event\(clientSent\(.*\)\)' false
  check formal/proverif/inbound-webhook-broken.pv 'not attacker\(webhookSecret' true
  check formal/proverif/inbound-webhook-broken.pv 'not attacker\(pepper' true
  done_model
fi

# --- daemon ----------------------------------------------------------
if run_model formal/proverif/daemon.pv; then
  check formal/proverif/daemon.pv 'event\(daemonAuth\(.*\)\) ==> event\(daemonSentBearer\(.*\)\)' true
  check formal/proverif/daemon.pv 'not attacker\(daemonCredential' true
  check formal/proverif/daemon.pv 'not attacker\(pepper' true
  done_model
fi
if run_model formal/proverif/daemon-broken.pv; then
  check formal/proverif/daemon-broken.pv 'event\(daemonAuth\(.*\)\) ==> event\(daemonSentBearer\(.*\)\)' false
  check formal/proverif/daemon-broken.pv 'not attacker\(daemonCredential' true
  check formal/proverif/daemon-broken.pv 'not attacker\(pepper' true
  done_model
fi

# --- completion ------------------------------------------------------
if run_model formal/proverif/completion.pv; then
  check formal/proverif/completion.pv 'event\(finished\(execB.*==> event\(agentPresented\(execB' true
  check formal/proverif/completion.pv 'not attacker\(completionSecret' true
  done_model
fi
if run_model formal/proverif/completion-sanity.pv; then
  check formal/proverif/completion-sanity.pv 'event\(finished\(execB.*==> event\(agentPresented\(execB' false
  check formal/proverif/completion-sanity.pv 'not attacker\(completionSecret' false
  done_model
fi

# --- login -----------------------------------------------------------
# Scenario A (no B suffix) + scenario B (B suffix) in login.pv.
# Patterns require '(' immediately after the event name, so the A and
# B queries never cross-match.
if run_model formal/proverif/login.pv; then
  check formal/proverif/login.pv 'event\(sessionCreated\(.*\)\) ==> event\(passwordOk\(.*\)\)' true
  check formal/proverif/login.pv 'event\(sessionCreated\(.*\)\) ==> event\(totpAccepted\(.*\)\)' true
  check formal/proverif/login.pv 'inj-event\(sessionIssued\(.*\)\) ==> inj-event\(hubGeneratedSid\(.*\)\)' true
  check formal/proverif/login.pv 'inj-event\(totpAcceptedB\(.*\)\) ==> inj-event\(codeGeneratedB\(.*\)\)' true
  check formal/proverif/login.pv 'event\(sessionCreatedB\(.*\)\) ==> event\(passwordOkB\(.*\)\)' true
  check formal/proverif/login.pv 'event\(sessionCreatedB\(.*\)\) ==> event\(totpAcceptedB\(.*\)\)' true
  check formal/proverif/login.pv 'not attacker\(totpSecret' true
  done_model
fi
if run_model formal/proverif/login-sanity.pv; then
  check formal/proverif/login-sanity.pv 'inj-event\(totpAccepted\(.*\)\) ==> inj-event\(codeGenerated\(.*\)\)' false
  check formal/proverif/login-sanity.pv 'event\(sessionCreated\(.*\)\) ==> event\(totpAccepted\(.*\)\)' true
  done_model
fi

# --- apikey ----------------------------------------------------------
if run_model formal/proverif/apikey.pv; then
  check formal/proverif/apikey.pv 'event\(debugAuthorized\(.*\)\) ==> event\(keyPresentedByHolder\(.*\)\)' true
  check formal/proverif/apikey.pv 'event\(mutationViaKey\(.*\)\) ==> event\(neverHappens\(.*\)\)' true
  check formal/proverif/apikey.pv 'not attacker\(apiKey' true
  check formal/proverif/apikey.pv 'not attacker\(pepper' true
  done_model
fi
if run_model formal/proverif/apikey-sanity.pv; then
  check formal/proverif/apikey-sanity.pv 'event\(mutationViaKey\(.*\)\) ==> event\(neverHappens\(.*\)\)' false
  done_model
fi

echo
if [ "$failures" -ne 0 ]; then
  echo "proverif.sh: FAILED — $failures of $checks checks failed"
  exit 1
fi
echo "proverif.sh: OK — all $checks checks passed ($VERSION_LINE)"
exit 0
