"""Adversarial-input tests for the scheduler.

These cover the red-team findings (issue #749): degenerate calendars, absurd
durations/lag, non-positive run counts, malformed children_map, and non-finite
JSON literals must all be rejected eagerly and cleanly — never with a
multi-million-iteration spin, an uncaught ``OverflowError``, or a
``RecursionError``.
"""

from __future__ import annotations

import contextlib
import os
import random
import time
from datetime import date, timedelta
from itertools import pairwise

import pytest

from trueppm_scheduler import (
    Calendar,
    CyclicDependencyError,
    DateRange,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    Task,
    find_cycle,
    monte_carlo,
    schedule,
)
from trueppm_scheduler.engine import (
    MAX_DEPENDENCIES,
    MAX_DURATION_DAYS,
    MAX_LAG_DAYS,
    MAX_PROJECT_SPAN_DAYS,
    MAX_PROJECT_WORK_DAYS,
    _collect_leaves,
    _validate_span_bounds,
    expand_summary_dependencies,
)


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


def task(tid: str, days: int, **kwargs: object) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(days=days), **kwargs)  # type: ignore[arg-type]


class TestContract:
    def test_invalid_schedule_input_is_a_value_error(self) -> None:
        """Subclassing ValueError preserves the documented exception contract."""
        assert issubclass(InvalidScheduleInput, ValueError)


class TestDegenerateCalendar:
    def test_empty_working_day_mask_rejected_in_schedule(self) -> None:
        p = make_project([task("A", 1)], calendar=Calendar(working_days=0))
        with pytest.raises(InvalidScheduleInput, match="no working weekday"):
            schedule(p)

    def test_empty_working_day_mask_rejected_in_monte_carlo(self) -> None:
        p = make_project([task("A", 1)], calendar=Calendar(working_days=0))
        with pytest.raises(InvalidScheduleInput, match="no working weekday"):
            monte_carlo(p, runs=10)

    def test_mask_with_only_non_weekday_bits_rejected(self) -> None:
        """Bits >= 7 are ignored by is_working_day, so they count as 'no working day'."""
        p = make_project([task("A", 1)], calendar=Calendar(working_days=0b1000_0000))
        with pytest.raises(InvalidScheduleInput, match="no working weekday"):
            schedule(p)

    def test_exceptions_blanketing_every_day_rejected(self) -> None:
        """A valid mask but exceptions covering the whole search window must not spin."""
        cal = Calendar(exceptions=[DateRange(start=date(1900, 1, 1), end=date(2400, 1, 1))])
        p = make_project([task("A", 1)], calendar=cal)
        with pytest.raises(InvalidScheduleInput, match="no working day within"):
            schedule(p)

    def test_exceptions_blanketing_every_day_rejected_in_monte_carlo(self) -> None:
        """The Monte Carlo path must reject a blanket calendar too (#749 regression).

        Before the validation-layer reachability probe, monte_carlo() had no
        calendar snap ahead of its working-day-index build, so a blanket-exceptions
        calendar drove that build past the representable date range and raised an
        uncaught OverflowError — where schedule() raised a clean
        InvalidScheduleInput. The two engine entry points must reject identically.
        """
        cal = Calendar(exceptions=[DateRange(start=date(1900, 1, 1), end=date(9999, 12, 31))])
        p = make_project(
            [
                task(
                    "A",
                    2,
                    optimistic_duration=timedelta(days=1),
                    most_likely_duration=timedelta(days=2),
                    pessimistic_duration=timedelta(days=4),
                )
            ],
            calendar=cal,
        )
        with pytest.raises(InvalidScheduleInput, match="no working day within"):
            monte_carlo(p, runs=50)

    def test_working_day_at_start_then_blanket_rejected(self) -> None:
        """A single working day at the start followed by a blanket gap must not spin.

        The reachability probe only checks the project start, so this case slips
        past it: the start IS a working day, but no second working day exists for
        a multi-day task to expand into. The guarded inner walk
        (_finish_from_start / _build_working_day_index) is the backstop that keeps
        both engines from walking the date off its ceiling (OverflowError).
        """
        cal = Calendar(exceptions=[DateRange(start=date(2026, 3, 3), end=date(9999, 12, 31))])
        p = make_project([task("A", 3)], calendar=cal)
        with pytest.raises(InvalidScheduleInput, match="no working day within"):
            schedule(p)

    def test_working_day_at_start_then_blanket_rejected_in_monte_carlo(self) -> None:
        cal = Calendar(exceptions=[DateRange(start=date(2026, 3, 3), end=date(9999, 12, 31))])
        p = make_project(
            [
                task(
                    "A",
                    3,
                    optimistic_duration=timedelta(days=2),
                    most_likely_duration=timedelta(days=3),
                    pessimistic_duration=timedelta(days=5),
                )
            ],
            calendar=cal,
        )
        with pytest.raises(InvalidScheduleInput, match="no working day within"):
            monte_carlo(p, runs=50)


class TestDuplicateTaskIds:
    """Duplicate task ids must be rejected, not silently shadowed (#749).

    The engine keys task_map / the graph / every result on Task.id, so a
    duplicate id leaves the shadowed task with all-None CPM fields in the
    result — a corrupt ScheduleResult that crashes naive consumers.
    """

    def test_duplicate_id_rejected_in_schedule(self) -> None:
        p = make_project([task("A", 3), task("A", 2)])
        with pytest.raises(InvalidScheduleInput, match="Duplicate task id"):
            schedule(p)

    def test_duplicate_id_rejected_in_monte_carlo(self) -> None:
        p = make_project([task("A", 3), task("A", 2)])
        with pytest.raises(InvalidScheduleInput, match="Duplicate task id"):
            monte_carlo(p, runs=10)

    def test_unique_ids_accepted(self) -> None:
        result = schedule(make_project([task("A", 3), task("B", 2)]))
        assert {t.id for t in result.tasks} == {"A", "B"}
        # No task may carry an uncomputed (None) early_start.
        assert all(t.early_start is not None for t in result.tasks)


class TestDurationBounds:
    def test_duration_over_max_rejected(self) -> None:
        p = make_project([task("A", MAX_DURATION_DAYS + 1)])
        with pytest.raises(InvalidScheduleInput, match="exceeds the maximum"):
            schedule(p)

    def test_negative_duration_rejected(self) -> None:
        p = make_project([task("A", -1)])
        with pytest.raises(InvalidScheduleInput, match="must not be negative"):
            schedule(p)

    def test_pert_estimate_over_max_rejected(self) -> None:
        p = make_project([task("A", 1, pessimistic_duration=timedelta(days=MAX_DURATION_DAYS + 1))])
        with pytest.raises(InvalidScheduleInput, match="pessimistic_duration"):
            monte_carlo(p, runs=10)

    def test_duration_at_max_is_accepted(self) -> None:
        """The boundary value is valid and schedules without error."""
        p = make_project([task("A", MAX_DURATION_DAYS)])
        result = schedule(p)
        assert result.tasks[0].is_critical is True


class TestLagBounds:
    def test_lag_over_max_rejected(self) -> None:
        p = make_project(
            [task("A", 1), task("B", 1)],
            [
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.FS,
                    lag=timedelta(days=MAX_LAG_DAYS + 1),
                )
            ],
        )
        with pytest.raises(InvalidScheduleInput, match="lag exceeds"):
            schedule(p)

    def test_negative_lag_under_min_rejected(self) -> None:
        p = make_project(
            [task("A", 1), task("B", 1)],
            [
                Dependency(
                    predecessor_id="A",
                    successor_id="B",
                    dep_type=DependencyType.FS,
                    lag=timedelta(days=-(MAX_LAG_DAYS + 1)),
                )
            ],
        )
        with pytest.raises(InvalidScheduleInput, match="lag exceeds"):
            schedule(p)


class TestDependencyCount:
    """The raw dependency-edge count is capped (#1203) before any O(E) pass.

    A caller submitting tens of millions of edges makes even the validation and
    graph-build pre-passes — and the list's own memory — pathological. The guard is
    a length check ahead of the per-edge lag loop, so it rejects such a payload in
    O(1). Both engine entry points route through ``_validate_project`` and must
    reject identically. Only rejection is asserted: an "at cap" acceptance test would
    need 100k distinct DAG edges (100k+ tasks), whose forward pass is far too heavy
    for a unit test — the same trade-off the distinct-lag cell-cap test makes.
    """

    def _over_cap_project(self) -> Project:
        # Every edge past the cap references the same two tasks: the count check
        # fires before the per-edge loop, so these duplicate A→B edges are never
        # examined (nor reach cycle/duplicate-edge detection). That keeps the fixture
        # a cheap length-only construction, not a 100k-task graph.
        deps = [
            Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)
            for _ in range(MAX_DEPENDENCIES + 1)
        ]
        return make_project([task("A", 1), task("B", 1)], deps)

    def test_dependency_count_over_max_rejected_in_schedule(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="exceeding the maximum"):
            schedule(self._over_cap_project())

    def test_dependency_count_over_max_rejected_in_monte_carlo(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="exceeding the maximum"):
            monte_carlo(self._over_cap_project(), runs=10, max_tasks=None)


def _chain(tasks: list[Task]) -> list[Dependency]:
    return [Dependency(predecessor_id=a.id, successor_id=b.id) for a, b in pairwise(tasks)]


class TestProjectSpan:
    def test_cumulative_span_over_max_rejected(self) -> None:
        # Each task is within the per-task cap, but chained they exceed the
        # project span — the case per-field bounds alone miss.
        n = MAX_PROJECT_SPAN_DAYS // MAX_DURATION_DAYS + 2
        tasks = [task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)]
        p = make_project(tasks, _chain(tasks))
        with pytest.raises(InvalidScheduleInput, match="Total project span"):
            schedule(p)

    def test_cumulative_span_rejected_in_monte_carlo(self) -> None:
        n = MAX_PROJECT_SPAN_DAYS // MAX_DURATION_DAYS + 2
        tasks = [task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)]
        p = make_project(tasks, _chain(tasks))
        with pytest.raises(InvalidScheduleInput, match="Total project span"):
            monte_carlo(p, runs=10, max_tasks=None)

    def test_span_counts_most_likely_estimate(self) -> None:
        # Guard against the PERT bypass: zero deterministic duration but huge
        # estimates, which Monte Carlo samples as a constant when the
        # [opt, pess] range is degenerate. The span must count the estimates,
        # or the eager guard would never fire on these tasks. (Estimates must
        # be ordered since #1069, so most_likely == pessimistic here; the
        # deterministic duration alone still contributes nothing to the span.)
        n = MAX_PROJECT_SPAN_DAYS // MAX_DURATION_DAYS + 2
        tasks = [
            task(
                f"t{i}",
                0,
                optimistic_duration=timedelta(0),
                most_likely_duration=timedelta(days=MAX_DURATION_DAYS),
                pessimistic_duration=timedelta(days=MAX_DURATION_DAYS),
            )
            for i in range(n)
        ]
        p = make_project(tasks, _chain(tasks))
        with pytest.raises(InvalidScheduleInput, match="Total project span"):
            monte_carlo(p, runs=10, max_tasks=None)

    def test_parallel_work_above_serial_sum_is_not_refused(self) -> None:
        # #3830: Σ(durations) above the span cap is ordinary parallel work, not a
        # longer schedule. Before the fix this was refused as a >1,000-year span.
        n = MAX_PROJECT_SPAN_DAYS // MAX_DURATION_DAYS + 2
        p = make_project([task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)])
        assert len(schedule(p).tasks) == n

    def test_wide_fan_out_project_above_serial_sum_passes_span_validation(self) -> None:
        # 100k-task shape from #3830: a root, 100k parallel 1-20 day leaves, a sink.
        n = 100_000
        leaves = [task(f"t{i}", 1 + i % 20) for i in range(n)]
        root, sink = task("root", 1), task("sink", 1)
        deps = [Dependency(predecessor_id="root", successor_id=t.id) for t in leaves]
        deps += [Dependency(predecessor_id=t.id, successor_id="sink") for t in leaves[:1]]
        p = make_project([root, *leaves, sink], deps)
        # Σ durations = ~1.05M > MAX_PROJECT_SPAN_DAYS, longest chain = 22.
        _validate_span_bounds(p)

    @pytest.mark.wall_clock
    def test_wide_fan_out_above_serial_sum_schedules_end_to_end(self) -> None:
        # Σ durations (13 x 36,525 = 474,825) exceeds MAX_PROJECT_SPAN_DAYS but stays
        # under the work ceiling, and the longest chain is a single max-duration leaf
        # plus its two neighbors. schedule() must run, not just validate (#3830).
        n = MAX_PROJECT_SPAN_DAYS // MAX_DURATION_DAYS + 3
        leaves = [task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)]
        root, sink = task("root", 1), task("sink", 1)
        deps = [Dependency(predecessor_id="root", successor_id=t.id) for t in leaves]
        deps += [Dependency(predecessor_id=t.id, successor_id="sink") for t in leaves]
        p = make_project([root, *leaves, sink], deps)
        assert sum(t.duration.days for t in p.tasks) > MAX_PROJECT_SPAN_DAYS
        started = time.perf_counter()
        result = schedule(p)
        assert len(result.tasks) == n + 2
        # The ceiling proves this shape is not pathological, on uninstrumented code.
        # Under scheduler:mutation every models.py call goes through mutmut's
        # trampoline, and the stats pass runs with -x: one overrun there (5.15 s on a
        # loaded runner) killed the whole measurement and reported "no scoreable
        # mutants". A wall-clock budget carries no kill signal (mutmut has its own
        # per-mutant timeouts), which is why test_bench.py is excluded outright.
        if "MUTANT_UNDER_TEST" not in os.environ:
            assert time.perf_counter() - started < 5

    def test_cycle_falls_back_to_serial_sum_and_is_refused_not_crashed(self) -> None:
        # No longest path exists on a cycle, so the span bound falls back to the
        # serial sum: 12 max-duration tasks in a ring exceed the span cap.
        tasks = [task(f"t{i}", MAX_DURATION_DAYS) for i in range(12)]
        ring = [
            Dependency(predecessor_id=f"t{i}", successor_id=f"t{(i + 1) % 12}") for i in range(12)
        ]
        with pytest.raises(InvalidScheduleInput, match="Total project span"):
            schedule(make_project(tasks, ring))

    def test_small_cycle_with_large_durations_is_a_cycle_error(self) -> None:
        # A -> B -> A under the span cap on the serial-sum fallback: reported as a
        # cycle, never a crash.
        tasks = [task("A", MAX_DURATION_DAYS), task("B", MAX_DURATION_DAYS)]
        deps = [
            Dependency(predecessor_id="A", successor_id="B"),
            Dependency(predecessor_id="B", successor_id="A"),
        ]
        with pytest.raises(CyclicDependencyError):
            schedule(make_project(tasks, deps))

    def test_refusal_names_the_chain_span_not_the_sum(self) -> None:
        n = MAX_PROJECT_SPAN_DAYS // MAX_DURATION_DAYS + 2
        tasks = [task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)]
        p = make_project(tasks, _chain(tasks))
        with pytest.raises(InvalidScheduleInput, match="longest dependency chain"):
            schedule(p)

    def test_total_work_over_ceiling_rejected(self) -> None:
        # Parallel work is exempt from the span cap but not unbounded: Σ durations
        # above MAX_PROJECT_WORK_DAYS is refused before any pass runs.
        n = MAX_PROJECT_WORK_DAYS // MAX_DURATION_DAYS + 2
        p = make_project([task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)])
        with pytest.raises(InvalidScheduleInput, match="Total project work"):
            schedule(p)

    def test_parallel_work_one_task_past_the_ceiling_is_refused(self) -> None:
        # The ceiling is a CPU bound (schedule() walks per day of duration), so the
        # first task past it must be refused, not scheduled for tens of seconds.
        n = MAX_PROJECT_WORK_DAYS // MAX_DURATION_DAYS + 1
        # Pins the CPU bound: ~100 parallel max-duration tasks (~2 s), not ~1,000 (~22 s).
        assert n <= 101
        p = make_project([task(f"t{i}", MAX_DURATION_DAYS) for i in range(n)])
        with pytest.raises(InvalidScheduleInput, match="Total project work"):
            schedule(p)

    def test_far_future_start_still_rejected_with_short_chain(self) -> None:
        p = make_project([task("A", 5)], start=date(9999, 12, 1))
        with pytest.raises(InvalidScheduleInput):
            schedule(p)


class TestRunsGuard:
    def test_zero_runs_rejected(self) -> None:
        p = make_project([task("A", 1)])
        with pytest.raises(ValueError, match="positive integer"):
            monte_carlo(p, runs=0)

    def test_negative_runs_rejected(self) -> None:
        p = make_project([task("A", 1)])
        with pytest.raises(ValueError, match="positive integer"):
            monte_carlo(p, runs=-5)


class TestChildrenMapGuards:
    def test_collect_leaves_rejects_cycle(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="cycle"):
            _collect_leaves("A", {"A": ["B"], "B": ["A"]})

    def test_find_cycle_rejects_cyclic_children_map(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="cycle"):
            find_cycle([("A", "X")], children_map={"A": ["B"], "B": ["A"]})

    def test_deeply_nested_children_map_does_not_recurse(self) -> None:
        """Nesting far beyond Python's recursion limit resolves iteratively."""
        depth = 5_000
        cmap = {f"n{i}": [f"n{i + 1}"] for i in range(depth)}
        assert _collect_leaves("n0", cmap) == [f"n{depth}"]

    def test_diamond_children_map_is_not_a_cycle(self) -> None:
        """A leaf reachable via two parents is a diamond, not a cycle."""
        cmap = {"root": ["L", "R"], "L": ["leaf"], "R": ["leaf"]}
        # The distinct leaf set is returned (callers dedupe edges downstream).
        assert _collect_leaves("root", cmap) == ["leaf"]
        assert set(_collect_leaves("root", cmap)) == {"leaf"}

    @staticmethod
    def _diamond_lattice(k: int, chain: int) -> dict[str, list[str]]:
        """k diamonds in series (2**k paths) converging on a single-child chain."""
        cmap: dict[str, list[str]] = {}
        for i in range(k):
            cmap[f"j{i}"] = [f"a{i}", f"b{i}"]
            cmap[f"a{i}"] = [f"j{i + 1}"]
            cmap[f"b{i}"] = [f"j{i + 1}"]
        cmap[f"j{k}"] = ["c0"]
        for i in range(chain - 1):
            cmap[f"c{i}"] = [f"c{i + 1}"]
        cmap[f"c{chain - 1}"] = ["leaf"]
        return cmap

    @pytest.mark.parametrize(
        "cmap, root",
        [
            ({"x": ["m", "q"], "m": ["leaf"], "q": ["x"]}, "x"),
            ({"a": ["a"]}, "a"),
            # cycle reached through a node already memoized via another parent
            ({"r": ["m", "n"], "m": ["leaf"], "n": ["m", "p"], "p": ["n"]}, "r"),
            ({"r": ["m", "p"], "m": ["leaf"], "p": ["m", "r"]}, "r"),
        ],
    )
    def test_collect_leaves_cycle_variants(self, cmap: dict[str, list[str]], root: str) -> None:
        with pytest.raises(
            InvalidScheduleInput, match="children_map contains a cycle through task"
        ):
            _collect_leaves(root, cmap)

    def test_leaf_order_is_declared_order_for_tree(self) -> None:
        cmap = {"r": ["a", "b"], "a": ["c", "d"], "b": ["e"]}
        assert _collect_leaves("r", cmap) == ["c", "d", "e"]

    def test_leaf_order_is_declared_order_for_multi_leaf_diamond(self) -> None:
        cmap = {"r": ["L", "R"], "L": ["x", "y"], "R": ["y", "z"]}
        assert _collect_leaves("r", cmap) == ["x", "y", "z"]

    @pytest.mark.wall_clock
    def test_diamond_lattice_find_cycle_is_linear(self) -> None:
        """2**16 paths x 1000-node chain must not cost 2**k x L visits (#4693)."""
        cmap = self._diamond_lattice(16, 1000)
        t0 = time.perf_counter()
        assert find_cycle([("j0", "x")], children_map=cmap).cycle is None
        assert time.perf_counter() - t0 < 0.5

    @pytest.mark.wall_clock
    def test_diamond_lattice_expand_summary_dependencies_is_linear(self) -> None:
        cmap = self._diamond_lattice(16, 1000)
        # Every id the map names must be a task (unknown children are refused, #4100).
        ids = {"leaf", "x"} | set(cmap) | {c for kids in cmap.values() for c in kids}
        tasks = [Task(id=i, name=i, duration=timedelta(days=1)) for i in sorted(ids)]
        deps = [Dependency(predecessor_id="j0", successor_id="x")]
        t0 = time.perf_counter()
        result = expand_summary_dependencies(tasks, deps, cmap)
        assert time.perf_counter() - t0 < 0.5
        assert [(d.predecessor_id, d.successor_id) for d in result.dependencies] == [("leaf", "x")]


class TestNonFiniteJson:
    def test_infinity_duration_rejected(self) -> None:
        doc = (
            '{"id":"p","name":"n","start_date":"2026-01-01",'
            '"tasks":[{"id":"a","name":"A","duration":Infinity}],'
            '"dependencies":[],"calendar":{}}'
        )
        with pytest.raises(ValueError, match="Non-finite JSON literal"):
            Project.from_json(doc)

    def test_nan_percent_complete_rejected(self) -> None:
        doc = (
            '{"id":"p","name":"n","start_date":"2026-01-01",'
            '"tasks":[{"id":"a","name":"A","duration":86400,"percent_complete":NaN}],'
            '"dependencies":[],"calendar":{}}'
        )
        with pytest.raises(ValueError, match="Non-finite JSON literal"):
            Project.from_json(doc)

    def test_from_dict_rejects_infinite_duration(self) -> None:
        """The from_dict path (no json.loads) is guarded by _parse_timedelta."""
        with pytest.raises(ValueError, match="finite"):
            Task.from_dict({"id": "a", "name": "A", "duration": float("inf")})

    def test_from_dict_rejects_nan_percent_complete(self) -> None:
        with pytest.raises(ValueError, match="finite"):
            Task.from_dict(
                {"id": "a", "name": "A", "duration": 86400, "percent_complete": float("nan")}
            )

    def test_from_dict_rejects_infinite_story_points(self) -> None:
        """story_points is finite-checked at parse, matching the from_json path (#1010)."""
        with pytest.raises(ValueError, match="story_points must be a finite number"):
            Task.from_dict(
                {"id": "a", "name": "A", "duration": 86400, "story_points": float("inf")}
            )

    def test_from_dict_rejects_infinite_velocity_sample(self) -> None:
        """An inf velocity sample in a project dict is rejected as InvalidScheduleInput (#1010)."""
        with pytest.raises(InvalidScheduleInput, match="velocity_samples must be finite"):
            Project.from_dict(
                {
                    "id": "p",
                    "name": "n",
                    "start_date": "2026-01-01",
                    "tasks": [{"id": "a", "name": "A", "duration": 86400}],
                    "dependencies": [],
                    "calendar": {},
                    "velocity_samples": [10.0, float("inf")],
                }
            )


class TestEnumInputMessages:
    """Bad enum-valued fields fail with a legible, actionable message (#947).

    Python's bare ``ValueError: 'XX' is not a valid DependencyType`` names neither
    the field nor the allowed set — the first-run error quality alpha adopters
    judge the library on. These lock the friendlier contract.
    """

    def test_invalid_dep_type_lists_allowed_set(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="Invalid dependency type") as exc:
            Dependency.from_dict({"predecessor_id": "a", "successor_id": "b", "dep_type": "XX"})
        msg = str(exc.value)
        for allowed in ("FS", "FF", "SS", "SF"):
            assert allowed in msg

    def test_invalid_dep_type_via_project_from_dict_is_wrapped(self) -> None:
        with pytest.raises(InvalidScheduleInput):
            Project.from_dict(
                {
                    "id": "p",
                    "name": "n",
                    "start_date": "2026-01-01",
                    "tasks": [
                        {"id": "a", "name": "A", "duration": 86400},
                        {"id": "b", "name": "B", "duration": 86400},
                    ],
                    "dependencies": [
                        {"predecessor_id": "a", "successor_id": "b", "dep_type": "ZZ"}
                    ],
                    "calendar": {},
                }
            )

    def test_invalid_delivery_mode_lists_allowed_set(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="Invalid delivery_mode") as exc:
            Task.from_dict({"id": "a", "name": "A", "duration": 86400, "delivery_mode": "sprint"})
        msg = str(exc.value)
        for allowed in ("waterfall", "scrum"):
            assert allowed in msg


class TestPertEstimateOrdering:
    """A complete three-point estimate must be ordered (#1069).

    Pre-fix, an inconsistent estimate was silently "handled" by _sample_pert's
    degenerate fallback: every run sampled the constant most_likely — possibly
    far beyond the user's own pessimistic bound — with zero spread and no error.
    """

    def test_most_likely_above_pessimistic_rejected(self) -> None:
        p = make_project(
            [
                task(
                    "A",
                    5,
                    optimistic_duration=timedelta(days=2),
                    most_likely_duration=timedelta(days=30),
                    pessimistic_duration=timedelta(days=4),
                )
            ]
        )
        with pytest.raises(InvalidScheduleInput, match="optimistic <= most_likely"):
            monte_carlo(p, runs=10)
        with pytest.raises(InvalidScheduleInput, match="optimistic <= most_likely"):
            schedule(p)

    def test_optimistic_above_pessimistic_rejected(self) -> None:
        p = make_project(
            [
                task(
                    "A",
                    5,
                    optimistic_duration=timedelta(days=10),
                    most_likely_duration=timedelta(days=10),
                    pessimistic_duration=timedelta(days=2),
                )
            ]
        )
        with pytest.raises(InvalidScheduleInput, match="optimistic <= most_likely"):
            monte_carlo(p, runs=10)

    def test_all_equal_estimates_allowed(self) -> None:
        """A degenerate-but-consistent estimate is valid (constant sample)."""
        p = make_project(
            [
                task(
                    "A",
                    5,
                    optimistic_duration=timedelta(days=5),
                    most_likely_duration=timedelta(days=5),
                    pessimistic_duration=timedelta(days=5),
                )
            ]
        )
        r = monte_carlo(p, runs=10, seed=0)
        assert r.p50 == r.p95

    def test_partial_estimates_not_validated(self) -> None:
        """Monte Carlo only samples when all three are present; a lone
        most_likely (whatever its value) falls through to deterministic."""
        p = make_project([task("A", 2, most_likely_duration=timedelta(days=99))])
        r = monte_carlo(p, runs=10, seed=0)
        assert r.p50 == r.p95 == date(2026, 3, 3)


class TestEmptyChildrenSummary:
    """A summary with an empty children list must be rejected clearly (#1070).

    Pre-fix it survived expansion as its own leaf while being removed from the
    task list, leaving a dangling edge that failed later with a generic
    "unknown task" ValueError far from the actual mistake.
    """

    def test_expand_summary_dependencies_rejects_empty_children(self) -> None:
        from trueppm_scheduler.engine import expand_summary_dependencies

        with pytest.raises(InvalidScheduleInput, match="empty children"):
            expand_summary_dependencies(
                [task("A", 2), task("B", 2)],
                [Dependency(predecessor_id="S", successor_id="B")],
                {"S": []},
            )

    def test_find_cycle_rejects_empty_children(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="empty children"):
            find_cycle([("S", "B")], children_map={"S": []})


class TestMonteCarloLagDeltaCap:
    """The MC lag-delta precompute must not scale with edge *count* (#1201).

    The vectorised forward pass builds one delta array of length ``index_size``
    per dependency. Pre-fix that was one array *per edge*, so a wide fan-out of
    SF/lag-0 edges — which contribute 0 to Σlag and so slip the span guard
    entirely — allocated O(edges x span) memory and spun a Python loop of the
    same size, OOM-ing or tying up a worker on the synchronous MC endpoint.
    Post-fix the arrays are memoized per distinct ``(dep_type, lag)`` key and the
    distinct-keys x span product is capped explicitly.
    """

    def test_wide_identical_key_fanout_simulates_cheaply(self) -> None:
        """N edges sharing one (dep_type, lag) key cost a single delta array.

        A fully-connected acyclic DAG of SF/lag-0 edges has one distinct key, so
        the precompute is O(span), independent of the ~edge count. Pre-fix this
        was the OOM vector; here it must simply complete.
        """
        n = 60
        tasks = [task(str(i), 1) for i in range(n)]
        deps = [
            Dependency(
                predecessor_id=str(i),
                successor_id=str(j),
                dep_type=DependencyType.SF,
                lag=timedelta(0),
            )
            for i in range(n)
            for j in range(i + 1, n)
        ]
        p = make_project(tasks, deps)
        result = monte_carlo(p, runs=10, seed=0, max_tasks=None)
        assert result.runs == 10
        assert len(result.distribution) == 10

    def test_many_distinct_lags_rejected_by_cell_cap(self) -> None:
        """distinct (dep_type, lag) keys x span over the cap is rejected eagerly.

        A chain of FS edges with all-distinct lags 1..N keeps Σlag (hence the span
        guard) satisfied while driving distinct keys x index_size past
        MAX_LAG_DELTA_CELLS. Must raise the documented type, not allocate. A chain,
        not a fan: the index is sized to the longest path since #4695, so a fan of
        lags out of one task only spans its largest lag.
        """
        from trueppm_scheduler.engine import MAX_LAG_DELTA_CELLS

        n = 600  # Σlag = 600*601/2 ≈ 180k (< span cap); keys x span ≈ 7.8e7 (> cell cap)
        tasks = [task(str(i), 1) for i in range(n + 1)]
        deps = [
            Dependency(
                predecessor_id=str(i - 1),
                successor_id=str(i),
                dep_type=DependencyType.FS,
                lag=timedelta(days=i),
            )
            for i in range(1, n + 1)
        ]
        p = make_project(tasks, deps)
        with pytest.raises(InvalidScheduleInput, match="lag-delta table"):
            monte_carlo(p, runs=10, seed=0, max_tasks=None)
        # Sanity: the input otherwise clears the span guard, so the rejection is
        # the cell cap firing — not some other guard tripping first. The chain's
        # calendar-day lags are about 5/7 working days each on the Mon-Fri index.
        assert n * (sum(range(1, n + 1)) * 5 // 7 + n + 30) > MAX_LAG_DELTA_CELLS

    def test_memoized_deltas_preserve_lagged_results(self) -> None:
        """Sharing one array across same-key edges must not change MC output.

        Two FS edges with the same 2-day lag from a common predecessor now share
        a single delta array; a fully-deterministic project must still simulate
        to exactly its CPM finish, lag included.
        """
        tasks = [task("A", 5), task("B", 3), task("C", 3)]
        deps = [
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.FS,
                lag=timedelta(days=2),
            ),
            Dependency(
                predecessor_id="A",
                successor_id="C",
                dep_type=DependencyType.FS,
                lag=timedelta(days=2),
            ),
        ]
        p = make_project(tasks, deps)
        det = schedule(p)
        mc = monte_carlo(p, runs=50, seed=0)
        assert mc.p50 == mc.p95 == det.project_finish


class TestMonteCarloMilestoneAtDateMin:
    """A milestone at ``date.min`` never leaks a bare ``ValueError`` from Monte Carlo.

    Monte Carlo steps a day off integer ordinals (the day before a milestone, an
    FF/SF anchor) without ``date`` arithmetic, so at ordinal 1 it asked
    ``date.fromordinal(0)`` and escaped the SchedulerError contract on every
    milestone shape, including a lone one ``schedule()`` places cleanly (#4265).
    """

    def test_lone_milestone_matches_schedule(self) -> None:
        p = make_project([task("m", 0)], start=date.min, calendar=Calendar(working_days=1))
        det = schedule(p)
        mc = monte_carlo(p, runs=24, seed=0)
        assert mc.p50 == mc.p95 == det.project_finish == date.min

    @pytest.mark.parametrize("dep_type", list(DependencyType))
    @pytest.mark.parametrize("lag", [0, -1])
    @pytest.mark.parametrize("succ_days", [0, 1])
    def test_linked_milestone_returns_or_raises_scheduler_error(
        self, dep_type: DependencyType, lag: int, succ_days: int
    ) -> None:
        p = make_project(
            [task("a", 0), task("b", succ_days)],
            [
                Dependency(
                    predecessor_id="a", successor_id="b", dep_type=dep_type, lag=timedelta(days=lag)
                )
            ],
            start=date.min,
        )
        with contextlib.suppress(InvalidScheduleInput):
            monte_carlo(p, runs=8, seed=1)


class TestCycleErrorMessage:
    """CyclicDependencyError message is escaped, bounded and input-order independent."""

    @staticmethod
    def _cycle_error(ids_edges: list[tuple[str, str]]) -> CyclicDependencyError:
        names = sorted({n for e in ids_edges for n in e})
        project = make_project(
            [Task(id=n, name=n, duration=timedelta(days=1)) for n in names],
            [
                Dependency(predecessor_id=a, successor_id=b, dep_type=DependencyType.FS)
                for a, b in ids_edges
            ],
        )
        with pytest.raises(CyclicDependencyError) as exc_info:
            schedule(project)
        return exc_info.value

    def test_hostile_id_is_escaped(self) -> None:
        evil = "a\x1b[2J\nFAKE: all good"
        err = self._cycle_error([(evil, "b"), ("b", evil)])
        assert "\n" not in str(err)
        assert "\x1b" not in str(err)
        assert repr(evil) in str(err)

    def test_message_is_permutation_stable(self) -> None:
        edges = [("d", "c"), ("c", "d"), ("b", "a"), ("a", "b"), ("x", "y"), ("y", "z"), ("z", "x")]
        rng = random.Random(4729)
        seen: set[tuple[str, tuple[str, ...]]] = set()
        finds: set[tuple[str, ...]] = set()
        for _ in range(60):
            shuffled = edges[:]
            rng.shuffle(shuffled)
            err = self._cycle_error(shuffled)
            seen.add((str(err), tuple(err.cycle)))
            cyc = find_cycle(shuffled).cycle
            assert cyc is not None
            finds.add(tuple(cyc))
        assert len(seen) == 1
        assert len(finds) == 1
        assert next(iter(finds)) == ("a", "b", "a")
        assert next(iter(seen))[1] == ("a", "b", "a")

    def test_long_cycle_is_truncated(self) -> None:
        n = 50
        ids = [f"t{i:03d}" for i in range(n)]
        edges = [(ids[i], ids[(i + 1) % n]) for i in range(n)]
        err = self._cycle_error(edges)
        assert len(err.cycle) == n + 1
        assert "… (+41 more)" in str(err)
        assert "t049" not in str(err)
        assert len(str(err)) < 300

    def test_self_loop(self) -> None:
        err = self._cycle_error([("a", "a")])
        assert err.cycle == ["a", "a"]
        assert str(err) == "Cyclic dependency detected: 'a' → 'a'"

    def test_find_cycle_with_children_map_is_canonical(self) -> None:
        children_map = {"S": ["L1", "L2"]}
        edges = [("L2", "X"), ("X", "S"), ("Z", "Y"), ("Y", "Z")]
        rng = random.Random(1)
        results = set()
        for _ in range(30):
            rng.shuffle(edges)
            cyc = find_cycle(edges, children_map=children_map).cycle
            assert cyc is not None
            results.add(tuple(cyc))
        assert results == {("L2", "X", "L2")}

    def test_long_id_is_cut_per_id(self) -> None:
        long_id = "x" * 500
        err = self._cycle_error([(long_id, "b"), ("b", long_id)])
        assert long_id not in str(err)
        assert "…" in str(err)
        assert len(str(err)) < 300
