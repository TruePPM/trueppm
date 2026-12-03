#!/usr/bin/env bash
# Print one line per failed job in a GitLab pipeline's job list (#3952, #5231).
#
#   some-api-call-for-jobs | bash scripts/lib/pipeline-job-warnings.sh
#
# A pipeline reports `success` while an `allow_failure: true` job failed, so the
# pipeline status alone can hide a red job. Every reader of a pipeline status
# (mr-pipeline-status.sh, wait-for-main-pipeline.sh, and the /release and
# /mass_merge skills) pipes the pipeline's jobs through this one walk so the
# wording cannot drift between them.
#
# Reads the job list on stdin: one JSON array, or several concatenated (what
# `glab api --paginate` prints, one array per page). Prints
#   WARNING: allow_failure job FAILED: <name> (job <id>)
#   FAILED: <name> (job <id>)
# for an allow_failure and a blocking failure respectively. Prints nothing when
# no job failed.
#
# Exit codes: 0 read fine (whether or not it printed), 2 the input was not JSON.
set -euo pipefail

exec python3 -c '
import json, sys

text = sys.stdin.read()
dec = json.JSONDecoder()
pos, jobs = 0, []
try:
    while True:
        while pos < len(text) and text[pos].isspace():
            pos += 1
        if pos >= len(text):
            break
        page, pos = dec.raw_decode(text, pos)
        if not isinstance(page, list):
            raise ValueError("job list page is not an array")
        jobs.extend(page)
except ValueError as exc:
    print("ERROR: unreadable job list: %s" % exc, file=sys.stderr)
    sys.exit(2)

for job in jobs:
    if job.get("status") != "failed":
        continue
    if job.get("allow_failure"):
        print("WARNING: allow_failure job FAILED: %s (job %s)" % (job.get("name"), job.get("id")))
    else:
        print("FAILED: %s (job %s)" % (job.get("name"), job.get("id")))
'
