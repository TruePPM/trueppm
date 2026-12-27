---
title: How the Monte Carlo forecast is computed
description: How progress is carried into the forecast, when results are reproducible, and how each simulation run samples and schedules tasks.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes `main`, which will ship as 0.5. Where 0.4 behaves differently,
the text says so.
:::

This page is the method behind the [Monte Carlo forecast](/features/monte-carlo/).
Read that page first to interpret a result. The one-rule-per-row list is in
[Scheduler Conventions](/features/scheduler-conventions/#monte-carlo).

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
