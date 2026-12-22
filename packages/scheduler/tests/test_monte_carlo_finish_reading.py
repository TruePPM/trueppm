"""Monte Carlo percentiles carry their edge-of-day reading (#4204).

A percentile is an order statistic over the runs' working-time finish positions,
shown on a day the way ``ScheduleResult.project_finish`` is. When the finish is a
start-of-day milestone (#4079) the shown day sits past a weekend from the end of the
Friday before it with no difference in working time, so a consumer can only compare
a percentile against the CPM finish correctly if it knows which edge of the day each
one is.
"""

from __future__ import annotations

from datetime import date, timedelta
from unittest.mock import patch

import numpy as np
import pytest
from hypothesis import example, given
from hypothesis import strategies as st

from tests.test_contract_fuzz import _PLAUSIBLE_ANCHOR as _ANCHOR
from tests.test_contract_fuzz import _PLAUSIBLE_TASK_CALENDARS, _plausible_projects
from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    MonteCarloResult,
    Project,
    SchedulerError,
    Task,
    engine,
    monte_carlo,
    schedule,
)
from trueppm_scheduler.engine.montecarlo import run as mc_run

MONDAY = date(2026, 8, 3)


def _project(
    lag_days: int,
    *,
    a_days: int = 5,
    a_estimates: tuple[float, float, float] | None = None,
    extra: list[Task] | None = None,
) -> Project:
    a = Task(id="A", name="A", duration=timedelta(days=a_days))
    if a_estimates:
        a = Task(
            id="A",
            name="A",
            duration=timedelta(days=a_days),
            optimistic_duration=timedelta(days=a_estimates[0]),
            most_likely_duration=timedelta(days=a_estimates[1]),
            pessimistic_duration=timedelta(days=a_estimates[2]),
        )
    m = Task(id="M", name="M", duration=timedelta(0))
    link = Dependency(
        predecessor_id="A",
        successor_id="M",
        dep_type=DependencyType.FS,
        lag=timedelta(days=lag_days),
    )
    return Project(
        id="p",
        name="p",
        start_date=MONDAY,
        tasks=[a, m, *(extra or [])],
        dependencies=[link],
    )


def _cpm_reading(project: Project) -> tuple[date, bool]:
    result = schedule(project)
    on_day = [t for t in result.tasks if t.early_finish == result.project_finish]
    at_start = all(t.duration == timedelta(0) and not t.milestone_at_day_end for t in on_day)
    return result.project_finish, at_start


def test_start_of_day_milestone_across_a_weekend_is_read_as_the_start_of_monday() -> None:
    """Known answer: A ends Friday, a 1-day lag lands M at the start of Monday."""
    mc = monte_carlo(_project(1), runs=20, seed=1)
    assert (mc.p50, mc.p80, mc.p95) == (date(2026, 8, 10),) * 3
    assert (mc.p50_at_day_start, mc.p80_at_day_start, mc.p95_at_day_start) == (True,) * 3


def test_end_of_friday_is_read_as_the_end_of_its_day() -> None:
    mc = monte_carlo(_project(0), runs=20, seed=1)
    assert (mc.p50, mc.p80, mc.p95) == (date(2026, 8, 7),) * 3
    assert (mc.p50_at_day_start, mc.p80_at_day_start, mc.p95_at_day_start) == (False,) * 3


@pytest.mark.parametrize("lag_days", [0, 1, 2, 3, 4])
def test_zero_variance_reproduces_the_cpm_finish_and_its_reading(lag_days: int) -> None:
    """A deterministic project's percentiles are the CPM finish, reading included."""
    project = _project(lag_days)
    mc = monte_carlo(project, runs=10, seed=3)
    expected = _cpm_reading(project)
    for day, at_start in (
        (mc.p50, mc.p50_at_day_start),
        (mc.p80, mc.p80_at_day_start),
        (mc.p95, mc.p95_at_day_start),
    ):
        assert (day, at_start) == expected


def test_work_ending_on_the_shown_day_makes_it_the_end_of_that_day() -> None:
    """A task ending Monday evening outranks the start-of-Monday milestone."""
    b = Task(id="B", name="B", duration=timedelta(days=6))
    mc = monte_carlo(_project(1, extra=[b]), runs=10, seed=1)
    assert mc.p80 == date(2026, 8, 10)
    assert mc.p80_at_day_start is False


# ---------------------------------------------------------------------------
# A closed milestone keeps the edge of its day schedule() gives it (#4601).
# ---------------------------------------------------------------------------

_TUE, _WED, _FRI, _SAT = date(2026, 3, 17), date(2026, 3, 18), date(2026, 3, 20), date(2026, 3, 21)
_FOUR_DAY = Calendar(working_days=0b0001111)  # Mon-Thu


def _closed(tid: str, days: int = 0, **fields: object) -> Task:
    return Task(
        id=tid,
        name=tid,
        duration=timedelta(days=days),
        percent_complete=100.0,
        **fields,  # type: ignore[arg-type]
    )


def _readings(mc: MonteCarloResult) -> set[tuple[date, bool]]:
    return {
        (mc.p50, mc.p50_at_day_start),
        (mc.p80, mc.p80_at_day_start),
        (mc.p95, mc.p95_at_day_start),
    }


@pytest.mark.parametrize(
    ("tasks", "links", "expected"),
    [
        pytest.param(
            [_closed("M", actual_start=_TUE, actual_finish=_TUE)],
            [],
            (_TUE, True),
            id="standalone-with-actuals",
        ),
        pytest.param(
            [_closed("M", actual_finish=_TUE)],
            [],
            (_TUE, True),
            id="standalone-actual-finish-only",
        ),
        pytest.param([_closed("M")], [], (date(2026, 3, 16), True), id="percent-only"),
        pytest.param(
            [_closed("M", planned_start=date(2026, 3, 19))],
            [],
            (date(2026, 3, 19), True),
            id="percent-only-snet",
        ),
        pytest.param(
            [
                _closed("A", 2, actual_start=date(2026, 3, 16), actual_finish=_TUE),
                _closed("M", actual_start=_WED, actual_finish=_WED),
            ],
            [("A", "M")],
            (_WED, True),
            id="after-work-that-ended-the-day-before",
        ),
        pytest.param(
            [
                _closed("A", 2, actual_start=date(2026, 3, 16), actual_finish=_TUE),
                _closed("M", actual_start=_TUE, actual_finish=_TUE),
            ],
            [("A", "M")],
            (_TUE, False),
            id="after-work-that-ended-that-day",
        ),
        pytest.param(
            [
                _closed("M", actual_start=_TUE, actual_finish=_TUE),
                Task(id="B", name="B", duration=timedelta(days=2)),
            ],
            [],
            (_TUE, False),
            id="live-work-ends-on-its-day",
        ),
        pytest.param(
            [_closed("M", actual_start=_SAT, actual_finish=_SAT)],
            [],
            (_SAT, True),
            id="standalone-on-a-weekend",
        ),
        pytest.param(
            [
                _closed("A", 2, actual_start=date(2026, 3, 19), actual_finish=_SAT),
                _closed("M", actual_start=_SAT, actual_finish=_SAT),
            ],
            [("A", "M")],
            (_SAT, False),
            id="weekend-with-work-finishing-that-day",
        ),
        pytest.param(
            [_closed("M", actual_start=date(2026, 3, 16), actual_finish=date(2026, 3, 19))],
            [],
            (date(2026, 3, 19), True),
            id="split-actuals",
        ),
        pytest.param(
            [Task(id="A", name="A", duration=timedelta(days=1)), _closed("M", actual_finish=_TUE)],
            [("A", "M")],
            (_TUE, True),
            id="open-predecessor",
        ),
        pytest.param(
            [
                Task(id="A", name="A", duration=timedelta(days=1)),
                _closed("M", actual_finish=_TUE, live_day_end_on=_TUE),
            ],
            [("A", "M")],
            (_TUE, False),
            id="open-predecessor-recorded-end-of-day",
        ),
        pytest.param(
            [
                Task(id="A", name="A", duration=timedelta(days=1)),
                _closed("M", actual_finish=_SAT, live_day_end_on=_SAT),
            ],
            [("A", "M")],
            (_SAT, False),
            id="closed-on-weekend-recorded-end-of-day-open-predecessor",
        ),
        pytest.param(
            [
                Task(id="A", name="A", duration=timedelta(days=1)),
                _closed(
                    "M",
                    actual_finish=_SAT + timedelta(days=1),
                    live_day_end_on=_SAT + timedelta(days=1),
                ),
            ],
            [("A", "M")],
            (_SAT + timedelta(days=1), False),
            id="closed-on-sunday-recorded-end-of-day-open-predecessor",
        ),
        # Work on a Mon-Thu calendar recording its finish on Friday ranks no later
        # than the start of that Friday in working time, so the index reads the
        # closed milestone's start of day. The work still ended that day (#4601).
        pytest.param(
            [
                _closed("M", actual_finish=_FRI),
                _closed("W", 2, actual_start=_WED, actual_finish=_FRI, calendar_id="four"),
            ],
            [],
            (_FRI, False),
            id="closed-milestone-tied-with-closed-work-ending-on-its-nonworking-day",
        ),
    ],
)
def test_a_closed_milestone_finish_is_read_on_its_cpm_edge(
    tasks: list[Task], links: list[tuple[str, str]], expected: tuple[date, bool]
) -> None:
    """Zero variance reproduces the CPM finish of a closed milestone, edge included (#4601).

    A closed milestone stays an instant on the edge of its day it had live (#4343,
    #4433, #4525): the start of the day when nothing, or work that ended earlier,
    placed it. Monte Carlo read every completed column as work ending at the end of
    its day, so the percentiles sat a working day after the CPM finish.
    """
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 16),
        tasks=tasks,
        dependencies=[Dependency(predecessor_id=u, successor_id=v) for u, v in links],
        calendars={"four": _FOUR_DAY} if any(t.calendar_id for t in tasks) else None,
    )
    assert _cpm_reading(project) == expected
    assert _readings(monte_carlo(project, runs=10, seed=1)) == {expected}


_SEVEN_DAY = Calendar(working_days=0b1111111)
_WEEKDAY = Calendar(working_days=0b0011111)
_F1_SAT = date(2026, 5, 9)


@pytest.mark.parametrize(
    ("work_cal", "milestone_cal", "project_cal", "milestone_fields", "status_date"),
    [
        # (a) Mon-Thu work recording Saturday, live milestone on the 7-day project
        # calendar held there by the data date.
        (_FOUR_DAY, None, _SEVEN_DAY, {}, _F1_SAT),
        # (b) Mon-Fri work on the project calendar, milestone on a 7-day calendar.
        (None, _SEVEN_DAY, _WEEKDAY, {}, _F1_SAT),
        # (c) As (b), the milestone held by a Saturday actual_start instead.
        (None, _SEVEN_DAY, _WEEKDAY, {"actual_start": _F1_SAT}, None),
    ],
    ids=["a-data-date", "b-wider-milestone-calendar", "c-actual-start"],
)
def test_nonworking_actual_finish_beside_a_same_day_live_milestone_4696(
    work_cal: Calendar | None,
    milestone_cal: Calendar | None,
    project_cal: Calendar,
    milestone_fields: dict[str, object],
    status_date: date | None,
) -> None:
    """#4696 (repro_F1): completed work ending on a day its calendar does not work.

    ``schedule()`` reads that ``actual_finish`` verbatim as the end of Saturday. A live
    milestone held at the start of the same Saturday is no later in working time, so
    the zero-variance percentiles must read the end of Saturday too, not its start.
    """
    calendars = {
        key: cal for key, cal in (("work", work_cal), ("ms", milestone_cal)) if cal is not None
    }
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 4, 5),
        tasks=[
            Task(
                id="T1",
                name="T1",
                duration=timedelta(0),
                calendar_id="ms" if milestone_cal is not None else None,
                **milestone_fields,  # type: ignore[arg-type]
            ),
            Task(
                id="T2",
                name="T2",
                duration=timedelta(days=1),
                actual_finish=_F1_SAT,
                calendar_id="work" if work_cal is not None else None,
            ),
        ],
        calendar=project_cal,
        calendars=calendars or None,
        status_date=status_date,
    )
    assert _cpm_reading(project) == (_F1_SAT, False)
    assert _readings(monte_carlo(project, runs=4, seed=1)) == {(_F1_SAT, False)}


def _zero_variance(project: Project) -> Project:
    """``project`` with every three-point estimate removed, so each run samples ``duration``."""
    for t in project.tasks:
        t.optimistic_duration = t.most_likely_duration = t.pessimistic_duration = None
    return project


@st.composite
def _recorded_edge_projects(draw: st.DrawFn) -> Project:
    """:func:`_plausible_projects` plus a closed milestone carrying the API's recorded edge.

    The shared strategy rarely closes a milestone, never one that finishes the
    project late in the plan, and never sets ``live_day_end_on``. The API hands that
    back for every milestone it last showed at the end of a day, and it decides a
    closed milestone's edge while a predecessor is still open (#4525). So a closed
    milestone at the end of a weekend day (#4641) never reached this property. This
    adds one closed milestone in the plan's first weeks, weekends included, that may
    record the end of its day and may follow an open one-day task, and gives every
    closed milestone already drawn the same two options. Half the time the drawn tasks
    are dropped, so the added milestone finishes the project. Half the time closed
    work on a Mon-Thu calendar also records its finish on the milestone's day, which
    on a Friday or a weekend is a day that work's own calendar does not work.
    """
    project = draw(_plausible_projects())
    if draw(st.booleans()):
        # Alone, so it finishes the project: the drawn tasks run up to 40 days.
        project.tasks, project.dependencies = [], []
    day = draw(st.dates(min_value=_ANCHOR, max_value=_ANCHOR + timedelta(days=27)))
    split = draw(st.integers(min_value=0, max_value=3))
    project.tasks.append(
        _closed(
            "closed",
            actual_start=max(_ANCHOR, day - timedelta(days=split)),
            actual_finish=day,
        )
    )
    if draw(st.booleans()):
        project.calendars = {
            **(project.calendars or {}),
            "fourday": _PLAUSIBLE_TASK_CALENDARS["fourday"],
        }
        span = draw(st.integers(min_value=0, max_value=3))
        project.tasks.append(
            _closed(
                "closed_work",
                draw(st.integers(min_value=1, max_value=3)),
                actual_start=max(_ANCHOR, day - timedelta(days=span)),
                actual_finish=day,
                calendar_id="fourday",
            )
        )
    for t in list(project.tasks):
        recorded = t.actual_finish or t.actual_start
        if t.duration != timedelta(0) or recorded is None or not engine._is_complete(t):
            continue
        if draw(st.booleans()):
            t.live_day_end_on = recorded
        if draw(st.booleans()):
            pred = Task(id=f"{t.id}_open", name="t", duration=timedelta(days=1))
            project.tasks.append(pred)
            project.dependencies.append(Dependency(predecessor_id=pred.id, successor_id=t.id))
    return project


@pytest.mark.fuzz
# The issue's repro: the gate profile's 200 draws rarely close a milestone that
# finishes the project, so it is pinned rather than left to the search.
@example(
    project=Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 16),
        tasks=[_closed("M", actual_start=_TUE, actual_finish=_TUE)],
    )
)
@example(
    project=Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 16),
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=1)),
            _closed("M", actual_finish=_SAT, live_day_end_on=_SAT),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="M")],
    )
)
@given(project=_recorded_edge_projects())
def test_zero_variance_reproduces_the_cpm_reading(project: Project) -> None:
    """Every percentile of a deterministic project is the CPM finish, edge included (#4601).

    The edge half is what a closed milestone finishing the project broke. This
    strategy does not draw pre-start finishes (no actual lands before the anchor);
    #4430 is covered by ``test_contract_fuzz.py::
    test_monte_carlo_zero_variance_equals_cpm_under_per_task_calendars`` and the
    pinned cases in ``test_monte_carlo_live_actual_start.py``.

    Split milestone actuals (#4458) are deliberately kept, although the issue
    suggested excluding them. They are most of the closed milestones this strategy
    draws that finish the project, so excluding them left the property almost
    nothing of this issue's class to check. #4458 settled which day such a
    milestone is shown on and linked from (``actual_finish``). Monte Carlo reads the
    shown instant off the same deterministic pass as schedule(), so the two readings
    must still agree.
    """
    project = _zero_variance(project)
    try:
        schedule(project)
    except SchedulerError:
        return
    expected = _cpm_reading(project)
    mc = _simulate(project)
    assert mc is not None
    assert _readings(mc) == {expected}


@pytest.mark.parametrize(
    ("lag_days", "estimates", "p50_at_day_start"),
    [
        # A samples above 5 days in every run, so its work runs into Monday and the
        # lag lands M at the end of Tuesday. Before #4697 a draw under 5.5 days was
        # read as a Friday finish, and the median run showed M at the start of Monday.
        (1, (5.0, 5.0, 6.0), False),
        (1, (5.0, 6.0, 12.0), None),
        (2, (5.0, 6.0, 12.0), None),
        (3, (5.0, 6.0, 12.0), None),
    ],
)
def test_each_uncertain_percentile_is_a_finish_cpm_can_produce(
    lag_days: int, estimates: tuple[float, float, float], p50_at_day_start: bool | None
) -> None:
    """Every percentile, reading included, is the CPM finish of some sampled duration.

    ``A`` samples within its estimate band, so each run's finish is exactly what
    :func:`schedule` gives for ``A`` at that whole-day duration: sometimes the end of
    a day, sometimes (the lag landing on a weekend) the start of a Monday. A
    percentile taken over shown days with no reading could not name which; one taken
    over working-time positions must be one of those CPM finishes.
    """
    mc = monte_carlo(_project(lag_days, a_estimates=estimates), runs=400, seed=7)
    assert mc.p50 <= mc.p80 <= mc.p95
    if p50_at_day_start is not None:
        assert mc.p50_at_day_start is p50_at_day_start
    cpm = {_cpm_reading(_project(lag_days, a_days=n)) for n in range(5, 13)}
    for reading in (
        (mc.p50, mc.p50_at_day_start),
        (mc.p80, mc.p80_at_day_start),
        (mc.p95, mc.p95_at_day_start),
    ):
        assert reading in cpm


def test_to_dict_carries_the_readings_and_defaults_are_end_of_day() -> None:
    mc = monte_carlo(_project(1), runs=5, seed=1)
    out = mc.to_dict()
    assert out["p50_at_day_start"] is True
    assert out["p80_at_day_start"] is True
    assert out["p95_at_day_start"] is True
    legacy = MonteCarloResult(
        project_id="p", runs=1, p50=MONDAY, p80=MONDAY, p95=MONDAY, distribution=[MONDAY]
    )
    assert (legacy.p50_at_day_start, legacy.p80_at_day_start, legacy.p95_at_day_start) == (
        False,
        False,
        False,
    )


# ---------------------------------------------------------------------------
# Properties over random projects: the percentiles stay quantiles of
# ``distribution``, and nothing moves for a project with no start-of-day finish.
# ---------------------------------------------------------------------------

_QUANTILES = ((0.50, "p50"), (0.80, "p80"), (0.95, "p95"))
_PROPERTY_RUNS = 64


def _simulate(project: Project) -> MonteCarloResult | None:
    # Seed 6 puts P95 of _outranked_start_of_day_project() on a Monday that a run's
    # start-of-day ``join`` shares with ``t3``'s part-way finish, which is the case
    # that project exists to pin. Seed 5 did so before each task got its own random
    # stream.
    try:
        return monte_carlo(project, runs=_PROPERTY_RUNS, seed=6, max_runs=None, max_tasks=None)
    except SchedulerError:
        return None


def _mixed_reading_project(most_likely_days: int = 5) -> Project:
    """Runs at one working-time position split between the end of Friday and the start of Monday.

    ``W`` always ends Friday. ``A`` samples 3..5 days: under 4 its work ends on
    Thursday and the 1-day lag lands ``M`` at the end of Friday; over 4 it ends on
    Friday and the lag lands ``M`` on Sunday, shown at the start of Monday. Every run
    finishes at the same working-time position. A finish is read by the day its work
    ends in (#4697), so the split is at 4 days, not at the 4.5 a nearest-day reading
    put it at.
    """
    w = Task(id="W", name="W", duration=timedelta(days=5))
    a = Task(
        id="A",
        name="A",
        duration=timedelta(days=3),
        optimistic_duration=timedelta(days=3),
        most_likely_duration=timedelta(days=most_likely_days),
        pessimistic_duration=timedelta(days=5),
    )
    m = Task(id="M", name="M", duration=timedelta(0))
    link = Dependency(
        predecessor_id="A", successor_id="M", dep_type=DependencyType.FS, lag=timedelta(days=1)
    )
    return Project(id="p", name="p", start_date=MONDAY, tasks=[w, a, m], dependencies=[link])


def _outranked_start_of_day_project() -> Project:
    """A start-of-day milestone shares its shown day with later-ending work (#4786).

    ``join`` is shown at the start of the day ``t3``'s fractional sampled finish
    lands on, so ``t3`` decides the run's finish (the end of that day) but the
    milestone's exclusive shown offset — a whole day — lifts the run's shown offset
    above its working-time position without changing its shown day.
    """
    t0 = Task(
        id="t0",
        name="t",
        duration=timedelta(days=5),
        percent_complete=20.0,
        optimistic_duration=timedelta(days=1),
        most_likely_duration=timedelta(days=10),
        pessimistic_duration=timedelta(days=23),
    )

    def link(p: str, s: str, kind: DependencyType = DependencyType.FS, lag: int = 0) -> Dependency:
        return Dependency(predecessor_id=p, successor_id=s, dep_type=kind, lag=timedelta(days=lag))

    return Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[
            t0,
            Task(id="t1", name="t", duration=timedelta(0)),
            Task(id="t2", name="t", duration=timedelta(days=1)),
            Task(id="t3", name="t", duration=timedelta(days=1)),
            Task(id="join", name="t", duration=timedelta(0)),
        ],
        dependencies=[
            link("t0", "t3"),
            link("t2", "t3", lag=1),
            link("t1", "t2"),
            link("t0", "t2", lag=1),
            link("t0", "join", DependencyType.SS),
            link("t2", "join", lag=1),
        ],
    )


def test_a_position_shared_by_friday_and_monday_runs_is_shown_on_the_monday() -> None:
    """Showing the Friday put P50 below its own quantile: 4% of runs on or before it."""
    mc = monte_carlo(_mixed_reading_project(), runs=200, seed=1)
    assert set(mc.distribution) == {date(2026, 8, 7), date(2026, 8, 10)}
    for day, at_start in (
        (mc.p50, mc.p50_at_day_start),
        (mc.p80, mc.p80_at_day_start),
        (mc.p95, mc.p95_at_day_start),
    ):
        assert (day, at_start) == (date(2026, 8, 10), True)


def test_a_few_monday_runs_do_not_drag_the_percentiles_onto_the_monday() -> None:
    """Mostly-Friday split: 193 runs end Friday, 7 start Monday; every percentile is Friday.

    Taking the latest reading at the position put P95 on the Monday with 96.5% of
    runs strictly before it.
    """
    mc = monte_carlo(_mixed_reading_project(most_likely_days=3), runs=200, seed=1)
    fri, mon = date(2026, 8, 7), date(2026, 8, 10)
    assert set(mc.distribution) == {fri, mon}
    assert mc.distribution.count(mon) < 0.05 * len(mc.distribution)
    for day, at_start in (
        (mc.p50, mc.p50_at_day_start),
        (mc.p80, mc.p80_at_day_start),
        (mc.p95, mc.p95_at_day_start),
    ):
        assert (day, at_start) == (fri, False)


@pytest.mark.fuzz
@example(project=_mixed_reading_project())
@example(project=_mixed_reading_project(most_likely_days=3))
@example(project=_outranked_start_of_day_project())
@given(project=_plausible_projects())
def test_each_percentile_is_a_quantile_of_the_distribution(project: Project) -> None:
    """PXX is a two-sided quantile of ``distribution`` (#4204).

    At least XX% of runs are shown on or before it, and fewer than XX% (plus one
    run) strictly before it.

    ``distribution`` places each run on its shown day, and the histogram, the
    confidence curve and the detail panel's P80 highlight all read it. A percentile
    shown on the Friday while the runs at its working-time position show the Monday
    would sit below its own quantile; one shown on the Monday because a handful of
    runs there do would sit above it. The ``1 / runs`` slack is numpy's linear
    interpolation between two ranks, not a tolerance on the rule.
    """
    mc = _simulate(project)
    if mc is None:
        return
    n = len(mc.distribution)
    for q, name in _QUANTILES:
        day = getattr(mc, name)
        share = sum(1 for d in mc.distribution if d <= day) / n
        assert share >= q - 1 / n, f"{name}={day} but only {share:.1%} of runs are on or before it"
        before = sum(1 for d in mc.distribution if d < day) / n
        assert before < q + 1 / n, f"{name}={day} but {before:.1%} of runs are strictly before it"


def test_an_outranked_start_of_day_milestone_does_not_move_the_percentile() -> None:
    """Known answer for the #4786 counterexample: P95 is ranked in working time.

    Three of the 64 runs finish with ``t3`` partway into Monday 03-30 and ``join`` at
    the start of that Monday. Their working-time position is ``t3``'s, so P95 is read
    from ``t3``'s finish: the END of Monday 03-30, not the start-of-day reading the
    milestone's whole-day shown offset would give. Before #4697 a position partway
    into Monday was read as the nearest day, the end of Friday 03-27; it is now the
    day the work ends in.
    """
    mc = _simulate(_outranked_start_of_day_project())
    assert mc is not None
    assert [mc.p50, mc.p80, mc.p95] == [date(2026, 3, 18), date(2026, 3, 25), date(2026, 3, 30)]
    assert not (mc.p50_at_day_start or mc.p80_at_day_start or mc.p95_at_day_start)


@pytest.mark.fuzz
# Skipped by the guard below: it pins the input that drove the exact comparison.
@example(project=_outranked_start_of_day_project())
@given(project=_plausible_projects())
def test_no_start_of_day_finish_reports_the_pre_4204_dates(project: Project) -> None:
    """Without a start-of-day finish, ranking by working time is ranking by shown day.

    Captures the per-run offsets :func:`_mc_percentiles` receives and replays the
    pre-#4204 rule on them — ``numpy.percentile`` over the SHOWN offsets, mapped
    through the same index — so the comparison is against the old algorithm itself,
    not a re-derivation of it.

    The precondition is that no run's shown offset exceeds its working-time
    position, compared exactly. Only a start-of-day milestone makes them differ, and
    it can do so without changing the run's shown day: outranked by work ending
    later on the same day, it still lifts the shown offset to the whole day. The two
    rules then interpolate between different numbers and can round to adjacent days
    (#4786, the ``@example``); comparing the offsets rounded to days missed that.
    """
    captured: list[tuple[np.ndarray, np.ndarray, list[date], date | None]] = []
    real = engine._mc_percentiles

    def spy(
        completion: np.ndarray,
        shown: np.ndarray,
        wd_index: list[date],
        floor: date | None,
        floor_at_start: bool,
        completed_end_of_day: date | None = None,
        *,
        mixed_calendars: bool = False,
    ) -> list[tuple[date, bool]]:
        captured.append((completion, shown, wd_index, floor))
        return real(
            completion,
            shown,
            wd_index,
            floor,
            floor_at_start,
            completed_end_of_day,
            mixed_calendars=mixed_calendars,
        )

    with patch.object(mc_run, "_mc_percentiles", spy):
        mc = _simulate(project)
    if mc is None:
        return
    completion, shown, wd_index, floor = captured[0]
    if (shown > completion).any() or (
        mc.p50_at_day_start or mc.p80_at_day_start or mc.p95_at_day_start
    ):
        return
    old = [
        engine._offset_to_date(float(o), wd_index, floor)
        for o in np.percentile(shown, [50, 80, 95])
    ]
    assert [mc.p50, mc.p80, mc.p95] == old


_WD = [MONDAY + timedelta(days=i) for i in range(5)]  # Mon..Fri
_WD_ORD = np.array([d.toordinal() for d in _WD], dtype=np.int64)


class TestIndexOverrunIsRefused:
    """An offset past a working-day index end raises; it is never clamped (#4429).

    The clamp onto the last indexed day is what let an undersized index report a
    plausible, silently early finish. The index is now sized to hold every reachable
    offset, so these paths are a backstop that a correct bound never reaches — which
    is why they are pinned directly rather than through ``monte_carlo()``.
    """

    def test_offset_to_date_refuses_past_the_end(self) -> None:
        # Exclusive EF == len is the last indexed day; one past it is off the index.
        assert engine._offset_to_date(5.0, _WD, None) == _WD[-1]
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._offset_to_date(6.0, _WD, None)

    def test_lag_term_refuses_past_the_end(self) -> None:
        delta = np.zeros(5, dtype=np.int32)
        assert engine._lag_term(delta, np.array([4.0]), from_finish=True).tolist() == [0.0]
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._lag_term(delta, np.array([1.0, 5.0]), from_finish=True)
        # A start falls in its day's cell: 4.5 starts on day 4, the last one.
        assert engine._lag_term(delta, np.array([4.5]), from_finish=False).tolist() == [0.0]
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            # A finish 0.5 into day 4 has exclusive key 5, one past the end.
            engine._lag_term(delta, np.array([4.5]), from_finish=True)

    def test_reference_offset_refuses_past_the_end(self) -> None:
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._to_reference_offset(np.array([6.0]), _WD_ORD, _WD_ORD)

    def test_index_offset_refuses_a_date_past_the_end(self) -> None:
        offset_of = {d: i for i, d in enumerate(_WD)}
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._index_offset(_WD[-1] + timedelta(days=3), offset_of, _WD)

    def test_index_offset_interior_gap_takes_the_next_working_day(self) -> None:
        # Mon..Fri, Mon, Tue: Saturday is inside the index but not a cell. It must
        # read as the next working day's offset (5), not the last cell (6) (#4714).
        wd = [*_WD, MONDAY + timedelta(days=7), MONDAY + timedelta(days=8)]
        offset_of = {d: i for i, d in enumerate(wd)}
        saturday = MONDAY + timedelta(days=5)
        assert engine._index_offset(saturday, offset_of, wd) == 5.0
        cal = engine.Calendar(working_days=0b0011111)
        assert engine._snapped_offset(saturday, cal, offset_of, 6.0) == 5.0
        assert engine._index_offset(MONDAY - timedelta(days=3), offset_of, wd) == 0.0
        assert engine._index_offset(wd[-1], offset_of, wd) == 6.0

    def test_milestone_lookups_refuse_past_the_end(self) -> None:
        idx = engine._McIndex([_WD_ORD], [engine.Calendar(working_days=0b0011111)])
        past = np.array([_WD_ORD[-1] + 3], dtype=np.int64)
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            idx.next_wd_offset(0, past)
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            idx.ordinal_at(0, np.array([5.0]))
        assert idx.prev_wd_ordinal(0, _WD_ORD[-1:]).tolist() == [int(_WD_ORD[-1])]
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            idx.prev_wd_ordinal(0, past)

    def test_lag_delta_snap_past_the_successor_index_is_refused(self) -> None:
        # FS +10 from the last cells snaps past a 5-day index: stored as the overrun
        # sentinel, and refused only when a run actually reads that cell.
        k = np.arange(5, dtype=np.float64)
        delta = engine._build_lag_delta(
            DependencyType.FS, timedelta(days=10), _WD_ORD, _WD_ORD, k, 5, 4, 0
        )
        assert (delta == engine._LAG_DELTA_OVERRUN).any()
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._lag_term(delta, np.array([4.0]), from_finish=True)

    def test_floor_snaps_refuse_past_the_end(self) -> None:
        offset_of = {d: i for i, d in enumerate(_WD)}
        cal = engine.Calendar(working_days=0b0011111)
        assert engine._snapped_offset(_WD[0], cal, offset_of, 4.0) == 0.0
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._snapped_offset(_WD[-1] + timedelta(days=3), cal, offset_of, 4.0)

    def test_sf_linked_floor_snap_refuses_past_the_end(self) -> None:
        # _mc_es_floors' own snap, taken only by an SF-linked task (#4218).
        cal = engine.Calendar(working_days=0b0011111)
        task = Task(id="B", name="B", duration=timedelta(days=1), planned_start=_WD[-1])
        project = Project(id="p", name="p", start_date=MONDAY, tasks=[task])
        key = id(cal)
        args = (project, {"B": task}, {"B": cal}, {"B": key})
        offset_of = {key: {d: i for i, d in enumerate(_WD)}}
        assert engine._mc_es_floors(*args, offset_of, {key: _WD}, frozenset({"B"}))["B"] == 4.0
        late = Task(
            id="B", name="B", duration=timedelta(days=1), planned_start=_WD[-1] + timedelta(days=3)
        )
        with pytest.raises(engine.InvalidScheduleInput, match="engine bug"):
            engine._mc_es_floors(
                project,
                {"B": late},
                {"B": cal},
                {"B": key},
                offset_of,
                {key: _WD},
                frozenset({"B"}),
            )


def _horizon(project: Project) -> date:
    """``engine._mc_horizon`` for a single-calendar ``project``."""
    g = engine._build_graph(project)
    topo = engine._topological_order(g)
    return engine._mc_horizon(
        project, {t.id: t for t in project.tasks}, g, topo, {t: project.calendar for t in topo}
    )


def _chain(**b_fields: object) -> Project:
    """``A`` (5d) -FS-> ``B`` (5d) on a Mon-Fri week starting ``MONDAY``.

    ``lag``, ``dep_type`` and ``status_date`` go to the link / project; every other
    keyword is a field of ``B``.
    """
    lag = b_fields.pop("lag", timedelta(0))
    dep_type = b_fields.pop("dep_type", DependencyType.FS)
    status_date = b_fields.pop("status_date", None)
    return Project(
        id="p",
        name="p",
        start_date=MONDAY,
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=5)),
            Task(id="B", name="B", duration=timedelta(days=5), **b_fields),  # type: ignore[arg-type]
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B", dep_type=dep_type, lag=lag)],  # type: ignore[arg-type]
        status_date=status_date,  # type: ignore[arg-type]
    )


class TestMcHorizon:
    """Direct checks of the calendar-date bound the Monte Carlo index is sized to (#4429).

    Each input that can push a finish later — a positive lag, an SNET pin, the data
    date, a far-future recorded actual — must move the horizon on its own, and the
    horizon must never precede what ``schedule()`` computes for the same project.
    """

    def test_baseline_covers_the_deterministic_finish(self) -> None:
        project = _chain()
        assert _horizon(project) >= schedule(project).project_finish

    def test_positive_lag_extends_the_horizon(self) -> None:
        lagged = _chain(lag=timedelta(days=40))
        a_finish = next(t for t in schedule(lagged).tasks if t.id == "A").early_finish
        assert a_finish is not None
        # B cannot start until 40 calendar days after A finishes.
        assert _horizon(lagged) >= a_finish + timedelta(days=40)
        assert _horizon(lagged) > _horizon(_chain())
        assert _horizon(lagged) >= schedule(lagged).project_finish

    def test_snet_pin_extends_the_horizon(self) -> None:
        pin = MONDAY + timedelta(days=200)
        pinned = _chain(planned_start=pin)
        # Five working days laid out from the pin: at least four calendar days later.
        assert _horizon(pinned) >= pin + timedelta(days=4)
        assert _horizon(pinned) >= schedule(pinned).project_finish

    def test_status_date_extends_the_horizon(self) -> None:
        status = MONDAY + timedelta(days=150)
        floored = _chain(status_date=status)
        assert _horizon(floored) >= status + timedelta(days=4)
        assert _horizon(floored) >= schedule(floored).project_finish

    def test_far_future_actual_finish_extends_the_horizon(self) -> None:
        finish = MONDAY + timedelta(days=400)
        done = _chain(actual_start=MONDAY + timedelta(days=7), actual_finish=finish)
        assert _horizon(done) >= finish
        assert _horizon(done) >= schedule(done).project_finish


class TestMcIndexSize:
    """``_mc_index_size`` counts the DENSEST calendar's working days to the horizon."""

    def test_sized_by_the_densest_calendar(self) -> None:
        horizon = MONDAY + timedelta(days=69)  # ten full weeks
        mondays = engine.Calendar(working_days=0b0000001)
        seven = engine.Calendar(working_days=0b1111111)
        assert engine._mc_index_size(horizon, MONDAY, [mondays], 0) == 10 + 30
        assert engine._mc_index_size(horizon, MONDAY, [mondays, seven], 0) == 70 + 30
        assert engine._mc_index_size(horizon, MONDAY, [seven], 3) == 70 + 3 + 30

    def test_every_calendar_index_reaches_the_horizon(self) -> None:
        horizon = MONDAY + timedelta(days=69)
        cals = [
            engine.Calendar(working_days=0b0000001),
            engine.Calendar(working_days=0b0001111),
            engine.Calendar(working_days=0b1111111),
        ]
        size = engine._mc_index_size(horizon, MONDAY, cals, 0)
        for cal in cals:
            assert engine._build_working_day_index(MONDAY, cal, size)[-1] >= horizon


class TestUndersizedIndexRaisesEndToEnd:
    """Force an undersized index through ``monte_carlo()``: it must raise, never report.

    The pre-#4429 failure was exactly this — a bound too small for the project — and
    it surfaced as a plausible early date. With the bound patched down, every input
    that reaches past the index (an SNET floor, a far-future actual, a long chain)
    has to hit a backstop instead of a clamp.
    """

    @pytest.mark.parametrize(
        "b_fields",
        [
            {"planned_start": MONDAY + timedelta(days=200)},
            {"status_date": MONDAY + timedelta(days=200)},
            {
                "actual_start": MONDAY + timedelta(days=7),
                "actual_finish": MONDAY + timedelta(days=200),
            },
            {"lag": timedelta(days=200)},
            # An SF-linked task floors through _mc_es_floors' own snap (#4218 path).
            {"dep_type": DependencyType.SF, "planned_start": MONDAY + timedelta(days=200)},
        ],
        ids=["snet", "status-date", "actual-finish", "lag", "sf-snet"],
    )
    def test_patched_small_bound_raises(self, b_fields: dict[str, object]) -> None:
        project = _chain(**b_fields)
        with (
            patch.object(mc_run, "_mc_index_size", return_value=20),
            pytest.raises(engine.InvalidScheduleInput, match="engine bug"),
        ):
            monte_carlo(project, runs=4, seed=1)


class TestPercentileOnAReferenceGapDay:
    """A percentile on a reference day no run occupies (#4691).

    A Mon-Thu team on a Mon-Fri project: the union reference ruler holds Friday,
    which neither task works, so run positions jump over it. P95 interpolated onto
    Friday and was reported as its end — 2026-03-06 — although every run, P50 and
    the CPM finish are the start of Monday 2026-03-09.

    The seeded case puts P95 between the start-of-Monday milestone runs and the few
    runs whose ``A`` ends part-way into that Monday. Since #4697 a draw over 4 days
    is such a run; ``A``'s pessimistic estimate and the seed are chosen so the
    interpolated P95 still lands on the Friday gap.
    """

    START = date(2026, 3, 2)  # Monday

    def _project(self) -> Project:
        return Project(
            id="p",
            name="p",
            start_date=self.START,
            calendars={"fourday": Calendar(working_days=0b0001111)},
            tasks=[
                Task(
                    id="A",
                    name="A",
                    duration=timedelta(days=2),
                    optimistic_duration=timedelta(days=2),
                    most_likely_duration=timedelta(days=3),
                    pessimistic_duration=timedelta(days=5),
                    calendar_id="fourday",
                ),
                Task(id="M", name="M", duration=timedelta(0), calendar_id="fourday"),
            ],
            dependencies=[
                Dependency(
                    predecessor_id="A",
                    successor_id="M",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=5),
                )
            ],
        )

    def test_p95_is_not_before_p50_or_any_run(self) -> None:
        project = self._project()
        # Seed 156 draws exactly 50 of the 1,000 ``A`` durations over 4 days, so P95
        # interpolates between the last start-of-Monday run and the first part-way
        # one, onto the Friday gap (seed 21 did before each task got its own
        # random stream).
        mc = monte_carlo(project, runs=1000, seed=156)
        finish = schedule(project).project_finish
        assert finish == date(2026, 3, 9)
        assert mc.p50 <= mc.p80 <= mc.p95
        for p in (mc.p50, mc.p80, mc.p95):
            assert min(mc.distribution) <= p <= max(mc.distribution)
            assert p >= finish
        assert (mc.p95, mc.p95_at_day_start) == (date(2026, 3, 9), True)

    def test_gap_reading_follows_the_latest_run_shown_below_it(self) -> None:
        """Unit view of the same shape: positions {4, 6}, the 4s shown at day 6.

        Reference offsets 1..6 are Mon 03-02 .. Fri 03-06 then Mon 03-09; offset 5 is
        the Friday gap. Ten runs at position 4 (a start-of-day milestone shown at the
        start of Monday) and one at position 6 put P95 halfway between them, on 5.
        """
        wd_index = [self.START + timedelta(days=i) for i in (0, 1, 2, 3, 4, 7)]
        completion = np.array([4.0] * 10 + [6.0])
        shown = np.array([6.0] * 11)
        out = engine._mc_percentiles(completion, shown, wd_index, None, False)
        assert out == [(date(2026, 3, 9), True)] * 3

    def test_gap_reading_unchanged_on_one_calendar(self) -> None:
        """No run below the gap is shown past it: the end of the day before ``k``."""
        wd_index = [self.START + timedelta(days=i) for i in range(10)]
        completion = np.array([3.0] * 10 + [7.0])  # P95 interpolates to exactly 5.0
        shown = completion.copy()
        out = engine._mc_percentiles(completion, shown, wd_index, None, False)
        # P95 interpolates to 5.0: the end of working day 5 (Friday 03-06).
        assert out[2] == (date(2026, 3, 6), False)

    def test_percentiles_are_clamped_non_decreasing(self) -> None:
        """A later percentile never reads before an earlier one.

        85 runs at position 4 are start-of-day milestones shown three reference days
        on (offset 7); 15 runs at position 5 are shown on their own day. P80 sits at
        position 4 and reads the start of day 7; P95 sits at 5, whose only shown day
        is 5 — earlier. It carries P80's reading forward instead.
        """
        wd_index = [self.START + timedelta(days=i) for i in range(10)]
        completion = np.array([4.0] * 85 + [5.0] * 15)
        shown = np.array([7.0] * 85 + [5.0] * 15)
        out = engine._mc_percentiles(completion, shown, wd_index, None, False)
        assert out == [(date(2026, 3, 8), True)] * 3
