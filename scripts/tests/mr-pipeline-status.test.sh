#!/usr/bin/env bash
# Self-test for scripts/mr-pipeline-status.sh (#3952), against a stub `glab`.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

mkdir "$tmp/bin"
cat > "$tmp/bin/glab" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"/jobs?"*) [ -f "$FIX/jobs.json" ] || exit 1; cat "$FIX/jobs.json" ;;
  *"merge_requests/7") [ -f "$FIX/mr.json" ] || exit 1; cat "$FIX/mr.json" ;;
  *) exit 1 ;;   # a branch-ref pipeline list must never be asked for
esac
STUB
chmod +x "$tmp/bin/glab"

fail() { echo "FAIL: $*" >&2; cat "$tmp/out" >&2; exit 1; }

mr() { # status pipeline_sha [ref]
  printf '{"sha":"abc","head_pipeline":{"id":99,"status":"%s","sha":"%s","ref":"%s"}}' \
    "$1" "$2" "${3:-refs/merge-requests/7/head}" > "$tmp/mr.json"
}

run() {
  rc=0
  FIX="$tmp" PATH="$tmp/bin:$PATH" bash "$ROOT/scripts/mr-pipeline-status.sh" "${1-7}" \
    >"$tmp/out" 2>&1 || rc=$?
}

expect() { [ "$rc" = "$1" ] || fail "$2: expected exit $1, got $rc"; }
says() { grep -qF "$1" "$tmp/out" || fail "output lacks: $1"; }

ok='[{"id":1,"name":"api:test","status":"success","allow_failure":false}]'

mr success abc; echo "$ok" > "$tmp/jobs.json"
run; expect 0 "clean success"
if grep -q WARNING "$tmp/out"; then fail "clean success printed a warning"; fi

# Two pages, as --paginate concatenates them; the failure is on the second.
{ echo "$ok"; echo '[{"id":2,"name":"api:fuzz","status":"failed","allow_failure":true}]'; } > "$tmp/jobs.json"
run; expect 0 "success hiding an allow_failure job"
says "WARNING: allow_failure job FAILED: api:fuzz (job 2)"

mr failed abc
echo '[{"id":3,"name":"web:build","status":"failed","allow_failure":false}]' > "$tmp/jobs.json"
run; expect 1 "failed pipeline"; says "FAILED: web:build (job 3)"

echo "$ok" > "$tmp/jobs.json"
mr canceled abc; run; expect 1 "canceled pipeline"
mr running abc; run; expect 3 "running pipeline"
mr success old; run; expect 3 "pipeline for an older sha"; says "not the MR head abc"
mr success merged refs/merge-requests/7/merge; run; expect 0 "merged-result pipeline"

echo '{"sha":"abc","head_pipeline":null}' > "$tmp/mr.json"
run; expect 3 "no head pipeline"

mr success abc; rm "$tmp/jobs.json"
run; expect 2 "unreadable job list must not read as green"
rm "$tmp/mr.json"; run; expect 2 "unreadable MR"
run not-a-number; expect 2 "bad argument"

echo "OK: mr-pipeline-status self-test passed"
