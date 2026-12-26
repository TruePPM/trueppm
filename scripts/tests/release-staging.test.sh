#!/usr/bin/env bash
# scripts/tests/release-staging.test.sh
#
# Guards the release commit's file staging in scripts/release.sh. release.sh runs
# assemble-changelog.sh (which folds each changelog.d/ fragment into [Unreleased]
# and rm's it), then `git add`s the release files. If changelog.d/ is missing
# from that git-add list, the fragment deletions stay unstaged and every tag ends
# up pointing at a tree that still carries already-consumed fragments — a dangling
# diff on top of every release (#1386).
#
# release.sh as a whole is not unit-testable (it computes versions, edits real
# manifests, runs `uv lock`, and creates git tags), so this guards the specific
# staging contract two ways:
#   1. structurally — the real release.sh git-add block must stage changelog.d/;
#   2. behaviorally — staging changelog.d/ after assemble-changelog.sh consumes a
#      fragment must capture the deletion. This needs git; the pinned zero-install
#      CI image has none, so the behavioral case self-skips there and the
#      structural guard carries CI. It still runs for every local dev.
#
# Run: bash scripts/tests/release-staging.test.sh

set -euo pipefail

# Fixture repos must not inherit a hook's GIT_DIR/GIT_INDEX_FILE (#5198).
unset $(git rev-parse --local-env-vars)

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RELEASE_SH="$REPO_ROOT/scripts/release.sh"
ASSEMBLE_SH="$REPO_ROOT/scripts/assemble-changelog.sh"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
pass=0
skip=0
check() { # check "<description>" <condition-exit-code>
  local desc="$1" rc="$2"
  if [[ "$rc" -eq 0 ]]; then
    pass=$((pass + 1))
  else
    echo "  FAIL: $desc"
    fail=$((fail + 1))
  fi
}

# --- Case 1: structural — release.sh git-add stages changelog.d/ -------------
# Extract the `git add \ ... ` continuation block (from the `git add \` line
# through the first staged path with no trailing backslash) so the assertion
# tracks the real staging list in release.sh rather than a hand-copied one.
echo "Case 1: release.sh stages changelog.d/"
ADD_BLOCK="$(awk '
  /^git add \\$/      { inblock = 1 }
  inblock             { print }
  inblock && !/\\$/   { exit }
' "$RELEASE_SH")"
if grep -qF 'changelog.d' <<<"$ADD_BLOCK"; then r=0; else r=1; fi
check "git add block includes changelog.d/" "$r"

# #5332: every file bump_manifest edits must be staged, and the script must
# refuse to tag if the tree is still dirty after its commit.
echo "Case 1b: every bump_manifest target is staged; dirty tree refuses to tag"
missing=""
for f in $(grep -oE '^bump_manifest [^ ]+' "$RELEASE_SH" | awk '{print $2}' | sort -u); do
  grep -qF "$f" <<<"$ADD_BLOCK" || missing="$missing $f"
done
if [[ -z "$missing" ]]; then r=0; else echo "  not staged:$missing"; r=1; fi
check "git add block stages every bump_manifest target (CITATION.cff, #5332)" "$r"
if awk '/git commit -m "chore\(release\)/{c=NR} /release-assert-clean-tree\.sh/{d=NR} /git tag -a "\$TAG"/{t=NR} END{exit !(c&&d&&t&&c<d&&d<t)}' "$RELEASE_SH"; then r=0; else r=1; fi
check "dirty-tree guard sits between the release commit and the first tag" "$r"

# .env.example is bumped on stable cuts only, outside the column-0
# bump_manifest calls Case 1b reads, so it needs its own assertion.
echo "Case 1b2: .env.example moves on stable cuts only, and is staged"
if awk '/^if \[\[ "\$IS_PRERELEASE" != true \]\]; then$/{g=1;next} g&&/bump_manifest \.env\.example /{found=1} g&&/^fi$/{g=0} END{exit !found}' "$RELEASE_SH"; then r=0; else r=1; fi
check "APP_VERSION bump is guarded by the pre-release flag" "$r"
if [[ "$(grep -c 'bump_manifest \.env\.example ' "$RELEASE_SH")" == 1 ]]; then r=0; else r=1; fi
check "there is no second, unguarded .env.example bump" "$r"
if grep -qF '.env.example' <<<"$ADD_BLOCK"; then r=0; else r=1; fi
check "git add block includes .env.example" "$r"

# --- Case 1c: behavioral — the guard refuses an unstaged bump, before any tag -
echo "Case 1c: dirty tree after the release commit is refused (#5332)"
if ! command -v git >/dev/null 2>&1; then
  echo "  SKIP: git not available (zero-install CI image); Case 1b carries CI"
  skip=$((skip + 1))
else
  G="$TMP/guard"
  mkdir -p "$G"
  (
    cd "$G"
    git init -q
    git config user.email t@example.com
    git config user.name test
    echo 'version: 1' > CITATION.cff
    echo x > staged.txt
    git add -A
    git commit -qm init
    echo 'version: 2' > CITATION.cff     # bumped, never staged
    echo y >> staged.txt
    git add staged.txt                   # the release commit's add list
    git commit -qm release
  )
  if ( cd "$G" && bash "$REPO_ROOT/scripts/release-assert-clean-tree.sh" ) >"$TMP/guard.out" 2>&1; then r=1; else r=0; fi
  check "guard exits non-zero when a bumped file is unstaged" "$r"
  if grep -q 'CITATION.cff' "$TMP/guard.out"; then r=0; else r=1; fi
  check "guard names the unstaged file" "$r"
  if [ -z "$(cd "$G" && git tag)" ]; then r=0; else r=1; fi
  check "no tag exists after the refusal" "$r"
  ( cd "$G" && git checkout -q -- CITATION.cff && echo scratch > untracked.txt )
  if ( cd "$G" && bash "$REPO_ROOT/scripts/release-assert-clean-tree.sh" ) >/dev/null 2>&1; then r=0; else r=1; fi
  check "guard passes on a clean tracked tree (untracked file ignored)" "$r"
fi

# --- Case 2: behavioral — staging captures the consumed-fragment deletion ----
echo "Case 2: staging changelog.d/ captures the fragment deletion"
if ! command -v git >/dev/null 2>&1; then
  echo "  SKIP: git not available (zero-install CI image); Case 1 carries CI"
  skip=$((skip + 1))
else
  D="$TMP/repo"
  mkdir -p "$D/scripts" "$D/changelog.d"
  cp "$ASSEMBLE_SH" "$D/scripts/assemble-changelog.sh"
  cat > "$D/CHANGELOG.md" <<'EOF'
# Changelog

## [Unreleased]

_Nothing yet._
EOF
  printf -- '- Sample fix (#77).\n' > "$D/changelog.d/77.fixed.md"
  (
    cd "$D"
    git init -q
    git config user.email t@example.com
    git config user.name test
    git add -A
    git commit -qm init
    bash scripts/assemble-changelog.sh >/dev/null   # consumes + rm's the fragment
    git add CHANGELOG.md changelog.d                 # the staging under test (#1386 fix)
  )
  # The consumed fragment must show as a STAGED deletion (index), not unstaged.
  if ( cd "$D" && grep -qE '^D[[:space:]]+changelog\.d/77\.fixed\.md$' <<<"$(git diff --cached --name-status -- changelog.d)" ); then r=0; else r=1; fi
  check "consumed fragment deletion is staged" "$r"
  # And nothing about that fragment should remain in the unstaged worktree diff.
  if ( cd "$D" && grep -q '77.fixed.md' <<<"$(git diff --name-only -- changelog.d)" ); then r=1; else r=0; fi
  check "no leftover unstaged fragment deletion" "$r"
fi

# --- Case 3: structural — the PyPI publish contracts are closed --------------
# Same failure class as #1386, one level up: release.sh can bump a manifest and
# then not stage it, or cut a tag whose CI job does not exist. That is exactly
# how `trueppm-mcp` shipped for a whole release line with docs telling users to
# `pip install` a name that 404'd — nothing tied the manifest, the tag, and the
# publish job together (#2809). Assert the three ends meet, for BOTH PyPI
# packages, so a future package added to release.sh cannot repeat it.
echo "Case 3: every PyPI package's bump / stage / tag / job chain is closed"
CI_YML="$REPO_ROOT/.gitlab-ci.yml"

# Every path release.sh rewrites a version into must appear in the git-add block,
# or the bump is left unstaged and the tag points at the pre-bump tree.
# packages/mcp/src/trueppm_mcp/__init__.py is deliberately absent: it reads its
# version from importlib.metadata at import time (#3878) and release.sh no
# longer bumps it — see the comment above the mcp bump_manifest calls.
for path in \
  packages/mcp/pyproject.toml \
  packages/mcp/uv.lock \
  packages/mcp/server.json
do
  if grep -qF "$path" <<<"$ADD_BLOCK"; then r=0; else r=1; fi
  check "git add block includes $path" "$r"
done

# And the inverse: release.sh must NOT still try to bump the now-dynamic
# __init__.py. A stale bump_manifest call here would `die` on every release —
# the sed pattern can never match a file with no `__version__ = "…"` literal —
# and report it as manifest drift, which is not what actually happened (#3878).
if grep -qE '^bump_manifest packages/mcp/src/trueppm_mcp/__init__\.py' "$RELEASE_SH"; then
  r=1
else
  r=0
fi
check "release.sh does not bump_manifest the dynamic mcp __init__.py" "$r"

# release.sh must re-lock packages/mcp: mcp:publish materializes its SBOM with
# `uv sync --frozen`, which hard-fails on a lock whose self-entry still claims
# the previous version.
if grep -qF 'cd packages/mcp && uv lock' "$RELEASE_SH"; then r=0; else r=1; fi
check "release.sh re-locks packages/mcp/uv.lock after the bump" "$r"

# Each PyPI tag release.sh creates must be matched by a publish job rule, and
# vice versa — a tag with no job publishes nothing; a job with no tag never runs.
# Pairs are "<tag-prefix> <shell-var>", space-split rather than held in an array,
# for the same reason release.sh avoids arrays: macOS bash 3.2.
for pair in "scheduler SCHEDULER_TAG" "mcp MCP_TAG"; do
  # shellcheck disable=SC2086
  set -- $pair
  prefix="$1"; var="$2"

  if grep -qE "^${var}=\"${prefix}-v\\\$\(to_pep440 " "$RELEASE_SH"; then r=0; else r=1; fi
  check "release.sh computes a ${prefix}-v<PEP440> tag" "$r"

  if grep -qF "git tag -a \"\$${var}\"" "$RELEASE_SH"; then r=0; else r=1; fi
  check "release.sh cuts the ${prefix}-v tag" "$r"

  if grep -qE "CI_COMMIT_TAG =~ /\^${prefix}-v" "$CI_YML"; then r=0; else r=1; fi
  check "${prefix}:publish fires on ${prefix}-v* in .gitlab-ci.yml" "$r"

  # …and the top-level `workflow:` rules must ADMIT that tag. A tag push carries
  # no $CI_COMMIT_BRANCH, so a scheme missing from workflow: falls through the
  # catch-all and NO pipeline is created — the publish job never runs and the tag
  # looks like a clean release. Silent, and invisible until someone tries to
  # install the package. The rule must be inside `workflow:` specifically — the
  # job-level match above is satisfied by the publish job's own rules, which
  # never get evaluated if no pipeline is created. `workflow:` is not the first
  # key in the file, so the block runs from that line to the next unindented
  # line (top-level key or comment).
  WORKFLOW_BLOCK="$(awk '
    /^workflow:/                  { inblock = 1; next }
    inblock && /^[^[:space:]]/    { exit }
    inblock                       { print }
  ' "$CI_YML")"
  if grep -qE "CI_COMMIT_TAG =~ /\^${prefix}-v" <<<"$WORKFLOW_BLOCK"; then r=0; else r=1; fi
  check "workflow: rules create a pipeline for ${prefix}-v* tags" "$r"
done

echo ""
echo "release-staging: $pass passed, $fail failed, $skip skipped"
[[ "$fail" -eq 0 ]]
