#!/usr/bin/env bash
# scripts/osv-merged-lockfiles.sh — give security:osv merged-result semantics in
# merge-request pipelines (#5258).
#
# Why. A merge keeps the target branch's copy of every lockfile the MR did not
# change, so an advisory the target already fixed is not in the merged result. The
# MR pipeline scans the MR BRANCH, whose untouched lockfile is whatever it was cut
# from. On 2026-12-04 five open MRs went red on dompurify 3.4.17 (GHSA-hrxw-jjj6-2g2j,
# HIGH) while main already had 3.5.1, and none of them touched a lockfile.
#
# What. In an MR pipeline, for each lockfile below: if the MR does NOT change it
# (`git diff --quiet <merge-base> HEAD -- <file>`), overwrite the working copy with
# the target branch's. A lockfile the MR DOES change is scanned exactly as the
# branch has it, so an MR that touches a lockfile still owns its advisories.
#
# The sibling osv-scanner.toml is deliberately NOT swapped. It is a suppression
# list that must travel with the code under review: an MR that adds an
# IgnoredVulns/PackageOverrides entry must see it applied, and a toml the MR did
# not change is identical in both copies anyway. Both toml shapes are scoped by
# advisory id (and name+version), not by lockfile contents, so they keep applying
# to the target's resolutions.
#
# Fail closed. A failed fetch or merge-base prints why and leaves every file as the
# branch has it: the scan always runs, it just reverts to the pre-#5258 behavior.
# Main, tag, schedule and branch pipelines (no MR target) are not touched.
#
# Usage:
#   bash scripts/osv-merged-lockfiles.sh            swap untouched lockfiles in place
#   bash scripts/osv-merged-lockfiles.sh --list     print the lockfiles, one per line
#   bash scripts/osv-merged-lockfiles.sh --self-test
#
# The lockfile list is the single source for the `-L` arguments of security:osv.
# OSV_LOCKFILES (space separated) overrides it; the self-test uses that.
set -u

DEFAULT_LOCKFILES="packages/web/package-lock.json packages/website/package-lock.json packages/mobile/package-lock.json packages/wasm-scheduler/Cargo.lock packages/api/uv.lock packages/scheduler/uv.lock packages/mcp/uv.lock"
LOCKFILES="${OSV_LOCKFILES:-$DEFAULT_LOCKFILES}"

fallback() {
  # $1 = reason. Scan the branch's files as they are.
  echo "osv-merged-lockfiles: $1 - scanning the BRANCH copy of every lockfile (not merged-result semantics)"
  for f in $LOCKFILES; do echo "osv-lockfile: $f -> branch ($1)"; done
}

swap() {
  local target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}"
  if [ "${CI_PIPELINE_SOURCE:-}" != "merge_request_event" ] || [ -z "$target" ]; then
    echo "osv-merged-lockfiles: not a merge-request pipeline - scanning the branch as-is"
    return 0
  fi
  if [ -n "${CI_PROJECT_DIR:-}" ]; then
    git config --global --add safe.directory "$CI_PROJECT_DIR" 2>/dev/null || true
  fi
  local fetch_err
  if ! fetch_err="$(git fetch --quiet origin "+refs/heads/$target:refs/remotes/origin/$target" 2>&1)"; then
    # First line only: enough to tell auth from network from a missing ref.
    fallback "could not fetch origin/$target: $(sed -n 1p <<<"$fetch_err" | cut -c1-200)"
    return 0
  fi
  local base
  if ! base="$(git merge-base "origin/$target" HEAD 2>/dev/null)" || [ -z "$base" ]; then
    fallback "no merge base between origin/$target and HEAD"
    return 0
  fi
  local f tmp
  for f in $LOCKFILES; do
    if ! git diff --quiet "$base" HEAD -- "$f"; then
      echo "osv-lockfile: $f -> branch (the MR changes it)"
      continue
    fi
    tmp="$(mktemp)"
    if git show "origin/$target:$f" > "$tmp" 2>/dev/null; then
      cat "$tmp" > "$f"
      echo "osv-lockfile: $f -> target origin/$target (the MR does not change it)"
    else
      echo "osv-lockfile: $f -> branch (absent on origin/$target)"
    fi
    rm -f "$tmp"
  done
}

self_test() {
  # Fixture repos must not inherit a hook's GIT_DIR/GIT_INDEX_FILE (#5198).
  unset $(git rev-parse --local-env-vars)
  local root origin work fail=0 out
  root="$(mktemp -d)"
  origin="$root/origin.git"
  work="$root/work"
  git init -q --bare -b main "$origin"
  git clone -q "$origin" "$work" 2>/dev/null
  (
    cd "$work" || exit 1
    git config user.email t@example.com && git config user.name t
    git checkout -q -b main
    printf 'old\n' > untouched.lock && printf 'old\n' > touched.lock && printf 'old\n' > gone.lock
    git add . && git commit -q -m base && git push -q origin main
    git checkout -q -b mr
    printf 'branch-edit\n' > touched.lock
    git commit -q -am "mr change" && git push -q origin mr
    git checkout -q main
    printf 'fixed-on-main\n' > untouched.lock && printf 'fixed-on-main\n' > touched.lock && git rm -q gone.lock
    git commit -q -am "main fixes both" && git push -q origin main
    git checkout -q mr
  ) || { echo "self-test: fixture setup failed"; rm -rf "$root"; return 1; }

  check() { # name file want
    local got
    got="$(cat "$work/$2")"
    if [ "$got" = "$3" ]; then echo "self-test ok: $1"; else echo "self-test FAIL: $1 ($2 is '$got', want '$3')"; fail=1; fi
  }
  run() { # target -> output on stdout
    (cd "$work" && OSV_LOCKFILES="untouched.lock touched.lock" CI_PIPELINE_SOURCE=merge_request_event \
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME="$1" bash "$SELF" 2>&1)
  }

  out="$(run main)"; echo "$out"
  check "untouched lockfile takes the target copy" untouched.lock "fixed-on-main"
  check "touched lockfile keeps the branch copy" touched.lock "branch-edit"
  case "$out" in *"untouched.lock -> target"*"touched.lock -> branch"*) echo "self-test ok: one line per lockfile";; *) echo "self-test FAIL: per-lockfile lines missing"; fail=1;; esac

  (cd "$work" && git checkout -q -- . && git checkout -q mr -- untouched.lock) 
  printf 'old\n' > "$work/untouched.lock"
  out="$(run no-such-branch)"; echo "$out"
  check "fetch failure scans the branch copy" untouched.lock "old"
  check "fetch failure keeps the touched branch copy" touched.lock "branch-edit"
  case "$out" in *"could not fetch origin/no-such-branch: "?*) echo "self-test ok: failure says why";; *) echo "self-test FAIL: failure reason not printed"; fail=1;; esac

  out="$(cd "$work" && OSV_LOCKFILES="untouched.lock" CI_PIPELINE_SOURCE=push bash "$SELF" 2>&1)"
  check "non-MR pipeline leaves files alone" untouched.lock "old"
  case "$out" in *"not a merge-request pipeline"*) echo "self-test ok: non-MR is a no-op";; *) echo "self-test FAIL: non-MR not reported"; fail=1;; esac

  # A lockfile the MR does not change and the target no longer has: keep the branch copy.
  git -C "$work" checkout -q -f mr 2>/dev/null
  out="$(cd "$work" && OSV_LOCKFILES="gone.lock" CI_PIPELINE_SOURCE=merge_request_event \
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME=main bash "$SELF" 2>&1)"; echo "$out"
  check "lockfile absent on the target keeps the branch copy" gone.lock "old"
  case "$out" in *"gone.lock -> branch (absent on origin/main)"*) echo "self-test ok: absence is reported";; *) echo "self-test FAIL: absence not reported"; fail=1;; esac

  # A --depth=1 clone has no merge base with the target: fall back and say why.
  local shallow="$root/shallow"
  git clone -q --depth=1 --branch mr "file://$origin" "$shallow" 2>/dev/null
  printf 'shallow-old\n' > "$shallow/untouched.lock"
  out="$(cd "$shallow" && OSV_LOCKFILES="untouched.lock" CI_PIPELINE_SOURCE=merge_request_event \
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME=main bash "$SELF" 2>&1)"; echo "$out"
  got="$(cat "$shallow/untouched.lock")"
  if [ "$got" = "shallow-old" ]; then echo "self-test ok: shallow clone keeps the branch copy"; else echo "self-test FAIL: shallow clone changed untouched.lock to '$got'"; fail=1; fi
  case "$out" in *"no merge base between origin/main and HEAD"*) echo "self-test ok: shallow clone says why";; *) echo "self-test FAIL: shallow clone reason not printed"; fail=1;; esac

  rm -rf "$root"
  return "$fail"
}

SELF="${BASH_SOURCE[0]}"
case "$SELF" in /*) ;; *) SELF="$PWD/$SELF" ;; esac
case "${1:-}" in
  --list) for f in $LOCKFILES; do echo "$f"; done ;;
  --self-test) self_test ;;
  "") swap ;;
  *) echo "usage: $0 [--list|--self-test]" >&2; exit 3 ;;
esac
