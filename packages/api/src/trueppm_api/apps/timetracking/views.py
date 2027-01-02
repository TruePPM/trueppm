"""REST views for the time-tracking app (ADR-0185 §4).

Task-nested create/list, user-scoped (`/me/`) detail, weekly rollup, and the running
timer. Nothing here calls ``broadcast_board_event()`` — a time entry mutates no shared
board state (ADR-0185 §5), so the realtime board channel is deliberately untouched.

RBAC posture:
  * cross-project / nonexistent task → **404** (the task is resolved against a
    membership-scoped queryset, so existence is never leaked — IDOR-safe);
  * member-but-Viewer on an accessible task → **403** (``CanLogTime`` object check);
  * another user's entry → **404** (detail queryset is scoped to ``request.user``,
    so author-only edit/delete is an existence-oracle close, not a 403);
  * archived project, or a membership revoked/demoted below Member since the
    write started → **403** on every write path (``IsProjectNotArchived`` /
    ``CanLogTime``, re-checked live rather than trusted from when the entry or
    timer was created — #4318).
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

from django.db.models import Q, Sum
from django.http import Http404
from django.shortcuts import get_object_or_404
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    inline_serializer,
)
from rest_framework import serializers, status
from rest_framework.exceptions import ErrorDetail, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.access.permissions import (
    CanLogTime,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.mcp_settings import mcp_visible_project_ids
from trueppm_api.apps.projects.models import Task, format_qualified_task_ref, is_agent_token
from trueppm_api.apps.projects.program_rollup import task_is_phase_expr
from trueppm_api.apps.scheduling.services import project_today, workspace_clock
from trueppm_api.apps.sync.conflict import parse_base_version
from trueppm_api.apps.timetracking import entry_ids, external_time, review, services
from trueppm_api.apps.timetracking.changes import (
    author_from_request,
    first_submissions,
    own_changes,
    personal_entry_ids,
)
from trueppm_api.apps.timetracking.models import (
    NON_PROJECT_CATEGORIES,
    ActiveTimer,
    TimeEntry,
    TimeEntryCategory,
    TimesheetStatus,
    TimesheetSubmission,
    TimesheetWeekLocked,
)
from trueppm_api.apps.timetracking.serializers import (
    ActiveTimerSerializer,
    DoubleCountedSerializer,
    ExternalTimeSummarySerializer,
    RecentTaskSerializer,
    TimeEntryChangeSerializer,
    TimeEntryCreateSerializer,
    TimeEntrySerializer,
    TimeEntryWeeklySerializer,
    TimerStartSerializer,
)
from trueppm_api.core.bounded_list import bounded, mark_truncated
from trueppm_api.core.deprecation import (
    CONTRACT_05_DEPRECATED_AT,
    CONTRACT_05_SUNSET,
    Deprecation,
    mark_deprecated,
)
from trueppm_api.core.openapi import state_refusal_400

if TYPE_CHECKING:
    from django.contrib.auth.models import User as _User


def _member_task_or_404(request: Request, task_pk: Any) -> Task:
    """Resolve a task scoped to projects the caller is an active member of.

    Returns the task or raises ``Http404`` — a non-member (cross-project IDOR) and a
    nonexistent task are indistinguishable to the caller (no existence oracle). A Viewer
    is a member, so the task resolves for them; the role gate (``CanLogTime``) then
    yields the 403, not this lookup.
    """
    user = cast("_User", request.user)
    qs = Task.objects.filter(
        pk=task_pk,
        is_deleted=False,
        project__is_deleted=False,
        project__memberships__user=user,
        project__memberships__is_deleted=False,
    ).select_related("project")
    return get_object_or_404(qs)


def _coded_refusal(name: str, description: str, *codes: str, **extra: Any) -> OpenApiResponse:
    """Declare a ``{"detail", "code"}`` refusal whose ``code`` is one of ``codes``."""
    return OpenApiResponse(
        response=inline_serializer(
            name=name,
            fields={
                "detail": serializers.CharField(),
                "code": serializers.ChoiceField(choices=codes),
                **extra,
            },
        ),
        description=description,
    )


#: What both create routes answer for an ``id`` the server has seen, and a locked week.
_CREATE_RESPONSES: dict[int, Any] = {
    200: OpenApiResponse(
        response=TimeEntrySerializer,
        description="This id and body were already saved. The entry as it is now.",
    ),
    201: TimeEntrySerializer,
    409: _coded_refusal(
        "TimeEntryWeekLocked", "The week's timesheet is approved.", "time_week_locked"
    ),
    410: _coded_refusal(
        "TimeEntryDeleted", "The `id` belongs to an entry you deleted.", "entry_deleted"
    ),
    422: _coded_refusal(
        "TimeEntryIdConflict",
        "The `id` is in use by another entry, or was first saved with another body.",
        "entry_id_conflict",
    ),
}


def _read_sent_entry(
    request: Request, *, task_id: UUID | None
) -> tuple[entry_ids.SentEntry | None, TimeEntry | None]:
    """The create body that carries an ``id``, and the entry an earlier send of it made.

    Both are ``None`` for a body with no ``id``, which is checked as it always was.

    **The order is the contract (ADR-1810 §5).** The body's shape, then the id, and only
    then whether the entry may be created: the date window here, the role and the approved
    week in the caller. A person's own saved entry is theirs to hear about even when the
    week was approved, the date grew too old or their role ended since, and a refusal there
    would tell the device that time it did log was lost.
    """
    if not isinstance(request.data, Mapping) or "id" not in request.data:
        return None, None
    body = TimeEntryCreateSerializer(
        data=request.data, context={"request": request, "non_project": task_id is None}
    )
    body.is_valid(raise_exception=True)
    data = body.validated_data
    sent = entry_ids.SentEntry(
        id=data["id"],
        task_id=task_id,
        minutes=data["minutes"],
        entry_date=data.get("entry_date"),
        note=data.get("note", ""),
        category=data.get("category", TimeEntryCategory.TASK),
    )
    saved = entry_ids.find_saved(cast("_User", request.user), sent)
    if saved is None:
        body.check_date_window()
    return sent, saved


def _log_entry(
    request: Request,
    *,
    task: Task | None,
    data: Mapping[str, Any],
    sent: entry_ids.SentEntry | None,
) -> Response:
    """Create the entry ``data`` describes and answer for it: 201, or 200 for a repeat."""
    user = cast("_User", request.user)
    entry, created = entry_ids.create_once(
        user,
        sent,
        lambda: services.log_time(
            user=user,
            task=task,
            minutes=data["minutes"],
            entry_date=data.get("entry_date"),
            note=data.get("note", ""),
            category=data.get("category", TimeEntryCategory.TASK),
            author=author_from_request(request),
            entry_id=sent.id if sent is not None else None,
        ),
    )
    return _entry_response(request, entry, created=created)


def _entry_response(request: Request, entry: TimeEntry, *, created: bool) -> Response:
    return Response(
        TimeEntrySerializer(entry, context={"request": request}).data,
        status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
    )


class TaskTimeEntryView(IdempotencyMixin, APIView):
    """``/api/v1/tasks/{task_pk}/time-entries/`` — create and list caller-scoped entries.

    POST creates an entry owned by ``request.user`` (server-set; the body can never
    spoof ``user``). GET returns the caller's **own** entries on the task plus their own
    ``total_logged_minutes`` — the cross-contributor rollup is Enterprise/#100 and is
    deliberately not exposed here (no surveillance surface, ADR-0185 §Consequences).

    Inherits :class:`IdempotencyMixin` (ADR-0170) so a create honours an
    ``Idempotency-Key`` and a retried POST never double-logs. The key is remembered for a
    day; an ``id`` in the body is remembered for good (:func:`_read_sent_entry`).

    Carries ``IsProjectNotArchived`` alongside ``CanLogTime`` (#4318) — an archived
    project is hard read-only project-wide, and a time entry is a write like any
    other. Both are object-level checks invoked via ``check_object_permissions``
    after the task resolves; GET is unaffected (reads always pass both).
    """

    permission_classes = [IsAuthenticated, CanLogTime, IsProjectNotArchived]

    @extend_schema(
        responses={
            200: OpenApiResponse(
                response=inline_serializer(
                    name="TaskTimeEntryListResponse",
                    fields={
                        "results": TimeEntrySerializer(many=True),
                        "total_logged_minutes": serializers.IntegerField(),
                    },
                ),
                description=(
                    "The caller's own time entries on this task plus their own "
                    "total: {results: [<entry>], total_logged_minutes: int}."
                ),
            )
        },
    )
    def get(self, request: Request, task_pk: str) -> Response:
        user = cast("_User", request.user)
        task = _member_task_or_404(request, task_pk)
        # Object-level read gate: any project member (Viewer+) may read their own
        # (possibly empty) entries; a non-member already 404'd above.
        self.check_object_permissions(request, task)
        qs = TimeEntry.objects.filter(task=task, user=user, is_deleted=False).order_by(
            "-entry_date", "-created_at"
        )
        entries, cut_total = bounded(qs)
        if cut_total is None:
            # Under the ceiling: sum the fetched rows rather than a second aggregate.
            total = sum(e.minutes for e in entries)
        else:
            # Over it: the displayed total must still cover every entry, not the page.
            total = qs.aggregate(m=Sum("minutes"))["m"] or 0
        return mark_truncated(
            Response(
                {
                    "results": TimeEntrySerializer(entries, many=True).data,
                    "total_logged_minutes": int(total),
                }
            ),
            cut_total,
        )

    @extend_schema(
        request=TimeEntryCreateSerializer,
        responses={**_CREATE_RESPONSES, 403: OpenApiTypes.OBJECT},
    )
    def post(self, request: Request, task_pk: UUID) -> Response:
        # Before the task is resolved: see ``_read_sent_entry`` for why this order.
        sent, saved = _read_sent_entry(request, task_id=task_pk)
        if saved is not None:
            return _entry_response(request, saved, created=False)
        task = _member_task_or_404(request, task_pk)
        # Role gate: Member+ may log; Viewer is denied 403 (CanLogTime object check).
        self.check_object_permissions(request, task)
        # Pass the nested-route task in context so the serializer can reject a
        # time-log against a phase (ADR-0293) — the task is not in the request body.
        serializer = TimeEntrySerializer(
            data=request.data, context={"request": request, "task": task}
        )
        serializer.is_valid(raise_exception=True)
        return _log_entry(request, task=task, data=serializer.validated_data, sent=sent)


_ENTRY_WRITE_REFUSED = (
    "You can no longer log time on the entry's project, or the row was read from Jira and can "
    "only be changed there (`code: entry_read_only`)."
)


class MeTimeEntryDetailView(IdempotencyMixin, APIView):
    """``/api/v1/me/time-entries/{id}/`` — author-only PATCH / DELETE (ADR-0185 §4).

    The queryset is hard-scoped to ``user=request.user``, so PATCH or DELETE on another
    user's entry returns **404** (existence-oracle close, matches #996) — never 403.
    DELETE is a ``soft_delete`` so the undo toast and mobile sync tombstone both work.

    **The approved-week lock is not here, deliberately (ADR-1495 §3).** It lives in
    ``TimeEntry.save()``, so this view, the create path and timer stop share one guard
    and a write into (or out of) an approved week answers 409
    ``time_week_locked``. A submitted or returned week stays editable.

    **Re-checks live Member+ and the archived-project gate on every write (#4318).**
    The queryset above only proves the entry is *owned by the caller* — it says
    nothing about whether that caller is still a project member, or whether the
    project has since been archived. A former member who still holds a valid
    session could otherwise edit or delete their own historical entries in a
    project they no longer belong to, or one that is now read-only. Both checks run
    against the entry's own ``task`` (object-level, via ``CanLogTime`` and
    ``IsProjectNotArchived`` on ``permission_classes``) — a revoked member or an
    archived project answers **403**, matching the sibling write paths; this never
    leaks existence (the entry already resolved as the caller's own), so there is
    no 404 case to preserve here.

    A row read from Jira (ADR-1813 §4) is listed beside the entries but is not one: PATCH
    and DELETE on the caller's own answer 403 ``entry_read_only``, and on anyone else's the
    same 404 as an entry.
    """

    permission_classes = [IsAuthenticated, CanLogTime, IsProjectNotArchived]

    def _own_entry_or_404(self, request: Request, pk: str, *, lock: bool = False) -> TimeEntry:
        user = cast("_User", request.user)
        qs = TimeEntry.objects.filter(user=user, is_deleted=False).select_related("task")
        if lock:
            # The row only: a lock on the joined task held while the save waits for the
            # project's sync cursor can deadlock with an edit of that task.
            qs = qs.select_for_update(of=("self",))
        entry = qs.filter(pk=pk).first()
        if entry is None:
            if external_time.is_external_row(user.pk, pk):
                raise external_time.EntryReadOnly()
            raise Http404
        return entry

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "X-Base-Version",
                OpenApiTypes.INT,
                OpenApiParameter.HEADER,
                required=False,
                description=(
                    "The `server_version` this edit was made against. If the entry has "
                    "changed since, the edit is refused with `409 entry_changed`. Without "
                    "it the last write wins."
                ),
            )
        ],
        request=TimeEntrySerializer,
        responses={
            200: TimeEntrySerializer,
            403: OpenApiResponse(response=OpenApiTypes.OBJECT, description=_ENTRY_WRITE_REFUSED),
            409: _coded_refusal(
                "TimeEntryEditConflict",
                "The entry changed since `X-Base-Version` (`current` is the entry now), or "
                "the week it is in or would move to is approved.",
                "entry_changed",
                "time_week_locked",
                current=TimeEntrySerializer(required=False),
            ),
        },
    )
    def patch(self, request: Request, pk: str) -> Response:
        # Locked from the read on, or another edit could land between the version check
        # and the save.
        entry = self._own_entry_or_404(request, pk, lock=True)
        # Object-level re-check (#4318): resolves the task's live membership role
        # and the project's archive flag, not whatever was true when the entry
        # was logged. A non-project entry has no task and no project, so there is
        # no membership or archive flag to re-check: the owner scoping above is the
        # whole rule (ADR-1495 §4 amendment).
        if entry.task is not None:
            self.check_object_permissions(request, entry.task)
        base_version = parse_base_version(request)
        if base_version is not None and base_version != entry.server_version:
            raise entry_ids.EntryChanged(
                TimeEntrySerializer(entry, context={"request": request}).data
            )
        serializer = TimeEntrySerializer(
            entry, data=request.data, partial=True, context={"request": request}
        )
        serializer.is_valid(raise_exception=True)
        entry.set_author(author_from_request(request))
        serializer.save()
        return Response(serializer.data)

    @extend_schema(
        responses={
            204: OpenApiResponse(description="Entry soft-deleted; empty body."),
            403: OpenApiResponse(response=OpenApiTypes.OBJECT, description=_ENTRY_WRITE_REFUSED),
        }
    )
    def delete(self, request: Request, pk: str) -> Response:
        entry = self._own_entry_or_404(request, pk)
        # Object-level re-check (#4318) — see the ``patch`` method above.
        if entry.task is not None:
            self.check_object_permissions(request, entry.task)
        # Record the actor so the task activity stream can attribute the synthesized
        # ``time_deleted`` event (issue #1888). Always the owner here — entries are
        # self-scoped — but stamping it keeps a consistent actor shape across events.
        entry.set_author(author_from_request(request))
        entry.soft_delete(actor=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


def _parse_iso_date(raw: str, field: str) -> date:
    try:
        return datetime.strptime(raw, "%Y-%m-%d").date()
    except (ValueError, TypeError) as err:
        raise ValidationError({field: "Must be an ISO date (YYYY-MM-DD)."}) from err


def _monday_of(d: date) -> date:
    """Canonicalize a date to the Monday of its ISO week (ADR-0224).

    The submission unit is *a week*; normalizing to Monday (rather than rejecting a
    non-Monday) is forgiving of client drift and makes the ``(user, week_start)`` marker
    impossible to fragment into off-by-a-day rows.
    """
    return d - timedelta(days=d.weekday())


def _current_week() -> tuple[date, date]:
    """Monday and Sunday of this week. It spans projects, so it is the workspace's clock."""
    start = _monday_of(project_today(None))
    # engine-boundary-ok: calendar bookkeeping, not schedule math
    return start, start + timedelta(days=6)


def _own_submission_payload(week_start: date, row: Mapping[str, Any] | None) -> dict[str, Any]:
    """The caller's own week state, folded into the weekly GET (ADR-0224, ADR-1495).

    ``submitted`` stays the 0.4 boolean the grid reads: true while the week is
    submitted or approved, false for draft and returned (both editable). The return
    reason is included because this payload only ever describes the caller's own week.
    """
    if row is None:
        return {
            "week_start": week_start.isoformat(),
            "submitted": False,
            "submitted_at": None,
            "status": TimesheetStatus.DRAFT,
            "reviewer": None,
            "reviewed_at": None,
            "return_reason": "",
        }
    status_ = row["status"]
    return {
        "week_start": week_start.isoformat(),
        "submitted": status_ in (TimesheetStatus.SUBMITTED, TimesheetStatus.APPROVED),
        "submitted_at": row["submitted_at"].isoformat() if row["submitted_at"] else None,
        "status": status_,
        "reviewer": row["reviewer_id"],
        "reviewed_at": row["reviewed_at"].isoformat() if row["reviewed_at"] else None,
        "return_reason": row["return_reason"] if status_ == TimesheetStatus.RETURNED else "",
    }


#: ``from``/``to`` on the weekly read is the 0.4 spelling of the ``start``/``end`` window.
TIME_ENTRIES_FROM_TO_DEPRECATION = Deprecation(
    deprecated_at=CONTRACT_05_DEPRECATED_AT,
    sunset=CONTRACT_05_SUNSET,
)


#: Most entries (and ``by_cell`` keys) one agent read returns. A person's week is far
#: below it; the range parameters are not bounded, so a model asking for years would
#: otherwise get every entry ever logged in one response.
AGENT_TIME_ENTRY_ROWS = 500


def _agent_submission_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """The week's state without the reviewer's words, for an agent token.

    ``return_reason`` is text a manager wrote about the whole week. It can name a
    project that opted out of agent reads, or the health detail behind a PTO entry,
    and nothing in it can be filtered. The status and its dates still answer "did I
    submit, and was it returned?".
    """
    if not payload["return_reason"]:
        return payload
    return {**payload, "return_reason": "", "return_reason_withheld": True}


class MeTimeEntryWeeklyView(McpReadableViewMixin, IdempotencyMixin, APIView):
    """``/api/v1/me/time-entries/?start=&end=`` — weekly cross-project rollup (ADR-0185 §4).

    POST records **non-project time** (PTO, admin, training) with no task (ADR-1495 §4
    amendment, #5243). The entry belongs to no project, so no project role applies: any
    authenticated user may record their own, ``user`` is server-set, and ``category``
    must be one of the three non-project values (400 ``non_project_category_required``).
    Project work is still logged on ``tasks/{id}/time-entries/``, which checks the
    project role. Inherits :class:`IdempotencyMixin` so a retried POST never double-logs.

    Drives both the #1435 grid and the #1234 header rollup. Returns the caller's entries
    in the window across **all accessible projects**, plus precomputed totals (by_day,
    by_cell, today, week) and the week's ``submission`` marker (ADR-0224). The membership
    re-check (defence-in-depth, mirrors ``/me/work``) drops entries on projects the user was
    removed from. ``select_related`` on task→project keeps the read N+1-bounded (asserted by
    ``assertNumQueries``); the totals are folded from the already-fetched rows, and the
    submission is a single indexed lookup, so the read stays a small constant of queries.

    **Agent tokens may read, not write (#5668).** ``McpReadableViewMixin`` admits the
    owner's own ``mcp:read`` token to GET; POST answers it 403. Logged time is governed
    by the Resources area. For such a token (:func:`is_agent_token`; a person's session
    and their own full-access token see everything) the read differs in five ways:

    * time on a project that opted out of agent reads is filtered **in the query**, so
      it is missing from the rows and from every total alike;
    * the note is withheld on an entry that is, or ever was, PTO, admin or training time
      (ADR-1495 §4): switching the entry to project work does not rewrite its note;
    * the reviewer's ``return_reason`` is withheld (:func:`_agent_submission_payload`);
    * the rows and ``by_cell`` stop at :data:`AGENT_TIME_ENTRY_ROWS`, flagged by
      ``truncated``; the other totals still cover the whole range.

    * the title of a Jira issue is withheld, because other people wrote it.

    **Time read from Jira (ADR-1813 §4)** is listed among the entries, read-only, and is in
    every total. Where it comes from depends on the week: ``external_time.read_week``.

    Entries with no project have no team to opt out, so they are returned; the
    workspace switch, pausing the agent and the Resources area are what stop them.
    """

    # ADR-0678: spans the caller's projects and is assembled by hand, so ``get``
    # applies the opt-out itself.
    mcp_scope = McpScope.AGGREGATE
    agent_area = "resources"
    permission_classes = [IsAuthenticated]

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "start",
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=False,
                description="First day of the window (inclusive). Send with `end`.",
            ),
            OpenApiParameter(
                "end",
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=False,
                description="Last day of the window (inclusive). Send with `start`.",
            ),
            OpenApiParameter(
                "from",
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=False,
                deprecated=True,
                description="Deprecated alias of `start` (#4480); earliest removal 0.6.",
            ),
            OpenApiParameter(
                "to",
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=False,
                deprecated=True,
                description="Deprecated alias of `end` (#4480); earliest removal 0.6.",
            ),
        ],
        responses={
            200: inline_serializer(
                name="MeTimeEntriesWeeklyResponse",
                fields={
                    "results": TimeEntryWeeklySerializer(many=True),
                    "totals": inline_serializer(
                        name="MeTimeEntriesWeeklyTotals",
                        fields={
                            # Keyed by ISO date (by_day) or "<task_id>|<ISO date>"
                            # (by_cell; "jira:<key>|<ISO date>" for Jira time with no
                            # matched task) — the key set is data-shaped, not a fixed
                            # schema, so the value type is all drf-spectacular can
                            # usefully declare here.
                            "by_day": serializers.DictField(child=serializers.IntegerField()),
                            "by_cell": serializers.DictField(child=serializers.IntegerField()),
                            "today_minutes": serializers.IntegerField(),
                            "week_minutes": serializers.IntegerField(),
                        },
                    ),
                    "submission": inline_serializer(
                        name="MeTimeEntriesWeeklySubmission",
                        fields={
                            "week_start": serializers.CharField(),
                            "submitted": serializers.BooleanField(),
                            "submitted_at": serializers.CharField(allow_null=True),
                            "status": serializers.ChoiceField(choices=TimesheetStatus.choices),
                            "reviewer": serializers.IntegerField(allow_null=True),
                            "reviewed_at": serializers.CharField(allow_null=True),
                            "return_reason": serializers.CharField(allow_blank=True),
                            "return_reason_withheld": serializers.BooleanField(
                                required=False,
                                help_text=(
                                    "Agent tokens only: true when the week has a return "
                                    "reason that was left out. Otherwise absent."
                                ),
                            ),
                        },
                    ),
                    "external": ExternalTimeSummarySerializer(
                        allow_null=True,
                        help_text=(
                            "Time read from another system, such as Jira. Null when the "
                            "person never turned it on."
                        ),
                    ),
                    "double_counted": DoubleCountedSerializer(
                        many=True,
                        allow_null=True,
                        help_text=(
                            "Tasks and days with time both here and in the other system. Both "
                            "are in the totals. Null when `external` is null. At most "
                            f"{external_time.DOUBLE_COUNTED_ROWS}."
                        ),
                    ),
                    "timer_max_minutes": serializers.IntegerField(
                        required=False,
                        help_text=(
                            "The length at which this server cuts a stopped timer. The start "
                            "of a timer entry this long or longer cannot be worked out from "
                            "`created_at` and `minutes`."
                        ),
                    ),
                    "truncated": serializers.BooleanField(
                        required=False,
                        help_text=(
                            "Agent tokens only: true when the range holds more entries "
                            "than `results` and `totals.by_cell` carry. The other totals "
                            "still cover the whole range."
                        ),
                    ),
                    "total_count": serializers.IntegerField(
                        required=False,
                        help_text="Agent tokens only: entries in the range, returned or not.",
                    ),
                },
            ),
        },
    )
    def get(self, request: Request) -> Response:
        user = cast("_User", request.user)
        # `start`/`end` is the date-window vocabulary (api/stability.md); `from`/`to`
        # is the 0.4 spelling, still read for one minor and flagged on the response.
        params = request.query_params
        legacy = (
            "start" not in params and "end" not in params and ("from" in params or "to" in params)
        )
        start_name, end_name = ("from", "to") if legacy else ("start", "end")
        from_raw = params.get(start_name)
        to_raw = params.get(end_name)
        if (from_raw is None) != (to_raw is None):
            raise ValidationError(f"Provide both '{start_name}' and '{end_name}', or neither.")
        if from_raw is None or to_raw is None:
            start, end = _current_week()
        else:
            start = _parse_iso_date(from_raw, start_name)
            end = _parse_iso_date(to_raw, end_name)
        if start > end:
            raise ValidationError(
                {start_name: f"'{start_name}' must be on or before '{end_name}'."}
            )

        for_agent = is_agent_token(request.auth)
        project_time = Q(
            task__project__memberships__user=user,
            task__project__memberships__is_deleted=False,
            task__project__is_deleted=False,  # #4577: trashed project confers no access
        )
        visible = mcp_visible_project_ids(request)
        if visible is not None:
            # In the query, not on the rows: every total below folds from what it returns.
            project_time &= Q(task__project_id__in=visible)
            # Marks the audit row as a consent-scoped read (ADR-0678 T8).
            request._mcp_scope_filtered = True  # type: ignore[attr-defined]
        entries = list(
            TimeEntry.objects.filter(
                # Non-project time is the owner's own and has no project ACL.
                Q(task__isnull=True) | project_time,
                user=user,
                is_deleted=False,
                entry_date__range=(start, end),
            )
            .select_related("task", "task__project")
            .order_by("entry_date", "created_at")
        )
        external = external_time.read_week(
            user_id=user.pk,
            start=start,
            end=end,
            for_agent=for_agent,
            visible_projects=None if visible is None else set(visible),
        )
        # Stable, so that within a day the person's own entries come first.
        rows: list[TimeEntry | external_time.ExternalRow] = [*entries]
        if external is not None:
            rows += external.rows
        rows.sort(key=lambda row: row.entry_date)
        returned = rows[:AGENT_TIME_ENTRY_ROWS] if for_agent else rows
        returned_entries = [row for row in returned if isinstance(row, TimeEntry)]

        # A row's "today" is its project's; non-project time uses the workspace's.
        clock = workspace_clock()
        cross_project_today = project_today(None, workspace=clock)
        by_day: dict[str, int] = {}
        by_cell: dict[str, int] = {}
        today_minutes = 0
        week_minutes = 0
        external_today = external.today(cross_project_today) if external is not None else None
        for row in returned:
            # A task-less entry keys on the empty task id, as the web client's fold does.
            cell = (
                f"{row.task_id or ''}|{row.entry_date.isoformat()}"
                if isinstance(row, TimeEntry)
                else row.cell
            )
            by_cell[cell] = by_cell.get(cell, 0) + row.minutes
        for row in rows:
            iso = row.entry_date.isoformat()
            by_day[iso] = by_day.get(iso, 0) + row.minutes
            week_minutes += row.minutes
            if not isinstance(row, TimeEntry):
                today = external_today
            elif row.task is not None:
                today = project_today(row.task.project, workspace=clock)
            else:
                today = cross_project_today
            if row.entry_date == today:
                today_minutes += row.minutes

        # Fold the week's submission marker (ADR-0224) so the grid needs no second
        # round-trip. The grid always requests a full Mon-Sun window, so the Monday of
        # 'start' is the well-defined submission key.
        week_start = _monday_of(start)
        submission = (
            TimesheetSubmission.objects.filter(user=user, week_start=week_start)
            .values("submitted_at", "status", "reviewer_id", "reviewed_at", "return_reason")
            .first()
        )

        submission_payload = _own_submission_payload(week_start, submission)
        entry_payloads = iter(
            TimeEntryWeeklySerializer(
                returned_entries,
                many=True,
                context={
                    "withhold_personal_notes": for_agent,
                    "personal_entries": (
                        personal_entry_ids(e.pk for e in returned_entries) if for_agent else set()
                    ),
                },
            ).data
        )
        payload: dict[str, Any] = {
            "results": [
                next(entry_payloads)
                if isinstance(row, TimeEntry)
                else row.payload(withhold_title=for_agent)
                for row in returned
            ],
            "totals": {
                "by_day": by_day,
                "by_cell": by_cell,
                "today_minutes": today_minutes,
                "week_minutes": week_minutes,
            },
            "submission": submission_payload,
            "external": external.payload() if external is not None else None,
            "double_counted": (external.double_counted(entries) if external is not None else None),
            "timer_max_minutes": services.timer_limit_minutes(),
        }
        if for_agent:
            payload["submission"] = _agent_submission_payload(submission_payload)
            payload["truncated"] = len(returned) < len(rows)
            payload["total_count"] = len(rows)
        response = Response(payload)
        if legacy:
            return mark_deprecated(response, TIME_ENTRIES_FROM_TO_DEPRECATION)
        return response

    @extend_schema(
        # Its own request shape: the model serializer marks only ``minutes`` required,
        # but this route is non-project only, so ``category`` is mandatory and never
        # ``task`` (400 ``non_project_category_required``).
        request=inline_serializer(
            name="NonProjectTimeEntryCreate",
            fields={
                "id": serializers.UUIDField(
                    required=False,
                    help_text=(
                        "Optional id for the new entry, made by the client. Sending the "
                        "same id and body again returns the saved entry with 200."
                    ),
                ),
                "minutes": serializers.IntegerField(min_value=1, max_value=1440),
                "entry_date": serializers.DateField(required=False),
                "note": serializers.CharField(required=False, allow_blank=True, max_length=500),
                "category": serializers.ChoiceField(
                    choices=sorted(NON_PROJECT_CATEGORIES), required=True
                ),
            },
        ),
        responses={**_CREATE_RESPONSES, 400: OpenApiTypes.OBJECT},
    )
    def post(self, request: Request) -> Response:
        sent, saved = _read_sent_entry(request, task_id=None)
        if saved is not None:
            return _entry_response(request, saved, created=False)
        serializer = TimeEntrySerializer(
            data=request.data, context={"request": request, "non_project": True}
        )
        serializer.is_valid(raise_exception=True)
        return _log_entry(request, task=None, data=serializer.validated_data, sent=sent)


#: Most steps one history read returns, to a person or an agent.
TIME_ENTRY_CHANGE_ROWS = 500

#: The longest range one history read covers, in days, counting both ends.
TIME_ENTRY_CHANGE_MAX_DAYS = 92


class MeTimeEntryChangesView(McpReadableViewMixin, APIView):
    """``GET /api/v1/me/time-entry-changes/`` — the history of the caller's entries.

    ADR-1810 §4. **Only ever the caller's own.** Every row is filtered on the signed-in
    user's id and no parameter names another person, so a manager or an administrator gets
    nothing of anyone else's here, and someone else's entry id answers with the same empty
    list as an id that never existed. A reviewer's narrower view is a different route.

    An agent token (``mcp:read``) reads it by the rules of the weekly read, applied by
    :func:`own_changes` and :class:`TimeEntryChangeSerializer`: nothing from a project it
    cannot read, no notes from an entry that is or was not project work, and no token names.
    """

    # ADR-0678: spans the caller's projects, so ``own_changes`` applies the opt-out itself.
    mcp_scope = McpScope.AGGREGATE
    agent_area = "resources"
    permission_classes = [IsAuthenticated]

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "start",
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=False,
                description=(
                    "First day (inclusive). Send with `end`; default the current week. A "
                    "change is in range when the entry's date before or after it is."
                ),
            ),
            OpenApiParameter(
                "end",
                OpenApiTypes.DATE,
                OpenApiParameter.QUERY,
                required=False,
                description=(
                    "Last day (inclusive). Send with `start`. At most "
                    f"{TIME_ENTRY_CHANGE_MAX_DAYS} days in all."
                ),
            ),
            OpenApiParameter(
                "entry",
                OpenApiTypes.UUID,
                OpenApiParameter.QUERY,
                required=False,
                description=(
                    "Every change to one entry, deleted or not, instead of a date range. An "
                    "id that is not one of your entries gives an empty list."
                ),
            ),
        ],
        responses={
            200: inline_serializer(
                name="MeTimeEntryChangesResponse",
                fields={
                    "results": TimeEntryChangeSerializer(many=True),
                    "truncated": serializers.BooleanField(
                        help_text="True when there are more changes than `results` carries."
                    ),
                    "total_count": serializers.IntegerField(
                        help_text="Changes that match, returned or not."
                    ),
                },
            ),
            400: state_refusal_400(
                "`start` and `end` were not sent together, are not ISO dates, are in the "
                f"wrong order or span more than {TIME_ENTRY_CHANGE_MAX_DAYS} days; or `entry` "
                "is not a UUID or was sent with a date range.",
                shape="fields",
            ),
        },
    )
    def get(self, request: Request) -> Response:
        user = cast("_User", request.user)
        changes = own_changes(request)
        entry_id = self._entry_param(request)
        if entry_id is not None:
            changes = changes.filter(entry_id=entry_id)
        else:
            window = self._window(request)
            changes = changes.filter(Q(old_date__range=window) | Q(new_date__range=window))
        steps, cut_total = bounded(changes, ceiling=TIME_ENTRY_CHANGE_ROWS)
        for_agent = is_agent_token(request.auth)
        context = {
            "for_agent": for_agent,
            "personal_entries": personal_entry_ids(s.entry_id for s in steps)
            if for_agent
            else set(),
            "first_submissions": first_submissions(user.pk, steps),
        }
        return Response(
            {
                "results": TimeEntryChangeSerializer(steps, many=True, context=context).data,
                "truncated": cut_total is not None,
                "total_count": len(steps) if cut_total is None else cut_total,
            }
        )

    @staticmethod
    def _entry_param(request: Request) -> UUID | None:
        params = request.query_params
        if "entry" not in params:
            return None
        if "start" in params or "end" in params:
            raise ValidationError({"entry": "Send 'entry' or a date range, not both."})
        try:
            return UUID(params["entry"])
        except ValueError as err:
            raise ValidationError({"entry": "Must be a UUID."}) from err

    @staticmethod
    def _window(request: Request) -> tuple[date, date]:
        params = request.query_params
        if "start" not in params and "end" not in params:
            return _current_week()
        for name, other in (("start", "end"), ("end", "start")):
            if name not in params:
                raise ValidationError({name: f"Send '{name}' with '{other}', or neither."})
        start = _parse_iso_date(params["start"], "start")
        end = _parse_iso_date(params["end"], "end")
        if start > end:
            raise ValidationError({"start": "'start' must be on or before 'end'."})
        if (end - start).days >= TIME_ENTRY_CHANGE_MAX_DAYS:
            raise ValidationError(
                {"end": f"The range can be at most {TIME_ENTRY_CHANGE_MAX_DAYS} days."}
            )
        return start, end


#: How far back the recent tasks look, and how many they list by default and at most.
RECENT_TASK_DAYS = 60
RECENT_TASK_DEFAULT = 5
RECENT_TASK_MAX = 50


class MeRecentTasksView(APIView):
    """``GET /api/v1/me/time-entries/recent-tasks/`` — what the caller logged to lately.

    Feeds the task picker of the log time form, so it lists only tasks the next entry would
    be accepted on, by the rules of creating one: Member or above, project not archived or
    trashed, task not deleted and not a phase. Not opened to agent tokens, which cannot log
    time.
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "limit",
                OpenApiTypes.INT,
                OpenApiParameter.QUERY,
                required=False,
                description=(
                    f"Most tasks to return, 1 to {RECENT_TASK_MAX}. Default {RECENT_TASK_DEFAULT}."
                ),
            )
        ],
        responses={
            200: inline_serializer(
                name="MeRecentTasksResponse",
                fields={"results": RecentTaskSerializer(many=True)},
            ),
            400: state_refusal_400(
                f"`limit` is not a whole number from 1 to {RECENT_TASK_MAX}.", shape="fields"
            ),
        },
    )
    def get(self, request: Request) -> Response:
        user = cast("_User", request.user)
        raw = request.query_params.get("limit", str(RECENT_TASK_DEFAULT))
        # ``isdecimal`` and the length first: ``int`` also takes "+5", "1_0" and " 5 ".
        if not (raw.isdecimal() and len(raw) <= 3 and 1 <= int(raw) <= RECENT_TASK_MAX):
            raise ValidationError({"limit": f"Must be a whole number from 1 to {RECENT_TASK_MAX}."})
        # engine-boundary-ok: calendar bookkeeping, not schedule math
        since = project_today(None) - timedelta(days=RECENT_TASK_DAYS)
        last = list(
            TimeEntry.objects.filter(
                user=user, is_deleted=False, task__isnull=False, entry_date__gte=since
            )
            .order_by("task_id", "-entry_date", "-created_at")
            .distinct("task_id")
            .values("task_id", "minutes", "entry_date", "created_at")
        )
        # Filtered apart from the entries: ``task_is_phase_expr`` names the task table, so
        # it cannot sit in a subquery that Django gives an alias.
        tasks = {
            task.pk: task
            for task in Task.objects.filter(
                pk__in=[row["task_id"] for row in last],
                is_deleted=False,
                project__is_deleted=False,
                project__is_archived=False,
                project__memberships__user=user,
                project__memberships__is_deleted=False,
                project__memberships__role__gte=Role.MEMBER,
            )
            .annotate(_is_phase=task_is_phase_expr())
            .filter(_is_phase=False)
            .select_related("project")
        }
        last.sort(key=lambda row: (row["entry_date"], row["created_at"]), reverse=True)
        rows = [row for row in last if row["task_id"] in tasks][: int(raw)]
        return Response({"results": [self._row(tasks[row["task_id"]], row) for row in rows]})

    @staticmethod
    def _row(task: Task, last: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "task": str(task.pk),
            "name": task.name,
            "ref": format_qualified_task_ref(task),
            "project": str(task.project_id),
            "project_name": task.project.name,
            "last_minutes": last["minutes"],
            "last_entry_date": last["entry_date"].isoformat(),
        }


class MeTimesheetSubmitView(APIView):
    """``/api/v1/me/timesheets/{week_start}/submit`` — mark a week done / undo (ADR-0224).

    The submitter's half of the review state machine (ADR-1495 §2): POST submits or
    resubmits (a returned week included, which notifies the reviewer), DELETE withdraws
    to draft. Both answer 409 once the week is approved — there is no reopen in 0.5.
    Entries stay editable while submitted; approve re-hashes them and refuses a week
    that changed. Hard-scoped to ``request.user`` (the URL carries no other user's
    identity), so ``IsAuthenticated`` is the whole gate.

    ``week_start`` is normalized to its ISO Monday (:func:`_monday_of`) before write, so the
    ``(user, week_start)`` uniqueness cannot fragment. A repeated POST refreshes
    ``submitted_at`` and the digest; a DELETE of a never-submitted week is a 204 no-op.
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(
        request=None,
        responses={
            200: inline_serializer(
                name="TimesheetSubmitResponse",
                fields={
                    "week_start": serializers.CharField(),
                    "submitted_at": serializers.CharField(),
                    "status": serializers.ChoiceField(choices=TimesheetStatus.choices),
                },
            ),
            409: OpenApiResponse(
                description="The week is approved and can no longer be resubmitted."
            ),
            400: state_refusal_400(
                "``week_start`` in the path is not an ISO date (YYYY-MM-DD). The "
                "segment is free text, so a malformed value reaches the handler and "
                "``_parse_iso_date`` refuses it with a body keyed by ``week_start`` "
                "rather than a flat ``detail`` (#3319).",
                shape="fields",
            ),
        },
    )
    def post(self, request: Request, week_start: str) -> Response:
        user = cast("_User", request.user)
        monday = _monday_of(_parse_iso_date(week_start, "week_start"))
        submission = review.submit_week(user=user, week_start=monday)
        return Response(
            {
                "week_start": monday.isoformat(),
                "submitted_at": submission.submitted_at.isoformat(),
                "status": submission.status,
            }
        )

    @extend_schema(
        responses={
            204: OpenApiResponse(description="Week withdrawn to draft; empty body."),
            409: OpenApiResponse(description="The week is approved and cannot be withdrawn."),
            400: state_refusal_400(
                "``week_start`` in the path is not an ISO date (YYYY-MM-DD). The "
                "segment is free text, so a malformed value reaches the handler and "
                "``_parse_iso_date`` refuses it with a body keyed by ``week_start`` "
                "rather than a flat ``detail`` (#3319).",
                shape="fields",
            ),
        }
    )
    def delete(self, request: Request, week_start: str) -> Response:
        user = cast("_User", request.user)
        monday = _monday_of(_parse_iso_date(week_start, "week_start"))
        review.withdraw_week(user=user, week_start=monday)
        return Response(status=status.HTTP_204_NO_CONTENT)


class MeTimerView(APIView):
    """``GET /api/v1/me/timer/`` — the caller's running timer, reconcile-on-load (ADR-0185 §4).

    Returns ``{active: false}`` or the live timer with server-computed
    ``elapsed_seconds`` / ``stale``. Multi-device continuity is handled here (refetch on
    focus, ``started_at`` as the authoritative clock) — not by a broadcast (ADR-0185 §5).
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(
        responses={
            200: inline_serializer(
                name="MeTimerResponse",
                fields={
                    "active": serializers.BooleanField(),
                    # Present only when active is True — flattened from
                    # ActiveTimerSerializer at the top level (not nested), matching
                    # what the view actually returns.
                    "id": serializers.UUIDField(required=False),
                    "task": serializers.UUIDField(required=False),
                    "task_short_id": serializers.CharField(required=False),
                    "task_qualified_id": serializers.CharField(required=False),
                    "task_name": serializers.CharField(required=False),
                    "project": serializers.UUIDField(required=False),
                    "started_at": serializers.DateTimeField(required=False),
                    "elapsed_seconds": serializers.IntegerField(required=False),
                    "note": serializers.CharField(required=False, allow_blank=True),
                    "stale": serializers.BooleanField(required=False),
                },
            )
        }
    )
    def get(self, request: Request) -> Response:
        user = cast("_User", request.user)
        timer = (
            ActiveTimer.objects.filter(user=user).select_related("task", "task__project").first()
        )
        if timer is None:
            return Response({"active": False})
        data = {"active": True, **ActiveTimerSerializer(timer).data}
        return Response(data)


class MeTimerStartView(IdempotencyMixin, APIView):
    """``POST /api/v1/me/timer/start`` — start (or restart) the caller's timer (ADR-0185 §4).

    Second-start: if a timer is already running it is atomically stopped and logged, and
    that finalized entry rides back in ``finalized_entry`` for the undo toast. The task
    is resolved membership-scoped (404 for cross-project) and gated by ``can_log_time``
    (403 for a Viewer).

    Carries ``IsProjectNotArchived`` alongside ``CanLogTime`` (#4318) — starting a timer
    is a write like any other, so the **new** task's project being archived answers 403
    exactly as it does on the other write paths. This says nothing about the *prior*
    running timer a second-start may finalize: that timer's own project is re-checked
    inside ``services.start_timer`` (discard rather than finalize if it is no longer
    writable), because it belongs to a different project than the one this permission
    class is resolving against here.
    """

    permission_classes = [IsAuthenticated, CanLogTime, IsProjectNotArchived]

    @extend_schema(
        request=TimerStartSerializer,
        responses={
            201: inline_serializer(
                name="MeTimerStartResponse",
                fields={
                    "active_timer": ActiveTimerSerializer(),
                    # Non-null only on a second-start, where the prior timer is
                    # atomically stopped and logged (see class docstring).
                    "finalized_entry": TimeEntrySerializer(allow_null=True, required=False),
                },
            ),
            403: OpenApiTypes.OBJECT,
        },
    )
    def post(self, request: Request) -> Response:
        body = TimerStartSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        task = _member_task_or_404(request, body.validated_data["task"])
        self.check_object_permissions(request, task)
        # A phase carries no logged time (ADR-0293); reject starting a timer on one
        # up front so the timer-stop path can never create a phase entry that would
        # bypass TimeEntrySerializer. Same stable code as the manual-entry lock.
        from trueppm_api.apps.projects.models import task_is_phase

        if task_is_phase(task):
            # An object, not a bare message: a top-level array has no place for ``code``.
            raise ValidationError(
                {
                    "detail": ErrorDetail(
                        "Time cannot be logged against a phase — it rolls up the logged "
                        "time of its child tasks. Log against a leaf task instead.",
                        code="time_log_on_phase",
                    )
                }
            )
        timer, finalized = services.start_timer(
            user=cast("_User", request.user),
            task=task,
            note=body.validated_data.get("note", ""),
            author=author_from_request(request),
        )
        return Response(
            {
                "active_timer": ActiveTimerSerializer(timer).data,
                "finalized_entry": (
                    TimeEntrySerializer(finalized, context={"request": request}).data
                    if finalized is not None
                    else None
                ),
            },
            status=status.HTTP_201_CREATED,
        )


class MeTimerStopView(IdempotencyMixin, APIView):
    """``POST /api/v1/me/timer/stop`` — finalize the caller's running timer (ADR-0185 §4).

    Returns the created ``TimeEntry`` (``source="timer"``). Naturally idempotent without a
    key — a second stop finds no timer and returns ``409`` rather than a 500 or a
    double-log — and carries :class:`IdempotencyMixin` (matching ``MeTimerStartView``) so a
    keyed retry replays the original ``201`` instead of racing into that 409.

    **No object to resolve a project from at this layer (#4318).** Unlike
    ``MeTimeEntryDetailView``, the request carries no id — the running timer, and
    therefore its task and project, is only known once ``services.stop_timer``
    looks it up. The archived-project and live-Member+ re-checks accordingly live
    *inside* ``stop_timer`` itself (``timetracking/services.py``), not on
    ``permission_classes`` here.

    **Never a 403 from either re-check (#4318 round 2).** An earlier version of
    ``stop_timer`` raised ``PermissionDenied`` when a timer's project was archived
    or access had lapsed — which left the ``ActiveTimer`` row in place and made
    that timer permanently un-stoppable (every retry re-hit the same 403, and the
    web client restores the timer into its cache on any non-409 error). Both
    checks now **discard** the timer and return ``None``, so this view answers the
    same ``409`` ("no timer to stop") it already answers for a timer that was
    stopped from another device — a state the client already clears silently with
    no error toast. In practice a revoked or demoted member's ``ActiveTimer`` row
    is usually already gone by the time this runs regardless — the
    ``ProjectMembership`` revocation hook (``access/signals.py``) discards it
    immediately — so an archived project (which does not evict membership, and so
    never fires that hook) is the common way to actually reach this discard.
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(
        responses={
            201: TimeEntrySerializer,
            409: OpenApiTypes.OBJECT,
        }
    )
    def post(self, request: Request) -> Response:
        entry = services.stop_timer(
            user=cast("_User", request.user), author=author_from_request(request)
        )
        if entry == services.TIMER_DISCARDED_APPROVED_WEEK:
            # Still 409, so the client clears its timer exactly as for "no timer" —
            # the row is gone — but the message says the time was not logged and why.
            return Response(
                {
                    "detail": (
                        "The timer's week is approved and read-only, so its time was "
                        "not logged. The timer was discarded."
                    ),
                    "code": TimesheetWeekLocked.default_code,
                },
                status=status.HTTP_409_CONFLICT,
            )
        if not isinstance(entry, TimeEntry):
            return Response({"detail": "No active timer to stop."}, status=status.HTTP_409_CONFLICT)
        return Response(
            TimeEntrySerializer(entry, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )
