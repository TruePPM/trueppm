"""Guards for restoring a whole trashed project (#4912, #4913).

Project restore revives every tombstoned task and edge at once (ADR-0202), with no
regard for what the rows were doing when they were tombstoned individually earlier.
Two things can therefore be wrong about the set it brings back, and each has its own
policy because each has a different cost to the person who asked:

* **Two rows on one WBS position** cannot be saved around — which one keeps the
  position is the user's call and the project is write-locked until it is restored —
  so the restore is refused with a 409 that names the colliding rows.
* **A link that would run summary-to-own-descendant** is one row among many the user
  asked for, and refusing the whole restore strands the project in Trash with no way
  to edit the link away. So the project comes back and only the offending link stays
  tombstoned, reported in the response.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from django.db.models import Count

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Dependency, Task


def find_wbs_path_collision(project_id: Any) -> tuple[Task, Task] | None:
    """Two tasks of this project that hold one WBS position, or ``None``.

    Run before any row is revived: ``unique_task_wbs_path_per_project_live`` is
    ``DEFERRED`` and covers live rows only, so restoring both would not fail until
    COMMIT, as an ``IntegrityError`` naming a constraint and no row. Tombstones may
    share a position (a deleted row's number is reissued at once), which is exactly
    how a project reaches the trash holding two.
    """
    from trueppm_api.apps.projects.models import Task

    dup = (
        Task.objects.filter(project_id=project_id, wbs_path__isnull=False)
        .values("wbs_path")
        .annotate(n=Count("pk"))
        .filter(n__gt=1)
        .order_by("wbs_path")
        .first()
    )
    if dup is None:
        return None
    pair = list(
        Task.objects.filter(project_id=project_id, wbs_path=str(dup["wbs_path"])).order_by("pk")[:2]
    )
    return pair[0], pair[1]


def _leaves(node: str, children_map: dict[str, list[str]]) -> set[str]:
    """``node`` and every descendant it expands to, as the guard's cycle search sees it."""
    out: set[str] = set()
    stack = [node]
    while stack:
        cur = stack.pop()
        out.add(cur)
        stack.extend(children_map.get(cur, ()))
    return out


def shed_unschedulable_links(project_id: Any, revived_ids: set[uuid.UUID]) -> list[Dependency]:
    """Re-tombstone the revived links the restored outline makes unschedulable.

    Runs the same ADR-0259 guard the restore always ran, with the same baseline (the
    revived edges with the outline flattened, so a defect the project already had as a
    flat task graph is not the restore's to fix). When it fails, one revived link on
    the offending path is tombstoned again and the guard re-runs, until the graph is
    schedulable. One link per round, not every link on the path: a cycle needs only
    one removed, and the user keeps the rest. Returns the links left tombstoned, in
    the order they were shed.

    Raises ``GroupingRejected`` when the guard fails but no revived link is on the
    offending path (the cause is not a link this restore brought back), so the caller
    refuses as before rather than loop.
    """
    from trueppm_api.apps.projects.models import Dependency
    from trueppm_api.apps.projects.task_grouping import (
        GroupingRejected,
        assert_graph_feasible,
        capture_graph_state,
    )

    shed: list[Dependency] = []
    for _ in range(len(revived_ids) + 1):
        state = capture_graph_state(project_id)
        try:
            assert_graph_feasible(project_id, state.flattened())
            return shed
        except GroupingRejected as rejected:
            offending = [str(o) for o in rejected.body.get("offending") or []]
            victim = _pick_victim(
                Dependency.objects.filter(pk__in=revived_ids, is_deleted=False).order_by("pk"),
                offending,
                state.children_map,
                rejected.code,
            )
            if victim is None:
                raise
            # Per row, not a bulk update: soft_delete() stamps deleted_at (the
            # retention clock) and draws the sync cursor the offline clients read.
            victim.soft_delete()
            shed.append(victim)
    return shed


def _pick_victim(
    candidates: Iterable[Dependency],
    offending: list[str],
    children_map: dict[str, list[str]],
    code: str,
) -> Dependency | None:
    """The revived link the guard's ``offending`` ids point at, preferring one on the path.

    For a cycle, ``offending`` is the cycle path in order, so a link whose ends sit on
    consecutive path nodes is the real edge; an unrelated revived link that merely
    joins two nodes of the same leaf set is only a fallback. Shedding the wrong link
    would leave the cycle in place and cost the user a link for nothing.
    """
    if not offending:
        return None
    offending_set = set(offending)
    path_edges = {
        (offending[i], offending[(i + 1) % len(offending)]) for i in range(len(offending))
    }
    fallback: Dependency | None = None
    for dep in candidates:
        pred, succ = str(dep.predecessor_id), str(dep.successor_id)
        if code == "summary_start_link":
            # ``offending`` names the summary end of the link directly.
            if pred in offending_set or succ in offending_set:
                return dep
            continue
        # A cycle path is in leaf space: a link from a summary to its own
        # descendant surfaces as the descendant looping on itself.
        pred_leaves, succ_leaves = _leaves(pred, children_map), _leaves(succ, children_map)
        if not (pred_leaves & offending_set and succ_leaves & offending_set):
            continue
        if any((x, y) in path_edges for x in pred_leaves for y in succ_leaves):
            return dep
        fallback = fallback or dep
    return fallback
