#!/bin/sh
# scripts/fuzz-deep-run.sh - run one scheduler:fuzz-deep shard under a wall-clock
# budget and map the outcome to a job status (#5258).
#
# Why a script. The timeout mapping lived inline in .gitlab-ci.yml, where nothing
# could exercise it: a mapping that silently turned exit 124 into success would
# have reported "no counterexample" for properties that never finished. Here it
# has a --self-test that runs in lint:repo-static.
#
# Usage:
#   FUZZ_SHARD=<shard> sh scripts/fuzz-deep-run.sh <duration> [pytest args...]
#   sh scripts/fuzz-deep-run.sh --self-test
#
# <duration> is GNU timeout syntax (45m). pytest runs under `timeout --signal=INT
# --kill-after=60`: SIGINT lets pytest print its failure summary and write the
# Hypothesis database, where a hard kill prints nothing.
#
# Outcomes: a timeout (124, or 137 once the budget elapsed) is a FAILURE with a
# message naming the cause, never success. 137 BEFORE the budget elapsed is a
# SIGKILL from outside (the kernel OOM killer) and is reported as such. pytest's
# exit 5 (nothing collected) is success for the `other` shard only, because that
# shard collects whatever has no dedicated shard yet and may be empty.
#
# FUZZ_DEEP_CMD replaces the pytest command line (self-test stand-in only).
# POSIX sh + GNU coreutils `timeout` only: python:3.11-slim and alpine+coreutils.
set -u

CMD="${FUZZ_DEEP_CMD:-pytest -m fuzz -p no:cacheprovider --no-cov --durations=0}"

seconds_of() { # 45m -> 2700 ; bare number = seconds
  case "$1" in
    *s) echo "${1%s}" ;;
    *m) echo $(( ${1%m} * 60 )) ;;
    *h) echo $(( ${1%h} * 3600 )) ;;
    *d) echo $(( ${1%d} * 86400 )) ;;
    *) echo "$1" ;;
  esac
}

run() {
  duration="$1"; shift
  shard="${FUZZ_SHARD:-}"
  budget="$(seconds_of "$duration")"
  start="$(date +%s)"
  rc=0
  # shellcheck disable=SC2086 # CMD is a word list on purpose
  ${FUZZ_DEEP_TIMEOUT:-timeout} --signal=INT --kill-after="${FUZZ_DEEP_KILL_AFTER:-60}" "$duration" $CMD "$@" || rc=$?
  elapsed=$(( $(date +%s) - start ))
  if [ "$rc" -eq 124 ] || { [ "$rc" -eq 137 ] && [ "$elapsed" -ge "$budget" ]; }; then
    echo "fuzz-deep shard $shard hit its wall-clock budget ($duration) - split it (see the comment above the matrix). This is a FAILURE: the properties that had not finished were not checked."
    rc=1
  elif [ "$rc" -eq 137 ]; then
    echo "fuzz-deep shard $shard was SIGKILLed after ${elapsed}s, before its $duration budget - most likely the out-of-memory killer, not a timeout. This is a FAILURE."
    rc=1
  fi
  if [ "$rc" -eq 5 ] && [ "$shard" = other ]; then
    echo "No fuzz properties outside the named shards."
    rc=0
  fi
  return "$rc"
}

self_test() {
  tmo="timeout"
  if ! command -v timeout >/dev/null 2>&1; then
    if command -v gtimeout >/dev/null 2>&1; then
      tmo="gtimeout"
    elif [ -n "${CI:-}" ]; then
      echo "self-test FAIL: no GNU timeout in this image"; return 1
    else
      echo "self-test SKIP: no GNU timeout (install coreutils; CI always runs this)"; return 0
    fi
  fi
  dir="$(mktemp -d)"
  fake="$dir/fake"
  cat > "$fake" <<'FAKE'
#!/bin/sh
case "$FAKE_MODE" in
  hang) sleep 30 ;;
  ok) exit 0 ;;
  fail) exit 1 ;;
  five) exit 5 ;;
  oom) kill -9 $$ ;;
esac
FAKE
  chmod +x "$fake"
  fail=0
  t() { # name want_rc want_budget_msg(yes|no|oom) shard mode [budget=1s]
    out="$(FUZZ_DEEP_CMD="$fake" FUZZ_DEEP_TIMEOUT="$tmo" FUZZ_DEEP_KILL_AFTER=5 FUZZ_SHARD="$4" FAKE_MODE="$5" sh "$SELF" "${6:-1s}" 2>&1)"
    got=$?
    case "$3" in
      yes) want_msg="hit its wall-clock budget" ;;
      oom) want_msg="out-of-memory" ;;
      *) want_msg="" ;;
    esac
    ok=1
    [ "$got" -eq "$2" ] || ok=0
    if [ -n "$want_msg" ]; then
      case "$out" in *"$want_msg"*) ;; *) ok=0 ;; esac
    else
      case "$out" in *"wall-clock budget"*|*"out-of-memory"*) ok=0 ;; esac
    fi
    if [ "$ok" -eq 1 ]; then echo "self-test ok: $1"; else echo "self-test FAIL: $1 (rc=$got, output: $out)"; fail=1; fi
  }
  t "a command past its timeout fails with the budget message" 1 yes contract hang
  t "a command that exits 0 succeeds" 0 no contract ok
  t "a command that exits 1 fails without the budget message" 1 no contract fail
  t "exit 5 is a failure for a named shard" 5 no contract five
  t "exit 5 is success for the other shard" 0 no other five
  # Elapsed is measured in whole seconds, so a kill that straddles a second boundary reads 1.
  # A 5s budget keeps elapsed (0 or 1) strictly below it; 1s made this a ~1-3% false red.
  t "a SIGKILL before the budget is reported as OOM, not a timeout" 1 oom contract oom 5s
  # The timeout itself must not be mistaken for success even on the `other` shard.
  t "a timeout on the other shard still fails" 1 yes other hang
  rm -rf "$dir"
  return "$fail"
}

SELF="$0"
case "$SELF" in /*) ;; *) SELF="$PWD/$SELF" ;; esac
case "${1:-}" in
  --self-test) self_test ;;
  "") echo "usage: FUZZ_SHARD=<shard> $0 <duration> [pytest args...]" >&2; exit 3 ;;
  *) run "$@" ;;
esac
