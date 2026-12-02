#!/usr/bin/env bash
# scripts/wait-for-main-pipeline.sh — refuse to publish a release from a tag
# whose commit never passed its own `main` pipeline (#3909).
#
# GitLab pipelines are triggered per REF. Pushing `main` and a release tag at
# the same commit starts TWO INDEPENDENT pipelines: one for `main` (runs the
# full lint/analyze/test/security suite) and one for the tag (runs ONLY the
# publish/release jobs — .rules-scheduler / .rules-api / .rules-web etc. match
# `$CI_COMMIT_BRANCH == "main"` or an MR event, never `$CI_COMMIT_TAG`, so
# scheduler:test/api:test/web:test/lint/type-check do not exist in a
# tag-triggered pipeline at all). Nothing links the two pipelines. A failing
# `main` pipeline has never blocked a tag pipeline from publishing.
#
# This has shipped a real, broken release twice: 0.3.0-alpha.2, and again at
# 0.4.0-beta.2 (a scheduler test failure on the release commit — a stale
# README version pin — was discovered only after GHCR and PyPI had already
# published it, because the tag pipeline finished and published before anyone
# looked at the main pipeline it ran alongside). The comment above
# scheduler:publish already said the quiet part: "Push a `scheduler-vX.Y.Z`
# tag (after a green main pipeline) to release" — an informal rule nothing
# enforced.
#
# This script makes that rule load-bearing. Every tag-triggered publish/
# release job in .gitlab-ci.yml `needs:` a job that runs this, and it polls
# the GitLab API for a `main`-ref pipeline at $CI_COMMIT_SHA, failing closed
# unless one reaches status "success" within the timeout.
#
# A `success` can still hide a failed `allow_failure: true` job (#3952). After
# `success` this script walks the pipeline's jobs and prints a WARNING line for
# each one (scripts/lib/pipeline-job-warnings.sh, shared with
# mr-pipeline-status.sh). DECISION (#5231): the warning REPORTS and does NOT
# block the publish. A job is `allow_failure` precisely because its failure is
# not release-blocking (fuzz, k6, nightly-grade checks); blocking here would
# turn allow_failure into a hard gate on the release path, one the MR pipeline
# never applies. Anything that must stop a release has to drop `allow_failure`,
# and then the pipeline is not `success`. Failing to LIST the jobs is also only
# reported: the pipeline status already proved green.
#
# Usage:
#   bash scripts/wait-for-main-pipeline.sh [sha]   # sha defaults to $CI_COMMIT_SHA
#   bash scripts/wait-for-main-pipeline.sh --self-test
#
# Env:
#   CI_API_V4_URL, CI_PROJECT_ID — supplied by GitLab CI.
#   WAIT_FOR_MAIN_TOKEN (optional) — a project/group access token with
#     `read_api`, masked and protected, sent as PRIVATE-TOKEN. Needed only
#     for a private project or fork; trueppm/trueppm's pipelines are public.
#     CI_JOB_TOKEN is deliberately NOT used: listing pipelines is not in
#     GitLab's job-token endpoint allowlist, so the request is refused (#4040).
#   WAIT_FOR_MAIN_CURL (self-test only) — replaces `curl`, so the request the
#     real path builds (URL + auth header) can be asserted without a network.
#   MAIN_PIPELINE_LIST (self-test / local use only) — command that, given a
#     SHA as $1, prints a JSON array of pipeline objects (the shape
#     GET .../pipelines?ref=main&sha=<sha> returns: at least `status`) to
#     stdout. Overriding this is what makes the polling/decision logic unit-
#     testable without a live GitLab API or a real wait.
#   MAIN_JOBS_LIST (self-test / local use only) — like MAIN_PIPELINE_LIST, but
#     given a pipeline id as $1 it prints that pipeline's job arrays.
#   WAIT_FOR_MAIN_TIMEOUT_SECONDS (default 1800), WAIT_FOR_MAIN_POLL_SECONDS
#     (default 20) — polling knobs, read fresh on every call so --self-test
#     can drive them down per case.
#
# Exit codes:
#   0  a main-ref pipeline at this SHA reached status "success"
#   1  it reached a non-success terminal status, or the wait timed out
#   2  invocation error (no SHA available, no way to reach the API)

set -euo pipefail

TERMINAL_FAILURE_STATUSES="failed canceled skipped"

# list_pipelines SHA — print a JSON array of pipeline objects for ref=main at
# SHA. Real implementation calls the GitLab API; MAIN_PIPELINE_LIST overrides
# it for self-test / local dry runs.
list_pipelines() {
  local sha="$1"
  if [ -n "${MAIN_PIPELINE_LIST:-}" ]; then
    $MAIN_PIPELINE_LIST "$sha"
    return
  fi
  if [ -z "${CI_API_V4_URL:-}" ] || [ -z "${CI_PROJECT_ID:-}" ]; then
    echo "ERROR: CI_API_V4_URL / CI_PROJECT_ID not set — not running in GitLab CI?" >&2
    exit 2
  fi
  # No JOB-TOKEN header (#4040). GitLab authenticates a job token only on the
  # endpoints in its allowlist, and the pipelines list is not one of them, so
  # the header turns a public read into a 401 — and under `set -e` that
  # failed every tag's publish jobs before any polling started. Same lesson
  # as lint:todo-grep (#3043): a rejected auth header is worse than none.
  local url="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/pipelines?ref=main&sha=${sha}&order_by=id&sort=desc"
  local curl_cmd="${WAIT_FOR_MAIN_CURL:-curl}"
  if [ -n "${WAIT_FOR_MAIN_TOKEN:-}" ]; then
    $curl_cmd -sSf --header "PRIVATE-TOKEN: ${WAIT_FOR_MAIN_TOKEN}" "$url"
  else
    $curl_cmd -sSf "$url"
  fi
}

# list_jobs PIPELINE_ID — print the pipeline's jobs as JSON arrays, one per
# page. MAIN_JOBS_LIST overrides it for self-test.
list_jobs() {
  local id="$1"
  if [ -n "${MAIN_JOBS_LIST:-}" ]; then
    $MAIN_JOBS_LIST "$id"
    return
  fi
  if [ -z "${CI_API_V4_URL:-}" ] || [ -z "${CI_PROJECT_ID:-}" ]; then
    echo "ERROR: CI_API_V4_URL / CI_PROJECT_ID not set — not running in GitLab CI?" >&2
    return 1
  fi
  local curl_cmd="${WAIT_FOR_MAIN_CURL:-curl}" page=1 body count url
  while [ "$page" -le 10 ]; do
    url="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/pipelines/${id}/jobs?per_page=100&page=${page}"
    if [ -n "${WAIT_FOR_MAIN_TOKEN:-}" ]; then
      body="$($curl_cmd -sSf --header "PRIVATE-TOKEN: ${WAIT_FOR_MAIN_TOKEN}" "$url")" || return 1
    else
      body="$($curl_cmd -sSf "$url")" || return 1
    fi
    echo "$body"
    count="$(printf '%s' "$body" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')" || return 1
    # A short page is the last one.
    [ "$count" -ge 100 ] || break
    page=$((page + 1))
  done
}

# warn_failed_allow_failure SHA ID — report only; never changes the verdict.
warn_failed_allow_failure() {
  local sha="$1" id="$2" jobs lines
  if [ -z "$id" ]; then return 0; fi
  if ! jobs="$(list_jobs "$id")" ||
    ! lines="$(printf '%s' "$jobs" | bash "$(dirname "${BASH_SOURCE[0]}")/lib/pipeline-job-warnings.sh")"; then
    echo "WARNING: could not read the job list of main pipeline ${id} at ${sha}; a failed allow_failure job would not show here." >&2
    return 0
  fi
  if [ -n "$lines" ]; then echo "$lines"; fi
}

# latest_pipeline SHA — "<status> <id>" of the newest ref=main pipeline at SHA,
# or empty if none exists yet.
latest_pipeline() {
  local sha="$1"
  list_pipelines "$sha" | python3 -c '
import json, sys
pipelines = json.load(sys.stdin)
print("%s %s" % (pipelines[0]["status"], pipelines[0].get("id", "")) if pipelines else "")
'
}

wait_for_main() {
  local sha="$1"
  local timeout_seconds="${WAIT_FOR_MAIN_TIMEOUT_SECONDS:-1800}"
  local poll_seconds="${WAIT_FOR_MAIN_POLL_SECONDS:-20}"
  local elapsed=0
  local status=""

  while true; do
    local latest pipeline_id=""
    latest="$(latest_pipeline "$sha")"
    status="${latest%% *}"
    case "$latest" in *" "*) pipeline_id="${latest#* }" ;; esac

    if [ "$status" = "success" ]; then
      warn_failed_allow_failure "$sha" "$pipeline_id"
      echo "OK: main pipeline at ${sha} succeeded — publish may proceed."
      return 0
    fi

    for bad in $TERMINAL_FAILURE_STATUSES; do
      if [ "$status" = "$bad" ]; then
        echo "ERROR: main pipeline at ${sha} finished with status '${status}'." >&2
        echo "       Refusing to publish a release built from a commit whose own" >&2
        echo "       main-branch pipeline did not pass. Fix main and re-tag." >&2
        return 1
      fi
    done

    if [ "$elapsed" -ge "$timeout_seconds" ]; then
      if [ -z "$status" ]; then
        echo "ERROR: no main-ref pipeline found for ${sha} after ${timeout_seconds}s." >&2
        echo "       This tag's commit may not be on main, or main's pipeline was" >&2
        echo "       never created. Refusing to publish without proof it passed." >&2
      else
        echo "ERROR: main pipeline at ${sha} is still '${status}' after ${timeout_seconds}s." >&2
        echo "       Refusing to publish before it reaches a result." >&2
      fi
      return 1
    fi

    sleep "$poll_seconds"
    elapsed=$((elapsed + poll_seconds))
  done
}

# run_case LIST_SCRIPT TIMEOUT POLL SHA — run wait_for_main in a subshell with
# the polling knobs and fixture pinned for one self-test case, isolated from
# the caller's environment.
run_case() {
  local list="$1" timeout="$2" poll="$3" sha="$4"
  (
    export MAIN_PIPELINE_LIST="$list"
    # Default the job list to the clean fixture so no case reaches the network.
    export MAIN_JOBS_LIST="${MAIN_JOBS_LIST:-${SELFTEST_JOBS_CLEAN:-}}"
    export WAIT_FOR_MAIN_TIMEOUT_SECONDS="$timeout"
    export WAIT_FOR_MAIN_POLL_SECONDS="$poll"
    wait_for_main "$sha"
  )
}

self_test() {
  local failures=0

  check() {
    local desc="$1" expect_exit="$2"
    shift 2
    local actual_exit=0
    "$@" || actual_exit=$?
    if [ "$actual_exit" != "$expect_exit" ]; then
      echo "SELF-TEST FAIL: $desc (expected exit $expect_exit, got $actual_exit)" >&2
      failures=$((failures + 1))
    else
      echo "SELF-TEST OK: $desc."
    fi
  }

  local fixtures
  fixtures="$(mktemp -d)"

  cat > "$fixtures/jobs-clean.sh" <<'EOF'
#!/usr/bin/env bash
echo '[{"id":1,"name":"api:test","status":"success","allow_failure":false}]'
EOF
  SELFTEST_JOBS_CLEAN="$fixtures/jobs-clean.sh"
  cat > "$fixtures/success.sh" <<'EOF'
#!/usr/bin/env bash
echo '[{"status":"success","id":9999}]'
EOF
  cat > "$fixtures/failed.sh" <<'EOF'
#!/usr/bin/env bash
echo '[{"status":"failed","id":9998}]'
EOF
  cat > "$fixtures/none.sh" <<'EOF'
#!/usr/bin/env bash
echo '[]'
EOF
  # Simulates the real race: the tag pipeline starts before main's pipeline
  # is even visible, then main goes running, then succeeds. Proves the
  # polling loop actually re-checks rather than deciding on the first call.
  cat > "$fixtures/eventual-success.sh" <<'EOF'
#!/usr/bin/env bash
STATE_FILE="$0.calls"
calls="$( [ -f "$STATE_FILE" ] && cat "$STATE_FILE" || echo 0 )"
calls=$((calls + 1))
echo "$calls" > "$STATE_FILE"
if [ "$calls" -eq 1 ]; then echo '[]'
elif [ "$calls" -eq 2 ]; then echo '[{"status":"running","id":9997}]'
else echo '[{"status":"success","id":9997}]'
fi
EOF
  # Stands in for curl on the REAL list_pipelines path (no MAIN_PIPELINE_LIST),
  # recording its argv one per line so the auth header can be asserted.
  cat > "$fixtures/fake-curl.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >> "$0.args"
echo '[{"status":"success","id":9996}]'
EOF
  chmod +x "$fixtures"/*.sh

  # request_sends CI_JOB_TOKEN WAIT_FOR_MAIN_TOKEN PATTERN — run the real
  # request path through fake-curl; succeed iff its argv matches PATTERN.
  request_sends() {
    rm -f "$fixtures/fake-curl.sh.args"
    (
      unset MAIN_PIPELINE_LIST
      export CI_API_V4_URL="https://gitlab.example/api/v4" CI_PROJECT_ID=42
      export CI_JOB_TOKEN="$1" WAIT_FOR_MAIN_TOKEN="$2"
      export WAIT_FOR_MAIN_CURL="$fixtures/fake-curl.sh"
      export WAIT_FOR_MAIN_TIMEOUT_SECONDS=2 WAIT_FOR_MAIN_POLL_SECONDS=1
      wait_for_main abc123 >/dev/null
    ) || return 1
    grep -q -- "$3" "$fixtures/fake-curl.sh.args"
  }
  request_omits() {
    request_sends "$1" "$2" "pipelines?ref=main&sha=abc123" || return 1
    ! grep -q -- "$3" "$fixtures/fake-curl.sh.args"
  }

  check "the job token is never sent, even when CI provides one (#4040)" 0 \
    request_omits "glcbt-job-token" "" "JOB-TOKEN"

  check "with no WAIT_FOR_MAIN_TOKEN the request carries no auth header" 0 \
    request_omits "glcbt-job-token" "" "PRIVATE-TOKEN"

  check "WAIT_FOR_MAIN_TOKEN is sent as PRIVATE-TOKEN" 0 \
    request_sends "glcbt-job-token" "glpat-read-api" "PRIVATE-TOKEN: glpat-read-api"

  check "a green main pipeline is accepted" 0 \
    run_case "$fixtures/success.sh" 5 1 abc123

  check "a failed main pipeline is rejected" 1 \
    run_case "$fixtures/failed.sh" 5 1 abc123

  check "no matching pipeline within the timeout is rejected" 1 \
    run_case "$fixtures/none.sh" 2 1 abc123

  check "polling waits through 'not found yet' then 'running' to 'success'" 0 \
    run_case "$fixtures/eventual-success.sh" 10 1 abc123

  # #5231: a success hiding a failed allow_failure job warns and still passes.
  cat > "$fixtures/jobs-hidden-failure.sh" <<'EOF'
#!/usr/bin/env bash
echo '[{"id":1,"name":"api:test","status":"success","allow_failure":false}]'
echo '[{"id":2,"name":"api:fuzz","status":"failed","allow_failure":true}]'
EOF
  cat > "$fixtures/jobs-broken.sh" <<'EOF'
#!/usr/bin/env bash
exit 22
EOF
  chmod +x "$fixtures"/*.sh

  run_jobs_case() { # JOBS_SCRIPT; output lands in $fixtures/out
    (
      export MAIN_JOBS_LIST="$1"
      run_case "$fixtures/success.sh" 5 1 abc123
    ) >"$fixtures/out" 2>&1
  }
  warns() { run_jobs_case "$1" && grep -qF "WARNING: allow_failure job FAILED: api:fuzz (job 2)" "$fixtures/out"; }
  silent() { run_jobs_case "$1" && ! grep -q "allow_failure" "$fixtures/out"; }
  warns_unreadable() { run_jobs_case "$1" && grep -qF "could not read the job list" "$fixtures/out"; }

  check "success with a failed allow_failure job warns and still publishes (#5231)" 0 \
    warns "$fixtures/jobs-hidden-failure.sh"
  check "success with no failed job prints no warning" 0 \
    silent "$fixtures/jobs-clean.sh"
  check "an unreadable job list is reported and does not block" 0 \
    warns_unreadable "$fixtures/jobs-broken.sh"

  rm -rf "$fixtures"

  echo ""
  if [ "$failures" -eq 0 ]; then
    echo "SELF-TEST: all cases passed."
    return 0
  else
    echo "SELF-TEST: $failures case(s) failed." >&2
    return 1
  fi
}

main() {
  if [ "${1:-}" = "--self-test" ]; then
    self_test
    exit $?
  fi

  local sha="${1:-${CI_COMMIT_SHA:-}}"
  if [ -z "$sha" ]; then
    echo "ERROR: no SHA given and CI_COMMIT_SHA is not set." >&2
    exit 2
  fi

  wait_for_main "$sha"
}

main "$@"
