#!/usr/bin/env bash
# Lint gate for stale stub markers in source.
#
# Three rules (per #350):
#   1. STUB: and WIP: markers fail unconditionally — they never ship.
#   2. TODO(#NNN) markers must reference an OPEN issue in THIS project. A
#      reference to a closed issue means the work landed but the placeholder
#      stayed. TODO(upstream#NNN) is a distinct, deliberate spelling for a
#      foreign/third-party tracker reference (#3043) — it is never resolved
#      against this project's API and is never a violation.
#   3. Bare TODO (no #NNN reference, and not the upstream# form) emits a
#      warning only — sometimes valid during work-in-progress on a branch.
#
# Excludes packages/web/e2e (Playwright TODOs for follow-up specs are valid),
# docs/, *.md, and common build/vendor dirs.
#
# Auth for rule 2 (#3043): the CI job token (CI_JOB_TOKEN) cannot
# authenticate against the GitLab Issues API at all — that endpoint is not
# in the job-token-supported list. The previous version of this script sent
# it anyway as a `JOB-TOKEN` header, and that is actively worse than sending
# no auth at all: GitLab treats *any* `JOB-TOKEN` header, valid or not, as an
# auth attempt for an unsupported endpoint and returns 401 — even on a
# project whose issue tracker is public and would otherwise serve the same
# request anonymously with a 200 (verified against this project's own API:
# `curl https://gitlab.com/api/v4/projects/trueppm%2Ftrueppm/issues/311`
# returns the real closed state with zero auth headers). So when
# TODO_GREP_TOKEN is not set, this script sends NO auth header — anonymous —
# rather than a JOB-TOKEN header that can only ever make things worse.
#
# TODO_GREP_TOKEN (a masked, protected CI/CD variable holding a project- or
# group-level access token with `read_api`) is the correct mechanism for a
# private project or a self-hosted fork whose issue tracker is not publicly
# readable. It is not required for trueppm/trueppm itself today, because this
# project's issue tracker is public — and it must NOT be declared as a
# self-referencing `variables:` entry on the job to document that dependency:
# with nothing defining it, the job receives the literal `$TODO_GREP_TOKEN`
# rather than an empty string, which is non-empty, gets sent as a
# PRIVATE-TOKEN header, and 401s every lookup.
#
# A gate that cannot reach its oracle must go red, not silently skip — so by
# default an issue lookup that fails (network error, API error, a private
# project with no token configured) is a hard failure alongside an actual
# closed-issue hit. TODO_GREP_ALLOW_UNRESOLVED=1 is the explicit, opt-in
# escape hatch for a context where issue-state resolution is genuinely
# unavailable — it downgrades an unresolved lookup back to a WARN and does
# not fail the job. It is not set anywhere in this repo's own CI.
#
# Which rule blocks where (#4925). Rule 2 reads live tracker state, so as a
# whole-tree check it turned main red whenever an issue closed with a TODO
# still pointing at it — including an issue closed by a merge through a
# negated keyword in !3327's description (#4883). It is split by cause:
#
#   MR-caused  (TRACKER_GATE_MODE=diff, the default — MR pipelines, main push,
#              make pre-push; blocks): a TODO(#N) whose N the change will close
#              (GitLab's closes_issues on an MR, the branch's commit messages
#              otherwise — tracker_gate_closing_ids), or a TODO(#N) on a line
#              the diff ADDS (vs the merge base) whose issue is closed or
#              unreadable.
#   tracker-caused (TRACKER_GATE_MODE=drift — scripts/tracker-drift-report.sh,
#              nightly; files a tracking issue): a pre-existing TODO(#N) whose
#              issue was closed outside this change.
#
# Rules 1 and 3 read only the tree and run identically in both modes.
#
# Exit codes:
#   0  no violations (warnings may have been emitted)
#   1  STUB:/WIP: marker found, TODO(#NNN) references a closed issue, or the
#      tracker answered but has no readable issue #NNN (deleted, moved,
#      confidential)
#   2  invocation / error unrelated to a specific reference (no roots exist)
#   3  the tracker or the diff base could not be read (fail closed) and
#      TODO_GREP_ALLOW_UNRESOLVED was not set. Exception (#3953): in diff mode
#      a TRANSIENT outage (429/5xx/timeout that outlasted the retry-with-backoff
#      in gitlab-issues.sh) fails OPEN — WARN and skip rule 2, exit 0 — because
#      an outage of the tracker is not evidence of a stale TODO and used to red
#      main with no code cause. A 401/other 4xx, an unresolvable diff base, and
#      drift mode (tracker-drift-report.sh must not close its tracking issue on
#      an incomplete read) still fail closed. TODO_GREP_FAIL_CLOSED_ON_OUTAGE=1
#      restores fail-closed everywhere.
#
# Modes:
#   bash scripts/check-todo-grep.sh             # scan default ROOTS
#   bash scripts/check-todo-grep.sh path1 ...   # scan given paths (used by --self-test)
#   bash scripts/check-todo-grep.sh --self-test # synthesize fixtures and assert each
#                                                # of rules 1 and 2 (open/closed/
#                                                # unresolved/opt-out/upstream#) behaves

set -euo pipefail

if [ "${1:-}" = "--self-test" ]; then
  # Fixture repos must not inherit a hook's GIT_DIR/GIT_INDEX_FILE (#5198).
  unset $(git rev-parse --local-env-vars)
  export GITLAB_ISSUES_SLEEP_OVERRIDE=0
  # Legacy cases are full-state (drift); diff-mode cases (#4925) set it per call.
  export TRACKER_GATE_MODE=drift
  SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT

  # --- STUB: marker (rule 1) ---
  mkdir -p "$tmp/stub"
  cat >"$tmp/stub/bad.py" <<'PY'
def f() -> None:
    # STUB: replace with real implementation
    return None
PY
  if bash "$0" "$tmp/stub" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: script accepted a fixture containing 'STUB:'." >&2
    exit 1
  fi
  echo "SELF-TEST OK: STUB: marker correctly rejected."

  # A fake `curl` ahead of PATH lets the remaining scenarios drive the REAL
  # fetch/parse/decide code path in rule 2 (the batched list call, the state
  # parse, the closed/unresolved branches) without hitting the network. It
  # answers `issues?iids[]=…` (#4452) with issue 1 closed and every other
  # requested iid open, then the status on its own trailing line.
  # TODO_GREP_MOCK_MODE=fail simulates a 401 so the unresolved-lookup path is
  # exercised for real too.
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/curl" <<'CURLMOCK'
#!/usr/bin/env bash
url="${*: -1}"
if [ "${TODO_GREP_MOCK_MODE:-}" = "outage" ]; then
  printf '{"message":"503 Service Unavailable"}\n503 '
  exit 0
fi
if [ "${TODO_GREP_MOCK_MODE:-}" = "fail" ]; then
  printf '{"message":"401 Unauthorized"}\n401 '
  exit 0
fi
printf '%s' "$url" | grep -oE 'iids\[\]=[0-9]+' | cut -d= -f2 |
  jq -R 'tonumber | {iid: ., state: (if . == 1 then "closed" else "opened" end), title: "fixture issue"}' |
  jq -sc .
printf '200 \n'
CURLMOCK
  chmod +x "$tmp/bin/curl"

  # --- TODO(#NNN) referencing a CLOSED issue (rule 2) ---
  mkdir -p "$tmp/closed"
  cat >"$tmp/closed/bad.py" <<'PY'
def f() -> None:
    # TODO(#1): this references a closed issue in the mock
    return None
PY
  if PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_TOKEN=fake-token \
    bash "$0" "$tmp/closed" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: script accepted a TODO(#NNN) referencing a closed issue." >&2
    exit 1
  fi
  echo "SELF-TEST OK: TODO(#NNN) referencing a closed issue correctly rejected."

  # --- TODO(#NNN) referencing an OPEN issue passes cleanly ---
  mkdir -p "$tmp/open"
  cat >"$tmp/open/good.py" <<'PY'
def f() -> None:
    # TODO(#2): this references an open issue in the mock
    return None
PY
  if ! PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_TOKEN=fake-token \
    bash "$0" "$tmp/open" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: script rejected a TODO(#NNN) referencing an open issue." >&2
    exit 1
  fi
  echo "SELF-TEST OK: TODO(#NNN) referencing an open issue correctly accepted."

  # --- An unresolvable lookup fails closed by default ---
  if PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_TOKEN=fake-token \
    TODO_GREP_MOCK_MODE=fail \
    bash "$0" "$tmp/open" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: an unresolvable issue lookup did not fail the job." >&2
    exit 1
  fi
  echo "SELF-TEST OK: an unresolvable issue lookup fails closed by default."

  # --- TODO_GREP_ALLOW_UNRESOLVED=1 is the explicit opt-out ---
  if ! PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_TOKEN=fake-token \
    TODO_GREP_MOCK_MODE=fail TODO_GREP_ALLOW_UNRESOLVED=1 \
    bash "$0" "$tmp/open" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: TODO_GREP_ALLOW_UNRESOLVED=1 did not opt out of the failure." >&2
    exit 1
  fi
  echo "SELF-TEST OK: TODO_GREP_ALLOW_UNRESOLVED=1 opts out of an unresolvable lookup."

  # --- TODO(upstream#NNN) is never resolved against this project. The mock
  #     stays in "fail" mode: if the script mistakenly tried to resolve this
  #     reference it would hit the fake curl's failure branch and this
  #     assertion would (correctly) fail, so a pass here proves curl was
  #     never called for it, not merely that the outcome was lenient. ---
  mkdir -p "$tmp/upstream"
  cat >"$tmp/upstream/foreign.py" <<'PY'
def f() -> None:
    # TODO(upstream#99999): tracked in a third-party repo, not ours
    return None
PY
  if ! PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_TOKEN=fake-token \
    TODO_GREP_MOCK_MODE=fail \
    bash "$0" "$tmp/upstream" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: TODO(upstream#NNN) was resolved against this project (it must never be)." >&2
    exit 1
  fi
  echo "SELF-TEST OK: TODO(upstream#NNN) is skipped, never resolved against this project."

  # ---- diff mode (#4925). $tmp/repo is a git repo whose first commit is the
  # merge base. The mock tracker has #1 closed and every other issue open.
  mkdir -p "$tmp/repo/src"
  printf '# TODO(#1): pre-existing, its issue was closed from the UI\n# TODO(#2): open\n' >"$tmp/repo/src/a.py"
  git -C "$tmp/repo" init -q
  git -C "$tmp/repo" add -A
  git -C "$tmp/repo" -c user.email=t@t -c user.name=t commit -qm base
  base=$(git -C "$tmp/repo" rev-parse HEAD)
  drun() { # drun <closes> [mock-mode]
    (cd "$tmp/repo" && PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_MOCK_MODE="${2:-}" \
      TRACKER_GATE_MODE=diff TRACKER_GATE_BASE="$base" TRACKER_GATE_CLOSES="$1" bash "$SELF" "$tmp/repo/src")
  }
  if ! drun "" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [diff] a pre-existing TODO to an issue closed elsewhere failed the change (tracker drift)." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] a pre-existing TODO(#N) to an issue closed elsewhere fails no MR."
  if TODO_GREP_MOCK_MODE=x PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TRACKER_GATE_MODE=drift bash "$SELF" "$tmp/repo/src" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [drift] the nightly report did not see the stale TODO(#1)." >&2; exit 1
  fi
  echo "SELF-TEST OK: [drift] the same pre-existing stale TODO(#1) is reported by the nightly report."
  if ! drun "" fail >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [diff] an unchanged tree needed the tracker." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] a change that adds no TODO(#N) makes no tracker call."
  if drun "2" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [diff] a change that closes #2 while TODO(#2) remains was accepted." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] a change that closes an issue still named by a TODO fails before merge."
  printf '# TODO(#1): a second reference, added by this change\n' >"$tmp/repo/src/b.py"
  git -C "$tmp/repo" add -A
  git -C "$tmp/repo" -c user.email=t@t -c user.name=t commit -qm head
  if drun "" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [diff] a TODO(#N) the change adds to a closed issue was accepted." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] a TODO(#N) the change adds that names a closed issue fails."
  rc=0
  drun "" fail >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 3 ]; then
    echo "SELF-TEST FAILED: [diff] an unreadable tracker on an added TODO did not fail closed with exit 3 (got ${rc})." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] an unreadable tracker on an added TODO fails closed (exit 3)."
  # --- transient outage (#3953): 5xx outlasting the retries fails OPEN in diff mode ---
  if ! GITLAB_ISSUES_MAX_ATTEMPTS=2 drun "" outage >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [diff] a tracker outage (HTTP 503 after retries) failed the job instead of failing open." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] a tracker outage (503 after retries) fails open with a warning (#3953)."
  rc=0
  GITLAB_ISSUES_MAX_ATTEMPTS=2 TODO_GREP_FAIL_CLOSED_ON_OUTAGE=1 drun "" outage >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 3 ]; then
    echo "SELF-TEST FAILED: [diff] TODO_GREP_FAIL_CLOSED_ON_OUTAGE=1 did not restore fail-closed (got ${rc})." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] TODO_GREP_FAIL_CLOSED_ON_OUTAGE=1 restores fail-closed on an outage."
  if GITLAB_ISSUES_MAX_ATTEMPTS=2 drun "2" outage >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: [diff] an outage masked a real finding (TODO(#2) names an issue the change closes)." >&2; exit 1
  fi
  echo "SELF-TEST OK: [diff] a real stale-TODO finding still fails during a tracker outage."
  rc=0
  (cd "$tmp/repo" && GITLAB_ISSUES_MAX_ATTEMPTS=2 PATH="$tmp/bin:$PATH" CI_PROJECT_ID=999999 TODO_GREP_MOCK_MODE=outage \
    TRACKER_GATE_MODE=drift bash "$SELF" "$tmp/repo/src") >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 3 ]; then
    echo "SELF-TEST FAILED: [drift] an outage did not fail closed for the nightly report (got ${rc})." >&2; exit 1
  fi
  echo "SELF-TEST OK: [drift] an outage still fails closed so tracker:drift-report never closes its issue on a partial read."

  exit 0
fi

if [ "$#" -gt 0 ]; then
  ROOTS=("$@")
else
  ROOTS=(
    packages/api/src
    packages/api/tests
    packages/web/src
    packages/scheduler/src
    packages/scheduler/tests
    packages/helm
  )
fi

# Filter to roots that exist — keeps the self-test (single tempdir) and CI
# (full set) both happy without hard-coding either case.
EXISTING_ROOTS=()
for r in "${ROOTS[@]}"; do
  [ -e "$r" ] && EXISTING_ROOTS+=("$r")
done
if [ "${#EXISTING_ROOTS[@]}" -eq 0 ]; then
  echo "ERROR: none of the requested roots exist: ${ROOTS[*]}" >&2
  exit 2
fi

#   Deliberately no `-n` here (#3043): `-n` still prefixes every match with
#   `linenum:` even under `-h -o`, which corrupts the two `-hoE` extraction
#   calls below — piping "47:TODO(#1306)" through `grep -oE '[0-9]+'` to
#   pull the issue id yields TWO numbers ("47" and "1306"), not one, and the
#   resulting id is unusable as a URL path segment. `-n` is added back
#   explicitly on the two calls (STUB:/WIP: and the bare-TODO warning) that
#   print a human-readable line locator instead of parsing the match.
# shellcheck source-path=SCRIPTDIR source=lib/git-ignored.sh
. "$(cd "$(dirname "$0")" && pwd)/lib/git-ignored.sh"

GREP_OPTS=(
  -r
  --include='*.py'
  --include='*.ts'
  --include='*.tsx'
  --include='*.js'
  --include='*.jsx'
  --include='*.yaml'
  --include='*.yml'
  --include='*.tpl'
  --include='*.sh'
  --exclude-dir=node_modules
  --exclude-dir=.venv
  --exclude-dir=venv
  --exclude-dir=dist
  --exclude-dir=build
  --exclude-dir=__pycache__
  --exclude-dir=e2e
  --exclude-dir=.next
)

violations=0

# 1. Hard-fail STUB: / WIP: markers. -n: print the line locator for the fix.
if stub_hits=$(grep "${GREP_OPTS[@]}" -nE '(STUB|WIP):' "${EXISTING_ROOTS[@]}" 2>/dev/null \
     | drop_ignored_lines | grep .); then
  {
    echo "ERROR: STUB:/WIP: marker(s) found in source — these must not ship:"
    echo "$stub_hits"
    echo ""
  } >&2
  violations=$((violations + 1))
fi

# 2. TODO(#NNN) — every referenced issue must still be open on GitLab.
#    TODO(upstream#NNN) is a deliberate escape hatch (see header) and is
#    reported for visibility only — never resolved, never a violation.
todo_refs=$(grep "${GREP_OPTS[@]}" -lE 'TODO\(#[0-9]+\)' "${EXISTING_ROOTS[@]}" 2>/dev/null \
  | drop_ignored_lines \
  | while IFS= read -r todo_file; do
      [ -n "$todo_file" ] && grep -hoE 'TODO\(#[0-9]+\)' "$todo_file"
    done | sort -u || true)
upstream_refs=$(grep "${GREP_OPTS[@]}" -lE 'TODO\(upstream#[0-9]+\)' "${EXISTING_ROOTS[@]}" 2>/dev/null \
  | drop_ignored_lines \
  | while IFS= read -r todo_file; do
      [ -n "$todo_file" ] && grep -hoE 'TODO\(upstream#[0-9]+\)' "$todo_file"
    done | sort -u || true)

if [ -n "$upstream_refs" ]; then
  {
    echo "INFO: foreign-tracker reference(s) — not checked against this project's issues:"
    echo "$upstream_refs"
    echo ""
  } >&2
fi

ALLOW_UNRESOLVED="${TODO_GREP_ALLOW_UNRESOLVED:-0}"
outage_skipped=0

if [ -n "$todo_refs" ]; then
  API="${CI_API_V4_URL:-https://gitlab.com/api/v4}"
  PROJECT="${CI_PROJECT_ID:-}"
  if [ -z "$PROJECT" ]; then
    echo "WARN: CI_PROJECT_ID not set — skipping TODO(#NNN) open/closed check." >&2
    echo "      (This script is intended to run in CI; locally, only STUB:/WIP: are checked.)" >&2
  else
    # shellcheck source-path=SCRIPTDIR source=lib/gitlab-issues.sh
    . "$(dirname "$0")/lib/gitlab-issues.sh"
    # No JOB-TOKEN fallback: see the header comment (#3043).
    TOKEN="${TODO_GREP_TOKEN:-${ISSUES_API_TOKEN:-}}"
    closed_count=0
    unresolved_count=0
    api_failed=0
    unique_iids=$(printf '%s\n' "$todo_refs" | grep -oE '[0-9]+' | sort -un || true)
    MODE=$(tracker_gate_mode) || exit 2
    lookup_iids="$unique_iids"
    if [ "$MODE" = diff ]; then
      # Only what this change causes (#4925); see the header.
      base_ok=1
      base=$(tracker_gate_base) || base_ok=0
      closing=""
      if [ "$base_ok" = 1 ]; then
        closing_rc=0
        closing=$(tracker_gate_closing_ids "$API" "$PROJECT" "$TOKEN" "$base") || closing_rc=$?
        if [ "$closing_rc" -ne 0 ]; then
          base_ok=0
          [ "$closing_rc" = 3 ] && transient=1
        fi
      fi
      if [ "$base_ok" != 1 ]; then
        if [ "${transient:-0}" = 1 ] && [ "${TODO_GREP_FAIL_CLOSED_ON_OUTAGE:-0}" != 1 ]; then
          echo "WARN: GitLab issues API unavailable after retries (transient) — failing open, skipping TODO(#NNN) check (#3953)." >&2
          lookup_iids=""
          outage_skipped=1
        elif [ "$ALLOW_UNRESOLVED" = "1" ]; then
          echo "WARN: could not resolve the diff base or the closing set — skipping TODO(#NNN) (TODO_GREP_ALLOW_UNRESOLVED=1)." >&2
          lookup_iids=""
        else
          echo "ERROR: could not resolve the diff base or this change's closing set — cannot tell what it causes." >&2
          exit 3
        fi
      else
        # Line-level: a TODO(#N) is the change's own when the diff ADDS the
        # line carrying it, even if another TODO(#N) already existed.
        added_iids=$(for r in "${EXISTING_ROOTS[@]}"; do
          [ -d "$r" ] && tracker_gate_git "$r" diff --no-color -U0 "$base" -- . 2>/dev/null
        done | grep -E '^[+]' | grep -vE '^[+]{3} ' | grep -oE 'TODO\(#[0-9]+\)' |
          grep -oE '[0-9]+' | sort -un || true)
        for iid in $unique_iids; do
          if tracker_gate_has "$iid" "$closing"; then
            echo "ERROR: TODO(#${iid}) references an issue this change closes — remove the TODO in this change (or drop the closing keyword)." >&2
            closed_count=$((closed_count + 1))
          fi
        done
        # Only ids rule 2 actually scans at HEAD (same file filters as the tree scan).
        lookup_iids=$(for iid in $(tracker_gate_minus "$added_iids" "$closing"); do
          tracker_gate_has "$iid" "$unique_iids" && printf '%s\n' "$iid"
        done || true)
        echo "INFO: diff mode (#4925) — $(printf '%s\n' $lookup_iids | grep -c . || true) TODO(#NNN) reference(s) added by this change checked; pre-existing references to issues closed elsewhere are tracker drift, reported by tracker:drift-report." >&2
      fi
    fi
    # One batched call with 429 retry instead of one GET per TODO (#4452).
    states_ok=1
    states=""
    if [ -n "$lookup_iids" ]; then
      # shellcheck disable=SC2086  # one iid per word is the intent
      states_rc=0
      states=$(gitlab_issue_states "$API" "$PROJECT" "$TOKEN" $lookup_iids) || states_rc=$?
      if [ "$states_rc" -ne 0 ]; then
        states_ok=0
        if [ "$states_rc" = 3 ] && [ "$MODE" = diff ] && [ "${TODO_GREP_FAIL_CLOSED_ON_OUTAGE:-0}" != 1 ]; then
          echo "WARN: GitLab issues API unavailable after retries (transient) — failing open, skipping TODO(#NNN) state check (#3953)." >&2
          lookup_iids=""
          outage_skipped=1
        fi
      fi
    fi
    for iid in $lookup_iids; do
      if [ "$states_ok" -ne 1 ]; then
        if [ "$ALLOW_UNRESOLVED" = "1" ]; then
          echo "WARN: could not fetch issue #${iid} from GitLab API — skipping (TODO_GREP_ALLOW_UNRESOLVED=1)." >&2
        else
          echo "ERROR: could not fetch issue #${iid} from GitLab API — cannot verify TODO(#${iid})." >&2
          unresolved_count=$((unresolved_count + 1))
          api_failed=1
        fi
        continue
      fi
      row=$(printf '%s\n' "$states" | awk -F'\t' -v i="$iid" '$1 == i && !f { print; f = 1 }' || true)
      if [ -z "$row" ]; then
        echo "ERROR: TODO(#${iid}) references an issue that does not exist or is not readable (deleted, moved, or confidential)." >&2
        unresolved_count=$((unresolved_count + 1))
        continue
      fi
      if [ "$(printf '%s' "$row" | cut -f2)" = "closed" ]; then
        echo "ERROR: TODO(#${iid}) references a closed issue: $(printf '%s' "$row" | cut -f3-)" >&2
        closed_count=$((closed_count + 1))
      fi
    done
    if [ "$closed_count" -gt 0 ]; then
      {
        echo ""
        echo "Either remove the TODO (the work is done) or reopen the issue."
        echo ""
      } >&2
      violations=$((violations + 1))
    fi
    if [ "$unresolved_count" -gt 0 ]; then
      {
        echo ""
        echo "${unresolved_count} TODO(#NNN) reference(s) could not be verified against the GitLab"
        echo "API. A gate that cannot reach its oracle must go red, not skip silently. Set"
        echo "TODO_GREP_TOKEN or ISSUES_API_TOKEN (a masked project/group access token with read_api)"
        echo "so this check can actually run, or set TODO_GREP_ALLOW_UNRESOLVED=1 to"
        echo "explicitly accept the risk (do not set that in this repo's own CI)."
        echo ""
      } >&2
      violations=$((violations + 1))
    fi
  fi
fi

# 3. Warn-only — bare TODO with no #NNN reference (and not the upstream# form).
#    -n: print the line locator so a developer can find and link it.
bare_hits=$(grep "${GREP_OPTS[@]}" -nE 'TODO[: (]' "${EXISTING_ROOTS[@]}" 2>/dev/null |
  drop_ignored_lines |
  grep -vE 'TODO\(#[0-9]+\)' | grep -vE 'TODO\(upstream#[0-9]+\)' || true)
if [ -n "$bare_hits" ]; then
  {
    echo "WARNING: bare TODO(s) found — consider linking with TODO(#NNN):"
    echo "$bare_hits"
    echo ""
  } >&2
fi

if [ "$violations" -gt 0 ]; then
  [ "${api_failed:-0}" = 1 ] && exit 3
  exit 1
fi

if [ "${MODE:-drift}" = diff ]; then
  echo "OK: no STUB:/WIP: markers; no TODO(#NNN) this change adds or closes points at a closed issue."
  if [ "$outage_skipped" = 1 ]; then
    echo "NOTE: skipped rule 2 (closed-issue check): issues API unavailable."
  fi
else
  echo "OK: no STUB:/WIP: markers; TODO(#NNN) references all point at open issues."
fi
