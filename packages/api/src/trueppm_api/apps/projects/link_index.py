"""Lookups over a loaded dependency graph, kept up to date as links are added.

:class:`Reachability` answers "does this link close a loop?" and :class:`LeafIndex`
answers "which stored links land on the same leaf tasks as this one?". Both are built
once from a graph and then extended per accepted link, so neither question needs another
pass over the graph.

They locate a refusal; they do not define one. The rules and their wording stay in
``trueppm_scheduler``: :mod:`~trueppm_api.apps.projects.dependency_batch` has the engine
confirm what these lookups let through and word what they find.

Both expect the forest ``wbs_path`` gives, where a task has at most one parent.
"""

from __future__ import annotations

from bisect import bisect_left, insort
from collections.abc import Iterable, Mapping, Sequence

from trueppm_api.apps.scheduling.graph_guard import TypedEdge, find_summary_start_links


class Reachability:
    """Which of a fixed set of tasks can be reached from which others.

    A summary's links apply to every leaf below it, so a summary is entered through its
    children and left through its parents: a path comes in at a summary, goes down to a
    leaf, and from there on through the leaf's own links or those of any summary above
    it. That is exactly a path in the leaf-level graph, without building the leaf pairs.

    Args:
        links: The graph's links. They must not contain a loop.
        children_map: ``{summary_id: [child_id, ...]}``.
        tracked: The endpoints of every link that will be asked about or added.
    """

    def __init__(
        self,
        links: Iterable[TypedEdge],
        children_map: Mapping[str, Sequence[str]],
        tracked: Iterable[str],
    ) -> None:
        self._bit = {task: 1 << i for i, task in enumerate(tracked)}
        parent = {child: task for task, kids in children_map.items() for child in kids}
        successors: dict[str, list[str]] = {}
        for pred, succ, _type, _lag in links:
            successors.setdefault(pred, []).append(succ)

        # A node is a task being entered (True) or left (False).
        def following(node: tuple[bool, str]) -> list[tuple[bool, str]]:
            entering, task = node
            if entering:
                kids = children_map.get(task)
                return [(True, child) for child in kids] if kids else [(False, task)]
            after = [(True, succ) for succ in successors.get(task, ())]
            if task in parent:
                after.append((False, parent[task]))
            return after

        # For each node, the tracked tasks a path from it can leave, as a bit set. One
        # post-order pass shared by every tracked task.
        found: dict[tuple[bool, str], int] = {}
        for task in self._bit:
            stack = [((True, task), False)]
            while stack:
                node, finished = stack.pop()
                if finished:
                    mask = 0 if node[0] else self._bit.get(node[1], 0)
                    for after in following(node):
                        mask |= found[after]
                    found[node] = mask
                elif node not in found:
                    stack.append((node, True))
                    stack.extend((after, False) for after in following(node) if after not in found)
        self._reached = {task: found[(True, task)] for task in self._bit}

    def closes_loop(self, pred: str, succ: str) -> bool:
        """Whether a link ``pred -> succ`` would complete a loop."""
        return bool(self._reached[succ] & self._bit[pred])

    def add(self, pred: str, succ: str) -> None:
        """Add a link between two tracked tasks that closes no loop."""
        through, beyond = self._bit[pred], self._reached[succ]
        for task, mask in self._reached.items():
            if mask & through:
                self._reached[task] = mask | beyond


class LeafIndex:
    """The leaf tasks each link lands on, as ranges of a numbering of the leaves.

    Leaves are numbered in outline order, so a summary covers one contiguous range and
    two links share a leaf pair exactly when their ranges overlap at both ends.
    """

    def __init__(
        self, links: Iterable[TypedEdge], children_map: Mapping[str, Sequence[str]]
    ) -> None:
        self._children = children_map
        self._parent = {child: task for task, kids in children_map.items() for child in kids}
        self._leaves: list[str] = []
        self._range: dict[str, tuple[int, int]] = {}
        for root in children_map:
            if root not in self._parent:
                self._number(root)
        self._links: list[TypedEdge] = []
        self._by_predecessor: dict[str, list[int]] = {}
        #: ``(first leaf of the predecessor, position in _links)``, sorted.
        self._by_first_leaf: list[tuple[int, int]] = []
        #: Leaf pairs over all links, counting a pair once per link that lands on it.
        self.pairs = 0
        for link in links:
            self.add(link)

    def _number(self, root: str) -> None:
        first: dict[str, int] = {}
        stack = [(root, False)]
        while stack:
            task, finished = stack.pop()
            kids = self._children.get(task)
            if finished:
                self._range[task] = (first[task], len(self._leaves))
            elif kids:
                first[task] = len(self._leaves)
                stack.append((task, True))
                stack.extend((child, False) for child in reversed(kids))
            else:
                self._range[task] = (len(self._leaves), len(self._leaves) + 1)
                self._leaves.append(task)

    def _span(self, task: str) -> tuple[int, int]:
        """The leaf range of ``task``; a task outside the outline is its own leaf."""
        if task not in self._range:
            self._number(task)
        return self._range[task]

    def width(self, link: TypedEdge) -> int:
        """How many leaf pairs ``link`` lands on."""
        (a, b), (c, d) = self._span(link[0]), self._span(link[1])
        return (b - a) * (d - c)

    def add(self, link: TypedEdge) -> None:
        """Add a link to the graph."""
        position = len(self._links)
        self._links.append(link)
        self._by_predecessor.setdefault(link[0], []).append(position)
        insort(self._by_first_leaf, (self._span(link[0])[0], position))
        self.pairs += self.width(link)

    def conflict(
        self, link: TypedEdge, *, alone: bool = False
    ) -> tuple[list[TypedEdge], dict[str, list[str]]] | None:
        """The part of the graph that shows ``link`` cannot be expanded, if there is one.

        Returns the stored links that land on the first leaf pair ``link`` disagrees
        about, in graph order, with an outline cut down to that pair. The engine words
        its refusal from the same links and leaves as it would from the whole graph.

        Args:
            link: The proposed link.
            alone: Look only for a refusal the link causes by itself.
        """
        pred, succ, dep_type, _lag = link
        (a, b), (c, d) = self._span(pred), self._span(succ)
        summaries = [task for task in (pred, succ) if task in self._children]
        if find_summary_start_links([(pred, succ, dep_type)], summaries):
            return [], self._outline([link], a, c)
        if alone:
            return None

        nearby = self._overlapping(pred, a, b)
        pair: tuple[int, int] | None = None
        for position in nearby:
            other = self._links[position]
            if not summaries and other[0] == pred and other[1] == succ:
                return [other], self._outline([link], a, c)
            if other[2] == dep_type:
                continue
            (e, f), (g, h) = self._span(other[0]), self._span(other[1])
            if max(a, e) < min(b, f) and max(c, g) < min(d, h):
                shared = (max(a, e), max(c, g))
                pair = shared if pair is None else min(pair, shared)
        if pair is None:
            return None
        p, s = pair
        on_pair = [
            self._links[position]
            for position in sorted(nearby)
            if self._covers(self._links[position][0], p)
            and self._covers(self._links[position][1], s)
        ]
        return on_pair, self._outline([*on_pair, link], p, s)

    def _covers(self, task: str, leaf: int) -> bool:
        first, stop = self._span(task)
        return first <= leaf < stop

    def _overlapping(self, task: str, first: int, stop: int) -> list[int]:
        """Positions of the links whose predecessor shares a leaf with ``task``."""
        found = [
            position
            for _leaf, position in self._by_first_leaf[
                bisect_left(self._by_first_leaf, (first, -1)) : bisect_left(
                    self._by_first_leaf, (stop, -1)
                )
            ]
        ]
        above = self._parent.get(task)
        while above is not None:
            if self._span(above)[0] < first:
                found.extend(self._by_predecessor.get(above, ()))
            above = self._parent.get(above)
        return found

    def _outline(self, links: Iterable[TypedEdge], p: int, s: int) -> dict[str, list[str]]:
        """Each summary these links name, holding only the leaf of the pair it covers.

        Never empty: the engine expands nothing without an outline, so links that name
        no summary get one from elsewhere in the graph.
        """
        outline: dict[str, list[str]] = {}
        for pred, succ, _type, _lag in links:
            if pred in self._children:
                outline[pred] = [self._leaves[p]]
            if succ in self._children:
                outline[succ] = [self._leaves[s]]
        if not outline:
            summary = next(iter(self._children))
            outline[summary] = [self._leaves[self._span(summary)[0]]]
        return outline
