"""Puts finished spreadsheet imports in the project's batch list (#3392)."""

from __future__ import annotations

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
from trueppm_api.apps.projects.batch_ledgers import (
    BatchLedger,
    BatchOperationKind,
    add_batch_ledger,
)


def register() -> None:
    """Called from ``AppConfig.ready``. A running or failed import wrote nothing to undo."""
    add_batch_ledger(
        BatchOperationKind.CSV_IMPORT,
        BatchLedger(
            rows=lambda: (
                CsvImportRequest.objects.filter(
                    status__in=(CsvImportStatus.DONE, CsvImportStatus.UNDONE)
                )
                .exclude(created_task_versions={})
                .defer("file_content_b64")
            ),
            created="requested_at",
            actor="initiated_by",
            undone=CsvImportStatus.UNDONE.value,
            versions=lambda o: dict(o.created_task_versions or {}),
            label=lambda o: str(o.filename),
            # The import itself is readable from this role up (`CsvImportStatusView`).
            label_floor=Role.SCHEDULER,
        ),
    )
