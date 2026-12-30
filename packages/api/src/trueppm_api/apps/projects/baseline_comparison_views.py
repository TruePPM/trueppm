"""``GET /projects/<project_pk>/baselines/<from>/compare/<to>/`` (ADR-1756 B, #5609)."""

from __future__ import annotations

from typing import Any

from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, extend_schema
from rest_framework import serializers, status
from rest_framework.generics import get_object_or_404
from rest_framework.pagination import PageNumberPagination
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsProjectMember,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.scheduling.calendars import (
    project_sched_calendars,
    resolve_applied_calendars,
)

from .baseline_comparison import PRESENCE, baseline_comparison
from .baseline_variance_views import EXPERIMENTAL_EXTENSIONS, parse_min_days
from .metric_provenance import METRIC_DEFINITIONS
from .models import Baseline, Project

#: The response's ``definitions`` keys; each names a ``comparison.<key>`` sentence.
_DEFINED = (
    "start_delta_working_days",
    "finish_delta_working_days",
    "tasks_compared",
    "tasks_moved",
    "tasks_finishing_later",
    "tasks_finishing_earlier",
    "finish_slip_working_days_total",
    "top_slip",
    "project_finish",
    "only_in_from",
    "only_in_to",
    "calendar_matches_capture",
)

_DESCRIPTION = """\
Compare two baselines of one project: `baseline_pk` is the reference ("from") and \
`to_baseline_pk` the other side ("to"). Read-only, from the two frozen snapshots: no \
schedule is recalculated.

* **Sign.** Signed working days, positive when the date is later in `to` than in `from`. \
Swapping the two ids negates every delta.
* **Calendar.** Both sides are counted on the project's composed calendar as it is now. A \
later calendar edit can change a delta between two snapshots whose dates are fixed. \
`calendars: []` means the Monday to Friday default.
* **Summary scope.** `summary`, `only_in_from` and `only_in_to` cover every row and are the \
same on every page. Summary tasks are left out of the task counts, so one slip is counted \
once. `finish_slip_working_days_total` adds only the tasks that finish later.
* **Moved.** Start or finish moved by at least `max(min_days, 1)` working days.
* **One-sided tasks.** Listed whatever `min_days` is, with the missing side's dates and both \
deltas null, and never counted as moved.
* **Ordering.** Largest finish slip first, pulled-in tasks after unmoved ones, then rows with \
no comparable finish; ties by start delta, name and id. 50 rows a page.
* **No cause.** The links that drove either set of dates were not captured. For why the plan \
was re-baselined, read the project's baseline decisions.
"""


class ComparedBaselineSerializer(serializers.Serializer[dict[str, Any]]):
    """One side of the comparison."""

    id = serializers.UUIDField()
    name = serializers.CharField()
    created_at = serializers.DateTimeField()
    is_active = serializers.BooleanField()
    has_cpm_dates = serializers.BooleanField(
        help_text=(
            "False when the baseline was captured before dates were computed; the project "
            "finish of that side is then null."
        )
    )
    calendar_matches_capture = serializers.BooleanField(
        allow_null=True,
        help_text=(
            "Whether the project's own calendar still has the id and working week recorded "
            "when this baseline was captured; null when none was recorded. It cannot see an "
            "edited holiday or a changed calendar layer."
        ),
    )


class BaselineComparisonRowSerializer(serializers.Serializer[dict[str, Any]]):
    """One task in either snapshot. Positive deltas mean later in ``to``."""

    task_id = serializers.UUIDField()
    task_qualified_id = serializers.CharField(
        allow_null=True, help_text="Null when the task has been purged."
    )
    task_name = serializers.CharField(help_text="The name frozen in `to`, else in `from`.")
    is_milestone = serializers.BooleanField()
    is_summary = serializers.BooleanField(
        help_text=(
            "Whether the task is a summary task today. Summary tasks are not counted in `summary`."
        )
    )
    presence = serializers.ChoiceField(choices=PRESENCE)
    from_start = serializers.DateField(allow_null=True)
    from_finish = serializers.DateField(allow_null=True)
    to_start = serializers.DateField(allow_null=True)
    to_finish = serializers.DateField(allow_null=True)
    start_delta_working_days = serializers.IntegerField(allow_null=True)
    finish_delta_working_days = serializers.IntegerField(allow_null=True)


class ComparisonTopSlipSerializer(serializers.Serializer[dict[str, Any]]):
    """The leaf task whose finish slipped most from ``from`` to ``to``."""

    task_id = serializers.UUIDField()
    task_qualified_id = serializers.CharField(allow_null=True)
    task_name = serializers.CharField()
    from_finish = serializers.DateField(allow_null=True)
    to_finish = serializers.DateField(allow_null=True)
    finish_delta_working_days = serializers.IntegerField()


class ComparisonProjectFinishSerializer(serializers.Serializer[dict[str, Any]]):
    """The project finish (latest task finish) in each baseline."""

    from_finish = serializers.DateField(allow_null=True)
    to_finish = serializers.DateField(allow_null=True)
    delta_working_days = serializers.IntegerField(allow_null=True)


class BaselineComparisonSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """The "what moved" rollup over every row, not just this page."""

    tasks_compared = serializers.IntegerField()
    tasks_moved = serializers.IntegerField()
    tasks_finishing_later = serializers.IntegerField()
    tasks_finishing_earlier = serializers.IntegerField()
    finish_slip_working_days_total = serializers.IntegerField()
    top_slip = ComparisonTopSlipSerializer(allow_null=True)
    project_finish = ComparisonProjectFinishSerializer()


class ComparisonCalendarRefSerializer(serializers.Serializer[dict[str, Any]]):
    """One working calendar applied to the project."""

    id = serializers.UUIDField()
    name = serializers.CharField()


class ComparisonCalendarSerializer(serializers.Serializer[dict[str, Any]]):
    """The calendar both sides were counted on."""

    calendars = ComparisonCalendarRefSerializer(
        many=True, help_text="Empty means the Monday to Friday default."
    )
    working_days = serializers.IntegerField(
        help_text="Composed working week as a bitmask: Monday is 1, Sunday is 64."
    )


class BaselineComparisonSerializer(serializers.Serializer[dict[str, Any]]):
    """The paginated comparison envelope."""

    count = serializers.IntegerField()
    next = serializers.URLField(allow_null=True)
    previous = serializers.URLField(allow_null=True)
    results = BaselineComparisonRowSerializer(many=True)
    from_baseline = ComparedBaselineSerializer()
    to_baseline = ComparedBaselineSerializer()
    calendar = ComparisonCalendarSerializer()
    min_days = serializers.IntegerField()
    only_in_from = serializers.IntegerField()
    only_in_to = serializers.IntegerField()
    summary = BaselineComparisonSummarySerializer()
    definitions = serializers.DictField(child=serializers.CharField())
    as_of = serializers.DateTimeField()


def _side(baseline: Baseline, project: Project) -> dict[str, Any]:
    """A baseline's identity, and whether the project calendar is the one it recorded."""
    recorded = (baseline.calendar_id_at_capture, baseline.calendar_working_days)
    own = project.calendar
    matches = (
        None
        if recorded == (None, None)
        else own is not None and recorded == (own.pk, own.working_days)
    )
    return {
        "id": baseline.pk,
        "name": baseline.name,
        "created_at": baseline.created_at,
        "is_active": baseline.is_active,
        "has_cpm_dates": baseline.has_cpm_dates,
        "calendar_matches_capture": matches,
    }


class BaselineComparisonView(McpReadableViewMixin, APIView):
    """Signed working-day movement per task between two baselines.

    Same audience as the baseline reads: any project member. Read-only.
    """

    # ADR-0678: projects/<project_pk>/… — an opted-out project is a 403.
    mcp_scope = McpScope.PATH
    agent_area = "baselines"
    permission_classes = [IsAuthenticated, IsProjectMember, IsProjectNotArchived]  # noqa: RUF012

    @extend_schema(
        operation_id="project_baseline_comparison",
        summary="Compare two baselines of a project",
        description=_DESCRIPTION,
        parameters=[
            OpenApiParameter(
                name="min_days",
                type=OpenApiTypes.INT,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "List a task in both baselines when its start or finish moved by at least "
                    "this many working days. Default 1; 0 lists every shared task. Tasks in "
                    "one baseline only are always listed."
                ),
            ),
            OpenApiParameter(
                name="page",
                type=OpenApiTypes.INT,
                location=OpenApiParameter.QUERY,
                required=False,
                description="1-based page number, 50 rows a page.",
            ),
        ],
        responses={
            200: BaselineComparisonSerializer,
            400: OpenApiResponse(
                description=(
                    "Both ids name the same baseline (`code: same_baseline`), or `min_days` "
                    "is not a whole number of 0 or more."
                )
            ),
            403: OpenApiResponse(
                description="Not a project member, or an agent without Baselines read."
            ),
            404: OpenApiResponse(
                description=(
                    "Unknown project, baseline or page. A deleted baseline and one of "
                    "another project are unknown."
                )
            ),
        },
        extensions=EXPERIMENTAL_EXTENSIONS,
    )
    def get(
        self, request: Request, project_pk: str, baseline_pk: str, to_baseline_pk: str
    ) -> Response:
        project = get_object_or_404(
            Project.objects.select_related("calendar"), pk=project_pk, is_deleted=False
        )
        self.check_object_permissions(request, project)
        # Both ids are resolved within the path's project: the second one must not
        # reach a baseline the caller was never checked against.
        in_project = Baseline.objects.filter(project_id=project.pk, is_deleted=False)
        from_baseline = get_object_or_404(in_project, pk=baseline_pk)
        to_baseline = get_object_or_404(in_project, pk=to_baseline_pk)
        if from_baseline.pk == to_baseline.pk:
            return Response(
                {"detail": "Choose two different baselines.", "code": "same_baseline"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        from_baseline.project = project  # the key that qualifies each row, already loaded
        min_days = parse_min_days(request.query_params.get("min_days"))
        calendar = project_sched_calendars([project.pk])[str(project.pk)]
        comparison = baseline_comparison(from_baseline, to_baseline, calendar, min_days=min_days)

        paginator = PageNumberPagination()
        page = paginator.paginate_queryset(comparison.rows, request, view=self)
        assert page is not None  # PAGE_SIZE is set globally
        body = {
            **paginator.get_paginated_response(page).data,
            "from_baseline": _side(from_baseline, project),
            "to_baseline": _side(to_baseline, project),
            "calendar": {
                "calendars": [
                    {"id": c.pk, "name": c.name} for c in resolve_applied_calendars(project)
                ],
                "working_days": calendar.working_days,
            },
            "min_days": min_days,
            "only_in_from": comparison.only_in_from,
            "only_in_to": comparison.only_in_to,
            "summary": comparison.summary,
            "definitions": {k: METRIC_DEFINITIONS[f"comparison.{k}"] for k in _DEFINED},
            "as_of": timezone.now(),
        }
        return Response(BaselineComparisonSerializer(body).data, status=status.HTTP_200_OK)
