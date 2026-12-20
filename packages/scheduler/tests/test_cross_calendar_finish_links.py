"""FF and SF links between tasks on different calendars (ADR-1574, #4639).

The predecessor's calendar reads the link's anchor; the successor's calendar
places the finish. A positive lag counts calendar days from the anchor and snaps
forward on the successor's calendar (#2534). With no lag the successor's finish
only has to reach the anchor in working time on its own week: the close of its
last working day at or before the anchor day. A lead counts back from that
zero-lag finish. The late dates invert the same rule, so a predecessor that
drives its successor keeps zero float rather than going negative.

The reference oracle (``tests/oracle/reference_cpm.py``) states the same rule and
``tests/test_cpm_oracle.py`` compares it across random networks with progress,
milestones and per-task calendars with exceptions; these cases pin each shape by
hand, and each also asserts that zero-variance Monte Carlo forecasts the
successor's finish on the same day (its vectorised forward pass carries its own
copy of the rule). All dates are in January 2026: Mon 01-05 is the project start, Sat 01-10
and Sun 01-11 the first weekend.
"""

from __future__ import annotations

from datetime import date, timedelta

import pytest

from trueppm_scheduler import Quantity, derive_value
from trueppm_scheduler.engine import monte_carlo, schedule
from trueppm_scheduler.models import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
)

MON = date(2026, 1, 5)
SEVEN = Calendar(working_days=0b111_1111)
FIVE_OFF = Calendar(
    working_days=0b001_1111, exceptions=(DateRange(start=date(2026, 1, 8), end=date(2026, 1, 9)),)
)


def _task(tid: str, days: int, calendar_id: str | None = None, **kw: object) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(days=days), calendar_id=calendar_id, **kw)


def _project(tasks: list[Task], deps: list[Dependency], **kw: object) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=MON,
        tasks=tasks,
        dependencies=deps,
        calendars={"seven": SEVEN, "five_off": FIVE_OFF},
        **kw,
    )


def _dep(pred: str, succ: str, kind: DependencyType, lag: int = 0) -> Dependency:
    return Dependency(
        predecessor_id=pred, successor_id=succ, dep_type=kind, lag=timedelta(days=lag)
    )


def _by_id(project: Project) -> dict[str, Task]:
    return {t.id: t for t in schedule(project).tasks}


def _assert_mc_finish(project: Project, tid: str, expected: date) -> None:
    """Zero-variance Monte Carlo forecasts ``tid`` finishing on ``expected`` at every level."""
    forecast = monte_carlo(project, runs=8, seed=3, targets=[tid]).targets
    assert forecast is not None
    assert forecast[tid].p50 == forecast[tid].p80 == forecast[tid].p95 == expected


def test_the_issue_example_sf_reads_back_on_the_successors_calendar() -> None:
    """#4639's example: ``T0 (project calendar) -SF+0-> T2 (five-day, Thu/Fri off)``.

    ``T0`` starts Mon 01-12, so its SF anchor on the project calendar is the close
    of Fri 01-09. ``T2`` does not work Thu 01-08 or Fri 01-09; the close of Wed
    01-07 is the same working-time position on its week, so it finishes there.
    Snapping Friday forward on ``T2``'s calendar (the pre-#4639 engine) gave 01-12.
    """
    project = _project(
        [_task("T0", 1, planned_start=date(2026, 1, 12)), _task("T2", 1, "five_off")],
        [_dep("T0", "T2", DependencyType.SF)],
    )
    tasks = _by_id(project)
    assert tasks["T0"].early_start == date(2026, 1, 12)
    assert tasks["T2"].early_finish == date(2026, 1, 7)
    derivation = derive_value(project, "T2", Quantity.EARLY_FINISH)
    assert derivation.binding is not None
    assert derivation.binding.source_task_id == "T0"
    assert derivation.binding.imposed_date == date(2026, 1, 7)
    assert derivation.binding.calendar_days_added == -2
    _assert_mc_finish(project, "T2", date(2026, 1, 7))


@pytest.mark.parametrize(
    ("lag", "finish"),
    [
        (-2, date(2026, 1, 7)),  # two days back from the zero-lag Friday
        (0, date(2026, 1, 9)),  # the Friday close is the Saturday close on B's week
        (1, date(2026, 1, 12)),  # Sunday, snapped forward to Monday (#2534)
    ],
)
def test_ff_out_of_a_saturday_finish_into_a_five_day_week(lag: int, finish: date) -> None:
    """``A`` (seven-day, six days) ends Sat 01-10; ``A -FF-> B`` with ``B`` on Mon-Fri.

    The finish is monotone in the lag, and the late dates invert the same rule:
    ``A`` drives ``B`` at zero lag and neither carries negative float.
    """
    project = _project(
        [_task("A", 6, "seven"), _task("B", 1)],
        [_dep("A", "B", DependencyType.FF, lag)],
    )
    tasks = _by_id(project)
    assert tasks["A"].early_finish == date(2026, 1, 10)
    assert tasks["B"].early_finish == finish
    for task in tasks.values():
        assert task.late_finish is not None and task.early_finish is not None
        assert task.late_finish >= task.early_finish
        assert task.total_float is not None and task.total_float >= timedelta(0)
    if lag == 0:
        assert tasks["A"].total_float == timedelta(0)
        assert tasks["B"].total_float == timedelta(0)
    _assert_mc_finish(project, "B", finish)


def test_a_completed_predecessor_is_read_on_its_own_calendar() -> None:
    """A completed seven-day task that finished Saturday: its FF successor ends Friday."""
    project = _project(
        [
            _task(
                "A",
                6,
                "seven",
                percent_complete=100.0,
                actual_start=MON,
                actual_finish=date(2026, 1, 10),
            ),
            _task("B", 1),
        ],
        [_dep("A", "B", DependencyType.FF)],
    )
    assert _by_id(project)["B"].early_finish == date(2026, 1, 9)
    _assert_mc_finish(project, "B", date(2026, 1, 9))


@pytest.mark.parametrize("kind", [DependencyType.FF, DependencyType.SF])
def test_a_milestone_predecessor_on_another_calendar(kind: DependencyType) -> None:
    """``M`` (seven-day) held at the start of Sun 01-11 by an SNET: the close of Saturday.

    FF measures from that instant and SF from the close of the working day before
    it, Saturday on ``M``'s week; either way ``B`` on Mon-Fri reaches it at the
    close of Friday. The pre-#4639 engine snapped Saturday forward to Monday.
    """
    project = _project(
        [_task("M", 0, "seven", planned_start=date(2026, 1, 11)), _task("B", 1)],
        [_dep("M", "B", kind)],
    )
    tasks = _by_id(project)
    assert tasks["B"].early_finish == date(2026, 1, 9)
    assert tasks["B"].late_finish is not None
    assert tasks["B"].late_finish >= date(2026, 1, 9)
    _assert_mc_finish(project, "B", date(2026, 1, 9))


@pytest.mark.parametrize(
    ("kind", "start"),
    [(DependencyType.FS, date(2026, 1, 12)), (DependencyType.SS, MON)],
)
def test_start_links_across_calendars_are_unchanged(kind: DependencyType, start: date) -> None:
    """FS/SS already snapped forward on the successor's calendar; #4639 leaves them."""
    project = _project(
        [_task("A", 6, "seven"), _task("B", 1)],
        [_dep("A", "B", kind)],
    )
    assert _by_id(project)["B"].early_start == start


def test_ff_late_finish_and_float_of_a_predecessor_that_is_not_the_last_task() -> None:
    """``A (seven-day) -FF+0-> B (Mon-Fri) -FS-> C``: A's late finish inverts the anchor rule.

    ``B`` must finish Fri 01-09, which is the Sunday close on ``A``'s week, so
    ``A`` may finish as late as Sun 01-11 and carries one day of float. Retreating
    the lag in calendar days instead (zero lag, no successor calendar) would give
    Sat 01-10 and no float. ``A`` is not the last task, so only the late-date
    inversion, not the forward pass, can show it.
    """
    project = _project(
        [_task("A", 6, "seven"), _task("B", 1), _task("C", 3)],
        [_dep("A", "B", DependencyType.FF), _dep("B", "C", DependencyType.FS)],
    )
    tasks = _by_id(project)
    assert tasks["A"].early_finish == date(2026, 1, 10)
    assert tasks["A"].late_finish == date(2026, 1, 11)
    assert tasks["A"].total_float == timedelta(days=1)


def test_sf_late_start_and_float_of_a_predecessor_that_is_not_the_last_task() -> None:
    """``A (seven-day) -SF+0-> B (Thu/Fri off) -FS-> C``, with ``X`` setting the project finish.

    ``C`` may finish as late as Mon 01-12, so ``B`` may finish Wed 01-07. ``B``'s
    week reads every anchor from Wed 01-07 through Sun 01-11 as that same close,
    so ``A`` may start as late as Mon 01-12, seven days of float. Retreating from
    ``B``'s late finish on ``A``'s own calendar instead would give Thu 01-08. ``A`` is not the
    last task, so only the late-date inversion can show it.
    """
    project = _project(
        [
            _task("A", 1, "seven"),
            _task("B", 1, "five_off"),
            _task("C", 1),
            _task("X", 6),
        ],
        [_dep("A", "B", DependencyType.SF), _dep("B", "C", DependencyType.FS)],
    )
    tasks = _by_id(project)
    assert tasks["B"].late_finish == date(2026, 1, 7)
    assert tasks["A"].early_start == date(2026, 1, 5)
    assert tasks["A"].late_start == date(2026, 1, 12)
    assert tasks["A"].total_float == timedelta(days=7)
