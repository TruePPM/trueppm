"""Zero-duration milestones are instants, not one-day tasks (#4079).

Standard CPM (PMBOK, MS Project, Primavera P6) treats a zero-duration activity as
a point in time, so adding a milestone to a finish-to-start chain never moves
anything downstream. The engine used to give every milestone a working day, which
delayed everything behind it by one working day per milestone on the path.

The central check here is a **property**, not a snapshot: inserting a milestone
into any FS link ``A -> B`` must leave every other task's dates and float exactly
as they were. A snapshot cannot catch this class — the cross-engine conformance
corpus agreed with itself for as long as both engines carried the extra day.
"""

from __future__ import annotations

import copy
import itertools
import random
from datetime import date, timedelta

import pytest
from hypothesis import example, given
from hypothesis import strategies as st

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Quantity,
    ScheduleResult,
    Task,
    derive_value,
    monte_carlo,
    schedule,
)

MON = date(2026, 1, 5)


def _task(tid: str, days: int) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(days=days))


def _dep(
    pred: str, succ: str, dep_type: DependencyType = DependencyType.FS, lag: int = 0
) -> Dependency:
    return Dependency(
        predecessor_id=pred, successor_id=succ, dep_type=dep_type, lag=timedelta(days=lag)
    )


def _project(
    tasks: list[Task], deps: list[Dependency], calendar: Calendar | None = None
) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=MON,
        tasks=tasks,
        dependencies=deps,
        calendar=calendar or Calendar(),
    )


def _by_id(p: Project) -> dict[str, Task]:
    return {t.id: t for t in schedule(p).tasks}


# ---------------------------------------------------------------------------
# Property: inserting a milestone into an FS link changes nothing (#4079)
# ---------------------------------------------------------------------------


@st.composite
def _networks_with_an_fs_link(
    draw: st.DrawFn,
) -> tuple[list[Task], list[Dependency], tuple[str, str], int, int, Calendar]:
    """A small random DAG, one FS link in it to split, and the lag on each side of M.

    A lead *into* M may pair with any lag out of it: M's project-start floor only
    sets where it is shown, so its successors measure from the instant below it
    and the lags compose (#4225). A lead *out of* M goes on that side alone,
    because the latest M can sit is the project-finish instant, and a successor's
    late dates measured back across it can reach that bound where the direct
    link's combined lag does not — true of any node inserted into a
    negatively-lagged link, not a property of milestones. The draw sets no data
    date, ``planned_start`` or actual: those still hold M and every lag out of it,
    so they are not composition-preserving (see
    ``test_a_data_date_floor_still_moves_the_successor``).
    """
    n = draw(st.integers(min_value=2, max_value=7))
    durations = draw(st.lists(st.sampled_from([0, 1, 2, 3, 5]), min_size=n, max_size=n))
    tasks = [_task(f"T{i}", d) for i, d in enumerate(durations)]
    a = draw(st.integers(min_value=0, max_value=n - 2))
    b = draw(st.integers(min_value=a + 1, max_value=n - 1))
    deps: list[Dependency] = []
    for i in range(n):
        for j in range(i + 1, n):
            if (i, j) == (a, b):
                continue
            if draw(st.booleans()) and draw(st.booleans()):
                deps.append(
                    _dep(
                        f"T{i}",
                        f"T{j}",
                        draw(st.sampled_from(list(DependencyType))),
                        draw(st.sampled_from([-2, 0, 0, 1, 3])),
                    )
                )
    lag_in = draw(st.sampled_from([-2, -1, 0, 0, 0, 1, 2, 3, 7]))
    lag_out = draw(st.sampled_from([-2, -1, 0, 0, 0, 1, 2, 3, 7]))
    if lag_out < 0 and lag_in != 0:
        lag_out = 0
    exceptions = (
        [DateRange(start=date(2026, 1, 14), end=date(2026, 1, 15))] if draw(st.booleans()) else []
    )
    return tasks, deps, (f"T{a}", f"T{b}"), lag_in, lag_out, Calendar(exceptions=exceptions)


def _effective_early_instant(day: date | None, t: Task, cal: Calendar) -> date:
    """The working-time position ``day`` (``t``'s early date) represents (#4207).

    For an ordinary (>0 duration) task every date field is unambiguous. A
    zero-duration task is placed as an instant (:func:`_place_milestone` in
    ``engine/milestones.py``) and *shown* on one of two adjacent working days —
    ``milestone_at_day_end`` records which, unconditionally, the moment the
    forward pass places it — so two schedules that land the same task on the
    same raw instant by different predecessor paths (one a direct zero-lag
    link, the other a composed lag through an intervening milestone) can
    legitimately disagree on which of those two days is shown. Folding the
    flag back in recovers the working-time position both agree on: a
    start-of-day reading is shown on the first working day at or after its
    instant (``_instant_day``), and a day shown "at day end" names the
    midnight after it, so it is the same position as the next *working* day
    shown "at day start" — Monday, not Saturday, for the end of a Friday.
    ``early_start``/``early_finish`` are the same field for a zero-duration
    task (both set to the same ``day`` in ``_forward_pass``), so this
    applies identically to either.
    """
    assert day is not None
    if t.duration == timedelta(0) and t.milestone_at_day_end:
        from trueppm_scheduler.engine import _next_working_day

        return _next_working_day(day + timedelta(days=1), cal)
    return day


def _possible_late_positions(day: date | None, t: Task, cal: Calendar) -> set[date]:
    """The working-time position(s) ``day`` (``t``'s late date) could represent (#4207).

    Unlike the early date, ``milestone_at_day_end`` does not tell us how a
    zero-duration task's *late* date was shown: ``_late_display`` (``engine/milestones.py``)
    sometimes returns ``task.early_start`` verbatim (so it carries the early
    flag), and otherwise picks between a start-of-day and an end-of-day reading
    of its own, using the early flag (``early[1]``) as one input among several —
    not a value this test can reconstruct from the public ``Task`` fields alone.
    Rather than guess which reading applied, return both candidate instants a
    shown day ``day`` could mean (the day itself, read as a start; or the next
    working day after it, if ``day`` were instead an end-of-day reading) and let
    the caller check for overlap. An ordinary (>0 duration) task has no such
    ambiguity and returns a single-element set.
    """
    assert day is not None
    if t.duration != timedelta(0):
        return {day}
    from trueppm_scheduler.engine import _next_working_day

    return {day, _next_working_day(day + timedelta(days=1), cal)}


def _float_agrees(t: Task, u: Task) -> bool:
    """Whether ``u``'s total float is the one ``t``'s implies, given each one's reading (#4207).

    Total float is measured between raw instants, not shown days, but a
    milestone's *own* float is measured to :func:`_float_late_instant`
    (``engine/milestones.py``, #4183), which caps a start-of-day reading's late instant at
    the last working day on or before ``project_finish`` and leaves an
    end-of-day reading's alone. That cap is the only place a milestone's early
    reading enters its float, so two schedules that agree on every raw instant
    but show a zero-duration task with opposite readings (``milestone_at_day_end``,
    see :func:`_effective_early_instant`) can report float that differs by the
    one day the cap removes: the end-of-day reading's float is the start-of-day
    reading's, or one working day more. It cannot be more than one — the
    uncapped late instant never passes the midnight after ``project_finish``, so
    only ``project_finish`` itself lies between it and the cap. With the same
    reading (and always for an ordinary task) the float must be identical.
    ``is_critical`` is ``total_float == 0`` here (nothing is complete), so it
    follows the same rule.
    """
    if t.duration != timedelta(0) or t.milestone_at_day_end == u.milestone_at_day_end:
        return u.total_float == t.total_float
    start, end = (t, u) if not t.milestone_at_day_end else (u, t)
    return end.total_float - start.total_float in (timedelta(0), timedelta(days=1))


@pytest.mark.fuzz
@example(
    # Critical-path case (#4207): T0 -SS(+1)-> T1, split (T1, T2) with
    # lag_in=-1/lag_out=+1. Found by scheduler:fuzz-deep ~1 in 20,000 examples —
    # too rare for the default "gate" profile to ever hit on its own.
    case=(
        [_task("T0", 0), _task("T1", 0), _task("T2", 0)],
        [_dep("T0", "T1", DependencyType.SS, lag=1)],
        ("T1", "T2"),
        -1,
        1,
        Calendar(),
    )
)
@example(
    # Off-critical-path case (#4207): T1 -SS(+3)-> T2, split (T2, T3) with
    # lag_in=-2/lag_out=+2, across a calendar exception. Found by
    # scheduler:fuzz-deep ~1 in 60,000 examples.
    case=(
        [_task("T0", 0), _task("T1", 2), _task("T2", 0), _task("T3", 0)],
        [_dep("T1", "T2", DependencyType.SS, lag=3)],
        ("T2", "T3"),
        -2,
        2,
        Calendar(exceptions=[DateRange(start=date(2026, 1, 14), end=date(2026, 1, 15))]),
    )
)
@example(
    # Float case (#4207): the same raw instants in both networks, but T3 is read
    # at the start of Tuesday directly and at the end of Monday through M, so
    # only the start-of-day reading's late instant is capped at the finish —
    # total float 0 (critical) directly, 1 through M. Found by
    # scheduler:fuzz-deep.
    case=(
        [_task("T0", 0), _task("T1", 2), _task("T2", 0), _task("T3", 0)],
        [_dep("T1", "T2", DependencyType.SS, lag=1)],
        ("T2", "T3"),
        -2,
        2,
        Calendar(),
    )
)
@example(
    # The same cap off the critical path (#4207): T6 carries 3 days of float
    # read at the start of Tuesday, 4 read at the end of Monday through M.
    case=(
        [
            _task("T0", 0),
            _task("T1", 3),
            _task("T2", 1),
            _task("T3", 3),
            _task("T4", 5),
            _task("T5", 0),
            _task("T6", 0),
        ],
        [
            _dep("T1", "T4", DependencyType.FF, lag=0),
            _dep("T4", "T5", DependencyType.SS, lag=1),
        ],
        ("T5", "T6"),
        -1,
        1,
        Calendar(),
    )
)
@example(
    # Weekend fold (#4207): T3 sits at Saturday midnight, shown at the start of
    # Monday directly and at the end of Friday through M. The same position:
    # the end of Friday folds to the next *working* day, Monday, not Saturday.
    case=(
        [_task("T0", 2), _task("T1", 1), _task("T2", 0), _task("T3", 0)],
        [_dep("T0", "T1"), _dep("T1", "T2", DependencyType.SS, lag=3)],
        ("T2", "T3"),
        -1,
        1,
        Calendar(),
    )
)
@example(
    # Exception-day fold (#4207): T2 is shown at the end of Tue 01-13 through M
    # and at the start of Fri 01-16 directly; 01-14/15 are a calendar exception,
    # so the end of Tuesday folds to Friday.
    case=(
        [_task("T0", 1), _task("T1", 0), _task("T2", 0)],
        [_dep("T0", "T1", DependencyType.SS, lag=9)],
        ("T1", "T2"),
        -1,
        1,
        Calendar(exceptions=[DateRange(start=date(2026, 1, 14), end=date(2026, 1, 15))]),
    )
)
@given(_networks_with_an_fs_link())
def test_inserting_a_milestone_into_an_fs_link_moves_nothing(
    case: tuple[list[Task], list[Dependency], tuple[str, str], int, int, Calendar],
) -> None:
    """Every original task keeps its working-time position and float; M sits on A's finish.

    ``A -FS(l1)-> M -FS(l2)-> B`` must schedule exactly as ``A -FS(l1+l2)-> B``:
    the milestone is a raw instant, never rounded to a working day, so calendar-day
    lags compose through it.

    That includes an ``A`` placed before the project start — an SF-only task
    (#4218), which the randomly drawn extra edges can make it. ``M`` is then
    *shown* at the project start (it is not SF-only itself), but ``B`` measures its
    lag from ``M``'s pre-floor instant, exactly as it would from ``A`` directly
    (#4225, the deterministic pin is
    ``test_a_milestone_floored_at_project_start_passes_its_raw_instant_on``).

    A zero-duration ``B`` compares its *early* date by working-time position
    (:func:`_effective_early_instant`), not raw equality (#4207): B's raw
    instant composes correctly through M either way, but which of the two
    adjacent working days it is *shown* on depends on whether the FS link
    that places it carried zero lag (direct, or into M) or a nonzero one (out
    of M) — a real display convention (:func:`_start_reading`, #4173), not a
    scheduling difference. B's *late* date inherits the same ambiguity by a
    path this test cannot always resolve from the public ``Task`` fields, so
    it is compared as an overlap of the two working-time positions ``day``
    could mean (:func:`_possible_late_positions`), not raw equality either.
    B's ``total_float`` and ``is_critical`` may differ by the one finish day
    the engine's start-of-day float cap removes (:func:`_float_agrees`,
    #4183). Those three are the only places the reading reaches a field
    compared here; ``free_float`` also reads it and is deliberately not
    compared. Every tolerance applies only to a task whose
    ``milestone_at_day_end`` differs between the two networks: only B (and
    any milestone inheriting B's reading over a zero-lag link) can flip, and
    only when ``A`` is read at the start of the day at B's instant, so ``A``
    still bounds ``project_finish`` identically in both networks and every
    other task's dates and float are compared exactly.

    The price of comparing by position: this property no longer notices a
    regression in *which* reading a milestone inherits (the #4079-era bug
    where a lagged link inherited its predecessor milestone's reading), because
    such a regression moves only the shown day, not the position.
    ``test_monte_carlo_agrees_with_cpm_through_a_completed_milestone_reached_by_lag``
    still pins that rule.
    """
    tasks, deps, (a, b), lag_in, lag_out, cal = case
    direct = _project(tasks, [*deps, _dep(a, b, lag=lag_in + lag_out)], cal)
    before = _by_id(direct)
    via_m = _project(
        [*tasks, _task("M", 0)],
        [*deps, _dep(a, "M", lag=lag_in), _dep("M", b, lag=lag_out)],
        cal,
    )
    after = _by_id(via_m)
    for tid, t in before.items():
        u = after[tid]
        assert _effective_early_instant(u.early_start, u, cal) == _effective_early_instant(
            t.early_start, t, cal
        ), tid
        assert _effective_early_instant(u.early_finish, u, cal) == _effective_early_instant(
            t.early_finish, t, cal
        ), tid
        if u.milestone_at_day_end == t.milestone_at_day_end:
            # Same reading: nothing reading-dependent can differ, so neither can
            # the late dates or the float — only a flipped reading earns slack.
            assert (u.late_start, u.late_finish) == (t.late_start, t.late_finish), tid
            assert u.total_float == t.total_float, tid
        else:
            assert _possible_late_positions(u.late_start, u, cal) & _possible_late_positions(
                t.late_start, t, cal
            ), tid
            assert _possible_late_positions(u.late_finish, u, cal) & _possible_late_positions(
                t.late_finish, t, cal
            ), tid
            assert _float_agrees(t, u), tid
        assert u.is_critical == (u.total_float == timedelta(0)), tid
    if lag_in == 0 and durations_of(tasks, a) > 0:
        # With no lag between work and M, M is shown on that work's finish day —
        # or on the project start, for an SF-only A finishing before it (#4223).
        a_finish = before[a].early_finish
        assert a_finish is not None
        assert after["M"].early_start == after["M"].early_finish == max(a_finish, MON)


def durations_of(tasks: list[Task], tid: str) -> int:
    return next(t.duration.days for t in tasks if t.id == tid)


def test_milestone_after_an_sf_only_predecessor_is_still_floored_at_project_start() -> None:
    """A zero-lag FS milestone does not inherit its predecessor's SF-only exemption (#4223).

    ``T0 -SF(-2cd)-> T2`` makes T2 SF-only (#4218), so T2 is scheduled before the
    project start (2025-12-31, a Wednesday, vs. the Monday 2026-01-05 project
    start). Chaining a zero-lag milestone off T2 (``T2 -FS(0)-> M``) does not carry
    T2's exemption forward: M's own only incoming link is FS, not SF, so
    ``_place_milestone`` floors M at the project start — identically to how an
    ordinary FS successor in the same position is floored (T3 below, linked
    directly to T2 with the combined lag, lands on the same day M does).

    This is the deterministic pin for a `scheduler:fuzz-deep` finding that turned
    out to be a test-precondition gap, not an engine bug: the general "inserting a
    milestone into an FS link moves nothing" property above still holds for every
    original task; only its extra "M sits exactly on A's finish" assertion was
    too strong for an A pulled before the project start by an unrelated SF edge.
    """
    tasks = [_task("T0", 0), _task("T1", 0), _task("T2", 1), _task("T3", 0)]
    sf_pred = _dep("T0", "T2", DependencyType.SF, lag=-2)

    direct = _by_id(_project(tasks, [sf_pred, _dep("T2", "T3", lag=-2)]))
    assert direct["T2"].early_finish == date(2025, 12, 31)  # SF-only: before project start
    assert direct["T3"].early_start == MON  # ordinary FS successor: floored at project start

    via_m = _by_id(
        _project(
            [*tasks, _task("M", 0)],
            [sf_pred, _dep("T2", "M", lag=0), _dep("M", "T3", lag=-2)],
            None,
        )
    )
    assert via_m["M"].early_start == via_m["M"].early_finish == MON  # floored, not T2's finish
    assert via_m["T3"].early_start == direct["T3"].early_start  # composition still holds


class TestProjectStartFloorIsDisplayOnly:
    """A milestone floored at the project start passes its raw instant on (#4225).

    The ``scheduler:fuzz-deep`` network from #4225: ``T1 -SF(-2cd)-> T2`` makes T2
    SF-only (#4218) and places it on 2025-12-31, before the Monday 2026-01-05
    project start. ``T2 -FS(2cd)-> T3`` measures from T2's raw instant (midnight
    2026-01-01), lands below the project start and is floored there. Inserting
    ``M`` (``T2 -FS-> M -FS(2cd)-> T3``) used to measure T3's lag from M's
    *floored* instant and move T3 a working day later. M is still shown at the
    project start; its successors measure from the instant below it.
    """

    @staticmethod
    def _networks() -> tuple[Project, Project]:
        tasks = [_task(f"T{i}", d) for i, d in enumerate([0, 0, 0, 0, 0, 2])]
        sf = _dep("T1", "T2", DependencyType.SF, lag=-2)
        direct = _project(tasks, [sf, _dep("T2", "T3", lag=2)])
        via_m = _project(
            [*copy.deepcopy(tasks), _task("M", 0)],
            [sf, _dep("T2", "M"), _dep("M", "T3", lag=2)],
        )
        return direct, via_m

    def test_a_milestone_floored_at_project_start_passes_its_raw_instant_on(self) -> None:
        direct, via_m = self._networks()
        before, after = _by_id(direct), _by_id(via_m)
        assert before["T2"].early_finish == date(2025, 12, 31)
        assert before["T3"].early_start == MON
        # M is shown at the project start, not on T2's pre-start finish ...
        assert after["M"].early_start == after["M"].early_finish == MON
        # ... and T3 lands where the direct link puts it, not a working day later.
        for tid, t in before.items():
            u = after[tid]
            assert (u.early_start, u.early_finish) == (t.early_start, t.early_finish), tid
            assert (u.late_start, u.late_finish) == (t.late_start, t.late_finish), tid
            assert (u.total_float, u.free_float) == (t.total_float, t.free_float), tid

    def test_the_floored_milestone_is_never_shown_late_before_early(self) -> None:
        _, via_m = self._networks()
        m = _by_id(via_m)["M"]
        assert m.late_start == m.late_finish == m.early_start == MON
        assert m.total_float == m.free_float == timedelta(0)

    def test_an_ordinary_successor_is_still_floored_at_the_project_start(self) -> None:
        # T2 -FS-> M -FS(0)-> W: M's link instant is 2026-01-01, W is not SF-only.
        tasks = [_task("T0", 0), _task("T2", 1), _task("M", 0), _task("W", 3)]
        p = _project(
            tasks,
            [
                _dep("T0", "T2", DependencyType.SF, lag=-2),
                _dep("T2", "M"),
                _dep("M", "W"),
            ],
        )
        got = _by_id(p)
        assert got["T2"].early_start < MON
        assert got["W"].early_start == MON

    def test_a_negative_lag_into_the_milestone_composes_too(self) -> None:
        # No SF: A on the project start, a -3cd lead into M floors M; the +3cd lag
        # out of M returns exactly to A's finish, as the direct lag-0 link does.
        tasks = [_task("A", 2), _task("B", 1)]
        direct = _by_id(_project(tasks, [_dep("A", "B")]))
        via_m = _by_id(
            _project(
                [*copy.deepcopy(tasks), _task("M", 0)],
                [_dep("A", "M", lag=-5), _dep("M", "B", lag=5)],
            )
        )
        assert via_m["M"].early_start == MON
        assert via_m["B"].early_start == direct["B"].early_start

    def test_a_data_date_floor_still_moves_the_successor(self) -> None:
        # The data date is not a display bound: an unreached milestone happens no
        # earlier than "as of now". Monday's start is the same working-time point as
        # Saturday 00:00, the close of the last working day before it, and a linked
        # milestone held there links from that earliest midnight (#4883), so the
        # 2cd lag lands on Monday 00:00 rather than Wednesday.
        a = _task("A", 1)
        a.actual_start, a.actual_finish = MON, MON
        p = _project([a, _task("M", 0), _task("B", 1)], [_dep("A", "M"), _dep("M", "B", lag=2)])
        p.status_date = date(2026, 1, 12)
        got = _by_id(p)
        assert got["M"].early_start == date(2026, 1, 12)
        assert got["B"].early_start == date(2026, 1, 12)

    def test_an_snet_floor_still_moves_the_successor(self) -> None:
        tasks = [_task("A", 1), _task("M", 0), _task("B", 1)]
        bare = _by_id(_project(copy.deepcopy(tasks), [_dep("A", "M"), _dep("M", "B", lag=2)]))
        tasks[1].planned_start = date(2026, 1, 12)
        got = _by_id(_project(tasks, [_dep("A", "M"), _dep("M", "B", lag=2)]))
        # The SNET still binds the link: B moves later than without it, but from
        # Saturday 00:00, the earliest midnight equivalent to Monday's start (#4883).
        assert got["B"].early_start > bare["B"].early_start
        assert got["B"].early_start == date(2026, 1, 12)

    def test_monte_carlo_agrees_with_cpm(self) -> None:
        for p in self._networks():
            result = schedule(p)
            mc = monte_carlo(p, runs=16, seed=1)
            assert mc.p50 == mc.p95 == result.project_finish

    def test_an_sf_only_successor_of_the_floored_milestone_agrees_with_monte_carlo(
        self,
    ) -> None:
        # M -SF-> X makes X SF-only, measured from M's pre-start link instant: the
        # Monte Carlo index must open early enough to hold it.
        tasks = [_task("T0", 0), _task("T2", 1), _task("M", 0), _task("X", 2), _task("Y", 1)]
        p = _project(
            tasks,
            [
                _dep("T0", "T2", DependencyType.SF, lag=-2),
                _dep("T2", "M"),
                _dep("M", "X", DependencyType.SF, lag=-3),
                _dep("X", "Y"),
            ],
        )
        result = schedule(p)
        x = next(t for t in result.tasks if t.id == "X")
        assert x.early_finish is not None
        assert x.early_finish < MON
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p95 == result.project_finish

    @pytest.mark.parametrize("lead", [-20, -60])
    def test_a_lead_longer_than_the_monte_carlo_pad_agrees_with_cpm(self, lead: int) -> None:
        # A lead into M puts its link instant ``lead`` days before the project
        # start, and the SF-only X follows it there. Monte Carlo's fixed pre-start
        # buffer is 14 days, so a shorter lead fits inside it whether or not the
        # pad accounts for the milestone's link instant; these do not. The lag out
        # of X reaches the finish, so an index that opens too late moves it.
        p = _project(
            [_task("A", 1), _task("M", 0), _task("X", 2), _task("Y", 1)],
            [
                _dep("A", "M", lag=lead),
                _dep("M", "X", DependencyType.SF),
                _dep("X", "Y", lag=-lead + 5),
            ],
        )
        result = schedule(p)
        x = next(t for t in result.tasks if t.id == "X")
        assert x.early_start is not None
        assert x.early_start < MON + timedelta(days=lead + 14)
        assert result.project_finish == date(2026, 1, 12)
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p95 == result.project_finish

    def test_derivation_cites_the_engines_value(self) -> None:
        # The value alone is read off the result; the binding is what derive_value
        # replays. Measuring M's FS link from its floored instant would cite it as
        # binding T3 at 2026-01-06 while the value says 2026-01-05.
        _, via_m = self._networks()
        result = schedule(via_m)
        for tid in ("M", "T3"):
            t = next(t for t in result.tasks if t.id == tid)
            for q, want in (
                (Quantity.EARLY_START, t.early_start),
                (Quantity.EARLY_FINISH, t.early_finish),
                (Quantity.LATE_START, t.late_start),
                (Quantity.LATE_FINISH, t.late_finish),
            ):
                d = derive_value(via_m, tid, q, result)
                assert d.value == want.isoformat(), (tid, q)
                assert d.binding is not None, (tid, q)
                assert d.binding.imposed_date == want, (tid, q, d.binding)
        t3 = derive_value(via_m, "T3", Quantity.EARLY_START, result)
        assert t3.binding is not None
        assert t3.binding.kind == "project_start"


# ---------------------------------------------------------------------------
# Known answers for every dependency type into and out of a milestone
# ---------------------------------------------------------------------------


class TestMilestoneLinkTypes:
    """``A`` is Mon 01-05 .. Fri 01-09; each case adds one milestone link."""

    def test_ss_into_a_milestone_is_the_start_of_the_predecessor(self) -> None:
        by_id = _by_id(
            _project([_task("A", 5), _task("M", 0)], [_dep("A", "M", DependencyType.SS)])
        )
        assert by_id["M"].early_start == MON

    def test_ff_into_a_milestone_is_the_end_of_the_predecessor(self) -> None:
        by_id = _by_id(
            _project([_task("A", 5), _task("M", 0)], [_dep("A", "M", DependencyType.FF)])
        )
        assert by_id["M"].early_start == date(2026, 1, 9)

    def test_ss_out_of_an_end_of_day_milestone_behaves_like_fs(self) -> None:
        by_id = _by_id(
            _project(
                [_task("A", 5), _task("M", 0), _task("B", 2)],
                [_dep("A", "M"), _dep("M", "B", DependencyType.SS)],
            )
        )
        assert by_id["M"].early_start == date(2026, 1, 9)
        assert by_id["B"].early_start == date(2026, 1, 12)

    def test_ff_out_of_a_milestone_finishes_the_successor_on_its_day(self) -> None:
        by_id = _by_id(
            _project(
                [_task("A", 5), _task("M", 0), _task("B", 2)],
                [_dep("A", "M"), _dep("M", "B", DependencyType.FF)],
            )
        )
        assert (by_id["B"].early_start, by_id["B"].early_finish) == (
            date(2026, 1, 8),
            date(2026, 1, 9),
        )

    def test_fs_lag_out_of_a_start_milestone_counts_from_its_day(self) -> None:
        """A project-start milestone +2 calendar days: Mon 01-05 -> Wed 01-07."""
        by_id = _by_id(_project([_task("M", 0), _task("A", 1)], [_dep("M", "A", lag=2)]))
        assert by_id["A"].early_start == date(2026, 1, 7)

    def test_milestone_chain_stays_on_the_driving_finish(self) -> None:
        """Consecutive milestones after work all sit on the same instant."""
        by_id = _by_id(
            _project(
                [_task("A", 5), _task("M1", 0), _task("M2", 0), _task("B", 1)],
                [_dep("A", "M1"), _dep("M1", "M2"), _dep("M2", "B")],
            )
        )
        assert by_id["M1"].early_start == by_id["M2"].early_start == date(2026, 1, 9)
        assert by_id["B"].early_start == date(2026, 1, 12)
        assert all(t.total_float == timedelta(0) for t in by_id.values())

    def test_snet_milestone_is_not_shown_before_its_floor(self) -> None:
        """An FS-driven end-of-Friday instant ties with an SNET of Monday; Monday wins."""
        m = Task(id="M", name="M", duration=timedelta(0), planned_start=date(2026, 1, 12))
        by_id = _by_id(
            _project([_task("A", 5), m, _task("B", 1)], [_dep("A", "M"), _dep("M", "B")])
        )
        assert by_id["M"].early_start == date(2026, 1, 12)
        assert by_id["B"].early_start == date(2026, 1, 12)

    def test_milestone_with_float_reports_it(self) -> None:
        """A side-branch milestone carries the branch's float, measured in working days."""
        by_id = _by_id(
            _project(
                [_task("A", 5), _task("S", 1), _task("M", 0), _task("B", 3)],
                [_dep("A", "B"), _dep("S", "M"), _dep("M", "B")],
            )
        )
        # S Mon 01-05; M end of Mon; B starts Mon 01-12 -> M may slip to end of Fri.
        assert by_id["M"].early_start == MON
        assert by_id["M"].late_start == date(2026, 1, 9)
        assert by_id["M"].total_float == timedelta(days=4)
        assert by_id["S"].total_float == timedelta(days=4)

    def test_milestone_resolves_to_the_latest_of_several_competing_predecessors(
        self,
    ) -> None:
        """Regression for #4259: ``_place_milestone``'s ``offer()``/``best`` pick

        among three real competing candidates of three different dependency types
        (not a floor vs. a single link), so ``best`` is reassigned via the
        ``nonlocal`` closure more than once before the function reads it back. A,
        B and C all feed ``M``; B's Friday finish is the latest and must win over
        A's Tuesday and C's Monday, and ``D`` must measure from that winner.
        """
        by_id = _by_id(
            _project(
                [_task("A", 2), _task("B", 5), _task("C", 1), _task("M", 0), _task("D", 2)],
                [
                    _dep("A", "M", DependencyType.FS),
                    _dep("B", "M", DependencyType.FS),
                    _dep("C", "M", DependencyType.SS),
                    _dep("M", "D", DependencyType.FS),
                ],
            )
        )
        assert by_id["M"].early_start == date(2026, 1, 9)
        assert by_id["D"].early_start == date(2026, 1, 12)
        assert by_id["D"].early_finish == date(2026, 1, 13)


class TestMilestoneAtDayEnd:
    """``milestone_at_day_end`` tells a renderer which edge of the shown day (#4079).

    ``early_start`` alone is ambiguous for a milestone: Friday may mean "end of
    Friday" (after work) or "start of Friday" (a floor). The Gantt used to draw
    every diamond at the start of its day, so a work-driven milestone overlapped
    its predecessor's last day and the FS arrow pointed backward.
    """

    def test_fs_after_work_is_end_of_day(self) -> None:
        by_id = _by_id(_project([_task("A", 5), _task("M", 0)], [_dep("A", "M")]))
        assert by_id["M"].early_start == date(2026, 1, 9)
        assert by_id["M"].milestone_at_day_end is True

    def test_project_start_milestone_is_start_of_day(self) -> None:
        by_id = _by_id(_project([_task("M", 0), _task("A", 1)], [_dep("M", "A")]))
        assert by_id["M"].early_start == MON
        assert by_id["M"].milestone_at_day_end is False

    def test_ss_from_work_is_start_of_day(self) -> None:
        by_id = _by_id(
            _project([_task("A", 5), _task("M", 0)], [_dep("A", "M", DependencyType.SS)])
        )
        assert by_id["M"].milestone_at_day_end is False

    def test_snet_floor_that_wins_is_start_of_day(self) -> None:
        m = Task(id="M", name="M", duration=timedelta(0), planned_start=date(2026, 1, 12))
        by_id = _by_id(_project([_task("A", 5), m], [_dep("A", "M")]))
        assert by_id["M"].early_start == date(2026, 1, 12)
        assert by_id["M"].milestone_at_day_end is False

    def test_chained_milestones_inherit_end_of_day(self) -> None:
        by_id = _by_id(
            _project(
                [_task("A", 5), _task("M1", 0), _task("M2", 0)],
                [_dep("A", "M1"), _dep("M1", "M2")],
            )
        )
        assert by_id["M1"].milestone_at_day_end is True
        assert by_id["M2"].milestone_at_day_end is True

    def test_work_is_never_flagged_and_a_closed_milestone_keeps_its_live_edge(self) -> None:
        """A milestone closed with actuals keeps the edge it had live (#4433).

        ``A -FS-> M``: live, M sits at the end of A's finish day, and closing it on
        that day — A finished — keeps it there, so it is flagged, as the live one
        is. Before #4433 a milestone pinned by actuals was never flagged and the
        API derived its end-of-day reading from the actuals itself.

        Since #5017 the sign-off pin is authoritative: the closed edge is the
        milestone's own hand-back (``live_day_end_on``, which the API passes on
        every run), never re-read from A, so without it the closed milestone sits
        at the start of its day whatever A recorded."""
        done = Task(
            id="M",
            name="M",
            duration=timedelta(0),
            actual_start=date(2026, 1, 9),
            actual_finish=date(2026, 1, 9),
            percent_complete=100.0,
            live_day_end_on=date(2026, 1, 9),
        )
        a_done = Task(
            id="A",
            name="A",
            duration=timedelta(days=5),
            actual_start=MON,
            actual_finish=date(2026, 1, 9),
            percent_complete=100.0,
        )
        live = _by_id(_project([_task("A", 5), _task("M", 0), _task("B", 1)], [_dep("A", "M")]))
        by_id = _by_id(_project([a_done, done, _task("B", 1)], [_dep("A", "M")]))
        assert live["M"].milestone_at_day_end is True
        assert by_id["M"].milestone_at_day_end is True
        assert not by_id["A"].milestone_at_day_end and not by_id["B"].milestone_at_day_end
        done.live_day_end_on = None
        assert _by_id(_project([a_done, done], [_dep("A", "M")]))["M"].milestone_at_day_end is False

    def test_open_work_does_not_decide_a_closed_milestones_edge(self) -> None:
        """A milestone signed off before its predecessor finished sits at the start of its day.

        ``A -FS(+1)-> M -FS-> B`` with M closed on Fri 03-05 and A still open
        (#4525, the audit's FS-only repro): A at 3, 4, 5 or 6 days must leave M,
        B and the project finish where they are. Reading A's forecast flipped M's
        edge on every extra day, so A=4 finished on Tuesday, A=5 on Monday and
        A=6 on Tuesday again — a longer task finishing the project earlier."""

        def finish(a_days: int) -> tuple[bool, date, date]:
            p = Project(
                id="p",
                name="p",
                start_date=date(2027, 3, 1),
                tasks=[
                    Task(id="A", name="A", duration=timedelta(days=a_days)),
                    Task(id="M", name="M", duration=timedelta(0), actual_finish=date(2027, 3, 5)),
                    Task(id="B", name="B", duration=timedelta(days=2)),
                ],
                dependencies=[
                    Dependency(
                        predecessor_id="A",
                        successor_id="M",
                        dep_type=DependencyType.FS,
                        lag=timedelta(days=1),
                    ),
                    Dependency(predecessor_id="M", successor_id="B"),
                ],
            )
            r = schedule(p)
            t = {x.id: x for x in r.tasks}
            assert t["B"].early_start is not None
            return t["M"].milestone_at_day_end, t["B"].early_start, r.project_finish

        assert {finish(d) for d in (3, 4, 5, 6)} == {(False, date(2027, 3, 5), date(2027, 3, 8))}

    @pytest.mark.parametrize("dep_type", list(DependencyType))
    def test_monte_carlo_does_not_follow_open_work_into_a_closed_milestone(
        self, dep_type: DependencyType
    ) -> None:
        """Monte Carlo freezes a closed milestone's edge from completed work only (#4525).

        ``P -FS-> A(2d) -X(+1)-> M -FS-> B(10d)`` with M closed on Fri 03-05 and P
        and A open, for FS, FF and SF. B dominates the finish, so the finish is a
        function of M's edge alone. Lengthening P moves both A's start, which SF
        is measured from, and A's finish, which FS and FF are measured from,
        across the sign-off day. The edge is frozen once per run set from
        the deterministic pass. When that pass read open work's forecast, P's
        length decided it, so every run's finish followed P's *most-likely*
        duration while the sampled one never could. Neither may: deterministic P
        at 1..5 days and a three-point P sampled across that range all give one
        finish.

        An SS proposal from work is always a start-of-day reading
        (``_milestone_proposal``), so SS from a task with work could never move
        the edge under either rule. The one SS link that can is a zero-lag SS
        from a *milestone*, which carries that milestone's own reading over. So
        for SS, A is an open milestone and the lag is 0: A sits at the end of P's
        finish day and would pull M to the end of Friday once P reaches it. Each
        of the four cases places M at the end of Friday for some P, so each fails
        if open predecessors are read.
        """
        ss = dep_type is DependencyType.SS

        def project(p_task: Task) -> Project:
            return Project(
                id="p",
                name="p",
                start_date=date(2027, 3, 1),
                tasks=[
                    p_task,
                    Task(id="A", name="A", duration=timedelta(days=0 if ss else 2)),
                    Task(
                        id="M",
                        name="M",
                        duration=timedelta(0),
                        actual_finish=date(2027, 3, 5),
                        percent_complete=100.0,
                    ),
                    Task(id="B", name="B", duration=timedelta(days=10)),
                ],
                dependencies=[
                    Dependency(predecessor_id="P", successor_id="A"),
                    Dependency(
                        predecessor_id="A",
                        successor_id="M",
                        dep_type=dep_type,
                        lag=timedelta(days=0 if ss else 1),
                    ),
                    Dependency(predecessor_id="M", successor_id="B"),
                ],
            )

        finishes = set()
        for days in (1, 2, 3, 4, 5):
            p = project(Task(id="P", name="P", duration=timedelta(days=days)))
            mc = monte_carlo(p, runs=16, seed=1)
            assert mc.p50 == mc.p95 == schedule(p).project_finish
            finishes.add(mc.p50)
        sampled = project(
            Task(
                id="P",
                name="P",
                duration=timedelta(days=2),
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=2),
                pessimistic_duration=timedelta(days=5),
            )
        )
        mc = monte_carlo(sampled, runs=64, seed=3)
        finishes.update({mc.p50, mc.p95})
        assert finishes == {date(2027, 3, 18)}

    def test_closing_on_the_live_day_end_freezes_the_edge_with_work_still_open(
        self,
    ) -> None:
        """``live_day_end_on`` keeps a closed milestone's live end-of-day edge (#4525).

        ``A(Mon..Wed) -FS-> M -FS-> B(2d)``. Live, M sits at the end of Wednesday
        and the project finishes Friday. Sign M off on Wednesday while A is still
        open, then complete A: with the caller handing back the live run's day,
        the finish never moves. Without it, closing M first pulled the finish to
        Thursday and completing A pushed it back to Friday — progress recorded
        in an ordinary order made the forecast oscillate."""
        wed = date(2027, 3, 3)

        def run(m_closed: bool, a_done: bool, freeze: date | None) -> tuple[bool, date]:
            a = Task(id="A", name="A", duration=timedelta(days=3))
            if a_done:
                a = Task(
                    id="A",
                    name="A",
                    duration=timedelta(days=3),
                    actual_start=date(2027, 3, 1),
                    actual_finish=wed,
                    percent_complete=100.0,
                )
            m = Task(id="M", name="M", duration=timedelta(0), live_day_end_on=freeze)
            if m_closed:
                m = Task(
                    id="M",
                    name="M",
                    duration=timedelta(0),
                    actual_finish=wed,
                    percent_complete=100.0,
                    live_day_end_on=freeze,
                )
            r = schedule(
                Project(
                    id="p",
                    name="p",
                    start_date=date(2027, 3, 1),
                    tasks=[a, m, Task(id="B", name="B", duration=timedelta(days=2))],
                    dependencies=[
                        Dependency(predecessor_id="A", successor_id="M"),
                        Dependency(predecessor_id="M", successor_id="B"),
                    ],
                )
            )
            return {t.id: t for t in r.tasks}["M"].milestone_at_day_end, r.project_finish

        fri, thu = date(2027, 3, 5), date(2027, 3, 4)
        assert run(False, False, None) == (True, fri)
        assert run(True, False, wed) == (True, fri)
        assert run(True, True, wed) == (True, fri)
        # With nothing handed back, neither open nor completed work decides the
        # edge: the sign-off pin alone does, the start of its day (#5017).
        assert run(True, False, None) == (False, thu)
        assert run(True, True, None) == (False, thu)
        # Ignored on a live milestone: its edge is always computed.
        assert run(False, False, date(2027, 3, 10)) == (True, fri)

    @pytest.mark.parametrize("kind", list(DependencyType))
    def test_reopening_work_behind_a_weekend_close_moves_nothing(
        self, kind: DependencyType
    ) -> None:
        """A milestone closed after work on its own non-working day freezes its edge (#4641).

        ``A(4d) -FS+4d-> M -kind-> S`` on a seven-day project, ``M`` on a Mon-Fri
        calendar and closed on Saturday 01-10. The run that closes it shows ``M`` at
        the end of Saturday, so the API hands that day back as ``live_day_end_on``.
        Reopening ``A`` then keeps that edge and moves no successor. Before #4641
        the closing run showed ``M`` at the start of Saturday, nothing was handed
        back, and reopening ``A`` pulled ``S`` a day earlier.

        Since #4703 the closing run reads ``M`` at the start of Saturday: ``A``'s
        FS+4d proposal is shown on Monday, after the sign-off, so it no longer
        gives the end of the recorded day. Nothing is handed back, and reopening
        ``A`` still moves nothing — the property this test exists for. The end of a
        non-working recorded day stays covered through ``live_day_end_on`` by the
        ``progress_closed_milestone_non_working_day_after_work`` fixture (``M2``).
        """
        sat = date(2026, 1, 10)

        def run(a_done: bool, freeze: date | None) -> tuple[Task, Task]:
            pct = 100.0 if a_done else 50.0
            a = Task(id="A", name="A", duration=timedelta(days=4), percent_complete=pct)
            m = Task(
                id="M",
                name="M",
                duration=timedelta(0),
                actual_finish=sat,
                calendar_id="five",
                live_day_end_on=freeze,
            )
            r = schedule(
                Project(
                    id="p",
                    name="p",
                    start_date=MON,
                    calendar=Calendar(working_days=0b1111111),
                    calendars={"five": Calendar(working_days=0b0011111)},
                    tasks=[a, m, Task(id="S", name="S", duration=timedelta(days=1))],
                    dependencies=[
                        Dependency(predecessor_id="A", successor_id="M", lag=timedelta(days=4)),
                        Dependency(predecessor_id="M", successor_id="S", dep_type=kind),
                    ],
                )
            )
            by_id = {t.id: t for t in r.tasks}
            return by_id["M"], by_id["S"]

        closed_m, closed_s = run(a_done=True, freeze=None)
        assert (closed_m.early_finish, closed_m.milestone_at_day_end) == (sat, False)
        # What the API persists and hands back on the next run (services.py).
        handed_back = closed_m.early_finish if closed_m.milestone_at_day_end else None
        reopened_m, reopened_s = run(a_done=False, freeze=handed_back)
        assert reopened_m.milestone_at_day_end is False
        assert (reopened_s.early_start, reopened_s.early_finish) == (
            closed_s.early_start,
            closed_s.early_finish,
        )

    @pytest.mark.parametrize("a_open", [False, True], ids=["a_done", "a_open"])
    def test_a_frozen_day_that_is_not_the_recorded_day_does_not_hold(self, a_open: bool) -> None:
        """Signed off on a later day than it was live: the frozen edge does not carry (#4525).

        Live, M sat at the end of Wednesday after A, but M was signed off on
        Friday. Carrying "end of day" to Friday would slip B a working day for a
        sign-off that waited on nothing — the #4433 bug — so a ``live_day_end_on``
        naming another day is ignored, and M sits at the start of Friday, where
        B starts.

        The ``a_open`` case is the one that tests the date key itself: with A
        done the freeze is already off because no predecessor is open, so a key
        that only checked "was a day handed back" would pass there. With A still
        open, only the date comparison keeps the stale Wednesday edge from
        holding on Friday."""
        if a_open:
            a = Task(id="A", name="A", duration=timedelta(days=3))
        else:
            a = Task(
                id="A",
                name="A",
                duration=timedelta(days=3),
                actual_start=date(2027, 3, 1),
                actual_finish=date(2027, 3, 3),
                percent_complete=100.0,
            )
        p = Project(
            id="p",
            name="p",
            start_date=date(2027, 3, 1),
            tasks=[
                a,
                Task(
                    id="M",
                    name="M",
                    duration=timedelta(0),
                    actual_finish=date(2027, 3, 5),
                    percent_complete=100.0,
                    live_day_end_on=date(2027, 3, 3),
                ),
                Task(id="B", name="B", duration=timedelta(days=1)),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(predecessor_id="M", successor_id="B"),
            ],
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["M"].milestone_at_day_end is False
        assert by_id["B"].early_start == date(2027, 3, 5)

    @pytest.mark.parametrize("change", ["corrected_actual", "link_deleted"])
    def test_the_handed_back_edge_stands_after_a_change_to_closed_work(self, change: str) -> None:
        """The sign-off pin is authoritative, hand-back included (ADR-0136, #5017).

        T (done Mon..Wed) -FS-> S (closed Wed) -FS-> U, with the previous run's
        end-of-Wednesday handed back. Correct T's finish to Tuesday, or delete the
        link, and S stays at the end of Wednesday, U on Thursday. Releasing the
        edge on such a change (#4525 as first written) read where T's link placed
        S, and that reading was not monotone in T's finish (#5017)."""
        wed = date(2027, 3, 3)
        t_done = Task(
            id="T",
            name="T",
            duration=timedelta(days=3),
            actual_start=date(2027, 3, 1),
            actual_finish=date(2027, 3, 2) if change == "corrected_actual" else wed,
            percent_complete=100.0,
        )
        s = Task(
            id="S",
            name="S",
            duration=timedelta(0),
            actual_finish=wed,
            percent_complete=100.0,
            live_day_end_on=wed,
        )
        deps = [Dependency(predecessor_id="S", successor_id="U")]
        if change == "corrected_actual":
            deps.append(Dependency(predecessor_id="T", successor_id="S"))
        p = Project(
            id="p",
            name="p",
            start_date=date(2027, 3, 1),
            tasks=[t_done, s, Task(id="U", name="U", duration=timedelta(days=1))],
            dependencies=deps,
        )
        by_id = {x.id: x for x in schedule(p).tasks}
        assert by_id["S"].milestone_at_day_end is True
        assert by_id["U"].early_start == date(2027, 3, 4)

    def test_live_day_end_on_round_trips_through_to_dict(self) -> None:
        t = Task(id="M", name="M", duration=timedelta(0), live_day_end_on=date(2027, 3, 3))
        assert t.to_dict()["live_day_end_on"] == "2027-03-03"
        assert Task.from_dict(t.to_dict()).live_day_end_on == date(2027, 3, 3)

    def test_a_stale_input_value_is_overwritten(self) -> None:
        stale = Task(id="M", name="M", duration=timedelta(0), milestone_at_day_end=True)
        by_id = _by_id(_project([stale, _task("A", 1)], [_dep("M", "A")]))
        assert by_id["M"].milestone_at_day_end is False

    def test_round_trips_through_to_dict(self) -> None:
        m = _by_id(_project([_task("A", 5), _task("M", 0)], [_dep("A", "M")]))["M"]
        assert m.to_dict()["milestone_at_day_end"] is True
        assert Task.from_dict(m.to_dict()).milestone_at_day_end is True


# ---------------------------------------------------------------------------
# Monte Carlo and the derivation graph follow the same convention
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("tasks", "deps", "finish"),
    [
        (
            [_task("A", 5), _task("M", 0), _task("B", 5)],
            [_dep("A", "M"), _dep("M", "B")],
            date(2026, 1, 16),
        ),
        ([_task("M0", 0), _task("A", 5)], [_dep("M0", "A")], date(2026, 1, 9)),
        ([_task("A", 5), _task("M", 0)], [_dep("A", "M")], date(2026, 1, 9)),
        ([_task("M", 0), _task("A", 1)], [_dep("M", "A", lag=2)], date(2026, 1, 7)),
    ],
)
def test_monte_carlo_p50_equals_cpm_on_milestone_chains(
    tasks: list[Task], deps: list[Dependency], finish: date
) -> None:
    """Deterministic durations: every percentile is the CPM finish, with no extra day."""
    p = _project(tasks, deps)
    assert schedule(p).project_finish == finish
    mc = monte_carlo(p, runs=16, seed=7)
    assert mc.p50 == mc.p80 == mc.p95 == finish


def test_monte_carlo_agrees_with_cpm_through_a_completed_milestone_reached_by_lag() -> None:
    """#4205 regression: a completed milestone predecessor, read fresh.

    ``_completed_edge_constraints`` reads a completed milestone's own display
    reading off a scratch ``_forward_pass`` run and used to inherit it onto a
    successor unconditionally — even across a nonzero lag, proposing a midnight
    the predecessor never occupied. This is the completed-predecessor sibling of
    the live-predecessor case :func:`test_monte_carlo_p50_equals_cpm_on_milestone_chains`
    already covers; that one never exercises this function, because a live
    predecessor's edge is read by :func:`_mc_milestone_bounds` instead — only a
    *completed* one is fixed at simulation time via ``completed_edge``.

    ``M``'s own instant lands on Sunday 2026-01-11 (the #4173 non-working snap
    gives it ``start_display=True``); ``T1``'s raw instant (``M``'s instant + the
    2-day lag) lands on Tue 2026-01-13, whose previous day (Mon 2026-01-12) *is*
    a working day — so the ``after_non_working`` override in
    ``_mc_milestone_bounds`` cannot mask a wrong inherited reading here, unlike
    most inputs of this shape.
    """
    t0 = _task("T0", 5)
    m = Task(id="M", name="M", duration=timedelta(0), percent_complete=100.0)
    t1 = _task("T1", 0)
    p = _project(
        [t0, m, t1],
        [_dep("T0", "M", lag=1), _dep("M", "T1", lag=2)],
    )
    result = schedule(p)
    mc = monte_carlo(p, runs=48, seed=1, max_runs=None, max_tasks=None)
    assert mc.p50 == mc.p80 == mc.p95 == result.project_finish


@pytest.mark.parametrize(
    "quantity",
    [Quantity.EARLY_START, Quantity.EARLY_FINISH, Quantity.LATE_START, Quantity.LATE_FINISH],
)
@pytest.mark.parametrize("tid", ["A", "M", "B"])
def test_derivation_cites_a_real_constraint_around_a_milestone(
    quantity: Quantity, tid: str
) -> None:
    """ADR-0218 faithfulness: the binding term's date is the engine's own value.

    Before the derivation replayed the milestone rule, ``M``'s early start was
    attributed to no constraint at all — the FS term imposed Monday while the
    engine reports Friday.
    """
    p = _project(
        [_task("A", 5), _task("M", 0), _task("B", 5)],
        [_dep("A", "M"), _dep("M", "B", DependencyType.SS)],
    )
    d = derive_value(p, tid, quantity)
    assert d.binding is not None
    assert d.binding.imposed_date is not None
    assert d.binding.imposed_date.isoformat() == d.value
    if tid == "M" and quantity in (Quantity.EARLY_START, Quantity.EARLY_FINISH):
        assert d.binding.source_task_id == "A"
    if tid == "A" and quantity is Quantity.LATE_FINISH:
        assert d.binding.source_task_id == "M"


def test_free_float_derivation_matches_the_engine_for_a_milestone() -> None:
    p = _project(
        [_task("A", 5), _task("S", 1), _task("M", 0), _task("B", 3)],
        [_dep("A", "B"), _dep("S", "M"), _dep("M", "B")],
    )
    by_id = _by_id(p)
    for tid in ("S", "M"):
        d = derive_value(p, tid, Quantity.FREE_FLOAT)
        assert d.value == by_id[tid].free_float.days


# ---------------------------------------------------------------------------
# Every late date is seeded from the project's finish instant (#4157)
# ---------------------------------------------------------------------------


def test_an_unlinked_terminal_milestone_seeds_ordinary_work_from_its_instant() -> None:
    """A Saturday SNET milestone ends the project at Saturday's midnight.

    The engine seeds T0's late finish from that instant — Friday — while the
    result's ``project_finish`` is the Monday the milestone is *shown* on. The
    derivation used to replay the milestone rule only when T0 or a neighbor was a
    milestone, so it cited a non-binding Monday and blamed a pullback that never
    ran.
    """
    m = _task("M", 0)
    m.planned_start = date(2026, 1, 17)  # a Saturday
    p = _project([_task("T0", 2), m], [])
    assert schedule(p).project_finish == date(2026, 1, 19)

    lf = derive_value(p, "T0", Quantity.LATE_FINISH)
    assert lf.value == "2026-01-16"
    assert [(c.kind, c.imposed_date, c.is_binding) for c in lf.contributions] == [
        ("project_finish", date(2026, 1, 16), True)
    ]
    ls = derive_value(p, "T0", Quantity.LATE_START)
    assert ls.value == "2026-01-15"
    assert [(c.kind, c.imposed_date, c.is_binding) for c in ls.contributions] == [
        ("project_finish", date(2026, 1, 16), False),
        ("duration_from_late_finish", date(2026, 1, 15), True),
    ]


@st.composite
def _networks_with_floored_milestones(draw: st.DrawFn) -> Project:
    """A small random DAG where some tasks carry an SNET floor, weekends included.

    An SNET on a zero-duration task that no link reaches is what lets a milestone
    end the project at an instant other than the end of the latest finish day,
    which is the seed every late date in the network is derived from.
    """
    n = draw(st.integers(min_value=1, max_value=6))
    tasks: list[Task] = []
    for i in range(n):
        t = _task(f"T{i}", draw(st.sampled_from([0, 0, 1, 2, 3, 5])))
        if draw(st.booleans()):
            t.planned_start = MON + timedelta(days=draw(st.integers(min_value=0, max_value=20)))
        tasks.append(t)
    deps: list[Dependency] = []
    for i in range(n):
        for j in range(i + 1, n):
            if draw(st.booleans()) and draw(st.booleans()):
                deps.append(
                    _dep(
                        f"T{i}",
                        f"T{j}",
                        draw(st.sampled_from(list(DependencyType))),
                        draw(st.sampled_from([0, 0, 1, 3])),
                    )
                )
    return _project(tasks, deps)


@pytest.mark.fuzz
@given(_networks_with_floored_milestones())
def test_every_date_derivation_cites_the_engines_own_value(p: Project) -> None:
    """ADR-0218 faithfulness over random networks with terminal SNET milestones.

    For every task and every date quantity, the derivation reports the engine's
    value and exactly one term binds, at that value. Float values agree too.

    A matching date is not enough: #4157 reported the right late finish through
    the wrong term, because a pullback reached the same day the misplaced seed
    missed. So the seed is checked on its own: every ordinary task on the one
    calendar cites the same ``project_finish`` date, and a task with no
    successor is bound by it.
    """
    result = schedule(p)
    has_succ = {d.predecessor_id for d in p.dependencies}
    seeds: set[date | None] = set()
    for t in result.tasks:
        if t.duration.days > 0:
            lf = derive_value(p, t.id, Quantity.LATE_FINISH, result)
            seed = next(c for c in lf.contributions if c.kind == "project_finish")
            seeds.add(seed.imposed_date)
            if t.id not in has_succ:
                assert lf.binding is seed, t.id
        assert len(seeds) <= 1, seeds
    for t in result.tasks:
        for q in (
            Quantity.EARLY_START,
            Quantity.EARLY_FINISH,
            Quantity.LATE_START,
            Quantity.LATE_FINISH,
        ):
            d = derive_value(p, t.id, q, result)
            assert d.value == getattr(t, q.value).isoformat(), (t.id, q)
            binding = [c for c in d.contributions if c.is_binding]
            assert binding == [d.binding], (t.id, q)
            assert d.binding is not None
            assert d.binding.imposed_date is not None
            assert d.binding.imposed_date.isoformat() == d.value, (t.id, q)
        for q in (Quantity.TOTAL_FLOAT, Quantity.FREE_FLOAT):
            assert derive_value(p, t.id, q, result).value == getattr(t, q.value).days


# ---------------------------------------------------------------------------
# A terminal milestone that reads as start of day keeps its predecessor's float (#4174)
# ---------------------------------------------------------------------------


class TestTerminalMilestoneLateSeed:
    """``A(4d) -FS+2d-> M``: M sits at Sunday midnight, shown as the start of Monday.

    Slipping A one working day moves M to Monday midnight, which is still shown as
    the start of Monday, so the project finish does not move and A has one day of
    total float. The engine used to seed M's late instant at the raw finish instant
    (Sunday), so it gave A zero float and put it on the critical path.

    ``A -FS+1d-> M`` is a different case. M sits at Saturday midnight, shown as the
    end of Friday. A one-day slip moves M to Sunday midnight, which #4173 shows as
    the start of Monday. That is a real move of the shown finish, so A's zero float
    is correct there, which matches MS Project.
    """

    def _project(self, lag: int, a_start: date | None = None) -> Project:
        a = _task("A", 4)
        a.planned_start = a_start
        return _project([a, _task("M", 0)], [_dep("A", "M", lag=lag)])

    def test_start_of_day_terminal_milestone_leaves_its_predecessor_float(self) -> None:
        result = schedule(self._project(lag=2))
        by_id = {t.id: t for t in result.tasks}
        assert result.project_finish == date(2026, 1, 12)
        assert by_id["M"].milestone_at_day_end is False
        assert by_id["A"].total_float == timedelta(days=1)
        assert by_id["A"].late_finish == date(2026, 1, 9)
        assert not by_id["A"].is_critical
        assert result.critical_path == ["M"]
        # M itself has no float and is not shown past the finish.
        assert by_id["M"].total_float == timedelta(0)
        assert by_id["M"].late_start == by_id["M"].early_start == date(2026, 1, 12)

    def test_slipping_the_predecessor_by_its_float_leaves_the_finish(self) -> None:
        """One day moves M from Sunday to Monday midnight, both shown as Monday; two
        days move the finish."""
        assert schedule(self._project(lag=2, a_start=date(2026, 1, 6))).project_finish == (
            date(2026, 1, 12)
        )
        assert schedule(self._project(lag=2, a_start=date(2026, 1, 7))).project_finish == (
            date(2026, 1, 14)
        )

    def test_end_of_day_terminal_milestone_keeps_its_predecessor_critical(self) -> None:
        """FS+1 is not a bug. A one-day slip moves the shown finish from Friday to
        Monday, so A has no float. This guards against re-widening the seed."""
        result = schedule(self._project(lag=1))
        by_id = {t.id: t for t in result.tasks}
        assert result.project_finish == date(2026, 1, 9)
        assert by_id["M"].milestone_at_day_end is True
        assert by_id["A"].total_float == timedelta(0)
        assert by_id["A"].is_critical
        assert result.critical_path == ["A", "M"]
        slipped = schedule(self._project(lag=1, a_start=date(2026, 1, 6)))
        assert slipped.project_finish == date(2026, 1, 12)

    def test_derivation_cites_the_seed_the_engine_used(self) -> None:
        for lag, a_late_finish in ((2, "2026-01-09"), (1, "2026-01-08")):
            p = self._project(lag=lag)
            result = schedule(p)
            for q in (Quantity.LATE_START, Quantity.LATE_FINISH, Quantity.TOTAL_FLOAT):
                d = derive_value(p, "M", q, result)
                assert d.binding is not None
            lf = derive_value(p, "A", Quantity.LATE_FINISH, result)
            assert lf.value == a_late_finish
            assert lf.binding is not None
            assert lf.binding.source_task_id == "M"


# ---------------------------------------------------------------------------
# Free float before a start-of-day milestone counts by its shown position (#4180)
# ---------------------------------------------------------------------------


class TestFreeFloatBeforeStartOfDayMilestone:
    """``A(4d) -FS+2d-> M``: M sits at Sunday midnight, shown as the start of Monday.

    A one-day slip of A moves M to Monday midnight: the same working position, the
    same shown day and reading. So A has one day of free float. Free float used to
    compare the raw instants, which reported zero.

    A→M still drives M (#4704): it is the link that places M, and removing it moves
    M to the project start. A driving edge is a link that binds its successor or has
    zero free float; the two part whenever the slip runs through time the
    successor's position does not count, as here.

    ``A -FS+1d-> M`` stays zero: Saturday midnight is shown as the end of Friday, and
    the one-day slip lands on Sunday midnight, shown as the start of Monday (#4173).
    """

    def _project(self, lag: int, *, tail: bool = False, a_start: date | None = None) -> Project:
        a = _task("A", 4)
        a.planned_start = a_start
        tasks = [a, _task("M", 0)]
        deps = [_dep("A", "M", lag=lag)]
        if tail:
            tasks.append(_task("B", 1))
            deps.append(_dep("M", "B"))
        return _project(tasks, deps)

    @staticmethod
    def _edges(result: ScheduleResult) -> set[tuple[str, str]]:
        return {(e.predecessor_id, e.successor_id) for e in result.driving_edges}

    @pytest.mark.parametrize("tail", [False, True])
    def test_start_of_day_milestone_leaves_its_predecessor_free_float(self, tail: bool) -> None:
        p = self._project(lag=2, tail=tail)
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        assert by_id["M"].early_start == date(2026, 1, 12)
        assert by_id["M"].milestone_at_day_end is False
        assert by_id["A"].free_float == timedelta(days=1)
        assert ("A", "M") in self._edges(result)
        assert derive_value(p, "A", Quantity.FREE_FLOAT, result).value == 1
        # The slip the float promises leaves M where it was; one more day moves it.
        slipped = _by_id(self._project(lag=2, tail=tail, a_start=date(2026, 1, 6)))["M"]
        assert (slipped.early_start, slipped.milestone_at_day_end) == (date(2026, 1, 12), False)
        slipped2 = _by_id(self._project(lag=2, tail=tail, a_start=date(2026, 1, 7)))["M"]
        assert slipped2.early_start == date(2026, 1, 14)

    @pytest.mark.parametrize("tail", [False, True])
    def test_end_of_day_milestone_keeps_its_predecessor_driving(self, tail: bool) -> None:
        """FS+1 is not a bug: the slip moves M's shown day from Friday to Monday."""
        p = self._project(lag=1, tail=tail)
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        assert (by_id["M"].early_start, by_id["M"].milestone_at_day_end) == (
            date(2026, 1, 9),
            True,
        )
        assert by_id["A"].free_float == timedelta(0)
        assert ("A", "M") in self._edges(result)
        assert derive_value(p, "A", Quantity.FREE_FLOAT, result).value == 0
        slipped = _by_id(self._project(lag=1, tail=tail, a_start=date(2026, 1, 6)))["M"]
        assert slipped.early_start == date(2026, 1, 12)

    def test_successor_lag_caps_the_free_instant(self) -> None:
        """A live successor link out of M caps how far its free instant may move.

        ``A(4d) -FS+2d-> M -FS+1d-> B``: taken alone, M's start-of-day reading
        would admit Monday midnight, same as the plain ``tail=True`` case above
        (whose ``M -FS-> B`` carries no lag). But M's own ``FS+1d`` link to B
        carries a *calendar-day* lag downstream: proposing Monday midnight for M
        would propose Tuesday midnight to B, a day later than B's actual early
        instant. So the cap pulls M's free instant back to the raw Sunday
        midnight, and A keeps zero free float, not one day. ``W`` is unrelated
        work that gives A total float to spend, so a bug that drops the cap is
        not masked by A already being critical.
        """
        p = _project(
            [_task("A", 4), _task("M", 0), _task("B", 1), _task("W", 15)],
            [_dep("A", "M", lag=2), _dep("M", "B", lag=1)],
        )
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        assert by_id["A"].total_float > timedelta(0)
        assert by_id["A"].free_float == timedelta(0)
        assert ("A", "M") in self._edges(result)
        assert derive_value(p, "A", Quantity.FREE_FLOAT, result).value == 0


def _advance_working_days(d: date, n: int, cal: Calendar) -> date:
    while n > 0:
        d += timedelta(days=1)
        if cal.is_working_day(d):
            n -= 1
    return d


@st.composite
def _networks_with_milestones(draw: st.DrawFn) -> Project:
    """A small random DAG with milestones and non-negative calendar-day lags.

    Every link type, so the definitional float properties below also cover FF and
    SF links into and out of milestones — the backward-pass and free-float twins
    of the forward rule #4272 and #4273 changed.
    """
    n = draw(st.integers(min_value=2, max_value=6))
    tasks = [_task(f"T{i}", draw(st.sampled_from([0, 0, 1, 2, 3, 5]))) for i in range(n)]
    deps: list[Dependency] = []
    for i in range(n):
        for j in range(i + 1, n):
            if draw(st.booleans()):
                deps.append(
                    _dep(
                        f"T{i}",
                        f"T{j}",
                        draw(st.sampled_from(list(DependencyType))),
                        draw(st.sampled_from([0, 0, 1, 2, 3])),
                    )
                )
    return _project(tasks, deps)


@pytest.mark.fuzz
@given(_networks_with_milestones())
def test_total_float_is_the_slip_the_finish_absorbs(p: Project) -> None:
    """Definitional total float (#4174): slipping a live work task by its total
    float must not move the project's finish, and one more working day must.

    The two sides use different measures. "Does not move" compares the shown
    ``project_finish``, because a milestone moving from Saturday to Sunday midnight
    is shown on a different day (#4173) and so counts as a slip. "Must move" also
    accepts a change in the finish instant's working position, because a
    start-of-day milestone and a work task ending the same day are shown on the
    same date even though the instant has moved.
    """
    from trueppm_scheduler.engine import _milestone_instants, _next_working_day

    def position(q: Project) -> date:
        return _next_working_day(_milestone_instants(q)[2], q.calendar)

    result = schedule(p)
    base_position = position(p)
    for t in result.tasks:
        if t.duration.days == 0:
            continue
        assert t.early_start is not None
        tf = t.total_float.days
        for slip, moves in ((tf, False), (tf + 1, True)):
            shifted = copy.deepcopy(p)
            pinned = next(x for x in shifted.tasks if x.id == t.id)
            pinned.planned_start = _advance_working_days(t.early_start, slip, p.calendar)
            finish_moved = schedule(shifted).project_finish != result.project_finish
            moved = finish_moved or (moves and position(shifted) != base_position)
            assert moved is moves, (t.id, tf, slip)


class TestStartOfDayMilestoneTyingTheFinishInstant:
    """``W(5d)`` and ``X(2d) -SS+3d-> M`` from Monday 2026-01-05 (#4183).

    W ends the project at Saturday midnight, shown as the end of Friday. M sits at
    Thursday midnight, read as start of day because an SS link from work places
    it. Slipping X two working days lands M on Saturday midnight: the finish
    instant does not move, but M is shown as the start of Monday, so
    ``project_finish`` does. X has one day of float, not two, and so does M.
    An FS link from work into the same milestone reads as end of day, so it keeps
    the uncapped instant.
    """

    def _project(self, x_start: date | None = None, *, fs_pred: bool = False) -> Project:
        x = _task("X", 2)
        x.planned_start = x_start
        tasks = [_task("W", 5), x, _task("M", 0)]
        deps = [_dep("X", "M", DependencyType.SS, lag=3)]
        if fs_pred:
            tasks.append(_task("Y", 2))
            deps.append(_dep("Y", "M"))
        return _project(tasks, deps)

    def test_float_stops_where_the_start_of_day_reading_moves_the_finish(self) -> None:
        result = schedule(self._project())
        by_id = {t.id: t for t in result.tasks}
        assert result.project_finish == date(2026, 1, 9)
        assert by_id["M"].milestone_at_day_end is False
        assert by_id["X"].total_float == timedelta(days=1)
        assert by_id["X"].late_start == date(2026, 1, 6)
        assert by_id["M"].total_float == timedelta(days=1)
        assert by_id["M"].late_start == date(2026, 1, 9)

    def test_slipping_x_by_its_float_leaves_the_finish(self) -> None:
        assert schedule(self._project(date(2026, 1, 6))).project_finish == date(2026, 1, 9)
        assert schedule(self._project(date(2026, 1, 7))).project_finish == date(2026, 1, 12)

    def test_an_end_of_day_predecessor_keeps_the_uncapped_instant(self) -> None:
        """``Y(2d) -FS-> M`` can finish Friday: M at Saturday midnight, placed by
        FS from work, is shown Friday. Capping M's shared late instant instead of
        the SS link would have given Y one day less."""
        p = self._project(fs_pred=True)
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["Y"].total_float == timedelta(days=3)
        assert by_id["X"].total_float == timedelta(days=1)
        shifted = copy.deepcopy(p)
        next(t for t in shifted.tasks if t.id == "Y").planned_start = date(2026, 1, 8)
        assert schedule(shifted).project_finish == date(2026, 1, 9)

    def test_derivation_cites_the_engines_values(self) -> None:
        p = self._project()
        result = schedule(p)
        for tid in ("X", "M"):
            for q in (Quantity.LATE_START, Quantity.TOTAL_FLOAT):
                d = derive_value(p, tid, q, result)
                engine = getattr(next(t for t in result.tasks if t.id == tid), q.value)
                expected = engine.days if isinstance(engine, timedelta) else engine.isoformat()
                assert d.value == expected, (tid, q)


class TestFreeFloatStopsBeforeAReadingTie:
    """``A(3d) -FS-> M -FS-> B(1d)`` from Monday 2026-01-05, plus ``X(2d)`` (#4183).

    ``A`` places ``M`` at Thursday midnight, read as the end of Wednesday. ``X
    -SS+1d-> M`` proposes Tuesday midnight. Slipping ``X`` two working days lands
    that start-of-day proposal on Thursday midnight too, and the tie resolves to the
    start-of-day reading: ``M``'s instant stays, but it is now shown on Thursday.
    Inverting the link against the raw instant gave ``X`` two days of free float;
    it has one. ``X -SS+1d-> M0 -FS-> M`` is the same tie one hop later: ``M0``
    reads as start of day and hands that reading to ``M`` over a zero-lag link.
    """

    def _project(self, x_start: date | None = None, *, via_m0: bool = False) -> Project:
        x = _task("X", 2)
        x.planned_start = x_start
        tasks = [_task("A", 3), x, _task("M", 0), _task("B", 1)]
        deps = [_dep("A", "M"), _dep("M", "B")]
        if via_m0:
            tasks.append(_task("M0", 0))
            deps += [_dep("X", "M0", DependencyType.SS, lag=1), _dep("M0", "M")]
        else:
            deps.append(_dep("X", "M", DependencyType.SS, lag=1))
        return _project(tasks, deps)

    def test_free_float_stops_before_the_tie(self) -> None:
        result = schedule(self._project())
        by_id = {t.id: t for t in result.tasks}
        assert by_id["M"].milestone_at_day_end is True
        assert by_id["M"].early_start == date(2026, 1, 7)
        assert by_id["X"].free_float == timedelta(days=1)
        assert by_id["X"].total_float == timedelta(days=2)
        edges = {(e.predecessor_id, e.successor_id) for e in result.driving_edges}
        assert ("X", "M") not in edges

    def test_slipping_x_by_its_free_float_leaves_m(self) -> None:
        slipped = schedule(self._project(date(2026, 1, 6)))
        one = {t.id: t for t in slipped.tasks}
        assert (one["M"].early_start, one["M"].milestone_at_day_end) == (date(2026, 1, 7), True)
        # One day before the tie X has no free float left, but A still sets M's
        # instant: X -> M is not a driving edge.
        assert one["X"].free_float == timedelta(0)
        edges = {(e.predecessor_id, e.successor_id) for e in slipped.driving_edges}
        assert ("X", "M") not in edges
        assert ("A", "M") in edges
        two = {t.id: t for t in schedule(self._project(date(2026, 1, 7))).tasks}
        assert (two["M"].early_start, two["M"].milestone_at_day_end) == (date(2026, 1, 8), False)

    def test_a_milestone_carrying_its_reading_over_stops_before_the_tie(self) -> None:
        by_id = {t.id: t for t in schedule(self._project(via_m0=True)).tasks}
        assert by_id["M0"].milestone_at_day_end is False
        assert by_id["M0"].free_float == timedelta(days=1)
        assert by_id["M0"].total_float == timedelta(days=2)

    def test_an_fs_link_from_work_keeps_the_raw_instant(self) -> None:
        """An FS link from work reads the instant as end of day, so a tie with it
        changes nothing: ``A`` keeps zero free float, and ``M`` stays driven."""
        result = schedule(self._project())
        by_id = {t.id: t for t in result.tasks}
        assert by_id["A"].free_float == timedelta(0)
        assert ("A", "M") in {(e.predecessor_id, e.successor_id) for e in result.driving_edges}

    @pytest.mark.parametrize("via_m0", [False, True])
    def test_derivation_cites_the_engines_free_float(self, via_m0: bool) -> None:
        p = self._project(via_m0=via_m0)
        result = schedule(p)
        for t in result.tasks:
            d = derive_value(p, t.id, Quantity.FREE_FLOAT, result)
            assert d.value == t.free_float.days, t.id


def _early_position(t: Task) -> tuple[date | None, date | None, bool]:
    """What a slip must leave alone for it to be free: a task's early days, plus a
    milestone's reading (the end of Friday and the start of Monday differ)."""
    return t.early_start, t.early_finish, t.milestone_at_day_end


@pytest.mark.fuzz
@given(_networks_with_milestones())
# The #4180 repro, pinned because the derandomized gate profile does not reach it.
@example(_project([_task("A", 4), _task("M", 0)], [_dep("A", "M", lag=2)]))
@example(
    _project(
        [_task("A", 4), _task("M", 0), _task("B", 1)],
        [_dep("A", "M", lag=2), _dep("M", "B")],
    )
)
# The #4329 repro: a project-start-floor-waived SF successor (#4218/#4220) whose
# own free float was computed against a milestone's raw free instant, missing the
# reading-tie bound a *second* hop of milestones can hit (see
# test_free_float_through_a_floor_held_milestone_respects_the_downstream_tie's
# Rust twin for the mechanism).
@example(
    _project(
        [_task("T0", 0), _task("T1", 1), _task("T2", 0), _task("T3", 0), _task("T4", 0)],
        [
            _dep("T0", "T1", DependencyType.SF),
            _dep("T0", "T3", lag=1),
            _dep("T1", "T2", DependencyType.SS),
            _dep("T2", "T3", DependencyType.SS, lag=1),
            _dep("T3", "T4", lag=1),
        ],
    )
)
def test_free_float_is_the_slip_every_successor_absorbs(p: Project) -> None:
    """Definitional free float (#4180, #4183): slipping a live work task by its free
    float moves no successor's early position, and one more working day moves one.

    Free float is capped at total float, so the "moves" side only holds when a link
    sets it — when free float is below total float. A milestone successor's position
    is its shown day plus its reading, not the raw instant: Sunday and Monday
    midnight are both the start of Monday, while Saturday midnight is the end of
    Friday (#4173). A reading tie at an end-of-day milestone (#4183) is folded into
    the same free-instant computation (``engine._free_start_ref`` layered on
    ``engine._milestone_free_instants``), so this needs no exemption for it: the
    open-issue placeholder this test carried before the two branches were combined
    is resolved, and both directions hold unconditionally.
    """
    result = schedule(p)
    has_successor = {d.predecessor_id for d in p.dependencies}
    for t in result.tasks:
        if t.duration.days == 0 or t.id not in has_successor:
            continue
        assert t.early_start is not None
        ff, tf = t.free_float.days, t.total_float.days
        cases = [(ff, False)] + ([(ff + 1, True)] if ff < tf else [])
        for slip, moves in cases:
            shifted = copy.deepcopy(p)
            pinned = next(x for x in shifted.tasks if x.id == t.id)
            pinned.planned_start = _advance_working_days(t.early_start, slip, p.calendar)
            after = _by_id(shifted)
            moved = any(
                _early_position(after[x.id]) != _early_position(x)
                for x in result.tasks
                if x.id != t.id
            )
            assert moved is moves, (t.id, ff, tf, slip)


# ---------------------------------------------------------------------------
# A lag landing just after non-working time is shown at the next start (#4173)
# ---------------------------------------------------------------------------

_JAN_9_FRI = date(2026, 1, 9)
_JAN_12_MON = date(2026, 1, 12)
_JAN_13_TUE = date(2026, 1, 13)


def _ss_fs_join(b_days: int) -> Project:
    """``A(3d) -SS+6d-> M`` and ``B -FS+3d-> M`` from Monday 2026-01-05.

    With ``B = 3d`` both links land on Sunday midnight; with ``B = 4d`` the FS link
    lands on Monday midnight, the same working-time position one calendar day later.
    """
    b = Task(
        id="B",
        name="B",
        duration=timedelta(days=b_days),
        optimistic_duration=timedelta(days=3),
        most_likely_duration=timedelta(days=4),
        pessimistic_duration=timedelta(days=4),
    )
    return _project(
        [_task("A", 3), b, _task("M", 0)],
        [_dep("A", "M", DependencyType.SS, lag=6), _dep("B", "M", lag=3)],
    )


class TestLagAfterNonWorkingTime:
    """An FS/SS instant just after a weekend or holiday reads as a day start (#4173).

    The pre-fix engine showed a milestone driven by FS-from-work at the end of the
    working day before its instant, whatever lay between. Monday midnight after a
    weekend was therefore shown on *Friday* while Sunday midnight — the same
    working-time position, proposed by an SS link — was shown on Monday, so a
    longer predecessor moved ``project_finish`` a working day earlier and Monte
    Carlo reported P50 before it. MS Project snaps an elapsed lag that lands on
    non-working time to the next working start; so does the engine now.
    """

    @pytest.mark.parametrize("b_days", [3, 4])
    def test_a_longer_predecessor_never_shows_the_milestone_earlier(self, b_days: int) -> None:
        result = schedule(_ss_fs_join(b_days))
        m = next(t for t in result.tasks if t.id == "M")
        assert result.project_finish == _JAN_12_MON
        assert m.early_start == m.early_finish == _JAN_12_MON
        assert m.milestone_at_day_end is False

    def test_monte_carlo_never_precedes_the_cpm_finish(self) -> None:
        p = _ss_fs_join(3)
        mc = monte_carlo(p, runs=2000, seed=1)
        assert mc.p50 == mc.p80 == mc.p95 == schedule(p).project_finish == _JAN_12_MON

    def test_fs_lag_onto_a_weekend_day_shows_monday(self) -> None:
        # B(4d) finishes Thursday; FS+2 lands on Sunday midnight (Saturday's end).
        by_id = _by_id(_project([_task("B", 4), _task("M", 0)], [_dep("B", "M", lag=2)]))
        assert by_id["M"].early_start == _JAN_12_MON
        assert by_id["M"].milestone_at_day_end is False

    def test_fs_lag_ending_a_working_day_stays_end_of_day(self) -> None:
        # FS+1 from a Thursday finish is the end of Friday, a working day: unchanged.
        by_id = _by_id(_project([_task("B", 4), _task("M", 0)], [_dep("B", "M", lag=1)]))
        assert by_id["M"].early_start == _JAN_9_FRI
        assert by_id["M"].milestone_at_day_end is True

    def test_fs_lag_onto_a_holiday_shows_the_next_working_start(self) -> None:
        # A(2d) Mon-Tue; FS+1 is Wednesday's end, and Wednesday is a holiday.
        wed = date(2026, 1, 7)
        cal = Calendar(exceptions=[DateRange(start=wed, end=wed)])
        by_id = _by_id(_project([_task("A", 2), _task("M", 0)], [_dep("A", "M", lag=1)], cal))
        assert by_id["M"].early_start == date(2026, 1, 8)
        assert by_id["M"].milestone_at_day_end is False

    def test_ss_lag_out_of_a_snapped_milestone_counts_from_its_start(self) -> None:
        # M sits at Monday's start, so SS+1 out of it is Tuesday's start — not the
        # end of Monday, which the end-of-day reading it replaced would have shown.
        p = _ss_fs_join(4)
        p.tasks.append(_task("M2", 0))
        p.dependencies.append(_dep("M", "M2", DependencyType.SS, lag=1))
        by_id = _by_id(p)
        assert by_id["M2"].early_start == _JAN_13_TUE
        assert by_id["M2"].milestone_at_day_end is False

    @pytest.mark.parametrize(
        ("snet", "shown", "at_day_end"),
        [(None, _JAN_9_FRI, True), (date(2026, 1, 6), _JAN_12_MON, False)],
    )
    def test_the_reading_follows_the_midnight_not_only_the_working_position(
        self, snet: date | None, shown: date, at_day_end: bool
    ) -> None:
        """``A(4d) -FS+1-> M``: Saturday midnight is Friday's end, Sunday's is Monday's start.

        The two midnights share a working-time position, and still show different
        days — deliberately, and in the permitted direction: the later midnight
        never shows earlier. MS Project does the same (Friday 17:00 vs Saturday
        17:00 snapped to Monday 08:00). A reading decided by working position alone
        cannot be made monotone once a milestone's reading is carried through a
        calendar-day lag into another milestone; see the chain case below.
        """
        a = _task("A", 4)
        a.planned_start = snet
        by_id = _by_id(_project([a, _task("M", 0)], [_dep("A", "M", lag=1)]))
        assert by_id["M"].early_start == shown
        assert by_id["M"].milestone_at_day_end is at_day_end

    @pytest.mark.parametrize("b_days", [4, 5])
    def test_a_reading_carried_into_another_milestone_stays_monotone(self, b_days: int) -> None:
        """``A -SS+6-> M1 <-FS+3- B`` then ``M1 -SS+5-> M2``; B from 4 to 5 days.

        M1 moves from Monday midnight (start of Monday) to Tuesday midnight (end of
        Monday), so M2's proposal moves from Saturday to Sunday midnight — one
        working-time position — with the reading it inherits. Upgrading only the
        readings that share a position with a start-of-day proposal (the other fix
        #4173 considered) shows M2 on Friday 01-16 at B = 5 and Monday 01-19 at
        B = 4; reading a midnight after non-working time as a start keeps Monday.
        """
        p = _project(
            [_task("A", 3), _task("B", b_days), _task("M1", 0), _task("M2", 0)],
            [
                _dep("A", "M1", DependencyType.SS, lag=6),
                _dep("B", "M1", lag=3),
                _dep("M1", "M2", DependencyType.SS, lag=5),
            ],
        )
        assert schedule(p).project_finish == date(2026, 1, 19)

    def test_zero_lag_after_a_non_working_actual_finish_is_the_close_of_friday(self) -> None:
        """A recorded finish on Saturday is the close of Friday in working time (#4631).

        ``A -FS-> M`` measures from Saturday midnight, the end of the last working
        day at or before the recorded finish, so M is the end of Friday, where a
        Friday ``actual_finish`` puts it. Measuring from the verbatim Sunday
        midnight showed it at the start of Monday and let a lag out of M count
        from a day later than the Friday-finish twin.
        """
        done = Task(
            id="A",
            name="A",
            duration=timedelta(days=3),
            actual_start=date(2026, 1, 7),
            actual_finish=date(2026, 1, 10),  # a Saturday
            percent_complete=100.0,
        )
        by_id = _by_id(_project([done, _task("M", 0)], [_dep("A", "M")]))
        assert by_id["M"].early_start == date(2026, 1, 9)
        assert by_id["M"].milestone_at_day_end is True

    def test_derivation_cites_the_fs_link_at_the_shown_day(self) -> None:
        d = derive_value(_ss_fs_join(4), "M", Quantity.EARLY_START)
        assert d.value == _JAN_12_MON.isoformat()
        assert d.binding is not None
        assert d.binding.source_task_id == "B"
        assert d.binding.imposed_date == _JAN_12_MON


@st.composite
def _fs_ss_networks_with_a_bump(
    draw: st.DrawFn,
) -> tuple[list[tuple[str, int]], list[tuple[str, str, DependencyType, int]], int, Calendar]:
    """An FS/SS-only DAG heavy in milestones, and the index of one task to lengthen.

    The last task is always a milestone joined by one SS and one FS link from two
    different earlier tasks: that join is the #4173 shape (two proposals whose
    midnights straddle a weekend), which a uniform edge draw reaches too rarely
    for the 200-example gate profile to find. Every other pair is linked at random.
    """
    n = draw(st.integers(min_value=3, max_value=6))
    tasks = [(f"T{i}", draw(st.sampled_from([0, 0, 0, 1, 2, 3, 4]))) for i in range(n - 1)]
    tasks.append((f"T{n - 1}", 0))
    ss_src, fs_src = draw(
        st.lists(st.integers(min_value=0, max_value=n - 2), min_size=2, max_size=2, unique=True)
    )
    lag = st.integers(min_value=0, max_value=9)
    links = [
        (f"T{ss_src}", f"T{n - 1}", DependencyType.SS, draw(lag)),
        (f"T{fs_src}", f"T{n - 1}", DependencyType.FS, draw(lag)),
    ]
    joined = {ss_src, fs_src}
    links += [
        (
            f"T{i}",
            f"T{j}",
            draw(st.sampled_from([DependencyType.FS, DependencyType.SS])),
            draw(lag),
        )
        for i in range(n)
        for j in range(i + 1, n)
        if not (j == n - 1 and i in joined) and draw(st.booleans())
    ]
    holidays = draw(
        st.lists(st.integers(min_value=0, max_value=20), max_size=2, unique=True).map(
            lambda offs: [
                DateRange(start=MON + timedelta(days=o), end=MON + timedelta(days=o)) for o in offs
            ]
        )
    )
    return (
        tasks,
        links,
        draw(st.integers(min_value=0, max_value=n - 1)),
        Calendar(exceptions=holidays),
    )


@pytest.mark.fuzz
@given(_fs_ss_networks_with_a_bump())
def test_lengthening_any_task_never_moves_the_finish_earlier(
    case: tuple[list[tuple[str, int]], list[tuple[str, str, DependencyType, int]], int, Calendar],
) -> None:
    """On an FS/SS network, +1 day on any single duration never decreases the finish.

    This is the property ``monte_carlo()``'s "never before the CPM finish" contract
    rests on: every percentile is drawn from durations at or above the planned
    ones, so it is only a lower bound if the finish is monotone in duration. Zero-
    duration tasks and calendar-day lags are drawn heavily because that is where
    #4173 broke it — two readings of one working-time position shown on different
    days — and lengthening a milestone to one day is in scope too.
    """
    tasks, links, bump, cal = case

    def finish(extra: int) -> date:
        return schedule(
            _project(
                [_task(tid, d + (extra if i == bump else 0)) for i, (tid, d) in enumerate(tasks)],
                [_dep(u, v, t, lag) for u, v, t, lag in links],
                cal,
            )
        ).project_finish

    assert finish(1) >= finish(0)


# ---------------------------------------------------------------------------
# FF/SF links into and out of a milestone agree with their FS form (#4272, #4273)
# ---------------------------------------------------------------------------

_JAN_5_MON = date(2026, 1, 5)
_JAN_6_TUE = date(2026, 1, 6)


def _without_link_types(result: ScheduleResult) -> dict[str, object]:
    """Every scheduled field and the critical path — everything but a link's own type.

    ``driving_edges`` names each link by its type, so an FF network and its FS twin
    differ there by construction; which links drive is still compared, by endpoints.
    """
    data = result.to_dict()
    data["driving_edges"] = sorted(
        (e["predecessor_id"], e["successor_id"]) for e in data["driving_edges"]
    )
    return data


class TestLaggedFinishLinkIntoAMilestone:
    """#4272: an FF/SF link into a milestone proposes a raw instant, never a snapped day.

    ``A(5d, Mon 01-05..Fri 01-09) -FF+1d-> M -FS-> C(1d)``. ``M`` has no working day
    to occupy, so ``A``'s finish instant (Saturday midnight) plus one day is Sunday
    midnight, shown as the start of Monday 01-12, and ``C`` starts Monday — exactly
    where ``A -FS+1d-> M`` puts it. Both engines used to snap the lagged date
    forward as if ``M`` had a finish day (end of Monday), starting ``C`` on Tuesday
    01-13 and moving the project finish a working day.
    """

    def _chain(self, dep_type: DependencyType, lag: int) -> Project:
        return _project(
            [_task("A", 5), _task("M", 0), _task("C", 1)],
            [_dep("A", "M", dep_type, lag), _dep("M", "C")],
        )

    def test_the_reported_repro(self) -> None:
        result = schedule(self._chain(DependencyType.FF, 1))
        by_id = {t.id: t for t in result.tasks}
        assert by_id["M"].early_start == _JAN_12_MON
        assert not by_id["M"].milestone_at_day_end
        assert by_id["C"].early_start == _JAN_12_MON
        assert result.project_finish == _JAN_12_MON
        # The backward pass inverts the same rule: nothing on the chain has float.
        assert all(t.total_float == timedelta(0) for t in result.tasks)

    @pytest.mark.parametrize("lag", range(-4, 8))
    def test_ff_into_a_milestone_schedules_exactly_as_fs(self, lag: int) -> None:
        """Every field of every task, early and late, for leads and lags alike."""
        ff = schedule(self._chain(DependencyType.FF, lag))
        fs = schedule(self._chain(DependencyType.FS, lag))
        assert _without_link_types(ff) == _without_link_types(fs)

    @pytest.mark.parametrize("lag", range(-4, 8))
    def test_sf_into_a_milestone_is_its_anchor_instant_plus_the_lag(self, lag: int) -> None:
        """``S(2d) -SF(l)-> M`` from ``S`` starting Monday 01-12 anchors, with no lag
        or a lead, on the close of Friday 01-09 — the instant ``A(5d)`` finishes at —
        so it schedules exactly as ``A -FS(l)-> M``. Before #4272 a lag across the
        weekend snapped forward.

        A positive lag counts from ``S``'s start instant itself, Monday 00:00
        (#4333), two calendar days after ``A``'s finish instant, so it schedules as
        ``A -FS(l+2)-> M``. Counting it from Friday's close let the weekend absorb
        up to two days of the lag."""
        fs_lag = lag if lag <= 0 else lag + 2
        sf = _project(
            [_task("A", 5), _task("S", 2), _task("M", 0), _task("C", 1)],
            [_dep("A", "S"), _dep("S", "M", DependencyType.SF, lag), _dep("M", "C")],
        )
        fs = _project(
            [_task("A", 5), _task("S", 2), _task("M", 0), _task("C", 1)],
            [_dep("A", "S"), _dep("A", "M", DependencyType.FS, fs_lag), _dep("M", "C")],
        )
        sf_by_id, fs_by_id = _by_id(sf), _by_id(fs)
        for tid in ("M", "C"):
            assert sf_by_id[tid].early_start == fs_by_id[tid].early_start, tid
            assert sf_by_id[tid].milestone_at_day_end == fs_by_id[tid].milestone_at_day_end

    def test_monte_carlo_agrees_with_cpm(self) -> None:
        p = self._chain(DependencyType.FF, 1)
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p80 == mc.p95 == schedule(p).project_finish == _JAN_12_MON

    def test_monte_carlo_agrees_through_a_completed_predecessor(self) -> None:
        """A completed ``A`` is resolved once, in date space (``_completed_edge_constraints``)."""
        a = _task("A", 5)
        a.actual_start, a.actual_finish, a.percent_complete = _JAN_5_MON, _JAN_9_FRI, 100.0
        p = _project([a, _task("M", 0), _task("C", 1)], [_dep("A", "M", DependencyType.FF, 1)])
        p.dependencies.append(_dep("M", "C"))
        result = schedule(p)
        assert {t.id: t.early_start for t in result.tasks}["C"] == _JAN_12_MON
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p80 == mc.p95 == result.project_finish


class TestFinishLinkOutOfAStartOfDayMilestone:
    """#4273: an FF link out of a milestone anchors on the milestone's own instant.

    ``M0`` is held at the start of Monday 01-05 by the project start. ``M0 -FF->
    M1 -FS+1d-> T(1d)`` must put ``M1`` on that same instant — where ``M0 -FS-> M1``
    puts it — and ``T`` on Tuesday 01-06. Both engines anchored the FF link on the
    close of the previous working day (Friday), so the weekend absorbed the lag
    after ``M1`` and ``T`` started Monday.
    """

    def _chain(self, dep_type: DependencyType, lag: int) -> Project:
        return _project(
            [_task("M0", 0), _task("M1", 0), _task("T", 1)],
            [_dep("M0", "M1", dep_type, lag), _dep("M1", "T", lag=1)],
        )

    def test_the_reported_repro(self) -> None:
        by_id = _by_id(self._chain(DependencyType.FF, 0))
        assert by_id["M1"].early_start == _JAN_5_MON
        assert not by_id["M1"].milestone_at_day_end
        assert by_id["T"].early_start == _JAN_6_TUE

    @pytest.mark.parametrize("lag", range(-4, 8))
    def test_ff_out_of_a_milestone_into_one_schedules_exactly_as_fs(self, lag: int) -> None:
        ff = schedule(self._chain(DependencyType.FF, lag))
        fs = schedule(self._chain(DependencyType.FS, lag))
        assert _without_link_types(ff) == _without_link_types(fs)

    @pytest.mark.parametrize(
        ("lag", "finish"),
        [
            # No lag: no date to snap, so W only has to reach M0's instant in
            # working time — the end of Friday is the start of Monday, and W's
            # floor at the project start puts it on Monday.
            (0, _JAN_5_MON),
            # Monday midnight + 1 day closes Monday, a working day: end of Monday.
            (1, _JAN_5_MON),
            # + 2 closes Tuesday. Anchored on Friday (the pre-#4273 rule), +2 was
            # Sunday and snapped to Monday: the weekend absorbed a day of lag.
            (2, _JAN_6_TUE),
            (3, date(2026, 1, 7)),
        ],
    )
    def test_a_lagged_ff_into_work_counts_from_the_instant(self, lag: int, finish: date) -> None:
        p = _project(
            [_task("M0", 0), _task("W", 1)],
            [_dep("M0", "W", DependencyType.FF, lag)],
        )
        result = schedule(p)
        assert {t.id: t.early_finish for t in result.tasks}["W"] == finish
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p80 == mc.p95 == result.project_finish

    @staticmethod
    def _held_at_monday(lag: int) -> Project:
        """``M`` held at the start of Mon 01-12 by its SNET, ``M -FF(lag)-> W(1d)``.

        Off the project start (Mon 01-05), so a lead has room to pull ``W`` earlier.
        """
        m = Task(id="M", name="M", duration=timedelta(0), planned_start=_JAN_12_MON)
        return _project([m, _task("W", 1)], [_dep("M", "W", DependencyType.FF, lag)])

    # (lag, W early finish, W late finish). Leads count back from the zero-lag
    # finish (Friday, the close of the working day before M's instant); positive
    # lags count from the day the instant closes and snap forward. Before this
    # rule a lead also counted from Sunday: -1 named Saturday and snapped to
    # Monday, finishing W *later* than no lead at all. Held by its SNET with
    # nothing before it, M links from Sat 01-10 00:00, the earliest midnight that
    # is the start of Monday in working time (#5094), as a floor holding a
    # predecessor's earlier link does (#4883): +1 to +3 name Saturday to Monday,
    # all the start of Monday. W's late finish is the project finish's
    # working-time close: the end of Friday while M at the start of Monday is the
    # finish.
    _LEAD_TABLE = (
        (-4, MON, _JAN_9_FRI),
        (-3, _JAN_6_TUE, _JAN_9_FRI),
        (-2, date(2026, 1, 7), _JAN_9_FRI),
        (-1, date(2026, 1, 8), _JAN_9_FRI),
        (0, _JAN_9_FRI, _JAN_9_FRI),
        (1, _JAN_12_MON, _JAN_12_MON),
        (2, _JAN_12_MON, _JAN_12_MON),
        (3, _JAN_12_MON, _JAN_12_MON),
        (4, _JAN_13_TUE, _JAN_13_TUE),
        (5, date(2026, 1, 14), date(2026, 1, 14)),
        (6, date(2026, 1, 15), date(2026, 1, 15)),
        (7, date(2026, 1, 16), date(2026, 1, 16)),
    )

    @pytest.mark.parametrize(("lag", "early", "late"), _LEAD_TABLE)
    def test_an_ff_lead_or_lag_out_of_a_held_milestone(
        self, lag: int, early: date, late: date
    ) -> None:
        p = self._held_at_monday(lag)
        result = schedule(p)
        w = {t.id: t for t in result.tasks}["W"]
        assert (w.early_finish, w.late_finish) == (early, late)
        assert w.early_start == w.early_finish
        assert w.late_start == w.late_finish
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p80 == mc.p95 == result.project_finish

    def test_an_ff_link_out_of_a_milestone_is_monotone_in_its_lag(self) -> None:
        """A longer lag (or a shorter lead) never finishes the successor earlier.

        The completeness-check repro: ``-1`` finished ``W`` on Mon 01-12 while
        ``0`` finished it on Fri 01-09.
        """
        rows = [
            {t.id: t for t in schedule(self._held_at_monday(lag)).tasks}["W"]
            for lag in range(-4, 8)
        ]
        for earlier, later in itertools.pairwise(rows):
            assert earlier.early_finish is not None
            assert later.early_finish is not None
            assert earlier.late_finish is not None
            assert later.late_finish is not None
            assert earlier.early_finish <= later.early_finish
            assert earlier.late_finish <= later.late_finish

    def test_monte_carlo_agrees_with_cpm(self) -> None:
        p = self._chain(DependencyType.FF, 0)
        mc = monte_carlo(p, runs=16, seed=1)
        assert mc.p50 == mc.p80 == mc.p95 == schedule(p).project_finish == _JAN_6_TUE


# ---------------------------------------------------------------------------
# A milestone's free instant reads a work successor at its working-day start (#4345)
# ---------------------------------------------------------------------------

_MAR_14_SAT = date(2026, 3, 14)
_MAR_16_MON = date(2026, 3, 16)


def _saturday_started_successor(
    s_actual: date = _MAR_14_SAT, p_start: date | None = None
) -> Project:
    """``P -SS+5d-> M -FS+6d-> S`` where ``S`` started, verbatim, on a Saturday.

    ``M`` sits at Saturday midnight 03-07, shown Monday 03-09. ``S``'s recorded
    ``actual_start`` holds its early start on Saturday 03-14 — the same
    working-time position as Monday 03-16 (#4332).
    """
    s = Task(
        id="S", name="S", duration=timedelta(days=1), percent_complete=10.0, actual_start=s_actual
    )
    p = Task(id="P", name="P", duration=timedelta(days=1), planned_start=p_start)
    return Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[p, Task(id="M", name="M", duration=timedelta(0)), s],
        dependencies=[_dep("P", "M", DependencyType.SS, lag=5), _dep("M", "S", lag=6)],
        calendar=Calendar(),
    )


class TestMilestoneFreeInstantSnapsAWorkSuccessor:
    """``_milestone_free_instants`` and ``_free_float_days`` read one reference (#4345).

    ``_free_float_days`` measures a work successor from ``next_wd(early_start)``
    (#4332). The milestone free instant read the raw Saturday instead, capping
    ``M``'s stretch at 03-08 rather than 03-09, so ``P`` — whose free float is
    measured against that cap — reported one working day where it has two.
    """

    def test_predecessor_free_float_counts_the_snapped_reference(self) -> None:
        tasks = _by_id(_saturday_started_successor())
        assert tasks["S"].early_start == _MAR_14_SAT  # verbatim, non-working
        assert tasks["P"].free_float == timedelta(days=2)
        assert tasks["M"].free_float == timedelta(days=1)

    def test_free_float_is_the_slip_that_moves_nothing(self) -> None:
        """The perturbation oracle: slipping ``P`` by its reported free float leaves
        ``M`` and ``S`` where they were (``S`` by working-time position), and one more
        working day moves ``M`` — so the reported value is exactly two."""
        cal = Calendar()

        def position(tasks: dict[str, Task]) -> tuple[object, ...]:
            m, s = tasks["M"], tasks["S"]
            assert s.early_start is not None
            s_start = s.early_start
            while not cal.is_working_day(s_start):
                s_start += timedelta(days=1)
            return (*_early_position(m), s_start, s.early_finish)

        tasks = _by_id(_saturday_started_successor())
        base = position(tasks)
        p_es = date(2026, 3, 2)
        ff = tasks["P"].free_float.days
        assert ff < tasks["P"].total_float.days  # a link sets it, so ff + 1 must move
        for slip, moves in [(ff, False), (ff + 1, True)]:
            planned = _advance_working_days(p_es, slip, cal)
            after = position(_by_id(_saturday_started_successor(p_start=planned)))
            assert (after != base) is moves, slip

    def test_saturday_and_monday_actual_starts_give_the_same_floats(self) -> None:
        """The rule pinned: a Saturday ``actual_start`` and the Monday after it are one
        working-time position, so every float — the milestone's own, read by
        ``_free_float_days``, and its predecessor's, read through the milestone's
        free instant — is identical for the two."""
        sat = schedule(_saturday_started_successor(_MAR_14_SAT))
        mon = schedule(_saturday_started_successor(_MAR_16_MON))
        floats = {
            r_id: {t.id: (t.free_float, t.total_float) for t in r.tasks}
            for r_id, r in (("sat", sat), ("mon", mon))
        }
        assert floats["sat"] == floats["mon"]
        assert sat.driving_edges == mon.driving_edges


# ---------------------------------------------------------------------------
# Recording or pinning a milestone on its shown day moves nothing (#4690)
# ---------------------------------------------------------------------------

#: How ``A`` (3 working days from Monday 03-02, so Monday to Wednesday) places
#: ``M``: the raw midnight each link proposes and where it is shown. Every one but
#: the control and the end-of-day reading puts ``M`` at a midnight *before* the
#: start of the day it is shown on, which is the instant its successors count
#: calendar-day lag from (#2534) and which a recorded day cannot name.
_PLACEMENTS = {
    "fs+3-to-sunday": (DependencyType.FS, 3),  # Thu + 3 = Sun 03-08, shown Mon 03-09
    "ss+5-to-saturday": (DependencyType.SS, 5),  # Mon + 5 = Sat 03-07, shown Mon 03-09
    "ff+3-to-sunday": (DependencyType.FF, 3),  # FF into a milestone is FS (#4272)
    "sf+5-to-saturday-end-of-day": (DependencyType.SF, 5),  # the end of Fri 03-06
    "fs+4-to-monday-control": (DependencyType.FS, 4),  # Mon 03-09 00:00 exactly
    "fs-5-below-the-start": (DependencyType.FS, -5),  # Sat 02-28, shown Mon 03-02
}
_RECORD_START = date(2026, 3, 2)
_A_DONE = Task(
    id="A",
    name="A",
    duration=timedelta(days=3),
    percent_complete=100.0,
    actual_start=date(2026, 3, 2),
    actual_finish=date(2026, 3, 4),
)


def _recorded_network(
    placement: str, out_type: DependencyType, out_lag: int, m: Task, a_done: bool
) -> Project:
    in_type, in_lag = _PLACEMENTS[placement]
    return Project(
        id="p",
        name="p",
        start_date=_RECORD_START,
        tasks=[_A_DONE if a_done else _task("A", 3), m, _task("B", 2), _task("C", 1)],
        dependencies=[
            _dep("A", "M", in_type, in_lag),
            _dep("M", "B", out_type, out_lag),
            _dep("B", "C"),
        ],
    )


def _recorded(variant: str, shown: date) -> Task:
    if variant == "closed":
        return Task(
            id="M",
            name="M",
            duration=timedelta(0),
            percent_complete=100.0,
            actual_start=shown,
            actual_finish=shown,
        )
    if variant == "started":
        return Task(id="M", name="M", duration=timedelta(0), actual_start=shown)
    return Task(id="M", name="M", duration=timedelta(0), planned_start=shown)


def _positions(result: ScheduleResult) -> dict[str, tuple[object, ...]]:
    return {t.id: (t.early_start, t.early_finish, t.milestone_at_day_end) for t in result.tasks} | {
        "<finish>": (result.project_finish,)
    }


@pytest.mark.parametrize("out_lag", [-2, -1, 0, 1, 2])
@pytest.mark.parametrize("out_type", list(DependencyType), ids=lambda d: d.value)
@pytest.mark.parametrize("placement", list(_PLACEMENTS))
@pytest.mark.parametrize(
    ("variant", "a_done"),
    [("closed", True), ("started", True), ("started", False), ("pinned", False)],
    ids=["closed", "started-after-done-work", "started-ahead-of-work", "pinned"],
)
def test_recording_a_milestone_on_its_shown_day_moves_nothing(
    variant: str, a_done: bool, placement: str, out_type: DependencyType, out_lag: int
) -> None:
    """Metamorphic, live versus recorded (#4690), over placement x outgoing link x lag.

    Mark ``M`` done (``actual_start`` = ``actual_finish`` = its shown day), started
    (``actual_start`` only) or pinned (``planned_start``) on exactly the day
    ``schedule()`` shows it, and nothing may move — not ``M``, not its successors,
    not the project finish. Each records a fact the forecast already held. Before
    the fix every placement whose instant falls before the shown day's start
    linked from the recorded day instead, so a calendar-day lag out of ``M``
    counted from up to two days later. ``A`` is complete for the close: a closed
    milestone reads only completed predecessors (#4525).
    """
    live_m = _task("M", 0)
    live = schedule(_recorded_network(placement, out_type, out_lag, live_m, a_done))
    shown = {t.id: t for t in live.tasks}["M"]
    assert shown.early_start is not None
    m = _recorded(variant, shown.early_start)
    if variant == "closed" and shown.milestone_at_day_end:
        # What the API hands back from the live run (#4525); since #5017 it is the
        # only thing that keeps a closed milestone at the end of its day.
        m.live_day_end_on = shown.early_start
    recorded = _recorded_network(placement, out_type, out_lag, m, a_done)
    assert _positions(schedule(recorded)) == _positions(live)


def test_issue_4690_repro_closed_on_the_shown_monday() -> None:
    """The issue's repro: ``A(5d, done) -FS+1d-> M -FS+1d-> B``, ``M`` at Sunday 00:00.

    Live, ``B`` starts Monday 08-10, the day ``M`` is shown. Closing ``M`` on that
    Monday moved ``B`` to Tuesday; with ``-FS+2d->`` out, both sides land Tuesday.
    """
    a = Task(
        id="A",
        name="A",
        duration=timedelta(days=5),
        actual_start=date(2026, 8, 3),
        actual_finish=date(2026, 8, 7),
    )

    def b_start(m: Task, lag_out: int) -> date | None:
        p = Project(
            id="p",
            name="p",
            start_date=date(2026, 8, 3),
            tasks=[a, m, _task("B", 1)],
            dependencies=[_dep("A", "M", lag=1), _dep("M", "B", lag=lag_out)],
        )
        return {t.id: t for t in schedule(p).tasks}["B"].early_start

    mon = date(2026, 8, 10)
    closed = Task(
        id="M",
        name="M",
        duration=timedelta(0),
        percent_complete=100.0,
        actual_start=mon,
        actual_finish=mon,
    )
    assert b_start(_task("M", 0), 1) == b_start(closed, 1) == mon
    assert b_start(_task("M", 0), 2) == b_start(closed, 2) == date(2026, 8, 11)


def test_issue_4690_repro_planned_start_on_the_shown_day() -> None:
    """``A(5d) -FS+1d-> M -FS+2d-> B(3d)`` from Monday 01-12: ``M`` is shown Monday
    01-19 and ``B`` runs Tuesday to Thursday. Pinning ``M`` to 01-19 moved ``B`` to
    Wednesday to Friday and the finish with it."""

    def run(planned: date | None) -> tuple[object, ...]:
        m = Task(id="M", name="M", duration=timedelta(0), planned_start=planned)
        p = Project(
            id="p",
            name="p",
            start_date=date(2026, 1, 12),
            tasks=[_task("A", 5), m, _task("B", 3)],
            dependencies=[_dep("A", "M", lag=1), _dep("M", "B", lag=2)],
        )
        result = schedule(p)
        b = {t.id: t for t in result.tasks}["B"]
        return b.early_start, b.early_finish, result.project_finish

    want = (date(2026, 1, 20), date(2026, 1, 22), date(2026, 1, 22))
    assert run(None) == run(date(2026, 1, 19)) == want


def test_issue_4690_repro_below_the_start_started_ahead_of_work() -> None:
    """``A(3d) -FS-5d-> M -FS+2d-> B``: ``M``'s instant is Saturday 02-28, below the
    Monday 03-02 start it is shown at (#4225), so ``B`` is Monday 03-02. Starting
    ``M`` on 03-02 with ``A`` still open moved ``B`` to Wednesday 03-04.

    Closing it there with ``A`` open did too until the link hand-back (#4740,
    :func:`test_issue_4740_closed_with_open_work_keeps_the_live_link_with_a_hand_back`).
    """

    def b_start(milestone: Task) -> date | None:
        p = Project(
            id="p",
            name="p",
            start_date=date(2026, 3, 2),
            tasks=[_task("A", 3), milestone, _task("B", 1)],
            dependencies=[_dep("A", "M", lag=-5), _dep("M", "B", lag=2)],
        )
        return {t.id: t for t in schedule(p).tasks}["B"].early_start

    started = Task(id="M", name="M", duration=timedelta(0), actual_start=date(2026, 3, 2))
    assert b_start(_task("M", 0)) == b_start(started) == date(2026, 3, 2)


@pytest.mark.parametrize(
    ("start", "a_days", "lag_in", "lag_out", "live_b", "closed_b"),
    [
        # The issue's FS+1 shape with A still open.
        (date(2026, 8, 3), 5, 1, 1, date(2026, 8, 10), date(2026, 8, 11)),
        (date(2026, 8, 3), 5, 1, 2, date(2026, 8, 11), date(2026, 8, 12)),
        # The issue's pre-start variant, and a deeper lead below the start.
        (date(2026, 3, 2), 3, -5, 2, date(2026, 3, 2), date(2026, 3, 4)),
        (date(2026, 3, 2), 3, -6, 4, date(2026, 3, 3), date(2026, 3, 6)),
    ],
    ids=["fs+1-out", "fs+2-out", "pre-start", "deeper-lead"],
)
@pytest.mark.parametrize("recorded", ["start-and-finish", "finish-only", "start-only"])
def test_issue_4740_closed_with_open_work_keeps_the_live_link_with_a_hand_back(
    start: date,
    a_days: int,
    lag_in: int,
    lag_out: int,
    live_b: date,
    closed_b: date,
    recorded: str,
) -> None:
    """A milestone closed ahead of an OPEN predecessor moves nothing with the hand-back.

    A closed milestone reads only facts (#4525), and an open predecessor's forecast
    is not one. So the caller hands back the midnight its previous run linked the
    milestone from (``live_link_on`` = that run's ``milestone_link_on``, #5089, as
    the TruePPM API does), and the closed milestone links from it whatever its
    predecessors' state: every task and the project finish keep their live dates
    (#4740). Recorded with an ``actual_finish`` alone, or an ``actual_start`` alone
    at 100%, it is the same sign-off (the 2026-11-15 audit's finish-only variant).

    A caller that hands nothing back gets the documented fallback, the start of the
    recorded day, so a lag out of the milestone can count from a later midnight than
    it did live: ``closed_b``, pinned so that path cannot drift silently.
    """

    def run(milestone: Task) -> tuple[dict[str, Task], date | None]:
        p = Project(
            id="p",
            name="p",
            start_date=start,
            tasks=[_task("A", a_days), milestone, _task("B", 1)],
            dependencies=[_dep("A", "M", lag=lag_in), _dep("M", "B", lag=lag_out)],
        )
        result = schedule(p)
        return {t.id: t for t in result.tasks}, result.project_finish

    live, live_finish = run(_task("M", 0))
    shown = live["M"].early_start
    assert shown is not None
    assert live["B"].early_start == live_b

    def closed(hand_back: date | None) -> Task:
        return Task(
            id="M",
            name="M",
            duration=timedelta(0),
            percent_complete=100.0,
            actual_start=None if recorded == "finish-only" else shown,
            actual_finish=None if recorded == "start-only" else shown,
            live_link_on=hand_back,
        )

    without, _ = run(closed(None))
    assert without["B"].early_start == closed_b
    handed, handed_finish = run(closed(live["M"].milestone_link_on))
    for tid in ("A", "M", "B"):
        got = (handed[tid].early_start, handed[tid].early_finish)
        assert got == (live[tid].early_start, live[tid].early_finish), tid
    assert handed_finish == live_finish


@pytest.mark.parametrize("status_date", [date(2026, 8, 8), date(2026, 8, 9), date(2026, 8, 10)])
def test_a_data_date_on_a_milestones_shown_day_moves_nothing(status_date: date) -> None:
    """Live only: a data date on (or snapping to) a milestone's shown day (#4690).

    ``A`` done Monday 08-03 to Friday 08-07, ``A -FS+1d-> M -FS+1d-> B``: ``M``
    sits at Sunday 00:00, shown at the start of Monday 08-10, and ``B`` starts that
    Monday. A Saturday, Sunday or Monday data date snaps to that Monday, the very
    point in working time ``M`` already sits at, so it binds nothing. It used to
    become ``M``'s link instant and push ``B`` to Tuesday. A behavior change for
    live schedules, accepted with #4690.
    """

    def run(status: date | None) -> dict[str, tuple[object, ...]]:
        a = Task(
            id="A",
            name="A",
            duration=timedelta(days=5),
            actual_start=date(2026, 8, 3),
            actual_finish=date(2026, 8, 7),
        )
        p = Project(
            id="p",
            name="p",
            start_date=date(2026, 8, 3),
            tasks=[a, _task("M", 0), _task("B", 1)],
            dependencies=[_dep("A", "M", lag=1), _dep("M", "B", lag=1)],
            status_date=status,
        )
        result = schedule(p)
        return _positions(result)

    got = run(status_date)
    assert got["B"][0] == date(2026, 8, 10)
    assert got == run(None)


@pytest.mark.parametrize("placement", list(_PLACEMENTS))
def test_monte_carlo_agrees_with_a_milestone_pinned_on_its_shown_day(placement: str) -> None:
    """Zero variance: every percentile is the deterministic finish (#4690).

    Monte Carlo replays the live placement vectorised (``_mc_milestone_bounds``);
    it must take the same link instant when a floor only ties a link.
    """
    live = schedule(_recorded_network(placement, DependencyType.FS, 2, _task("M", 0), False))
    shown = {t.id: t for t in live.tasks}["M"].early_start
    assert shown is not None
    for variant in ("started", "pinned"):
        project = _recorded_network(
            placement, DependencyType.FS, 2, _recorded(variant, shown), False
        )
        finish = schedule(project).project_finish
        mc = monte_carlo(project, runs=16, seed=1)
        assert (mc.p50, mc.p80, mc.p95) == (finish, finish, finish), variant


class TestClosedMilestoneEdgeIsThePin:
    """A signed-off milestone's edge is decided by its own pin, never a predecessor (#5017).

    ``A -X-> M -FS-> B`` with M signed off Thu 2026-03-05. The sign-off pin is
    authoritative (ADR-0136): M is at the end of its day only when the caller's
    previous run showed it there (``live_day_end_on`` == the sign-off day), and
    at the start otherwise, whatever A recorded and however A links. Reading where
    a completed A's link placed M (#4525), capped at the sign-off day (#4703), put
    M at the end of the day only when A finished *on* it, so recording a later
    finish pulled B a working day earlier (#5017). The cross-engine half is the
    ``progress_closed_milestone_edge_is_the_pin`` conformance fixture.
    """

    START = date(2026, 3, 2)
    SIGN = date(2026, 3, 5)

    def _run(
        self,
        actuals: tuple[date, date] | None,
        dep_type: DependencyType = DependencyType.FS,
        lag: int = 0,
        task_calendar: bool = False,
        handed_back: bool = False,
    ) -> tuple[bool, date]:
        """``(M at the end of its day, B's start)``.

        ``handed_back`` sets ``live_day_end_on`` to the sign-off day, as the API
        does when the previous run showed M at the end of it (services.py).
        """
        a = _task("A", 3)
        if actuals is not None:
            a = Task(
                id="A",
                name="A",
                duration=timedelta(days=3),
                actual_start=actuals[0],
                actual_finish=actuals[1],
                percent_complete=100.0,
            )
        m = Task(
            id="M", name="M", duration=timedelta(0), actual_finish=self.SIGN, percent_complete=100.0
        )
        if handed_back:
            m.live_day_end_on = self.SIGN
        p = Project(
            id="p",
            name="p",
            start_date=self.START,
            tasks=[a, m, _task("B", 2)],
            dependencies=[_dep("A", "M", dep_type, lag), _dep("M", "B")],
        )
        if task_calendar:
            a.calendar_id = m.calendar_id = "six"
            p.calendars = {"six": Calendar(working_days=0b0111111)}
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["B"].early_start is not None
        return by_id["M"].milestone_at_day_end, by_id["B"].early_start

    ACTUALS = (
        pytest.param(None, id="open"),
        pytest.param((date(2026, 3, 2), date(2026, 3, 4)), id="finished-earlier"),
        pytest.param((date(2026, 3, 2), date(2026, 3, 5)), id="finished-same-day"),
        pytest.param((date(2026, 3, 2), date(2026, 3, 6)), id="finished-next-day"),
        pytest.param((date(2026, 3, 2), date(2026, 3, 10)), id="finished-later"),
        pytest.param((date(2026, 3, 5), date(2026, 3, 10)), id="started-on-sign-off"),
        pytest.param((date(2026, 3, 9), date(2026, 3, 10)), id="started-later"),
    )

    @pytest.mark.parametrize("task_calendar", [False, True], ids=["project-cal", "task-cal"])
    @pytest.mark.parametrize("handed_back", [False, True], ids=["no-hand-back", "hand-back"])
    @pytest.mark.parametrize("lag", [-2, -1, 0, 1])
    @pytest.mark.parametrize("dep_type", list(DependencyType), ids=lambda d: d.value)
    @pytest.mark.parametrize("actuals", ACTUALS)
    def test_the_edge_and_successor_depend_only_on_the_pin(
        self,
        actuals: tuple[date, date] | None,
        dep_type: DependencyType,
        lag: int,
        handed_back: bool,
        task_calendar: bool,
    ) -> None:
        """FS/SS/SF/FF x lag x A open/closed x project/task calendar: one answer per pin.

        Hand-computed: M is pinned to Thu 03-05. At the start of it, B (FS, 0 lag)
        starts Thu 03-05; at the end of it, Fri 03-06 (the next working day on both
        the Mon-Fri and the Mon-Sat calendar).
        """
        expected = (True, date(2026, 3, 6)) if handed_back else (False, self.SIGN)
        assert self._run(actuals, dep_type, lag, task_calendar, handed_back) == expected

    @pytest.mark.parametrize("handed_back", [False, True], ids=["no-hand-back", "hand-back"])
    def test_closing_late_work_behind_a_handed_back_edge_moves_nothing(
        self, handed_back: bool
    ) -> None:
        """The API path: A forecast to finish on the sign-off day, closed later (#4703).

        Live, A's forecast (Mon-Thu) puts M at the end of Thursday; M is closed
        that day with A open, so the end of Thursday is handed back and B starts
        Friday. A is then recorded as finishing Tue 03-10. Its proposal is shown
        after the sign-off and is dropped, but the hand-back still stands: the
        facts arrived after the sign-off. Before the fix nothing was open any
        more, the hand-back stopped applying, and M fell to the start of Thursday,
        pulling B a working day *earlier*.
        """

        def run(a_done: bool) -> tuple[bool, date | None]:
            a = _task("A", 4)
            if a_done:
                a = Task(
                    id="A",
                    name="A",
                    duration=timedelta(days=4),
                    actual_start=self.START,
                    actual_finish=date(2026, 3, 10),
                    percent_complete=100.0,
                )
            m = Task(
                id="M",
                name="M",
                duration=timedelta(0),
                actual_finish=self.SIGN,
                percent_complete=100.0,
                live_day_end_on=self.SIGN if handed_back else None,
            )
            p = Project(
                id="p",
                name="p",
                start_date=self.START,
                tasks=[a, m, _task("B", 2)],
                dependencies=[_dep("A", "M"), _dep("M", "B")],
            )
            by_id = {t.id: t for t in schedule(p).tasks}
            return by_id["M"].milestone_at_day_end, by_id["B"].early_start

        expected = (True, date(2026, 3, 6)) if handed_back else (False, self.SIGN)
        assert run(a_done=False) == run(a_done=True) == expected

    def test_closed_link_instant_stays_uncapped(self) -> None:
        """Closing a second predecessor out of sequence leaves a lagged successor alone.

        A1 finishes Fri 03-06 and links FS+1d into M, so live M sits at the start
        of Monday from Sunday 00:00 (#4173); M is closed Mon 03-09 and links FS+1d
        to B. A2 (FS) is open, then completed on Wed 03-11, out of sequence. The
        link instant (``_closed_milestone_link``) is deliberately not capped at
        the recorded day: capping would drop A2 and link from A1's Sunday
        midnight, pulling B a day earlier than with A2 open. Uncapped, A2's later
        proposal fails the earlier-midnight test and M links from the start of
        Monday, as it does with A2 open.
        """

        def run(a2_done: bool) -> date | None:
            a1 = Task(
                id="A1",
                name="A1",
                duration=timedelta(days=5),
                actual_start=self.START,
                actual_finish=date(2026, 3, 6),
                percent_complete=100.0,
            )
            a2 = _task("A2", 1)
            if a2_done:
                a2 = Task(
                    id="A2",
                    name="A2",
                    duration=timedelta(days=1),
                    actual_start=date(2026, 3, 11),
                    actual_finish=date(2026, 3, 11),
                    percent_complete=100.0,
                )
            m = Task(
                id="M",
                name="M",
                duration=timedelta(0),
                actual_finish=date(2026, 3, 9),
                percent_complete=100.0,
            )
            p = Project(
                id="p",
                name="p",
                start_date=self.START,
                tasks=[a1, a2, m, _task("B", 1)],
                dependencies=[
                    _dep("A1", "M", DependencyType.FS, 1),
                    _dep("A2", "M"),
                    _dep("M", "B", DependencyType.FS, 1),
                ],
            )
            return {t.id: t for t in schedule(p).tasks}["B"].early_start

        # Monday 00:00 + 1 calendar day: B starts Tuesday 03-10 either way.
        assert run(a2_done=False) == run(a2_done=True) == date(2026, 3, 10)

    @staticmethod
    def _monday_sign_off_run(a_finish: date, a_lag: int) -> tuple[bool, date]:
        """``A(1d, closed on a_finish) -FS+a_lag-> M (closed Mon 03-09) -FS+2d-> B(1d)``.

        No hand-back. Returns ``(M at the end of its day, B's start)``.
        """
        a = Task(
            id="A",
            name="A",
            duration=timedelta(days=1),
            actual_start=a_finish,
            actual_finish=a_finish,
            percent_complete=100.0,
        )
        m = Task(
            id="M",
            name="M",
            duration=timedelta(0),
            actual_finish=date(2026, 3, 9),
            percent_complete=100.0,
        )
        p = Project(
            id="p",
            name="p",
            start_date=date(2026, 3, 2),
            tasks=[a, m, _task("B", 1)],
            dependencies=[
                _dep("A", "M", DependencyType.FS, a_lag),
                _dep("M", "B", DependencyType.FS, 2),
            ],
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["B"].early_start is not None
        return by_id["M"].milestone_at_day_end, by_id["B"].early_start

    @pytest.mark.parametrize(
        ("a_lag", "b_start"),
        [
            # A ends Fri 03-06; +0 is Sat 00:00, the midnight equivalent to Mon 00:00
            # that M linked from live (#4690). Sat 00:00 + 2 calendar days = Mon 03-09.
            pytest.param(0, date(2026, 3, 9), id="lag-0"),
            # +1 is Sun 00:00, still equivalent to Mon 00:00: + 2 days = Tue 03-10.
            pytest.param(1, date(2026, 3, 10), id="lag-1"),
        ],
    )
    def test_accepted_exception_a_lag_counts_from_an_earlier_equivalent_midnight(
        self, a_lag: int, b_start: date
    ) -> None:
        """The one predecessor read left: the #4690 link instant (accepted exception).

        The pin decides M's edge (the start of Mon 03-09, no hand-back) for every
        input. Which midnight equivalent to that start a calendar-day lag out of M
        counts from is still read from M's completed predecessors (#4690), so A's
        finish and lag reach B through it: a lagged successor of a milestone closed
        at the start of its day can move when completed work changes, in the same
        direction as the change. Owner decision 2026-11-21; a pin-only link instant is
        #5089.
        """
        assert self._monday_sign_off_run(date(2026, 3, 6), a_lag) == (False, b_start)

    def test_accepted_exception_is_monotone(self) -> None:
        """A later A finish or a larger A lag never moves B earlier (#5017, #5089).

        Without any predecessor M links from Mon 00:00 and B starts Wed 03-11; that
        is the latest B the exception can produce, and the earliest is Mon 03-09.
        """
        finishes = [date(2026, 3, d) for d in (4, 5, 6, 7, 9, 10)]
        lags = [-1, 0, 1, 2, 3]
        grid = {(f, lag): self._monday_sign_off_run(f, lag) for f in finishes for lag in lags}
        assert all(not at_end for at_end, _ in grid.values()), "no hand-back: start of day"
        for lag in lags:
            starts = [grid[(f, lag)][1] for f in finishes]
            assert starts == sorted(starts), (lag, starts)
        for f in finishes:
            starts = [grid[(f, lag)][1] for lag in lags]
            assert starts == sorted(starts), (f, starts)
        b_starts = {b for _, b in grid.values()}
        assert min(b_starts) >= date(2026, 3, 9)
        assert max(b_starts) == date(2026, 3, 11)

    def test_monte_carlo_agrees_with_cpm(self) -> None:
        """Zero variance lands on the CPM finish with the out-of-sequence close."""
        a = Task(
            id="A",
            name="A",
            duration=timedelta(days=3),
            actual_start=self.START,
            actual_finish=date(2026, 3, 10),
            percent_complete=100.0,
        )
        m = Task(
            id="M", name="M", duration=timedelta(0), actual_finish=self.SIGN, percent_complete=100.0
        )
        p = Project(
            id="p",
            name="p",
            start_date=self.START,
            tasks=[a, m, _task("B", 10)],
            dependencies=[_dep("A", "M"), _dep("M", "B")],
        )
        result = schedule(p)
        mc = monte_carlo(p, runs=48, seed=1, max_runs=None, max_tasks=None)
        # B dominates the finish, so it is a function of M's edge: Thu 03-05 + 10.
        assert result.project_finish == date(2026, 3, 18)
        assert mc.p50 == mc.p80 == mc.p95 == result.project_finish


def _issue_5017_run(a_finish: date, handed_back: bool = False) -> tuple[bool, date, date, date]:
    """``A(1d, closed) -FS-> M (signed off Wed 03-04) -FS+1d-> B(2d)``, the issue's repro.

    Returns ``(M at day end, B start, B finish, project finish)``.
    """
    m = Task(
        id="M",
        name="M",
        duration=timedelta(0),
        actual_start=date(2026, 3, 4),
        actual_finish=date(2026, 3, 4),
        percent_complete=100.0,
        live_day_end_on=date(2026, 3, 4) if handed_back else None,
    )
    p = Project(
        id="x",
        name="x",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(
                id="A",
                name="A",
                duration=timedelta(days=1),
                actual_start=date(2026, 3, 2),
                actual_finish=a_finish,
                percent_complete=100.0,
            ),
            m,
            _task("B", 2),
        ],
        dependencies=[_dep("A", "M"), _dep("M", "B", lag=1)],
    )
    r = schedule(p)
    by_id = {t.id: t for t in r.tasks}
    b = by_id["B"]
    assert b.early_start is not None and b.early_finish is not None
    assert r.project_finish is not None
    return by_id["M"].milestone_at_day_end, b.early_start, b.early_finish, r.project_finish


@pytest.mark.parametrize("handed_back", [False, True], ids=["no-hand-back", "hand-back"])
@pytest.mark.parametrize("a_day", [2, 3, 4, 5, 6])
def test_issue_5017_a_later_predecessor_finish_never_moves_b(a_day: int, handed_back: bool) -> None:
    """The issue's table: every ``A.actual_finish`` row gives the same ``B`` (#5017).

    Hand-computed on a Mon-Fri calendar. Without the hand-back M sits at the start
    of Wed 03-04 (00:00 Wed); FS+1d counts one calendar day to Thu 03-05 00:00,
    so B runs Thu 03-05..Fri 03-06 and the project finishes Fri 03-06. Before the
    fix the 03-04 row alone read M as end-of-day and gave B Fri 03-06..Mon 03-09.
    With the hand-back M sits at the end of Wed (Thu 00:00); +1d is Fri 00:00, so
    B runs Fri 03-06..Mon 03-09 on every row.
    """
    expected = (
        (True, date(2026, 3, 6), date(2026, 3, 9), date(2026, 3, 9))
        if handed_back
        else (False, date(2026, 3, 5), date(2026, 3, 6), date(2026, 3, 6))
    )
    assert _issue_5017_run(date(2026, 3, a_day), handed_back) == expected


@pytest.mark.parametrize("handed_back", [False, True], ids=["no-hand-back", "hand-back"])
@pytest.mark.parametrize("lag", [0, 1, 2, 4])
def test_cpmf3_a_lag_on_a_completed_link_never_flips_the_edge(lag: int, handed_back: bool) -> None:
    """#5017 CPMF-3: raising an unrelated completed link's lag leaves M's edge alone.

    ``A(done Wed) -FS-> M`` and ``C(done Mon) -FS+lag-> M``, M signed off Wed
    03-04, ``M -FS-> B``. Before #5017 A's same-day finish put M at the end of
    Wednesday and a lag large enough to place C's proposal after Wednesday changed
    the reading with no date moving. Now the flag is the pin's: unchanged by every
    lag, with B on Wed 03-04 (start) or Thu 03-05 (end of day).
    """
    m = Task(
        id="M",
        name="M",
        duration=timedelta(0),
        actual_finish=date(2026, 3, 4),
        percent_complete=100.0,
        live_day_end_on=date(2026, 3, 4) if handed_back else None,
    )
    a = Task(
        id="A",
        name="A",
        duration=timedelta(days=1),
        actual_start=date(2026, 3, 4),
        actual_finish=date(2026, 3, 4),
        percent_complete=100.0,
    )
    c = Task(
        id="C",
        name="C",
        duration=timedelta(days=1),
        actual_start=date(2026, 3, 2),
        actual_finish=date(2026, 3, 2),
        percent_complete=100.0,
    )
    p = Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[a, c, m, _task("B", 1)],
        dependencies=[_dep("A", "M"), _dep("C", "M", lag=lag), _dep("M", "B")],
    )
    by_id = {t.id: t for t in schedule(p).tasks}
    assert by_id["M"].milestone_at_day_end is handed_back
    assert by_id["B"].early_start == (date(2026, 3, 5) if handed_back else date(2026, 3, 4))


class TestSignedOffMilestoneWithSeveralPredecessors:
    """Closing out-of-sequence work leaves a signed-off milestone's gate alone (#4915).

    #4703 left two shapes that moved the successors of an already signed-off
    milestone when late work was closed: with several late predecessors (mostly
    negative lags) one late link could flip M to the end of its day, and a handed
    back end-of-day edge was re-read from the completed work. #5017 made the edge
    the sign-off pin's alone, which removes both mechanisms; these rows and the
    faithful-history sweep below re-verify that with several predecessors. The
    cross-engine half is the ``progress_closed_milestone_several_predecessors``
    conformance fixture.

    What the sweep does not assert is that a successor behind a lag out of M, or on
    an FF or SF link out of it, stays put: which midnight M links from is still read
    from the completed predecessors (the link instant, #4690), the mechanism #4740
    and #5089 track. Only an FS or SS successor with no lag is asserted fixed.
    """

    START = date(2026, 3, 2)
    SIGN = date(2026, 3, 5)

    def _run(
        self,
        preds: list[tuple[int, DependencyType, int, date | None]],
        handed_back: bool,
    ) -> tuple[bool, date | None]:
        """``(M at the end of its day, B's start)``; each pred is ``(days, type, lag, finish)``.

        A ``finish`` closes that predecessor (``actual_start`` = project start); ``None``
        leaves it open. M is signed off Thu 03-05, ``M -FS-> B(1d)``.
        """
        tasks: list[Task] = []
        deps: list[Dependency] = []
        for i, (days, dep_type, lag, finish) in enumerate(preds):
            tid = f"P{i}"
            if finish is None:
                tasks.append(_task(tid, days))
            else:
                tasks.append(
                    Task(
                        id=tid,
                        name=tid,
                        duration=timedelta(days=days),
                        actual_start=self.START if days else finish,
                        actual_finish=finish,
                        percent_complete=100.0,
                    )
                )
            deps.append(_dep(tid, "M", dep_type, lag))
        tasks.append(
            Task(
                id="M",
                name="M",
                duration=timedelta(0),
                actual_finish=self.SIGN,
                percent_complete=100.0,
                live_day_end_on=self.SIGN if handed_back else None,
            )
        )
        tasks.append(_task("B", 1))
        deps.append(_dep("M", "B"))
        p = Project(id="p", name="p", start_date=self.START, tasks=tasks, dependencies=deps)
        by_id = {t.id: t for t in schedule(p).tasks}
        return by_id["M"].milestone_at_day_end, by_id["B"].early_start

    FS, SS, SF, FF = DependencyType.FS, DependencyType.SS, DependencyType.SF, DependencyType.FF
    LATE = date(2026, 3, 9)
    EARLY = date(2026, 3, 3)
    MIXES = (
        # Milestone predecessors, FS-1 / SS+1 / SS+2 (the issue's link shapes). These
        # pass on the 0.4.0rc1 engine and on the one just before #5017 too; the row
        # that discriminates is the FF row in ``TestCloseLateFalseToTrue`` below.
        pytest.param([(0, FS, -1, None), (0, SS, 1, None), (0, SS, 2, None)], id="ms-open"),
        pytest.param([(0, FS, -1, LATE), (0, SS, 1, LATE), (0, SS, 2, LATE)], id="ms-closed-late"),
        pytest.param([(0, FS, -1, EARLY), (0, SS, 1, None), (0, SS, 2, LATE)], id="ms-mixed"),
        # Work predecessors: an earlier one closed on time, a late one open or closed.
        pytest.param([(2, FS, 0, EARLY), (3, FS, -2, None)], id="work-late-open"),
        pytest.param([(2, FS, 0, EARLY), (3, FS, -2, LATE)], id="work-late-closed"),
        pytest.param([(2, SF, 1, EARLY), (3, SS, 2, LATE), (1, FF, -3, LATE)], id="work-sf-ss-ff"),
        pytest.param([(1, FF, 2, None), (2, SF, -1, date(2026, 3, 10))], id="work-ff-sf-open"),
    )

    @pytest.mark.parametrize("handed_back", [False, True], ids=["no-hand-back", "hand-back"])
    @pytest.mark.parametrize("preds", MIXES)
    def test_several_predecessors_open_or_late_never_move_the_gate(
        self, preds: list[tuple[int, DependencyType, int, date | None]], handed_back: bool
    ) -> None:
        """Hand-computed: start of Thu 03-05 gives B Thu 03-05; end of it, Fri 03-06."""
        expected = (True, date(2026, 3, 6)) if handed_back else (False, self.SIGN)
        assert self._run(preds, handed_back) == expected

    @pytest.mark.parametrize("a_open", [True, False], ids=["a-open", "a-closed"])
    @pytest.mark.parametrize("dep_type", [FS, SS, FF, SF], ids=lambda d: d.value)
    def test_a_link_placing_m_after_its_day_keeps_the_handed_back_edge(
        self, dep_type: DependencyType, a_open: bool
    ) -> None:
        """FF+2 / SS+2 / SF+2 (and FS+2): A's link places M after Thursday (#4915 shape 2).

        A (1d) finishes Thu 03-05, so every +2d link proposes a midnight shown on a
        later day. With the end of Thursday handed back, M stays at the end of
        Thursday and B starts Fri 03-06. The re-read just before #5017 moved B on the
        SS and SF rows with A closed; the FF and FS rows fail only on 0.4.0rc1.
        """
        finish = None if a_open else self.SIGN
        assert self._run([(1, dep_type, 2, finish)], handed_back=True) == (True, date(2026, 3, 6))


class TestCloseLateFalseToTrue:
    """A late close behind a signed-off milestone must not flip it to the end of its day (#4915).

    ``test_ff_late_close_on_the_sign_off_day_keeps_the_start_of_day_edge`` is the row
    that discriminates: it fails on the engine before #5017 (the first parent of its
    merge) and passes on the pin rule. The FS-3 row and the ``ms-*-no-hand-back`` rows
    above fail only on the older 0.4.0rc1 engine, not on the one just before #5017.
    """

    MON = date(2026, 3, 2)

    def _run(
        self,
        p0_days: int,
        p0_finish: date,
        link: tuple[DependencyType, int],
        out_link: tuple[DependencyType, int] = (DependencyType.FS, 0),
    ) -> tuple[date | None, bool, date | None]:
        """``(M's day, M at the end of it, B's start)`` for ``P0 -link-> M -out_link-> B(1d)``.

        P0 is closed from Mon 03-02 (the project start) to ``p0_finish``; M is signed
        off Mon 03-02 at the start of the day, with nothing handed back.
        """
        p = Project(
            id="p",
            name="p",
            start_date=self.MON,
            tasks=[
                Task(
                    id="P0",
                    name="P0",
                    duration=timedelta(days=p0_days),
                    actual_start=self.MON if p0_days else p0_finish,
                    actual_finish=p0_finish,
                    percent_complete=100.0,
                ),
                Task(
                    id="M",
                    name="M",
                    duration=timedelta(0),
                    actual_start=self.MON,
                    actual_finish=self.MON,
                    percent_complete=100.0,
                ),
                _task("B", 1),
            ],
            dependencies=[
                _dep("P0", "M", link[0], link[1]),
                _dep("M", "B", out_link[0], out_link[1]),
            ],
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        return by_id["M"].early_start, by_id["M"].milestone_at_day_end, by_id["B"].early_start

    def test_negative_lag_late_close_keeps_the_start_of_day_edge(self) -> None:
        """``P0(3d) -FS-3d-> M -FS-> B(1d)``, project start Mon 2026-03-02.

        Live, P0 runs Mon 03-02..Wed 03-04, so the -3d lag places M on Mon 03-02, at
        the start of the day. M is signed off Mon 03-02 (start edge, nothing to hand
        back), so B starts Mon 03-02. P0 is then closed late, Mon 03-02..Fri 03-06:
        the pin is authoritative, M stays at the start of Mon 03-02 and B stays on
        Mon 03-02. The 0.4.0rc1 engine read P0's late link and moved M to the end of
        the day, so B started Tue 03-03; the engine just before #5017 already
        dropped that proposal, because it is shown on a later day than the sign-off.
        """
        mon = self.MON
        assert self._run(3, date(2026, 3, 6), (DependencyType.FS, -3)) == (mon, False, mon)

    def test_ff_late_close_on_the_sign_off_day_keeps_the_start_of_day_edge(self) -> None:
        """``P0(3d) -FF-3d-> M -FS-> B(1d)``: the late close lands ON the sign-off day.

        Found by the faithful-history sweep (seed 31337) run against the engine just
        before #5017. Live, P0 runs Mon 03-02..Wed 03-04; FF-3 puts M's finish at the
        end of Wed 03-04 minus three calendar days, Sun 03-01 24:00, which the project
        start holds to the start of Mon 03-02. M is signed off Mon 03-02 at the start
        of the day (nothing to hand back), and B starts Mon 03-02. P0 is then closed a
        day late, Mon 03-02..Thu 03-05: FF-3 now proposes the end of Thu 03-05 minus
        three days, Mon 03-02 24:00, the end of the sign-off day itself. Before #5017
        a proposal on the recorded day was read for the edge, so M flipped to the end
        of Mon 03-02 and B moved to Tue 03-03. On the pin rule M stays at the start of
        Mon 03-02 and B stays on Mon 03-02.
        """
        mon = self.MON
        assert self._run(3, date(2026, 3, 5), (DependencyType.FF, -3)) == (mon, False, mon)

    @pytest.mark.parametrize(
        ("lag", "p0_finish", "b_start"),
        [
            pytest.param(-3, date(2026, 3, 2), date(2026, 2, 26), id="as-signed"),
            pytest.param(-2, date(2026, 3, 2), date(2026, 2, 27), id="lag-edit"),
            pytest.param(-3, date(2026, 3, 3), date(2026, 2, 27), id="finish-edit"),
        ],
    )
    def test_sf_zero_lag_successor_is_a_known_link_instant_residual(
        self, lag: int, p0_finish: date, b_start: date
    ) -> None:
        """``P0(0d) -FF{lag}-> M -SF+0-> B(1d)`` with no hand-back: pinned as it behaves.

        Without a ``live_link_on`` hand-back this is the #4690 reading, not a #4915
        defect: M's day and edge never move, but which midnight M links from is
        read from its completed predecessor. The hand-back resolves it (#5089): handed
        back the Fri 02-27 midnight of its sign-off run, B stays on Thu 02-26 for both
        lags and both P0 finishes
        (``test_closed_milestone_link_hand_back.py::test_project_start_day_sf_successor_is_held_by_the_hand_back``).
        Run as here, with no hand-back, a library caller that persists nothing still
        sees the move. P0 is a milestone closed at the start of
        Mon 03-02; FF-3 puts M's link instant three calendar days earlier, at Fri 02-27
        00:00 (M is still shown on Mon 03-02, the project start). SF+0 finishes B at
        that instant, the end of Thu 02-26, so B (1d) runs Thu 02-26. Editing the lag
        to -2, or moving P0's finish to Tue 03-03, moves the instant to Sat 02-28 00:00
        and B to Fri 02-27, in the direction of the edit. So "a successor with no lag
        never moves" holds for FS and SS out-links only.
        """
        got = self._run(0, p0_finish, (DependencyType.FF, lag), (DependencyType.SF, 0))
        assert got == (self.MON, False, b_start)


def _handed_back(last_run: dict[str, Task], tid: str, days: int, finish: date) -> date | None:
    """A milestone predecessor's edge from the last live run, as the API hands it back."""
    t = last_run.get(tid)
    if days or t is None or not t.milestone_at_day_end or t.early_finish != finish:
        return None
    return finish


_Gate = tuple[object, ...]
_SweepCase = tuple[str, tuple[DependencyType, int], int, tuple[_Gate, _Gate, _Gate], str]


def _faithful_history_cases(n: int, seed: int) -> list[_SweepCase]:
    """Run a faithful-history sweep; one ``(axis, out_link, sign, gates, detail)`` per case.

    Each case is a live network ``L_i -FS-> P_i -X+lag-> M -Y+out_lag-> B`` with one
    to three predecessors (work or milestones, every type, lag -3..+2) and an out-link
    of every type with lag -2..+3. M is
    signed off on the day the live run showed it, handing back the edge that run
    produced; the work forecast to finish by then is closed on its forecast, the
    rest is left open. Axes: ``close_late`` closes the open work late; ``lag_edit``
    and ``finish_edit`` then change one completed predecessor's lag or recorded
    finish. ``gates`` is ``(before, after, live)``, each ``(M shown day, M at day end,
    B start)``; ``live`` is the forecast run (``before`` again on the edit axes).
    ``sign`` is the edit's direction (+1 a longer lag or later finish, -1 a shorter
    or earlier one; +1 on ``close_late``, which only finishes work later). ``detail``
    is the case's inputs, for a failure message.
    """
    rng = random.Random(seed)
    start = date(2026, 3, 2)
    out: list[_SweepCase] = []

    last_run: dict[str, Task] = {}

    def build(
        preds: list[tuple[int, DependencyType, int, int]],
        out_link: tuple[DependencyType, int],
        states: dict[str, tuple[date, date]],
        m_close: tuple[date, bool] | None,
        lag_override: dict[str, int] | None = None,
    ) -> Project:
        tasks: list[Task] = []
        deps: list[Dependency] = []

        def add(tid: str, days: int) -> None:
            state = states.get(tid)
            if state is None:
                tasks.append(_task(tid, days))
            else:
                tasks.append(
                    Task(
                        id=tid,
                        name=tid,
                        duration=timedelta(days=days),
                        actual_start=state[0],
                        actual_finish=state[1],
                        percent_complete=100.0,
                        live_day_end_on=_handed_back(last_run, tid, days, state[1]),
                    )
                )

        for i, (days, dep_type, lag, lead) in enumerate(preds):
            tid = f"P{i}"
            add(tid, days)
            if lead:
                add(f"L{i}", lead)
                deps.append(_dep(f"L{i}", tid))
            lag = (lag_override or {}).get(tid, lag)
            deps.append(_dep(tid, "M", dep_type, lag))
        if m_close is None:
            tasks.append(_task("M", 0))
        else:
            day, end = m_close
            tasks.append(
                Task(
                    id="M",
                    name="M",
                    duration=timedelta(0),
                    actual_start=day,
                    actual_finish=day,
                    percent_complete=100.0,
                    live_day_end_on=day if end else None,
                )
            )
        tasks.append(_task("B", 1))
        deps.append(_dep("M", "B", out_link[0], out_link[1]))
        return Project(id="p", name="p", start_date=start, tasks=tasks, dependencies=deps)

    def run(p: Project) -> dict[str, Task]:
        return {t.id: t for t in schedule(p).tasks}

    def gate(r: dict[str, Task]) -> tuple[object, ...]:
        return r["M"].early_start, r["M"].milestone_at_day_end, r["B"].early_start

    for _ in range(n):
        k = rng.randint(1, 3)
        preds = [
            (
                rng.choice([0, 1, 2, 3]),
                rng.choice(list(DependencyType)),
                rng.randint(-3, 2),
                rng.choice([0, 0, 2, 3, 4, 5, 6]),
            )
            for _ in range(k)
        ]
        out_link = (rng.choice(list(DependencyType)), rng.randint(-2, 3))
        live = run(build(preds, out_link, {}, None))
        last_run.clear()
        last_run.update(live)
        day, end = live["M"].early_finish, live["M"].milestone_at_day_end
        assert day is not None
        closed: dict[str, tuple[date, date]] = {}
        late: list[str] = []
        for tid in sorted(x for x in live if x not in ("M", "B")):
            t = live[tid]
            assert t.early_start is not None and t.early_finish is not None
            if t.early_finish <= day and (tid.startswith("L") or rng.random() < 0.8):
                closed[tid] = (t.early_start, t.early_finish)
            else:
                late.append(tid)
        signed = gate(run(build(preds, out_link, closed, (day, end))))
        if late:
            for tid in late:
                t = live[tid]
                assert t.early_start is not None and t.early_finish is not None
                slip = timedelta(days=rng.randint(0, 3))
                closed[tid] = (t.early_start, max(t.early_finish, day) + slip)
            after = gate(run(build(preds, out_link, closed, (day, end))))
            detail = repr((preds, out_link, sorted(closed.items()), (day, end)))
            out.append(("close_late", out_link, 1, (signed, after, gate(live)), detail))
        done = sorted(x for x in closed if x.startswith("P"))
        if not done:
            continue
        base = gate(run(build(preds, out_link, closed, (day, end))))
        tid = rng.choice(done)
        detail = repr((preds, out_link, sorted(closed.items()), (day, end), tid))
        lag_sign = rng.choice([-1, 1])
        lag = preds[int(tid[1:])][2] + lag_sign
        edited = gate(run(build(preds, out_link, closed, (day, end), {tid: lag})))
        out.append(("lag_edit", out_link, lag_sign, (base, edited, base), detail))
        s, f = closed[tid]
        moved = dict(closed)
        finish_sign = rng.choice([-1, 1]) if f > s else 1
        moved[tid] = (s, f + timedelta(days=finish_sign))
        finish_edited = gate(run(build(preds, out_link, moved, (day, end))))
        out.append(("finish_edit", out_link, finish_sign, (base, finish_edited, base), detail))
    return out


def test_faithful_history_sweep_never_moves_a_signed_off_gate() -> None:
    """#4915, re-verified on the pin rule (#5017) with one to three predecessors.

    The sweep the #4703 fix-diff audit ran (seed 31337), rebuilt: sign M off on the
    day it was forecast with its own previous edge handed back, then close the late
    work, or edit a completed predecessor's lag or recorded finish. Milestone
    predecessors are closed with their own last-run edge handed back, as the API
    does. Every row asserts that M's day and edge never change. An FS or SS
    successor with no lag never moves either, on every axis.

    Any other out-link can still move B, because which midnight M links from is read
    from the completed predecessors (#4690); so B is not asserted fixed behind a lag
    or on an FF/SF link. On the
    edit axes B moves only in the direction of the edit (#5089); on ``close_late`` it
    stays between where the sign-off put it and where the live run had it (#4740).
    Measured at this seed: 7,988 cases (1,988 ``close_late``, 3,000 of each edit),
    with B moving on 281, all of them behind a lag; this seed reaches no lag-0 FF/SF
    move, so the SF+0 one is pinned by hand in ``TestCloseLateFalseToTrue``. Against
    the engine just before #5017 the same sweep fails on M's edge alone in 767 cases.
    """
    cases = _faithful_history_cases(3000, seed=31337)
    axes = {axis for axis, *_ in cases}
    assert axes == {"close_late", "lag_edit", "finish_edit"}
    assert sum(1 for axis, *_ in cases if axis == "close_late") > 1500
    b_moves = 0
    for axis, (out_type, out_lag), sign, (before, after, live), detail in cases:
        assert before[:2] == after[:2], (axis, before, after, detail)
        if out_type in (DependencyType.FS, DependencyType.SS) and out_lag == 0:
            assert before == after, (axis, before, after, detail)
            continue
        b_before, b_after, b_live = before[2], after[2], live[2]
        assert isinstance(b_before, date) and isinstance(b_after, date)
        assert isinstance(b_live, date)
        if b_after != b_before:
            b_moves += 1
        if axis == "close_late":
            lo, hi = min(b_before, b_live), max(b_before, b_live)
            assert lo <= b_after <= hi, (axis, before, after, live, detail)
        else:
            moved = (b_after > b_before) - (b_after < b_before)
            assert moved in (0, sign), (axis, sign, before, after, detail)
    # The residual is reachable, so the FS/SS lag-0 assertion above is not vacuous.
    assert b_moves > 0
