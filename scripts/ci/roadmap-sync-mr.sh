#!/usr/bin/env bash
# Weekly: regenerate the roadmap issue lists and open a docs MR when they drift.
# Run by the `docs:roadmap-sync` CI job; see docs/harness/roadmap-sync.md.
#
# The tracker is read anonymously by the generator. ROADMAP_SYNC_TOKEN is used
# only to push the branch, and travels in an environment-held git config entry so
# it never appears in argv, a remote URL or the log.
#
#   scripts/ci/roadmap-sync-mr.sh              # the weekly job
#   scripts/ci/roadmap-sync-mr.sh --self-test  # against a local bare remote
set -euo pipefail

branch="docs/roadmap-issue-lists"
page="packages/website/src/content/docs/overview/roadmap.md"
email="roadmap-sync@noreply.trueppm.com"

# The header is scoped to our own server: a bare http.extraHeader would send the
# token to any host git talks to, including a redirect target.
auth_env() {
  local auth
  auth="$(printf 'oauth2:%s' "$ROADMAP_SYNC_TOKEN" | base64 | tr -d '\n')"
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0="http.${CI_SERVER_URL}/.extraHeader"
  export GIT_CONFIG_VALUE_0="Authorization: Basic ${auth}"
}

self_test() {
  local self root tmp rc=0 before out job
  self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  root="$(cd "$(dirname "$self")/../.." && pwd)"
  # shellcheck disable=SC2046  # one name per word; a hook exports GIT_DIR
  unset $(git rev-parse --local-env-vars)
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand now, not at trap time
  trap "rm -rf '$tmp'" EXIT
  cd "$tmp"

  expect() { # <name> <command...>
    local name="$1"
    shift
    if ! "$@" >/dev/null 2>&1; then
      echo "SELF-TEST FAILED: $name" >&2
      rc=1
    fi
  }
  header_for() { # <url>
    (
      CI_SERVER_URL=https://gitlab.example ROADMAP_SYNC_TOKEN=t
      auth_env
      git config --get-urlmatch http.extraHeader "$1"
    )
  }
  expect "header is sent to our server" header_for https://gitlab.example/g/p.git
  expect "header is not sent to another host" eval '! header_for https://other.example/g/p.git'
  expect "header is not sent to a look-alike host" eval '! header_for https://gitlab.example.other.example/p.git'

  git init -q --bare -b main remote.git
  git -C remote.git config receive.advertisePushOptions true
  git init -q -b main seed
  mkdir -p "seed/$(dirname "$page")" seed/scripts
  echo old >"seed/$page"
  printf 'import os\nopen("%s", "w").write(os.environ["STUB_TEXT"])\n' "$page" \
    >seed/scripts/sync-roadmap-issues.py
  git -C seed add -A
  git -C seed -c user.name=t -c user.email=t@example.invalid commit -qm init
  git -C seed push -q "$tmp/remote.git" main

  run_job() { # <generated text>; a fresh clone each time, as in CI
    local dir
    dir="$(mktemp -d "$tmp/job.XXXXXX")"
    git clone -q remote.git "$dir"
    (
      cd "$dir"
      STUB_TEXT="$1" CI_SERVER_URL="file://$tmp" CI_PROJECT_PATH=remote CI_DEFAULT_BRANCH=main \
        ROADMAP_SYNC_TOKEN=t ROADMAP_SYNC_WEEKDAY="$(date -u +%u)" bash "$self"
    )
  }
  tip() { git -C "$tmp/remote.git" rev-parse "refs/heads/$branch"; }
  content() { [ "$(git -C "$tmp/remote.git" show "$branch:$page")" = "$1" ]; }

  expect "opens the branch" run_job first
  expect "the branch holds the first lists" content first
  expect "replaces its own commit" run_job second
  expect "the branch holds the second lists" content second

  foreign() { # <extra commit args...>
    local dir
    dir="$(mktemp -d "$tmp/human.XXXXXX")"
    git clone -q -b "$branch" remote.git "$dir"
    echo by-hand >"$dir/$page"
    git -C "$dir" -c user.name=h -c user.email=h@example.invalid commit -qa "$@"
    git -C "$dir" push -qf origin "$branch"
  }
  for how in added amended; do
    if [ "$how" = added ]; then
      foreign -m "by hand"
    else
      git -C remote.git update-ref -d "refs/heads/$branch"
      run_job first >/dev/null 2>&1
      foreign --amend --no-edit
    fi
    before="$(tip)"
    out="$(run_job third 2>&1)" || rc=1
    expect "an $how foreign commit is kept" [ "$(tip)" = "$before" ]
    expect "the skip over an $how commit is stated" grep -q SKIPPED <<<"$out"
  done

  # The token variable is environment-scoped, which only holds if the job says so.
  job="$(awk '/^docs:roadmap-sync:/{on=1; next} /^[^ #]/{on=0} on' "$root/.gitlab-ci.yml")"
  expect "the CI job declares the roadmap-sync environment" \
    grep -qF 'environment: {name: roadmap-sync, action: prepare}' <<<"$job"

  [ "$rc" = 0 ] && echo "roadmap-sync-mr self-test: OK"
  exit "$rc"
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
fi

if [ "$(date -u +%u)" != "${ROADMAP_SYNC_WEEKDAY:-1}" ]; then
  echo "roadmap-sync: weekly job; not the day. Skipped."
  exit 0
fi
if [ -z "${ROADMAP_SYNC_TOKEN:-}" ]; then
  echo "roadmap-sync: SKIPPED, ROADMAP_SYNC_TOKEN is not set (docs/harness/roadmap-sync.md)."
  exit 0
fi

python3 scripts/sync-roadmap-issues.py
if git diff --quiet -- "$page"; then
  exit 0
fi

auth_env
remote="${CI_SERVER_URL}/${CI_PROJECT_PATH}.git"

# Commits someone else put on the branch are not ours to replace. Committer is
# checked too, because an amend keeps the original author.
seen="$(git ls-remote "$remote" "refs/heads/${branch}" | cut -f1)"
if [ -n "$seen" ]; then
  git fetch -q "$remote" "refs/heads/${branch}"
  if [ "$(git log -1 --format='%ae %ce' "$seen")" != "$email $email" ]; then
    echo "roadmap-sync: SKIPPED, ${branch} ends in a commit this job did not make; merge or delete the branch."
    exit 0
  fi
fi

git checkout -q -B "$branch"
git -c user.name="roadmap-sync" -c user.email="$email" \
  commit -q -m "docs(docs): refresh the roadmap issue lists" -- "$page"

# Replace our own commit, but only if nobody moved the branch since the read
# above. Push options open the MR, and are a no-op on one already open.
git push --force-with-lease="refs/heads/${branch}:${seen}" \
  -o merge_request.create \
  -o merge_request.target="${CI_DEFAULT_BRANCH}" \
  -o merge_request.title="docs(docs): refresh the roadmap issue lists" \
  -o merge_request.remove_source_branch \
  "$remote" "HEAD:refs/heads/${branch}"
