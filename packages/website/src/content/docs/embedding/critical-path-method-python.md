---
title: "Critical path method in Python"
description: "Compute early and late dates, total float and the critical path in Python with trueppm-scheduler."
---

The critical path method (CPM) takes tasks, durations and dependencies and
computes, for each task, the earliest and latest dates it can start and finish.
The difference between them is the task's total float: how many working days it
can slip before the project finish moves. Tasks with no float form the critical
path. From 0.5, a `planned_finish` deadline will also bound total float, which
can then be negative.

[`trueppm-scheduler`](https://pypi.org/project/trueppm-scheduler/) is an Apache
2.0 Python library that runs the forward and backward passes on a calendar of
working days.

```bash
pip install trueppm-scheduler
```

Requires Python 3.11 or later.

## Schedule a small project

Design comes first, Build and Docs run in parallel after it, and Release waits
for both.

```python
from datetime import date, timedelta
from trueppm_scheduler import Calendar, Dependency, Project, Task, schedule

tasks = [
    Task(id="design", name="Design", duration=timedelta(days=5)),
    Task(id="build", name="Build", duration=timedelta(days=10)),
    Task(id="docs", name="Docs", duration=timedelta(days=4)),
    Task(id="release", name="Release", duration=timedelta(days=2)),
]
dependencies = [
    Dependency(predecessor_id="design", successor_id="build"),
    Dependency(predecessor_id="design", successor_id="docs"),
    Dependency(predecessor_id="build", successor_id="release"),
    Dependency(predecessor_id="docs", successor_id="release"),
]
project = Project(
    id="p1",
    name="Release 1.0",
    start_date=date(2026, 1, 5),  # a Monday
    tasks=tasks,
    dependencies=dependencies,
    calendar=Calendar(),  # Monday to Friday, no holidays
)

result = schedule(project)
print(f"finish {result.project_finish}, critical path {result.critical_path}")
for t in sorted(result.tasks, key=lambda t: (t.early_start, t.id)):
    print(
        f"{t.name:8} ES {t.early_start}  EF {t.early_finish}  "
        f"LS {t.late_start}  LF {t.late_finish}  float {t.total_float.days}"
    )
```

```text
finish 2026-01-27, critical path ['design', 'build', 'release']
Design   ES 2026-01-05  EF 2026-01-09  LS 2026-01-05  LF 2026-01-09  float 0
Build    ES 2026-01-12  EF 2026-01-23  LS 2026-01-12  LF 2026-01-23  float 0
Docs     ES 2026-01-12  EF 2026-01-15  LS 2026-01-20  LF 2026-01-23  float 6
Release  ES 2026-01-26  EF 2026-01-27  LS 2026-01-26  LF 2026-01-27  float 0
```

Durations count working days, so the ten days of Build span two weekends'
worth of calendar. Docs can slip six working days without moving the finish.
`critical_path` lists every critical task in dependency order; when a network
has two equally long chains, it holds the tasks of both.

## Holidays, other dependency types and lag

`Calendar` takes non-working date ranges, and `Dependency` takes one of four
types (`FS`, the default, `SS`, `FF` and `SF`) with a lag. Lag counts calendar
days, then the date it lands on moves forward to the next working day.

```python
from trueppm_scheduler import DateRange, DependencyType

overlapped = Project(
    id="p2",
    name="Overlapped",
    start_date=date(2026, 1, 5),
    tasks=tasks,
    dependencies=[
        Dependency(predecessor_id="design", successor_id="build"),
        Dependency(
            predecessor_id="build",
            successor_id="docs",
            dep_type=DependencyType.SS,
            lag=timedelta(days=2),
        ),
        Dependency(predecessor_id="build", successor_id="release"),
        Dependency(predecessor_id="docs", successor_id="release"),
    ],
    calendar=Calendar(exceptions=[DateRange(start=date(2026, 1, 19), end=date(2026, 1, 19))]),
)
second = schedule(overlapped)
docs = next(t for t in second.tasks if t.id == "docs")
print(f"finish {second.project_finish}, Docs {docs.early_start} to {docs.early_finish}")
```

```text
finish 2026-01-28, Docs 2026-01-14 to 2026-01-20
```

## A cycle is an error

A dependency loop has no schedule. `schedule()` raises, and `cycle` holds the ids
of the tasks in the loop.

```python
from trueppm_scheduler import CyclicDependencyError

loop = Project(
    id="p3",
    name="Loop",
    start_date=date(2026, 1, 5),
    tasks=tasks[:2],
    dependencies=[
        Dependency(predecessor_id="design", successor_id="build"),
        Dependency(predecessor_id="build", successor_id="design"),
    ],
)
try:
    schedule(loop)
except CyclicDependencyError as error:
    print("cycle through", " and ".join(sorted(set(error.cycle))))
```

```text
cycle through build and design
```

## What this does not do

`schedule()` does not level resources: two parallel tasks are scheduled in
parallel even if one person has to do both. It works in whole days. The only
date constraint it takes is start no earlier than (`planned_start`). The full
list of modeling rules is in
[Scheduler Conventions](/features/scheduler-conventions/).

## Next

- A CPM finish assumes every task takes exactly its duration. To put a
  probability on a date, run a
  [Monte Carlo schedule risk analysis](/embedding/monte-carlo-schedule-risk-python/).
- To estimate durations from three points, see
  [PERT estimates in Python](/embedding/pert-estimate-python/).
- Run the examples in your browser from the
  [notebooks](/embedding/notebooks/).
- [Scheduler library guide](/embedding/scheduler-guide/)
