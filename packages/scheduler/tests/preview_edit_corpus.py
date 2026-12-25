"""Generated drag and resize cases for the browser's schedule preview (#5465).

The Schedule view previews a drag or a resize with its own TypeScript forward pass
(``packages/web/src/workers/cpmEngine.ts``), and the server then schedules the
committed edit with this engine. Python and Node run in different CI images, so the
comparison is split at a committed file:

- this module generates small projects, schedules each one, applies one edit as the
  API would store it, schedules again, and records both results;
- ``test_preview_edit_corpus.py`` fails when the committed file is not what this
  engine produces now, so the recorded dates are always the engine's;
- ``cpmEngine.editDifferential.test.ts`` in the web package replays every case
  through the real ``buildSubgraph`` and ``cpmEngine`` and compares.

An edit is stored the way the web client commits it: a drag writes ``planned_start``
snapped to a working day, a resize writes ``duration``.

Regenerate with ``REGEN_PREVIEW_EDITS=1 pytest tests/test_preview_edit_corpus.py``.
"""

from __future__ import annotations

import dataclasses
import json
import random
from collections.abc import Sequence
from datetime import date, timedelta
from pathlib import Path
from typing import Any, TypeVar

from trueppm_scheduler.engine import SchedulerError, _effective_duration_days, schedule
from trueppm_scheduler.engine.calendar_math import _next_working_day
from trueppm_scheduler.models import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
)

CORPUS_PATH = Path(__file__).parent / "fixtures" / "preview_edits" / "corpus.json"
# Chosen so that every reason in the web test's allow-list has a case.
SEED = 5479
CASES_PER_KIND = 200
PROJECT_START = date(2027, 3, 1)  # a Monday

# Monday to Friday, Monday to Saturday, and Sunday to Thursday.
_WEEKS = (0b0011111, 0b0111111, 0b1001111)
_LINK_TYPES = (
    DependencyType.FS,
    DependencyType.FS,
    DependencyType.SS,
    DependencyType.FF,
    DependencyType.SF,
)

_T = TypeVar("_T")


class _Rng:
    """Draws built on ``random()`` alone, the one method whose sequence for a seed
    Python guarantees across versions, so the corpus is the same on 3.11 to 3.14."""

    def __init__(self, seed: int) -> None:
        self._random = random.Random(seed).random

    def between(self, low: int, high: int) -> int:
        """An integer in ``low..high``, both ends included."""
        return low + int(self._random() * (high - low + 1))

    def chance(self, probability: float) -> bool:
        return self._random() < probability

    def pick(self, options: Sequence[_T]) -> _T:
        return options[self.between(0, len(options) - 1)]


def _day(offset: int) -> date:
    return PROJECT_START + timedelta(days=offset)


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value is not None else None


def _random_project(rng: _Rng) -> tuple[Project, dict[str, date], set[str]]:
    """One project, the sprint start of each sprint task, and its external task ids.

    A sprint task's floor is an engine input the API derives (ADR-0168), so the
    engine task carries it as ``planned_start`` while the stored date stays null. An
    external task stands for a predecessor in another project of the program: the
    program pass merges both into one network (ADR-0120 D3), as here.
    """
    count = rng.between(3, 7)
    tasks: list[Task] = []
    sprint_floor: dict[str, date] = {}
    for i in range(count):
        milestone = rng.chance(0.2)
        task = Task(
            id=f"T{i}",
            name=f"T{i}",
            duration=timedelta(days=0 if milestone else rng.between(1, 10)),
        )
        state = rng.pick(("open", "open", "open", "started", "started", "done"))
        if state == "started" and not milestone:
            task.percent_complete = float(rng.pick((10, 30, 50, 80)))
            if rng.chance(0.7):
                task.actual_start = _day(rng.between(-3, 10))
        elif state == "done":
            task.percent_complete = 100.0
            if rng.chance(0.7):
                task.actual_start = _day(rng.between(-3, 10))
                if milestone:
                    task.actual_finish = task.actual_start
                elif rng.chance(0.6):
                    task.actual_finish = task.actual_start + timedelta(days=rng.between(0, 9))
            elif not milestone and rng.chance(0.3):
                task.actual_finish = _day(rng.between(0, 12))
        if rng.chance(0.25):
            task.planned_start = _day(rng.between(-2, 25))
        elif not milestone and rng.chance(0.3):
            sprint_floor[task.id] = task.planned_start = _day(rng.between(0, 25))
        tasks.append(task)

    links = [
        Dependency(
            predecessor_id=f"T{i}",
            successor_id=f"T{j}",
            dep_type=rng.pick(_LINK_TYPES),
            lag=timedelta(days=rng.between(-7, 7) if rng.chance(0.5) else 0),
        )
        for j in range(count)
        for i in range(j)
        if rng.chance(0.4)
    ]
    successors = {d.successor_id for d in links}
    predecessors = {d.predecessor_id for d in links}
    external = {
        t.id for t in tasks if t.id not in successors and t.id in predecessors and rng.chance(0.25)
    }
    exceptions = []
    for _ in range(rng.between(0, 2)):
        first = rng.between(0, 30)
        exceptions.append(DateRange(start=_day(first), end=_day(first + rng.between(0, 3))))
    calendar = Calendar(working_days=rng.pick(_WEEKS), exceptions=tuple(exceptions))
    calendars = {}
    if rng.chance(0.05):
        # A task on a calendar of its own, which the preview does not have.
        rng.pick(tasks).calendar_id = "own"
        calendars["own"] = Calendar(working_days=0b0001111)
    project = Project(
        id="P",
        name="P",
        start_date=PROJECT_START,
        status_date=_day(rng.between(-10, 25)),
        tasks=tasks,
        dependencies=links,
        calendar=calendar,
        calendars=calendars,
    )
    return project, sprint_floor, external


def _handed_back(task: Task, scheduled: Task) -> Task:
    """``task`` with what the API hands back from the last run on a closed milestone."""
    closed = task.duration == timedelta(0) and (
        task.percent_complete >= 100 and (task.actual_start or task.actual_finish) is not None
    )
    if not closed:
        return dataclasses.replace(task)
    return dataclasses.replace(
        task,
        live_day_end_on=scheduled.early_finish if scheduled.milestone_at_day_end else None,
        live_link_on=scheduled.milestone_link_on,
        live_link_at_day_end=scheduled.milestone_link_at_day_end,
    )


def _worked_days(task: Task, duration_days: int | None = None) -> int:
    """Days of ``task`` its percent complete has used, at its own or a new duration."""
    if task.percent_complete >= 100:
        return 0
    days = task.duration.days if duration_days is None else duration_days
    return days - _effective_duration_days(dataclasses.replace(task, duration=timedelta(days=days)))


def _run(project: Project) -> dict[str, Task]:
    fresh = dataclasses.replace(
        project, tasks=[dataclasses.replace(task) for task in project.tasks]
    )
    return {task.id: task for task in schedule(fresh).tasks}


def _is_done(task: Task) -> bool:
    return task.percent_complete >= 100 or task.actual_finish is not None


def _bar(task: Task, stored_planned_start: date | None) -> list[Any]:
    """Where the saved bar paints: ``max(planned_start, scheduled_start)`` to the
    early finish (ADR-0752), and the edge of its day a milestone sits on. Done work
    whose ``planned_start`` is past its finish paints its own span: it never waits for
    that date. The web's ``deriveBarGeometry`` is the rule this mirrors."""
    assert task.scheduled_start is not None and task.early_finish is not None
    start = max(stored_planned_start or task.scheduled_start, task.scheduled_start)
    if _is_done(task) and start > task.early_finish:
        start = task.scheduled_start
    return [_iso(start), _iso(task.early_finish), task.milestone_at_day_end]


def _case(rng: _Rng, kind: str) -> dict[str, Any] | None:
    """One edit with the engine's answer, or None when the draw cannot make one."""
    project, sprint_floor, external = _random_project(rng)
    targets = [
        t
        for t in project.tasks
        if t.id not in external and (kind == "drag" or t.duration > timedelta(0))
    ]
    if not targets:
        return None
    target = rng.pick(targets)
    stored: dict[str, date | None] = {
        t.id: None if t.id in sprint_floor else t.planned_start for t in project.tasks
    }
    try:
        before = _run(project)
        if kind == "drag":
            # Around the later of its planned start and its span, so done work whose
            # planned start is past its finish is dropped past it again.
            span_start = before[target.id].scheduled_start
            assert span_start is not None
            held = max(stored[target.id] or span_start, span_start)
            drop = held + timedelta(days=rng.between(-14, 14))
            # The page asks before it saves a date ahead of the project start, and a
            # drop on the date the task already has is not an edit.
            if drop < PROJECT_START or drop == held:
                return None
            edit: dict[str, Any] = {"drop": _iso(drop)}
            stored[target.id] = _next_working_day(drop, project.calendar)
            # Done work dropped past its finish mostly stays put. A few are enough.
            finish = before[target.id].early_finish
            assert finish is not None
            if _is_done(target) and stored[target.id] > finish and not rng.chance(0.2):
                return None
            change: dict[str, Any] = {"planned_start": stored[target.id]}
        else:
            days = rng.between(1, 14)
            if days == target.duration.days:
                return None
            # The preview keeps the days already worked, and the engine takes them as a
            # share of the new duration, so the two part ways when that count changes
            # (a documented choice). A few of those are enough; the rest would drown out
            # every other difference in started work.
            if _worked_days(target, days) != _worked_days(target) and not rng.chance(0.1):
                return None
            edit = {"days": days}
            change = {"duration": timedelta(days=days)}
        edited = [
            dataclasses.replace(
                _handed_back(t, before[t.id]), **(change if t.id == target.id else {})
            )
            for t in project.tasks
        ]
        after = _run(dataclasses.replace(project, tasks=edited))
    except SchedulerError:
        return None

    rows = []
    for task in project.tasks:
        placed = before[task.id]
        if task.id in external:
            # What a client may read of a task in another project (ADR-0120 D5).
            rows.append(
                {
                    "id": task.id,
                    "external": True,
                    "early_start": _iso(placed.early_start),
                    "early_finish": _iso(placed.early_finish),
                    "is_milestone": task.duration == timedelta(0),
                    "milestone_at_day_end": placed.milestone_at_day_end,
                }
            )
            continue
        row = {
            "id": task.id,
            "duration": task.duration.days,
            "remaining_duration": _effective_duration_days(task),
            "percent_complete": task.percent_complete or None,
            "actual_start": _iso(task.actual_start),
            "actual_finish": _iso(task.actual_finish),
            "planned_start": None if task.id in sprint_floor else _iso(task.planned_start),
            "sprint_start": _iso(sprint_floor.get(task.id)),
            "own_calendar": True if task.calendar_id else None,
            "bar": _bar(placed, None if task.id in sprint_floor else task.planned_start),
        }
        if row["remaining_duration"] == row["duration"]:
            del row["remaining_duration"]
        rows.append({k: v for k, v in row.items() if v is not None})
    return {
        "kind": kind,
        "task": target.id,
        **edit,
        "project_start": _iso(project.start_date),
        "status_date": _iso(project.status_date),
        "calendar": {
            "working_days": project.calendar.working_days,
            "exceptions": [
                {"start": _iso(r.start), "end": _iso(r.end)} for r in project.calendar.exceptions
            ],
        },
        "tasks": rows,
        "links": [
            [d.predecessor_id, d.successor_id, d.dep_type.value, d.lag.days]
            for d in project.dependencies
        ],
        "after": {
            t.id: _bar(after[t.id], stored[t.id]) for t in project.tasks if t.id not in external
        },
    }


def build_corpus() -> list[dict[str, Any]]:
    """Every case, in a fixed order, with a stable id (``drag-001``)."""
    cases: list[dict[str, Any]] = []
    for offset, kind in enumerate(("drag", "resize")):
        rng = _Rng(SEED + offset)
        made = 0
        while made < CASES_PER_KIND:
            case = _case(rng, kind)
            if case is None:
                continue
            made += 1
            cases.append({"id": f"{kind}-{made:03d}", **case})
    return cases


def render(cases: list[dict[str, Any]]) -> str:
    """The committed form: one case a line, so a change shows which cases moved."""
    lines = ",\n".join(json.dumps(case, separators=(",", ":")) for case in cases)
    return f"[\n{lines}\n]\n"
