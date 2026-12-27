"""``derive_value(result=...)`` with a result that is not this project's (#5025).

A result kept from another project, or from an older version of this one, used to answer
with its own dates explained by the project's links. It is refused now when it can be
told apart: by its project id, or by a task input that differs. What a result holds no
copy of (links, calendars, ``start_date``, ``status_date``) stays the caller's contract.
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
    Dependency,
    InvalidScheduleInput,
    Project,
    SchedulerError,
    Task,
    UnknownTaskError,
    derive_value,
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


def test_a_result_row_missing_from_the_project_is_ignored() -> None:
    larger = _project()
    larger.tasks.insert(0, _task("Z", 1))
    result = schedule(larger)
    assert derive_value(_project(), "B", "early_start", result=result).value == "2026-01-08"


def test_a_mismatch_after_an_unscheduled_task_is_still_found() -> None:
    old = schedule(_project())
    changed = _project(a_days=8)
    changed.tasks.insert(0, _task("new", 1))
    assert "task 'A' has duration" in _refusal(changed, old)


def test_the_documented_contract_a_changed_link_or_an_in_place_edit_is_not_seen() -> None:
    """Pins what the docstring and README say is *not* detected."""
    old = schedule(_project())
    relinked = _project()
    relinked.dependencies[0].lag = D(days=7)
    assert derive_value(relinked, "B", "early_start", result=old).value == "2026-01-08"
    edited = _project()
    kept = schedule(edited)
    edited.tasks[0].duration = D(days=8)
    assert derive_value(edited, "B", "early_start", result=kept).value == "2026-01-08"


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
    with pytest.raises(UnknownTaskError, match=r"'S'.*not in the supplied result") as exc:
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
