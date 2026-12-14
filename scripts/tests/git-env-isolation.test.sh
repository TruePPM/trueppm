#!/usr/bin/env bash
# scripts/tests/git-env-isolation.test.sh
#
# Regression test for #5198: a `--self-test` that builds a fixture repo with
# `git -C "$tmp" init/add/commit` must not inherit GIT_DIR / GIT_INDEX_FILE /
# GIT_WORK_TREE. `make pre-push` runs from a linked worktree's git hook, where
# git exports them; inherited, the fixture's commits land on the REAL branch and
# `git init` can set core.bare=true on the real repo.
#
# Each self-test runs with those variables pointing at a LINKED WORKTREE of a
# canary repo, as a hook does; the canary's commit count, HEAD and core.bare must
# be unchanged afterwards. The shape matters: `git init` under a GIT_DIR that is a
# plain `.git` leaves core.bare alone, and only `.git/worktrees/<name>` flips it.
#
# The self-tests are discovered, not listed: any script under scripts/ (outside
# scripts/tests/) that takes --self-test and runs `git init` is covered.
#
# Run: bash scripts/tests/git-env-isolation.test.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
unset $(git rev-parse --local-env-vars)

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

CANARY="$TMP/canary"
git init -q -b main "$CANARY"
git -C "$CANARY" config user.email t@t.co
git -C "$CANARY" config user.name t
echo base > "$CANARY/README.md"
git -C "$CANARY" add -A
git -C "$CANARY" commit -qm init

git -C "$CANARY" worktree add -q --detach "$TMP/canary-wt"
HOOK_GIT_DIR="$CANARY/.git/worktrees/canary-wt"

snapshot() {
  printf '%s %s %s' "$(git -C "$CANARY" rev-list --all --count)" \
    "$(git -C "$TMP/canary-wt" rev-parse HEAD)" \
    "$(git config --file "$CANARY/.git/config" --get core.bare)"
}
BEFORE="$(snapshot)"

fail=0
pass=0
SCRIPTS=()
while IFS= read -r f; do
  grep -q -- '--self-test' "$REPO_ROOT/$f" && SCRIPTS+=("$f")
done < <(git -C "$REPO_ROOT" grep -lE -e 'git( -[cC] +[^ ]+)* +init' -e "[\"']init[\"']" \
  -- 'scripts/*.sh' 'scripts/*.py' ':!scripts/tests')

# Guard against the discovery silently matching nothing.
if [[ ${#SCRIPTS[@]} -lt 10 ]]; then
  echo "FAIL: discovered only ${#SCRIPTS[@]} self-tests; the search pattern is broken"
  exit 1
fi

for s in "${SCRIPTS[@]}"; do
  echo "self-test under inherited GIT_DIR: $s"
  runner=bash
  [[ "$s" == *.py ]] && runner=python3
  rc=0
  ( cd "$REPO_ROOT" && GIT_DIR="$HOOK_GIT_DIR" GIT_INDEX_FILE="$HOOK_GIT_DIR/index" \
      "$runner" "$s" --self-test ) >"$TMP/out" 2>&1 || rc=$?
  AFTER="$(snapshot)"
  if [[ "$AFTER" != "$BEFORE" ]]; then
    fail=$((fail + 1))
    echo "  FAIL: $s changed the canary repo ($BEFORE -> $AFTER)"
    tail -5 "$TMP/out"
    # Restore so one leak does not mask the next script's result.
    git config --file "$CANARY/.git/config" core.bare false
    git -C "$TMP/canary-wt" reset -q --hard HEAD 2>/dev/null || true
    BEFORE="$(snapshot)"
  elif [[ "$rc" -ne 0 ]]; then
    # A self-test that dies early never reaches `git init`, so it proves nothing.
    fail=$((fail + 1))
    echo "  FAIL: $s exited $rc"
    tail -5 "$TMP/out"
  else
    pass=$((pass + 1))
  fi
done

echo ""
echo "git-env-isolation: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
