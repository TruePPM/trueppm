"""``Project.children_map``: the WBS carried in the project contract (#4171, ADR-0599).

The field is applied by :func:`schedule` and :func:`monte_carlo` through
:func:`expand_summary_dependencies`, so a project carrying it must schedule exactly
as the same project expanded by the caller beforehand (the API's path today).
"""

from __future__ import annotations

import json
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    CostAssignment,
    CostModel,
    CyclicDependencyError,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    Task,
    derive_value,
    expand_summary_dependencies,
    monte_carlo,
    perturb_task_duration,
    schedule,
)

FS = DependencyType.FS


def _task(tid: str, days: int = 5, *, spread: bool = False) -> Task:
    if spread:
        return Task(
            id=tid,
            name=tid,
            duration=timedelta(days=days),
            optimistic_duration=timedelta(days=max(days - 2, 1)),
            pessimistic_duration=timedelta(days=days + 6),
        )
    return Task(id=tid, name=tid, duration=timedelta(days=days))


def _dep(pred: str, succ: str, dep_type: DependencyType = FS) -> Dependency:
    return Dependency(predecessor_id=pred, successor_id=succ, dep_type=dep_type)


def _project(
    tasks: list[Task],
    deps: list[Dependency],
    children_map: dict[str, list[str]] | None,
) -> Project:
    return Project(
        id="p",
        name="P",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        children_map=children_map,
    )


def _pre_expanded(project: Project) -> Project:
    """The caller-side path: expand first, then schedule a flat project."""
    assert project.children_map is not None
    leaf_tasks, deps = expand_summary_dependencies(
        project.tasks, project.dependencies, project.children_map
    )
    return _project(leaf_tasks, deps, None)


def _summary_to_leaf() -> Project:
    """Summary ``S`` (children S1 5d, S2 9d) FS-> leaf ``T``."""
    return _project(
        [_task("S", 1), _task("S1", 5), _task("S2", 9), _task("T", 3)],
        [_dep("S", "T")],
        {"S": ["S1", "S2"]},
    )


def _summary_to_summary() -> Project:
    """Nested ``A`` (A1, sub-summary AB of AB1/AB2) FS-> summary ``B`` (B1, B2) fan-out."""
    return _project(
        [
            _task("A", 1),
            _task("A1", 4),
            _task("AB", 1),
            _task("AB1", 2),
            _task("AB2", 7),
            _task("B", 1),
            _task("B1", 3),
            _task("B2", 6),
        ],
        [_dep("A", "B"), _dep("AB1", "AB2")],
        {"A": ["A1", "AB"], "AB": ["AB1", "AB2"], "B": ["B1", "B2"]},
    )


def _rows(project: Project) -> dict[str, tuple[object, ...]]:
    result = schedule(project)
    return {
        t.id: (t.early_start, t.early_finish, t.late_start, t.late_finish, t.total_float)
        for t in result.tasks
    }


class TestRoundTrip:
    def test_absent_field_keeps_the_flat_document_unchanged(self) -> None:
        project = _project([_task("A")], [], None)
        doc = project.to_dict()
        # Flat documents stay byte-identical to the pre-#4171 form, which the
        # retiring Rust engine (deny_unknown_fields) still parses.
        assert "children_map" not in doc
        assert Project.from_dict(doc).children_map is None

    def test_empty_map_is_omitted_so_the_document_stays_flat(self) -> None:
        doc = _project([_task("A")], [], {}).to_dict()
        assert "children_map" not in doc
        assert Project.from_dict(doc).children_map is None

    def test_null_field_loads_as_none(self) -> None:
        doc = _project([_task("A")], [], None).to_dict()
        doc["children_map"] = None
        assert Project.from_dict(doc).children_map is None

    def test_field_round_trips_through_json(self) -> None:
        project = _summary_to_summary()
        reloaded = Project.from_json(project.to_json())
        assert reloaded.children_map == project.children_map
        assert reloaded.to_dict() == project.to_dict()
        assert schedule(reloaded).to_dict() == schedule(project).to_dict()

    def test_round_trip_copies_rather_than_aliases(self) -> None:
        project = _summary_to_leaf()
        doc = project.to_dict()
        doc["children_map"]["S"].append("T")
        assert project.children_map == {"S": ["S1", "S2"]}

    @pytest.mark.parametrize(
        "bad",
        [
            ["S"],
            "S",
            {"S": "S1"},
            {"S": [1]},
            {"S": [None]},
        ],
    )
    def test_malformed_shape_is_refused_on_both_paths(self, bad: object) -> None:
        doc = _summary_to_leaf().to_dict()
        doc["children_map"] = bad
        with pytest.raises(InvalidScheduleInput, match="children_map"):
            Project.from_json(json.dumps(doc))
        project = _summary_to_leaf()
        project.children_map = bad  # type: ignore[assignment]
        with pytest.raises(InvalidScheduleInput, match="children_map"):
            project.to_dict()
        with pytest.raises(InvalidScheduleInput, match="children_map"):
            schedule(project)

    def test_non_string_key_is_refused_on_the_object_path(self) -> None:
        project = _summary_to_leaf()
        project.children_map = {1: ["S1"]}  # type: ignore[dict-item]
        with pytest.raises(InvalidScheduleInput, match="non-string summary id"):
            project.to_dict()


class TestScheduleAppliesTheField:
    def test_summary_to_leaf_fs_matches_caller_expansion(self) -> None:
        project = _summary_to_leaf()
        rows = _rows(project)
        assert rows == _rows(_pre_expanded(project))
        # T waits for the LATER leaf (S2, 9 working days), not for S's own duration.
        assert set(rows) == {"S1", "S2", "T"}
        t_start = rows["T"][0]
        s2_finish = rows["S2"][1]
        assert isinstance(t_start, date) and isinstance(s2_finish, date)
        assert t_start > s2_finish

    def test_summary_to_summary_fan_out_matches_caller_expansion(self) -> None:
        project = _summary_to_summary()
        result = schedule(project)
        assert {t.id for t in result.tasks} == {"A1", "AB1", "AB2", "B1", "B2"}
        assert _rows(project) == _rows(_pre_expanded(project))
        assert result.to_dict() == schedule(_pre_expanded(project)).to_dict()

    def test_field_is_not_ignored(self) -> None:
        """Negative control: scheduling the same graph WITHOUT the map differs.

        If schedule() ignored ``children_map``, ``S`` would schedule as a 1-day leaf
        and ``T`` would start after it, well before ``S2`` finishes.
        """
        project = _summary_to_leaf()
        ignored = _project(project.tasks, project.dependencies, None)
        assert _rows(project) != _rows(ignored)
        assert "S" in _rows(ignored)

    def test_empty_map_schedules_flat(self) -> None:
        tasks = [_task("A"), _task("B")]
        assert _rows(_project(tasks, [_dep("A", "B")], {})) == _rows(
            _project(tasks, [_dep("A", "B")], None)
        )

    def test_input_project_is_not_mutated(self) -> None:
        project = _summary_to_summary()
        before = project.to_dict()
        schedule(project)
        monte_carlo(project, runs=20, seed=1)
        assert project.to_dict() == before


class TestScheduleRefusesThroughTheField:
    def test_ss_from_summary_is_refused(self) -> None:
        """ADR-0370: an SS link from a summary cannot be modeled on the fan-out."""
        project = _project(
            [_task("S"), _task("S1"), _task("S2"), _task("T")],
            [_dep("S", "T", DependencyType.SS)],
            {"S": ["S1", "S2"]},
        )
        with pytest.raises(InvalidScheduleInput, match="Start-to-Start"):
            schedule(project)
        with pytest.raises(InvalidScheduleInput, match="Start-to-Start"):
            monte_carlo(project, runs=10, seed=1)

    def test_cycle_in_map_is_refused(self) -> None:
        project = _project(
            [_task("S"), _task("R"), _task("L")],
            [],
            {"S": ["R"], "R": ["S", "L"]},
        )
        with pytest.raises(InvalidScheduleInput, match="cycle"):
            schedule(project)

    def test_empty_child_list_is_refused(self) -> None:
        project = _project([_task("S"), _task("A")], [], {"S": []})
        with pytest.raises(InvalidScheduleInput, match="empty children list"):
            schedule(project)

    def test_link_from_summary_into_its_own_leaf_is_a_cycle(self) -> None:
        project = _project(
            [_task("S"), _task("S1"), _task("S2")],
            [_dep("S", "S1")],
            {"S": ["S1", "S2"]},
        )
        with pytest.raises(CyclicDependencyError):
            schedule(project)


class TestPreExpandedConflict:
    """Rule: the field and caller-side expansion are mutually exclusive.

    A project carrying ``children_map`` must list its summaries un-expanded. One
    the caller already expanded (summaries stripped) with the map still attached is
    refused, rather than one description silently winning over the other.
    """

    def test_pre_expanded_project_with_map_attached_is_refused(self) -> None:
        project = _summary_to_leaf()
        expanded = _pre_expanded(project)
        expanded.children_map = project.children_map
        with pytest.raises(InvalidScheduleInput, match="not a task in this project"):
            schedule(expanded)
        with pytest.raises(InvalidScheduleInput, match="not a task in this project"):
            monte_carlo(expanded, runs=10, seed=1)

    def test_other_entry_points_refuse_rather_than_ignore(self) -> None:
        project = _summary_to_leaf()
        with pytest.raises(InvalidScheduleInput, match="applied only by schedule"):
            derive_value(project, "T", "early_start")
        # With a supplied result the refusal comes from derive_value's own guard and
        # _resolve_result's _validate_project, not from a milestone replay.
        with pytest.raises(InvalidScheduleInput, match="applied only by schedule"):
            derive_value(project, "T", "early_start", schedule(project))

    def test_cost_validate_refuses_a_summary_assignment(self) -> None:
        project = _summary_to_leaf()
        cm = CostModel(assignments=[CostAssignment(task_id="S", resource_id="r", rate=10.0)])
        with pytest.raises(InvalidScheduleInput, match="summary"):
            cm.validate(project)

    def test_cost_validate_applies_the_map_to_a_leaf_assignment(self) -> None:
        project = _summary_to_leaf()
        CostModel(assignments=[CostAssignment(task_id="S1", resource_id="r", rate=10.0)]).validate(
            project
        )

    def test_monte_carlo_refuses_a_summary_cost_or_target(self) -> None:
        project = _summary_to_leaf()
        cm = CostModel(assignments=[CostAssignment(task_id="S", resource_id="r", rate=10.0)])
        with pytest.raises(InvalidScheduleInput, match="summary"):
            monte_carlo(project, runs=10, seed=1, cost=cm)
        with pytest.raises(InvalidScheduleInput, match="summary"):
            monte_carlo(project, runs=10, seed=1, targets=["S"])

    def test_perturbing_a_summary_is_refused(self) -> None:
        """Its own duration is dropped before scheduling: a silent zero-impact what-if."""
        project = _summary_to_leaf()
        with pytest.raises(InvalidScheduleInput, match="is a summary in children_map"):
            perturb_task_duration(project, "S", 3)

    def test_perturbing_a_leaf_keeps_the_map(self) -> None:
        project = _summary_to_leaf()
        shifted = perturb_task_duration(project, "S2", 4)
        assert shifted.children_map == project.children_map
        t = {r.id: r for r in schedule(shifted).tasks}["T"]
        t_before = {r.id: r for r in schedule(project).tasks}["T"]
        assert t.early_start is not None and t_before.early_start is not None
        assert t.early_start > t_before.early_start


class TestMonteCarloAppliesTheField:
    def _spread_project(self) -> Project:
        return _project(
            [
                _task("S", 1),
                _task("S1", 5, spread=True),
                _task("S2", 9, spread=True),
                _task("T", 3, spread=True),
            ],
            [_dep("S", "T")],
            {"S": ["S1", "S2"]},
        )

    def test_matches_caller_expansion(self) -> None:
        project = self._spread_project()
        via_field = monte_carlo(project, runs=300, seed=7)
        via_caller = monte_carlo(_pre_expanded(project), runs=300, seed=7)
        assert via_field.to_dict() == via_caller.to_dict()

    def test_field_is_not_ignored(self) -> None:
        project = self._spread_project()
        ignored = _project(project.tasks, project.dependencies, None)
        assert (
            monte_carlo(project, runs=300, seed=7).to_dict()
            != monte_carlo(ignored, runs=300, seed=7).to_dict()
        )

    def test_max_tasks_counts_leaves(self) -> None:
        # Four tasks on input, three leaves after expansion: a cap of 3 admits it.
        monte_carlo(self._spread_project(), runs=10, seed=1, max_tasks=3)


class TestGraphExportAppliesTheField:
    def test_to_graph_exports_the_leaf_network(self) -> None:
        from trueppm_scheduler import to_graph

        project = _summary_to_summary()
        graph = to_graph(schedule(project), project)
        expected = to_graph(schedule(_pre_expanded(project)), _pre_expanded(project))
        assert graph.to_dict() == expected.to_dict()
