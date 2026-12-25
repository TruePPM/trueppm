"""Project cost summary endpoint (ADR-1324 §6, #754).

``GET /api/v1/projects/{pk}/cost/`` — budget, actual cost, earned value, and the two
EVM KPIs for one project, with the per-person lines and one-sentence definitions that
let a PM or an agent explain every number. Project ADMIN+ only: a Member or Viewer
never receives a cost value (ADR-1324 §4). Pure read; nothing is written, dispatched,
or broadcast.
"""

from __future__ import annotations

from typing import Any

from django.shortcuts import get_object_or_404
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsProjectAdmin,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.projects.models import Project


def _money(*, allow_null: bool = False) -> serializers.DecimalField:
    """A read-only amount (or hour count): a decimal string with two places."""
    return serializers.DecimalField(
        max_digits=18, decimal_places=2, read_only=True, allow_null=allow_null
    )


class CostKpiSerializer(serializers.Serializer[dict[str, Any]]):
    """``{available, value | reason}`` for one cost KPI (ADR-1324 §3)."""

    available = serializers.BooleanField(read_only=True)
    value = serializers.JSONField(
        read_only=True,
        required=False,
        allow_null=True,
        help_text=(
            "cost_variance: a decimal string in the workspace currency. "
            "budget_utilization, cpi, tcpi: a number (ratio). "
            "eac, etc, vac, p80_cost_vs_budget: a decimal string in the workspace currency."
        ),
    )
    reason = serializers.ChoiceField(
        choices=[
            "no_budget",
            "missing_rates",
            "no_planned_duration",
            "cost_restricted",
            "no_actual_cost",
            "no_earned_value",
            "budget_exhausted",
            "no_simulation",
        ],
        read_only=True,
        required=False,
        help_text=(
            "Why there is no value: no_budget, missing_rates, no_planned_duration "
            "(cost_variance and the forecasts: the leaf work tasks plan 0 days, so earned "
            "value has no weighting basis, ADR-1447), cost_restricted, "
            "no_actual_cost (AC is 0, CPI undefined), no_earned_value (EV is 0, EAC "
            "would be infinite), budget_exhausted (AC has reached BAC, TCPI undefined) or "
            "no_simulation (p80_cost_vs_budget: no recorded Monte Carlo run carries a cost)."
        ),
    )


class McCostEntrySerializer(serializers.Serializer[dict[str, Any]]):
    """``p50_cost`` / ``p80_cost``: a cost percentile from the latest costed MC run (#4809)."""

    available = serializers.BooleanField(read_only=True)
    value = serializers.DecimalField(
        max_digits=18,
        decimal_places=2,
        read_only=True,
        required=False,
        help_text="The cost in the workspace currency, as a decimal string.",
    )
    reason = serializers.ChoiceField(
        choices=["missing_rates", "no_simulation"],
        read_only=True,
        required=False,
        help_text=(
            "Why there is no value: missing_rates (someone in scope had no rate when the "
            "run was recorded, or has none now) or no_simulation (no recorded Monte Carlo "
            "run carries a cost yet; a run by a Scheduler or above records one)."
        ),
    )
    as_of = serializers.DateTimeField(
        read_only=True,
        allow_null=True,
        help_text="When the Monte Carlo run this figure comes from was recorded.",
    )
    n_simulations = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text="How many simulated schedules the percentile is taken over.",
    )
    actual_to_date = serializers.DecimalField(
        max_digits=18,
        decimal_places=2,
        read_only=True,
        allow_null=True,
        help_text=(
            "The actual cost (labor plus expenses to date) that run started from. Null "
            "with no_simulation."
        ),
    )
    stale = serializers.BooleanField(
        read_only=True,
        help_text=(
            "True when today's actual cost differs from actual_to_date. The value is "
            "not adjusted; run the simulation again to refresh it. False with "
            "no_simulation."
        ),
    )


class MissingRateSerializer(serializers.Serializer[dict[str, Any]]):
    """A person in scope who has no rate — named so the PM can fix it, never priced."""

    resource_id = serializers.UUIDField(read_only=True, allow_null=True)
    user_id = serializers.IntegerField(read_only=True, allow_null=True)
    name = serializers.CharField(read_only=True)


class CostLineSerializer(serializers.Serializer[dict[str, Any]]):
    """One person's hours x rate on this project; ``cost`` is null when unrated."""

    resource_id = serializers.UUIDField(read_only=True, allow_null=True)
    name = serializers.CharField(read_only=True)
    job_role = serializers.CharField(
        read_only=True, help_text="The resource's job role. Empty when unset or no resource."
    )
    hours = _money()
    rate = serializers.DecimalField(
        max_digits=12, decimal_places=2, read_only=True, allow_null=True
    )
    cost = _money(allow_null=True)


class CostRoleSerializer(serializers.Serializer[dict[str, Any]]):
    """Labor cost to date for one job role. ``cost`` covers priced hours only."""

    job_role = serializers.CharField(read_only=True)
    people_count = serializers.IntegerField(read_only=True)
    hours = _money()
    unpriced_hours = _money()
    cost = _money()


class CostFigureProvenanceSerializer(serializers.Serializer[dict[str, Any]]):
    """Whether one figure was computed or restricted, and why when restricted."""

    status = serializers.ChoiceField(choices=["computed", "restricted"], read_only=True)
    reason = serializers.CharField(read_only=True, required=False)


class CostProvenanceSerializer(serializers.Serializer[dict[str, Any]]):
    """What computed the cost figures and from which inputs (#4848, ADR-1314 pattern)."""

    computed_by = serializers.CharField(read_only=True)
    contract_version = serializers.CharField(read_only=True)
    as_of = serializers.DateTimeField(read_only=True)
    inputs = serializers.DictField(child=serializers.CharField(), read_only=True)
    figures = serializers.DictField(child=CostFigureProvenanceSerializer(), read_only=True)


class ExpenseOccurrenceSerializer(serializers.Serializer[dict[str, Any]]):
    """One dated amount of an expense (ADR-1462). Computed, never stored."""

    expense_id = serializers.UUIDField(read_only=True)
    date = serializers.DateField(read_only=True)
    amount = _money()


class ProjectCostSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/cost/`` (ADR-1324 §6).

    Amounts are decimal strings in ``currency`` (one workspace currency, no FX).
    ``actual`` sums each line's rounded ``cost``, so the lines add up to it exactly.
    ``cost_computable`` is false when anyone in scope lacks a rate, in which case
    ``actual`` is the priced part only and the KPIs report ``missing_rates``.
    ``actual`` is labor only; ``actual_cost`` adds ``expenses_to_date`` and is the AC
    every EVM figure uses (ADR-1462).
    """

    project_id = serializers.UUIDField(read_only=True)
    currency = serializers.CharField(read_only=True)
    as_of = serializers.DateTimeField(read_only=True)
    budget = _money(allow_null=True)
    actual = _money()
    percent_complete = serializers.DecimalField(
        max_digits=5,
        decimal_places=2,
        read_only=True,
        allow_null=True,
        help_text=(
            "Duration-weighted percent complete of the leaf work tasks, the basis of "
            "earned_value (ADR-1447). Not the project list's unweighted percent "
            "complete. Null when the leaf work plans 0 days (no_planned_duration)."
        ),
    )
    earned_value = _money(allow_null=True)
    cost_variance = CostKpiSerializer(read_only=True)
    budget_utilization = CostKpiSerializer(read_only=True)
    cpi = CostKpiSerializer(read_only=True)
    eac = CostKpiSerializer(read_only=True)
    etc = CostKpiSerializer(read_only=True)
    vac = CostKpiSerializer(read_only=True)
    tcpi = CostKpiSerializer(read_only=True)
    provenance = CostProvenanceSerializer(read_only=True)
    p50_cost = McCostEntrySerializer(read_only=True)
    p80_cost = McCostEntrySerializer(read_only=True)
    p80_cost_vs_budget = CostKpiSerializer(read_only=True)
    cost_computable = serializers.BooleanField(read_only=True)
    missing_rate_count = serializers.IntegerField(read_only=True)
    cost_people_count = serializers.IntegerField(
        read_only=True,
        help_text="People in cost scope, the denominator of missing_rate_count.",
    )
    missing_rate_resources = MissingRateSerializer(many=True, read_only=True)
    logged_hours = _money()
    priced_hours = _money()
    unpriced_hours = _money()
    lines = CostLineSerializer(many=True, read_only=True)
    by_role = CostRoleSerializer(many=True, read_only=True)
    expenses_to_date = _money()
    expenses_at_completion = _money()
    actual_cost = _money()
    expense_occurrences = ExpenseOccurrenceSerializer(
        many=True,
        read_only=True,
        required=False,
        help_text="Only with ?explain=1: the dated amounts the expense totals sum.",
    )
    definitions = serializers.DictField(child=serializers.CharField(), read_only=True)


class ProjectCostView(McpReadableViewMixin, APIView):
    """Budget, actual cost and earned value for one project (ADR-1324).

    Permission: project ADMIN+ (Project Manager). Rates appear on ``lines`` only for
    people who logged time on this project — and logging time requires Member+ here
    — so a self-created project exposes no one's rate (ADR-1324 §4). MCP-readable on
    the PATH scope; a token is judged by its user's role.
    """

    mcp_scope = McpScope.PATH
    # Rates and per-person cost are resource data (#4814): an agent without Resources
    # read is refused here, even though the route is a project route.
    agent_area = "resources"
    project_url_kwarg = "pk"
    permission_classes = [IsAuthenticated, IsProjectAdmin, IsProjectNotArchived]  # noqa: RUF012

    @extend_schema(
        summary="Project cost: budget, actual cost, earned value",
        parameters=[
            OpenApiParameter(
                "explain",
                bool,
                required=False,
                description="1 adds expense_occurrences, the dated amounts behind the totals.",
            )
        ],
        responses={200: ProjectCostSerializer},
    )
    def get(self, request: Request, pk: str) -> Response:
        """Return the project's cost facts. Pure read, recomputed on every GET."""
        from trueppm_api.apps.projects.cost import project_cost_facts, project_cost_payload
        from trueppm_api.apps.workspace.models import Workspace

        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        self.check_object_permissions(request, project)
        cost = project_cost_facts([project.pk])[project.pk]
        explain = request.query_params.get("explain") in {"1", "true"}
        payload = project_cost_payload(cost, Workspace.load().currency, explain=explain)
        return Response(ProjectCostSerializer(payload).data)
