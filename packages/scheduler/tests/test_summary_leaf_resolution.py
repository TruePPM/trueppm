"""Summary endpoints resolve their leaves in one shared pass.

``find_cycle`` and ``expand_summary_dependencies`` need the leaves of every summary a
link names. :func:`collect_leaves` answers that for one summary at a time and stays the
definition; ``summary._leaves_by_endpoint`` answers it for all of them together. The
tests here hold the two equal, order included, and count how often the WBS map is read
so the cost stays proportional to the size of the map.
"""

from __future__ import annotations

import contextlib
import random
from collections.abc import Callable
from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Dependency,
    InvalidScheduleInput,
    Project,
    Task,
    collect_leaves,
    find_cycle,
    schedule,
)
from trueppm_scheduler.engine import summary


class _CountingMap(dict[str, list[str]]):
    """A ``children_map`` that counts its lookups."""

    reads = 0

    def get(self, key: str, default: Any = None) -> Any:
        self.reads += 1
        return super().get(key, default)

    def __getitem__(self, key: str) -> list[str]:
        self.reads += 1
        return super().__getitem__(key)


def _chain(depth: int, leaves: int = 1) -> dict[str, list[str]]:
    """``s0 > s1 > ... `` with ``leaves`` tasks under the innermost summary."""
    children = {f"s{i}": [f"s{i + 1}"] for i in range(depth - 1)}
    children[f"s{depth - 1}"] = [f"leaf{i}" for i in range(leaves)]
    return children


def _resolve(children_map: dict[str, list[str]], endpoints: set[str]) -> dict[str, list[str]]:
    counts = summary._path_counts(endpoints & set(children_map), children_map)
    return summary._leaves_by_endpoint(endpoints, children_map, counts)


def _random_map(rng: random.Random) -> dict[str, list[str]]:
    """An acyclic WBS map: runs of single children, shared children, repeated entries."""
    summaries = [f"s{i}" for i in range(rng.randint(1, 14))]
    leaves = [f"t{i}" for i in range(rng.randint(1, 8))]
    entries = []
    for i, sid in enumerate(summaries):
        below = summaries[i + 1 :] + leaves
        entries.append((sid, [rng.choice(below) for _ in range(rng.choice([1, 1, 1, 2, 3]))]))
    rng.shuffle(entries)
    return dict(entries)


def test_shared_resolution_equals_collect_leaves_on_every_endpoint() -> None:
    """Same leaves, same order, no repeats, whatever the shape of the map."""
    rng = random.Random(5)
    shared = 0
    for _ in range(1500):
        children_map = _random_map(rng)
        ids = sorted(set(children_map) | {k for kids in children_map.values() for k in kids})
        endpoints = set(rng.sample(ids, rng.randint(1, len(ids))))
        expected = {e: collect_leaves(e, children_map) for e in endpoints}
        assert _resolve(children_map, endpoints) == expected
        shared += sum(len(v) > 1 for v in expected.values())
    assert shared > 1000, "the generator must reach summaries with several leaves"


def test_a_repeated_child_lists_its_leaves_once() -> None:
    children_map = {"r": ["a", "x", "b", "a"], "a": ["c"], "b": ["c"], "c": ["y", "x"]}
    assert _resolve(children_map, {"r", "a"}) == {"r": ["y", "x"], "a": ["y", "x"]}


def test_only_endpoints_keep_a_leaf_list() -> None:
    """A deep WBS with a task at every level stores one list per linked summary.

    Keeping a list per level would hold ``depth ** 2 / 2`` ids for a single link.
    """
    depth = 3000
    children_map = {f"s{i}": [f"t{i}", f"s{i + 1}"] for i in range(depth - 1)}
    children_map[f"s{depth - 1}"] = [f"t{depth - 1}"]
    resolved = _resolve(children_map, {"s0", "x"})
    assert resolved == {"s0": [f"t{i}" for i in range(depth)], "x": ["x"]}


def test_summaries_over_one_branch_share_its_list() -> None:
    resolved = _resolve(_chain(50, leaves=3), {f"s{i}" for i in range(50)})
    assert len({id(leaves) for leaves in resolved.values()}) == 1


def _find_cycle_reads(children_map: dict[str, list[str]], edges: list[tuple[str, str]]) -> int:
    counting = _CountingMap(children_map)
    with contextlib.suppress(InvalidScheduleInput):
        assert find_cycle(edges, children_map=counting).cycle is None
    return counting.reads


def _schedule_reads(children_map: dict[str, list[str]], edges: list[tuple[str, str]]) -> int:
    counting = _CountingMap(children_map)
    ids = dict.fromkeys([*children_map, *(k for kids in children_map.values() for k in kids), "x"])
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 1, 5),
        tasks=[Task(id=i, name=i, duration=timedelta(days=1)) for i in ids],
        dependencies=[Dependency(predecessor_id=p, successor_id=s) for p, s in edges],
        children_map=counting,
    )
    with contextlib.suppress(InvalidScheduleInput):
        schedule(project)
    return counting.reads


def _linked_phases(depth: int) -> tuple[dict[str, list[str]], list[tuple[str, str]]]:
    """Two nested phases side by side, every other summary linked, in both directions."""
    left = _chain(depth // 2, leaves=2)
    right = {f"r{sid}": [f"r{kid}" for kid in kids] for sid, kids in left.items()}
    links = [(f"s{i}", "x") for i in range(0, depth // 2, 2)]
    links += [("x", f"rs{i}") for i in range(1, depth // 2, 2)]
    return {**left, **right}, links


def _wide_linked_chain(depth: int) -> tuple[dict[str, list[str]], list[tuple[str, str]]]:
    """Enough leaves under the chain that the links pass ``MAX_EXPANDED_EDGES``."""
    return _chain(depth, leaves=600), [(f"s{i}", "x") for i in range(depth)]


def _roots_over_a_chain(depth: int) -> tuple[dict[str, list[str]], list[tuple[str, str]]]:
    """``depth`` linked summaries that all list one unlinked chain as their only child."""
    children_map = _chain(depth)
    children_map.update({f"r{i}": ["s0"] for i in range(depth)})
    return children_map, [(f"r{i}", "x") for i in range(depth)]


@pytest.mark.parametrize("reads", [_find_cycle_reads, _schedule_reads])
@pytest.mark.parametrize("shape", [_linked_phases, _wide_linked_chain, _roots_over_a_chain])
def test_reads_of_the_map_grow_linearly_with_depth(
    reads: Callable[[dict[str, list[str]], list[tuple[str, str]]], int],
    shape: Callable[[int], tuple[dict[str, list[str]], list[tuple[str, str]]]],
) -> None:
    """Twice the nesting reads the map about twice as often, accepted or refused."""
    small, large = reads(*shape(1000)), reads(*shape(2000))
    assert small >= 1000, "the shape must exercise the map"
    assert large <= 2.2 * small, (small, large)


def test_a_deep_chain_schedules_without_recursion() -> None:
    children_map, edges = _linked_phases(9000)
    assert find_cycle(edges, children_map=children_map).cycle is None
    assert _schedule_reads(children_map, edges) <= 12 * len(children_map)
