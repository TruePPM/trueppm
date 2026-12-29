---
title: "Monte Carlo schedule risk in Python"
description: "Turn three-point task estimates into P50, P80 and P95 completion dates in Python with trueppm-scheduler."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The code on this page runs on the latest stable release, 0.4.0, and on the 0.5
line on `main`, but the simulated numbers differ: 0.5 will draw its random
numbers differently. The outputs shown are from `main`. On 0.4.0 the same code
prints P50 2026-01-30, P80 2026-02-03 and P95 2026-02-04, 78% for the target
date, and a ranking of `api` 0.63, `design` 0.43, `ui` 0.42.
:::

A critical path calculation gives one finish date, and it assumes every task
takes exactly its estimate. A Monte Carlo schedule risk analysis draws each
uncertain duration at random, schedules the project, repeats that many times and
reports how the finish dates are spread.
[`trueppm-scheduler`](https://pypi.org/project/trueppm-scheduler/) does this with
`numpy`.

```bash
pip install trueppm-scheduler
```

Requires Python 3.11 or later.

## Run a simulation

Give a task that carries risk all three of `optimistic_duration`,
`most_likely_duration` and `pessimistic_duration`. A task without them keeps its
`duration` in every run. Here two parallel tasks, API and UI, both have to finish
before Release.

```python
from datetime import date, timedelta
from trueppm_scheduler import Dependency, Project, Task, monte_carlo, schedule


def estimate(task_id, name, optimistic, most_likely, pessimistic):
    return Task(
        id=task_id,
        name=name,
        duration=timedelta(days=most_likely),
        optimistic_duration=timedelta(days=optimistic),
        most_likely_duration=timedelta(days=most_likely),
        pessimistic_duration=timedelta(days=pessimistic),
    )


project = Project(
    id="p1",
    name="Release 1.0",
    start_date=date(2026, 1, 5),
    tasks=[
        estimate("design", "Design", 4, 5, 10),
        estimate("api", "API", 8, 10, 20),
        estimate("ui", "UI", 7, 10, 18),
        Task(id="release", name="Release", duration=timedelta(days=2)),
    ],
    dependencies=[
        Dependency(predecessor_id="design", successor_id="api"),
        Dependency(predecessor_id="design", successor_id="ui"),
        Dependency(predecessor_id="api", successor_id="release"),
        Dependency(predecessor_id="ui", successor_id="release"),
    ],
)

forecast = monte_carlo(project, runs=10_000, seed=42)
print(f"CPM finish: {schedule(project).project_finish}")
print(f"P50 {forecast.p50}, P80 {forecast.p80}, P95 {forecast.p95}")
```

```text
CPM finish: 2026-01-27
P50 2026-01-30, P80 2026-02-03, P95 2026-02-05
```

The CPM finish is earlier than the median run. Release starts only when the
slower of API and UI is done, so either one running long delays it.

`P80` is the date by which 80% of the runs had finished. It describes the model
you gave it: it is only as good as the three estimates, and it includes no risk
you did not put into them.

## Ask about a particular date

`distribution` holds the finish date of every run, sorted.

```python
target = date(2026, 2, 2)
on_time = sum(finish <= target for finish in forecast.distribution) / forecast.runs
print(f"{on_time:.0%} of runs finish by {target}")
```

```text
71% of runs finish by 2026-02-02
```

## Find the task that drives the spread

`sensitivity` ranks tasks by how strongly their sampled duration moves with the
project finish.

```python
for row in forecast.sensitivity:
    print(f"{row.task_id:8} {row.index:.2f}")
```

```text
api      0.57
ui       0.48
design   0.44
```

## Reproducibility and limits

- A fixed `seed` returns the same result on the same versions of
  `trueppm-scheduler` and `numpy`. A different release can produce different
  percentiles from the same seed, so pin both.
- Three-point estimates are drawn independently for each task. You cannot tell
  the library that two of them tend to run long together, for example because one
  team does both.
- `schedule()` and `monte_carlo()` do not level resources.
- For input you did not write yourself, pass `max_runs` and `max_tasks`; see
  [errors and input limits](/embedding/scheduler-reference/#errors-and-input-limits).

The sampling distribution and how percentiles are read are described in
[the Monte Carlo method](/features/monte-carlo-method/).

## Next

- [PERT estimates in Python](/embedding/pert-estimate-python/)
- [Critical path method in Python](/embedding/critical-path-method-python/)
- Run the examples in your browser from the
  [notebooks](/embedding/notebooks/).
