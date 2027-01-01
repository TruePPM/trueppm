---
title: Metric vocabulary
description: What each health, forecast, load, risk and slip figure in TruePPM means, which endpoint owns it, and when it was true.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The `definitions` map, the `as_of` timestamps, the blocked count on the status
summary, the forecast's commitment fields (`commitment_date`,
`commitment_source`, `p80_delta_vs_commitment_days`), and the sprint burndown's
`burn_status_reason` ship in 0.5. In 0.4 the figures below exist on the same
endpoints, but without a definition, an `as_of`, or a commitment comparison,
and the My Work ship-date forecast can lag the project's own forecast by up to
a day. Also in 0.5: P80 completion computes (in 0.4 it is unavailable), and a person's
load across projects gets its own endpoint, `GET /me/people-load/`; the sprint
capacity panel and the My Work capacity card gain a definition and an `as_of`.
The allocation check, `POST /allocations/`, ships in 0.5 too, and so do the
program rollup's lowest-health project and next milestone (`critical_project`,
`next_milestone`), which 0.4 does not serve.
The critical and at-risk task counts also change in 0.5: they will leave out
drawer subtasks, and will count a task whose only children are epics or recurring
tasks as a leaf.
:::

The same project figure can appear in several places: the project header, the
overview, a home page, a report, or an answer from an MCP client. Each figure has
exactly **one** owner, an API endpoint that computes it. Every other surface reads
that value and only formats it, so two screens cannot show two different numbers
for one fact.

Each owning endpoint returns two extra things beside its figures:

- **`definitions`**: one sentence per figure, saying what it measures. The
  sentences are the ones on this page. A client shows the sentence it was given
  and does not write its own.
- **`as_of`**: when the figure was true. The Monte Carlo forecast has no separate
  `as_of`. Its `last_run_at` already says when the simulation ran, so that field
  is its `as_of`.

## The vocabulary

The `monte-carlo/latest/` fields are described in the [Scheduling and forecast API](/api/reference/scheduling/#latest-and-history).

| Metric | Field | Owner | As of | Definition |
|---|---|---|---|---|
| Health band | `health_band` | `GET /projects/{id}/status-summary/` | `as_of` | The project's health: the project manager's own report when one is filed, otherwise the P80 finish measured against the commitment: on track when it is on or before the commitment, at risk when it is 1 to 5 days later, critical when it is more than 5 days later, and not computable when there is no commitment or no forecast. |
| Health band, old rule | `health_band` with `?health_basis=float_counts` (deprecated, removed in 0.6) | `GET /projects/{id}/status-summary/` | `as_of` | The project's health: the project manager's own report when one is filed, otherwise critical when any incomplete leaf task is on the critical path, at risk when any incomplete leaf task has 5 or fewer working days of total float, and on track when neither holds. |
| At-risk tasks | `at_risk_count` | `GET /projects/{id}/status-summary/` | `as_of` | Incomplete leaf tasks with 5 or fewer working days of total float. From 0.5 that includes negative float, the working days a task is behind a deadline. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf. |
| Critical tasks | `critical_count` | `GET /projects/{id}/status-summary/` | `as_of` | Incomplete leaf tasks on the critical path. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf. |
| Blocked tasks | `blocked_count` | `GET /projects/{id}/status-summary/` | `as_of` | Live tasks flagged blocked (a blocked reason is recorded): the rule the blocked list uses, counted in full rather than capped at the list's row limit. |
| P50 finish | `p50` | `GET /projects/{id}/monte-carlo/latest/` | `last_run_at` | The finish date half of the simulated schedules finish on or before. The risk register is not included. |
| P80 finish | `p80` | `GET /projects/{id}/monte-carlo/latest/` | `last_run_at` | The finish date 80% of the simulated schedules finish on or before. The risk register is not included. |
| P95 finish | `p95` | `GET /projects/{id}/monte-carlo/latest/` | `last_run_at` | The finish date 95% of the simulated schedules finish on or before. The risk register is not included. |
| P80 vs commitment | `p80_delta_vs_commitment_days` | `GET /projects/{id}/monte-carlo/latest/` | `last_run_at` | The P80 finish minus the commitment date, in calendar days measured in working time; positive means the forecast is later than the commitment. |
| Person load | `days[].load_pct` | `GET /projects/{id}/utilization/` | `as_of` | A person's assigned hours on a working day divided by their capacity that day (hours per day times their units on this project, or their workspace availability baseline where that is lower), as a percentage; non-working days and calendar time off carry no capacity and are omitted. An open task whose assignee holds no resource assignment on it counts as a full-time estimate on the resource linked to that person, and a day it reaches is marked as including an estimate. Bookings are not counted. |
| Person load across projects | `people[].cells[].load_pct` | `GET /me/people-load/` | `as_of` | Load = days counted ÷ capacity, time off removed: a person's days counted in a week, summed over the projects where you hold the Scheduler role or above and the project's team has shared its capacity signal with your role band, divided by their default units, or their workspace availability baseline where that is lower, on each working day of their own calendar (Monday to Friday when they have none), as a percentage. Each project counts the larger of their booked share and their assigned task units each day, so tasks use up a booking and do not add to it. Load on other projects is not counted. An open task whose assignee holds no resource assignment on it counts as a full-time estimate, and a week it reaches is marked as including one. |
| Resources over capacity | `over_allocated_count` | `GET /me/people-load/` | `as_of` | Resources (people, and any AI agent, machine or crew) whose load is over 100% in at least one week of the range, or that have work in a week with no capacity. |
| Person-weeks over 100% (capacity what-if) | `over_person_weeks.before`, `over_person_weeks.after` | `GET /me/capacity-what-if/` | `as_of` | Person-weeks over 100%: each week in which one person with this role has load past their capacity counts once, bookings included. Before is the load today. After moves only the work above 100% on the chosen projects to the modeled hire, from their first whole week, as far as their weekly capacity and ramp allow. |
| Peak after the start date (capacity what-if) | `peak_after_start_pct.before`, `peak_after_start_pct.after` | `GET /me/capacity-what-if/` | `as_of` | The highest weekly load of any one person with this role from the hire's first whole week on. The hire's own load is not counted. |
| Sprint capacity | `members[].ratio`, `totals.ratio` | `GET /sprints/{id}/capacity/` | `as_of` | Sprint capacity: committed hours on the sprint's tasks divided by available hours in the sprint window (units on this project times the sprint's working days times hours per day, on the person's own calendar or else the project's). One sprint on one project; not a person's load across projects. Bookings are not counted. |
| Allocation check load | `verdict.weeks[].load_pct` | `POST /allocations/` (and `weeks[].load_pct` on `GET /projects/{id}/allocation-check/`, `verdict.weeks[].load_pct` on `GET /projects/{id}/assignment-check/`, and `people[].peak_pct` on `GET /projects/{id}/roster-load/`) | `as_of` | Weekly load = one working day's bookings plus time off, as a percent of full time: the day of the week, inside the window judged, that is furthest over the person's ceiling that day, or closest to it. That is the busiest day unless their workspace availability changes during the week. Each project counts the larger of its booked share and its assigned task units that day, across every non-draft project the person is on (archived ones included). A task held only by an assignee, with no resource assignment, adds nothing here. Time off is the share of those days off, applied to the person's own ceiling. A week is over when load exceeds that ceiling, and breaks when it is over and higher than without the change. People load counts bookings the same way but averages the week, and marks a week whose busiest day is over. Project utilization and sprint capacity do not count bookings. Load on a project whose per-person load you may not read is counted but not shown, so a figure that includes it is null. |
| Open risks | `open_risk_count` | `GET /projects/{id}/overview/` | `as_of` | Risks in the register whose status is open or mitigating. |
| Team utilization | `team_utilization_pct` | `GET /projects/{id}/overview/` | `as_of` | Assigned hours across the project roster this week divided by the roster's working-time capacity this week, as a percentage. Bookings are not counted. |
| Schedule performance | `schedule_health` | `GET /projects/{id}/overview/` | `as_of` | The schedule performance band from the SPI proxy (completed planned work divided by work planned by today); unknown when nothing is planned yet. Not the project health band. |
| Critical tasks (overview) | `critical_task_count` | `GET /projects/{id}/overview/` | `as_of` | Committed leaf tasks the last schedule calculation placed on the critical path, complete or not. Phase rows are left out. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf. |
| Complete | `complete_tasks` | `GET /projects/{id}/overview/` | `as_of` | Committed leaf tasks whose status is Complete, counted against all committed leaf tasks. A count of tasks, not earned hours or a percent of effort. Here a leaf is any task that is not a phase: drawer subtasks are counted. |
| Tasks with durations | `tasks_with_duration_count` | `GET /projects/{id}/overview/` | `as_of` | Committed leaf tasks with a planned duration above zero days, counted against all committed leaf tasks. A forecast needs durations to sample. Here a leaf is any task that is not a phase: drawer subtasks are counted. |
| Over-allocated resources (overview) | `over_allocated_count` | `GET /projects/{id}/overview/` | `as_of` | Resources on this project (people, and any AI agent, machine or crew) whose load on it is over 100% in at least one week of the next 8 weeks, starting this Monday, time off removed: their days counted on this project, each day the larger of their booked share and their assigned task units, divided by their default units, or their workspace availability baseline where that is lower, on each of their own working days. A week with work and no capacity counts too. Shown to Scheduler and above. Load on other projects is not counted, so this is not this week's team utilization. It can differ from the Resources page's over-allocated count, which leaves bookings out and applies the project roster's units override and the project calendar instead of each person's default units and own calendar, and which is not served until the schedule has been computed. |
| Changes since | `changes_since` | `GET /projects/{id}/overview/` | `as_of` | The start of this week (Monday 00:00, project time zone). The Overview's change feed is the project changelog from this moment, newest first. |
| Milestone baseline | `next_milestone.baseline_date` | `GET /projects/{id}/overview/` | `as_of` | The next milestone's finish in the active baseline, or null when no active baseline with dates holds it. |
| Milestone confidence | `next_milestone.forecast.confidence` | `GET /projects/{id}/overview/` | `next_milestone.forecast.as_of` | How steady the forecast behind a milestone's P50 and P80 dates is. High when the team's completed work changes little from sprint to sprint, medium when it changes somewhat, low when it changes a lot. Always low when the milestone waits on work no bound sprint holds, when a bound sprint's scope changed after it was bound, or when some simulated runs ran out of sprints before finishing the work, which makes P50 and P80 the earliest the dates could be. It is not the probability of meeting the date. P50 and P80 are the finish dates with even odds and with some slow sprints allowed for; under the basis velocity_band they are estimated from recent sprints, not simulated. The risk register is not included. |
| Milestone float | `next_milestone.total_float` | `GET /projects/{id}/overview/` | `as_of` | Working days the next milestone can slip before it moves the project finish or misses a deadline, from the last schedule calculation. |
| Burn series | `series` | `GET /projects/{id}/burn/` | `as_of` | Per day, the remaining (burndown) or completed (burnup) task count or story points, replayed from task history. |
| Task slip | `finish_delta_days` (`baseline_finish_variance_days` on task rows, the same computation) | `GET /projects/{id}/tasks/{task_id}/baseline/` | `as_of` | A task's slip: its forecast finish minus its active-baseline finish, in calendar days measured in working time; positive means late. |
| Sprint burn series | `snapshots` (`series` on My Work) | `GET /sprints/{id}/burndown/` | `as_of` | Per day of the sprint, the story points of its committed tasks that are not complete (a task's remaining points when set, else its story points), as recorded in that day's burn snapshot; pending mid-sprint additions count for nothing until accepted. |
| Sprint commitment | `sprint.committed_points` | `GET /sprints/{id}/burndown/` | `as_of` | The story points the sprint committed to, snapshotted when it was activated and never recomputed. |
| Sprint burn pace | `burn_status` | `GET /sprints/{id}/burndown/` | `as_of` | The sprint's burn pace: ahead or behind when the latest snapshot's remaining points are more than 10% of the committed points (at least 1 point) below or above the straight ideal line from the committed points to zero, on track otherwise, and no data when nothing was committed or no snapshot exists yet. |
| Sprint trend | `trend_points` (`trend_pts` on the active-sprints card) | `GET /sprints/{id}/burndown/` | `as_of` | The ideal line's remaining points for today minus the latest snapshot's remaining points; positive means ahead of the ideal line. |
| Sprint projected finish | `projected_finish_date` | `GET /sprints/{id}/burndown/` | `as_of` | Today plus the remaining points divided by the points burned per elapsed sprint day so far; null when nothing has burned yet or nothing remains. |
| My Work capacity | `signals.utilization.ratio` | `GET /me/work/` | `signals.utilization.as_of` | Your committed hours on your soonest-ending active sprint divided by your available hours in it, computed as the sprint capacity panel does. One sprint on one project; not your load across projects. Bookings are not counted. |
| My Work ship date | `signals.forecast.p80_finish` | `GET /projects/{id}/monte-carlo/latest/`, echoed by `GET /me/work/` | the driving project's `last_run_at`, as `signals.forecast.as_of` | The latest P80 finish among your member projects that are not drafts, each read from that project's latest Monte Carlo result: the same date its forecast endpoint serves. The risk register is not included. |

## Status updates

A posted status update (`GET /projects/{id}/status-updates/`) freezes its
figures when the project manager posts it, and never recomputes them. Each
figure carries `value`, `as_of` and `definition`. P50 and P80 are the forecast
owner's figures as they stood at post time, with the sentences above.

| Metric | Field | Owner | As of | Definition |
|---|---|---|---|---|
| CPM finish | `snapshot.forecast.cpm_finish` | `POST /projects/{id}/status-updates/` | the project's last recalculation | The project's deterministic CPM finish at post time: the latest early finish of any committed task, from the last recalculation. |
| Baseline variance | `snapshot.forecast.baseline_finish_variance_days` | `POST /projects/{id}/status-updates/` | the project's last recalculation | The CPM finish at post time minus the active baseline's finish, in working days on the project calendar; positive means late. |
| Completed since previous | `snapshot.counts.completed_since_previous` | `POST /projects/{id}/status-updates/` | `posted_at` | Leaf tasks complete at post time whose actual finish falls on or after the day the previous status update was posted. |
| Slipped since previous | `snapshot.counts.slipped_since_previous` | `POST /projects/{id}/status-updates/` | `posted_at` | Milestones present in both this status update and the previous one whose CPM finish moved later in working time between the two. |

## Program rollup

One program's figures are owned by `GET /programs/{id}/rollup/`. It reads the
program's own projects only, never several programs. The response carries
`as_of` and a `definitions` map like the project endpoints. `definitions` always
holds `program_health`, the lead P80 (`p80_completion`), the project row (`projects`),
the four summary figures below, and one sentence for each KPI
the program has turned on, keyed by the KPI's name.

| Metric | Field | Owner | As of | Definition |
|---|---|---|---|---|
| Program health | `program_health` | `GET /programs/{id}/rollup/` | `as_of` | Each contributing project's schedule performance band (the SPI proxy: completed planned work divided by work planned by today) combined under the program's aggregation policy, leaving out projects with nothing planned yet; unknown when none has. Not the project health band. |
| Schedule performance (program) | `kpis.schedule_health` | `GET /programs/{id}/rollup/` | `as_of` | Each contributing project's schedule performance band (the SPI proxy) combined under the program's aggregation policy, leaving out projects with nothing planned yet. The same value as program health. |
| Milestone health | `kpis.milestone_health` | `GET /programs/{id}/rollup/` | `as_of` | Each contributing project's milestone band, combined under the program's aggregation policy: critical when an incomplete milestone's forecast finish has passed, at risk when one is due within 7 calendar days, on track otherwise; projects with no milestones are left out. Not the program health band. |
| Critical tasks (program) | `kpis.critical_tasks` | `GET /programs/{id}/rollup/` | `as_of` | Incomplete leaf tasks on the critical path, summed across the contributing projects. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf. |
| At-risk tasks (program) | `kpis.at_risk_tasks` | `GET /programs/{id}/rollup/` | `as_of` | Incomplete leaf tasks with 5 or fewer working days of total float, summed across the contributing projects. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf. |
| Open risks, whole program (from 0.5) | `kpis.open_risks` (with `unowned_count` and `overdue_count`) | `GET /programs/{id}/rollup/` | `as_of` | Open or mitigating risks, counted across the contributing projects, including projects you are not a member of. Unowned: no owner. Overdue: mitigating, with a mitigation due date before the project's today. |
| Risk score | `kpis.risk_score` | `GET /programs/{id}/rollup/` | `as_of` | Probability times impact of every open or mitigating risk, summed across the contributing projects. |
| Baseline variance | `kpis.baseline_variance` | `GET /programs/{id}/rollup/` | `as_of` | Each contributing project's forecast finish minus its active-baseline finish, in calendar days measured in working time, combined under the program's aggregation policy; positive means later than the baseline. |
| Schedule variance | `kpis.schedule_variance` | `GET /programs/{id}/rollup/` | `as_of` | Each contributing project's mean lateness of completed baselined tasks (actual finish minus baselined finish, in calendar days measured in working time), combined under the program's aggregation policy; positive means late. |
| Cost variance | `kpis.cost_variance` | `GET /programs/{id}/rollup/` | `as_of` | Earned value (budget times the duration-weighted percent complete of the leaf tasks) minus actual cost, summed across the contributing projects, in the workspace currency; negative means over budget. |
| Budget utilization | `kpis.budget_utilization` | `GET /programs/{id}/rollup/` | `as_of` | Actual cost across the contributing projects divided by their total budget; 1.0 means the whole budget is spent. It is spend against budget, not a cost performance index. |
| P80 completion | `kpis.p80_completion` | `GET /programs/{id}/rollup/` | `kpis.p80_completion.as_of` | The latest P80 finish among the contributing projects' own Monte Carlo forecasts. Not a joint simulation of the program, whose P80 would be this date or later, unless projects_ignoring_external_links is above zero. The risk register is not included. |
| P50 completion | `kpis.p80_completion.percentiles.p50` (and `forecast.percentiles.p50`) | `GET /programs/{id}/rollup/` | `kpis.p80_completion.as_of` | The latest P50 finish among the contributing projects' own Monte Carlo forecasts, read from the same runs as the program P80. Each project's P50 is its own; the latest of them is not a joint probability, so the program's P50 would be this date or later, unless projects_ignoring_external_links is above zero. The risk register is not included. |
| P95 completion | `kpis.p80_completion.percentiles.p95` (and `forecast.percentiles.p95`) | `GET /programs/{id}/rollup/` | `kpis.p80_completion.as_of` | The latest P95 finish among the contributing projects' own Monte Carlo forecasts, read from the same runs as the program P80. Each project's P95 is its own; the latest of them is not a joint probability, so the program's P95 would be this date or later, unless projects_ignoring_external_links is above zero. The risk register is not included. |
| Projects on track | `summary.projects_on_track` | `GET /programs/{id}/rollup/` | `as_of` | Projects whose schedule health band is on track, out of the projects in this program that you are a member of. Projects you cannot open are not counted. |
| Open risks (program) | `summary.open_risk_count` | `GET /programs/{id}/rollup/` | `as_of` | Risks with status open or mitigating (not resolved, closed, accepted or deleted) on the projects in this program that you are a member of. |
| Cross-project links | `summary.cross_project_link_count` | `GET /programs/{id}/rollup/` | `as_of` | Accepted dependencies, counted once per link, whose predecessor and successor sit in two different projects of this program that you are a member of. Pending proposals and links that leave the program are not counted. |
| Slipping cross-project links (from 0.5) | `summary.slipping_cross_project_link_count` | `GET /programs/{id}/rollup/` | `as_of` | Of the accepted cross-project links between projects you are a member of, those whose unfinished predecessor is forecast to finish later than its active baseline by at least the program's slip threshold, and whose successor is not done. Null when the program's slip policy is No action. |
| Lowest-health project | `critical_project` | `GET /programs/{id}/rollup/` | `as_of` | The project in this program, of those you are a member of, with the worst schedule health band (critical, then at risk, then on track), ties broken by more incomplete critical-path leaf tasks, then by name. Null when none of them has a band yet. It is named even when its band is on track. |
| Next milestone (program) | `next_milestone` | `GET /programs/{id}/rollup/` | `as_of` | The soonest milestone whose forecast finish is today or later, across the projects in this program that you are a member of: the earliest of the next milestones those projects' Overviews show. Null when none has one. |
| Program health band | `health_band` | `GET /programs/{id}/rollup/` | `health_as_of` | The program's health: the worst health band among its projects, each weighted the same. Projects with no computable band are left out and counted. |
| Project row | `projects[]` | `GET /programs/{id}/rollup/` | each row's `forecast_as_of`; the payload's `as_of` | One contributing project: its own latest forecast (P50 and P80) and the P80's working-day delta against its commitment, its schedule band, and its project manager's latest posted status update. Projects the caller is not a member of carry only their name. |

**Program health is the schedule performance rollup, not the project health
band.** It is the same value as the `schedule_health` KPI: each project's SPI
band combined under the program's aggregation policy. It does not roll up the
project health bands. From 0.5 a project's health band will compare its P80 finish
with its commitment (see [Project health](#project-health)), and the rollup will
carry the worst of those bands separately, as `health_band`. A health report filed
on the program does not change either figure.

**P80 completion** is the latest of the projects' own P80 finish dates. Each
project's P80 is its newest saved (Scheduler+) run.
The aggregation policy does not apply: a program finishes when its last project
does, and an average of finish dates is not a date. The entry also carries:

- `driver_project_id`: the project whose P80 is the latest.
- `as_of`: the oldest run among the forecasts it read. The figure is only as
  current as its oldest input.
- `projects_without_forecast`: how many projects have no forecast with a P80.
  They are left out, so the value is the latest P80 of the projects that have
  one.
- `projects_with_stale_forecast`: how many of the forecasts it read no longer
  describe their project's plan. The rule is the one the project forecast uses
  (`forecast_staleness` is `aged`, `project_changed` or `engine_superseded`). They
  stay in the value, because dropping one would move the date without saying so;
  `projects_with_stale_forecast_ids` names them so you know which to rerun.
- `projects_ignoring_external_links`: from 0.5, how many of the forecasts it read were run
  before a forecast waited for the other projects it depends on, on a project that has such
  a dependency. They can be too early, so while this is above zero the value is not a lower
  bound for the program. `projects_ignoring_external_links_ids` names them, and rerunning
  them clears it. A forecast run in 0.5 will hold that work at the other project's scheduled
  dates; see [Work that waits on another project](/features/monte-carlo/#work-that-waits-on-another-project).

## Baseline comparison

:::note[Ships in 0.5]
The baseline comparison is in 0.5, and it is [experimental](/api/stability/#experimental-endpoints).
:::

`GET /projects/{id}/baselines/{from}/compare/{to}/` carries these in its `definitions` map,
with `as_of` as the read time. Deltas count working days on the project's calendar as it is now.

| Metric | Field | Definition |
|---|---|---|
| Start delta working days | `start_delta_working_days` | Working days from a task's start in the first baseline to its start in the second; positive means later in the second. |
| Finish delta working days | `finish_delta_working_days` | Working days from a task's finish in the first baseline to its finish in the second; positive means later in the second. |
| Tasks compared | `tasks_compared` | Tasks in both baselines, summary tasks left out. |
| Tasks moved | `tasks_moved` | Compared tasks whose start or finish moved by at least the listing threshold, never less than 1 working day. |
| Tasks finishing later | `tasks_finishing_later` | Compared tasks whose finish is later in the second baseline by at least the listing threshold, never less than 1 working day. |
| Tasks finishing earlier | `tasks_finishing_earlier` | Compared tasks whose finish is earlier in the second baseline by at least the listing threshold, never less than 1 working day. |
| Finish slip working days total | `finish_slip_working_days_total` | The finish deltas of the compared tasks that finish later, added together, in working days. |
| Top slip | `top_slip` | The compared task whose finish is later by the most working days. |
| Project finish | `project_finish` | The latest task finish in each baseline and the working days between them; positive means later in the second. |
| Only in from | `only_in_from` | Tasks in the first baseline and not the second. |
| Only in to | `only_in_to` | Tasks in the second baseline and not the first. |
| Calendar matches capture | `calendar_matches_capture` | Whether the project's own calendar still has the id and working week recorded at capture; holidays and calendar layers are not checked. |

## Commitment

The P80-versus-commitment figure compares the forecast with a commitment date.
The server picks the commitment with the first rule that applies, and returns
the sentence for that rule as `definitions.commitment_date`:

- The commitment is the active baseline's finish: the latest baselined finish date of any task.
- The commitment is the date set on the project, because the project has no active baseline with dates.
- The commitment is the parent program's target date, because the project has no active baseline with dates and no commitment date of its own.
- There is no commitment: the project has no active baseline with dates, no commitment date of its own and no program target date.

`commitment_source` says which rule applied (`baseline`, `project_target`, `program_target`, or
`none`). The commitment is worked out on every response rather than stored with
the run. Activating a baseline or changing either date therefore updates the
comparison without a new simulation.

From 0.5 a project Admin or Owner will set the project's own date with **Set
commitment**, offered when a project has no commitment and in the
[getting started checklist](/features/getting-started-checklist/). When that date is the one
in use, it will be **Change commitment** instead, which also clears it. In the new layout both
will be on the project **Overview**; in the previous layout, on the health badge. It is the
`commitment_date` field on the project. API tokens can't set it, or
take the
[other actions that move the commitment](/administration/rbac/#health-report-and-commitment-date).

## Project health

The health badge shows one of four readings. **On track**, **At risk** and
**Critical** compare the P80 finish with the commitment. **Not computable** means one of
the two is missing.

A project manager's own report takes precedence over the engine. Both are then shown,
"PM reports On track · engine says Critical", with the report's age and the project
manager's note, if there is one. After 14 days the project manager is asked to confirm the
report. My Work lists every report of yours that old and confirms them in one step.

In the previous layout the health badge says which of the two is missing, and carries both
opinions, the note and the confirm step. In the new layout the badge in the project header
will show the reading alone, and those will be on the project **Overview**.

A program's health band is the worst band among its projects. It says how many projects
it covers, and names the project that set it when you can open that project. Projects that
are not computable are left out and counted. The program page shows it only in the
[new layout](/features/interface/#the-new-layout-shell-v2); in the previous layout it is on the API alone, as
`health_band` on `GET /programs/{id}/rollup/` and `GET /programs/health-summary/`. The
[Work page](/features/interface/) of the new layout shows it on each program too.
TruePPM doesn't combine health across
programs into a band or a workspace total. The
[My projects](/features/my-work/#my-projects-health-shipped-in-04) strip on My Work does
count bands, but only over the projects you are a member of.

## When a figure cannot be computed

A figure that is configured but cannot be computed is returned as `null` with a
reason. It is never left out of the response. For the commitment delta,
`p80_delta_vs_commitment_reason` is:

- `no_commitment`: no rule produced a commitment date.
- `no_forecast`: the latest run has no P80, for example because no task has an
  estimate the simulation can sample.

The overview's `team_utilization_pct` works the same way: when it is null,
`team_utilization_reason` explains why.

A sprint's `burn_status` of `no_data` comes with `burn_status_reason`:

- `no_commitment`: the sprint committed no story points when it was activated.
- `no_snapshots`: no burn snapshot has been written for the sprint yet.

It is null whenever a pace was computed.

The My Work `signals` block follows its own older rule: a card whose figure has
no backing data is left out of `signals` rather than sent as `null`. A missing
`signals.forecast` means none of your projects has a P80 forecast yet.

`GET /me/people-load/` says why a figure is missing at two levels. The
payload's `reason` is `no_projects` when no project is in scope, `all_withheld`
when you hold Scheduler or above on a project but every such project's team has
not shared its capacity signal with your role band (`scope.capacity_withheld_project_count`
says how many; `scope.withheld_project_count` also counts projects withheld for your role), and `no_people` when the projects in scope have nobody on their
roster and no load in the range. A week's `reason` is `no_capacity` when the person has no capacity
that week, for example a week of time off or at 0% availability; its `load_pct` is then null rather
than 0%. `GET /me/people-load/{resource_id}/` returns one such week with the projects and tasks
behind it. It computes the figure with the same code over the same projects, so the two agree.

`GET /me/capacity-what-if/` uses the same three reasons and adds two: `no_roles` when
nobody in scope has a job role, and `no_people_in_role` when nobody has the role asked
for. `peak_after_start_pct` is `null` when the hire starts after the last of its 13 weeks, or when
nobody with the role has capacity in any week from the start on.

On the program rollup, a KPI keeps its `value` (`null`, or `unknown` for a band)
and gains a `reason`:

- `no_projects`: the program has no contributing project. `program_health`
  carries this as `program_health_reason`.
- `no_planned_work`: schedule performance, when no project has work planned by
  today. `program_health` carries this as `program_health_reason` too.
- `no_milestones`: milestone health, when no project has a milestone.
- `no_baseline`: the two variances, when no project has an active baseline with
  dates.
- `no_completed_work`: schedule variance, when no baselined task is complete yet.
- `no_forecast`: P80 completion, when no project has a forecast with a P80.

The cost KPIs keep their own reasons, described on the
[cost model](/features/cost-model/) page.

## Who sees the commitment

The forecast is readable by every project member, Viewer and up. When the
commitment is the project's own date, those readers see it. When it comes from the
parent program, they also see the program's target
date, including members of the project who are not members of the program. Only
the date is shown. The program's name and its other projects stay behind program
membership. A soft-deleted program's date is never used.

## Figures without an owner yet

Older screens that show schedule performance under the word "Health" are being
relabeled in #4780.

## Echoes

Some screens show a figure that another endpoint owns. They read the owner's
value and carry the owner's definition, so they cannot disagree with it:

- **My Work ship date** (`GET /me/work/`, `signals.forecast`) is the latest of
  your projects' P80 dates, each read the way `monte-carlo/latest/` reads it:
  the most recent run first, even when that run was started by a Member and was
  not saved to the forecast history. Its `as_of` is that run's `last_run_at`.
- **My Work sprint card** (`GET /me/work/`, `signals.sprint_burndown`) is the
  same series and pace as `GET /sprints/{id}/burndown/` for your
  soonest-ending active sprint.
- **Active-sprints card** (`GET /me/active-sprints/`) reports `trend_pts` with
  the burndown's formula. Until the sprint has a burn snapshot the card counts
  the committed points as the remaining points, where the burndown reports
  `trend_points` as null.

## Two figures that are easy to confuse

- **Health band** and **schedule performance** are different figures. The
  health band comes from the status summary. It folds in the project manager's
  own report and the float and critical-path counts. Schedule performance comes
  from the overview and is a ratio of completed planned work. It reads `unknown`
  when nothing is planned yet. A surface that labels it "Health" shows a second
  health value that can disagree with the first.
- **Sprint burn** and **project burn** are different figures. The sprint burn
  (`GET /sprints/{id}/burndown/`) counts only the sprint's committed tasks, from
  the daily snapshots. The project burn (`GET /projects/{id}/burn/`) counts
  every task in the project, replayed from task history. For a project with one
  active sprint the two still differ by every task outside the sprint.
- **Person load across projects** and **sprint capacity** are different
  figures. Load (`GET /me/people-load/`) is weekly, sums every project in your
  scope, and divides by the person's default units, or their workspace
  availability baseline where that is lower. Sprint capacity
  (`GET /sprints/{id}/capacity/`, and the My Work `signals.utilization` card that
  reuses it) covers one sprint on one project and divides by the person's units
  on that project. Load also differs from the per-project `load_pct` on
  `/utilization/`, which covers one project.
- **Blocked count** on the status summary is the full count. The `count` on
  `GET /projects/{id}/blocked/` is the number of rows in that list, which stops
  at the list's row limit.

## Related

- [Monte Carlo forecasting](/features/monte-carlo/)
- [Resources](/features/resources/)
- [Interface & command palette](/features/interface/)
