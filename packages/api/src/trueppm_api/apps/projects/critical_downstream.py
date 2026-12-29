"""How many open critical tasks come after each open critical task (ADR-1766, #610).

A fact about the stored schedule, for the board's badge: reachability over dependency
links, passing only through open critical tasks. It is a **count, not a slip**. How far a
successor would move needs a CPM pass (the what-if runs one), and nothing stored says
which links are binding, so no figure is derived here.

The whole project is answered from two reads and one pass over the graph, whatever the
number of cards: each task's downstream set is an integer used as a bitset, so a union is
one ``|`` and nothing walks the graph per task.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from django.db.models import Q

from trueppm_api.apps.projects.models import (
    Dependency,
    Task,
    TaskStatus,
    format_qualified_ref,
    format_short_id_display,
)
from trueppm_api.apps.scheduling.services import build_children_map

#: Most downstream tasks one task's list carries; ``downstream_count`` is always the total.
LIST_CAP = 50


@dataclass(frozen=True)
class CriticalDownstream:
    """The project's answer: open critical tasks in bit order, and each one's bitset."""

    tasks: list[Any]
    reach: dict[str, int]

    def counts(self) -> dict[str, int]:
        """Task id to downstream count, omitting tasks with nothing downstream."""
        return {tid: bits.bit_count() for tid, bits in self.reach.items() if bits}

    def downstream_of(self, task_id: str) -> list[Any]:
        """The tasks after ``task_id``, earliest finish first."""
        bits = self.reach.get(task_id, 0)
        found = [t for i, t in enumerate(self.tasks) if bits >> i & 1]
        return sorted(
            found,
            key=lambda t: (t.early_finish is None, t.early_finish, t.name, str(t.pk)),
        )


def _critical_leaves(
    summary: str, index: dict[str, int], children: dict[str, list[str]]
) -> list[str]:
    """The open critical tasks at any depth beneath ``summary``."""
    found: list[str] = []
    stack, seen = [summary], {summary}
    while stack:
        for child in children.get(stack.pop(), ()):
            if child in seen:
                continue
            seen.add(child)
            if child in children:
                stack.append(child)
            elif child in index:
                found.append(child)
    return found


def _link_graph(
    index: dict[str, int], links: Iterable[tuple[str, str]], children: dict[str, list[str]]
) -> dict[Any, set[Any]]:
    """Successor sets over open critical tasks, with a summary's links honored.

    A link on a summary stands for every leaf beneath it (ADR-0105). Rather than expand
    the pairs, which is quadratic for a summary-to-summary link, each summary gets an
    ``out`` node its leaves point at and an ``in`` node that points at its leaves.
    """
    succ: dict[Any, set[Any]] = defaultdict(set)
    wired: set[Any] = set()

    def endpoint(task_id: str, side: str) -> Any:
        if task_id not in children:
            return task_id if task_id in index else None
        node = (side, task_id)
        if node not in wired:
            wired.add(node)
            for leaf in _critical_leaves(task_id, index, children):
                if side == "out":
                    succ[leaf].add(node)
                else:
                    succ[node].add(leaf)
        return node

    for pred, target in links:
        tail, head = endpoint(pred, "out"), endpoint(target, "in")
        if tail is not None and head is not None:
            succ[tail].add(head)
    return succ


def _reachability(
    index: dict[str, int], links: Iterable[tuple[str, str]], children: dict[str, list[str]]
) -> dict[str, int]:
    """Each open critical task's downstream set, as a bitset over ``index``.

    Kahn over the reversed graph: a node is settled once everything after it is. The
    engine refuses a cycle, but stored rows can hold one between recalculations; its
    nodes never settle and so report nothing rather than looping.
    """
    succ = _link_graph(index, links, children)
    before: dict[Any, list[Any]] = defaultdict(list)
    waiting = {node: len(heads) for node, heads in succ.items()}
    for node, heads in succ.items():
        for head in heads:
            before[head].append(node)
    ready = [node for node in before if not waiting.get(node)]
    reach: dict[Any, int] = {}
    while ready:
        node = ready.pop()
        bits = 0
        for head in succ.get(node, ()):
            bits |= reach[head]
            if head in index:
                bits |= 1 << index[head]
        reach[node] = bits
        for prior in before.get(node, ()):
            waiting[prior] -= 1
            if waiting[prior] == 0:
                ready.append(prior)
    return {task_id: reach.get(task_id, 0) for task_id in index}


def critical_downstream(project_id: Any) -> CriticalDownstream:
    """Compute the project's answer from the last recalculation, in two queries."""
    rows = list(
        Task.objects.filter(project_id=project_id, is_deleted=False).only(
            "id", "wbs_path", "name", "short_id", "status", "is_critical", "is_milestone",
            "early_finish",
        )
    )  # fmt: skip
    children = build_children_map(rows)
    # Finished work holds nothing back, and a backlog card is not on the schedule.
    open_critical = [
        t
        for t in rows
        if t.is_critical
        and str(t.pk) not in children
        and t.status not in (TaskStatus.COMPLETE, TaskStatus.BACKLOG)
    ]
    # Same-project links only: a task in another project is not this reader's to see here.
    links = Dependency.objects.filter(
        Q(predecessor__project_id=project_id, successor__project_id=project_id),
        is_deleted=False,
        pending_acceptance=False,
    ).values_list("predecessor_id", "successor_id")
    index = {str(t.pk): i for i, t in enumerate(open_critical)}
    return CriticalDownstream(
        tasks=open_critical,
        reach=_reachability(index, ((str(p), str(s)) for p, s in links), children),
    )


def downstream_row(task: Any, project_code: str) -> dict[str, Any]:
    """One listed task: what a person needs to recognize it and when it finishes."""
    return {
        "task_id": str(task.pk),
        "qualified_id": format_qualified_ref(
            project_code, format_short_id_display(task.short_id, "T")
        ),
        "name": task.name,
        "finish": task.early_finish,
        "is_milestone": task.is_milestone,
    }
