"""SS/SF links out of a started task measure from its recorded start (#4523).

An in-progress task's ``early_start`` is the start of its *remaining-work* window
(ADR-0132), floored at the data date. Anchoring a start-side link (SS, SF) on it
re-applied the link's lag from the data date on every status update: with
``A -SS+10d-> B`` and ``A`` started on 03-02, a status update on 03-04 put ``B`` on
03-16 and one on 03-06, with nothing else changed, on 03-16 + 2 = 03-18. The lag
compounded without bound as the data date advanced.

The rule (ADR-0132 §2a): a live task with a recorded ``actual_start`` is measured
from that ``actual_start`` by its SS and SF successors, at any ``percent_complete``
— the start happened and does not move. Nothing else changes: FS/FF still measure
from the finish, a not-started task's start is its ``early_start``, and a completed
task is pinned at its actuals already. Because the start is history, its remaining
work cannot slip a successor through an SS/SF link, so such a link imposes no
late-date bound on it either.

The oracle is a property, not the other engine: moving only the data date (while it
stays before the link's own bound) must not move the successor.

In-progress work with **no** recorded start (progress entered as a percentage only,
which several write paths produce) is measured from its derived span start,
``scheduled_start`` (ADR-0752): the full duration backed off from its forecast
finish. That start is not history — it moves with the remaining work — so the link
keeps its late-date bound, and the successor follows the task's span rather than
the data date plus the lag.
"""

from __future__ import annotations

import itertools
import random
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Quantity,
    SchedulerError,
    Task,
    derive_value,
    engine,
    monte_carlo,
    schedule,
)

# 2026-03-02 is a Monday; 03-07/03-08 and 03-14/03-15 are weekends.
START = date(2026, 3, 2)
WEEKDAYS = 0b0011111
SIX_DAY = 0b0111111


def _project(
    pred: Task,
    dep_type: DependencyType,
    lag_days: int,
    status: date | None,
    *,
    succ_calendar: str | None = None,
) -> Project:
    succ = Task(id="B", name="B", duration=timedelta(days=3), calendar_id=succ_calendar)
    calendars = {"six": Calendar(working_days=SIX_DAY)} if succ_calendar else None
    return Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[pred, succ],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=dep_type,
                lag=timedelta(days=lag_days),
            )
        ],
        calendar=Calendar(working_days=WEEKDAYS),
        calendars=calendars,
        status_date=status,
    )


def _started(pct: float = 20.0, actual: date | None = START) -> Task:
    return Task(
        id="A",
        name="A",
        duration=timedelta(days=20),
        percent_complete=pct,
        actual_start=actual,
    )


def _b(project: Project) -> tuple[date, date]:
    res = schedule(project)
    b = next(t for t in res.tasks if t.id == "B")
    assert b.early_start is not None and b.early_finish is not None
    return b.early_start, b.early_finish


def test_issue_repro_ss_lag_is_not_re_added_on_each_status_update() -> None:
    """``A -SS+10d-> B``: 03-02 + 10 calendar days = Thu 03-12, at either data date."""
    first = _b(_project(_started(), DependencyType.SS, 10, date(2026, 3, 4)))
    second = _b(_project(_started(), DependencyType.SS, 10, date(2026, 3, 6)))
    assert first[0] == date(2026, 3, 12)
    assert second == first


def test_issue_repro_sf_lag_is_not_re_added_on_each_status_update() -> None:
    """``A -SF+10d-> B``: finish bound 03-01 + 10 = Wed 03-11, at either data date."""
    first = _b(_project(_started(), DependencyType.SF, 10, date(2026, 3, 4)))
    second = _b(_project(_started(), DependencyType.SF, 10, date(2026, 3, 6)))
    assert first[1] == date(2026, 3, 11)
    assert second == first


@pytest.mark.parametrize(
    ("dep_type", "lag", "pct", "actual", "succ_cal"),
    [
        (dt, lag, pct, actual, cal)
        for dt, lag, pct, actual, cal in itertools.product(
            (DependencyType.SS, DependencyType.SF),
            (7, 9, 15),
            (0.0, 20.0, 60.0),
            (START, date(2026, 3, 1)),  # a Monday, and a verbatim Sunday actual
            (None, "six"),
        )
    ],
)
def test_successor_is_invariant_to_the_data_date(
    dep_type: DependencyType, lag: int, pct: float, actual: date, succ_cal: str | None
) -> None:
    """Property: any two data dates before the link's bound give the same successor.

    The data date starts at 03-03, already past the recorded start, so the old
    anchor (the data-date-floored ``early_start``) differs from the recorded one in
    every case, and each lag is long enough that the bound is still ahead of at
    least one later data date — the loop must compare something, or the case
    proves nothing (asserted). Lags at or below the gap between the actual and the
    data date cannot discriminate (the data date holds ``B`` under either anchor),
    so they are covered by known answers instead. Covers SS and SF, a started task
    with and without progress, a verbatim non-working ``actual_start`` and a
    successor on a different calendar.
    """
    base = _b(
        _project(_started(pct, actual), dep_type, lag, date(2026, 3, 3), succ_calendar=succ_cal)
    )
    compared = 0
    for day in range(4, 20):
        status = date(2026, 3, day)
        if status >= base[0]:
            break
        moved = _b(_project(_started(pct, actual), dep_type, lag, status, succ_calendar=succ_cal))
        assert moved == base, f"data date {status} moved B from {base} to {moved}"
        compared += 1
    assert compared > 0, f"no data date before B's start {base[0]}: the case is vacuous"


@pytest.mark.parametrize("dep_type", [DependencyType.SS, DependencyType.SF])
@pytest.mark.parametrize("lag", [-2, 0])
def test_lead_or_zero_lag_from_a_started_task_known_answers(
    dep_type: DependencyType, lag: int
) -> None:
    """A lead or zero lag from a started task's 03-02 start is behind any later data date.

    The bound (03-02 + lag for SS; the working day before 03-02, or its eve with a
    positive lag, for SF) lies before the 03-04 data date, which therefore holds
    ``B`` — under either anchor, which is why these lags sit outside the property.
    """
    es, _ = _b(_project(_started(), dep_type, lag, date(2026, 3, 4)))
    assert es == date(2026, 3, 4)


def test_data_date_past_the_bound_still_floors_the_successor() -> None:
    """Unfinished work is never forecast into the past: the data date still floors B."""
    es, _ = _b(_project(_started(), DependencyType.SS, 2, date(2026, 3, 10)))
    assert es == date(2026, 3, 10)


@pytest.mark.parametrize("dep_type", [DependencyType.FS, DependencyType.FF])
def test_finish_links_still_track_the_remaining_work(dep_type: DependencyType) -> None:
    """FS/FF measure from the forecast finish, which does move with the data date."""
    first = _b(_project(_started(), dep_type, 2, date(2026, 3, 4)))
    second = _b(_project(_started(), dep_type, 2, date(2026, 3, 11)))
    assert second[1] > first[1]


@pytest.mark.parametrize("dep_type", [DependencyType.SS, DependencyType.SF])
def test_not_started_predecessor_is_unchanged(dep_type: DependencyType) -> None:
    """With no actual_start the start *is* the early start, data-date floor included."""
    pred = Task(id="A", name="A", duration=timedelta(days=20))
    first = _b(_project(pred, dep_type, 4, date(2026, 3, 4)))
    pred2 = Task(id="A", name="A", duration=timedelta(days=20))
    second = _b(_project(pred2, dep_type, 4, date(2026, 3, 6)))
    assert second[0] > first[0] or second[1] > first[1]


@pytest.mark.parametrize("dep_type", [DependencyType.SS, DependencyType.SF])
def test_completed_predecessor_is_unchanged(dep_type: DependencyType) -> None:
    """A completed task was already pinned at its actuals (ADR-0136)."""
    done = Task(
        id="A",
        name="A",
        duration=timedelta(days=5),
        percent_complete=100.0,
        actual_start=START,
        actual_finish=date(2026, 3, 6),
    )
    first = _b(_project(done, dep_type, 10, date(2026, 3, 4)))
    second = _b(_project(done, dep_type, 10, date(2026, 3, 6)))
    assert first == second


def test_started_predecessor_held_past_its_actual_by_a_predecessor() -> None:
    """Out-of-sequence progress: the recorded start, not the network slot, anchors SS.

    ``P -FS-> A`` would place ``A`` after 03-06, but ``A`` already started on 03-02.
    ``A -SS+3d-> B`` measures from 03-02 (B on 03-05), not from A's floored start.
    """
    p = Task(id="P", name="P", duration=timedelta(days=5))
    a = _started()
    b = Task(id="B", name="B", duration=timedelta(days=3))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[p, a, b],
        dependencies=[
            Dependency(predecessor_id="P", successor_id="A"),
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.SS,
                lag=timedelta(days=3),
            ),
        ],
        calendar=Calendar(working_days=WEEKDAYS),
    )
    res = {t.id: t for t in schedule(project).tasks}
    assert res["A"].early_start == date(2026, 3, 9)
    assert res["B"].early_start == date(2026, 3, 5)


def test_ss_link_out_of_a_started_task_imposes_no_late_bound_on_it() -> None:
    """A started task's remaining work cannot slip B through SS: it is not critical by it.

    ``A`` (started, 20d, 20%) -SS+2d-> ``B`` (30d) leaves ``B`` driving the finish. The
    old inversion gave ``A`` a late start of 03-04, floored to its early start, so a
    task with weeks of slack was reported critical. It now carries the float its
    remaining work actually has against the project finish.
    """
    a = _started()
    b = Task(id="B", name="B", duration=timedelta(days=30))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, b],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.SS,
                lag=timedelta(days=2),
            )
        ],
        calendar=Calendar(working_days=WEEKDAYS),
        status_date=date(2026, 3, 9),
    )
    res = {t.id: t for t in schedule(project).tasks}
    assert res["B"].is_critical
    assert not res["A"].is_critical
    assert res["A"].total_float is not None and res["A"].total_float > timedelta(0)
    assert res["A"].free_float == res["A"].total_float
    # The link still drives B (B sits on the data date, not on the link's 03-04).
    assert res["B"].early_start == date(2026, 3, 9)


def test_ss_link_out_of_a_started_task_is_reported_as_driving() -> None:
    """When the recorded start is what holds B, the link is B's driving edge."""
    a = _started()
    b = Task(id="B", name="B", duration=timedelta(days=3))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, b],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.SS,
                lag=timedelta(days=10),
            )
        ],
        calendar=Calendar(working_days=WEEKDAYS),
        status_date=date(2026, 3, 4),
    )
    res = schedule(project)
    assert {(e.predecessor_id, e.successor_id) for e in res.driving_edges} == {("A", "B")}


def test_milestone_successor_measures_from_the_recorded_start() -> None:
    """``A -SS+10d-> M``: M is the instant 03-12 at either data date."""

    def m(status: date) -> date | None:
        a = _started()
        ms = Task(id="M", name="M", duration=timedelta(0))
        project = Project(
            id="p",
            name="p",
            start_date=START,
            tasks=[a, ms],
            dependencies=[
                Dependency(
                    predecessor_id="A",
                    successor_id="M",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=10),
                )
            ],
            calendar=Calendar(working_days=WEEKDAYS),
            status_date=status,
        )
        return next(t for t in schedule(project).tasks if t.id == "M").early_start

    assert m(date(2026, 3, 4)) == m(date(2026, 3, 6)) == date(2026, 3, 12)


@pytest.mark.parametrize("dep_type", [DependencyType.SS, DependencyType.SF])
@pytest.mark.parametrize("lag", [0, 4, 10, 25])
@pytest.mark.parametrize("actual", [START, date(2026, 3, 1), None])
@pytest.mark.parametrize("status", [date(2026, 3, 3), date(2026, 3, 5)])
def test_monte_carlo_matches_schedule_on_a_zero_variance_project(
    dep_type: DependencyType, lag: int, actual: date | None, status: date
) -> None:
    """Zero-variance MC lands on the CPM finish (MC reads the recorded start too).

    ``B`` is long enough to drive the finish, so a Monte Carlo pass still anchoring
    on the remaining-work window would finish after ``schedule()``.
    """
    pred = _started(actual=actual)
    b = Task(id="B", name="B", duration=timedelta(days=30))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[pred, b],
        dependencies=[
            Dependency(
                predecessor_id="A", successor_id="B", dep_type=dep_type, lag=timedelta(days=lag)
            )
        ],
        calendar=Calendar(working_days=WEEKDAYS),
        status_date=status,
    )
    cpm = schedule(project).project_finish
    mc = monte_carlo(project, runs=20, seed=1)
    assert mc.p50 == mc.p95 == cpm


def test_per_task_calendar_holiday_on_the_bound() -> None:
    """The bound snaps on the successor's calendar, from the recorded start."""
    pred = _started()
    b = Task(id="B", name="B", duration=timedelta(days=3), calendar_id="hol")
    hol = Calendar(
        working_days=WEEKDAYS,
        exceptions=[DateRange(start=date(2026, 3, 12), end=date(2026, 3, 13))],
    )
    for status in (date(2026, 3, 4), date(2026, 3, 6)):
        project = Project(
            id="p",
            name="p",
            start_date=START,
            tasks=[pred, b],
            dependencies=[
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=10),
                )
            ],
            calendar=Calendar(working_days=WEEKDAYS),
            calendars={"hol": hol},
            status_date=status,
        )
        es = next(t for t in schedule(project).tasks if t.id == "B").early_start
        assert es == date(2026, 3, 16)


# ---------------------------------------------------------------------------
# In progress with no recorded actual_start: the derived span start
# ---------------------------------------------------------------------------


def _ab(project: Project) -> tuple[Task, Task]:
    res = {t.id: t for t in schedule(project).tasks}
    return res["A"], res["B"]


def test_no_actual_start_ss_measures_from_the_remaining_work() -> None:
    """``A`` (20d, 20%, no actual) ``-SS+6d-> B`` (#5182).

    The bar still starts on the derived span start — 02-26 at a 03-04 data date,
    03-03 at a 03-09 one — but the link measures from the remaining work, which
    the data date holds: B is 03-04 + 6 = Tue 03-10 and 03-09 + 6 = Sun 03-15,
    snapped to Mon 03-16. Measured from the derived span (#4523 to #5182) B was
    03-04 and 03-09, and a longer A at the same 20% moved it earlier still.
    """
    for status, span, b_start in (
        (date(2026, 3, 4), date(2026, 2, 26), date(2026, 3, 10)),
        (date(2026, 3, 9), date(2026, 3, 3), date(2026, 3, 16)),
    ):
        a, b = _ab(_project(_started(actual=None), DependencyType.SS, 6, status))
        assert a.scheduled_start == span
        assert b.early_start == b_start


@pytest.mark.parametrize(("pct", "lag"), [(20.0, 9), (20.0, 14), (60.0, 20), (60.0, 24)])
def test_no_actual_start_ss_successor_is_measured_from_early_start(pct: float, lag: int) -> None:
    """Property: B starts at ``next_wd(A.early_start + lag)``, never from the bar (#5182).

    Asserted over a range of data dates. The bar (``scheduled_start``) is still the
    derived span, earlier than the remaining work, so each case also proves the
    link does not read it.
    """
    weekdays = Calendar(working_days=WEEKDAYS)
    for day in range(3, 14):
        status = date(2026, 3, day)
        a, b = _ab(_project(_started(pct, actual=None), DependencyType.SS, lag, status))
        assert a.scheduled_start is not None and a.early_start is not None
        assert a.scheduled_start < a.early_start  # progress, so the span is earlier
        bound = engine._next_working_day(a.early_start + timedelta(days=lag), weekdays)
        assert b.early_start == bound, status
        derived = engine._next_working_day(a.scheduled_start + timedelta(days=lag), weekdays)
        assert b.early_start > derived or derived <= status, status


def test_no_actual_start_sf_successor_is_measured_from_early_start() -> None:
    """``A`` (20d, 20%, no actual) ``-SF+12d-> B`` at a 03-04 data date (#5182).

    A's bar starts 02-26, but the link measures from the remaining work: B finishes
    on 03-03 + 12 = Sun 03-15, snapped to Mon 03-16. Measured from the derived span
    it was 02-25 + 12 = Mon 03-09.
    """
    a, b = _ab(_project(_started(actual=None), DependencyType.SF, 12, date(2026, 3, 4)))
    assert a.scheduled_start == date(2026, 2, 26)
    assert b.early_finish == date(2026, 3, 16)


def test_no_actual_start_link_keeps_its_late_date_bound() -> None:
    """A link out of progress with no recorded start keeps its late-date bound.

    ``A`` (20d, 50%, no actual) ``-SS+16d-> B`` (30d) at a Mon 03-09 data date: A's
    bar starts 02-23, but the link measures from its remaining work (#5182), so B
    starts 03-09 + 16 = Wed 03-25 and drives the finish. A day's slip of A's
    remaining work moves its span, and so B, a day — so A is critical through the
    link, its free float is zero, and the link drives B. (A recorded start would
    bound nothing; see ``test_ss_link_out_of_a_started_task_imposes_no_late_bound_on_it``.)
    """
    a = _started(50.0, actual=None)
    b = Task(id="B", name="B", duration=timedelta(days=30))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, b],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.SS,
                lag=timedelta(days=16),
            )
        ],
        calendar=Calendar(working_days=WEEKDAYS),
        status_date=date(2026, 3, 9),
    )
    res = schedule(project)
    by = {t.id: t for t in res.tasks}
    assert by["A"].scheduled_start == date(2026, 2, 23)
    assert by["B"].early_start == date(2026, 3, 25)
    assert by["A"].is_critical and by["B"].is_critical
    assert by["A"].total_float == by["A"].free_float == timedelta(0)
    assert {(e.predecessor_id, e.successor_id) for e in res.driving_edges} == {("A", "B")}


def test_no_actual_start_with_no_elapsed_work_is_unchanged() -> None:
    """5% of 10 days rounds to no elapsed day: the span start is the early start."""
    pred = Task(id="A", name="A", duration=timedelta(days=10), percent_complete=5.0)
    a, b = _ab(_project(pred, DependencyType.SS, 3, date(2026, 3, 4)))
    assert a.scheduled_start == a.early_start == date(2026, 3, 4)
    assert b.early_start == date(2026, 3, 9)


# ---------------------------------------------------------------------------
# Monte Carlo's pre-start index pad reaches the span start
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("actual", [date(2025, 12, 1)])
@pytest.mark.parametrize("pct", [60.0, 95.0])
@pytest.mark.parametrize("sf_lag", [-5, 0, 3])
@pytest.mark.parametrize("ss_lag", [20, 40, 60])
def test_monte_carlo_pad_reaches_a_span_start_before_the_project_start(
    actual: date | None, pct: float, sf_lag: int, ss_lag: int
) -> None:
    """Zero-variance P50 equals the CPM finish when the span start precedes the plan.

    ``A`` (60d) has progress reaching back before the project start — a recorded
    pre-start ``actual_start`` (progress with no recorded start links from its early
    start since #5182, so it no longer reaches back) — and no data date.
    ``A -SF-> B`` places the SF-linked ``B`` before the project start, measured from
    that span start, and ``B -SS-> C`` carries it forward to the finish. Monte
    Carlo's index has to open early enough to hold ``B``
    (``_mc_pre_start_pad_days``, sized from :func:`engine._link_start`); sized from
    ``A``'s own floor instead, ``B`` clamps to the index start and ``C`` — the
    finish — lands weeks late.
    """
    a = Task(
        id="A", name="A", duration=timedelta(days=60), percent_complete=pct, actual_start=actual
    )
    b = Task(id="B", name="B", duration=timedelta(days=3))
    c = Task(id="C", name="C", duration=timedelta(days=2))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, b, c],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.SF,
                lag=timedelta(days=sf_lag),
            ),
            Dependency(
                predecessor_id="B",
                successor_id="C",
                dep_type=DependencyType.SS,
                lag=timedelta(days=ss_lag),
            ),
        ],
        calendar=Calendar(working_days=WEEKDAYS),
    )
    res = schedule(project)
    by = {t.id: t for t in res.tasks}
    assert by["B"].early_start is not None and by["B"].early_start < START  # the point
    mc = monte_carlo(project, runs=10, seed=1)
    assert mc.p50 == mc.p95 == res.project_finish


def test_monte_carlo_pad_auditor_shape() -> None:
    """``A`` (60d, 95%, no actual) ``-SF-5d-> B -SS+40d-> C``, no data date.

    Monte Carlo lands on the CPM finish. Since #5182 the SF link measures from A's
    early start (the project start, Mon 03-02), not from its derived span start
    57 working days earlier: the SF anchor is the working day before it, Fri 02-27,
    so B finishes 02-27 - 5 = Sun 02-22, snapped to Mon 02-23 (B runs 02-19..02-23,
    still before the project start, which the index pad must hold), and C starts
    02-19 + 40 = Tue 03-31, finishing Wed 04-01.
    """
    a = Task(id="A", name="A", duration=timedelta(days=60), percent_complete=95.0)
    b = Task(id="B", name="B", duration=timedelta(days=3))
    c = Task(id="C", name="C", duration=timedelta(days=2))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, b, c],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.SF,
                lag=timedelta(days=-5),
            ),
            Dependency(
                predecessor_id="B",
                successor_id="C",
                dep_type=DependencyType.SS,
                lag=timedelta(days=40),
            ),
        ],
        calendar=Calendar(working_days=WEEKDAYS),
    )
    assert schedule(project).project_finish == date(2026, 4, 1)
    assert monte_carlo(project, runs=10, seed=1).p50 == date(2026, 4, 1)


# ---------------------------------------------------------------------------
# No SS/SF route to the late-window floor
# ---------------------------------------------------------------------------

_FLOOR_SEARCH_NETWORKS = 2000


def _floor_search_network(seed: int) -> Project:
    """A small random progress network: SS/SF/FS/FF links with leads and lags,
    started tasks with and without a recorded ``actual_start`` (some on a weekend),
    per-task calendars, SNETs and an optional data date."""
    r = random.Random(seed)
    n = r.randint(2, 5)
    tasks = []
    for i in range(n):
        days = r.choice([0, 1, 1, 2, 3, 5])
        task = Task(id=f"T{i}", name=f"T{i}", duration=timedelta(days=days))
        if days and r.random() < 0.5:
            if r.random() < 0.5:
                task.actual_start = START + timedelta(days=r.randint(-2, 9))
            task.percent_complete = r.choice([0.0, 10.0, 50.0, 90.0])
        if r.random() < 0.3:
            task.calendar_id = r.choice(["six", "seven"])
        if r.random() < 0.2:
            task.planned_start = START + timedelta(days=r.randint(0, 10))
        tasks.append(task)
    deps = [
        Dependency(
            predecessor_id=f"T{i}",
            successor_id=f"T{j}",
            dep_type=r.choice(list(DependencyType)),
            lag=timedelta(days=r.randint(-3, 5)),
        )
        for j in range(1, n)
        for i in range(j)
        if r.random() < 0.5
    ]
    return Project(
        id="p",
        name="p",
        start_date=START,
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(working_days=WEEKDAYS),
        calendars={
            "six": Calendar(working_days=SIX_DAY),
            "seven": Calendar(working_days=0b1111111),
        },
        status_date=START + timedelta(days=r.randint(0, 12)) if r.random() < 0.7 else None,
    )


def test_no_ss_sf_route_reaches_the_late_window_floor_for_work() -> None:
    """The #3963 floor is not reached by any task with work in a seeded search.

    Before #4523 an SS/SF link out of an in-progress task inverted against its
    data-date-floored early start and pulled its late start below it, which the
    floor then raised back: this same search hits it on 6 of the 2,000 networks
    against the pre-#4523 engine (origin/main at 360cc305b), and on none now. A
    recorded start now bounds nothing, and every other link measures from the early
    start (#5182), so its inversion is already on the remaining window and no route
    is left. If this fails,
    a late date of some task with work is being produced by the floor again — find
    which inversion stopped matching its forward constraint.
    """
    hits = []
    for seed in range(_FLOOR_SEARCH_NETWORKS):
        project = _floor_search_network(seed)
        try:
            result = schedule(project)
        except SchedulerError:
            continue
        for t in result.tasks:
            if t.duration.days == 0:
                continue
            for q in (Quantity.LATE_START, Quantity.LATE_FINISH):
                d = derive_value(project, t.id, q, result=result)
                if any(c.kind == "late_window_floor" and c.is_binding for c in d.contributions):
                    hits.append((seed, t.id, q.value))
    assert hits == []


# --- #4527: an SNET still floors a started task's remaining work -------------------
#
# ``planned_start`` (SNET) after the data date parks a started task's remaining work on
# the SNET — "resume no earlier than" — while its span start stays on the recorded
# ``actual_start``. A 2026-10-18 audit read this as a defect because ADR-0132 §2's
# in-progress bullet omits the SNET; that bullet is what was wrong (its 2026-11-01 status
# note). The library README, the published conventions and the reference oracle all say
# the SNET holds every task, and the Gantt commits a drag of an in-progress bar as
# ``planned_start``, so dropping this floor would make every such drop snap back.
# Shared with the Rust engine as ``fixtures/progress_started_snet_resume.json``.

_SNET = date(2026, 3, 16)
_DATA_DATE = date(2026, 3, 4)


def _snet_project(*, snet: date | None, actual: date | None) -> Project:
    a = Task(
        id="A",
        name="A",
        duration=timedelta(days=10),
        percent_complete=20.0,
        actual_start=actual,
        planned_start=snet,
    )
    b = Task(id="B", name="B", duration=timedelta(days=3))
    return Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, b],
        dependencies=[
            Dependency(
                predecessor_id="A", successor_id="B", dep_type=DependencyType.FS, lag=timedelta(0)
            )
        ],
        calendar=Calendar(working_days=WEEKDAYS),
        status_date=_DATA_DATE,
    )


def _dates(project: Project) -> dict[str, tuple[date | None, date | None, date | None]]:
    return {
        t.id: (t.early_start, t.early_finish, t.scheduled_start) for t in schedule(project).tasks
    }


def test_snet_after_data_date_floors_started_work_and_keeps_its_span_start() -> None:
    """Started 03-02, 8 of 10 days left, data date 03-04, SNET Mon 03-16.

    Without the SNET the remaining work runs 03-04..03-13 and B starts 03-16. With it
    the remaining work resumes on the SNET (03-16..03-25), B follows on 03-26, and A's
    span still starts where the work actually started.
    """
    free = _dates(_snet_project(snet=None, actual=START))
    assert free["A"] == (date(2026, 3, 4), date(2026, 3, 13), START)
    assert free["B"][0] == date(2026, 3, 16)

    held = _dates(_snet_project(snet=_SNET, actual=START))
    assert held["A"] == (_SNET, date(2026, 3, 25), START)
    assert held["B"][0] == date(2026, 3, 26)

    project = _snet_project(snet=_SNET, actual=START)
    d = derive_value(project, "A", Quantity.EARLY_START)
    binding = [c.kind for c in d.contributions if c.is_binding]
    assert binding == ["planned_start_snet"]


def test_snet_at_or_before_data_date_moves_no_started_work() -> None:
    """An SNET the data date already passed holds nothing: the data date floors first."""
    baseline = _dates(_snet_project(snet=None, actual=START))
    for snet in (date(2026, 3, 3), _DATA_DATE):
        assert _dates(_snet_project(snet=snet, actual=START)) == baseline


def test_snet_floors_percent_only_progress_the_same_way() -> None:
    """Progress with no recorded start takes the same floor.

    Its span start is derived — the full 10 days backed off the forecast finish
    (ADR-0752) — so it moves with the remaining work: Thu 03-12, not 03-02.
    """
    held = _dates(_snet_project(snet=_SNET, actual=None))
    assert held["A"] == (_SNET, date(2026, 3, 25), date(2026, 3, 12))
    assert held["B"][0] == date(2026, 3, 26)


def test_snet_floor_on_started_work_holds_in_monte_carlo() -> None:
    """With no duration spread, every Monte Carlo run lands on ``schedule()``'s finish."""
    project = _snet_project(snet=_SNET, actual=START)
    finish = schedule(project).project_finish
    result = monte_carlo(project, runs=50, seed=4527)
    assert result.p50 == result.p95 == finish
