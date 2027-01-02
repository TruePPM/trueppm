"""What a reviewer sees of their direct reports' weeks: planned beside logged (ADR-1810 §8).

One read for the list and its export, so the two cannot disagree. Two rules hold in it:

- **A draft carries nothing but its status.** Its figures are not computed at all.
- **A project the reviewer cannot open has no name here.** All of them are added into one
  "other projects" line, which does not say how many there are.

Time read from Jira (ADR-1813) is a figure of its own and never part of the logged one. It is
always what the person submitted. Issues that stand for no task are one line of hours: the
reviewer may not have access to them in Jira, so not even the key is given.

Planned hours come from the scheduling side (:func:`planned_hours_by_week`) and are never
worked out here. The number of queries does not depend on how many people, weeks or
projects are asked for.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import TYPE_CHECKING, Any
from uuid import UUID

from django.contrib.auth import get_user_model
from django.db.models import Sum

from trueppm_api.apps.access.models import ProjectMembership
from trueppm_api.apps.projects.models import Project
from trueppm_api.apps.projects.utilization import booking_project_ids, planned_hours_by_week
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.timetracking.changes import reviewer_visible
from trueppm_api.apps.timetracking.external_time import (
    report_double_counts,
    report_minutes,
    submitted_rows,
)
from trueppm_api.apps.timetracking.models import (
    COSTED_CATEGORIES,
    TimeEntry,
    TimeEntryCategory,
    TimesheetStatus,
    TimesheetSubmission,
    week_monday,
)

if TYPE_CHECKING:
    from django.contrib.auth.models import User as _User

#: The kinds of line in a week's split. An open list: clients must accept a new one.
KIND_PROJECT = "project"
KIND_OTHER_PROJECTS = "other_projects"
KIND_NON_PROJECT = "non_project"
#: Time in another system on issues that stand for no task here.
KIND_EXTERNAL_UNMATCHED = "external_unmatched"
_KIND_ORDER = (KIND_PROJECT, KIND_OTHER_PROJECTS, KIND_NON_PROJECT, KIND_EXTERNAL_UNMATCHED)


@dataclass
class WeekLine:
    """One line of a week's split: a project the reviewer can open, or a lump of the rest."""

    kind: str
    project_id: UUID | None = None
    name: str | None = None
    #: ``None`` when the person has no linked resource, so nothing could be planned.
    planned_minutes: int | None = None
    logged_minutes: int = 0
    external_minutes: int = 0
    #: A task and day on this line has time both here and in the other system.
    may_double_count: bool = False


#: A week's lines while they are added up, by kind and named project.
_Lines = dict[tuple[str, UUID | None], WeekLine]


@dataclass
class ReportWeek:
    """One person's week as their reviewer may see it. ``submission`` is None for a draft."""

    user: _User
    week_start: date
    submission: TimesheetSubmission | None
    planned_minutes: int | None = None
    planned_includes_estimate: bool = False
    lines: list[WeekLine] = field(default_factory=list)

    @property
    def status(self) -> str:
        return TimesheetStatus.DRAFT if self.submission is None else self.submission.status

    @property
    def logged_minutes(self) -> int:
        return sum(line.logged_minutes for line in self.lines)

    @property
    def external_minutes(self) -> int:
        return sum(line.external_minutes for line in self.lines)

    @property
    def may_double_count(self) -> bool:
        return any(line.may_double_count for line in self.lines)


def openable_project_ids(reviewer: Any) -> set[UUID]:
    """The live projects ``reviewer`` is a member of: the only ones named to them."""
    return set(
        ProjectMembership.objects.filter(
            user=reviewer, is_deleted=False, project__is_deleted=False
        ).values_list("project_id", flat=True)
    )


def report_weeks(reviewer: _User, mondays: Sequence[date]) -> list[ReportWeek]:
    """Every week in ``mondays`` for everyone who reports to ``reviewer`` today.

    Ordered by username, then week. ``mondays`` must be consecutive weeks. The reporting
    line is read now, so a former manager gets an empty list for past weeks too.
    """
    people = list(
        get_user_model()
        .objects.filter(reporting_line__manager=reviewer)
        .exclude(pk=reviewer.pk)
        .order_by("username")
    )
    shown = {
        (sub.user_id, sub.week_start): sub
        for sub in TimesheetSubmission.objects.filter(
            user_id__in=[u.pk for u in people], week_start__in=mondays
        )
        if reviewer_visible(sub)
    }
    weeks = [ReportWeek(u, monday, shown.get((u.pk, monday))) for u in people for monday in mondays]
    if shown:
        _fill(reviewer, mondays, [week for week in weeks if week.submission is not None])
    return weeks


def _fill(reviewer: _User, mondays: Sequence[date], weeks: list[ReportWeek]) -> None:
    """Put the figures on ``weeks``, which are all ones the reviewer may see."""
    user_ids = {week.user.pk for week in weeks}
    logged = _logged_minutes(user_ids, mondays)
    planned, planned_for, estimated = _planned_minutes(user_ids, mondays)
    external: dict[tuple[int, date], dict[UUID | None, int]] = defaultdict(dict)
    for (user_id, outside_id, monday), minutes in report_minutes(
        user_ids=user_ids, week_starts=mondays
    ).items():
        external[user_id, monday][outside_id] = minutes
    doubled = report_double_counts(user_ids=user_ids, week_starts=mondays)
    names = dict(
        Project.objects.filter(pk__in=openable_project_ids(reviewer)).values_list("pk", "name")
    )
    for week in weeks:
        key = (week.user.pk, week.week_start)
        has_plan = week.user.pk in planned_for
        lines: _Lines = {}
        for project_id, minutes in logged.get(key, {}).items():
            _line(lines, project_id, names, has_plan).logged_minutes += minutes
        for outside_id, minutes in external.get(key, {}).items():
            line = _line(lines, outside_id, names, has_plan, KIND_EXTERNAL_UNMATCHED)
            line.external_minutes += minutes
            line.may_double_count |= (week.user.pk, outside_id, week.week_start) in doubled
        for planned_id, minutes in planned.get(key, {}).items():
            line = _line(lines, planned_id, names, has_plan)
            line.planned_minutes = (line.planned_minutes or 0) + minutes
        week.lines = sorted(
            lines.values(), key=lambda ln: (_KIND_ORDER.index(ln.kind), (ln.name or "").lower())
        )
        if has_plan:
            week.planned_minutes = sum(ln.planned_minutes or 0 for ln in week.lines)
            week.planned_includes_estimate = key in estimated


def _line(
    lines: _Lines,
    project_id: UUID | None,
    names: dict[UUID, str],
    has_plan: bool,
    without_project: str = KIND_NON_PROJECT,
) -> WeekLine:
    """The line ``project_id`` counts on: its own only if ``names`` may name it."""
    if project_id is None:
        line = WeekLine(without_project)
    elif project_id in names:
        line = WeekLine(KIND_PROJECT, project_id, names[project_id])
    else:
        line = WeekLine(KIND_OTHER_PROJECTS)
    line.planned_minutes = 0 if has_plan else None
    return lines.setdefault((line.kind, line.project_id), line)


def _logged_minutes(
    user_ids: set[int], mondays: Sequence[date]
) -> dict[tuple[int, date], dict[UUID | None, int]]:
    """Minutes per person-week and project; ``None`` holds time that is not project work.

    Paid time off logged on a task is not project work (ADR-1495 §4), so it goes under
    ``None`` with the time that has no task and never counts against a project's plan.
    """
    out: dict[tuple[int, date], dict[UUID | None, int]] = defaultdict(lambda: defaultdict(int))
    rows = (
        TimeEntry.objects.filter(
            user_id__in=user_ids,
            is_deleted=False,
            # engine-boundary-ok: calendar bookkeeping, not schedule math
            entry_date__range=(mondays[0], mondays[-1] + timedelta(days=6)),
        )
        .order_by()
        .values("user_id", "entry_date", "category", "task__project_id")
        .annotate(total=Sum("minutes"))
        .values_list("user_id", "entry_date", "category", "task__project_id", "total")
    )
    for user_id, day, category, project_id, total in rows:
        project = project_id if category == TimeEntryCategory.TASK else None
        out[user_id, week_monday(day)][project] += total
    return out


def _planned_minutes(
    user_ids: set[int], mondays: Sequence[date]
) -> tuple[dict[tuple[int, date], dict[UUID, int]], set[int], set[tuple[int, date]]]:
    """Planned minutes per person-week and project, who has a plan, and which are estimates.

    Every project is included, whoever may open it: :func:`_fill` decides what is named.
    """
    users = dict(
        Resource.objects.filter(is_deleted=False, user_id__in=user_ids).values_list("pk", "user_id")
    )
    out: dict[tuple[int, date], dict[UUID, int]] = defaultdict(lambda: defaultdict(int))
    estimated: set[tuple[int, date]] = set()
    if users:
        # engine-boundary-ok: calendar bookkeeping, not schedule math
        spans = [(monday, monday + timedelta(days=6)) for monday in mondays]
        project_ids = booking_project_ids(users, spans[0][0], spans[-1][1])
        by_id = {str(pk): user_id for pk, user_id in users.items()}
        for (rid, pid, monday), booked in planned_hours_by_week(project_ids, spans, users).items():
            user_id = by_id[rid]
            assert user_id is not None  # the query above asked for these users
            out[user_id, monday][UUID(pid)] += round(booked.hours * 60)
            if booked.includes_estimate:
                estimated.add((user_id, monday))
    return out, {user_id for user_id in users.values() if user_id is not None}, estimated


def external_week_rows(
    submission: TimesheetSubmission, entries: Iterable[TimeEntry], visible: Collection[UUID]
) -> list[dict[str, Any]]:
    """The time from another system in one submitted week, as its reviewer may see it.

    One row per day and task. Time on projects outside ``visible`` is added into one
    restricted row a day, and time on unmatched issues into another, so that neither says
    how many there are.
    """
    logged = {
        (entry.task_id, entry.entry_date)
        for entry in entries
        if entry.task_id is not None and entry.category in COSTED_CATEGORIES
    }
    rows: dict[tuple[Any, ...], dict[str, Any]] = {}
    for item in submitted_rows(submission):
        restricted = item.project is not None and item.project.pk not in visible
        project = None if restricted else item.project
        # A task that has moved to a closed project since is not named by the one it left.
        task = item.task
        if project is None or (task is not None and task.project_id not in visible):
            task = None
        day = item.entry_date
        row = rows.setdefault(
            (item.source, day, restricted, project and project.pk, task and task.pk),
            {
                "source": item.source,
                "entry_date": day.isoformat(),
                "minutes": 0,
                "restricted": restricted,
                "task": str(task.pk) if task else None,
                "task_name": task.name if task else None,
                "project": str(project.pk) if project else None,
                "project_name": project.name if project else None,
                "may_double_count": False,
            },
        )
        row["minutes"] += item.minutes
        if item.task is not None and (item.task.pk, day) in logged:
            row["may_double_count"] = True
    return list(rows.values())
