"""Work-count scaling guards for the shapes the timed benchmarks do not cover.

A milestone chain, a summary tree and ``derive_value``. Each guard counts the function
calls made (Python and C) at ``n`` and at ``4n`` and bounds the ratio. Linear work
gives about 4 and quadratic about 16. A count does not depend on host load or coverage
tracing, so these cannot flake on a slow runner the way an elapsed-time budget can. It
sees only work that makes calls: a quadratic loop of pure arithmetic would not move it.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from datetime import date, timedelta
from types import FrameType

import pytest

from trueppm_scheduler import (
    Dependency,
    Project,
    Quantity,
    Task,
    derive_value,
    roll_up_summary,
    schedule,
)

_SMALL = 200
#: 4x the input may cost at most this many times the calls.
_MAX_RATIO = 6.0


def _calls(work: Callable[[], object]) -> int:
    """Function calls made while running ``work`` (``sys.setprofile``, not the tracer)."""
    count = 0

    def profiler(frame: FrameType, event: str, arg: object) -> None:
        nonlocal count
        if event in ("call", "c_call"):
            count += 1

    previous = sys.getprofile()
    sys.setprofile(profiler)
    try:
        work()
    finally:
        sys.setprofile(previous)
    return count


def _chain(n: int, duration_days: int) -> Project:
    """``n`` tasks linked finish-to-start; zero ``duration_days`` makes all milestones."""
    return Project(
        id="chain",
        name="Chain",
        start_date=date(2026, 1, 5),
        tasks=[
            Task(id=f"t{i}", name=f"T{i}", duration=timedelta(days=duration_days)) for i in range(n)
        ],
        dependencies=[
            Dependency(predecessor_id=f"t{i}", successor_id=f"t{i + 1}") for i in range(n - 1)
        ],
    )


def _schedule_milestone_chain(n: int) -> Callable[[], object]:
    project = _chain(n, 0)
    return lambda: schedule(project)


def _schedule_summary_tree(n: int) -> Callable[[], object]:
    """``n`` leaves in phases of 10, phases in groups of 10, under one root summary.

    Adjacent phases are linked summary to summary, so the expansion fans each of those
    links out over its leaves; the roll-up then derives every summary row.
    """
    leaves = [f"l{i}" for i in range(n)]
    phases = {f"p{i}": leaves[i * 10 : (i + 1) * 10] for i in range(n // 10)}
    names = list(phases)
    groups = {f"g{i}": names[i * 10 : (i + 1) * 10] for i in range((len(names) + 9) // 10)}
    children = {"root": list(groups), **groups, **phases}
    project = Project(
        id="tree",
        name="Tree",
        start_date=date(2026, 1, 5),
        tasks=[Task(id=i, name=i, duration=timedelta(days=2)) for i in [*children, *leaves]],
        dependencies=[
            Dependency(predecessor_id=names[i], successor_id=names[i + 1])
            for i in range(len(names) - 1)
        ],
        children_map=children,
    )

    def work() -> None:
        rows = {t.id: t for t in schedule(project).tasks}
        # Children before parents: phases were added last.
        for summary_id, kids in reversed(children.items()):
            row = roll_up_summary(summary_id, [rows[k] for k in kids])
            assert row is not None
            rows[summary_id] = row

    return work


def _derive_every_task(n: int) -> Callable[[], object]:
    project = _chain(n, 2)

    def work() -> None:
        # A fresh result each time: the derive index is kept on it, and building the
        # index once is part of the cost being bounded.
        result = schedule(project)
        for task in project.tasks:
            for quantity in Quantity:
                derive_value(project, task.id, quantity, result)

    return work


@pytest.mark.parametrize(
    "build", [_schedule_milestone_chain, _schedule_summary_tree, _derive_every_task]
)
def test_calls_grow_linearly_with_task_count(build: Callable[[int], Callable[[], object]]) -> None:
    build(_SMALL)()  # lazy imports and first-use caches are not part of the count
    small = _calls(build(_SMALL))
    large = _calls(build(4 * _SMALL))
    assert small >= _SMALL, "the count saw no per-task work, so the ratio proves nothing"
    assert large / small <= _MAX_RATIO, (
        f"4x the tasks took {large / small:.1f}x the calls ({small:,} -> {large:,})"
    )
