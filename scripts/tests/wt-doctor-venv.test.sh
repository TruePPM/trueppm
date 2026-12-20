#!/usr/bin/env bash
# scripts/tests/wt-doctor-venv.test.sh
#
# `wt doctor` must notice that the SHARED api venv was damaged by a `uv sync`
# run from a worktree (#2981): the dev extra pruned, or the editable
# trueppm_api install repointed. Runs the REAL scripts/wt against a throwaway
# repo whose packages/api/.venv is a fixture.
#
# Run: bash scripts/tests/wt-doctor-venv.test.sh
set -euo pipefail
unset $(git rev-parse --local-env-vars)

WT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/scripts/wt"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0; pass=0
check() { if [[ "$2" -eq 0 ]]; then pass=$((pass + 1)); else echo "  FAIL: $1"; fail=$((fail + 1)); fi; }

D="$TMP/repo"
mkdir -p "$D"
( cd "$D" && git init -q -b main && git config user.email t@t.co && git config user.name t \
  && git commit -q --allow-empty -m init )
D="$(cd "$D" && pwd -P)"
V="$D/packages/api/.venv"
SP="$V/lib/python3.12/site-packages"
mkdir -p "$V/bin" "$SP"
for t in pytest ruff mypy; do : > "$V/bin/$t"; done
printf '%s\n' "$D/packages/api/src" > "$SP/_editable_impl_trueppm_api.pth"

doctor() { ( cd "$D" && bash "$WT" doctor 2>&1 ) || true; }

echo "Case 1: healthy venv reports ok and no repair hint"
out="$(doctor)"
check "healthy: no 'shared venv:' warning" "$(grep -q 'shared venv:' <<<"$out" && grep -q 'missing\|points at' <<<"$out"; [[ $? -ne 0 ]]; echo $?)"
check "healthy: ok line printed" "$(grep -q 'shared venv has pytest/ruff/mypy' <<<"$out"; echo $?)"

echo "Case 2: dev extra pruned"
rm "$V/bin/pytest" "$V/bin/mypy"
out="$(doctor)"
check "pruned: names pytest" "$(grep -q 'shared venv: missing pytest' <<<"$out"; echo $?)"
check "pruned: names mypy" "$(grep -q 'shared venv: missing mypy' <<<"$out"; echo $?)"
check "pruned: repair hint" "$(grep -q 'uv sync --extra dev' <<<"$out"; echo $?)"
: > "$V/bin/pytest"; : > "$V/bin/mypy"

echo "Case 3: editable install repointed at a worktree"
printf '%s\n' "/elsewhere/trueppm-wt/x/packages/api/src" > "$SP/_editable_impl_trueppm_api.pth"
out="$(doctor)"
check "repointed: warns" "$(grep -q 'editable trueppm_api points at /elsewhere' <<<"$out"; echo $?)"

echo ""
if [[ "$fail" -eq 0 ]]; then echo "wt-doctor-venv.test.sh: all $pass checks passed."; else echo "wt-doctor-venv.test.sh: $fail FAILED." >&2; exit 1; fi
