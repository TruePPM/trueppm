"""A loaded link graph gives the engine's own verdict on every proposed link.

``LinkGraph`` looks up whether a link closes a loop or disagrees with a stored one, where
the engine would read the whole graph again. These tests grow random graphs link by link
and ask both about each proposal.
"""

from __future__ import annotations

import random
from unittest.mock import patch

import pytest
from trueppm_scheduler import InvalidScheduleInput, find_cycle

from trueppm_api.apps.projects.dependency_batch import LinkGraph
from trueppm_api.apps.scheduling.graph_guard import TypedEdge, validate_expansion_with_edge


def _outline(rng: random.Random, size: int) -> dict[str, list[str]]:
    """A random forest over ``size`` tasks; some tasks are outside every summary."""
    children: dict[str, list[str]] = {}
    for i in range(1, size):
        if rng.random() < 0.75:
            children.setdefault(f"t{rng.randrange(i)}", []).append(f"t{i}")
    return children


def _proposal(rng: random.Random, size: int) -> TypedEdge:
    pred, succ = rng.sample(range(size), 2)
    return (
        f"t{pred}",
        f"t{succ}",
        rng.choice(["FS", "FS", "FS", "SS", "FF", "SF"]),
        rng.randrange(3),
    )


def _engine_verdict(
    links: list[TypedEdge], link: TypedEdge, children: dict[str, list[str]]
) -> tuple[str, object] | None:
    """What the engine says about ``link`` beside ``links``, in the order a write asks."""
    pairs = [(p, s) for p, s, _t, _lag in [*links, link]]
    try:
        loop = find_cycle(pairs, children_map=children).cycle
    except InvalidScheduleInput as exc:
        return "refused", str(exc)
    if loop is not None:
        return "loop", loop
    try:
        validate_expansion_with_edge(links, link, children_map=children)
    except InvalidScheduleInput as exc:
        return "conflict", str(exc)
    return None


def _graph_verdict(graph: LinkGraph, link: TypedEdge) -> tuple[str, object] | None:
    try:
        if graph.closes_loop(link):
            return "loop", graph.loop_path(link)
    except InvalidScheduleInput as exc:
        return "refused", str(exc)
    found = graph.conflict(link)
    if found is None:
        return None
    with pytest.raises(InvalidScheduleInput) as refusal:
        validate_expansion_with_edge(found.links, link, children_map=found.children_map)
    return "conflict", str(refusal.value)


@pytest.mark.parametrize("seed", range(60))
def test_every_proposal_gets_the_engine_verdict_as_the_graph_grows(seed: int) -> None:
    rng = random.Random(seed)
    size = rng.choice([6, 10, 18])
    children = _outline(rng, size) if seed % 6 else {}
    stored: list[TypedEdge] = []
    for link in (_proposal(rng, size) for _ in range(rng.randrange(8))):
        if _engine_verdict(stored, link, children) is None:
            stored.append(link)
    graph = LinkGraph(list(stored), children, [f"t{i}" for i in range(size)])
    for link in (_proposal(rng, size) for _ in range(40)):
        expected = _engine_verdict(stored, link, children)
        assert _graph_verdict(graph, link) == expected, (stored, link, children)
        if expected is None:
            stored.append(link)
            graph.add(link)
    assert graph.passes()


def test_the_random_graphs_reach_every_verdict() -> None:
    rng = random.Random(5)
    children = _outline(rng, 12)
    seen, words = set(), ""
    stored: list[TypedEdge] = []
    for link in (_proposal(rng, 12) for _ in range(400)):
        verdict = _engine_verdict(stored, link, children)
        if verdict is None:
            stored.append(link)
            continue
        seen.add(verdict[0])
        words += str(verdict[1])
    assert seen == {"loop", "conflict"}
    for part in ("both resolve to leaf link", "Duplicate dependency", "from summary task", "into"):
        assert part in words


@pytest.mark.parametrize("seed", range(12))
def test_the_engine_size_limit_applies_to_the_sum_of_the_links(seed: int) -> None:
    rng = random.Random(seed)
    children = {
        "a": ["a1", "a2", "a3"],
        "b": ["b1", "b2", "b3"],
        "c": ["c1", "c2"],
        "a2": ["x", "y"],
    }
    tasks = [*children, *(kid for kids in children.values() for kid in kids if kid != "a2")]
    limit = "MAX_EXPANDED_EDGES"
    with (
        patch(f"trueppm_scheduler.engine.graph.{limit}", 20),
        patch(f"trueppm_scheduler.engine.summary.{limit}", 20),
        patch(f"trueppm_api.apps.projects.dependency_batch.{limit}", 20),
    ):
        graph = LinkGraph([], children, tasks)
        stored: list[TypedEdge] = []
        verdicts = set()
        for _ in range(40):
            pred, succ = rng.sample(tasks, 2)
            link: TypedEdge = (pred, succ, "FS", 0)
            expected = _engine_verdict(stored, link, children)
            assert _graph_verdict(graph, link) == expected
            verdicts.add(expected and expected[0])
            if expected is None:
                stored.append(link)
                graph.add(link)
        assert "refused" in verdicts


def test_a_graph_already_refused_answers_as_the_engine_does() -> None:
    """A stored loop refuses every link; a stored disagreement refuses only its own kind."""
    children = {"s": ["a", "b"]}
    looped: list[TypedEdge] = [("a", "c", "FS", 0), ("c", "a", "FS", 0)]
    graph = LinkGraph(list(looped), children, ["b", "d"])
    assert _graph_verdict(graph, ("b", "d", "FS", 0)) == ("loop", ["a", "c", "a"])

    mixed: list[TypedEdge] = [("a", "c", "SS", 0), ("s", "c", "FS", 0)]
    for link in (("b", "d", "FS", 0), ("b", "c", "SS", 0), ("s", "d", "SS", 0)):
        graph = LinkGraph(list(mixed), children, ["a", "b", "c", "d", "s"])
        assert _graph_verdict(graph, link) == _engine_verdict(mixed, link, children)


def test_a_graph_the_engine_does_not_take_does_not_pass() -> None:
    graph = LinkGraph([("a", "b", "FS", 0)], {}, ["a", "b"])
    assert not graph.closes_loop(("a", "b", "SS", 0))
    graph.links.append(("b", "a", "FS", 0))
    graph.add(("a", "b", "SS", 0))
    assert not graph.passes()
