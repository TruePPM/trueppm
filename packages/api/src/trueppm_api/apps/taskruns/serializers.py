"""Serializers for TaskRun API."""

from __future__ import annotations

from typing import Any

from drf_spectacular.utils import extend_schema_serializer
from rest_framework import serializers

from trueppm_api.apps.taskruns.attribution import initiator_visible
from trueppm_api.apps.taskruns.models import TaskRun


class _ErrorDetailAdminOnlyMixin:
    """Blanks ``error_detail`` unless the caller is an Admin+ on the run's project.

    ``error_detail`` is the raw exception text from the Celery worker and can carry
    tracebacks, file paths and internal identifiers. Both task-run endpoints are
    readable by any project member (Viewer+), so the field is redacted per row at
    serialization time. The role is resolved against each row's own project because
    ``GlobalTaskRunViewSet`` spans projects; ``_membership_role`` caches per request,
    so a list costs one lookup per distinct project. With no request in context the
    field is blanked (fail closed) — the opposite of ``ApiTokenAuditEntrySerializer``,
    where the redacted value is an IP rather than diagnostic text.
    """

    context: dict[str, Any]

    def to_representation(self, instance: TaskRun) -> dict[str, Any]:
        data: dict[str, Any] = super().to_representation(instance)  # type: ignore[misc]
        if not data.get("error_detail"):
            return data
        # layering-ok: the redaction decision is the project RBAC role, which only
        # access owns; same upward edge the views already take for IsProjectAdmin.
        from trueppm_api.apps.access.models import Role

        # layering-ok: _membership_role is the per-request role cache this must share.
        from trueppm_api.apps.access.permissions import _membership_role

        request = self.context.get("request")
        role = _membership_role(request, instance.project_id) if request is not None else None
        if role is None or role < Role.ADMIN:
            data["error_detail"] = ""
        return data


class TaskRunSerializer(_ErrorDetailAdminOnlyMixin, serializers.ModelSerializer[TaskRun]):
    """Read-only serializer for TaskRun progress records.

    Exposes all fields needed to drive a progress indicator: status,
    progress_pct, progress_msg, and timing fields for duration display.
    All fields are read-only — TaskRun records are created and updated
    by the Celery worker, never directly via the API.

    ``initiated_by`` is exposed as a username string, not the raw auth.User
    integer PK, so a Viewer-tier member cannot harvest user ids. ``error_detail``
    is blank for callers below the Admin role. On a Monte Carlo run the username
    follows the project's run-attribution audience (ADR-0144); the person who
    started the run always sees it.
    """

    initiated_by_username = serializers.SerializerMethodField()

    class Meta:
        model = TaskRun
        fields = [
            "id",
            "task_name",
            "celery_task_id",
            "project",
            "initiated_by_username",
            "status",
            "progress_pct",
            "progress_msg",
            "result_summary",
            "error_detail",
            "created_at",
            "started_at",
            "completed_at",
        ]
        read_only_fields = fields

    def get_initiated_by_username(self, obj: TaskRun) -> str | None:
        user = obj.initiated_by
        if user is None or not self._may_name_initiator(obj):
            return None
        return getattr(user, "username", None) or getattr(user, "email", None)

    def _may_name_initiator(self, obj: TaskRun) -> bool:
        request = self.context.get("request")
        if request is not None and obj.initiated_by_id == request.user.pk:
            return True
        # One decision per task type and project: a page repeats both many times.
        seen: dict[tuple[str, Any], bool] = self.context.setdefault("_initiator_visible", {})
        key = (obj.task_name, obj.project_id)
        if key not in seen:
            seen[key] = initiator_visible(obj.task_name, request, obj.project)
        return seen[key]


# critical_path is deprecated, not removed, here: runs recorded before 0.5 still
# carry it and the API keeps echoing what was persisted (api/stability.md).
@extend_schema_serializer(deprecate_fields=["critical_path"])
class SchedulerRunResultSummarySerializer(serializers.Serializer[Any]):
    """Typed view over TaskRun.result_summary when task_name='scheduling.recalculate'.

    The tracker writes ``{"project_finish": "YYYY-MM-DD", "critical_count": N,
    "status_date": "YYYY-MM-DD"}`` from ``_run_schedule`` (the id list moved to the
    webhook payload in #4656; rows written before that still carry ``critical_path``).
    Fields are optional because failed runs may never reach ``set_result()``.
    """

    project_finish = serializers.DateField(required=False, allow_null=True)
    # Not allow_null: DRF serves a missing key as null when allow_null is set, which
    # would put ``critical_path: null`` on every new run. No writer ever stored null
    # here, so omitting the key when the row lacks it loses nothing.
    critical_path = serializers.ListField(
        child=serializers.CharField(),
        required=False,
        help_text=(
            "Deprecated: present only on runs recorded before critical_count; "
            "new runs omit it. Read critical_count instead."
        ),
    )
    critical_count = serializers.IntegerField(
        required=False,
        min_value=0,
        help_text="How many tasks were on the critical path.",
    )
    # The data date this run was actually computed against (ADR-0752 §4) — a
    # REST fallback for a client that missed the live cpm_complete/
    # task_run_completed broadcast, mirroring the MC status_date provenance
    # convention (#2638). Always present on a successful run; absent on a
    # dateless-but-settled result (``_settle_empty``), which never resolves one.
    status_date = serializers.DateField(required=False, allow_null=True)


class SchedulerRunSerializer(_ErrorDetailAdminOnlyMixin, serializers.ModelSerializer[TaskRun]):
    """Typed view over TaskRun records for scheduler recalculation runs.

    Exposes ``initiated_by`` as a username string rather than a user UUID —
    observability audit readers (Marcus/SOC 2) want a human-readable name, and
    this avoids leaking user PKs to non-admin project members.
    """

    initiated_by_username = serializers.SerializerMethodField()
    result_summary = SchedulerRunResultSummarySerializer(allow_null=True, required=False)

    class Meta:
        model = TaskRun
        fields = [
            "id",
            "status",
            "progress_pct",
            "progress_msg",
            "result_summary",
            "error_detail",
            "initiated_by_username",
            "created_at",
            "started_at",
            "completed_at",
        ]
        read_only_fields = fields

    def get_initiated_by_username(self, obj: TaskRun) -> str | None:
        user = obj.initiated_by
        if user is None:
            return None
        return getattr(user, "username", None) or getattr(user, "email", None)
