# ADR-1600: Reduced main pipeline for MR merge pushes under semi-linear history

## Status

Proposed (2026-12-14, #5086). The architect review on #5086 (2026-11-20) returned
APPROVE-WITH-CHANGES and asked for this record in the implementing MR. It becomes
Accepted when the project owner turns on the preconditions below and merges that MR.

> **Implementation status.** The CI change is on branch
> `feat/5086-stop-re-running-the-full-suite-on-main-a`: the `MAIN_MERGE_PUSH` workflow
> rule, `.skip-on-main-merge`, the `main:merge-provenance` guard, the keep-list gate
> (`scripts/check-main-merge-skip.py`), the nightly-fed flaky ledger and Renovate's
> `rebaseWhen: conflicted`. **The three merge settings are live** (checked
> on 2026-12-21: `rebase_merge`, `true`, `false`); they were off on 2026-12-14. The R2
> experiment was waived by the project owner on 2026-12-25 and has not been run. The settings must stay on: under `merge`,
> `main:merge-provenance` would red `main` on every stale merge, and the skipped suites
> would not run on the tree that landed.

## Context

Every merge to `main` re-ran the full suite its MR pipeline had just run: 44 to 111
job-min per merge (mean about 64) at about 14 merges a day, on a fixed runner pool.
Queue waits on `main` reached 2380 s, 2387 s and 3136 s.

That re-run was the only test of the merged tree, because MR pipelines run on
`refs/merge-requests/N/head` and the merge method is `merge`. Of 432 merges between
2026-10-20 and 2026-11-20, 144 (33%) landed with `HEAD^1` not an ancestor of `HEAD^2`,
so the tree that landed was never tested before it landed. All 288 up-to-date merges
had `git diff --quiet HEAD^2 HEAD`: when the MR contains the tip of `main`, the merged
tree is the tested tree.

Merged-results pipelines and merge trains would fix this directly, but the namespace is
on GitLab's Free plan, where both are unavailable (the project API returns `null` for
`merge_pipelines_enabled` and `merge_trains_enabled`).

The architect review classified all 35 failed `main` push pipelines between 2026-10-20
and 2026-11-20: none was a stale-base or semantic merge conflict, none was a real
regression, 14 were flake or infrastructure, 16 were main-only jobs or tracker state, and
5 could not be classified. The only two signals worth having (`helm:demo-upgrade` on the
Renovate postgres-16 merges) came from jobs this decision keeps.

## Decision

1. **Merge method: "Merge commit with semi-linear history"** (`rebase_merge`), with
   **"Pipelines must succeed" on** and **"Skipped pipelines are considered successful"
   off**. GitLab then refuses a merge until the source branch contains the tip of
   `main`, so with no conflicts the merge commit's tree equals the MR head its MR
   pipeline tested. The staleness window is zero commits by construction.
2. **A push to `main` whose message carries GitLab's default "See merge request
   trueppm/trueppm!N" sets `MAIN_MERGE_PUSH=true`** in `workflow:rules`. Every job the
   MR pipeline already covers carries `!reference [.skip-on-main-merge, rules]` and does
   not run. What still runs: `pages` and `website:build`, the deploy drills, the
   registry feeders, the tracker and history gates, the jobs whose main arm is wider than
   their MR arm, and the guard in item 3. `scripts/check-main-merge-skip.py` (check
   `lint:main-merge-skip` in `lint:repo-static`, and `make pre-push`) holds the
   keep-list with a reason per job and fails when a job with a main arm is neither
   skipped nor listed. Schedules, web and API runs, and the direct-push release commit
   keep the full set.
3. **`main:merge-provenance` checks the heuristic on every merge push.** It runs only
   when `MAIN_MERGE_PUSH=true`, never `allow_failure`, and asserts:
   1. `HEAD` has 2 parents.
   2. `HEAD^1 == $CI_COMMIT_BEFORE_SHA`.
   3. `git merge-base --is-ancestor HEAD^1 HEAD^2`.
   4. `git diff --quiet HEAD^2 HEAD`.
   5. The MR named in the message has a `merge_request_event` pipeline with
      `sha == HEAD^2`, `status == success` and `project_id == $CI_PROJECT_ID` (a
      green pipeline that ran in a fork, under the fork's CI configuration and
      runners, does not count; an unset `CI_PROJECT_ID` fails closed).

   Any failure reds `main` loudly with the remedy `glab ci run -b main`, which runs the
   full set because a web- or API-triggered pipeline does not set `MAIN_MERGE_PUSH`.
   A spoofed message, a branch probe that became the MR's head pipeline, a rebase with
   "skip CI", or a merge method quietly reverted to `merge` therefore becomes visible
   instead of silently under-validating. The API read fails closed after bounded
   retries. It authenticates with `MERGE_PROVENANCE_TOKEN` or `ISSUES_API_TOKEN` as
   `PRIVATE-TOKEN`, else anonymously, which works while the project and its pipelines are
   public. It never sends `CI_JOB_TOKEN`, because nobody has verified that the job token
   covers this endpoint, and #3043 showed that a `JOB-TOKEN` header on an endpoint it
   does not cover turns an anonymous 200 into a 401. If the project stops being public,
   the job fails until the maintainer creates a project access token with `read_api`
   and stores it as the masked variable `MERGE_PROVENANCE_TOKEN`.
4. **The `SONAR_SCHEDULED` nightly is the only full suite on `main`.** Do not narrow
   its job set. `web:flaky-ledger` moves to it, and the coverage badge gets its data
   points from it.
5. **`/release` requires a full run.** The release commit's own pipeline is
   path-filtered to version files, so before a cut `/release` requires the latest
   nightly on `main` to be green, or a `glab ci run -b main` full run on the release
   commit.
6. **Renovate pins `"rebaseWhen": "conflicted"`.** `/mass_merge` rebases each MR at
   merge time, so Renovate does not need to keep its branches current, and each of its
   rebases would cost a full MR pipeline.

## What a green `main` no longer proves

- **A second sample of every flaky test.** The main re-run worked as a retry, so a test
  that passes on the MR and fails one time in five now has its failures surface only on
  MR pipelines and in the nightly.
- **Environment drift between the MR pipeline and the merge.** That covers
  tracker-reading gates (`lint:todo-grep`, `lint:claude-md-stale-issues`), advisory and
  license databases (`security:osv`, `license:check:*`) and date-dependent tests. The
  nightly catches these within 24 hours.
- **The full suite on the commit a tag points at,** unless `/release` runs one (item 5).
- **That the merge happened the way the scheme assumes.** `main:merge-provenance` checks
  that on every merge push. A green merge-push pipeline means the five checks passed and
  the kept jobs passed, nothing more.

What it proves that today's `main` does not: under semi-linear history, the
semantic-merge-conflict case (two MRs green apart, broken together) and the composition of
ratchet gates that compare against the merge base can no longer land, because the second
MR cannot merge until its tree contains the first. Today `main` only catches these after
they land.

## Preconditions

The three settings must hold before the MR merges, checked with
`glab api projects/trueppm%2Ftrueppm` (Owner token). The fourth row was waived:

| Setting (Settings > Merge requests) | Field | Required | 2026-12-14 | 2026-12-21 |
|---|---|---|---|---|
| Merge method: Merge commit with semi-linear history | `merge_method` | `rebase_merge` | `merge` | `rebase_merge` |
| Pipelines must succeed | `only_allow_merge_if_pipeline_succeeds` | `true` | `false` | `true` |
| Skipped pipelines are considered successful | `allow_merge_on_skipped_pipeline` | `false` | `null` | `false` |
| R2 experiment run and recorded below | — | waived 2026-12-25 | not yet run | not yet run |

The review also asks for one week with the full main suite still on after the merge method
flips, measuring MR pipelines per merged MR, the stale-merge rate (expected 0%), main queue
waits and the R4 numbers. That week ran from
2026-12-14 (last stale merge 20:30 EST) to 2026-12-21: 75 merges, 0 stale, and every landed
tree was identical to `HEAD^2`. R4 is below. Main queue waits were not measured.

## R2: can "Pipelines must succeed" be bypassed? (WAIVED, NOT RUN)

The project owner waived this experiment on 2026-12-25. Both answers below are therefore
**unknown**: a bypass is assumed possible, and the scheme relies on `main:merge-provenance`
check 5 to detect one after it lands, not on GitLab to prevent it. The steps are kept so
that anyone can run it later.

GitLab judges "Pipelines must succeed" against the MR's head pipeline for `diff_head_sha`.
Two ways a head could pass that check without the MR suite having run on it are untested
here. To test them, use one throwaway MR while the preconditions are on:

1. Open a throwaway MR from a branch that is one commit behind `main`, and let its MR
   pipeline go green.
2. **Skip-CI rebase.** Rebase it with CI skipped:
   `glab api -X PUT "projects/trueppm%2Ftrueppm/merge_requests/<iid>/rebase?skip_ci=true"`.
   Confirm the new head has no pipeline:
   `glab api "projects/trueppm%2Ftrueppm/merge_requests/<iid>/pipelines"`. Then try to
   merge it from the UI. Record whether GitLab allows the merge.
3. **Branch probe as head pipeline.** On the rebased head, run a variable-gated branch
   pipeline: `glab ci run -b <branch> --variables MANIFEST_PROBE:1`. Wait for it to
   finish green, check that the MR's `head_pipeline` is that run
   (`glab api "projects/trueppm%2Ftrueppm/merge_requests/<iid>" | jq .head_pipeline`),
   and try to merge again. Record whether GitLab allows the merge.
4. Close the MR without merging. Record both answers and the date in an amendment to
   this ADR.

If either answer is "the merge is allowed", the scheme still holds, because
`main:merge-provenance` check 5 reds `main` on such a merge. The difference is whether the
failure is prevented or only detected.

## R3: flake budget

Under "Pipelines must succeed", a flaky MR job becomes a blocked merge, and every rebase
re-run is another draw. The review named two flakes that caused 9 of the 35 main reds:

- the `toast-host.spec.ts` hover-pause spec, fixed by #5095 (merged 2026-11-22, the spec
  is now driven by the Playwright clock). No main or nightly `web:e2e` failure on it
  since; it passed in the 2026-12-06 `web:e2e:coverage` run, whose one failure was
  `wave3-grid-view.spec.ts`.
- scheduler `test_input_validation_stays_a_small_share_of_schedule`, fixed by #4898
  (2026-11-15, the test counts work instead of timing it). No `scheduler:test` failure
  on `main` since.

Push pipelines on `main` that failed after 2026-11-22 show other candidates that would now
block merges: `web:test 3/6` (2026-11-30, 2026-12-14), `web:test 6/6` (2026-11-23,
2026-12-01), `api:test 3/4` (2026-12-12), `web:e2e` on `command-palette-log-time.spec.ts`
(2026-11-23), and `schedule.spec.ts:342` in two nightlies (2026-11-24). Their causes have
not been classified.

## R4: abort threshold

Before the merge method flips, measure the baseline **MR pipelines per merged MR** from
2026-10-20 onward (count `merge_request_event` pipelines per MR over the merged MRs in that
window; the figures are below). **Revert to `merge` and take the fallback below if, in the first
week after the flip, MR pipelines per merged MR rises by more than 0.6 over that baseline,
or the net saving is below 250 job-min per day.** The review's estimate is a gross saving of
about 770 job-min per day, about 475 net without races, and 250 to 300 in the worst case of
races between rebased MRs.

**Measured 2026-12-21: no rise.** Before (merged 2026-10-20 to 2026-12-14, a random 150 of
755 MRs): mean 2.11, standard error 0.09. After (2026-12-15 to 2026-12-21, all 75 MRs):
mean 2.08, standard error 0.08. The saving half of the threshold can only be measured once
merge pushes run the reduced set.

**Fallback:** keep the full suite on `main`, and change the main workflow rule to
`auto_cancel: on_new_commit: interruptible` with the release commit pinned to `none`. That
saves about 25%, and an intermediate `main` commit may then go untested.

## `security:osv` blocks every MR

`security:osv` runs on every MR and fails on any new HIGH advisory. With "Pipelines must
succeed" on, one advisory published overnight blocks every MR until someone ignores it or
bumps the dependency. This is accepted as intended: a new HIGH advisory should stop merges
until someone has looked at it. **Owner: the maintainer.** Whoever is first blocked reports
it to the maintainer, who triages it the same day (bump, or an ignore entry with a reason and
an issue).

## Consequences

- MRs that are behind `main` must be updated and re-run before they merge. About a third of
  merges were stale, so about 4.6 extra MR runs a day. `/mass_merge` already serializes
  this.
- The `main` coverage badge and graph move to nightly cadence.
- The nightly becomes load-bearing, and it is red every day: 35 of the 43 failed `main`
  pipelines between 2026-11-22 and 2026-12-14 were schedules, mostly failing on `api:fuzz`,
  `api:test-durations`, `web:schedule-bench` and `sonar:scan`. A regression that only the
  nightly sees is hidden inside that standing red unless someone reads the failed job list
  each day.
- Squash merges are not supported. `HEAD^2` would be the squash commit, which no MR
  pipeline ran on, so `main:merge-provenance` check 5 reds `main`. That is the safe
  direction. `squash_option` is `default_off`, and none of the 100 most recent merges was
  squashed.
- The phase-3 question (drop the deploy drills from merge pushes) is decided after two
  weeks of watching. The `helm:demo-upgrade` reds on the Renovate postgres merges argue
  for keeping at least `helm:demo-upgrade` and `ci:build-deploy-images`.

## Alternatives considered

- **Merge trains (Premium).** These would give the same guarantee without serialization
  by the author, but the namespace is on Free. Bare merged-results pipelines, without
  trains, go stale as `main` moves. If the group moves to Premium, `web:e2e:soak:detect`
  and the app-layering baseline diff must compare against
  `$CI_MERGE_REQUEST_SOURCE_BRANCH_SHA`, because HEAD becomes a synthetic merge.
- **Keep the full `main` suite and make it interruptible.** This is the R4 fallback. It
  saves about 25%, and the saving is concentrated in the bursts where queues are worst.
- **Do nothing.** About 900 job-min a day on `main`, for 2 useful signals a month that
  this decision keeps.

Implementation reference: `docs/harness/reduced-main-pipeline.md`.
