"""``GET /api/v1/me/people-load/`` — a person's load across projects (#4777, ADR-1314).

``GET /api/v1/me/people-load/{resource_id}/`` lists the projects and tasks behind one
person's week of it, over the same scope.

The owner of the cross-project load figure the Resource Manager home and the shell
v2 People destination render. The per-project owner is ``/projects/{id}/utilization/``;
this endpoint extends the same daily engine (:func:`utilization.compute_people_load`)
over the viewer's scope instead of summing per-project loads in the browser.
"""

from __future__ import annotations

import dataclasses
import datetime
import uuid
from typing import Any, cast

from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    extend_schema_serializer,
)
from rest_framework import serializers, status
from rest_framework.exceptions import NotFound
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.projects.metric_provenance import (
    PEOPLE_LOAD_DEFINED,
    PEOPLE_LOAD_WEEK_DEFINED,
    definitions_by_field,
    definitions_field_by_field,
)
from trueppm_api.apps.projects.models import TaskStatus
from trueppm_api.apps.projects.utilization import (
    PEOPLE_LOAD_ALL_WITHHELD,
    PEOPLE_LOAD_CELL_REASON_CHOICES,
    PEOPLE_LOAD_REASON_CHOICES,
    PERSON_WEEK_TASK_LIMIT,
    compute_people_load,
    compute_person_week,
)
from trueppm_api.apps.resources.models import ResourceKind
from trueppm_api.apps.scheduling.services import project_today
from trueppm_api.core.dateparse import exceeds_window_ceiling

#: Default and ceiling for the ``weeks`` parameter. The ceiling bounds the per-day
#: engine walk (``O(assignments × days)``) the same way ``/utilization/``'s ±8-week
#: cap does; half a year is the longest horizon a load heat map is read over.
DEFAULT_WEEKS = 8
MAX_WEEKS = 26


@extend_schema_serializer(component_name="PeopleLoadCell")
class _PeopleLoadCellSerializer(serializers.Serializer[dict[str, Any]]):
    week_start = serializers.DateField(help_text="The Monday that starts the week.")
    load_pct = serializers.IntegerField(
        allow_null=True, help_text="Whole-number percent; null when `reason` is set."
    )
    overallocated = serializers.BooleanField(
        help_text="`load_pct` is over 100, or work is booked in a week with no capacity."
    )
    includes_estimate = serializers.BooleanField(
        help_text=(
            "The week's load includes a full-time estimate for an open task the person "
            "is the assignee of with no resource assignment of theirs. False when "
            "`load_pct` is null."
        )
    )
    includes_booking = serializers.BooleanField(
        help_text=(
            "A booking adds load this week beyond the person's assigned task units on that project."
        )
    )
    booking_only = serializers.BooleanField(
        help_text="All of the week's load is bookings: no task adds to it."
    )
    busiest_day_over = serializers.BooleanField(
        allow_null=True,
        help_text=(
            "The booking check's rule, which judges a week by its busiest day, puts the "
            "person over capacity on the projects counted here. `load_pct` averages the "
            "week, so it can be 100 or less when this is true. Null only in the `after` "
            "grid of `/me/capacity-what-if/`, for a week the hire takes work from."
        ),
    )
    reason = serializers.ChoiceField(
        choices=PEOPLE_LOAD_CELL_REASON_CHOICES,
        allow_null=True,
        help_text=(
            "Why `load_pct` is null (rule 119): `no_capacity` when the person has no "
            "working time that week (all of it time off, or zero units). Null when computed."
        ),
    )


@extend_schema_serializer(component_name="PeopleLoadPerson")
class _PeopleLoadPersonSerializer(serializers.Serializer[dict[str, Any]]):
    resource_id = serializers.UUIDField()
    name = serializers.CharField()
    initials = serializers.CharField()
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices)
    job_role = serializers.CharField()
    overallocated = serializers.BooleanField(help_text="Over-allocated in at least one week.")
    includes_estimate = serializers.BooleanField(
        help_text="At least one week's load includes a bare-assignee estimate (see `cells`)."
    )
    peak_load_pct = serializers.IntegerField(
        allow_null=True, help_text="The highest weekly `load_pct`; null when no week is computable."
    )
    project_count = serializers.IntegerField(
        help_text="Projects in scope with load for this person in the range."
    )
    cells = _PeopleLoadCellSerializer(many=True, help_text="One per entry of `weeks`, in order.")


@extend_schema_serializer(component_name="PeopleLoadWindow")
class _PeopleLoadWindowSerializer(serializers.Serializer[dict[str, Any]]):
    start = serializers.DateField()
    end = serializers.DateField()


@extend_schema_serializer(component_name="PeopleLoadScope")
class _PeopleLoadScopeSerializer(serializers.Serializer[dict[str, Any]]):
    project_count = serializers.IntegerField(help_text="Projects whose load is counted.")
    withheld_project_count = serializers.IntegerField(
        help_text=(
            "Projects you have a role in but whose per-person load you may not read "
            "(below Scheduler, the gate on /projects/{id}/utilization/, or outside "
            "the ADR-0104 `capacity` signal audience); their load is not counted."
        )
    )
    capacity_withheld_project_count = serializers.IntegerField(
        help_text=(
            "The subset of withheld projects dropped only by the ADR-0104 `capacity` "
            "signal gate: you hold Scheduler or above on them, but their team has not "
            "shared its capacity signal with your role band. Projects withheld for "
            "your role (below Scheduler) are in `withheld_project_count` only."
        )
    )
    program_id = serializers.UUIDField(allow_null=True)


class PeopleLoadSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/me/people-load/`` (#4777)."""

    as_of = serializers.DateTimeField(help_text="When the server computed this payload.")
    window = _PeopleLoadWindowSerializer(help_text="The range covered, inclusive.")
    weeks = serializers.ListField(child=serializers.DateField(), help_text="Week-start Mondays.")
    scope = _PeopleLoadScopeSerializer()
    people = _PeopleLoadPersonSerializer(
        many=True, help_text="Most loaded first (peak load, then name)."
    )
    over_allocated_count = serializers.IntegerField()
    reason = serializers.ChoiceField(
        choices=PEOPLE_LOAD_REASON_CHOICES,
        allow_null=True,
        help_text=(
            "Why `people` is empty (rule 119): `no_projects` when no project is in "
            "scope, `no_people` when the scoped projects have nobody on their roster "
            "and no load in the range, `all_withheld` when you hold Scheduler or "
            "above on at least one project but every such project's team has not "
            "shared its capacity signal with your role band (see "
            "`scope.capacity_withheld_project_count`). Null otherwise."
        ),
    )
    definitions = definitions_field_by_field("PeopleLoadDefinitions", PEOPLE_LOAD_DEFINED)


@extend_schema_serializer(component_name="PeopleLoadWeekTask")
class _PeopleLoadWeekTaskSerializer(serializers.Serializer[dict[str, Any]]):
    id = serializers.UUIDField()
    name = serializers.CharField()
    status = serializers.ChoiceField(choices=TaskStatus.choices)
    start = serializers.DateField(help_text="The task's own start, which can be before the week.")
    finish = serializers.DateField(help_text="The task's own finish, which can be after the week.")
    units = serializers.FloatField(help_text="Units assigned; 1 is full time.")
    working_days = serializers.IntegerField(
        help_text="Working days of this week the task covers, time off left out."
    )
    booked_days = serializers.FloatField(help_text="`units` times `working_days`.")
    is_estimate = serializers.BooleanField(
        help_text=(
            "The person is the assignee with no resource assignment on the task, so it "
            "counts as full time."
        )
    )


@extend_schema_serializer(component_name="PeopleLoadWeekBooking")
class _PeopleLoadWeekBookingSerializer(serializers.Serializer[dict[str, Any]]):
    share_pct = serializers.IntegerField(help_text="Booked share of full time, percent.")
    start = serializers.DateField(help_text="First day booked, which can be before the week.")
    end = serializers.DateField(help_text="Last day booked, which can be after the week.")
    added_days = serializers.FloatField(
        help_text="Days it adds to the week beyond the project's tasks; 0 when they use it up."
    )


@extend_schema_serializer(component_name="PeopleLoadWeekProject")
class _PeopleLoadWeekProjectSerializer(serializers.Serializer[dict[str, Any]]):
    id = serializers.UUIDField()
    name = serializers.CharField()
    code = serializers.CharField(allow_blank=True, help_text="The project's key.")
    booked_days = serializers.FloatField(
        help_text="Sum over all its tasks, listed or not, plus the booking's `added_days`."
    )
    booking = _PeopleLoadWeekBookingSerializer(
        allow_null=True,
        help_text="The person's booking on the project, when it covers a working day this week.",
    )
    task_count = serializers.IntegerField(help_text="Tasks that add to the week.")
    tasks = _PeopleLoadWeekTaskSerializer(many=True, help_text="Largest `booked_days` first.")


class PeopleLoadWeekSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/me/people-load/{resource_id}/``."""

    as_of = serializers.DateTimeField(help_text="When the server computed this payload.")
    window = _PeopleLoadWindowSerializer(help_text="The week, Monday to Sunday.")
    resource_id = serializers.UUIDField()
    name = serializers.CharField()
    initials = serializers.CharField()
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices)
    cell = _PeopleLoadCellSerializer(help_text="The same cell `/me/people-load/` serves.")
    booked_days = serializers.FloatField(
        help_text=(
            "Full-time days of load in the week. `cell.load_pct` is this divided by "
            "`capacity_days`."
        )
    )
    capacity_days = serializers.FloatField(
        help_text="Full-time days the person has that week, time off removed."
    )
    task_count = serializers.IntegerField(
        help_text=(
            f"Tasks that add to the week. At most {PERSON_WEEK_TASK_LIMIT} are listed, the "
            "largest first."
        )
    )
    projects = _PeopleLoadWeekProjectSerializer(
        many=True, help_text="Projects that add to the week, largest `booked_days` first."
    )
    scope = _PeopleLoadScopeSerializer()
    definitions = definitions_field_by_field("PeopleLoadWeekDefinitions", PEOPLE_LOAD_WEEK_DEFINED)


@dataclasses.dataclass(frozen=True)
class PeopleLoadScope:
    """The projects whose per-person load one viewer may read, and what was left out.

    Attributes:
        project_ids: Projects that pass both gates; the only ones ever counted.
        schedulable_count: Projects that pass gate 1 (Scheduler or above).
        candidate_count: Live, non-draft projects the viewer holds any role on.
        program_id: The program the scope was narrowed to, if any.
    """

    project_ids: list[str]
    schedulable_count: int
    candidate_count: int
    program_id: uuid.UUID | None

    @property
    def all_withheld(self) -> bool:
        """Scheduler or above somewhere, but every such team withholds its capacity signal."""
        return not self.project_ids and self.schedulable_count > 0

    def as_payload(self) -> dict[str, Any]:
        """The ``scope`` block of the response (:class:`_PeopleLoadScopeSerializer`)."""
        return {
            "project_count": len(self.project_ids),
            "withheld_project_count": self.candidate_count - len(self.project_ids),
            # Only the projects dropped by gate 2: the one cause the viewer's
            # team can fix by sharing its signal. The UI copy rests on this.
            "capacity_withheld_project_count": self.schedulable_count - len(self.project_ids),
            "program_id": str(self.program_id) if self.program_id else None,
        }


def people_load_scope(request: Request, program: uuid.UUID | None = None) -> PeopleLoadScope:
    """Resolve the projects whose per-person load the requester may read.

    The one population behind the People capacity view, the tasks behind its cells and the
    capacity what-if, so none can show a person or a number another would withhold. See
    :class:`MePeopleLoadView` for why each gate exists.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.projects.lifecycle import exclude_draft_projects
    from trueppm_api.apps.projects.signal_privacy_services import can_read_signal_for_projects

    memberships = ProjectMembership.objects.filter(
        # IsAuthenticated has resolved the caller; narrow django-stubs' ``int | None``.
        user_id=cast("int", request.user.pk),
        is_deleted=False,
        project__is_deleted=False,
    )
    if program is not None:
        memberships = memberships.filter(project__program_id=program)
    roles = {
        str(pid): role
        for pid, role in exclude_draft_projects(memberships).values_list("project_id", "role")
    }
    candidate_ids = list(roles)
    # Gate 1, the per-project owner's own gate: ``/projects/{id}/utilization/``
    # is Scheduler+ (the Resource Manager band), so a Member or Viewer of a
    # project must not read its per-person load through this lens either.
    schedulable = [pid for pid in candidate_ids if roles[pid] >= Role.SCHEDULER]
    # Gate 2, the ADR-0104 ``capacity`` signal the sprint panel's member rows
    # sit behind, so the two sinks of per-person capacity agree.
    readable = can_read_signal_for_projects(request, schedulable, "capacity")
    project_ids = [pid for pid in schedulable if readable.get(pid)]
    return PeopleLoadScope(
        project_ids=project_ids,
        schedulable_count=len(schedulable),
        candidate_count=len(candidate_ids),
        program_id=program,
    )


def _parse_params(request: Request) -> tuple[datetime.date, int, uuid.UUID | None] | Response:
    """Validate ``week_start`` / ``weeks`` / ``program``; a 400 ``Response`` on bad input."""
    errors: dict[str, list[str]] = {}
    # A cross-project roster has no single project clock: the workspace's.
    today = project_today(None)
    raw_start = request.query_params.get("week_start")
    start = today
    if raw_start:
        try:
            start = datetime.date.fromisoformat(raw_start)
        except ValueError:
            errors["week_start"] = ["Expected a date, YYYY-MM-DD."]
        else:
            if exceeds_window_ceiling(start):
                errors["week_start"] = ["Date is too far in the future."]
                start = today
    # Snap to the Monday of that week, so every caller sees the same week buckets.
    start -= datetime.timedelta(days=start.weekday())

    weeks = DEFAULT_WEEKS
    raw_weeks = request.query_params.get("weeks")
    if raw_weeks:
        try:
            weeks = int(raw_weeks)
        except ValueError:
            weeks = 0
        if not 1 <= weeks <= MAX_WEEKS:
            errors["weeks"] = [f"Expected a whole number from 1 to {MAX_WEEKS}."]

    program: uuid.UUID | None = None
    raw_program = request.query_params.get("program")
    if raw_program:
        try:
            program = uuid.UUID(raw_program)
        except ValueError:
            errors["program"] = ["Expected a program id (UUID)."]

    if errors:
        return Response(errors, status=status.HTTP_400_BAD_REQUEST)
    return start, weeks, program


class MePeopleLoadView(APIView):
    """``GET /api/v1/me/people-load/`` — weekly load per person across your projects.

    **Scope is the viewer's own project roles, and nothing wider.** The projects
    counted are the live, non-draft projects the requester holds a live
    ``ProjectMembership`` on, narrowed to one program with ``?program=``. A program
    role alone adds no projects: program membership does not grant project access
    (ADR-0070 "explicit grants only"), and a load figure is project data. Nothing
    here is org-wide or cross-portfolio; that heat map is Enterprise.

    **A project counts only where the viewer may already read per-person load on
    it**: Scheduler or above, the gate on ``/projects/{id}/utilization/``. And **the
    per-person breakdown is the ADR-0104 ``capacity`` signal**, the same one
    the sprint capacity panel's member rows sit behind. A project whose policy keeps
    per-person capacity from this reader is dropped from the scope before anything
    is computed. Both gates' drops are counted in ``scope.withheld_project_count``;
    the capacity-gated ones alone in ``scope.capacity_withheld_project_count``, so the
    figure says what it leaves out and the UI states only the cause that is true.
    Gating at every sink keeps this lens from being a side channel around the
    panel's suppression.

    Drafts are excluded for the reason the My Work aggregates exclude them: a
    half-built plan's load would put someone over capacity on paper.
    """

    permission_classes = [IsAuthenticated]  # noqa: RUF012

    @extend_schema(
        summary="A person's weekly load across the projects you have a role in",
        parameters=[
            OpenApiParameter(
                "week_start",
                OpenApiTypes.DATE,
                description=(
                    "Any date in the first week; snapped to its Monday. Default: this week."
                ),
            ),
            OpenApiParameter(
                "weeks",
                OpenApiTypes.INT,
                description=f"Number of weeks, 1 to {MAX_WEEKS}. Default {DEFAULT_WEEKS}.",
            ),
            OpenApiParameter(
                "program",
                OpenApiTypes.UUID,
                description="Count only your projects in this program.",
            ),
        ],
        responses={
            200: OpenApiResponse(response=PeopleLoadSerializer),
            400: OpenApiResponse(
                response=OpenApiTypes.OBJECT, description="A parameter failed validation."
            ),
        },
    )
    def get(self, request: Request) -> Response:
        from trueppm_api.apps.resources.capacity import EVERY_BASELINE

        parsed = _parse_params(request)
        if isinstance(parsed, Response):
            return parsed
        week_start, weeks, program = parsed

        scope = people_load_scope(request, program)

        # Gate 1 leaves only projects where the caller is Scheduler or above.
        payload = compute_people_load(scope.project_ids, week_start, weeks, access=EVERY_BASELINE)
        if scope.all_withheld:
            # An Owner/Admin whose every project withholds the capacity signal is
            # not "without a role": say so, so the UI does not tell them to ask
            # for a role they already hold.
            payload["reason"] = PEOPLE_LOAD_ALL_WITHHELD
        return Response(
            {
                "as_of": timezone.now().isoformat(),
                **payload,
                "scope": scope.as_payload(),
                "definitions": definitions_by_field(PEOPLE_LOAD_DEFINED),
            },
            status=status.HTTP_200_OK,
        )


class MePeopleLoadWeekView(APIView):
    """``GET /api/v1/me/people-load/{resource_id}/`` — what makes up one person's week.

    **The population is ``/me/people-load/``'s**, resolved by the same
    :func:`people_load_scope`: a project the reader cannot read per-person load on adds no
    row, name or id, only to the counts in ``scope`` that endpoint already returns.

    A person outside that population is a 404, the answer an unknown id gets, so the route
    does not tell a reader who exists or who is booked on a project withheld from them.
    Capacity is a number of days: why it is short (time off, a baseline) is not stated.

    Agent tokens are refused, as on ``/me/people-load/``: neither view is opened to them.
    """

    permission_classes = [IsAuthenticated]  # noqa: RUF012

    @extend_schema(
        operation_id="me_people_load_week",
        summary="The projects and tasks behind one person's week of load",
        parameters=[
            OpenApiParameter(
                "week_start",
                OpenApiTypes.DATE,
                description="Any date in the week; snapped to its Monday. Default: this week.",
            ),
            OpenApiParameter(
                "program",
                OpenApiTypes.UUID,
                description="Count only your projects in this program.",
            ),
        ],
        responses={
            200: OpenApiResponse(response=PeopleLoadWeekSerializer),
            400: OpenApiResponse(
                response=OpenApiTypes.OBJECT, description="A parameter failed validation."
            ),
            404: OpenApiResponse(
                description=(
                    "No such person on the projects whose load you may read. The same answer "
                    "whether or not the person exists."
                )
            ),
        },
    )
    def get(self, request: Request, resource_id: uuid.UUID) -> Response:
        from trueppm_api.apps.resources.capacity import EVERY_BASELINE

        parsed = _parse_params(request)
        if isinstance(parsed, Response):
            return parsed
        week_start, _weeks, program = parsed

        scope = people_load_scope(request, program)
        # The scope holds only projects where the caller is Scheduler or above.
        payload = compute_person_week(
            scope.project_ids, week_start, resource_id, access=EVERY_BASELINE
        )
        if payload is None:
            raise NotFound()
        return Response(
            {
                "as_of": timezone.now().isoformat(),
                **payload,
                "scope": scope.as_payload(),
                "definitions": definitions_by_field(PEOPLE_LOAD_WEEK_DEFINED),
            },
            status=status.HTTP_200_OK,
        )
