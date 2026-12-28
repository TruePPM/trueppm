"""``GET /api/v1/me/capacity-what-if/`` — "what if we hire one more", over 13 weeks."""

from __future__ import annotations

import datetime
import uuid
from typing import Any

from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import serializers
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.projects.capacity_whatif import (
    DEFAULT_CAPACITY_PCT,
    DEFAULT_RAMP_FROM_PCT,
    DEFAULT_RAMP_WEEKS,
    DEFAULT_START_OFFSET_WEEKS,
    WHATIF_REASON_CHOICES,
    WHATIF_WEEKS,
    HireInputs,
    model_hire,
)
from trueppm_api.apps.projects.metric_provenance import (
    CAPACITY_WHATIF_DEFINED,
    definitions_by_field,
    definitions_field_by_field,
)
from trueppm_api.apps.projects.people_load_views import (
    _PeopleLoadCellSerializer,
    _PeopleLoadPersonSerializer,
    _PeopleLoadScopeSerializer,
    _PeopleLoadWindowSerializer,
    people_load_scope,
)
from trueppm_api.apps.projects.utilization import (
    PEOPLE_LOAD_ALL_WITHHELD,
    PEOPLE_LOAD_NO_PROJECTS,
    people_weeks,
    week_ranges,
)
from trueppm_api.apps.scheduling.services import project_today
from trueppm_api.core.dateparse import exceeds_window_ceiling


class CapacityWhatIfParamsSerializer(serializers.Serializer[dict[str, Any]]):
    """Query parameters of ``GET /me/capacity-what-if/``. Every one is optional."""

    role = serializers.CharField(
        required=False,
        max_length=120,
        help_text=(
            "The job role hired for; compared ignoring case and spacing. Default: the "
            "role with the most person-weeks over 100%."
        ),
    )
    start = serializers.DateField(
        required=False,
        help_text=(
            "The hire's start date. Work moves from the first whole week on or after it. "
            f"Default: the Monday {DEFAULT_START_OFFSET_WEEKS} weeks from this one."
        ),
    )
    ramp_weeks = serializers.IntegerField(
        required=False,
        default=DEFAULT_RAMP_WEEKS,
        min_value=0,
        max_value=WHATIF_WEEKS,
        help_text="Weeks until full productivity. 0 means full from the first week.",
    )
    ramp_from = serializers.IntegerField(
        required=False,
        default=DEFAULT_RAMP_FROM_PCT,
        min_value=0,
        max_value=100,
        help_text="Productivity in the first week, percent. It rises evenly to 100.",
    )
    capacity = serializers.IntegerField(
        required=False,
        default=DEFAULT_CAPACITY_PCT,
        min_value=10,
        max_value=100,
        help_text="Weekly capacity once ramped, as a percent of a full-time week.",
    )
    projects = serializers.CharField(
        required=False,
        allow_blank=True,
        help_text=(
            "Comma-separated ids of the projects the hire can take work from. Omit for "
            "every project counted; empty for none. An id you cannot read load on is "
            "skipped and counted in `ignored_project_count`."
        ),
    )

    def validate_start(self, value: datetime.date) -> datetime.date:
        if exceeds_window_ceiling(value):
            raise serializers.ValidationError("Date is too far in the future.")
        return value

    def validate_projects(self, value: str) -> set[str]:
        try:
            return {str(uuid.UUID(part)) for raw in value.split(",") if (part := raw.strip())}
        except ValueError as exc:
            raise serializers.ValidationError("Expected project ids (UUIDs).") from exc


class CapacityWhatIfInputsSerializer(serializers.Serializer[dict[str, Any]]):
    """The inputs the model used, with every default filled in."""

    role = serializers.CharField(
        allow_null=True, help_text="Null when nobody in scope has a job role."
    )
    start = serializers.DateField()
    start_week = serializers.DateField(
        help_text="The Monday the hire's first whole week starts; work moves from here on."
    )
    ramp_weeks = serializers.IntegerField()
    ramp_from_pct = serializers.IntegerField()
    capacity_pct = serializers.IntegerField()
    project_ids = serializers.ListField(
        child=serializers.UUIDField(), help_text="The projects the hire can take work from."
    )


class CapacityWhatIfRoleSerializer(serializers.Serializer[dict[str, Any]]):
    """One job role the viewer can model a hire for."""

    role = serializers.CharField()
    people_count = serializers.IntegerField()
    over_person_weeks = serializers.IntegerField(help_text="The role's person-weeks over 100%.")


class CapacityWhatIfProjectSerializer(serializers.Serializer[dict[str, Any]]):
    """One project whose bookings are counted."""

    id = serializers.UUIDField()
    name = serializers.CharField()


class CapacityWhatIfCountSerializer(serializers.Serializer[dict[str, Any]]):
    """One count without the hire and with them."""

    before = serializers.IntegerField()
    after = serializers.IntegerField()


class CapacityWhatIfPeakSerializer(serializers.Serializer[dict[str, Any]]):
    """One percentage without the hire and with them."""

    before = serializers.IntegerField(allow_null=True)
    after = serializers.IntegerField(allow_null=True)


class CapacityWhatIfRemainingSerializer(serializers.Serializer[dict[str, Any]]):
    """Person-weeks over 100% that this hire does not fix, by cause.

    The first three add up to ``over_person_weeks.after``.
    """

    before_start = serializers.IntegerField(help_text="In weeks before the hire's first week.")
    seat_full = serializers.IntegerField(
        help_text="The hire's own capacity that week, ramp included, was used up."
    )
    other_projects = serializers.IntegerField(
        help_text="The work left over is on projects the hire does not take work from."
    )
    other_roles = serializers.IntegerField(
        help_text=(
            "People without this role. Not part of `over_person_weeks`, which covers the role only."
        )
    )


class CapacityWhatIfSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/me/capacity-what-if/``."""

    as_of = serializers.DateTimeField(help_text="When the server computed this payload.")
    window = _PeopleLoadWindowSerializer(help_text="The 13 weeks covered, inclusive.")
    weeks = serializers.ListField(child=serializers.DateField(), help_text="Week-start Mondays.")
    scope = _PeopleLoadScopeSerializer()
    inputs = CapacityWhatIfInputsSerializer()
    ignored_project_count = serializers.IntegerField(
        help_text=(
            "Ids in `projects` that were skipped: not a project you can read load on, or "
            "not a project. The two are not told apart."
        )
    )
    roles = CapacityWhatIfRoleSerializer(many=True, help_text="Roles in scope, by name.")
    projects = CapacityWhatIfProjectSerializer(many=True, help_text="Projects counted, by name.")
    before = _PeopleLoadPersonSerializer(
        many=True, help_text="People with the role as booked today, most loaded first."
    )
    after = _PeopleLoadPersonSerializer(
        many=True, help_text="The same people in the same order, with the hire."
    )
    seat = _PeopleLoadCellSerializer(
        many=True,
        help_text=(
            "The modeled hire's own weeks: work taken as a percent of what they can take "
            "that week, ramp included. Null with `no_capacity` before they start."
        ),
    )
    over_person_weeks = CapacityWhatIfCountSerializer()
    peak_after_start_pct = CapacityWhatIfPeakSerializer(
        help_text="Null when the hire starts after the last week, or no week is computable."
    )
    remaining = CapacityWhatIfRemainingSerializer()
    reason = serializers.ChoiceField(
        choices=WHATIF_REASON_CHOICES,
        allow_null=True,
        help_text=(
            "Why the grids are empty: `no_projects`, `no_people` and `all_withheld` as on "
            "`/me/people-load/`, `no_roles` when nobody in scope has a job role, "
            "`no_people_in_role` when nobody has the role asked for. Null otherwise."
        ),
    )
    definitions = definitions_field_by_field("CapacityWhatIfDefinitions", CAPACITY_WHATIF_DEFINED)


class MeCapacityWhatIfView(APIView):
    """``GET /api/v1/me/capacity-what-if/`` — one modeled hire over the next 13 weeks.

    A read: the inputs are query parameters, the answer is computed per request, and
    nothing is stored, so there is no scenario to name, compare or share.

    **The population is ``/me/people-load/``'s**, resolved by the same
    :func:`people_load_scope`: projects the requester is Scheduler or above on, whose
    team shares its capacity signal with them. ``projects`` can only narrow what the
    hire takes, never widen what is read. An id outside the scope is skipped rather than
    refused, so a copied link still opens for a colleague with other projects, and it is
    counted the same whether or not the project exists.
    """

    permission_classes = [IsAuthenticated]  # noqa: RUF012

    @extend_schema(
        summary="What if we hire one more: 13 weeks of load before and after",
        description=(
            "Models one more person with a given role and returns the load of the people "
            "with that role with and without them. Only the part of a week above 100% "
            "moves, only from the hire's first whole week, and only from the chosen "
            "projects. The people and projects counted are those of `/me/people-load/`. "
            "Nothing is stored: the inputs are the query parameters, and the answer is "
            "computed on each request."
        ),
        parameters=[CapacityWhatIfParamsSerializer],
        responses={
            200: OpenApiResponse(response=CapacityWhatIfSerializer),
            400: OpenApiResponse(
                response=OpenApiTypes.OBJECT, description="A parameter failed validation."
            ),
        },
    )
    def get(self, request: Request) -> Response:
        from trueppm_api.apps.projects.models import Project
        from trueppm_api.apps.resources.capacity import EVERY_BASELINE

        params = CapacityWhatIfParamsSerializer(data=request.query_params)
        params.is_valid(raise_exception=True)
        asked = params.validated_data

        # A cross-project roster has no single project clock: the workspace's.
        today = project_today(None)
        monday = today - datetime.timedelta(days=today.weekday())
        week_dates = week_ranges(monday, WHATIF_WEEKS)
        weeks = [start for start, _ in week_dates]

        scope = people_load_scope(request)
        in_scope = set(scope.project_ids)
        chosen = asked.get("projects")
        hire = HireInputs(
            start=asked.get("start") or weeks[DEFAULT_START_OFFSET_WEEKS],
            ramp_weeks=asked["ramp_weeks"],
            ramp_from_pct=asked["ramp_from"],
            capacity_pct=asked["capacity"],
            project_ids=in_scope if chosen is None else in_scope & chosen,
        )
        # The scope holds only projects where the caller is Scheduler or above.
        people = (
            people_weeks(scope.project_ids, week_dates, access=EVERY_BASELINE) if in_scope else []
        )
        result = model_hire(people, weeks, asked.get("role"), hire)
        if not in_scope:
            result["reason"] = (
                PEOPLE_LOAD_ALL_WITHHELD if scope.all_withheld else PEOPLE_LOAD_NO_PROJECTS
            )
        projects = Project.objects.filter(pk__in=in_scope).order_by("name", "pk")
        return Response(
            {
                "as_of": timezone.now().isoformat(),
                "window": {
                    "start": monday.isoformat(),
                    "end": week_dates[-1][1].isoformat(),
                },
                "weeks": [week.isoformat() for week in weeks],
                "scope": scope.as_payload(),
                "inputs": {
                    "role": result.pop("role"),
                    "start": hire.start.isoformat(),
                    "start_week": hire.start_week.isoformat(),
                    "ramp_weeks": hire.ramp_weeks,
                    "ramp_from_pct": hire.ramp_from_pct,
                    "capacity_pct": hire.capacity_pct,
                    "project_ids": sorted(hire.project_ids),
                },
                "ignored_project_count": len(chosen - in_scope) if chosen else 0,
                "projects": [
                    {"id": str(pk), "name": name} for pk, name in projects.values_list("pk", "name")
                ],
                **result,
                "definitions": definitions_by_field(CAPACITY_WHATIF_DEFINED),
            }
        )
