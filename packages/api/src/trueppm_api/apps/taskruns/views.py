"""Views for task run progress tracking API."""

from __future__ import annotations

from django.db.models import QuerySet
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    extend_schema_view,
    inline_serializer,
)
from rest_framework import serializers, status
from rest_framework.decorators import action
from rest_framework.mixins import ListModelMixin, RetrieveModelMixin
from rest_framework.permissions import BasePermission, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.viewsets import GenericViewSet, ReadOnlyModelViewSet

from trueppm_api.apps.access.permissions import IsProjectAdmin, IsProjectMember
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.taskruns.models import TaskRun, TaskRunStatus
from trueppm_api.apps.taskruns.serializers import SchedulerRunSerializer, TaskRunSerializer
from trueppm_api.core.openapi import UNDECLARE_FILTER_PARAMS
from trueppm_api.core.query_params import parse_datetime_param, require_known_value

# Task name written by scheduling.tasks.recalculate_schedule via TaskRunTracker.
# The scheduler-runs endpoint is a typed thin view over TaskRun filtered on this.
SCHEDULER_TASK_NAME = "scheduling.recalculate"
# Mirrors scheduling.views.MC_TASK_NAME (taskruns sits below scheduling in the layering).
_MC_TASK_NAME = "scheduling.monte_carlo"


class ProjectTaskRunViewSet(
    IdempotencyMixin, ListModelMixin, RetrieveModelMixin, GenericViewSet[TaskRun]
):
    """List and retrieve TaskRuns scoped to a project.

    List/retrieve: Viewer+ (IsProjectMember).
    Cancel: Admin+ (IsProjectAdmin).
    """

    serializer_class = TaskRunSerializer
    # Exempt from the archived-write invariant (#3414). `cancel` is the viewset's only
    # unsafe method and it writes no project data — it sets a Valkey cancel flag and
    # revokes a Celery task. A run can still be in flight when the project is archived
    # (archiving does not drain the queue), and gating the stop signal would leave an
    # Admin unable to halt a job on a plan they just froze — the same catch-22 the
    # `unarchive` bypass exists to avoid.
    archived_write_exempt = (
        "cancel signals an in-flight run to stop and writes no project state; blocking "
        "it would strand a run started before the archive with no way to halt it"
    )

    def get_permissions(self) -> list[BasePermission]:
        if self.action == "cancel":
            return [IsAuthenticated(), IsProjectAdmin()]
        return [IsAuthenticated(), IsProjectMember()]

    def get_queryset(self) -> QuerySet[TaskRun]:
        project_pk = self.kwargs["project_pk"]
        # select_related('project') so the cancel action (obj.project) avoids an
        # extra query per retrieved instance; initiated_by feeds initiated_by_username.
        return TaskRun.objects.filter(project_id=project_pk).select_related(
            "project__program", "initiated_by"
        )

    def get_object(self) -> TaskRun:
        obj: TaskRun = super().get_object()
        self.check_object_permissions(self.request, obj.project)
        return obj

    @extend_schema(
        summary="Cancel a task run",
        request=None,
        responses={
            202: OpenApiResponse(
                response=inline_serializer(
                    name="TaskRunCancelAccepted",
                    fields={"detail": serializers.CharField()},
                ),
                description="Cancellation requested.",
            ),
            409: OpenApiResponse(
                description=(
                    "Task run is not cancelable: it is not active (not PENDING or RUNNING), "
                    "or it is a RUNNING Monte Carlo simulation, whose engine call cannot "
                    "be interrupted. Body: {'detail': str}."
                )
            ),
        },
    )
    @action(detail=True, methods=["post"], url_path="cancel")
    def cancel(self, request: Request, **kwargs: object) -> Response:
        """Signal cancellation for a running task."""
        task_run = self.get_object()

        if task_run.status not in (TaskRunStatus.PENDING, TaskRunStatus.RUNNING):
            return Response(
                {"detail": "Task run is not active."},
                status=status.HTTP_409_CONFLICT,
            )

        # The engine is one uninterruptible call, so a cancel flag set now would
        # never be read: answer honestly instead of 202-ing a no-op (#5068).
        if task_run.status == TaskRunStatus.RUNNING and task_run.task_name == _MC_TASK_NAME:
            return Response(
                {
                    "detail": (
                        "A running Monte Carlo simulation cannot be canceled. It ends on "
                        "its own when it finishes or reaches the server time budget."
                    )
                },
                status=status.HTTP_409_CONFLICT,
            )

        from trueppm_api.apps.taskruns.tracker import _CANCEL_KEY, _CANCEL_TTL
        from trueppm_api.core import valkey

        try:
            r = valkey.client(valkey.DB_CELERY, decode_responses=True)
            cancel_key = _CANCEL_KEY.format(task_run_id=str(task_run.pk))
            r.set(cancel_key, "1", ex=_CANCEL_TTL)
        except Exception:
            pass  # Best-effort; tracker will also check on next update

        # Also revoke the Celery task to interrupt it if it hasn't started yet.
        if task_run.celery_task_id:
            try:
                from celery import current_app

                current_app.control.revoke(task_run.celery_task_id, terminate=False)
            except Exception:
                # Best-effort; the Redis cancel flag above is the authoritative stop signal
                pass

        return Response({"detail": "Cancellation requested."}, status=status.HTTP_202_ACCEPTED)


class GlobalTaskRunViewSet(ReadOnlyModelViewSet[TaskRun]):
    """Global task run access — detail by UUID and active runs across projects.

    Active runs are scoped to projects where the requesting user is a member.
    This is a personal in-flight view, not a PMO rollup.
    """

    serializer_class = TaskRunSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self) -> QuerySet[TaskRun]:
        from django.contrib.auth.models import AbstractBaseUser

        from trueppm_api.apps.access.models import ProjectMembership

        user = self.request.user
        # Scope to projects the user is a member of. AnonymousUser is excluded
        # by IsAuthenticated before this is called, but mypy needs the cast.
        if not isinstance(user, AbstractBaseUser):
            return TaskRun.objects.none()
        # is_deleted=False (#819 sibling): without this, a user whose
        # membership was soft-deleted still sees task-run history (including
        # scheduler-run audit metadata) for projects they were removed from.
        # Same pattern fixed in VelocitySuggestionViewSet.get_queryset.
        project_ids = ProjectMembership.objects.filter(
            user=user, is_deleted=False, project__is_deleted=False
        ).values_list("project_id", flat=True)
        return TaskRun.objects.filter(project_id__in=project_ids).select_related(
            "project__program", "initiated_by"
        )

    @extend_schema(
        parameters=UNDECLARE_FILTER_PARAMS,
        summary="List active task runs",
        responses={200: TaskRunSerializer(many=True)},
    )
    @action(detail=False, methods=["get"], url_path="active")
    def active(self, request: Request) -> Response:
        """Return PENDING + RUNNING task runs across the user's projects.

        Paginated (#1317): the ``list`` action already pages through the project
        default, but this custom action returned the full set — across many
        projects with long-running recalcs that is unbounded.
        """
        qs = self.get_queryset().filter(status__in=[TaskRunStatus.PENDING, TaskRunStatus.RUNNING])
        page = self.paginate_queryset(qs)
        if page is not None:
            return self.get_paginated_response(self.get_serializer(page, many=True).data)
        return Response(self.get_serializer(qs, many=True).data)


@extend_schema_view(
    list=extend_schema(
        responses={
            200: SchedulerRunSerializer(many=True),
            400: OpenApiResponse(
                description=(
                    "Unknown `status` value, or an unparseable `started_after` / "
                    "`started_before`; the body is keyed by the offending parameter."
                )
            ),
        },
        parameters=[
            OpenApiParameter(
                name="status",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                enum=TaskRunStatus.values,
                many=True,
                description=(
                    "Filter by run status; repeatable (?status=success&status=failed). An "
                    "unknown value is a 400."
                ),
            ),
            OpenApiParameter(
                name="started_after",
                type=OpenApiTypes.DATETIME,
                location=OpenApiParameter.QUERY,
                required=False,
                description="Only runs with started_at at or after this ISO-8601 instant.",
            ),
            OpenApiParameter(
                name="started_before",
                type=OpenApiTypes.DATETIME,
                location=OpenApiParameter.QUERY,
                required=False,
                description="Only runs with started_at at or before this ISO-8601 instant.",
            ),
        ],
    ),
)
class ProjectSchedulerRunViewSet(ListModelMixin, RetrieveModelMixin, GenericViewSet[TaskRun]):
    """Scheduler recalculation history for a project.

    Thin typed view over TaskRun filtered to ``task_name='scheduling.recalculate'``.
    Used by the Shell's "last recalculated" indicator and for SOC 2 audit evidence
    (filter by status / date range, read-only).

    Query params:
        status: one or more TaskRunStatus values (repeat: ?status=success&status=failed)
        started_after: ISO-8601 datetime — include runs with started_at >= this
        started_before: ISO-8601 datetime — include runs with started_at <= this
        ordering: created_at | -created_at (default: -created_at)
    """

    serializer_class = SchedulerRunSerializer
    permission_classes = [IsAuthenticated, IsProjectMember]

    def get_queryset(self) -> QuerySet[TaskRun]:
        project_pk = self.kwargs["project_pk"]
        qs = TaskRun.objects.filter(
            project_id=project_pk, task_name=SCHEDULER_TASK_NAME
        ).select_related("initiated_by")

        # An empty value is ignored (unfiltered), as before the vocabulary check.
        statuses = [s for s in self.request.query_params.getlist("status") if s]
        for s in statuses:
            require_known_value("status", s, TaskRunStatus.values)
        if statuses:
            qs = qs.filter(status__in=statuses)

        started_after = self.request.query_params.get("started_after")
        if started_after:
            qs = qs.filter(started_at__gte=parse_datetime_param("started_after", started_after))
        started_before = self.request.query_params.get("started_before")
        if started_before:
            qs = qs.filter(started_at__lte=parse_datetime_param("started_before", started_before))

        ordering = self.request.query_params.get("ordering", "-created_at")
        if ordering not in ("created_at", "-created_at"):
            ordering = "-created_at"
        return qs.order_by(ordering)

    def get_object(self) -> TaskRun:
        obj: TaskRun = super().get_object()
        self.check_object_permissions(self.request, obj.project)
        return obj
