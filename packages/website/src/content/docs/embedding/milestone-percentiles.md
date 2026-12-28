---
title: "Forecast milestone percentiles"
description: "Get P50, P80 and P95 dates for individual milestones from one Monte Carlo run."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

From 0.5, `monte_carlo()` will take an opt-in `targets` argument. It defaults to
off, so a call without it returns what it does today at the same cost, and it
draws nothing from the random stream, so seeded P50/P80/P95 and the tornado
ranking do not move when you turn it on.

```python
from datetime import date, timedelta
from trueppm_scheduler import Dependency, DependencyType, Project, Task, monte_carlo

project = Project(
    id="p-1", name="My Project", start_date=date(2026, 1, 5),
    tasks=[
        Task(id="t-1", name="Design", duration=timedelta(days=5),
             optimistic_duration=timedelta(days=4),
             most_likely_duration=timedelta(days=5),
             pessimistic_duration=timedelta(days=10)),
        Task(id="t-2", name="Build", duration=timedelta(days=10),
             optimistic_duration=timedelta(days=8),
             most_likely_duration=timedelta(days=10),
             pessimistic_duration=timedelta(days=20)),
    ],
    dependencies=[Dependency(predecessor_id="t-1", successor_id="t-2",
                             dep_type=DependencyType.FS)],
)

result = monte_carlo(project, runs=10_000, seed=42, targets=["t-1"])
design = result.targets["t-1"]               # a TargetForecast
design.p80                                   # the P80 on that one milestone
design.percentiles[95].date                  # the same mapping, by level
```

`targets` names up to `MC_TARGET_CAP` (50) task ids. Each comes back on
`result.targets` as a `TargetForecast` (`task_id`, `percentiles`, `distribution`),
read from the same per-run finishes the project finish is the maximum of. So at
every level a target is never later than the project. Where a target's own reading
would be shown later than the project's (a start-of-day milestone on the Monday,
the project at the end of the Friday before it), it takes the project's, and that
level can then sit ahead of the target's own `distribution`. With mixed calendars
the day it takes can be one the target's own week does not work. A completed target
reports its recorded finish at every level. A task on its own calendar is read through its
own working week ([#4135](https://gitlab.com/trueppm/trueppm/-/issues/4135)).

`percentiles` is the extensible `dict[int, Percentile]` mapping, the same form as
`MonteCarloResult.percentiles` ([#4514](https://gitlab.com/trueppm/trueppm/-/issues/4514)),
so a further level is a key rather than a new field. `p50`, `p80` and `p95` are
convenience properties over it.
