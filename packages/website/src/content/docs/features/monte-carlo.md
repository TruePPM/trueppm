---
title: Monte Carlo
description: Convert three-point task estimates into a probability distribution over the project finish date — P50, P80, and P95 with the full distribution curve.
documentedFor: "0.5"
---

TruePPM's Monte Carlo simulation converts three-point task estimates into a
probability distribution over the project finish date. Rather than a single
deterministic finish from CPM, you get P50, P80, and P95 dates alongside the
full distribution curve — a complete answer to "what is the chance we finish by
date X?"

:::note[Edition]
Monte Carlo is part of the **Community (OSS)** edition. The simulation runs in
the standalone [`trueppm-scheduler`](/features/scheduler/) engine
(vectorized NumPy), so it has no Django dependency.
:::

This capability is rare in open-source P3M tools. The sections below document
exactly how it works so you can trust the numbers and explain them to
stakeholders.

:::tip[Coming from the Schedule view?]
[How to read these dates](/features/schedule/#how-to-read-these-dates) is the
one-screen version: the bars on the Schedule are the deterministic CPM
schedule, this page is the confidence band around it. Jump straight to
[Interpreting results](#interpreting-results) if you already know the
difference and just want the guidance.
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
floor](#the-plan-is-the-floor) for why. If you believe a task will finish faster
than planned, lower its `duration`; an optimistic estimate alone will not pull
the forecast in.

**Agile (Scrum) tasks are the exception** — a task delivered as sprint work
draws its uncertainty from team velocity rather than a three-point estimate, so
it does not need O/M/P values set. See
[Agile tasks: velocity-based sampling](#agile-tasks-velocity-based-sampling)
below.

**Focus your effort on critical path tasks.** Tasks with float do not drive the
finish date; uncertainty in their durations has little effect on the output.

**Phases are not simulated — put your estimates on the leaves.** A summary (phase)
row is a grouping node: its dates are rolled up from the tasks beneath it and it has
no duration of its own, so it is removed from the simulated network, as it is from the
[CPM pass](/features/scheduler/), by expanding summary dependencies to leaves before the engine runs. The engine itself has no summary concept: a library user passes leaf tasks only. A three-point estimate on a phase
does nothing. Dependencies drawn to or from a phase are honored — they are applied to
its leaf tasks — so you do not need to redraw them.

### Step 2 — Run the simulation

In the app, open the Schedule view and expand the **Forecast** bar
docked at the bottom, then run a simulation from the **Monte Carlo** row — no
API call needed. See [Forecast](/features/schedule/#forecast)
for what the collapsed and expanded states show.

To script it instead, or to integrate against it directly:

```
POST /api/v1/projects/<project_id>/monte-carlo/
Content-Type: application/json

{ "n_simulations": 1000 }
```

The `n_simulations` field is optional; it defaults to the server's
`MC_SIMULATION_CAP` setting (1,000 on OSS; operators can raise it). On a large
project the default is lower: runs × tasks is capped (`MC_CELL_CAP`, 2.5M on OSS),
so a 5,000-task project gets 500 runs. The response's `n_simulations` field always
reports how many runs were simulated (`runs` carries the same value and is
deprecated; the scheduler library's own `monte_carlo(runs=...)` argument keeps its
name, and the API maps it to `n_simulations`). An explicit `n_simulations` that is too large for the
project returns HTTP 400 with the largest count allowed (`max_runs`); it is never
reduced without telling you. See
[Monte Carlo simulation caps](/administration/configuration/limits/#monte-carlo-simulation-caps).
The simulation itself is fast — about 60–100 ms of engine time for a 200-task
project at 10,000 runs on a current laptop CPU, more on slower server hardware.

:::note[Ships in 0.5]
From 0.5 the run will execute on a Celery worker instead of in the request
([ADR-1430](/architecture/decisions/)). `POST .../monte-carlo/` will answer `202` with
`{queued, task_run_id, status, n_simulations}`; poll
`GET /projects/{id}/task-runs/{task_run_id}/` until `status` is `success`, then read
the forecast from `GET /projects/{id}/monte-carlo/latest/`. An invalid or too-large
`n_simulations` and an oversized project are still refused in the `POST` itself. A
refusal the simulation reaches later (a dependency cycle, the cell cap, the
wall-clock budget, the project archived or your membership removed while the run
waited) arrives as a `failed` run whose `result_summary` carries the same error body
plus `status_code`. The web app polls for you. In 0.4 the `POST` runs the simulation
synchronously, returns the forecast in its `200` body, and answers HTTP 503 with a
`Retry-After` header when the server is already running its limit of simultaneous
simulations.

From 0.5, a running simulation cannot be canceled: `POST .../task-runs/{id}/cancel/`
will answer `409` for a `running` forecast run, because the engine is one uninterruptible
call. A run that is still `pending` can be canceled. If a worker is killed or lost
mid-run, a sweep that runs every five minutes will mark the run `failed` with
`{error: simulation_abandoned, status_code: 503}` once it is older than the task's
time limit plus `TRUEPPM_TASK_RUN_REAP_MARGIN_SECONDS` (default 120), so it stops
counting as active.

The what-if (`GET .../monte-carlo/whatif/`) stays on the API process and keeps
answering `200` with its result. From 0.5 it will run outside the request's
database transaction and release its database connection before simulating, so a slow
what-if occupies only the web worker serving it
([ADR-1430](/architecture/decisions/), 2026-11-25 addendum).
:::

The endpoint also enforces a **task cap** (`MC_TASK_CAP`, 5,000 on OSS): a project
with more tasks than the cap returns HTTP 400 rather than running an unbounded
simulation. A project at the cap still gets only 500 runs by default, because
runs × tasks is capped separately (`MC_CELL_CAP`, 2.5M): an explicit request for 1,000 runs
on 5,000 tasks is refused with HTTP 400. Operators on constrained hardware can lower
either cap, and self-hosted operators can raise or remove them.

### Step 3 — Read the output

```json
{
  "project_id": "...",
  "n_simulations": 1000,
  "runs": 1000,
  "p50": "2025-11-14",
  "p80": "2025-12-02",
  "p95": "2026-01-08",
  "status_date": "2025-10-21",
  "distribution": ["2025-10-21", "2025-10-22", "..."]
}
```

![The schedule after a Monte Carlo run: the Forecast bar shows P50, P80 and P95 finish dates, the CPM date, and the top driver](../../../assets/screenshots/monte-carlo.webp)

| Field | Meaning |
|---|---|
| `p50` | 50% of simulated runs finished on or before this date. Later than the deterministic CPM date by the expected slip. |
| `p80` | 80% of runs finished by this date. The standard commitment date for most project plans. |
| `p95` | 95% of runs finished by this date. Use for contractual deadlines and hard external commitments. |
| `p50_at_day_start` / `p80_at_day_start` / `p95_at_day_start` | Which edge of its day each percentile is. `true` means the start of the day: the finish is a milestone that a lag or a floor puts at the start of that day, such as a milestone a one-day lag lands on a Sunday, shown at the start of Monday. It can also be a completed milestone that keeps the start-of-day edge it had while open (ships in 0.5; in 0.4 a completed milestone's finish reads `false`). `false` means the end of the day. The start of a Monday and the end of the Friday before it are the same point in the working week. When some runs finish at the end of that Friday and others at the start of that Monday, the percentile is shown on whichever of the two days its share of runs reaches, so `p80` is still a date 80% of runs are shown on or before. |
| `cpm_finish` / `cpm_finish_at_day_start` | The deterministic CPM finish the percentiles are compared with, and which edge of its day it is. |
| `delta_vs_cpm` | Signed calendar days each percentile sits past `cpm_finish` (`p50`/`p80`/`p95`), measured in working time from the two readings. A percentile at the start of a Monday against a CPM finish at the end of the Friday before it is `0`, not `3`. A run recorded before TruePPM kept these readings has none: two equal days count as `0`, and otherwise each date is read as the end of its day. |
| `status_date` | *(added in 0.4)* The data date this run was actually computed against — the project's explicit status date (set at **Project settings → General → Status date**, not API-only), or today when unset (see [Progress-aware forecasting](#progress-aware-forecasting) below). Recorded on every run so a past forecast states which "today" produced it. |
| `distribution` | Full sorted list of all simulated finish dates. Use this to render a histogram or answer "what is the probability of finishing by date X?" |
| `commitment_date` / `commitment_source` | The date the forecast is measured against: the active baseline's finish (`baseline`), else the parent program's target date (`program_target`), else none (`none`). Worked out on every response, so activating a baseline updates it without a rerun. |
| `p80_delta_vs_commitment_days` / `p80_delta_vs_commitment_reason` | P80 minus the commitment, in calendar days measured in working time; positive means later than the commitment. When it cannot be computed it is `null` and the reason is `no_commitment` or `no_forecast`. |
| `definitions` | One sentence per figure (`p50`, `p80`, `p95`, the delta, and the commitment rule that applied). See [Metric vocabulary](/features/metric-vocabulary/). `last_run_at` is when the run was made and is the as-of time for every figure. |

:::note[Ships in 0.5]
The commitment fields and `definitions` ship in 0.5 (ADR-1314). In 0.4 the
forecast has no commitment comparison.
:::

The most recent result is also available without re-running the simulation:

```
GET /api/v1/projects/<project_id>/monte-carlo/latest/
```

::::note[Ships in 0.5]
In 0.4 and earlier, a run from any project member replaces the latest result.

Only a **Scheduler** or above will be able to replace the project's latest forecast, and only with a run of at least 100 simulations. Everyone from Viewer up will still be able to run a simulation and receive the result, but a Viewer's or Member's run, or any run of fewer than 100 simulations, will be returned to the caller and not stored: the latest forecast other members read will be unchanged. The **Run** and **Rerun** controls will be shown only to a Scheduler or above; a Viewer or Member will see a note saying so where the control would be. The `POST` will always answer `202` with a task-run id; `stored_as_latest` will be on the finished task run's `result_summary`, and when it is `false` the caller's own forecast will be in `result_summary.result` (read it with `GET /projects/<project_id>/task-runs/<id>/`). That result will not be broadcast to other members. A project whose operator caps (`MC_SIMULATION_CAP`, or `MC_CELL_CAP` divided by the project's task count) admit fewer than 100 runs will lower the minimum to that admitted count, so a default Scheduler run on such a project will be stored and `latest/` will keep serving it after the 24 hour cache entry expires.
::::

## Which forecast a project headlines

::::note[Ships in 0.5]
0.4 and earlier return no headline field; each client chooses what to show. From 0.5 the forecast response will carry one.

`GET /api/v1/projects/{id}/forecast/` will return `headline_forecast_kind` and `headline_forecast_reason`, so every client leads with the same forecast. The server will choose; there will be no setting.

The kind will be `team_velocity` when all three hold: the project has sprints, the [sprint forecast](/features/sprints/) has velocity-based values, and fewer than half of the scheduled tasks touch a dependency. A task under a linked summary counts as linked. Otherwise it will be `cpm_monte_carlo`.

| `headline_forecast_kind` | `headline_forecast_reason` | Meaning |
|---|---|---|
| `team_velocity` | `sparse_dependency_network` | Fewer than half of scheduled tasks are linked |
| `cpm_monte_carlo` | `no_sprints` | The project has no sprints |
| `cpm_monte_carlo` | `no_scheduled_tasks` | No task has computed dates |
| `cpm_monte_carlo` | `dependency_network` | At least half of scheduled tasks are linked |
| `cpm_monte_carlo` | `no_velocity_forecast` | Not enough velocity history, or the team forecasts by throughput |
| `cpm_monte_carlo` | `velocity_withheld` | You are below the project's velocity audience |

The answer will be per caller. Below the velocity audience you will always get `velocity_withheld`, whether or not a velocity forecast exists. The server checks the project's kind for the [`schedule.finish_changed` webhook](/features/webhooks/#event-types) at two moments: after a schedule recalculation and after a sprint close. If the kind differs from the last check and the team shares velocity outward (`program_shared`), the event is sent; a switch that happens between those moments is sent at the next one. Under any other audience no event is sent. Both lists are part of the API contract; a new value is announced in the changelog.
::::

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

The history is available at:

```
GET /api/v1/projects/<project_id>/monte-carlo/history/
```

It returns persisted runs newest-first. Each run carries:

| Field | Meaning |
|---|---|
| `taken_at` | When the simulation was run (ISO 8601). |
| `p50` / `p80` / `p95` | The percentile finish dates as of that run. |
| `cpm_finish` | The deterministic CPM spine at run time, for context. |
| `n_simulations` | Number of runs in that simulation. |
| `task_count` | Committed tasks included in that simulation — leaf tasks only, since phases are not simulated. |
| `status_date` | *(added in 0.4)* The data date that run was computed against — see [Progress-aware forecasting](#progress-aware-forecasting) below. `null` for runs recorded before this field existed. |
| `delta` | Per-percentile signed day change versus the immediately previous run (positive = the forecast slipped later). `null` on the oldest/baseline run. |
| `triggered_by_name` | Who ran the simulation — see the visibility note below. |

In the UI, the Monte Carlo drawer (and the mobile bottom sheet) has a
collapsible **Forecast history** list showing each run with its per-run delta
(for example, `P80 ▲ +14d`), so the drift is legible at a glance.

The latest-result endpoint (`GET .../monte-carlo/latest/`) also falls back to
this persisted history once the 24-hour cache has expired, so your most recent
forecast survives past the cache rather than disappearing.

:::note[Attribution defaults to Project Manager and above]
By default `triggered_by_name` is returned **only** to Project Managers and Project Admins. Every
other member (Viewer and up) sees the drift values without the run-author
name. A workspace, program, or project can widen this to Schedulers and above, or
hide the name from everyone, with its **Run attribution visible to** setting. The
default is deliberate: forecast drift is a planning signal about the *project*,
not a performance signal about a *person*.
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
is ample to read multi-month drift on an actively re-forecast project.

## What-if analysis

Forecast history answers "is my confidence eroding?" over time. The other planning
question is forward-looking: "*if* this task slips a week, where does the whole
forecast land?" — without actually changing the plan to find out.

A non-mutating what-if endpoint answers exactly that (#993, added in 0.4).
Point it at one task, give it a duration change, and it recomputes CPM and Monte
Carlo **in memory** and hands back the perturbed forecast — persisting nothing, so it
is safe to call as many times as you like:

```
GET /api/v1/projects/<project_id>/monte-carlo/whatif/?task_id=<task_id>&duration_delta=5
```

Supply exactly one of:

| Parameter | Meaning |
|---|---|
| `duration_delta` | Signed day offset applied to the task's current duration (`5` slips it a week later, `-2` pulls it in). |
| `new_duration` | Absolute day count to set the task's duration to (`>= 0`). |

An optional `n_simulations` controls the iteration count (default and caps are the
same as a normal run, including the runs × tasks cap; `n_simulations` in the response reports
the count simulated; `runs` is a deprecated alias). The response carries:

| Field | Meaning |
|---|---|
| `current` | The unperturbed forecast — `p50`/`p80`/`p95` with their `*_at_day_start` readings, `cpm_finish` with `cpm_finish_at_day_start`, and the `critical_path` (task IDs). |
| `whatif` | The same fields recomputed with your perturbation applied. |
| `critical_path_changed` | `true` when the perturbation moved which tasks are on the critical path. |
| `delta_vs_current` | Per-field signed calendar-day shift (`p50`/`p80`/`p95`/`cpm_finish`); positive = later/worse. All four are measured in working time: a finish shown at the start of a Monday counts as the end of the Friday before it, so a finish whose shown date only hops a weekend is `0` ([Scheduler Conventions](/features/scheduler-conventions/)). |
| `applied` | The resolved perturbation (`base_duration_days`, `duration_delta_days`, `new_duration_days`). `new_duration_days` is the task's new duration, or 0 once a pull-in uses up the remaining work (the forecast then keeps the full duration with no remaining work, ADR-1474). |
| `cpm_status_date` / `mc_status_date` | The resolved data dates fed to the deterministic CPM and Monte Carlo passes respectively — both floor a null project status date at today, so they always agree — see [Progress-aware forecasting](#progress-aware-forecasting) below. Shared by both `current` and `whatif`, since one call resolves each once. This endpoint never persists a run, so these are the only record of which data date produced the answer. |

A perturbation target must be a real unit of work: a milestone (zero duration by
definition), a phase (whose span is rolled up from its children) and a completed task
(its dates are actuals, so a duration change could not move the forecast) are all
rejected with a `400`. Point it at a leaf task that still has work left instead.

Both forecasts sample with the same fixed RNG seed, so the delta isolates the effect
of your change rather than run-to-run noise, and the same query always returns the
same answer. From 0.5, every task will draw from its own random stream, so the tasks
you did not change will take the same draws in both forecasts, run by run
([#5020](https://gitlab.com/trueppm/trueppm/-/issues/5020)). In 0.4 one shared stream
ran through every task, so a change to one task's estimate re-dealt the draws of the
others and a small delta could come out with the wrong sign.

**In-progress tasks.** On a task that is already partly done, the change applies to
the work that is *left*. The working days already completed stay fixed. The task's
percent complete is adjusted internally so that its completed days stay the same.
On a critical task, a slip of `+N` days moves `cpm_finish` by `N` working days, and a
pull-in of `-N` days moves it `N` working days earlier, whatever its percent
complete. This holds when the task's outgoing links have no lag. A lag counted in
calendar days can gain or lose weekend days, so the shift can then differ from `N`.
A pull-in can move the finish less than this if another path becomes
critical first. The largest possible pull-in equals the remaining working days, and a
bigger one moves `cpm_finish` no further. The bands can keep moving on a task with a
three-point estimate, because the estimate keeps shrinking.

Once a pull-in uses up the remaining work, the what-if treats the task as open with no
work left. It does not record a finish for it, and its percent complete and actual
start stay as they were. Its predecessors still drive what comes after it, so they stay
on the critical path and their risk stays in the bands. A recorded actual start still
holds the task at or after that date, which can limit how far the finish moves. With
no lag on finish-to-start or finish-to-finish links out of the task, `cpm_finish` moves
earlier by the remaining days. On a finish-to-start chain, the bands of a task with no
estimate of its own move by the same amount. Start-to-start and start-to-finish links
out of the task keep measuring from its recorded actual start; with progress and no
recorded start they measure from the task itself, as a milestone's do (this reading ships in 0.5; 0.4 measures such links from the derived span start). So pulling in
more work never moves the finish later, on any link type
([ADR-1474](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1474-open-work-with-no-remaining-work.md)).

:::note[Ships in 0.5]
Keeping the task open ships in 0.5. Through 0.4, a pull-in of all remaining work marks
the task finished on the working day before its remaining work would have started, so
its predecessors can drop off the critical path and the bands can move further than
the pull-in.
:::

On a sprint-delivered task, a what-if pull-in will move the story's remaining points at
the team's mean pace from 0.5, so its bands will move day by day on the shared team
capacity rather than in sprint-sized steps
([ADR-1412](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1412-shared-team-capacity-velocity-forecasting.md)).
When a pull-in uses up the remaining work of a task that has already started, its bands
can still move further than the days you pulled in.

From 0.5, a sprint-delivered task whose story points a pull-in reduces to zero will
stay on the velocity forecast with no sprint work left. It will be forecast at its
remaining planned duration and will not fall back to its three-point estimate, so a
pull-in that uses up its points will not land a band later than a smaller one
([#4909](https://gitlab.com/trueppm/trueppm/-/issues/4909)). From 0.5, a what-if that
changes story points will no longer change the sampled sprint velocities: every run draws
the same velocity for each sprint whatever the backlog size, so the current and
pulled-in forecasts share their random numbers run by run under the same seed, and a
seeded pull-in will not land a band later
([#4910](https://gitlab.com/trueppm/trueppm/-/issues/4910)).

Before the fix
([#4432](https://gitlab.com/trueppm/trueppm/-/issues/4432)), the change was spread
over both the done and the remaining share of the task. A `+1` slip on a task that
was 50% done could report no impact.

**Sprint-delivered tasks.** A task set to the SCRUM delivery mode with story points,
on a project that has a velocity history, is simulated from that team's throughput
rather than from a duration estimate — so a day offset is translated into the
equivalent story points at the team's mean pace before the simulation runs. The
`cpm_finish` still moves by exactly the days you asked for; the `p50`/`p80`/`p95`
bands move by about that much on average. In the current release they move in whole
sprints, so a one-day slip on a two-week cadence either changes nothing or costs a
sprint; from 0.5 they will move by the remaining points at the team's mean pace.

This is the endpoint behind the MCP `whatif` read tool: because it is a pure,
side-effect-free `GET`, an AI client with a read-only token can ask "what happens to
the Apollo forecast if design review slips two weeks?" and the CPM/Monte Carlo engine
— not the model — computes the answer, server-side, on your own instance.

From 0.5, a what-if will start from the same input the saved forecast used, including the
dates of any [other project this one waits on](#work-that-waits-on-another-project). Moving
a held task earlier will leave it at the date the other project allows.

What-if analysis is **Community (OSS)** edition and single-project scope. Cross-program
what-if belongs to the Enterprise edition.

## Progress-aware forecasting

:::note[Added in 0.3]
Progress-aware forecasting was added in the **0.3** release, available since the
`0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

As of 0.3 the forecast accounts for what is already done rather than
re-simulating the project from its original start date every run. As work
progresses, the simulation:

- **Pin completed tasks** to their recorded actual finish dates instead of
  re-rolling their durations — finished work is a fact, not a probability.
- **Sample only the remaining duration** of in-progress tasks. A task that is
  60% complete contributes the uncertainty of its last 40%, not its whole
  estimate.
- **Anchor remaining work at a data date.** Not-started and remaining work is
  scheduled no earlier than the project's **status date**, so the forecast
  never places future work in the past. The one exception is a task with a
  Start-to-Finish link when the status date is on or before the project start
  (including a project that starts in the future and has no status date, where
  the data date is today): the project start does not floor such a task, and a
  data date before the start does not either, so it sits where its links (or
  its own SNET) place it ([#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635)).
- **Floor in-progress work at its recorded actual start.** A task that actually
  began *after* the data date is forecast from the day it really started,
  not from the status date — actuals are truth and are never smoothed back to an
  earlier slot in the network. This is the same floor the deterministic CPM
  schedule applies, so the Monte Carlo band can never claim a finish date the
  Gantt has already ruled out. *(This floor landed in 0.4. Up to and including
  0.3 the forecast anchors in-progress work at the data date alone, so a project
  whose work started later than its last status report can read percentiles
  earlier than its own CPM finish — re-run those forecasts after upgrading.)*

An optional `status_date` field on the project (`GET`/`PATCH
/api/v1/projects/<id>/`) sets that anchor — in the app, under
**Project settings → General → Status date (data date)**, not API-only. When it is left null the forecast
defaults to today, so an actively-tracked project reads correctly with no extra
configuration; a PM who wants a reproducible, frozen forecast for a report can
pin an explicit date (from 0.5 the sampling noise is then reproducible too, see
[Reproducible sampling](#reproducible-sampling); in 0.4 each run still draws fresh noise). The same progress signals flow through the
deterministic CPM schedule, so the Gantt bars and the Monte Carlo band stay
consistent.

Whichever date actually anchors a given simulation — the project's explicit
`status_date`, or today when it is unset — is recorded as `status_date` on that
run's response and on its history row, so a forecast is always traceable to the
data date that produced it. From 0.5, "today" will be the date on the project's own clock: the
project's time zone (**Project settings → General**), else the workspace time zone,
else the server's, so a New York project will still read the evening of the 9th after
UTC midnight. The deterministic CPM pass will resolve the same date the same way, and so will
the actual dates a status change records and the future-date ceiling on them
([Schedule dates](/features/schedule/dates/#what-trueppm-records-automatically)).
Once a project is underway, re-running it unchanged
on two different days with no status date set will show different percentiles,
because today floors the remaining work, and each run records its own
`status_date`, so the change is explained rather than mysterious. A project that
starts in the future does not drift this way: a data date on or before the
project start moves nothing ([#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635)),
so its percentiles stay the same from day to day until today reaches the start,
even though each run still records the day it ran as its `status_date`.

### Reproducible sampling

From 0.5 the sampling itself is reproducible too. In 0.4 each run draws fresh noise,
so an unchanged project can move a percentile by a day between runs even with a pinned
date. The simulation's random seed is derived
from the project, its tasks, dependencies and calendar, the data date, the velocity
history and the run count, so re-running an unchanged project with the same
`n_simulations` returns the same P50, P80 and P95. Changing any one task's duration
(or any other input) changes the seed, so the forecast moves for a real reason and not
because the dice were re-rolled. This holds for a fixed NumPy version: upgrading the
server's NumPy can change the random stream
([#4099](https://gitlab.com/trueppm/trueppm/-/issues/4099)). A fuller reproducible
answer stamp is planned ([#1065](https://gitlab.com/trueppm/trueppm/-/issues/1065)).
The what-if endpoint keeps its own fixed seed.

Two things are not reproducible. With no `status_date` set the data date is today,
so the seed, and with it the percentiles of an underway project, changes every day.
And `n_simulations` is part of the seed: a different run count draws different noise,
not a longer run of the same stream, so 2,000 runs is not 1,000 runs plus 1,000 more.

## The math

### PERT-Beta distribution

Each task's duration is sampled from a **PERT-Beta distribution**, a standard
technique for converting three-point estimates into a probability distribution.
TruePPM's convention is a Beta **fitted by method of moments to the classic PERT
mean and σ = (P − O) / 6** (below) — not the λ=4 Beta-PERT that @RISK and Primavera
Risk Analysis default to. Both have the same mean. In practice: on a symmetric
estimate the band here is slightly narrower (about 12% smaller σ) than @RISK's
default, so P80 and P95 land a little earlier; on an estimate whose most-likely
value sits at the optimistic end it is wider
([ADR-1245](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1245-pert-sampler-moment-fit-convention.md), [#4133](https://gitlab.com/trueppm/trueppm/-/issues/4133)). Changing the
convention would move every stored forecast, so it is not a setting.
PERT is preferred over a triangular distribution because it gives more weight to
the most-likely estimate, producing more realistic samples for human-estimated
tasks.

The PERT mean and standard deviation are:

```
μ = (O + 4·M + P) / 6
σ = (P − O) / 6
```

The 4× weight on M pulls the mean strongly toward the most-likely estimate, and
σ = (P − O) / 6 is narrower than a triangular distribution's spread. That makes
PERT **less** conservative than a triangular distribution on a right-skewed
estimate — one whose pessimistic tail is longer than its optimistic one (M nearer
O than P), which is the usual shape of a schedule estimate. For O = 2, M = 5,
P = 16 the PERT mean is 6.33 days against the triangular's 7.67, and the P95 is
about 10.6 days against 13.2. On a symmetric estimate the two means agree, and
PERT's P80 and P95 still land earlier because its spread is narrower. Only a
left-skewed estimate (M nearer P) gives PERT the later mean. If an estimate's
tail matters, widen P: the distribution will not add the margin for you.

Note that σ is one-sixth of the full range. A task with O = 3, M = 10, P = 17
(a 14-day spread) has σ ≈ 2.3 days. This is by design — PERT encodes the
assumption that extreme outcomes are genuinely unlikely.

### Beta parameterization

The PERT distribution is a Beta distribution scaled to the interval `[O, P]`.
Parameters α and β are derived by method-of-moments from the PERT mean and
variance:

```
μ_norm  = (μ − O) / (P − O)         # normalize mean to [0, 1]
var_norm = σ² / (P − O)²            # normalize variance
κ       = μ_norm · (1 − μ_norm) / var_norm − 1
α       = μ_norm · κ
β       = (1 − μ_norm) · κ
```

Samples are drawn from `Beta(α, β)` and then scaled back to `[O, P]`:

```
duration_sample = O + Beta(α, β) · (P − O)
```

For the symmetric example O = 3, M = 10, P = 17, this produces `Beta(4, 4)` —
a unimodal distribution centered at 10 days whose standard deviation in the
scaled domain is exactly `(P − O) / 6 = 2.33 days`. The PERT approximation is
exact for symmetric inputs. The λ=4 Beta-PERT would give `Beta(3, 3)` here — the
same mean with a wider spread (σ ≈ 2.65 days).

### The plan is the floor

Every sampled duration — from the PERT-Beta draw above or from the
[velocity path](#agile-tasks-velocity-based-sampling) below — is clamped up to
the task's own `duration` before the run is solved:

```
duration_sample = max(duration_sample, task.duration)
```

`duration` is what the deterministic [CPM pass](/features/scheduler/) lays out,
and the estimate is a separate field a separate person often fills in. Without
the clamp the two passes answer the same question from different inputs, and a
task whose estimates simply sit below its planned duration produces a forecast
earlier than the earliest date CPM considers feasible. A risk tool that reports
*less* risk than the plan it is stressing fails silently and plausibly — nothing
about the output looks wrong.

Two consequences worth stating plainly:

- **The optimistic tail below `duration` is not expressed.** A plan deliberately
  padded above its own estimates reports no upside. Model finishing ahead of
  plan by lowering `duration`, not by lowering the optimistic estimate.
- **Ordering the estimate is not a substitute.** A triple that brackets its
  duration — O=1 / M=1 / P=20 against a 20-day task — piles the PERT mass onto
  the most-likely value, and before the floor existed that landed P95 well before
  the CPM finish. The engine now clamps each sample at `duration`, so for that
  task P95 equals the CPM finish. Only the comparison against `duration` itself
  binds the two passes.

The simulation still expresses risk in the direction that matters: any sample
above `duration` passes through untouched, so P80 and P95 continue to carry the
full tail of the estimate.

:::note[Ships in 0.5]
A zero-duration task with a three-point estimate is charged only what it samples. In
a run where the sample is under half a day, it rounds away: the task behaves as the
milestone the CPM pass shows and hands no fraction of a day on to the work after it.
Three 0.2-day draws in a chain therefore cost nothing, although they add up to 0.6
of a day of work. A larger sample is simulated as work: with no recorded start, the
same as a task of that length with the same link. An O=0 / M=0 / P=1 estimate
therefore leaves P50 on the CPM finish. In 0.4 every run charges such a task at
least one full working day.
:::

:::caution[Networks with Finish-to-Finish or Start-to-Finish links]
On a network containing an FF or SF dependency, CPM itself is not monotone in
duration — those links pin a task's *finish*, so a longer task starts earlier,
and an SS successor keyed on that start inherits the earlier start. A percentile
can therefore still land before the deterministic finish on such a network, with
every run being the CPM schedule of its sampled durations, read by the day each
finish falls in, with a zero-duration task's sample under half a day read as no
work. FS and SS
networks are unaffected — every percentile lands at or after the CPM finish
there. That includes a task with progress and no recorded actual start: its
start-to-start and start-to-finish links measure from where its remaining work
resumes, not from the earlier start its elapsed days imply, so a longer task at
the same percent complete never moves a successor earlier
([#5182](https://gitlab.com/trueppm/trueppm/-/issues/5182)); this ships in 0.5, and 0.4 measures those links from the derived span start. This is a decided convention, not a defect
([#3806](https://gitlab.com/trueppm/trueppm/-/issues/3806)): a task driven by an FF
or SF link stays contiguous and right-aligned on its pinned finish, as MS Project
renders it. See [Scheduler Conventions](/features/scheduler-conventions/).
:::

### Agile tasks: velocity-based sampling

:::caution[Experimental — ships in 0.5]
From 0.5, velocity forecasting will use one **shared team capacity** per run, and it
will be marked experimental until it has been checked against real projects
([ADR-1412](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1412-shared-team-capacity-velocity-forecasting.md)).
Each run will draw one per-sprint velocity sequence that every Scrum task with story
points consumes, in dependency order: sequential stories add up and parallel stories
compete for the same sprints. A story will finish part-way through a sprint rather than
being rounded up to a whole one, an in-progress story will need only its remaining
points (`story_points × (1 − percent complete)`), and a what-if will move its bands day
by day rather than in sprint steps. With a team delivering 20 points every
10-working-day sprint, ten sequential 2-point stories will forecast one sprint and five
parallel 20-point stories five sprints. The scheduler library will also refuse a sprint
length of zero or less, and report on the result why a velocity history was not used.

The current release samples each story on its own, as described below: it draws the
whole team's velocity for that story alone and counts whole sprints, so chains of small
stories forecast too late and parallel stories forecast too early.
:::

A task delivered as Scrum work — `delivery_mode = scrum` with committed
`story_points` — has no meaningful three-point *duration* estimate; its
uncertainty comes from how much the team completes each sprint. For these tasks
the simulation samples **sprints-to-completion** from the team's velocity
distribution instead of a PERT curve:

1. The completed-points totals from the team's last eight closed sprints
   (excluding any sprint flagged *exclude from velocity*) form the velocity
   sample set. A sprint that closed with zero points completed is part of that
   set like any other: a team that delivers in one sprint out of four forecasts
   slower than one that delivers every sprint. *Exclude from velocity* is the only
   way to hold a sprint out.
2. Each run bootstraps that set with replacement, accumulating points sprint by
   sprint until the task's `story_points` are burned down.
3. The number of sprints that took, multiplied by the team's typical sprint
   length (converted to working days), is the task's sampled duration for that
   run.

A faster team (high-throughput draws) finishes in fewer sprints; the slow tail
needs more — so the spread reflects real velocity variability, the dominant
source of schedule risk on agile work. This path takes precedence over a
three-point estimate: a Scrum task that also carries O/M/P values still samples
from velocity, because the delivery mode is an explicit declaration that
uncertainty comes from throughput, not a duration guess.

Velocity samples take [the same floor](#the-plan-is-the-floor) as PERT samples:
a team burning its points down faster than the task's planned `duration`
contributes that planned duration, not the shorter one. On a Scrum task
`duration` is usually left at its default, so the clamp is normally a no-op —
it binds only where someone has planned a longer duration than the team's
throughput implies.

A project with no usable velocity signal — no closed, velocity-eligible sprint
with recorded completed points, or only sprints that completed zero points (there
is no pace to project a finish from) — falls back to each task's deterministic
`duration`, exactly as a waterfall task with no estimate does. So an agile
project with no sprint history yet still simulates (to a single deterministic
date) rather than failing.

From 0.5, velocity forecasting will require `sprint_length_days` on the project: it
defaults to `None`, without it no sprint has a length, and a value of zero or below will
be refused with `InvalidScheduleInput`. A fallback will also stop being silent. The
result's `velocity_fallback_reasons` field (also in the API response) will list why a
supplied velocity history was not used: `"sprint_length_days_missing"` when the sprint
length is absent, and `"velocity_history_unusable"` when no observation is usable or the
mean is not positive (an all-zero history). It will be empty when the history was used
or when no story would have read it.

Degenerate cases are handled explicitly:

- If `P − O < 1e-9` (zero spread), all samples equal M.
- If the computed α or β is ≤ 0 (numerically degenerate input), all samples
  equal M.

### CPM forward pass

The simulation pre-computes an `(n_runs × n_tasks)` duration matrix — all
sampled durations for all runs — using vectorized NumPy operations. It then
evaluates the CPM forward pass `n_runs` times in parallel, respecting all four
dependency types (FS, FF, SS, SF) and lead/lag offsets. Working-day calendars
are applied when converting numeric offsets back to finish dates.

Sampled durations are continuous, so a run's work can end part-way into a working
day. That run is shown on the day its work ends in: work that ends 0.3 of the way
into a Monday finishes on Monday, not on the Friday before. A link carries the same
fraction, so a successor starts part-way into a day unless its lag lands it on a
day it does not work, in which case it starts when its next working day begins.
That exception covers FS and SS links only: FF and SF links carry the fraction
without it, so an SF bound whose lag lands in non-working time can read up to a
day late, never early. A
run in which every task takes exactly its `duration` lands on the CPM finish. A zero-duration task's sample
under half a day is the exception: it rounds away and hands nothing on (see
above). When every sample exceeds `duration` for a task that sets the finish on a
network of FS and SS links, P50 is at least one working day past the CPM finish:
a lone 10-day task estimated at O=10 / M=10 / P=11 shows P50 on its 11th working
day.

:::note[Ships in 0.5]
In 0.4 a run's finish is shown on the nearest day, so a finish less than half a day
into a day reads as the day before, and a lagged link can lose another day. In 0.4
the example above shows P50 on the CPM finish. Upgrading moves seeded percentiles.
On networks built from FS and SS links no percentile lands before the CPM finish.
Most percentiles move one working day later, and lagged links can move them up to
four working days later, because the nearest-day reading could lose a day at each
lagged link. In a few lagged cases a percentile moves one working day earlier,
because that reading could also add a day at a lagged link. On networks with FF or
SF links a percentile can also move earlier.
:::

Project finish for each run is `max(early_finish)` across all tasks. The full
set of simulated finish dates is sorted to produce the percentile output.

At 10,000 runs on a 200-task project, the full simulation takes about 60–100 ms
on a current laptop CPU (measured on Apple Silicon with numpy 2.4: 63 ms for a
chain, 88 ms for a network mixing all four dependency types with lag). Expect it
to take longer on a shared or older server; the scheduler's test suite holds it
under a loose 2 s regression bound
([#3859](https://gitlab.com/trueppm/trueppm/-/issues/3859)).

From 0.5, the API seeds automatically from the project's inputs, so a run reproduces the same percentiles for the same input **on the same
numpy and `trueppm-scheduler` versions**. numpy guarantees its random streams only
within one release, so an upgrade of either can move a seeded forecast
([#4099](https://gitlab.com/trueppm/trueppm/-/issues/4099)).

### Why the Central Limit Theorem compresses your spread

When the critical path has many tasks, the project finish date is the sum of
many sampled durations. By the Central Limit Theorem, the standard deviation of
that sum grows as `√n · σ_task`, but the *coefficient of variation* (spread
relative to the mean) shrinks as `σ_task / (√n · μ_task)`. With ten tasks on
the critical path each having σ = 2 days, the project-level σ is only
`√10 · 2 ≈ 6.3 days` — much less than the 20 days you might naively expect
from adding up individual ranges.

This is not a flaw. It reflects the real statistical property of summed
uncertainty: diversification reduces relative risk. The implication is that
P80/P95 divergence from P50 grows slowly with critical path length and is driven
primarily by how genuinely pessimistic your P estimates are.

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
math](#the-math) above). Scoring a risk, changing its severity, linking it to a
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

Exceeding either cap returns HTTP 400 with a structured error body; `max_runs` and `max_tasks` echo the configured caps:

```json
{
  "error": "simulation_cap_exceeded",
  "code": "simulation_cap_exceeded",
  "max_runs": 1000,
  "max_tasks": 5000,
  "message": "Requested runs (2000) exceeds the configured maximum (max_runs=1000); raise max_runs (or pass None to disable the cap) to allow more iterations.",
  "detail": "Requested runs (2000) exceeds the configured maximum (max_runs=1000); raise max_runs (or pass None to disable the cap) to allow more iterations."
}
```

:::note[Ships in 0.5]
In 0.4 an over-cap request answers HTTP 402 with `"tier": "team"` and no `max_runs` / `max_tasks`, and the caps are not environment-configurable.
:::

The engine also has a hard memory ceiling that no setting or edition raises: a run
whose sampled durations (runs × tasks) would exceed 250,000,000 cells is refused
with HTTP 400 and a `detail` message naming the sizes, both here and on the what-if
endpoint. Reduce the number of runs.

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

:::note[Ships in 0.5]
The current release shows that "a floor, not a percentile" qualifier on every
affected number whether or not any run was actually cut off. Release 0.5 will change
the qualifier to read "a lower bound" and show it only when the server reports that
runs were truncated (`horizon_saturated`); when none were, the number will be shown
without it, and when the server cannot say (no forecast yet, or a reader below the
velocity audience) nothing will be claimed either way. The finish-date forecast on
the Schedule view will also gain a note with the share of runs that reached the
horizon when `velocity_saturated_runs` is non-zero.
:::

This does **not** affect the schedule forecast built from three-point (PERT) task
estimates, which is unclamped. For a date you must commit to externally, estimate
that work with PERT durations rather than reading it off a velocity forecast.

Whether the horizon actually cut a run off is reported rather than left to the
reader ([#2469](https://gitlab.com/trueppm/trueppm/-/issues/2469)). The backlog
forecast response carries `horizon_saturated`, `true` when at least one simulated
run hit the horizon. The project Monte Carlo forecast, and the scheduler library's
`MonteCarloResult`, carry `velocity_saturated_runs`, the number of runs in which an
open scrum task's velocity draw hit it. A forecast read back from history after its
cache entry expires does not carry it. When either is false or zero, nothing was truncated and the upper
percentiles are ordinary estimates. The backlog and throughput forecasts' horizon is
`min(ceil(remaining / mean pace) × 4 + 10, 10,000)` sprints or weeks, and the API and
the library share that one cap
([#2645](https://gitlab.com/trueppm/trueppm/-/issues/2645)).

:::note[Ships in 0.5]
From 0.5 the project Monte Carlo forecast will not stop at that horizon for a lumpy
team. Its drawn team capacity will be the larger of that formula and a bound sized
from the spread of the velocity history, long enough for the backlog to burn down in
all but about one run in a million, so its slow runs will be sampled rather than
clamped. Only the 10,000-sprint cap, or the longest span the engine can represent,
will still cut a run off, and `velocity_saturated_runs` will be non-zero only then
([#2469](https://gitlab.com/trueppm/trueppm/-/issues/2469)). The backlog and
throughput forecasts will keep the fixed horizon above.
:::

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

A forecast saved by 0.4 keeps its old curve after you upgrade, and nothing marks it: rerun
the forecast.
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

It appears on the project **Overview**, alongside both dates it spans, and in the
**project health chip** in the top bar on every other project view — Schedule,
Board, Table and the rest — so it is one glance away wherever you are working. On
Overview the chip stays quiet, because the full card is already on that screen.

The chip shows added time in whichever form is readable where you are standing.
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

Every one of those surfaces reads the same server-computed value, delivered on
both the project overview API (`risk_premium_days` and friends) and the Monte
Carlo forecast payload. None of them decides for itself what the number means —
which is what the next section is about.

**It is a gap between two forecasts, not a prediction of lateness.** A project
with 11 days of added time is not forecast to run 11 days late — it is forecast
to need 11 days of buffer beyond the plan to reach 80% confidence.

**Compare projects by ratio, not by days.** `risk_premium_ratio` expresses the
premium as a share of the duration remaining between today and the computed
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
and no velocity forecast simulates flat, which makes its premium exactly zero days — numerically identical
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
today — `unknown` on this question, never `engine_superseded`. The Schedule view
will treat `engine_superseded` like `unknown`: it offers **Rerun** without a claim.
The epoch is not the scheduler package version, which moves on every release
whether or not forecasts change. It is not sent on the forecast payload; only
`forecast_staleness` reports it.
:::

On the Schedule view's forecast bar, anything other than `current` offers the
**Rerun** button. The bar also says *Edited since this run* for
`project_changed` — and deliberately does not say *your plan changed*, because
the signal behind it is "something in this project was written", which includes
a logged time entry or a renamed label. Treat it as a reason to rerun, not as
evidence that a date moved.

`unknown` is the one value that offers **Rerun** without any accompanying claim:
it means TruePPM does not know, and it will not present that as reassurance. It
resolves itself the next time the forecast is run.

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

For integrators: when a schedule recalculation finishes successfully and the
project's latest forecast is `project_changed` or `aged`, TruePPM fires the
`forecast_recompute_requested` extension signal once for that run. The community
edition only emits it and never re-runs a simulation by itself; a receiver (for
example an Enterprise scheduled-recompute job) decides whether to rerun.

The signal carries `project_id`, `run_id` (the run that is now stale), `staleness`
(`project_changed` or `aged`), `plan_version` (the run's) and `plan_version_current`
(the project's now). Receivers must be idempotent, because a cache outage can repeat
a signal, and must not simulate inline: enqueue the work and return. A receiver that fails is not retried for that run, because the once-per-run guard is claimed before dispatch.

The limit, stated plainly: the signal fires at the end of a successful recalculation.
A run that merely ages past seven days, or an edit that is never followed by a
recalculation, does not signal until a recalculation happens. It does not change
`risk_premium_state` either.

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

- **Who may write an estimate at all** — this is set by the project's estimation
  mode, and it is enforced on the server, not just in the browser. In **Open**
  (the default) any Team Member or above may write three-point estimates directly.
  In **Suggest & Approve** they may write, but the value lands `pending` and is
  withheld from the forecast until approved, as described above. In **PM Only**
  only the **Project Manager** role and above may write them — a Team Member who
  can otherwise edit the task receives `403` on any request carrying
  `optimistic_duration`, `most_likely_duration` or `pessimistic_duration`, on
  create and update alike. The task API reports the caller's own authority as
  `can_edit_estimates`, which is what the estimate inputs gate on.

  `estimate_status` is empty in both Open and PM Only, so the task API also reports
  `estimate_authority` to say who was permitted to author the estimate:
  `pm_authored` (written under PM Only, so by the Project Manager role or above),
  `open` (written under Open, so by any Team Member or above), or `null`. `null`
  means one of two things: the project is in Suggest & Approve, or the estimate
  predates the field. When `estimate_status` is non-null the row is a Suggest &
  Approve estimate, so a client reads `estimate_status` to tell the two apart. The
  field is read-only. It is stamped when a task is created with an estimate and
  when an edit actually changes an estimate value; an edit that clears every
  estimate value resets it to `null`. The MS Project and seed importers write
  already-accepted estimates directly and leave `estimate_authority` `null` by
  design.

  :::caution[Estimates written before this rule was enforced]
  Server-side enforcement of **PM Only** shipped in 0.4. Before it, the restriction
  existed only as a disabled input in the web UI, so a contributor could write an
  estimate through the API in a PM Only project. Those existing values are **not**
  retroactively invalidated or backfilled — they remain in the schedule, continue
  to feed the forecast, and read `estimate_authority: null` (unknown) rather than
  `pm_authored`. If your project has run in PM Only mode, review its
  three-point estimates once after upgrading. Task history records every estimate
  change and who made it.
  :::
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
  at](#the-plan-is-the-floor). A 20-day task estimated at 1 / 2 / 3 days samples to
  a constant 20. Adding more estimates cannot open a range here: either lower the
  planned durations to match what you expect, or raise the pessimistic values above
  them.
- **All work complete, or nothing committed** — finished tasks have no remaining
  work to vary, and backlog cards are excluded from the forecast entirely.
