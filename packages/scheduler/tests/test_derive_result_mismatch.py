"""``derive_value(result=...)`` with a result that is not this project's (#5025).

A result kept from another project, or from an older version of this one, used to answer
with its own dates explained by the project's links. It is refused now when it can be
told apart: by its project id, its task ids, or a task input that differs. What a result
holds no copy of (links, calendars, ``start_date``, ``status_date``) stays the caller's
contract.
"""

from __future__ import annotations

import copy
import pickle
from collections.abc import Callable
from dataclasses import replace
from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    Quantity,
    SchedulerError,
    Task,
    UnknownTaskError,
    derive_value,
    expand_summary_dependencies,
    schedule,
)

D = timedelta


def _task(tid: str, days: int, **fields: Any) -> Task:
    return Task(id=tid, name=tid, duration=D(days=days), **fields)


def _project(pid: str = "p", a_days: int = 3) -> Project:
    return Project(
        id=pid,
        name=pid,
        start_date=date(2026, 1, 5),
        tasks=[_task("A", a_days), _task("B", 2)],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
    )


def _refusal(project: Project, result: Any, task_id: str = "B") -> str:
    with pytest.raises(InvalidScheduleInput) as exc:
        derive_value(project, task_id, "early_start", result=result)
    return str(exc.value)


def test_a_stale_result_is_refused_not_used() -> None:
    # The reported case: B starts 2026-01-08 in the old result and 2026-01-15 in fact.
    old = schedule(_project())
    changed = _project(a_days=8)
    assert _refusal(changed, old) == (
        "The supplied result does not match the project: task 'A' has duration "
        "datetime.timedelta(days=8) in the project and datetime.timedelta(days=3) "
        "in the result. Re-run schedule()."
    )
    assert derive_value(changed, "B", "early_start").value == "2026-01-15"


def test_a_foreign_result_with_the_same_task_ids_is_refused() -> None:
    assert _refusal(_project("p"), schedule(_project("q"))) == (
        "The supplied result is for project 'q', not 'p'."
    )


@pytest.mark.parametrize(
    ("name", "value", "shown"),
    [
        ("planned_start", date(2026, 1, 5), "datetime.date(2026, 1, 5)"),
        ("percent_complete", 40.0, "40.0"),
        ("actual_start", date(2026, 1, 5), "datetime.date(2026, 1, 5)"),
        ("actual_finish", date(2026, 1, 7), "datetime.date(2026, 1, 7)"),
        ("calendar_id", "n", "'n'"),
        ("zero_remaining", True, "True"),
        ("live_day_end_on", date(2026, 1, 7), "datetime.date(2026, 1, 7)"),
        ("live_link_on", date(2026, 1, 7), "datetime.date(2026, 1, 7)"),
        ("live_link_at_day_end", True, "True"),
    ],
)
def test_every_input_a_date_comes_from_is_compared(name: str, value: Any, shown: str) -> None:
    old = _project()
    old.calendars = {"n": Calendar()}
    result = schedule(old)
    changed = copy.deepcopy(old)
    before = getattr(changed.tasks[1], name)
    setattr(changed.tasks[1], name, value)
    assert _refusal(changed, result, "A") == (
        f"The supplied result does not match the project: task 'B' has {name} {shown} "
        f"in the project and {before!r} in the result. Re-run schedule()."
    )


@pytest.mark.parametrize("carry", [lambda r: pickle.loads(pickle.dumps(r)), copy.deepcopy, replace])
def test_a_copied_result_of_the_same_project_is_accepted(carry: Callable[[Any], Any]) -> None:
    project = _project()
    result = schedule(project)
    direct = derive_value(project, "B", "early_start", result=result)
    assert derive_value(project, "B", "early_start", result=carry(result)) == direct
    assert derive_value(copy.deepcopy(project), "B", "early_start", result=result) == direct


def test_an_input_no_date_comes_from_is_not_compared() -> None:
    project = _project()
    result = schedule(project)
    renamed = _project()
    renamed.tasks[0].name = "renamed"
    renamed.tasks[0].story_points = 5.0
    assert derive_value(renamed, "B", "early_start", result=result).value == "2026-01-08"


def _with(*extra: str) -> Project:
    """:func:`_project` plus one unlinked 30-day task per id."""
    project = _project()
    project.tasks += [_task(tid, 30) for tid in extra]
    return project


def _ids_refusal(project: Project, result: Any, quantity: str) -> str:
    with pytest.raises(UnknownTaskError) as exc:
        derive_value(project, "B", quantity, result=result)
    assert isinstance(exc.value, SchedulerError)
    return str(exc.value)


@pytest.mark.parametrize(
    ("quantity", "without_z", "with_z"),
    [("late_finish", "2026-01-09", "2026-02-13"), ("total_float", 0, 25)],
)
def test_a_task_linked_to_nothing_added_or_removed_is_refused(
    quantity: str, without_z: Any, with_z: Any
) -> None:
    """Z has no link, but its finish is the project's, which every late date starts from."""
    assert derive_value(_with(), "B", quantity).value == without_z
    assert derive_value(_with("Z"), "B", quantity).value == with_z
    assert _ids_refusal(_with("Z"), schedule(_with()), quantity) == (
        "The supplied result does not match the project: task ids differ "
        "(in project but not result: 'Z'). Re-run schedule()."
    )
    assert _ids_refusal(_with(), schedule(_with("Z")), quantity) == (
        "The supplied result does not match the project: task ids differ "
        "(in result but not project: 'Z'). Re-run schedule()."
    )


def test_ids_that_differ_both_ways_are_all_named_and_the_list_is_capped() -> None:
    assert _ids_refusal(_with("Y", "X"), schedule(_with("Z", "W")), "early_start") == (
        "The supplied result does not match the project: task ids differ "
        "(in project but not result: 'Y', 'X'; in result but not project: 'Z', 'W'). "
        "Re-run schedule()."
    )
    many = [f"n{i}" for i in range(12)]
    capped = ", ".join(f"'n{i}'" for i in range(10)) + ", … (+2 more)"
    assert f"in project but not result: {capped})" in _ids_refusal(
        _with(*many), schedule(_with()), "early_start"
    )
    assert f"in result but not project: {capped})" in _ids_refusal(
        _with(), schedule(_with(*many)), "early_start"
    )


def test_a_changed_input_is_found_behind_an_unchanged_task() -> None:
    old = schedule(_with("Z"))
    changed = _with("Z")
    changed.tasks[2].duration = D(days=31)
    assert "task 'Z' has duration" in _refusal(changed, old)


def test_the_result_of_a_wbs_project_explains_the_expanded_project() -> None:
    """``schedule()`` leaves the summary row out, as the expanded project does."""
    wbs = _project()
    wbs.tasks.append(_task("S", 0))
    wbs.children_map = {"S": ["A", "B"]}
    result = schedule(wbs)
    assert {t.id for t in result.tasks} == {"A", "B"}
    tasks, dependencies = expand_summary_dependencies(wbs.tasks, wbs.dependencies, wbs.children_map)
    leaves = replace(wbs, tasks=tasks, dependencies=dependencies, children_map=None)
    for quantity in Quantity:
        reused = derive_value(leaves, "B", quantity, result=result)
        assert reused == derive_value(leaves, "B", quantity)


def _lag(p: Project) -> None:
    p.dependencies[0].lag = D(days=7)


def _dep_type(p: Project) -> None:
    p.dependencies[0].dep_type = DependencyType.SS


def _drop_link(p: Project) -> None:
    p.dependencies.clear()


def _start_date(p: Project) -> None:
    p.start_date = date(2026, 1, 12)


def _status_date(p: Project) -> None:
    p.status_date = date(2026, 1, 19)


def _working_days(p: Project) -> None:
    p.calendar = Calendar(working_days=0b0000011)


def _exceptions(p: Project) -> None:
    p.calendar = Calendar(exceptions=[DateRange(start=date(2026, 1, 5), end=date(2026, 1, 6))])


def _task_calendar(p: Project) -> None:
    p.calendars = {"n": Calendar(working_days=0b0000001)}


@pytest.mark.parametrize(
    "change",
    [
        _lag,
        _dep_type,
        _drop_link,
        _start_date,
        _status_date,
        _working_days,
        _exceptions,
        _task_calendar,
    ],
)
def test_the_documented_list_of_changes_that_are_not_seen(
    change: Callable[[Project], None],
) -> None:
    """Every input a date comes from that a result keeps no copy of, one by one.

    Together with ``_ROW_INPUTS`` this is every input: an entry that starts being
    refused belongs out of the docstring, the README and the scheduler page.
    """

    def build() -> Project:
        project = _project()
        project.calendars = {"n": Calendar()}
        project.tasks[1].calendar_id = "n"
        return project

    old = schedule(build())
    changed = build()
    change(changed)
    stale = derive_value(changed, "B", "early_finish", result=old).value
    assert stale == derive_value(build(), "B", "early_finish").value
    assert stale != derive_value(changed, "B", "early_finish").value


def test_a_project_edited_in_place_is_not_seen() -> None:
    """The shortcut for ``schedule()``'s own object compares nothing (documented)."""
    edited = _project()
    kept = schedule(edited)
    edited.tasks[0].duration = D(days=8)
    assert derive_value(edited, "B", "early_start", result=kept).value == "2026-01-08"
    edited.tasks.append(_task("Z", 30))
    assert derive_value(edited, "B", "late_finish", result=kept).value == "2026-01-09"


def test_a_result_missing_a_milestone_successor_names_it() -> None:
    """The reported ``KeyError('S')``: the result predates S, a successor of milestone M."""
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 8, 3),
        tasks=[_task("A", 5), _task("M", 0), _task("S", 2), _task("X", 1)],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="M", lag=D(days=1)),
            Dependency(predecessor_id="M", successor_id="S"),
        ],
    )
    result = schedule(project)
    stale = replace(result, tasks=[t for t in result.tasks if t.id != "S"])
    with pytest.raises(UnknownTaskError, match=r"in project but not result: 'S'\)") as exc:
        derive_value(project, "X", "early_start", result=stale)
    assert isinstance(exc.value, SchedulerError)


def test_the_check_does_not_run_for_the_result_of_this_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import trueppm_scheduler.derive as derive_mod

    calls: list[object] = []
    monkeypatch.setattr(derive_mod, "_check_result_matches", lambda *a: calls.append(a))
    project = _project()
    result = schedule(project)
    derive_value(project, "B", "early_start", result=result)
    assert calls == []
    derive_value(project, "B", "early_start", result=pickle.loads(pickle.dumps(result)))
    assert len(calls) == 1
