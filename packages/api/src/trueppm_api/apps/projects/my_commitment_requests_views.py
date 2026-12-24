"""``GET /api/v1/me/commitment-requests/``: the requests waiting on me (ADR-1485 D8, #5250).

My Work's pending count, and the list the sprint band and My Work decide from in
place. A commitment change (an added-scope injection or a date slip) waits on
whoever holds the accept authority, so this read answers "what is waiting on me":
PENDING ``SprintScopeChange`` rows on the projects where the caller holds that
authority, and nothing else. A member below the bar sees an empty envelope rather
than a 403, because the same surface renders for everyone and "nothing waits on
you" is the true answer for them.

The decision itself stays on the existing ``scope-changes/{id}/accept|reject/``
routes, which keep their role gate, their refusal of API tokens and their audit
trail; this view only reads.
"""

from __future__ import annotations

import uuid
from typing import Any

from django.db import models as db_models
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, extend_schema
from rest_framework import serializers, status
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.projects.commitment_risk import _requester_name
from trueppm_api.apps.projects.commitment_status_serializers import OpenScopeChangeSerializer
from trueppm_api.apps.projects.models import format_qualified_task_ref

#: The list is bounded; the counts are not. ``truncated`` says when rows were left out.
#: It is a preview to decide from, not a paginated list, so it is named ``requests``
#: rather than ``results`` and carries no continuation key.
MAX_RESULTS = 50

_KINDS = ("injection", "slip")


class MyCommitmentRequestSerializer(OpenScopeChangeSerializer):
    """One PENDING commitment change, with the project and sprint it belongs to."""

    project_id = serializers.UUIDField()
    project_name = serializers.CharField()
    sprint_id = serializers.UUIDField()
    sprint_name = serializers.CharField()
    sprint_finish_date = serializers.DateField(allow_null=True)


class MyCommitmentRequestsSerializer(serializers.Serializer[dict[str, Any]]):
    """The envelope: exact counts, the oldest request's age, and a bounded list."""

    pending_count = serializers.IntegerField(
        help_text="PENDING requests of both kinds waiting on you (after any filter)."
    )
    slip_count = serializers.IntegerField(help_text="Of `pending_count`, date slips.")
    injection_count = serializers.IntegerField(help_text="Of `pending_count`, added scope.")
    oldest_requested_at = serializers.DateTimeField(
        allow_null=True, help_text="When the longest-waiting request was made; null when none."
    )
    oldest_age_seconds = serializers.IntegerField(
        allow_null=True, help_text="Seconds since `oldest_requested_at`, at `as_of`."
    )
    requests = MyCommitmentRequestSerializer(
        many=True, help_text=f"Oldest first, at most {MAX_RESULTS}."
    )
    truncated = serializers.BooleanField(
        help_text="`requests` holds fewer rows than `pending_count`."
    )
    as_of = serializers.DateTimeField()


def _pending_queryset(user: Any) -> Any:
    """PENDING rows on live, unarchived projects where ``user`` may decide them.

    Archived projects are left out because the decision routes refuse every write
    there (``assert_project_not_archived``): counting a request nobody can act on
    would make the number unreachable. A request on a task deleted since is left
    out as well, matching the sprint band's ``oldest_pending_request_at``.
    """
    from trueppm_api.apps.projects.models import ScopeChangeStatus, SprintScopeChange
    from trueppm_api.apps.projects.services import accept_authority_project_ids

    project_ids = accept_authority_project_ids(user)
    if not project_ids:
        return SprintScopeChange.objects.none()
    return SprintScopeChange.objects.filter(
        status=ScopeChangeStatus.PENDING,
        task__project_id__in=project_ids,
        task__is_deleted=False,
        task__project__is_deleted=False,
        task__project__is_archived=False,
        sprint__is_deleted=False,
    )


class MyCommitmentRequestsView(APIView):
    """List the commitment-change requests waiting on the caller's decision."""

    permission_classes = [IsAuthenticated]  # noqa: RUF012

    @extend_schema(
        summary="Commitment-change requests waiting on my decision",
        description=(
            "PENDING sprint scope changes of both kinds (`injection`, `slip`) on the "
            "projects where you hold the accept authority (role Admin or above, or the "
            "Scrum Master or Product Owner facet on the project's team). Anyone else "
            "gets an empty envelope. Decide a row with "
            "`POST /scope-changes/{id}/accept/` or `/reject/`."
        ),
        parameters=[
            OpenApiParameter(
                "sprint",
                OpenApiTypes.UUID,
                required=False,
                description="Only requests in this sprint.",
            ),
            OpenApiParameter(
                "kind",
                OpenApiTypes.STR,
                required=False,
                enum=list(_KINDS),
                description="Only requests of this kind.",
            ),
        ],
        responses={
            200: MyCommitmentRequestsSerializer,
            400: OpenApiResponse(description="`sprint` is not a UUID or `kind` is unknown."),
        },
    )
    def get(self, request: Request) -> Response:
        qs = _pending_queryset(request.user)
        sprint = request.query_params.get("sprint")
        if sprint:
            try:
                qs = qs.filter(sprint_id=uuid.UUID(str(sprint)))
            except ValueError:
                return Response({"sprint": ["Must be a UUID."]}, status=status.HTTP_400_BAD_REQUEST)
        kind = request.query_params.get("kind")
        if kind:
            if kind not in _KINDS:
                return Response(
                    {"kind": [f"Must be one of: {', '.join(_KINDS)}."]},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            qs = qs.filter(kind=kind)

        counts = qs.aggregate(
            total=db_models.Count("pk"),
            slips=db_models.Count("pk", filter=db_models.Q(kind="slip")),
            oldest=db_models.Min("added_at"),
        )
        rows = list(
            qs.select_related("added_by", "sprint", "task__project").order_by("added_at", "pk")[
                :MAX_RESULTS
            ]
        )
        now = timezone.now()
        oldest = counts["oldest"]
        payload = {
            "pending_count": counts["total"],
            "slip_count": counts["slips"],
            "injection_count": counts["total"] - counts["slips"],
            "oldest_requested_at": oldest,
            "oldest_age_seconds": (max(0, int((now - oldest).total_seconds())) if oldest else None),
            "requests": [
                {
                    "id": r.pk,
                    "kind": r.kind,
                    "batch_id": r.batch_id,
                    "task_id": r.task_id,
                    "task_qualified_id": format_qualified_task_ref(r.task),
                    "task_name": r.item_name,
                    "requested_by": r.added_by_id,
                    "requested_by_name": _requester_name(r.added_by),
                    "requested_at": r.added_at,
                    "age_seconds": max(0, int((now - r.added_at).total_seconds())),
                    "proposed_start": r.proposed_start,
                    "proposed_finish": r.proposed_finish,
                    "reason": r.reason,
                    "project_id": r.task.project_id,
                    "project_name": r.task.project.name,
                    "sprint_id": r.sprint_id,
                    "sprint_name": r.sprint.name,
                    "sprint_finish_date": r.sprint.finish_date,
                }
                for r in rows
            ],
            "truncated": counts["total"] > len(rows),
            "as_of": now,
        }
        return Response(MyCommitmentRequestsSerializer(payload).data)
