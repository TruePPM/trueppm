---
title: "PERT estimates in Python"
description: "Compute PERT expected durations and standard deviations in Python, and simulate three-point estimates with trueppm-scheduler."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The code on this page runs on the latest stable release, 0.4.0, and on the 0.5
line on `main`, but the simulated numbers differ: 0.5 will draw its random
numbers differently. The outputs shown are from `main`. On 0.4.0 the simulation
line prints P50 2026-02-06, P80 2026-02-11 and P95 2026-02-13.
:::

A PERT estimate replaces one guess with three: optimistic (O), most likely (M)
and pessimistic (P). The classic formulas are

- expected duration: (O + 4M + P) / 6
- standard deviation: (P - O) / 6

## The formulas in plain Python

No library is needed for one task.

```python
def pert(optimistic, most_likely, pessimistic):
    """Return the PERT mean and standard deviation."""
    mean = (optimistic + 4 * most_likely + pessimistic) / 6
    deviation = (pessimistic - optimistic) / 6
    return mean, deviation


estimates = {"Design": (4, 5, 10), "Build": (8, 10, 24), "Test": (3, 5, 13)}
for name, points in estimates.items():
    mean, deviation = pert(*points)
    print(f"{name:7} mean {mean:.2f} days, deviation {deviation:.2f}")
```

```text
Design  mean 5.67 days, deviation 1.00
Build   mean 12.00 days, deviation 2.67
Test    mean 6.00 days, deviation 1.67
```

## A schedule needs more than the sum

The formulas describe one task. A project has dependencies, parallel paths and a
working calendar, and
[`trueppm-scheduler`](https://pypi.org/project/trueppm-scheduler/) handles those.

```bash
pip install trueppm-scheduler
```

Its two entry points treat the three points differently:

- `schedule()` computes the critical path from `duration` only. It does not read
  the three-point fields and it does not compute a PERT mean for you.
- `monte_carlo()` samples each estimated task from a Beta distribution between O
  and P, fitted to the PERT mean and standard deviation above.

This example continues from the block above. To get a PERT-mean schedule, put the
rounded mean into `duration` yourself; the library takes whole days.

```python
from datetime import date, timedelta
from trueppm_scheduler import Dependency, Project, Task, monte_carlo, schedule

tasks = [
    Task(
        id=name,
        name=name,
        duration=timedelta(days=round(pert(o, m, p)[0])),
        optimistic_duration=timedelta(days=o),
        most_likely_duration=timedelta(days=m),
        pessimistic_duration=timedelta(days=p),
    )
    for name, (o, m, p) in estimates.items()
]
project = Project(
    id="p1",
    name="Three-point",
    start_date=date(2026, 1, 5),
    tasks=tasks,
    dependencies=[
        Dependency(predecessor_id="Design", successor_id="Build"),
        Dependency(predecessor_id="Build", successor_id="Test"),
    ],
)

print(f"PERT-mean CPM finish: {schedule(project).project_finish}")
forecast = monte_carlo(project, runs=10_000, seed=42)
print(f"P50 {forecast.p50}, P80 {forecast.p80}, P95 {forecast.p95}")
```

```text
PERT-mean CPM finish: 2026-02-05
P50 2026-02-09, P80 2026-02-11, P95 2026-02-16
```

## Which Beta-PERT this is

The fit uses the classic mean and standard deviation. It is not the Beta-PERT
with lambda = 4 found in Vose's work and in some risk tools: the two share the
mean but not the spread, so their percentiles differ. See
[the Monte Carlo method](/features/monte-carlo-method/).

## Next

- [Monte Carlo schedule risk in Python](/embedding/monte-carlo-schedule-risk-python/)
- [Critical path method in Python](/embedding/critical-path-method-python/)
- Run the examples in your browser from the
  [notebooks](/embedding/notebooks/).
