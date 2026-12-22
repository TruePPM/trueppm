"""The start-of-day cap on zero-lag milestone inheritors does not enumerate paths (#4526).

A milestone's start-of-day cap must hold on every milestone that takes its
reading at zero lag, transitively. The first implementation listed every path
through those inheritors, which is exponential in a layered lattice of
milestones (each layer fully linked to the next) and cubic in a plain chain:
anyone with Scheduler rights could stall a recompute with a few dozen
milestones. The cap now reads a per-node summary (``engine._Inheritors``).

The summary is one date, one flag and a reference to each direct inheritor's own
summary, so building it costs one calendar lookup or so per link and the backward
pass reads a cap off it in constant time. The cost is linear in the network whether
the milestones share a calendar or each have one of their own; the tests below pin
both.

The bounds are asserted as operation counts, not wall-clock times, so they are
not flaky: every reading the cap tests goes through ``_start_reading`` and every
last working day a summary needs goes through ``_prev_working_day``.

The cap itself is held to its definition by
``test_cap_equals_stepping_back_until_every_inheritor_is_shown_in_time``.
"""

from __future__ import annotations

import random
from collections.abc import Callable
from datetime import date, timedelta

import pytest

from trueppm_scheduler import Calendar, Dependency, Project, Task, schedule
from trueppm_scheduler.engine import milestones
from trueppm_scheduler.engine.calendar_math import _next_working_day
from trueppm_scheduler.models import DateRange

_FIVE = Calendar(working_days=0b0011111)
_FOUR = Calendar(working_days=0b0001111)


def _lattice(depth: int) -> Project:
    """``W`` into ``depth`` layers of two zero-lag FS milestones, each layer linked
    to every milestone of the next, one of each pair on a Monday-to-Thursday week."""
    tasks = [Task(id="W", name="W", duration=timedelta(days=3))]
    deps: list[Dependency] = []
    prev = ["W"]
    for i in range(depth):
        cur = [f"A{i}", f"B{i}"]
        tasks.append(Task(id=cur[0], name=cur[0], duration=timedelta(0)))
        tasks.append(Task(id=cur[1], name=cur[1], duration=timedelta(0), calendar_id="four"))
        deps += [Dependency(predecessor_id=p, successor_id=c) for p in prev for c in cur]
        prev = cur
    return Project(
        id="p",
        name="p",
        start_date=date(2027, 3, 1),
        calendar=_FIVE,
        calendars={"four": _FOUR},
        tasks=tasks,
        dependencies=deps,
    )


def _chain(length: int) -> Project:
    """``W`` into a chain of zero-lag FS milestones alternating two calendars."""
    tasks = [Task(id="W", name="W", duration=timedelta(days=3))]
    deps: list[Dependency] = []
    prev = "W"
    for i in range(length):
        tid = f"M{i}"
        tasks.append(
            Task(id=tid, name=tid, duration=timedelta(0), calendar_id="four" if i % 2 else None)
        )
        deps.append(Dependency(predecessor_id=prev, successor_id=tid))
        prev = tid
    return Project(
        id="p",
        name="p",
        start_date=date(2027, 3, 1),
        calendar=_FIVE,
        calendars={"four": _FOUR},
        tasks=tasks,
        dependencies=deps,
    )


def _distinct_calendar_chain(length: int) -> Project:
    """``W`` into a chain of zero-lag FS milestones, each on a calendar of its own.

    Every calendar is the Monday-to-Friday week with a holiday on a different
    far-off day, so no two are alike.
    """
    tasks = [Task(id="W", name="W", duration=timedelta(days=3))]
    deps: list[Dependency] = []
    calendars: dict[str, Calendar] = {}
    prev = "W"
    for i in range(length):
        tid = f"M{i}"
        day = date(2030, 1, 1) + timedelta(days=i)
        calendars[f"c{i}"] = Calendar(
            working_days=0b0011111, exceptions=(DateRange(start=day, end=day),)
        )
        tasks.append(Task(id=tid, name=tid, duration=timedelta(0), calendar_id=f"c{i}"))
        deps.append(Dependency(predecessor_id=prev, successor_id=tid))
        prev = tid
    return Project(
        id="p",
        name="p",
        start_date=date(2027, 3, 1),
        calendar=_FIVE,
        calendars=calendars,
        tasks=tasks,
        dependencies=deps,
    )


def _count_cap_work(monkeypatch: pytest.MonkeyPatch) -> dict[str, int]:
    """Count ``_start_reading`` and ``_prev_working_day`` calls without changing them."""
    counts = {"readings": 0, "last_days": 0}
    real_reading = milestones._start_reading
    real_prev = milestones._prev_working_day

    def counting_reading(instant: date, start_display: bool, cal: Calendar) -> bool:
        counts["readings"] += 1
        return real_reading(instant, start_display, cal)

    def counting_prev(d: date, cal: Calendar) -> date:
        counts["last_days"] += 1
        return real_prev(d, cal)

    monkeypatch.setattr(milestones, "_start_reading", counting_reading)
    monkeypatch.setattr(milestones, "_prev_working_day", counting_prev)
    return counts


@pytest.mark.parametrize(
    ("build", "size"),
    [(_lattice, 40), (_chain, 1500), (_distinct_calendar_chain, 1500)],
    ids=["lattice-depth-40", "chain-1500", "distinct-calendars-1500"],
)
def test_inheritor_cap_cost_is_linear(
    monkeypatch: pytest.MonkeyPatch, build: Callable[[int], Project], size: int
) -> None:
    """Readings tested and last working days found stay within a constant per link.

    Listing paths, a 40-layer lattice has 2**40 of them, and a 1,500-milestone
    chain about a million. A summary that grew with the chain, or with the number of
    calendars downstream, would pass the budget too.
    """
    project = build(size)
    counts = _count_cap_work(monkeypatch)
    result = schedule(project)
    assert result.project_finish is not None
    links = len(project.dependencies) + len(project.tasks)
    assert 0 < counts["readings"] <= 12 * links, (counts, links)
    assert 0 < counts["last_days"] <= 8 * links, (counts, links)


def _random_calendar(rng: random.Random) -> Calendar:
    closures = []
    for _ in range(rng.choice([0, 0, 1, 2])):
        first = _FINISH + timedelta(days=rng.randint(-20, 4))
        closures.append(DateRange(start=first, end=first + timedelta(days=rng.randint(0, 12))))
    return Calendar(working_days=rng.randint(1, 127), exceptions=closures)


_FINISH = date(2027, 3, 17)


def _shown_in_time(
    x: date, reading: bool, node: str, kids: dict[str, list[str]], cals: dict[str, Calendar]
) -> bool:
    """Is every milestone inheriting ``node``'s reading at ``x`` shown by the finish?"""
    stack = [(node, reading)]
    seen = set(stack)
    while stack:
        current, start_of_day = stack.pop()
        for kid in kids[current]:
            state = (kid, milestones._start_reading(x, start_of_day, cals[kid]))
            if state[1] and _next_working_day(x, cals[kid]) > _FINISH:
                return False
            if state not in seen:
                seen.add(state)
                stack.append(state)
    return True


def test_cap_equals_stepping_back_until_every_inheritor_is_shown_in_time() -> None:
    """The constant-size summary gives the cap its definition gives.

    By definition the cap is the latest midnight, stepping back a day at a time from
    the milestone's own cap, at which no inheritor is shown after the finish.
    """
    rng = random.Random(11)
    reached: set[tuple[bool, bool]] = set()
    for _ in range(3000):
        names = [f"m{i}" for i in range(rng.randint(2, 7))]
        pool = [_random_calendar(rng) for _ in range(rng.randint(1, 4))]
        cals = {n: rng.choice(pool) for n in names}
        kids = {
            n: rng.sample(names[i + 1 :], min(len(names) - i - 1, rng.choice([1, 1, 2])))
            for i, n in enumerate(names)
        }
        links = {
            n: [(k, Dependency(predecessor_id=n, successor_id=k)) for k in ks]
            for n, ks in kids.items()
        }
        summary = milestones._inheriting_paths(
            names[0], links.__getitem__, lambda _: True, cals.__getitem__, {}, _FINISH
        )
        assert summary.floor is not None
        # Up to two weeks past the finish too: a derivation asks about such instants.
        for back in range(-14, 9):
            instant = _FINISH - timedelta(days=back)
            for reading in (False, True):
                own = cals[names[0]]
                expected = milestones._start_read_cap(instant, reading, own, _FINISH)
                while not _shown_in_time(
                    expected,
                    milestones._start_reading(expected, reading, own),
                    names[0],
                    kids,
                    cals,
                ):
                    expected -= timedelta(days=1)
                got = milestones._start_read_cap_on(instant, reading, own, summary, _FINISH)
                assert got == expected, (instant, reading, summary, cals, kids)
                if summary.floor < instant <= _FINISH + timedelta(days=1):
                    reached.add((summary.floor_closed, got > summary.floor))
    # Instants the backward pass can ask about: both answers above the floor are
    # reached, and the flag decides one of them.
    assert reached == {(False, True), (False, False), (True, False)}
