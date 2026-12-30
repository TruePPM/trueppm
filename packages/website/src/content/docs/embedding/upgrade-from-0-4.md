---
title: "Upgrade trueppm-scheduler from 0.4 to 0.5"
description: "What breaks when you move the trueppm-scheduler library from 0.4 to 0.5, with a before and an after for each change, and the rules that move a date on unchanged input."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
`trueppm-scheduler` 0.5 is not yet released as a stable version. This guide describes the 0.5 line as it stands on `main`. Pin an exact version (`trueppm-scheduler==0.4.0` until you have worked through this page), since the library's public surface may change between `0.x` releases.
:::

This page is for people who call `trueppm-scheduler` from their own code. It lists what stops working or gives a different answer when you move from 0.4 to 0.5. The complete list of changes is the package [`CHANGELOG.md`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md); this page is the subset you have to act on. If you use TruePPM itself rather than the library, the server upgrade is in [Upgrading](/getting-started/upgrade/).

## 1. Errors you will see at once

### Every dataclass takes keyword arguments only

Every exported dataclass (`Task`, `Project`, `Calendar`, `Dependency`, `DateRange`, `MonteCarloResult` and the others in `__all__`) is keyword-only. Positional construction raises `TypeError`.

```python
# 0.4: worked
Task("t1", "Build", timedelta(days=5))

# 0.5: TypeError: Task.__init__() takes 1 positional argument but 4 were given
Task(id="t1", name="Build", duration=timedelta(days=5))
```

Search your code for `Task(`, `Project(`, `Dependency(`, `Calendar(`, `DateRange(` and `MonteCarloResult(`, and name every argument. Positional order is no longer part of the contract, so fields can be added anywhere in later releases.

### `trueppm_scheduler.engine` is a subpackage

`engine` moved from one module to a package. Imports from the top-level `trueppm_scheduler` package, and `from trueppm_scheduler.engine import X` for every name importable in 0.4 (underscore-prefixed helpers included), keep working: `engine/__init__.py` re-exports them for the whole 0.5 line. The exception is `nx`, the `networkx` module alias, which goes away with the `networkx` dependency. Code that reached into `trueppm_scheduler.engine.nx` has to import `networkx` itself, and should not depend on it being installed.

### A project document with an unknown key is refused

`Project.from_dict()` and `Project.from_json()` raise `InvalidScheduleInput` for a key the format does not define, on the project, a task, a dependency, a calendar and a calendar exception. 0.4 refused one only on a task and dropped it on the others.

```python
doc["dependencies"][0]["lagg"] = 172800

# 0.4: loaded, with no lag on the link
# 0.5: InvalidScheduleInput: Invalid project document:
#      dependencies[0] ('a' -> 'b'): unknown key(s): 'lagg'.
Project.from_dict(doc)
```

If your documents carry keys of your own, such as a comment or the name of a holiday, remove them before you load. The command-line tool reads documents the same way.

The text of the parse errors also changes: it names the field, and the task or the link it is on. If your code matches the message, match the exception type instead.

### `derive_value()` refuses a `result` from another project

`derive_value(project, ..., result=result)` raises `InvalidScheduleInput` when `result` has another `project_id` or was computed from other task inputs, and `UnknownTaskError` when it does not hold the same task ids as `project`. 0.4 returned the dates in `result`. A changed link, calendar, `start_date` or `status_date`, and a project edited in place, are not detected. Pass the result of `schedule(project)` for the same project.

## 2. Numbers that change without an error

### `monte_carlo()` runs 10,000 times by default

| | 0.4 | 0.5 |
|---|---|---|
| `monte_carlo(project)` | 1,000 runs | 10,000 runs |

A caller that relied on the default now does ten times the work and sees slightly different percentiles on an unseeded call. Pass `runs=1_000` to keep the old behavior. The command-line `--runs` already defaulted to 10,000.

### Seeded percentiles change once

A stored baseline of P50, P80 and P95 from a seeded 0.4 run will not match a seeded 0.5 run on the same project, even with the same seed. Three changes cause it, and each is a correction:

- **Each task draws from its own random stream.** 0.4 used one stream for every task in turn, so adding an estimate to one task changed every later task's draws, and a seeded what-if compared two unrelated samples. Unrelated tasks will no longer move each other's draws, and a seeded what-if will be a paired difference.
- **A fractional finish counts on the day it ends in.** 0.4 rounded each run's finish to the nearest day, half to even, so work ending 30% of the way into a Monday counted as finishing the Friday before. 0.5 places a finish on `ceil(offset) - 1` and a start on `floor(offset)`.
- **A zero-duration task with a small estimate no longer costs a working day.** A task with a `(0, 0, 1)` estimate was floored at one working day in every run. A draw under half a day now rounds away, so P50 stays on the CPM finish.

Re-record your baselines once on 0.5; from then on seeded results are reproducible again. Do not compare a 0.4 seeded run to a 0.5 one to decide whether a project got worse.

### `planned_finish` is now a deadline

0.4 accepted `Task.planned_finish` and ignored it. 0.5 bounds the backward pass with it, so a task that stores a value there can get different `late_start`, `late_finish`, `total_float`, `free_float` and `is_critical`, and a different `critical_path`. `total_float` can be negative when the date cannot be met, and a task is critical when `total_float <= 0` and it is not complete. Early dates, the project finish and Monte Carlo percentiles do not change. `ContributionKind` gains `DEADLINE`, so handle it wherever you match on the kind. If you used the field to store something that is not a deadline, move that value elsewhere.

## 3. Rules that move a date on unchanged input

These change a date `schedule()` returns, with no change to your data. Run both versions on a representative project and compare `early_start`, `early_finish` and `project_finish` before you ship.

| Situation | 0.4 | 0.5 |
|---|---|---|
| A start-to-start or start-to-finish link out of a task that has `percent_complete` and no `actual_start` | Measured from the span start its elapsed days imply, so a longer task at the same percentage pulled its successors earlier | Measured from where its remaining work resumes (`early_start`) |
| A data date (`status_date`) after `start_date`, when the days between them are not working days on the task's calendar | Compared after snapping, so the data date was dropped: an SF-linked task could be laid out before it, and a completed task with no actuals after it | Compared with `start_date` as a calendar date before snapping, so it binds. SF-linked work moves later; completed work and its successors move earlier |
| A completed task with no recorded `actual_finish` | Could finish after the data date, pushing its successors past it | Never finishes after the data date: it is laid back to finish on it |
| An in-progress task's elapsed days | `floor(duration * pct / 100)` from floating-point arithmetic, which could truncate one day short | Computed exactly on the percentage as written, capped at `duration - 1` below 100% |
| A closed milestone's edge and its lagged successors | The edge was read from where completed work's links placed it, so a later predecessor finish could pull successors a working day earlier | The sign-off pin is authoritative: a signed-off milestone's edge reads nothing about its predecessors (see the hand-back note below) |
| A milestone held by a data date, `planned_start` or recorded `actual_start`, with a calendar-day lag out of it | Links from the floor's own midnight, so a predecessor slipping into a tie could move successors earlier | Links from the later of its link and the close of the last working day before the floor |
| A start-of-day milestone whose float runs to a non-working midnight | `late_start` and `late_finish` shown on the working day before the midnight, one working day short of the float | `total_float` equals the working days from `early_start` to `late_start` |
| A completed milestone in Monte Carlo | Read at a different edge of its day than `schedule()` gave it | Read at the edge `schedule()` gives it; seeded sensitivity indices change |

Completed work with recorded actuals is held at its recorded dates and never moves; the data-date cap above applies only to completed work with no recorded actuals.

If you persist schedule output, new fields round-trip it: persist `milestone_link_on` and `milestone_link_at_day_end` on every milestone and hand them back as `live_link_on` and `live_link_at_day_end` on a closed milestone, and hand `early_finish` back as `live_day_end_on` when `milestone_at_day_end` is true. Leaving them out is safe, but an edit to a completed predecessor's lag or recorded finish can then move a signed-off milestone's lagged successors by up to two working days, and closing a milestone that the project start holds can move a milestone linked right after it. See [the Django guide](/embedding/django/#1-translate-django-models-to-scheduler-data-classes).

## 4. Checklist

1. Pin `trueppm-scheduler==0.5.0` (or the 0.5 pre-release you test against) in a branch.
2. Add keyword names to every dataclass constructor call; run the test suite.
3. Replace any import of `trueppm_scheduler.engine.nx`.
4. Load your stored project documents with `Project.from_json()` and remove any key it refuses.
5. Re-record stored seeded percentiles, or set `runs=1_000` and expect them to differ regardless.
6. Check whether you set `planned_finish` on any task; it is now a deadline.
7. Compare dates for a few real projects between 0.4 and 0.5, using section 3 to explain differences.
8. Read the [changelog](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md) for anything this page does not name that touches a feature you use.

A wrong date after upgrading may be a defect: see [How to report a scheduling bug](/overview/known-issues/#how-to-report-a-scheduling-bug).
