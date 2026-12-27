"""Moving the data date later never moves a date earlier.

The data date does two things: it floors remaining work and it caps completed work.
Both are non-decreasing in it, so a schedule read one day later, with the same
recorded progress, can only stay put or move out. A completed task with a recorded
``actual_start`` broke that when the start fell on a non-working day: its cap was
dropped until the next working day, so the forecast stood a whole task duration too
late for a weekend or a closure and then jumped back.

Two documented rules are outside the property, and the generator keeps out of them
by construction (:func:`_project`):

- a data date **on or before the project start** is no data date at all (#4635), so
  crossing it switches the cap on and pulls completed work in;
- an ``actual_start`` **after the data date** is left uncapped, as recorded (Scheduler
  Conventions, "Progress and actuals"), so the data date reaching it switches that cap on. Actuals
  are therefore drawn on or before the earlier of the two data dates.
"""

from __future__ import annotations

import random
from dataclasses import replace
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
    derive_value,
    monte_carlo,
    schedule,
)

ONE_DAY = timedelta(days=1)
SAT, SUN, MON = date(2026, 1, 17), date(2026, 1, 18), date(2026, 1, 19)
#: Thu 12-24 to Mon 01-04 closed; Sun 12-27 falls inside it.
CLOSURE = Calendar(exceptions=(DateRange(start=date(2026, 12, 24), end=date(2027, 1, 4)),))


def _started(
    start: date,
    data_date: date,
    *,
    project_start: date = date(2026, 1, 5),
    calendar: Calendar | None = None,
    actual_finish: date | None = None,
    lag: int = 0,
    dep_type: DependencyType = DependencyType.FS,
) -> Project:
    """A(10d, 100%, started ``start``) -> B(5d)."""
    return Project(
        id="p",
        name="p",
        start_date=project_start,
        status_date=data_date,
        calendar=calendar or Calendar(),
        tasks=[
            Task(
                id="A",
                name="A",
                duration=10 * ONE_DAY,
                percent_complete=100.0,
                actual_start=start,
                actual_finish=actual_finish,
            ),
            Task(id="B", name="B", duration=5 * ONE_DAY),
        ],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="B", dep_type=dep_type, lag=lag * ONE_DAY)
        ],
    )


def _rows(project: Project) -> dict[str, Task]:
    return {t.id: t for t in schedule(project).tasks}


def test_weekend_start_is_capped_on_the_weekend() -> None:
    """Started Sat 01-17, read Sun 01-18: A ends on its start day, and B runs Mon-Fri."""
    rows = _rows(_started(SAT, SUN))
    assert (rows["A"].early_start, rows["A"].early_finish) == (SAT, SAT)
    assert (rows["B"].early_start, rows["B"].early_finish) == (MON, date(2026, 1, 23))
    assert monte_carlo(_started(SAT, SUN), runs=50, seed=1).p50 == date(2026, 1, 23)


@pytest.mark.parametrize("dep_type", [DependencyType.FS, DependencyType.FF])
@pytest.mark.parametrize("lag", [-2, 0, 1, 3])
@pytest.mark.parametrize(
    ("start", "data_date", "calendar"),
    [
        pytest.param(SAT, SAT, None, id="saturday-read-saturday"),
        pytest.param(SAT, SUN, None, id="saturday-read-sunday"),
        pytest.param(SUN, SUN, None, id="sunday-read-sunday"),
        pytest.param(date(2026, 1, 15), SUN, None, id="thursday-read-sunday"),
        *(
            pytest.param(date(2026, 12, 27), day, CLOSURE, id=f"closure-read-{day}")
            for day in (date(2026, 12, 27), date(2026, 12, 30), date(2027, 1, 4))
        ),
    ],
)
def test_successors_sit_where_a_finish_on_the_data_date_puts_them(
    start: date, data_date: date, calendar: Calendar | None, lag: int, dep_type: DependencyType
) -> None:
    project_start = date(2026, 12, 1) if calendar else date(2026, 1, 5)

    def b(actual_finish: date | None) -> Task:
        return _rows(
            _started(
                start,
                data_date,
                project_start=project_start,
                calendar=calendar,
                actual_finish=actual_finish,
                lag=lag,
                dep_type=dep_type,
            )
        )["B"]

    open_ended, recorded = b(None), b(data_date)
    assert (open_ended.early_start, open_ended.early_finish) == (
        recorded.early_start,
        recorded.early_finish,
    )


def test_start_after_the_data_date_is_left_as_recorded() -> None:
    """The one exemption: a Saturday start read on the Friday keeps its full span."""
    row = _rows(_started(SAT, date(2026, 1, 16)))["A"]
    assert (row.early_start, row.early_finish) == (SAT, date(2026, 1, 30))


def test_derivation_names_the_data_date_as_the_cap() -> None:
    project = _started(SAT, SUN)
    derived = derive_value(project, "A", "early_finish", result=schedule(project))
    assert derived.value == SAT.isoformat()
    assert derived.binding is not None
    assert (derived.binding.kind, derived.binding.imposed_date) == ("data_date", SAT)
    assert derived.binding.calendar_days_added == -1


_CALENDARS = {
    "office": Calendar(exceptions=(DateRange(start=date(2026, 3, 16), end=date(2026, 3, 24)),)),
    "site": Calendar(working_days=0b1111111),
    "sun_thu": Calendar(working_days=0b1001111),
}


def _project(rng: random.Random) -> Project:
    """A random network whose data date is after the project start and every actual."""
    start = date(2026, 3, 2) + rng.randrange(7) * ONE_DAY
    data_date = start + rng.randint(1, 28) * ONE_DAY

    def actual() -> date:
        return data_date - rng.randrange(20) * ONE_DAY

    n = rng.randint(2, 7)
    tasks = []
    for i in range(n):
        task = Task(
            id=f"t{i}",
            name=f"t{i}",
            duration=rng.choice((0, 0, 1, 2, 4, 9)) * ONE_DAY,
            calendar_id=rng.choice((None, *_CALENDARS)),
        )
        if rng.random() < 0.3:
            task.planned_start = start + rng.randrange(-3, 30) * ONE_DAY
        state = rng.randrange(6)
        if state in (1, 2):
            task.percent_complete = 100.0
        if state == 2 or (state == 3 and task.duration):
            task.actual_start = actual()
        if state == 3 and task.duration:
            task.percent_complete = rng.choice((10.0, 50.0, 90.0))
        if state == 4:
            task.actual_finish = actual()
        tasks.append(task)
    dependencies = [
        Dependency(
            predecessor_id=f"t{i}",
            successor_id=f"t{j}",
            dep_type=rng.choice(tuple(DependencyType)),
            lag=rng.choice((0, 0, 0, 1, 3, -2)) * ONE_DAY,
        )
        for j in range(n)
        for i in range(j)
        if rng.random() < 0.4
    ]
    return Project(
        id="p",
        name="p",
        start_date=start,
        status_date=data_date,
        calendars=_CALENDARS,
        tasks=tasks,
        dependencies=dependencies,
    )


@pytest.mark.parametrize("block", range(10))
def test_a_later_data_date_moves_no_date_earlier(block: int) -> None:
    started_off_hours = 0
    for seed in range(block * 200, (block + 1) * 200):
        project = _project(random.Random(seed))
        assert project.status_date is not None
        before = schedule(project)
        after = schedule(replace(project, status_date=project.status_date + ONE_DAY))
        assert after.project_finish >= before.project_finish, seed
        later = {t.id: t for t in after.tasks}
        for t in before.tasks:
            for field in ("early_start", "early_finish", "scheduled_start"):
                assert getattr(later[t.id], field) >= getattr(t, field), (seed, t.id, field)
        started_off_hours += sum(
            t.actual_start is not None
            and t.actual_finish is None
            and t.percent_complete == 100.0
            and bool(t.duration)
            and not _CALENDARS.get(t.calendar_id or "", Calendar()).is_working_day(t.actual_start)
            for t in project.tasks
        )
    # The generator reaches the shape this file exists for.
    assert started_off_hours >= 20
