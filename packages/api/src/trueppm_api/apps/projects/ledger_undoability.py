"""The ``is_undoable`` + ``undo_blocked_reason`` pair on the batch undo ledgers (#4294).

``StructuralOperation`` already reports undoability as a server fact. Paste-many,
cascade-classification and template-application rows did not, so a client listing
them saw ``status: active`` on rows the caller could never undo (below the Admin+
floor, or on an archived project) and had to re-derive the rule itself. This mixin
gives the three ledgers the same pair, computed from the same checks their ``undo``
actions enforce, so the read and the write cannot disagree.
"""

from __future__ import annotations

from typing import Any

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    extend_schema,
    extend_schema_field,
    extend_schema_view,
)
from rest_framework import serializers

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.access.permissions import _membership_role, role_can_undo_batch_operation
from trueppm_api.apps.projects.refusal_codes import BatchUndoBlockedReason

IS_UNDOABLE_HELP = (
    "Can THIS caller undo this row right now? `true` exactly when "
    "`undo_blocked_reason` is the empty string. A live check, not a capture-time flag."
)


#: Every undo ledger's list filters on ``?project=`` in ``get_queryset``; declaring it
#: lets a client generated from the schema scope a ledger to one project (#4294).
LEDGER_LIST_SCHEMA = extend_schema_view(
    list=extend_schema(
        parameters=[
            OpenApiParameter(
                "project",
                OpenApiTypes.UUID,
                OpenApiParameter.QUERY,
                description="Only rows for this project.",
            )
        ]
    )
)


class BatchLedgerUndoabilityMixin(serializers.Serializer[Any]):
    """Adds ``is_undoable`` and ``undo_blocked_reason`` to a batch ledger serializer.

    Also ``applied_by``, under the project batch list's rule for naming people, so a
    reader cannot learn from the ledger what the list withholds.

    Subclasses implement :meth:`status_block_reason` — the one check that differs per
    ledger — and list both field names in ``Meta.fields``. The role and archived
    checks are shared because every batch undo enforces the same two
    (``role_can_undo_batch_operation`` and ``IsProjectNotArchived``).
    """

    applied_by = serializers.SerializerMethodField()
    is_undoable = serializers.SerializerMethodField()
    undo_blocked_reason = serializers.SerializerMethodField()

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        #: project_id -> is_archived, one query per distinct project on a page.
        self._archived_cache: dict[Any, bool] = {}

    def status_block_reason(self, obj: Any) -> str:
        """The ledger-specific status reason, or ``""`` when status allows an undo."""
        raise NotImplementedError

    @extend_schema_field(
        serializers.IntegerField(
            allow_null=True,
            help_text=(
                "Who ran it. Owners and Admins see everyone; below that you see only your "
                "own id and `null` for anyone else. Also `null` when the account is gone."
            ),
        )
    )
    def get_applied_by(self, obj: Any) -> int | None:
        request = self.context.get("request")
        if request is None or obj.applied_by_id is None:
            return None
        role = _membership_role(request, obj.project_id)
        if obj.applied_by_id == request.user.pk or (role is not None and role >= Role.ADMIN):
            return int(obj.applied_by_id)
        return None

    def _project_archived(self, project_id: Any) -> bool:
        if project_id not in self._archived_cache:
            from trueppm_api.apps.projects.models import Project

            self._archived_cache[project_id] = Project.objects.filter(
                pk=project_id, is_archived=True
            ).exists()
        return self._archived_cache[project_id]

    def _reason(self, obj: Any) -> str:
        # Same order as the structural ledger: authority first, then state.
        request = self.context.get("request")
        if request is not None and not role_can_undo_batch_operation(
            _membership_role(request, obj.project_id)
        ):
            return BatchUndoBlockedReason.FORBIDDEN.value
        status_reason = self.status_block_reason(obj)
        if status_reason:
            return status_reason
        if self._project_archived(obj.project_id):
            return BatchUndoBlockedReason.PROJECT_ARCHIVED.value
        return BatchUndoBlockedReason.NONE.value

    @extend_schema_field(serializers.BooleanField(help_text=IS_UNDOABLE_HELP))
    def get_is_undoable(self, obj: Any) -> bool:
        return not self._reason(obj)

    @extend_schema_field(
        serializers.ChoiceField(
            choices=BatchUndoBlockedReason.choices,
            help_text=(
                "Why this row cannot be undone, from a closed set (#4294). The empty "
                "string means it can. A `true` read is not a promise: the undo can "
                "still refuse with `unschedulable_change`."
            ),
        )
    )
    def get_undo_blocked_reason(self, obj: Any) -> str:
        return self._reason(obj)
