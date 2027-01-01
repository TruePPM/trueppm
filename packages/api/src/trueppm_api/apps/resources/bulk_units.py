"""Set one allocation on several of a person's assignments at once (#3463, ADR-1500).

``POST /resources/{id}/assignments/units/`` is the bulk form of a units-only
``PATCH /task-resources/{id}/``, and needs exactly what that needs on every project it
touches. It saves all of the selection or none of it: the ceiling is judged on the whole
selection, so saving part would leave a load that no answer described.
"""

from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
from typing import Any, NamedTuple

from django.db import transaction
from drf_spectacular.utils import OpenApiParameter, extend_schema, extend_schema_serializer
from rest_framework import serializers, status
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.permissions import (
    CanAssignResource,
    IsProjectMember,
    IsProjectNotArchived,
    TokenReadOnlyMethods,
    _membership_role,
    assert_project_not_archived,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.models import Task, TaskActivityEvent, TaskActivityEventType
from trueppm_api.apps.resources.allocation import build_verdict, read_person_load
from trueppm_api.apps.resources.allocation_views import (
    NOT_JUDGED_REASONS,
    NOT_ON_YOUR_ROSTER,
    AllocationErrorSerializer,
    AllocationVerdictSerializer,
    _assignment_window,
    _caller_scope,
    _failure_is_unavailable,
    _rostered,
)
from trueppm_api.apps.resources.models import Resource, TaskResource
from trueppm_api.apps.resources.services import (
    MAX_ASSIGNMENT_UNITS,
    MIN_ASSIGNMENT_UNITS,
    build_assignment_event,
    ensure_project_resource,
    hold_resources,
    lock_assignment_tasks,
)
from trueppm_api.apps.scheduling.services import enqueue_recalculate, recalc_lock_order
from trueppm_api.core.openapi import validation_envelope_400

#: Most assignments one request changes. Each raised one is judged over its task's weeks.
MAX_BULK_ASSIGNMENTS = 50


def editable_projects(request: Request) -> set[Any]:
    """Ids of the live, unarchived projects where the caller may change assignments."""
    return set(
        ProjectMembership.objects.filter(
            user_id=request.user.pk or 0,
            is_deleted=False,
            role__gte=Role.SCHEDULER,
            project__is_deleted=False,
            project__is_archived=False,
        ).values_list("project_id", flat=True)
    )


class AcceptedOverageSerializer(serializers.Serializer[dict[str, Any]]):
    """Why one project's part of the change may go over the person's ceiling."""

    project = serializers.UUIDField()
    reason = serializers.CharField(max_length=500)


@extend_schema_serializer(component_name="BulkAssignmentUnits")
class BulkAssignmentUnitsRequestSerializer(serializers.Serializer[dict[str, Any]]):
    """Body of a bulk allocation change."""

    assignments = serializers.ListField(
        child=serializers.UUIDField(),
        min_length=1,
        max_length=MAX_BULK_ASSIGNMENTS,
        help_text="Ids of this person's assignments to change.",
    )
    units = serializers.DecimalField(
        max_digits=4,
        decimal_places=2,
        min_value=MIN_ASSIGNMENT_UNITS,
        max_value=MAX_ASSIGNMENT_UNITS,
        help_text="The allocation every one of them gets, as a fraction of full time.",
    )
    accept_overages = AcceptedOverageSerializer(
        many=True,
        required=False,
        help_text=(
            "One entry for each project whose part goes over the person's ceiling. The "
            "reason is recorded on the activity of that project's raised tasks."
        ),
    )


class BulkUnitsProjectSerializer(serializers.Serializer[dict[str, Any]]):
    """What the change does to the person's load, seen from one project it touches."""

    project = serializers.UUIDField()
    project_name = serializers.CharField()
    changing = serializers.IntegerField(
        help_text="Selected assignments on this project whose allocation differs from `units`."
    )
    fits = serializers.BooleanField(
        allow_null=True,
        help_text=(
            "False when a raised assignment here breaks a week, with the whole selection "
            "counted. Null when none is known to and some could not be judged; that is not "
            "the same as fits. Lowering an allocation always fits."
        ),
    )
    not_judged_reasons = serializers.ListField(
        child=serializers.ChoiceField(choices=NOT_JUDGED_REASONS),
        help_text="Why some raised assignments here were not judged. Empty when all were.",
    )
    verdict = AllocationVerdictSerializer(
        allow_null=True,
        help_text=(
            "The verdict on the raised assignment whose week breaks first; null when none "
            "breaks. `this_change` is all of this project's part. `resolutions` is null."
        ),
    )


class BulkUnitsResultSerializer(serializers.Serializer[dict[str, Any]]):
    """200 body: the check, and whether it was saved."""

    dry_run = serializers.BooleanField()
    saved = serializers.BooleanField()
    changed = serializers.IntegerField(
        help_text="Assignments saved with a new allocation. 0 on a dry run."
    )
    projects = BulkUnitsProjectSerializer(many=True)


class BulkUnitsRefusalSerializer(serializers.Serializer[dict[str, Any]]):
    """409 body: a project's part breaks the ceiling and no reason was given for it."""

    code = serializers.CharField(help_text="`allocation_over_ceiling`")
    detail = serializers.CharField()
    projects = BulkUnitsProjectSerializer(many=True)


class _Selection(NamedTuple):
    resource: Resource
    changing: list[TaskResource]  # Rows whose units differ from the new ones.
    projects: dict[str, Any]  # Every project selected, by id, in the order first seen.


def _load_rows(request: Request, resource_id: Any, ids: set[Any]) -> list[TaskResource]:
    """The selected rows, or a 400 that names no id.

    The same rows ``TaskResourceViewSet.get_queryset`` lets the caller reach, so an
    assignment on someone else's project reads the same as one that does not exist.
    """
    rows = list(
        TaskResource.objects.select_related("task__project__calendar")
        # Read once here: the check asks for the working calendar again for every row.
        .prefetch_related("task__project__calendar__exceptions")
        .filter(
            pk__in=ids,
            resource_id=resource_id,
            task__is_deleted=False,
            task__project_id__in=ProjectMembership.objects.filter(
                user_id=request.user.pk or 0, is_deleted=False, project__is_deleted=False
            ).values("project_id"),
        )
        .order_by("task__project__name", "task__project_id", "task__name", "pk")
    )
    if len(rows) != len(ids):
        raise ValidationError(
            {
                "assignments": (
                    "Some of these are not this person's assignments on a project you are on. "
                    "Nothing was saved."
                )
            }
        )
    return rows


def _judge(request: Request, selection: _Selection, units: Decimal) -> list[dict[str, Any]]:
    """One ``BulkUnitsProjectSerializer`` body for each project the selection touches.

    Each raised assignment is judged over its own task's days with the whole selection
    applied, lowered rows included, against the load as it stands. Lowered ones are not
    judged: they cannot raise a week, and any day the selection raises has a raised one.
    """
    raised = [row for row in selection.changing if row.units < units]
    schedulable, visible = _caller_scope(request)
    assessable = not selection.resource.is_deleted and bool(
        _rostered([selection.resource.pk], schedulable)
    )
    committed = set(
        Task.committed.filter(pk__in=[row.task_id for row in raised]).values_list("pk", flat=True)
    )
    reasons: dict[str, set[str]] = defaultdict(set)
    windows = {}
    for row in raised:
        window = (
            _assignment_window(row.task, committed=row.task_id in committed)
            if assessable
            else NOT_ON_YOUR_ROSTER
        )
        if isinstance(window, str):
            reasons[str(row.task.project_id)].add(window)
        else:
            windows[row.pk] = window

    first_break: dict[str, dict[str, Any]] = {}
    if windows:
        load = read_person_load(
            selection.resource,
            min(start for start, _end in windows.values()),
            max(end for _start, end in windows.values()),
            visible,
        )
        changing = {str(row.task_id): units * 100 for row in selection.changing}
        for row in raised:
            if row.pk not in windows:
                continue
            start, end = windows[row.pk]
            verdict = build_verdict(
                resource=selection.resource,
                project=row.task.project,
                share_pct=units * 100,
                start=start,
                end=end,
                visible_projects=visible,
                task_id=row.task_id,
                changing=changing,
                load=load,
            )
            if verdict["fits"]:
                continue
            project_id = str(row.task.project_id)
            earlier = first_break.get(project_id)
            if earlier is None or _break_week(verdict) < _break_week(earlier):
                first_break[project_id] = verdict

    counts: dict[str, int] = defaultdict(int)
    for row in selection.changing:
        counts[str(row.task.project_id)] += 1
    return [
        {
            "project": project_id,
            "project_name": project.name,
            "changing": counts[project_id],
            "fits": False if project_id in first_break else None if reasons[project_id] else True,
            "not_judged_reasons": sorted(reasons[project_id]),
            "verdict": first_break.get(project_id),
        }
        for project_id, project in selection.projects.items()
    ]


def _break_week(verdict: dict[str, Any]) -> str:
    return str(verdict["first_breaking_week"]["week_start"])


def _save(
    request: Request,
    selection: _Selection,
    units: Decimal,
    overages: dict[str, dict[str, str]],
) -> None:
    """Write the new units and everything a single units edit writes beside them.

    ``overages`` maps a project to the overage recorded on its raised rows: the week and
    the reason, never a load figure, which the activity's readers may not see.
    """
    resource = selection.resource
    hold_resources([resource.pk])
    events: list[TaskActivityEvent] = []
    frames: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for row in selection.changing:
        project_id, stored = str(row.task.project_id), row.units
        events.append(
            build_assignment_event(
                task_id=row.task_id,
                event_type=TaskActivityEventType.ASSIGNEE_UNITS_CHANGED,
                resource=resource,
                actor=request.user,
                units_from=stored,
                units_to=units,
                overage=overages.get(project_id) if units > stored else None,
            )
        )
        frames[project_id].append((str(row.pk), str(row.task_id)))
    TaskResource.objects.filter(pk__in=[row.pk for row in selection.changing]).update(units=units)
    TaskActivityEvent.objects.bulk_create(events)
    for project_id in recalc_lock_order(frames):
        ensure_project_resource(selection.projects[project_id], resource)
        enqueue_recalculate(project_id)

    # Each project hears only of its own rows: another project's ids would say that the
    # person works there. One row is the single edit's frame. Several are one frame with
    # no `task_id`, so a client rereads the task list once instead of once a row; `id` is
    # the first of `ids`, for consumers that expect every frame to name a row.
    # Split here so that the callback calls nothing but the broadcast
    # (on-commit-durability gate).
    singles = [(project_id, *rows[0]) for project_id, rows in frames.items() if len(rows) == 1]
    several = [
        (project_id, [row[0] for row in rows], [row[1] for row in rows])
        for project_id, rows in frames.items()
        if len(rows) > 1
    ]

    def _on_commit() -> None:
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        for project_id, row_id, task_id in singles:
            broadcast_board_event(
                project_id, "assignment_updated", {"id": row_id, "task_id": task_id}
            )
        for project_id, ids, task_ids in several:
            broadcast_board_event(
                project_id,
                "assignment_updated",
                {"id": ids[0], "ids": ids, "task_ids": task_ids},
            )

    transaction.on_commit(_on_commit)


class BulkAssignmentUnitsView(IdempotencyMixin, APIView):
    """Check or save one allocation across several of a person's assignments.

    Resource Manager (Scheduler) or above on **every** project in the selection, the same
    as changing each one alone; reading the cross-project list (a workspace Admin) grants
    none of it. Agent (read-only MCP) tokens are refused, dry run included.
    """

    permission_classes = (
        IsAuthenticated,
        TokenReadOnlyMethods,
        IsProjectMember,
        CanAssignResource,
        IsProjectNotArchived,
    )
    resolves_scope_in_body = (
        "Flat route: the assignments in the body name the projects. `post` refuses a caller "
        "who may change none of this person's assignments before reading the body, then "
        "`_authorize` applies the Scheduler+ floor and the archived check to every project "
        "selected before reading any load."
    )

    @extend_schema(
        operation_id="resource_assignment_units",
        summary="Set one allocation on several of a person's assignments",
        tags=["resources"],
        parameters=[
            OpenApiParameter("dry_run", bool, description="1 returns the check and writes nothing.")
        ],
        request=BulkAssignmentUnitsRequestSerializer,
        responses={
            200: BulkUnitsResultSerializer,
            400: validation_envelope_400(
                "A field failed validation, or `assignments` holds an id that is not this "
                "person's assignment on a project you are on."
            ),
            409: BulkUnitsRefusalSerializer,
            503: AllocationErrorSerializer,
        },
    )
    def post(self, request: Request, pk: str) -> Response:
        """Change all the selected assignments to `units`, or none of them.

        The load is judged with the whole selection applied. A project whose part breaks
        the person's ceiling needs an entry in `accept_overages`; without one for each,
        the save is refused with a 409 and nothing changes. Needs the Resource Manager
        role or above on every project selected.
        """
        # Before the body is read: a caller who may change none of this person's
        # assignments is refused whatever they send, not told what is wrong with it. One
        # message whether the person has assignments elsewhere, none, or does not exist.
        if not TaskResource.objects.filter(
            resource_id=pk,
            task__is_deleted=False,
            task__project_id__in=editable_projects(request),
        ).exists():
            raise PermissionDenied("You may not change any of this person's assignments.")
        body = BulkAssignmentUnitsRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        try:
            dry_run = serializers.BooleanField().to_internal_value(
                request.query_params.get("dry_run", "false")
            )
        except serializers.ValidationError as exc:
            raise serializers.ValidationError({"dry_run": exc.detail}) from exc
        with _failure_is_unavailable():
            return self._check_and_save(request, pk, data, dry_run=dry_run)

    def _authorize(self, request: Request, rows: list[TaskResource]) -> dict[str, Any]:
        """Every selected project, each one cleared for the write a single edit would need."""
        projects = {str(row.task.project_id): row.task.project for row in rows}
        for project_id in projects:
            role = _membership_role(request, project_id)
            if role is None or role < Role.SCHEDULER:
                raise PermissionDenied(
                    "You need at least Resource Manager role on every selected project."
                )
            assert_project_not_archived(project_id)
        return projects

    def _select(
        self, request: Request, resource_id: Any, data: dict[str, Any], *, lock: bool
    ) -> _Selection:
        """Load and authorize the selection, and for a save lock it in the single edit's order."""
        ids = set(data["assignments"])
        rows = _load_rows(request, resource_id, ids)
        projects = self._authorize(request, rows)
        resources = Resource.objects.select_related("calendar").prefetch_related(
            "calendar__exceptions"
        )
        if lock:
            # Tasks, then the person: the order every other assignment write takes them in.
            # Then read the rows again, since the wait may have been for an edit to them.
            lock_assignment_tasks([row.task_id for row in rows])
            resources = resources.select_for_update(of=("self",))
        resource = resources.get(pk=resource_id)
        if lock:
            rows = _load_rows(request, resource_id, ids)
            projects = self._authorize(request, rows)
        return _Selection(resource, [row for row in rows if row.units != data["units"]], projects)

    def _check_and_save(
        self, request: Request, pk: str, data: dict[str, Any], *, dry_run: bool
    ) -> Response:
        """Judge and (unless ``dry_run``) save, in one transaction."""
        units = data["units"]
        reasons = {
            str(entry["project"]): entry["reason"] for entry in data.get("accept_overages", [])
        }
        with transaction.atomic():
            selection = self._select(request, pk, data, lock=not dry_run)
            projects = _judge(request, selection, units)
            result = {"dry_run": dry_run, "saved": False, "changed": 0, "projects": projects}
            if dry_run:
                return Response(result)
            over = {p["project"]: p["verdict"] for p in projects if p["fits"] is False}
            if not over.keys() <= reasons.keys():
                return Response(
                    {
                        "code": "allocation_over_ceiling",
                        "detail": "This change exceeds the person's ceiling. Nothing was saved.",
                        "projects": projects,
                    },
                    status=status.HTTP_409_CONFLICT,
                )
            overages = {
                project_id: {"week": _break_week(verdict), "reason": reasons[project_id]}
                for project_id, verdict in over.items()
            }
            _save(request, selection, units, overages)
        return Response({**result, "saved": True, "changed": len(selection.changing)})
