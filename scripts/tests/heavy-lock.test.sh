#!/usr/bin/env bash
# Tests for scripts/heavy-lock.py (#3959): two holders never overlap, and the
# command's exit status (including a signal death) is passed through.
# The scratch directory holds two fifos and a few bytes and is left in TMPDIR.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
export TRUEPPM_HEAVY_LOCK="$tmp/lock"

fail() { echo "FAIL: $*" >&2; exit 1; }
lock() { python3 "$root/scripts/heavy-lock.py" "$@"; }

# The first holder blocks on a fifo; the second must not run until it is released.
mkfifo "$tmp/release" "$tmp/held" "$tmp/out"
lock sh -c "echo held > '$tmp/held'; read -r _ < '$tmp/release'; echo first >> '$tmp/order'" &
first=$!
read -r _ < "$tmp/held"
lock sh -c "echo second >> '$tmp/order'" > "$tmp/out" &
second=$!
exec 3< "$tmp/out"
read -r notice <&3
case "$notice" in waiting*) ;; *) fail "second holder did not wait: $notice" ;; esac
echo go > "$tmp/release"
wait "$first" "$second"
[ "$(tr '\n' ' ' < "$tmp/order")" = "first second " ] || fail "holders overlapped"

rc=0; lock sh -c 'exit 7' || rc=$?
[ "$rc" = 7 ] || fail "exit status not passed through: $rc"
rc=0; lock sh -c 'kill -KILL $$' 2>/dev/null || rc=$?
[ "$rc" = 137 ] || fail "signal death not reported as 137: $rc"

echo "heavy-lock.test.sh: all checks passed."
