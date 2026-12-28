"""The project's undoable batch writes in one list (ADR-0810 amendment, #3392).

Each kind of batch keeps its own ledger table and its own ``undo`` endpoint. A reader
asking "what can I still take back here?" would otherwise have to page five collections
and merge them, so this read does that once, on the server, and adds the one fact no
single ledger reports: how many of the batch's tasks have changed since.
"""

from __future__ import annotations

import dataclasses
import uuid
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

from django.conf import settings
from django.db import models
from django.db.models import Q, QuerySet
from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers
from rest_framework.exceptions import ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.access.permissions import (
    IsProjectMember,
    _membership_role,
    role_can_undo_batch_operation,
)
from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
from trueppm_api.apps.projects.ledger_undoability import IS_UNDOABLE_HELP
from trueppm_api.apps.projects.models import (
    BulkEditOperation,
    CascadeClassificationOperation,
    PasteManyOperation,
    Project,
    SyncBatchOperationStatus,
    Task,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.refusal_codes import BatchUndoBlockedReason
from trueppm_api.apps.projects.task_batch_services import bulk_edit_fields, bulk_edit_touched_ids
from trueppm_api.core.dateparse import parse_datetime
from trueppm_api.core.query_params import normalize_instant

PAGE_SIZE = 25


class BatchOperationKind(models.TextChoices):
    """Which ledger a row came from, and so which ``undo`` endpoint reverses it."""

    PASTE = "paste", "Pasted tasks"
    BULK_EDIT = "bulk_edit", "Bulk edit"
    CLASSIFICATION = "classification", "Classification change"
    TEMPLATE = "template", "Template applied"
    CSV_IMPORT = "csv_import", "Spreadsheet import"


@dataclasses.dataclass(frozen=True)
class _Ledger:
    """How to read one ledger table as rows of the shared list."""

    rows: Callable[[], QuerySet[Any]]
    created: str
    actor: str
    undone: str
    #: Every task the batch wrote, mapped to the ``server_version`` it left. ``None`` for a
    #: template row, whose ledger stores ids and asks "has a person saved it?" instead.
    versions: Callable[[Any], dict[str, int | None]]
    label: Callable[[Any], str] = lambda obj: ""


#: Structural operations (indent, move, group) are not here. Their undo is all-or-nothing
#: and only the newest act of each author can be reversed, so a list would be rows that
#: refuse; one outlining session also writes hundreds (ADR-0880).
_LEDGERS: dict[str, _Ledger] = {
    BatchOperationKind.PASTE.value: _Ledger(
        rows=lambda: PasteManyOperation.objects.all(),
        created="created_at",
        actor="applied_by",
        undone=SyncBatchOperationStatus.UNDONE.value,
        versions=lambda o: dict(o.created_task_versions or {}),
    ),
    BatchOperationKind.BULK_EDIT.value: _Ledger(
        rows=lambda: BulkEditOperation.objects.all(),
        created="created_at",
        actor="applied_by",
        undone=SyncBatchOperationStatus.UNDONE.value,
        versions=lambda o: {k: v.get("version") for k, v in (o.task_snapshots or {}).items()},
    ),
    BatchOperationKind.CLASSIFICATION.value: _Ledger(
        rows=lambda: CascadeClassificationOperation.objects.all(),
        created="created_at",
        actor="applied_by",
        undone=SyncBatchOperationStatus.UNDONE.value,
        versions=lambda o: {k: v.get("version") for k, v in (o.task_snapshots or {}).items()},
    ),
    # An apply or import that is running or failed wrote nothing to take back.
    BatchOperationKind.TEMPLATE.value: _Ledger(
        rows=lambda: TemplateApplication.objects.filter(
            status__in=(TemplateApplicationStatus.SUCCESS, TemplateApplicationStatus.UNDONE)
        ).exclude(created_task_ids=[]),
        created="created_at",
        actor="applied_by",
        undone=TemplateApplicationStatus.UNDONE.value,
        versions=lambda o: {str(pk): None for pk in o.created_task_ids or []},
        label=lambda o: str(o.template_name),
    ),
    BatchOperationKind.CSV_IMPORT.value: _Ledger(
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
    ),
}


class BatchOperationActorSerializer(serializers.Serializer[Any]):
    id = serializers.IntegerField()
    display_name = serializers.CharField()


class BatchOperationUndoResultSerializer(serializers.Serializer[Any]):
    reversed = serializers.IntegerField(
        help_text="Tasks the undo removed, or put back to their earlier values."
    )
    kept = serializers.IntegerField(help_text="Tasks the undo left as they were.")


class ProjectBatchOperationSerializer(serializers.Serializer[Any]):
    """One batch write, with everything needed to describe it and offer its undo."""

    id = serializers.UUIDField()
    kind = serializers.ChoiceField(
        choices=BatchOperationKind.choices,
        help_text=(
            "Which undo endpoint takes this row's `id`: `paste` → "
            "`/paste-many-operations/{id}/undo/`, `bulk_edit` → "
            "`/bulk-edit-operations/{id}/undo/`, `classification` → "
            "`/cascade-classification-operations/{id}/undo/`, `template` → "
            "`/template-applications/{id}/undo/`, `csv_import` → "
            "`/projects/{project}/import/csv/{id}/undo/`."
        ),
    )
    label = serializers.CharField(  # type: ignore[assignment]  # shadows Field.label
        allow_blank=True, help_text="The template or file name; empty for other kinds."
    )
    created_at = serializers.DateTimeField()
    applied_by = BatchOperationActorSerializer(
        allow_null=True,
        help_text=(
            "Who ran it. Owners and Admins see everyone; below that you see only your own "
            "name and `null` for anyone else, as in the project changelog. Also `null` when "
            "the account is gone."
        ),
    )
    task_count = serializers.IntegerField(help_text="Tasks the batch created or changed.")
    changed_since_count = serializers.IntegerField(
        allow_null=True,
        help_text=(
            "How many of those tasks have changed or been deleted since. An undo leaves "
            "them alone. `null` once the batch is undone."
        ),
    )
    changed_fields = serializers.ListField(
        child=serializers.CharField(),
        help_text="For `bulk_edit`, the task fields it changed; empty for other kinds.",
    )
    is_undoable = serializers.BooleanField(help_text=IS_UNDOABLE_HELP)
    undo_blocked_reason = serializers.ChoiceField(
        choices=BatchUndoBlockedReason.choices,
        help_text=(
            "Why this row cannot be undone; empty when it can. `rows_changed` appears only "
            "here: the undo endpoint would accept the call and reverse nothing."
        ),
    )
    undone_at = serializers.DateTimeField(allow_null=True)
    undo_result = BatchOperationUndoResultSerializer(allow_null=True)


class ProjectBatchOperationPageSerializer(serializers.Serializer[Any]):
    results = ProjectBatchOperationSerializer(many=True)
    next_cursor = serializers.CharField(
        allow_null=True, help_text="Pass as `cursor` for the next page; `null` on the last."
    )


class ProjectBatchOperationListView(APIView):
    """A project's batch writes, newest first, with a live undo verdict on each.

    GET /api/v1/projects/{project_pk}/batch-operations/?cursor=

    Any project member may read it, archived project included. Bounded by the ledger
    retention window, so the list never offers an undo the nightly purge has removed.
    """

    # IsProjectNotArchived is omitted on purpose: this is a read. An archived project's
    # rows report `project_archived` rather than disappearing.
    permission_classes = [IsAuthenticated, IsProjectMember]  # noqa: RUF012

    @extend_schema(
        summary="List a project's batch writes and whether each can be undone",
        parameters=[
            OpenApiParameter(
                "cursor",
                str,
                description="The last page's `next_cursor`. Opaque.",
            )
        ],
        responses={200: ProjectBatchOperationPageSerializer},
    )
    def get(self, request: Request, project_pk: str) -> Response:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        self.check_object_permissions(request, project)
        page, next_cursor = _page(project, _parse_cursor(request.query_params.get("cursor")))
        body = {"results": _describe(request, project, page), "next_cursor": next_cursor}
        return Response(ProjectBatchOperationPageSerializer(body).data)


#: Where a page ended. The id breaks ties: one transaction can write two ledger rows.
_Position = tuple[datetime, uuid.UUID]


def _parse_cursor(raw: str | None) -> _Position | None:
    if not raw:
        return None
    try:
        instant, _, pk = raw.partition("_")
        parsed = parse_datetime(instant)
        bounded = normalize_instant(parsed) if parsed and timezone.is_aware(parsed) else None
        if bounded is None:
            raise ValueError(raw)
        return bounded, uuid.UUID(pk)
    except ValueError as exc:
        raise ValidationError({"cursor": "Not a cursor this endpoint returned."}) from exc


def _page(project: Project, after: _Position | None) -> tuple[list[tuple[str, Any]], str | None]:
    """The newest page across every ledger. Reads keys first, then only the page's rows:
    a ledger row can hold a snapshot of 500 tasks."""
    retention = settings.TRUEPPM_BATCH_OPERATION_RETENTION_DAYS
    keys: list[tuple[datetime, uuid.UUID, str]] = []
    for kind, ledger in _LEDGERS.items():
        qs = ledger.rows().filter(project=project)
        if retention is not None:
            qs = qs.filter(**{f"{ledger.created}__gte": timezone.now() - timedelta(days=retention)})
        if after is not None:
            at, pk = after
            qs = qs.filter(
                Q(**{f"{ledger.created}__lt": at}) | Q(**{ledger.created: at, "pk__lt": pk})
            )
        newest = qs.order_by(f"-{ledger.created}", "-pk").values_list(ledger.created, "pk")
        keys.extend((at, pk, kind) for at, pk in newest[: PAGE_SIZE + 1])
    keys.sort(reverse=True)
    wanted = keys[:PAGE_SIZE]
    loaded: dict[tuple[str, Any], Any] = {}
    for kind in {k for _, _, k in wanted}:
        ledger = _LEDGERS[kind]
        ids = [pk for _, pk, k in wanted if k == kind]
        for obj in ledger.rows().select_related(ledger.actor).filter(pk__in=ids):
            loaded[(kind, obj.pk)] = obj
    rows = [(kind, loaded[(kind, pk)]) for _, pk, kind in wanted if (kind, pk) in loaded]
    more = len(keys) > PAGE_SIZE
    return rows, f"{wanted[-1][0].isoformat()}_{wanted[-1][1]}" if more else None


def _describe(
    request: Request, project: Project, page: list[tuple[str, Any]]
) -> list[dict[str, Any]]:
    """Shape a page of ledger rows. Task state is read once for the whole page."""
    from trueppm_api.apps.resources.services import assignment_units

    role = _membership_role(request, project.pk)
    may_undo = role_can_undo_batch_operation(role)
    sees_everyone = role is not None and role >= Role.ADMIN

    active = [(k, o) for k, o in page if o.status != _LEDGERS[k].undone]
    ids = {task_id for k, o in active for task_id in _LEDGERS[k].versions(o)}
    versions: dict[str, int] = {}
    edited: set[str] = set()
    live = Task.objects.filter(pk__in=ids, project=project, is_deleted=False)
    for pk, version, edited_at in live.values_list("pk", "server_version", "edited_at"):
        versions[str(pk)] = version
        if edited_at is not None:
            edited.add(str(pk))
    units = assignment_units(
        {
            task_id
            for k, o in active
            if k == BatchOperationKind.BULK_EDIT
            for task_id, entry in (o.task_snapshots or {}).items()
            if entry.get("owners")
        }
    )

    out: list[dict[str, Any]] = []
    for kind, obj in page:
        ledger = _LEDGERS[kind]
        recorded = ledger.versions(obj)
        undone = obj.status == ledger.undone
        changed = 0
        if undone:
            pass
        elif kind == BatchOperationKind.BULK_EDIT:
            changed = len(bulk_edit_touched_ids(obj.task_snapshots or {}, versions, units))
        elif kind == BatchOperationKind.TEMPLATE:
            changed = sum(1 for t in recorded if t not in versions or t in edited)
        else:
            changed = sum(1 for t, v in recorded.items() if versions.get(t) != v)

        # Authority, then state, then archived: the order every ledger reports in.
        reason = BatchUndoBlockedReason.NONE
        if not may_undo:
            reason = BatchUndoBlockedReason.FORBIDDEN
        elif undone:
            reason = BatchUndoBlockedReason.ALREADY_UNDONE
        elif project.is_archived:
            reason = BatchUndoBlockedReason.PROJECT_ARCHIVED
        elif changed >= len(recorded):
            reason = BatchUndoBlockedReason.ROWS_CHANGED

        actor = getattr(obj, ledger.actor)
        shown = actor is not None and (sees_everyone or actor.pk == request.user.pk)
        out.append(
            {
                "id": obj.pk,
                "kind": kind,
                "label": ledger.label(obj),
                "created_at": getattr(obj, ledger.created),
                "applied_by": (
                    {"id": actor.pk, "display_name": actor.get_full_name() or actor.username}
                    if shown
                    else None
                ),
                "task_count": len(recorded),
                "changed_since_count": None if undone else changed,
                "changed_fields": (
                    bulk_edit_fields(obj.task_snapshots or {})
                    if kind == BatchOperationKind.BULK_EDIT
                    else []
                ),
                "is_undoable": not reason.value,
                "undo_blocked_reason": reason.value,
                "undone_at": obj.undone_at,
                "undo_result": _undo_result(obj) if undone else None,
            }
        )
    return out


def _undo_result(obj: Any) -> dict[str, int] | None:
    summary = (obj.result_summary or {}).get("undo")
    if not summary:
        return None
    return {
        "reversed": summary.get("reverted", summary.get("deleted", 0)),
        "kept": summary.get("kept", 0) + summary.get("refused", 0),
    }
