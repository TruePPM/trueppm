# Reduced main pipeline for MR merge pushes (#5086)

An MR merge push to `main` no longer re-runs the suites the MR pipeline already
ran on the same tree. It runs a kept set: deploy drills, `pages`, registry
feeders, the tracker/history gates and `main:merge-provenance`, which checks
that the merged tree really is the one a green MR pipeline tested. The
direct-push release commit, schedules, and web- or API-triggered runs on `main`
still run the full set.

The decision, its preconditions, what it gives up, the R2 experiment and the
abort threshold are recorded in
[ADR-1600](../adr/1600-reduced-main-pipeline-under-semi-linear-history.md).

## Preconditions: the settings must be on

This works only when the project has **all three** settings below. The CI change must
not merge until they are on, and it is unsafe if either is turned off later.

| Setting (Settings > Merge requests) | API field | Required value |
|---|---|---|
| Merge method: "Merge commit with semi-linear history" | `merge_method` | `rebase_merge` |
| "Pipelines must succeed" | `only_allow_merge_if_pipeline_succeeds` | `true` |
| "Skipped pipelines are considered successful" | `allow_merge_on_skipped_pipeline` | `false` |

Verify: `glab api projects/trueppm%2Ftrueppm` (Owner token) and read the three
fields. All three were off when #5086 was filed and were
confirmed on, on 2026-12-21. Under `merge`, `main:merge-provenance` reds `main` on
every stale merge (about a third of them before the change), so keeping the
settings on is also what keeps that job green. ADR-1600 lists two further
items: one week on the new merge method with the full main suite still on
(2026-12-14 to 2026-12-21, no stale merge), and the R2 experiment, which the project
owner waived on 2026-12-25. Whether GitLab blocks a head with no full MR pipeline is
therefore unknown; `main:merge-provenance` detects such a merge after it lands.

**Why that is enough.** With semi-linear history GitLab refuses the merge until
the source branch contains the tip of `main`. With no conflicts, the merge
commit's tree is then byte-identical to the MR head that the MR pipeline tested.
Of 288 up-to-date merges sampled on 2026-11-20, all 288 satisfied
`git diff --quiet HEAD^2 HEAD`. "Pipelines must succeed" is what makes that MR
pipeline mandatory. Merged-results pipelines and merge trains would give the
same guarantee, but they need GitLab Premium, and this group is on the Free plan.

## Mechanism

- **`workflow:rules`** (`.gitlab-ci.yml`). A rule ahead of the plain
  `$CI_COMMIT_BRANCH == "main"` rule matches
  `$CI_COMMIT_BRANCH == "main" && $CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_MESSAGE =~ /See merge request trueppm\/trueppm!\d+/`.
  It sets `MAIN_MERGE_PUSH: "true"` and `auto_cancel: on_new_commit: none`.
  GitLab's default merge-commit message ends with `See merge request
  trueppm/trueppm!N` (`merge_commit_template` is unset). The release commit's
  message (`chore(release): ...`) does not contain it.
- **`.skip-on-main-merge`** is a hidden job holding one rule,
  `if: '$MAIN_MERGE_PUSH == "true"'` / `when: never`. A job opts out of merge
  pushes by starting its `rules:` with `- !reference [.skip-on-main-merge, rules]`.
  The six package anchors (`.rules-api`, `-web`, `-mobile`, `-wasm`, `-helm`,
  `-mcp`) carry it once. `.rules-website` does not, because `pages` deploys from
  `main` and needs `website:build`. Every other skipped job carries it inline.
- **`scripts/check-main-merge-skip.py`** (the `lint:main-merge-skip` check in
  `lint:repo-static`, also `make main-merge-skip-check` in `make pre-push`). It
  evaluates every job's resolved rules (`extends:`, anchors and `!reference`
  resolved, `changes:` assumed true) against five synthetic pipelines: MR
  merge push, release push, SONAR nightly, web run and MR event. It fails when:
  - a job runs on a merge push but is neither skipped nor on its `KEEP` list;
  - a skipped job's MR arm does not cover its main arm (the main rule matches
    paths the MR rule does not, or the MR rule is manual or absent), unless the
    job is in `NARROWED` with a reason;
  - a kept job `needs:` a skipped job without `optional: true`;
  - any non-optional `needs:` target can be absent from a pipeline that creates
    the dependent job (MR, main, tag, schedule, web), including a dependent whose
    `changes:` is not a subset of its target's;
  - a `KEEP` or `NARROWED` entry is stale, or a `NARROWED` job is not in the
    nightly;
  - the workflow stops routing the five pipeline kinds as described above, or
    the release push's job set differs from the unskipped main set.

  Run `--report` to print the kept and skipped sets. Its `GUARDS` dict names
  `main:merge-provenance`: the check fails if the guard is missing, does not run
  on a merge push, runs on any other main pipeline, carries the skip, or is
  `allow_failure`.
- **`main:merge-provenance`** (`scripts/check-merge-provenance.py`). It runs only
  when `MAIN_MERGE_PUSH=true`, with `GIT_DEPTH: 0`, and asserts five things:
  1. `HEAD` has 2 parents.
  2. `HEAD^1 == $CI_COMMIT_BEFORE_SHA`.
  3. `git merge-base --is-ancestor HEAD^1 HEAD^2`.
  4. `git diff --quiet HEAD^2 HEAD`.
  5. The MR named in the message has a `merge_request_event` pipeline with
     `sha == HEAD^2`, `status == success` and `project_id == $CI_PROJECT_ID`,
     read from `GET /projects/:id/merge_requests/:iid/pipelines`. The
     `project_id` match excludes a pipeline that ran in a fork under the fork's
     own CI configuration and runners; the failure message lists such rows as
     `fork-project-<id>`, and an unset `CI_PROJECT_ID` fails closed.

  Any failure reds `main` with the remedy `glab ci run -b main`, which runs the
  full set, because a web- or API-triggered run does not set `MAIN_MERGE_PUSH`.
  That makes a spoofed message (a direct push carrying "See merge request"), a
  branch probe that became the MR's head pipeline, a skip-CI rebase, and a merge
  method reverted to `merge` visible, where before they would under-validate
  silently. Squash merges fail check 5, because `HEAD^2` is then the squash
  commit, which no MR pipeline ran on. That is the safe direction, and the
  project does not squash (`squash_option: default_off`).

  **API access fails closed.** 429, 5xx, network errors and timeouts are retried
  up to 5 attempts, honoring `Retry-After` and capping each wait at 30 s. Any
  other status, or a retry budget that runs out, fails the job. **Credential:**
  `MERGE_PROVENANCE_TOKEN`, else `ISSUES_API_TOKEN`, sent as `PRIVATE-TOKEN`. With
  neither, the read is anonymous, which works while the project and its
  pipelines are public: an anonymous read of !3815's pipelines returned 200 on
  2026-12-14. A 401 or 403 with a token retries once anonymously and logs a
  WARN. It never sends `CI_JOB_TOKEN`. Nobody has verified that the job token
  covers this endpoint, and #3043 showed that a `JOB-TOKEN` header on an
  endpoint it does not cover turns an anonymous 200 into a 401. **If the project
  or its pipelines stop being public,** the job fails with HTTP 401, 403 or 404
  until the maintainer creates a project access token with the `read_api` scope
  and stores it as the masked CI/CD variable `MERGE_PROVENANCE_TOKEN`.

  Because the job runs only on `main`, no MR can run it. Its `--self-test` runs
  in the job itself, in `lint:repo-static` (check `lint:merge-provenance`) and in
  `make pre-push` (`merge-provenance-check`). The self-test builds a throwaway
  git repo with `commit-tree`, stubs the API, and covers a passing merge, an
  isolated failure for each of the five checks, paging, retry then success,
  429 and network exhaustion, 404, a non-JSON body and the anonymous fallback.
  Run against real `main` history on 2026-12-14, the !3815 and !3813 merges
  passed all five checks, and the stale !3802 merge (`0a4b84476`) failed checks
  3 and 4.

**Failure mode: over-running.** A job that misses the skip still runs on `main`,
and the check then names it. Nothing in this design can make a job run less
than its MR pipeline ran it.

## What runs where

Measured on 2026-12-14 with GitLab's own `ci/lint` dry run on `ref=main`, whose
HEAD is an MR merge commit, with `changes:` evaluated as true:

| Pipeline | Distinct jobs |
|---|---|
| `main` merge push, before #5086 | 99 |
| `main` merge push, after | 39 (40 entries; `scheduler:test:compat` has two matrix legs) |

The dry run resolves `include:` files from `main`'s copy, so the 39 also counts
`otel:collector-e2e` and the three scheduler jobs this branch skips in its own
copies of `.gitlab/ci/otel-e2e.yml` and `.gitlab/ci/scheduler.yml`. That leaves
35 once those copies are on `main`, matching the script's `--report`
(`kept=35`): the 34 jobs below plus `main:merge-provenance`.

**Kept on a merge push (34, plus the guard):**
- deploy: `pages`, `website:build`.
- drills: `ci:build-deploy-images` and every drill that needs it, plus
  `api:audit-upgrade-drill` and `web:integration`. Their main arm is wider than
  their MR arm.
- registry feeders: `ci:build-*-image` and `ci:mirror-playwright-base`.
- tracker and history gates: `boundary:check`, `tracker:release-labels`,
  `security:gitleaks:history`.
- manual jobs, which cost nothing unless someone clicks them:
  `release:backfill-sbom-attestation`, `api:test-durations`.
- the #5319 scheduler compat legs (`scheduler:test:compat`,
  `scheduler:test-lowest`) and `scheduler:lint`, which they need. Their main arm
  is deliberately wider than their MR arm.

The script's `KEEP` dict is the authoritative list, with a reason per job.
`main:merge-provenance` is in `GUARDS` instead, because it is the only job that
runs on a merge push and nowhere else.

**Skipped on a merge push (55):** everything else with a main arm. That covers
the API, web, mobile, wasm, MCP and helm package jobs (test shards, coverage,
e2e, builds, lint) and the static aggregates (`lint:repo-static`, `docs:static`,
`api:static`, `web:static`, `ci:static`, `security:static`, ...). It also covers
the license, SCA and SAST jobs and `scheduler:test` / `post-test` /
`snapshot-regression`.

**Narrowed (`NARROWED`):** `scheduler:test`, `scheduler:post-test` and
`scheduler:snapshot-regression`. Their main arm also fires on a
`.gitlab-ci.yml`-only change, but their MR arm keys on `.gitlab/ci/scheduler.yml`
instead (#5319). On a merge push that touches only `.gitlab-ci.yml`, the
scheduler suite now runs first in the nightly.

## Edges that cross the split

1. **`web:flaky-ledger`** used to run on every main push. It now runs on the
   `SONAR_SCHEDULED` nightly, which runs `web:e2e` on `main`. Its artifact still
   belongs to the `main` ref, so the ledger keeps carrying forward. The job-retry
   signal has nightly cadence. See [flaky-ledger.md](flaky-ledger.md).
2. **Coverage badge and graph on `main`** (`coverage:` on `scheduler:test`,
   `mcp:test`, `api:coverage`, `web:coverage`) get data points only from the
   nightly and from full-set runs. This is accepted.
3. **`tag:wait-for-main`** waits on the release commit's `main` pipeline. That
   commit is a direct push, so it keeps the full rule. Its own pipeline is still
   path-filtered to the version files, though, so `/release` now requires either
   a green nightly or a `glab ci run -b main` full run before the cut. If a tag
   lands on an MR merge commit (the `/release` fix-forward path), the publish
   rests on that MR's pipeline. Run `glab ci run -b main` first.
4. **The nightly is the only full suite on `main`.** Do not narrow the
   `SONAR_SCHEDULED` job set. The workflow comment says so, and the #3745
   path-filter comment already made it the backstop.
5. **No kept job needs a skipped job without `optional: true`.** The check
   asserts this on every run.
6. **`scheduler:conformance-report`** (tag-time) fetches `benchmark.json` from
   the newest of the last 30 `main` pipelines whose `scheduler:post-test`
   succeeded (`scripts/ci/fetch-conformance-inputs.py`). After #5086 only
   nightly, release-commit and web-run pipelines run `post-test`. On a day with
   more than about 25 merges between nightlies, the fetch can come back empty
   and fail loudly. It still reads the release commit's own pipeline, which runs
   `post-test` because the release bumps `packages/scheduler/pyproject.toml`.
   The mutation stats and the Rust parity file come from the last 30 *scheduled*
   pipelines, so merge volume does not affect them.

## What a green merge-push `main` no longer proves

- **A second sample of flaky tests.** The main re-run used to act as a retry.
- **Environment drift between the MR pipeline and the merge.** This covers
  tracker-reading gates, advisory databases (`security:osv`, license data) and
  date-dependent tests.
- **The full suite on a tagged commit,** unless `/release` runs one (edge 3).
- **A closing keyword added after the last MR pipeline.** A `Closes #N` written
  into the MR description after its last pipeline ran is seen by no gate on the
  merge push (the tracker gates are skipped there). Only the nightly drift
  report sees it, and that report blocks nothing.

A green merge-push pipeline means the five provenance checks passed and the
kept jobs passed, nothing more. The nightly catches the first two items within
a day, **if someone reads it.** It is red every day: 35 of the 43 failed `main`
pipelines between 2026-11-22 and 2026-12-14 were schedules, mostly on
`api:fuzz`, `api:test-durations`, `web:schedule-bench` and `sonar:scan`. A
regression that only the nightly sees is hidden in that standing red. What gets **stronger**: a semantic merge
conflict between two MRs that are each green, and the ratchet-gate composition
case in `/mass_merge`, can no longer land. The second MR cannot merge until its
tree contains the first.

## Merge blockers this creates

Under "Pipelines must succeed", every red MR job blocks the merge.

- **`security:osv`** fails every MR on any new HIGH advisory, so one advisory
  published overnight blocks all merges until it is bumped or ignored with a
  reason and an issue. This is intended. **Owner: the maintainer,** who triages
  it the same day.
- **Flakes become merge stalls,** and every rebase re-run is another draw. The
  two flakes the review named (R3) are fixed on `main`: the `toast-host.spec.ts`
  hover-pause spec by #5095 (2026-11-22) and the scheduler validation-share
  timing test by #4898 (2026-11-15). Neither has failed on `main` since. Other
  shards that failed on `main` push pipelines after 2026-11-22 have not been
  classified: `web:test 3/6`, `web:test 6/6`, `api:test 3/4`, and `web:e2e` on
  `command-palette-log-time.spec.ts`.
- **Renovate** pins `"rebaseWhen": "conflicted"` (`renovate.json`), so it does
  not rebase every open dependency MR on each run just to keep it up to date.
  `/mass_merge` rebases at merge time.

## Abort threshold (R4)

The baseline is 2.11 MR pipelines per merged MR (2026-10-20 to 2026-12-14). It was
2.08 in the first week on semi-linear history, so the pipeline half has not
tripped; ADR-1600 § R4 has the method. Revert to `merge` and take the
fallback (full main suite with `auto_cancel: on_new_commit: interruptible`, the
release commit pinned to `none`) if, in the first week, **MR pipelines per merged
MR rises by more than 0.6, or the net saving is under 250 job-min per day.**

## What only the first post-merge pipelines can prove

`ci/lint` dry runs prove that the YAML is valid. They also prove the merge-push
job set, because the dry run on `ref=main` evaluates the real HEAD merge-commit
message. They cannot push a release commit. The check script's evaluator covers
that case, but it is a model of GitLab's rules, not GitLab. After merge,
confirm each of these:

- The first merge-push pipelines run only the kept set, at about 5 to 15 job-min,
  and `main:merge-provenance` passes, reading the MR pipelines API anonymously
  or with the token.
- The first real `main:merge-provenance` run is not blocked by git's "dubious
  ownership" refusal (the job sets `safe.directory`; a failure there reads as
  every git check failing at once).
- The next `SONAR_SCHEDULED` nightly still runs `api:test` and `web:e2e`, and
  `web:flaky-ledger` appends.
- `pages` still deploys.
- The next `/release` commit gets the full rule and `tag:wait-for-main` passes.

## Rollback

Revert the CI MR. The settings can stay on. If the R4 threshold trips, also set
the merge method back to `merge`. Turning either setting off without
reverting reopens the untested-merged-tree gap. In the 2026-10-20..11-20
sample, 33% of merges landed on a stale base.
