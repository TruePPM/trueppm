"""Tests for expand_summary_dependencies — summary task dependency fan-out."""

from __future__ import annotations

import itertools
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    CyclicDependencyError,
    Dependency,
    DependencyType,
    Project,
    Task,
    expand_summary_dependencies,
    find_cycle,
    schedule,
)
from trueppm_scheduler.engine import InvalidScheduleInput, ScheduleResult

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def task(tid: str, days: int = 5) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(days=days))


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


class TestExpandSummaryDependencies:
    def test_leaf_to_leaf_passes_through(self) -> None:
        """Normal dependencies without summaries are unchanged."""
        tasks = [task("A"), task("B")]
        deps = [Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)]
        children_map: dict[str, list[str]] = {}

        leaf_tasks, expanded = expand_summary_dependencies(tasks, deps, children_map)

        assert [t.id for t in leaf_tasks] == ["A", "B"]
        assert len(expanded) == 1
        assert expanded[0].predecessor_id == "A"
        assert expanded[0].successor_id == "B"

    def test_summary_to_leaf_fans_out(self) -> None:
        """Summary → leaf creates edges from all summary leaves to the leaf."""
        tasks = [task("S"), task("S1"), task("S2"), task("T")]
        deps = [Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.FS)]
        children_map = {"S": ["S1", "S2"]}

        leaf_tasks, expanded = expand_summary_dependencies(tasks, deps, children_map)

        # Summary "S" removed from leaf tasks
        assert "S" not in {t.id for t in leaf_tasks}
        assert {t.id for t in leaf_tasks} == {"S1", "S2", "T"}

        # Two edges: S1→T, S2→T
        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("S1", "T"), ("S2", "T")}

    def test_leaf_to_summary_fans_out(self) -> None:
        """Leaf → summary creates edges from the leaf to all summary leaves."""
        tasks = [task("T"), task("S"), task("S1"), task("S2")]
        deps = [Dependency(predecessor_id="T", successor_id="S", dep_type=DependencyType.FS)]
        children_map = {"S": ["S1", "S2"]}

        _, expanded = expand_summary_dependencies(tasks, deps, children_map)

        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("T", "S1"), ("T", "S2")}

    def test_summary_to_summary_cross_product(self) -> None:
        """Summary → summary produces cross-product of all leaves."""
        tasks = [task("A"), task("A1"), task("A2"), task("B"), task("B1"), task("B2")]
        deps = [Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)]
        children_map = {"A": ["A1", "A2"], "B": ["B1", "B2"]}

        leaf_tasks, expanded = expand_summary_dependencies(tasks, deps, children_map)

        assert {t.id for t in leaf_tasks} == {"A1", "A2", "B1", "B2"}
        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("A1", "B1"), ("A1", "B2"), ("A2", "B1"), ("A2", "B2")}

    def test_deduplicates_edges(self) -> None:
        """Multiple summary deps resolving to the same leaf pair produce one edge."""
        tasks = [task("S"), task("S1"), task("T")]
        deps = [
            Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.FS),
            Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.FS),
        ]
        children_map = {"S": ["S1"]}

        _, expanded = expand_summary_dependencies(tasks, deps, children_map)

        assert len(expanded) == 1

    def test_nested_summary_finds_deep_leaves(self) -> None:
        """Nested summaries (A > A1 > A1a, A1b) correctly find deep leaves."""
        tasks = [task("A"), task("A1"), task("A1a"), task("A1b"), task("T")]
        deps = [Dependency(predecessor_id="A", successor_id="T", dep_type=DependencyType.FS)]
        children_map = {"A": ["A1"], "A1": ["A1a", "A1b"]}

        leaf_tasks, expanded = expand_summary_dependencies(tasks, deps, children_map)

        assert {t.id for t in leaf_tasks} == {"A1a", "A1b", "T"}
        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("A1a", "T"), ("A1b", "T")}

    def test_preserves_dep_type_and_lag(self) -> None:
        """Expanded edges inherit dep_type and lag from the original.

        Uses FF (Finish-to-Finish), which anchors on the summary's finish (its
        latest-finishing leaf) and is correctly modelled by the leaf cross-product,
        so it survives the fan-out. SS/SF *from* a summary are rejected (ADR-0370)
        and are covered by the rejection tests below.
        """
        tasks = [task("S"), task("S1"), task("T")]
        deps = [
            Dependency(
                predecessor_id="S",
                successor_id="T",
                dep_type=DependencyType.FF,
                lag=timedelta(days=3),
            )
        ]
        children_map = {"S": ["S1"]}

        _, expanded = expand_summary_dependencies(tasks, deps, children_map)

        assert len(expanded) == 1
        assert expanded[0].dep_type == DependencyType.FF
        assert expanded[0].lag == timedelta(days=3)

    def test_summary_to_own_only_leaf_is_a_cycle(self) -> None:
        """A summary linked to its own single leaf is refused, not silently dropped (#4705)."""
        tasks = [task("S"), task("L")]
        deps = [Dependency(predecessor_id="S", successor_id="L", dep_type=DependencyType.FS)]
        children_map = {"S": ["L"]}  # L is both child of S and successor

        with pytest.raises(CyclicDependencyError) as exc:
            expand_summary_dependencies(tasks, deps, children_map)
        assert exc.value.cycle == ["S", "L", "S"]

    def test_no_summaries_passthrough(self) -> None:
        """Empty children_map returns tasks and deps unchanged."""
        tasks = [task("A"), task("B")]
        deps = [Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)]

        leaf_tasks, expanded = expand_summary_dependencies(tasks, deps, {})

        assert len(leaf_tasks) == 2
        assert len(expanded) == 1


class TestRejectStartLinksFromSummary:
    """ADR-0370: SS/SF *from* a summary task are rejected, not fanned out.

    A summary's start is its earliest-starting leaf (ADR-0024 §3). The leaf
    cross-product preserves the dep type, so an SS/SF edge from a summary would
    anchor the successor on the summary's *latest*-starting leaf instead — silently
    over-constraining it by up to the summary's whole span. FS/FF anchor on the
    summary's finish (its latest-finishing leaf), which the cross-product models
    correctly, so they keep fanning out.
    """

    def test_multi_leaf_summary_ss_predecessor_rejected(self) -> None:
        """Worked example from #1854: S = {S1 10d, S2 1d}, S —SS→ T is rejected.

        The correct SS anchor is S's earliest-starting leaf, but the cross-product
        would make T wait for the last-starting leaf. Reject rather than mis-schedule.
        """
        tasks = [task("S"), task("S1", days=10), task("S2", days=1), task("T")]
        deps = [Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.SS)]
        children_map = {"S": ["S1", "S2"]}

        with pytest.raises(InvalidScheduleInput, match="summary task 'S'"):
            expand_summary_dependencies(tasks, deps, children_map)

    def test_multi_leaf_summary_sf_predecessor_rejected(self) -> None:
        """SF from a summary is anchored on the summary's start, so it is rejected too."""
        tasks = [task("S"), task("S1", days=10), task("S2", days=1), task("T")]
        deps = [Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.SF)]
        children_map = {"S": ["S1", "S2"]}

        with pytest.raises(InvalidScheduleInput, match="not supported"):
            expand_summary_dependencies(tasks, deps, children_map)

    def test_single_leaf_summary_ss_predecessor_rejected(self) -> None:
        """The restriction is uniform: even a single-leaf summary rejects SS/SF.

        The rule is "no SS/SF from a summary" — not "only when the fan-out actually
        changes the anchor" — so users get one predictable, MS-Project-aligned rule.
        """
        tasks = [task("S"), task("S1"), task("T")]
        deps = [Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.SS)]
        children_map = {"S": ["S1"]}

        with pytest.raises(InvalidScheduleInput):
            expand_summary_dependencies(tasks, deps, children_map)

    def test_fs_from_summary_still_fans_out(self) -> None:
        """Regression guard: FS from a summary keeps its correct cross-product."""
        tasks = [task("S"), task("S1", days=10), task("S2", days=1), task("T")]
        deps = [Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.FS)]
        children_map = {"S": ["S1", "S2"]}

        _, expanded = expand_summary_dependencies(tasks, deps, children_map)

        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("S1", "T"), ("S2", "T")}
        assert all(d.dep_type == DependencyType.FS for d in expanded)

    def test_ff_from_summary_still_fans_out(self) -> None:
        """Regression guard: FF from a summary keeps its correct cross-product."""
        tasks = [task("S"), task("S1", days=10), task("S2", days=1), task("T")]
        deps = [Dependency(predecessor_id="S", successor_id="T", dep_type=DependencyType.FF)]
        children_map = {"S": ["S1", "S2"]}

        _, expanded = expand_summary_dependencies(tasks, deps, children_map)

        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("S1", "T"), ("S2", "T")}
        assert all(d.dep_type == DependencyType.FF for d in expanded)

    def test_ss_to_summary_successor_still_fans_out(self) -> None:
        """SS into a summary anchors on its START (earliest leaf), so it keeps the fan-out.

        "The earliest leaf starts no earlier than X" and "every leaf starts no earlier
        than X" are the same constraint, so the cross-product models it exactly.
        """
        tasks = [task("T"), task("S"), task("S1"), task("S2")]
        deps = [Dependency(predecessor_id="T", successor_id="S", dep_type=DependencyType.SS)]
        children_map = {"S": ["S1", "S2"]}

        _, expanded = expand_summary_dependencies(tasks, deps, children_map)

        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("T", "S1"), ("T", "S2")}


class TestRejectFinishLinksIntoSummary:
    """#4437: FF/SF *into* a summary are rejected — the successor-side twin of ADR-0370.

    A summary's finish is its latest-finishing leaf, so ``X -FF-> S`` constrains at
    most that leaf. The cross-product would force *every* leaf to finish with X: in
    the audit repro S = {A 2d, B 1d} and B, the short independent leaf, was pushed to
    finish with X although S's finish is A's.
    """

    @pytest.mark.parametrize("dep_type", [DependencyType.FF, DependencyType.SF])
    def test_multi_leaf_summary_successor_rejected(self, dep_type: DependencyType) -> None:
        tasks = [task("X", days=3), task("S"), task("A", days=2), task("B", days=1)]
        deps = [Dependency(predecessor_id="X", successor_id="S", dep_type=dep_type)]

        with pytest.raises(InvalidScheduleInput, match="into summary task 'S'"):
            expand_summary_dependencies(tasks, deps, {"S": ["A", "B"]})

    def test_single_leaf_summary_successor_rejected(self) -> None:
        """Uniform like the predecessor side: one leaf is still a summary."""
        tasks = [task("X"), task("S"), task("A")]
        deps = [Dependency(predecessor_id="X", successor_id="S", dep_type=DependencyType.FF)]

        with pytest.raises(InvalidScheduleInput, match="not supported"):
            expand_summary_dependencies(tasks, deps, {"S": ["A"]})

    def test_summary_to_summary_ff_rejected(self) -> None:
        """FF from one summary into another is refused for its successor side."""
        tasks = [task("P"), task("P1"), task("S"), task("S1")]
        deps = [Dependency(predecessor_id="P", successor_id="S", dep_type=DependencyType.FF)]

        with pytest.raises(InvalidScheduleInput, match="into summary task 'S'"):
            expand_summary_dependencies(tasks, deps, {"P": ["P1"], "S": ["S1"]})

    def test_fs_into_summary_still_fans_out(self) -> None:
        """FS into a summary anchors on its start, so the cross-product is exact."""
        tasks = [task("X"), task("S"), task("A", days=2), task("B", days=1)]
        deps = [Dependency(predecessor_id="X", successor_id="S", dep_type=DependencyType.FS)]

        _, expanded = expand_summary_dependencies(tasks, deps, {"S": ["A", "B"]})

        assert {(d.predecessor_id, d.successor_id) for d in expanded} == {("X", "A"), ("X", "B")}


class TestDuplicateLeafPairResolution:
    """#4434: two source links landing on one leaf pair merge by meaning, not list order.

    ``A -FS-> C`` plus ``S(A, B) -FS+7d-> C`` both expand onto ``A → C``. The old
    dedup kept whichever was listed first, so the binding summary lag was dropped
    whenever the leaf link came first — and the API passes DB row order, so two
    recalcs of one project could produce different finishes.
    """

    MON = date(2027, 3, 1)

    @staticmethod
    def _tasks() -> list[Task]:
        return [task("S", days=0), task("A", days=2), task("B", days=1), task("C", days=1)]

    def _run(self, deps: list[Dependency], children_map: dict[str, list[str]]) -> ScheduleResult:
        leaf_tasks, leaf_deps = expand_summary_dependencies(self._tasks(), deps, children_map)
        return schedule(
            Project(id="p", name="p", start_date=self.MON, tasks=leaf_tasks, dependencies=leaf_deps)
        )

    def test_issue_repro_binding_summary_lag_wins_in_both_orders(self) -> None:
        """The exact #4434 repro: C must wait 7 days after A whichever link is listed first."""
        leaf = Dependency(predecessor_id="A", successor_id="C")
        summary = Dependency(predecessor_id="S", successor_id="C", lag=timedelta(days=7))
        children_map = {"S": ["A", "B"]}

        for deps in ([leaf, summary], [summary, leaf]):
            result = self._run(deps, children_map)
            by_id = {t.id: t for t in result.tasks}
            assert by_id["C"].early_start == date(2027, 3, 10)
            assert result.project_finish == date(2027, 3, 10)

            _, expanded = expand_summary_dependencies(self._tasks(), deps, children_map)
            edges = {(d.predecessor_id, d.successor_id): d.lag.days for d in expanded}
            assert edges == {("A", "C"): 7, ("B", "C"): 7}

    # FF/SF into a summary are refused outright (#4437), so only the two types that
    # may target a summary can collide here.
    @pytest.mark.parametrize("dep_type", [DependencyType.FS, DependencyType.SS])
    def test_same_type_keeps_largest_lag(self, dep_type: DependencyType) -> None:
        """Same-type collision keeps the most binding (largest) lag, including over a lead."""
        children_map = {"S": ["A", "B"]}
        succ_summary = Dependency(
            predecessor_id="C", successor_id="S", dep_type=dep_type, lag=timedelta(days=-2)
        )
        leaf = Dependency(
            predecessor_id="C", successor_id="A", dep_type=dep_type, lag=timedelta(days=3)
        )
        tasks = [task("S"), task("A"), task("B"), task("C")]

        for deps in ([succ_summary, leaf], [leaf, succ_summary]):
            _, expanded = expand_summary_dependencies(tasks, deps, children_map)
            lags = {(d.predecessor_id, d.successor_id): d.lag.days for d in expanded}
            assert lags == {("C", "A"): 3, ("C", "B"): -2}
            assert all(d.dep_type == dep_type for d in expanded)

    def test_different_types_on_one_pair_rejected_naming_both_links(self) -> None:
        """No single edge can hold FS and FF together — reject instead of dropping one."""
        children_map = {"S": ["A", "B"]}
        leaf = Dependency(predecessor_id="A", successor_id="C", dep_type=DependencyType.FF)
        summary = Dependency(predecessor_id="S", successor_id="C", lag=timedelta(days=7))

        for deps in ([leaf, summary], [summary, leaf]):
            with pytest.raises(InvalidScheduleInput) as exc:
                expand_summary_dependencies(self._tasks(), deps, children_map)
            msg = str(exc.value)
            assert "'A' → 'C' (FF, lag 0d)" in msg
            assert "'S' → 'C' (FS, lag 7d)" in msg

    def test_nested_summaries_with_many_colliding_links(self) -> None:
        """Nested summaries and 3 links on one pair: largest lag wins in every order.

        ``O ⊃ {I, X}``, ``I ⊃ {A, B}``. ``O → C`` (1d), ``I → C`` (5d) and ``A → C`` (-3d)
        all land on ``A → C``; ``O`` and ``I`` both land on ``B → C``. (Two plain
        ``A → C`` links are refused, not merged, #5019.) Adding one
        FF link on the same pair must reject in every order.
        """
        tasks = [task(t) for t in ("O", "I", "X", "A", "B", "C")]
        children_map = {"O": ["I", "X"], "I": ["A", "B"]}
        deps = [
            Dependency(predecessor_id="O", successor_id="C", lag=timedelta(days=1)),
            Dependency(predecessor_id="I", successor_id="C", lag=timedelta(days=5)),
            Dependency(predecessor_id="A", successor_id="C", lag=timedelta(days=-3)),
        ]

        for perm in itertools.permutations(deps):
            _, expanded = expand_summary_dependencies(tasks, list(perm), children_map)
            lags = {(d.predecessor_id, d.successor_id): d.lag.days for d in expanded}
            assert lags == {("A", "C"): 5, ("B", "C"): 5, ("X", "C"): 1}, perm
            assert all(d.dep_type == DependencyType.FS for d in expanded)

        mixed = Dependency(predecessor_id="A", successor_id="C", dep_type=DependencyType.FF)
        for perm in itertools.permutations([deps[0], deps[1], mixed]):
            with pytest.raises(InvalidScheduleInput, match="different types"):
                expand_summary_dependencies(tasks, list(perm), children_map)

    @pytest.mark.parametrize(
        ("deps", "children_map"),
        [
            pytest.param(
                [
                    Dependency(predecessor_id="A", successor_id="C"),
                    Dependency(predecessor_id="S", successor_id="C", lag=timedelta(days=7)),
                ],
                {"S": ["A", "B"]},
                id="issue-repro",
            ),
            pytest.param(
                [
                    Dependency(predecessor_id="S", successor_id="C", lag=timedelta(days=1)),
                    Dependency(predecessor_id="S", successor_id="C", lag=timedelta(days=4)),
                    Dependency(predecessor_id="B", successor_id="C", lag=timedelta(days=2)),
                    Dependency(predecessor_id="A", successor_id="B"),
                ],
                {"S": ["A", "B"]},
                id="stacked-summary-and-leaf-lags",
            ),
            pytest.param(
                [
                    Dependency(
                        predecessor_id="S",
                        successor_id="C",
                        dep_type=DependencyType.FF,
                        lag=timedelta(days=2),
                    ),
                    Dependency(
                        predecessor_id="B",
                        successor_id="C",
                        dep_type=DependencyType.FF,
                        lag=timedelta(days=5),
                    ),
                    Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.SS),
                ],
                {"S": ["A", "B"]},
                id="ff-collision",
            ),
            pytest.param(
                [
                    Dependency(predecessor_id="C", successor_id="S", lag=timedelta(days=1)),
                    Dependency(predecessor_id="C", successor_id="B", lag=timedelta(days=3)),
                    Dependency(predecessor_id="C", successor_id="A"),
                ],
                {"S": ["A", "B"]},
                id="leaf-into-summary",
            ),
        ],
    )
    def test_schedule_is_independent_of_dependency_order(
        self, deps: list[Dependency], children_map: dict[str, list[str]]
    ) -> None:
        """Property: every permutation of ``deps`` yields an identical schedule."""
        baseline = self._run(deps, children_map)
        expected = (
            baseline.project_finish,
            {t.id: t for t in baseline.tasks},
            set(baseline.critical_path),
        )
        for perm in itertools.permutations(deps):
            result = self._run(list(perm), children_map)
            got = (
                result.project_finish,
                {t.id: t for t in result.tasks},
                set(result.critical_path),
            )
            assert got == expected, f"order {perm} changed the schedule"


# Nested shape: ``S2 ⊃ {S1, c}``, ``S1 ⊃ {a, b}``.
_SHAPES: dict[str, dict[str, list[str]]] = {
    "one_leaf": {"S": ["a"]},
    "two_leaves": {"S": ["a", "b"]},
    "nested": {"S2": ["S1", "c"], "S1": ["a", "b"]},
}

_CASES = [
    # (shape, direction, predecessor, successor)
    ("one_leaf", "summary_to_own_child", "S", "a"),
    ("two_leaves", "summary_to_own_child", "S", "a"),
    ("nested", "summary_to_own_child", "S2", "a"),
    ("one_leaf", "child_to_own_parent", "a", "S"),
    ("two_leaves", "child_to_own_parent", "a", "S"),
    ("nested", "child_to_own_parent", "b", "S2"),
    ("one_leaf", "summary_to_itself", "S", "S"),
    ("two_leaves", "summary_to_itself", "S", "S"),
    ("nested", "summary_to_itself", "S1", "S1"),
    ("nested", "nested_summary_to_ancestor", "S1", "S2"),
    ("nested", "ancestor_to_nested_summary", "S2", "S1"),
]


class TestAncestorDescendantLinksAgreeWithFindCycle:
    """#4705 / #4538: expansion refuses every link ``find_cycle`` reports as a cycle.

    ``find_cycle`` keeps the self-loop a summary↔own-descendant link expands to; the
    expansion used to skip it, so one input was a cycle to the validator and, to
    the scheduler, a dropped link, an invented sibling order, or a cycle through two
    leaves nobody linked. Every direction x {1 leaf, 2 leaves, nested} must now
    refuse, naming the source link rather than the leaves.
    """

    @staticmethod
    def _tasks(children_map: dict[str, list[str]]) -> list[Task]:
        ids = set(children_map) | {c for kids in children_map.values() for c in kids}
        return [task(t) for t in sorted(ids)]

    @pytest.mark.parametrize(
        ("shape", "pred", "succ"),
        [pytest.param(shape, p, s, id=f"{direction}-{shape}") for shape, direction, p, s in _CASES],
    )
    @pytest.mark.parametrize("dep_type", [DependencyType.FS, DependencyType.FF])
    def test_expansion_and_find_cycle_agree(
        self, shape: str, pred: str, succ: str, dep_type: DependencyType
    ) -> None:
        children_map = _SHAPES[shape]
        assert find_cycle([(pred, succ)], children_map=children_map)

        deps = [Dependency(predecessor_id=pred, successor_id=succ, dep_type=dep_type)]
        if dep_type == DependencyType.FF and succ in children_map:
            # FF *into* a summary is refused by #4437 before the shared-leaf rule,
            # as SS/SF *from* one is by ADR-0370: both refuse, only the error differs.
            with pytest.raises(InvalidScheduleInput, match="into summary task"):
                expand_summary_dependencies(self._tasks(children_map), deps, children_map)
            return
        with pytest.raises(CyclicDependencyError) as exc:
            expand_summary_dependencies(self._tasks(children_map), deps, children_map)
        expected = [pred, pred] if pred == succ else [pred, succ, pred]
        assert exc.value.cycle == expected

    def test_issue_4538_no_invented_sibling_order(self) -> None:
        """``S{a, b} -FS-> a`` used to schedule as ``b -> a``; it must refuse instead."""
        children_map = {"S": ["a", "b"]}
        deps = [Dependency(predecessor_id="S", successor_id="a")]
        with pytest.raises(CyclicDependencyError, match="'S' → 'a' → 'S'"):
            expand_summary_dependencies(self._tasks(children_map), deps, children_map)

    def test_diamond_shared_leaf_agrees_with_find_cycle(self) -> None:
        """Two summaries sharing a leaf through a diamond: both paths see the cycle."""
        children_map = {"P": ["a", "b"], "Q": ["a", "c"]}
        assert find_cycle([("P", "Q")], children_map=children_map)
        deps = [Dependency(predecessor_id="P", successor_id="Q")]
        with pytest.raises(CyclicDependencyError) as exc:
            expand_summary_dependencies(self._tasks(children_map), deps, children_map)
        assert exc.value.cycle == ["P", "Q", "P"]

    def test_leaf_self_link_refused_when_summaries_present(self) -> None:
        """A plain ``a -> a`` was also dropped whenever ``children_map`` was non-empty."""
        children_map = {"S": ["b", "c"]}
        assert find_cycle([("a", "a")], children_map=children_map)
        deps = [Dependency(predecessor_id="a", successor_id="a")]
        tasks = [task("a"), *self._tasks(children_map)]
        with pytest.raises(CyclicDependencyError) as exc:
            expand_summary_dependencies(tasks, deps, children_map)
        assert exc.value.cycle == ["a", "a"]

    @pytest.mark.parametrize("dep_type", [DependencyType.SS, DependencyType.SF])
    def test_start_link_from_summary_to_own_child_hits_adr_0370_first(
        self, dep_type: DependencyType
    ) -> None:
        """SS/SF *from* a summary is refused by ADR-0370 before the shared-leaf rule."""
        children_map = _SHAPES["two_leaves"]
        assert find_cycle([("S", "a")], children_map=children_map)
        deps = [Dependency(predecessor_id="S", successor_id="a", dep_type=dep_type)]
        with pytest.raises(InvalidScheduleInput, match="not supported"):
            expand_summary_dependencies(self._tasks(children_map), deps, children_map)

    def test_start_link_from_child_to_own_parent_is_a_cycle(self) -> None:
        """SS into a summary is allowed by both sides of the rule, so the cycle rule applies."""
        children_map = _SHAPES["two_leaves"]
        assert find_cycle([("a", "S")], children_map=children_map)
        deps = [Dependency(predecessor_id="a", successor_id="S", dep_type=DependencyType.SS)]
        with pytest.raises(CyclicDependencyError) as exc:
            expand_summary_dependencies(self._tasks(children_map), deps, children_map)
        assert exc.value.cycle == ["a", "S", "a"]

    @pytest.mark.parametrize("dep_type", [DependencyType.FF, DependencyType.SF])
    def test_finish_link_from_child_to_own_parent_hits_4437_first(
        self, dep_type: DependencyType
    ) -> None:
        """FF/SF *into* a summary is refused by #4437 before the shared-leaf rule."""
        children_map = _SHAPES["two_leaves"]
        assert find_cycle([("a", "S")], children_map=children_map)
        deps = [Dependency(predecessor_id="a", successor_id="S", dep_type=dep_type)]
        with pytest.raises(InvalidScheduleInput, match="into summary task 'S'"):
            expand_summary_dependencies(self._tasks(children_map), deps, children_map)

    def test_unrelated_summaries_still_expand(self) -> None:
        """Guard against over-refusal: disjoint summaries and siblings still fan out."""
        children_map = _SHAPES["nested"]
        deps = [
            Dependency(predecessor_id="a", successor_id="b"),
            Dependency(predecessor_id="S1", successor_id="c"),
        ]
        assert not find_cycle([(d.predecessor_id, d.successor_id) for d in deps], children_map)
        _, expanded = expand_summary_dependencies(self._tasks(children_map), deps, children_map)
        edges = {(d.predecessor_id, d.successor_id) for d in expanded}
        assert edges == {("a", "b"), ("a", "c"), ("b", "c")}


class TestChildrenMapUnknownChild:
    """An unknown child id is refused naming the children_map entry (#4100)."""

    def test_unknown_child_names_the_children_map_entry(self) -> None:
        tasks = [task("S"), task("A"), task("X")]
        deps = [Dependency(predecessor_id="S", successor_id="X")]
        with pytest.raises(InvalidScheduleInput, match=r"children_map\['S'\].*'Z'.*not a task id"):
            expand_summary_dependencies(tasks, deps, {"S": ["A", "Z"]})

    def test_known_children_still_expand(self) -> None:
        tasks = [task("S"), task("A"), task("X")]
        deps = [Dependency(predecessor_id="S", successor_id="X")]
        result = expand_summary_dependencies(tasks, deps, {"S": ["A"]})
        assert [(d.predecessor_id, d.successor_id) for d in result.dependencies] == [("A", "X")]

    def test_structure_only_call_with_no_tasks_is_not_checked(self) -> None:
        # The API's graph guard expands edges against a children_map alone.
        deps = [Dependency(predecessor_id="S", successor_id="X")]
        result = expand_summary_dependencies([], deps, {"S": ["A"]})
        assert [(d.predecessor_id, d.successor_id) for d in result.dependencies] == [("A", "X")]

    def test_task_under_two_parents_is_accepted_by_design(self) -> None:
        # Deliberately NOT refused: a diamond children_map is a supported shape
        # (see TestDiamond / test_robustness), so the library does not enforce a
        # strict WBS tree.
        tasks = [task("S1"), task("S2"), task("A"), task("X")]
        deps = [Dependency(predecessor_id="S1", successor_id="X")]
        result = expand_summary_dependencies(tasks, deps, {"S1": ["A"], "S2": ["A"]})
        assert [(d.predecessor_id, d.successor_id) for d in result.dependencies] == [("A", "X")]


class TestNestedChainRefusalIsCheap:
    """The expansion bound refuses from counts, not from materialized leaf lists (#5014)."""

    @staticmethod
    def _chain(k: int, m: int) -> tuple[dict[str, list[str]], list[Dependency]]:
        children_map = {f"S{i}": [f"S{i + 1}"] for i in range(k - 1)}
        children_map[f"S{k - 1}"] = [f"L{j}" for j in range(m)]
        deps = [
            Dependency(predecessor_id=f"S{i}", successor_id="X", dep_type=DependencyType.FS)
            for i in range(k)
        ]
        return children_map, deps

    def test_refusal_materializes_no_leaf_list(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Operation-count bound: no endpoint walk happens before the refusal.

        The old code called ``_collect_leaves`` once per summary endpoint (k walks of
        O(k + m) each) before the bound could refuse; a count is immune to runner load.
        """
        from trueppm_scheduler.engine import summary as summary_mod

        calls: list[str] = []

        def spy(top: str, children_map: dict[str, list[str]], branch: dict[str, str]) -> list[str]:
            calls.append(top)
            raise AssertionError("leaf list materialized before the bound refused")

        # Every leaf list either path builds comes from here; the accepted chain
        # below proves the spy is in the way of both.
        monkeypatch.setattr(summary_mod, "_distinct_leaves", spy)
        children_map, deps = self._chain(600, 600)  # 600 * 600 = 360k > MAX_EXPANDED_EDGES

        with pytest.raises(InvalidScheduleInput, match="would exceed 250,000 edges"):
            expand_summary_dependencies([], deps, children_map)
        with pytest.raises(InvalidScheduleInput, match="would exceed 250,000 edges"):
            find_cycle([(d.predecessor_id, d.successor_id) for d in deps], children_map)
        assert calls == []

        accepted_map, accepted = self._chain(3, 2)
        with pytest.raises(AssertionError, match="materialized"):
            expand_summary_dependencies([], accepted, accepted_map)
        with pytest.raises(AssertionError, match="materialized"):
            find_cycle([(d.predecessor_id, d.successor_id) for d in accepted], accepted_map)

    @pytest.mark.wall_clock
    def test_large_chain_refused_within_generous_wall_clock(self) -> None:
        """k = m = 6000 took ~11-18 s on the old code; allow 5 s so a loaded runner passes."""
        import time

        children_map, deps = self._chain(6000, 6000)
        start = time.monotonic()
        with pytest.raises(InvalidScheduleInput, match="would exceed 250,000 edges"):
            expand_summary_dependencies([], deps, children_map)
        with pytest.raises(InvalidScheduleInput, match="would exceed 250,000 edges"):
            find_cycle([(d.predecessor_id, d.successor_id) for d in deps], children_map)
        assert time.monotonic() - start < 5.0

    def test_message_names_the_bound_as_an_upper_bound(self) -> None:
        """Two links expanding onto the same 160k pairs sum to 320k, so the cap says so (BACK-6)."""
        children_map = {"P": [f"p{i}" for i in range(400)], "Q": [f"q{i}" for i in range(400)]}
        deps = [
            Dependency(predecessor_id="P", successor_id="Q"),
            Dependency(
                predecessor_id="P",
                successor_id="Q",
                dep_type=DependencyType.FS,
                lag=timedelta(days=1),
            ),
        ]
        with pytest.raises(InvalidScheduleInput, match="an upper bound"):
            expand_summary_dependencies([], deps, children_map)

    def test_valid_deep_chain_still_expands(self) -> None:
        children_map, deps = self._chain(50, 3)
        _, expanded = expand_summary_dependencies([], deps[:1], children_map)
        assert [(d.predecessor_id, d.successor_id) for d in expanded] == [
            ("L0", "X"),
            ("L1", "X"),
            ("L2", "X"),
        ]


class TestUnreferencedChildrenMapCycle:
    """A cyclic children_map is refused whatever links exist (#5018)."""

    @pytest.mark.parametrize(
        "children_map",
        [
            {"A": ["A"]},
            {"A": ["B"], "B": ["A"]},
            {"A": ["B"], "B": ["C"], "C": ["A"], "Z": ["Y"]},
        ],
    )
    def test_expand_and_find_cycle_raise_with_no_touching_link(
        self, children_map: dict[str, list[str]]
    ) -> None:
        tasks = [task(t) for t in "ABCDYZ"]
        with pytest.raises(InvalidScheduleInput, match="cycle through task"):
            expand_summary_dependencies(
                tasks, [Dependency(predecessor_id="C", successor_id="D")], children_map
            )
        with pytest.raises(InvalidScheduleInput, match="cycle through task"):
            find_cycle([("C", "D")], children_map)
        with pytest.raises(InvalidScheduleInput, match="cycle through task"):
            find_cycle([], children_map)

    def test_deep_cycle_does_not_recurse(self) -> None:
        n = 5000
        children_map = {f"n{i}": [f"n{(i + 1) % n}"] for i in range(n)}
        with pytest.raises(InvalidScheduleInput, match="cycle through task"):
            find_cycle([("a", "b")], children_map)

    def test_diamond_is_still_accepted(self) -> None:
        tasks = [task(t) for t in ("R", "L", "Rr", "leaf", "X")]
        children_map = {"R": ["L", "Rr"], "L": ["leaf"], "Rr": ["leaf"]}
        result = expand_summary_dependencies(
            tasks, [Dependency(predecessor_id="R", successor_id="X")], children_map
        )
        assert [(d.predecessor_id, d.successor_id) for d in result.dependencies] == [("leaf", "X")]
        assert not find_cycle([("R", "X")], children_map)


class TestLeafToLeafDuplicates:
    """Duplicate plain-task links are refused with or without a children_map (#5019)."""

    def _dups(self) -> list[Dependency]:
        return [
            Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS),
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.FS,
                lag=timedelta(days=3),
            ),
        ]

    @pytest.mark.parametrize("children_map", [{}, {"S": ["a"]}])
    def test_refused_on_both_paths(self, children_map: dict[str, list[str]]) -> None:
        tasks = [task("A"), task("B"), task("S"), task("a")]
        with pytest.raises(InvalidScheduleInput, match="Duplicate dependency 'A' → 'B'"):
            expand_summary_dependencies(tasks, self._dups(), children_map)

    def test_different_type_duplicate_refused_on_both_paths(self) -> None:
        deps = [
            Dependency(predecessor_id="A", successor_id="B"),
            Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.SS),
        ]
        for children_map in ({}, {"S": ["a"]}):
            with pytest.raises(InvalidScheduleInput, match="Duplicate dependency"):
                expand_summary_dependencies([task("A"), task("B")], deps, children_map)

    def test_summary_expanded_pairs_still_merge_by_max_lag(self) -> None:
        deps = [
            Dependency(
                predecessor_id="A",
                successor_id="C",
                dep_type=DependencyType.FS,
                lag=timedelta(days=1),
            ),
            Dependency(
                predecessor_id="S",
                successor_id="C",
                dep_type=DependencyType.FS,
                lag=timedelta(days=7),
            ),
        ]
        tasks = [task(t) for t in ("A", "B", "C", "S")]
        result = expand_summary_dependencies(tasks, deps, {"S": ["A", "B"]})
        assert {(d.predecessor_id, d.successor_id): d.lag.days for d in result.dependencies} == {
            ("A", "C"): 7,
            ("B", "C"): 7,
        }

    def test_empty_children_map_returns_fresh_lists(self) -> None:
        tasks = [task("A"), task("B")]
        deps = [Dependency(predecessor_id="A", successor_id="B")]
        result = expand_summary_dependencies(tasks, deps, {})
        assert result.tasks == tasks
        assert result.tasks is not tasks
        assert result.dependencies is not deps
