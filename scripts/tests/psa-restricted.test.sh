#!/usr/bin/env bash
# Tests scripts/lib/psa-restricted.sh with a stubbed kubectl (#3733): each helper
# must FAIL when admission is absent or a workload violates, not just pass.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../lib/psa-restricted.sh
. "$here/../lib/psa-restricted.sh"

STUB_OUT="" STUB_RC=0
kubectl() {
  printf '%s\n' "$STUB_OUT"
  return "$STUB_RC"
}
failed=0
expect() { # expect <pass|fail> <name> <command...>
  local want="$1" name="$2" got=pass
  shift 2
  "$@" >/dev/null 2>&1 || got=fail
  if [ "$got" = "$want" ]; then
    echo "ok   $name"
  else
    echo "FAIL $name (wanted $want)"
    failed=1
  fi
}

STUB_RC=1 STUB_OUT='Error from server (Forbidden): pods "psa-violator" is forbidden: violates PodSecurity "restricted:v1.31": x'
expect pass "violator refused by restricted" psa_assert_enforced ns img
STUB_RC=0 STUB_OUT='pod/psa-violator created (server dry run)'
expect fail "violator admitted" psa_assert_enforced ns img
STUB_RC=1 STUB_OUT='Unable to connect to the server'
expect fail "refused for another reason" psa_assert_enforced ns img

STUB_RC=0 STUB_OUT='deployment.apps/x created (server dry run)'
expect pass "clean render" psa_assert_admissible ns r.yaml
STUB_RC=0 STUB_OUT='Warning: would violate PodSecurity "restricted:v1.31": allowPrivilegeEscalation != false'
expect fail "warned workload" psa_assert_admissible ns r.yaml
STUB_RC=1 STUB_OUT='pods "t" is forbidden: violates PodSecurity "restricted:v1.31"'
expect fail "refused bare pod" psa_assert_admissible ns r.yaml

exit "$failed"
