"""Read + undo endpoints for the schedule outline's batch operation ledgers (ADR-0810, #2756).

Mirrors ``template_views.py``'s ``TemplateApplicationViewSet`` shape exactly:
read-only (these are server-written ledger rows, no client create/update/delete
door), scoped to the caller's project memberships, one ``undo`` POST action per
viewset. See ``task_batch_services.py`` for the actual undo logic — these views
are a thin RBAC + status-guard layer over it, same division of labor as the
template application endpoint.
"""

from __future__ import annotations

from typing import Any, cast

from django.db.models import QuerySet
from drf_spectacular.utils import OpenApiResponse, extend_schema, extend_schema_field
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response

from trueppm_api.apps.access.permissions import (
    IsProjectNotArchived,
    _membership_role,
    role_can_undo_batch_operation,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.ledger_undoability import (
    LEDGER_LIST_SCHEMA,
    BatchLedgerUndoabilityMixin,
)
from trueppm_api.apps.projects.models import (
    BulkEditOperation,
    CascadeClassificationOperation,
    PasteManyOperation,
    SyncBatchOperationStatus,
)
from trueppm_api.apps.projects.refusal_codes import BatchUndoBlockedReason
from trueppm_api.apps.projects.task_batch_services import (
    bulk_edit_fields,
    undo_bulk_edit_operation,
    undo_cascade_classification_operation,
    undo_paste_many_operation,
)
from trueppm_api.core.openapi import state_refusal_400, undo_summary_schema

#: Both ``undo`` actions refuse for two unrelated reasons that share a status code.
#: Spelling them out is the difference between a client retrying usefully and a
#: client retrying forever (#3354).
ARCHIVED_403 = (
    "Two causes, and a client must tell them apart: the caller is below the role "
    "floor for this action, **or** the project is archived. The archived case clears "
    "for no role — including Owner — so escalating the caller will never succeed; "
    "the project has to be unarchived (#3354)."
)


def _caller_project_ids(request: Request) -> QuerySet[Any]:
    from trueppm_api.apps.access.models import ProjectMembership

    return ProjectMembership.objects.filter(
        user=cast("Any", request.user), is_deleted=False, project__is_deleted=False
    ).values_list("project_id", flat=True)


def _require_admin(request: Request, project_id: Any) -> None:
    """⌘Z on a batch write is Admin+, the same bar as undoing a template apply
    (ADR-0773's "who may reverse a plan-shaping batch write" matrix). A plain
    Member may have authored the paste/cascade under Author mode and still not
    clear this floor.

    **The floor is open at #3355 and the reason once given for it was wrong.** This
    docstring used to say undo "removes work other collaborators may already be
    building on top of". It does not: ``undo_paste_many_operation`` and its cascade
    and import-fix siblings (all in ``projects.task_batch_services``) partition on
    ``server_version`` via ``_partition_touched`` and act only on the untouched rows,
    returning the rest as ``kept``. Nothing another collaborator wrote is removed.
    ADR-0880 §4 rejects the same premise for structural undo and implements
    actor-or-Admin instead.

    Defers the comparison to :func:`role_can_undo_batch_operation` rather than
    testing the ordinal here, because the cascade's apply endpoint reports the
    same rule to the client as ``can_undo`` and the two must not drift (#3304).
    """
    if not role_can_undo_batch_operation(_membership_role(request, project_id)):
        raise PermissionDenied("You need at least Project Manager role to undo this.")


class PasteManyOperationSerializer(
    BatchLedgerUndoabilityMixin, serializers.ModelSerializer[PasteManyOperation]
):
    class Meta:
        model = PasteManyOperation
        fields = [  # noqa: RUF012
            "id",
            "project",
            "applied_by",
            "status",
            "is_undoable",
            "undo_blocked_reason",
            "created_task_versions",
            "result_summary",
            "created_at",
            "undone_at",
        ]
        read_only_fields = fields

    def status_block_reason(self, obj: Any) -> str:
        if obj.status == SyncBatchOperationStatus.UNDONE:
            return BatchUndoBlockedReason.ALREADY_UNDONE.value
        return BatchUndoBlockedReason.NONE.value


class PasteManyOperationUndoSerializer(PasteManyOperationSerializer):
    """The ledger row **plus** the ``undo`` summary the action returns (#3416).

    The handler builds its body as ``data = serializer.data`` then ``data["undo"] =
    summary``, so declaring the bare ``PasteManyOperationSerializer`` as the ``200``
    would publish a document with no ``undo`` field — the one value the endpoint
    exists to report, missing from every generated SDK. See
    :func:`undo_summary_schema` for why that is worse than declaring nothing.
    """

    undo = serializers.SerializerMethodField()

    class Meta(PasteManyOperationSerializer.Meta):
        fields = [*PasteManyOperationSerializer.Meta.fields, "undo"]  # noqa: RUF012

    @extend_schema_field(
        undo_summary_schema(
            "What the undo did to the rows this paste created.",
            deleted="Rows removed — created by the paste and untouched since.",
            kept=(
                "Rows left in place because they have changed or been deleted since the "
                "paste, or sit above a row that stays."
            ),
        )
    )
    def get_undo(self, obj: PasteManyOperation) -> dict[str, int]:
        """The persisted summary, for a caller that serializes a row outside the action.

        The action itself returns the summary the service just computed rather than
        this — see its handler. They agree on every path that persists one.
        """
        return dict((obj.result_summary or {}).get("undo") or {})


@LEDGER_LIST_SCHEMA
class PasteManyOperationViewSet(
    IdempotencyMixin, viewsets.ReadOnlyModelViewSet[PasteManyOperation]
):
    serializer_class = PasteManyOperationSerializer
    # `undo` hard-deletes task rows, so this route is a write path and carries the
    # archived floor every sibling in the family carries (`StructuralOperationViewSet`,
    # `CsvImportUndoView`, `TaskBulkView`, `TaskClassificationView`). Reads are
    # unaffected — `IsProjectNotArchived` passes every SAFE_METHOD, so polling a
    # ledger row on an archived project still works (#3354).
    #
    # It resolves the project from the *object*, not a URL kwarg: this viewset is
    # router-registered at the top level, so `has_permission` finds no `project_pk`
    # and returns True, and the real check runs in `has_object_permission` off the
    # operation's `project_id` during `get_object()`. Role authority stays in
    # `_require_admin` below — this class enforces lifecycle state only.
    permission_classes = [IsAuthenticated, IsProjectNotArchived]  # noqa: RUF012

    def get_queryset(self) -> QuerySet[PasteManyOperation]:
        qs = PasteManyOperation.objects.filter(project_id__in=_caller_project_ids(self.request))
        project_id = self.request.query_params.get("project")
        if project_id:
            qs = qs.filter(project_id=project_id)
        return qs

    @extend_schema(
        request=None,
        responses={
            200: PasteManyOperationUndoSerializer,
            400: state_refusal_400(
                "This batch has already been undone. Verified against the status "
                "guard in ``undo`` (#3319). Also refused, with ``unschedulable_change``, "
                "when removing the rows would leave a graph the recalculation refuses, "
                "such as an FF/SF link into a "
                "parent that an emptied task puts back in the schedule (#5046). Nothing "
                "is removed and the undo stays available. The same is true when the undo "
                "would remove no row at all.",
                codes=("unschedulable_change",),
            ),
            403: OpenApiResponse(description=ARCHIVED_403),
        },
        description=(
            "Undo this paste-many batch — removes the rows it created that nobody has edited."
        ),
    )
    @action(detail=True, methods=["post"], url_path="undo")
    def undo(self, request: Request, pk: str | None = None) -> Response:
        operation = self.get_object()
        _require_admin(request, operation.project_id)
        if operation.status == SyncBatchOperationStatus.UNDONE:
            raise ValidationError({"detail": "This batch has already been undone."})
        summary = undo_paste_many_operation(operation, undone_by=request.user)
        operation.refresh_from_db()
        data: dict[str, Any] = self.get_serializer(operation).data
        data["undo"] = summary
        return Response(data, status=status.HTTP_200_OK)


class CascadeClassificationOperationSerializer(
    BatchLedgerUndoabilityMixin, serializers.ModelSerializer[CascadeClassificationOperation]
):
    class Meta:
        model = CascadeClassificationOperation
        fields = [  # noqa: RUF012
            "id",
            "project",
            "applied_by",
            "subtree_id",
            "status",
            "is_undoable",
            "undo_blocked_reason",
            "task_snapshots",
            "result_summary",
            "created_at",
            "undone_at",
        ]
        read_only_fields = fields

    def status_block_reason(self, obj: Any) -> str:
        if obj.status == SyncBatchOperationStatus.UNDONE:
            return BatchUndoBlockedReason.ALREADY_UNDONE.value
        return BatchUndoBlockedReason.NONE.value


class CascadeClassificationOperationUndoSerializer(CascadeClassificationOperationSerializer):
    """The ledger row **plus** the ``undo`` summary the action returns (#3416).

    Same defect and same fix as :class:`PasteManyOperationUndoSerializer`; the counts
    differ because a cascade undo writes prior values back rather than deleting rows.
    """

    undo = serializers.SerializerMethodField()

    class Meta(CascadeClassificationOperationSerializer.Meta):
        fields = [*CascadeClassificationOperationSerializer.Meta.fields, "undo"]  # noqa: RUF012

    @extend_schema_field(
        undo_summary_schema(
            "What the undo did to the rows this cascade reclassified.",
            reverted="Rows restored to their pre-cascade classification.",
            kept="Rows left as the cascade set them because they have changed since.",
        )
    )
    def get_undo(self, obj: CascadeClassificationOperation) -> dict[str, int]:
        """The persisted summary — see :meth:`PasteManyOperationUndoSerializer.get_undo`."""
        return dict((obj.result_summary or {}).get("undo") or {})


@LEDGER_LIST_SCHEMA
class CascadeClassificationOperationViewSet(
    IdempotencyMixin, viewsets.ReadOnlyModelViewSet[CascadeClassificationOperation]
):
    serializer_class = CascadeClassificationOperationSerializer
    # Same reasoning as `PasteManyOperationViewSet` above — `undo` writes
    # classification fields back onto existing rows, so it is a write path and takes
    # the archived floor (#3354).
    permission_classes = [IsAuthenticated, IsProjectNotArchived]  # noqa: RUF012

    def get_queryset(self) -> QuerySet[CascadeClassificationOperation]:
        qs = CascadeClassificationOperation.objects.filter(
            project_id__in=_caller_project_ids(self.request)
        )
        project_id = self.request.query_params.get("project")
        if project_id:
            qs = qs.filter(project_id=project_id)
        return qs

    @extend_schema(
        request=None,
        responses={
            200: CascadeClassificationOperationUndoSerializer,
            400: state_refusal_400(
                "This cascade has already been undone. Verified against the status "
                "guard in ``undo`` (#3319). Also refused when every row has changed since: "
                "nothing is written and the undo stays available."
            ),
            403: OpenApiResponse(description=ARCHIVED_403),
        },
        description="Undo this cascade — restores each untouched row's prior classification.",
    )
    @action(detail=True, methods=["post"], url_path="undo")
    def undo(self, request: Request, pk: str | None = None) -> Response:
        operation = self.get_object()
        _require_admin(request, operation.project_id)
        if operation.status == SyncBatchOperationStatus.UNDONE:
            raise ValidationError({"detail": "This cascade has already been undone."})
        summary = undo_cascade_classification_operation(operation, undone_by=request.user)
        operation.refresh_from_db()
        data: dict[str, Any] = self.get_serializer(operation).data
        data["undo"] = summary
        return Response(data, status=status.HTTP_200_OK)


class BulkEditOperationSerializer(
    BatchLedgerUndoabilityMixin, serializers.ModelSerializer[BulkEditOperation]
):
    """One bulk edit. The recorded values stay server-side: the row names which fields
    changed and on how many tasks, not a copy of the plan's earlier contents."""

    task_count = serializers.SerializerMethodField()
    changed_fields = serializers.SerializerMethodField()

    class Meta:
        model = BulkEditOperation
        fields = [  # noqa: RUF012
            "id",
            "project",
            "applied_by",
            "status",
            "is_undoable",
            "undo_blocked_reason",
            "task_count",
            "changed_fields",
            "result_summary",
            "created_at",
            "undone_at",
        ]
        read_only_fields = fields

    def status_block_reason(self, obj: Any) -> str:
        if obj.status == SyncBatchOperationStatus.UNDONE:
            return BatchUndoBlockedReason.ALREADY_UNDONE.value
        return BatchUndoBlockedReason.NONE.value

    @extend_schema_field(
        serializers.IntegerField(min_value=0, help_text="Tasks whose values the edit changed.")
    )
    def get_task_count(self, obj: BulkEditOperation) -> int:
        return len(obj.task_snapshots or {})

    @extend_schema_field(
        serializers.ListField(
            child=serializers.CharField(),
            help_text="Task fields the edit changed on any task, `owners` included, sorted.",
        )
    )
    def get_changed_fields(self, obj: BulkEditOperation) -> list[str]:
        return bulk_edit_fields(obj.task_snapshots or {})


class BulkEditOperationUndoSerializer(BulkEditOperationSerializer):
    """The ledger row **plus** the ``undo`` summary the action returns (#3416)."""

    undo = serializers.SerializerMethodField()

    class Meta(BulkEditOperationSerializer.Meta):
        fields = [*BulkEditOperationSerializer.Meta.fields, "undo"]  # noqa: RUF012

    @extend_schema_field(
        undo_summary_schema(
            "What the undo did to the tasks this edit changed.",
            reverted="Tasks put back to their values and owners from before the edit.",
            kept="Tasks left alone because they have changed or been deleted since.",
            refused=(
                "Unchanged tasks left alone because a rule no longer allows their earlier "
                "values, for example a sprint that has closed or a date that would slip "
                "committed work."
            ),
        )
    )
    def get_undo(self, obj: BulkEditOperation) -> dict[str, int]:
        """The persisted summary — see :meth:`PasteManyOperationUndoSerializer.get_undo`."""
        return dict((obj.result_summary or {}).get("undo") or {})


@LEDGER_LIST_SCHEMA
class BulkEditOperationViewSet(IdempotencyMixin, viewsets.ReadOnlyModelViewSet[BulkEditOperation]):
    serializer_class = BulkEditOperationSerializer
    # Same reasoning as `PasteManyOperationViewSet` above — `undo` writes values back onto
    # existing rows, so it is a write path and takes the archived floor (#3354).
    permission_classes = [IsAuthenticated, IsProjectNotArchived]  # noqa: RUF012

    def get_queryset(self) -> QuerySet[BulkEditOperation]:
        qs = BulkEditOperation.objects.filter(project_id__in=_caller_project_ids(self.request))
        project_id = self.request.query_params.get("project")
        if project_id:
            qs = qs.filter(project_id=project_id)
        return qs

    @extend_schema(
        request=None,
        responses={
            200: BulkEditOperationUndoSerializer,
            400: state_refusal_400(
                "This edit has already been undone, or no task can go back to its earlier "
                "values because each has changed since or a rule refuses it. Nothing is "
                "changed, and in the second case the undo stays available."
            ),
            403: OpenApiResponse(description=ARCHIVED_403),
        },
        description=(
            "Undo this bulk edit — puts back the values and owners each task had before it, "
            "on every task that has not changed since. A project start date that the edit "
            "pulled earlier is not moved back."
        ),
    )
    @action(detail=True, methods=["post"], url_path="undo")
    def undo(self, request: Request, pk: str | None = None) -> Response:
        operation = self.get_object()
        _require_admin(request, operation.project_id)
        if operation.status == SyncBatchOperationStatus.UNDONE:
            raise ValidationError({"detail": "This edit has already been undone."})
        summary = undo_bulk_edit_operation(operation, request)
        operation.refresh_from_db()
        data: dict[str, Any] = self.get_serializer(operation).data
        data["undo"] = summary
        return Response(data, status=status.HTTP_200_OK)
