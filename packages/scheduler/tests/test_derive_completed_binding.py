"""``derive_value`` names the true cause of a completed task's dates.

A completed task is pinned, so its dates come from what was recorded, from its
duration, or from the data-date cap. The derivation used to cite an actual that was
never recorded, label a finish as a start, and cite the project finish with the
task's own date. These tests hold every contribution to the fact it names.
"""

from __future__ import annotations

import random
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    ContributionKind,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Quantity,
    Task,
    derive_value,
    schedule,
)

DAY = timedelta(days=1)
MON = date(2026, 3, 2)
_DATE_QUANTITIES = (
    Quantity.EARLY_START,
    Quantity.EARLY_FINISH,
    Quantity.LATE_START,
    Quantity.LATE_FINISH,
    Quantity.SCHEDULED_START,
)


def _binding(
    quantity: str, *, days: int = 5, status_date: date | None = None, **fields: object
) -> tuple[str, str | int | None, int | None]:
    """``(kind, date, slack_days)`` of the binding term of one 100% task beside live work."""
    done = Task(id="a", name="a", duration=days * DAY, percent_complete=100)
    for name, value in fields.items():
        setattr(done, name, value)
    project = Project(
        id="p",
        name="p",
        start_date=MON,
        status_date=status_date,
        tasks=[done, Task(id="z", name="z", duration=40 * DAY)],
    )
    derived = derive_value(project, "a", quantity)
    assert derived.binding is not None and derived.binding.imposed_date is not None
    assert derived.binding.imposed_date.isoformat() == derived.value
    return str(derived.binding.kind), derived.value, derived.binding.slack_days


@pytest.mark.parametrize(
    ("fields", "quantity", "expected"),
    [
        # Only the finish was recorded: the start is worked back from it.
        (
            {"actual_finish": date(2026, 3, 13)},
            "early_start",
            ("full_duration_backoff", "2026-03-09", 5),
        ),
        (
            {"actual_finish": date(2026, 3, 13)},
            "early_finish",
            ("actual_finish", "2026-03-13", None),
        ),
        (
            {"actual_finish": date(2026, 3, 13)},
            "late_finish",
            ("early_finish", "2026-03-13", None),
        ),
        # Only the start was recorded: the finish is the duration laid forward.
        (
            {"actual_start": date(2026, 3, 4)},
            "early_start",
            ("actual_start", "2026-03-04", None),
        ),
        (
            {"actual_start": date(2026, 3, 4)},
            "early_finish",
            ("duration_from_early_start", "2026-03-10", 5),
        ),
        # Nothing was recorded.
        ({}, "early_start", ("project_start", "2026-03-02", None)),
        ({}, "early_finish", ("duration_from_early_start", "2026-03-06", 5)),
        ({}, "late_start", ("early_start", "2026-03-02", None)),
        ({}, "late_finish", ("early_finish", "2026-03-06", None)),
        # Nothing recorded, and the data date caps the span: only the finish is the cap.
        (
            {"status_date": date(2026, 3, 4)},
            "early_finish",
            ("data_date", "2026-03-04", None),
        ),
        (
            {"status_date": date(2026, 3, 4)},
            "early_start",
            ("full_duration_backoff", "2026-02-26", 5),
        ),
        # A milestone is one instant: what pins it binds both of its dates.
        ({"days": 0}, "early_finish", ("project_start", "2026-03-02", None)),
        (
            {"days": 0, "actual_start": date(2026, 3, 4)},
            "early_finish",
            ("actual_start", "2026-03-04", None),
        ),
        (
            {"days": 0, "actual_finish": date(2026, 3, 4)},
            "early_start",
            ("actual_finish", "2026-03-04", None),
        ),
        (
            {
                "days": 0,
                "planned_start": date(2026, 3, 9),
                "status_date": date(2026, 3, 4),
            },
            "early_start",
            ("data_date", "2026-03-04", None),
        ),
    ],
)
def test_binding_of_each_completed_state(
    fields: dict[str, object], quantity: str, expected: tuple[str, str | None, int | None]
) -> None:
    assert _binding(quantity, **fields) == expected  # type: ignore[arg-type]


_CALENDARS = {
    "office": Calendar(exceptions=(DateRange(start=date(2026, 3, 16), end=date(2026, 3, 24)),)),
    "site": Calendar(working_days=0b1111111),
    "sun_thu": Calendar(working_days=0b1001111),
}


def _project(rng: random.Random) -> Project:
    """A random network in which half the tasks are complete, in every recorded state."""
    start = MON + rng.randrange(7) * DAY

    def day() -> date:
        return start + rng.randrange(-8, 25) * DAY

    n = rng.randint(2, 7)
    tasks = []
    for i in range(n):
        task = Task(
            id=f"t{i}",
            name=f"t{i}",
            duration=rng.choice((0, 0, 1, 2, 4, 9)) * DAY,
            calendar_id=rng.choice((None, *_CALENDARS)),
        )
        if rng.random() < 0.3:
            task.planned_start = day()
        if rng.random() < 0.5:
            recorded = rng.randrange(4)
            task.percent_complete = 100.0
            if recorded in (1, 3):
                task.actual_start = day()
            if recorded in (2, 3):
                task.actual_finish = max(day(), task.actual_start or date.min)
        elif rng.random() < 0.3:
            task.percent_complete = 50.0
            if rng.random() < 0.5:
                task.actual_start = day()
        tasks.append(task)
    return Project(
        id="p",
        name="p",
        start_date=start,
        status_date=rng.choice((None, day())),
        calendars=_CALENDARS,
        tasks=tasks,
        dependencies=[
            Dependency(
                predecessor_id=f"t{i}",
                successor_id=f"t{j}",
                dep_type=rng.choice(tuple(DependencyType)),
                lag=rng.choice((0, 0, 0, 1, 3, -2)) * DAY,
            )
            for j in range(n)
            for i in range(j)
            if rng.random() < 0.4
        ],
    )


def _finish_on(calendar: Calendar, finish: date) -> date:
    """The project finish read on one task's own calendar."""
    while not calendar.is_working_day(finish):
        finish -= DAY
    return finish


@pytest.mark.parametrize("block", range(6))
def test_every_contribution_states_a_fact(block: int) -> None:
    """Actuals are recorded ones, and the project finish is the project's."""
    seen: set[tuple[bool, bool, bool, bool]] = set()
    for seed in range(block * 150, (block + 1) * 150):
        project = _project(random.Random(seed))
        result = schedule(project)
        rows = {t.id: t for t in result.tasks}
        ends_at_day_end = any(
            t.early_finish == result.project_finish and (t.duration or t.milestone_at_day_end)
            for t in result.tasks
        )
        for task in project.tasks:
            row = rows[task.id]
            complete = task.percent_complete == 100.0
            if complete:
                seen.add(
                    (
                        task.actual_start is not None,
                        task.actual_finish is not None,
                        bool(task.duration),
                        project.status_date is not None,
                    )
                )
            for quantity in _DATE_QUANTITIES:
                derived = derive_value(project, task.id, quantity, result=result)
                where = (seed, task.id, str(quantity))
                assert derived.value == getattr(row, quantity).isoformat(), where
                assert sum(c.is_binding for c in derived.contributions) == 1, where
                if complete:
                    assert derived.binding is not None and derived.binding.imposed_date, where
                    assert derived.binding.imposed_date.isoformat() == derived.value, where
                facts = {
                    ContributionKind.ACTUAL_START: task.actual_start,
                    ContributionKind.ACTUAL_FINISH: task.actual_finish,
                    ContributionKind.EARLY_START: row.early_start,
                    ContributionKind.EARLY_FINISH: row.early_finish,
                }
                for c in derived.contributions:
                    if c.kind in facts:
                        assert c.imposed_date is not None, where
                        assert c.imposed_date == facts[c.kind], (where, c.kind)
                    if c.kind is ContributionKind.PROJECT_FINISH:
                        assert not complete, where
                        if task.duration and ends_at_day_end:
                            calendar = _CALENDARS.get(task.calendar_id or "", project.calendar)
                            expected = _finish_on(calendar, result.project_finish)
                            assert c.imposed_date == expected, where
    # Both actuals, one or neither, on work and on milestones, with and without a data date.
    assert len(seen) == 16
