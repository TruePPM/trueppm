---
title: "CPM Scheduler"
description: "Forward/backward pass, lead/lag on every link, Monte Carlo simulation, and auto-scheduling."
documentedFor: "0.5"
---

**This page is for Python developers** who want to use TruePPM's scheduling math in their own code — an end user never installs anything here; it's what runs behind the scenes on the Schedule view and the Monte Carlo forecast. The scheduling engine ships independently as [`trueppm-scheduler`](https://pypi.org/project/trueppm-scheduler/) on PyPI, with no dependency on the rest of TruePPM.

```bash
pip install trueppm-scheduler
```

Every modeling convention the engine commits to — lag units, the constraint set, the
sampling distribution, float definitions, progress rules — is listed on one page,
with where each differs from MS Project and Primavera P6:
[Scheduler Conventions](/features/scheduler-conventions/).

## Interactive notebooks

[Scheduler notebooks](/embedding/notebooks/) has links to open each one in Colab or nbviewer.

| Notebook | Contents |
|----------|----------|
| [`01-cpm-quickstart.ipynb`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/01-cpm-quickstart.ipynb) | Project definition, CPM run, per-task float table, custom calendar, SS dependency, cycle detection, JSON round-trip |
| [`02-monte-carlo.ipynb`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/02-monte-carlo.ipynb) | PERT three-point estimates, Monte Carlo run, P50/P80/P95 output, matplotlib histogram, scenario comparison |
| [`03-calendar-aware.ipynb`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/03-calendar-aware.ipynb) | Mon–Sat weeks, public holiday exceptions, multi-week shutdown blocks, calendar-day lag snapped to working days, JSON round-trip |
| [`04-performance-bench.ipynb`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/04-performance-bench.ipynb) | Full-recompute timing on a 500-task chain, determinism check, local bench |

```bash
# Run locally (from repo root)
pip install -e "packages/scheduler[dev]" matplotlib
jupyter notebook packages/scheduler/notebooks/
```

## Critical Path Method

`schedule()` performs a forward pass, backward pass, float calculation, and critical-path identification on a directed acyclic graph of tasks and dependencies.

### Dependency types

| Code | Name | Constraint |
|------|------|-----------|
| `FS` | Finish-to-Start | Successor starts after predecessor finishes (+ lag) |
| `SS` | Start-to-Start | Successor starts after predecessor starts (+ lag) |
| `FF` | Finish-to-Finish | Successor finishes after predecessor finishes (+ lag) |
| `SF` | Start-to-Finish | Successor finishes after predecessor starts (+ lag) |

Negative lag (lead) is supported on every type.

Each diagram below shows the predecessor (A) above the successor (B), with time running left to right. Each task is one bar whose start and finish ends belong to the task, and the arrow runs from the end of A that the link constrains to the end of B it drives. Lag and lead count calendar days; see [Lag is in calendar days](#lag-is-in-calendar-days-durations-are-in-working-days).

#### FS · Finish-to-Start

B can start once A has finished. This is the default link.

```mermaid
%%{init: {"block": {"padding": 3}}}%%
block-beta
    columns 1
    block:a
        columns 10
        aT["FS, no lag"]:10
        space:10
        space:1 aAs["start"]:1 aAm["A"]:2 aAf["finish"]:1 space:4 space:1
        space:10
        space:10
        space:1 space:4 aBs["start"]:1 aBm["B"]:2 aBf["finish"]:1 space:1
        space:10
    end
    block:b
        columns 10
        bT["FS + 2d lag (calendar days)"]:10
        space:10
        space:1 bAs["start"]:1 bAm["A"]:1 bAf["finish"]:1 space:5 space:1
        space:10
        space:10
        space:1 space:5 bBs["start"]:1 bBm["B"]:1 bBf["finish"]:1 space:1
        space:10
    end
    block:c
        columns 10
        cT["FS - 2d lead (calendar days)"]:10
        space:10
        space:1 cAs["start"]:1 cAm["A"]:3 cAf["finish"]:1 space:3 space:1
        space:10
        space:10
        space:1 space:3 cBs["start"]:1 cBm["B"]:3 cBf["finish"]:1 space:1
        space:10
    end

    aAf --> aBs
    bAf -- "lag 2d" --> bBs
    cAf -- "lead 2d" --> cBs

    classDef pt fill:#ffffff,stroke:#8a8378,color:#141413
    classDef ttl fill:#fafaf7,stroke:#c8c4b6,color:#141413
    classDef ta fill:#f6ebe4,stroke:#c98a6a,stroke-width:1.5px,color:#141413
    classDef tb fill:#e8eee6,stroke:#7da07a,stroke-width:1.5px,color:#141413
    class aAs,aAf,aBs,aBf,bAs,bAf,bBs,bBf,cAs,cAf,cBs,cBf pt
    class aAm,bAm,cAm ta
    class aBm,bBm,cBm tb
    class aT,bT,cT ttl
    style a fill:#fafaf7,stroke:#c8c4b6,color:#141413
    style b fill:#fafaf7,stroke:#c8c4b6,color:#141413
    style c fill:#fafaf7,stroke:#c8c4b6,color:#141413
```

A lag leaves a gap between A's finish and B's start; a lead pulls B's start back so the two bars overlap. A lead never snaps backward, so a weekend can absorb a short one.

#### SS · Start-to-Start

B can start once A has started, so the two tasks run in parallel.

```mermaid
%%{init: {"block": {"padding": 3}}}%%
block-beta
    columns 1
    block:a
        columns 10
        aT["SS, no lag"]:10
        space:10
        space:1 aAs["start"]:1 aAm["A"]:6 aAf["finish"]:1 space:1
        space:10
        space:10
        space:1 aBs["start"]:1 aBm["B"]:3 aBf["finish"]:1 space:3 space:1
        space:10
    end
    block:b
        columns 10
        bT["SS + 2d lag (calendar days)"]:10
        space:10
        space:1 bAs["start"]:1 bAm["A"]:6 bAf["finish"]:1 space:1
        space:10
        space:10
        space:1 space:2 bBs["start"]:1 bBm["B"]:4 bBf["finish"]:1 space:1
        space:10
    end

    aAs --> aBs
    bAs -- "lag 2d" --> bBs

    classDef pt fill:#ffffff,stroke:#8a8378,color:#141413
    classDef ttl fill:#fafaf7,stroke:#c8c4b6,color:#141413
    classDef ta fill:#f6ebe4,stroke:#c98a6a,stroke-width:1.5px,color:#141413
    classDef tb fill:#e8eee6,stroke:#7da07a,stroke-width:1.5px,color:#141413
    class aAs,aAf,aBs,aBf,bAs,bAf,bBs,bBf pt
    class aAm,bAm ta
    class aBm,bBm tb
    class aT,bT ttl
    style a fill:#fafaf7,stroke:#c8c4b6,color:#141413
    style b fill:#fafaf7,stroke:#c8c4b6,color:#141413
```

With a lag, B starts a set number of calendar days after A starts.

#### FF · Finish-to-Finish

B can finish once A has finished, so both tasks end together.

```mermaid
%%{init: {"block": {"padding": 3}}}%%
block-beta
    columns 1
    block:a
        columns 10
        aT["FF, no lag"]:10
        space:10
        space:1 aAs["start"]:1 aAm["A"]:6 aAf["finish"]:1 space:1
        space:10
        space:10
        space:1 space:3 aBs["start"]:1 aBm["B"]:3 aBf["finish"]:1 space:1
        space:10
    end
    block:b
        columns 10
        bT["FF + 2d lag (calendar days)"]:10
        space:10
        space:1 bAs["start"]:1 bAm["A"]:4 bAf["finish"]:1 space:2 space:1
        space:10
        space:10
        space:1 space:3 bBs["start"]:1 bBm["B"]:3 bBf["finish"]:1 space:1
        space:10
    end

    aAf --> aBf
    bAf -- "lag 2d" --> bBf

    classDef pt fill:#ffffff,stroke:#8a8378,color:#141413
    classDef ttl fill:#fafaf7,stroke:#c8c4b6,color:#141413
    classDef ta fill:#f6ebe4,stroke:#c98a6a,stroke-width:1.5px,color:#141413
    classDef tb fill:#e8eee6,stroke:#7da07a,stroke-width:1.5px,color:#141413
    class aAs,aAf,aBs,aBf,bAs,bAf,bBs,bBf pt
    class aAm,bAm ta
    class aBm,bBm tb
    class aT,bT ttl
    style a fill:#fafaf7,stroke:#c8c4b6,color:#141413
    style b fill:#fafaf7,stroke:#c8c4b6,color:#141413
```

With a lag, B finishes a set number of calendar days after A finishes. B stays contiguous and right-aligned on that finish.

#### SF · Start-to-Finish

B can finish once A has started, so B sits before A.

```mermaid
%%{init: {"block": {"padding": 3}}}%%
block-beta
    columns 1
    block:a
        columns 10
        aT["SF, no lag"]:10
        space:10
        space:1 space:4 aAs["start"]:1 aAm["A"]:2 aAf["finish"]:1 space:1
        space:10
        space:10
        space:1 aBs["start"]:1 aBm["B"]:2 aBf["finish"]:1 space:4 space:1
        space:10
    end

    aAs --> aBf

    classDef pt fill:#ffffff,stroke:#8a8378,color:#141413
    classDef ttl fill:#fafaf7,stroke:#c8c4b6,color:#141413
    classDef ta fill:#f6ebe4,stroke:#c98a6a,stroke-width:1.5px,color:#141413
    classDef tb fill:#e8eee6,stroke:#7da07a,stroke-width:1.5px,color:#141413
    class aAs,aAf,aBs,aBf pt
    class aAm ta
    class aBm tb
    class aT ttl
    style a fill:#fafaf7,stroke:#c8c4b6,color:#141413
```

With no lag, B ends the working day before A starts. The rule below also covers a positive lag.

`FF` and `SF` constrain the successor's **finish**, and a finish is the *end* of
its last working day. An `SF` link with zero lag therefore lets the successor
finish at the *start* of the predecessor's first day, which puts the
successor's last working day on the working day **before** the predecessor
starts. This is the MS Project and Primavera P6 reading, and it is the same for
a task predecessor and a milestone predecessor. A positive lag counts from the
predecessor's start itself, not from that earlier working day, so a weekend just
before the start does not absorb it: a predecessor starting Monday with `SF+2d`
finishes its successor on Tuesday, as MS Project does. A milestone held by a
floor on a Monday is the one exception: it links from Saturday 00:00, the
earliest midnight at the same working-time point, so a positive lag out of it
counts from that Saturday and `SF+2d` finishes its successor on Monday
([Scheduler conventions](/features/scheduler-conventions/), #5094).

#### Lag is in calendar days, durations are in working days

The two inputs are counted in different units, which is the single most common
source of surprise in the engine:

| Input | Unit |
|-------|------|
| `Task.duration` (and each PERT estimate) | **Working days** — weekends and `Calendar.exceptions` are skipped |
| `Dependency.lag` | **Calendar days** — applied as elapsed time; only the *resulting date* is then snapped to the successor's next working day |

A 5-working-day task starting Monday finishes Friday. But a 2-day FS lag after a
Friday finish does not buy two working days of wait, because the weekend absorbs
it — the successor still starts Monday:

| FS `lag` after a Friday finish | Successor starts | Working days of delay |
|---|---|---|
| `0d` | Mon | 1 |
| `1d` | Mon | 1 |
| `2d` | Mon | 1 |
| `3d` | Tue | 2 |
| `4d` | Wed | 3 |

To express a wait of *n* working days, either size the lag against the calendar
the successor lands on, or model the wait as a zero-resource task — durations are
working-day counted, so that path is calendar-aware end to end.

Negative lag (a lead) follows the same rule and also snaps **forward**, never
backward, to the next working day. A lead that pulls the candidate date into a
weekend does not borrow the working day before it — it lands on the working day
after:

| FS `lag` after a Friday finish | Successor starts |
|---|---|
| `-7d` | Mon 01-05 (candidate is Sat 01-03, which snaps forward — **not** Fri 01-02) |

:::note
Whether lag *should* be working-day counted — MS Project's default duration-unit
lag, with `ed` as the elapsed-day opt-in — is an open engine-semantics question
tracked in [#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535). Today's
behavior is calendar-day lag, as described above.
:::

### Input fields

Every exported dataclass takes keyword arguments only. A field marked "output" is overwritten by `schedule()`; an input value there is ignored.

**`Project`**

| Field | Type | Unit | Default | Meaning |
|---|---|---|---|---|
| `id`, `name` | `str` | | required | Identifier and display name |
| `start_date` | `date` | | required | The date the schedule is anchored to when there is no `status_date` |
| `tasks` | `list[Task]` | | `[]` | The tasks to schedule |
| `dependencies` | `list[Dependency]` | | `[]` | Precedence links between the tasks |
| `calendar` | `Calendar` | | a default calendar | The project-wide working calendar |
| `status_date` | `date \| None` | | `None` | The data date. Completed work is held fixed and remaining work is scheduled no earlier than this date. The engine never reads the clock, so resolve a null date to today before calling |
| `calendars` | `dict[str, Calendar] \| None` | | `None` | Registry of calendars that tasks opt into through `calendar_id`. When it is non-empty, a `calendar_id` with no entry is refused |
| `velocity_samples` | `list[float] \| None` | story points per closed sprint | `None` | The team's throughput history, sampled by scrum tasks in Monte Carlo |
| `sprint_length_days` | `int \| None` | working days of `calendar` | `None` | Sprint cadence; a positive integer. Needed, with `velocity_samples`, for a velocity forecast |
| `children_map` | `dict[str, list[str]] \| None` | | `None` | Summary task id to the ids of its direct children. Set it only on an un-expanded graph |

**`Task`**

| Field | Type | Unit | Default | Meaning |
|---|---|---|---|---|
| `id`, `name` | `str` | | required | Identifier (unique within the project) and display name |
| `duration` | `timedelta` | whole working days | required | The work estimate; a sub-day value is refused. For an in-progress task only the remaining share is scheduled |
| `percent_complete` | `float` | percent, 0 to 100 | `0.0` | Progress; a value outside the range is refused, not clamped |
| `planned_start` | `date \| None` | | `None` | A start-no-earlier-than floor |
| `planned_finish` | `date \| None` | | `None` | Ships in 0.5: a deadline. It moves no date; late dates and float are measured against it. Accepted and ignored in 0.4. See [Constraints](/features/scheduler-conventions/#constraints) |
| `actual_start`, `actual_finish` | `date \| None` | | `None` | Recorded dates. A task with an `actual_finish` is complete and pinned to its recorded dates |
| `calendar_id` | `str \| None` | | `None` | The key of a calendar in `Project.calendars` for this task's durations |
| `optimistic_duration`, `most_likely_duration`, `pessimistic_duration` | `timedelta \| None` | working days | `None` | The three-point estimate that Monte Carlo samples |
| `delivery_mode` | `DeliveryMode \| None` | | `None` | `SCRUM` samples from the project's velocity using `story_points`; `None` is waterfall |
| `story_points` | `float \| None` | story points | `None` | Committed points of a `SCRUM` task |
| `zero_remaining` | `bool` | | `False` | An open task has no remaining work, though `duration` and `percent_complete` describe the work done. Used by what-if pull-ins; it does not complete the task |
| `live_day_end_on`, `live_link_on` | `date \| None` | | `None` | Hand-backs of the previous run's `early_finish` and `milestone_link_on`, read only on a completed milestone. See [the Django guide](/embedding/django/#1-translate-django-models-to-scheduler-data-classes) |
| `live_link_at_day_end` | `bool` | | `False` | Hand-back of the previous run's `milestone_link_at_day_end`, read together with `live_link_on` |
| `early_start`, `early_finish`, `late_start`, `late_finish`, `scheduled_start`, `total_float`, `free_float`, `is_critical`, `milestone_at_day_end`, `milestone_link_on`, `milestone_link_at_day_end` | | | | Output, described under [Output fields](#output-fields) |

**`Dependency`**

| Field | Type | Unit | Default | Meaning |
|---|---|---|---|---|
| `predecessor_id` | `str` | | required | The task that constrains the successor |
| `successor_id` | `str` | | required | The task being constrained |
| `dep_type` | `DependencyType` | | `FS` | `FS`, `SS`, `FF` or `SF` |
| `lag` | `timedelta` | **calendar days**, negative is a lead | zero | Applied as elapsed time from the predecessor's date, then the result snaps forward to a working day on the successor's calendar. A sub-day lag is refused |

### Output fields

| Field | Type | Description |
|-------|------|-------------|
| `early_start` | `date` | Start of the task's **remaining** work. For an in-progress task this is the data date (`status_date`), or a later `planned_start` or predecessor constraint, not the day work began |
| `scheduled_start` | `date` | Start of the task's **whole span**: `actual_start` when recorded; for in-progress work with no `actual_start`, the full duration backed off from `early_finish`; otherwise (not started or complete) `early_start`. Draw bars from this |
| `early_finish` | `date` | Finish of both the remaining work and the whole span |
| `late_start` | `date` | Latest start without delaying the project or, from 0.5, missing a deadline |
| `late_finish` | `date` | Latest finish without delaying the project or, from 0.5, missing a deadline |
| `total_float` | `timedelta` | Working days of slack before the task delays the project end. From 0.5, negative when a deadline cannot be met: the working days the task is behind |
| `free_float` | `timedelta` | Working days a task can slip without moving any live successor's early dates (see note) |
| `is_critical` | `bool` | `True` when `total_float <= timedelta(0)` and the task is not complete (a completed task keeps zero float but is never critical) |
| `milestone_link_on`, `milestone_link_at_day_end` | `date \| None`, `bool` | For a zero-duration milestone, the midnight its successors' links measure from, and whether it reads as the end of the day before. Persist both and hand them back once the milestone is complete |
| `milestone_at_day_end` | `bool` | For a zero-duration milestone, `True` when `early_finish` is the end of that day and `False` when it is the start of it. Do not diff two shown days as a slip |

On the result itself, `critical_path` lists every critical task id in lexicographic-topological order (a list of tasks, not one chain; it is empty when no task is critical), and `driving_edges` lists the dependencies that bind their successor or have zero relationship free float.

:::note[Ships in 0.5]
To draw a computed schedule without knowing the engine, `to_graph(result, project)` will return a rendering-neutral `GraphExport` of plain nodes (early/late dates, working-day total float, `is_critical`) and edges (`dep_type`, `lag_days`, `is_driving`). It carries a `format_version` (`GRAPH_FORMAT_VERSION`), serializes to deterministic JSON, and round-trips losslessly through `GraphExport.from_json`. See "Exporting the graph" in the [`trueppm-scheduler` README](https://pypi.org/project/trueppm-scheduler/).
:::

For example, a 10-day task that began on 2026-01-05 and is 25% complete, scheduled with a `status_date` of 2026-01-12, reports `early_start` 2026-01-12, `early_finish` 2026-01-21, and `scheduled_start` 2026-01-05. Drawing the bar from `early_start` would show 7.5 days of remaining work as the whole task.

:::note
`free_float`, `total_float`, and `is_critical` all account for **all four**
dependency types — an SS, FF, or SF successor pins a task's free float exactly as
an FS successor does. Four behaviors are worth knowing:

- **Completed successors are skipped.** A successor with an `actual_finish` is out
  of network logic (ADR-0136) and cannot bound its predecessor's slip, so it does
  not tighten free float.
- **A task with no live successor falls back to its total float.** There is
  nothing downstream for it to move, so its free float is its total float, or
  zero when a missed deadline makes total float negative.
- **A milestone successor is measured by the day it is shown on.** A milestone
  shown at the start of a working day may move to any midnight in the
  non-working time before that day without moving. For example,
  `A(4d) -FS+2d-> M` places `M` at Sunday midnight, shown on Monday, and a
  one-day slip of `A` only moves it to Monday midnight, so `A` has one day of
  free float. The exception is when a lag on one of `M`'s own links would carry
  that move further downstream. A milestone shown at the end of a day stays
  fixed: `A -FS+1d-> M` (shown on Friday) leaves `A` with no free float, because a
  one-day slip moves `M` to Monday.
- **A successor that started on a non-working day is measured from the next
  working day.** A recorded `actual_start` is kept as entered, even on a
  Saturday, and a Saturday start is the same point in working time as the
  Monday after it. A predecessor whose link only reaches the Friday before can
  slip to Monday without moving that successor's work, so it keeps that day of
  free float and is not reported as the successor's driving link
  ([#4332](https://gitlab.com/trueppm/trueppm/-/issues/4332)). The same holds
  through a milestone: how far a milestone may move before such a successor
  moves is measured from that Monday too, so the milestone's own predecessors
  keep the same free float
  ([#4345](https://gitlab.com/trueppm/trueppm/-/issues/4345)).
:::

### Which float answers which question

The two are easy to conflate and they support different decisions, so it is worth
naming them apart:

- **`total_float`** is how long the task can slip before **the project finish**
  moves. It is the number that defines the critical path: `is_critical` means
  `total_float <= 0` on a task that is not complete. A completed task also has zero
  float but is never critical. From 0.5 it will also count the days to a deadline,
  and go negative when the deadline cannot be met.
- **`free_float`** is how long it can slip before **its own successors** have to
  move. It is bounded by the nearest downstream early start, not by the project
  end.

`free_float <= total_float` holds whenever total float is not negative; behind a
missed deadline, free float is zero. With total float zero or more, they are
equal when the task has no live successor, or when every successor that bounds it
has no float of its own: in
an A → B chain where B is critical, A has both at zero, and a critical successor
that starts days after A leaves A with the same free and total float. They differ
when a bounding successor has float of its own: the slack is shared with that
successor, so A → C where C has six days of float gives A six days of total float
but none of free float, because C starts the moment A finishes. The gap between them is where the practical answer
lives: a task carrying eight days of total float and two of free float has eight
days of room in the plan overall, and can only take two of them before the next
task is pushed. Spending the other six is a decision about somebody else's start
date, not a free one — which is why a schedule read on total float alone tends to
under-count the disruption a slip causes.

### Calendar arithmetic

Working-day arithmetic skips weekends and any dates listed in `Calendar.exceptions` (`DateRange` entries). It governs task duration expansion and float counting. Dependency lag is applied in calendar days and then snapped to a working day — see [Lag is in calendar days](#lag-is-in-calendar-days-durations-are-in-working-days) above.

:::note
Scheduling is in **whole working-day units**. `Calendar.hours_per_day` and `Calendar.timezone` round-trip through serialization for API parity but are not consumed by the CPM or Monte Carlo passes — they do not change any computed date. Sub-day scheduling is a future change.

Durations and estimates are expressed in whole working days for the beta, lags in whole calendar days (above). **Neither unit is a stable contract before GA** — a finer canonical unit (minutes) and an effort/duration split are planned, so do not depend on the day granularity as a fixed API guarantee. Import/export adapters that must cross into hours (MS Project, Jira) do so through a single conversion seam, not scattered constants.
:::

### Cycle detection

`schedule()` raises `CyclicDependencyError` if the graph contains a cycle. The `.cycle` attribute contains the list of task IDs forming the cycle. Starting in 0.5, `.cycle` will be the full canonical path (deterministic regardless of input order, starting at its smallest ID and repeating it at the end), and the message will `repr()`-escape each ID and list at most 10, followed by `… (+M more)`.

### Usage

```python
from datetime import date, timedelta
from trueppm_scheduler import (
    Calendar, DateRange, Dependency, DependencyType,
    Project, Task, schedule, CyclicDependencyError,
)

# Calendar: Mon–Fri, Good Friday excluded
cal = Calendar(
    exceptions=[
        DateRange(start=date(2026, 4, 3), end=date(2026, 4, 3)),
    ]
)

tasks = [
    Task(id="design", name="Design", duration=timedelta(days=5)),
    Task(id="build",  name="Build",  duration=timedelta(days=10)),
    Task(id="test",   name="Test",   duration=timedelta(days=7)),
    Task(id="deploy", name="Deploy", duration=timedelta(days=2)),
]

dependencies = [
    Dependency(predecessor_id="design", successor_id="build"),
    Dependency(predecessor_id="design", successor_id="test"),
    Dependency(predecessor_id="build",  successor_id="deploy"),
    Dependency(predecessor_id="test",   successor_id="deploy"),
]

project = Project(
    id="release-v1",
    name="Release v1.0",
    start_date=date(2026, 4, 1),
    tasks=tasks,
    dependencies=dependencies,
    calendar=cal,
)

try:
    result = schedule(project)
except CyclicDependencyError as e:
    print("Cycle:", e.cycle)

print(f"Finish: {result.project_finish}")
print(f"Critical path: {result.critical_path}")

for t in result.tasks:
    print(t.name, t.early_finish, "float:", t.total_float.days, "critical:", t.is_critical)
```

Non-FS dependencies use the `dep_type` and optional `lag` arguments:

```python
Dependency(
    predecessor_id="code",
    successor_id="test",
    dep_type=DependencyType.SS,
    lag=timedelta(days=2),
)
```

### JSON round-trip

```python
json_str = project.to_json(indent=2)
project_rt = Project.from_json(json_str)
result_rt = schedule(project_rt)
```

A project built in Python and one loaded from JSON are held to the same field
rules, so any project `schedule()` accepts also survives `to_json()` →
`from_json()` unchanged. That includes fields the engine never reads, such as the
reserved `Calendar.hours_per_day`/`timezone` and the computed task dates and
floats. A field `from_json()` would refuse to load back — a string date, a
`datetime`, an `int` lag, a string `dep_type`, a `working_days` outside
`[0, 127]` — makes `schedule()`, `monte_carlo()`, `to_dict()` and `to_json()`
raise `InvalidScheduleInput`, never a bare `AttributeError` or `TypeError`.
Construction stays lenient: the check runs when the project is scheduled or
serialized, not when it is built.

:::note[Ships in 0.5]
The current release (0.4) refuses an unknown key on a task and drops it silently on every
other object. It has no `format_version`, and its messages do not name the task.
:::

From 0.5, `from_json()` and `from_dict()` will refuse a key the format does not define, on
the project, a task, a dependency, a calendar and a calendar exception, so a misspelled
`lag` or `dep_type` is an error instead of a wrong schedule. Remove your own extra keys
before you load a document. A document may also carry `"format_version": 1`; without it, a
document is version 1, and any other version will be refused. `to_json()` will not write
the key.

An error will name the field and the object it is on: the index and id of a task, or the
index and both endpoints of a dependency.

```text
Invalid project document: tasks[1] (id 'b'): optimistic_duration must be a number, got str: 'x'.
Invalid project document: dependencies[0] ('a' -> 'b'): unknown key(s): 'lagg'.
Invalid project document: missing required field 'start_date'.
```

### CLI

```bash
trueppm-scheduler schedule project.json
trueppm-scheduler schedule project.json --json
```

## Monte Carlo Simulation

`monte_carlo()` runs probabilistic simulation using PERT-Beta distributions: a Beta fitted by method of moments to the classic PERT mean `(O + 4M + P) / 6` and standard deviation `(P − O) / 6`, **not** the λ=4 Beta-PERT that @RISK defaults to. Both share the mean; on a symmetric estimate this band is slightly narrower than @RISK's default, so P80/P95 land a little earlier ([ADR-1245](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1245-pert-sampler-moment-fit-convention.md), [#4133](https://gitlab.com/trueppm/trueppm/-/issues/4133)). Vectorized with numpy: 10,000 runs on a 200-task project takes about 60–100 ms on a current laptop CPU (measured on Apple Silicon, numpy 2.4) and longer on a shared CI runner or an older server.

**Seeded runs are reproducible within one numpy and one `trueppm-scheduler` version.** `monte_carlo(project, seed=…)` returns the same P50/P80/P95 every time for the same input on the same versions of both packages. numpy only guarantees a random stream within one release, so upgrading numpy — or the scheduler — can move a seeded percentile. Pin both alongside the seed if a baseline must stay bit-identical ([#4099](https://gitlab.com/trueppm/trueppm/-/issues/4099)).

### Three-point estimates

Add `optimistic_duration`, `most_likely_duration`, and `pessimistic_duration` to any task you want sampled stochastically. Tasks without these fields use their deterministic `duration` on every run.

| Field | Meaning |
|-------|---------|
| `optimistic_duration` | Best-case (`timedelta`) |
| `most_likely_duration` | Expected case — should match `duration` (`timedelta`) |
| `pessimistic_duration` | Worst-case (`timedelta`) |

All three must be set for a task to be sampled; a partial estimate is ignored. The three values must be internally ordered (`optimistic <= most_likely <= pessimistic`) or `schedule()` and `monte_carlo()` both raise `InvalidScheduleInput`.

**Sampled durations are floored at `Task.duration`.** `duration` is what the deterministic pass lays out, so a sample below it would make `monte_carlo()` forecast a finish `schedule()` has already ruled infeasible. Each sampled column is clamped up to `duration` before the network is solved — the PERT path and the velocity path alike. The practical consequence for a library consumer: setting a triple *below* `duration` does not pull the forecast in, it collapses that task to its deterministic duration. To model a task finishing faster than planned, lower `duration`. Risk *above* the plan passes through untouched.

:::caution[FF / SF networks]
CPM is not monotone in duration where a Finish-to-Finish or Start-to-Finish link is present: such a link pins a task's finish, so a longer task starts earlier and an SS successor keyed on that start inherits the earlier start. `schedule()` shows this on its own — raising every duration can move the deterministic finish backwards. On such a network a percentile can still precede the deterministic finish, with `monte_carlo()` reproducing `schedule()` faithfully per sampled scenario. FS/SS networks are unaffected, including a task with `percent_complete` and no `actual_start`: its SS and SF links measure from where its remaining work resumes (`early_start`), not from the derived span start its bar is drawn from, so lengthening it at the same percentage never moves a successor or the finish earlier ([#5182](https://gitlab.com/trueppm/trueppm/-/issues/5182)). Record `actual_start` to have those links measure from when the work began. Ships in 0.5; 0.4 measures these links from the derived span start. This is the engine's decided convention, not an open defect: an FF/SF-driven task stays contiguous and right-aligned on its pinned finish, as MS Project renders it ([#3806](https://gitlab.com/trueppm/trueppm/-/issues/3806)).
:::

:::note[Ships in 0.5]
In 0.4, `monte_carlo(project)` with no `runs=` argument runs 1,000 simulations. In 0.5 the default will become **10,000**, matching the `trueppm-scheduler monte-carlo` command's `--runs`. Pass `runs=1_000` to keep the old behavior.
:::

**Concurrency.** `schedule()` and `monte_carlo()` are pure with respect to the `Project` you pass (they do not mutate it) and keep no module-level mutable state, so concurrent calls on one process are safe. A `Calendar` is a mutable object with a lazily built internal index and is **not synchronized**: sharing one across threads that only read it is fine, but mutating it (reassigning `working_days` or `exceptions`) while another thread schedules against it is unsupported. Build a new `Calendar` per change.

### Output

| Field | Description |
|-------|-------------|
| `runs` | Number of simulations executed |
| `p50` | Completion date in 50% of simulations |
| `p80` | Completion date in 80% of simulations (recommended stakeholder commitment date) |
| `p95` | Completion date in 95% of simulations (contractual deadline buffer) |
| `distribution` | Full sorted list of completion dates (one per run) |
| `sensitivity` | Duration-sensitivity tornado: `[{task_id, index}]`, the tasks whose duration moves the finish most, sorted by `index` (absolute rank correlation, 0–1) descending. From 0.5 each entry will also carry `criticality_index`, `ssi` and `cruciality` |
| `criticality_index` | From 0.5. For every unfinished task, the share of runs (0–1) in which it is on the critical path |

#### Sensitivity (what's holding the date)

`sensitivity` ranks tasks by how strongly their sampled duration drives the project
finish: the absolute Spearman rank correlation between each task's per-run duration
and the project completion date. This is the standard duration-sensitivity tornado —
it answers *"which tasks do I protect to hold the date?"* It accounts for network
position, so a high-variance task with lots of float ranks low (its slack absorbs the
variance) while a task on the binding path ranks high. Tasks whose duration cannot
vary the finish (deterministic durations, completed tasks, zero-duration milestones)
are omitted; a fully deterministic project returns an empty list. The list is capped
to the top entries.

#### Criticality, SSI and cruciality

:::note[Ships in 0.5]
These three measures are not in 0.4, which reports duration sensitivity alone.
:::

Duration sensitivity says how closely the finish follows a task. It does not say how
often the task matters. Three more measures, read from the same runs, will:

| Measure | Field | What it answers | How it is computed |
|---|---|---|---|
| Criticality index | `criticality_index` | How often does this task drive the finish? | The share of runs in which it is on the critical path |
| Schedule sensitivity index | `ssi` | Weighted by how often it matters, how much of the finish's spread is this task? | Criticality index × (standard deviation of the task's duration ÷ that of the finish) |
| Cruciality | `cruciality` | When it matters, how closely does the finish follow it? | The same rank correlation as `index`, over only the runs where the task is critical |

A task with high duration sensitivity and a criticality index of 0.05 is rarely the one
to spend contingency on.

- **Critical in a run** means any slip of the task would move that run's project finish.
  Only the project finish counts. A task behind its own deadline has negative float in
  `schedule()`, and is critical here only if it also drives the finish.
- When no duration varies, every value of `criticality_index` is 0 or 1 and equals
  `is_critical` for the same project without deadlines.
- `MonteCarloResult.criticality_index` covers every task that is not complete, milestones
  and fixed durations included. `ssi` and `cruciality` need a duration that varies, so
  they are only on the `sensitivity` entries.
- `ssi` can be more than 1, when a task varies more than the finish does.
- `cruciality` is `None` when the task was critical in fewer than 30 of the runs read. A
  correlation over a handful of runs is near 1 by chance.
- A milestone is read in working time. One at the start of the finish day could move to
  the end of that day without moving the finish, so its share can be lower than
  `is_critical` suggests.
- Scrum tasks share one team's capacity. A task is critical through its dependency links;
  the capacity it takes from another task is not counted.
- Like the tornado, all of this is read from the first 2,000 runs. It draws nothing from
  the random stream, so a seeded P50, P80 or P95 does not change.

### Usage

```python
from datetime import date, timedelta
from trueppm_scheduler import Calendar, Dependency, Project, Task, monte_carlo, schedule

def days(n: int) -> timedelta:
    return timedelta(days=n)

tasks = [
    Task(
        id="design", name="Design",
        duration=days(5),
        optimistic_duration=days(3),
        most_likely_duration=days(5),
        pessimistic_duration=days(10),
    ),
    Task(
        id="build", name="Build",
        duration=days(15),
        optimistic_duration=days(10),
        most_likely_duration=days(15),
        pessimistic_duration=days(25),
    ),
    # No PERT estimates — deterministic every run
    Task(id="deploy", name="Deploy", duration=days(2)),
]

project = Project(
    id="release-mc",
    name="Release v1.0 (Monte Carlo)",
    start_date=date(2026, 4, 1),
    tasks=tasks,
    dependencies=[
        Dependency(predecessor_id="design", successor_id="build"),
        Dependency(predecessor_id="build",  successor_id="deploy"),
    ],
    calendar=Calendar(),
)

# CPM deterministic baseline
cpm = schedule(project)
print(f"CPM finish (the floor): {cpm.project_finish}")

# Monte Carlo
mc = monte_carlo(project, runs=10_000, seed=42)
print(f"P50: {mc.p50}")
print(f"P80: {mc.p80}  ← recommended commitment date")
print(f"P95: {mc.p95}")

# Measure the slip in working time. Subtracting the two shown days would count a
# weekend hop as slip: the end of a Friday and the start of the next Monday are
# the same point in working time.
def working_days_after(finish: date, shown: date, at_day_start: bool, cal: Calendar) -> int:
    """Working days from the end of ``finish`` to the point ``shown`` marks."""
    if shown <= finish:
        return 0
    count = 0
    day = finish + timedelta(days=1)
    while day <= shown:
        count += cal.is_working_day(day)
        day += timedelta(days=1)
    # A start-of-day finish is the end of the working day before it.
    if at_day_start and cal.is_working_day(shown):
        count -= 1
    return max(count, 0)

slip = working_days_after(cpm.project_finish, mc.p80, mc.p80_at_day_start, project.calendar)
print(f"P80 vs CPM: +{slip} working days of schedule risk")
```

The library exposes the two shown days and which edge of the day each Monte Carlo percentile sits on (`p50_at_day_start`, `p80_at_day_start`, `p95_at_day_start`), not a ready-made difference. The snippet above counts working days with `Calendar.is_working_day`, the same predicate the engine uses. The API computes this for you: its Monte Carlo forecast carries `delta_vs_cpm`, each percentile against the CPM finish, read in working time but reported in calendar days: it is the calendar-day gap between the two end-of-working-day positions, so a P80 one working week after the CPM finish gives 5 here and 7 from the API. See the [display rule](/features/scheduler-conventions/) for why two shown days are never subtracted. The snippet assumes the CPM finish is the end of a working day, which holds when the project ends in work rather than in a milestone.

:::tip P80 is the commitment date

On a network of FS and SS links the CPM deterministic finish is the earliest any simulated run can finish — the plan with no slip — so the chance of hitting the date shown in a traditional Gantt chart is low, and it falls as more work carries an estimate. P50 is later by the expected slip. Commit to the P80 date to reflect realistic schedule risk.

:::

### Per-run samples

:::note[Ships in 0.5]
`return_samples` and `MonteCarloSamples` are not in 0.4.
:::

From 0.5, `monte_carlo(project, return_samples=True)` will also return the matrices behind the percentiles on `result.samples`, for your own analysis. `task_ids` gives the column order; `durations` is `float32` working days and `early_finish` is `int32` date ordinals (`date.fromordinal(int(x))`), both shaped `(runs, n_tasks)`. For a three-point or deterministic task the duration is the sampled total; for a velocity-sampled scrum task it is the working days that run spent on the remaining points; a completed task's duration column is not used by the simulation.

The matrices cost `runs × tasks × 4 bytes × 2` of memory on top of the run (80 MB for 1,000 tasks × 10,000 runs). Above 50,000,000 cells the call will raise `SimulationCapExceeded`, and `max_runs` / `max_tasks` apply as well. The default (`False`) will be unchanged.

### Explaining a date: the derivation vocabulary

:::note[Ships in 0.5]
In 0.4 these values are plain strings with no published list.
:::

From 0.5, `derive_value()` will type its vocabulary: `binding.kind` as `ContributionKind`, `quantity` as `Quantity`, `pass_` as `DerivationPass` and `dep_type` (also on `DrivingEdge`, and on the `GraphEdge` that `to_graph` returns) as `DependencyType`. All are `StrEnum`s, so comparing with a string keeps working and `to_dict()` emits the same strings. A later release may add a `ContributionKind`, so keep a default branch. One change to check for: `str(DependencyType.FS)` will return `"FS"` rather than `"DependencyType.FS"`.

From 0.5, `derive_value()` will compare a `result` that `schedule()` did not return for that very project object (one read back from a pickle, or made from another project) with the project first. It will raise `UnknownTaskError` when the two do not hold the same task ids: a task that is linked to nothing still moves the project finish, and with it every late date and float. It will raise `InvalidScheduleInput` when the `project_id` differs or when a task's duration, progress, recorded dates, `planned_start` or calendar id differs. Two kinds of change are **not** detected, and give a stale value with no error: any edit made in place to the project after `schedule()` returned that result, and a changed link, calendar (`calendar` or an entry of `calendars`), `start_date` or `status_date`, which a result keeps no copy of.

For a completed task, the derivation will name only facts: `actual_start` and `actual_finish` will be cited only when that date was recorded, a date worked out from the duration will be `duration_from_early_start` or `full_duration_backoff`, and the late dates will cite the task's own `early_start` and `early_finish`.

### CLI

```bash
# Summary output
trueppm-scheduler monte-carlo project.json

# JSON output with full per-run distribution (for frontend histograms)
trueppm-scheduler monte-carlo project.json --json --distribution
```

## Errors and input limits

Every exception the engine *documents* raising subclasses `ValueError` (via the
common `SchedulerError` base), so one `except ValueError` catches them all — but
each is individually catchable.

| Exception | Raised when |
|-----------|-------------|
| `CyclicDependencyError` | The dependency graph contains a cycle. `.cycle` holds the offending task IDs. |
| `SimulationCapExceeded` | `monte_carlo(runs=…)` exceeds `max_runs`, or the project has more tasks than `max_tasks`. Both caps default to `None` (no limit; `runs` above an absolute 100,000,000 is always refused) — they are opt-in guards for an embedder exposing the engine to untrusted input. |
| `InvalidScheduleInput` | The input is structurally valid but out of range, or the wrong type (see below), including `monte_carlo`'s own `sensitivity_cap`, `max_runs`, `max_tasks`, `max_lag_delta_cells` and `max_index_cells`. From 0.5, messages that echo a value will cap it at 200 characters and escape control characters, and a message that lists ids will name at most ten and then a count. |
| `UnknownTaskError` | `derive_value(project, task_id, …)` is called with a `task_id` that names no task in the project, or (with a supplied `result`) a dependency of that task names a task the `result` lacks. From 0.5, it will also be raised when a supplied `result` and the project do not hold the same task ids. When the project gained tasks in place after `schedule()` returned that `result`, the ids will not be compared, and it will be raised only if the derivation has to read a task the `result` has no row for. |

**What this guarantee actually covers.** `Project.from_dict()` / `Project.from_json()`
— the untrusted-input path — type-check and coerce every field, so a malformed
document of *any* shape raises `InvalidScheduleInput` and never a bare
AttributeError/TypeError. Constructing `Project`/`Task`/`Dependency` directly in
Python (the **direct-object API**, as in every example above) is held to the same
field rules `from_dict()` applies, on every field of `Project`, `Task`,
`Dependency` and `Calendar` — including the fields the engine never reads: the
reserved `Calendar.hours_per_day` (a finite number) and `timezone` (a string), the
computed task dates (`early_start` … `scheduled_start`, plain `date` or `None`)
and floats (`total_float`/`free_float`, `timedelta`), the `is_critical`,
`milestone_at_day_end` and `milestone_link_at_day_end` flags (`bool`), and `delivery_mode` (a `DeliveryMode` or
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

From 0.5 the CPM passes lay a duration out arithmetically (0.4 walked the
calendar one day at a time), and the engine still validates input up front rather
than failing late on a degenerate project (a calendar with no working day has
nowhere to place a task, and an absurd duration or lag can run past the `date`
ceiling and raise an opaque `OverflowError`):

:::note[Ships in 0.5]
The current release (0.4) refuses a project whose task durations and lags **sum** past 366,000 days, as if every task ran in series: about 73,000 tasks at a 5-day average, measured refusing at 64,000 ([#3830](https://gitlab.com/trueppm/trueppm/-/issues/3830)). From 0.5 the engine bounds the **longest dependency chain** instead, so parallel work no longer counts against the span; the sum keeps a separate, CPU-based ceiling of 3,660,000 days.
:::

| Input | Limit |
|-------|-------|
| `Calendar.working_days` | An integer bitmask in `[0, 127]` that sets at least one weekday bit (Mon–Sun). A calendar whose `exceptions` blanket the whole search window is also rejected. |
| Task `duration` (and each PERT estimate) | `0` to `MAX_DURATION_DAYS` (`36_525`, ~100 years); negatives rejected. |
| `Dependency.lag` | Within `±MAX_LAG_DAYS` (`36_525`). |
| Dependency count | At most `MAX_DEPENDENCIES` (`100_000` in 0.4; `250_000` from 0.5) edges. |
| Project span (longest dependency chain) | The heaviest chain of task worst-case durations plus the lags along it must stay under `MAX_PROJECT_SPAN_DAYS` (`366_000`, ~1000 years). Parallel tasks do not add up, so task count never trips it. |
| Project work (total) | Σ every task's worst-case duration + Σ every lag magnitude must stay under `MAX_PROJECT_WORK_DAYS` (`3_660_000`, 10x the span cap). This bounds total work, not schedule length: 100 parallel max-duration tasks sit at the cap, and from 0.5 will schedule in well under a second. |
| Agile (scrum) chain span | A scrum task's velocity worst case (`(ceil(story_points / mean velocity) * 4 + 10) * sprint_length_days` working days) is weighed on the same longest dependency chain, so parallel stories do not add up, and that chain must also stay under `MAX_PROJECT_SPAN_DAYS`. |
| Agile sprint total | The uncapped sprint horizon summed over every scrum task must stay under `366_000` sprints, which bounds the velocity sampler's total draws. For an all-agile project this is usually the real ceiling: about 26,000 five-point stories. |
| `monte_carlo(runs=…)` | Must be `>= 1`. |

`Project.from_json()` rejects the non-standard JSON literals `NaN`, `Infinity`,
and `-Infinity`.

```python
from trueppm_scheduler import schedule, InvalidScheduleInput

try:
    result = schedule(project)
except InvalidScheduleInput as e:
    print("Bad input:", e)
```

:::note
Every `MAX_*` cap is exported from the top-level `trueppm_scheduler` package — the
surface the API stability policy covers, except the two provisional Monte Carlo cell
ceilings, `MAX_LAG_DELTA_CELLS` and `MAX_INDEX_CELLS` (and the `max_lag_delta_cells` /
`max_index_cells` parameters), which may be renamed or replaced before 1.0 — so an application embedding the engine
(such as the TruePPM API) can enforce the same bounds at its own edge instead of
letting them drift:

```python
from trueppm_scheduler import MAX_DEPENDENCIES, MAX_DURATION_DAYS, MAX_LAG_DAYS
```
:::

## Pre-flight helpers

Two exported helpers let an embedder validate and normalize a graph at its own API
edge, without building a full `Project` or paying for a CPM pass.

### `find_cycle()` — reject a bad edge on write

```python
from trueppm_scheduler import find_cycle

# Raw (predecessor_id, successor_id) tuples — no model objects needed.
edges = [("design", "build"), ("build", "test"), ("test", "design")]

check = find_cycle(edges)
if check:                     # truthy when a cycle WAS found
    return 400, {"cycle": check.cycle}
    # check.cycle == ['design', 'build', 'test', 'design']
```

`CycleCheck.cycle` is the cycle as an ordered list of task IDs with the first
repeated at the end, so a UI can render an unambiguous path; it is `None` when the
graph is acyclic. Because it takes raw tuples, this is the cheap check to run when
validating a *single proposed dependency* before persisting it — you do not have
to construct `Task` and `Dependency` objects just to answer "would this close a
loop?".

Pass the optional `children_map` to also catch logical cycles that only exist
through summary tasks (a summary depending on one of its own descendants):

```python
find_cycle(edges, children_map={"phase-1": ["design", "build"]})
```

With `children_map`, detection runs on the expanded leaf-level edges, so the
reported path names **leaf tasks, never the summary**. A link between a summary and
one of its own subtasks collapses to a self-loop on that subtask, and the cycle is
that subtask repeated:

```python
find_cycle([("design", "sub")], children_map={"design": ["sub", "other"]}).cycle
# ['sub', 'sub']  -- names the leaf, not the summary 'design'
```

A task linked to itself reports the same two-element shape, for example
`['design', 'design']`. Render a two-element path with equal ends as "this task
depends on itself" rather than as a route through two tasks.

### `expand_summary_dependencies()` — flatten summary-level links

A planner can draw a dependency on a *summary* task, but CPM operates on leaves.
This fans those links out to the cross-product of the endpoints' leaf descendants
and drops the summaries from the task list:

```python
from trueppm_scheduler import expand_summary_dependencies

expansion = expand_summary_dependencies(
    tasks,          # including the summary tasks
    dependencies,   # may reference summaries
    children_map={"phase-1": ["design", "build"], "phase-2": ["test", "ship"]},
)

expansion.tasks         # input tasks with summaries removed — leaves only
expansion.dependencies  # leaf-level edges, self-links skipped and deduplicated
```

:::note[Ships in 0.5]
In 0.4, a link between a summary and one of its own subtasks (or a summary linked
to itself) is skipped as a self-link, or turned into an order between sibling
tasks. In 0.5 the call will refuse it with `CyclicDependencyError` instead, the same
input `find_cycle` reports as a cycle. A Start-to-Start or Start-to-Finish link *from*
a summary will still raise `InvalidScheduleInput`, as described below.
:::

:::note[Ships in 0.5]
In 0.5 a `children_map` entry that names no task in `tasks` will raise `InvalidScheduleInput` naming that entry, where 0.4 expands silently over the missing leaf. The check will be skipped when `tasks` is empty. A task listed under two parents will still be accepted by design: its leaves expand once and it is not a cycle.
:::

:::note[Ships in 0.5]
A cyclic `children_map` will raise `InvalidScheduleInput` even when no link touches the cycle.
The earlier release accepts it and silently drops the tasks in it.
Two links written on the same pair of plain tasks will be refused with the "Duplicate dependency" error that `schedule()` raises, whether or not `children_map` is empty.
The earlier release merges them when the map is not empty.
An expansion past `MAX_EXPANDED_EDGES` will be refused from leaf counts, in time linear in the size of `children_map`.
The limit is an upper bound that counts links expanding onto the same leaf pair separately.
:::

:::note[Ships in 0.5]
In 0.4 the expansion is always the caller's step, as above. The 0.5 release will
add an optional `children_map` field to `Project` that carries the WBS, with the
summary tasks left in `tasks`; `schedule()` and `monte_carlo()` will apply it through this same
function before they run, with the same errors, and return leaf rows only. The
project's JSON form will include `children_map` only when it is set. A project that
carries the field must not also be expanded beforehand: a `children_map` key that
names no task raises `InvalidScheduleInput`, as does `derive_value()`, which does
not apply the field. The TruePPM server still expands summaries itself in 0.5.
:::

When two links resolve to the same leaf pair — say `build → test` and
`phase-1 → test` with a 7-day lag — they merge into one edge that keeps the
**largest** lag, so the result never depends on the order of `dependencies`. If the
two links have *different* types (one `FS`, one `FF`), no single edge can hold both,
and the call raises `InvalidScheduleInput` naming both links.

`SummaryExpansion` also unpacks as a pair for backward compatibility:
`leaf_tasks, expanded_deps = expand_summary_dependencies(...)`.

:::caution
A **start-anchored link *from* a summary** — `SS` or `SF` with a summary as the
*predecessor* — is rejected with `InvalidScheduleInput` rather than expanded. A
summary's start is its earliest-starting leaf, but the cross-product preserves the
dep type across *every* leaf, which turns the successor's `max()` over its
predecessors into "wait for the last-starting leaf" and silently over-constrains it
by up to the summary's whole span (ADR-0370). `FS` and `FF` links from a summary
anchor on the finish and expand correctly.
:::

## Auto-scheduling in the API

The `recalculate_schedule` Celery task fires automatically via `transaction.on_commit()` after every Task or Dependency write:

1. Acquires a per-project Valkey lock (`SET NX`) — prevents redundant concurrent recalculations
2. Fetches all live (non-deleted) tasks and dependencies for the project
3. Calls `trueppm-scheduler`'s `schedule()` function
4. Writes CPM output fields back to Task rows
5. Broadcasts a `cpm_complete` WebSocket event (plus per-task `task_dates_updated` deltas) to all connected clients

If the lock is already held, the task re-queues itself with a 10-second countdown.

## Status and roadmap

The engine's known limitations against the current release, what 0.5 is
committed to fixing, and the capability sequence beyond that are tracked in
one place: [**Status and roadmap**](/architecture/scheduler-correctness-ledger/#library-status-and-open-limitations)
on the correctness ledger.

In short: the CPM pass and Monte Carlo simulation are stable. 0.5 will run a
committed hardening pass over the engine
([#3988](https://gitlab.com/trueppm/trueppm/-/issues/3988)) rather than ship
new scheduling features. 0.6 and later sequence the agent write path,
sub-day scheduling, and resource leveling as a capability **order of work**,
not a dated schedule — see the [roadmap](/overview/roadmap/) for the full
rationale.
