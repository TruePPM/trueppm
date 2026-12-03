"""``place_by_dependencies``: the "Schedule selected…" bulk action (ADR-1485 D5, #5132).

A placement is not a new write path. It is a batch of ``planned_start`` updates on the
existing bulk endpoint (``task_bulk.py``), so every task goes through the same per-row
savepoint, the same ``can_user_edit_task`` bar, the same serializer (and therefore the
same ``guard_commitment_slip`` call, ADR-1485 D1) and the same post-commit recalculation
and broadcast as a hand-typed bulk edit. What this module adds is the decision of
*which* rows get written and how the result is reported.

**What "place by dependencies" means.** ``Task.planned_start`` is the
start-no-earlier-than floor the CPM forward pass applies (``early_start =
max(predecessor-driven start, planned_start)``). Placing a task sets that floor to
``floor_date`` and lets the engine do the rest in **one** recalculation: a task with a
predecessor lands after it, a task without one lands on the floor. Nothing here adds
working days or walks a calendar. The engine owns that math (principle 5), including
the topological order: a selected task whose predecessor is itself undated is still
placed, because an undated task is not excluded from CPM (it floats from the project
start), so the edge keeps driving it.

**Unlinked tasks** are selected tasks with no live dependency edge in either
direction, so dependencies say nothing about where they go. The caller decides:

- ``leave``: not written; reported in ``left_undated`` with their unchanged start.
- ``start_on_floor``: placed on the floor like every other task.
- ``chain_in_list_order``: placed on the floor and linked finish-to-start in request
  order, so the engine runs them one after another. The edges go through the bulk
  endpoint's own edge phase (``apply_dependency_edges``), so they take its permission
  floor and cycle guard. They cannot form a cycle: an unlinked task has no edge, so the
  chain is a simple path over fresh nodes. A caller below that floor (a Member) gets
  the unlinked tasks back as ``chain_forbidden`` rather than a silent fallback to
  ``start_on_floor``: the choice they made is not the one that would run.

**Unplaceable** tasks are reported with a reason and never written: an id that is not
a task here, a phase (its dates roll up from its children, ADR-0293), started work
(its start is a recorded fact, not a plan), a row the caller may not edit, a commitment
slip the caller cannot accept (recorded PENDING in the request's one slip batch), a
slip the caller may accept but sent no ``slip_reason`` for (``slip_reason_required``:
resend with one), or a row the serializer refused.
"""

from __future__ import annotations

from itertools import pairwise
from typing import Any

from django.db import models
from django.db.models import Q

#: The three ``unlinked`` choices (ADR-1485 D5).
UNLINKED_LEAVE = "leave"
UNLINKED_CHAIN = "chain_in_list_order"
UNLINKED_START_ON_FLOOR = "start_on_floor"
UNLINKED_CHOICES = (UNLINKED_LEAVE, UNLINKED_CHAIN, UNLINKED_START_ON_FLOOR)

#: Request attribute carrying the placement's audit facts to the agent-action recorder
#: (ADR-1485 D10.3: a token placement records one entry per batch).
PLACEMENT_AUDIT_ATTR = "_trueppm_placement_audit"


class PlacementUnplaceableCode(models.TextChoices):
    """Why a selected task was not placed. A closed, published set."""

    ID_UNAVAILABLE = "id_unavailable", "Id unavailable"
    NOT_FOUND = "not_found", "Not found"
    PHASE = "phase", "Phase"
    STARTED = "started", "Started"
    FORBIDDEN = "forbidden", "Forbidden"
    CHAIN_FORBIDDEN = "chain_forbidden", "Chain forbidden"
    COMMITMENT_SLIP = "commitment_slip_requires_acceptance", "Commitment slip requires acceptance"
    SLIP_REASON_REQUIRED = "slip_reason_required", "Slip reason required"
    INVALID = "invalid", "Invalid"
    CONFLICT = "conflict", "Conflict"


_MESSAGES = {
    PlacementUnplaceableCode.PHASE: (
        "A phase's dates roll up from its children; place the tasks inside it instead."
    ),
    PlacementUnplaceableCode.STARTED: (
        "This task has started, so its start is a recorded fact, not a plan."
    ),
    PlacementUnplaceableCode.CHAIN_FORBIDDEN: (
        "Chaining links tasks with dependencies, which your role cannot create. "
        "Choose to start them on the floor date or leave them undated."
    ),
}


def placement_operations(spec: dict[str, Any]) -> list[dict[str, Any]]:
    """One synthetic ``update`` op per selected task, in request order.

    Built before the lock so ``_lock_bulk_targets`` locks exactly the selected rows.
    ``slip_reason`` rides along only when given: an accept-authority holder placing a
    committed task past its sprint's end needs one, as on any other date write.
    """
    data: dict[str, Any] = {"planned_start": spec["floor_date"].isoformat()}
    reason = (spec.get("slip_reason") or "").strip()
    if reason:
        data["slip_reason"] = reason
    return [{"op": "update", "id": str(tid), "data": dict(data)} for tid in spec["task_ids"]]


_SLIP_FIELDS = ("scope_change_id", "batch_id", "sprint_id", "sprint_name")


def _started(task: Any) -> bool:
    return bool(task.actual_start or task.actual_finish or (task.percent_complete or 0) > 0)


class _Refusals:
    """The ``unplaceable`` bucket, named rows included."""

    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []
        self.names: dict[str, str] = {}

    def add(self, task_id: str, code: str, message: str, **extra: Any) -> None:
        self.rows.append(
            {
                "id": task_id,
                "name": self.names.get(task_id),
                "code": str(code),
                "message": message,
                **extra,
            }
        )


def _placeable_ids(operations: list[dict[str, Any]], ctx: Any, refusals: _Refusals) -> list[str]:
    """Selected ids that may be written, in request order; the rest are refused.

    One query for the phase probe (an annotation, not a per-task ``task_is_phase``).
    """
    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.projects.program_rollup import task_is_phase_expr

    candidates: list[str] = []
    for op in operations:
        tid = op["id"]
        task = ctx.locked_by_id.get(tid)
        if tid in ctx.foreign_ids:
            refusals.add(tid, PlacementUnplaceableCode.ID_UNAVAILABLE, "This id is not available.")
        elif task is None or task.is_deleted:
            refusals.add(tid, PlacementUnplaceableCode.NOT_FOUND, "No task with this id here.")
        else:
            refusals.names[tid] = task.name
            candidates.append(tid)

    phase_ids = {
        str(pk)
        for pk, is_phase in Task.objects.filter(pk__in=candidates)
        .annotate(_is_phase=task_is_phase_expr())
        .values_list("pk", "_is_phase")
        if is_phase
    }
    placeable: list[str] = []
    for tid in candidates:
        if tid in phase_ids:
            phase = PlacementUnplaceableCode.PHASE
            refusals.add(tid, phase, _MESSAGES[phase])
        elif _started(ctx.locked_by_id[tid]):
            refusals.add(
                tid, PlacementUnplaceableCode.STARTED, _MESSAGES[PlacementUnplaceableCode.STARTED]
            )
        else:
            placeable.append(tid)
    return placeable


def _linked_ids(task_ids: list[str]) -> set[str]:
    """Every task on either end of a live edge touching ``task_ids``: one query."""
    from trueppm_api.apps.projects.models import Dependency

    linked: set[str] = set()
    for pred, succ in Dependency.objects.filter(
        Q(predecessor_id__in=task_ids) | Q(successor_id__in=task_ids), is_deleted=False
    ).values_list("predecessor_id", "successor_id"):
        linked.update((str(pred), str(succ)))
    return linked


def _row_refusals(out: Any, refusals: _Refusals) -> None:
    """Carry the bulk rows the apply phase refused into ``unplaceable``."""
    for entry in out.rejected + out.skipped:
        extra = {k: entry[k] for k in _SLIP_FIELDS if k in entry}
        code = entry["code"]
        if str(entry["id"]) in out.slip_reason_required_ids:
            # The caller may accept the slip; the row needs only a ``slip_reason``.
            code = PlacementUnplaceableCode.SLIP_REASON_REQUIRED
        elif code not in PlacementUnplaceableCode.values:
            code = PlacementUnplaceableCode.INVALID
        refusals.add(entry["id"], code, entry["message"], **extra)


def run_placement(
    spec: dict[str, Any], operations: list[dict[str, Any]], ctx: Any, out: Any
) -> tuple[dict[str, Any], set[str], bool]:
    """Apply one placement inside the bulk view's transaction.

    Returns ``(placement, dep_recalc_ids, chain_denied)``. ``out`` collects the writes
    so the view's existing commit hooks recalculate and broadcast exactly once; its
    per-row ``applied``/``rejected``/``skipped`` buckets are consumed here and
    emptied, since the request carried no ``operations`` for an ``index`` to point
    into. ``chain_denied`` feeds the response's ``capabilities_denied``.
    """
    from trueppm_api.apps.access.models import Role
    from trueppm_api.apps.projects.task_bulk import (
        apply_dependency_edges,
        apply_task_operations,
    )

    choice: str = spec["unlinked"]
    floor = spec["floor_date"].isoformat()
    refusals = _Refusals()
    placeable = _placeable_ids(operations, ctx, refusals)
    linked = _linked_ids(placeable)
    unlinked = [tid for tid in placeable if tid not in linked]

    left_undated: list[dict[str, Any]] = []
    write_set = {tid for tid in placeable if tid in linked}
    # Edges need the Scheduler band (`_resolve_edges`); one unlinked task needs no edge.
    chain_denied = (
        choice == UNLINKED_CHAIN and len(unlinked) > 1 and ctx.caller_role < Role.SCHEDULER
    )
    for tid in unlinked:
        if choice == UNLINKED_LEAVE:
            start = ctx.locked_by_id[tid].planned_start
            left_undated.append(
                {
                    "id": tid,
                    "name": refusals.names[tid],
                    "planned_start": start.isoformat() if start else None,
                }
            )
        elif chain_denied:
            refusals.add(
                tid,
                PlacementUnplaceableCode.CHAIN_FORBIDDEN,
                _MESSAGES[PlacementUnplaceableCode.CHAIN_FORBIDDEN],
            )
        else:
            write_set.add(tid)

    apply_task_operations([op for op in operations if op["id"] in write_set], ctx, out)
    placed_ids = {e["id"] for e in out.applied}
    _row_refusals(out, refusals)

    # Chain only what was placed: a link to a task whose write was deferred or refused
    # would move it without its date change having been accepted.
    dep_recalc_ids: set[str] = set()
    chain = [tid for tid in unlinked if tid in placed_ids] if choice == UNLINKED_CHAIN else []
    if len(chain) > 1:
        edge_rows = [
            {"predecessor": a, "successor": b, "dep_type": "FS", "lag": 0}
            for a, b in pairwise(chain)
        ]
        dep_recalc_ids = apply_dependency_edges(edge_rows, ctx, out)

    chained = set(chain) if len(chain) > 1 else set()
    placed = [
        {
            "id": op["id"],
            "name": refusals.names[op["id"]],
            "planned_start": floor,
            "linked": op["id"] in linked,
            "chained": op["id"] in chained,
        }
        for op in operations
        if op["id"] in placed_ids
    ]
    order = {op["id"]: i for i, op in enumerate(operations)}
    refusals.rows.sort(key=lambda e: order.get(e["id"], len(order)))

    out.applied.clear()
    out.rejected.clear()
    out.skipped.clear()

    placement = {
        "floor_date": floor,
        "unlinked": choice,
        "placed": placed,
        "left_undated": left_undated,
        "unplaceable": refusals.rows,
        "recalculation_enqueued": bool(placed),
    }
    _mark_for_audit(ctx.request, placement)
    return placement, dep_recalc_ids, chain_denied


def _mark_for_audit(request: Any, placement: dict[str, Any]) -> None:
    """Hand the batch's per-task outcomes to the agent-action recorder (ADR-1485 D10.3).

    Recorded by ``CommitmentSlipAuditMixin`` in ``finalize_response`` (once per
    request, so once per batch), and only for an ``ApiToken`` caller.
    """
    host = getattr(request, "_request", request)
    slip = PlacementUnplaceableCode.COMMITMENT_SLIP
    pending = [e["id"] for e in placement["unplaceable"] if e["code"] == slip]
    parts = [
        f"placed {len(placement['placed'])}",
        f"left undated {len(placement['left_undated'])}",
        f"unplaceable {len(placement['unplaceable'])}",
    ]
    detail = "; ".join(
        [
            "placed=" + ",".join(e["id"] for e in placement["placed"]),
            "left_undated=" + ",".join(e["id"] for e in placement["left_undated"]),
            "unplaceable=" + ",".join(f"{e['id']}:{e['code']}" for e in placement["unplaceable"]),
        ]
    )
    setattr(
        host,
        PLACEMENT_AUDIT_ATTR,
        {
            "pending": bool(pending),
            "summary": f"placement on {placement['floor_date']} ({', '.join(parts)}): {detail}",
        },
    )
