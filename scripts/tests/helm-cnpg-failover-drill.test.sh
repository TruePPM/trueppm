#!/usr/bin/env bash
# scripts/tests/helm-cnpg-failover-drill.test.sh
#
# Unit test for the verdict helpers in scripts/helm-cnpg-failover-drill.sh
# (#3403). The drill needs a kind cluster and the CloudNativePG operator and only
# runs end to end in CI (helm:cnpg-failover), so what is asserted here is the
# logic that decides a verdict, sourced from the shipping file
# (DRILL_SOURCE_ONLY=1) so it cannot drift from a copy:
#
#   - parse_instance_pod must name only the Cluster's own instance pods, because
#     the drill force-deletes whatever it returns.
#   - extensions_present must fail when any one of the three is missing.
#   - poll_until must absorb a transient failure AND fail a persistent one at the
#     deadline.
#
# Run: bash scripts/tests/helm-cnpg-failover-drill.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DRILL="$REPO_ROOT/scripts/helm-cnpg-failover-drill.sh"
[ -f "$DRILL" ] || { echo "FAIL: $DRILL not found"; exit 1; }

export DRILL_SOURCE_ONLY=1
# shellcheck source=/dev/null
. "$DRILL"
set +e

for fn in parse_instance_pod failover_promoted_different within_window extensions_present poll_until; do
  declare -F "$fn" >/dev/null || { echo "FAIL: $fn not defined by the drill"; exit 1; }
done

failures=0
check() { # <description> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   - $1"; else echo "FAIL - $1 (expected '$2', got '$3')"; failures=$((failures + 1)); fi
}

check "instance pod" "trueppm-pg-2" "$(parse_instance_pod trueppm-pg trueppm-pg-2)"
check "empty is not a pod" "" "$(parse_instance_pod trueppm-pg '')"
check "no cluster name names nothing" "" "$(parse_instance_pod '' trueppm-pg-1)"
check "another release's instance is not ours" "" "$(parse_instance_pod trueppm-pg other-pg-1)"
check "a job pod is not an instance" "" "$(parse_instance_pod trueppm-pg trueppm-pg-1-join-abcde)"
check "the api pod is not an instance" "" "$(parse_instance_pod trueppm-pg trueppm-pg-api)"
check "shell metacharacters are not a pod" "" "$(parse_instance_pod trueppm-pg 'trueppm-pg-1;rm')"

failover_promoted_different a b; check "a -> b is a promotion" 0 $?
failover_promoted_different a a; check "a -> a is not" 1 $?
failover_promoted_different "" b; check "unknown old is not" 1 $?
failover_promoted_different a ""; check "no new primary yet is not" 1 $?

within_window 100 220 120; check "exactly 120s is inside" 0 $?
within_window 100 221 120; check "121s is outside" 1 $?

extensions_present "btree_gist,ltree,pg_trgm,plpgsql"; check "all three present" 0 $?
extensions_present "ltree,pg_trgm,plpgsql"; check "btree_gist missing fails" 1 $?
extensions_present "btree_gist,ltree_plpython,pg_trgm"; check "a prefix match is not ltree" 1 $?
extensions_present ""; check "empty fails" 1 $?

n=0; flaky() { n=$((n + 1)); [ "$n" -ge 3 ]; }
poll_until 10 0 flaky; check "poll_until absorbs a transient failure" 0 $?
never() { return 1; }
poll_until 1 1 never; check "poll_until fails a persistent failure at the deadline" 1 $?

[ "$failures" -eq 0 ] && echo "all passed" && exit 0
echo "$failures failed"; exit 1
