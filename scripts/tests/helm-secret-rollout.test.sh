#!/usr/bin/env bash
# scripts/tests/helm-secret-rollout.test.sh
#
# Unit test for scripts/helm-install-drill.sh's check_secret_change_rolls()
# (#3405): it must pass when every affected tier's checksum moves, and fail when
# one stays put or when a no-op upgrade moves one. Stub helm/kubectl, no cluster.
#
# Run: bash scripts/tests/helm-secret-rollout.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DRILL="$REPO_ROOT/scripts/helm-install-drill.sh"

extract() { awk -v n="$1" '$0 ~ "^" n "\\(\\) \\{" {p=1} p {print} p && /^\}$/ {exit}' "$DRILL"; }
FUNCS=""
for f in rollout_checksum_snapshot rollout_checksum_of check_secret_change_rolls; do
  body="$(extract "$f")"
  [ -n "$body" ] || { echo "FAIL: could not extract $f() from helm-install-drill.sh (#3405)" >&2; exit 1; }
  FUNCS="$FUNCS
$body"
done

STUB_DIR="$(mktemp -d)"
trap 'rm -rf "$STUB_DIR"' EXIT
# `helm upgrade` bumps a generation counter; $STUB_STUCK never changes checksum,
# $STUB_BARE never carries one, and $STUB_NOISY=1 makes even the no-op upgrade
# move every checksum. Like the real chart, Valkey has no checksum/password until
# an explicit password is set (generation 2).
cat >"$STUB_DIR/helm" <<'EOS'
#!/usr/bin/env bash
[ "$1" = upgrade ] || exit 0
case "$*" in
  *valkey.auth.password*) echo 2 >"$STUB_STATE" ;;
  *) [ "${STUB_NOISY:-0}" = 1 ] && echo 1 >"$STUB_STATE" ;;
esac
exit 0
EOS
cat >"$STUB_DIR/kubectl" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  "get deployment,statefulset"*)
    for w in api celery-worker celery-beat web; do echo "deployment.apps/t-$w"; done
    echo statefulset.apps/t-valkey-primary ;;
  get\ *)
    name="${2##*/t-}"
    gen="$(cat "$STUB_STATE")"
    [ "$name" = "${STUB_STUCK:-}" ] && gen=0
    case "$name" in web) key=nginx-conf ;; valkey-primary) key=password ;; *) key=secret ;; esac
    if [ "$name" = "${STUB_BARE:-}" ] || { [ "$name" = valkey-primary ] && [ "$gen" != 2 ]; }; then
      echo '{}'
    else
      printf '{"checksum/%s":"a%s"}' "$key" "$gen"
    fi ;;
esac
exit 0
EOS
chmod +x "$STUB_DIR/helm" "$STUB_DIR/kubectl"

failed=0
# $1 = label, $2 = expected exit code, $3 = expected output substring ("" = any),
# rest = env assignments
run_case() {
  local label="$1" want="$2" msg="$3" out rc
  shift 3
  echo 0 >"$STUB_DIR/state"
  out="$(env PATH="$STUB_DIR:$PATH" STUB_STATE="$STUB_DIR/state" "$@" bash -c '
    set -euo pipefail
    RELEASE=t CHART=c INSTALL_TIMEOUT=1s
    log() { :; }
    fail() { echo "FAIL: $*" >&2; exit 1; }
    '"$FUNCS"'
    check_secret_change_rolls' 2>&1)"
  rc=$?
  if [ "$rc" = "$want" ] && [[ "$out" == *"$msg"* ]]; then
    echo "ok: $label"
  else
    echo "FAIL: $label (exit $rc, wanted $want with '$msg'): $out" >&2
    failed=1
  fi
}

run_case "every affected tier rolls" 0 "" STUB_STUCK=
for tier in api celery-worker celery-beat web; do
  run_case "$tier keeping its old checksum fails" 1 "checksum/" STUB_STUCK="$tier"
done
# Stuck Valkey is what the chart does without the fix: no annotation at all.
run_case "valkey-primary gaining no checksum fails by name" 1 \
  "valkey-primary pod template carries no checksum/password" STUB_STUCK=valkey-primary
run_case "a missing annotation fails by name" 1 \
  "api pod template carries no checksum/secret" STUB_BARE=api
run_case "a no-op upgrade that rolls pods fails" 1 "identical values" STUB_NOISY=1

exit "$failed"
