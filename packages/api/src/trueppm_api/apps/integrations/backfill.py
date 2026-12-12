"""Frozen data-migration helpers for the integrations app.

Each function here is a **snapshot** of logic a migration runs, copied rather than
imported from live modules so a later change to those modules cannot rewrite what
an old migration does. Deliberately not kept in sync.
"""

from __future__ import annotations

from typing import Any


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
