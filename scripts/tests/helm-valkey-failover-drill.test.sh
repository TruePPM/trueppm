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

for fn in parse_replication_role parse_primary_pod failover_promoted_different within_window submitted_after poll_until; do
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

[ "$failures" -eq 0 ] && echo "all passed" && exit 0
echo "$failures failed"; exit 1
