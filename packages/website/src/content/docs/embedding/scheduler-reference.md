---
title: "Scheduler library reference"
description: "Helper functions and result types, errors and input limits, the project JSON Schema, and API stability for trueppm-scheduler."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

## Helpers and result types

Smaller exported names that the sections above do not cover:

- `find_cycle(edges)` returns a `CycleCheck`. Its `.cycle` is the offending task ids in order, with the first repeated at the end (`["A", "B", "C", "A"]`), or `None` when the graph is acyclic. It is truthy only when a cycle exists.
- `expand_summary_dependencies(tasks, deps, children_map)` returns a `SummaryExpansion`: `.tasks` is the input with summary tasks removed (leaves only) and `.dependencies` is every dependency fanned out to leaf-level edges. It still unpacks as `leaf_tasks, deps = ...`. From 0.5, a link whose two endpoints share a leaf (a summary linked to itself, to one of its own descendants, or from one) will raise `CyclicDependencyError` naming that source link, so `.cycle` will be `[pred, succ, pred]` (or `[pred, pred]` for a link to itself): it is the same input `find_cycle` reports as a cycle. A Start-to-Start or Start-to-Finish link *from* a summary, or a Finish-to-Finish or Start-to-Finish link *into* one, will still raise `InvalidScheduleInput` instead, because the ADR-0370 check runs first. By contrast, 0.4 silently drops such a link or turns it into an invented sibling order ([#4538](https://gitlab.com/trueppm/trueppm/-/issues/4538), [#4705](https://gitlab.com/trueppm/trueppm/-/issues/4705)). The MS Project, CSV and Jira importers do not yet refuse such a link at import time ([#4856](https://gitlab.com/trueppm/trueppm/-/issues/4856)). From 0.5, a cyclic `children_map` will raise `InvalidScheduleInput` whether or not any link touches the cycle (0.4 accepts one no link names and silently drops its tasks), two links on the same pair of plain tasks will raise the same "Duplicate dependency" error `schedule()` does whether or not `children_map` is empty (0.4 merges them when it is not), the result's lists will never be the ones you passed in, and a summary expansion past `MAX_EXPANDED_EDGES` will be refused from leaf counts in time linear in the size of `children_map`, where 0.4 took time quadratic in nesting depth to refuse it ([#5014](https://gitlab.com/trueppm/trueppm/-/issues/5014), [#5018](https://gitlab.com/trueppm/trueppm/-/issues/5018), [#5019](https://gitlab.com/trueppm/trueppm/-/issues/5019)).
- `ScheduleResult.driving_edges` is a list of `DrivingEdge`: the links that bind their successor or have zero relationship free float. A link binds when the date it imposes, read in the successor's working time, is the successor's early date. The set is the union of the two, so at a merge it can name a zero-free-float link that does not bind. Free float stays a separate output: a seven-day-week predecessor finishing on a Friday into a Monday-to-Friday successor drives it onto Monday and still has two days of free float, its Saturday and Sunday ([#4704](https://gitlab.com/trueppm/trueppm/-/issues/4704)).
- `MonteCarloResult.sensitivity` is a list of `TaskSensitivity` (`task_id`, `index`). `index` is the absolute Spearman rank correlation, from 0 to 1, between the task's sampled duration and the project finish. Tasks whose duration cannot vary the finish are omitted rather than reported as 0. From 0.5 each entry also has `criticality_index`, `ssi` and `cruciality`, each `None` on an entry you build without them.
- From 0.5, `MonteCarloResult.criticality_index` is a dict of task id to the share of runs, from 0 to 1, in which that task is on the critical path. It holds every task that is not complete, and `to_dict()` always writes it. See [what the measures mean](/features/scheduler/#criticality-ssi-and-cruciality).
- From 0.5, a run's drawn team capacity will be long enough for the remaining backlog to burn down in all but about one run in a million: the larger of `ceil(remaining backlog / mean) * 4 + 10` sprints and a bound sized from the velocity history's spread (Bernstein's inequality), plus the sprints before the last story can start, capped at `MAX_VELOCITY_SPRINTS` and the project span (ADR-1412). A lumpy history's slow runs are therefore sampled rather than clamped, so a velocity-driven P80/P95 is an estimate, not a lower bound. `MonteCarloResult.velocity_saturated_runs` will count the runs that a hard cap still cut off before an open scrum task burned down; when it is non-zero (`velocity_tail_truncated` is `True`) read P80/P95 as lower bounds. It will be `0` for a project with no velocity path. ([#2469](https://gitlab.com/trueppm/trueppm/-/issues/2469))
- From 0.5, `trueppm_scheduler.calendar` will expose the engine's own working-day walks, so an embedder counts and steps days with the rule `schedule()` uses instead of a hand-rolled `date + timedelta` loop ([#5009](https://gitlab.com/trueppm/trueppm/-/issues/5009)). All four are also importable from `trueppm_scheduler`. `working_day_count(start, finish, calendar)` counts the working days in `[start, finish]`, both ends inclusive (`0` when `finish < start`). `next_working_day(day, calendar)` and `previous_working_day(day, calendar)` return the nearest working day strictly after or before `day`; pass `inclusive=True` to get `day` itself when it is a working day. `nth_working_day(start, n, calendar)` is the "add working days" helper: the `n`-th working day of a span whose day one is the first working day on or after `start`, the same rule that lays a task's duration onto its calendar (`n <= 0` returns `start`). Each walk is bounded by `MAX_CALENDAR_SCAN_DAYS` and raises `InvalidScheduleInput` on a calendar with no working day in that window.
- From 0.5, `roll_up_summary(task_id, leaves, *, name=None)` will derive a summary task's row from its scheduled leaves, since `schedule()` returns leaves only ([#5010](https://gitlab.com/trueppm/trueppm/-/issues/5010)). Starts (`early_start`, `scheduled_start`, `late_start`) take the earliest leaf value and finishes the latest; `total_float` is the tightest float among the incomplete leaves (a group is only as flexible as its least flexible remaining work; a finished leaf's zero float is left out, [#5183](https://gitlab.com/trueppm/trueppm/-/issues/5183)), the row is critical when any incomplete leaf is, and `free_float` is zero. **To read a summary row's finish, use `summary_at_day_end`, not `milestone_at_day_end`** ([#5442](https://gitlab.com/trueppm/trueppm/-/issues/5442)): `False` means the start of the `early_finish` day, which is the end of the working day before it, and it is `False` only when every leaf finishing on that day is a start-of-day milestone. The row's zero duration does not make it a milestone, and its `milestone_at_day_end` is always `False`. Do not count the finish day in the summary's working-day length when `summary_at_day_end` is `False`. A summary whose leaves are all complete reads like a completed task: zero float, not critical. It returns `None` when no leaf has both an early start and an early finish.
- From 0.5, `forecast_velocity_delivery(remaining_points, velocity_samples, *, sprint_length_days, today, runs=1000, seed=...)` and `forecast_throughput_delivery(weekly_throughput, remaining_count, *, today, runs=1000, seed=...)` will forecast from a team's pace history (points per sprint, items per week) and return a `DeliveryForecast`: `p50_periods` / `p80_periods` (sprints, or weeks for throughput) and `p50_date` / `p80_date` / `p95_date` projected from `today`, plus `horizon_saturated` (the upper percentiles are lower bounds when true; when a backlog is so large the engine refuses it, every percentile, P50 included, is the horizon cap, not an estimate). The velocity forecast runs `monte_carlo()` on a one-story SCRUM project (one-day duration floor, seven-day week, `today` as the data date), so its dates are the ones `monte_carlo()` returns for that project with the same backlog, history, sprint length and seed, fractional sprints included. Its `sprint_length_days` is therefore in *calendar* days, while `Project.sprint_length_days` is in working days of the project calendar: the dates match a project's own `monte_carlo()` only when that project's calendar is also a seven-day week (see the example under [Mixing agile and waterfall](/embedding/scheduler-guide/#mixing-agile-and-waterfall-in-one-schedule)) ([#5185](https://gitlab.com/trueppm/trueppm/-/issues/5185)); its `p50_periods` / `p80_periods` are the sprint that date falls in. The throughput forecast bootstraps weeks-to-completion. Both return `None` when there is no usable pace signal. A fixed `seed` reproduces the forecast on the same numpy and scheduler versions. All four helpers refuse bad input with `InvalidScheduleInput`: a history or sample must be a list, tuple or 1-D numpy array of at most 100,000 finite numbers from 0 to 1e12, `runs` is 1 to 100,000,000 (`monte_carlo()`'s own cap), `seed` a non-negative integer, `today` a plain `date` (not a `datetime`), a sprint length at most 366 days (`velocity_band_dates` also refuses one below 1, while `forecast_velocity_delivery` returns `None` for it), and `velocity_low` may not exceed `avg`; a velocity-band penalty or a saturated horizon that would pass `date.max` is clamped to it. `duration_percentiles(values)` returns whole-unit `p50`/`p80`/`p95` of a sample (all `None` when empty), and `velocity_band_dates(cpm_finish=..., remaining=..., sprint_days=..., velocity_low=..., avg=...)` returns the coarse velocity-band `(p50, p80, p95, usable)` finish dates.
- `perturb_task_duration(project, task_id, delta_days)` returns a copy of the project with one task's duration shifted, for what-if runs. It moves the fixed duration, the three-point estimate and the story points together, so the CPM finish and the Monte Carlo bands stay consistent. A pull-in that uses up a velocity-sampled task's story points also clears its three-point estimate: with no sprint work left the task is forecast at its remaining duration, never from the estimate, so the pull-in cannot move a band later. The input project is not mutated.

## Errors and input limits

Every exception the engine *documents* raising subclasses `ValueError` (via the
common `SchedulerError` base), so one `except ValueError` catches them all — but
each is individually catchable:

| Exception | Raised when |
|-----------|-------------|
| `CyclicDependencyError` | The dependency graph contains a cycle. `.cycle` lists the task IDs forming it. From 0.5, it will be the full canonical path (deterministic, starts at its smallest ID, repeats it at the end), and the message will `repr()`-escape IDs and truncate after 10 with `… (+M more)`. |
| `SimulationCapExceeded` | A Monte Carlo size cap: `runs` over `max_runs`; more tasks than `max_tasks`; `return_samples=True` over 50,000,000 `runs x tasks` cells; a `runs x tasks` product over the hard ceiling on sampled durations; a velocity team capacity running past the representable date range; the working-day indices over `max_index_cells`; and, as the subclass `SimulationTimeExceeded`, a passed `deadline`. |
| `SimulationTimeExceeded` | From 0.5: `monte_carlo(deadline=…)` passed its `time.monotonic()` deadline before the run finished. A subclass of `SimulationCapExceeded`, so a handler for the size caps catches it too. The deadline is checked at phase boundaries: sampling, each calendar's working-day index, each new lag-delta array, each forward-pass chunk, the distribution build, the sensitivity tornado, each target result and the cost result. A run can therefore overshoot it by up to one of those phases. |
| `InvalidScheduleInput` | The input is structurally valid but out of range, or the wrong type (see below), including `monte_carlo`'s own `sensitivity_cap`, `max_runs`, `max_tasks`, `max_lag_delta_cells` and (from 0.5) `max_index_cells`. From 0.5, messages that echo a value will cap it at 200 characters and escape control characters, and a message that lists ids names at most ten and then a count; no input, however large or deeply nested, makes a message raise instead. |
| `UnknownTaskError` | `derive_value(project, task_id, …)` is called with a `task_id` that names no task in the project. From 0.5, it is also raised when a supplied `result` and the project do not hold the same task ids; the message names the ids that differ. When the project gained tasks in place after `schedule()` returned that `result`, the ids are not compared, and it is raised only if the derivation has to read a task the `result` has no row for. A `result` with another `project_id`, or computed from other task inputs, is an `InvalidScheduleInput` instead (see [Explaining a result](/embedding/scheduler-guide/#explaining-a-result)). |

**What this guarantee actually covers.** `Project.from_dict()` / `Project.from_json()`
— the untrusted-input path — type-check and coerce every field, so a malformed
document of *any* shape raises `InvalidScheduleInput` and never a bare
AttributeError/TypeError. Constructing `Project`/`Task`/`Dependency` directly in
Python (the **direct-object API**, as in the examples in the [library guide](/embedding/scheduler-guide/)) is held to the same
field rules `from_dict()` applies, on every field of `Project`, `Task`,
`Dependency` and `Calendar` — including the fields the engine never reads: the
reserved `Calendar.hours_per_day` (a finite number) and `timezone` (a string), the
computed task dates (`early_start` … `scheduled_start`, plain `date` or `None`)
and floats (`total_float`/`free_float`, `timedelta`), the `is_critical` and
`milestone_at_day_end` flags (`bool`), `summary_at_day_end` (`bool` or `None`), and
`delivery_mode` (a `DeliveryMode` or
`None`, not the string `"scrum"`). `Calendar.working_days` must be an integer in
`[0, 127]`, and a `calendars` registry must be keyed by string ids. A wrong-typed
or out-of-range value (`None`, a string, a `datetime`, a bare int where a list or
`timedelta` is expected, an unhashable value, …) makes `schedule()` and
`monte_carlo()` raise `InvalidScheduleInput`, not a bare Python exception.
(`derive_value()` applies the same check when it schedules the project itself,
i.e. when called without `result=`. From 0.5 it will also apply it when called
with a `result=` that `schedule()` did not return for that very project object,
whether or not the project has a milestone. That check trusts the object
`schedule()` returned, not its contents: a project changed after `schedule()` skips
it, so re-run `schedule()` (or pass no `result`) after any change.)

So any project `schedule()` accepts round-trips: `Project.from_json(p.to_json())`
loads it back unchanged and schedules it identically. `to_dict()` and `to_json()`
on `Project` (and `to_dict()` on `Task`, `Dependency` and `Calendar`) apply the
same rules and raise `InvalidScheduleInput` for a field they cannot serialize.
Construction itself stays lenient — the check runs when a project is scheduled or
serialized, so an object can be built partially and filled in first.
`tests/test_exception_contract.py` pins the per-field guarantee with a
single-field-mutation sweep over the init fields × 12 adversarial values × both
`schedule()`/`monte_carlo()` entry points (`Task.id` is excluded from that sweep;
a non-string task id is covered by the explicit examples in
`tests/test_contract_fuzz.py`), and `tests/test_roundtrip_contract.py`
property-tests the round trip, so a future field addition that reopens a gap fails
a test rather than becoming a silent leak.

The CPM passes lay a duration out arithmetically from 0.5 (0.4 walked the calendar one day at a time), and the engine still validates
input up front rather than spinning on a degenerate project:

- **Calendar** — `working_days` must be an integer bitmask in `[0, 127]` that sets
  at least one weekday bit (Mon–Sun); a
  calendar whose `exceptions` blanket the entire search window is rejected too.
- **Duration** — each task duration must be between `0` and `MAX_DURATION_DAYS`
  (`36_525`, ~100 years). Negative durations are rejected.
- **Lag** — each dependency lag must be within `±MAX_LAG_DAYS` (`36_525`).
- **Project span** — in 0.4, the cumulative span (every task's worst-case duration
  plus the magnitude of every lag) must stay under `MAX_PROJECT_SPAN_DAYS`
  (`366_000`, ~1000 years), regardless of task count. From 0.5 the longest dependency chain will
  be measured instead: each task weighs its worst-case
  duration (the deterministic duration or the largest PERT estimate); the bound will be
  the heaviest chain of those weights plus the magnitude of each lag along it, plus
  one more term added once: the furthest of the latest `planned_start` pin
  (start-no-earlier-than), the data date (`status_date`) offset, and the furthest
  recorded actual from the project start. Parallel tasks will not add up, so task
  count alone will never trip it. A scrum task's velocity worst case
  (`(ceil(story_points / mean velocity) * 4 + 10) * sprint_length_days` working
  days) will be weighed on the same chain, and the uncapped sprint horizon summed over
  every scrum task must also stay under `366_000` sprints, which bounds the velocity
  sampler's total draws. A cyclic graph has no longest chain; it falls back to the
  serial sum and is then reported as a cycle. Four separate refusals will sit beside
  it: a `status_date` more than `MAX_PROJECT_SPAN_DAYS` after the start, an
  `actual_start`/`actual_finish` more than that from the start, a start date so
  close to `date.max` that the walk would overflow the date range, and, when a
  started task with no `actual_start` has its start derived backward from its
  progress, a start date that close to `date.min` (the same span x 7 + one scan
  estimate). Before 0.5 that last case raised a bare `OverflowError` instead of
  `InvalidScheduleInput`.
- **Project work** — from 0.5, the sum of every task's worst-case duration plus every lag's
  magnitude must stay under `MAX_PROJECT_WORK_DAYS` (`3_660_000`, 10x the span cap);
  0.4 has no such limit. This will bound the total work,
  not the schedule's length: 100 parallel max-duration tasks sit exactly at the cap
  and, laid out arithmetically from 0.5, will schedule in well under a second. A 100,000-task project at 20 days each is 2M and
  well under it.
- **Monte Carlo** — `runs` must be `>= 1` and at most `100_000_000` (see the
  `runs` ceiling in [Limits for embedders](/embedding/scheduler-reference/#limits-for-embedders)).

`Project.from_json()` also rejects the non-standard JSON literals `NaN`,
`Infinity`, and `-Infinity`.

From 0.5, a refused document will say where the fault is: the field, the index and id of
the task, and the index and both endpoints of the dependency. For example
`Invalid project document: tasks[1] (id 'b'): optimistic_duration must be a number, got
str: 'x'.` or `Invalid project document: dependencies[0] ('a' -> 'b'): missing required
field 'successor_id'.` The wording is for people and may change in any release, so branch
on the exception type, not on the text.

```python
from datetime import date, timedelta
from trueppm_scheduler import InvalidScheduleInput, Project, Task, schedule

project = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[Task(id="t-1", name="Design", duration=timedelta(days=5))],
)

try:
    result = schedule(project)
except InvalidScheduleInput as e:
    print("Bad input:", e)  # "Task 't-1' duration exceeds the maximum of 36525 days (got …)."
```

### Limits for embedders

The validator caps above are all exported from the top-level `trueppm_scheduler`
package, under the same names the error messages use, so an embedding
application can check or re-enforce them without hand-copying a number:

| Cap | Value | Bounds |
|-----|-------|--------|
| `MAX_DURATION_DAYS` | `36525` | A single task's duration or PERT estimate (~100 years) |
| `MAX_LAG_DAYS` | `36525` | A single dependency's lag, either direction |
| `MAX_PROJECT_SPAN_DAYS` | `366000` | Cumulative span in 0.4: every task's worst-case duration plus every lag. From 0.5, longest dependency chain — worst-case task durations plus lags along it plus the furthest pin, data date or actual (~1000 years; see Project span above) |
| `MAX_PROJECT_WORK_DAYS` | `3660000` | From 0.5 (not in 0.4): total work — the sum of every task's worst-case duration plus every lag's magnitude, parallel or not (10x the span cap; see Project work above) |
| `MAX_DEPENDENCIES` | `250000` | Raw dependency-edge count, before summary expansion (`100000` in 0.4; `250000` from 0.5); from 0.5 also the node and the edge count `GraphExport.from_dict` / `from_json` accept |
| `MAX_EXPANDED_EDGES` | `250000` | Leaf-level edges after expanding a summary↔summary dependency (`100000` in 0.4; `250000` from 0.5) |
| `MAX_CALENDAR_EXCEPTIONS` | `100000` | Exception ranges on one `Calendar` |
| `MAX_CALENDAR_SCAN_DAYS` | `36600` | Longest run of consecutive non-working days before a calendar is declared degenerate |
| `MAX_LAG_DELTA_CELLS` | `50000000` | Monte Carlo's `(distinct dep-type/lag combos) x (index span)` precompute. Provisional (see [API stability](/embedding/scheduler-reference/#api-stability-and-versioning)) |
| `MAX_INDEX_CELLS` | `25000000` | From 0.5 (not in 0.4): Monte Carlo's `(distinct calendars by content) x (index span)` working-day indices, 8 bytes per cell; over it `monte_carlo()` will raise `SimulationCapExceeded`. Override per call with `max_index_cells`. Provisional (see [API stability](/embedding/scheduler-reference/#api-stability-and-versioning)) |
| `MAX_VELOCITY_SPRINTS` | `10000` | Per-run sprint horizon the velocity sampler will bootstrap |
| `MC_SENSITIVITY_CAP` | `20` | Tasks returned by the sensitivity ("tornado") ranking |
| `MC_TARGET_CAP` | `50` | From 0.5: most `targets` one `monte_carlo()` call reports per-task percentiles for; more raises `InvalidScheduleInput` |
| `_MAX_RUNS_ABSOLUTE` | `100000000` | Hard ceiling on `monte_carlo(runs=…)`, enforced regardless of `max_runs`; over it `monte_carlo()` raises `InvalidScheduleInput`. A caller-supplied `max_runs` below `runs` is checked as well and raises `SimulationCapExceeded` instead. Not exported from the package: it is a private engine constant, listed so the number is documented |
| `_MAX_SAMPLE_CELLS` | `250000000` | From 0.5, a hard ceiling on `runs x tasks`. It was sized for a sampled-duration matrix held in full (8 bytes a cell, about 2 GB at the ceiling); from 0.5 that matrix will be replayed a row block at a time above 32M cells, so the ceiling bounds the work rather than one allocation. It does not count per-run memory, which dominates with few tasks: about 80 bytes a run for the per-run finish arrays and the result's `distribution` list (from 0.5, measured at 1 task: about 123 MB peak RSS at 1,000,000 runs and 430 MB at 5,000,000; before 0.5 the distribution cost about 145 bytes a run on its own, [#5021](https://gitlab.com/trueppm/trueppm/-/issues/5021)), so the ceiling's 100,000,000 runs of one task would need about 8 GB (extrapolated, not run). Pass `max_runs` to bound it. Over it `monte_carlo()` will raise `SimulationCapExceeded` whatever `max_runs` says, instead of a bare `MemoryError`: 100,000 runs fit a 2,500-task project, 10,000 runs a 25,000-task one. Not exported from the package |

```python
from trueppm_scheduler import MAX_DEPENDENCIES, MAX_DURATION_DAYS, MAX_LAG_DAYS
```

The engine has no task-count cap of its own, and its only run-count cap is the
absolute `100_000_000` ceiling in the table above, which is far past anything a
request handler should accept. From 0.5 the `runs x tasks` product will also be
capped at `_MAX_SAMPLE_CELLS`, so a large run count on a large project is refused
with `SimulationCapExceeded` rather than exhausting memory. `monte_carlo(max_runs=…, max_tasks=…)` are opt-in,
caller-supplied ceilings that default to `None` (no limit beyond that ceiling).
That default is correct for a batch script or notebook that owns the whole machine, and wrong for a synchronous web request:
**`schedule()` and `monte_carlo()` are CPU-bound** (CPM passes over every task
and link, plus a numpy-vectorized sampling pass; from 0.5 a task's duration will
be laid out arithmetically rather than by a day-by-day calendar walk), so a request handler that calls either
directly on untrusted or unbounded input ties up a worker thread or process for
as long as the input demands. Pass `max_runs` and `max_tasks` whenever the
caller is untrusted (and, from 0.5, a smaller `max_index_cells` if it supplies a `calendars` registry; the default 25M cells is 200 MB of index arrays alone at 8 bytes per cell, and the whole process runs larger: the issue's 32-calendar maximum-span repro peaks near 220 MB RSS, and about 63 calendars would be 400+ MB. For a request-scoped caller handling untrusted registries, `max_index_cells=5_000_000` is a sensible start: 40 MB of index arrays, about 12 calendars at the maximum span of ~366k days, roughly 100 MB for the process), and run the call off the request thread with a wall-clock
timeout — a worker/queue, not inline in the view — the same pattern the
TruePPM API itself uses
([#4010](https://gitlab.com/trueppm/trueppm/-/issues/4010)). From 0.5, `monte_carlo(deadline=time.monotonic() + budget)` also
stops a simulation that overruns its budget with `SimulationTimeExceeded`, for the
overruns the size caps cannot see, such as a slow host.

**Concurrency.** `schedule()` and `monte_carlo()` are pure with respect to the
`Project` you pass (they do not mutate it) and keep no module-level mutable state,
so concurrent calls on one process are safe. A `Calendar` is a mutable object with
a lazily built internal index and is **not synchronized**: sharing one across
threads that only read it is fine, but mutating it (reassigning `working_days` or
`exceptions`) while another thread schedules against it is unsupported. Build a new
`Calendar` per change.

**Pickling.** `Project`, `Task`, `Dependency`, `Calendar`, `DateRange`,
`ScheduleResult`, `MonteCarloResult` and `Derivation` pickle and unpickle equal to
the original, under every pickle protocol, so they cross `multiprocessing`, Dask
and Ray process boundaries. An unpickled `Project` schedules to the same result as
the original. A `Calendar`'s warm exception index is carried through the pickle and stays valid.

**`monte_carlo(sensitivity_cap=...)` bounds output, not compute.** The duration
sensitivity tornado scores every task whose sampled duration varies, then keeps the
top `sensitivity_cap`; lowering the cap shortens the returned list but does not make
the call faster. Its cost is bounded by `MC_SENSITIVITY_SUBSAMPLE` (2,000) runs per
task regardless of `runs`. The criticality index, from 0.5, reads the same runs and is
never cut by the cap. It keeps one byte per task per run read.

**`monte_carlo()` default run count.** In 0.4, `monte_carlo(project)` runs **1,000**
simulations unless you pass `runs=`. From 0.5 it will run **10,000**, and the
`trueppm-scheduler monte-carlo` command's `--runs` will default to the same 10,000.
Pass `runs=1_000` to keep the 0.4 behavior. (The 10,000-run timing quoted for a 200-task project is the explicit `runs=10_000` case in 0.4, and the default from 0.5.)

A long calendar exception does not cost more as the dependency graph grows:
calendar-day lookups are index-backed (a cached, bisected merged-interval
index), so both the CPM pass and Monte Carlo snap to the next or previous
working day in `O(log E)` regardless of how many tasks or dependencies
reference that calendar.

## The project document JSON Schema

The shape of the document `Project.from_json` accepts and `Project.to_json` emits is
published as a JSON Schema (draft 2020-12), so a client in any language can validate a
plan before submitting it. From 0.5: the file is not in 0.4.0.

**A minimal project file, and the unit trap.** A duration, lag or float in JSON is a
number of **seconds**, not days: a 20-day task is `1728000` (20 x 86400). `"duration": 20`
loads, and is then refused by `schedule()` as 20 seconds, which is not a whole number of
days. Dates are `YYYY-MM-DD` strings. `id`, `name` and `start_date` are required on the
project, and `id`, `name` and `duration` on each task.

```json
{
  "id": "p-1",
  "name": "Demo",
  "start_date": "2026-01-05",
  "tasks": [
    {"id": "design", "name": "Design", "duration": 432000},
    {"id": "build", "name": "Build", "duration": 864000}
  ],
  "dependencies": [
    {"predecessor_id": "design", "successor_id": "build", "dep_type": "FS", "lag": 0}
  ]
}
```

Here `432000` is 5 days and `864000` is 10. Save it as `plan.json`, then run
`trueppm-scheduler schedule plan.json` or `trueppm-scheduler monte-carlo plan.json`.
Every property of the schema carries a description that names its unit.

- **Unknown keys are refused, from 0.5.** A key the format does not define raises
  `InvalidScheduleInput` on every object of the document: the project, a task, a
  dependency, a calendar and a calendar exception. 0.4 refused one only on a task and
  dropped it everywhere else, so a misspelled `lag` or `dep_type` gave a wrong schedule with no
  warning. Remove your own extra keys (a comment, a `label`) before you call
  `from_dict()`. Every key `to_dict()` writes is known, computed fields included. The
  schema says the same with `additionalProperties: false`.
- **`format_version` is optional, from 0.5.** A project document may carry
  `"format_version": 1`, the value of `PROJECT_FORMAT_VERSION`. Without the key a document
  is version 1. Any other value is refused with a message that names the version this
  release reads. `to_dict()` and `to_json()` do not write the key, so a document, and any
  hash you take of it, stays the same as before. A later version of the format will write it.
- **Where it lives:** `src/trueppm_scheduler/project.schema.json` in the repository,
  and `trueppm_scheduler/project.schema.json` inside the wheel (from 0.5). Read it with
  `importlib.resources.files("trueppm_scheduler") / "project.schema.json"`.
- **How it is made:** generated from `trueppm_scheduler.models` by
  `scripts/generate_project_schema.py`; never edit it by hand. CI fails when a model
  change is not followed by a regenerate, and validates every conformance fixture
  against it.
- **Versioning:** it versions with the package, because it is generated from the same
  models. A new optional property is a minor change; removing or renaming a property,
  making one required, or narrowing a type or range is a breaking change and follows
  the [API stability](/embedding/scheduler-reference/#api-stability-and-versioning) rules.
- **What it does not check:** shape only. Cycles, duplicate task ids, edges naming an
  unknown task, calendar consistency, and the span and duration caps are engine rules a
  schema cannot express, so a document that validates can still be refused. The
  schema's own `description` says so.

The conformance corpus the schema is checked against is published with each release;
see [Testing another implementation against the corpus](/architecture/testing-another-implementation/).
It certifies agreement with the reference engine, not correctness.

## API stability and versioning

**The public API is the `__all__` surface of the top-level `trueppm_scheduler`
package** — the names you can import directly from `trueppm_scheduler`
(`schedule`, `monte_carlo`, `Project`, `Task`, `Dependency`, `DependencyType`,
`Calendar`, `ScheduleResult`, `MonteCarloResult`, the exception types, etc.).
Two helpers that API-layer code needs become public in 0.5 — `WorkingDayCounter`
(working days in a half-open span for one calendar) and `collect_leaves` (the
distinct leaf IDs under a summary task); the old `engine._WorkingDayCounter` and
`engine._collect_leaves` names remain as aliases for one release. The graph export
(see [Exporting the graph](/embedding/graph-export/)) will be public in 0.5 too: `to_graph`,
`GraphExport`, `GraphNode`, `GraphEdge` and `GRAPH_FORMAT_VERSION`.
The derivation API is public too (see [Explaining a result](/embedding/scheduler-guide/#explaining-a-result)):
`derive_value`, `Derivation`, `DerivationContribution`, `Quantity` and
`UnknownTaskError`. `PROJECT_FORMAT_VERSION`, the version of the
[project document](/embedding/scheduler-reference/#the-project-document-json-schema), will be public in 0.5 as well.
Bad input to `derive_value` raises a `SchedulerError`: an unknown
`quantity` is an `InvalidScheduleInput`, and an unknown `task_id` is an `UnknownTaskError`.
Everything else — the `trueppm_scheduler.engine` internals, any underscore-
prefixed helper, and module layout — is **unstable** and may move or change
without notice.

**Provisional names.** Two Monte Carlo memory ceilings are exported because a
request-scoped embedder needs them, but they are counted in the units of today's
implementation rather than in anything a caller observes: `monte_carlo(max_lag_delta_cells=…)`
with `MAX_LAG_DELTA_CELLS`, and `monte_carlo(max_index_cells=…)` with
`MAX_INDEX_CELLS`. They are **provisional**: exempt from the stability of the rest of the public API (which, as the
next paragraph says, may still change before 1.0),
they may be renamed or replaced by an implementation-neutral budget in any release,
and any such change is listed in the changelog. Neither changes a computed value:
a ceiling only decides which inputs are refused.

This package is **`Development Status :: 4 - Beta`** as of 0.4.0b1: the public
API may still change before 1.0. **Pin an exact version** rather than a range. The
[package README](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/README.md) carries the current pin.

Pre-releases (such as a beta or release candidate) install only when you pass
`--pre`, **or when no final release satisfies the requirement**. A bare
`pip install trueppm-scheduler` therefore resolves to the newest final release
and skips any later pre-release unless you pass `--pre` — which is why pinning
an exact version (above) is the reliable approach. Breaking changes are recorded in
[`CHANGELOG.md`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md),
which also ships inside the wheel.

### Heads-up: `trueppm_scheduler.engine` becomes a subpackage in 0.5

The full 0.4 to 0.5 list is on the [upgrade guide](/embedding/upgrade-from-0-4/).

0.5 will ship `trueppm_scheduler.engine` as an `engine/` subpackage instead of
the single `trueppm_scheduler/engine.py` module. The split has landed on `main`
and ships with 0.5
([#4550](https://gitlab.com/trueppm/trueppm/-/issues/4550)). It is a pure move:
scheduling results do not change.

**Will keep working, unchanged:**

- Every import from the top-level `trueppm_scheduler` package (the `__all__`
  surface above).
- `from trueppm_scheduler.engine import X` for every name importable today,
  including underscore-prefixed helpers. `engine/__init__.py` re-exports them
  for the whole 0.5 line. The one exception is `nx`, the `networkx` module
  alias, which is removed with the `networkx` dependency
  ([#4163](https://gitlab.com/trueppm/trueppm/-/issues/4163)).
- You will still be able to unpickle, on 0.5, result objects that 0.4 pickled.

**Will need a change on your side:**

- **Patching engine internals in your tests.**
  `unittest.mock.patch("trueppm_scheduler.engine._helper")` or
  `monkeypatch.setattr(engine, "MAX_DEPENDENCIES", 1)` will replace the
  re-exported name. The code that actually calls the helper or reads the
  constant will still see the original, so the patch stops taking effect,
  usually without failing the test. Each submodule imports its own binding of
  what it uses, so point the patch at the submodule that **calls** the helper
  or **reads** the constant, which is not always the one that defines it:
  `MAX_DEPENDENCIES` is defined in `engine.limits` but read by
  `engine.validate`, and `monte_carlo()` builds its graph through
  `engine.montecarlo.run._build_graph`. A name several submodules use needs a
  patch on each.
- Code that reads a class's `__module__`, or tooling keyed on the file path
  `trueppm_scheduler/engine.py` (coverage or lint excludes, for example).
  `ScheduleResult.__module__`, for instance, will read
  `trueppm_scheduler.engine.results`.
- Result objects pickled by 0.5 will not unpickle on 0.4.

Where things will live in 0.5 (every name stays importable from
`trueppm_scheduler.engine`):

| Submodule | Holds |
|---|---|
| `engine.errors`, `engine.limits`, `engine.results` | the exceptions, the `MAX_*`/`MC_*` caps, the result types |
| `engine.calendar_math`, `engine.milestones` | working-day arithmetic, zero-duration milestones as instants |
| `engine.digraph` | the in-package dependency graph: topological sort, strongly connected components, cycle selection |
| `engine.graph`, `engine.summary`, `engine.validate` | graph building and `find_cycle`, summary expansion, input validation |
| `engine.forward`, `engine.backward`, `engine.cpm` | the CPM passes and floats, and `schedule()` |
| `engine.replay` | the milestone state `derive_value` reads back from a `ScheduleResult` |
| `engine.montecarlo.sampling`, `.index`, `.forward`, `.percentiles`, `.run` | duration sampling and `perturb_task_duration`, the working-day index, the vectorized pass, percentiles and `monte_carlo()` |

If you depend only on the public API, there is nothing to do.

### Reproducibility (seeded runs)

Monte Carlo simulation is **reproducible for a fixed seed**: the same `seed`
always yields the same P50/P80/P95 forecast for the same input, **on the same
numpy version and the same `trueppm-scheduler` version**. Within that envelope
this is a supported, tested property you can rely on for reproducible reports
and regression baselines — not an implementation detail.

Outside it, it is not promised. The dependency range is `numpy>=1.26,<3`, and
numpy guarantees a `Generator`'s random stream (`Generator.beta` included) only
within one release ([NEP 19](https://numpy.org/neps/nep-0019-rng-policy.html)),
so upgrading numpy can move seeded percentiles. A `trueppm-scheduler` release
can move them too, and a sampling change that does is recorded in the changelog.
If a seeded baseline must stay bit-identical, pin both packages alongside the seed.

From 0.5, each task will draw from its own random stream, keyed by the seed and
the task's id, so a task's draws will depend only on the seed and its own inputs.
Two seeded runs that differ in one task (a what-if) then share every other task's
draws run by run, and task order plays no part. The change moves every seeded
percentile once ([#5020](https://gitlab.com/trueppm/trueppm/-/issues/5020)).

This is a statement about *repeatability of the sampling*, not about the shape
of the answer — a seeded Monte Carlo run still returns a probability
distribution. Do not confuse it with the deterministic single-date output of
`schedule()`, which is [a different thing entirely](/embedding/scheduler-guide/#interpreting-the-output).
