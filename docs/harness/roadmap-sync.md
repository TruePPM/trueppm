# Roadmap issue lists

Each `### 0.X` section of the public roadmap ends with a collapsed issue list that
`scripts/sync-roadmap-issues.py` owns, between `<!-- roadmap-issues:begin 0.X -->` and
`<!-- roadmap-issues:end 0.X -->`. A new release section needs that marker pair; the
generator fails without it.

- A release under `## Shipped` lists its closed issues. Any other lists only
  `release::committed` issues.
- Each group shows at most 25 issues, newest first, and states the group's total.
- The tracker is read without a token, so confidential issues are never returned, and
  rows are filtered on `confidential` as well. A row without the field aborts the run.

## Commands

- `make sync-roadmap` rewrites the page.
- `python3 scripts/sync-roadmap-issues.py --check` reports drift.
- `make roadmap-sync-check` runs the offline self-tests of the generator and of
  `scripts/ci/roadmap-sync-mr.sh` (also `docs:roadmap-sync` in the `docs:static` CI job).

Merge request and main pipelines never read the tracker for this page, so a stale list
cannot fail them (`docs/harness/tracker-gates.md`).

## The weekly job

`docs:roadmap-sync` rides the nightly schedule and acts on Mondays (UTC). When the
lists have drifted it pushes `docs/roadmap-issue-lists` and opens a merge request.

It does nothing until a maintainer creates the CI/CD variable `ROADMAP_SYNC_TOKEN`: a
project access token with the Developer role and the `write_repository` scope, masked,
protected and **scoped to the `roadmap-sync` environment**. Without that scope every job
on a protected ref receives the token. Until the variable exists the job logs that it was
skipped and passes. Creating the token is tracked on #5691.

The job also skips, and says so, when the tip of `docs/roadmap-issue-lists` was authored
or committed by anyone else, so hand edits on that branch are not overwritten. Merge or
delete the branch to let it run again.
