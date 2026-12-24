#!/usr/bin/env bash
# scripts/tests/wt-prune.test.sh
#
# Unit test for how `wt prune` decides a worktree's branch has merged (#3747).
#
# The bug: prune counted a branch as merged only when its local tip was an
# ancestor of origin/main. A tip rewritten after its last push — an amend, a
# local rebase, a GitLab server-side rebase — never reaches main by SHA even
# though its content did, so prune warned "local commits NOT in origin/main" and
# kept the worktree forever. Merged worktrees piled up past the WIP cap.
#
# The fix must not trade a false keep for a false prune, so each widened path
# has a near-identical negative twin that must SURVIVE: a squash merge whose MR
# head does not match the local tip, and a branch where only SOME of the patches
# reached main. Each positive case also asserts the ancestor test really fails
# for it — otherwise it would pass on the unfixed script and prove nothing.
#
# #5509 adds two more: a tip that is an earlier version of a merged MR (rebased
# before merge), and a never-pushed branch whose every patch is in main (bundled
# into another MR). Each has surviving twins too.
#
# `glab` is stubbed: the sandbox has no GitLab. A real glab would fail every MR
# lookup (so the squash case could never pass) and, through clear_lock, could
# act on the real project's issues.
#
# scripts/wt must stay bash-3.2 clean (macOS default bash); CI runs bash 5.
#
# Run: bash scripts/tests/wt-prune.test.sh

set -euo pipefail

# Fixture repos must not inherit a hook's GIT_DIR/GIT_INDEX_FILE (#5198).
unset $(git rev-parse --local-env-vars)

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WT="$REPO_ROOT/scripts/wt"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
pass=0
check() {
  local desc="$1" rc="$2"
  if [[ "$rc" -eq 0 ]]; then
    pass=$((pass + 1))
  else
    echo "  FAIL: $desc"
    fail=$((fail + 1))
  fi
}

# `glab api …` answers by URL: a versions URL prints $GLAB_STUB_VERSIONS and exits
# $GLAB_STUB_VERSIONS_RC; anything else prints $GLAB_STUB_JSON (both default to
# an empty list). The versions branch drains stdin, so a caller that forgets
# </dev/null loses its worktree list. Every other call — the issue label/note
# writes clear_lock makes — succeeds and does nothing.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/glab" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "api" ]]; then
  case "${2:-}" in
    */versions*)
      cat >/dev/null
      printf '%s\n' "${GLAB_STUB_VERSIONS:-[]}"
      exit "${GLAB_STUB_VERSIONS_RC:-0}" ;;
  esac
  printf '%s\n' "${GLAB_STUB_JSON:-[]}"
  exit "${GLAB_STUB_LIST_RC:-0}"
fi
[[ -z "${GLAB_STUB_LOG:-}" ]] || printf '%s\n' "$*" >> "$GLAB_STUB_LOG"
exit 0
EOF
chmod +x "$TMP/bin/glab"
# Fails `git worktree remove` of exactly $STUB_FAIL_REMOVE; all else is real git.
cat > "$TMP/bin/git" <<EOF
#!/usr/bin/env bash
if [[ -n "\${STUB_FAIL_REMOVE:-}" && " \$* " == *" worktree remove "* && "\${!#}" == "\$STUB_FAIL_REMOVE" ]]; then
  echo "fatal: stubbed remove failure" >&2
  exit 128
fi
exec "$(command -v git)" "\$@"
EOF
chmod +x "$TMP/bin/git"
export PATH="$TMP/bin:$PATH"
# Sandbox worktrees are seconds old; without this every case is a grace-window keep.
export TRUEPPM_WT_GRACE_MIN=0

# mk_repo <dir> — a repo on main with an origin holding main.
mk_repo() {
  local d="$1"
  mkdir -p "$d"
  ( cd "$d"
    git init -q -b main
    git config user.email t@t.co
    git config user.name  t
    echo base > README.md
    git add -A
    git commit -qm init
    git init -q --bare "$d.origin.git"
    git remote add origin "$d.origin.git"
    git push -q origin main
    git fetch -q origin
  )
}

# commit_in <dir> <name> — one commit adding <name>.txt.
commit_in() {
  echo "$2" > "$1/$2.txt"
  git -C "$1" add "$2.txt"
  git -C "$1" commit -qm "$2"
}

# add_wt <repo> <branch> <commits> — a worktree on <branch> with N commits, pushed
# WITH an upstream (prune skips never-pushed branches). Prints the worktree path.
add_wt() {
  local d="$1" b="$2" n="$3" p i
  p="$d.wt.${b//\//-}"
  git -C "$d" worktree add -q -b "$b" "$p" main 2>/dev/null
  for (( i = 1; i <= n; i++ )); do commit_in "$p" "${b//\//-}-$i"; done
  git -C "$p" push -q -u origin "$b" 2>/dev/null
  printf '%s' "$p"
}

# land <repo> <branch> — publish main and delete the branch on origin, which is
# what GitLab's merge + remove_source_branch_after_merge leaves behind.
land() {
  git -C "$1" push -q origin main 2>/dev/null
  git -C "$1" push -q origin --delete "$2" 2>/dev/null
}

RUN_OUT=""
RUN_RC=0
prune_in() { # prune_in <repo> [glab json] [prune flag]
  set +e
  RUN_OUT="$( cd "$1" && GLAB_STUB_JSON="${2:-[]}" bash "$WT" prune ${3:+"$3"} 2>&1 )"
  RUN_RC=$?
  set -e
}

not_ancestor() { # 0 when the branch tip is NOT in main's history
  ! git -C "$1" merge-base --is-ancestor "$2" main
}

# --- Case 1 (control): a merge-commit merge is pruned -----------------------
echo "Case 1: merge-commit merge"
D="$TMP/c1"; mk_repo "$D"
P="$(add_wt "$D" feat/1-merge 1)"
git -C "$D" merge -q --no-ff feat/1-merge -m "Merge feat/1-merge"
land "$D" feat/1-merge
prune_in "$D"
check "a merged, remote-deleted worktree is removed"  "$([[ ! -d "$P" ]]; echo $?)"
check "…with the report mass_merge relies on"         "$(grep -q 'removed (merged to main, remote gone)' <<<"$RUN_OUT"; echo $?)"

# --- Case 2: tip rewritten after its last push (the reported bug) -----------
echo "Case 2: local tip rewritten after push"
D="$TMP/c2"; mk_repo "$D"
P="$(add_wt "$D" chore/2-amended 1)"
git -C "$D" merge -q --no-ff chore/2-amended -m "Merge chore/2-amended"
land "$D" chore/2-amended
git -C "$P" commit -q --amend -m "reworded after the push"
check "precondition: the rewritten tip is not an ancestor of main" "$(not_ancestor "$D" chore/2-amended; echo $?)"
prune_in "$D"
check "a rewritten tip whose patch is in main is removed"  "$([[ ! -d "$P" ]]; echo $?)"
check "…and says why"                                      "$(grep -q 'every patch already in main' <<<"$RUN_OUT"; echo $?)"

# --- Case 3: squash merge, merged MR head == local tip ---------------------
echo "Case 3: squash merge matched by MR head"
D="$TMP/c3"; mk_repo "$D"
P="$(add_wt "$D" feat/3-squash 2)"
git -C "$D" merge -q --squash feat/3-squash >/dev/null && git -C "$D" commit -qm "squashed"
land "$D" feat/3-squash
TIP="$(git -C "$D" rev-parse feat/3-squash)"
check "precondition: not an ancestor"               "$(not_ancestor "$D" feat/3-squash; echo $?)"
CHERRY="$(git -C "$D" cherry main feat/3-squash)"
check "precondition: git cherry cannot see it"      "$([[ "$CHERRY" == *"+ "* ]]; echo $?)"
prune_in "$D" "[{\"iid\": 1, \"sha\": \"$TIP\"}]"
check "a squash merge whose MR head is the tip is removed" "$([[ ! -d "$P" ]]; echo $?)"

# --- Case 4: squash merge, but the MR head is NOT the local tip -------------
# The local branch carries a commit the merged MR never had. Must survive.
echo "Case 4: squash merge, MR head differs"
D="$TMP/c4"; mk_repo "$D"
P="$(add_wt "$D" feat/4-squash 2)"
git -C "$D" merge -q --squash feat/4-squash >/dev/null && git -C "$D" commit -qm "squashed"
land "$D" feat/4-squash
prune_in "$D" '[{"iid": 1, "sha": "0000000000000000000000000000000000000000"}]'
check "a squash merge whose MR head differs is kept"  "$([[ -d "$P" ]]; echo $?)"
check "…with the not-in-main warning"                 "$(grep -q 'NOT in origin/main' <<<"$RUN_OUT"; echo $?)"

# --- Case 5: only some of the branch's patches reached main -----------------
echo "Case 5: partially landed branch"
D="$TMP/c5"; mk_repo "$D"
P="$(add_wt "$D" fix/5-partial 2)"
git -C "$D" cherry-pick "$(git -C "$P" rev-parse HEAD~1)" >/dev/null
land "$D" fix/5-partial
prune_in "$D"
check "a branch with an unlanded patch is kept"       "$([[ -d "$P" ]]; echo $?)"

# --- Case 6: a tracked harness file is not work; a tracked source file is ---
echo "Case 6: tracked .envrc vs tracked source change"
D="$TMP/c6"; mk_repo "$D"
echo "export A=1" > "$D/.envrc"
git -C "$D" add .envrc && git -C "$D" commit -qm "track envrc" && git -C "$D" push -q origin main 2>/dev/null
P="$(add_wt "$D" feat/6-envrc 1)"
Q="$(add_wt "$D" feat/6-readme 1)"
git -C "$D" merge -q --no-ff feat/6-envrc  -m "Merge feat/6-envrc"
git -C "$D" merge -q --no-ff feat/6-readme -m "Merge feat/6-readme"
land "$D" feat/6-envrc
git -C "$D" push -q origin --delete feat/6-readme 2>/dev/null
echo "export A=2" > "$P/.envrc"
echo "local edit" >> "$Q/README.md"
prune_in "$D"
check "a merged worktree with only a modified tracked .envrc is removed" "$([[ ! -d "$P" ]]; echo $?)"
check "a merged worktree with a modified tracked source file is kept"   "$([[ -d "$Q" ]]; echo $?)"

# --- Case 8: prune run from a linked worktree's hook (#5198) ---------------
# `make pre-push` ends with `wt prune`, run by git's pre-push hook, which exports
# GIT_DIR and GIT_INDEX_FILE for the PUSHING worktree. Inherited, `git -C <other>`
# reads the pushing worktree's branch and index, so a merged sibling is misjudged.
echo "Case 8: prune under an inherited GIT_DIR/GIT_INDEX_FILE"
D="$TMP/c8"; mk_repo "$D"
M="$(add_wt "$D" feat/8-merged 1)"
H="$(add_wt "$D" feat/8-pusher 1)"
git -C "$D" merge -q --no-ff feat/8-merged -m "Merge feat/8-merged"
land "$D" feat/8-merged
H_GITDIR="$(git -C "$H" rev-parse --absolute-git-dir)"
set +e
RUN_OUT="$( cd "$H" && GIT_DIR="$H_GITDIR" GIT_INDEX_FILE="$H_GITDIR/index" \
  GLAB_STUB_JSON='[]' bash "$WT" prune 2>&1 )"
set -e
check "a merged sibling is removed when prune inherits GIT_DIR"  "$([[ ! -d "$M" ]]; echo $?)"
check "the pushing worktree is kept"                             "$([[ -d "$H" ]]; echo $?)"
check "the pushing worktree's branch still resolves"             "$(git -C "$D" rev-parse -q --verify feat/8-pusher >/dev/null; echo $?)"

# --- Case 9: MR rebased before merge, local tip is an older version (#5509) -
# mk_rebased <dir> <branch> — push a branch, then squash-land a conflict-resolved
# rebase of it, so no patch in main matches the local one. Sets P, TIP, HEAD2.
mk_rebased() {
  local d="$1" b="$2"
  mk_repo "$d"
  P="$(add_wt "$d" "$b" 0)"
  echo mine > "$P/README.md"
  git -C "$P" commit -qam mine
  git -C "$P" push -q origin "$b" 2>/dev/null
  echo theirs > "$d/README.md"
  git -C "$d" commit -qam theirs
  echo resolved > "$d/README.md"
  git -C "$d" commit -qam "mine, rebased over a conflict"
  HEAD2="$(git -C "$d" rev-parse HEAD)"
  TIP="$(git -C "$d" rev-parse "$b")"
  land "$d" "$b"
}
mr_row() { # mr_row <head sha> [target] [state]
  printf '[{"iid": 7, "sha": "%s", "target_branch": "%s", "state": "%s"}]' \
    "$1" "${2:-main}" "${3:-merged}"
}
versions() { # versions <older head sha>
  printf '[{"head_commit_sha": "%s"}, {"head_commit_sha": "%s"}]' "$HEAD2" "$1"
}
OTHER=0000000000000000000000000000000000000000
NOTE='local tip is an earlier version of the merged MR'

echo "Case 9: local tip is an older MR version"
mk_rebased "$TMP/c9" feat/9-rebased; D="$TMP/c9"
check "precondition: not an ancestor"           "$(not_ancestor "$D" feat/9-rebased; echo $?)"
CHERRY="$(git -C "$D" cherry main feat/9-rebased)"
check "precondition: git cherry shows +"        "$([[ "$CHERRY" == *"+ "* ]]; echo $?)"
check "precondition: MR head differs from tip"  "$([[ "$HEAD2" != "$TIP" ]]; echo $?)"
GLAB_STUB_VERSIONS="$(versions "$TIP")" prune_in "$D" "$(mr_row "$HEAD2")"
check "an older-version tip is removed"         "$([[ ! -d "$P" ]]; echo $?)"
check "…with the note"                          "$(grep -q "removed (merged to main, remote gone; $NOTE)" <<<"$RUN_OUT"; echo $?)"
check "…and the branch ref still resolves"      "$(git -C "$D" rev-parse -q --verify feat/9-rebased >/dev/null; echo $?)"

# keep_twin <name> <desc> <mr json|same> <versions json|same> [versions rc]
keep_twin() {
  local d="$TMP/$1" mrs="$3" vers="$4"
  mk_rebased "$d" "feat/$1"
  [[ "$mrs" != same ]]  || mrs="$(mr_row "$HEAD2")"
  [[ "$vers" != same ]] || vers="$(versions "$TIP")"
  GLAB_STUB_VERSIONS="$vers" GLAB_STUB_VERSIONS_RC="${5:-0}" prune_in "$d" "$mrs"
  check "$2 is kept"                  "$([[ -d "$P" ]]; echo $?)"
  check "$2: not-in-main warning"     "$(grep -q 'NOT in origin/main' <<<"$RUN_OUT"; echo $?)"
}
keep_twin c10 "a tip matching no version"      same "[{\"head_commit_sha\": \"$OTHER\"}]"
keep_twin c11 "an empty MR list"               "[]" same
keep_twin c12 "an MR into another branch"      "$(mr_row "$OTHER" release/1)" same
keep_twin c13 "an open MR"                     "$(mr_row "$OTHER" main opened)" same
keep_twin c14 "an MR closed unmerged"          "$(mr_row "$OTHER" main closed)" same
keep_twin c15 "a non-integer iid"              '[{"iid": "7", "target_branch": "main", "state": "merged"}]' same
keep_twin c16 "a failed versions call that printed a match" same same 1
keep_twin c17 "an unparseable versions reply"  same '<html>502</html>'

echo "Case 34: a failed MR list call that printed a match"
mk_rebased "$TMP/c34" feat/34-list-rc; D="$TMP/c34"
GLAB_STUB_LIST_RC=124 GLAB_STUB_VERSIONS="$(versions "$TIP")" prune_in "$D" "$(mr_row "$HEAD2")"
check "a failed list call that printed a match is kept"  "$([[ -d "$P" ]]; echo $?)"
check "…with the not-in-main warning"                    "$(grep -q 'NOT in origin/main' <<<"$RUN_OUT"; echo $?)"

echo "Case 35: older MR version, but dirty"
mk_rebased "$TMP/c35" feat/35-dirty; D="$TMP/c35"
echo wip > "$P/wip.txt"
GLAB_STUB_VERSIONS="$(versions "$TIP")" prune_in "$D" "$(mr_row "$HEAD2")"
check "a dirty older-version worktree is kept"  "$([[ -d "$P" ]]; echo $?)"
check "…as local work"                          "$(grep -q 'merged but has local work' <<<"$RUN_OUT"; echo $?)"

echo "Case 18: the glab calls do not eat the worktree list"
mk_rebased "$TMP/c18" feat/18-a; D="$TMP/c18"
P1="$P"; T1="$TIP"
Q1="$(add_wt "$D" feat/18-b 1)"; Q2="$(add_wt "$D" feat/18-c 1)"
git -C "$D" merge -q --no-ff feat/18-b -m "Merge feat/18-b"
git -C "$D" merge -q --no-ff feat/18-c -m "Merge feat/18-c"
git -C "$D" push -q origin main 2>/dev/null
git -C "$D" push -q origin --delete feat/18-b feat/18-c 2>/dev/null
GLAB_STUB_VERSIONS="$(versions "$T1")" prune_in "$D" "$(mr_row "$HEAD2")"
check "the rebased worktree is removed"         "$([[ ! -d "$P1" ]]; echo $?)"
check "both worktrees after it are visited"     "$([[ ! -d "$Q1" && ! -d "$Q2" ]]; echo $?)"

# --- Case 19: never pushed, every patch landed through another branch -------
# mk_unpushed <dir> <branch> <commits> — like add_wt, but never pushed. Sets P.
mk_unpushed() {
  local d="$1" b="$2" n="$3" i
  mk_repo "$d"
  P="$d.wt.${b//\//-}"
  git -C "$d" worktree add -q --no-track -b "$b" "$P" main 2>/dev/null
  for (( i = 1; i <= n; i++ )); do commit_in "$P" "${b//\//-}-$i"; done
}
# bundle <dir> <commit...> — cherry-pick onto a main that has moved, and publish.
bundle() {
  local d="$1"; shift
  commit_in "$d" sibling
  git -C "$d" cherry-pick "$@" >/dev/null
  git -C "$d" push -q origin main 2>/dev/null
}
kept_unpushed() { # kept_unpushed <desc>
  check "$1 is kept"                     "$([[ -d "$P" ]]; echo $?)"
  check "$1: reported as never pushed"   "$(grep -q 'never pushed — skipped' <<<"$RUN_OUT"; echo $?)"
}

echo "Case 19: bundled, never pushed"
D="$TMP/c19"; mk_unpushed "$D" feat/19-bundled 2
bundle "$D" feat/19-bundled~1 feat/19-bundled
prune_in "$D"
check "a never-pushed, fully landed worktree is removed" "$([[ ! -d "$P" ]]; echo $?)"
check "…and says why"  "$(grep -q 'removed (merged to main, never pushed; every patch already in main)' <<<"$RUN_OUT"; echo $?)"
check "…without the phrase mass_merge reads"             "$(! grep -q 'remote gone' <<<"$RUN_OUT"; echo $?)"
check "…and the branch ref still resolves"               "$(git -C "$D" rev-parse -q --verify feat/19-bundled >/dev/null; echo $?)"

echo "Case 20: never pushed, no commits of its own"
D="$TMP/c20"; mk_unpushed "$D" feat/20-fresh 0
commit_in "$D" sibling; git -C "$D" push -q origin main 2>/dev/null
prune_in "$D"
kept_unpushed "a fresh worktree"

echo "Case 21: never pushed, one patch missing"
D="$TMP/c21"; mk_unpushed "$D" feat/21-partial 2
bundle "$D" feat/21-partial~1
prune_in "$D"
kept_unpushed "a partly landed worktree"

echo "Case 22: never pushed, contains a merge commit"
D="$TMP/c22"; mk_unpushed "$D" feat/22-merge 1
# Merge main BEFORE the bundle lands, with a change that exists only in the merge
# commit: cherry then shows no `+`, so only the merge guard can keep it.
commit_in "$D" earlier
git -C "$P" merge -q --no-ff --no-commit main >/dev/null
echo only-in-the-merge > "$P/resolution.txt"
git -C "$P" add resolution.txt
git -C "$P" commit -qm "Merge main"
bundle "$D" feat/22-merge~1
CHERRY="$(git -C "$D" cherry main feat/22-merge)"
check "precondition: cherry reports every patch landed" \
      "$([[ -n "$CHERRY" && "$CHERRY" != *"+ "* ]]; echo $?)"
prune_in "$D"
kept_unpushed "a branch with a merge commit"

echo "Case 23: never pushed, landed but dirty"
D="$TMP/c23"; mk_unpushed "$D" feat/23-dirty 1
bundle "$D" feat/23-dirty
echo wip > "$P/wip.txt"
prune_in "$D"
check "a landed but dirty worktree is kept"  "$([[ -d "$P" ]]; echo $?)"
check "…as local work"                       "$(grep -q 'merged but has local work' <<<"$RUN_OUT"; echo $?)"

echo "Case 24: no upstream but still on origin"
D="$TMP/c24"; mk_unpushed "$D" feat/24-on-origin 1
git -C "$P" push -q origin feat/24-on-origin 2>/dev/null
bundle "$D" feat/24-on-origin
prune_in "$D"
check "a branch still on origin is kept"     "$([[ -d "$P" ]]; echo $?)"
check "…and says so"                         "$(grep -q 'still on origin — skipped' <<<"$RUN_OUT"; echo $?)"

echo "Case 25: never pushed, landed, inside the grace window"
D="$TMP/c25"; mk_unpushed "$D" feat/25-young 1
bundle "$D" feat/25-young
# The age comes from the .wt-owner marker or the directory mtime: both are new.
TRUEPPM_WT_GRACE_MIN=30 prune_in "$D"
check "a young landed worktree is kept"      "$([[ -d "$P" ]]; echo $?)"
check "…by the grace window"                 "$(grep -q 'grace) — skipped' <<<"$RUN_OUT"; echo $?)"

# --- Case 26: one worktree must never abort the run -------------------------
# locked_pair <dir> <n> — two landed never-pushed worktrees. The first is locked,
# sorts first and has a space in its path. Sets P (locked) and Q.
locked_pair() {
  local d="$1" n="$2"
  mk_unpushed "$d" "feat/$n-a" 1
  git -C "$d" worktree move "$P" "$P locked"
  P="$P locked"
  Q="$d.wt.feat-$n-b"
  git -C "$d" worktree add -q --no-track -b "feat/$n-b" "$Q" main 2>/dev/null
  commit_in "$Q" "feat-$n-b-1"
  bundle "$d" "feat/$n-a" "feat/$n-b"
  git -C "$d" worktree lock --reason "agent running" "$P"
}
check_locked_pair() { # check_locked_pair <desc>
  check "$1: the locked worktree is kept"    "$([[ -d "$P" ]]; echo $?)"
  check "$1: …and says so"                   "$(grep -q 'feat/[0-9]*-a: locked — skipped' <<<"$RUN_OUT"; echo $?)"
  check "$1: the next worktree is removed"   "$([[ ! -d "$Q" ]]; echo $?)"
  check "$1: exit status 0"                  "$([[ "$RUN_RC" -eq 0 ]]; echo $?)"
  check "$1: counted in the summary"         "$(grep -q 'Pruned: 1\. .*Kept: 1\.' <<<"$RUN_OUT"; echo $?)"
}

echo "Case 26: a locked worktree, then a landed one"
locked_pair "$TMP/c26" 26
prune_in "$TMP/c26"
check_locked_pair "locked"

echo "Case 27: the same under --force"
locked_pair "$TMP/c27" 27
prune_in "$TMP/c27" '[]' --force
check_locked_pair "locked, --force"

echo "Case 28: a locked pushed-and-merged worktree"
D="$TMP/c28"; mk_repo "$D"
P="$(add_wt "$D" feat/28-locked 1)"
git -C "$D" merge -q --no-ff feat/28-locked -m "Merge feat/28-locked"
land "$D" feat/28-locked
git -C "$D" worktree lock "$P"
prune_in "$D"
check "a locked merged worktree is kept"   "$([[ -d "$P" ]]; echo $?)"
check "…with exit status 0"                "$([[ "$RUN_RC" -eq 0 ]]; echo $?)"
check "…and says so"                       "$(grep -q 'feat/28-locked: locked — skipped' <<<"$RUN_OUT"; echo $?)"

echo "Case 29: a remove that fails for another reason"
D="$TMP/c29"; mk_unpushed "$D" feat/29-a 1
Q="$D.wt.feat-29-b"
git -C "$D" worktree add -q --no-track -b feat/29-b "$Q" main 2>/dev/null
commit_in "$Q" feat-29-b-1
bundle "$D" feat/29-a feat/29-b
LEDGER="$D/.git/trueppm-wt-reservations.tsv"
printf 'adr\tadr\t9001\tfeat/29-a\n' > "$LEDGER"
# The stub matches the path as git lists it (not through a symlinked TMPDIR).
STUB_FAIL_REMOVE="$(cd "$P" && pwd -P)" GLAB_STUB_LOG="$D.glab.log" prune_in "$D"
check "a worktree git cannot remove is kept"  "$([[ -d "$P" ]]; echo $?)"
check "…and says so"                          "$(grep -q 'feat/29-a: could not remove the worktree — kept' <<<"$RUN_OUT"; echo $?)"
check "…the next worktree is removed"         "$([[ ! -d "$Q" ]]; echo $?)"
check "…with exit status 0"                   "$([[ "$RUN_RC" -eq 0 ]]; echo $?)"
check "…counted as kept, not pruned"          "$(grep -q 'Pruned: 1\. .*Kept: 1\.' <<<"$RUN_OUT"; echo $?)"
check "…its reservation is not released"      "$(grep -q 'feat/29-a' "$LEDGER"; echo $?)"
check "…its issue lock is not released"       "$(! grep -q 'feat/29-a' "$D.glab.log"; echo $?)"
check "precondition: the removed one did release" "$(grep -q 'feat/29-b' "$D.glab.log"; echo $?)"

echo "Case 30: an unreadable .envrc"
D="$TMP/c30"; mk_unpushed "$D" feat/30-envrc 1
bundle "$D" feat/30-envrc
echo 'export A=1' > "$P/.envrc"; chmod 000 "$P/.envrc"
if [[ -r "$P/.envrc" ]]; then
  echo "  skipped: this user can read a mode-000 file"
else
  prune_in "$D"
  check "an unreadable .envrc does not end the run" "$([[ "$RUN_RC" -eq 0 && ! -d "$P" ]]; echo $?)"
fi

# --- Case 31: the `mr` path only trusts a merged MR into main ---------------
# The row's sha IS the local tip, so only the target and state filters keep it.
# mr_twin <name> <desc> <target> <state>
mr_twin() {
  local d="$TMP/$1" tip
  mk_repo "$d"
  P="$(add_wt "$d" "feat/$1" 2)"
  git -C "$d" merge -q --squash "feat/$1" >/dev/null && git -C "$d" commit -qm squashed
  land "$d" "feat/$1"
  tip="$(git -C "$d" rev-parse "feat/$1")"
  prune_in "$d" "$(mr_row "$tip" "$3" "$4")"
  check "$2 with the local tip as sha is kept"  "$([[ -d "$P" ]]; echo $?)"
}
echo "Case 31: matching sha, wrong target or state"
mr_twin c31 "an MR into another branch" release/1 merged
mr_twin c32 "an open MR"                main opened
mr_twin c33 "an MR closed unmerged"     main closed

# --- Case 7: the new code stays bash-3.2 clean -----------------------------
echo "Case 7: bash-3.2 constructs"
body="$(awk '/^merged_mr_has_sha\(\) \{/,/^cmd_prune\(\) \{/' "$WT")"
check "helpers were found (guards the static check below)" "$([[ -n "$body" ]]; echo $?)"
check "no bash-4 constructs (mapfile, declare -A, \${x,,})" \
      "$(grep -Eq 'mapfile|readarray|declare -A|\$\{[a-z_]+,,\}' <<<"$body" && echo 1 || echo 0)"

echo ""
echo "wt-prune: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
