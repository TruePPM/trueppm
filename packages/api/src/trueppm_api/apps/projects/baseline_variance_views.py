"""``GET /projects/<project_pk>/baselines/<baseline_pk>/variance/`` (ADR-1485 D3, #5129)."""

from __future__ import annotations

from typing import Any, ClassVar

from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, extend_schema
from rest_framework import serializers, status
from rest_framework.pagination import PageNumberPagination
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import BaseThrottle, ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsProjectMember,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.projects.agent_scope import agent_lacks_read, apply_agent_strips
from trueppm_api.apps.scheduling.calendars import project_sched_calendars
from trueppm_api.apps.scheduling.derivation_summary import finish_causes

from .baseline_variance import baseline_variance, move_size_sort_key
from .models import Baseline, Project

#: ADR-1485 D7: the published contract for an experimental read.
EXPERIMENTAL_EXTENSIONS = {
    "x-experimental": True,
    "x-stability-window": "At least two minor releases of notice before a breaking change.",
}


#: Rows per page when no causes are asked for. A cause costs a walk of the driving links
#: for each row, which is what keeps the default page small; without them a page is one
#: pass over rows already in memory, and every further page repeats that pass.
ROWS_ONLY_PAGE_SIZE = 1000

ORDER_FINISH_SLIP = "finish_slip"
ORDER_MOVE_SIZE = "move_size"


class DerivationRefSerializer(serializers.Serializer[dict[str, Any]]):
    """The arguments of ``get_schedule_derivation`` that explain a row's current finish."""

    task_id = serializers.UUIDField()
    quantity = serializers.ChoiceField(choices=["early_finish"])


class BaselineVarianceRowSerializer(serializers.Serializer[dict[str, Any]]):
    """One task's movement against the baseline. Positive deltas mean later."""

    task_id = serializers.UUIDField()
    task_qualified_id = serializers.CharField()
    task_name = serializers.CharField()
    is_milestone = serializers.BooleanField()
    baseline_start = serializers.DateField(allow_null=True)
    baseline_finish = serializers.DateField(allow_null=True)
    current_start = serializers.DateField(allow_null=True)
    current_finish = serializers.DateField(allow_null=True)
    start_delta_working_days = serializers.IntegerField(allow_null=True)
    finish_delta_working_days = serializers.IntegerField(allow_null=True)
    cause = serializers.CharField(allow_null=True)
    derivation_ref = DerivationRefSerializer(allow_null=True)


class TopSlipSerializer(serializers.Serializer[dict[str, Any]]):
    """The leaf task whose finish slipped most, with the provenance of its current finish."""

    task_id = serializers.UUIDField()
    task_qualified_id = serializers.CharField()
    task_name = serializers.CharField()
    baseline_finish = serializers.DateField(allow_null=True)
    current_finish = serializers.DateField(allow_null=True)
    finish_delta_working_days = serializers.IntegerField()
    cause = serializers.CharField(allow_null=True)
    derivation_ref = DerivationRefSerializer(allow_null=True)


class ProjectFinishVarianceSerializer(serializers.Serializer[dict[str, Any]]):
    """The project finish (latest task finish) in the baseline and now."""

    baseline_finish = serializers.DateField(
        allow_null=True,
        help_text=(
            "Latest finish in the snapshot, deleted tasks included; null when the "
            "baseline predates CPM (has_cpm_dates=false)."
        ),
    )
    current_finish = serializers.DateField(
        allow_null=True, help_text="Latest finish of the live tasks, added tasks included."
    )
    delta_working_days = serializers.IntegerField(
        allow_null=True,
        help_text=(
            "Signed working days the project finish moved; positive is later. Null when "
            "either side has no finish, or the baseline predates CPM (has_cpm_dates=false)."
        ),
    )


class BaselineVarianceSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """The "what moved" rollup over every row, not just this page.

    Summary tasks are left out of the counts so a slip is counted once. A task
    moved when its start or finish moved by at least ``max(min_days, 1)`` working days.
    """

    tasks_moved = serializers.IntegerField()
    tasks_finishing_later = serializers.IntegerField()
    tasks_finishing_earlier = serializers.IntegerField()
    finish_slip_working_days_total = serializers.IntegerField(
        help_text="Sum of the finish slips of the tasks finishing later, in working days."
    )
    top_slip = TopSlipSerializer(allow_null=True)
    project_finish = ProjectFinishVarianceSerializer()


class BaselineVarianceSerializer(serializers.Serializer[dict[str, Any]]):
    """The paginated variance envelope."""

    count = serializers.IntegerField()
    next = serializers.URLField(allow_null=True)
    previous = serializers.URLField(allow_null=True)
    results = BaselineVarianceRowSerializer(many=True)
    baseline_id = serializers.UUIDField()
    baseline_name = serializers.CharField()
    has_cpm_dates = serializers.BooleanField()
    min_days = serializers.IntegerField()
    added = serializers.IntegerField()
    removed = serializers.IntegerField()
    summary = BaselineVarianceSummarySerializer()
    as_of = serializers.DateTimeField()
    causes_unavailable = serializers.BooleanField(
        help_text=(
            "True when the server was too busy to work out causes for this response. "
            "Each ``cause`` and ``derivation_ref`` is then null; retry to get them. "
            "False when the request set ``causes=false``, where they are null by choice."
        ),
    )


def parse_min_days(raw: str | None) -> int:
    if raw is None or raw == "":
        return 1
    try:
        value = int(raw)
    except ValueError:
        value = -1
    if value < 0:
        raise serializers.ValidationError({"min_days": "Must be a whole number of 0 or more."})
    return value


def parse_causes(raw: str | None) -> bool:
    """Whether to work out each row's cause. Anything but true/false is a 400."""
    if raw is None or raw == "":
        return True
    value = {"true": True, "false": False}.get(raw.lower())
    if value is None:
        raise serializers.ValidationError({"causes": "Must be true or false."})
    return value


def parse_order(raw: str | None) -> str:
    """The row order, defaulting to the latest finish slip first."""
    value = raw or ORDER_FINISH_SLIP
    if value not in (ORDER_FINISH_SLIP, ORDER_MOVE_SIZE):
        raise serializers.ValidationError(
            {"order": f"Must be {ORDER_FINISH_SLIP} or {ORDER_MOVE_SIZE}."}
        )
    return value


class BaselineVarianceView(McpReadableViewMixin, APIView):
    """Signed working-day variance per task against one baseline.

    Same audience as the baseline reads: any project member. Read-only.
    """

    # ADR-0678: projects/<project_pk>/… — an opted-out project is a 403.
    mcp_scope = McpScope.PATH
    # Every figure here is a live date subtracted from a baseline snapshot, so a
    # ``baselines=none`` agent must not read it (#5118).
    agent_area = "baselines"
    # ``cause`` names a driving predecessor and its link, and ``derivation_ref`` is the
    # argument pair for the Dependencies-area derivation read, so both follow that area.
    agent_strips: ClassVar[dict[str | None, dict[str, tuple[str, ...]]]] = {
        None: {
            "dependencies": (
                "results[].cause",
                "results[].derivation_ref",
                "summary.top_slip.cause",
                "summary.top_slip.derivation_ref",
            )
        }
    }
    # One CPM pass per page to derive each row's cause, so it shares the derivation
    # read's cost class and budget. ``get_throttles`` moves ``causes=false`` off it.
    # An agent's calls stay in the compute-heavy bucket either way.
    mcp_compute_heavy = True
    throttle_classes = [ScopedRateThrottle]  # noqa: RUF012
    throttle_scope = "cpm_on_read"
    permission_classes = [IsAuthenticated, IsProjectMember, IsProjectNotArchived]  # noqa: RUF012

    def get_throttles(self) -> list[BaseThrottle]:
        """Bill what the request costs: ``causes=false`` runs no CPM pass.

        Only a literal ``false`` moves it off the CPM budget, so a malformed value is
        charged as the dearer read on its way to its 400.
        """
        rows_only = (self.request.query_params.get("causes") or "").lower() == "false"
        self.throttle_scope = "baseline_variance_rows" if rows_only else "cpm_on_read"
        return super().get_throttles()

    @extend_schema(
        operation_id="project_baseline_variance",
        summary="Project-wide variance against a baseline",
        parameters=[
            OpenApiParameter(
                name="min_days",
                type=OpenApiTypes.INT,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "List a task when its start or finish moved by at least this many "
                    "working days. Default 1; 0 lists every task on both sides."
                ),
            ),
            OpenApiParameter(
                name="causes",
                type=OpenApiTypes.BOOL,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "Default true. `false` leaves every `cause` and `derivation_ref` null, "
                    "which needs no critical-path pass: pages then hold up to "
                    f"{ROWS_ONLY_PAGE_SIZE} rows and the request counts against the "
                    "`baseline_variance_rows` rate limit instead of `cpm_on_read`."
                ),
            ),
            OpenApiParameter(
                name="order",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                enum=[ORDER_FINISH_SLIP, ORDER_MOVE_SIZE],
                description=(
                    "`finish_slip` (default) lists the latest finish slip first, so the "
                    "largest early finishes come last. `move_size` lists the largest "
                    "start or finish move first, in either direction."
                ),
            ),
            OpenApiParameter(
                name="page",
                type=OpenApiTypes.INT,
                location=OpenApiParameter.QUERY,
                required=False,
            ),
        ],
        responses={
            200: BaselineVarianceSerializer,
            400: OpenApiResponse(
                description=(
                    "`min_days` is not a whole number of 0 or more, `causes` is not true "
                    "or false, or `order` is not one of its values."
                )
            ),
            404: OpenApiResponse(description="Unknown project or baseline."),
        },
        extensions=EXPERIMENTAL_EXTENSIONS,
    )
    def get(self, request: Request, project_pk: str, baseline_pk: str) -> Response:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        self.check_object_permissions(request, project)
        baseline = get_object_or_404(
            Baseline, pk=baseline_pk, project_id=project.pk, is_deleted=False
        )
        baseline.project = project  # the key that qualifies each row, already loaded
        min_days = parse_min_days(request.query_params.get("min_days"))
        causes_wanted = parse_causes(request.query_params.get("causes"))
        order = parse_order(request.query_params.get("order"))
        calendar = project_sched_calendars([project.pk])[str(project.pk)]
        variance = baseline_variance(baseline, calendar, min_days=min_days)

        # After the rollup, which reads the largest slip off the default order.
        if order == ORDER_MOVE_SIZE:
            variance.rows.sort(key=move_size_sort_key)

        paginator = PageNumberPagination()
        if not causes_wanted:
            paginator.page_size = ROWS_ONLY_PAGE_SIZE
        page = paginator.paginate_queryset(variance.rows, request, view=self)
        assert page is not None  # PAGE_SIZE is set globally
        expected = {r["task_id"]: r["current_finish"] for r in page}
        top = variance.summary["top_slip"]
        if top is not None:
            # The top slip is usually on page 1 already; on any other page it joins
            # the same single CPM pass rather than costing a second one.
            expected.setdefault(top["task_id"], top["current_finish"])
        # An agent that is not served causes (``agent_strips``) costs no pass for them.
        with_causes = causes_wanted and not agent_lacks_read(request, "dependencies")
        found = finish_causes(project, expected) if with_causes else None
        causes = found or {t: {"cause": None, "derivation_ref": None} for t in expected}
        results = [{**row, **causes[row["task_id"]]} for row in page]
        summary = {
            **variance.summary,
            "top_slip": None if top is None else {**top, **causes[top["task_id"]]},
        }
        envelope = paginator.get_paginated_response(results).data
        body = {
            **envelope,
            "baseline_id": baseline.pk,
            "baseline_name": baseline.name,
            "has_cpm_dates": baseline.has_cpm_dates,
            "min_days": min_days,
            "added": variance.added,
            "removed": variance.removed,
            "summary": summary,
            "as_of": timezone.now(),
            "causes_unavailable": with_causes and found is None,
        }
        data = BaselineVarianceSerializer(body).data
        apply_agent_strips(data, request, self.agent_strips[None])
        return Response(data, status=status.HTTP_200_OK)
