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
# into another MR). Each has surviving twins too, and so does every step on the way
# to a removal that can fail: a failure must read as "keep", never as "clean".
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
# an empty list). Every merge-request call drains stdin, so a caller that forgets
# </dev/null loses its worktree list. Every other call — the issue label/note
# writes clear_lock makes — succeeds and does nothing.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/glab" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "api" ]]; then
  case "${2:-}" in */merge_requests*) cat >/dev/null ;; esac
  case "${2:-}" in
    */versions*)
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
# Fails `git worktree remove` of exactly $STUB_FAIL_REMOVE, and any git call whose
# arguments match the glob $STUB_FAIL_GIT (printing $STUB_FAIL_OUT first). All else
# is real git.
cat > "$TMP/bin/git" <<EOF
#!/usr/bin/env bash
if [[ -n "\${STUB_FAIL_REMOVE:-}" && " \$* " == *" worktree remove "* && "\${!#}" == "\$STUB_FAIL_REMOVE" ]]; then
  echo "fatal: stubbed remove failure" >&2
  exit 128
fi
if [[ -n "\${STUB_FAIL_GIT:-}" && " \$* " == \$STUB_FAIL_GIT ]]; then
  printf '%s\n' "\${STUB_FAIL_OUT:-}"
  exit 1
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

# merged_pair <dir> <n> — two pushed-and-merged worktrees: P (visited first) and Q.
merged_pair() {
  local d="$1" n="$2"
  mk_repo "$d"
  P="$(add_wt "$d" "feat/$n-a" 1)"; Q="$(add_wt "$d" "feat/$n-b" 1)"
  git -C "$d" merge -q --no-ff "feat/$n-a" -m "Merge feat/$n-a"
  git -C "$d" merge -q --no-ff "feat/$n-b" -m "Merge feat/$n-b"
  land "$d" "feat/$n-a"; land "$d" "feat/$n-b"
}

echo "Case 29: a remove that fails for another reason"
merged_pair "$TMP/c29" 29; D="$TMP/c29"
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

echo "Case 36: a failed MR list call whose printed row is the local tip"
D="$TMP/c36"; mk_repo "$D"
P="$(add_wt "$D" feat/36-list-rc 2)"
git -C "$D" merge -q --squash feat/36-list-rc >/dev/null && git -C "$D" commit -qm squashed
land "$D" feat/36-list-rc
GLAB_STUB_LIST_RC=124 prune_in "$D" "$(mr_row "$(git -C "$D" rev-parse feat/36-list-rc)")"
check "a failed list call that printed the tip is kept"  "$([[ -d "$P" ]]; echo $?)"

# --- Case 37: a new worktree on a reused, already-landed branch ref ---------
# Prune keeps the ref and `wt new` reuses it, so a reopened issue starts on a tip
# that already counts as landed. OLD dates the first round's commits before it.
OLD='2020-01-01T00:00:00Z'
reuse() { # reuse <dir> <branch> — replace P by a new worktree on the same ref
  git -C "$1" worktree remove --force "$P"
  git -C "$1" worktree add -q "$P" "$2" 2>/dev/null
}
# back <dir> <branch> — restore P if a broken prune removed it, so that one failure
# does not end the suite.
back() { [[ -d "$P" ]] || git -C "$1" worktree add -q "$P" "$2" 2>/dev/null; }
kept_reused() { # kept_reused <desc>
  check "$1 is kept"            "$([[ -d "$P" ]]; echo $?)"
  check "$1: …and says so"      "$(grep -q ': no commit since this worktree was created — skipped' <<<"$RUN_OUT"; echo $?)"
  check "$1: counted as kept"   "$(grep -q 'Pruned: 0\. .*Kept: 1\.' <<<"$RUN_OUT"; echo $?)"
}
reused_bundled() { # reused_bundled <dir> <branch>
  GIT_COMMITTER_DATE="$OLD" mk_unpushed "$1" "$2" 1
  bundle "$1" "$2"
  reuse "$1" "$2"
}

echo "Case 37: reused ref, never pushed, landed"
D="$TMP/c37"; reused_bundled "$D" feat/37-again
prune_in "$D"
kept_reused "a reused bundled branch"
back "$D" feat/37-again
prune_in "$D" '[]' --force
kept_reused "a reused bundled branch, --force"
# The twin: the same worktree once it has a commit of its own that landed too.
back "$D" feat/37-again
commit_in "$P" second-round
git -C "$D" cherry-pick feat/37-again >/dev/null
git -C "$D" push -q origin main 2>/dev/null
prune_in "$D"
check "…and removed once a commit made in it has landed" "$([[ ! -d "$P" ]]; echo $?)"

echo "Case 38: reused ref, tip is an older MR version"
D="$TMP/c38"; GIT_COMMITTER_DATE="$OLD" mk_rebased "$D" feat/38-again
reuse "$D" feat/38-again
GLAB_STUB_VERSIONS="$(versions "$TIP")" prune_in "$D" "$(mr_row "$HEAD2")"
kept_reused "a reused older-version branch"
back "$D" feat/38-again
commit_in "$P" second-round
TIP="$(git -C "$P" rev-parse HEAD)"
GLAB_STUB_VERSIONS="$(versions "$TIP")" prune_in "$D" "$(mr_row "$HEAD2")"
check "…and removed once a commit made in it is a version" "$([[ ! -d "$P" ]]; echo $?)"

echo "Case 39: reused ref, tip is an ancestor of main"
D="$TMP/c39"; mk_repo "$D"
P="$(GIT_COMMITTER_DATE="$OLD" add_wt "$D" feat/39-again 1)"
git -C "$D" merge -q --no-ff feat/39-again -m "Merge feat/39-again"
land "$D" feat/39-again
reuse "$D" feat/39-again
prune_in "$D"
kept_reused "a reused merged branch"

echo "Case 40: a commit in the second the worktree was created"
D="$TMP/c40"; mk_unpushed "$D" feat/40-same-second 0
LOG="$(git -C "$P" rev-parse --path-format=absolute --git-path logs/HEAD)"
BORN="$(sed -n '1s/^[^>]*> \([0-9]*\) .*/\1/p' "$LOG")"
GIT_COMMITTER_DATE="@$BORN +0000" commit_in "$P" quick
bundle "$D" feat/40-same-second
check "precondition: same second" "$([[ "$(git -C "$P" log -1 --format=%ct)" == "$BORN" ]]; echo $?)"
cp "$LOG" "$D.reflog"; : > "$LOG"
prune_in "$D"
kept_reused "a worktree with no readable creation time"
back "$D" feat/40-same-second
cp "$D.reflog" "$LOG"
prune_in "$D"
check "a landed commit made in the creation second counts" "$([[ ! -d "$P" ]]; echo $?)"

# --- Case 51: which reflog messages count as a commit made here -------------
# entry <time> <message> [old sha digit]: one reflog line; the new sha is always 1.
entry() { printf '%040d %040d t <t@example.com> %s +0000\t%s\n' "${3:-0}" 1 "$1" "$2"; }
echo "Case 51: reflog messages"
D="$TMP/c51"; mk_unpushed "$D" feat/51-reflog 1
bundle "$D" feat/51-reflog
T="$(git -C "$P" log -1 --format=%ct)"
LOG="$(git -C "$P" rev-parse --path-format=absolute --git-path logs/HEAD)"
# log_case <removed|kept> <desc> <entry message...>: the log is the creation entry
# followed by one entry per message.
log_case() {
  local want="$1" desc="$2" msg; shift 2
  back "$D" feat/51-reflog
  LOG="$(git -C "$P" rev-parse --path-format=absolute --git-path logs/HEAD)"
  { entry "$T" ""; for msg in "$@"; do entry "$T" "$msg"; done; } > "$LOG"
  prune_in "$D"
  if [[ "$want" == removed ]]; then
    check "$desc: removed" "$([[ ! -d "$P" ]]; echo $?)"
  else
    kept_reused "$desc"
  fi
}
for msg in "commit: x" "commit (initial): x" "commit (amend): x" "cherry-pick: x" "revert: Revert \"x\"" "am: x"; do
  log_case removed "'$msg' is a commit made here" "$msg"
done
for msg in "" "rebase (pick): x" "rebase (finish): returning to refs/heads/x" "commit (merge): x" \
  "merge x: Fast-forward" "reset: moving to x" "checkout: moving from x to y" "pull: Fast-forward" \
  "pull --rebase (pick): x" "cherry-pick: fast-forward"; do
  log_case kept "'$msg' is not a commit made here" "$msg"
done
# After a commit made here, these moves still carry it.
for msg in "merge x: Fast-forward" "rebase (start): checkout x" "pull --rebase (pick): x" \
  "commit (merge): x" "checkout: moving from x to x"; do
  log_case removed "a commit made here, then '$msg'" "commit: mine" "$msg"
done
back "$D" feat/51-reflog
LOG="$(git -C "$P" rev-parse --path-format=absolute --git-path logs/HEAD)"
{ entry "$T" ""; entry "$T" "commit: mine"; entry "$T" "reset: moving to HEAD" 1; } > "$LOG"
prune_in "$D"
check "a commit made here, then a reset that moves nothing: removed" "$([[ ! -d "$P" ]]; echo $?)"

# --- Case 52: a worktree holding only commits made elsewhere ----------------
# Its dates are new, so only the reflog tells them from its own. `reset --keep`
# stands for `reset --hard` here: same reflog entry on a clean tree.
# moved <dir> <branch> — P, a new worktree with no commit, then a sibling branch
# `sib` with two commits made after it.
moved() {
  mk_unpushed "$1" "$2" 0
  git -C "$1" checkout -q -b sib; commit_in "$1" s1; commit_in "$1" s2; git -C "$1" checkout -q main
}
echo "Case 52: moved onto a sibling, no commit made here"
n=0
for how in "merge --ff-only" "reset --keep" "rebase" "cherry-pick --ff main.."; do
  n=$((n + 1)); D="$TMP/c52-$n"; moved "$D" feat/52-moved
  if [[ "$how" == cherry-pick* ]]; then
    git -C "$P" cherry-pick --ff sib~1 sib >/dev/null
  else
    # shellcheck disable=SC2086  # $how is a command and its option
    git -C "$P" $how sib >/dev/null 2>&1
  fi
  bundle "$D" sib~1 sib
  how="${how% main..}"
  check "$how: precondition — on the sibling's tip, every patch landed" \
        "$([[ "$(git -C "$P" rev-parse HEAD)" == "$(git -C "$D" rev-parse sib)" && "$(git -C "$D" cherry main feat/52-moved)" != *"+ "* ]]; echo $?)"
  prune_in "$D"
  kept_reused "$how onto a sibling that landed"
done

D="$TMP/c52p"; moved "$D" feat/52-picks
git -C "$P" reset -q --keep sib; commit_in "$D" newer; git -C "$P" rebase -q main 2>/dev/null
bundle "$D" feat/52-picks~1 feat/52-picks
check "rebased sibling commits: precondition — real picks" \
      "$(grep -q 'rebase (pick): s2' "$(git -C "$P" rev-parse --path-format=absolute --git-path logs/HEAD)"; echo $?)"
prune_in "$D"
kept_reused "a sibling's commits rebased onto a newer main"

D="$TMP/c52o"; mk_repo "$D"; P="$(add_wt "$D" feat/52-pushed 0)"
commit_in "$D" newer; git -C "$P" merge -q --ff-only main; land "$D" feat/52-pushed
prune_in "$D"
kept_reused "a once-pushed branch moved onto a newer main"

# Own commits left behind: the branch again holds only the sibling's.
n=0
for how in "reset -q --keep sib" "checkout -q -B feat/52-next sib" "update-ref HEAD sib"; do
  n=$((n + 1)); D="$TMP/c52l-$n"; moved "$D" feat/52-left; commit_in "$P" mine
  # shellcheck disable=SC2086  # $how is a command and its options
  git -C "$P" $how
  # update-ref leaves the index and files behind; make the tree clean again.
  git -C "$P" read-tree --reset -u HEAD
  bundle "$D" sib~1 sib
  prune_in "$D"
  kept_reused "own commit, then '$how'"
done

# Twins: the session made a commit of its own, and all of it landed.
D="$TMP/c52t"; moved "$D" feat/52-own
git -C "$P" merge -q --ff-only sib; commit_in "$P" mine
bundle "$D" sib~1 sib feat/52-own
prune_in "$D"
check "moved onto a sibling, then a commit made here, all landed: removed" "$([[ ! -d "$P" ]]; echo $?)"

D="$TMP/c52a"; mk_unpushed "$D" feat/52-amended 1
echo more >> "$P/feat-52-amended-1.txt"; git -C "$P" commit -qam amended --amend
commit_in "$D" newer; git -C "$P" rebase -q main 2>/dev/null
bundle "$D" feat/52-amended
prune_in "$D"
check "committed, amended and rebased here, landed: removed" "$([[ ! -d "$P" ]]; echo $?)"

# An aborted am or rebase takes back what it made (the branch is on `sib` again).
# clash <dir> <name> — on branch $2 from main, add s1.txt with other content.
clash() { git -C "$1" checkout -q -b "$2" main; commit_in "$1" p1; echo other > "$1/s1.txt"
          git -C "$1" add s1.txt; git -C "$1" commit -qm clash; git -C "$1" checkout -q main; }
head_log() { cut -f2 "$(git -C "$P" rev-parse --path-format=absolute --git-path logs/HEAD)"; }
on_sib() { [[ "$(git -C "$P" rev-parse HEAD)" == "$(git -C "$D" rev-parse sib)" ]]; }

D="$TMP/c52am"; moved "$D" feat/52-am; clash "$D" patches
git -C "$D" format-patch -q -o "$D.patches" main..patches
git -C "$P" merge -q --ff-only sib
git -C "$P" am -q "$D.patches"/*.patch >/dev/null 2>&1 || true
git -C "$P" am --abort >/dev/null 2>&1
LOGGED="$(head_log)"
check "aborted am: precondition — one patch applied, then undone" \
      "$([[ "$LOGGED" == *"am: p1"*"am --abort"* ]] && on_sib; echo $?)"
bundle "$D" sib~1 sib
prune_in "$D"
kept_reused "an aborted git am"

D="$TMP/c52rb"; moved "$D" feat/52-abort; clash "$D" onto
git -C "$P" merge -q --ff-only sib
git -C "$P" rebase onto >/dev/null 2>&1 || true
echo mid > "$P/s1.txt"; git -C "$P" add s1.txt; git -C "$P" commit -qm mid
git -C "$P" rebase --abort
LOGGED="$(head_log)"
check "aborted rebase: precondition — committed while stopped, then aborted" \
      "$([[ "$LOGGED" == *"commit: mid"*"rebase (abort): "* ]] && on_sib; echo $?)"
bundle "$D" sib~1 sib
prune_in "$D"
kept_reused "a commit during a stopped rebase, then abort"

D="$TMP/c52own"; mk_unpushed "$D" feat/52-kept-own 0; clash "$D" onto
echo mine > "$P/s1.txt"; git -C "$P" add s1.txt; git -C "$P" commit -qm mine
git -C "$P" rebase onto >/dev/null 2>&1 || true
git -C "$P" rebase --abort
check "own commit, aborted rebase: precondition" \
      "$(grep -q '^rebase (abort): ' <<<"$(head_log)"; echo $?)"
bundle "$D" feat/52-kept-own
prune_in "$D"
check "own commit, rebase conflict, abort, landed: removed" "$([[ ! -d "$P" ]]; echo $?)"

# log.showSignature puts the verification text in front of %ct.
echo "Case 53: log.showSignature with a signed HEAD"
D="$TMP/c53"; mk_unpushed "$D" feat/53-signed 0
if ssh-keygen -q -t ed25519 -N '' -f "$D.key" >/dev/null 2>&1 \
   && git -C "$P" -c gpg.format=ssh -c user.signingkey="$D.key" commit -q -S --allow-empty -m probe 2>/dev/null; then
  git -C "$P" reset -q --keep main
  printf 't@t.co %s\n' "$(cat "$D.key.pub")" > "$D.signers"
  git -C "$D" config gpg.format ssh
  git -C "$D" config user.signingkey "$D.key"
  git -C "$D" config gpg.ssh.allowedSignersFile "$D.signers"
  git -C "$D" config log.showSignature true
  echo signed > "$P/signed.txt"; git -C "$P" add signed.txt; git -C "$P" commit -q -S -m signed
  bundle "$D" feat/53-signed
  check "precondition: %ct alone is not a bare number" \
        "$([[ ! "$(git -C "$P" log -1 --format=%ct 2>/dev/null)" =~ ^[0-9]+$ ]]; echo $?)"
  prune_in "$D"
  check "a landed signed commit is removed under log.showSignature" "$([[ ! -d "$P" ]]; echo $?)"
else
  echo "  skipped: cannot sign with a throwaway ssh key here"
fi

# --- Case 41: a status that cannot be read is not a clean one ---------------
corrupt_index() { printf junk > "$(git -C "$1" rev-parse --path-format=absolute --git-path index)"; }
status_case() { # status_case <n> <desc> [prune flag]
  merged_pair "$TMP/c$1" "$1"
  corrupt_index "$P"; echo wip > "$P/wip.txt"
  prune_in "$TMP/c$1" '[]' "${3:-}"
  check "$2 is kept"                        "$([[ -f "$P/wip.txt" ]]; echo $?)"
  check "$2: …and says so"                  "$(grep -q "feat/$1-a: could not read the worktree status — kept" <<<"$RUN_OUT"; echo $?)"
  check "$2: …the next worktree is removed" "$([[ ! -d "$Q" ]]; echo $?)"
  check "$2: …with exit status 0"           "$([[ "$RUN_RC" -eq 0 ]]; echo $?)"
  check "$2: …counted as kept"              "$(grep -q 'Pruned: 1\. .*Kept: 1\.' <<<"$RUN_OUT"; echo $?)"
}
echo "Case 41: a corrupt index"
status_case 41 "a merged worktree with a corrupt index"
status_case 42 "a merged worktree with a corrupt index, --force" --force

echo "Case 43: status.showUntrackedFiles=no"
D="$TMP/c43"; mk_unpushed "$D" feat/43-hidden 1
bundle "$D" feat/43-hidden
git -C "$D" config status.showUntrackedFiles no
echo wip > "$P/wip.txt"
prune_in "$D"
check "a worktree whose untracked file is hidden by config is kept" "$([[ -f "$P/wip.txt" ]]; echo $?)"
check "…as local work"  "$(grep -q 'local work (tracked=0, untracked=1)' <<<"$RUN_OUT"; echo $?)"

back "$D" feat/43-hidden
echo wip > "$P/wip.txt"
# `wt remove` reads the same status before the same `git worktree remove --force`.
remove_in() { # remove_in <repo> <name>
  set +e
  RUN_OUT="$( cd "$1" && bash "$WT" remove "$2" ${3:+"$3"} 2>&1 )"
  RUN_RC=$?
  set -e
}
remove_in "$D" c43.wt.feat
check "wt remove refuses a file hidden by config"  "$([[ -f "$P/wip.txt" && "$RUN_RC" -ne 0 ]]; echo $?)"
check "…and says so"  "$(grep -q '1 untracked file(s)' <<<"$RUN_OUT"; echo $?)"
back "$D" feat/43-hidden
rm -f "$P/wip.txt"; corrupt_index "$P"
remove_in "$D" c43.wt.feat
check "wt remove refuses a corrupt index"          "$([[ -d "$P" && "$RUN_RC" -ne 0 ]]; echo $?)"
check "…and says so"  "$(grep -q 'could not read the status of' <<<"$RUN_OUT"; echo $?)"
remove_in "$D" c43.wt.feat --force
check "wt remove --force refuses a corrupt index too"  "$([[ -d "$P" && "$RUN_RC" -ne 0 ]]; echo $?)"
check "…naming the leftovers to release"  "$(grep -q 'wt release 43 .*wt prune-dbs.*wt release-reservation feat/43-hidden' <<<"$RUN_OUT"; echo $?)"

echo "Case 44: a remove that deletes only part of the worktree"
merged_pair "$TMP/c44" 44; D="$TMP/c44"
echo 'ro/' >> "$D/.git/info/exclude"
mkdir "$P/ro"; echo x > "$P/ro/f"; chmod 555 "$P/ro"
if [[ -w "$P/ro" ]]; then
  echo "  skipped: this user can write to a mode-555 directory"
else
  REAL_P="$(cd "$P" && pwd -P)"
  LEDGER="$D/.git/trueppm-wt-reservations.tsv"
  printf 'adr\tadr\t9001\tfeat/44-a\n' > "$LEDGER"
  # stdout only: the "partly removed" line must survive a caller that hides stderr.
  set +e
  RUN_OUT="$( cd "$D" && GLAB_STUB_LOG="$D.glab.log" bash "$WT" prune 2>/dev/null )"
  RUN_RC=$?
  set -e
  check "precondition: git no longer lists it"  "$(! grep -qF "$REAL_P" <<<"$(git -C "$D" worktree list)"; echo $?)"
  check "a partly removed worktree is named"    "$(grep -qF "feat/44-a: only partly removed; git no longer tracks it — delete $REAL_P by hand" <<<"$RUN_OUT"; echo $?)"
  check "…and not called kept"                  "$(! grep -q 'could not remove the worktree' <<<"$RUN_OUT"; echo $?)"
  check "…the next worktree is removed"         "$([[ ! -d "$Q" ]]; echo $?)"
  check "…with exit status 0"                   "$([[ "$RUN_RC" -eq 0 ]]; echo $?)"
  check "…counted as kept, not pruned"          "$(grep -q 'Pruned: 1\. .*Kept: 1\.' <<<"$RUN_OUT"; echo $?)"
  check "…its reservation is not released"      "$(grep -q 'feat/44-a' "$LEDGER"; echo $?)"
  check "…its issue lock is not released"       "$(! grep -q 'feat/44-a' "$D.glab.log"; echo $?)"
fi
chmod 755 "$P/ro"

# --- Case 45: what must not read as "landed" --------------------------------
echo "Case 45: never pushed, one empty commit on each side"
D="$TMP/c45"; mk_unpushed "$D" feat/45-empty 0
git -C "$P" commit -q --allow-empty -m "start"
commit_in "$D" sibling
git -C "$D" commit -q --allow-empty -m "retrigger"
git -C "$D" push -q origin main 2>/dev/null
CHERRY="$(git -C "$D" cherry main feat/45-empty)"
check "precondition: cherry reports the empty commit landed" "$([[ "$CHERRY" == "- "* ]]; echo $?)"
prune_in "$D"
kept_unpushed "a branch with only an empty commit"

echo "Case 46: a failing git command is not an answer"
D="$TMP/c46"; mk_unpushed "$D" feat/46-unpushed 1
Q="$(add_wt "$D" feat/46-pushed 1)"
git -C "$D" push -q origin --delete feat/46-pushed 2>/dev/null
STUB_FAIL_GIT='* cherry *' STUB_FAIL_OUT='- x' prune_in "$D"
kept_unpushed "never pushed, a cherry that printed '- x' and failed"
check "pushed, a cherry that printed '- x' and failed: kept" "$([[ -d "$Q" ]]; echo $?)"
back "$D" feat/46-unpushed
bundle "$D" feat/46-unpushed
STUB_FAIL_GIT='* rev-list origin/main..*' prune_in "$D"
kept_unpushed "landed, but the commit list failed"
back "$D" feat/46-unpushed
STUB_FAIL_GIT='*[0-9a-f][0-9a-f]^{tree} ' prune_in "$D"
kept_unpushed "landed, but a tree lookup failed"
back "$D" feat/46-unpushed
STUB_FAIL_GIT='*^1^{tree} ' prune_in "$D"
kept_unpushed "landed, but a parent tree lookup failed"
prune_in "$D"
check "…and removed when they all answer"  "$([[ ! -d "$P" ]]; echo $?)"

echo "Case 47: never pushed, landed, issue still open"
D="$TMP/c47"; mk_unpushed "$D" feat/47-open 1
bundle "$D" feat/47-open
: > "$D.glab.log"
GLAB_STUB_LOG="$D.glab.log" prune_in "$D"
check "the worktree is removed"                  "$([[ ! -d "$P" ]]; echo $?)"
check "…and its issue's check-out is untouched"  "$([[ ! -s "$D.glab.log" ]]; echo $?)"

echo "Case 48: a worktree of unknown age is not old"
D="$TMP/c48"; mk_unpushed "$D" feat/48-age 1
bundle "$D" feat/48-age
for created in garbage 99999999999; do
  back "$D" feat/48-age
  echo "created=$created" > "$P/.wt-owner"
  TRUEPPM_WT_GRACE_MIN=30 prune_in "$D"
  check "created=$created is kept"               "$([[ -d "$P" ]]; echo $?)"
  check "created=$created: by the grace window"  "$(grep -q 'grace) — skipped' <<<"$RUN_OUT"; echo $?)"
done
back "$D" feat/48-age
echo "created=1" > "$P/.wt-owner"
TRUEPPM_WT_GRACE_MIN=30 prune_in "$D"
check "an old landed worktree is removed"        "$([[ ! -d "$P" ]]; echo $?)"

echo "Case 49: an unreadable commit date keeps the worktree"
D="$TMP/c49"; mk_unpushed "$D" feat/49-date 1
bundle "$D" feat/49-date
# A late date AND a failure: only the exit code says the value is not an answer.
STUB_FAIL_GIT='* log -1 --no-show-signature --format=%ct ' STUB_FAIL_OUT=99999999999 prune_in "$D"
kept_reused "a worktree whose commit date cannot be read"
back "$D" feat/49-date
prune_in "$D"
check "…and removed once it can be read"  "$([[ ! -d "$P" ]]; echo $?)"

echo "Case 50: wt remove and an edited tracked harness file"
D="$TMP/c50"; mk_repo "$D"
echo one > "$D/.envrc"; git -C "$D" add -f .envrc; git -C "$D" commit -qm envrc
P="$(add_wt "$D" feat/50-envrc 1)"
echo two > "$P/.envrc"
remove_in "$D" c50.wt.feat
check "wt remove refuses an edited tracked .envrc"  "$([[ -d "$P" && "$RUN_RC" -ne 0 ]]; echo $?)"
check "…and says so"  "$(grep -q '1 uncommitted change(s) to tracked files' <<<"$RUN_OUT"; echo $?)"

# --- Case 7: the new code stays bash-3.2 clean -----------------------------
echo "Case 7: bash-3.2 constructs"
body="$(awk '/^count_local_work\(\) \{/,/^shared_venv_problems\(\) \{/' "$WT")"
check "helpers were found (guards the static check below)" "$([[ -n "$body" ]]; echo $?)"
check "no bash-4 constructs (mapfile, declare -A, \${x,,})" \
      "$(grep -Eq 'mapfile|readarray|declare -A|\$\{[a-z_]+,,\}' <<<"$body" && echo 1 || echo 0)"

echo ""
echo "wt-prune: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
