"""Tests for the derivation graph (ADR-0218, #1058).

The load-bearing invariant is *faithfulness*: the binding contribution's
``imposed_date`` must equal the value the engine itself computed. These tests
assert that across every dependency type, lag, calendar snap, SNET floor, and the
float quantities — a derivation that disagreed with the engine would be a
fabrication (rule 120), so a divergence must fail here, not ship.
"""

from __future__ import annotations

import json
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    Derivation,
    Project,
    Quantity,
    SchedulerError,
    Task,
    UnknownTaskError,
    derive_value,
    schedule,
)
from trueppm_scheduler.derive import DerivationContribution, _late_window_floor_binding


def make_project(
    tasks: list[Task],
    dependencies: list[Dependency] | None = None,
    start: date = date(2026, 3, 2),  # Monday
    calendar: Calendar | None = None,
    **kwargs: object,
) -> Project:
    return Project(
        id="test",
        name="Test Project",
        start_date=start,
        tasks=tasks,
        dependencies=dependencies or [],
        calendar=calendar or Calendar(),
        **kwargs,  # type: ignore[arg-type]
    )


def task(tid: str, name: str, days: int, **kwargs: object) -> Task:
    return Task(id=tid, name=name, duration=timedelta(days=days), **kwargs)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Faithfulness invariant — the binding date must equal the engine's value
# ---------------------------------------------------------------------------


DATE_QUANTITIES = [
    Quantity.EARLY_START,
    Quantity.EARLY_FINISH,
    Quantity.LATE_START,
    Quantity.LATE_FINISH,
    Quantity.SCHEDULED_START,
]


class TestFaithfulness:
    def _network(self) -> Project:
        # A diamond with mixed dependency types, lag, and a parallel slack path,
        # plus an SS-pullback chain (#1857): Q's SS link pulls P's late_start
        # back, and the engine re-expands P's late_finish from it — a date that
        # matches no LF-side constraint term.
        return make_project(
            [
                task("A", "Design", 3),
                task("B", "Build", 5),
                task("C", "Test", 2),
                task("D", "Ship", 1),
                task("E", "Docs", 1),
                task("P", "Prep", 3),
                task("Q", "Kickoff", 1),
                task("R", "Long tail", 9),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),  # FS
                Dependency(
                    predecessor_id="A",
                    successor_id="C",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=1),
                ),
                Dependency(predecessor_id="B", successor_id="D"),  # FS
                Dependency(predecessor_id="C", successor_id="D"),  # FS
                Dependency(
                    predecessor_id="A", successor_id="E"
                ),  # FS — E is slack (short, parallel)
                Dependency(
                    predecessor_id="P", successor_id="Q", dep_type=DependencyType.SS
                ),  # SS — pulls P's LS back
                Dependency(
                    predecessor_id="Q", successor_id="R"
                ),  # FS — long chain keeps Q (hence P's LS) early
            ],
        )

    def test_binding_date_equals_engine_value_for_every_task(self) -> None:
        project = self._network()
        result = schedule(project)
        by_id = {t.id: t for t in result.tasks}
        for t in result.tasks:
            for q in DATE_QUANTITIES:
                d = derive_value(project, t.id, q, result=result)
                engine_value = getattr(by_id[t.id], q.value)
                assert d.value == engine_value.isoformat(), (t.id, q)
                # The binding contribution must reproduce the engine's own date.
                assert d.binding is not None, (t.id, q)
                assert d.binding.is_binding
                if d.binding.imposed_date is not None:
                    assert d.binding.imposed_date == engine_value, (t.id, q)

    def test_exactly_one_binding_contribution(self) -> None:
        project = self._network()
        result = schedule(project)
        for t in result.tasks:
            for q in Quantity:
                d = derive_value(project, t.id, q, result=result)
                binding = [c for c in d.contributions if c.is_binding]
                # Every quantity, total_float included (#2181), flags exactly one.
                assert len(binding) == 1, (t.id, q, len(binding))
                assert d.binding is binding[0], (t.id, q)

    def test_late_finish_ss_pullback_binds_duration_from_late_start(self) -> None:
        """#1857: when an SS successor pulls late_start back, the engine
        re-expands late_finish from it (LS-pullback branch) to a date matching
        no LF-side term. The derivation must still produce exactly one binding
        — the duration expansion naming the tightest SS/SF successor as the
        honest driver — not binding=None."""
        project = self._network()
        result = schedule(project)
        p = next(t for t in result.tasks if t.id == "P")
        # Sanity-pin the worked example: Q's SS link pulls P's LS to 2026-03-02,
        # so LF = LS + 3 working days = 2026-03-04, well before the 2026-03-13
        # project-finish anchor (P's only LF-side constraint).
        assert p.late_finish == date(2026, 3, 4)
        d = derive_value(project, "P", Quantity.LATE_FINISH, result=result)
        assert d.value == p.late_finish.isoformat()
        assert d.binding is not None
        assert d.binding.kind == "duration_from_late_start"
        assert d.binding.source_task_id == "Q"
        assert d.binding.dep_type == "SS"
        assert d.binding.imposed_date == p.late_finish
        assert [c for c in d.contributions if c.is_binding] == [d.binding]
        # The pullback genuinely bypassed every LF-side term — none imposes LF.
        lf_kinds = {"project_finish", "successor_fs", "successor_ff"}
        assert all(c.imposed_date != p.late_finish for c in d.contributions if c.kind in lf_kinds)

    def test_faithful_with_completed_out_of_sequence_successor(self) -> None:
        """The derivation replay must agree with the engine when a completed,
        out-of-sequence successor drops out of the backward pass and free-float
        computation (#1819) — otherwise the "why" explanation would cite a done
        task as the binding late-date/free-float constraint that the engine no
        longer applies."""
        project = make_project(
            [
                task("A", "Live predecessor", 5),
                task(
                    "B",
                    "Done out of sequence",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 6),
                    percent_complete=100.0,
                ),
                task("C", "Long parallel driver", 20),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        result = schedule(project)
        by_id = {t.id: t for t in result.tasks}
        for q in DATE_QUANTITIES:
            d = derive_value(project, "A", q, result=result)
            engine_value = getattr(by_id["A"], q.value)
            assert d.value == engine_value.isoformat(), q
            if d.binding is not None and d.binding.imposed_date is not None:
                assert d.binding.imposed_date == engine_value, q
        # No derivation term may reference the completed successor B.
        for q in (Quantity.LATE_FINISH, Quantity.LATE_START, Quantity.FREE_FLOAT):
            d = derive_value(project, "A", q, result=result)
            assert all(c.source_task_id != "B" for c in d.contributions), q

    def test_faithful_with_weekend_project_finish(self) -> None:
        """When project_finish lands on a weekend (a completed task's Sunday
        actual finish), the derivation's project-finish anchor must show the same
        snapped date the engine floors at (#1820)."""
        project = make_project(
            [
                task(
                    "W",
                    "Done Sunday finish",
                    5,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 8),  # Sunday
                    percent_complete=100.0,
                ),
                task("M", "Live Mon-Fri task", 5),
            ],
        )
        result = schedule(project)
        m = next(t for t in result.tasks if t.id == "M")
        d = derive_value(project, "M", Quantity.LATE_FINISH, result=result)
        assert d.value == m.late_finish.isoformat()
        assert m.late_finish == date(2026, 3, 6)  # snapped to Friday
        anchor = next(c for c in d.contributions if c.kind == "project_finish")
        assert anchor.imposed_date == date(2026, 3, 6)


# ---------------------------------------------------------------------------
# Forward pass — early dates
# ---------------------------------------------------------------------------


class TestForward:
    def test_root_task_bound_by_project_start(self) -> None:
        p = make_project([task("A", "A", 3)])
        d = derive_value(p, "A", Quantity.EARLY_START)
        assert d.pass_ == "forward"
        assert d.binding is not None
        assert d.binding.kind == "project_start"
        assert d.value == date(2026, 3, 2).isoformat()

    def test_fs_successor_names_driving_predecessor(self) -> None:
        p = make_project(
            [task("A", "Design", 3), task("B", "Build", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "B", Quantity.EARLY_START)
        assert d.binding is not None
        assert d.binding.kind == "predecessor_fs"
        assert d.binding.source_task_id == "A"
        assert d.binding.source_task_name == "Design"
        assert d.binding.dep_type == "FS"
        assert d.binding.lag_days == 0

    def test_fs_lag_recorded(self) -> None:
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B", lag=timedelta(days=2))],
        )
        d = derive_value(p, "B", Quantity.EARLY_START)
        assert d.binding is not None
        assert d.binding.lag_days == 2

    def test_binding_predecessor_is_the_later_of_two(self) -> None:
        # A finishes later than the short B, so A binds C's start; B is a candidate.
        p = make_project(
            [task("A", "Long", 5), task("B", "Short", 1), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        d = derive_value(p, "C", Quantity.EARLY_START)
        assert d.binding is not None
        assert d.binding.source_task_id == "A"
        # Both predecessors appear as contributions; only A binds.
        pred_kinds = {c.source_task_id for c in d.contributions if c.source_task_id}
        assert pred_kinds == {"A", "B"}
        b = next(c for c in d.contributions if c.source_task_id == "B")
        assert not b.is_binding

    def test_ss_dependency_kind(self) -> None:
        p = make_project(
            [task("A", "A", 4), task("B", "B", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.SS)
            ],
        )
        d = derive_value(p, "B", Quantity.EARLY_START)
        assert d.binding is not None
        assert d.binding.kind == "predecessor_ss"

    def test_ff_dependency_drives_early_finish(self) -> None:
        p = make_project(
            [task("A", "A", 5), task("B", "B", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FF)
            ],
        )
        d = derive_value(p, "B", Quantity.EARLY_FINISH)
        assert d.binding is not None
        assert d.binding.kind == "predecessor_ff"
        assert d.binding.dep_type == "FF"

    def test_planned_start_snet_floor(self) -> None:
        p = make_project([task("A", "A", 2, planned_start=date(2026, 3, 16))])
        d = derive_value(p, "A", Quantity.EARLY_START)
        assert d.binding is not None
        assert d.binding.kind == "planned_start_snet"
        assert d.value == date(2026, 3, 16).isoformat()

    def test_calendar_snap_contribution_is_computed(self) -> None:
        # A finishes Friday; B's FS start snaps across the weekend to Monday — the
        # calendar's own contribution must be reported, not the raw offset.
        p = make_project(
            [task("A", "A", 5), task("B", "B", 1)],  # A: Mon-Fri
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "B", Quantity.EARLY_START)
        assert d.binding is not None
        # Raw FS offset lands Saturday; snap adds 2 days to Monday.
        assert d.binding.calendar_days_added == 2
        assert date.fromisoformat(d.value).weekday() == 0  # Monday


# ---------------------------------------------------------------------------
# Backward pass — late dates
# ---------------------------------------------------------------------------


class TestBackward:
    def test_late_finish_of_terminal_bound_by_project_finish(self) -> None:
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "B", Quantity.LATE_FINISH)
        assert d.pass_ == "backward"
        assert d.binding is not None
        assert d.binding.kind == "project_finish"

    def test_late_finish_bound_by_successor(self) -> None:
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "A", Quantity.LATE_FINISH)
        assert d.binding is not None
        assert d.binding.kind == "successor_fs"
        assert d.binding.source_task_id == "B"


# ---------------------------------------------------------------------------
# Float
# ---------------------------------------------------------------------------


class TestFloat:
    def test_total_float_matches_engine(self) -> None:
        p = make_project(
            [task("A", "Crit", 5), task("B", "Slack", 1), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="C"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        d = derive_value(p, "B", Quantity.TOTAL_FLOAT, result=result)
        assert d.pass_ == "float"
        assert d.value == by_id["B"].total_float.days
        assert d.value > 0  # the short parallel task has slack

    def test_free_float_binding_successor(self) -> None:
        p = make_project(
            [task("A", "A", 2), task("B", "B", 2), task("C", "C", 2)],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),
                Dependency(predecessor_id="B", successor_id="C"),
            ],
        )
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        d = derive_value(p, "A", Quantity.FREE_FLOAT, result=result)
        assert d.value == by_id["A"].free_float.days
        assert d.binding is not None

    def test_free_float_fs_lag_across_weekend_matches_engine(self) -> None:
        # The #1828 fixture (fs_lag_weekend): A=3d finishes Wed 3/4; FS lag 2
        # lands B's early start on Mon 3/9 (raw Sat 3/7 snaps forward). A can
        # slip to finish Thu 3/5 or Fri 3/6 and B's start is still Mon 3/9, so
        # the engine reports free_float=2. The pre-#1828 proxy (working-day gap
        # from the forward-imposed date, Mon 3/9, to B's early start, Mon 3/9)
        # reported 0 — the regression #1853 fixes in the derivation.
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B", lag=timedelta(days=2))],
        )
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        assert by_id["A"].free_float == timedelta(days=2)  # engine ground truth
        d = derive_value(p, "A", Quantity.FREE_FLOAT, result=result)
        assert d.value == by_id["A"].free_float.days == 2
        assert d.binding is not None
        assert d.binding.kind == "successor_free_slack"
        assert d.binding.source_task_id == "B"
        assert d.binding.slack_days == 2
        # The recorded constraint is the *inverse* of the forward FS constraint:
        # the latest finish (Fri 3/6) that leaves B's early start unmoved.
        assert d.binding.imposed_date == date(2026, 3, 6)

    @pytest.mark.parametrize(
        "dep_type",
        [DependencyType.FS, DependencyType.SS, DependencyType.FF, DependencyType.SF],
    )
    def test_free_float_weekend_lag_faithful_for_all_dep_types(
        self, dep_type: DependencyType
    ) -> None:
        # Faithfulness under a calendar-day lag that re-lands across a weekend,
        # for every dependency type: derive_value(FREE_FLOAT) must equal the
        # engine's free_float exactly. The long parallel task gives the linked
        # pair real total float so the successor slack (not the cap) can bind.
        p = make_project(
            [task("A", "A", 2), task("B", "B", 2), task("L", "Long", 10)],
            dependencies=[
                Dependency(
                    predecessor_id="A", successor_id="B", dep_type=dep_type, lag=timedelta(days=4)
                )
            ],
        )
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        for tid in ("A", "B", "L"):
            d = derive_value(p, tid, Quantity.FREE_FLOAT, result=result)
            assert d.value == by_id[tid].free_float.days, (dep_type, tid)

    def test_free_float_per_task_calendar_measured_on_own_calendar(self) -> None:
        # Per-task calendars (ADR-0120 D3): the slip is counted in the *task's
        # own* working days and the inverse constraint snaps on that same
        # calendar — mirroring engine._compute_floats. A works a seven-day week
        # (EF Wed 3/4); B works Mon-Fri, so the FS lag-2 constraint snaps B's
        # early start to Mon 3/9. A can slip 2 of its own working days (to Fri
        # 3/6) before B moves. The pre-#1853 derivation measured the gap on the
        # *successor's* calendar from the forward-imposed date and reported 0.
        seven = Calendar(working_days=0b111_1111)
        p = make_project(
            [task("A", "A", 3, calendar_id="seven"), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B", lag=timedelta(days=2))],
            calendars={"seven": seven},
        )
        result = schedule(p)
        by_id = {t.id: t for t in result.tasks}
        d = derive_value(p, "A", Quantity.FREE_FLOAT, result=result)
        assert d.value == by_id["A"].free_float.days == 2
        assert d.binding is not None
        assert d.binding.kind == "successor_free_slack"
        assert d.binding.slack_days == 2

    def test_free_float_no_successors_falls_back_to_total_float(self) -> None:
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        result = schedule(p)
        d = derive_value(p, "B", Quantity.FREE_FLOAT, result=result)
        assert d.binding is not None
        assert d.binding.kind == "total_float"


# ---------------------------------------------------------------------------
# Progress-aware (completed tasks)
# ---------------------------------------------------------------------------


class TestProgress:
    def test_completed_task_bound_by_recorded_actual(self) -> None:
        p = make_project(
            [
                task(
                    "A",
                    "Done",
                    3,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 4),
                    percent_complete=100.0,
                ),
                task("B", "B", 2),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "A", Quantity.EARLY_FINISH)
        assert d.binding is not None
        assert d.binding.kind == "actual_finish"
        assert d.value == date(2026, 3, 4).isoformat()

    def test_scheduled_start_not_started_cites_early_start(self) -> None:
        p = make_project([task("A", "A", 5)])
        d = derive_value(p, "A", Quantity.SCHEDULED_START)
        assert d.binding is not None
        assert d.binding.kind == "early_start"
        assert d.value == date(2026, 3, 2).isoformat()

    def test_scheduled_start_in_progress_with_actual_start_cites_the_actual(self) -> None:
        p = make_project(
            [task("A", "A", 4, actual_start=date(2026, 3, 2), percent_complete=50.0)],
        )
        p.status_date = date(2026, 3, 20)
        d = derive_value(p, "A", Quantity.SCHEDULED_START)
        assert d.binding is not None
        assert d.binding.kind == "actual_start"
        assert d.value == date(2026, 3, 2).isoformat()

    def test_scheduled_start_in_progress_no_actual_start_cites_backoff_from_early_finish(
        self,
    ) -> None:
        """No recorded actual_start: the binding cites the full-duration
        calendar back-off from early_finish, carrying the full duration in
        ``slack_days`` (mirroring ``_forward_duration_binding``'s precedent)."""
        p = make_project([task("A", "A", 10, percent_complete=60.0)])
        p.status_date = date(2026, 3, 16)
        result = schedule(p)
        a = next(t for t in result.tasks if t.id == "A")
        d = derive_value(p, "A", Quantity.SCHEDULED_START, result=result)
        assert d.value == a.scheduled_start.isoformat()
        assert d.binding is not None
        assert d.binding.kind == "full_duration_backoff"
        assert d.binding.imposed_date == a.scheduled_start
        assert d.binding.slack_days == 10
        # early_finish is cited as the (non-binding) anchor it backed off from.
        anchor = next(c for c in d.contributions if c.kind == "early_finish")
        assert anchor.imposed_date == a.early_finish
        assert not anchor.is_binding

    def test_in_progress_task_bound_by_actual_start_floor(self) -> None:
        """ADR-0132 §2 / #2621: an in-progress task's early_start derivation
        must name ``actual_start`` as the binding term when it is the tightest
        floor — faithful to the engine's new ES constraint, not just the
        pre-existing project-start/data-date/predecessor candidates."""
        p = make_project(
            [
                task(
                    "A",
                    "Pred",
                    2,
                    actual_start=date(2026, 3, 2),
                    actual_finish=date(2026, 3, 3),
                    percent_complete=100.0,
                ),
                # B's predecessor constraint (A finishes 3-Mar) would release it
                # 4-Mar, but B actually started 10-Mar.
                task("B", "B", 4, actual_start=date(2026, 3, 10), percent_complete=50.0),
            ],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "B", Quantity.EARLY_START)
        assert d.binding is not None
        assert d.binding.kind == "actual_start"
        assert d.binding.imposed_date == date(2026, 3, 10)
        assert d.value == date(2026, 3, 10).isoformat()
        # The predecessor-driven candidate is still reported, just not binding.
        pred_terms = [c for c in d.contributions if c.kind == "predecessor_fs"]
        assert len(pred_terms) == 1
        assert pred_terms[0].imposed_date == date(2026, 3, 4)
        assert pred_terms[0].is_binding is False


# ---------------------------------------------------------------------------
# Errors and serialization
# ---------------------------------------------------------------------------


class TestErrorsAndSerialization:
    def test_unknown_task_raises(self) -> None:
        p = make_project([task("A", "A", 2)])
        with pytest.raises(UnknownTaskError):
            derive_value(p, "ZZ", Quantity.EARLY_START)

    def test_unknown_task_caught_by_except_scheduler_error(self) -> None:
        """UnknownTaskError must be caught by ``except SchedulerError`` (#2180).

        It previously subclassed a bare ``ValueError``, so a consumer catching the
        documented ``SchedulerError`` base for any scheduler-originated failure let
        this one escape. Reparented to ``SchedulerError`` (still a ``ValueError``).
        """
        p = make_project([task("A", "A", 2)])
        with pytest.raises(SchedulerError):
            derive_value(p, "ZZ", Quantity.EARLY_START)
        # Backward compatible: still an is-a ValueError.
        assert issubclass(UnknownTaskError, ValueError)

    def test_bad_quantity_raises_value_error(self) -> None:
        p = make_project([task("A", "A", 2)])
        with pytest.raises(ValueError):
            derive_value(p, "A", "not_a_quantity")

    def test_string_quantity_accepted(self) -> None:
        p = make_project([task("A", "A", 2)])
        d = derive_value(p, "A", "early_start")
        assert d.quantity == "early_start"

    def test_to_dict_is_json_serializable(self) -> None:
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "B", Quantity.EARLY_START)
        payload = d.to_dict()
        # Round-trips through JSON without a custom encoder.
        reloaded = json.loads(json.dumps(payload))
        assert reloaded["quantity"] == "early_start"
        assert reloaded["pass"] == "forward"
        assert reloaded["binding"]["source_task_id"] == "A"
        assert isinstance(reloaded["contributions"], list)

    def test_derivation_returned_type(self) -> None:
        p = make_project([task("A", "A", 2)])
        d = derive_value(p, "A", Quantity.EARLY_START)
        assert isinstance(d, Derivation)


# ---------------------------------------------------------------------------
# Prebuilt-result equivalence — the incident-edge scan must match a fresh run
# ---------------------------------------------------------------------------


class TestPrebuiltResultEquivalence:
    def test_prebuilt_result_matches_fresh_schedule_for_all_quantities(self) -> None:
        """derive_value must produce byte-identical derivations whether it
        schedules the project itself or reuses a prebuilt ScheduleResult — across
        every task and every quantity. This pins the O(degree) incident-edge
        scan (#1859) to the same output as scheduling from scratch: any drift in
        how predecessors/successors are gathered would surface as a dict diff."""
        project = make_project(
            [
                task("A", "Design", 3),
                task("B", "Build", 5),
                task("C", "Test", 2),
                task("D", "Ship", 1),
                task("E", "Docs", 1),
            ],
            dependencies=[
                Dependency(predecessor_id="A", successor_id="B"),  # FS
                Dependency(
                    predecessor_id="A",
                    successor_id="C",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=1),
                ),
                Dependency(predecessor_id="B", successor_id="D", dep_type=DependencyType.FF),
                Dependency(predecessor_id="C", successor_id="D"),  # FS
                Dependency(
                    predecessor_id="D",
                    successor_id="E",
                    dep_type=DependencyType.SF,
                    lag=timedelta(days=2),
                ),
            ],
        )
        result = schedule(project)
        for t in result.tasks:
            for q in Quantity:
                fresh = derive_value(project, t.id, q)
                reused = derive_value(project, t.id, q, result=result)
                assert fresh.to_dict() == reused.to_dict(), (t.id, q)


# ---------------------------------------------------------------------------
# The late-window floor is explained as itself (#3963)
# ---------------------------------------------------------------------------


class TestLateWindowFloorDerivation:
    """A floored late window must cite the floor, not a duration expansion.

    ``_apply_late_dates`` raises the late window to the early one when the early
    window sits on a non-working day — a milestone pinned to a recorded Saturday
    ``actual_start``, whose successor starts Monday, whose backward constraint
    therefore resolves to the Friday. No backward candidate term can name the
    Saturday, so before this the derivation fell through to
    ``duration_from_late_finish`` and reported a zero-day expansion that never
    happened. Under ADR-0112 an agent must be able to account for a computed value;
    the right date with the wrong mechanism is the failure mode that rule exists to
    prevent, because it reads as an explanation.
    """

    SAT = date(2026, 2, 7)

    def _milestone_project(self) -> Project:
        return make_project(
            [task("M", "Milestone", 0, actual_start=self.SAT), task("N", "After", 0)],
            dependencies=[Dependency(predecessor_id="M", successor_id="N")],
            start=date(2026, 2, 2),
        )

    @pytest.mark.parametrize("quantity", [Quantity.LATE_START, Quantity.LATE_FINISH])
    def test_weekend_milestone_late_date_cites_its_successor(self, quantity: Quantity) -> None:
        """A milestone's late date is an instant, so its successor bound names it.

        Before #4079 this milestone's late date was produced by the floor: the FS
        bound resolved to the Friday and the floor raised it to the Saturday. A
        milestone is now an instant, and the start of Saturday sits at the same
        working-time position as the start of Monday — the successor's bound — so
        the successor link *is* the binding constraint and is shown on the
        Saturday. Citing the floor would now name a mechanism that did not run.
        """
        d = derive_value(self._milestone_project(), "M", quantity)
        binding = [c for c in d.contributions if c.is_binding]
        assert [c.kind for c in binding] == ["successor_fs"]
        # Faithfulness: the binding date is the engine's own value (rule 120).
        assert binding[0].imposed_date is not None
        assert binding[0].imposed_date.isoformat() == d.value == self.SAT.isoformat()
        assert {c.kind for c in d.contributions} >= {"project_finish", "successor_fs"}

    def test_floor_on_a_working_day_finish_is_still_cited(self) -> None:
        """The case a calendar-based discriminator waved through.

        The first cut of ``_late_window_floor_binding`` tested whether the value
        sat on a non-working day, on the reasoning that every backward term is
        working-day snapped so only the floor could produce one. That holds for
        ``late_start`` and **not** for ``late_finish``: the LS-pullback branch
        takes ``min(finish_from_start(late_start, d), binding_lf)``, which can land
        below a working-day ``early_finish`` and be floored back up to it. Measured
        at 3 of 11 floor activations over 4,000 generated projects — each one an
        explanation that named a pullback which had not produced the date.

        Here ``A``'s ``actual_start`` is a Sunday, so its early finish walks to the
        Thursday, while an SS-lag-5 term retreats its late start to the preceding
        Friday and pulls the late finish back to the Wednesday. Both legs are
        floored, and the finish leg is floored onto a **working** day.

        Called directly since #4523: that pullback came from an SS link out of a
        *started* task, which now measures from the recorded start and bounds
        nothing the task's remaining work can do, so no scheduled network reaches
        this floor for work any more (the seeded search in
        ``test_started_link_anchor.py`` hit it on 6 of 2,000 networks before and
        none after). The derivation keeps the branch because the engine keeps the floor;
        this pins what it emits. The network itself is pinned below to its new
        answer: late dates from the project finish, with no SS term.
        """
        a = task("A", "A", 5, percent_complete=37.0, actual_start=date(2027, 2, 28))
        a.early_start = a.late_start = date(2027, 2, 28)
        a.early_finish = a.late_finish = date(2027, 3, 4)
        assert Calendar().is_working_day(a.early_finish), "the point of this case"
        lf = [DerivationContribution(kind="project_finish", imposed_date=date(2027, 3, 11))]
        ls = [DerivationContribution(kind="successor_ss", imposed_date=date(2027, 2, 26))]
        for want_start in (True, False):
            c = _late_window_floor_binding(a, lf, ls, Calendar(), want_start=want_start)
            assert c is not None and c.kind == "late_window_floor", want_start

        p = make_project(
            [
                task("A", "A", 5, percent_complete=37.0, actual_start=date(2027, 2, 28)),
                task("B", "B", 11, percent_complete=58.0),
            ],
            dependencies=[
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.SS,
                    lag=timedelta(days=5),
                )
            ],
            start=date(2027, 2, 1),
        )
        for quantity in (Quantity.LATE_START, Quantity.LATE_FINISH):
            d = derive_value(p, "A", quantity)
            assert "successor_ss" not in {c.kind for c in d.contributions}, quantity
            assert "late_window_floor" not in {c.kind for c in d.contributions}, quantity

    def test_floor_is_not_cited_when_it_did_not_bind(self) -> None:
        """The control: an ordinary critical task also has late == early, and must
        still be explained by the duration expansion that really produced it."""
        p = make_project(
            [task("A", "A", 3), task("B", "B", 2)],
            dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        )
        d = derive_value(p, "A", Quantity.LATE_START)
        assert [c.kind for c in d.contributions if c.is_binding] == ["duration_from_late_finish"]


def test_free_float_into_a_saturday_actual_start_matches_the_engine() -> None:
    """The "why" for free float reads a non-working actual start as the engine does (#4332).

    ``w`` started on a Saturday after the Friday status date, kept verbatim, so it
    holds its own start; ``a``'s SS link only imposes the Friday. The engine reads
    the Saturday at its working-time position (the Monday) and gives ``a`` a day of
    free float. A derivation inverting from the raw Saturday explains zero slack on
    a binding SS link — a value the engine does not compute.
    """
    p = make_project(
        [
            task("a", "a", 1),
            task("w", "w", 2, actual_start=date(2027, 1, 30)),
            task("e", "e", 0),
        ],
        dependencies=[
            Dependency(predecessor_id="a", successor_id="w", dep_type=DependencyType.SS),
            Dependency(predecessor_id="w", successor_id="e"),
        ],
        status_date=date(2027, 1, 29),
    )
    result = schedule(p)
    engine_a = {t.id: t for t in result.tasks}["a"]
    assert engine_a.free_float == timedelta(days=1)

    d = derive_value(p, "a", Quantity.FREE_FLOAT, result=result)
    assert timedelta(days=d.value) == engine_a.free_float
    ss = next(c for c in d.contributions if c.source_task_id == "w")
    assert (ss.imposed_date, ss.slack_days) == (date(2027, 2, 1), 1)


def test_free_float_through_a_milestone_into_a_saturday_actual_start() -> None:
    """The "why" agrees with the engine when a milestone sits between (#4345).

    ``P -SS+5d-> M -FS+6d-> S`` with ``S`` started on a Saturday. ``M``'s free
    instant reads ``S`` at its working-day start, as ``_free_float_days`` does, so
    ``P`` has two working days of free float; the derivation's ``early_refs``
    already snaps the same way and must explain the same two.
    """
    s = Task(
        id="S",
        name="S",
        duration=timedelta(days=1),
        percent_complete=10.0,
        actual_start=date(2026, 3, 14),
    )
    p = Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[task("P", "P", 1), task("M", "M", 0), s],
        dependencies=[
            Dependency(
                predecessor_id="P",
                successor_id="M",
                dep_type=DependencyType.SS,
                lag=timedelta(days=5),
            ),
            Dependency(predecessor_id="M", successor_id="S", lag=timedelta(days=6)),
        ],
        calendar=Calendar(),
    )
    result = schedule(p)
    engine_p = {t.id: t for t in result.tasks}["P"]
    assert engine_p.free_float == timedelta(days=2)
    d = derive_value(p, "P", Quantity.FREE_FLOAT, result=result)
    assert timedelta(days=d.value) == engine_p.free_float


def test_completed_no_actuals_data_date_cap_binds_at_the_value_5079() -> None:
    """A capped completed task: start binding names the backed-off start, finish the cap."""
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        status_date=date(2027, 1, 1),
        calendar=Calendar(working_days=31),
        tasks=[
            Task(
                id="t1",
                name="t",
                duration=timedelta(days=2),
                planned_start=date(2027, 1, 1),
                percent_complete=100.0,
            )
        ],
    )
    result = schedule(project)
    es = derive_value(project, "t1", Quantity.EARLY_START, result=result)
    assert es.value == "2026-12-31"
    assert es.binding is not None
    assert es.binding.kind == "full_duration_backoff"
    assert es.binding.imposed_date == date(2026, 12, 31)
    ef = derive_value(project, "t1", Quantity.EARLY_FINISH, result=result)
    assert ef.binding is not None
    assert ef.binding.kind == "data_date"
    assert ef.binding.imposed_date == date(2027, 1, 1)
