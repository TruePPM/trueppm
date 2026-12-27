---
title: "Export the schedule graph"
description: "Flatten a schedule into plain nodes and edges that any renderer can draw."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

> **Ships in 0.5.** `to_graph()` and the graph types below are not in 0.4.0; this
> section describes `main`.

From 0.5, `to_graph()` will flatten a schedule into plain nodes and edges (early/late dates,
total float, a critical flag, and each link's type, lag and `is_driving` flag)
that any renderer can draw. It is a pure read of the result: no new scheduling
math, no graph library, and the same schedule always serializes to the same JSON.

```python
from datetime import date, timedelta
from trueppm_scheduler import Dependency, DependencyType, Project, Task, GraphExport, schedule, to_graph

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

result = schedule(project)
graph = to_graph(result, project)
for n in graph.nodes:
    print(n.id, n.early_start, n.total_float_days, n.is_critical)
for e in graph.edges:
    print(e.predecessor_id, e.dep_type, e.successor_id, e.lag_days, e.is_driving)
assert GraphExport.from_json(graph.to_json()) == graph   # lossless round trip
```

`graph.nodes` holds `GraphNode` objects and `graph.edges` holds `GraphEdge` objects.
`GRAPH_FORMAT_VERSION` versions the dict/JSON shape; the key set (and the
three-field `DrivingEdge` that feeds `is_driving`) is frozen under it, and
`from_dict` refuses another version. A cyclic graph, an edge naming a task that
is not a node, or a result that does not match the project raises
(`CyclicDependencyError` or `InvalidScheduleInput`, naming the ids); a partial
graph is never returned.

A result "matches" when its project id and its task ids equal the project's and
every driving edge in it is still a dependency of the project. The result keeps no
copy of the rest of the project, so a changed lag, duration, calendar, start date,
data date or progress, or a non-driving link added,
removed or retyped after scheduling, is not detected, and the export then shows the old run's dates: re-run `schedule()` after
editing a project. Loading is bounded too: `from_dict` and `from_json` refuse more
than `MAX_DEPENDENCIES` nodes or edges, deeply nested or duplicate-key JSON, a
`format_version` that is not the integer `1`, and keys the format does not define.
Node and edge order, a node whose `early_start` follows its `early_finish`, and a
`project_start` after `project_finish` are accepted: the loader checks structure,
not schedule plausibility.
