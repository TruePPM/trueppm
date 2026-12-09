#!/usr/bin/env bash
# scripts/tests/wt-testdb.test.sh
#
# Unit test for the per-worktree Postgres test-database lifecycle in scripts/wt
# (#3270).
#
# `wt new` writes TRUEPPM_TEST_DB=test_trueppm_wt_<slug> into each worktree's
# .envrc and pytest creates that database on first run. pytest-django drops it on
# a CLEAN exit and only on a clean exit — an interrupted run (Ctrl-C, a timeout, a
# killed agent session) strands it, and nothing in `wt` ever dropped it. 78
# orphans had accumulated locally, 1959 MB, 97% of the whole cluster, none of them
# belonging to a live worktree.
#
# The failure is silent by construction: an orphaned database costs nothing but
# disk, breaks no test, and reds no pipeline, so there is no signal short of
# someone running `psql` and counting. That is exactly why the logic needs a test
# rather than a manual check — a regression here is invisible again.
#
# `docker` is stubbed: the CI image has no Postgres, and even locally a test that
# issued real DROPs against the dev cluster would be its own hazard. The stub
# keeps a file-backed catalog so a DROP is observable as an absence, not merely as
# a logged command — a drop that is issued but ineffective, and a guard that is
# skipped, would otherwise look identical.
#
# scripts/wt must stay bash-3.2 clean (macOS default bash); CI runs bash 5 and
# cannot catch a 3.2 regression functionally, so Case 6 guards the new code
# statically — same approach as wt-reserve.test.sh.
#
# Run: bash scripts/tests/wt-testdb.test.sh

set -euo pipefail

# Fixture repos must not inherit a hook's GIT_DIR/GIT_INDEX_FILE (#5198).
unset $(git rev-parse --local-env-vars)

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WT="$REPO_ROOT/scripts/wt"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# The shared dev DB name every catalog fixture below asserts is never touched.
DEV_DB="trueppm"

fail=0
pass=0
check() { # check "<description>" <condition-exit-code>
  local desc="$1" rc="$2"
  if [[ "$rc" -eq 0 ]]; then
    pass=$((pass + 1))
  else
    echo "  FAIL: $desc"
    fail=$((fail + 1))
  fi
}

# --- docker stub -----------------------------------------------------------
# Backed by two files so state survives across the many subshells wt runs in:
#   $DB_STUB_CATALOG — one database name per line (the pg_database catalog)
#   $DB_STUB_CONNS   — "<datname> <count>" lines (pg_stat_activity)
# Every statement is appended to $DB_STUB_LOG.
STUB_BIN="$TMP/bin"; mkdir -p "$STUB_BIN"
cat > "$STUB_BIN/docker" <<'STUBEOF'
#!/usr/bin/env bash
{ echo "ARGV: $*"; } >> "$DB_STUB_LOG"

# Faithfulness matters more than convenience here. Real `docker exec -i`
# ATTACHES STDIN and hands it to the container process, so a caller that runs
# it inside a `while read` loop has its remaining input eaten (#3417). A stub
# that quietly ignores stdin diverges from the real command on exactly the
# behavior that broke, and Case 5 passed for a year against a prune-dbs that
# dropped one database per run. Drain it whenever -i is present.
# Guarded on `! -t 0`: drain a PIPE or heredoc (the case that reproduces #3417),
# never a terminal. Real `docker exec -i` attaches either way, but a stub that
# blocks on a tty makes this suite unrunnable by hand for no extra fidelity —
# the hazard only exists where a caller's stdin carries data it still needs.
if [[ ! -t 0 ]]; then
  for _a in "$@"; do
    if [[ "$_a" == "-i" ]]; then cat >/dev/null 2>&1 || true; break; fi
  done
fi

if [[ "$1" == "ps" ]]; then
  # db_available: print the container name only when the stack is "up".
  [[ "${DB_STUB_UP:-1}" == "1" ]] && echo "${DB_STUB_CONTAINER:-trueppm-dev-db-1}"
  exit 0
fi

if [[ "$1" == "exec" ]]; then
  sql="${!#}"   # psql -tAc "<sql>" — the statement is the last argument
  { echo "SQL: $sql"; } >> "$DB_STUB_LOG"

  case "$sql" in
    *"DROP DATABASE IF EXISTS"*)
      name="$(printf '%s' "$sql" | sed -E 's/.*DROP DATABASE IF EXISTS "([^"]+)".*/\1/')"
      grep -vxF "$name" "$DB_STUB_CATALOG" > "$DB_STUB_CATALOG.tmp" || true
      mv "$DB_STUB_CATALOG.tmp" "$DB_STUB_CATALOG"
      ;;
    *pg_stat_activity*)
      name="$(printf '%s' "$sql" | sed -E "s/.*datname = '([^']+)'.*/\1/")"
      awk -v n="$name" '$1 == n { print $2; found=1 } END { if (!found) print 0 }' \
        "$DB_STUB_CONNS"
      ;;
    *pg_size_pretty*)
      echo "123 MB"
      ;;
    *"FROM pg_database"*)
      # Only the anchored-prefix listing is used by wt; serve the catalog.
      grep -E '^test_trueppm_wt' "$DB_STUB_CATALOG" | sort || true
      ;;
  esac
  exit 0
fi
exit 0
STUBEOF
chmod +x "$STUB_BIN/docker"

export DB_STUB_LOG="$TMP/docker.log"
export DB_STUB_CATALOG="$TMP/catalog"
export DB_STUB_CONNS="$TMP/conns"
export TRUEPPM_WT_DB_CONTAINER="trueppm-dev-db-1"

# mk_repo <dir> — throwaway git repo with one commit (wt derives REPO_ROOT and
# the git common dir from whatever repo it runs in, so each case is isolated).
mk_repo() {
  local d="$1"
  mkdir -p "$d"
  ( cd "$d"
    git init -q
    git config user.email t@t.co
    git config user.name  t
    echo seed > seed.txt
    git add -A
    git commit -qm init
  )
}

# mk_wt <repo> <wt-base> <branch> <dirname> <test-db> — a worktree with the
# .envrc `wt new` would have written.
mk_wt() {
  local repo="$1" base="$2" branch="$3" dir="$4" db="$5"
  ( cd "$repo" && git branch "$branch" && git worktree add -q "$base/$dir" "$branch" )
  cat > "$base/$dir/.envrc" <<EOF
export COMPOSE_PROJECT_NAME=trueppm-dev
export TRUEPPM_TEST_DB=$db
EOF
}

catalog() { printf '%s\n' "$@" > "$DB_STUB_CATALOG"; }
in_catalog() { grep -qxF "$1" "$DB_STUB_CATALOG"; }

# --- Case 1: remove drops the worktree's whole DB family --------------------
# Under pytest-xdist the test DB name is suffixed per worker, so an interrupted
# parallel run strands `<base>_gw0..gwN` as well as `<base>` — 23 of the 78
# orphans in #3270 were worker databases. Dropping only the exact name from
# .envrc would leave most of a parallel run's mess behind.
echo "Case 1: remove drops the base DB and its xdist worker DBs"
D1="$TMP/case1"; mk_repo "$D1"
B1="$TMP/case1-wts"
mk_wt "$D1" "$B1" "feat/9101-thing" "9101-thing" "test_trueppm_wt_9101_thing"
catalog \
  "test_trueppm_wt_9101_thing" \
  "test_trueppm_wt_9101_thing_gw0" \
  "test_trueppm_wt_9101_thing_gw1" \
  "test_trueppm_wt_9102_other" \
  "test_trueppm" \
  "$DEV_DB"
: > "$DB_STUB_CONNS"; : > "$DB_STUB_LOG"
( cd "$D1" && TRUEPPM_WT_BASE="$B1" PATH="$STUB_BIN:$PATH" bash "$WT" remove 9101 >/dev/null 2>&1 ) || true
check "base DB dropped"                  "$(! in_catalog test_trueppm_wt_9101_thing; echo $?)"
check "xdist worker gw0 dropped"         "$(! in_catalog test_trueppm_wt_9101_thing_gw0; echo $?)"
check "xdist worker gw1 dropped"         "$(! in_catalog test_trueppm_wt_9101_thing_gw1; echo $?)"
check "another worktree's DB untouched"  "$(in_catalog test_trueppm_wt_9102_other; echo $?)"
check "shared test_trueppm untouched"    "$(in_catalog test_trueppm; echo $?)"
check "dev DB trueppm untouched"         "$(in_catalog trueppm; echo $?)"
check "no DROP was issued for trueppm"   "$(! grep -q 'DROP DATABASE IF EXISTS "trueppm"' "$DB_STUB_LOG"; echo $?)"
check "worktree itself was removed"      "$([[ ! -d "$B1/9101-thing" ]]; echo $?)"

# --- Case 2: a database in use is never dropped ----------------------------
# A live pytest run in another session holds connections. Dropping the DB out
# from under it converts a disk-hygiene chore into a failed test run somebody
# else has to debug — so the guard refuses, and the removal still succeeds.
echo "Case 2: an in-use database is left in place"
D2="$TMP/case2"; mk_repo "$D2"
B2="$TMP/case2-wts"
mk_wt "$D2" "$B2" "feat/9201-busy" "9201-busy" "test_trueppm_wt_9201_busy"
catalog "test_trueppm_wt_9201_busy" "test_trueppm_wt_9201_busy_gw0"
printf 'test_trueppm_wt_9201_busy 3\n' > "$DB_STUB_CONNS"
: > "$DB_STUB_LOG"
rc2=0
( cd "$D2" && TRUEPPM_WT_BASE="$B2" PATH="$STUB_BIN:$PATH" bash "$WT" remove 9201 >/dev/null 2>&1 ) || rc2=$?
check "in-use DB still present"           "$(in_catalog test_trueppm_wt_9201_busy; echo $?)"
check "no DROP issued for the in-use DB"  "$(! grep -q 'DROP DATABASE IF EXISTS "test_trueppm_wt_9201_busy"' "$DB_STUB_LOG"; echo $?)"
check "its idle worker WAS dropped"       "$(! in_catalog test_trueppm_wt_9201_busy_gw0; echo $?)"
check "wt remove still exited 0"          "$([[ "$rc2" -eq 0 ]]; echo $?)"
check "worktree still removed"            "$([[ ! -d "$B2/9201-busy" ]]; echo $?)"

# --- Case 3: no docker / stack down never fails the teardown ---------------
# The DB step runs last, after a teardown that has already succeeded. A laptop
# with the stack down must still be able to remove a worktree.
echo "Case 3: teardown survives an unreachable database"
D3="$TMP/case3"; mk_repo "$D3"
B3="$TMP/case3-wts"
mk_wt "$D3" "$B3" "feat/9301-nodocker" "9301-nodocker" "test_trueppm_wt_9301_nodocker"
catalog "test_trueppm_wt_9301_nodocker"
: > "$DB_STUB_CONNS"
rc3=0
( cd "$D3" && TRUEPPM_WT_BASE="$B3" DB_STUB_UP=0 PATH="$STUB_BIN:$PATH" bash "$WT" remove 9301 >/dev/null 2>&1 ) || rc3=$?
check "stack down: remove still exited 0" "$([[ "$rc3" -eq 0 ]]; echo $?)"
check "stack down: worktree removed"      "$([[ ! -d "$B3/9301-nodocker" ]]; echo $?)"

# docker absent from PATH entirely (not merely a stopped container).
D3b="$TMP/case3b"; mk_repo "$D3b"
B3b="$TMP/case3b-wts"
mk_wt "$D3b" "$B3b" "feat/9302-nobin" "9302-nobin" "test_trueppm_wt_9302_nobin"
# A PATH that mirrors the real one MINUS docker. Enumerating the handful of
# tools wt uses would make this test fail for the wrong reason the next time it
# reaches for one more coreutil, so mirror everything and subtract instead.
EMPTY_BIN="$TMP/nodocker-bin"; mkdir -p "$EMPTY_BIN"
( IFS=:; for dir in $PATH; do
    [[ -d "$dir" ]] || continue
    for exe in "$dir"/*; do
      [[ -x "$exe" && ! -d "$exe" ]] || continue
      base="${exe##*/}"
      case "$base" in docker|docker-compose|podman) continue ;; esac
      [[ -e "$EMPTY_BIN/$base" ]] || ln -sf "$exe" "$EMPTY_BIN/$base"
    done
  done ) 2>/dev/null || true
check "the no-docker PATH really has no docker" \
  "$(! PATH="$EMPTY_BIN" command -v docker >/dev/null 2>&1; echo $?)"
rc3b=0
( cd "$D3b" && TRUEPPM_WT_BASE="$B3b" PATH="$EMPTY_BIN" bash "$WT" remove 9302 >/dev/null 2>&1 ) || rc3b=$?
check "no docker binary: remove exited 0" "$([[ "$rc3b" -eq 0 ]]; echo $?)"
check "no docker binary: worktree gone"   "$([[ ! -d "$B3b/9302-nobin" ]]; echo $?)"

# --- Case 4: doctor reports orphans and only orphans -----------------------
# This is the half that finds what leaked before the fix, or through a route
# that never calls `wt remove` at all. A live worktree owns its base name AND
# its worker DBs; reporting those as orphans would train the reader to ignore
# the report, which is worse than not having one.
echo "Case 4: doctor separates orphans from live worktrees' databases"
D4="$TMP/case4"; mk_repo "$D4"
B4="$TMP/case4-wts"
mk_wt "$D4" "$B4" "feat/9401-live" "9401-live" "test_trueppm_wt_9401_live"
catalog \
  "test_trueppm_wt_9401_live" \
  "test_trueppm_wt_9401_live_gw0" \
  "test_trueppm_wt_9402_dead" \
  "test_trueppm_wt_9403_dead" \
  "test_trueppm"
: > "$DB_STUB_CONNS"
out4="$( cd "$D4" && TRUEPPM_WT_BASE="$B4" PATH="$STUB_BIN:$PATH" bash "$WT" doctor 2>&1 || true )"
check "reports the two orphans"        "$(grep -q '2 orphaned test database' <<<"$out4"; echo $?)"
check "names orphan 9402"              "$(grep -q 'test_trueppm_wt_9402_dead' <<<"$out4"; echo $?)"
check "names orphan 9403"              "$(grep -q 'test_trueppm_wt_9403_dead' <<<"$out4"; echo $?)"
check "live worktree's DB not listed"  "$(! grep -q 'test_trueppm_wt_9401_live$' <<<"$out4"; echo $?)"
check "live worktree's worker not listed" "$(! grep -q 'test_trueppm_wt_9401_live_gw0' <<<"$out4"; echo $?)"
check "reports a total size"           "$(grep -q '123 MB total' <<<"$out4"; echo $?)"
check "points at the drop command"     "$(grep -q 'scripts/wt prune-dbs' <<<"$out4"; echo $?)"

# doctor must not claim a clean bill of health when it cannot see the database.
# Scoped to the database all-clear specifically: doctor's other checks (orphaned
# reservations, #3283) read the ledger, not Postgres, so their all-clears are
# still true with the stack down and must not fail this.
out4b="$( cd "$D4" && TRUEPPM_WT_BASE="$B4" DB_STUB_UP=0 PATH="$STUB_BIN:$PATH" bash "$WT" doctor 2>&1 || true )"
check "stack down: says skipped, not clean" "$(grep -q 'skipped test-DB orphan check' <<<"$out4b"; echo $?)"
check "stack down: no false all-clear"      "$(! grep -q 'no orphaned .*databases' <<<"$out4b"; echo $?)"

# --- Case 5: prune-dbs drops orphans and spares everything else ------------
echo "Case 5: prune-dbs drops only orphaned databases"
D5="$TMP/case5"; mk_repo "$D5"
B5="$TMP/case5-wts"
mk_wt "$D5" "$B5" "feat/9501-live" "9501-live" "test_trueppm_wt_9501_live"
# THREE droppable orphans, not one. With a single droppable row "drops every
# orphan" and "stops after the first drop" are indistinguishable, which is the
# other half of why #3417 survived this case. 9502/9504/9505 must ALL go.
catalog \
  "test_trueppm_wt_9501_live" \
  "test_trueppm_wt_9501_live_gw0" \
  "test_trueppm_wt_9502_dead" \
  "test_trueppm_wt_9503_busy" \
  "test_trueppm_wt_9504_dead" \
  "test_trueppm_wt_9505_dead" \
  "test_trueppm" \
  "$DEV_DB"
printf 'test_trueppm_wt_9503_busy 1\n' > "$DB_STUB_CONNS"
: > "$DB_STUB_LOG"
( cd "$D5" && TRUEPPM_WT_BASE="$B5" PATH="$STUB_BIN:$PATH" bash "$WT" prune-dbs --yes >/dev/null 2>&1 ) || true
rc5=0
( cd "$D5" && TRUEPPM_WT_BASE="$B5" PATH="$STUB_BIN:$PATH" bash "$WT" prune-dbs --yes >/dev/null 2>&1 ) || rc5=$?
check "prune-dbs is a real subcommand"  "$([[ "$rc5" -eq 0 ]]; echo $?)"
check "orphan dropped"                  "$(! in_catalog test_trueppm_wt_9502_dead; echo $?)"
check "SECOND orphan dropped"           "$(! in_catalog test_trueppm_wt_9504_dead; echo $?)"
check "THIRD orphan dropped"            "$(! in_catalog test_trueppm_wt_9505_dead; echo $?)"
check "live worktree's DB spared"       "$(in_catalog test_trueppm_wt_9501_live; echo $?)"
check "live worktree's worker spared"   "$(in_catalog test_trueppm_wt_9501_live_gw0; echo $?)"
check "in-use orphan spared"            "$(in_catalog test_trueppm_wt_9503_busy; echo $?)"
check "shared test_trueppm spared"      "$(in_catalog test_trueppm; echo $?)"
check "dev DB trueppm spared"           "$(in_catalog trueppm; echo $?)"

# Without --yes it must not drop anything on a declined prompt.
catalog "test_trueppm_wt_9502_dead" "$DEV_DB"
( cd "$D5" && TRUEPPM_WT_BASE="$B5" PATH="$STUB_BIN:$PATH" bash "$WT" prune-dbs </dev/null >/dev/null 2>&1 ) || true
check "declined prompt drops nothing"   "$(in_catalog test_trueppm_wt_9502_dead; echo $?)"

# --- Case 7: the LAST catalogued DB being owned must not abort the caller ---
# #3418: orphan_test_dbs ended its loop body with `(( owned == 1 )) && printf`.
# On an OWNED database that test is false, the && list yields 1, and as the last
# command in the loop body it becomes the while's status, then the function's.
# Both callers do `orphans="$(orphan_test_dbs)"` under `set -e`, so the script
# died with no output at all.
#
# ORDERING IS THE TRIGGER, which is why a case that merely contains an owned
# database does not reproduce it: db_list_wt sorts, so the bug only fires when
# an owned name sorts LAST. `_9601_live` is deliberately after `_9600_dead`.
# That also makes the failure data-dependent in production — it appears only
# once every orphan has been cleaned up, i.e. exactly when things are tidy.
echo "Case 7: an owned database sorting last does not abort doctor/prune-dbs"
D7="$TMP/case7"; mk_repo "$D7"
B7="$TMP/case7-wts"
mk_wt "$D7" "$B7" "feat/9601-live" "9601-live" "test_trueppm_wt_9601_live"
: > "$DB_STUB_CONNS"

# 7a — every database is owned: nothing to drop, and it must still exit 0.
catalog "test_trueppm_wt_9601_live" "$DEV_DB"
rc7a=0
( cd "$D7" && TRUEPPM_WT_BASE="$B7" PATH="$STUB_BIN:$PATH" bash "$WT" prune-dbs --yes </dev/null >/dev/null 2>&1 ) || rc7a=$?
check "prune-dbs exits 0 when all DBs are owned"   "$([[ "$rc7a" -eq 0 ]]; echo $?)"
check "owned DB survives that run"                 "$(in_catalog test_trueppm_wt_9601_live; echo $?)"

rc7b=0
( cd "$D7" && TRUEPPM_WT_BASE="$B7" PATH="$STUB_BIN:$PATH" bash "$WT" doctor </dev/null >"$TMP/doc7.out" 2>"$TMP/doc7.err" ) || rc7b=$?
check "doctor exits 0 when all DBs are owned"      "$([[ "$rc7b" -eq 0 ]]; echo $?)"
# Match the DATABASE line specifically. A bare /orphaned/ also matches the
# reservations block's "no orphaned reservations", which doctor prints BEFORE
# the abort — so the loose pattern passed against the unfixed function and
# asserted nothing.
check "doctor reaches its DB section"              "$(grep -qE 'orphaned test database|no orphaned test_trueppm_wt' "$TMP/doc7.out" "$TMP/doc7.err"; echo $?)"
check "doctor reaches its final WIP line"          "$(grep -q 'WIP:' "$TMP/doc7.out" "$TMP/doc7.err"; echo $?)"

# 7b — an orphan present, but an OWNED name sorts last. The orphan must still be
# dropped: the abort used to happen on the final iteration, after the earlier
# ones had run, so a bare "did it drop anything" check would pass regardless.
catalog "test_trueppm_wt_9600_dead" "test_trueppm_wt_9601_live" "$DEV_DB"
rc7c=0
( cd "$D7" && TRUEPPM_WT_BASE="$B7" PATH="$STUB_BIN:$PATH" bash "$WT" prune-dbs --yes </dev/null >/dev/null 2>&1 ) || rc7c=$?
check "prune-dbs exits 0 with an owned DB sorting last" "$([[ "$rc7c" -eq 0 ]]; echo $?)"
check "the orphan before it was still dropped"          "$(! in_catalog test_trueppm_wt_9600_dead; echo $?)"
check "the trailing owned DB survives"                  "$(in_catalog test_trueppm_wt_9601_live; echo $?)"

# --- Case 6: wiring + bash 3.2 portability ---------------------------------
echo "Case 6: wiring + bash 3.2 portability"
check "remove reads the DB name before removal" "$(grep -q 'rm_test_db="\$(worktree_test_db "\$path")"' "$WT"; echo $?)"
check "remove drops the family"                 "$(grep -q 'drop_worktree_test_dbs "\$rm_test_db"' "$WT"; echo $?)"
check "prune drops the family"                  "$(grep -q 'drop_worktree_test_dbs "\$prune_test_db"' "$WT"; echo $?)"
check "doctor reports orphans"                  "$(grep -q 'orphan_test_dbs' "$WT"; echo $?)"
check "prune-dbs is dispatched"                 "$(grep -qE 'prune-dbs\).*cmd_prune_dbs' "$WT"; echo $?)"
check "drop is prefix-guarded"                  "$(grep -q 'is_wt_test_db "\$name" ||' "$WT"; echo $?)"
check "drop checks pg_stat_activity"            "$(grep -q 'pg_stat_activity' "$WT"; echo $?)"
# #3417: db_query runs inside a `while read` loop. It must not attach stdin, or
# psql drains the loop's remaining input and the sweep silently stops after one
# row. Both halves are asserted: no -i, and an explicit redirect from /dev/null.
#
# Matched against COMMENT-STRIPPED source. The fix's own comment necessarily
# contains the string "docker exec -i" to explain what it is avoiding, and a
# naive grep over the whole file fails on the very diff that fixes the bug —
# the same reason enterprise-boundary-check reads import syntax and not prose.
WT_CODE="$(grep -vE '^[[:space:]]*#' "$WT")"
# Fed by here-string, never by a pipe (#3538). `grep -q` exits at its first match,
# and a writer still holding the rest of a 39 KB stream takes SIGPIPE — which
# `pipefail` promotes to 141 and `check` then reports as a failure of an assertion
# that is in fact satisfied. It reds `scripts:test` about 1 run in 300, naming a
# real invariant about `prune-dbs`, so the diagnosis starts by reading correct code.
# `<<<` runs the reader in this shell with no second process to signal. Third
# instance of the class: #2803 (`| head -n 1`), #3321 (`| while read … return`).
check "db_query does not attach stdin (-i)"     "$(! grep -q 'docker exec -i' <<<"$WT_CODE"; echo $?)"
check "db_query redirects stdin from /dev/null" "$(grep -q 'psql .*</dev/null' <<<"$WT_CODE"; echo $?)"
check "prune-dbs reconciles its own totals"     "$(grep -q 'processed != orphan_count' <<<"$WT_CODE"; echo $?)"
# #3418: the emitter must be an `if`, not an `&&` list whose false condition
# becomes the loop's — and therefore the function's — exit status under set -e.
check "orphan emitter is an if, not an && list" "$(! grep -qE '\(\( *owned == 1 *\)\) *&&' <<<"$WT_CODE"; echo $?)"
# Nested here-strings rather than `awk … | grep`: awk is a writer too, and its
# output being small today is a property of the function, not of the shape.
check "orphan_test_dbs ends with an explicit return 0" "$(grep -q 'return 0' <<<"$(awk '/^orphan_test_dbs\(\)/,/^}/' <<<"$WT_CODE")"; echo $?)"
# The prefix guard must require something AFTER the prefix, or the shared
# `test_trueppm_wt` name itself would be droppable.
check "prefix guard requires a suffix"          "$(grep -q '"\${WT_TEST_DB_PREFIX}"?\*' "$WT"; echo $?)"
# db_list_wt must use an anchored regex, not LIKE: these names are full of
# underscores, and LIKE would read every one of them as a wildcard.
check "catalog query uses anchored regex"       "$(grep -q "datname ~ '\^\\\${WT_TEST_DB_PREFIX}'" "$WT"; echo $?)"
check "catalog query does not use LIKE"         "$(! grep -q "FROM pg_database WHERE datname LIKE" "$WT"; echo $?)"

CODE="$(grep -vE '^[[:space:]]*#' "$WT")"
if grep -qE 'declare -A|mapfile|readarray|local -n' <<<"$CODE"; then r=1; else r=0; fi
check "no bash 4+ constructs (declare -A/mapfile/readarray/local -n)" "$r"
if grep -qE '\$\{[A-Za-z_][A-Za-z0-9_]*\^' <<<"$CODE"; then r=1; else r=0; fi
check "no \${var^} case-conversion expansion" "$r"

# --- Case 8: static-grep inputs are here-strings, never pipes (#3538) -------
#
# Case 6 asserts things about scripts/wt by grepping its source. Fed through a
# PIPE, `grep -q` exits at its first match and the writer takes SIGPIPE, which
# `pipefail` promotes to 141 — so `check` reports a satisfied assertion as a
# failure. That is what reds `scripts:test` on main, and only sometimes: whether
# the writer is still writing when the reader exits is pure scheduling. Measured
# at ~1 run in 300 in the job's own image on a busy runner, 0 in 400 on macOS.
#
# A static guard needs a negative control, or "the here-string form returns 0"
# proves nothing — it would pass just as happily against the piped form on a
# quiet machine. Padding the input past the pipe buffer removes the race in the
# other direction: the writer is *guaranteed* to be mid-write when grep -q exits
# on line 1, so the piped shape fails here every time.
echo "Case 8: static-grep inputs are here-strings, not pipes"

# Built with awk, not `yes | head`: that pipeline is itself an instance of the
# class (#2803) and would abort this script under set -o pipefail.
PADDED="MATCHME
$(awk 'BEGIN { for (i = 0; i < 200000; i++) print "x" }')"

piped_rc=0
( set -o pipefail; printf '%s\n' "$PADDED" | grep -q 'MATCHME' ) >/dev/null 2>&1 || piped_rc=$? # sigpipe-ok: deliberate negative control — the pipe IS the thing under test
check "negative control: the piped shape does fail here" "$([[ "$piped_rc" -ne 0 ]]; echo $?)"

here_rc=0
( set -o pipefail; grep -q 'MATCHME' <<<"$PADDED" ) >/dev/null 2>&1 || here_rc=$?
check "the here-string shape survives the same input"    "$([[ "$here_rc" -eq 0 ]]; echo $?)"

# Tree-wide guard, scoped to the comment-stripped whole-file idiom (`*CODE=`).
# That is where a reader's early exit meets a writer with tens of KB still
# queued; a few-line "$OUT" captured from a command under test is not this class,
# and banning it would cost thirty rewrites to prevent nothing.
PIPED_CODE_SHAPE='"\$\{?[A-Za-z_]*CODE\}?" *\|'
offenders="$(grep -nE "$PIPED_CODE_SHAPE" "$REPO_ROOT"/scripts/tests/*.test.sh || true)"
check "no comment-stripped source is piped into a reader" "$([[ -z "$offenders" ]]; echo $?)"
# An `if`, not an `&&` list: a false condition on a top-level `&&` becomes the
# script's exit status under set -e — the #3418 trap, one file over.
if [[ -n "$offenders" ]]; then
  printf '    %s\n' "$offenders"
fi

echo ""
echo "wt-testdb: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
