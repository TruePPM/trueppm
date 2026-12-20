"""A data date after the project start floors work even on the start's own day (#5184).

The data date is compared with the project start as a calendar date, before any
snapping (``engine._data_date_floor``). One *after* the start holds every live task
on or after its next working day on the task's own calendar, and caps completed work
with no actuals there, even when that day is the project-start floor's own: the days
between the start and the data date are not working days on the task's calendar. The
engine used to compare after snapping and dropped such a data date, which put
unstarted work before the data date (case a) and completed work after it (case b).

A data date *on or before* the project start is still no floor at all (#4635):
those properties live in ``test_sub_start_floor.py`` and are re-pinned here at the
boundary. The expected dates below are counted by hand from the conventions page
(``features/scheduler-conventions.md``), not read off the engine.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
    schedule,
)

MON = date(2026, 3, 2)
TUE = date(2026, 3, 3)
#: Tuesday to Saturday (bit 0 is Monday).
TUE_TO_SAT = 0b0111110


def _dates(project: Project) -> dict[str, tuple[date | None, date | None]]:
    return {t.id: (t.early_start, t.early_finish) for t in schedule(project).tasks}


def _sf_project(status_date: date | None) -> Project:
    """Case (a): ``A`` (1d, Mon-Fri) -SF-> ``B`` (2d, Tue-Sat), project start Monday."""
    return Project(
        id="p",
        name="p",
        start_date=MON,
        status_date=status_date,
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=1)),
            Task(id="B", name="B", duration=timedelta(days=2), calendar_id="tus"),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.SF)],
        calendars={"tus": Calendar(working_days=TUE_TO_SAT)},
    )


def _closed_week(
    status_date: date, *, actual_finish: date | None = None, actual_start: date | None = None
) -> Project:
    """Case (b): a completed ``A`` (3d) -FS-> ``B`` (1d); Mon 03-02..Fri 03-06 closed."""
    return Project(
        id="p",
        name="p",
        start_date=MON,
        status_date=status_date,
        calendar=Calendar(exceptions=[DateRange(start=MON, end=date(2026, 3, 6))]),
        tasks=[
            Task(
                id="A",
                name="A",
                duration=timedelta(days=3),
                percent_complete=100.0,
                actual_start=actual_start,
                actual_finish=actual_finish,
            ),
            Task(id="B", name="B", duration=timedelta(days=1)),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
    )


def test_sf_linked_unstarted_work_stays_on_a_data_date_that_snaps_to_its_start() -> None:
    """Case (a). On ``B``'s Tue-Sat calendar the project start snaps to Tuesday, and
    so does the Tuesday data date. ``A`` is held on the data date (Tue 03-03); the SF
    link asks ``B`` to finish by the start of ``A``'s day, which would lay ``B`` on
    Sat 02-28..Tue 03-03, before both the data date and the project start. ``B`` is
    not started, so the data date holds it: Tue 03-03 and Wed 03-04."""
    assert _dates(_sf_project(TUE)) == {"A": (TUE, TUE), "B": (TUE, date(2026, 3, 4))}


def test_one_calendar_sf_shape_is_held_too() -> None:
    """Case (a) on one Tue-Sat project calendar (the named corpus case's shape, which
    Rust is held to). ``A`` sits on the Tuesday project-start floor; its SF link asks
    ``B`` to finish by Tue 00:00, which is Fri 02-27..Sat 02-28. The Tuesday data date
    holds unstarted ``B`` instead: Tue 03-03 and Wed 03-04."""
    project = _sf_project(TUE)
    project.calendar = Calendar(working_days=TUE_TO_SAT)
    project.tasks[1].calendar_id = None
    assert _dates(project) == {"A": (TUE, TUE), "B": (TUE, date(2026, 3, 4))}


def test_a_data_date_on_the_start_is_still_no_floor() -> None:
    """The #4635 boundary: a data date on the project start (here Monday, the API's
    default "today" for a project that starts today) floors nothing, so it schedules
    exactly as no data date does. Only a data date *after* the start binds."""
    assert _dates(_sf_project(MON)) == _dates(_sf_project(None))


def test_a_weekend_data_date_before_a_monday_start_is_still_no_floor() -> None:
    """Saturday 02-28 snaps onto the Monday start, but it falls before the start,
    so it is no floor (#4635) and changes nothing."""
    assert _dates(_sf_project(date(2026, 2, 28))) == _dates(_sf_project(None))


@pytest.mark.parametrize(
    ("status_date", "a_span", "b_day"),
    [
        # Fri 03-06 is closed: the cap is the last working day on or before it,
        # Fri 02-27, and A's three days are laid back from there (Wed..Fri). B
        # starts on the first working day on or after the data date, Mon 03-09.
        (date(2026, 3, 6), (date(2026, 2, 25), date(2026, 2, 27)), date(2026, 3, 9)),
        # Mon 03-09 is the first working day after the closed week, the project
        # start's own day on this calendar. A finishes on it, its three working days
        # being Thu 02-26, Fri 02-27 and Mon 03-09; B follows on Tue 03-10.
        (date(2026, 3, 9), (date(2026, 2, 26), date(2026, 3, 9)), date(2026, 3, 10)),
    ],
    ids=["closed-data-date", "data-date-on-the-start-day"],
)
def test_completed_work_without_actuals_finishes_by_a_data_date_on_the_start_day(
    status_date: date, a_span: tuple[date, date], b_day: date
) -> None:
    """Case (b). Both data dates snap to Mon 03-09, the project-start floor's day.
    ``A`` is complete with no actuals, so it finished by the data date (#4539) and
    must not be laid on 03-09..03-11, which slipped ``B`` to 03-12."""
    assert _dates(_closed_week(status_date)) == {"A": a_span, "B": (b_day, b_day)}


@pytest.mark.parametrize("status_date", [date(2026, 3, 6), date(2026, 3, 9)])
def test_no_actuals_never_slips_further_than_an_actual_finish_on_the_data_date(
    status_date: date,
) -> None:
    """ADR-0136's #4539 rule: recording no actuals never slips the successor further
    than recording an ``actual_finish`` on the data date would. Before #5184 the
    no-actuals run put ``B`` on 03-12 and the recorded one on 03-09 / 03-10."""
    no_actuals = _dates(_closed_week(status_date))["B"]
    recorded = _dates(_closed_week(status_date, actual_finish=status_date))["B"]
    assert no_actuals == recorded


def test_a_recorded_start_without_a_finish_is_capped_on_the_start_day_too() -> None:
    """The #5043 re-check. ``A`` records ``actual_start`` Fri 02-27 and no finish;
    its full three days run 02-27, 03-09, 03-10, past the Fri 03-06 data date that
    snaps to the project-start floor's day. It keeps its recorded start and finishes
    on the cap, Fri 02-27, so ``B`` starts Mon 03-09 — where an ``actual_finish`` on
    the data date puts it — instead of 03-11."""
    friday = date(2026, 2, 27)
    status_date = date(2026, 3, 6)
    dates = _dates(_closed_week(status_date, actual_start=friday))
    assert dates == {"A": (friday, friday), "B": (date(2026, 3, 9), date(2026, 3, 9))}
    recorded = _dates(_closed_week(status_date, actual_start=friday, actual_finish=status_date))
    assert dates["B"] == recorded["B"]


# The two other readers of the gate (#5184): the derivation and the Monte Carlo
# pass each re-derive "does this data date floor / cap?" rather than reading the
# CPM result, so each needs its own pin. Every case below fails with the
# pre-#5184 gate (the snapped data date compared with the project-start floor):
# the derivation offers no DATA_DATE term and the sampled finish is a day early
# (case a) or three working days late (case b).


def test_derivation_offers_the_data_date_to_an_sf_linked_task_on_the_start_day() -> None:
    """``derive._forward_floor_contribs``' ``offered`` gate: case (a)'s B is bound by
    the data date, Tue 03-03, the day the engine placed it."""
    from trueppm_scheduler.derive import Quantity, derive_value

    project = _sf_project(TUE)
    d = derive_value(project, "B", Quantity.EARLY_START, result=schedule(project))
    assert d.value == "2026-03-03"
    assert d.binding is not None
    assert d.binding.kind == "data_date"
    assert d.binding.imposed_date == TUE


def test_derivation_caps_completed_work_on_the_start_day() -> None:
    """``derive._completed_forward_contribs``' ``capped`` gate: case (b)'s A finishes
    on the cap, Fri 02-27, and the data date is what binds it."""
    from trueppm_scheduler.derive import Quantity, derive_value

    project = _closed_week(date(2026, 3, 6))
    d = derive_value(project, "A", Quantity.EARLY_FINISH, result=schedule(project))
    assert d.value == "2026-02-27"
    assert d.binding is not None
    assert d.binding.kind == "data_date"
    assert d.binding.imposed_date == date(2026, 2, 27)


@pytest.mark.parametrize(
    ("project", "finish"),
    [
        # Case (a): B is floored at Tue 03-03 and runs Tue..Wed, so the project
        # finishes Wed 03-04 (the old gate let B finish Tue 03-03).
        (lambda: _sf_project(TUE), date(2026, 3, 4)),
        # Case (b): A is capped to Fri 02-27, B follows on Mon 03-09 (the old gate
        # laid A on 03-09..03-11 and B on 03-12).
        (lambda: _closed_week(date(2026, 3, 6)), date(2026, 3, 9)),
    ],
    ids=["sf-floor", "completed-cap"],
)
def test_monte_carlo_applies_the_data_date_on_the_start_day(
    project: Callable[[], Project], finish: date
) -> None:
    """``_mc_es_floors`` / ``_mc_verbatim_actuals``: the ``status_date >
    project.start_date`` gate. With no estimates every sample is the CPM finish."""
    from trueppm_scheduler import monte_carlo

    result = monte_carlo(project(), runs=20, seed=1)
    assert (result.p50, result.p95) == (finish, finish)
