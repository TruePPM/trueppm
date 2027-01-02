"""Time a person logged in another system, kept as a read-only copy (ADR-1813).

The boundary between the worker that reads the other system (``apps/integrations``,
the higher layer) and the tables that hold the copy. The worker hands over rows that
are already the person's own, cleaned and in the person's time zone; everything that
depends on a timesheet week is decided on this side.

**What a week reads.** A submitted or approved week reads the copy taken when it was
submitted; any other week reads the live one. That is what keeps approved hours where they
were, whatever happens in the other system. Submitting takes the copy in the submit's own
transaction, and the digest an approval is checked against covers it.

**Lock order** is the connection, then the submissions, then the state. Submitting holds
its submission when it locks the state, so a read locks the weeks it may flag first.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any, TypeVar
from uuid import UUID
from zoneinfo import ZoneInfo

from django.db.models import Exists, OuterRef, Sum
from django.utils import timezone
from rest_framework.exceptions import PermissionDenied

from trueppm_api.apps.access.models import ProjectMembership
from trueppm_api.apps.projects.models import Project, Task, format_qualified_task_ref
from trueppm_api.apps.timetracking.external_match import linked_projects, matched_tasks
from trueppm_api.apps.timetracking.external_time_models import (
    ExternalTimeEntry,
    ExternalTimeState,
    SubmittedExternalTime,
)
from trueppm_api.apps.timetracking.models import (
    COSTED_CATEGORIES,
    TimeEntry,
    TimeEntryCategory,
    TimeEntrySource,
    TimesheetStatus,
    TimesheetSubmission,
    week_monday,
)

#: The statuses of a read after which the copy is as fresh as that read.
_FRESH_STATUSES = frozenset({"ok", "partial"})

#: The weeks that read the copy taken at submit.
_FIXED_STATUSES = frozenset({TimesheetStatus.SUBMITTED, TimesheetStatus.APPROVED})

#: Most ``double_counted`` rows one answer carries.
DOUBLE_COUNTED_ROWS = 500

#: Minutes by issue key and day: what a week says, in the terms both systems share.
_Cells = Mapping[tuple[str, date], int]

_Row = TypeVar("_Row", ExternalTimeEntry, SubmittedExternalTime)


class EntryReadOnly(PermissionDenied):
    """A write to a row that comes from another system and can only be changed there."""

    default_code = "entry_read_only"

    def __init__(self) -> None:
        super().__init__(
            {
                "detail": "This time is logged in Jira. Change it there.",
                "code": self.default_code,
            },
            self.default_code,
        )


@dataclass(frozen=True)
class ExternalWorklog:
    """One worklog the person wrote in the other system.

    Attributes:
        external_id: The worklog's id there. Unique per person and source.
        issue_key: The issue it was logged on, such as ``MT-118``.
        title: The issue's title. Written by others, so untrusted even though control
            characters are gone and it is cut at 255 characters.
        url: Link to the issue, built from the connection's own address and the key.
        started_at: When the work started (aware). Its day is the day in the time zone
            passed to :func:`apply_span`.
        minutes: Minutes logged, above zero. One worklog can be longer than a day.
    """

    external_id: str
    issue_key: str
    title: str
    url: str
    started_at: datetime
    minutes: int


def apply_span(
    *,
    user_id: int,
    source: str,
    account_ref: str,
    time_zone: str,
    start: date,
    end: date,
    rows: Sequence[ExternalWorklog],
    complete: bool,
) -> None:
    """Store what was read for the days ``start`` to ``end``, both included.

    The caller holds a transaction and a lock on the connection.

    Args:
        user_id: The person the connection belongs to.
        source: The source key, ``"jira"``.
        account_ref: The account in the other system the rows belong to. If it is not
            the stored one, the whole copy is cleared before anything is written.
        time_zone: IANA name of the zone that decides a row's day.
        start: First day read.
        end: Last day read.
        rows: The person's worklogs in those days.
        complete: Whether ``rows`` is all of them. Only then may a stored row of these
            days that is missing from ``rows`` be removed.
    """
    weeks = _weeks(start, end)
    # Locked before the state: see the lock order above. Only weeks that may be flagged.
    approved = list(
        TimesheetSubmission.objects.select_for_update()
        .filter(
            user_id=user_id,
            week_start__in=weeks,
            status=TimesheetStatus.APPROVED,
            external_as_of__isnull=False,
            external_change_notified_at__isnull=True,
        )
        .order_by("week_start")
    )
    state = _locked_state(user_id, source)
    if state is None or state.enabled_at is None:
        # Turned off. What was read must not come back.
        return
    now = timezone.now()
    if state.account_ref != account_ref:
        if state.account_ref:
            _clear(state)
            state.enabled_at = now
        state.account_ref = account_ref
    state.time_zone = time_zone
    state.save()

    zone = ZoneInfo(time_zone)
    found = {row.external_id: row for row in rows}
    ExternalTimeEntry.objects.bulk_create(
        [
            ExternalTimeEntry(
                user_id=user_id,
                source=source,
                external_id=row.external_id,
                issue_key=row.issue_key,
                title=row.title,
                url=row.url,
                started_at=row.started_at,
                entry_date=row.started_at.astimezone(zone).date(),
                minutes=row.minutes,
                fetched_at=now,
            )
            for row in found.values()
        ],
        update_conflicts=True,
        unique_fields=["user", "source", "external_id"],
        # Not ``task``: what an issue is matched to is not something the source says. See
        # :func:`_rematch`.
        update_fields=[
            "issue_key",
            "title",
            "url",
            "started_at",
            "entry_date",
            "minutes",
            "fetched_at",
        ],
    )
    if complete:
        ExternalTimeEntry.objects.filter(
            user_id=user_id, source=source, entry_date__range=(start, end)
        ).exclude(external_id__in=found).delete()
    _rematch(state)
    _tell_about(approved, state)


def set_reading(*, user_id: int, source: str, enabled: bool) -> None:
    """Turn reading on or off. Off also deletes the live copy.

    The caller holds a transaction, so the switch and the deletion commit together.
    Turning it off when it was never on does nothing. Off followed by on in one
    transaction is how a connection that now points at another account is cleared.
    """
    if enabled:
        ExternalTimeState.objects.get_or_create(user_id=user_id, source=source)
    state = _locked_state(user_id, source)
    if state is None:
        return
    if enabled:
        if state.enabled_at is None:
            state.enabled_at = timezone.now()
            state.save(update_fields=["enabled_at"])
        return
    _clear(state)
    state.enabled_at = None
    state.account_ref = ""
    state.time_zone = ""
    state.save()


def record_status(*, user_id: int, source: str, status: str, skipped: int = 0) -> None:
    """Record how the last read ended.

    Args:
        user_id: The person the connection belongs to.
        source: The source key.
        status: One of ``ok``, ``partial``, ``rate_limited``, ``auth_failed``,
            ``unavailable`` and ``tracking_off``. Only the first two mean that the copy
            is as fresh as this read.
        skipped: Issues whose time could not be read.
    """
    state = _locked_state(user_id, source)
    if state is None or state.enabled_at is None:
        return
    state.status = status
    state.skipped_issues = skipped
    if status in _FRESH_STATUSES:
        state.as_of = timezone.now()
    state.save(update_fields=["status", "skipped_issues", "as_of"])


def read_since(*, user_id: int, source: str, moment: datetime) -> bool:
    """Whether the live copy was read after ``moment`` and that read is the latest word.

    False after a read that failed, even if an older one was recent, so that the next pull
    reads again and replaces the failed status.
    """
    return ExternalTimeState.objects.filter(
        user_id=user_id, source=source, as_of__gt=moment, status__in=_FRESH_STATUSES
    ).exists()


def _locked_state(user_id: int, source: str) -> ExternalTimeState | None:
    return (
        ExternalTimeState.objects.select_for_update().filter(user_id=user_id, source=source).first()
    )


def _clear(state: ExternalTimeState) -> None:
    """Delete the live copy and everything said about its freshness. Does not save ``state``.

    ``matched_projects`` stays, so that the same worklogs read again later are still kept
    from agents (:func:`_agent_filter`).
    """
    ExternalTimeEntry.objects.filter(user_id=state.user_id, source=state.source).delete()
    state.as_of = None
    state.status = ""
    state.skipped_issues = 0


def _rematch(state: ExternalTimeState) -> None:
    """Match the whole live copy to tasks again. Called with ``state`` locked.

    Every row and not only the ones just read: a link, or the person's access to a project,
    can change while the worklog stays as it is.
    """
    rows = list(
        ExternalTimeEntry.objects.filter(user_id=state.user_id, source=state.source).only(
            "issue_key", "task_id", "matched_project_id"
        )
    )
    tasks = matched_tasks(
        user_id=state.user_id, source=state.source, keys={row.issue_key for row in rows}
    )
    changed = []
    for row in rows:
        # A row that loses its match keeps the project it had: see :func:`_agent_filter`.
        task_id, project_id = tasks.get(row.issue_key, (None, row.matched_project_id))
        if (row.task_id, row.matched_project_id) != (task_id, project_id):
            row.task_id, row.matched_project_id = task_id, project_id
            changed.append(row)
    if changed:
        ExternalTimeEntry.objects.bulk_update(
            changed, ["task", "matched_project_id"], batch_size=500
        )
    _remember_projects(state, rows)


def _remember_projects(state: ExternalTimeState, rows: Iterable[ExternalTimeEntry]) -> None:
    """Note on ``state`` which project each issue was last matched to.

    A match replaces what was known. Without one the issue keeps every project known for it,
    those of its rows included: a worklog moved to another issue brings its project along.
    """
    matched: dict[str, set[str]] = defaultdict(set)
    unmatched: dict[str, set[str]] = defaultdict(set)
    for row in rows:
        if row.matched_project_id is not None:
            into = matched if row.task_id is not None else unmatched
            into[row.issue_key].add(str(row.matched_project_id))
    known = dict(state.matched_projects)
    for key, projects in unmatched.items():
        known[key] = sorted(projects.union(known.get(key, [])))
    known.update({key: sorted(projects) for key, projects in matched.items()})
    if known != state.matched_projects:
        state.matched_projects = known
        state.save(update_fields=["matched_projects"])


def _weeks(start: date, end: date) -> list[date]:
    """The Mondays of the weeks that ``start`` to ``end`` touch."""
    first = week_monday(start)
    # engine-boundary-ok: calendar bookkeeping, not schedule math
    return [first + timedelta(days=n) for n in range(0, (end - first).days + 1, 7)]


def _week_end(monday: date) -> date:
    # A caller may name any last day, and the final week of the year 9999 has no Sunday.
    return monday + timedelta(days=min(6, (date.max - monday).days))  # engine-boundary-ok: calendar


# --- submitting and approving -----------------------------------------------------


def copy_for_submission(submission: TimesheetSubmission) -> None:
    """Replace the week's submitted copy with what the live one says now.

    Called with the submission locked, before its digest is taken. Sets ``external_as_of``
    and leaves saving it to the caller. Issues are matched to tasks again first, because the
    copy keeps whatever the match is now. With reading off the copy becomes empty: submitting
    again submits what the person sees, and they no longer see those hours.
    """
    drop_submitted_copy(submission)
    state = _locked_state(submission.user_id, TimeEntrySource.JIRA)
    if state is None or state.enabled_at is None:
        return
    # Before the first read the copy is empty, which is as true as of the moment it was
    # turned on. Hours that arrive later then count as a difference.
    submission.external_as_of = state.as_of or state.enabled_at
    _rematch(state)
    week = (submission.week_start, _week_end(submission.week_start))
    copies: dict[tuple[str, date], SubmittedExternalTime] = {}
    for row in ExternalTimeEntry.objects.filter(
        user_id=submission.user_id, source=state.source, entry_date__range=week
    ).select_related("task"):
        copy = copies.setdefault(
            (row.issue_key, row.entry_date),
            SubmittedExternalTime(
                submission=submission,
                source=row.source,
                issue_key=row.issue_key,
                entry_date=row.entry_date,
                minutes=0,
                task=row.task,
                project_id=row.task.project_id if row.task is not None else None,
            ),
        )
        copy.minutes += row.minutes
        copy.matched_project_id = copy.matched_project_id or row.matched_project_id
    SubmittedExternalTime.objects.bulk_create(copies.values())


def drop_submitted_copy(submission: TimesheetSubmission) -> None:
    """Forget the week's submitted copy, as withdrawing does. Does not save ``submission``."""
    SubmittedExternalTime.objects.filter(submission=submission).delete()
    submission.external_as_of = None
    submission.external_change_notified_at = None


def submitted_digest_lines(user_id: Any, week_start: date) -> list[str]:
    """The submitted copy as lines for the week's digest; none for a week without one.

    The task is left out: it is cleared when a task is deleted, which changes no hours.
    """
    return [
        f"{source}|{key}|{day}|{minutes}"
        for source, key, day, minutes in SubmittedExternalTime.objects.filter(
            submission__user_id=user_id, submission__week_start=week_start
        )
        .order_by("source", "issue_key", "entry_date")
        .values_list("source", "issue_key", "entry_date", "minutes")
    ]


def tell_if_changed(submission: TimesheetSubmission) -> None:
    """Tell the person if Jira already differs from a week that is being approved.

    Called with the submission locked. While it was only submitted the week itself said so;
    the Inbox item is for approved weeks, and the next read may be far away or never come.
    """
    state = ExternalTimeState.objects.filter(
        user_id=submission.user_id, source=TimeEntrySource.JIRA
    ).first()
    if state is not None:
        _tell_about([submission], state)


def _comparable(submission: TimesheetSubmission, state: ExternalTimeState) -> bool:
    """Whether the live copy can say if this week changed in the source.

    Not when it was submitted without that time, and not when the copy was started anew
    since: then an empty copy would look like deleted hours.
    """
    return (
        submission.status in _FIXED_STATUSES
        and submission.external_as_of is not None
        and state.enabled_at is not None
        and submission.external_as_of >= state.enabled_at
    )


def _cells(rows: Iterable[ExternalTimeEntry | SubmittedExternalTime]) -> _Cells:
    cells: dict[tuple[str, date], int] = defaultdict(int)
    for row in rows:
        cells[row.issue_key, row.entry_date] += row.minutes
    return cells


def _by_week(rows: Iterable[_Row]) -> dict[date, list[_Row]]:
    weeks: dict[date, list[_Row]] = defaultdict(list)
    for row in rows:
        weeks[week_monday(row.entry_date)].append(row)
    return weeks


def _tell_about(submissions: Sequence[TimesheetSubmission], state: ExternalTimeState) -> None:
    """Put one item in the Inbox for each of these locked weeks that no longer matches."""
    from trueppm_api.apps.timetracking.review import notify_external_change

    weeks = [sub for sub in submissions if _comparable(sub, state)]
    if not weeks:
        return
    days = (weeks[0].week_start, _week_end(weeks[-1].week_start))
    live = _by_week(
        ExternalTimeEntry.objects.filter(
            user_id=state.user_id, source=state.source, entry_date__range=days
        )
    )
    fixed = _by_week(
        SubmittedExternalTime.objects.filter(submission__in=weeks, source=state.source)
    )
    for sub in weeks:
        if _cells(live[sub.week_start]) != _cells(fixed[sub.week_start]):
            sub.external_change_notified_at = timezone.now()
            sub.save(update_fields=["external_change_notified_at"])
            notify_external_change(sub)


def report_minutes(
    *, user_ids: Collection[int], week_starts: Collection[date]
) -> Mapping[tuple[int, UUID | None, date], int]:
    """Submitted minutes by person, project and week, for a reviewer.

    Only what was submitted: never the live copy, and nothing for a draft week. The project
    is ``None`` for hours on no matched task. One query whatever the number of people and
    weeks. Who may see which project is the caller's to decide.
    """
    rows = (
        SubmittedExternalTime.objects.filter(
            submission__user_id__in=user_ids, submission__week_start__in=week_starts
        )
        .exclude(submission__status=TimesheetStatus.DRAFT)
        .values_list("submission__user_id", "project_id", "submission__week_start")
        .annotate(total=Sum("minutes"))
        .order_by()
    )
    return {(user, project, week): total for user, project, week, total in rows}


def report_double_counts(
    *, user_ids: Collection[int], week_starts: Collection[date]
) -> set[tuple[int, UUID | None, date]]:
    """The keys of :func:`report_minutes` that may count the same work twice.

    Those with a task and day that also has project time logged here. One query.
    """
    logged_here = TimeEntry.objects.filter(
        user_id=OuterRef("submission__user_id"),
        task_id=OuterRef("task_id"),
        entry_date=OuterRef("entry_date"),
        category__in=COSTED_CATEGORIES,
        is_deleted=False,
    )
    return set(
        SubmittedExternalTime.objects.filter(
            Exists(logged_here),
            submission__user_id__in=user_ids,
            submission__week_start__in=week_starts,
        )
        .exclude(submission__status=TimesheetStatus.DRAFT)
        .order_by()
        .values_list("submission__user_id", "project_id", "submission__week_start")
        .distinct()
    )


@dataclass(frozen=True)
class SubmittedRow:
    """A submitted week's time on one task and day, without the issue it was logged on.

    The reviewer may not have access to the issue, so its key does not leave this module.
    ``project`` is null when no task was matched; ``task`` also when it was deleted since.
    """

    source: str
    entry_date: date
    minutes: int
    task: Task | None
    project: Project | None


def submitted_rows(submission: TimesheetSubmission) -> list[SubmittedRow]:
    """What a submitted week holds from the other system, by day. One query."""
    return [
        SubmittedRow(row.source, row.entry_date, row.minutes, row.task, row.project)
        for row in SubmittedExternalTime.objects.filter(submission=submission)
        .select_related("task", "project")
        .order_by("entry_date", "project__name", "task__name", "id")
    ]


# --- the person's own week --------------------------------------------------------


def is_external_row(user_id: int, row_id: Any) -> bool:
    """Whether ``row_id`` is a read-only row of this person's, from either copy."""
    return (
        ExternalTimeEntry.objects.filter(user_id=user_id, pk=row_id).exists()
        or SubmittedExternalTime.objects.filter(submission__user_id=user_id, pk=row_id).exists()
    )


@dataclass(frozen=True)
class ExternalRow:
    """One read-only row of the week, from whichever copy that week reads.

    ``task`` is null when the issue is matched to none, or to one the person can no longer
    open: the hours are still theirs, the task's name is not.
    """

    id: UUID
    issue_key: str
    title: str
    url: str
    entry_date: date
    minutes: int
    task: Task | None
    at: datetime

    @property
    def cell(self) -> str:
        """The row's key in ``totals.by_cell``."""
        row = self.task.pk if self.task is not None else f"{TimeEntrySource.JIRA}:{self.issue_key}"
        return f"{row}|{self.entry_date.isoformat()}"

    def payload(self, *, withhold_title: bool) -> dict[str, Any]:
        """The row in the shape of the weekly read's entries.

        ``withhold_title`` for an agent token: the title is text other people wrote, and an
        agent may take it for an instruction (ADR-1813 §4).
        """
        task = self.task
        return {
            "id": str(self.id),
            "task": str(task.pk) if task else None,
            "task_short_id": task.short_id if task else None,
            "task_qualified_id": format_qualified_task_ref(task) if task else None,
            "task_name": task.name if task else None,
            "project": str(task.project_id) if task else None,
            "project_code": task.project.code if task else None,
            "project_name": task.project.name if task else None,
            "minutes": self.minutes,
            "entry_date": self.entry_date.isoformat(),
            "note": "",
            "source": TimeEntrySource.JIRA.value,
            "category": TimeEntryCategory.TASK.value,
            "server_version": 0,
            "created_at": self.at.isoformat(),
            "edited_at": None,
            "written_by": None,
            "written_by_token_name": None,
            "original": None,
            "read_only": True,
            "external": {
                "key": self.issue_key,
                "title": "" if withhold_title else self.title,
                "title_withheld": withhold_title,
                "url": self.url,
            },
        }


@dataclass(frozen=True)
class ExternalWeek:
    """What the weekly read adds for someone who has, or had, time read from Jira."""

    state: ExternalTimeState
    rows: tuple[ExternalRow, ...]
    changed_since_submit: bool

    @property
    def minutes(self) -> int:
        return sum(row.minutes for row in self.rows)

    def today(self, fallback: date) -> date:
        """Today where these rows' days are counted: the zone of the Jira profile."""
        if not self.state.time_zone:
            return fallback
        return timezone.now().astimezone(ZoneInfo(self.state.time_zone)).date()

    def payload(self) -> dict[str, Any]:
        """The ``external`` object beside the results."""
        state = self.state
        return {
            "source": state.source,
            "enabled": state.enabled_at is not None,
            "status": state.status or None,
            "as_of": state.as_of.isoformat() if state.as_of else None,
            "skipped_issues": state.skipped_issues,
            "range_minutes": self.minutes,
            "changed_since_submit": self.changed_since_submit,
        }

    def double_counted(self, entries: Iterable[TimeEntry]) -> list[dict[str, Any]]:
        """Tasks and days with project time in both places.

        Two honest sessions look the same as one entered twice, so this is pointed out and
        never subtracted from a total.
        """
        outside: dict[tuple[UUID, date], int] = defaultdict(int)
        for row in self.rows:
            if row.task is not None:
                outside[row.task.pk, row.entry_date] += row.minutes
        inside: dict[tuple[UUID, date], list[TimeEntry]] = defaultdict(list)
        for entry in entries:
            if entry.task_id is not None and entry.category in COSTED_CATEGORIES:
                inside[entry.task_id, entry.entry_date].append(entry)
        return [
            {
                "task": str(task_id),
                "entry_date": day.isoformat(),
                "entries": [str(entry.pk) for entry in inside[task_id, day]],
                "entry_minutes": sum(entry.minutes for entry in inside[task_id, day]),
                "external_minutes": minutes,
            }
            for (task_id, day), minutes in sorted(outside.items(), key=lambda item: item[0][1])
            if (task_id, day) in inside
        ][:DOUBLE_COUNTED_ROWS]


def _projects_now(row: ExternalTimeEntry | SubmittedExternalTime) -> list[UUID]:
    """The projects a row is matched to: its task's, and the one it was submitted on."""
    on_task = row.task.project_id if row.task is not None else None
    submitted_on = row.project_id if isinstance(row, SubmittedExternalTime) else None
    return [project for project in (on_task, submitted_on) if project is not None]


def _last_matched(state: ExternalTimeState, keys: Collection[str]) -> list[tuple[str, UUID]]:
    """The projects these issues were last matched to for this person. One query.

    From both copies in any week, because a row read after the match was lost never had one,
    and from ``state``, which still knows after the live copy was cleared.
    """
    live = ExternalTimeEntry.objects.filter(
        user_id=state.user_id,
        source=state.source,
        issue_key__in=keys,
        matched_project_id__isnull=False,
    ).values_list("issue_key", "matched_project_id")
    fixed = SubmittedExternalTime.objects.filter(
        submission__user_id=state.user_id,
        source=state.source,
        issue_key__in=keys,
        matched_project_id__isnull=False,
    ).values_list("issue_key", "matched_project_id")
    remembered = [
        (key, UUID(project)) for key in keys for project in state.matched_projects.get(key, [])
    ]
    in_rows = [(key, project) for key, project in live.union(fixed) if project is not None]
    return in_rows + remembered


def _agent_filter(
    state: ExternalTimeState,
    rows: Sequence[ExternalTimeEntry | SubmittedExternalTime],
    visible_projects: Collection[UUID] | None,
) -> Callable[[ExternalTimeEntry | SubmittedExternalTime], bool]:
    """Which of ``rows`` an agent token may read. Three queries, whatever their number.

    Time on a project closed to agents must stay out after its row has lost the match, which
    happens when the person leaves the project or is made a Viewer, or when the task or the
    project is deleted. An unmatched row is therefore judged by its issue: by every project
    that links it, whatever the person's role there, and by every project it was last matched
    to for this person (:func:`_last_matched`), in any week and also before reading was
    turned off and on. A project that no longer exists counts as closed, because nothing is
    left to say that it was open.

    The limit: an issue that was never matched for this person is known only by its links. If
    the task or project that held them is permanently deleted, its time becomes readable.
    """
    keys = {row.issue_key for row in rows}
    known = linked_projects(source=state.source, keys=keys) + _last_matched(state, keys)
    named = {project for _, project in known}
    named.update(project for row in rows for project in _projects_now(row))
    open_projects = set(Project.objects.filter(pk__in=named).values_list("pk", flat=True))
    if visible_projects is not None:
        open_projects &= set(visible_projects)
    closed_keys = {key for key, project in known if project not in open_projects}

    def readable(row: ExternalTimeEntry | SubmittedExternalTime) -> bool:
        now = _projects_now(row)
        if now:
            return open_projects.issuperset(now)
        return row.issue_key not in closed_keys

    return readable


def read_week(
    *,
    user_id: int,
    start: date,
    end: date,
    for_agent: bool,
    visible_projects: Collection[UUID] | None,
) -> ExternalWeek | None:
    """The person's own rows from ``start`` to ``end``, or ``None`` if they never had any.

    One query for someone who never turned reading on, and a fixed number for everyone else.

    Args:
        user_id: Whose time. Only ever the caller's own.
        start: First day.
        end: Last day.
        for_agent: Whether an agent token asks. Time on a project closed to agents is then
            left out of the rows, and so of every total (:func:`_agent_filter`).
        visible_projects: For an agent token, the projects open to agents, or ``None`` when
            no project is closed.
    """
    state = ExternalTimeState.objects.filter(user_id=user_id, source=TimeEntrySource.JIRA).first()
    if state is None:
        return None
    # Whole weeks, because a week is compared as a whole even when only a part is asked for.
    first, last = week_monday(start), _week_end(week_monday(end))
    submissions = {
        sub.week_start: sub
        for sub in TimesheetSubmission.objects.filter(
            user_id=user_id, week_start__range=(first, last), status__in=_FIXED_STATUSES
        )
    }
    live = list(
        ExternalTimeEntry.objects.filter(
            user_id=user_id, source=state.source, entry_date__range=(first, last)
        )
        .select_related("task", "task__project")
        .order_by("entry_date", "started_at", "id")
    )
    fixed = list(
        SubmittedExternalTime.objects.filter(
            submission__in=[sub.pk for sub in submissions.values()], source=state.source
        )
        .select_related("task", "task__project", "submission")
        .order_by("entry_date", "issue_key")
    )
    openable = set(
        ProjectMembership.objects.filter(
            user_id=user_id, is_deleted=False, project__is_deleted=False
        ).values_list("project_id", flat=True)
    )

    def everything(row: ExternalTimeEntry | SubmittedExternalTime) -> bool:
        return True

    readable = _agent_filter(state, [*live, *fixed], visible_projects) if for_agent else everything

    def shown(task: Task | None) -> Task | None:
        if task is None or task.is_deleted or task.project_id not in openable:
            return None
        return task

    # The submitted copy has no title. The person may still see it while the live one does.
    titles = {row.issue_key: (row.title, row.url) for row in live}
    rows: list[ExternalRow] = []
    for row in live:
        if week_monday(row.entry_date) in submissions or not start <= row.entry_date <= end:
            continue
        if not readable(row):
            continue
        rows.append(
            ExternalRow(
                id=row.pk,
                issue_key=row.issue_key,
                title=row.title,
                url=row.url,
                entry_date=row.entry_date,
                minutes=row.minutes,
                task=shown(row.task),
                at=row.started_at,
            )
        )
    for copy in fixed:
        if not start <= copy.entry_date <= end or not readable(copy):
            continue
        title, url = titles.get(copy.issue_key, ("", ""))
        rows.append(
            ExternalRow(
                id=copy.pk,
                issue_key=copy.issue_key,
                title=title,
                url=url,
                entry_date=copy.entry_date,
                minutes=copy.minutes,
                task=shown(copy.task),
                at=copy.submission.submitted_at,
            )
        )
    live_weeks, fixed_weeks = _by_week(live), _by_week(fixed)
    return ExternalWeek(
        state=state,
        rows=tuple(sorted(rows, key=lambda row: row.entry_date)),
        changed_since_submit=any(
            _comparable(sub, state)
            and _cells(live_weeks.get(week, ())) != _cells(fixed_weeks.get(week, ()))
            for week, sub in submissions.items()
        ),
    )
