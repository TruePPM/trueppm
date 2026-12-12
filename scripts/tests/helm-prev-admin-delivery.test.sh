#!/usr/bin/env bash
# scripts/tests/helm-prev-admin-delivery.test.sh
#
# Unit test for scripts/helm-install-drill.sh's detect_prev_admin_delivery() and
# the pre/post-upgrade dispatchers (#5336). The upgrade legs used to assume the
# previous released chart predates #4043 (per-pod admin_password file); once
# v0.5.0-alpha.1 shipped #4043 that assumption failed every run. The drill now
# decides from the previous chart's own `helm template` output. A stub `helm`
# on PATH stands in for the registry, so this needs no cluster or network.
#
# Functions are extracted from the shipping drill (it boots kind on load, so it
# cannot be sourced) so this test cannot pass against a definition it invented.
#
# Run: bash scripts/tests/helm-prev-admin-delivery.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DRILL="$REPO_ROOT/scripts/helm-install-drill.sh"
[ -f "$DRILL" ] || { echo "FAIL: $DRILL not found" >&2; exit 1; }

extract() { awk -v n="$1" '$0 ~ "^" n "\\(\\) \\{" {p=1} p {print} p && /^\}$/ {exit}' "$DRILL"; }
FUNCS=""
for f in detect_prev_admin_delivery check_prev_admin_password check_prev_admin_after_upgrade; do
  body="$(extract "$f")"
  [ -n "$body" ] || { echo "FAIL: could not extract $f() from helm-install-drill.sh (#5336)" >&2; exit 1; }
  FUNCS="$FUNCS
$body"
done

STUB_DIR="$(mktemp -d)"
trap 'rm -rf "$STUB_DIR"' EXIT
cat >"$STUB_DIR/helm" <<'EOF'
#!/usr/bin/env bash
# Stub: emits $STUB_HELM_OUT, exits $STUB_HELM_RC.
printf '%s\n' "$STUB_HELM_OUT"
exit "${STUB_HELM_RC:-0}"
EOF
chmod +x "$STUB_DIR/helm"

pass=0; fail_count=0
check() { # check <desc> <expected> <actual>
  if [ "$2" = "$3" ]; then pass=$((pass + 1)); else echo "  FAIL: $1 — expected '$2', got '$3'"; fail_count=$((fail_count + 1)); fi
}

run() { # run <helm-out> <helm-rc> <snippet>
  STUB_HELM_OUT="$1" STUB_HELM_RC="$2" PATH="$STUB_DIR:$PATH" \
  CHART_GHCR_HOST=ghcr.io CHART_OCI_REPO=x/y RELEASE=drill PREV_CHART_VERSION=9.9.9 \
    bash -c '
      log() { echo "$*"; }
      fail() { echo "FAIL: $*" >&2; exit 1; }
      '"$FUNCS"'
      '"$3" 2>&1
}

DEPLOY=$'kind: Deployment\nmetadata:\n  name: api'
SECRET=$'kind: Secret\nmetadata:\n  labels:\n    app.kubernetes.io/component: admin-bootstrap'

echo "detect_prev_admin_delivery:"
out="$(run "$DEPLOY"$'\n---\n'"$SECRET" 0 'detect_prev_admin_delivery; echo "R=$PREV_ADMIN_DELIVERY"')"
check "chart rendering the admin bootstrap Secret -> secret" "R=secret" "$(echo "$out" | grep '^R=')"
out="$(run "$DEPLOY" 0 'detect_prev_admin_delivery; echo "R=$PREV_ADMIN_DELIVERY"')"
check "chart without the Secret -> file" "R=file" "$(echo "$out" | grep '^R=')"
out="$(run "boom" 1 'detect_prev_admin_delivery; echo "R=$PREV_ADMIN_DELIVERY"')"
check "helm template failure fails loudly, no default" "" "$(echo "$out" | grep '^R=')"
case "$out" in *"could not helm template"*) pass=$((pass + 1)) ;; *) echo "  FAIL: no loud failure message: $out"; fail_count=$((fail_count + 1)) ;; esac
out="$(run "" 0 'detect_prev_admin_delivery; echo "R=$PREV_ADMIN_DELIVERY"')"
check "empty render (no Deployment) is inconclusive, no default" "" "$(echo "$out" | grep '^R=')"

echo "dispatchers:"
out="$(run "" 0 'unset PREV_ADMIN_DELIVERY; check_prev_admin_password')"
case "$out" in *"expected file or secret"*) pass=$((pass + 1)) ;; *) echo "  FAIL: unset delivery did not fail closed (pre): $out"; fail_count=$((fail_count + 1)) ;; esac
out="$(run "" 0 'unset PREV_ADMIN_DELIVERY; check_prev_admin_after_upgrade')"
case "$out" in *"expected file or secret"*) pass=$((pass + 1)) ;; *) echo "  FAIL: unset delivery did not fail closed (post): $out"; fail_count=$((fail_count + 1)) ;; esac

echo "passed=$pass failed=$fail_count"
[ "$fail_count" -eq 0 ]
