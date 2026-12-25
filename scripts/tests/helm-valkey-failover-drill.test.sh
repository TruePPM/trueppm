#!/usr/bin/env bash
# scripts/tests/helm-valkey-failover-drill.test.sh
#
# Unit test for the verdict helpers in scripts/helm-valkey-failover-drill.sh
# (#3404). The drill needs a kind cluster and only runs end to end in CI
# (helm:valkey-failover), so what is asserted here is the logic that decides a
# verdict, sourced from the shipping file (DRILL_SOURCE_ONLY=1) so it cannot
# drift from a copy:
#
#   - parse_primary_pod must never name an IP-shaped or malformed address as a
#     pod, because the drill force-deletes whatever it returns.
#   - poll_until must absorb a transient failure (a slow promotion) AND must
#     fail at the deadline on a persistent one (a probe that never succeeds
#     cannot be converted into a pass by retrying).
#   - completed_within_window must fail a Celery task whose result came back
#     after kill_epoch + FAILOVER_WINDOW (#5253): one attempt that blocks past
#     the in-pod deadline and then succeeds used to pass. The shipped in-pod
#     script (CELERY_ROUNDTRIP_PY) is run against stub django/celery modules to
#     reproduce exactly that blocked-then-ok attempt and to pin the timing lines
#     and the celery-ok fields the verdict parses.
#
# Run: bash scripts/tests/helm-valkey-failover-drill.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DRILL="$REPO_ROOT/scripts/helm-valkey-failover-drill.sh"
[ -f "$DRILL" ] || { echo "FAIL: $DRILL not found"; exit 1; }

export DRILL_SOURCE_ONLY=1
# shellcheck source=/dev/null
. "$DRILL"
set +e

for fn in parse_replication_role parse_primary_pod failover_promoted_different within_window completed_within_window celery_ok_field submitted_after poll_until; do
  declare -F "$fn" >/dev/null || { echo "FAIL: $fn not defined by the drill"; exit 1; }
done

failures=0
check() { # <description> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   - $1"; else echo "FAIL - $1 (expected '$2', got '$3')"; failures=$((failures + 1)); fi
}

check "FQDN -> pod" "trueppm-valkey-1" "$(parse_primary_pod 'trueppm-valkey-1.trueppm-valkey-headless.default.svc.cluster.local')"
check "bare pod name" "extvalkey-valkey-0" "$(parse_primary_pod 'extvalkey-valkey-0')"
check "IPv4 is not a pod" "" "$(parse_primary_pod '10.244.0.7')"
check "empty is not a pod" "" "$(parse_primary_pod '')"
check "host:port is not a pod" "" "$(parse_primary_pod 'pod-1:6379')"
check "shell metacharacters are not a pod" "" "$(parse_primary_pod 'a;rm.b')"

failover_promoted_different a b; check "a -> b is a promotion" 0 $?
failover_promoted_different a a; check "a -> a is not" 1 $?
failover_promoted_different "" b; check "unknown old is not" 1 $?
failover_promoted_different a ""; check "no new primary yet is not" 1 $?

submitted_after 100 101.5; check "submit after the kill counts" 0 $?
submitted_after 100 100; check "submit at the kill instant counts" 0 $?
submitted_after 100 99.9; check "submit before the kill does not count" 1 $?
submitted_after 100 0; check "missing submit time does not count" 1 $?

within_window 100 150 90; check "50s is inside a 90s window" 0 $?
within_window 100 190 90; check "exactly 90s is inside" 0 $?
within_window 100 191 90; check "91s is outside" 1 $?

# Celery completion against the window (#5253). Epochs are fractional.
completed_within_window 100 150.25 90; check "task back 50s after the kill passes" 0 $?
completed_within_window 100 190 90; check "task back exactly at the window edge passes" 0 $?
completed_within_window 100 190.4 90; check "task back 90.4s after the kill fails" 1 $?
completed_within_window 100 238 90; check "task back 138s after the kill (the observed stall) fails" 1 $?
completed_within_window 100 99.5 90; check "completion before the kill fails" 1 $?
completed_within_window 100 "" 90; check "missing completion fails" 1 $?
completed_within_window 100 "abc" 90; check "garbled completion fails" 1 $?
completed_within_window 100 "1.2.3" 90; check "two-dot completion fails" 1 $?

mixed=$'celery-timing origin=kill epoch=100.000\ncelery-retry attempt=1 OperationalError: x completed=999\ncelery-ok attempts=2 submitted=101.500 completed=150.250\ncelery-timing attempt=2 send_task=+1.5s..+1.6s(0.1s) res.get=+1.6s..+50.2s(48.6s) outcome=ok'
check "celery_ok_field reads submitted from the ok line" "101.500" "$(celery_ok_field "$mixed" submitted)"
check "celery_ok_field reads completed from the ok line, not a retry line" "150.250" "$(celery_ok_field "$mixed" completed)"
check "celery_ok_field without an ok line is empty" "" "$(celery_ok_field $'celery-retry attempt=1 X completed=5\ncelery-fail attempts=1' completed)"
check "celery_ok_field missing field is empty" "" "$(celery_ok_field 'celery-ok attempts=1 submitted=1.0' completed)"

# Run the SHIPPED in-pod script against stubs. The stub res.get blocks for
# longer than the whole in-pod deadline and then succeeds: the in-pod loop only
# checks its deadline between attempts, so it prints celery-ok and exits 0 --
# the false green of #5253. The window check must still fail it.
stub="$(mktemp -d)"
mkdir -p "$stub/django" "$stub/celery"
printf 'def setup():\n    pass\n' >"$stub/django/__init__.py"
cat >"$stub/celery/__init__.py" <<'PY'
import os, time
class _Res:
    def get(self, timeout=None):
        time.sleep(float(os.environ.get("STUB_GET_SECONDS", "0")))
class _App:
    def send_task(self, name):
        return _Res()
current_app = _App()
PY
run_stub() { # <get seconds> <deadline> <after epoch>
  printf '%s' "$CELERY_ROUNDTRIP_PY" | PYTHONPATH="$stub" STUB_GET_SECONDS="$1" \
    DRILL_DEADLINE="$2" DRILL_AFTER_EPOCH="$3" python3 - 2>&1
}
kill_at="$(python3 -c 'import time; print("%.3f" % time.time())')"
out="$(run_stub 1.5 0.5 "$kill_at")"; rc=$?
check "in-pod script exits 0 on a blocked-then-ok attempt (the in-pod deadline alone does not catch it)" 0 "$rc"
completed="$(celery_ok_field "$out" completed)"
[ -n "$completed" ]; check "the in-pod script prints completed= on celery-ok" 0 $?
completed_within_window "$kill_at" "$completed" 1; check "a task back 1.5s after the kill fails a 1s window" 1 $?
completed_within_window "$kill_at" "$completed" 5; check "the same task passes a 5s window (negative control)" 0 $?
case "$out" in
  *"celery-timing origin=kill"*) r=0 ;; *) r=1 ;;
esac
check "timings are relative to the kill" 0 "$r"
grep -Eq '^celery-timing attempt=1 send_task=\+[0-9.]+s\.\.\+[0-9.]+s\([0-9.]+s\) res\.get=\+[0-9.]+s\.\.\+[0-9.]+s\([0-9.]+s\) outcome=ok$' <<<"$out"
check "attempt timing names send_task and res.get separately" 0 $?
rm -rf "$stub"

# transient: fails twice, then succeeds -> absorbed
check "role master" "master" "$(parse_replication_role $'# Replication\r\nrole:master\r\nconnected_slaves:2')"
check "role slave" "slave" "$(parse_replication_role $'# Replication\nrole:slave\nmaster_host:x')"
check "empty is unknown" "" "$(parse_replication_role '')"
check "garbled is unknown" "" "$(parse_replication_role 'Error: connection refused')"
check "sentinel role is not a data role" "" "$(parse_replication_role 'role:sentinel')"

n=0; flaky() { n=$((n + 1)); [ "$n" -ge 3 ]; }
poll_until 10 0 flaky; check "poll_until absorbs a transient failure" 0 $?
# persistent: never succeeds -> must fail at the deadline
never() { return 1; }
poll_until 1 1 never; check "poll_until fails a persistent failure at the deadline" 1 $?

# The channel-layer receive and the in-pod exec must be bounded (#5253): the
# deadline is only checked between attempts, so an unbounded call outlives it.
grep -q 'asyncio.wait_for(layer.receive(ch), 10)' "$DRILL"; check "channel receive is bounded by wait_for" 0 $?
grep -q 'timeout $(( $1 + 30 )) kubectl exec' "$DRILL"; rc=$?
check "run_in_api wraps kubectl exec in an outer timeout" 0 "$rc"
grep -qF 'completed_within_window "$kill_epoch" "${celery_completed:-}" "$FAILOVER_WINDOW"' "$DRILL"; rc=$?
check "drill holds the Celery completion to the failover window" 0 "$rc"
grep -qF -- '---- celery round-trip ----' "$DRILL"; rc=$?
check "dump_diagnostics prints the celery round-trip output" 0 "$rc"

# Holding the killed primary down (#5518): cordon, then delete, and uncordon
# only when asked. kubectl is a stub that records its arguments.
calls="$(mktemp)"
kubectl() {
  echo "$*" >>"$calls"
  case "$1" in
    get) printf '%s' "${STUB_NODES-kind-control-plane}" ;;
    "${STUB_FAIL_VERB-none}") return 1 ;;
  esac
}
verbs() { awk '{printf "%s ", $1}' "$calls"; }

: >"$calls"; kill_primary ns pod-0 2>/dev/null; check "kill_primary succeeds" 0 $?
check "the node is cordoned before the pod is deleted" "get cordon delete " "$(verbs)"
grep -qx 'cordon kind-control-plane' "$calls"; check "the cordon names the node" 0 $?
: >"$calls"; uncordon_nodes 2>/dev/null; uncordon_nodes 2>/dev/null
check "uncordon runs once, then is a no-op" "uncordon " "$(verbs)"
: >"$calls"; STUB_FAIL_VERB=cordon kill_primary ns pod-0 2>/dev/null; check "a failed cordon fails the kill" 1 $?
grep -q '^delete' "$calls"; check "a failed cordon deletes nothing" 1 $?
: >"$calls"; uncordon_nodes 2>/dev/null
check "a partly applied cordon is still undone" "uncordon " "$(verbs)"
: >"$calls"; STUB_NODES="" kill_primary ns pod-0 2>/dev/null; check "no node to cordon fails the kill" 1 $?
cordoned_nodes="n1"; STUB_FAIL_VERB=uncordon uncordon_nodes 2>/dev/null; check "a failed uncordon is reported" 1 $?
check "and stays pending for the exit path" "n1" "$cordoned_nodes"
cordoned_nodes=""
unset -f kubectl
rm -f "$calls"

# Wiring the stubs cannot see: the drill uses kill_primary, uncordons only after
# the promotion poll, and uncordons on every exit after the diagnostics.
line_of() { grep -nF -- "$1" "$DRILL" | sed -n 1p | cut -d: -f1; }
kill_line="$(line_of 'kill_primary "$VALKEY_NS" "$old_primary"')"
promoted_line="$(line_of 'poll_until "$FAILOVER_WINDOW" "$POLL_INTERVAL" promoted')"
uncordon_line="$(line_of 'uncordon_nodes || fail')"
rejoin_line="$(line_of 'kubectl rollout status "statefulset/${VALKEY_STS}"')"
[ "${kill_line:-0}" -gt 0 ] && [ "$kill_line" -lt "${promoted_line:-0}" ] \
  && [ "$promoted_line" -lt "${uncordon_line:-0}" ] && [ "$uncordon_line" -lt "${rejoin_line:-0}" ]
check "order: kill, promotion, uncordon, rejoin" 0 $?
grep -q 'uncordon_nodes || true' <<<"$(grep -A4 'dump_diagnostics$' "$DRILL")"; check "on_exit uncordons after the diagnostics" 0 $?

[ "$failures" -eq 0 ] && echo "all passed" && exit 0
echo "$failures failed"; exit 1
