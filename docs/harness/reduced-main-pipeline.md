# Reduced main pipeline for MR merge pushes (#5086)

An MR merge push to `main` no longer re-runs the suites the MR pipeline already
ran on the same tree. It runs a kept set: deploy drills, `pages`, registry
feeders and the tracker/history gates. The direct-push release commit,
schedules, and web- or API-triggered runs on `main` still run the full set.

## Preconditions: both settings must be on

This works only when the project has **both** settings below. The CI change must
not merge until they are on, and it is unsafe if either is turned off later.

| Setting (Settings > Merge requests) | API field | Required value |
|---|---|---|
| Merge method: "Merge commit with semi-linear history" | `merge_method` | `rebase_merge` |
| "Pipelines must succeed" | `only_allow_merge_if_pipeline_succeeds` | `true` |
| "Skipped pipelines are considered successful" | `allow_merge_on_skipped_pipeline` | `false` |

Verify: `glab api projects/trueppm%2Ftrueppm` and read the three fields. When
#5086 was filed the API returned `merge`, `false` and `null`.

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
  - a `KEEP` or `NARROWED` entry is stale, or a `NARROWED` job is not in the
    nightly;
  - the workflow stops routing the five pipeline kinds as described above, or
    the release push's job set differs from the unskipped main set.

  Run `--report` to print the kept and skipped sets.

**Failure mode: over-running.** A job that misses the skip still runs on `main`,
and the check then names it. Nothing in this design can make a job run less
than its MR pipeline ran it.

## What runs where

Measured on 2026-12-14 with GitLab's own `ci/lint` dry run on `ref=main`, whose
HEAD is an MR merge commit, with `changes:` evaluated as true:

| Pipeline | Distinct jobs |
|---|---|
| `main` merge push, before #5086 | 99 |
| `main` merge push, after | 34 |

**Kept on a merge push (34):**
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

## What a green merge-push `main` no longer proves

- **A second sample of flaky tests.** The main re-run used to act as a retry.
- **Environment drift between the MR pipeline and the merge.** This covers
  tracker-reading gates, advisory databases (`security:osv`, license data) and
  date-dependent tests.

The nightly catches both within a day. What gets **stronger**: a semantic merge
conflict between two MRs that are each green, and the ratchet-gate composition
case in `/mass_merge`, can no longer land. The second MR cannot merge until its
tree contains the first.

## What only the first post-merge pipelines can prove

`ci/lint` dry runs prove that the YAML is valid. They also prove the merge-push
job set, because the dry run on `ref=main` evaluates the real HEAD merge-commit
message. They cannot push a release commit. The check script's evaluator covers
that case, but it is a model of GitLab's rules, not GitLab. After merge,
confirm each of these:

- The first merge-push pipelines run only the kept set, at about 5 to 15 job-min.
- The next `SONAR_SCHEDULED` nightly still runs `api:test` and `web:e2e`, and
  `web:flaky-ledger` appends.
- `pages` still deploys.
- The next `/release` commit gets the full rule and `tag:wait-for-main` passes.

## Rollback

Revert the CI MR. The settings can stay on. Turning either setting off without
reverting reopens the untested-merged-tree gap. In the 2026-10-20..11-20
sample, 33% of merges landed on a stale base.
