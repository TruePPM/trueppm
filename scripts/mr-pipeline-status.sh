#!/usr/bin/env bash
# Report an MR's real pipeline result (#3952).
#
#   scripts/mr-pipeline-status.sh <mr-iid>
#
# Two ways a status reads green when it is not, both handled here:
#
#   1. The branch ref's pipeline list freezes at the last pre-MR success once an
#      MR exists. Only the MR's head_pipeline is read, and its sha must be the
#      MR's head sha (head_pipeline lags briefly after a push).
#   2. A pipeline reports `success` while an `allow_failure: true` job failed.
#      Every job is walked, and each such failure prints a WARNING line.
#
# Needs an authenticated `glab` and `jq`.
#
# Exit codes:
#   0  head pipeline succeeded (WARNING lines may still name failed jobs)
#   1  head pipeline failed, was canceled, or ended in any other non-success state
#   2  usage or API error: the status is unknown
#   3  not finished: no pipeline yet, it is for an older sha, or it is running
set -euo pipefail

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: $0 <mr-iid>" >&2
  exit 2
fi
iid="$1"

api() {
  glab api "$@" || {
    echo "ERROR: GitLab API call failed: $*" >&2
    exit 2
  }
}

mr=$(api "projects/:id/merge_requests/${iid}")
head_sha=$(jq -r '.sha // ""' <<<"$mr") || exit 2
pipeline_id=$(jq -r '.head_pipeline.id // ""' <<<"$mr")
pipeline_sha=$(jq -r '.head_pipeline.sha // ""' <<<"$mr")
status=$(jq -r '.head_pipeline.status // ""' <<<"$mr")

if [ -z "$head_sha" ]; then
  echo "ERROR: no merge request !${iid} in the response" >&2
  exit 2
fi
if [ -z "$pipeline_id" ]; then
  echo "!${iid}: no head pipeline yet for ${head_sha}"
  exit 3
fi
# A merged-result pipeline runs on a synthetic merge commit, whose sha is never
# the MR's; its ref names it, so the staleness check does not apply to it.
pipeline_ref=$(jq -r '.head_pipeline.ref // ""' <<<"$mr")
if [ "$pipeline_sha" != "$head_sha" ] && [[ "$pipeline_ref" != */merge ]] && [[ "$pipeline_ref" != */train ]]; then
  echo "!${iid}: head pipeline ${pipeline_id} is for ${pipeline_sha}, not the MR head ${head_sha}"
  exit 3
fi

echo "!${iid}: head pipeline ${pipeline_id} ${status} (${head_sha})"

# --paginate concatenates one JSON array per page; jq reads them all.
jobs=$(api --paginate "projects/:id/pipelines/${pipeline_id}/jobs?per_page=100")
failed=$(jq -r '.[] | select(.status == "failed")
  | [(if .allow_failure then "allowed" else "blocking" end), .name, (.id | tostring)]
  | @tsv' <<<"$jobs") || {
  echo "ERROR: unreadable job list for pipeline ${pipeline_id}" >&2
  exit 2
}

while IFS=$'\t' read -r kind name job_id; do
  case "$kind" in
    allowed) echo "WARNING: allow_failure job FAILED: ${name} (job ${job_id})" ;;
    blocking) echo "FAILED: ${name} (job ${job_id})" ;;
  esac
done <<<"$failed"

case "$status" in
  success) exit 0 ;;
  created | waiting_for_resource | preparing | pending | running | scheduled) exit 3 ;;
  *) exit 1 ;;
esac
