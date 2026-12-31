# trueppm-scheduler

[![PyPI version](https://img.shields.io/pypi/v/trueppm-scheduler.svg)](https://pypi.org/project/trueppm-scheduler/)
[![PyPI downloads](https://img.shields.io/pypi/dm/trueppm-scheduler.svg)](https://pypi.org/project/trueppm-scheduler/)
[![CI](https://gitlab.com/trueppm/trueppm/badges/main/pipeline.svg)](https://gitlab.com/trueppm/trueppm/-/pipelines)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)

**Project-schedule math as a library: critical path and delivery-risk forecasting, without a 500 MB desktop app or a SaaS subscription.**

It answers the two questions every plan has to answer:

- **What is the earliest this can finish, and which tasks cannot slip?** A forward and backward critical-path pass computes early and late dates, total and free float, and the critical path.
- **How confident are we in that date?** Monte Carlo simulation turns three-point estimates into a P50/P80/P95 forecast, so you can commit to a date you are likely to hold.

It is pure Python with only `numpy` underneath: no Django, web server or GUI. Put it in a backend, a pipeline, a notebook or a CLI and you get the engine that powers the [TruePPM](https://trueppm.com) platform.

### Why reach for this

- **Real scheduling semantics.** All four dependency types (FS, SS, FF, SF) with lead and lag, plus working-day calendars, holidays and per-task calendars.
- **Risk forecasting built in.** PERT-Beta Monte Carlo, vectorized with numpy, and an experimental velocity model (from 0.5) for sprint-delivered work.
- **Explainable.** `derive_value()` says which predecessor or constraint set a date.
- **Fails loud on bad input.** Cycles are named; out-of-range input is refused. Open correctness limits are on the [correctness ledger](https://docs.trueppm.com/architecture/scheduler-correctness-ledger/).

This page describes `main`. The latest stable release is 0.4.0. Anything newer is marked "From 0.5". Most of it is in the 0.5.0a3 pre-release; the changes listed under `[Unreleased]` in the [changelog](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md) are in no published package yet.

## Install

```bash
pip install trueppm-scheduler
```

Requires Python 3.11+.

## Quick start: a schedule

```python
from datetime import date, timedelta
from trueppm_scheduler import schedule, Calendar, Project, Task, Dependency, DependencyType

calendar = Calendar()  # Mon–Fri, no holidays
task_a = Task(id="t-1", name="Design", duration=timedelta(days=5))
task_b = Task(id="t-2", name="Build",  duration=timedelta(days=10))
dep = Dependency(predecessor_id="t-1", successor_id="t-2", dep_type=DependencyType.FS)

project = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[task_a, task_b], dependencies=[dep], calendar=calendar,
)

result = schedule(project)
build = next(t for t in result.tasks if t.id == "t-2")
print(build.early_finish)  # 2026-01-23: 15 working days, across two weekends
```

A **milestone** is a task whose `duration` is `timedelta(0)`: it has no work, so it sits at a date rather than spanning one.

## Quick start: a forecast

Give the tasks that carry risk a three-point estimate (set all three), then run `monte_carlo()`. A task with none uses its fixed `duration` on every run, unless it is [velocity-forecast](https://docs.trueppm.com/embedding/scheduler-guide/#mixing-agile-and-waterfall-in-one-schedule).

```python
from trueppm_scheduler import monte_carlo

def estimate(task_id, name, days, optimistic, pessimistic):
    return Task(
        id=task_id, name=name, duration=timedelta(days=days),
        optimistic_duration=timedelta(days=optimistic),
        most_likely_duration=timedelta(days=days),
        pessimistic_duration=timedelta(days=pessimistic),
    )

estimated = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[estimate("t-1", "Design", 5, 4, 10), estimate("t-2", "Build", 10, 8, 20)],
    dependencies=[dep], calendar=calendar,
)

forecast = monte_carlo(estimated, runs=2_000, seed=42)
print(schedule(estimated).project_finish)  # 2026-01-23: the CPM finish, the optimistic date
print(forecast.p50, forecast.p80, forecast.p95)  # 2026-01-27 2026-01-29 2026-02-03 (0.4.0, the latest stable, prints P95 2026-02-02)
```

The [notebooks](https://docs.trueppm.com/embedding/notebooks/) are runnable walkthroughs, with links to open them in Colab or nbviewer. Step-by-step pages: [critical path method in Python](https://docs.trueppm.com/embedding/critical-path-method-python/), [Monte Carlo schedule risk in Python](https://docs.trueppm.com/embedding/monte-carlo-schedule-risk-python/) and [PERT estimates in Python](https://docs.trueppm.com/embedding/pert-estimate-python/).

## Read the result: which date to commit to

**Commit to P80.** `schedule()` returns one date, and it is the optimistic one: the finish you get if every task takes exactly its estimate. `monte_carlo()` returns the distribution that date sits in.

| Reading | Meaning | Use it for |
|---|---|---|
| CPM finish | Nothing slips | The earliest feasible date, never a promise |
| `p50` | Half the runs finished by this date | A midpoint, never a commitment |
| `p80` | 4 in 5 runs finished by this date | **Internal and stakeholder plans** |
| `p95` | 19 in 20 runs finished by this date | Contracts, launches, regulatory submissions |

If `p50 == p80 == p95`, nothing that drives the finish varied. Add estimates to the tasks that drive the date; `forecast.sensitivity` ranks them, and `forecast.criticality_index` says how often each one is on the critical path.

For work in progress, draw each bar from `scheduled_start`, not `early_start`, which is where the *remaining* work begins:

```python
task = Task(
    id="A", name="A", duration=timedelta(days=10),
    percent_complete=25, actual_start=date(2026, 1, 5),
)
progress = schedule(Project(
    id="p", name="p", start_date=date(2026, 1, 5),
    status_date=date(2026, 1, 12), tasks=[task], dependencies=[],
))
# early_start     == date(2026, 1, 12)   remaining work starts at the data date
# early_finish    == date(2026, 1, 21)
# scheduled_start == date(2026, 1, 5)    the span began when work did
```

More on [reading the result](https://docs.trueppm.com/embedding/scheduler-guide/#interpreting-the-output) and [the math](https://docs.trueppm.com/features/monte-carlo/#interpreting-results).

## Five rules that surprise people

1. **Durations count working days; lag counts calendar days.** A 2-day FS lag after a Friday finish is absorbed by the weekend.
2. **Lag and lead snap forward, never back.** A date landing on a non-working day moves to the next working day.
3. **Whole days only.** A sub-day duration or lag is refused. `Calendar.hours_per_day` and `timezone` change no date.
4. **`schedule()` schedules every task as a leaf.** A summary (phase) row needs expanding first, or `children_map` from 0.5. Otherwise it is scheduled as ordinary work, with no error.
5. **The only date constraint is start-no-earlier-than** (`planned_start`). There are no finish constraints. From 0.5, `planned_finish` is a deadline: it moves no date, but `total_float` goes negative by the working days a task is behind it. Earlier versions ignore it.

Where these differ from MS Project and Primavera P6, and every other modeling rule, is in [Scheduler Conventions](https://docs.trueppm.com/features/scheduler-conventions/).

## Common tasks

### Holidays

Both ends of a `DateRange` are inclusive. [More](https://docs.trueppm.com/embedding/scheduler-guide/#holidays-and-other-non-working-dates).

```python
from trueppm_scheduler import DateRange

shutdown = Calendar(exceptions=[DateRange(start=date(2026, 1, 6), end=date(2026, 1, 7))])
```

### Per-task calendars

A task opts into its own working week by id. [More](https://docs.trueppm.com/embedding/scheduler-guide/#per-task-calendars).

```python
support = Task(id="t-3", name="Hotfix", duration=timedelta(days=3), calendar_id="ops")
ops_project = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[task_a, support], calendar=Calendar(),
    calendars={"ops": Calendar(working_days=0b111_1111)},  # seven-day week
)
```

### Explain a date

[More](https://docs.trueppm.com/embedding/scheduler-guide/#explaining-a-result).

```python
from trueppm_scheduler import derive_value, Quantity

d = derive_value(project, task_id="t-2", quantity=Quantity.EARLY_START)
print(d.value, d.binding.kind, d.binding.source_task_name)  # 2026-01-12 predecessor_fs Design
```

### Summary tasks

Expand phase rows before scheduling, or Test would not wait for the phase's work. [More](https://docs.trueppm.com/embedding/scheduler-guide/#summary-tasks).

```python
from datetime import date, timedelta
from trueppm_scheduler import (
    Calendar, Dependency, DependencyType, Project, Task,
    expand_summary_dependencies, schedule,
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
phased = schedule(Project(
    id="p-1", name="With a phase", start_date=date(2026, 1, 5),
    tasks=leaf_tasks, dependencies=leaf_deps, calendar=Calendar(),
))
test = next(t for t in phased.tasks if t.id == "test")
print(test.early_start)  # 2026-01-12: Test waits for Build, the phase's last leaf
```

### Mix sprints and waterfall

Experimental from 0.5: a `SCRUM` task is forecast from the team's velocity history. `sprint_length_days` (working days) is required. [More](https://docs.trueppm.com/embedding/scheduler-guide/#mixing-agile-and-waterfall-in-one-schedule).

```python
from trueppm_scheduler import DeliveryMode

sprint_work = Task(
    id="t-4", name="Checkout redesign", duration=timedelta(days=10),
    delivery_mode=DeliveryMode.SCRUM, story_points=21,
)
agile = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[sprint_work], velocity_samples=[18, 22, 15, 24, 19], sprint_length_days=10,
)
monte_carlo(agile, runs=1_000, seed=42)
```

### Milestone percentiles and run samples

Both from 0.5. See [milestone percentiles](https://docs.trueppm.com/embedding/milestone-percentiles/) and [per-run samples](https://docs.trueppm.com/embedding/monte-carlo-samples/).

```python
detail = monte_carlo(project, runs=2_000, seed=42, targets=["t-1"], return_samples=True)
print(detail.targets["t-1"].p80, detail.samples.durations.shape)
```

### Cost percentiles

From 0.5. [More](https://docs.trueppm.com/embedding/cost-percentiles/).

```python
from trueppm_scheduler import CostAssignment, CostModel

model = CostModel(assignments=[CostAssignment(task_id="t-2", resource_id="ana", rate=90.0)])
print(monte_carlo(project, runs=2_000, seed=42, cost=model).cost.p80)
```

### Export the graph

From 0.5. [More](https://docs.trueppm.com/embedding/graph-export/).

```python
from trueppm_scheduler import to_graph

graph = to_graph(schedule(project), project)
```

### JSON and the CLI

`Project.to_json()` and `Project.from_json()` round-trip a plan. In JSON, durations and lags are in **seconds** (a 20-day task is `1728000`). Run `trueppm-scheduler schedule plan.json` or `trueppm-scheduler monte-carlo plan.json`. [Format and JSON Schema](https://docs.trueppm.com/embedding/scheduler-reference/#the-project-document-json-schema).

## Using it in a service: limits, errors, threads

Both entry points are CPU-bound. For untrusted input, pass `max_runs` and `max_tasks` (and, from 0.5, `max_index_cells=5_000_000` for caller-supplied calendars), run the call off the request thread with a wall-clock timeout, and catch the errors. From 0.5, `deadline=` also stops an overrunning simulation.

```python
from trueppm_scheduler import InvalidScheduleInput, SchedulerError, SimulationCapExceeded

try:
    monte_carlo(project, runs=1_000, max_runs=10_000, max_tasks=2_000)
except SimulationCapExceeded:
    ...  # too big: refuse the request
except (InvalidScheduleInput, SchedulerError) as error:
    print(error)  # bad input, or a dependency cycle
```

Every documented exception subclasses `SchedulerError`, which subclasses `ValueError`. Concurrent calls in one process are safe. Do not mutate a shared `Calendar` while another thread schedules against it; build a new one.

See [errors and limits](https://docs.trueppm.com/embedding/scheduler-reference/#errors-and-input-limits) for every cap.

## Stability, versions and upgrading

The public API is the `__all__` of the top-level `trueppm_scheduler` package; the rest may change without notice. The package is beta (`Development Status :: 4 - Beta`), so the API may change before 1.0. Pin an exact version:

```
trueppm-scheduler==0.5.0a3
```

A bare `pip install` takes the newest final release (0.4.0); pre-releases need `--pre` or an exact pin. A fixed `seed` reproduces a forecast only on the same numpy and `trueppm-scheduler` versions. [API stability](https://docs.trueppm.com/embedding/scheduler-reference/#api-stability-and-versioning), [upgrading from 0.4](https://docs.trueppm.com/embedding/upgrade-from-0-4/), [changelog](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md), [conformance and verification](https://docs.trueppm.com/architecture/scheduler-conformance/), [roadmap](https://docs.trueppm.com/overview/roadmap/).

## Performance

On `main` (0.5), on an Apple M5 Pro, `schedule()` on a 5,000-task chain took under 50 ms. These are measurements, not guarantees: [method and full results](https://docs.trueppm.com/embedding/scheduler-performance/).

| Tasks (chain) | 1,000 | 5,000 |
|---|--:|--:|
| `schedule()`, ms | 8.89 | 47.26 |

## Help

**A date looks wrong?** Run `derive_value()` on it, then follow [troubleshooting](https://docs.trueppm.com/embedding/scheduler-guide/#troubleshooting) and [how to report a wrong date](https://docs.trueppm.com/embedding/scheduler-guide/#how-to-report-a-wrong-date).

**Found a vulnerability?** Report it privately, not in a public issue: **security@trueppm.com** or a confidential GitLab issue. See [`SECURITY.md`](https://gitlab.com/trueppm/trueppm/-/blob/main/SECURITY.md).

**License:** Apache 2.0.
