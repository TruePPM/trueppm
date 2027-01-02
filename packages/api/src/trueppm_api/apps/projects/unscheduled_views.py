"""Unscheduled work: the split, the bulk accept and the link dry run (#2986)."""

from __future__ import annotations

from typing import Any, ClassVar

from django.db import transaction
from django.shortcuts import get_object_or_404
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import serializers, status
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.models import ProjectMembership
from trueppm_api.apps.access.permissions import (
    CommitmentSlipAuditMixin,
    IsProjectMember,
    IsProjectMemberWrite,
    IsProjectNotArchived,
    IsProjectPlanAuthor,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.scheduling.cpm_admission import CpmBusy, cpm_busy_response
from trueppm_api.apps.scheduling.provenance_serializers import AnswerProvenanceSerializer

from . import unscheduled
from .agent_scope import apply_agent_strips
from .models import DEPENDENCY_TYPE_CHOICES, Project
from .schedule_whatif import CEILING_REASON, caller_access
from .schedule_whatif_views import WhatIfFinishSerializer, WhatIfLoadItemSerializer


class UnscheduledCountsSerializer(serializers.Serializer[dict[str, Any]]):
    placeable = serializers.IntegerField(
        help_text="To do tasks linked after work the engine schedules, waiting to be accepted."
    )
    unlinked = serializers.IntegerField(
        help_text="To do tasks with no predecessor the engine schedules."
    )
    unlinked_with_resources = serializers.IntegerField(
        help_text="How many of `unlinked` have a person assigned with units above 0."
    )
    backlog = serializers.IntegerField(
        help_text="Backlog items with no sprint. Unscheduled by design; in neither count above."
    )
    targeted = serializers.IntegerField(
        help_text="Backlog items targeted to a sprint, which dates them."
    )


class PlaceableTaskSerializer(serializers.Serializer[dict[str, Any]]):
    id = serializers.UUIDField()
    predecessor_id = serializers.UUIDField(
        help_text=(
            "The predecessor that drives the start, or the latest-finishing one. It can be a "
            "task in another project, linked by an accepted cross-project dependency."
        )
    )
    dep_type = serializers.ChoiceField(choices=DEPENDENCY_TYPE_CHOICES)
    lag = serializers.IntegerField(help_text="Calendar days.")
    predecessor_count = serializers.IntegerField()
    start = serializers.DateField(
        allow_null=True, help_text="The engine's start. Null until the first recalculation."
    )
    finish = serializers.DateField(allow_null=True)


class UnscheduledProvenanceSerializer(serializers.Serializer[dict[str, Any]]):
    """Which engine run the dates came from, and whether they still stand."""

    engine_version = serializers.CharField()
    plan_version = serializers.IntegerField(help_text="Send this back to accept the dates.")
    computed_at = serializers.DateTimeField(
        allow_null=True,
        help_text="When the last recalculation finished. Send this back to accept the dates.",
    )
    stale = serializers.BooleanField(
        help_text=(
            "The plan changed after `computed_at` and a recalculation is queued or running, so "
            "the dates are about to be replaced."
        )
    )
    computable = serializers.BooleanField(
        help_text="False while the last recalculation failed; the dates are then the previous ones."
    )


class UnscheduledSerializer(serializers.Serializer[dict[str, Any]]):
    counts = UnscheduledCountsSerializer()
    qualified_ids = serializers.DictField(
        child=serializers.CharField(),
        required=False,
        help_text="Task id to PLAT-T-10 reference, for this project's tasks listed here.",
    )
    placeable = PlaceableTaskSerializer(many=True)
    unlinked_ids = serializers.ListField(child=serializers.UUIDField())
    successor_only_ids = serializers.ListField(
        child=serializers.UUIDField(),
        help_text="The `unlinked_ids` that other work follows. They still need a start.",
    )
    targeted = serializers.DictField(
        child=serializers.ListField(child=serializers.UUIDField()),
        help_text="Task ids by the id of the sprint they are targeted to.",
    )
    cycle = serializers.ListField(
        child=serializers.UUIDField(),
        allow_null=True,
        help_text=(
            "When a dependency loop is why the dates are not computable: the tasks in it, in "
            "order, the first repeated at the end."
        ),
    )


UnscheduledSerializer._declared_fields["_provenance"] = UnscheduledProvenanceSerializer()


class UnscheduledAcceptSerializer(serializers.Serializer[dict[str, Any]]):
    task_ids = serializers.ListField(
        child=serializers.UUIDField(), min_length=1, max_length=unscheduled.MAX_TASK_IDS
    )
    plan_version = serializers.IntegerField(help_text="`_provenance.plan_version` as read.")
    computed_at = serializers.DateTimeField(
        allow_null=True, help_text="`_provenance.computed_at` as read."
    )

    def validate_task_ids(self, ids: list[Any]) -> list[Any]:
        if len(set(ids)) != len(ids):
            raise serializers.ValidationError("Each task may appear once.")
        return ids


class AcceptedStartSerializer(serializers.Serializer[dict[str, Any]]):
    id = serializers.UUIDField()
    planned_start = serializers.DateField()


class AcceptRefusalSerializer(serializers.Serializer[dict[str, Any]]):
    id = serializers.UUIDField()
    code = serializers.CharField(
        help_text="`not_placeable`, or a row code of `POST /projects/{id}/tasks/bulk/`."
    )
    message = serializers.CharField()


class UnscheduledAcceptResponseSerializer(serializers.Serializer[dict[str, Any]]):
    accepted = AcceptedStartSerializer(many=True)
    rejected = AcceptRefusalSerializer(many=True)


class LinkDryRunSerializer(serializers.Serializer[dict[str, Any]]):
    predecessor_id = serializers.UUIDField()
    successor_ids = serializers.ListField(
        child=serializers.UUIDField(), min_length=1, max_length=unscheduled.MAX_TASK_IDS
    )
    type = serializers.ChoiceField(choices=DEPENDENCY_TYPE_CHOICES, default="FS")
    lag = serializers.IntegerField(
        default=0, min_value=-3650, max_value=3650, help_text="Calendar days."
    )

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        ids = attrs["successor_ids"]
        if len(set(ids)) != len(ids):
            raise serializers.ValidationError({"successor_ids": "Each task may appear once."})
        if attrs["predecessor_id"] in ids:
            raise serializers.ValidationError(
                {"predecessor_id": "A task cannot start after itself."}
            )
        return attrs


class LinkedStartSerializer(serializers.Serializer[dict[str, Any]]):
    task_id = serializers.UUIDField()
    current_start = serializers.DateField(allow_null=True)
    start = serializers.DateField()
    finish = serializers.DateField()


class LinkDryRunResponseSerializer(serializers.Serializer[dict[str, Any]]):
    starts = LinkedStartSerializer(many=True)
    finish_change = WhatIfFinishSerializer(allow_null=True)
    over_allocated = WhatIfLoadItemSerializer(
        many=True,
        help_text=(
            "People the links would push over 100%, each with the first week it happens. Empty "
            "when the caller may only see the count (see the schedule what-if's `people_load`)."
        ),
    )
    over_allocated_count = serializers.IntegerField()
    reason = serializers.ChoiceField(
        choices=[CEILING_REASON],
        allow_null=True,
        help_text="Why there is no answer: the project is above the recompute ceiling.",
    )


LinkDryRunResponseSerializer._declared_fields["_provenance"] = AnswerProvenanceSerializer()


class UnscheduledView(McpReadableViewMixin, APIView):
    """A project's unscheduled work, split by what each task is waiting for.

    Any project member may read it: every id in it is a task they can already list.
    """

    mcp_scope = McpScope.PATH
    agent_area = "schedule"
    project_url_kwarg = "pk"
    permission_classes = [IsAuthenticated, IsProjectMember]  # noqa: RUF012
    agent_strips: ClassVar[dict[str | None, dict[str, tuple[str, ...]]]] = {
        None: {
            "dependencies": (
                "placeable[].predecessor_id",
                "placeable[].dep_type",
                "placeable[].lag",
                "placeable[].predecessor_count",
                "successor_only_ids",
                "cycle",
            ),
            "resources": ("counts.unlinked_with_resources",),
        }
    }

    @extend_schema(
        operation_id="project_unscheduled",
        summary="Unscheduled work, split by what it is waiting for",
        responses={
            200: UnscheduledSerializer,
            404: OpenApiResponse(description="Unknown project."),
        },
    )
    def get(self, request: Request, pk: str) -> Response:
        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        self.check_object_permissions(request, project)
        data = UnscheduledSerializer(unscheduled.unscheduled_answer(project)).data
        return Response(apply_agent_strips(data, request, self.agent_strips[None]))


class UnscheduledAcceptView(CommitmentSlipAuditMixin, IdempotencyMixin, APIView):
    """Commit the engine's start on the named tasks, as one change.

    Each task takes the start stored now, through the same row checks as a bulk edit, with
    one recalculation and one broadcast. If the plan or its dates moved since the caller
    read them the request is refused whole: the dates would not be the ones they agreed to.
    """

    project_url_kwarg = "pk"
    permission_classes = [  # noqa: RUF012
        IsAuthenticated,
        IsProjectMemberWrite,
        IsProjectPlanAuthor,
        IsProjectNotArchived,
    ]

    @extend_schema(
        operation_id="project_unscheduled_accept",
        summary="Accept the engine's start on unscheduled tasks",
        request=UnscheduledAcceptSerializer,
        responses={
            200: UnscheduledAcceptResponseSerializer,
            404: OpenApiResponse(description="Unknown project."),
            409: OpenApiResponse(
                description=(
                    "`stale_schedule`: `plan_version` or `computed_at` no longer matches, a "
                    "recalculation is outstanding, or the last one failed. Nothing was written."
                )
            ),
        },
    )
    def post(self, request: Request, pk: str) -> Response:
        from trueppm_api.apps.projects.task_batch_services import record_bulk_edit_operation
        from trueppm_api.apps.projects.task_bulk import (
            BulkContext,
            BulkOutcome,
            apply_task_operations,
        )
        from trueppm_api.apps.projects.views import (
            _lock_bulk_targets,
            _register_bulk_commit_hooks,
            collect_webhooks,
        )
        from trueppm_api.apps.scheduling.services import collect_recalculates

        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        # The load-bearing role check on a ``projects/<pk>/`` route, as on the bulk view.
        self.check_object_permissions(request, project)
        body = UnscheduledAcceptSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        task_ids = [str(t) for t in body.validated_data["task_ids"]]
        caller: Any = request.user
        role = (
            ProjectMembership.objects.filter(
                project_id=project.pk, project__is_deleted=False, user=caller, is_deleted=False
            )
            .values_list("role", flat=True)
            .first()
        )
        out = BulkOutcome()
        with transaction.atomic(), collect_webhooks(), collect_recalculates():
            # Task rows before the project row, the order ``save()`` takes them in.
            locked, foreign = _lock_bulk_targets(
                project, [{"op": "update", "id": tid} for tid in task_ids]
            )
            project = Project.objects.select_for_update(of=("self",)).get(pk=project.pk)
            unscheduled.assert_dates_current(
                project, body.validated_data["plan_version"], body.validated_data["computed_at"]
            )
            operations, refused = unscheduled.accept_operations(project, task_ids)
            apply_task_operations(
                operations,
                BulkContext(
                    project=project,
                    request=request,
                    caller_role=-1 if role is None else role,
                    caller=caller,
                    locked_by_id=locked,
                    foreign_ids=foreign,
                ),
                out,
            )
            # The trays' own Undo lives in the page; this is what is left after a reload.
            record_bulk_edit_operation(project, caller, out.row_edits)
            _register_bulk_commit_hooks(out, str(project.pk), set())
        starts = {op["id"]: op["data"]["planned_start"] for op in operations}
        return Response(
            {
                "accepted": [
                    {"id": e["id"], "planned_start": starts[e["id"]]} for e in out.applied
                ],
                "rejected": [
                    *(
                        {
                            "id": tid,
                            "code": "not_placeable",
                            "message": "The engine has no start to accept for this task.",
                        }
                        for tid in refused
                    ),
                    *(
                        {"id": e["id"], "code": e["code"], "message": e["message"]}
                        for e in [*out.rejected, *out.skipped]
                    ),
                ],
            }
        )


class DependencyDryRunView(IdempotencyMixin, APIView):
    """What linking tasks after one predecessor would do, without linking them.

    Runs the engine on the stored network and on the network with the links added. Any
    project member may ask; per-person load is gated inside, as on the schedule what-if.
    """

    # Read-only: a replayed answer would only be an older one.
    idempotency_exempt = True
    project_url_kwarg = "pk"
    permission_classes = [IsAuthenticated, IsProjectMember, IsProjectNotArchived]  # noqa: RUF012
    throttle_classes = [ScopedRateThrottle]  # noqa: RUF012
    throttle_scope = "schedule_whatif_recompute"

    @extend_schema(
        operation_id="project_dependency_dry_run",
        summary="Preview linking tasks after one predecessor (read-only)",
        request=LinkDryRunSerializer,
        responses={
            200: LinkDryRunResponseSerializer,
            400: OpenApiResponse(
                description=(
                    "Invalid body, a task the engine does not schedule in this project, a "
                    "summary task as a successor, or links the engine refuses (a loop)."
                )
            ),
            404: OpenApiResponse(description="Unknown project."),
            429: OpenApiResponse(description="Throttled; see Retry-After."),
            503: OpenApiResponse(
                description="`schedule_busy`: every CPM slot is in use. See Retry-After."
            ),
        },
    )
    def post(self, request: Request, pk: str) -> Response:
        from trueppm_scheduler.engine import CyclicDependencyError

        from trueppm_api.apps.scheduling.answer_stamp import stamp_answer

        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        self.check_object_permissions(request, project)
        body = LinkDryRunSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        try:
            answer, inputs = unscheduled.dry_run_links(
                project,
                str(data["predecessor_id"]),
                [str(t) for t in data["successor_ids"]],
                data["type"],
                data["lag"],
                caller_access(request, project),
            )
        except CpmBusy:
            return cpm_busy_response()
        except (CyclicDependencyError, ValueError) as exc:
            # DryRunInputError and the engine's InvalidScheduleInput are both ValueErrors.
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except OverflowError:
            return Response(
                {"detail": "Project schedule exceeds the representable date range."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        return Response(
            LinkDryRunResponseSerializer(stamp_answer(answer, engine_inputs=inputs)).data
        )
