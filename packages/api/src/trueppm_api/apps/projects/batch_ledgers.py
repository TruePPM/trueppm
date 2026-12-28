"""The batch ledgers a project's batch list reads (ADR-0810 amendment, #3392).

``projects`` sits below the importers, so it cannot name their models. An app above it
adds its own ledger with :func:`add_batch_ledger` from ``AppConfig.ready``.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Callable
from typing import Any

from django.db import models
from django.db.models import QuerySet

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.projects.models import (
    BulkEditOperation,
    CascadeClassificationOperation,
    PasteManyOperation,
    SyncBatchOperationStatus,
    TemplateApplication,
    TemplateApplicationStatus,
)


class BatchOperationKind(models.TextChoices):
    """Which ledger a row came from, and so which ``undo`` endpoint reverses it."""

    PASTE = "paste", "Pasted tasks"
    BULK_EDIT = "bulk_edit", "Bulk edit"
    CLASSIFICATION = "classification", "Classification change"
    TEMPLATE = "template", "Template applied"
    CSV_IMPORT = "csv_import", "Spreadsheet import"


@dataclasses.dataclass(frozen=True)
class BatchLedger:
    """How to read one ledger table as rows of the shared list."""

    rows: Callable[[], QuerySet[Any]]
    created: str
    actor: str
    undone: str
    #: Every task the batch wrote, mapped to the ``server_version`` it left. ``None`` for a
    #: template row, whose ledger stores ids and asks "has a person saved it?" instead.
    versions: Callable[[Any], dict[str, int | None]]
    label: Callable[[Any], str] = lambda obj: ""
    #: The lowest role shown ``label``: whoever may read the thing it names. Below it the
    #: list sends an empty label.
    label_floor: int = Role.VIEWER


#: Structural operations (indent, move, group) are not here. Their undo is all-or-nothing
#: and only the newest act of each author can be reversed, so a list would be rows that
#: refuse; one outlining session also writes hundreds (ADR-0880).
LEDGERS: dict[str, BatchLedger] = {
    BatchOperationKind.PASTE.value: BatchLedger(
        rows=lambda: PasteManyOperation.objects.all(),
        created="created_at",
        actor="applied_by",
        undone=SyncBatchOperationStatus.UNDONE.value,
        versions=lambda o: dict(o.created_task_versions or {}),
    ),
    BatchOperationKind.BULK_EDIT.value: BatchLedger(
        rows=lambda: BulkEditOperation.objects.all(),
        created="created_at",
        actor="applied_by",
        undone=SyncBatchOperationStatus.UNDONE.value,
        versions=lambda o: {k: v.get("version") for k, v in (o.task_snapshots or {}).items()},
    ),
    BatchOperationKind.CLASSIFICATION.value: BatchLedger(
        rows=lambda: CascadeClassificationOperation.objects.all(),
        created="created_at",
        actor="applied_by",
        undone=SyncBatchOperationStatus.UNDONE.value,
        versions=lambda o: {k: v.get("version") for k, v in (o.task_snapshots or {}).items()},
    ),
    # An apply that is running or failed wrote nothing to take back.
    BatchOperationKind.TEMPLATE.value: BatchLedger(
        rows=lambda: TemplateApplication.objects.filter(
            status__in=(TemplateApplicationStatus.SUCCESS, TemplateApplicationStatus.UNDONE)
        ).exclude(created_task_ids=[]),
        created="created_at",
        actor="applied_by",
        undone=TemplateApplicationStatus.UNDONE.value,
        versions=lambda o: {str(pk): None for pk in o.created_task_ids or []},
        label=lambda o: str(o.template_name),
    ),
}


def add_batch_ledger(kind: BatchOperationKind, ledger: BatchLedger) -> None:
    """Add another app's ledger to the list. Safe to call twice, as ``ready`` can be."""
    LEDGERS[kind.value] = ledger
