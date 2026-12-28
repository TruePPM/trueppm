---
title: "Forecast cost percentiles"
description: "Price each Monte Carlo run with a cost model to get cost percentiles."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

From 0.5, `monte_carlo()` will take an opt-in `cost` argument, a `CostModel`
(`assignments`, `actual_to_date`, `hours_per_day`) holding one `CostAssignment`
(`task_id`, `resource_id`, `rate`, `units`) per person on a task. Each run is priced
as `actual_to_date` plus every open task's remaining working days in that run x
`hours_per_day` x `units` x `rate`, read from the same sampled durations the run's
dates came from, so the cost and date percentiles describe one set of simulated
schedules. Pricing draws nothing from the random stream: the dates are the same
with or without it. A velocity task (shared team capacity, ADR-1412) is the
exception to "remaining days": its span includes time spent waiting for capacity
other stories hold, so it is priced by the capacity it claims, each sprint's claimed
points over that sprint's velocity x `sprint_length_days`. `CostModel.validate(project)`
runs the same checks `monte_carlo(cost=...)` does, so a caller can drop a refused
cost model before simulating instead of after. `rate`, `units` and `hours_per_day` must each be a number from 0 to 1e12, so a product of them cannot overflow into NaN percentiles; `actual_to_date`, which is only added, must be finite and non-negative.

```python
from datetime import date, timedelta
from trueppm_scheduler import Dependency, DependencyType, Project, Task, CostAssignment, CostModel, monte_carlo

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

model = CostModel(
    actual_to_date=1_200.0,
    assignments=[CostAssignment(task_id="t-2", resource_id="ana", rate=90.0)],
)
result = monte_carlo(project, runs=5_000, seed=42, cost=model)
result.cost.p80          # 80% of simulated schedules cost at or below this
result.cost.computable   # False when any assignee has rate=None
```

The result is a `CostForecast` (`computable`, `missing_rate_count`,
`actual_to_date`, `percentiles`) on `result.cost`. When any assignee's `rate` is
`None` it is not computable: `percentiles` is empty and `missing_rate_count` says how
many distinct `resource_id`s lacked a rate, because pricing the rest would understate
every level. Completed tasks are not priced (their cost is in `actual_to_date`), and
the caller decides what to leave out, such as non-human resources
([#4809](https://gitlab.com/trueppm/trueppm/-/issues/4809)).
