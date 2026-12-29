---
title: Scheduler correctness ledger
description: One status for each scheduling behavior in trueppm-scheduler - verified, known defect, not independently verified, or deliberate limitation - with the test or issue behind it.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This ledger describes the engine on `main`, which ships as 0.5. On 0.4.0, rows
marked "changed since 0.4.0" can behave differently, and a row marked "0.5" has not
been checked against 0.4.0. Read the `[0.4.0]` section of the
[scheduler changelog](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md)
for that release.
:::

Read this before reporting a scheduling defect. Each behavior has one status:

- **Verified**: an independent reference implementation, a schedule saved by MS Project,
  a distribution oracle or an invariant test covers it. The row names the test.
- **Known defect**: reproduced and still open. The row links the issue.
- **Not independently verified**: implemented, and tested only against itself, against
  the other engine, or not at all.
- **Deliberate limitation**: a documented choice, not a bug.

The reference CPM implementation (`tests/oracle/reference_cpm.py`) imports nothing
from the engine, but it was partly calibrated against engine output, so a rule both
read the same wrong way passes it. The MS Project fixtures are the only checks against
another tool's own saved dates. [Scheduler conformance](/architecture/scheduler-conformance/)
lists which link and calendar shapes the generators draw, and
[Scheduler conventions](/features/scheduler-conventions/) states each rule.

This is a record of what is covered today. It is not a guarantee that a verified row
has no defect.

## Dependency types

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| Finish-to-Start dates and floats, including leads | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py), [`tests/test_dependency_constraint_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_dependency_constraint_oracle.py) | 0.5 |
| Start-to-Start and Finish-to-Finish dates, project or shared per-task calendar | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| Zero-lag SS and FF reproduce the dates MS Project saved | Verified | [`tests/test_msproject_parity.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_msproject_parity.py) | 0.4, 0.5 |
| Start-to-Finish, zero lag between two tasks with work | Verified | [`tests/test_msproject_sf_reference.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_msproject_sf_reference.py), [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| Start-to-Finish with a positive lag that does not reach a second weekend | Verified | [`tests/test_msproject_sf_lag_reference.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_msproject_sf_lag_reference.py), [#4327](https://gitlab.com/trueppm/trueppm/-/issues/4327) | 0.5 |
| Start-to-Finish out of a zero-duration milestone, compared with MS Project | Not independently verified | [#4327](https://gitlab.com/trueppm/trueppm/-/issues/4327) | 0.4, 0.5 |
| Mixed SF and FS, SS or FF project-start floor, and leads, compared with MS Project | Not independently verified | [#4319](https://gitlab.com/trueppm/trueppm/-/issues/4319) | 0.4, 0.5 |
| FF and SF make CPM non-monotone in duration: a longer task can start earlier | Deliberate limitation | [#3806](https://gitlab.com/trueppm/trueppm/-/issues/3806) | 0.4, 0.5 |

## Lag

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| Lag counts calendar days and snaps forward to the successor's next working day, including leads | Deliberate limitation | [#2534](https://gitlab.com/trueppm/trueppm/-/issues/2534), [#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535), [`tests/test_negative_lag.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_negative_lag.py), [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| A calendar-day lag long enough to reach a second weekend finishes one working day short of MS Project | Deliberate limitation | [#2534](https://gitlab.com/trueppm/trueppm/-/issues/2534), [`tests/test_msproject_sf_lag_reference.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_msproject_sf_lag_reference.py) | 0.4, 0.5 |
| Lag in working time, as MS Project and Primavera P6 count it by default (not supported; whether to add it is open) | Deliberate limitation | [#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535) | 0.4, 0.5 |

## Calendars and units

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| Project working-week mask and calendar exceptions | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py), [`tests/test_calendar_exception_jump.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_calendar_exception_jump.py) | 0.4, 0.5 |
| Per-task calendars for duration; lag consumed on the successor's calendar (FS and SS) | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| FF or SF link between tasks on two different calendars: the predecessor's calendar reads the anchor, the successor's places the finish ([ADR-1574](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1574-ff-sf-links-across-calendars.md)) | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py), [`tests/test_cross_calendar_finish_links.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cross_calendar_finish_links.py) | 0.5 |
| FF or SF link between tasks on two different calendars, before ADR-1574 (a zero-lag or lead link snapped forward on the successor's calendar) | Not independently verified | [#4639](https://gitlab.com/trueppm/trueppm/-/issues/4639) | 0.4 |
| Durations are whole working days and lags whole calendar days; a sub-day value is rejected | Deliberate limitation | [#826](https://gitlab.com/trueppm/trueppm/-/issues/826), [`tests/test_reject_in_both_engines.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_reject_in_both_engines.py) | 0.4, 0.5 |
| `hours_per_day` and `timezone` round-trip and change no date | Deliberate limitation | [#4131](https://gitlab.com/trueppm/trueppm/-/issues/4131), [`tests/test_reserved_fields_inert.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_reserved_fields_inert.py) | 0.5 |

## Progress, actuals and the data date

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| In-progress work: remaining duration from the data date, floored at the actual start and the SNET | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.5 (changed since 0.4.0) |
| Completed work pinned to recorded dates and never re-sampled | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.5 (changed since 0.4.0) |
| A data date or SNET on or before the project start moves nothing | Verified | [`tests/test_sub_start_floor.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_sub_start_floor.py) | 0.5 (changed since 0.4.0) |
| A data date after the project start floors work, even on the start's own working day | Verified | [`tests/test_data_date_on_start_day.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_data_date_on_start_day.py) | 0.5 |
| Replaying a completed milestone's day edge and link instant from the previous run (`live_day_end_on`, `live_link_on`, `live_link_at_day_end`) | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.5 |
| Where a milestone closed at the start of a day after non-working time links from when no `live_link_on` is handed back | Not independently verified | [#5052](https://gitlab.com/trueppm/trueppm/-/issues/5052) | 0.5 |
| Where a zero-lag successor of a milestone pinned at the end of a day its own calendar does not work starts (the end of that day, or the start of the next) | Not independently verified | [#5406](https://gitlab.com/trueppm/trueppm/-/issues/5406) | 0.5 |
| Percent-only progress gives SS and SF successors no credit | Deliberate limitation | [#5208](https://gitlab.com/trueppm/trueppm/-/issues/5208) | 0.4, 0.5 |
| Closing a milestone ahead of an open predecessor moves its lagged successors for a caller that hands nothing back; handing back `live_link_on` and `live_link_at_day_end`, as TruePPM does, moves nothing | Deliberate limitation | [#4740](https://gitlab.com/trueppm/trueppm/-/issues/4740), [`tests/test_closed_milestone_link_hand_back.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_closed_milestone_link_hand_back.py) | 0.5 |

## Milestones

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| A milestone is an instant, shown at the end of its driver's finish day (all-FS chain against MS Project) | Verified | [`tests/test_msproject_parity.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_msproject_parity.py), [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| Milestone late dates and floats on planning networks and drawn progress networks | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py), [#4275](https://gitlab.com/trueppm/trueppm/-/issues/4275) | 0.5 (changed since 0.4.0) |
| Milestone late dates and floats on progress networks outside the seeded corpus | Not independently verified | [#5221](https://gitlab.com/trueppm/trueppm/-/issues/5221) | 0.5 |
| Lags counted from a point before the project start for a milestone placed there, compared with MS Project or P6 | Not independently verified | [#4225](https://gitlab.com/trueppm/trueppm/-/issues/4225) | 0.4, 0.5 |
| Moving the project start later can move a floored milestone's successors earlier | Known defect | [#5055](https://gitlab.com/trueppm/trueppm/-/issues/5055) | 0.5 |

## Summary tasks

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| `expand_summary_dependencies` fans a link at a summary end out to its leaves, refusals included | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py), [`tests/test_summary_expansion.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_summary_expansion.py) | 0.5 |
| A `Project.children_map` schedules (CPM and Monte Carlo) exactly as `expand_summary_dependencies` called first, and is refused by `derive_value()`, which does not apply it | Verified | [#4171](https://gitlab.com/trueppm/trueppm/-/issues/4171), [`tests/test_project_children_map.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_project_children_map.py) | 0.5 |
| Summary row dates and float rolled up from leaves (`roll_up_summary`) | Not independently verified | [`tests/test_summary_rollup.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_summary_rollup.py) | 0.5 |
| The Rust engine does not expand summary tasks | Deliberate limitation | [#5007](https://gitlab.com/trueppm/trueppm/-/issues/5007), [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| SS or SF from a summary task is rejected | Deliberate limitation | [`tests/test_summary_expansion.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_summary_expansion.py), [ADR-0370](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0370-reject-ss-sf-from-summary-tasks.md) | 0.4, 0.5 |
| FF or SF into a summary task is rejected | Deliberate limitation | [#4437](https://gitlab.com/trueppm/trueppm/-/issues/4437), [`tests/test_summary_expansion.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_summary_expansion.py) | 0.5 (changed since 0.4.0) |

## Constraints and deadlines

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| Start-no-earlier-than (`planned_start`) holds a task | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.4, 0.5 |
| No finish, must-start-on or as-late-as-possible constraint | Deliberate limitation | [#3345](https://gitlab.com/trueppm/trueppm/-/issues/3345) | 0.4, 0.5 |
| A deadline (`planned_finish`) moves no early date, and the late starts it sets are the latest the forward pass accepts | Verified | [`tests/test_deadline_negative_float.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_deadline_negative_float.py) | 0.5 |
| The Rust/WASM engine ignores a deadline | Deliberate limitation | [ADR-1763](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1763-deadline-driven-negative-float.md), [`tests/test_deadline_negative_float.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_deadline_negative_float.py) | 0.5 |

## Float and the critical path

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| With no deadline, total float is never negative and the critical-path tasks have zero total float | Verified | [`tests/test_cpm_invariants.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_invariants.py) | 0.4, 0.5 |
| Total and free float hold under a slip: slipping by the float moves nothing, one day more does | Verified | [`tests/test_cpm_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_cpm_oracle.py) | 0.5 (changed since 0.4.0) |
| Milestone total float is the working-day span between the shown early and late starts | Verified | [`tests/test_total_float_shown_span.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_total_float_shown_span.py) | 0.5 |
| Some invariant assertions are true by construction and prove less than their names | Not independently verified | [#5041](https://gitlab.com/trueppm/trueppm/-/issues/5041) | 0.5 |
| `critical_path` is empty when a completed task sets the project finish | Known defect | [#5036](https://gitlab.com/trueppm/trueppm/-/issues/5036) | 0.5 |

## Monte Carlo

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| The three-point sampler draws the documented Beta distribution (mean and spread) | Verified | [`tests/test_monte_carlo_distribution_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_distribution_oracle.py), [#3546](https://gitlab.com/trueppm/trueppm/-/issues/3546) | 0.4, 0.5 |
| Network-level percentiles, `distribution` and each run's finish on networks of work with FS, SS, FF and SF links and start-no-earlier-than dates on the project calendar, run for run against an independent Monte Carlo reference | Verified | [`tests/test_monte_carlo_reference_oracle.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_reference_oracle.py), [#5267](https://gitlab.com/trueppm/trueppm/-/issues/5267), [#5333](https://gitlab.com/trueppm/trueppm/-/issues/5333) | 0.5 |
| Network-level percentiles with milestones, progress, a data date or per-task calendars | Not independently verified | [`tests/oracle/reference_monte_carlo.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/oracle/reference_monte_carlo.py) lists what the Monte Carlo reference refuses, [#5333](https://gitlab.com/trueppm/trueppm/-/issues/5333) | 0.5 |
| Network-level percentiles on 0.4, including plain FS and SS networks of work: 0.4's one shared random stream makes seeded run-for-run parity with the reference impossible | Not independently verified | The shared stream is the reason: [`tests/oracle/reference_monte_carlo.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/oracle/reference_monte_carlo.py) reproduces the 0.5 per-task streams, which 0.4 does not have | 0.4 |
| Velocity and throughput sampling for agile tasks, and shared team capacity | Not independently verified | [`tests/test_monte_carlo_agile.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_agile.py), [`tests/test_monte_carlo_velocity.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_velocity.py), [`tests/test_monte_carlo_shared_capacity.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_shared_capacity.py), [#5333](https://gitlab.com/trueppm/trueppm/-/issues/5333) | 0.5 (changed since 0.4.0) |
| Per-milestone percentiles | Not independently verified | [`tests/test_monte_carlo_milestones.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_milestones.py), [#5333](https://gitlab.com/trueppm/trueppm/-/issues/5333) | 0.5 |
| The criticality index: a two-branch network against the closed-form probability, and whole-day runs of work against `schedule()` task by task, and part-day runs against holding each task back and simulating again, over all four link types, lags, two working weeks and progress | Verified | [`tests/test_monte_carlo_criticality.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_criticality.py), [#4134](https://gitlab.com/trueppm/trueppm/-/issues/4134) | 0.5 |
| The criticality index reads a milestone in working time, so it can be lower than `is_critical` for one shown at the start of the finish day, or for the work that feeds it | Deliberate limitation | [`tests/test_monte_carlo_criticality.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_monte_carlo_criticality.py), [#4134](https://gitlab.com/trueppm/trueppm/-/issues/4134) | 0.5 |
| PERT estimates are fitted by moments to the PERT mean and (P-O)/6, not a lambda=4 Beta-PERT | Deliberate limitation | [#4133](https://gitlab.com/trueppm/trueppm/-/issues/4133), [ADR-1245](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1245-pert-sampler-moment-fit-convention.md) | 0.4, 0.5 |
| Every sampled duration is floored at the planned duration | Deliberate limitation | [#3765](https://gitlab.com/trueppm/trueppm/-/issues/3765) | 0.4, 0.5 |
| A percentile can land before the CPM finish on FF or SF networks | Deliberate limitation | [#3806](https://gitlab.com/trueppm/trueppm/-/issues/3806) | 0.4, 0.5 |
| `monte_carlo()` refuses a very long closure after the finish that `schedule()` accepts | Known defect | [#5030](https://gitlab.com/trueppm/trueppm/-/issues/5030) | 0.5 |
| `perturb_task_duration` is not an exact translation when the optimistic value clamps at zero | Known defect | [#5035](https://gitlab.com/trueppm/trueppm/-/issues/5035) | 0.4, 0.5 |

## Resources and cross-engine agreement

| Behavior | Status | Evidence | Applies to |
|---|---|---|---|
| No automatic resource leveling: CPM assumes unlimited resources | Deliberate limitation | [#4143](https://gitlab.com/trueppm/trueppm/-/issues/4143) | 0.4, 0.5 |
| The Python and Rust engines agree on the committed fixtures (agreement, not correctness; CPM only) | Not independently verified | [`tests/test_wasm_conformance.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_wasm_conformance.py) | 0.4, 0.5 |
| Dates stay the same from one release to the next on the frozen corpus (stability, not correctness) | Not independently verified | [`tests/test_result_stability.py`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/tests/test_result_stability.py) | 0.5 |
| Date-for-date conformance with MS Project or Primavera P6 on a broad corpus | Not independently verified | [#4745](https://gitlab.com/trueppm/trueppm/-/issues/4745) | 0.4, 0.5 |

## Library status and open limitations

What the test suites check, and what they do not, is laid out in the
[scheduler conformance and verification](/architecture/scheduler-conformance/)
page — the oracle coverage matrix, the shapes the reference refuses, and the fuzzing budgets.

**0.4 — the latest stable release.** The CPM pass (all four dependency types,
calendar-day lag snapped to working days, cycle detection) and Monte Carlo simulation (PERT-Beta,
velocity sampling, `derive_value()` explainability) are stable and exercised
by the fuzz, mutation, and MS-Project-parity suites described in
[CONTRIBUTING.md](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CONTRIBUTING.md).

**Known limitations open against 0.4 and `main`**, grouped by area — every item below is
an open issue. Nothing in this list is fixed on `main` yet, except where a bullet
says a 0.5 change bounds it (the Scale bullet); a fix scheduled for a later release
is still open:

- **CPM correctness** — without the `live_link_on` hand-back (from 0.5; neither it nor
  `milestone_link_on` exists in 0.4.0), a calendar-day
  lag out of a milestone closed at the start of its day, or an SF link out of it
  even with no lag, can count from an
  earlier equivalent midnight read from its completed predecessors, so a change
  to completed work can move those successors, in the same direction as
  the change (a later finish or a longer lag never moves them earlier); from 0.5, pass the
  previous run's `milestone_link_on` back as `live_link_on` (and
  `milestone_link_at_day_end` as `live_link_at_day_end`) and it cannot (the
  same hand-back keeps the live link of a milestone closed ahead of an open
  predecessor, which without it links from the start of its recorded day);
  and several
  MS-Project-parity cases — SF out of a milestone, mixed SF+FS/SS/FF at the
  project-start floor — remain unverified against a real MS Project export
  ([#4327](https://gitlab.com/trueppm/trueppm/-/issues/4327),
  [#4319](https://gitlab.com/trueppm/trueppm/-/issues/4319)). Moving the
  project start later can still move a floored milestone's successors earlier
  ([#5055](https://gitlab.com/trueppm/trueppm/-/issues/5055)). A milestone
  pinned at the end of a day its own calendar does not work shows a zero-lag FS
  successor on a seven-day calendar at the start of the next day, not at the end
  of that day — only a direct library caller can produce this input
  ([#5406](https://gitlab.com/trueppm/trueppm/-/issues/5406)). On the project
  start's day, a completed milestone with an incoming SF link also has its
  handed-back instant clamped into the recorded day and the non-working run
  before it, unlike other completed milestones; that rule is still to be
  confirmed
  ([#5407](https://gitlab.com/trueppm/trueppm/-/issues/5407)).
- **Scale / performance** — from 0.5 the engine will bound the longest dependency chain, not
  the task count, so a 100,000-task project of ordinary parallel work will schedule;
  only the total work ceiling (`MAX_PROJECT_WORK_DAYS`, see [Project work](/embedding/scheduler-reference/#errors-and-input-limits))
  will apply to it. In 0.4 the span guard sums every task's duration. Scale benchmarks above
  5,000 tasks are tracked with the task-envelope work
  ([#3825](https://gitlab.com/trueppm/trueppm/-/issues/3825)); from 0.5, Monte Carlo
  will run its forward pass over chunks of runs, a project with a milestone or
  zero-duration task recorded as started on a non-working day included, and above 32M cells (runs × tasks)
  will replay the float64 sampled-duration matrix a row block at a time instead of
  holding it, with seeded results byte-identical. Measured at 50,000 tasks × 1,000
  runs: about 475 MB peak RSS (about 785 MB with the matrix held, 2.1 GB unchunked),
  at the price of a slower run, about 6 s to about 9 s, because each sampled column is
  drawn three times. A milestone's or zero-duration task's per-run instant will be
  held for those columns only, not for every task, and for a non-working actual
  start those columns hold `runs x (2k + 1)` float64 for `k` such tasks, so their
  memory grows with runs, not with the chunk size. The floor that remains is one
  forward chunk (8M cells, about 130 MB of start and finish offsets) plus the
  project's own graph; the under-250 MB target and `MC_TASK_CAP` are tracked in
  [#4953](https://gitlab.com/trueppm/trueppm/-/issues/4953). From 0.5 the sprint
  backlog and throughput forecasts will still clamp at a fixed horizon, so their
  P80/P95 is a lower bound whenever `horizon_saturated` is true
  ([#5239](https://gitlab.com/trueppm/trueppm/-/issues/5239)).

**Committed for 0.5.** 0.5 will run a hardening pass over the engine
([#3988](https://gitlab.com/trueppm/trueppm/-/issues/3988)) rather than ship
new scheduling features. The
[roadmap](/overview/roadmap/) is the current list of
what 0.5 commits to.

May also land in 0.5, but not yet committed (reserve, stretch, or not yet
triaged): the calendar-day-versus-working-day lag question
([#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535)), and the remaining
MS-Project-parity gaps
([#4327](https://gitlab.com/trueppm/trueppm/-/issues/4327),
[#4319](https://gitlab.com/trueppm/trueppm/-/issues/4319)).

**Later — a sequence, not a schedule.** Versions past 0.5 carry no date; what
ships and in what order is set by evidence from the 0.4 beta and 0.5, not by
this list (full rationale on the
[roadmap](/overview/roadmap/)). 0.6 will open the write
surface safely — an engine-as-referee that will refuse any agent write which
would create an impossible schedule, building on the 0.5 plan-mode dry run —
and will start the hybrid human/AI engine depth begun in 0.5: sub-day scheduling,
an explicit effort-vs-duration split, and a probabilistic human-fallback
branch for agent-delivered work. 0.6 is also planned to bring the OSS resource-leveling
pass: CPM assumes infinite resources today, and leveling will resolve the
conflicts the 0.5 pre-commit warning only flags, including partial allocation
such as someone at 60%
([#84](https://gitlab.com/trueppm/trueppm/-/issues/84),
[#744](https://gitlab.com/trueppm/trueppm/-/issues/744)). 0.7 is planned to bring
resource-constrained Monte Carlo once the sampler's own correctness checks are
in place, and probabilistic branching (conditional
paths sampled per run). 0.8 is planned to add task splitting (interruptible,
resumable duration).

## Keeping this page current

`scripts/check-correctness-ledger.py` (CI check `docs:correctness-ledger`) fails when a cited test file or
ADR no longer exists, or when a row has no evidence. It cannot see an issue closing, so
the release checklist re-reads every linked issue before a tag: a fixed "Known defect"
row moves to another status in the same change.
