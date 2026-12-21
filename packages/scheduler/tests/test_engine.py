"""Tests for the CPM engine and Monte Carlo simulation."""

from __future__ import annotations

import dataclasses
import random
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    CycleCheck,
    CyclicDependencyError,
    DateRange,
    DeliveryMode,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    MonteCarloResult,
    Project,
    ScheduleResult,
    SimulationCapExceeded,
    SummaryExpansion,
    Task,
    expand_summary_dependencies,
    find_cycle,
    monte_carlo,
    schedule,
)
from trueppm_scheduler.engine import MAX_EXPANDED_EDGES

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def make_project(
    tasks: list[Task],
    dependencies: list[Dependency] | None = None,
    start: date = date(2026, 3, 2),  # Monday
    calendar: Calendar | None = None,
) -> Project:
    return Project(
        id="test",
        name="Test Project",
        start_date=start,
        tasks=tasks,
        dependencies=dependencies or [],
        calendar=calendar or Calendar(),
    )


def task(tid: str, name: str, days: int, **kwargs: object) -> Task:
    return Task(id=tid, name=name, duration=timedelta(days=days), **kwargs)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# schedule() — basic CPM
# ---------------------------------------------------------------------------


class TestScheduleBasic:
    def test_single_task(self) -> None:
        """A single 5-day task starting Monday finishes Friday."""
        p = make_project([task("A", "A", 5)])
        r = schedule(p)
        assert r.project_start == date(2026, 3, 2)  # Monday
        assert r.project_finish == date(2026, 3, 6)  # Friday
        t = r.tasks[0]
        assert t.early_start == date(2026, 3, 2)
        assert t.early_finish == date(2026, 3, 6)
        assert t.late_start == date(2026, 3, 2)
        assert t.late_finish == date(2026, 3, 6)
        assert t.total_float == timedelta(0)
        assert t.is_critical is True

    def test_linear_fs_chain(self) -> None:
        """A → B → C in FS order: schedule is sequential with no float on any task."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}

        # A: Mon 2-Mar → Fri 6-Mar
        assert by_id["A"].early_start == date(2026, 3, 2)
        assert by_id["A"].early_finish == date(2026, 3, 6)

        # B starts the next working day after A finishes (Mon 9-Mar)
        assert by_id["B"].early_start == date(2026, 3, 9)
        assert by_id["B"].early_finish == date(2026, 3, 11)

        # C starts Mon 16-Mar (B finishes Wed 11-Mar → next working day Mon 16 is wrong;
        # actually Thu 12-Mar is the next working day after Wed)
        assert by_id["C"].early_start == date(2026, 3, 12)  # Thursday
        assert by_id["C"].early_finish == date(2026, 3, 13)  # Friday

        assert r.project_finish == date(2026, 3, 13)
        assert r.critical_path == ["A", "B", "C"]
        for t in r.tasks:
            assert t.is_critical is True
            assert t.total_float == timedelta(0)

    def test_parallel_paths_critical_path_is_longer(self) -> None:
        """
        A(5) → C(2)
        B(3) → C(2)
        A is longer, so A→C is critical; B has float.
        """
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}

        assert by_id["A"].is_critical is True
        assert by_id["C"].is_critical is True
        # B finishes before A, so B has float
        assert by_id["B"].is_critical is False
        assert by_id["B"].total_float > timedelta(0)

        # C cannot start until both A and B finish; A is the constraint
        assert by_id["C"].early_start == date(2026, 3, 9)  # day after A finishes

    def test_no_tasks_raises(self) -> None:
        with pytest.raises(ValueError, match="at least one task"):
            schedule(make_project([]))

    def test_original_project_not_mutated(self) -> None:
        """schedule() must not mutate the input project.

        The engine copies tasks before running the CPM passes. #1526 replaced the
        per-task ``copy.deepcopy`` with a shallow ``copy.copy`` (safe because every
        Task field is immutable and each pass reassigns computed attributes rather
        than mutating a shared container). This guards that invariant: the caller's
        task objects must keep their pre-schedule state, with no computed date,
        float, or criticality leaking back onto the input.
        """
        a = task("A", "A", 5)
        b = task("B", "B", 2)
        p = make_project([a, b], dependencies=[Dependency(predecessor_id="A", successor_id="B")])

        result = schedule(p)

        # The input tasks are untouched: every CPM-computed field keeps its default.
        for t in (a, b):
            assert t.early_start is None
            assert t.early_finish is None
            assert t.late_start is None
            assert t.late_finish is None
            assert t.total_float == timedelta()
            assert t.free_float == timedelta()
            assert t.is_critical is False
        # ...and the schedule genuinely computed those fields on its own copies, so
        # the assertions above are meaningful rather than vacuously true. The result
        # tasks are distinct objects from the input.
        assert result.tasks is not p.tasks
        assert all(rt is not it for rt, it in zip(result.tasks, (a, b), strict=True))
        assert result.tasks[0].early_start is not None
        assert result.tasks[0].is_critical is True

    def test_returns_schedule_result(self) -> None:
        r = schedule(make_project([task("A", "A", 3)]))
        assert isinstance(r, ScheduleResult)
        assert r.project_id == "test"

    def test_result_serialisable(self) -> None:
        r = schedule(make_project([task("A", "A", 3)]))
        d = r.to_dict()
        assert d["project_id"] == "test"
        assert len(d["tasks"]) == 1


# ---------------------------------------------------------------------------
# schedule() — calendar-aware arithmetic
# ---------------------------------------------------------------------------


class TestScheduleCalendar:
    def test_task_spanning_weekend(self) -> None:
        """A 7-day task starting Monday spans two weekends and finishes the following Tuesday."""
        p = make_project([task("A", "A", 7)])
        r = schedule(p)
        # Mon 2-Mar + 7 working days = Tue 10-Mar (Mon 2,3,4,5,6 = 5, Mon 9, Tue 10 = 7)
        assert r.project_finish == date(2026, 3, 10)

    def test_start_date_on_weekend_snaps_to_monday(self) -> None:
        """Project start on Saturday 2026-03-07 snaps to Monday 2026-03-09."""
        p = make_project([task("A", "A", 1)], start=date(2026, 3, 7))
        r = schedule(p)
        assert r.project_start == date(2026, 3, 9)
        assert r.project_finish == date(2026, 3, 9)

    def test_holiday_exception_skipped(self) -> None:
        """A 2-day task starting Monday with Tuesday as a holiday finishes Wednesday."""
        cal = Calendar(exceptions=[DateRange(start=date(2026, 3, 3), end=date(2026, 3, 3))])
        p = make_project([task("A", "A", 2)], calendar=cal)
        r = schedule(p)
        # Mon 2-Mar (day 1), Tue 3-Mar skipped (holiday), Wed 4-Mar (day 2) = finish Wed
        assert r.project_finish == date(2026, 3, 4)


# ---------------------------------------------------------------------------
# schedule() — dependency types
# ---------------------------------------------------------------------------


class TestScheduleDependencyTypes:
    def test_fs_with_lag(self) -> None:
        """FS with lag=2 days: successor starts 2 calendar days after predecessor finishes."""
        p = make_project(
            tasks=[task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B", lag=timedelta(days=2))],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        # A: Mon 2-Mar → Wed 4-Mar. With lag=2: Thu 5-Mar + 2 = Mon 9-Mar.
        # Next working day from 2026-03-04 + timedelta(1) + timedelta(2) = Mon 9-Mar
        assert by_id["B"].early_start == date(2026, 3, 9)

    def test_ss_dependency(self) -> None:
        """SS: B starts same day as A (both start Mon 2-Mar)."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.SS)
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert by_id["B"].early_start == date(2026, 3, 2)
        assert by_id["B"].early_finish == date(2026, 3, 4)

    def test_ff_dependency(self) -> None:
        """FF: B finishes same day as A."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FF)
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        # A finishes Fri 6-Mar; B must also finish Fri 6-Mar
        assert by_id["B"].early_finish == date(2026, 3, 6)
        # B is 2 days, so starts Thu 5-Mar
        assert by_id["B"].early_start == date(2026, 3, 5)

    def test_sf_dependency(self) -> None:
        """SF: B finishes at the START of A's start day — the MSP/P6 reading (#4145)."""
        p = make_project(
            tasks=[task("A", "A", 5, planned_start=date(2026, 3, 9)), task("B", "B", 3)],
            dependencies=[
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.SF,
                    lag=timedelta(days=4),
                )
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        # A is pinned to Mon 9-Mar (an SNET, so it is off the project-start floor and
        # the SF bound can actually bind). MS Project and P6 finish an SF successor
        # at the *start* of the predecessor's start day; a positive lag counts from
        # that instant, i.e. from the day it closes, Sun 8-Mar (#4333).
        # + lag 4 calendar days = Thu 12-Mar (a working day, no snap) → B must FINISH
        # exactly Thu 12-Mar; B is 3 working days, so it STARTS Tue 10-Mar.
        # Absolute oracle (not just the >= bound): pins both endpoints so an
        # off-by-one in either the SF anchor or the back-derived start would fail.
        # Pre-snapping the anchor to Fri 6-Mar (the #4145..#4333 rule) let the
        # weekend absorb two days of the lag and finished B on Tue 10-Mar; anchoring
        # on Mon 9-Mar itself (pre-#4145) finished it a working day late, Fri 13-Mar.
        assert by_id["B"].early_start == date(2026, 3, 10)  # Tue
        assert by_id["B"].early_finish == date(2026, 3, 12)  # Thu


# ---------------------------------------------------------------------------
# schedule() — float and critical path
# ---------------------------------------------------------------------------


class TestScheduleFloat:
    def test_total_float_on_non_critical_task(self) -> None:
        """
        A(5) ─FS─► C(2)   total project = 5+2 = 7 working days
        B(1) ─FS─► C(2)   B has 4 days of total float
        """
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 1), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert by_id["B"].total_float == timedelta(days=4)
        assert by_id["B"].is_critical is False

    def test_critical_path_identified(self) -> None:
        """Critical path contains only tasks with zero float."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 1), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        assert set(r.critical_path) == {"A", "C"}


class TestFreeFloatAllDependencyTypes:
    """free_float reflects SS/FF/SF links, not only FS (#825).

    Each case gives the predecessor more total float than its slack to the
    successor through the non-FS link, so a correct free_float is strictly
    *less* than total_float — the previous FS-only implementation reported them
    equal because the non-FS successor never tightened free float.
    """

    def test_free_float_ss_link(self) -> None:
        # A ─SS─► B (B held to Fri by SNET); E is a long parallel pole so A is
        # not critical. A can slip 4 working days (Mon→Fri) before its SS link
        # starts pushing B's start.
        p = make_project(
            tasks=[
                task("A", "A", 2),
                task("B", "B", 2, planned_start=date(2026, 3, 6)),
                task("E", "E", 10),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.SS)
            ],
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["A"].free_float == timedelta(days=4)
        assert by_id["A"].total_float > by_id["A"].free_float

    def test_free_float_ff_link(self) -> None:
        # A ─FF─► B: free float is A's working-day slack to B's finish (#825 AC).
        # A finishes Tue 3-Mar; B finishes Tue 10-Mar → 5 working days of slack.
        p = make_project(
            tasks=[
                task("A", "A", 2),
                task("B", "B", 2, planned_start=date(2026, 3, 9)),
                task("E", "E", 12),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FF)
            ],
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["A"].free_float == timedelta(days=5)
        assert by_id["A"].total_float > by_id["A"].free_float

    def test_free_float_sf_link(self) -> None:
        # A ─SF(lag=4)─► B: B must finish no earlier than the day before A starts,
        # + 4 cal days (#4145, #4333). A starts Mon 2-Mar; B finishes Wed 11-Mar
        # (pinned by planned_start). A can slip 4 working days — to Fri 6-Mar, whose
        # anchor is Thu 5-Mar and whose +4cd bound is Mon 9-Mar — before the bound
        # crosses 11-Mar and pushes B's finish. (A 5th day of slip lands A on Mon
        # 9-Mar, anchor Sun 8-Mar, +4cd = Thu 12-Mar > 11-Mar; pre-snapping that
        # anchor to Fri 6-Mar, the pre-#4333 rule, let the weekend absorb the lag
        # and reported 5.) The calendar-day lag spans a weekend, so the true slack
        # is a whole-working-day count, not the gap the old forward-imposed-date
        # proxy measured (#1828).
        p = make_project(
            tasks=[
                task("A", "A", 1),
                task("B", "B", 3, planned_start=date(2026, 3, 9)),
                task("E", "E", 12),
            ],
            dependencies=[
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.SF,
                    lag=timedelta(days=4),
                ),
            ],
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["A"].free_float == timedelta(days=4)
        assert by_id["A"].total_float > by_id["A"].free_float

    def test_free_float_never_exceeds_total_float(self) -> None:
        # Invariant across a mixed-dependency network.
        p = make_project(
            tasks=[task("A", "A", 3), task("B", "B", 2), task("C", "C", 4), task("D", "D", 1)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS),
                Dependency(
                    predecessor_id="A",
                    successor_id="C",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=1),
                ),
                Dependency(predecessor_id="B", successor_id="D", dep_type=DependencyType.FF),
                Dependency(predecessor_id="C", successor_id="D", dep_type=DependencyType.FS),
            ],
        )
        for t in schedule(p).tasks:
            assert t.free_float <= t.total_float


# ---------------------------------------------------------------------------
# schedule() — cycle detection
# ---------------------------------------------------------------------------


class TestSchedulePlannedStart:
    """planned_start is a SNET (start no earlier than) constraint.

    The forward pass applies it as a floor:
        early_start = max(CPM-computed early_start, planned_start)
    """

    def test_planned_start_later_than_cpm_raises_early_start(self) -> None:
        """planned_start after CPM date delays the task."""
        p = make_project(
            tasks=[task("A", "A", 3, planned_start=date(2026, 3, 9))]  # 1 week after project start
        )
        r = schedule(p)
        t = next(t for t in r.tasks if t.id == "A")
        # CPM would place early_start on 2026-03-02 (project start),
        # but planned_start pushes it to 2026-03-09.
        assert t.early_start == date(2026, 3, 9)
        assert t.early_finish == date(2026, 3, 11)  # 3 working days from Mon 9

    def test_planned_start_before_cpm_has_no_effect(self) -> None:
        """planned_start before CPM-computed date is ignored (it's already satisfied)."""
        p = make_project(
            tasks=[task("A", "A", 3, planned_start=date(2026, 2, 23))]  # week before project start
        )
        r = schedule(p)
        t = next(t for t in r.tasks if t.id == "A")
        # planned_start is satisfied by CPM; early_start stays at project start.
        assert t.early_start == date(2026, 3, 2)

    def test_planned_start_on_weekend_snaps_to_next_working_day(self) -> None:
        """planned_start on a weekend is advanced to the next working day."""
        p = make_project(
            tasks=[task("A", "A", 2, planned_start=date(2026, 3, 7))]  # Saturday
        )
        r = schedule(p)
        t = next(t for t in r.tasks if t.id == "A")
        assert t.early_start == date(2026, 3, 9)  # Monday

    def test_planned_start_cascades_to_successors(self) -> None:
        """Delaying task A via planned_start pushes dependent task B forward."""
        p = make_project(
            tasks=[
                task("A", "A", 3, planned_start=date(2026, 3, 9)),  # pushed 1 week
                task("B", "B", 2),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        # A starts 2026-03-09, finishes 2026-03-11 (3 days)
        # B cannot start until day after A finishes → 2026-03-12
        assert by_id["A"].early_start == date(2026, 3, 9)
        assert by_id["B"].early_start == date(2026, 3, 12)

    def test_none_planned_start_is_ignored(self) -> None:
        """Tasks with no planned_start use CPM dates unchanged."""
        p = make_project(tasks=[task("A", "A", 5)])
        r = schedule(p)
        assert r.tasks[0].early_start == date(2026, 3, 2)


class TestScheduleZeroDurationMilestone:
    """Zero-duration tasks are CPM milestones: a single point in time.

    The API layer flags milestones via Task.is_milestone, but the scheduler
    library operates purely on duration; the API normalises is_milestone=True
    to duration=timedelta(days=0) at the boundary. These tests cover the
    contract the API depends on.
    """

    def test_zero_duration_task_finish_equals_start(self) -> None:
        """A zero-duration task finishes the same day it starts."""
        p = make_project(tasks=[task("M", "Milestone", 0)])
        r = schedule(p)
        m = r.tasks[0]
        assert m.early_start == m.early_finish == date(2026, 3, 2)
        assert m.late_start == m.late_finish == date(2026, 3, 2)

    def test_zero_duration_with_predecessor_and_successor(self) -> None:
        """A milestone in the middle of a chain is an instant that delays nothing.

        Reproduces the failure mode reported on MR !221 (a milestone must not
        stretch across a date range) and #4079 (it must not take up a working day
        either): the milestone sits at the end of its predecessor's finish day, and
        the successor starts exactly where it would have without the milestone.
        """
        p = make_project(
            tasks=[
                task("A", "A", 3),  # Mon 2026-03-02 .. Wed 2026-03-04
                task("M", "Milestone", 0),
                task("B", "B", 2),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(predecessor_id="M", successor_id="B"),
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        m = by_id["M"]
        assert m.early_start == m.early_finish == date(2026, 3, 4)
        assert m.late_start == m.late_finish == date(2026, 3, 4)
        assert m.total_float == timedelta(0)
        # B starts the day after A finishes, exactly as A -FS-> B would.
        assert by_id["B"].early_start == date(2026, 3, 5)
        assert r.critical_path == ["A", "M", "B"]

    # -- #4079 known answers: the three networks from the issue, Mon 2026-01-05 --

    def test_4079_milestone_between_two_tasks(self) -> None:
        """``A(5d) -FS-> M(0d) -FS-> B(5d)``: M on Fri 01-09, B Mon 01-12..Fri 01-16."""
        p = make_project(
            [task("A", "A", 5), task("M", "M", 0), task("B", "B", 5)],
            [
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(predecessor_id="M", successor_id="B"),
            ],
            start=date(2026, 1, 5),
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert (by_id["A"].early_start, by_id["A"].early_finish) == (
            date(2026, 1, 5),
            date(2026, 1, 9),
        )
        assert by_id["M"].early_start == by_id["M"].early_finish == date(2026, 1, 9)
        assert (by_id["B"].early_start, by_id["B"].early_finish) == (
            date(2026, 1, 12),
            date(2026, 1, 16),
        )
        assert all(t.total_float == timedelta(0) for t in by_id.values())

    def test_4079_same_network_without_the_milestone(self) -> None:
        """``A(5d) -FS-> B(5d)``: the reference the milestone network must equal."""
        p = make_project(
            [task("A", "A", 5), task("B", "B", 5)],
            [Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 1, 5),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert (by_id["B"].early_start, by_id["B"].early_finish) == (
            date(2026, 1, 12),
            date(2026, 1, 16),
        )
        assert r.project_finish == date(2026, 1, 16)

    def test_4079_leading_milestone_does_not_move_its_successor(self) -> None:
        """``M0(0d) -FS-> A(5d)``: a project-start milestone; A still starts Mon 01-05."""
        p = make_project(
            [task("M0", "Start", 0), task("A", "A", 5)],
            [Dependency(predecessor_id="M0", successor_id="A")],
            start=date(2026, 1, 5),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert by_id["M0"].early_start == by_id["M0"].early_finish == date(2026, 1, 5)
        assert (by_id["A"].early_start, by_id["A"].early_finish) == (
            date(2026, 1, 5),
            date(2026, 1, 9),
        )
        assert by_id["M0"].late_start == date(2026, 1, 5)
        assert r.critical_path == ["M0", "A"]


class TestScheduleCycleDetection:
    def test_direct_cycle_raises(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 3), task("B", "B", 3)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="A"),
            ],
        )
        with pytest.raises(CyclicDependencyError) as exc_info:
            schedule(p)
        assert "A" in exc_info.value.cycle
        assert "B" in exc_info.value.cycle

    def test_self_loop_raises(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 3)],
            dependencies=[Dependency(predecessor_id="A", successor_id="A")],
        )
        with pytest.raises(CyclicDependencyError):
            schedule(p)

    def test_three_node_cycle_raises(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 1), task("B", "B", 1), task("C", "C", 1)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
                Dependency(predecessor_id="C", successor_id="A"),
            ],
        )
        with pytest.raises(CyclicDependencyError):
            schedule(p)

    def test_unknown_task_id_raises(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 3)],
            dependencies=[Dependency(predecessor_id="A", successor_id="MISSING")],
        )
        with pytest.raises(ValueError, match="unknown task"):
            schedule(p)


# ---------------------------------------------------------------------------
# find_cycle() — public helper used by the API to validate dep creates
# before they hit the DB. Documented in ADR-0055.
# ---------------------------------------------------------------------------


class TestFindCycle:
    def test_no_cycle_returns_none(self) -> None:
        assert find_cycle([("A", "B"), ("B", "C"), ("C", "D")]).cycle is None

    def test_empty_edges_returns_none(self) -> None:
        assert find_cycle([]).cycle is None

    def test_self_loop_returned(self) -> None:
        result = find_cycle([("A", "A")]).cycle
        assert result == ["A", "A"]

    def test_two_cycle_returned_in_order(self) -> None:
        result = find_cycle([("A", "B"), ("B", "A")]).cycle
        assert result is not None
        # Cycle wraps back to start: the path must close on its first node.
        assert result[0] == result[-1]
        assert set(result) == {"A", "B"}
        assert len(result) == 3

    def test_three_cycle_returned(self) -> None:
        result = find_cycle([("A", "B"), ("B", "C"), ("C", "A")]).cycle
        assert result is not None
        assert result[0] == result[-1]
        assert set(result) == {"A", "B", "C"}
        assert len(result) == 4

    def test_diamond_dag_no_false_positive(self) -> None:
        # A → B → D and A → C → D — classic diamond, acyclic.
        edges = [("A", "B"), ("A", "C"), ("B", "D"), ("C", "D")]
        assert find_cycle(edges).cycle is None

    def test_long_chain_no_false_positive(self) -> None:
        edges = [("A", "B"), ("B", "C"), ("C", "D"), ("D", "E")]
        assert find_cycle(edges).cycle is None

    def test_cycle_through_summary_expansion(self) -> None:
        # Eng is a summary task containing leaf Validate.
        # Edge: Validate → Eng creates a logical cycle (Eng waits for Validate
        # which is one of Eng's leaves). Without expansion this would look
        # acyclic at the edge level.
        edges = [("Validate", "Eng")]
        children_map = {"Eng": ["Validate", "Implement"]}
        result = find_cycle(edges, children_map=children_map).cycle
        assert result is not None
        # After expansion the cycle is Validate → Validate (a self-loop on
        # the leaf), which find_cycle returns as ['Validate', 'Validate'].
        assert result[0] == result[-1]
        assert "Validate" in result

    def test_summary_to_summary_cycle(self) -> None:
        # Eng (containing E1) → Procurement (containing P1, P2)
        # Procurement → Eng would close a cycle through the leaves.
        edges = [("Eng", "Procurement"), ("Procurement", "Eng")]
        children_map = {"Eng": ["E1"], "Procurement": ["P1", "P2"]}
        result = find_cycle(edges, children_map=children_map).cycle
        assert result is not None
        assert result[0] == result[-1]

    def test_summary_expansion_no_false_positive_on_dag(self) -> None:
        # Eng (E1) → Procurement (P1) is a normal edge between two summaries,
        # acyclic at the leaf level (E1 → P1).
        edges = [("Eng", "Procurement")]
        children_map = {"Eng": ["E1"], "Procurement": ["P1"]}
        assert find_cycle(edges, children_map=children_map).cycle is None


class TestExpansionCap:
    """The summary→summary cross product is bounded by MAX_EXPANDED_EDGES (#357)."""

    @pytest.mark.wall_clock
    def test_wide_summary_to_summary_edge_is_rejected_fast(self) -> None:
        # A single 1,000-leaf → 1,000-leaf summary edge would fan out to 1,000,000
        # leaf tuples. Before the cap this allocated the full cross product (or
        # timed out); now the cost is checked from leaf counts and the call rejects
        # the graph without materialising a single tuple.
        import time

        pred_leaves = [f"P{i}" for i in range(1_000)]
        succ_leaves = [f"S{i}" for i in range(1_000)]
        children_map = {"PSum": pred_leaves, "SSum": succ_leaves}
        edges = [("PSum", "SSum")]

        start = time.perf_counter()
        with pytest.raises(InvalidScheduleInput, match="exceed"):
            find_cycle(edges, children_map=children_map)
        elapsed = time.perf_counter() - start
        # Enumerating 1M tuples takes seconds and allocates ~1M entries; the leaf-
        # count guard returns in well under the budget. Generous ceiling to stay
        # robust on slow CI while still proving the cross product is never built.
        assert elapsed < 1.0

    def test_just_under_cap_still_expands_and_detects(self) -> None:
        # 100 * 100 = 10,000 tuples is far below the cap, so expansion still runs
        # and a real logical cycle is detected. Pred and Succ summaries share leaf
        # "X", so PSum → SSum closes a self-loop on X after expansion.
        shared = "X"
        pred_leaves = [f"P{i}" for i in range(99)] + [shared]
        succ_leaves = [shared] + [f"S{i}" for i in range(99)]
        children_map = {"PSum": pred_leaves, "SSum": succ_leaves}
        result = find_cycle([("PSum", "SSum"), ("SSum", "PSum")], children_map=children_map).cycle
        assert result is not None
        assert result[0] == result[-1]

    def test_cap_sums_across_multiple_edges(self) -> None:
        # No single edge exceeds the cap, but their combined fan-out does. The
        # guard sums per-edge products, so the aggregate blowup is still caught.
        per_summary = MAX_EXPANDED_EDGES // 2 + 10  # two such leaf→summary edges overflow
        children_map = {"Big": [f"L{i}" for i in range(per_summary)]}
        edges = [("Big", "T1"), ("Big", "T2")]
        with pytest.raises(InvalidScheduleInput, match="exceed"):
            find_cycle(edges, children_map=children_map)


# ---------------------------------------------------------------------------
# Public-contract down-payments (#1325) — the __all__-exported helpers return
# forward-compatible wrappers and monte_carlo reserves its keyword-only slots.
# ---------------------------------------------------------------------------


class TestPublicContractDownPayments:
    def test_find_cycle_returns_cyclecheck(self) -> None:
        acyclic = find_cycle([("A", "B")])
        assert isinstance(acyclic, CycleCheck)
        assert acyclic.cycle is None
        assert not acyclic  # falsy when there is no cycle
        assert acyclic.to_dict() == {"cycle": None}

        cyclic = find_cycle([("A", "B"), ("B", "A")])
        assert isinstance(cyclic, CycleCheck)
        assert cyclic.cycle is not None
        assert cyclic  # truthy when a cycle exists
        assert cyclic.to_dict() == {"cycle": cyclic.cycle}

    def test_expand_summary_returns_wrapper_and_still_unpacks(self) -> None:
        tasks = [Task(id=x, name=x, duration=timedelta(days=1)) for x in ("a1", "a2", "b1")]
        deps = [Dependency(predecessor_id="A", successor_id="b1")]
        result = expand_summary_dependencies(tasks, deps, {"A": ["a1", "a2"]})
        assert isinstance(result, SummaryExpansion)
        # Named accessors — the forward-compatible API new fields can hang off.
        assert {t.id for t in result.tasks} == {"a1", "a2", "b1"}
        assert {(d.predecessor_id, d.successor_id) for d in result.dependencies} == {
            ("a1", "b1"),
            ("a2", "b1"),
        }
        # Backward-compatible 2-tuple unpacking is preserved.
        leaf_tasks, expanded = result
        assert leaf_tasks is result.tasks
        assert expanded is result.dependencies

    def test_monte_carlo_tuning_args_are_keyword_only(self) -> None:
        project = make_project(tasks=[Task(id="t", name="t", duration=timedelta(days=2))])
        # The `*` barrier reserves future positional slots: runs et al. are keyword-only.
        with pytest.raises(TypeError):
            monte_carlo(project, 10)  # type: ignore[misc]
        # The keyword form is unaffected.
        assert monte_carlo(project, runs=10, seed=0).runs == 10


# ---------------------------------------------------------------------------
# monte_carlo()
# ---------------------------------------------------------------------------


class TestMonteCarlo:
    def _simple_mc_project(self) -> Project:
        return make_project(
            tasks=[
                Task(
                    id="A",
                    name="A",
                    duration=timedelta(days=5),
                    optimistic_duration=timedelta(days=3),
                    most_likely_duration=timedelta(days=5),
                    pessimistic_duration=timedelta(days=10),
                ),
                Task(
                    id="B",
                    name="B",
                    duration=timedelta(days=3),
                    optimistic_duration=timedelta(days=2),
                    most_likely_duration=timedelta(days=3),
                    pessimistic_duration=timedelta(days=7),
                ),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )

    def test_returns_monte_carlo_result(self) -> None:
        r = monte_carlo(self._simple_mc_project(), runs=100, seed=42)
        assert isinstance(r, MonteCarloResult)
        assert r.runs == 100
        assert r.project_id == "test"

    def test_cyclic_project_raises(self) -> None:
        """A dependency cycle must raise CyclicDependencyError, not sample.

        monte_carlo() now detects cycles via the topological sort itself (#1526);
        this guards that the error contract — CyclicDependencyError carrying the
        offending path — survives dropping the eager _check_cycles call.
        """
        p = make_project(
            tasks=[task("A", "A", 3), task("B", "B", 3)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="A"),
            ],
        )
        with pytest.raises(CyclicDependencyError) as exc_info:
            monte_carlo(p, runs=10, seed=0)
        assert "A" in exc_info.value.cycle
        assert "B" in exc_info.value.cycle

    def test_p50_le_p80_le_p95(self) -> None:
        """Percentile ordering must always hold."""
        r = monte_carlo(self._simple_mc_project(), runs=1_000, seed=0)
        assert r.p50 <= r.p80 <= r.p95

    def _wide_spread_pert_project(self) -> Project:
        """Two independent PERT tasks with a very fat right tail (pess ≫ ml).

        The wide optimistic→pessimistic spread guarantees the finish distribution
        has genuinely distinct percentiles, so P50/P80/P95 can never collapse onto
        one another under a fixed seed — the property the strict-ordering and
        percentile-index oracles below both rely on.
        """
        return make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    optimistic_duration=timedelta(days=3),
                    most_likely_duration=timedelta(days=5),
                    pessimistic_duration=timedelta(days=30),
                ),
                task(
                    "B",
                    "B",
                    4,
                    optimistic_duration=timedelta(days=2),
                    most_likely_duration=timedelta(days=4),
                    pessimistic_duration=timedelta(days=40),
                ),
            ],
        )

    def test_percentiles_are_exact_positions_in_the_distribution(self) -> None:
        """P50/P80/P95 equal the exact hand-computed positions of the returned
        sorted distribution — the oracle no inequality/parity test can provide (#1517).

        The engine computes ``np.percentile(offsets, [50, 80, 95])`` (linear
        interpolation). With ``runs=21`` every percentile index ``(runs-1)*p/100``
        is an integer — 20*0.50=10, 20*0.80=16, 20*0.95=19 — so numpy returns the
        distribution value at that exact rank with no interpolation. Because the
        offset→date map is monotonic, the P-th percentile date equals
        ``distribution[(runs-1)*p//100]``:

            P50 → distribution[10]   P80 → distribution[16]   P95 → distribution[19]

        This is the direct oracle the audit demanded: a copy-paste that wired P80 to
        the P50 offset (``pct_offsets[0]``) would make ``r.p80 == distribution[10]``,
        failing here — whereas the old ``p50 <= p80 <= p95`` stayed green. The exact
        seed=0 dates are pinned too, so a regression in the *sampling* (not just the
        percentile wiring) is also caught.
        """
        runs = 21
        r = monte_carlo(self._wide_spread_pert_project(), runs=runs, seed=0)
        assert len(r.distribution) == runs
        i50, i80, i95 = (runs - 1) * 50 // 100, (runs - 1) * 80 // 100, (runs - 1) * 95 // 100
        assert (i50, i80, i95) == (10, 16, 19)
        # Percentile-index oracle: version-independent, and the primary guard.
        assert r.p50 == r.distribution[i50]
        assert r.p80 == r.distribution[i80]
        assert r.p95 == r.distribution[i95]
        # Pinned seed=0 snapshot (fat-tailed spread ⇒ the three are distinct dates).
        # P95 moved from 03-20 when a finish part-way into a day stopped being read
        # as the nearest day (#4697). All three moved when each task got its own
        # random stream.
        assert r.p50 == date(2026, 3, 12)
        assert r.p80 == date(2026, 3, 20)
        assert r.p95 == date(2026, 3, 31)

    def test_percentiles_are_strictly_increasing_on_wide_spread(self) -> None:
        """P95 > P80 > P50 — strict, not the ``<=`` every existing test allows (#1517).

        On a fat-tailed distribution with enough runs the three percentiles land on
        distinct finish dates, so strict ordering is deterministic under the fixed
        seed. This is the assertion that fails the instant P80 or P95 is silently
        wired to the P50 offset (they would become equal), which no monotone-with-
        equality or degenerate-deterministic test in the suite can detect.
        """
        r = monte_carlo(self._wide_spread_pert_project(), runs=2_000, seed=0)
        assert r.p95 > r.p80 > r.p50

    def test_reproducible_with_seed(self) -> None:
        p = self._simple_mc_project()
        r1 = monte_carlo(p, runs=500, seed=99)
        r2 = monte_carlo(p, runs=500, seed=99)
        assert r1.p50 == r2.p50
        assert r1.p80 == r2.p80

    def _parallel_pert_tasks(self) -> list[Task]:
        """Build several independent (parallel-root) PERT tasks.

        With no dependencies between them, the topological-sort tie-break — i.e.
        the order the seeded RNG is consumed in — is the only thing that decides
        which sampled duration lands on which task. Distinct estimate shapes make
        any reordering visible in P50/P80/P95.
        """
        return [
            task(
                "A",
                "A",
                5,
                optimistic_duration=timedelta(days=3),
                most_likely_duration=timedelta(days=5),
                pessimistic_duration=timedelta(days=12),
            ),
            task(
                "B",
                "B",
                4,
                optimistic_duration=timedelta(days=2),
                most_likely_duration=timedelta(days=4),
                pessimistic_duration=timedelta(days=20),
            ),
            task(
                "C",
                "C",
                6,
                optimistic_duration=timedelta(days=4),
                most_likely_duration=timedelta(days=6),
                pessimistic_duration=timedelta(days=9),
            ),
            task(
                "D",
                "D",
                3,
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=3),
                pessimistic_duration=timedelta(days=15),
            ),
        ]

    def test_seeded_percentiles_identical_across_runs(self) -> None:
        """Two seeded runs of the same project yield identical P50/P80/P95 (#774).

        Guards the seeded-reproducibility contract on all three percentiles, not
        just P50/P80 (the pre-existing test_reproducible_with_seed checked two).
        """
        p = make_project(self._parallel_pert_tasks())
        r1 = monte_carlo(p, runs=800, seed=7)
        r2 = monte_carlo(p, runs=800, seed=7)
        assert (r1.p50, r1.p80, r1.p95) == (r2.p50, r2.p80, r2.p95)

    def test_seeded_percentiles_independent_of_task_order(self) -> None:
        """Seeded P50/P80/P95 must not depend on task insertion order (#774).

        The RNG is consumed in lexicographic topological order keyed on the
        stable task id, so durations are bound to task ids — not to column
        position. Shuffling the task (and dependency) insertion order must leave
        the seeded percentiles unchanged. With an order-dependent topological sort the
        tie-break could follow insertion order and silently shift the result.
        """
        tasks = self._parallel_pert_tasks()
        forward = make_project(list(tasks))
        reversed_order = make_project(list(reversed(tasks)))
        r_forward = monte_carlo(forward, runs=800, seed=7)
        r_reversed = monte_carlo(reversed_order, runs=800, seed=7)
        assert (r_forward.p50, r_forward.p80, r_forward.p95) == (
            r_reversed.p50,
            r_reversed.p80,
            r_reversed.p95,
        )

    def test_distribution_length_matches_runs(self) -> None:
        r = monte_carlo(self._simple_mc_project(), runs=200, seed=1)
        assert len(r.distribution) == 200

    def test_distribution_is_sorted(self) -> None:
        r = monte_carlo(self._simple_mc_project(), runs=200, seed=2)
        assert r.distribution == sorted(r.distribution)

    def test_deterministic_fallback_when_no_estimates(self) -> None:
        """Without PERT estimates, all runs produce the same result as CPM."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        r = monte_carlo(p, runs=100, seed=0)
        # All runs identical → P50 = P80 = P95
        assert r.p50 == r.p80 == r.p95

    @pytest.mark.wall_clock
    def test_performance_10k_runs_200_tasks(self) -> None:
        """10 000 runs on a 200-task chain must complete in under 5 seconds."""
        import time

        tasks = [task(str(i), f"Task {i}", 3) for i in range(200)]
        deps = [Dependency(predecessor_id=str(i), successor_id=str(i + 1)) for i in range(199)]
        for t in tasks:
            t.optimistic_duration = timedelta(days=2)
            t.most_likely_duration = timedelta(days=3)
            t.pessimistic_duration = timedelta(days=5)
        p = make_project(tasks, deps)

        start = time.perf_counter()
        monte_carlo(p, runs=10_000, seed=0)
        elapsed = time.perf_counter() - start
        assert elapsed < 5.0, f"Monte Carlo too slow: {elapsed:.2f}s"

    def test_cap_exceeded_by_runs(self) -> None:
        """Requesting more runs than max_runs raises SimulationCapExceeded."""
        with pytest.raises(SimulationCapExceeded, match="max_runs=1000"):
            monte_carlo(self._simple_mc_project(), runs=1_001, max_runs=1_000)

    def test_cap_exceeded_by_task_count(self) -> None:
        """Projects with more tasks than max_tasks raises SimulationCapExceeded."""
        tasks = [task(str(i), f"Task {i}", 1) for i in range(3)]
        p = make_project(tasks, [])
        with pytest.raises(SimulationCapExceeded, match="max_tasks=2"):
            monte_carlo(p, runs=10, max_tasks=2)

    def test_cap_disabled_when_none(self) -> None:
        """Explicit max_runs=None and max_tasks=None disables both caps."""
        tasks = [task(str(i), f"Task {i}", 1) for i in range(3)]
        p = make_project(tasks, [])
        result = monte_carlo(p, runs=2_000, seed=0, max_runs=None, max_tasks=None)
        assert result.runs == 2_000

    def test_default_imposes_no_cap(self) -> None:
        """With no caps passed, the library default (None) imposes no cap, so the
        documented ``monte_carlo(project, runs=10_000)`` example runs as written
        (#1341). The protective cap is the embedding API layer's job, not the
        library's."""
        # The exact docstring example: 10 000 runs, no max_runs argument.
        small = make_project([task(str(i), f"Task {i}", 1) for i in range(3)], [])
        result = monte_carlo(small, runs=10_000, seed=0)
        assert result.runs == 10_000
        # The task cap is likewise off by default: a project larger than the old
        # default max_tasks=500 simulates without raising.
        big = [task(str(i), f"Task {i}", 1) for i in range(600)]
        assert monte_carlo(make_project(big, []), runs=1, seed=0).runs == 1

    def test_cap_exceeded_message_is_tier_neutral(self) -> None:
        """As a standalone Apache-2.0 library, the cap message must not reference
        any TruePPM tier — only the configurable ``max_runs`` knob."""
        with pytest.raises(SimulationCapExceeded) as exc_info:
            monte_carlo(self._simple_mc_project(), runs=1_001, max_runs=1_000)
        msg = str(exc_info.value)
        # Actionable: names the parameter the caller can raise.
        assert "max_runs" in msg
        # No tier/commercial wording leaks into the public package surface.
        for forbidden in ("tier", "OSS", "Team", "Enterprise", "Upgrade"):
            assert forbidden not in msg, f"tier wording leaked: {forbidden!r}"

    def test_no_tasks_raises(self) -> None:
        with pytest.raises(ValueError, match="at least one task"):
            monte_carlo(make_project([]), runs=10)

    def test_result_serialisable(self) -> None:
        r = monte_carlo(self._simple_mc_project(), runs=50, seed=0)
        d = r.to_dict()
        assert "p50" in d
        assert "p80" in d
        assert "p95" in d
        assert len(d["distribution"]) == 50

    def test_cyclic_dependency_raises(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 3), task("B", "B", 3)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="A"),
            ],
        )
        with pytest.raises(CyclicDependencyError):
            monte_carlo(p, runs=10)

    def test_deterministic_fallback_date_matches_cpm(self) -> None:
        """Without PERT estimates, MC P50/P80/P95 must equal CPM project_finish exactly."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_lag_units_consistent_with_cpm(self) -> None:
        """MC with degenerate PERT and FS lag=7 calendar days matches CPM finish exactly."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B", lag=timedelta(days=7))],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_fs_weekend_lag_matches_cpm(self) -> None:
        """A 1-calendar-day FS lag off a Friday finish snaps Sat→Mon in CPM, adding
        zero working days; MC must agree per run instead of adding a fixed
        reference-based working-day offset (#824). A: Mon→Fri 6-Mar; B starts
        Mon 9-Mar in both engines."""
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B", lag=timedelta(days=1))],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_ss_weekend_lag_matches_cpm(self) -> None:
        """SS lag=3 off a Friday start (X→A lands A on Fri 6-Mar) snaps to Mon in
        CPM; MC must convert the lag against A's actual Friday start, not the
        project-start reference (#824). The X→A FS chain (rather than a
        planned_start pin) is what lands A on a Friday."""
        p = make_project(
            tasks=[task("X", "X", 4), task("A", "A", 1), task("B", "B", 5)],
            dependencies=[
                Dependency(predecessor_id="X", successor_id="A", dep_type=DependencyType.FS),
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=3),
                ),
            ],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_sf_lag_matches_cpm(self) -> None:
        """SF lag must finish a working day in step with CPM, not one day early.

        SF means the successor's *finish* clears the predecessor's *start* + lag.
        T0 starts Mon 2-Mar; +5 calendar days snaps Sat→Mon 9-Mar, so T1 must
        finish Mon 9-Mar and drives the project finish. Before #824 MC dropped the
        inclusive→exclusive +1 the FF branch already had and finished T1 on Fri
        6-Mar — one working day early. MC must now equal CPM exactly.
        """
        p = make_project(
            tasks=[task("T0", "T0", 2), task("T1", "T1", 2)],
            dependencies=[
                Dependency(
                    predecessor_id="T0",
                    successor_id="T1",
                    dep_type=DependencyType.SF,
                    lag=timedelta(days=5),
                ),
            ],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_sf_lag_free_matches_cpm(self) -> None:
        """A lag-free SF carries the same +1 — observable here through a downstream task.

        SF with lag 0 forces T1.finish >= P.start. P is pushed to Mon 9-Mar by the
        A→P FS chain, so T1 finishes Mon 9-Mar; its FS successor Z then starts Tue
        10-Mar, which drives the project finish. With the pre-#824 off-by-one T1
        finished Fri 6-Mar and Z started Mon 9-Mar — a full working day early. The
        predecessor alone never exposes this (P.finish >= P.start = T1.finish), so
        the downstream Z is what makes the lag-free SF correction visible.
        """
        p = make_project(
            tasks=[
                task("A", "A", 5),
                task("P", "P", 1),
                task("T1", "T1", 2),
                task("Z", "Z", 1),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="P", dep_type=DependencyType.FS),
                Dependency(predecessor_id="P", successor_id="T1", dep_type=DependencyType.SF),
                Dependency(predecessor_id="T1", successor_id="Z", dep_type=DependencyType.FS),
            ],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_ff_lag_matches_cpm(self) -> None:
        """FF lag parity guard — FF was already correct; lock it against regression.

        FF means the successor's finish clears the predecessor's finish + lag. T0
        finishes Tue 3-Mar; +5 calendar days snaps to Mon 9-Mar, so T1 finishes
        Mon 9-Mar and drives the project finish. MC must equal CPM.
        """
        p = make_project(
            tasks=[task("T0", "T0", 2), task("T1", "T1", 2)],
            dependencies=[
                Dependency(
                    predecessor_id="T0",
                    successor_id="T1",
                    dep_type=DependencyType.FF,
                    lag=timedelta(days=5),
                ),
            ],
        )
        cpm_result = schedule(p)
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert mc_result.p50 == mc_result.p80 == mc_result.p95 == cpm_result.project_finish

    def test_mc_completed_weekend_actual_finish_matches_cpm(self) -> None:
        """A completed task whose actual_finish falls on a non-working day must
        report the same project finish in MC as in CPM (#1929, closes #1830).

        schedule() keeps a recorded actual_finish VERBATIM (ADR-0136 "actuals are
        truth"), so a task finishing Sat 2026-04-11 makes the project end Saturday.
        MC previously snapped that finish to the previous working day (Fri 04-10)
        via the working-day offset index and reported the project a day early. The
        two engines must now agree exactly.
        """
        p = make_project(
            tasks=[
                task(
                    "T",
                    "T",
                    3,
                    actual_start=date(2026, 4, 6),  # Monday
                    actual_finish=date(2026, 4, 11),  # Saturday (non-working)
                )
            ],
            start=date(2026, 4, 6),  # Monday
        )
        cpm_result = schedule(p)
        assert cpm_result.project_finish == date(2026, 4, 11)  # Saturday, verbatim
        mc_result = monte_carlo(p, runs=100, seed=0)
        assert (
            mc_result.p50
            == mc_result.p80
            == mc_result.p95
            == cpm_result.project_finish
            == date(2026, 4, 11)
        )


# ---------------------------------------------------------------------------
# schedule() — parallel roots
# ---------------------------------------------------------------------------


class TestScheduleParallelRoots:
    def test_project_start_is_min_across_parallel_roots(self) -> None:
        """project_start = min(early_start) — not topo_order[0] — when roots are parallel."""
        # R1 has planned_start pinned to Mar 9; R2 floats to project start (Mar 2).
        # Whichever root topo_sort picks first, project_start must be Mar 2.
        p = make_project(
            tasks=[
                task("R1", "R1", 3, planned_start=date(2026, 3, 9)),
                task("R2", "R2", 3),
            ],
        )
        r = schedule(p)
        assert r.project_start == date(2026, 3, 2)


class TestScheduleResultOwnsItsSequences:
    """ScheduleResult defensively copies its list containers on construction (#826)."""

    def test_mutating_input_lists_does_not_affect_result(self) -> None:
        tasks = [Task(id="t-1", name="A", duration=timedelta(days=1))]
        cp = ["t-1"]
        result = ScheduleResult(
            project_id="p-1",
            project_start=date(2026, 1, 1),
            project_finish=date(2026, 1, 1),
            tasks=tasks,
            critical_path=cp,
        )
        tasks.append(Task(id="t-2", name="B", duration=timedelta(days=1)))
        cp.append("t-2")
        assert len(result.tasks) == 1
        assert result.critical_path == ["t-1"]


# ---------------------------------------------------------------------------
# monte_carlo() — zero-duration milestone parity with schedule() (#1066)
# ---------------------------------------------------------------------------


class TestMonteCarloMilestoneParity:
    """MC must agree with CPM on zero-duration milestones.

    The MC forward pass models finish as an exclusive working-day offset
    (EF = ES + duration), which collapsed a milestone's EF onto its ES: FS
    successors started a working day early, lag conversion anchored on the day
    *before* the milestone, and a terminal milestone's completion converted one
    day early. #1066 restored parity by giving milestones a one-day floor in MC,
    matching the CPM convention of the time — which itself was wrong: every
    milestone delayed its successors by a working day. #4079 fixed CPM to treat a
    milestone as an instant and replaced the floor with per-run instant-kind
    tracking in MC; these parity tests are unchanged and still hold.
    """

    def _assert_parity(self, p: Project) -> None:
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p80 == mc.p95 == cpm.project_finish

    def test_milestone_mid_chain(self) -> None:
        """A(3d) → M(0d) → B(2d): MC finish must equal CPM's 2026-03-09."""
        p = make_project(
            tasks=[task("A", "A", 3), task("M", "M", 0), task("B", "B", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(predecessor_id="M", successor_id="B"),
            ],
        )
        self._assert_parity(p)

    def test_terminal_milestone(self) -> None:
        """A terminal milestone's completion date converted one day early pre-fix."""
        p = make_project(
            tasks=[task("A", "A", 3), task("M", "M", 0)],
            dependencies=[Dependency(predecessor_id="A", successor_id="M")],
        )
        self._assert_parity(p)

    def test_milestone_at_project_start(self) -> None:
        p = make_project(
            tasks=[task("M", "M", 0), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="M", successor_id="B")],
        )
        self._assert_parity(p)

    def test_fs_lag_out_of_a_milestone_anchors_on_the_milestone_day(self) -> None:
        """Pre-fix the lag delta indexed wd_index[k-1] — the day *before* the
        milestone — so divergence could be in either direction."""
        p = make_project(
            tasks=[task("A", "A", 3), task("M", "M", 0), task("B", "B", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(predecessor_id="M", successor_id="B", lag=timedelta(days=1)),
            ],
        )
        self._assert_parity(p)

    def test_ff_out_of_a_milestone(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 3), task("M", "M", 0), task("B", "B", 4)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(
                    predecessor_id="M",
                    successor_id="B",
                    dep_type=DependencyType.FF,
                    lag=timedelta(days=2),
                ),
            ],
        )
        self._assert_parity(p)

    def test_milestone_with_ef_constraint(self) -> None:
        """A milestone pushed by an FF predecessor sits wholly on the constraint day."""
        p = make_project(
            tasks=[task("A", "A", 4), task("M", "M", 0), task("B", "B", 1)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M", dep_type=DependencyType.FF),
                Dependency(predecessor_id="M", successor_id="B"),
            ],
        )
        self._assert_parity(p)

    def test_randomized_parity_fuzz_with_milestones(self) -> None:
        """Bounded differential fuzz: deterministic-duration MC == CPM, with
        zero-duration tasks, every dependency type, ±lags, and calendar
        exceptions in the mix. Seeded → reproducible. The 24/400 pre-fix
        failures were all zero-duration cases (#1066)."""
        import random

        rnd = random.Random(20260610)
        dep_types = list(DependencyType)
        for _ in range(60):
            n = rnd.randint(2, 8)
            tasks = [task(f"T{i}", f"T{i}", rnd.choice([0, 1, 1, 2, 3, 5, 8])) for i in range(n)]
            deps = []
            for i in range(n):
                for j in range(i + 1, n):
                    if rnd.random() < 0.35:
                        deps.append(
                            Dependency(
                                predecessor_id=f"T{i}",
                                successor_id=f"T{j}",
                                dep_type=rnd.choice(dep_types),
                                lag=timedelta(days=rnd.choice([-3, -1, 0, 0, 0, 1, 2, 5])),
                            )
                        )
            cal = Calendar(
                exceptions=[DateRange(start=date(2026, 3, 11), end=date(2026, 3, 12))]
                if rnd.random() < 0.5
                else []
            )
            p = make_project(tasks, deps, calendar=cal)
            cpm = schedule(p)
            mc = monte_carlo(p, runs=8, seed=0)
            dep_repr = [
                (d.predecessor_id, d.successor_id, d.dep_type.value, d.lag.days) for d in deps
            ]
            assert mc.p50 == mc.p95 == cpm.project_finish, (
                f"MC/CPM divergence: CPM={cpm.project_finish} MC={mc.p50} "
                f"deps={dep_repr} durations={[t.duration.days for t in tasks]}"
            )


# ---------------------------------------------------------------------------
# monte_carlo() — planned_start (SNET) parity with schedule() (#1068)
# ---------------------------------------------------------------------------


class TestMonteCarloPlannedStart:
    """MC honors planned_start as the same SNET floor the deterministic pass applies.

    Pre-fix the MC forward pass floored every task at project start, so the P50
    of a project with a pinned task could predate the deterministic early
    finish by months (#1068).
    """

    def test_pinned_task_matches_cpm(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 2, planned_start=date(2026, 6, 1))],
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p95 == cpm.project_finish == date(2026, 6, 2)

    def test_pin_cascades_through_chain(self) -> None:
        p = make_project(
            tasks=[
                task("A", "A", 3, planned_start=date(2026, 3, 16)),
                task("B", "B", 2),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p95 == cpm.project_finish

    def test_pin_before_project_start_is_ignored(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 3, planned_start=date(2026, 2, 2))],
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p95 == cpm.project_finish == date(2026, 3, 4)

    def test_weekend_pin_snaps_to_next_working_day(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 2, planned_start=date(2026, 3, 7))],  # Saturday
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p95 == cpm.project_finish == date(2026, 3, 10)

    def test_pin_beyond_span_cap_rejected(self) -> None:
        """A pin in year 9999 must not drive a multi-million-entry index build."""
        from trueppm_scheduler import InvalidScheduleInput

        p = make_project(
            tasks=[task("A", "A", 1, planned_start=date(9999, 1, 1))],
        )
        with pytest.raises(InvalidScheduleInput, match="planned_start"):
            monte_carlo(p, runs=10, seed=0)
        with pytest.raises(InvalidScheduleInput, match="planned_start"):
            schedule(p)


class TestMonteCarloActualStartFloor:
    """MC floors in-progress work at its recorded ``actual_start`` (#2833).

    ``schedule()`` has floored an in-progress task at its actual start since
    #2621 (ADR-0132 §2), but ``_mc_es_floors`` merged only the SNET pin and the
    data date. Every percentile was therefore computed against an early window
    the deterministic pass had already rejected, and P95 could land *before* the
    plain CPM finish — a risk tool under-reporting risk.
    """

    @staticmethod
    def _in_progress_project(actual_start: date, *, pct: float = 50.0) -> Project:
        """One 20-day task, half done, started later than the data date."""
        p = make_project(
            tasks=[task("A", "A", 20, actual_start=actual_start, percent_complete=pct)],
            start=date(2026, 7, 1),
        )
        p.status_date = date(2026, 7, 31)
        return p

    def test_p95_not_before_cpm_finish(self) -> None:
        """The reported repro: data date 31-Jul, actually started 10-Aug at 50%.

        Pre-fix ``schedule()`` finished 21-Aug while every percentile came back
        13-Aug — six working days of risk silently erased.
        """
        p = self._in_progress_project(date(2026, 8, 10))
        cpm = schedule(p)
        mc = monte_carlo(p, runs=200, seed=7)
        assert cpm.project_finish == date(2026, 8, 21)
        assert mc.p95 >= cpm.project_finish
        # No duration uncertainty, so the simulation collapses onto CPM exactly.
        assert mc.p50 == mc.p80 == mc.p95 == cpm.project_finish

    def test_actual_start_floor_beats_snet_pin_and_data_date(self) -> None:
        """The floor is a three-way maximum, and the actual start is the latest leg.

        Both other floors are set *earlier* than the actual start here, so only a
        helper that merges all three lands on the deterministic answer.
        """
        p = self._in_progress_project(date(2026, 8, 10))
        p.tasks[0].planned_start = date(2026, 7, 20)  # SNET, earlier than the actual
        cpm = schedule(p)
        mc = monte_carlo(p, runs=100, seed=3)
        assert cpm.tasks[0].early_start == date(2026, 8, 10)
        assert mc.p50 == cpm.project_finish

    @pytest.mark.parametrize("actual", [date(2026, 8, 15), date(2026, 8, 16)])
    def test_non_working_actual_rounds_toward_more_risk(self, actual: date) -> None:
        """A weekend actual can only push MC *later* than CPM, never earlier.

        ``schedule()`` works in scalar dates and honors a weekend actual verbatim;
        the MC working-day index holds working days only, so the date has no
        offset and a neighbour has to stand in. The offset below would read the
        start a working day early and walk SS/SF successors — and a task whose
        remaining work fits in its start day — back before work demonstrably
        began, which is exactly the under-reporting #2833 was. So it snaps
        forward — late, never early. (#4175 since resolves the SS and milestone
        readers from the verbatim date, so a deterministic project is now exact.)
        """
        p = self._in_progress_project(actual)
        cpm = schedule(p)
        mc = monte_carlo(p, runs=100, seed=1)
        assert mc.p50 == mc.p95 >= cpm.project_finish
        # Bounded: the stand-in is the adjacent working day, not an open-ended pad.
        assert (mc.p95 - cpm.project_finish).days <= 3

    def test_actual_start_before_project_start_is_ignored(self) -> None:
        """An actual at or before project start floors nothing — project start already does."""
        p = make_project(
            tasks=[task("A", "A", 4, actual_start=date(2026, 2, 2), percent_complete=25.0)],
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p95 == cpm.project_finish

    def test_floor_cascades_to_successors(self) -> None:
        """A late actual on a predecessor pushes its FS successor in MC too."""
        p = make_project(
            tasks=[
                task("A", "A", 6, actual_start=date(2026, 3, 16), percent_complete=50.0),
                task("B", "B", 3),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=100, seed=5)
        assert cpm.tasks[0].early_start == date(2026, 3, 16)
        assert mc.p50 == cpm.project_finish

    def test_completed_task_actual_start_does_not_double_floor(self) -> None:
        """A complete task is pinned out of network logic and never reads this floor.

        ``_completed_dates`` already resolves its verbatim window at FULL duration
        (ADR-0136); adding the remaining-work floor on top would contradict it.
        """
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 16),
                    actual_finish=date(2026, 3, 20),
                    percent_complete=100.0,
                ),
            ],
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert cpm.project_finish == date(2026, 3, 20)
        assert mc.p50 == mc.p95 == cpm.project_finish


class TestMonteCarloDurationFloor:
    """Sampled durations are floored at ``Task.duration`` (#3765).

    ``schedule()`` lays a task out at ``Task.duration``; ``monte_carlo()`` replaced
    that with a sample from the three-point estimate and never looked at
    ``Task.duration`` again. A triple below the planned duration therefore forecast a
    finish the deterministic pass had already ruled infeasible — the same
    under-reporting as #2833, reached through a different input.
    """

    def test_triple_below_duration_no_longer_precedes_cpm(self) -> None:
        """The issue's own repro: a 20-day task estimated at (1, 2, 3) days.

        Before the floor this returned P50/P80/P95 of 2026-04-02 / 04-02 / 04-03
        against a CPM finish of 2026-04-28 — P95 landing 25 days *before* the
        earliest feasible date.
        """
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    20,
                    optimistic_duration=timedelta(days=1),
                    most_likely_duration=timedelta(days=2),
                    pessimistic_duration=timedelta(days=3),
                )
            ],
            start=date(2026, 4, 1),
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=2000, seed=1)
        assert cpm.project_finish == date(2026, 4, 28)
        assert mc.p50 >= cpm.project_finish
        assert mc.p95 >= cpm.project_finish
        # Every sample is clamped to the plan, so the whole distribution collapses
        # onto the CPM date rather than merely clearing it.
        assert mc.p50 == mc.p95 == cpm.project_finish

    def test_ordered_triple_bracketing_the_duration_is_not_enough(self) -> None:
        """Bracketing is why the floor is not a validation rule (#3765).

        ``(1, 1, 20)`` satisfies ``optimistic <= duration <= pessimistic`` for a
        20-day task, so a guard requiring the triple to bracket the duration accepts
        it — and the PERT-Beta mass piles onto ``most_likely``, putting P95 ~13
        working days before the CPM finish. Only a comparison against ``duration``
        itself binds the two passes.
        """
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    20,
                    optimistic_duration=timedelta(days=1),
                    most_likely_duration=timedelta(days=1),
                    pessimistic_duration=timedelta(days=20),
                )
            ],
            start=date(2026, 4, 1),
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=2000, seed=7)
        assert mc.p50 >= cpm.project_finish
        assert mc.p95 >= cpm.project_finish

    def test_triple_above_duration_still_expresses_risk(self) -> None:
        """The floor is one-way — the risk premium above the plan is untouched."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    optimistic_duration=timedelta(days=5),
                    most_likely_duration=timedelta(days=10),
                    pessimistic_duration=timedelta(days=30),
                )
            ],
            start=date(2026, 4, 1),
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=2000, seed=3)
        assert mc.p50 > cpm.project_finish
        assert mc.p95 > mc.p50

    def test_velocity_sample_below_duration_is_floored_too(self) -> None:
        """The velocity path takes the same floor — it is the other sampled path.

        A SCRUM task whose throughput distribution burns its points down faster than
        its planned duration produced the identical inversion; scoping the floor to
        the PERT branch would have left half the defect standing.
        """
        p = make_project(
            tasks=[
                task("A", "A", 30, delivery_mode=DeliveryMode.SCRUM, story_points=5),
            ],
            start=date(2026, 4, 1),
        )
        p.velocity_samples = [20.0, 25.0, 30.0]
        p.sprint_length_days = 10
        cpm = schedule(p)
        mc = monte_carlo(p, runs=500, seed=3)
        assert mc.p50 >= cpm.project_finish
        assert mc.p95 >= cpm.project_finish

    def test_in_progress_task_floors_on_remaining_work(self) -> None:
        """The floor is applied to the full sampled duration, before the elapsed cut.

        ``_mc_effective_duration`` subtracts the elapsed portion of an in-progress
        task using the same integer rule ``_effective_duration_days`` applies to
        ``duration``, so flooring the sampled value at the full ``duration`` floors
        the *remaining* work by exactly the same amount — the simulation must land on
        the CPM finish, not past it.
        """
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    20,
                    percent_complete=50.0,
                    optimistic_duration=timedelta(days=1),
                    most_likely_duration=timedelta(days=2),
                    pessimistic_duration=timedelta(days=3),
                )
            ],
            start=date(2026, 4, 1),
        )
        cpm = schedule(p)
        mc = monte_carlo(p, runs=500, seed=5)
        assert mc.p50 == mc.p95 == cpm.project_finish

    def test_sensitivity_index_stays_within_the_documented_zero_to_one(self) -> None:
        """The floor must not push the tornado index out of its published range (#3765).

        ``_duration_sensitivity`` computes a Spearman correlation as a raw
        dot-product ratio. That cannot leave [-1, 1] mathematically, but it rounds
        past it when the two centred rank vectors are collinear — and flooring is
        what makes them collinear: a floored column collapses onto a single tied
        value, ranks to a near-constant vector, and correlates with the finish at
        exactly +-1 in exact arithmetic. Measured over 800 entries on these seeds:
        0 above 1.0 before the floor landed, 105 after, before the clamp.

        This is not cosmetic. The API serializes ``index`` through a bare
        ``FloatField`` with no ``max_value``, so a 1.0000000000000002 reaches real
        clients and breaks the 0..1 range that ADR-0140 and the public docstring
        both state. The endpoint runs unseeded, so it is not reproducible on demand
        either — exactly the shape that reads as an unexplained flake.
        """
        worst = 0.0
        for seed in range(120):
            p = make_project(
                tasks=[
                    task(
                        "A",
                        "A",
                        5,
                        optimistic_duration=timedelta(days=1),
                        most_likely_duration=timedelta(days=4),
                        pessimistic_duration=timedelta(days=9),
                    ),
                    task(
                        "B",
                        "B",
                        3,
                        optimistic_duration=timedelta(days=2),
                        most_likely_duration=timedelta(days=3),
                        pessimistic_duration=timedelta(days=4),
                    ),
                ],
                start=date(2026, 4, 1),
            )
            for s in monte_carlo(p, runs=200, seed=seed).sensitivity:
                assert 0.0 <= s.index <= 1.0, f"seed {seed}: index {s.index!r} outside 0..1"
                worst = max(worst, s.index)
        # The collinear case really is reached on this input — without it the
        # assertion above would pass vacuously on a range that never approaches 1.
        assert worst == 1.0, f"expected a perfectly-correlated column; max was {worst!r}"

    def test_ff_network_is_not_monotone_in_duration(self) -> None:
        """Why the floor cannot promise a finish-level bound on every network (#3806).

        An FF edge pins a task's finish, so its start is placed back from there and a
        LONGER task starts EARLIER — which an SS successor keyed on that start
        inherits. This is ``schedule()`` alone, no simulation involved: raising every
        duration moves the deterministic finish *back*. Pinned here so the
        non-monotonicity is a recorded property rather than a surprise the next time
        someone asserts the finish-level binding unconditionally. It is the decided
        convention (#3806: keep MS Project's right-aligned placement), so a change
        that makes this test fail is a semantics change for both engines.
        """

        def _finish(t2_days: int) -> date:
            p = make_project(
                tasks=[
                    task("t0", "t0", 37),
                    task("t2", "t2", t2_days),
                    task("t4", "t4", 34),
                ],
                dependencies=[
                    Dependency(predecessor_id="t0", successor_id="t2", dep_type=DependencyType.FF),
                    Dependency(
                        predecessor_id="t2",
                        successor_id="t4",
                        dep_type=DependencyType.SS,
                        lag=timedelta(days=5),
                    ),
                ],
                start=date(2026, 4, 1),
            )
            return schedule(p).project_finish

        assert _finish(39) < _finish(3)


class TestMcEsFloorsUnit:
    """Direct unit coverage of ``_mc_es_floors`` — the helper that lost the floor."""

    @staticmethod
    def _floors(p: Project) -> dict[str, float]:
        """Build the helper's per-calendar index arguments the way ``monte_carlo`` does."""
        from trueppm_scheduler.engine import _build_working_day_index, _mc_es_floors

        task_map = {t.id: t for t in p.tasks}
        cal_of = {t.id: p.calendar for t in p.tasks}
        cal_key_of = {t.id: id(p.calendar) for t in p.tasks}
        index = _build_working_day_index(p.start_date, p.calendar, 400)
        wd_index_by_cal = {id(p.calendar): index}
        offset_of_by_cal = {id(p.calendar): {d: i for i, d in enumerate(index)}}
        return _mc_es_floors(p, task_map, cal_of, cal_key_of, offset_of_by_cal, wd_index_by_cal)

    def test_actual_start_wins_over_snet_and_data_date(self) -> None:
        """An actual later than both the SNET pin and the data date sets the floor."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    10,
                    planned_start=date(2026, 3, 9),  # SNET, one week in
                    actual_start=date(2026, 3, 23),  # three weeks in — the latest
                    percent_complete=30.0,
                ),
            ],
        )
        p.status_date = date(2026, 3, 16)  # data date, two weeks in
        index = _build_index(p)
        # 2-Mar is offset 0, so 23-Mar (three working weeks later) is offset 15.
        assert index[15] == date(2026, 3, 23)
        assert self._floors(p) == {"A": 15.0}

    def test_data_date_still_wins_when_it_is_later(self) -> None:
        """The actual start is additional to the other floors, not a replacement."""
        p = make_project(
            tasks=[task("A", "A", 10, actual_start=date(2026, 3, 9), percent_complete=30.0)],
        )
        p.status_date = date(2026, 3, 23)
        assert self._floors(p) == {"A": 15.0}

    def test_non_working_actual_snaps_to_the_next_working_day(self) -> None:
        """A Saturday actual encodes as the following Monday's offset.

        The index holds working days only, so the weekend date has no offset of
        its own and a neighbour stands in. It is the one *after*, deliberately:
        the offset below is earlier than the day work began, and reporting a
        forecast earlier than the deterministic pass is the failure #2833 was.
        """
        p = make_project(
            tasks=[task("A", "A", 6, actual_start=date(2026, 3, 21), percent_complete=50.0)],
        )
        index = _build_index(p)
        assert index[15] == date(2026, 3, 23)  # the Monday after
        assert self._floors(p) == {"A": 15.0}

    def test_complete_task_takes_no_actual_start_floor(self) -> None:
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 23),
                    actual_finish=date(2026, 3, 27),
                    percent_complete=100.0,
                ),
            ],
        )
        assert self._floors(p) == {}


def _build_index(p: Project) -> list[date]:
    """The working-day index ``TestMcEsFloorsUnit`` asserts offsets against."""
    from trueppm_scheduler.engine import _build_working_day_index

    return _build_working_day_index(p.start_date, p.calendar, 400)


# ---------------------------------------------------------------------------
# Progress-aware forecasting (ADR-0132)
# ---------------------------------------------------------------------------


class TestProgressAware:
    """schedule() and monte_carlo() honor completion, remaining work, and the
    data date — they no longer forecast a project as if starting from scratch."""

    def test_completed_task_pins_successor_to_actual_finish(self) -> None:
        """A completed predecessor anchors its FS successor to its *actual*
        finish, not its planned schedule."""
        # A planned 5d (would finish 6-Mar) but actually ran long, finishing
        # 20-Mar. B must start after the actual finish, not the planned one.
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 20),  # Friday
                    percent_complete=100.0,
                ),
                task("B", "B", 3),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 23)  # Monday
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}

        # A is pinned to its actuals (not re-scheduled to 2-Mar..6-Mar).
        assert by_id["A"].early_start == date(2026, 3, 2)
        assert by_id["A"].early_finish == date(2026, 3, 20)
        assert by_id["A"].total_float == timedelta(0)  # done => no slack
        # B starts the working day after A's actual finish.
        assert by_id["B"].early_start == date(2026, 3, 23)  # Monday
        assert by_id["B"].early_finish == date(2026, 3, 25)  # Wed
        assert r.project_finish == date(2026, 3, 25)

    def test_in_progress_task_uses_remaining_duration_from_data_date(self) -> None:
        """A 10d task that is 60% done has 4 working days left, laid forward from
        the data date — not 10 days from project start."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    10,
                    actual_start=date(2026, 3, 2),
                    percent_complete=60.0,
                ),
            ],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 16)  # Monday, two weeks in
        r = schedule(p)
        t = r.tasks[0]
        # 4 remaining days from 16-Mar: Mon16, Tue17, Wed18, Thu19.
        assert t.early_start == date(2026, 3, 16)
        assert t.early_finish == date(2026, 3, 19)
        assert r.project_finish == date(2026, 3, 19)

    def test_actual_start_floors_early_start_past_predecessor(self) -> None:
        """ADR-0132 §2 / #2621: an in-progress task's early_start floors at
        max(actual_start, predecessor constraints) — work already underway
        stays where it actually started, even when the predecessor finished
        (and would otherwise release the successor) earlier than that."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    2,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 3),
                    percent_complete=100.0,
                ),
                # B's predecessor constraint (A finishes 3-Mar) would release it
                # 4-Mar, but B actually started 10-Mar — a week after that.
                task("B", "B", 4, actual_start=date(2026, 3, 10), percent_complete=50.0),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert by_id["B"].early_start == date(2026, 3, 10)
        # 50% of a 4d task leaves 2 remaining working days: Tue10, Wed11.
        assert by_id["B"].early_finish == date(2026, 3, 11)

    def test_actual_start_floors_early_start_past_status_date(self) -> None:
        """The actual_start floor is additional to, not a replacement for, the
        status-date floor — the later of the two wins."""
        p = make_project(
            tasks=[
                task("A", "A", 6, actual_start=date(2026, 3, 12), percent_complete=40.0),
            ],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 9)  # earlier than actual_start
        r = schedule(p)
        t = r.tasks[0]
        assert t.early_start == date(2026, 3, 12)

    def test_actual_start_does_not_drift_across_progress_updates(self) -> None:
        """Regression (#2621): a progress-only update (percent_complete alone
        changes) must never pull an in-progress task's early_start earlier than
        its actual_start, and must never move it at all — the floor is on the
        *start*, so only the remaining-duration window shrinks.

        Before the fix, ``actual_start`` played no part in the in-progress ES
        constraints, so ``early_start`` tracked the calendar/predecessor floor
        alone and drifted independently of where work actually began. Reaching
        100% then flipped to the pinned-actuals placement and could jump
        ``early_start`` backward in one step — the discontinuity #2621 reports
        as the activity feed logging a false bulk task move.
        """
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    2,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 3),
                    percent_complete=100.0,
                ),
                task("B", "B", 4, actual_start=date(2026, 3, 10)),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        starts = {}
        for pct in (0.0, 25.0, 50.0, 83.0):
            p.tasks[1].percent_complete = pct
            r = schedule(p)
            starts[pct] = next(t for t in r.tasks if t.id == "B").early_start

        # early_start is pinned at actual_start for every in-progress percentage
        # — no drift, so there is nothing for completion to jump backward from.
        assert all(s == date(2026, 3, 10) for s in starts.values()), starts

        # Completing the task (100%, actuals-pinned placement) must not move
        # early_start backward from where every in-progress reading already had it.
        p.tasks[1].percent_complete = 100.0
        r = schedule(p)
        b_complete = next(t for t in r.tasks if t.id == "B")
        assert b_complete.early_start == date(2026, 3, 10)
        assert b_complete.early_start >= starts[83.0]

    def test_status_date_floors_not_started_work(self) -> None:
        """Not-started work cannot be scheduled before the data date."""
        p = make_project([task("A", "A", 5)], start=date(2026, 3, 2))
        p.status_date = date(2026, 3, 16)  # Monday
        r = schedule(p)
        t = r.tasks[0]
        assert t.early_start == date(2026, 3, 16)
        assert t.early_finish == date(2026, 3, 20)  # Fri

    def test_no_progress_and_no_status_date_is_unchanged(self) -> None:
        """With percent_complete=0, no actuals, and no status date, the schedule
        is byte-identical to a pure planning pass (backward compatible)."""
        p = make_project([task("A", "A", 5, percent_complete=0.0)], start=date(2026, 3, 2))
        r = schedule(p)
        t = r.tasks[0]
        assert t.early_start == date(2026, 3, 2)
        assert t.early_finish == date(2026, 3, 6)

    def test_monte_carlo_matches_cpm_finish_with_completed_phase(self) -> None:
        """A deterministic project with a completed phase simulates to exactly the
        progress-aware CPM finish — proving MC pins completed work instead of
        re-rolling it from project start (which would finish far too early)."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 20),
                    percent_complete=100.0,
                ),
                task("B", "B", 3),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 23)
        cpm_finish = schedule(p).project_finish
        mc = monte_carlo(p, runs=200, seed=0)
        # Deterministic network => every run identical, equal to the CPM finish.
        assert mc.p50 == mc.p80 == mc.p95 == cpm_finish == date(2026, 3, 25)

    def test_monte_carlo_matches_cpm_finish_with_in_progress_task(self) -> None:
        """In-progress remaining work flows through Monte Carlo the same way it
        flows through CPM (deterministic network => MC == CPM)."""
        p = make_project(
            tasks=[
                task("A", "A", 10, actual_start=date(2026, 3, 2), percent_complete=60.0),
                task("B", "B", 3),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 16)
        cpm_finish = schedule(p).project_finish
        mc = monte_carlo(p, runs=200, seed=0)
        assert mc.p50 == mc.p80 == mc.p95 == cpm_finish

    def test_far_future_status_date_is_rejected(self) -> None:
        """A data date beyond the span cap is rejected on both engines before any
        working-day index is built — guarding the MC index against a
        multi-million-entry allocation (#1186 DoS guard)."""
        p = make_project([task("A", "A", 5)], start=date(2026, 3, 2))
        p.status_date = date(9999, 12, 31)
        with pytest.raises(InvalidScheduleInput, match="status_date"):
            schedule(p)
        with pytest.raises(InvalidScheduleInput, match="status_date"):
            monte_carlo(p, runs=10, seed=0)

    def test_status_date_round_trips_through_serialization(self) -> None:
        """Project.status_date and Task actuals survive to_dict/from_dict."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 6),
                    percent_complete=100.0,
                ),
            ],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 16)
        restored = Project.from_dict(p.to_dict())
        assert restored.status_date == date(2026, 3, 16)
        assert restored.tasks[0].actual_start == date(2026, 3, 2)
        assert restored.tasks[0].actual_finish == date(2026, 3, 6)


# ---------------------------------------------------------------------------
# scheduled_start (ADR-0752): task span vs. early_start's remaining window
# ---------------------------------------------------------------------------


class TestScheduledStart:
    """``scheduled_start`` names the task's span, distinct from ``early_start``
    (the remaining-work window since ADR-0132). Table is ADR-0752 §2."""

    def test_not_started_matches_early_start(self) -> None:
        """Not started: the windows coincide, nothing has been consumed yet."""
        p = make_project([task("A", "A", 5, percent_complete=0.0)], start=date(2026, 3, 2))
        t = schedule(p).tasks[0]
        assert t.scheduled_start == t.early_start == date(2026, 3, 2)

    def test_complete_matches_early_start(self) -> None:
        """Complete (ADR-0136 pins full duration): the remaining window IS the span."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 6),
                    percent_complete=100.0,
                ),
            ],
            start=date(2026, 3, 2),
        )
        t = schedule(p).tasks[0]
        assert t.scheduled_start == t.early_start == date(2026, 3, 2)

    def test_complete_by_percent_with_no_actuals_matches_early_start(self) -> None:
        """100%-complete with no recorded actuals: full-duration planning position."""
        p = make_project([task("A", "A", 5, percent_complete=100.0)], start=date(2026, 3, 2))
        t = schedule(p).tasks[0]
        assert t.scheduled_start == t.early_start == date(2026, 3, 2)

    def test_in_progress_with_actual_start_uses_actual_start_even_past_duration(self) -> None:
        """In progress with a recorded actual_start: the span starts there, even
        when that makes the span longer than the estimated duration — a task
        running long is exactly what the field exists to surface (ADR-0752 §2)."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    4,
                    actual_start=date(2026, 3, 2),  # Monday
                    percent_complete=50.0,
                ),
            ],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 20)  # Friday, well past the 4d estimate
        t = schedule(p).tasks[0]
        assert t.scheduled_start == date(2026, 3, 2)
        assert t.scheduled_start == t.actual_start
        # The span (scheduled_start..early_finish) now exceeds the 4-day estimate.
        assert (t.early_finish - t.scheduled_start).days > 4

    def test_in_progress_no_actual_start_backs_off_full_duration_from_early_finish(self) -> None:
        """In progress, no actual_start: calendar-aware back-off of the FULL
        duration from early_finish (unaffected — remaining work still ends when
        the task ends), skipping weekends."""
        p = make_project(
            tasks=[task("A", "A", 10, percent_complete=60.0)],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 16)  # Monday, two weeks in
        t = schedule(p).tasks[0]
        # early_finish unaffected by this change: 4 remaining days from 16-Mar.
        assert t.early_finish == date(2026, 3, 19)
        # scheduled_start backs off the FULL 10 working days from early_finish,
        # skipping the two weekends in between — not the 4-day remaining window.
        assert t.scheduled_start != t.early_start
        span_working_days = _count_working_days(t.scheduled_start, t.early_finish)
        assert span_working_days == 10

    def test_milestone_all_dates_coincide(self) -> None:
        """A milestone (duration=0): scheduled_start == early_finish == early_start."""
        p = make_project(
            [task("A", "A", 0, percent_complete=50.0)],
            start=date(2026, 3, 2),
        )
        t = schedule(p).tasks[0]
        assert t.scheduled_start == t.early_start == t.early_finish

    def test_no_progress_anywhere_scheduled_start_is_inert(self) -> None:
        """Regression fixture: with no progress anywhere in the project, every
        scheduled_start equals its early_start byte for byte — the change is
        inert for planning-only projects."""
        p = make_project(
            tasks=[
                task("A", "A", 5),
                task("B", "B", 3),
                task("C", "C", 2),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        for t in r.tasks:
            assert t.scheduled_start == t.early_start

    def test_scheduled_start_round_trips_through_serialization(self) -> None:
        p = make_project(
            [task("A", "A", 5, actual_start=date(2026, 3, 2), percent_complete=50.0)],
            start=date(2026, 3, 2),
        )
        t = schedule(p).tasks[0]
        restored = Task.from_dict(t.to_dict())
        assert restored.scheduled_start == t.scheduled_start


def _count_working_days(start: date, end: date) -> int:
    """Inclusive working-day count between two dates (Mon-Fri), test helper only."""
    days = 0
    current = start
    while current <= end:
        if current.weekday() < 5:
            days += 1
        current += timedelta(days=1)
    return days


# ---------------------------------------------------------------------------
# Backward pass with progress: completed successors and weekend project finish
# ---------------------------------------------------------------------------


class TestBackwardPassProgress:
    """The backward pass must not let out-of-sequence actuals corrupt the late
    dates (and therefore the critical path) of still-live tasks."""

    def test_completed_successor_imposes_no_backward_constraint(self) -> None:
        """A done, out-of-sequence successor must not clamp its live
        predecessor's late dates — the predecessor keeps its true float and
        stays off the critical path (#1819).

        A --FS--> B where B is already complete (finished before A even starts),
        and a long parallel task C is the real driver. The forward pass takes B
        out of network logic (ADR-0136); the backward pass must do the same, or
        A's LF is pulled back to B's actual start and A reports false-zero float.
        """
        p = make_project(
            tasks=[
                task("A", "A", 5),  # live, not started
                task(
                    "B",
                    "B",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 6),  # done out of sequence
                    percent_complete=100.0,
                ),
                task("C", "C", 20),  # long parallel driver
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}

        # A floats freely up to the project finish (driven by C), not critical.
        assert by_id["A"].total_float == timedelta(days=15)
        assert by_id["A"].free_float == timedelta(days=15)
        assert by_id["A"].is_critical is False
        assert by_id["A"].late_finish == r.project_finish
        assert "A" not in r.critical_path

    def test_weekend_project_finish_seed_snaps_to_node_calendar(self) -> None:
        """When project_finish lands on a non-working day (a completed task's
        weekend actual finish), each live task's late-finish seed must floor at
        its own last workable day — or its float is overstated and a truly
        critical task is reported as having slack (#1820).

        W is done with an actual finish on a Sunday (so project_finish is a
        Sunday); M is a live Mon-Fri task with no successors. Seeding M's LF at
        the raw Sunday overstates M's float by a day; snapping to the prior
        Friday reports M as critical, which it is (slipping M pushes the finish).
        """
        p = make_project(
            tasks=[
                task(
                    "W",
                    "W",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 8),  # Sunday
                    percent_complete=100.0,
                ),
                task("M", "M", 5),  # live Mon-Fri task
            ],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}

        assert r.project_finish == date(2026, 3, 8)  # Sunday
        # M's late finish floors at its last workable day <= project finish.
        assert by_id["M"].late_finish == date(2026, 3, 6)  # Friday
        assert by_id["M"].total_float == timedelta(0)
        assert by_id["M"].is_critical is True


# ---------------------------------------------------------------------------
# Completed tasks retain their full-duration span (ADR-0136)
# ---------------------------------------------------------------------------


class TestCompletedFullDuration:
    """A task marked 100% complete keeps its full-duration bar instead of
    collapsing to a single day — regardless of which (if any) actual dates were
    recorded. Regression cover for the 1-day-bar bug."""

    def test_completed_without_actuals_keeps_full_duration(self) -> None:
        """percent_complete=100 with no actuals must span the full duration, not
        collapse to early_start == early_finish (the reported bug)."""
        p = make_project(
            [task("A", "A", 5, percent_complete=100.0)],
            start=date(2026, 3, 2),  # Monday
        )
        t = schedule(p).tasks[0]
        assert t.early_start == date(2026, 3, 2)
        assert t.early_finish == date(2026, 3, 6)  # Fri — full 5 working days
        assert t.early_start != t.early_finish
        assert t.total_float == timedelta(0)  # done => no slack
        # A completed task carries zero total float but is never on the critical
        # path: it is finished, has no remaining work, and cannot drive the project
        # finish (#1863). Completion overrides the zero-float => critical rule.
        assert not t.is_critical

    def test_completed_task_finishing_last_leaves_critical_path_empty(self) -> None:
        """``is_critical`` is zero total float AND not completed (#4723). When a
        completed task holds the project finish, it has TF 0 but is not critical, no
        live task reaches ``project_finish``, and ``critical_path`` is empty — so
        "the latest critical early_finish is project_finish" does not hold."""
        p = make_project(
            [
                task("done", "done", 5, percent_complete=100.0),
                task("live", "live", 2),
            ],
            start=date(2026, 3, 2),  # Monday
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert r.project_finish == date(2026, 3, 6)
        assert by_id["done"].early_finish == r.project_finish
        assert by_id["done"].total_float == timedelta(0)
        assert by_id["done"].is_critical is False
        assert by_id["live"].total_float > timedelta(0)
        assert r.critical_path == []

        # Negative control: the same task, not complete, is critical and is the path.
        live_p = make_project(
            [task("done", "done", 5), task("live", "live", 2)], start=date(2026, 3, 2)
        )
        live_r = schedule(live_p)
        assert live_r.critical_path == ["done"]
        assert {t.id: t for t in live_r.tasks}["done"].early_finish == live_r.project_finish

    def test_all_complete_project_has_empty_critical_path(self) -> None:
        """Every task done: all have TF 0, none is critical, ``critical_path == []``."""
        p = make_project(
            [
                task("A", "A", 3, percent_complete=100.0),
                task("B", "B", 2, percent_complete=100.0),
            ],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        assert all(t.total_float == timedelta(0) for t in r.tasks)
        assert not any(t.is_critical for t in r.tasks)
        assert r.critical_path == []

    def test_monte_carlo_agrees_with_schedule_on_completed_without_actuals(self) -> None:
        """monte_carlo() must pin a percent_complete=100/no-actual task to the same
        full-duration span schedule() computes, not collapse it to a single working
        day (issue #1565 — the two public entry points previously disagreed by 4
        working days on this exact input). The project is fully deterministic (no
        PERT/velocity inputs), so every Monte Carlo run — and therefore P50/P80/P95
        and the whole distribution — must land on precisely the CPM finish."""
        p = make_project(
            [task("A", "A", 5, percent_complete=100.0)],
            start=date(2026, 3, 2),  # Monday
        )
        det = schedule(p).tasks[0]
        assert det.early_finish == date(2026, 3, 6)  # Fri — full 5 working days

        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == det.early_finish
        assert mc.p80 == det.early_finish
        assert mc.p95 == det.early_finish
        assert all(d == det.early_finish for d in mc.distribution)

    def test_completed_without_actuals_drives_successor(self) -> None:
        """A completed-but-undated task still anchors its FS successor from its
        resolved (full-duration) early finish."""
        p = make_project(
            tasks=[
                task("A", "A", 5, percent_complete=100.0),
                task("B", "B", 3),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["A"].early_finish == date(2026, 3, 6)  # Fri
        assert by_id["B"].early_start == date(2026, 3, 9)  # next Mon
        assert by_id["B"].early_finish == date(2026, 3, 11)  # Wed

    def test_completed_without_actuals_not_floored_at_status_date(self) -> None:
        """Completed work is historical: it keeps its planned position and is NOT
        pushed forward to the data date the way not-started work is."""
        p = make_project(
            [task("A", "A", 5, percent_complete=100.0)],
            start=date(2026, 3, 2),
        )
        p.status_date = date(2026, 3, 23)  # weeks after the task's planned slot
        t = schedule(p).tasks[0]
        assert t.early_start == date(2026, 3, 2)  # unmoved, not floored to 3-23
        assert t.early_finish == date(2026, 3, 6)

    def test_completed_with_only_actual_finish_derives_start(self) -> None:
        """When just the finish is known, the start is a full duration back from
        it (so a successor still keys off the real finish)."""
        p = make_project(
            [task("A", "A", 5, actual_finish=date(2026, 3, 20), percent_complete=100.0)],
            start=date(2026, 3, 2),
        )
        t = schedule(p).tasks[0]
        assert t.early_finish == date(2026, 3, 20)  # Fri (the actual)
        assert t.early_start == date(2026, 3, 16)  # Mon — 5 working days back
        assert t.total_float == timedelta(0)

    def test_completed_with_only_actual_start_derives_finish(self) -> None:
        """A REVIEW task (work done, awaiting sign-off) has an actual_start but no
        actual_finish; the full duration lays forward from the start."""
        p = make_project(
            [task("A", "A", 5, actual_start=date(2026, 3, 16), percent_complete=100.0)],
            start=date(2026, 3, 2),
        )
        t = schedule(p).tasks[0]
        assert t.early_start == date(2026, 3, 16)  # Mon (the actual)
        assert t.early_finish == date(2026, 3, 20)  # Fri

    def test_far_future_actual_is_rejected(self) -> None:
        """A year-9999 actual_finish must be rejected on both engines before any
        working-day index is built — the same DoS guard that bounds planned_start
        and status_date (ADR-0136 closes the parity gap)."""
        p = make_project(
            [task("A", "A", 5, actual_finish=date(9999, 12, 31), percent_complete=100.0)],
            start=date(2026, 3, 2),
        )
        with pytest.raises(InvalidScheduleInput, match="actual_start/actual_finish"):
            schedule(p)
        with pytest.raises(InvalidScheduleInput, match="actual_start/actual_finish"):
            monte_carlo(p, runs=10, seed=0)

    def test_datetime_actual_is_rejected(self) -> None:
        """A datetime (a date subclass) passed for an actual via the direct-object
        API must raise the documented InvalidScheduleInput — not a bare TypeError
        from mixing date and datetime in the span-guard arithmetic. Parity with the
        existing planned_start type guard (#1209 / ADR-0136)."""
        from datetime import datetime

        for field in ("actual_start", "actual_finish"):
            p = make_project(
                [task("A", "A", 5, percent_complete=100.0, **{field: datetime(2026, 3, 16, 9)})],
                start=date(2026, 3, 2),
            )
            with pytest.raises(InvalidScheduleInput, match=field):
                schedule(p)
            with pytest.raises(InvalidScheduleInput, match=field):
                monte_carlo(p, runs=10, seed=0)

    def test_completed_with_both_actuals_is_truth_even_off_duration(self) -> None:
        """Both actuals present pin the real span verbatim — even when it differs
        from the planned duration (actuals are truth, ADR-0132)."""
        p = make_project(
            [
                task(
                    "A",
                    "A",
                    5,  # planned 5d, but it actually ran Tue..Thu (3 days)
                    actual_start=date(2026, 3, 10),
                    actual_finish=date(2026, 3, 12),
                    percent_complete=100.0,
                )
            ],
            start=date(2026, 3, 2),
        )
        t = schedule(p).tasks[0]
        assert t.early_start == date(2026, 3, 10)
        assert t.early_finish == date(2026, 3, 12)
        assert t.total_float == timedelta(0)


def _add_working_days(d: date, n: int, cal: Calendar) -> date:
    """``d`` advanced by ``n`` working days, walked day by day (no engine helper)."""
    while n > 0:
        d += timedelta(days=1)
        if cal.is_working_day(d):
            n -= 1
    return d


def _float_slip_oracle(p: Project, tid: str) -> tuple[bool, bool]:
    """Perturbation oracle for one live task's total float (#4343).

    Slips ``tid`` through its ``planned_start`` (SNET) by its reported total float,
    then by one working day more, and reports ``(finish held at TF, finish moved at
    TF+1)``. Both are True exactly when the reported float is the real one. This is
    a property of the schedule, not agreement with another engine — a rule ported
    faithfully to both engines would pass a cross-engine check and fail this one.
    """
    base = schedule(p)
    t = next(x for x in base.tasks if x.id == tid)
    assert t.early_start is not None
    tf = t.total_float.days

    def finish_after_slip(days: int) -> date:
        tasks = [
            dataclasses.replace(x, planned_start=_add_working_days(t.early_start, days, p.calendar))
            if x.id == tid
            else x
            for x in p.tasks
        ]
        return schedule(
            Project(
                id=p.id,
                name=p.name,
                start_date=p.start_date,
                tasks=tasks,
                dependencies=p.dependencies,
                calendar=p.calendar,
            )
        ).project_finish

    return (
        finish_after_slip(tf) == base.project_finish,
        finish_after_slip(tf + 1) > base.project_finish,
    )


class TestCompletedNoActualsIsPinned:
    """A task complete by ``percent_complete`` alone, with no ``actual_start`` or
    ``actual_finish``, is pinned out of the network like every other completed task
    (ADR-0136, #4343): full duration from the un-floored project start, raised to its
    ``planned_start`` (SNET). Predecessors never move it.

    It used to be the one completed branch ``schedule()`` placed *through* the
    network, while the backward pass, free float, Monte Carlo and the derivation all
    treated it as out of the network. Every predecessor of it inherited that
    disagreement: its float was measured against a successor that never constrained
    it, so it read as slack and fell off the critical path. Monte Carlo pinned the
    task at its deterministic position, freezing a date that in fact moved with its
    predecessors (#2572 had made it agree with ``schedule()`` on *that* position).

    The shape is reachable from any import path that carries ``percent_complete``
    without actuals (MS Project / CSV / Jira), from seed data, and from direct use
    of the PyPI package, where the caller builds ``Task`` objects itself.
    """

    def test_monte_carlo_does_not_mutate_the_input_project(self) -> None:
        """monte_carlo() must not mutate the caller's tasks.

        Unlike ``schedule()``, ``monte_carlo()`` builds its ``task_map`` from the
        caller's own ``Task`` objects. Resolving completed tasks' pins now runs the
        in-place ``_forward_pass``, which is safe only because it runs over shallow
        copies — this is the guard on that copy, the sibling of
        ``test_original_project_not_mutated``. It matters most for the PyPI
        consumer, who hands the engine objects it holds a reference to.
        """
        a = task("A", "A", 5, percent_complete=100.0, planned_start=date(2026, 3, 16))
        b = task("B", "B", 3)
        p = make_project(
            [a, b],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )

        monte_carlo(p, runs=20, seed=0)

        for t in (a, b):
            assert t.early_start is None
            assert t.early_finish is None
            assert t.late_start is None
            assert t.late_finish is None
            assert t.total_float == timedelta()
            assert t.free_float == timedelta()
            assert t.is_critical is False

    def test_monte_carlo_is_never_earlier_than_cpm_with_an_snet_pin(self) -> None:
        """The worked example from #2572, asserted as the invariant rather than a
        fixed date: a 10-day task complete by percent alone, pinned by an SNET two
        weeks after the project start. schedule() floors it at the SNET; Monte
        Carlo must never report a percentile earlier than the CPM finish."""
        p = make_project(
            [
                task(
                    "A",
                    "A",
                    10,
                    percent_complete=100.0,
                    planned_start=date(2026, 3, 16),
                )
            ],
            start=date(2026, 3, 2),  # Monday
        )
        cpm = schedule(p).project_finish
        mc = monte_carlo(p, runs=100, seed=7)

        assert mc.p50 >= cpm
        assert mc.p80 >= cpm
        assert mc.p95 >= cpm
        # Deterministic input, so the band collapses onto the CPM finish exactly.
        assert mc.p50 == mc.p80 == mc.p95 == cpm

    def test_a_live_predecessor_does_not_move_a_completed_task(self) -> None:
        """A completed-by-percent task chained after an *incomplete* predecessor
        stays pinned at the project start (#4343) — before, schedule() pushed it out
        to the predecessor's finish — and Monte Carlo agrees."""
        p = make_project(
            tasks=[
                task("A", "A", 8),  # live, not started
                task("B", "B", 3, percent_complete=100.0),  # complete, no actuals
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["B"].early_start == date(2026, 3, 2)
        assert by_id["B"].early_finish == date(2026, 3, 4)
        # A has no live successor, so it alone sets the finish and is critical.
        assert by_id["A"].total_float == timedelta(0)
        assert by_id["A"].is_critical is True

        cpm = schedule(p).project_finish
        assert cpm == by_id["A"].early_finish
        mc = monte_carlo(p, runs=100, seed=7)
        assert mc.p50 == mc.p80 == mc.p95 == cpm

    def test_issue_repro_between_live_tasks(self) -> None:
        """#4343's repro: ``A(5) -> B(3, 100%, no actuals) -> C(2)``.

        B is pinned at the project start; it still drives C from its pinned finish
        (ADR-0136 "drives successors"), and A no longer drives C through it. The
        engine used to place B after A going forward and ignore it going backward,
        so A reported 5 days of float and ``critical_path == ['C']``. Every live
        task's float is checked by actually slipping it, not by reading it back.
        """
        p = make_project(
            tasks=[
                task("A", "A", 5),
                task("B", "B", 3, percent_complete=100.0),
                task("C", "C", 2),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert (by_id["B"].early_start, by_id["B"].early_finish) == (
            date(2026, 3, 2),
            date(2026, 3, 4),
        )
        assert (by_id["C"].early_start, by_id["C"].early_finish) == (
            date(2026, 3, 5),
            date(2026, 3, 6),
        )
        assert r.project_finish == date(2026, 3, 6)
        assert by_id["A"].total_float == timedelta(0)
        assert by_id["B"].total_float == timedelta(0)
        assert by_id["B"].is_critical is False
        assert r.critical_path == ["A", "C"]
        for tid in ("A", "C"):
            assert _float_slip_oracle(p, tid) == (True, True), tid

    def test_no_actuals_never_finishes_after_the_data_date(self) -> None:
        """#4539: knowing less can never slip the schedule further than knowing more.

        B (5d, 100%, no actuals) with an SNET of Wed 03-11 would run to Tue 03-17,
        past the Thu 03-12 data date, and push C with it. It is laid back to finish
        on the data date, exactly where an ``actual_finish`` of 03-12 puts it.
        """

        def project(**b: object) -> Project:
            p = make_project(
                tasks=[
                    task("B", "B", 5, percent_complete=100.0, planned_start=date(2026, 3, 11), **b),
                    task("C", "C", 2),
                ],
                dependencies=[Dependency(predecessor_id="B", successor_id="C")],
            )
            return dataclasses.replace(p, status_date=date(2026, 3, 12))

        bare = {t.id: t for t in schedule(project()).tasks}
        assert (bare["B"].early_start, bare["B"].early_finish) == (
            date(2026, 3, 6),
            date(2026, 3, 12),
        )
        recorded = {t.id: t for t in schedule(project(actual_finish=date(2026, 3, 12))).tasks}
        assert bare["C"].early_start == recorded["C"].early_start == date(2026, 3, 13)
        assert bare["B"].early_finish == recorded["B"].early_finish

    def test_actual_start_only_never_finishes_after_the_data_date(self) -> None:
        """A recorded ``actual_start`` with no ``actual_finish`` is capped too.

        B (5d, 100%, started Mon 03-09) would run to Fri 03-13, past the Wed 03-11
        data date. It keeps its recorded start and finishes on the data date, exactly
        where an ``actual_finish`` of 03-11 puts it, and so does its successor.
        """

        def project(**b: object) -> Project:
            p = make_project(
                tasks=[
                    task("B", "B", 5, percent_complete=100.0, actual_start=date(2026, 3, 9), **b),
                    task("C", "C", 2),
                ],
                dependencies=[Dependency(predecessor_id="B", successor_id="C")],
            )
            return dataclasses.replace(p, status_date=date(2026, 3, 11))

        bare = {t.id: t for t in schedule(project()).tasks}
        assert (bare["B"].early_start, bare["B"].early_finish) == (
            date(2026, 3, 9),
            date(2026, 3, 11),
        )
        recorded = {t.id: t for t in schedule(project(actual_finish=date(2026, 3, 11))).tasks}
        assert bare["C"].early_start == recorded["C"].early_start == date(2026, 3, 12)
        assert bare["B"].early_finish == recorded["B"].early_finish
        assert bare["B"].scheduled_start == date(2026, 3, 9)

    def test_actual_start_only_cap_edges(self) -> None:
        """A weekend data date caps at the Friday before; an ``actual_start`` after the
        cap is left alone (the finish cannot move before the start); a data date at or
        before the project start caps nothing; a span inside the data date is kept."""

        def b_window(actual_start: date, status_date: date) -> tuple[object, object]:
            p = make_project(
                tasks=[task("B", "B", 5, percent_complete=100.0, actual_start=actual_start)]
            )
            b = schedule(dataclasses.replace(p, status_date=status_date)).tasks[0]
            return b.early_start, b.early_finish

        # Sat 03-14 data date: the cap is the close of Fri 03-13.
        assert b_window(date(2026, 3, 11), date(2026, 3, 14)) == (
            date(2026, 3, 11),
            date(2026, 3, 13),
        )
        # Started Thu 03-12, after a Wed 03-11 data date: full span, uncapped.
        assert b_window(date(2026, 3, 12), date(2026, 3, 11)) == (
            date(2026, 3, 12),
            date(2026, 3, 18),
        )
        # Started on the data date itself: a one-day span ending on it.
        assert b_window(date(2026, 3, 11), date(2026, 3, 11)) == (
            date(2026, 3, 11),
            date(2026, 3, 11),
        )
        # A data date before the project start caps nothing.
        assert b_window(date(2026, 2, 23), date(2026, 3, 1)) == (
            date(2026, 2, 23),
            date(2026, 2, 27),
        )
        # Finishing by the data date: untouched.
        assert b_window(date(2026, 3, 2), date(2026, 3, 11)) == (
            date(2026, 3, 2),
            date(2026, 3, 6),
        )

    def test_no_actuals_cap_keeps_full_duration_and_ignores_a_sub_start_data_date(
        self,
    ) -> None:
        """The cap keeps ADR-0136's full span, and a data date at or before the
        project start caps nothing, as it floors nothing (#4635)."""
        base = make_project(tasks=[task("B", "B", 5, percent_complete=100.0)])
        early = dataclasses.replace(base, status_date=date(2026, 3, 4))
        b = schedule(early).tasks[0]
        assert (b.early_start, b.early_finish) == (date(2026, 2, 26), date(2026, 3, 4))
        sub_start = dataclasses.replace(base, status_date=date(2026, 3, 1))
        b = schedule(sub_start).tasks[0]
        assert (b.early_start, b.early_finish) == (date(2026, 3, 2), date(2026, 3, 6))

    def test_issue_comment_case_seven_day_calendar(self) -> None:
        """The second case on #4343, on a 7-day calendar:
        ``P(2) -> A(5, 100%, no actuals) -> B(3)``.

        A is pinned on days 1-5, B follows it on days 6-8, and P — which used to
        report 8 days of float measured through A's network position — has
        exactly the 6 days the slip oracle finds: nothing live follows it."""
        cal = Calendar(working_days=0b1111111)
        p = make_project(
            tasks=[
                task("P", "P", 2),
                task("A", "A", 5, percent_complete=100.0),
                task("B", "B", 3),
            ],
            dependencies=[
                Dependency(predecessor_id="P", successor_id="A"),
                Dependency(predecessor_id="A", successor_id="B"),
            ],
            start=date(2026, 3, 2),
            calendar=cal,
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert (by_id["A"].early_start, by_id["A"].early_finish) == (
            date(2026, 3, 2),
            date(2026, 3, 6),
        )
        assert by_id["B"].early_start == date(2026, 3, 7)
        assert r.project_finish == date(2026, 3, 9)
        assert by_id["P"].total_float == timedelta(days=6)
        assert by_id["P"].is_critical is False
        assert r.critical_path == ["B"]
        for tid in ("P", "B"):
            assert _float_slip_oracle(p, tid) == (True, True), tid

    @pytest.mark.parametrize("seed", range(40))
    def test_live_float_survives_the_slip_oracle(self, seed: int) -> None:
        """Property over random FS networks with completed-without-actuals tasks
        chained between live ones: every live task's reported total float is
        exactly the slip that leaves the project finish unmoved (#4343).

        Kept to zero-lag FS on the default Mon-Fri calendar and to work (no
        milestones), so a failure here names this rule and not a lag, link-type or
        instant convention. The 2026-10-09 audit's float-oracle failures all had
        this state present."""
        rng = random.Random(seed)
        n = rng.randint(3, 7)
        tasks = [
            task(
                f"T{i}",
                f"T{i}",
                rng.randint(1, 6),
                percent_complete=100.0 if rng.random() < 0.35 else 0.0,
            )
            for i in range(n)
        ]
        deps = [
            Dependency(predecessor_id=f"T{i}", successor_id=f"T{j}")
            for i in range(n)
            for j in range(i + 1, n)
            if rng.random() < 0.45
        ]
        p = make_project(tasks, deps, start=date(2026, 3, 2))
        for t in tasks:
            if t.percent_complete < 100:
                assert _float_slip_oracle(p, t.id) == (True, True), (seed, t.id)

    @pytest.mark.parametrize("planned_start", [None, date(2026, 3, 7)])
    def test_a_completed_milestone_without_actuals_stays_an_instant(
        self, planned_start: date | None
    ) -> None:
        """``P(2) -> M(0, 100%, no actuals) -> B(3)``: M is pinned but remains a
        milestone, an instant at the start of its day, so B starts on M's day
        exactly as it does after the identical live milestone — no working day is
        lost to M. With a Saturday SNET, M and B both move to Monday 03-09.

        Checked against the slip oracle, not the other engine: P has no live
        successor, so its float runs to the project finish; B drives it."""

        def build(pct: float) -> Project:
            return make_project(
                tasks=[
                    task("P", "P", 2),
                    task("M", "M", 0, percent_complete=pct, planned_start=planned_start),
                    task("B", "B", 3),
                ],
                dependencies=[
                    Dependency(predecessor_id="P", successor_id="M"),
                    Dependency(predecessor_id="M", successor_id="B"),
                ],
                start=date(2026, 3, 2),
            )

        day = date(2026, 3, 2) if planned_start is None else date(2026, 3, 9)
        # The live milestone with the same links: P's FS link would hold it to the
        # end of 03-03, so compare against it with M's only link, M -> B.
        live_p = dataclasses.replace(
            build(0.0), dependencies=[Dependency(predecessor_id="M", successor_id="B")]
        )
        live = {t.id: t for t in schedule(live_p).tasks}
        p = build(100.0)
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert (by_id["M"].early_start, by_id["M"].early_finish) == (day, day)
        assert by_id["M"].milestone_at_day_end is False
        assert by_id["B"].early_start == live["B"].early_start == day
        assert by_id["B"].early_finish == _add_working_days(day, 2, p.calendar)
        assert r.project_finish == by_id["B"].early_finish
        for tid in ("P", "B"):
            assert _float_slip_oracle(p, tid) == (True, True), tid

    @pytest.mark.parametrize(
        "milestone",
        [
            pytest.param({"planned_start": date(2027, 3, 3)}, id="live-snet"),
            pytest.param({"actual_start": date(2027, 3, 3)}, id="live-actual-start"),
            pytest.param(
                {"planned_start": date(2027, 3, 3), "percent_complete": 100.0},
                id="done-no-actuals",
            ),
            pytest.param(
                {"actual_start": date(2027, 3, 3), "actual_finish": date(2027, 3, 3)},
                id="done-actual-start-and-finish",
            ),
            pytest.param({"actual_finish": date(2027, 3, 3)}, id="done-actual-finish-only"),
        ],
    )
    def test_a_completed_milestone_with_actuals_stays_an_instant(
        self, milestone: dict[str, object]
    ) -> None:
        """#4433, the with-actuals sibling of #4343. ``M(0) -> B(2) -> C(3)``,
        project start Mon 03-01, data date Wed 03-03; M is reached on Wed and the
        variants differ only in how that is recorded. Every one must place B on
        Wed..Thu and finish Tue 03-09 — recording ``actual_finish`` (what the API's
        ``COMPLETE`` does) used to drop M to ordinary work and slip B, and the
        project finish, a working day to Wed 03-10."""
        wed = date(2027, 3, 3)
        p = Project(
            id="p",
            name="p",
            start_date=date(2027, 3, 1),
            status_date=wed,
            tasks=[
                Task(id="M", name="M", duration=timedelta(0), **milestone),  # type: ignore[arg-type]
                Task(id="B", name="B", duration=timedelta(days=2)),
                Task(id="C", name="C", duration=timedelta(days=3)),
            ],
            dependencies=[
                Dependency(predecessor_id="M", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert (by_id["M"].early_start, by_id["M"].early_finish) == (wed, wed)
        assert by_id["M"].milestone_at_day_end is False
        assert (by_id["B"].early_start, by_id["B"].early_finish) == (wed, date(2027, 3, 4))
        assert r.project_finish == date(2027, 3, 9)
        # Zero variance: Monte Carlo reads the same instant through _completed_dates,
        # so every run lands on the deterministic finish.
        mc = monte_carlo(p, runs=20, seed=0)
        assert mc.p50 == mc.p95 == r.project_finish

    @pytest.mark.parametrize(
        "milestone",
        [
            pytest.param({}, id="live"),
            pytest.param(
                {"actual_finish": date(2027, 3, 3), "live_day_end_on": date(2027, 3, 3)},
                id="done-actual-finish",
            ),
            pytest.param(
                {
                    "actual_start": date(2027, 3, 3),
                    "actual_finish": date(2027, 3, 3),
                    "live_day_end_on": date(2027, 3, 3),
                },
                id="done-both-actuals",
            ),
        ],
    )
    def test_a_closed_milestone_after_work_keeps_its_live_end_of_day_edge(
        self, milestone: dict[str, object]
    ) -> None:
        """#4433 round 1: ``A(Mon..Wed, done) -> M -> B(2)``, data date Wed.

        Live, M follows A and sits at the END of Wednesday, so B starts Thursday.
        Closing M on Wednesday keeps that edge — the decision was "preserve the
        live edge" — so B and the project finish do not move. Pinning every closed
        milestone at the start of its day pulled B into Wednesday, the day its
        predecessor's work was still finishing. Since #5017 the live edge is carried
        by the milestone's own hand-back (``live_day_end_on``, which the API passes
        on every run), not re-read from A: the sign-off pin is authoritative."""
        wed = date(2027, 3, 3)
        p = Project(
            id="p",
            name="p",
            start_date=date(2027, 3, 1),
            status_date=wed,
            tasks=[
                Task(
                    id="A",
                    name="A",
                    duration=timedelta(days=3),
                    actual_start=date(2027, 3, 1),
                    actual_finish=wed,
                ),
                Task(id="M", name="M", duration=timedelta(0), **milestone),  # type: ignore[arg-type]
                Task(id="B", name="B", duration=timedelta(days=2)),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="M"),
                Dependency(predecessor_id="M", successor_id="B"),
            ],
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert by_id["M"].early_finish == wed
        assert by_id["M"].milestone_at_day_end is True
        assert (by_id["B"].early_start, by_id["B"].early_finish) == (
            date(2027, 3, 4),
            date(2027, 3, 5),
        )
        assert r.project_finish == date(2027, 3, 5)
        mc = monte_carlo(p, runs=20, seed=0)
        assert mc.p50 == mc.p95 == r.project_finish

    @pytest.mark.parametrize(
        ("status_date", "live_kw", "closed_day", "finish"),
        [
            # Data-date floor: A finished Monday, M is signed off Wednesday (the data
            # date). Live, the data date holds M at the start of Wednesday.
            pytest.param(date(2027, 3, 3), {}, date(2027, 3, 3), date(2027, 3, 4), id="data-date"),
            # SNET: M is held to Thursday by its planned_start, well after A.
            pytest.param(
                date(2027, 3, 1),
                {"planned_start": date(2027, 3, 4)},
                date(2027, 3, 4),
                date(2027, 3, 5),
                id="snet",
            ),
        ],
    )
    def test_a_floor_held_milestone_after_work_closes_at_the_start_of_its_day(
        self,
        status_date: date,
        live_kw: dict[str, object],
        closed_day: date,
        finish: date,
    ) -> None:
        """#4433 round 2: an FS predecessor does not make the live edge end-of-day
        when a FLOOR, not the work, placed the milestone.

        ``A(1d, done Mon) -> M -> B(2d)``. Live, a floor holds M at the start of its
        day; closing it on that day must keep it there. Reading the edge off the
        links alone put it at the end of the day and slipped B and the project
        finish by a working day — the #4433 bug in another position."""

        def build(m_kw: dict[str, object]) -> Project:
            return Project(
                id="p",
                name="p",
                start_date=date(2027, 3, 1),
                status_date=status_date,
                tasks=[
                    Task(
                        id="A",
                        name="A",
                        duration=timedelta(days=1),
                        actual_start=date(2027, 3, 1),
                        actual_finish=date(2027, 3, 1),
                    ),
                    Task(id="M", name="M", duration=timedelta(0), **m_kw),  # type: ignore[arg-type]
                    Task(id="B", name="B", duration=timedelta(days=2)),
                ],
                dependencies=[
                    Dependency(predecessor_id="A", successor_id="M"),
                    Dependency(predecessor_id="M", successor_id="B"),
                ],
            )

        live = schedule(build(live_kw))
        closed = schedule(build({**live_kw, "actual_finish": closed_day}))
        for r in (live, closed):
            by_id = {t.id: t for t in r.tasks}
            assert by_id["M"].early_finish == closed_day
            assert by_id["M"].milestone_at_day_end is False
            assert by_id["B"].early_start == closed_day
            assert r.project_finish == finish

    def test_a_completed_milestone_with_actuals_ignores_its_snet(self) -> None:
        """Actuals are truth: a completed milestone with a recorded ``actual_finish``
        is linked from that day, not from a later ``planned_start`` (#4433). The
        no-actuals branch lets the SNET bind the link (#4225); a recorded close
        overrides it, exactly as it overrides the pinned span."""
        p = make_project(
            tasks=[
                task(
                    "M",
                    "M",
                    0,
                    percent_complete=100.0,
                    planned_start=date(2026, 3, 9),
                    actual_finish=date(2026, 3, 4),
                ),
                task("B", "B", 2),
            ],
            dependencies=[Dependency(predecessor_id="M", successor_id="B")],
            start=date(2026, 3, 2),
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["M"].early_start == by_id["M"].early_finish == date(2026, 3, 4)
        assert by_id["B"].early_start == date(2026, 3, 4)

    def test_snet_pins_a_completed_task_past_its_predecessor_independent_of_it(
        self,
    ) -> None:
        """The SNET raises the pin; the predecessor still does not. Lengthening
        the predecessor past the SNET leaves the completed task where it was."""

        def pinned_b(a_days: int) -> tuple[date | None, date | None]:
            p = make_project(
                tasks=[
                    task("A", "A", a_days),
                    task("B", "B", 3, percent_complete=100.0, planned_start=date(2026, 3, 7)),
                ],
                dependencies=[Dependency(predecessor_id="A", successor_id="B")],
                start=date(2026, 3, 2),
            )
            b = next(t for t in schedule(p).tasks if t.id == "B")
            return b.early_start, b.early_finish

        # Saturday SNET snaps to Monday 03-09.
        assert pinned_b(2) == (date(2026, 3, 9), date(2026, 3, 11))
        assert pinned_b(15) == (date(2026, 3, 9), date(2026, 3, 11))

    def test_completed_pin_is_constant_under_predecessor_variance(self) -> None:
        """Monte Carlo pins a completed task at the dates ``schedule()`` gives it;
        under #4343 those dates do not depend on any predecessor, so the pin
        coincides with the position every sampled run would compute.

        Asserted directly: the pinned window equals ``schedule()``'s for the
        repro with A at its most likely, optimistic and pessimistic durations —
        and the simulated finish is driven by A alone (C, after the pinned B, is
        fixed at 03-06), so no percentile can sit below A's own sampled finish
        or the deterministic finish."""
        from trueppm_scheduler.engine import _completed_dates, _DiGraph, _topological_order

        def build(a_days: int) -> Project:
            return make_project(
                tasks=[
                    task(
                        "A",
                        "A",
                        a_days,
                        optimistic_duration=timedelta(days=5),
                        most_likely_duration=timedelta(days=10),
                        pessimistic_duration=timedelta(days=20),
                    ),
                    task("B", "B", 3, percent_complete=100.0),
                    task("C", "C", 2),
                ],
                dependencies=[
                    Dependency(predecessor_id="A", successor_id="B"),
                    Dependency(predecessor_id="B", successor_id="C"),
                ],
                start=date(2026, 3, 2),
            )

        windows = set()
        for a_days in (5, 10, 20):
            b = next(t for t in schedule(build(a_days)).tasks if t.id == "B")
            windows.add((b.early_start, b.early_finish))
        assert windows == {(date(2026, 3, 2), date(2026, 3, 4))}

        p = build(10)
        g = _DiGraph()
        for t in p.tasks:
            g.add_node(t.id)
        for d in p.dependencies:
            g.add_edge(d.predecessor_id, d.successor_id, dep=d)
        dates, _ = _completed_dates(p, {t.id: t for t in p.tasks}, _topological_order(g), g, None)
        assert dates == {"B": (date(2026, 3, 2), date(2026, 3, 4))}

        mc = monte_carlo(p, runs=2000, seed=3)
        cpm = schedule(p).project_finish
        # A's optimistic finish (5 working days from 03-02) bounds every run.
        assert min(mc.distribution) >= date(2026, 3, 6)
        assert mc.p50 >= cpm

    def test_completed_by_percent_still_pins_across_runs(self) -> None:
        """The corrected pin must stay *constant* across runs — folding the SNET
        and predecessor constraints in must not reintroduce per-run sampling for a
        completed task. A pessimistic estimate on the completed task therefore
        widens nothing: the whole distribution is one date."""
        p = make_project(
            [
                task(
                    "A",
                    "A",
                    10,
                    percent_complete=100.0,
                    planned_start=date(2026, 3, 16),
                    optimistic_duration=timedelta(days=5),
                    most_likely_duration=timedelta(days=10),
                    pessimistic_duration=timedelta(days=40),
                )
            ],
            start=date(2026, 3, 2),
        )
        cpm = schedule(p).project_finish
        mc = monte_carlo(p, runs=200, seed=11)
        assert set(mc.distribution) == {cpm}

    @pytest.mark.parametrize("dep_type", list(DependencyType))
    def test_every_dep_type_into_a_completed_by_percent_successor(
        self, dep_type: DependencyType
    ) -> None:
        """FS/SS/FF/SF all bound a completed-by-percent successor in schedule();
        Monte Carlo must agree on each."""
        p = make_project(
            tasks=[
                task("A", "A", 6),
                task("B", "B", 4, percent_complete=100.0),
            ],
            dependencies=[
                Dependency(
                    predecessor_id="A", successor_id="B", dep_type=dep_type, lag=timedelta(days=2)
                )
            ],
            start=date(2026, 3, 2),
        )
        assert monte_carlo(p, runs=64, seed=5).p95 == schedule(p).project_finish

    @pytest.mark.parametrize("seed", range(12))
    def test_deterministic_projects_simulate_to_the_cpm_finish(self, seed: int) -> None:
        """Property: for any deterministic project (no three-point estimates, so
        zero duration variance) every percentile equals the deterministic finish.
        Fuzzed over completed-by-percent tasks, SNET pins, and arbitrary links."""
        rng = random.Random(seed)
        n = rng.randint(2, 6)
        tasks: list[Task] = []
        for i in range(n):
            t = task(f"T{i}", f"T{i}", rng.randint(0, 6))
            if rng.random() < 0.4:
                t.percent_complete = 100.0  # complete, both actuals left null
            if rng.random() < 0.4:
                t.planned_start = date(2026, 3, 2) + timedelta(days=rng.randint(0, 20))
            tasks.append(t)

        deps: list[Dependency] = []
        seen: set[tuple[int, int]] = set()
        for _ in range(rng.randint(1, n)):
            i, j = rng.randrange(n), rng.randrange(n)
            if i >= j or (i, j) in seen:
                continue
            seen.add((i, j))
            deps.append(
                Dependency(
                    predecessor_id=f"T{i}",
                    successor_id=f"T{j}",
                    dep_type=rng.choice(list(DependencyType)),
                    lag=timedelta(days=rng.randint(-2, 4)),
                )
            )

        p = make_project(tasks, deps, start=date(2026, 3, 2))
        cpm = schedule(p).project_finish
        mc = monte_carlo(p, runs=48, seed=3)
        assert mc.p50 == mc.p80 == mc.p95 == cpm, (
            f"seed={seed}: CPM {cpm} vs MC {mc.p50}/{mc.p80}/{mc.p95}"
        )


class TestCompletedNotCritical:
    """A completed task is never on the critical path, even when it sits on the
    zero-float driving chain. The backward pass pins a done task to late == early
    (ADR-0132/0136), which mechanically gives it zero total float; without a
    completion guard that zero-float task is flagged critical, painting the
    already-finished prefix of a schedule red and over-counting "N critical" — the
    reported Atlas "Migration Tooling" bug where 8 finished tasks + the milestone
    read as "9 critical" while the live remaining work was not on the path (#1863).
    """

    def test_completed_task_on_driving_chain_is_not_critical(self) -> None:
        """A --> B --> C, all on the single zero-float chain, with A and B done.
        Both completed tasks carry zero total float but must NOT be critical; only
        the live task C (which actually drives the finish) is on the path."""
        p = make_project(
            tasks=[
                task("A", "A", 5, percent_complete=100.0),
                task("B", "B", 5, percent_complete=100.0),
                task("C", "C", 5),  # live, drives the finish
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}

        # Both completed tasks: zero slack (done) but off the critical path.
        for tid in ("A", "B"):
            assert by_id[tid].total_float == timedelta(0)
            assert by_id[tid].is_critical is False
        # The live driver is the only critical task, and the path holds just it.
        assert by_id["C"].is_critical is True
        assert r.critical_path == ["C"]

    def test_completed_via_actual_finish_is_not_critical(self) -> None:
        """Completion detected by actual_finish (not just percent_complete) is
        likewise excluded from the critical path — the `_is_complete` guard covers
        both signals, keeping schedule() and the flag consistent."""
        p = make_project(
            tasks=[
                task(
                    "A",
                    "A",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 6),
                    percent_complete=100.0,
                ),
                task("B", "B", 5),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 3, 2),
        )
        r = schedule(p)
        by_id = {t.id: t for t in r.tasks}
        assert by_id["A"].is_critical is False
        assert by_id["B"].is_critical is True
        assert "A" not in r.critical_path


# ---------------------------------------------------------------------------
# schedule() — driving edges (#2095)
# ---------------------------------------------------------------------------


class TestDrivingEdges:
    """Driving edges: dependency links whose relationship free float is zero — the
    predecessor that actually controls the successor's early date (#2095)."""

    @staticmethod
    def _pairs(r: ScheduleResult) -> set[tuple[str, str]]:
        return {(e.predecessor_id, e.successor_id) for e in r.driving_edges}

    def test_merge_point_only_the_constraining_predecessor_drives(self) -> None:
        # A(5)→C, B(3)→C: A finishes later, so A→C pins C's start; B→C has slack.
        p = make_project(
            tasks=[task("A", "A", 5), task("B", "B", 3), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        pairs = self._pairs(r)
        assert ("A", "C") in pairs
        assert ("B", "C") not in pairs

    def test_linear_chain_every_link_drives(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 2), task("B", "B", 2), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        r = schedule(p)
        assert self._pairs(r) == {("A", "B"), ("B", "C")}

    def test_driving_edge_carries_dep_type_and_is_sorted(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 2), task("B", "B", 2), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="A", successor_id="B"),
            ],
        )
        r = schedule(p)
        # Deterministic sorted order by (predecessor, successor, dep_type).
        assert [(e.predecessor_id, e.successor_id, e.dep_type) for e in r.driving_edges] == [
            ("A", "B", "FS"),
            ("A", "C", "FS"),
        ]

    def test_edge_into_completed_successor_is_not_driving(self) -> None:
        # A completed successor imposes no live constraint (#1819), so its incoming
        # link is never reported as driving.
        p = make_project(
            tasks=[
                task("A", "A", 2),
                task("B", "B", 2, percent_complete=100.0, actual_finish=date(2026, 3, 4)),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        r = schedule(p)
        assert ("A", "B") not in self._pairs(r)

    def test_driving_edges_survive_to_dict_roundtrip(self) -> None:
        p = make_project(
            tasks=[task("A", "A", 2), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = schedule(p).to_dict()
        assert d["driving_edges"] == [
            {"predecessor_id": "A", "successor_id": "B", "dep_type": "FS"}
        ]


# ---------------------------------------------------------------------------
# A non-working actual never spends a working day of the duration (#3963)
# ---------------------------------------------------------------------------


class TestNonWorkingActualDurationWalk:
    """``duration`` counts working days, so the walk that lays it out begins on one.

    The recorded ``actual_start`` is still kept verbatim as the ES floor — actuals
    are truth (ADR-0132 §2) and :func:`_early_start_floors` does not snap them. Only
    the duration walk moves. The two are separate quantities: *when work began*, and
    *how many working days of effort it takes*.

    The trigger needs no user intent. ``serializers.py``'s "Any → IN_PROGRESS: set
    ``actual_start`` = today" means a contributor dragging a card to In Progress on a
    Saturday arms it; nobody typed a date. The cases below are the three shapes that
    reach a duration walk from a non-working day, plus the milestone whose
    ``early_finish`` *is* the non-working date.
    """

    # Mon 2026-02-02 project start; Sat 2026-02-07 / Sun 2026-02-08 are non-working.
    SAT = date(2026, 2, 7)
    SUN = date(2026, 2, 8)

    def test_weekend_actual_start_does_not_shorten_the_task(self) -> None:
        """A weekend start gets the same finish as the following Monday, not the
        preceding Friday's."""
        p = make_project(
            [task("A", "A", 3, percent_complete=10.0, actual_start=self.SAT)],
            start=date(2026, 2, 2),
        )
        t = schedule(p).tasks[0]
        assert t.early_start == self.SAT, "the recorded actual is kept verbatim"
        # Mon 9, Tue 10, Wed 11 — three working days, the same three a Monday start
        # would get. Before the fix the Saturday was counted as work-day 1 and this
        # was Tue the 10th, one working day early.
        assert t.early_finish == date(2026, 2, 11)

    def test_weekend_and_following_monday_starts_agree(self) -> None:
        """Sat, Sun and Mon starts all finish together; Friday's finishes a day earlier.

        Stated as the comparison because the defect is only visible as one: each
        individual date looked plausible, and the Friday leg is what proves the
        weekend legs are not simply off by one in the other direction.
        """
        finishes = {}
        for label, d in (
            ("fri", date(2026, 2, 6)),
            ("sat", self.SAT),
            ("sun", self.SUN),
            ("mon", date(2026, 2, 9)),
        ):
            p = make_project(
                [task("A", "A", 3, percent_complete=10.0, actual_start=d)],
                start=date(2026, 2, 2),
            )
            finishes[label] = schedule(p).tasks[0].early_finish

        assert finishes["sat"] == finishes["sun"] == finishes["mon"]
        assert finishes["fri"] < finishes["mon"]

    def test_completed_with_only_a_weekend_actual_start_keeps_full_duration(self) -> None:
        """``_pinned_placement`` takes the same walk, so the completed case moves too."""
        p = make_project(
            [task("A", "A", 3, percent_complete=100.0, actual_start=self.SAT)],
            start=date(2026, 2, 2),
        )
        t = schedule(p).tasks[0]
        assert t.early_start == self.SAT
        assert t.early_finish == date(2026, 2, 11)  # Mon 9 + Tue 10 + Wed 11

    def test_completed_with_only_a_weekend_actual_finish_keeps_full_duration(self) -> None:
        """The mirror through ``_start_from_finish``: the back-off begins on a working day."""
        p = make_project(
            [task("A", "A", 3, percent_complete=100.0, actual_finish=self.SUN)],
            start=date(2026, 2, 2),
        )
        t = schedule(p).tasks[0]
        assert t.early_finish == self.SUN, "the recorded actual is kept verbatim"
        # Back off from Fri the 6th: Fri, Thu, Wed — so the span holds three working
        # days. Before the fix the Sunday was counted as the last of them.
        assert t.early_start == date(2026, 2, 4)

    def test_late_window_never_precedes_the_early_window(self) -> None:
        """The inversion the defect produced, and what erased it.

        ``late_start`` before ``early_start`` is an incoherent window: the float bar
        the web draws from ES to LS renders backwards. ``_working_days_between``
        clamps the negative span to zero on the way into ``total_float``, so the task
        was additionally reported as critical and nothing downstream could tell.
        """
        p = make_project(
            [task("A", "A", 5, percent_complete=20.0, actual_start=self.SAT)],
            start=date(2026, 2, 2),
        )
        t = schedule(p).tasks[0]
        assert t.late_start is not None
        assert t.early_start is not None
        assert t.late_finish is not None
        assert t.early_finish is not None
        assert t.late_start >= t.early_start
        assert t.late_finish >= t.early_finish

    def test_milestone_on_a_weekend_actual_keeps_a_coherent_late_window(self) -> None:
        """A milestone lays out no working days, so its EF *is* the non-working date.

        Nothing in the duration walk can snap that — there is no walk. Every backward
        bound is working-day snapped and so cannot name the Saturday, which is why
        the late window is floored at the early one in ``_apply_late_dates``.
        """
        p = make_project(
            [
                task("M", "M", 0, actual_start=self.SAT),
                task("N", "N", 0),
            ],
            dependencies=[Dependency(predecessor_id="M", successor_id="N")],
            start=date(2026, 2, 2),
        )
        m = {t.id: t for t in schedule(p).tasks}["M"]
        assert m.early_start == m.early_finish == self.SAT
        assert m.late_start == self.SAT
        assert m.late_finish == self.SAT

    def test_deterministic_project_agrees_with_monte_carlo(self) -> None:
        """The engine disagreeing with itself was the reason this ranked above a
        one-day rounding slip.

        No three-point estimates and no velocity signal, so every simulated run is
        identical and ``monte_carlo()`` must land exactly on ``schedule()``'s finish.
        Before the fix ``schedule()`` returned 2026-02-11 and every percentile
        returned 2026-02-12 — a PM could read two finish dates for one plan, and the
        risk tool was the one that was right (``_mc_es_floors`` snaps the floor
        forward, #2833).
        """
        p = make_project(
            [task("A", "A", 5, percent_complete=20.0, actual_start=self.SAT)],
            start=date(2026, 2, 2),
        )
        cpm = schedule(p).project_finish
        mc = monte_carlo(p, runs=64, seed=3)
        assert mc.p50 == mc.p80 == mc.p95 == cpm

    def test_working_day_starts_are_unchanged(self) -> None:
        """The inert half: a project whose actuals all land on working days is
        byte-identical to before, which is what keeps this a bugfix."""
        p = make_project(
            [
                task("A", "A", 3, percent_complete=25.0, actual_start=date(2026, 2, 3)),
                task("B", "B", 4),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
            start=date(2026, 2, 2),
        )
        by_id = {t.id: t for t in schedule(p).tasks}
        assert by_id["A"].early_start == date(2026, 2, 3)  # Tue, verbatim
        assert by_id["A"].early_finish == date(2026, 2, 5)  # Tue + Wed + Thu
        assert by_id["B"].early_start == date(2026, 2, 6)  # Fri
        assert by_id["B"].early_finish == date(2026, 2, 11)  # Fri, Mon, Tue, Wed
