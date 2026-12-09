#!/usr/bin/env bash
# scripts/tests/git-env-isolation.test.sh
#
# Regression test for #5198: a `--self-test` that builds a fixture repo with
# `git -C "$tmp" init/add/commit` must not inherit GIT_DIR / GIT_INDEX_FILE /
# GIT_WORK_TREE. `make pre-push` runs from a linked worktree's git hook, where
# git exports them; inherited, the fixture's commits land on the REAL branch and
# `git init` can set core.bare=true on the real repo.
#
# Each self-test runs with those variables pointing at a canary repo; the canary's
# commit count, HEAD and core.bare must be unchanged afterwards.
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

snapshot() {
  printf '%s %s %s' "$(git -C "$CANARY" rev-list --all --count)" \
    "$(git -C "$CANARY" rev-parse HEAD)" "$(git -C "$CANARY" config --get core.bare)"
}
BEFORE="$(snapshot)"

fail=0
pass=0
SCRIPTS=(
  scripts/check-api-scheduler-lock.sh
  scripts/check-claude-md-stale-issues.sh
  scripts/check-docs-tree-split.sh
  scripts/check-known-issues-freshness.sh
  scripts/check-negated-closing-keywords.sh
  scripts/check-nul-bytes.sh
  scripts/check-scheduler-readme-limitations.sh
  scripts/check-suppression-issues.sh
  scripts/check-todo-grep.sh
  scripts/ci/changed-e2e-specs.sh
  scripts/osv-merged-lockfiles.sh
  scripts/refresh-semgrep-rules-mr.sh
)
for s in "${SCRIPTS[@]}"; do
  echo "self-test under inherited GIT_DIR: $s"
  set +e
  ( cd "$REPO_ROOT" && GIT_DIR="$CANARY/.git" GIT_WORK_TREE="$CANARY" \
      GIT_INDEX_FILE="$CANARY/.git/index" bash "$s" --self-test ) >"$TMP/out" 2>&1
  set -e
  AFTER="$(snapshot)"
  if [[ "$AFTER" == "$BEFORE" ]]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "  FAIL: $s changed the canary repo ($BEFORE -> $AFTER)"
    tail -5 "$TMP/out"
    # Restore so one leak does not mask the next script's result.
    git -C "$CANARY" reset -q --hard HEAD 2>/dev/null || true
    BEFORE="$(snapshot)"
  fi
done

echo ""
echo "git-env-isolation: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
