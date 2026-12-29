---
title: "Scheduler library guide"
description: "How to model calendars, lag, summary tasks and agile work with trueppm-scheduler, and how to read and troubleshoot its results."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

> **Which version this page describes.** This is the copy on `main`. It states what
> the latest stable release, 0.4.0, does in the present tense; anything newer is
> marked "From 0.5". The 0.5.0a3 pre-release (`pip install --pre
> trueppm-scheduler`) contains what is marked "From 0.5" except the changes listed
> under `[Unreleased]` in the changelog, which no published package has yet. 0.5.0a1 and
> 0.5.0a2 lack the `[0.5.0a3]` entries of
> [`CHANGELOG.md`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md)
> (among them `Project.children_map`, `Task.summary_at_day_end`, keyword-only
> construction of every dataclass, and fixes to FF/SF links between tasks on
> different calendars, to completed work and to multi-calendar `monte_carlo()`
> percentiles, which change some computed dates).

## Features

- Forward/backward CPM pass with all four dependency types (FS, SS, FF, SF), total/free float, and critical-path flagging
- Calendar-aware working-day arithmetic (weekend skip + holiday exceptions), with optional per-task calendars for mixed-team schedules
- Monte Carlo schedule-risk simulation via PERT-Beta distributions — method-of-moments fit to the classic PERT mean and σ = (P − O)/6, not the λ=4 Beta-PERT (numpy-vectorized: roughly 60–100 ms per 10,000 runs on a 200-task project) → P50/P80/P95 completion dates
- Hybrid agile/waterfall forecasting (**experimental** from 0.5, see [Mixing agile and waterfall](/embedding/scheduler-guide/#mixing-agile-and-waterfall-in-one-schedule)) — mark a task `delivery_mode=SCRUM` with a `story_points` estimate and Monte Carlo samples its duration from the team's own velocity history instead of a per-task PERT guess, so a project can mix sprint-delivered and traditionally-estimated work in one simulation
- Explainable results — `derive_value()` answers "why is this date what it is?" for any early/late/float value, naming the exact predecessor, dependency type, and lag that won, plus every constraint it beat
- JSON round-tripping for plans (`Project.from_json()` / `Project.to_json()`)
- CLI: `trueppm-scheduler schedule` / `trueppm-scheduler monte-carlo`. From 0.5, human-readable output will escape control, bidi, and zero-width characters in project strings; `--json` output is JSON-escaped.

## Scheduling granularity and milestones

> **Scheduling granularity.** The engine schedules in whole working-day units.
> `Calendar.hours_per_day` and `Calendar.timezone` round-trip through
> serialization for API parity but are **not** consumed by the CPM or Monte Carlo
> passes — they do not change any computed date. Sub-day scheduling is a future
> change.

A **milestone** is a task whose `duration` is `timedelta(0)`: it has no work, so it
sits at a date rather than spanning one.

## Forecasting a date: Monte Carlo

The CPM finish assumes every task takes exactly its `duration`. To ask how likely a
date is, give the tasks that carry risk a three-point estimate (`optimistic_duration`,
`most_likely_duration`, `pessimistic_duration`; set all three) and run `monte_carlo()`.
A task with none of them uses its fixed `duration` on every run, unless it is
[velocity-forecast](/embedding/scheduler-guide/#mixing-agile-and-waterfall-in-one-schedule).

```python
from datetime import date, timedelta
from trueppm_scheduler import (
    Calendar, Dependency, DependencyType, Project, Task, monte_carlo, schedule,
)

calendar = Calendar()  # Mon–Fri, no holidays
task_a = Task(id="t-1", name="Design", duration=timedelta(days=5))
task_b = Task(id="t-2", name="Build", duration=timedelta(days=10))
dep = Dependency(predecessor_id="t-1", successor_id="t-2", dep_type=DependencyType.FS)
project = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[task_a, task_b], dependencies=[dep], calendar=calendar,
)

estimated = Project(
    id="p-1",
    name="My Project",
    start_date=date(2026, 1, 5),
    tasks=[
        Task(
            id="t-1", name="Design", duration=timedelta(days=5),
            optimistic_duration=timedelta(days=4),
            most_likely_duration=timedelta(days=5),
            pessimistic_duration=timedelta(days=10),
        ),
        Task(
            id="t-2", name="Build", duration=timedelta(days=10),
            optimistic_duration=timedelta(days=8),
            most_likely_duration=timedelta(days=10),
            pessimistic_duration=timedelta(days=20),
        ),
    ],
    dependencies=[dep],
    calendar=calendar,
)

forecast = monte_carlo(estimated, runs=2_000, seed=42)
print(schedule(estimated).project_finish)  # 2026-01-23: the CPM finish, the optimistic date
print(forecast.p50, forecast.p80, forecast.p95)  # 2026-01-27 2026-01-29 2026-02-03 (0.4.0, the latest stable, prints P95 2026-02-02)
```

P80 is the date to commit to; see [Interpreting the output](/embedding/scheduler-guide/#interpreting-the-output).
Executable versions of these examples are in the
[notebooks](https://gitlab.com/trueppm/trueppm/-/tree/main/packages/scheduler/notebooks)
(`01-cpm-quickstart`, `02-monte-carlo`, `03-calendar-aware`).

## Duration and lag are counted in different units

This trips people up, so it is worth stating plainly:

| Input | Unit |
|-------|------|
| `Task.duration` (and every PERT estimate) | **Working days** — weekends and calendar exceptions are skipped |
| `Dependency.lag` | **Calendar days** — the offset is applied as elapsed time, and only the resulting date is then snapped forward to the next working day |

So a 5-working-day task starting Monday finishes Friday, not the following
Tuesday. But a 2-day FS lag after a Friday finish does **not** buy two working
days of wait — the weekend absorbs it:

```python
# Predecessor finishes Friday 2026-01-09, Mon–Fri calendar, FS link.
#
#   lag=0d  → successor starts Mon 2026-01-12   (1 working day later)
#   lag=1d  → successor starts Mon 2026-01-12   (1 working day later)
#   lag=2d  → successor starts Mon 2026-01-12   (1 working day later)
#   lag=3d  → successor starts Tue 2026-01-13   (2 working days later)
#   lag=4d  → successor starts Wed 2026-01-14   (3 working days later)
```

If you need a wait of *n* working days, size the lag against the calendar the
successor will actually land on — or model the wait as a zero-resource task,
which is duration-counted and therefore calendar-aware end to end.

Negative lag (lead) is supported and follows the same calendar-day rule: the
candidate date snaps **forward** to the next working day too, never backward.
A lead that pulls the candidate into a weekend does not borrow the Friday
before it — it lands on the Monday after:

```python
# Predecessor A is 6 working days starting Mon 2026-01-05, so it finishes
# Mon 2026-01-12. FS link, lag=-3 (a 3-day lead).
#
#   candidate = A.finish + 1 day - 3 days = Sat 2026-01-10
#   Sat is non-working, so it snaps forward -> successor starts Mon 2026-01-12
#
# Not Fri 2026-01-09 — the engine never snaps a lead or lag backward.
```

## Holidays and other non-working dates

A holiday, shutdown or any other run of non-working dates is a `DateRange`. Pass
them as `Calendar.exceptions`. Both ends are **inclusive**, and a single day is a
range whose `start` and `end` are the same date:

```python
from datetime import date, timedelta
from trueppm_scheduler import Calendar, DateRange, Project, Task, schedule

calendar = Calendar(
    exceptions=[
        DateRange(start=date(2026, 1, 6), end=date(2026, 1, 7)),  # Tue-Wed shutdown
        DateRange(start=date(2026, 1, 9), end=date(2026, 1, 9)),  # one day: Fri
    ]
)
holiday_project = Project(
    id="p-2",
    name="With holidays",
    start_date=date(2026, 1, 5),  # Monday
    tasks=[Task(id="t-1", name="Build", duration=timedelta(days=3))],
    calendar=calendar,
)
build = schedule(holiday_project).tasks[0]
print(build.early_finish)  # 2026-01-12 (Mon, Thu, then Mon: Jan 6-7 and 9 are skipped)
```

A `DateRange` is immutable. To change a calendar's holidays, build new ranges and
assign a new `Calendar.exceptions`. Both bounds must be plain `date`s (not
`datetime`s or strings), or `InvalidScheduleInput` is raised.

## Per-task calendars

By default every task is scheduled on the single `Project.calendar`. A task can
instead opt into its own working week — useful when one schedule spans teams or
projects that keep different calendars:

```python
seven_day = Calendar(working_days=0b111_1111)  # every day is a working day
support = Task(id="t-3", name="Hotfix", duration=timedelta(days=3), calendar_id="ops")

ops_project = Project(
    id="p-1",
    name="My Project",
    start_date=date(2026, 1, 5),
    tasks=[task_a, support],
    calendar=Calendar(),                 # pass-level default (Mon–Fri)
    calendars={"ops": seven_day},        # registry tasks opt into by id
)
```

Conventions:

- **Duration** arithmetic uses the task's *own* calendar (`calendar_id` → entry in
  `Project.calendars`). A `calendar_id` of `None` uses the pass-level
  `Project.calendar`. When `Project.calendars` is non-empty, a `calendar_id`
  with no matching entry raises `InvalidScheduleInput` — a typo is refused, not
  scheduled on the wrong working week. With no registry (`None` or empty) a set
  `calendar_id` is ignored and the task uses `Project.calendar`.
- **Lag** on a dependency edge is applied as calendar days (above) and then
  snapped on the **successor's** calendar: the constraint lands where the wait is
  actually consumed. An FF or SF link between two different calendars has its own
  rule, under [Conventions](/features/scheduler-conventions/).
- It is fully backward compatible — a project with no `calendars` registry
  schedules byte-for-byte as before.
- Both passes honor them: the CPM `schedule()` pass (early/late dates, float,
  criticality) and `monte_carlo()`. A fully deterministic mixed-calendar project
  simulates to precisely its CPM finish date, so the two agree by construction.

See [the full documentation](/features/scheduler) for CPM output fields, Monte Carlo usage, and CLI reference.

## Explaining a result

The CPM pass picks the `max` (forward) or `min` (backward) of several candidate
constraints for each date, then moves on — it doesn't remember which one won.
`derive_value()` replays that decision for a single task and value, and names
the constraint that actually set it:

```python
from trueppm_scheduler import derive_value, Quantity

d = derive_value(project, task_id="t-2", quantity=Quantity.EARLY_START)
print(d.value, d.binding.kind, d.binding.source_task_name, d.binding.dep_type)
# 2026-01-12 predecessor_fs Design FS — Build starts when Design finishes on an FS link

for c in d.contributions:
    print(c.kind, c.source_task_name, c.is_binding)  # every constraint considered, winner flagged
```

To explain many values of one schedule, pass the `result` of `schedule(project)`
with the same `project` object. From 0.5 the first call will index the project and
later calls will reuse that, so each costs only its own task's links. Schedule again
after any change to the project: a result explains the project it was computed from.

From 0.5, `derive_value()` will compare a `result` that `schedule()` did not return for
that very project object (one read back from a pickle, or made from another project) with
the project first. It will raise `UnknownTaskError` when the two do not hold the same task
ids: a task that is linked to nothing still moves the project finish, and with it every
late date and float. It will raise `InvalidScheduleInput` when the `project_id` differs or
when a task's duration, progress, recorded dates, `planned_start` or calendar id differs.
Two kinds of change are **not** detected, and give a stale value with no error: any edit
made in place to the project after `schedule()` returned that result, and a changed link,
calendar (`calendar` or an entry of `calendars`), `start_date` or `status_date`, which a
result keeps no copy of.

This is what lets a UI (or an AI agent) answer "why is this task starting on the
17th?" with the actual dependency instead of a guess — the value returned is
computed the same way the engine computed it, not re-derived heuristically.

From 0.5, the vocabulary will be published as enums instead of open strings:
`ContributionKind` (`DerivationContribution.kind`), `Quantity` (`quantity`), `DerivationPass`
(`pass_`) and `DependencyType` (`dep_type`, here, on `DrivingEdge` and on `to_graph`'s
`GraphEdge`). All are
`StrEnum`s, so existing comparisons such as `binding.kind == "predecessor_fs"`
keep working, and `to_dict()` emits the same plain strings. A later release may
add a `ContributionKind`, so keep a default branch when you switch on it.

From 0.5, a completed task's derivation will name only facts. `actual_start` and
`actual_finish` will be cited only when you recorded that date, and will carry the
date you recorded. A finish laid out over the duration will be
`duration_from_early_start`, a start worked back from the finish
`full_duration_backoff`, and a completed task's late dates will cite its own
`early_start` and `early_finish`, not `project_finish`
([#5443](https://gitlab.com/trueppm/trueppm/-/issues/5443)).

## Interpreting the output

The two entry points answer different questions, and their outputs are not the
same kind of thing. Reading a `schedule()` date as if it were a commitment is
the single most common way to misuse this library.

**`schedule()` returns one date, and it is the optimistic one.** The CPM finish
is the *earliest feasible* completion — the date you get if every task takes
exactly the duration you estimated, no task slips, and no risk fires. It is a
point on a distribution, not the distribution. Nothing about the forward pass
makes that point likely; it is simply the arithmetic consequence of the numbers
you fed it.

**`monte_carlo()` returns the distribution that date sits in.** Sampling each
task's duration and re-running the network thousands of times produces the
range of finishes the plan can actually deliver:

| Percentile | Reading | Use it for |
|------------|---------|------------|
| `p50` | Half the simulated runs finished on or before this date. It sits later than the CPM finish by the expected slip, and equals it when every task takes exactly its `duration`. | A midpoint, never a commitment |
| `p80` | 4 in 5 runs finished by this date. | **The commitment date** — internal and stakeholder plans |
| `p95` | 19 in 20 runs finished by this date. | Contractual deadlines, launch dates, regulatory submissions |

So a CPM finish of `2026-03-03` and a P80 of `2026-03-14` do not disagree. They
say: *the plan can finish on March 3, and it will finish by March 14 four times
out of five.* From 0.5, on a network of FS and SS links no simulated run will finish before
the CPM date (0.4 could place a percentile on or before it), so it is the floor of the distribution: the odds of hitting it are
low, and they fall toward zero as more tasks carry an estimate. Committing to it
(or to a date between it and P50) is committing to a
long shot. FF and SF links are the exception: they can pull a finish earlier than CPM.

Two consequences worth internalizing:

- **A task with no three-point estimate and no velocity forecast contributes no
  uncertainty.** It uses
  its fixed `duration` on every run, so a project where nothing is sampled
  simulates to precisely the CPM finish — `p50 == p80 == p95`. That is a correct
  result, not a broken one: you asked what varies, and the answer was nothing.
  Add optimistic/most-likely/pessimistic values to the tasks that drive the date
  (`MonteCarloResult.sensitivity` ranks them) to get a real band.
- **Widening the band is not pessimism.** A pessimistic estimate set to
  `most_likely × 1.2` produces a distribution too narrow to be useful — PERT
  derives σ as `(P − O) / 6`, so a P barely above M encodes near-certainty. The
  P value should describe a realistic bad day.

The same framing, with the underlying math, is in
[the Monte Carlo documentation](/features/monte-carlo/#interpreting-results).

> **Scope.** Only this package's Python engine runs Monte Carlo. The companion
> Rust/WASM engine (`trueppm-wasm-scheduler`, a conformance reference that no
> client calls; it is planned for removal after the 0.5 tag, ADR-1573) implements
> the deterministic CPM pass only — there is no probabilistic path there to keep
> in conformance.
>
> Both engines are tested against each other and, separately, against an
> independent reference CPM written from the
> [Scheduler Conventions](/features/scheduler-conventions/). The fields that
> comparison covers exactly, and the ones it does not, are listed in
> [CONTRIBUTING.md](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CONTRIBUTING.md#the-independent-cpm-oracle).

### Reading the result

Each task in `result.tasks` carries several date fields. For a task that has not
started they coincide; for work in progress they do not, and drawing the wrong one
makes a half-done task look like it has barely begun.

| Field | Meaning |
|-------|---------|
| `early_start` | Start of the **remaining** work. For an in-progress task this is the data date (`status_date`), or a later `planned_start` or predecessor constraint, not the day work began. |
| `late_finish` | The latest finish that does not delay the project finish or, from 0.5, miss a `planned_finish` deadline. `late_start` is the matching start; `total_float` is the gap between early and late. |
| `scheduled_start` | Start of the task's **whole span**: `actual_start` when recorded; for in-progress work with no `actual_start`, the full duration backed off from `early_finish`; otherwise (not started or complete) `early_start`. Draw bars from this. |
| `early_finish` | Finish of both the remaining work and the whole span. Remaining work ends when the task ends. |
| `milestone_at_day_end` | For a zero-duration milestone, whether `early_finish` is the end of that day (`True`) or the start of it (`False`). Never diff two shown days as a slip; see the `ScheduleResult` docstring. |
| `summary_at_day_end` | From 0.5, only on a row `roll_up_summary` will return: whether the summary's `early_finish` is the end of that day (`True`) or the start of it (`False`). `None` on every other row. |
| `critical_path` | Every critical task id, in lexicographic-topological order (by `early_start`, then id). It is a list of tasks, not one chain, and it is empty when no task is critical, for example when every task is complete. |
| `driving_edges` | The dependencies that bind their successor or have zero relationship free float, sorted deterministically. |

For example, a 10-day task that began on 2026-01-05, is 25% complete, and is
scheduled with a `status_date` of 2026-01-12:

```python
task = Task(
    id="A", name="A", duration=timedelta(days=10),
    percent_complete=25, actual_start=date(2026, 1, 5),
)
result = schedule(Project(
    id="p", name="p", start_date=date(2026, 1, 5),
    status_date=date(2026, 1, 12), tasks=[task], dependencies=[],
))
# early_start     == date(2026, 1, 12)   remaining work starts at the data date
# early_finish    == date(2026, 1, 21)
# scheduled_start == date(2026, 1, 5)    the span began when work did
```

## Summary tasks

Through 0.5.0a2, `Project` carries no task hierarchy (0.5.0a3 is the first release with one, see below), and
`schedule()` has no concept of a summary (phase) row. Every task it is given is scheduled as an ordinary leaf. Pass a phase
straight in and a 0-duration phase becomes a milestone at the project start, and a
link from it constrains only its direct successor, not the phase's leaves, with no
error. If your data has a WBS (an MS Project import, for example), call
`expand_summary_dependencies(tasks, deps, children_map)` first, then schedule what
it returns:

```python
from datetime import date, timedelta
from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    Project,
    Task,
    expand_summary_dependencies,
    schedule,
)

tasks = [
    Task(id="phase", name="Phase 1", duration=timedelta(0)),  # the summary row
    Task(id="design", name="Design", duration=timedelta(days=2)),
    Task(id="build", name="Build", duration=timedelta(days=3)),
    Task(id="test", name="Test", duration=timedelta(days=2)),
]
deps = [
    Dependency(predecessor_id="design", successor_id="build", dep_type=DependencyType.FS),
    Dependency(predecessor_id="phase", successor_id="test", dep_type=DependencyType.FS),
]
children_map = {"phase": ["design", "build"]}  # summary id -> direct child ids

leaf_tasks, leaf_deps = expand_summary_dependencies(tasks, deps, children_map)
project = Project(
    id="p-1",
    name="With a phase",
    start_date=date(2026, 1, 5),
    tasks=leaf_tasks,
    dependencies=leaf_deps,
    calendar=Calendar(),
)
result = schedule(project)
test = next(t for t in result.tasks if t.id == "test")
print(test.early_start)  # 2026-01-12: Test waits for Build, the phase's last leaf
```

Scheduling `tasks` and `deps` directly, without the expansion, starts Test on
2026-01-05, because the link from `phase` reaches nothing but Test.

The rules about summary links belong to `expand_summary_dependencies`, not to
`schedule()`: it removes the summary rows, fans each FS and FF link out to the
leaves, and rejects an SS or SF link *from* a summary, and an FF or SF link *into*
one, with `InvalidScheduleInput`
([ADR-0370](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0370-reject-ss-sf-from-summary-tasks.md),
[#4437](https://gitlab.com/trueppm/trueppm/-/issues/4437)).
Called that way, `schedule()` never sees a summary, so it never raises for one.

From 0.5 (first in 0.5.0a3), `Project` will also carry the WBS itself, as an optional last field:
`Project(..., tasks=tasks, dependencies=deps, children_map=children_map)`, with the
summary rows still in `tasks`. `schedule()` and `monte_carlo()` will then apply it
through the same `expand_summary_dependencies` before their passes, raise the same
errors for a bad map or a forbidden summary link, and return leaf rows only, exactly
as if you had expanded the project yourself; derive a summary's row with
`roll_up_summary`. `to_json()` will write the field as `children_map` only when it
is set, so a flat project's document is unchanged, and `from_json()` will read it
back. The two routes are exclusive: a key naming no task in `tasks` (a project you
already expanded, with the map left attached) will raise `InvalidScheduleInput`, and
so will `derive_value()`, rather than treating summaries as leaves. `to_graph()` and
`CostModel.validate()` apply the map as well; `perturb_task_duration()` refuses a
summary id and otherwise keeps the map
([#4171](https://gitlab.com/trueppm/trueppm/-/issues/4171)).

## Mixing agile and waterfall in one schedule

Real programs are rarely pure CPM or pure Scrum. A task can opt into
sprint-based uncertainty instead of a three-point estimate:

```python
from trueppm_scheduler import DeliveryMode, Task

sprint_work = Task(
    id="t-4",
    name="Checkout redesign",
    duration=timedelta(days=10),      # fallback if delivery_mode is later cleared
    delivery_mode=DeliveryMode.SCRUM,
    story_points=21,
)

agile_project = Project(
    id="p-1",
    name="My Project",
    start_date=date(2026, 1, 5),
    tasks=[task_a, task_b, sprint_work],
    dependencies=[dep],
    velocity_samples=[18, 22, 15, 24, 19],  # the team's last five sprints
    sprint_length_days=10,                   # required for velocity forecasting
)
```

`monte_carlo()` then forecasts `sprint_work` from the team's own velocity history
rather than from a PERT guess nobody on the team would stand behind, while every
other task in the same run still uses its three-point estimate.
`DeliveryMode.WATERFALL` (the default) is unaffected; mixing modes is opt-in per task.

**`sprint_length_days` is required.** It defaults to `None`, and without it no
sprint has a length, so every SCRUM task falls back to its three-point estimate or
its fixed `duration`. From 0.5, a value of `0` or below will be refused with
`InvalidScheduleInput`. From 0.5, a fallback will no longer be silent:
`MonteCarloResult.velocity_fallback_reasons` will say why a supplied history was
not used: `"sprint_length_days_missing"`, or `"velocity_history_unusable"` when no
observation is usable or the mean is not positive (an all-zero history)
([#5013](https://gitlab.com/trueppm/trueppm/-/issues/5013)).

> **Experimental.** From 0.5 the velocity model will be the shared-capacity model
> below ([ADR-1412](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1412-shared-team-capacity-velocity-forecasting.md)).
> It has not yet been checked against real projects, so treat its bands as a model.
> In 0.4 each story drew the whole team's velocity for itself and was rounded up to
> whole sprints, which inflated chains of small stories and let parallel stories
> share no capacity ([#5011](https://gitlab.com/trueppm/trueppm/-/issues/5011)).

From 0.5 the semantics will be:

- **One capacity per run.** Each run draws one per-sprint velocity vector from
  `velocity_samples`, and every SCRUM task with `story_points` consumes it. Sprint
  `k` opens `k * sprint_length_days` working days of the project `calendar` after
  the data date (`status_date`, or `start_date`), and its points are delivered
  evenly over its working days.
- **Fractional sprints.** A story finishes at the point in a sprint where its last
  point is delivered. It is not rounded up to a whole sprint.
- **Sequential stories add up; parallel stories compete.** Stories claim capacity
  in topological order, ties by task id, from the moment their predecessors (scrum
  or not) let them start. Capacity before that moment is not spent on them.
- **Progress is remaining points.** An in-progress story needs
  `story_points * (1 - percent_complete / 100)` points; no elapsed days are read
  off `duration`, so the forecast shrinks as points burn down
  ([#5012](https://gitlab.com/trueppm/trueppm/-/issues/5012)).
- **The plan is still the floor, with one known exception.** A story never takes
  less than its `duration` less its elapsed days, so on a network of FS and SS links
  Monte Carlo does not land before `schedule()`. An FF or SF link that pulls a
  story's start earlier, and an SS successor that inherits that start, can still
  land a run before the CPM finish ([#5042](https://gitlab.com/trueppm/trueppm/-/issues/5042)).
  This is a documented exception, not a defect to be fixed: the engine does not hold
  such a run back. It is the same class as the zero-duration back-solve on the [Scheduler Conventions](/features/scheduler-conventions/#monte-carlo) page
  ([#4822](https://gitlab.com/trueppm/trueppm/-/issues/4822)), and a test pins it.
- **Why 0% and 50% can forecast the same date.** The data date moves with progress:
  a story that is 50% done at a later `status_date` needs half the points but starts
  later, so at a data date that follows the progress the two can land together.
  Hold the data date fixed and the forecast shrinks as progress grows.

Worked examples, with a team that delivers exactly 20 points every sprint and
10-working-day sprints from Monday 2026-01-05:

- Ten sequential 2-point stories are 20 points, one sprint: P50 is 2026-01-16
  (10 working days). In 0.4 it was 100 working days, a sprint per story.
- Five parallel 20-point stories are 100 points, five sprints: P50 = P95 =
  2026-03-13 (50 working days). In 0.4 it was one sprint, every story using the
  whole team.

`sprint_length_days` counts working days of the project `calendar`, the calendar
the team's sprints run on. A scrum task on its own per-task calendar takes the
same sprints of calendar time: from 0.5, two 10-day sprints on a Mon/Wed/Fri task
calendar will end where they end on the project calendar, instead of being laid
out as 20 Mon/Wed/Fri days. The sprint span is measured from the data date
(`status_date`, or `start_date`), so a holiday on the project calendar is read
there rather than at each run's start
([#4529](https://gitlab.com/trueppm/trueppm/-/issues/4529)).

**The unit differs between the two forecasters.** `Project.sprint_length_days` is
*working* days of the project calendar, so a two-week sprint is `10` on a
Monday-to-Friday calendar. From 0.5,
`forecast_velocity_delivery(sprint_length_days=...)` will schedule on a seven-day
week, so there it will be *calendar* days and a two-week sprint `14`. The two return the same dates only on a project whose own calendar is a
seven-day week, where `14` means the same in both:

```python
from trueppm_scheduler import forecast_velocity_delivery

today = date(2026, 1, 5)
history = [18.0, 22.0, 20.0]
backlog = Task(id="s", name="backlog", duration=timedelta(days=1),
               delivery_mode=DeliveryMode.SCRUM, story_points=100)

def two_week_project(calendar, sprint_length_days):
    return Project(id="b", name="b", start_date=today, status_date=today, tasks=[backlog],
                   calendar=calendar, velocity_samples=history,
                   sprint_length_days=sprint_length_days)

seven_day_week = Calendar(working_days=0b111_1111)
same = monte_carlo(two_week_project(seven_day_week, 14), runs=1_000, seed=1)
velocity = forecast_velocity_delivery(100, history, sprint_length_days=14,
                                      today=today, runs=1_000, seed=1)
print(same.p50, velocity.p50_date)      # 2026-03-15 2026-03-15: both count 14 days

weekdays = monte_carlo(two_week_project(Calendar(), 10), runs=1_000, seed=1)
print(weekdays.p50)  # 2026-03-13: 10 working days on Monday to Friday, not the same dates
```

The parameter name is the same in both signatures and is not renamed in 0.5: a
rename breaks a published signature, and the units are now stated in both
docstrings. Whether to give one of them a distinct name is an API decision for the
1.0 freeze ([#5501](https://gitlab.com/trueppm/trueppm/-/work_items/5501)).

## Troubleshooting

**A date looks wrong.**

1. Ask the engine why: `derive_value(project, task_id=..., quantity=Quantity.EARLY_START)` names the constraint that set the value (`d.binding`) and lists every other constraint it weighed (`d.contributions`). A date is most often set by a predecessor you did not expect, a lag (lag counts calendar days; duration counts working days), a `planned_start` floor, the data date, or a calendar with non-working days.
2. Check what you passed: `status_date` (the data date) holds live work no earlier than it; a task's `percent_complete` and `actual_*` fields change which of its dates are computed and which are recorded; `calendar_id` must name an entry in `Project.calendars`.
3. Read `early_start` and `early_finish` as the *remaining-work* window for an in-progress task. Draw the whole span from `scheduled_start`.
4. A Monte Carlo date is a percentile, not a plan date. It changes with `runs` and `seed`; pass a `seed` to reproduce one.

**A call raises.**

- `InvalidScheduleInput` means the input is one the engine refuses, and the message names the field and the id: a sub-day duration, a `percent_complete` outside 0 to 100, a `calendar_id` with no entry in `calendars`, a sub-day lag.
- `CyclicDependencyError` means the links form a loop. The error names the ids in it; remove or reverse one link.
- `TypeError` on construction means a positional argument: every dataclass is keyword-only from 0.5.

## Glossary

| Term | Meaning |
|---|---|
| Data date | `Project.status_date`: the "as of" date. Completed work is held fixed and remaining work is scheduled no earlier than it. The engine never reads the clock, so resolve a missing one to today before calling |
| Floor | A date a task may not start before: the project start, `planned_start` (start-no-earlier-than), the data date, or a recorded `actual_start` |
| Live milestone | A zero-duration task that is not yet completed. Its date is forecast from its predecessors. Setting `actual_finish`, or 100%, turns it into a completed milestone |
| Completed milestone | A zero-duration task with `actual_finish` set, or 100%. It stays an instant, pinned to its recorded day when it has actuals, and its edge of the day is fixed by the sign-off, not by its predecessors |
| Remaining work | For an in-progress task, the part of `duration` that is not done. `early_start` and `early_finish` cover only this window |
| Zero remaining | `Task.zero_remaining`: an open task with no remaining work, while `duration` and `percent_complete` still describe the work done. It is placed as an instant and does not complete the task |
| Span | The whole of a task's work, from `scheduled_start` to `early_finish`, whatever its state |
| Reference ruler | In a Monte Carlo run over several calendars, the shared working-time axis onto which each calendar's per-run offsets are mapped so their finishes compare |
| Binding | The one constraint among those a derivation weighs whose date the value took |
| Total float | How long a task can slip without delaying the project finish (from 0.5, or missing a `planned_finish` deadline; negative when it cannot be met), in the task's own working days |

## How to report a wrong date

Open an issue with:

1. The version: `python -c "import trueppm_scheduler; print(trueppm_scheduler.__version__)"`.
2. The smallest project that still shows the problem, as JSON from `project.to_json()` (rename tasks if they are sensitive; keep ids and dates). Remove tasks until the date stops being wrong, then add the last one back.
3. The date you expected, and why: which predecessor, lag or rule should have set it.
4. The date you got, and the `derive_value()` output for it.

For a TruePPM server, see [How to report a scheduling bug](/overview/known-issues/#how-to-report-a-scheduling-bug), which attaches the project's engine input for you.
