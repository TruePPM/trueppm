"""REST views for timesheet review and the reporting line (ADR-1495).

RBAC posture:
  * reporting lines (``/reporting-lines/``) — workspace Admin+ on every method,
    reads included: who manages whom is confidential org structure;
  * the review queue and a report's week (``/me/reports/...``) — the caller's own
    direct reports only. Any other person id, and a missing one, answers **404**;
    the reviewer is always ``request.user`` and never read from the body;
  * approve / return — the same 404 scoping, plus ``ApiToken`` callers refused
    (human-only attestation, audited as an identity refusal).

A manager sees a report's week only once it is submitted, approved or returned. A
**draft** week (never submitted, or withdrawn back to draft) is the person's own
working copy: the queue shows the row as ``draft`` with no time and no submit stamp,
and the week detail answers the same **404** as a non-report (ADR-1495 §5). For a
week they can see, the manager gets totals in full but entry detail (task, project
and note) only for projects the manager is a member of: approving someone's hours
does not grant a read of projects the manager cannot otherwise see.

The same two rules hold for everything added beside the entries (ADR-1810 §4, §8; ADR-1813):
the changes made after the first submission, the planned hours, the time read from Jira and
both CSV exports. They are applied in ``changes.reviewer_week_changes`` and ``report_weeks``,
not here.

Nothing here broadcasts: a timesheet is personal, not board state.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import TYPE_CHECKING, Any, cast

from django.contrib.auth import get_user_model
from django.http import Http404, HttpResponse
from django.shortcuts import get_object_or_404
from django.utils.text import slugify
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    inline_serializer,
)
from rest_framework import serializers
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsNotTokenForTimesheetReview,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.scheduling.services import project_today
from trueppm_api.apps.timetracking import report_export, review
from trueppm_api.apps.timetracking.changes import (
    changed_after_submit,
    personal_entry_ids,
    reviewer_visible,
    reviewer_week_changes,
)
from trueppm_api.apps.timetracking.models import (
    ReportingLine,
    TimeEntry,
    TimeEntryChangeKind,
    TimeEntryWriter,
    TimesheetStatus,
    TimesheetSubmission,
)
from trueppm_api.apps.timetracking.report_weeks import (
    ReportWeek,
    external_week_rows,
    openable_project_ids,
    report_weeks,
)
from trueppm_api.apps.timetracking.serializers import TimeEntryChangeSideSerializer
from trueppm_api.apps.timetracking.views import _monday_of, _parse_iso_date
from trueppm_api.apps.workspace.permissions import IsWorkspaceAdminStrict
from trueppm_api.core.dateparse import exceeds_window_ceiling
from trueppm_api.core.openapi import state_refusal_400

if TYPE_CHECKING:
    from django.contrib.auth.models import User as _User


def _person(u: Any) -> dict[str, Any]:
    return {"id": u.pk, "username": u.get_username(), "name": (u.get_full_name() or "").strip()}


_PERSON = inline_serializer(
    name="TimesheetPerson",
    fields={
        "id": serializers.IntegerField(),
        "username": serializers.CharField(),
        "name": serializers.CharField(allow_blank=True),
    },
)

_REPORTING_LINE = inline_serializer(
    name="ReportingLine",
    fields={
        "user": _PERSON,
        "manager": _PERSON,
        "updated_at": serializers.DateTimeField(),
    },
)


def _line_payload(line: ReportingLine) -> dict[str, Any]:
    return {
        "user": _person(line.user),
        "manager": _person(line.manager),
        "updated_at": line.updated_at.isoformat(),
    }


class ReportingLineListView(APIView):
    """``GET /api/v1/reporting-lines/`` — every reporting line (workspace Admin+)."""

    # Tokens refused: a reporting line grants approval authority, so it is set by a
    # person (a directory sync calls ``review.set_manager`` in-process instead).
    permission_classes = (
        IsAuthenticated,
        IsWorkspaceAdminStrict,
        IsNotTokenAuthenticated,
    )

    @extend_schema(
        tags=["workspace"],
        responses={
            200: inline_serializer(
                name="ReportingLineList",
                fields={
                    # Unpaginated (one row per person), so next/previous are always null.
                    "next": serializers.CharField(allow_null=True),
                    "previous": serializers.CharField(allow_null=True),
                    "results": _REPORTING_LINE.__class__(many=True),
                },
            )
        },
    )
    def get(self, request: Request) -> Response:
        lines = ReportingLine.objects.select_related("user", "manager").order_by("user_id")
        return Response(
            {"next": None, "previous": None, "results": [_line_payload(line) for line in lines]}
        )


class ReportingLineDetailView(IdempotencyMixin, APIView):
    """``/api/v1/reporting-lines/{user_id}/`` — read, set or clear a person's manager.

    Workspace Admin+ only: setting a manager grants approval authority over a
    person's time. ``PUT {"manager": <user id>}`` sets it, ``DELETE`` clears it. The
    service refuses self-management and cycles and audits every change.
    """

    # Tokens refused: a reporting line grants approval authority, so it is set by a
    # person (a directory sync calls ``review.set_manager`` in-process instead).
    permission_classes = (
        IsAuthenticated,
        IsWorkspaceAdminStrict,
        IsNotTokenAuthenticated,
    )

    def _user_or_404(self, user_id: int) -> Any:
        return get_object_or_404(get_user_model(), pk=user_id)

    @extend_schema(
        operation_id="v1_reporting_lines_detail_retrieve",
        tags=["workspace"],
        responses={200: _REPORTING_LINE, 404: OpenApiTypes.OBJECT},
    )
    def get(self, request: Request, user_id: int) -> Response:
        line = get_object_or_404(
            ReportingLine.objects.select_related("user", "manager"), user_id=user_id
        )
        return Response(_line_payload(line))

    @extend_schema(
        tags=["workspace"],
        request=inline_serializer(
            name="ReportingLineWrite", fields={"manager": serializers.IntegerField()}
        ),
        responses={200: _REPORTING_LINE, 400: OpenApiTypes.OBJECT, 404: OpenApiTypes.OBJECT},
    )
    def put(self, request: Request, user_id: int) -> Response:
        user = self._user_or_404(user_id)
        body = request.data if isinstance(request.data, dict) else {}
        raw = body.get("manager")
        if isinstance(raw, bool) or not isinstance(raw, int):
            raise serializers.ValidationError({"manager": "A user id (integer) is required."})
        manager = get_user_model().objects.filter(pk=raw).first()
        if manager is None:
            raise serializers.ValidationError({"manager": "No such user."})
        line = review.set_manager(actor=cast("_User", request.user), user=user, manager=manager)
        assert line is not None
        line = ReportingLine.objects.select_related("user", "manager").get(pk=line.pk)
        return Response(_line_payload(line))

    @extend_schema(
        tags=["workspace"], responses={204: OpenApiResponse(description="Manager cleared.")}
    )
    def delete(self, request: Request, user_id: int) -> Response:
        user = self._user_or_404(user_id)
        review.set_manager(actor=cast("_User", request.user), user=user, manager=None)
        return Response(status=204)


def _day(raw: str, field: str) -> date:
    """A request's ISO date, refused (400) where adding a week to it would overflow."""
    day = _parse_iso_date(raw, field)
    if exceeds_window_ceiling(day):
        raise serializers.ValidationError({field: "Date is too far in the future."})
    return day


def _week_param(request: Request) -> date:
    raw = request.query_params.get("week")
    return _monday_of(project_today(None) if raw is None else _day(raw, "week"))


#: The longest range the weeks export takes: a quarter.
EXPORT_MAX_WEEKS = 13

_PLANNED_HELP = (
    "Minutes booked for them in the schedule as it stands now. Null when the person has no "
    "linked resource, so nothing could be planned for them; 0 when they have one and nothing "
    "is booked."
)

_EXTERNAL_HELP = (
    "Time the person logged in Jira, as it was when they submitted the week. Not part of "
    "`logged_minutes`."
)
_DOUBLE_HELP = (
    "True when a task has time both here and in Jira on the same day. Both are counted: it may "
    "be the same work entered twice, or two sessions."
)

_QUEUE_PROJECT = inline_serializer(
    name="TimesheetReportProject",
    fields={
        "kind": serializers.CharField(
            help_text=(
                "`project`, `other_projects` (all projects you cannot open, as one line), "
                "`non_project` (paid time off, admin and training) or `external_unmatched` "
                "(time in Jira on issues that match no task here). An open list: accept "
                "values you do not know."
            )
        ),
        "project": serializers.UUIDField(allow_null=True, help_text="Null unless `project`."),
        "name": serializers.CharField(allow_null=True, help_text="Null unless `project`."),
        "planned_minutes": serializers.IntegerField(allow_null=True, help_text=_PLANNED_HELP),
        "logged_minutes": serializers.IntegerField(help_text="Time logged here."),
        "external_minutes": serializers.IntegerField(help_text=_EXTERNAL_HELP),
        "may_double_count": serializers.BooleanField(help_text=_DOUBLE_HELP),
    },
)

_QUEUE_ROW = inline_serializer(
    name="TimesheetReportRow",
    fields={
        "user": _PERSON,
        "week_start": serializers.DateField(),
        "status": serializers.ChoiceField(choices=TimesheetStatus.choices),
        "submitted_at": serializers.DateTimeField(allow_null=True),
        # Null for a draft week: the person has not submitted it, so its time is theirs.
        "week_minutes": serializers.IntegerField(
            allow_null=True,
            help_text="All time in the week, logged here and in Jira. Null for a draft.",
        ),
        "logged_minutes": serializers.IntegerField(
            allow_null=True, help_text="Time logged here. Null for a draft."
        ),
        "external_minutes": serializers.IntegerField(
            allow_null=True, help_text=f"{_EXTERNAL_HELP} Null for a draft."
        ),
        "may_double_count": serializers.BooleanField(
            allow_null=True, help_text=f"{_DOUBLE_HELP} Null for a draft."
        ),
        "planned_minutes": serializers.IntegerField(
            allow_null=True, help_text=f"{_PLANNED_HELP} Also null for a draft."
        ),
        "planned_includes_estimate": serializers.BooleanField(
            allow_null=True,
            help_text=(
                "True when the planned time includes a full-time estimate for an open task "
                "they are the assignee of without a resource assignment. Null for a draft."
            ),
        ),
        "changed_after_submit": serializers.BooleanField(
            allow_null=True,
            help_text=(
                "True when an entry was edited or deleted after the week was first "
                "submitted. The week's detail lists the changes. Null for a draft."
            ),
        ),
        "projects": _QUEUE_PROJECT.__class__(
            many=True, help_text="The same figures by project. Empty for a draft."
        ),
    },
)


def _queue_row(week: ReportWeek, changed: set[int]) -> dict[str, Any]:
    """One person's week in the list. A draft says only that it is one.

    A withdrawn week (status draft, old submitted_at kept) must read exactly like one that
    was never submitted, so everything else about it is null.
    """
    sub = week.submission
    return {
        "user": _person(week.user),
        "week_start": week.week_start.isoformat(),
        "status": week.status,
        "submitted_at": sub.submitted_at.isoformat() if sub else None,
        "week_minutes": week.logged_minutes + week.external_minutes if sub else None,
        "logged_minutes": week.logged_minutes if sub else None,
        "external_minutes": week.external_minutes if sub else None,
        "may_double_count": week.may_double_count if sub else None,
        "planned_minutes": week.planned_minutes,
        "planned_includes_estimate": week.planned_includes_estimate if sub else None,
        "changed_after_submit": week.user.pk in changed if sub else None,
        "projects": [
            {
                "kind": line.kind,
                "project": str(line.project_id) if line.project_id else None,
                "name": line.name,
                "planned_minutes": line.planned_minutes,
                "logged_minutes": line.logged_minutes,
                "external_minutes": line.external_minutes,
                "may_double_count": line.may_double_count,
            }
            for line in week.lines
        ],
    }


class MeReportsView(APIView):
    """``GET /api/v1/me/reports/?week=`` — the caller's direct reports and their week.

    One row per direct report: who has submitted, and planned beside logged time, with the
    same split by project. Time on a project the caller cannot open is added into one
    ``other_projects`` line. The number of queries does not depend on the team's size.
    """

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[OpenApiParameter("week", OpenApiTypes.DATE, OpenApiParameter.QUERY)],
        responses={
            200: inline_serializer(
                name="MeReportsResponse",
                fields={
                    # Unpaginated (one row per direct report); each row names its week.
                    "next": serializers.CharField(allow_null=True),
                    "previous": serializers.CharField(allow_null=True),
                    "results": _QUEUE_ROW.__class__(many=True),
                },
            )
        },
    )
    def get(self, request: Request) -> Response:
        weeks = report_weeks(cast("_User", request.user), [_week_param(request)])
        changed = changed_after_submit([w.submission for w in weeks if w.submission is not None])
        return Response(
            {"next": None, "previous": None, "results": [_queue_row(w, changed) for w in weeks]}
        )


def _csv_response(body: str, filename: str) -> HttpResponse:
    response = HttpResponse(body, content_type="text/csv; charset=utf-8")
    response["Content-Disposition"] = f'attachment; filename="{filename}.csv"'
    return response


class MeReportsExportView(APIView):
    """``GET /api/v1/me/reports/export/?start=&end=`` — the list as CSV, for up to 13 weeks.

    The list's own rows, so its rules hold: the caller's direct reports today, one line of
    "Other projects", and no figures for a draft. Not open to agent tokens.
    """

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        summary="Export your direct reports' planned and logged hours as CSV",
        parameters=[
            OpenApiParameter(
                name,
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=True,
                description=f"Any day in the {which} week. The export covers whole weeks.",
            )
            for name, which in (("start", "first"), ("end", "last"))
        ],
        responses={
            (200, "text/csv"): OpenApiResponse(
                response=OpenApiTypes.STR,
                description=(
                    "One row per person, week and project: `person`, `username`, `week_start`, "
                    "`status`, `project`, `planned_hours`, `logged_hours`, `jira_hours`, "
                    "`may_double_count` (`yes` or `no`). A draft is one row with no project "
                    "and no figures. `planned_hours` is blank for a person with no linked "
                    "resource. Columns may be added at the end."
                ),
            ),
            400: state_refusal_400(
                "`start` or `end` is missing or is not an ISO date, they are in the wrong "
                f"order, or they span more than {EXPORT_MAX_WEEKS} weeks (`range_too_long`).",
                shape="fields",
                codes=("range_too_long",),
            ),
        },
    )
    def get(self, request: Request) -> HttpResponse:
        days = {}
        for name in ("start", "end"):
            if name not in request.query_params:
                raise serializers.ValidationError({name: "This parameter is required."})
            days[name] = _day(request.query_params[name], name)
        if days["start"] > days["end"]:
            raise serializers.ValidationError({"start": "'start' must be on or before 'end'."})
        first, last = _monday_of(days["start"]), _monday_of(days["end"])
        count = (last - first).days // 7 + 1
        if count > EXPORT_MAX_WEEKS:
            raise serializers.ValidationError(
                {
                    "end": serializers.ErrorDetail(
                        f"An export covers at most {EXPORT_MAX_WEEKS} weeks.",
                        code="range_too_long",
                    )
                }
            )
        mondays = [first + timedelta(weeks=i) for i in range(count)]
        weeks = report_weeks(cast("_User", request.user), mondays)
        return _csv_response(report_export.weeks_csv(weeks), f"timesheets-{first}-to-{last}")


_REPORT_ENTRY = inline_serializer(
    name="TimesheetReportEntry",
    fields={
        "id": serializers.UUIDField(),
        "entry_date": serializers.DateField(),
        "minutes": serializers.IntegerField(),
        "category": serializers.CharField(),
        "restricted": serializers.BooleanField(),
        "task": serializers.UUIDField(allow_null=True),
        "task_name": serializers.CharField(allow_null=True),
        "project": serializers.UUIDField(allow_null=True),
        "project_name": serializers.CharField(allow_null=True),
        "note": serializers.CharField(allow_blank=True),
    },
)

_REPORT_EXTERNAL = inline_serializer(
    name="TimesheetReportExternalTime",
    fields={
        "source": serializers.CharField(
            help_text="Where it was logged: `jira`. An open list: accept values you do not know."
        ),
        "entry_date": serializers.DateField(),
        "minutes": serializers.IntegerField(
            help_text="Can be more than a day: it is kept as Jira states it."
        ),
        "restricted": serializers.BooleanField(
            help_text=(
                "True for the day's time on projects you cannot open, as one row. When this is "
                "false and `project` is null, the time is on issues that match no task here."
            )
        ),
        "task": serializers.UUIDField(allow_null=True),
        "task_name": serializers.CharField(allow_null=True),
        "project": serializers.UUIDField(allow_null=True),
        "project_name": serializers.CharField(allow_null=True),
        "may_double_count": serializers.BooleanField(help_text=_DOUBLE_HELP),
    },
)

_REPORT_CHANGE = inline_serializer(
    name="TimesheetReportChange",
    fields={
        "id": serializers.UUIDField(),
        "entry": serializers.UUIDField(),
        "kind": serializers.ChoiceField(choices=TimeEntryChangeKind.choices),
        "at": serializers.DateTimeField(),
        "restricted": serializers.BooleanField(
            help_text="True when the time is on a project you cannot open."
        ),
        "task": serializers.UUIDField(allow_null=True),
        "task_name": serializers.CharField(allow_null=True),
        "project": serializers.UUIDField(allow_null=True),
        "project_name": serializers.CharField(allow_null=True),
        "moved": serializers.ChoiceField(
            choices=["in", "out"],
            allow_null=True,
            help_text=(
                "`in` or `out` when the change moved the entry into or out of this week. Only "
                "this week's side is given; the other side is null."
            ),
        ),
        "old": TimeEntryChangeSideSerializer(
            allow_null=True, help_text="Null when the entry came from another week."
        ),
        "new": TimeEntryChangeSideSerializer(
            allow_null=True,
            help_text="Null when the entry was deleted or went to another week.",
        ),
        "written_by": serializers.ChoiceField(choices=TimeEntryWriter.choices),
        "after_first_submit": serializers.BooleanField(help_text="Always true here."),
        "note_withheld": serializers.BooleanField(
            help_text=(
                "True when both notes were left out: the change is `restricted`, or the entry "
                "is, or was, not project work. It does not say whether there was a note."
            )
        ),
    },
)

_REPORT_WEEK = inline_serializer(
    name="TimesheetReportWeek",
    fields={
        "user": _PERSON,
        "week_start": serializers.DateField(),
        "status": serializers.ChoiceField(choices=TimesheetStatus.choices),
        "submitted_at": serializers.DateTimeField(allow_null=True),
        "reviewed_at": serializers.DateTimeField(allow_null=True),
        "return_reason": serializers.CharField(allow_blank=True),
        "week_minutes": serializers.IntegerField(
            help_text="All time in the week, logged here and in Jira."
        ),
        "logged_minutes": serializers.IntegerField(help_text="Time logged here."),
        "external_minutes": serializers.IntegerField(help_text=_EXTERNAL_HELP),
        "entries": _REPORT_ENTRY.__class__(many=True),
        "external_time": _REPORT_EXTERNAL.__class__(
            many=True,
            help_text=(
                "Time logged in Jira, one row per day and task, apart from `entries`. The "
                "issue's key and title are never given."
            ),
        ),
        "changes_after_submit": _REPORT_CHANGE.__class__(
            many=True,
            help_text=(
                "Edits and deletions made after the week was first submitted, newest first."
            ),
        ),
    },
)


def _report_week_payload(manager: Any, user: Any, monday: Any) -> dict[str, Any]:
    """A report's week as the manager sees it. Raises 404 for a draft week."""
    sub = TimesheetSubmission.objects.filter(user=user, week_start=monday).first()
    if sub is None or not reviewer_visible(sub):
        # The same 404 a non-report gets: a draft is not the manager's to read, and a
        # distinct answer would tell them a draft exists.
        raise Http404
    entries = list(
        TimeEntry.objects.filter(
            user=user,
            is_deleted=False,
            # engine-boundary-ok: calendar bookkeeping, not schedule math
            entry_date__range=(monday, monday + timedelta(days=6)),
        )
        .select_related("task", "task__project")
        .order_by("entry_date", "created_at")
    )
    visible = openable_project_ids(manager)
    # Time off that became project work still holds the note it was written with.
    personal = personal_entry_ids(e.pk for e in entries)
    rows = []
    for e in entries:
        if e.task is None:
            # Non-project time (ADR-1495 §4 amendment) belongs to no project, so there is
            # no project ACL to withhold it behind: the reviewing manager sees its
            # category and hours — the time a line manager exists to approve. The note
            # is withheld (blank, as on a restricted row): PTO notes carry health detail.
            # The same holds below for a task-bound row that is, or ever was, not "task".
            rows.append(
                {
                    "id": str(e.pk),
                    "entry_date": e.entry_date.isoformat(),
                    "minutes": e.minutes,
                    "category": e.category,
                    "restricted": False,
                    "task": None,
                    "task_name": None,
                    "project": None,
                    "project_name": None,
                    "note": "",
                }
            )
            continue
        shown = e.task.project_id in visible
        rows.append(
            {
                "id": str(e.pk),
                "entry_date": e.entry_date.isoformat(),
                "minutes": e.minutes,
                "category": e.category,
                "restricted": not shown,
                "task": str(e.task_id) if shown else None,
                "task_name": e.task.name if shown else None,
                "project": str(e.task.project_id) if shown else None,
                "project_name": e.task.project.name if shown else None,
                "note": e.note if shown and e.category == "task" and e.pk not in personal else "",
            }
        )
    # The reason is shown to the reviewer who wrote it (and, elsewhere, the submitter)
    # only — not to a manager who took over the line later.
    reason = (
        sub.return_reason
        if sub.status == TimesheetStatus.RETURNED and sub.reviewer_id == manager.pk
        else ""
    )
    external = external_week_rows(sub, entries, visible)
    logged_minutes = sum(e.minutes for e in entries)
    external_minutes = sum(row["minutes"] for row in external)
    return {
        "user": _person(user),
        "week_start": monday.isoformat(),
        "status": sub.status,
        "submitted_at": sub.submitted_at.isoformat(),
        "reviewed_at": sub.reviewed_at.isoformat() if sub.reviewed_at else None,
        "return_reason": reason,
        "week_minutes": logged_minutes + external_minutes,
        "logged_minutes": logged_minutes,
        "external_minutes": external_minutes,
        "entries": rows,
        "external_time": external,
        "changes_after_submit": reviewer_week_changes(sub, visible),
    }


def _report_or_404(request: Request, user_id: int) -> Any:
    if not review.is_direct_report(cast("_User", request.user), user_id):
        raise Http404
    return get_object_or_404(get_user_model(), pk=user_id)


class MeReportWeekView(APIView):
    """``GET /api/v1/me/reports/{user_id}/timesheets/{week_start}/`` — a report's week."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        responses={200: _REPORT_WEEK, 400: OpenApiTypes.OBJECT, 404: OpenApiTypes.OBJECT}
    )
    def get(self, request: Request, user_id: int, week_start: str) -> Response:
        user = _report_or_404(request, user_id)
        monday = _monday_of(_day(week_start, "week_start"))
        return Response(_report_week_payload(request.user, user, monday))


class MeReportWeekExportView(APIView):
    """``GET /api/v1/me/reports/{user_id}/timesheets/{week_start}/export/`` — a week as CSV.

    Renders the week's own payload, so it holds what the page shows and nothing else, and
    answers **404** for a draft and for anyone who is not a direct report. Not open to agent
    tokens.
    """

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        summary="Export a direct report's submitted week as CSV",
        parameters=[
            OpenApiParameter(
                "user_id",
                OpenApiTypes.INT,
                OpenApiParameter.PATH,
                description="The direct report's user id.",
            ),
            OpenApiParameter(
                "week_start",
                OpenApiTypes.STR,
                OpenApiParameter.PATH,
                description="Any day in the week, as YYYY-MM-DD.",
            ),
        ],
        responses={
            (200, "text/csv"): OpenApiResponse(
                response=OpenApiTypes.STR,
                description=(
                    "The week's entries (`record` is `entry`), then its time logged in Jira "
                    "(`jira`), then the changes made after it was first submitted (`change`): "
                    "`record`, `change` (`edited`, `deleted`, "
                    "`moved_in`, `moved_out`), `date`, `project`, `task`, `category`, "
                    "`minutes`, `note`, `previous_date`, `previous_category`, "
                    "`previous_minutes`, `previous_note`, `changed_at`, `written_by`. Both "
                    "`record` and `change` are open lists. Columns may be added at the end."
                ),
            ),
            400: OpenApiTypes.OBJECT,
            404: OpenApiTypes.OBJECT,
        },
    )
    def get(self, request: Request, user_id: int, week_start: str) -> HttpResponse:
        user = _report_or_404(request, user_id)
        monday = _monday_of(_day(week_start, "week_start"))
        body = report_export.week_csv(_report_week_payload(request.user, user, monday))
        who = slugify(user.get_username()) or str(user.pk)
        return _csv_response(body, f"timesheet-{who}-{monday}")


class MeReportApproveView(IdempotencyMixin, APIView):
    """``POST .../approve/`` — approve a direct report's submitted week (ADR-1495 §2).

    409 ``timesheet_state_conflict`` when the week is not submitted, and 409
    ``timesheet_changed_since_submit`` when its entries changed after submit.
    """

    permission_classes = (
        IsAuthenticated,
        IsNotTokenForTimesheetReview,
    )

    @extend_schema(
        request=None,
        responses={
            200: _REPORT_WEEK,
            403: OpenApiTypes.OBJECT,
            404: OpenApiTypes.OBJECT,
            409: OpenApiTypes.OBJECT,
        },
    )
    def post(self, request: Request, user_id: int, week_start: str) -> Response:
        user = _report_or_404(request, user_id)
        monday = _monday_of(_day(week_start, "week_start"))
        review.approve_week(
            reviewer=cast("_User", request.user), user_id=user.pk, week_start=monday
        )
        return Response(_report_week_payload(request.user, user, monday))


class MeReportReturnView(IdempotencyMixin, APIView):
    """``POST .../return/ {"reason": "..."}`` — return a submitted week (ADR-1495 §2).

    The reason is required (400 when blank). It reaches the submitter as an in-app
    Inbox item and is readable by the submitter and this reviewer only.
    """

    permission_classes = (
        IsAuthenticated,
        IsNotTokenForTimesheetReview,
    )

    @extend_schema(
        request=inline_serializer(
            name="TimesheetReturn", fields={"reason": serializers.CharField()}
        ),
        responses={
            200: _REPORT_WEEK,
            400: OpenApiTypes.OBJECT,
            403: OpenApiTypes.OBJECT,
            404: OpenApiTypes.OBJECT,
            409: OpenApiTypes.OBJECT,
        },
    )
    def post(self, request: Request, user_id: int, week_start: str) -> Response:
        user = _report_or_404(request, user_id)
        monday = _monday_of(_day(week_start, "week_start"))
        body = request.data if isinstance(request.data, dict) else {}
        reason = body.get("reason")
        review.return_week(
            reviewer=cast("_User", request.user),
            user_id=user.pk,
            week_start=monday,
            reason=reason if isinstance(reason, str) else "",
        )
        return Response(_report_week_payload(request.user, user, monday))
