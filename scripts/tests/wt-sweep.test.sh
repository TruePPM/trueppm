#!/usr/bin/env bash
# scripts/tests/wt-sweep.test.sh
#
# `wt prune` ends by removing the lock label (status::wip) from every CLOSED issue
# still carrying it, and `clear_lock` no longer reports a release that failed
# (#5497). `glab` is stubbed: a real one would act on the live project's issues.
#
# The stub serves `glab api projects/:id/issues?... --paginate` the way glab does:
# one JSON array per page, concatenated. `glab issue list --closed --all` is NOT
# served on purpose: on glab 1.124.0 it returns open issues, so a sweep built on
# it would fail here.
#
# scripts/wt must stay bash-3.2 clean (macOS default bash); CI runs bash 5.
#
# Run: bash scripts/tests/wt-sweep.test.sh

set -euo pipefail

# Fixture repos must not inherit a hook's GIT_DIR/GIT_INDEX_FILE (#5198).
unset $(git rev-parse --local-env-vars)

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WT="$REPO_ROOT/scripts/wt"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
check() {
  local desc="$1" rc="$2"
  if [[ "$rc" -ne 0 ]]; then
    echo "  FAIL: $desc"
    fail=$((fail + 1))
  fi
}

STUB="$TMP/stub"
mkdir -p "$TMP/bin" "$STUB"
# State files in $STUB: list.out (api listing stdout), list.rc (its exit code),
# fail_unlabel (issue numbers whose --unlabel exits 1), calls.log (every call).
cat > "$TMP/bin/glab" <<'STUBEOF'
#!/usr/bin/env bash
echo "$*" >> "$GLAB_STUB_DIR/calls.log"
case "${1:-}" in
  api)
    if [[ "$2" == *"issues?"* ]]; then
      [[ "$*" == *"--paginate"* ]] || exit 3        # sweep must paginate
      cat "$GLAB_STUB_DIR/list.out" 2>/dev/null
      exit "$(cat "$GLAB_STUB_DIR/list.rc" 2>/dev/null || echo 0)"
    fi
    echo '[]' ;;
  issue)
    if [[ "${2:-}" == "update" && "$*" == *"--unlabel"* ]]; then
      grep -qx "$3" "$GLAB_STUB_DIR/fail_unlabel" 2>/dev/null && exit 1
    fi
    if [[ "${2:-}" == "view" ]]; then
      echo '{"state":"closed","labels":["status::wip"]}'
    fi ;;
esac
exit 0
STUBEOF
chmod +x "$TMP/bin/glab"
export PATH="$TMP/bin:$PATH"
export GLAB_STUB_DIR="$STUB"
export TRUEPPM_WT_GRACE_MIN=0

D="$TMP/repo"
mkdir -p "$D"
( cd "$D"
  git init -q -b main
  git config user.email t@t.co
  git config user.name t
  echo base > README.md
  git add -A
  git commit -qm init
  git init -q --bare "$D.origin.git"
  git remote add origin "$D.origin.git"
  git push -q origin main
  git fetch -q origin
)

reset_stub() { rm -f "$STUB"/*; : > "$STUB/calls.log"; }
RUN_OUT=""; RUN_RC=0
run() { # run <subcommand...>
  set +e
  RUN_OUT="$( cd "$D" && bash "$WT" "$@" 2>&1 )"
  RUN_RC=$?
  set -e
}
unlabeled() { grep -c "^issue update $1 --unlabel" "$STUB/calls.log" || true; }
notes() { grep -c "^issue note" "$STUB/calls.log" || true; }

# row <iid> <state> <labels-json>
row() { printf '{"iid":%s,"state":"%s","labels":%s}' "$1" "$2" "$3"; }

echo "Case 1: two pages, string and object labels, an open row is never touched"
reset_stub
{
  printf '[%s,%s]\n' "$(row 101 closed '["status::wip"]')" "$(row 102 closed '[{"name":"status::wip"}]')"
  printf '[%s,%s,%s]\n' "$(row 201 closed '["status::wip","x"]')" \
    "$(row 301 opened '["status::wip"]')" "$(row 302 closed '["other"]')"
} > "$STUB/list.out"
run prune
check "prune exits 0"                          "$RUN_RC"
check "page-one issue 101 released"            "$([[ "$(unlabeled 101)" == 1 ]]; echo $?)"
check "object-label issue 102 released"        "$([[ "$(unlabeled 102)" == 1 ]]; echo $?)"
check "page-two issue 201 released"            "$([[ "$(unlabeled 201)" == 1 ]]; echo $?)"
check "OPEN issue 301 never touched"           "$([[ "$(unlabeled 301)" == 0 ]]; echo $?)"
check "closed issue without the label (302) untouched" "$([[ "$(unlabeled 302)" == 0 ]]; echo $?)"
check "the sweep posts no comment"             "$([[ "$(notes)" == 0 ]]; echo $?)"
check "summary counts 3"                       "$(grep -q 'Locks released on closed issues: 3' <<<"$RUN_OUT"; echo $?)"

echo "Case 2: listing failure warns and still exits 0"
reset_stub
echo 1 > "$STUB/list.rc"
run prune
check "exit 0"                                 "$RUN_RC"
check "says sweep skipped"                     "$(grep -q 'sweep skipped' <<<"$RUN_OUT"; echo $?)"
check "no release attempted"                   "$([[ "$(grep -c -- '--unlabel' "$STUB/calls.log" || true)" == 0 ]]; echo $?)"
check "summary shows 0"                        "$(grep -q 'Locks released on closed issues: 0' <<<"$RUN_OUT"; echo $?)"

echo "Case 3: unparseable output is a skip, not 'none'"
reset_stub
echo 'not json at all' > "$STUB/list.out"
run prune
check "exit 0"                                 "$RUN_RC"
check "says sweep skipped"                     "$(grep -q 'sweep skipped' <<<"$RUN_OUT"; echo $?)"
reset_stub
: > "$STUB/list.out"
run prune
check "empty output is a skip too"             "$(grep -q 'sweep skipped' <<<"$RUN_OUT"; echo $?)"

echo "Case 4: a failed removal is named, not counted, and posts no comment"
reset_stub
printf '[%s,%s]\n' "$(row 401 closed '["status::wip"]')" "$(row 402 closed '["status::wip"]')" > "$STUB/list.out"
echo 401 > "$STUB/fail_unlabel"
run prune
check "exit 0"                                 "$RUN_RC"
check "names #401 with the retry command"      "$(grep -q '#401.*scripts/wt release 401' <<<"$RUN_OUT"; echo $?)"
check "401 not reported released"              "$(! grep -q '#401: closed — released' <<<"$RUN_OUT"; echo $?)"
check "402 still released"                     "$([[ "$(unlabeled 402)" == 1 ]]; echo $?)"
check "summary counts only 1"                  "$(grep -q 'Locks released on closed issues: 1' <<<"$RUN_OUT"; echo $?)"
check "no comment posted"                      "$([[ "$(notes)" == 0 ]]; echo $?)"

echo "Case 5: wt release"
reset_stub
run release 500
check "success: exit 0"                        "$RUN_RC"
check "success: says released"                 "$(grep -q 'released check-out of #500' <<<"$RUN_OUT"; echo $?)"
check "success: posts the released comment"    "$([[ "$(notes)" == 1 ]]; echo $?)"
reset_stub
echo 501 > "$STUB/fail_unlabel"
run release 501
check "failure: non-zero exit"                 "$([[ "$RUN_RC" -ne 0 ]]; echo $?)"
check "failure: no success line"               "$(! grep -q 'released check-out of #501' <<<"$RUN_OUT"; echo $?)"
check "failure: no released comment"           "$([[ "$(notes)" == 0 ]]; echo $?)"

echo "Case 6: wt remove of a closed issue's worktree"
reset_stub
git -C "$D" worktree add -q -b feat/600-x "$TMP/wts/600-x" main 2>/dev/null
echo 600 > "$STUB/fail_unlabel"
run remove 600
check "failure: no success line"               "$(! grep -q 'released check-out of #600' <<<"$RUN_OUT"; echo $?)"
check "failure: retry command shown"           "$(grep -q 'scripts/wt release 600' <<<"$RUN_OUT"; echo $?)"
check "failure: no released comment"           "$([[ "$(notes)" == 0 ]]; echo $?)"
reset_stub
git -C "$D" worktree add -q -b feat/601-x "$TMP/wts/601-x" main 2>/dev/null
run remove 601
check "success: says released"                 "$(grep -q 'released check-out of #601' <<<"$RUN_OUT"; echo $?)"

echo "Case 7: prune of a merged worktree whose label removal fails"
reset_stub
P7="$TMP/wts/700-x"
git -C "$D" worktree add -q -b feat/700-x "$P7" main 2>/dev/null
git -C "$P7" -c user.email=t@t.co -c user.name=t commit -q --allow-empty -m w700
git -C "$P7" push -q -u origin feat/700-x 2>/dev/null
git -C "$D" merge -q --no-ff feat/700-x -m "Merge feat/700-x" 2>/dev/null
git -C "$D" push -q origin main 2>/dev/null
git -C "$D" push -q origin --delete feat/700-x 2>/dev/null
echo 700 > "$STUB/fail_unlabel"
run prune
check "exit 0"                                 "$RUN_RC"
check "retry command shown"                    "$(grep -q 'scripts/wt release 700' <<<"$RUN_OUT"; echo $?)"
check "no released comment"                    "$([[ "$(notes)" == 0 ]]; echo $?)"

if [[ "$fail" -ne 0 ]]; then echo "wt-sweep.test.sh: $fail FAILED"; exit 1; fi
echo "wt-sweep.test.sh: all passed"
