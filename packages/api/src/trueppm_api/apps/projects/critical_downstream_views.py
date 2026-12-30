"""The board's critical-downstream badge reads (ADR-1766, #610)."""

from __future__ import annotations

from typing import Any

from django.shortcuts import get_object_or_404
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import serializers
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsPlanningDetailReader,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)

from .critical_downstream import LIST_CAP, critical_downstream, downstream_row
from .models import Project, Task


class CriticalDownstreamCountSerializer(serializers.Serializer[dict[str, Any]]):
    task_id = serializers.UUIDField()
    downstream_count = serializers.IntegerField(
        min_value=1,
        help_text=(
            "Open critical tasks that come after this one through dependency links, "
            "directly or through other open critical tasks. A count, not a slip."
        ),
    )


class CriticalDownstreamSerializer(serializers.Serializer[dict[str, Any]]):
    tasks = CriticalDownstreamCountSerializer(
        many=True, help_text="Only tasks with at least one critical task after them."
    )


class CriticalDownstreamTaskSerializer(serializers.Serializer[dict[str, Any]]):
    task_id = serializers.UUIDField()
    qualified_id = serializers.CharField()
    name = serializers.CharField()
    finish = serializers.DateField(
        allow_null=True, help_text="Scheduled finish from the last recalculation."
    )
    is_milestone = serializers.BooleanField()


class CriticalDownstreamDetailSerializer(serializers.Serializer[dict[str, Any]]):
    task_id = serializers.UUIDField()
    downstream_count = serializers.IntegerField(help_text="The total, even when truncated.")
    tasks = CriticalDownstreamTaskSerializer(
        many=True, help_text=f"Earliest finish first, at most {LIST_CAP}."
    )
    truncated = serializers.BooleanField()


class _CriticalDownstreamBase(McpReadableViewMixin, APIView):
    mcp_scope = McpScope.PATH
    # Derived from dependency links, and the rows carry task names and dates, so an
    # agent needs both areas.
    agent_area = ("schedule", "dependencies")
    project_url_kwarg = "pk"
    permission_classes = [IsAuthenticated, IsPlanningDetailReader, IsProjectNotArchived]  # noqa: RUF012

    def _project(self, request: Request, pk: str) -> Project:
        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        self.check_object_permissions(request, project)
        return project


class CriticalDownstreamView(_CriticalDownstreamBase):
    """Per open critical task, how many open critical tasks come after it.

    Scheduler and above (``role_shows_planning_detail``): the board badge it feeds is
    planning detail. Answers from the last recalculation and runs no CPM pass.
    """

    @extend_schema(
        operation_id="project_critical_downstream",
        summary="Critical tasks downstream, counted per task",
        responses={200: CriticalDownstreamSerializer},
    )
    def get(self, request: Request, pk: str) -> Response:
        project = self._project(request, pk)
        counts = critical_downstream(project.pk).counts()
        return Response(
            {"tasks": [{"task_id": tid, "downstream_count": n} for tid, n in counts.items()]}
        )


class CriticalDownstreamDetailView(_CriticalDownstreamBase):
    """The open critical tasks that come after one task."""

    @extend_schema(
        operation_id="project_critical_downstream_detail",
        summary="Critical tasks downstream of one task",
        responses={
            200: CriticalDownstreamDetailSerializer,
            404: OpenApiResponse(description="Unknown project, or no such task in it."),
        },
    )
    def get(self, request: Request, pk: str, task_id: Any) -> Response:
        project = self._project(request, pk)
        task = get_object_or_404(
            Task.objects.only("id"), pk=task_id, project_id=project.pk, is_deleted=False
        )
        found = critical_downstream(project.pk).downstream_of(str(task.pk))
        return Response(
            {
                "task_id": str(task.pk),
                "downstream_count": len(found),
                "tasks": [downstream_row(t, project.code or "") for t in found[:LIST_CAP]],
                "truncated": len(found) > LIST_CAP,
            }
        )
