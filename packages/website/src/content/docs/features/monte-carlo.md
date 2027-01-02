---
title: Monte Carlo
description: How to read the P50, P80 and P95 finish forecast, which date to commit to, what added time means, and how to run a simulation.
documentedFor: "0.5"
---

The Monte Carlo forecast turns three-point task estimates into a probability
distribution over the project finish date. Instead of one computed (CPM) finish
you get P50, P80 and P95 dates and the full distribution curve: an answer to "what
is the chance we finish by date X?"

This page says how to read the forecast and how to get one. How the engine samples
and schedules each run is on [How the forecast is
computed](/features/monte-carlo-method/); request and response fields are in the
[Scheduling and forecast API](/api/reference/scheduling/#monte-carlo).

:::note[Edition]
Monte Carlo is part of the **Community (OSS)** edition. The simulation runs in
the standalone [`trueppm-scheduler`](/features/scheduler/) engine
(vectorized NumPy), so it has no Django dependency.
:::

:::tip[Coming from the Schedule view?]
The bars on the Schedule are the computed (CPM) schedule. This page is the
confidence band around it ([How to read these dates](/features/schedule/#how-to-read-these-dates)).
:::

:::caution[Scoring a risk does not move this forecast]
The [risk register](/features/risk-register/) and this simulation are separate
systems — scoring a risk, changing its severity, or resolving it does not
change the forecast. This forecast is driven entirely by task three-point
estimates and, for sprint-delivered work, team velocity; a risk's probability ×
impact score never reaches the engine. See [Known
constraints](#the-risk-register-does-not-feed-this-forecast) below for what
that means in practice, and [Known
Issues](/overview/known-issues/#the-risk-register-does-not-affect-the-forecast--planned-for-06)
for the open defect ([#3660](https://gitlab.com/trueppm/trueppm/-/issues/3660)).
:::

## Interpreting results

**Treat P50 as a midpoint, not a baseline.** On a network of FS and SS links the
CPM finish is the earliest any simulated run can finish: it is the plan with no
slip, so its probability is low and falls as more work carries an estimate. P50 is
later by the expected slip. (FF and SF links can pull a run earlier than CPM.)

**Use P80 as your commitment date.** An 80th-percentile date is the standard
for internal and stakeholder commitments in project management practice. It means
you have a 4-in-5 chance of finishing on or before that date given your
estimates.

**Use P95 for hard external commitments.** Contractual deadlines, public launch
dates, and regulatory submissions warrant a 95th-percentile buffer. At OSS run
counts the P95 value is noisy; raise `MC_SIMULATION_CAP` and run more
simulations for meaningful precision.

**Do not commit to P50.** A P50 date has a 50% probability of being missed by
definition. Committing to it means a project in two misses its date.

### Velocity and throughput forecasts are a floor

The two backlog-delivery forecasts — the velocity Monte Carlo on a sprint board and
the weekly-throughput Monte Carlo on a continuous-flow board — bound how far each
simulated run is allowed to go. A run that has not cleared the backlog by that
horizon is counted as finishing *at* the horizon rather than sampled any further,
which cuts off the slowest outcomes.

The consequence is one-directional: **the upper percentiles on those two forecasts
are a floor, not an unbiased P80/P95.** The true figure is the date shown or later,
never earlier, and the gap widens the more the team's sprint-to-sprint velocity (or
week-to-week throughput) varies. The product says so next to every affected number —
look for the "a floor, not a percentile" qualifier and its help icon on the backlog
forecast, the sprint release-horizon chips, and the board's flow analytics card.
Release 0.5 will also show it in the project header, beside a **Team forecast:** date.

:::note[Ships in 0.5]
The current release shows that "a floor, not a percentile" qualifier on every
affected number whether or not any run was actually cut off. Release 0.5 will change
the qualifier to read "a lower bound" and show it only when the server reports that
runs were truncated; when none were, the number will be shown
without it, and when the server cannot say (no forecast yet, or a reader below the
velocity audience) nothing will be claimed either way. The finish-date forecast on
the Schedule view will also gain a note with the share of runs that reached the
horizon when any did.
:::

This does **not** affect the schedule forecast built from three-point (PERT) task
estimates, which is unclamped. For a date you must commit to externally, estimate
that work with PERT durations rather than reading it off a velocity forecast.

The API reports whether the horizon actually cut a run off. When it did not, the
upper percentiles are ordinary estimates. The fields and the horizon formula are
under [Velocity and throughput horizons](/api/reference/scheduling/#velocity-and-throughput-horizons).

**Read the distribution, not just the percentiles.** The `distribution` field
contains every simulated finish date. A bimodal distribution — two clusters of
simulated dates — usually signals that one or two tasks have extreme P estimates
that dominate the tail. Investigate those tasks; they are your primary risk
drivers.

:::note[Ships in 0.5]
From 0.5 the histogram and the "Chance of finishing by date" curve will date each bucket
by the **last** day it covers. A spread of 30 days or less will get one bucket per day, and
a wider one at most 30 buckets of equal width. Each curve point will then be the exact share
of runs finished on or before its date, and the last point will be the last simulated finish,
at 100%. To find the bar that holds a date in `histogram_buckets`, take the first one dated
on or after it. In 0.4 the date is one inside the bucket, so the curve reads up to half a
bucket early and can reach 100% before the last simulated finish. The P50, P80 and P95 are
right in both.

A forecast saved by 0.4 keeps its old curve and bucket dates after you upgrade. Nothing marks
it, so treat a date read from one of its bars as approximate and rerun the forecast.
:::

![The Monte Carlo finish-date distribution histogram, with the P50, P80 and P95 dates marked as vertical lines](../../../assets/screenshots/monte-carlo-histogram.webp)

## Added time

**Added time** is the number of calendar days the P80 commitment date sits beyond
the computed (CPM) finish, measured in working time. A finish at the start of a
Monday and one at the end of the Friday before it are the same point in the
working week, so a P80 that differs from the computed finish only by that hop
over a weekend adds no time. The computed finish is what your plan says if nothing
varies; P80 is the date 4 in 5 simulations finished by. The difference between
them is the time schedule uncertainty adds on top of the plan.

Every Monte Carlo delta — `delta_vs_cpm`, the run-to-run deltas in the history
and the what-if shifts — is measured the same way, from each finish's
`*_at_day_start` reading. A run recorded before TruePPM kept those readings is
read as the end of its day. For how the rest of TruePPM measures finish shifts, see
[Scheduler Conventions](/features/scheduler-conventions/)
([#4204](https://gitlab.com/trueppm/trueppm/-/issues/4204)).

:::note[Ships in 0.5]
The [new layout](/features/interface/#the-new-layout-shell-v2) will not show added time on
most screens. Its health chip will have no added-time figure and no popover, and its project
**Overview** will state the P80 date and how it compares with the commitment, with the
added-time card only in the read-only demo. Read it on a phone's Schedule view, in
`risk_premium_days` from the API, or in the previous layout.
[#5638](https://gitlab.com/trueppm/trueppm/-/issues/5638) tracks whether it returns for every
project.
:::

In 0.4, and in the [previous layout](/features/interface/#switch-back-to-the-previous-layout),
it appears on the project **Overview**, alongside both dates it spans, and in the
**project health chip** in the top bar on every other project view — Schedule,
Board, Table and the rest — so it is one glance away wherever you are working. On
Overview the chip stays quiet, because the full card is already on that screen.

That chip shows added time in whichever form is readable where you are standing.
On **Schedule** it is a bare `+11d`, because the dashed CPM chip in the forecast
row already puts the computed finish on screen beside it. Everywhere else it
names its own baseline — `+11d vs Oct 24` — because a signed number with no
visible reference is a figure you cannot check. If the top bar is too narrow to
hold the qualified form, the chip drops it rather than showing the bare number:
open the chip and the full read is in the popover, which never drops it.

On a phone the same value rides the Monte Carlo card at the foot of the schedule,
and tapping through opens the full added-time card at the top of the forecast
sheet.

![The Monte Carlo forecast detail panel: the finish-date histogram, added time vs the computed finish at P50/P80/P95, the sensitivity list of what's holding the date, and confidence by date](../../../assets/screenshots/monte-carlo-detail-panel.webp)

*The Schedule forecast bar's detail panel, as in 0.4 and the previous layout.*

Every one of those surfaces reads the same server-computed value, delivered on
both the project overview API (`risk_premium_days` and friends) and the Monte
Carlo forecast payload. None of them decides for itself what the number means —
which is what the next section is about.

**It is a gap between two forecasts, not a prediction of lateness.** A project
with 11 days of added time is not forecast to run 11 days late — it is forecast
to need 11 days of buffer beyond the plan to reach 80% confidence.

**Compare projects by ratio, not by days.** `risk_premium_ratio` expresses the
added time as a share of the duration remaining between today and the computed
finish. Eleven days on a six-week project and eleven days on a three-year
program are very different findings, and only the ratio says so.

**A blank is not a zero.** Added time reports one of three things, and the
difference matters:

| What you see | What it means |
|---|---|
| A number (`+11d`, `−4d`) | Measured. Estimates existed and the simulation produced a spread. |
| *No added time* | Measured. Estimates exist and the variance is genuinely low. |
| *Can't be measured yet* | **Not** measured. No task could contribute duration variance, so the simulation had nothing to work with. |

The third case is the one to watch. A project with no three-point estimates
and no velocity forecast simulates flat, which makes its added time exactly zero days — numerically identical
to a well-estimated project with low variance. TruePPM will not print that zero,
because doing so would tell the least-understood project in your portfolio that
it carries no schedule risk. Add estimates to the tasks you are unsure about and
re-run the forecast.

**Check the as-of date.** Added time is only as current as the run it came from.
A forecast older than a week is marked stale and its date is shown beside the
commitment, so an old number cannot be read as a current one.

### Is this forecast still about my current plan?

Age is only half the question. A forecast can be minutes old and already out of
date, because the plan moved after it ran.

TruePPM answers this on the server and reports it as `forecast_staleness` on
every forecast payload, so the UI, the API and an MCP client all get the same
answer:

| Value | Meaning |
|---|---|
| `current` | The run matches the plan the project is on now, and it is recent. |
| `project_changed` | The project has been written to, or its schedule recomputed, since the run. |
| `aged` | Nothing has changed, but the run is over a week old, so the data date has moved under it. |
| `unknown` | The run predates this field and cannot be placed against the plan. |
| `engine_superseded` | From 0.5: the run was computed before a correctness fix to the forecast, so the same plan would now forecast differently. |

:::note[Ships in 0.5]
From 0.5 every forecast run will record the forecast's correctness epoch — a
number TruePPM raises only in a release that changes what a forecast computes for
an unchanged plan (an engine fix, or a change to how the plan is fed to it). A run
recorded under an earlier epoch will read `engine_superseded`, whatever the plan
did since. Runs recorded before 0.5 carry no epoch and keep reading as they do
today — `unknown` on this question, never `engine_superseded`. The app will treat
`engine_superseded` like `unknown`: it asks for a rerun without claiming that
anything changed.
The epoch is not the scheduler package version, which moves on every release
whether or not forecasts change. It is not sent on the forecast payload; only
`forecast_staleness` reports it.
:::

From 0.5, anything other than `current` will replace the *as of* time on the
**Forecast** page with a line asking you to run the forecast again. In 0.4, and in
the [previous layout](/features/interface/#switch-back-to-the-previous-layout), the Schedule view's
forecast bar offers **Rerun** instead, and says *Edited since this run* for
`project_changed`. Neither says *your plan changed*, because the signal behind
`project_changed` is "something in this project was written", which includes a
logged time entry or a renamed label. Treat it as a reason to rerun, not as
evidence that a date moved.

`unknown` means TruePPM does not know, and it will not present that as
reassurance: the bar offers **Rerun** without any accompanying claim, and the
**Forecast** page will say it cannot tell whether the forecast matches the current
plan. It resolves itself the next time the forecast is run.

The added-time card's own `risk_premium_state: "stale"` is a separate, narrower
question — whether the *added-time number* is still worth reporting — and stays
age-based (a week). Use `forecast_staleness` to ask whether the forecast matches
your plan.

The project Overview reports both. Its added-time card will keep showing the number and
its band when the project is edited, and will add a quiet *Edited since this
forecast* note (with a **Re-run forecast** link) whenever `forecast_staleness` is
`project_changed`. The card does not hide the number, because the signal behind it
fires on any write in the project and would otherwise keep a healthy estimate
permanently suppressed. A save that changes nothing still counts as a write, so the
note can appear after an edit that moved no date; re-running clears it.

Because the judgment lives on the server rather than in your browser session, it
survives a page reload and reflects a collaborator's edits as readily as your
own — the answer is about the data, not about how long the page has been open.

There is deliberately **no severity band** on added time yet — no "low / moderate
/ high" verdict. Threshold cut points chosen without evidence would be a judgment
dressed as a measurement. The band arrives once TruePPM can calibrate it against
measured actual-vs-estimate history.

### Why is my forecast a single flat date?

When `P50`, `P80`, and `P95` are identical, the simulation found no uncertainty to
model — every run finished on the same day. This is correct when no committed task
can vary the finish, but the cause is not always "missing estimates". The result's
`forecast_diagnostic` field reports the reason, and the schedule view shows it in place
of the distribution:

- **Estimates awaiting approval** — in Suggest & Approve estimation mode,
  three-point estimates do not feed the forecast until a Scheduler approves them
  (`estimate_status = accepted`). The estimates are visible on the tasks, but the
  forecast treats them as not-yet-trusted. Approve them to fold their range in.
  `estimate_status` is read-only on the task API: `POST /api/v1/tasks/{id}/approve-estimates/`
  is the only way to reach `accepted` over the API, and it requires the Resource
  Manager role or above. A task's assignee cannot approve their own estimate by
  writing the field on a task update. The one exception is imported data — MS Project
  and seed imports write `accepted` directly, because the values are PM-authored
  migration data rather than contributor suggestions. Importing into an existing
  project requires Project Manager; the import-as-new-project and seed-import
  endpoints need only a signed-in user, but they can only ever create a new project
  or program that the importer owns, never modify an existing task.

- **Who may write an estimate** — the project's estimation mode decides, and the
  server enforces it. In **Open** (the default) any Team Member or above may write
  three-point estimates. In **Suggest & Approve** they may write, but the value is
  withheld from the forecast until approved. In **PM Only** only a Project Manager
  or above may write them. How the API reports this is under
  [Estimate authority](/api/reference/tasks/#estimate-authority).
- **No estimate ranges** — tasks carry only a single duration (or a degenerate
  range where optimistic = pessimistic). Add genuine optimistic/most-likely/
  pessimistic estimates to the tasks you are unsure about.
- **Agile work with no velocity history** — story-point (Scrum) tasks sample from
  the team's completed-sprint velocity rather than a duration range. Until at least
  one sprint has closed there is no distribution to draw from. Close a sprint and
  re-run.
- **Estimated work off the critical path** — your estimates vary, but the longest
  path runs through fixed-duration work, so the variance never reaches the finish.
  Estimate the tasks that actually drive the date (see *What's holding the date*).
- **Estimates below the planned duration** — the range is real, but all of it sits
  at or below the task's own `duration`, which [every sample is floored
  at](/features/monte-carlo-method/#the-plan-is-the-floor). A 20-day task estimated at 1 / 2 / 3 days samples to
  a constant 20. Adding more estimates cannot open a range here: either lower the
  planned durations to match what you expect, or raise the pessimistic values above
  them.
- **All work complete, or nothing committed** — finished tasks have no remaining
  work to vary, and backlog cards are excluded from the forecast entirely.

## Where it is on by default

The forecast is a view preference under **Project settings → Surfaces**. It is on
by default for Waterfall and Hybrid projects and off for Agile ones. An Admin's
explicit on or off setting always wins. Turning it off hides the forecast on the
project Overview and Schedule; the simulation and its API stay available.

:::note[Ships in 0.5]
An Agile project will turn the forecast on by default once it has at least one
completed sprint, because there is then velocity to forecast from. Cancelled sprints
do not count. Baselines stay off by default on Agile.
:::

## How to use it

### Step 1 — Add three-point estimates to tasks

Open any task's detail drawer and navigate to the **Estimates** section. Set all
three values (working days):

| Field | Meaning |
|---|---|
| **Optimistic (O)** | Duration if everything goes well — no blockers, best-case execution |
| **Most Likely (M)** | Your honest expected duration under normal conditions |
| **Pessimistic (P)** | Duration if significant problems occur — realistic tail risk, not fantasy |

:::note[Ships in 0.5]
The **New task** dialog will accept the same three values when you create a task
(collapsed by default; all three or none, ordered optimistic ≤ most likely ≤
pessimistic). It is not shown on agile projects. A [spreadsheet paste](/features/schedule-build-mode/#paste-rows-from-a-spreadsheet)
will also accept Optimistic, Most Likely, and Pessimistic columns. The current release
sets estimates only from the task detail drawer, after the task exists.
:::

All three fields must be set for a waterfall task to be sampled from its
three-point estimate. A waterfall task with any of the three missing is treated
as having zero duration uncertainty: its deterministic `duration` is used for
every simulation run.

**Your planned `duration` is the floor.** The three-point estimate is the risk
band read *upward* from the plan, not a replacement for it: every sampled
duration is clamped up to the task's own `duration` before the network is
solved. A task planned at 20 days and estimated at O=1 / M=2 / P=3 contributes
20 days to every run, not 2 — see [The plan is the
floor](/features/monte-carlo-method/#the-plan-is-the-floor) for why. If you believe a task will finish faster
than planned, lower its `duration`; an optimistic estimate alone will not pull
the forecast in.

**Agile (Scrum) tasks are the exception** — a task delivered as sprint work
draws its uncertainty from team velocity rather than a three-point estimate, so
it does not need O/M/P values set. See
[Agile tasks: velocity-based sampling](/features/monte-carlo-method/#agile-tasks-velocity-based-sampling).

**Focus your effort on critical path tasks.** Tasks with float do not drive the
finish date; uncertainty in their durations has little effect on the output.

**Phases are not simulated — put your estimates on the leaves.** A summary (phase)
row is a grouping node: its dates are rolled up from the tasks beneath it and it has
no duration of its own, so it is removed from the simulated network, as it is from the
[CPM pass](/features/scheduler/), by expanding summary dependencies to leaves before the engine runs. The engine itself has no summary concept: a library user passes leaf tasks only. A three-point estimate on a phase
does nothing. Dependencies drawn to or from a phase are honored — they are applied to
its leaf tasks — so you do not need to redraw them.

### Step 2 — Run the simulation

No API call is needed. From 0.5 you will select **Forecast** in the project
header and then **Run forecast**. In 0.4, and in the [previous
layout](/features/interface/#switch-back-to-the-previous-layout), open the Schedule view,
expand the **Forecast** bar docked at the bottom, and run a simulation from the
**Monte Carlo** row; see [Forecast](/features/schedule/view/#forecast) for what the
collapsed and expanded states show.

To script it instead, see [Queue a run](/api/reference/scheduling/#queue-a-run),
which covers the request, caps, errors and polling. The simulation itself is fast:
about 60–100 ms of engine time for a 200-task project at 10,000 runs on a current
laptop CPU, more on slower server hardware.

:::note[Ships in 0.5]
From 0.5 the run will execute on a background worker instead of in the request
([ADR-1430](/architecture/decisions/)), and the web app will poll for the result.
A running simulation cannot be canceled. In 0.4 the run is synchronous, and the
server refuses it when it is already running its limit of simultaneous
simulations.
:::

A project with more tasks than the task cap (5,000 on OSS) cannot be simulated,
and a large project gets fewer runs by default. See
[OSS edition limits](#oss-edition-limits).

### Step 3 — Read the output

![The Forecast page for Migration Tooling after a Monte Carlo run: the P50, P80 and P95 finish dates and the chance of finishing by each date](../../../assets/screenshots/monte-carlo.webp)

*The **Forecast** page, which ships in 0.5. In the current release the forecast is a bar along the bottom of the Schedule.*

| Field | Meaning |
|---|---|
| `p50` | 50% of simulated runs finished on or before this date. Later than the deterministic CPM date by the expected slip. |
| `p80` | 80% of runs finished by this date. The standard commitment date for most project plans. |
| `p95` | 95% of runs finished by this date. Use for contractual deadlines and hard external commitments. |

The result also carries the deterministic CPM finish and each percentile's distance
from it, the data date the run used (the project's status date, set at **Project
settings → General → Status date**, or today; see
[Progress-aware forecasting](/features/monte-carlo-method/#progress-aware-forecasting)), and the commitment date
the forecast is measured against. Every field is described in the
[API reference](/api/reference/scheduling/#latest-and-history).

:::note[Ships in 0.5]
**What's holding the date** will rank tasks by four measures: how closely the finish
follows a task's duration, how often the task is on the critical path (its criticality
index), the schedule sensitivity index, and cruciality. See
[Forecast](/features/schedule/view/#forecast) for the picker, which will be on the
**Forecast** page (and on the forecast bar in the previous layout), and
[what each one means](/features/scheduler/#criticality-ssi-and-cruciality).
:::

:::note[Ships in 0.5]
The commitment comparison ships in 0.5 (ADR-1314). In 0.4 the
forecast has none.
:::

The most recent result is also available without re-running the simulation.

::::note[Ships in 0.5]
In 0.4 and earlier, a run from any project member replaces the latest result.

Only a **Scheduler** or above will be able to replace the project's latest forecast, and only with a run of at least 100 simulations. Everyone from Viewer up will still be able to run a simulation and receive the result, but a Viewer's or Member's run, or any run of fewer than 100 simulations, will be returned to the caller and not stored: the latest forecast other members read will be unchanged. The **Run** and **Rerun** controls will be shown only to a Scheduler or above; a Viewer or Member will see a note saying so where the control would be. That result will not be broadcast to other members. For how a script reads it, see [Queue a run](/api/reference/scheduling/#queue-a-run). A project whose operator caps (`MC_SIMULATION_CAP`, or `MC_CELL_CAP` divided by the project's task count) admit fewer than 100 runs will lower the minimum to that admitted count, so a default Scheduler run on such a project will be stored and `latest/` will keep serving it after the 24 hour cache entry expires.
::::

### Milestone dates

:::note[Ships in 0.5]
Per-milestone percentiles will ship in 0.5. In 0.4 a run reports P50/P80/P95 for
the project finish only.
:::

A run will also answer the milestone question, such as "what is the P80 on Design
Complete?". The API will report it in `targets`. The web app will not show these
dates yet.

`targets` will hold one entry for each committed milestone, up to 50 milestones in
WBS order. Each entry will carry `task_id`, `qualified_id`, `p50`, `p80`, `p95` and
the three `*_at_day_start` flags, read the same way as the project's.

- The dates will come from the same simulated runs as the project finish. A
  milestone's date is never later than the project's at the same level.
- A completed milestone will report its recorded date at every level.
- A phase marked as a milestone is not listed, because a phase is not simulated.
- `targets_truncated` will be `true` when the project has more than 50 committed
  milestones. The list then holds only the first 50.
- A milestone deleted after the run will be left out of the latest forecast and
  the run history. The stored result of a background run that did not become the
  latest forecast is not filtered again.
- A run recorded before this shipped will carry neither field.
- A milestone with a sprint bound to it also has a [forecast from recent sprint
  results](/api/reference/scheduling/#the-milestone-forecast-shape). The two are
  worked out differently, so their P50 and P80 can differ.

Asking for milestone dates does not change the project P50/P80/P95.

## Which forecast a project headlines

:::note[Ships in 0.5]
0.4 and earlier return no headline; each client chooses what to show. From 0.5 the
forecast response will name one.
:::

The server will choose which forecast leads, so every client shows the same one.
There will be no setting. It will be the team's velocity forecast when all three
hold: the project has sprints, the [sprint forecast](/features/sprints/) has
velocity-based values, and fewer than half of the scheduled tasks touch a
dependency. Otherwise it will be the CPM and Monte Carlo forecast. Below the
project's velocity audience you will always get the CPM and Monte Carlo one. The
values and reasons are in the [bridge forecast
reference](/api/reference/scheduling/#which-forecast-leads).

## Cost percentiles

:::note[Ships in 0.5]
Cost percentiles ship in 0.5. In the current release a simulation prices nothing.
:::

Each run is also priced: actual cost to date plus every open task's remaining hours in that run at each assignee's current rate. The P50 and P80 cost therefore come from the same simulated schedules as the P50 and P80 dates, and pricing the runs does not move the dates. A story forecast from velocity is priced by the sprint capacity it claims, not by the time it spends waiting for the team. A Project Manager reads them on the project's [cost breakdown](/features/cost-model/#p50-and-p80-cost), not on the forecast. They are unavailable while anyone in scope has no rate.

## Forecast history

A single percentile date answers "when?" once. The more useful planning question
is "is my confidence eroding?" — has the P80 finish slipped since you last looked?

**As of 0.3** (ADR-0175), TruePPM persists project-level Monte
Carlo runs so you can read finish-date *drift* over time: "my P80 was Aug 14 two
weeks ago, now it's Aug 28." Each recorded run carries its P50/P80/P95 as of that
moment, so the history is a true before/after, not just the latest snapshot.

Since **0.4**, a run is recorded only when it is triggered by a **Scheduler** or
above — the members who own the schedule — and, from 0.5, only when it also meets
the minimum run count (100 simulations, or fewer when an operator cap admits fewer). Everyone from Viewer up can still run
the forecast and read the result and the drift history; their runs simply do not
add a history row. This keeps the drift timeline a signal about deliberate
re-planning rather than a log of every incidental read, and prevents a
low-privilege member from flooding the history or skewing run attribution.

Each recorded run keeps its percentiles, CPM finish, run count, data date and the
change from the run before it. The fields are listed under
[Latest and history](/api/reference/scheduling/#latest-and-history).

In the UI, from 0.5 the **Forecast** page (select **Forecast** in the project
header) will have a collapsible **Forecast history** list showing each run with its
per-run delta (for example, `P80 ▲ +14d`), so the drift is legible at a glance,
below **What's holding the date**. In 0.4, and in the previous layout, the list is
in the Schedule's **Forecast** bar. The mobile bottom sheet has the same history
list.

The latest-result endpoint (`GET .../monte-carlo/latest/`) also falls back to
this persisted history once the 24-hour cache has expired, so your most recent
forecast survives past the cache rather than disappearing.

:::note[Attribution defaults to Project Manager and above]
By default the name of who ran a simulation is shown **only** to Project Managers and Project Admins. Every
other member (Viewer and up) sees the drift values without the run-author
name. A workspace, program, or project can widen this to Schedulers and above, or
hide the name from everyone, with its **Run attribution visible to** setting. The
default is deliberate: forecast drift is a planning signal about the *project*,
not a performance signal about a *person*. From 0.5 the project's
[task-runs list](/api/reference/scheduling/) will follow the same setting for Monte Carlo runs;
whoever started a run will still see their own name there.
:::

Forecast history is **Community (OSS)** edition and single-project scope. Rolling
forecast drift up *across* programs or a portfolio is out of scope here and
belongs to the Enterprise edition.

### Retention

Consistent with the OSS cap philosophy (`MC_SIMULATION_CAP`, `MC_TASK_CAP`), OSS
keeps the **newest 100 runs per project** (`MC_HISTORY_CAP`) by default; a nightly job
trims older runs. A workspace, program, or project can raise or lower its own
limit (**Run history limit**) or turn history off (**Keep Monte Carlo run history**);
a raised limit is clamped to a hard ceiling of 500 runs. 100 runs
is ample to read multi-month drift on an actively re-planned project.

## What-if analysis

Forecast history answers "is my confidence eroding?" over time. A what-if answers
the forward question: "*if* this task slips a week, where does the whole forecast
land?" It changes nothing in the plan.

You can ask through the API
([Monte Carlo what-if](/api/reference/scheduling/#monte-carlo-what-if)) or through
the MCP `whatif` read tool, so an AI client with a read-only token can ask "what
happens to the Apollo forecast if design review slips two weeks?" and the engine,
not the model, computes the answer on your own instance.

How to read the answer:

- You pick one task and a duration change. It must be a leaf task with work left: a
  milestone, a phase or a completed task is rejected.
- You get the current and changed forecasts and the difference. A positive
  difference means later.
- Both forecasts use the same random seed, so the difference is your change and not
  run-to-run noise.
- On a task already in progress, the change applies to the work that is left.
- A large pull-in can move the finish less than you asked, because another path
  becomes critical first.

The exact rules for in-progress and sprint-delivered tasks are under [How a what-if
applies the change](/api/reference/scheduling/#how-a-what-if-applies-the-change).

What-if analysis is **Community (OSS)** edition and single-project scope.
Cross-program what-if belongs to the Enterprise edition.

### Ask from the Schedule

:::note[Ships in 0.5]
The **Downstream** section of the task drawer ships in 0.5. In the current release a
what-if can be asked only through the API or the MCP `whatif` tool.
:::

Open a task from the Schedule. In the drawer's **Details** tab, the **Downstream** section
will let you ask what a different duration for that one task would do to the project finish:

1. Select **What if the duration changes?**
2. Choose **longer by**, **shorter by** or **exactly**, and enter a number of working days.
3. Select **See the effect**.

The answer will lead with a sentence: how far the P80 finish moves, and whether the critical
path changes. A table below it will show the P50, P80 and P95 dates and the calculated (CPM)
finish, now and with the change, with the difference in calendar days. **What drives the P80
date?** will list the tasks that move the finish most in the last *saved* forecast; a what-if
never changes that forecast.

- **Nothing is saved.** The plan, the saved forecast and its history will stay as they were.
  To make the change real, edit the task's duration.
- **It covers one task's duration and nothing else.** It does not model moving people, time
  off, added staff or a different calendar.
- **Who can ask.** Any member of the project, Viewers included, and in Read mode too. The
  answer holds only forecast dates, which every member can already read. It carries no
  velocity figure, and unlike running a forecast it never replaces the shared one.
- **Which tasks.** The section will not appear on phases, milestones, completed tasks,
  backlog items, epics, or recurring tasks and their occurrences.
- **It runs when you ask.** Each answer costs two simulations, so the server allows six a
  minute per person. Past that, or when the server is busy, the section will show a countdown
  and wait for you. If the plan is recalculated while an answer is on screen, the section
  will say so and leave the rerun to you.

## Known constraints

### Work that waits on another project

:::note[Ships in 0.5]
This section describes 0.5. In 0.4, a project's forecast ignores its links from other
projects: a task that waits on another project is simulated as if it could start at once,
so the P50, P80 and P95 can all be earlier than the project's own CPM finish. In 0.4, use
the [program schedule](/features/program-schedule/) for the finish of a project that
depends on another one.
:::

A forecast simulates one project. When one of its tasks has an accepted dependency on a
task in another project of the same program, the forecast will hold that task at the date
the link allows, worked out from the other task's scheduled dates. A finish-to-start or
start-to-start link will hold the start, and a finish-to-finish or start-to-finish link will
hold the finish. The hold will be a floor and not a fixed date: the task can still be later.
A link still waiting to be accepted will hold nothing, the same as in the schedule.

With no uncertainty in this project's own work, P50, P80 and P95 will equal the CPM finish,
for all four link types and for a milestone as well. A milestone that waits on work ending on
a Friday will be forecast for that Friday, not for the Monday after it. That will hold when
this project starts later than the others too, with the one exception in the list below.

What the forecast will not do is simulate the other project. Its dates will be taken as
certain, so P80 will mean "80% likely if the other project finishes on its scheduled date".
If that project is itself uncertain, the real chance is lower. The response will say so:
`forecast_diagnostic.external_inputs` will carry `uncertainty_modeled: false`, the number
of `links`, and `links_without_dates`, the ones that could not be applied because the other
task has no computed dates yet. It will be `null` when nothing from another project holds
this one, and absent on a forecast run before 0.5.

Four limits apply:

- A what-if in this project will not move the other project. If a task there waits on this
  project in turn, its new dates will not come back into the answer.
- Late dates and float will still be measured against this project's own finish. In the
  schedule they are measured against the program's, so the two can differ.
- The dates come from the program's last recalculation. If the other project has changed
  since, recalculate before you run the forecast.
- In a project that starts later than the earliest one in its program, work behind a
  milestone that has **no** accepted dependency on another project can be a few days
  earlier or later here than in the schedule, when the link out of that milestone has a lag.

A forecast for the whole program, with every project's uncertainty in it, is a separate
item: [#2467](https://gitlab.com/trueppm/trueppm/-/issues/2467).

### The risk register does not feed this forecast

The [risk register](/features/risk-register/) and this simulation are separate
systems that do not exchange information. A risk's severity is the product of
two 1–5 ordinals (probability × impact); this forecast is computed from task
three-point estimates and, for sprint-delivered work, team velocity (see [The
math](/features/monte-carlo-method/#the-math)). Scoring a risk, changing its severity, linking it to a
task, or resolving it touches neither input, so the P50/P80/P95 band never
reflects the register — a high-severity risk sitting on a task with weeks of
total float moves the finish date not at all, and completing mitigation work on
the critical path does not pull the forecast in either.

**Mitigation:** give the task(s) a risk affects all three estimates (optimistic,
most likely, pessimistic) and widen the pessimistic one. This is a genuine workaround with genuine costs: the
padding is unattributed (nothing records which risk it was for, so it is never
removed when the risk closes) and uncorrelated (one risk touching five tasks
becomes five independent spreads instead of one shared draw, which understates
the tail rather than overstating it).

This is a tracked, open gap, not an oversight — see [Known
Issues](/overview/known-issues/#the-risk-register-does-not-affect-the-forecast--planned-for-06)
and [#3660](https://gitlab.com/trueppm/trueppm/-/issues/3660). Making risks a
first-class simulation input is sequenced for 0.6 as risk drivers
([#4137](https://gitlab.com/trueppm/trueppm/-/issues/4137)), per
[ADR-0711](/architecture/decisions/).

### Statistical precision at low run counts

At 1,000 runs (OSS default), the P95 estimate is based on the top 50
samples. The binomial standard error on a P95 estimate at this sample size is
√(0.95 × 0.05 / 1000) ≈ 0.69 percentage points. The roughly 95% interval is twice
that, about ±1.4 percentage points, meaning your "P95" line could realistically
represent anywhere from about P93.6 to P96.4. P80 has 200 samples in its tail and P50
has 500 on each side.

In percentage points the P95 is the tightest of the three (the standard errors are
0.69, 1.26 and 1.58 points for P95, P80 and P50). In **dates** it is the loosest,
because the tail is sparse: a percentile moves by the spread of finish dates around
it. Measured on the engine with a 30-task chain of three-point estimates, 40 seeds
of 1,000 runs each, the P50 and P80 dates varied by about 0.7 days (standard
deviation) and the P95 by about 1.4 days, with a 7-day range across seeds for P95
against 4 and 2 days for P50 and P80. Your project will differ; the ratio, not the
figure, is the point.

For planning conversations where the tail matters, a higher run cap
(`MC_SIMULATION_CAP` is operator-configurable) produces more stable P80 and P95 estimates.

A percentile is a linear interpolation over all runs, so it can fall on a day no run
finished on. With `n` runs, a P*q* reading always has more than `q × (1 − 1/n)`
percent of runs on or before it, never fewer: at 1,000 runs that is within 0.1
points, but at 10 runs a P95 can have only 90% of runs on or before it. A reading
that falls between two days, including an exact midpoint such as an even run count's
P50, is shown on the later day. Use at least a few hundred runs before quoting P95
as a commitment.

:::note[Ships in 0.5]
Reading a between-days percentile on the later day ships in 0.5. In 0.4 the
reading is rounded to a whole day and can land on the earlier one.
:::

| Edition | Max runs | P50 stability | P80 stability | P95 stability |
|---|---|---|---|---|
| Community (OSS) | 1,000 | Good (±3.2 pp) | Acceptable (±2.5 pp) | Noisy in dates (±1.4 pp) |

### Task durations are sampled independently

Each task's duration is sampled independently of every other task. In practice,
risks are often correlated: a vendor delay, a key person out sick, or a weather
event affects multiple tasks simultaneously. The simulation cannot model these
shared risk factors, and independent sampling therefore underestimates tail risk
in projects with strong correlated uncertainty.

**Mitigation:** If you know that several critical-path tasks share a common risk
driver, give each all three estimates and widen the pessimistic ones to reflect the scenario where that
driver fires across all of them. This is a manual proxy for correlation, not a
true joint distribution, but it moves the tail in the right direction.

### No resource constraints

The CPM forward pass assumes unlimited resources: two tasks that are both
earliest-feasible on the same calendar day are treated as fully parallel. If
your project has a bottlenecked resource — a single specialist assigned to
sequential critical-path tasks — the simulation will produce dates that are
optimistic relative to the resource-leveled schedule.

**Mitigation:** Ensure your `duration` and three-point estimates reflect
realistic resource availability, not theoretical parallel execution. If you have
a resource-leveled CPM baseline, use its task durations as your M values.

### P estimates must be genuinely pessimistic

A common mistake is setting P = M × 1.2 (20% contingency). PERT with σ = (P −
O) / 6 means a P that is only slightly above M produces a very narrow
distribution. The P estimate should represent a realistic bad scenario — a
dependency that slips, an approval that takes twice as long, a technical problem
that requires a rework cycle — not just a scheduling buffer.

A well-calibrated three-point estimate typically has P at 2–4× the O value,
not 1.2× M.

## OSS edition limits

| Limit | OSS default |
|---|---|
| Max runs per request (`MC_SIMULATION_CAP`) | 1,000 |
| Max tasks per project (`MC_TASK_CAP`) | 5,000 |
| Max runs × tasks per simulation (`MC_CELL_CAP`) | 2,500,000 (a 5,000-task project gets 500 runs) |
| Max run history per project (`MC_HISTORY_CAP`, added in 0.3) | 100 |

Self-hosted operators can change the run and task caps with the `TRUEPPM_MC_SIMULATION_CAP` and `TRUEPPM_MC_TASK_CAP` environment variables (an empty value or `0` removes the cap); see [Rate limits and import caps](/administration/configuration/limits/#monte-carlo-simulation-caps). The caps are resource-safety limits, not license-enforced. The run-history default is different: `MC_HISTORY_CAP = None` does not remove the limit in OSS, it falls back to 100, and a per-workspace limit is clamped to 500 (see [Retention](#retention)).

A request over a cap is refused, not trimmed. No setting or edition raises the
engine's hard ceiling of 250,000,000 sampled durations (runs × tasks). The
response bodies are under [Cap refusals](/api/reference/scheduling/#cap-refusals).
