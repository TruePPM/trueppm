"""``derive_value(result=...)`` reads the whole project once per result, not per value.

Counted, not timed: the project's lists count how often they are iterated. The other
half is that the kept maps never outlive what they describe.
"""

from __future__ import annotations

import copy
import dataclasses
import pickle
import random
from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    Project,
    Quantity,
    ScheduleResult,
    Task,
    UnknownTaskError,
    derive_value,
    schedule,
)
from trueppm_scheduler.engine.results import _DERIVE_INDEX_ATTR

DAY = timedelta(days=1)
MON = date(2026, 1, 5)


class _Counted(list[Any]):
    """A list that counts its full iterations."""

    scans = 0

    def __iter__(self) -> Iterator[Any]:
        self.scans += 1
        return super().__iter__()


def _project(n: int = 40, *, milestones: bool = True, calendars: bool = True) -> Project:
    rng = random.Random(5457)
    tasks = [
        Task(
            id=f"t{i}",
            name=f"t{i}",
            duration=(0 if milestones and i % 5 == 0 else 3) * DAY,
            calendar_id="six" if calendars and i % 3 == 0 else None,
        )
        for i in range(n)
    ]
    links = sorted({(rng.randrange(max(0, i - 8), i), i) for i in range(1, n) for _ in range(2)})
    return Project(
        id="p",
        name="p",
        start_date=MON,
        calendars={"six": Calendar(working_days=0b0111111)} if calendars else None,
        tasks=_Counted(tasks),
        dependencies=_Counted(
            Dependency(
                predecessor_id=f"t{a}",
                successor_id=f"t{b}",
                dep_type=rng.choice(tuple(DependencyType)),
                lag=rng.choice((0, 0, 1)) * DAY,
            )
            for a, b in links
        ),
    )


def _explain_all(project: Project, result: ScheduleResult) -> list[object]:
    return [derive_value(project, t, q, result) for t in _ids(result) for q in Quantity]


def _ids(result: ScheduleResult) -> list[str]:
    return [result.tasks[i].id for i in range(len(result.tasks))]


@pytest.mark.parametrize("milestones", [True, False])
@pytest.mark.parametrize("calendars", [True, False])
def test_a_second_call_reads_no_whole_list(milestones: bool, calendars: bool) -> None:
    project = _project(milestones=milestones, calendars=calendars)
    result = schedule(project)
    result.tasks = _Counted(result.tasks)
    lists = (project.tasks, project.dependencies, result.tasks)

    before = [lst.scans for lst in lists]  # type: ignore[attr-defined]
    derive_value(project, "t7", Quantity.EARLY_FINISH, result)
    first = [lst.scans for lst in lists]  # type: ignore[attr-defined]
    # Positive control: the counter sees the scans that build the index.
    assert all(after > was for after, was in zip(first, before, strict=True))

    _explain_all(project, result)
    assert [lst.scans for lst in lists] == first  # type: ignore[attr-defined]


@pytest.mark.parametrize("milestones", [True, False])
def test_the_kept_index_changes_no_answer(milestones: bool) -> None:
    """Every value equals the one a result with no kept state gives."""
    project = _project(milestones=milestones)
    result = schedule(project)
    kept = _explain_all(project, result)
    assert getattr(result, _DERIVE_INDEX_ATTR, None) is not None
    fresh = dataclasses.replace(result)
    assert _explain_all(project, fresh) == kept
    assert getattr(fresh, _DERIVE_INDEX_ATTR, None) is None
    # In another order: the shared milestone memo must not depend on who asks first.
    again = schedule(project)
    backwards = [
        derive_value(project, t, q, again)
        for t in reversed(_ids(again))
        for q in reversed(Quantity)
    ]
    assert backwards[::-1] == kept


def _succ_ids(project: Project, tid: str, result: ScheduleResult) -> set[str | None]:
    derived = derive_value(project, tid, Quantity.LATE_FINISH, result)
    return {c.source_task_id for c in derived.contributions if c.source_task_id}


def _small() -> Project:
    return Project(
        id="p",
        name="p",
        start_date=MON,
        tasks=[Task(id=t, name=t, duration=2 * DAY) for t in "abc"],
        dependencies=[Dependency(predecessor_id="a", successor_id="b")],
    )


def test_a_link_added_or_removed_in_place_is_seen() -> None:
    project = _small()
    result = schedule(project)
    assert _succ_ids(project, "a", result) == {"b"}
    project.dependencies.append(Dependency(predecessor_id="a", successor_id="c"))
    assert _succ_ids(project, "a", result) == {"b", "c"}
    del project.dependencies[:]
    assert _succ_ids(project, "a", result) == set()


def test_a_replaced_list_of_the_same_length_is_seen() -> None:
    project = _small()
    result = schedule(project)
    assert _succ_ids(project, "a", result) == {"b"}
    project.dependencies = [Dependency(predecessor_id="a", successor_id="c")]
    assert _succ_ids(project, "a", result) == {"c"}


def test_a_link_swapped_for_the_last_one_is_seen() -> None:
    project = _small()
    result = schedule(project)
    assert _succ_ids(project, "a", result) == {"b"}
    project.dependencies[-1] = Dependency(predecessor_id="a", successor_id="c")
    assert _succ_ids(project, "a", result) == {"c"}


def test_a_replaced_calendar_registry_is_seen() -> None:
    project = _small()
    project.tasks[0].calendar_id = "k"
    project.calendars = {"k": Calendar()}
    result = schedule(project)
    derive_value(project, "a", Quantity.EARLY_FINISH, result)
    first = getattr(result, _DERIVE_INDEX_ATTR)
    project.calendars = {"k": Calendar(working_days=0b1111111)}
    derive_value(project, "a", Quantity.EARLY_FINISH, result)
    second = getattr(result, _DERIVE_INDEX_ATTR)
    assert second is not first
    assert second.calendars["a"].working_days == 0b1111111


def test_a_link_to_a_task_the_result_lacks_is_still_refused() -> None:
    project = _small()
    result = schedule(project)
    derive_value(project, "a", Quantity.LATE_FINISH, result)
    project.tasks.append(Task(id="d", name="d", duration=DAY))
    project.dependencies.append(Dependency(predecessor_id="a", successor_id="d"))
    with pytest.raises(UnknownTaskError, match="not in the supplied result"):
        derive_value(project, "a", Quantity.LATE_FINISH, result)
    with pytest.raises(UnknownTaskError):
        derive_value(project, "d", Quantity.LATE_FINISH, result)


def test_an_edited_link_is_read_live() -> None:
    """A link object is shared with the index, so an edit to it is never hidden."""
    project = _small()
    result = schedule(project)
    derive_value(project, "b", Quantity.EARLY_START, result)
    project.dependencies[0].lag = 3 * DAY
    derived = derive_value(project, "b", Quantity.EARLY_START, result)
    assert [c.lag_days for c in derived.contributions if c.source_task_id] == [3]


def test_one_result_never_serves_another_project() -> None:
    project = _small()
    result = schedule(project)
    derive_value(project, "a", Quantity.LATE_FINISH, result)
    kept = getattr(result, _DERIVE_INDEX_ATTR)
    other = dataclasses.replace(
        project, dependencies=[Dependency(predecessor_id="a", successor_id="c")]
    )
    assert _succ_ids(other, "a", result) == {"c"}
    # ... and the foreign project did not displace the kept index.
    assert getattr(result, _DERIVE_INDEX_ATTR) is kept
    assert _succ_ids(project, "a", result) == {"b"}


def test_the_index_is_private_to_the_result() -> None:
    project = _project()
    result = schedule(project)
    twin = schedule(project)
    _explain_all(project, result)
    assert result == twin
    assert result.to_dict() == twin.to_dict()
    for clone in (copy.copy(result), copy.deepcopy(result), pickle.loads(pickle.dumps(result))):
        assert getattr(clone, _DERIVE_INDEX_ATTR, None) is None
        assert clone.to_dict() == result.to_dict()
