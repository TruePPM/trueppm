"""The ``schedule.change_undone`` webhook, sent the same way by every undo (ADR-1485 D6)."""

from __future__ import annotations

import datetime
from typing import Any


def announce_change_undone(
    operation: Any,
    *,
    kind: str,
    undone_by: Any,
    applied_by_id: Any,
    summary: dict[str, int],
    finish_before: datetime.date | None,
) -> None:
    """Tell webhook subscribers that one recorded act was reversed.

    Call it last in the undo's transaction: the delivery rows commit with the undo, a
    refused undo sends nothing, and the subscriptions stay locked only briefly.

    ``event_id`` is the ledger row that was undone, the id the operations and batch lists
    serve, and ``kind`` says which ledger that is. Ids, enums, counts and one date only.
    The new finish is not known until the recalculation runs, so ``finish_before`` states
    the one the undo found and the next ``schedule.recalculated`` carries the other half.

    Args:
        operation: The ledger row, already stamped with ``undone_at``.
        kind: A structural gesture or a ``BatchOperationKind`` value.
        undone_by: The user who asked for the undo, or ``None`` outside a request.
        applied_by_id: The user who made the original change.
        summary: The undo's counts, as its endpoint returns them.
        finish_before: ``amend.current_finish`` read before the undo's first write.
    """
    from trueppm_api.apps.projects.views import _dispatch_webhooks

    project_id = str(operation.project_id)
    payload = {
        "project": project_id,
        "event_id": str(operation.pk),
        "operation_kind": kind,
        "undone_by": str(undone_by.pk) if getattr(undone_by, "is_authenticated", False) else None,
        "applied_by": str(applied_by_id) if applied_by_id else None,
        "undone_at": operation.undone_at.isoformat() if operation.undone_at else None,
        "project_finish_before": finish_before.isoformat() if finish_before else None,
        "summary": dict(summary),
    }
    _dispatch_webhooks(project_id, "schedule.change_undone", payload, enqueue_on_commit=True)
