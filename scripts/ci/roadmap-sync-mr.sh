#!/usr/bin/env bash
# Weekly: regenerate the roadmap issue lists and open a docs MR when they drift.
# Run by the `docs:roadmap-sync` CI job; see docs/harness/roadmap-sync.md.
#
# The tracker is read anonymously by the generator. ROADMAP_SYNC_TOKEN is used
# only to push the branch, and travels in an environment-held git config entry so
# it never appears in argv, a remote URL or the log.
set -euo pipefail

if [ "$(date -u +%u)" != "${ROADMAP_SYNC_WEEKDAY:-1}" ]; then
  echo "roadmap-sync: weekly job; not the day. Skipped."
  exit 0
fi
if [ -z "${ROADMAP_SYNC_TOKEN:-}" ]; then
  echo "roadmap-sync: SKIPPED, ROADMAP_SYNC_TOKEN is not set (docs/harness/roadmap-sync.md)."
  exit 0
fi

branch="docs/roadmap-issue-lists"
page="packages/website/src/content/docs/overview/roadmap.md"

python3 scripts/sync-roadmap-issues.py
if git diff --quiet -- "$page"; then
  exit 0
fi

auth="$(printf 'oauth2:%s' "$ROADMAP_SYNC_TOKEN" | base64 | tr -d '\n')"
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="http.extraHeader"
export GIT_CONFIG_VALUE_0="Authorization: Basic ${auth}"
remote="${CI_SERVER_URL}/${CI_PROJECT_PATH}.git"

git checkout -q -B "$branch"
git -c user.name="roadmap-sync" -c user.email="roadmap-sync@noreply.trueppm.com" \
  commit -q -m "docs(docs): refresh the roadmap issue lists" -- "$page"

# The branch is this job's own: replace it, but only if nobody moved it since
# the read above. Push options open the MR, and are a no-op on one already open.
seen="$(git ls-remote "$remote" "refs/heads/${branch}" | cut -f1)"
git push --force-with-lease="refs/heads/${branch}:${seen}" \
  -o merge_request.create \
  -o merge_request.target="${CI_DEFAULT_BRANCH}" \
  -o merge_request.title="docs(docs): refresh the roadmap issue lists" \
  -o merge_request.remove_source_branch \
  "$remote" "HEAD:refs/heads/${branch}"
