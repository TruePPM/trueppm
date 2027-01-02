"""Frozen data-migration helpers for the timetracking app.

Each function here is a **snapshot** of logic a migration runs, copied rather than
imported from live modules (``review``, ``services``) so a later change to those
modules cannot rewrite what an old migration does. Deliberately not kept in sync.
"""

from __future__ import annotations

import hashlib
from datetime import timedelta
from typing import Any


def backfill_submission_digests(submission_model: Any, entry_model: Any) -> int:
    """Stamp ``entries_digest`` on submitted weeks that predate timesheet review.

    A week submitted before ADR-1495 carries ``status='submitted'`` (the column's
    default) and an empty digest, so approve would compare the live entries against
    ``""`` and refuse it forever with a misleading "changed since submit". Hashing the
    entries as they stand at upgrade is the honest baseline: nothing guarded the week
    before, so what is there now is what the reviewer will see and approve.

    The hash is a frozen copy of ``review.week_digest`` as of migration 0006. Returns
    the number of rows stamped.
    """
    stamped = 0
    rows = submission_model.objects.filter(status="submitted", entries_digest="")
    for sub in rows.iterator():
        entries = (
            entry_model.objects.filter(
                user_id=sub.user_id,
                is_deleted=False,
                # engine-boundary-ok: calendar bookkeeping, not schedule math
                entry_date__range=(sub.week_start, sub.week_start + timedelta(days=6)),
            )
            .order_by("id")
            .values_list("id", "task_id", "entry_date", "minutes", "category")
        )
        h = hashlib.sha256()
        for r in entries:
            h.update("|".join(str(v) for v in r).encode())
            h.update(b"\n")
        sub.entries_digest = h.hexdigest()
        sub.save(update_fields=["entries_digest"])
        stamped += 1
    return stamped


def frozen_backfill_sync_project(model: Any, task_model: Any, source: str) -> int:
    """Copy each row's owning project onto its new ``sync_project`` column (#4098).

    A frozen copy of ``SyncProjectMixin``'s derivation as of the migration that
    adds the column: the project of the row's ``source`` task (``task`` for
    task-child rows, ``predecessor`` / ``source`` for graph edges). One
    correlated ``UPDATE`` per table; it runs before the column becomes
    ``NOT NULL`` (CLAUDE.md migration rule 7). The ``CASCADE`` FK to the task
    guarantees every row has one, so no row is left NULL. Returns the number of
    rows stamped.
    """
    from django.db.models import OuterRef, Subquery

    owning_project = task_model.objects.filter(pk=OuterRef(f"{source}_id")).values("project_id")[:1]
    count: int = model.objects.filter(sync_project__isnull=True).update(
        sync_project_id=Subquery(owning_project)
    )
    return count


def backfill_first_submitted_at(submission_model: Any, transition_model: Any) -> int:
    """Fill ``first_submitted_at`` on weeks submitted before the column existed (ADR-1810).

    The earliest recorded transition to ``submitted``, else ``submitted_at``: a week from
    before transitions were recorded has only that one time. One ``UPDATE``. Returns the
    number of rows stamped.
    """
    from django.db.models import F, OuterRef, Subquery
    from django.db.models.functions import Coalesce

    first = (
        transition_model.objects.filter(submission_id=OuterRef("pk"), to_status="submitted")
        .order_by("created_at")
        .values("created_at")[:1]
    )
    count: int = submission_model.objects.filter(first_submitted_at__isnull=True).update(
        first_submitted_at=Coalesce(Subquery(first), F("submitted_at"))
    )
    return count
