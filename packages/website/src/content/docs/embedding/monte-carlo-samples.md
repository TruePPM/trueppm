---
title: "Keep the per-run samples"
description: "Get the per-run duration and early-finish matrices behind Monte Carlo percentiles."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

From 0.5, `monte_carlo(project, return_samples=True)` will also hand back the
matrices behind the percentiles, as a `MonteCarloSamples` on `result.samples`:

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

result = monte_carlo(project, runs=2_000, seed=42, return_samples=True)
samples = result.samples
column = samples.task_ids.index("t-2")
durations = samples.durations[:, column]  # float32 days, one per run
finishes = [date.fromordinal(int(x)) for x in samples.early_finish[:, column]]
```

Both matrices are `(runs, n_tasks)` and cost `runs x n_tasks x 4 bytes x 2`
(80 MB for 1,000 tasks x 10,000 runs) on top of the run itself. Above
50,000,000 cells the call raises `SimulationCapExceeded`; the default path is
unaffected.
