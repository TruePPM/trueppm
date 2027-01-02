"""Bounded driving chain for one task, walked from a single CPM pass (ADR-1381, #4891).

The chain is a **server fact**: it is read off ``ScheduleResult.driving_edges`` — the
edges the engine itself marked as binding or zero relationship free float (#4704) —
over the network *after* ADR-0105's summary expansion. A client that walks stored
dependencies instead never sees the leaf edges a summary link fans out to (#3602),
which is why this exists rather than N derivation calls.

Bounded on purpose (#4656): ``depth`` hops per direction and a hard node cap, with an
explicit ``truncated`` flag. Nothing here returns an uncapped id list.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import Any

from trueppm_api.apps.projects.models import format_qualified_ref, format_short_id_display
from trueppm_api.apps.projects.near_critical_threshold import float_band

DEFAULT_DEPTH = 25
MAX_DEPTH = 50
NODE_CAP = 200

#: Contract version of the response (ADR-0086). Additive changes keep it.
DRIVING_CHAIN_SCHEMA_VERSION = 1


def _is_complete(st: Any) -> bool:
    """Whether the engine treats a scheduled task as finished (same rule as the engine)."""
    return st.actual_finish is not None or (st.percent_complete or 0) >= 100


@dataclass(frozen=True)
class _EdgeFacts:
    lag_days: int
    via_summary: list[str] | None


def _ancestors_by_leaf(children_map: dict[str, list[str]]) -> dict[str, set[str]]:
    """Map every id to the set of summary ids above it (itself excluded)."""
    parent: dict[str, str] = {}
    for summary_id, children in children_map.items():
        for child in children:
            parent[child] = summary_id
    out: dict[str, set[str]] = {}
    for node in set(parent) | set(children_map):
        seen: set[str] = set()
        cur = parent.get(node)
        while cur is not None and cur not in seen:
            seen.add(cur)
            cur = parent.get(cur)
        out[node] = seen
    return out


def _edge_facts(
    expanded_deps: list[Any], raw_deps: list[Any], children_map: dict[str, list[str]]
) -> dict[tuple[str, str, str], _EdgeFacts]:
    """Lag the engine used and the summary link(s) each leaf edge was expanded from.

    A leaf edge that is also a direct stored link reports ``via_summary=None``: the
    direct link exists whether or not a summary fan-out also produced it. Otherwise
    ``via_summary`` names the summary endpoint(s) of every raw link that expands onto
    it — the same rule as ``expand_summary_dependencies`` (a raw link covers every
    leaf beneath each summary endpoint), applied in reverse.
    """
    summary_ids = set(children_map)
    above = _ancestors_by_leaf(children_map)
    direct = {(d.predecessor_id, d.successor_id, d.dep_type.value) for d in raw_deps}
    summary_raw = [
        d for d in raw_deps if d.predecessor_id in summary_ids or d.successor_id in summary_ids
    ]
    facts: dict[tuple[str, str, str], _EdgeFacts] = {}
    for d in expanded_deps:
        key = (d.predecessor_id, d.successor_id, d.dep_type.value)
        lag_days = d.lag.days
        if key in direct:
            facts[key] = _EdgeFacts(lag_days, None)
            continue
        pred_scope = {d.predecessor_id} | above.get(d.predecessor_id, set())
        succ_scope = {d.successor_id} | above.get(d.successor_id, set())
        via: set[str] = set()
        for r in summary_raw:
            if (
                r.dep_type == d.dep_type
                and r.predecessor_id in pred_scope
                and r.successor_id in succ_scope
            ):
                via |= {r.predecessor_id, r.successor_id} & summary_ids
        facts[key] = _EdgeFacts(lag_days, sorted(via) or None)
    return facts


def _chain_totals(
    *,
    result: Any,
    expanded_deps: list[Any],
    preds: dict[str, list[Any]],
    succs: dict[str, list[Any]],
    hops: dict[str, tuple[str, int]],
    task_id: str,
) -> tuple[int, int]:
    """``(total_links, omitted_non_driving_count)`` for the chain through ``task_id``.

    ``total_links`` is how long the whole chain is, so a consumer can tell a short chain
    from a cut one: uncapped reachability over the driving edges only (cheap next to the
    ``schedule()`` pass); an edge counts when both ends are reachable, the same rule as the
    response's ``edges``.

    ``omitted_non_driving_count`` is the non-driving links into the task or its upstream
    chain: predecessors that carry float, so they are not drawn, but a reader asking "what
    else feeds this" wants the count. Scoped to ``self``/``upstream`` nodes because the UI
    shipped on this payload is upstream-only; a downstream view would add its own field.
    """

    def reachable(adjacency: dict[str, list[Any]], far_end: str) -> set[str]:
        seen = {task_id}
        stack = [task_id]
        while stack:
            for e in adjacency.get(stack.pop(), []):
                nxt = getattr(e, far_end)
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        return seen

    whole = reachable(preds, "predecessor_id") | reachable(succs, "successor_id")
    total_links = sum(
        1 for e in result.driving_edges if e.predecessor_id in whole and e.successor_id in whole
    )

    driving_keys = {(e.predecessor_id, e.successor_id, e.dep_type) for e in result.driving_edges}
    upstream_ids = {nid for nid, (direction, _) in hops.items() if direction != "downstream"}
    omitted = {
        (d.predecessor_id, d.successor_id, d.dep_type.value)
        for d in expanded_deps
        if d.successor_id in upstream_ids
        and (d.predecessor_id, d.successor_id, d.dep_type.value) not in driving_keys
    }
    return total_links, len(omitted)


def build_driving_chain(
    *,
    result: Any,
    expanded_deps: list[Any],
    raw_deps: list[Any],
    children_map: dict[str, list[str]],
    db_tasks_by_id: dict[str, Any],
    task_id: str,
    near_critical_threshold_days: int,
    depth: int = DEFAULT_DEPTH,
    node_cap: int = NODE_CAP,
    project_code: str = "",
) -> dict[str, Any]:
    """Walk the driving chain through ``task_id`` in both directions.

    Upstream follows driving predecessors toward the anchor (tasks nothing drives);
    downstream follows driving successors toward the project finish. Breadth-first in
    sorted-id order, each task visited once, so the output is deterministic. The CPM
    network is a DAG (``schedule()`` rejects a cycle before this runs), so the chain is
    cycle-free by construction.

    Args:
        result: The ``ScheduleResult`` of the single pass.
        expanded_deps: The leaf-level dependencies the pass received.
        raw_deps: The stored dependencies before summary expansion.
        children_map: Summary id → direct child ids.
        db_tasks_by_id: Django ``Task`` rows (``sprint`` selected) keyed by str id.
        task_id: The task the chain is walked through; must be in the network.
        near_critical_threshold_days: The effective threshold, in working days, that
            splits a node's ``band`` between ``near_critical`` and ``ample``.
        depth: Maximum hops per direction.
        node_cap: Maximum nodes in the response, the task itself included. The task
            takes one slot and downstream is guaranteed ``min(its reachable nodes,
            node_cap // 2)`` slots; upstream gets the rest, and downstream fills any
            slots upstream leaves unused. When both ``depth`` and ``node_cap`` bind,
            ``truncated_reason`` reports ``node_cap``.
        project_code: The project's key. Every task in the network belongs to this
            one project, so it prefixes each node's ``qualified_id``.

    Returns:
        ``{nodes, edges, truncated, truncated_reason, total_links,
        omitted_non_driving_count}`` — see ``ScheduleDrivingChainSerializer`` for the
        field contract. Every duration is ``{value, unit}``: float in
        ``working_days``, lag in ``calendar_days`` (the engine counts them differently,
        so a bare number would invite adding the two).
    """
    preds: dict[str, list[Any]] = {}
    succs: dict[str, list[Any]] = {}
    for e in result.driving_edges:
        preds.setdefault(e.successor_id, []).append(e)
        succs.setdefault(e.predecessor_id, []).append(e)

    hops: dict[str, tuple[str, int]] = {task_id: ("self", 0)}

    def walk(
        direction: str, adjacency: dict[str, list[Any]], far_end: str, limit: int
    ) -> str | None:
        """Breadth-first walk adding nodes until ``len(hops)`` reaches ``limit``.

        Re-walking a direction passes through the nodes an earlier, smaller-limit pass
        already placed (same BFS order, so the same hops) and continues past them. Returns
        the limit that cut the walk short, or ``None`` if it reached the chain's end.
        """
        reason: str | None = None
        seen = {task_id}
        queue: deque[tuple[str, int]] = deque([(task_id, 0)])
        while queue:
            node, dist = queue.popleft()
            nexts = sorted({getattr(e, far_end) for e in adjacency.get(node, [])})
            for nxt in nexts:
                if nxt in seen:
                    continue
                if nxt in hops:
                    seen.add(nxt)
                    queue.append((nxt, hops[nxt][1]))
                    continue
                if dist >= depth:
                    reason = reason or "depth"
                    break
                if len(hops) >= limit:
                    return "node_cap"
                seen.add(nxt)
                hops[nxt] = (direction, dist + 1)
                queue.append((nxt, dist + 1))
        return reason

    # Fair split of the node cap: downstream (the path to the finish, the half that
    # answers "why critical") is placed first, up to node_cap // 2 nodes beyond the
    # task itself; upstream then fills the cap; downstream then takes whatever upstream
    # left. A fan-in larger than the cap can no longer starve the downstream half.
    walk("downstream", succs, "successor_id", 1 + node_cap // 2)
    reasons = {
        walk("upstream", preds, "predecessor_id", node_cap),
        walk("downstream", succs, "successor_id", node_cap),
    }
    # One reason is reported; node_cap wins over depth when both bind.
    truncated_reason = (
        "node_cap" if "node_cap" in reasons else "depth" if "depth" in reasons else None
    )

    # Only the chain's own edges are resolved: matching every expanded edge against
    # every summary link is O(edges x summary links) on a large WBS, and the response
    # carries at most a few hundred edges.
    chain_keys = {
        (e.predecessor_id, e.successor_id, e.dep_type)
        for e in result.driving_edges
        if e.predecessor_id in hops and e.successor_id in hops
    }
    facts = _edge_facts(
        [
            d
            for d in expanded_deps
            if (d.predecessor_id, d.successor_id, d.dep_type.value) in chain_keys
        ],
        raw_deps,
        children_map,
    )
    sched_by_id = {t.id: t for t in result.tasks}
    nodes = []
    for nid, (direction, hop) in sorted(hops.items(), key=lambda kv: (kv[1][1], kv[0])):
        st = sched_by_id[nid]
        db = db_tasks_by_id.get(nid)
        sprint = getattr(db, "sprint", None) if db is not None else None
        nodes.append(
            {
                "task_id": nid,
                # How a person cites the task (``PLAT-T-10``, ADR-1237); the form
                # /resolve/ accepts back. Null for a synthetic node with no row.
                "qualified_id": (
                    format_qualified_ref(project_code, format_short_id_display(db.short_id, "T"))
                    if db is not None
                    else None
                ),
                "name": st.name,
                "status": getattr(db, "status", None),
                "direction": direction,
                "hops": hop,
                "early_start": st.early_start,
                "early_finish": st.early_finish,
                "total_float": {"value": st.total_float.days, "unit": "working_days"},
                # A finished task keeps zero float but is never critical (the engine
                # leaves it non-critical, #1863), so it gets its own band rather than
                # "critical" next to is_critical=false. Server-computed so no client
                # re-derives it. The set is OPEN: a
                # client must tolerate a value it does not know (a later tier is
                # additive, not a breaking change).
                "band": (
                    "complete"
                    if _is_complete(st)
                    else "critical"
                    if st.is_critical
                    else float_band(st.total_float.days, near_critical_threshold_days)
                ),
                "is_critical": bool(st.is_critical),
                "is_project_finish": st.early_finish == result.project_finish,
                # Sprint-bound is a fact about the task, not the team: id, name and end
                # date only — never assignee, hours, or velocity (#4891). The name is a
                # public label (already exposed as ``sprint_name`` on suggestions).
                "sprint": (
                    {
                        "id": str(sprint.pk),
                        "qualified_id": format_qualified_ref(
                            project_code, format_short_id_display(sprint.short_id, "SP")
                        ),
                        "name": sprint.name,
                        "finish_date": sprint.finish_date,
                    }
                    if sprint is not None
                    else None
                ),
            }
        )

    edges = []
    for e in result.driving_edges:
        if e.predecessor_id in hops and e.successor_id in hops:
            f = facts.get((e.predecessor_id, e.successor_id, e.dep_type))
            edges.append(
                {
                    "predecessor_id": e.predecessor_id,
                    "successor_id": e.successor_id,
                    "dep_type": e.dep_type,
                    "lag": {"value": f.lag_days if f else 0, "unit": "calendar_days"},
                    "is_driving": True,
                    # Named, not just ids: the summary task is usually not a node on
                    # the chain, so a client could not resolve an id to a label.
                    "via_summary": (
                        [
                            {
                                "task_id": sid,
                                "qualified_id": (
                                    format_qualified_ref(
                                        project_code,
                                        format_short_id_display(db_tasks_by_id[sid].short_id, "T"),
                                    )
                                    if sid in db_tasks_by_id
                                    else None
                                ),
                                "name": getattr(db_tasks_by_id.get(sid), "name", None),
                            }
                            for sid in f.via_summary
                        ]
                        if f and f.via_summary
                        else None
                    ),
                }
            )

    total_links, omitted_non_driving_count = _chain_totals(
        result=result,
        expanded_deps=expanded_deps,
        preds=preds,
        succs=succs,
        hops=hops,
        task_id=task_id,
    )

    return {
        "nodes": nodes,
        "edges": edges,
        "truncated": truncated_reason is not None,
        "truncated_reason": truncated_reason,
        "total_links": total_links,
        "omitted_non_driving_count": omitted_non_driving_count,
    }
