"""Who is writing a time entry, and who may read its history back (ADR-1810 §3, §4).

The history itself is written by ``TimeEntry.save()`` and the ``pre_delete`` receiver;
this module turns a request into the author those record, and builds the two reads: the
owner's (:func:`own_changes`) and the much narrower one of the person who reviews their
week (:func:`reviewer_week_changes`). Nobody else has one.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable, Sequence
from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

from django.db.models import Exists, Max, OuterRef, Q, QuerySet
from rest_framework.request import Request

from trueppm_api.apps.projects.mcp_settings import mcp_visible_project_ids
from trueppm_api.apps.projects.models import ApiToken, Project, Task, is_agent_token
from trueppm_api.apps.timetracking.models import (
    EntryAuthor,
    TimeEntryCategory,
    TimeEntryChange,
    TimeEntryWriter,
    TimesheetStatus,
    TimesheetSubmission,
    week_monday,
)
from trueppm_api.apps.timetracking.review import manager_id_for

if TYPE_CHECKING:
    from django.contrib.auth.models import User as _User


def author_from_request(request: Request) -> EntryAuthor:
    """The author of a write made by ``request``: the signed-in person, or their token.

    A token acts as its owner, so ``actor_id`` is the owner either way. The token's name
    is copied because the token can be renamed or removed after the write.
    """
    actor_id = request.user.pk
    if isinstance(request.auth, ApiToken):
        return EntryAuthor(
            written_by=TimeEntryWriter.TOKEN,
            actor_id=actor_id,
            token_id=request.auth.pk,
            token_name=request.auth.name,
        )
    return EntryAuthor(written_by=TimeEntryWriter.PERSON, actor_id=actor_id)


def own_changes(request: Request) -> QuerySet[TimeEntryChange]:
    """The steps of the caller's own entries that ``request`` may read, newest first.

    A person, and their own full-access token, get every step: it is their time, whatever
    became of the project. An agent token gets what #5668 lets it read of the entries
    themselves: time with no project, and time on a project its owner can still open and
    that is not closed to agents. A step outlives its project, so one whose project is gone
    is left out too: nothing is left to say whether that project was closed to agents.
    """
    user = cast("_User", request.user)
    steps = TimeEntryChange.objects.filter(owner_id=user.pk).order_by(
        "-created_at", "-entry_version", "id"
    )
    if not is_agent_token(request.auth):
        return steps
    readable = Project.objects.filter(
        is_deleted=False,
        memberships__user=user,
        memberships__is_deleted=False,
    )
    visible = mcp_visible_project_ids(request)
    if visible is not None:
        readable = readable.filter(pk__in=visible)
        # Marks the audit row as a consent-scoped read (ADR-0678 T8).
        request._mcp_scope_filtered = True  # type: ignore[attr-defined]
    # ``task_id`` and not ``project_id`` decides "no project": a step that has a task but
    # no recorded project must not pass as personal time.
    return steps.filter(Q(task_id__isnull=True) | Q(project_id__in=readable.values("pk")))


#: A history step that was, on either side, not project work.
_PERSONAL_STEP = ~Q(old_category=TimeEntryCategory.TASK) | (
    Q(new_category__isnull=False) & ~Q(new_category=TimeEntryCategory.TASK)
)


def had_personal_step() -> Exists:
    """:func:`personal_entry_ids` as an annotation, for a ``TimeEntry`` queryset of any size."""
    return Exists(TimeEntryChange.objects.filter(_PERSONAL_STEP, entry_id=OuterRef("pk")))


def personal_entry_ids(entry_ids: Iterable[UUID]) -> set[UUID]:
    """Which of ``entry_ids`` have a history step that was not project work, in one query.

    Neither an agent nor anyone but the owner gets a note from these: not from the entry,
    and not from **any** of its steps. Judging by one category is not enough: a note written
    on paid time off is still there after the entry became project work, and the next edit
    then holds it as the old note of a step that is project work on both sides. An entry
    that never changed has no step, so a reader of entries also checks the category the
    entry has now.
    """
    return set(
        TimeEntryChange.objects.filter(_PERSONAL_STEP, entry_id__in=set(entry_ids))
        .values_list("entry_id", flat=True)
        .distinct()
    )


def first_submissions(owner_id: int, steps: Sequence[TimeEntryChange]) -> dict[date, datetime]:
    """When each week ``steps`` touch was first submitted, by its Monday, in one query."""
    weeks = {week_monday(day) for step in steps for day in (step.old_date, step.new_date) if day}
    return {
        week: first
        for week, first in TimesheetSubmission.objects.filter(
            user_id=owner_id, week_start__in=weeks, first_submitted_at__isnull=False
        ).values_list("week_start", "first_submitted_at")
        if first is not None
    }


def is_after_first_submit(step: TimeEntryChange, submissions: dict[date, datetime]) -> bool:
    """Whether ``step`` was made at or after the first submission of a week it touches."""
    firsts = (submissions.get(week_monday(day)) for day in (step.old_date, step.new_date) if day)
    return any(first is not None and step.created_at >= first for first in firsts)


def reviewer_visible(sub: TimesheetSubmission | None) -> bool:
    """Whether a reviewer may see this week at all: submitted, approved or returned."""
    return sub is not None and sub.status in (
        TimesheetStatus.SUBMITTED,
        TimesheetStatus.APPROVED,
        TimesheetStatus.RETURNED,
    )


def week_readers(owner_id: int, weeks: Collection[date]) -> dict[date, set[int]]:
    """Who may read each of these weeks of ``owner_id``'s right now, by its Monday.

    The person always, and their current manager once the week is theirs to review
    (:func:`reviewer_visible`). Asked when something is about to be sent, not remembered.
    """
    readers = {week: {owner_id} for week in weeks}
    manager_id = manager_id_for(owner_id)
    if manager_id is None or manager_id == owner_id:
        return readers
    for sub in TimesheetSubmission.objects.filter(user_id=owner_id, week_start__in=weeks):
        if reviewer_visible(sub):
            readers[sub.week_start].add(manager_id)
    return readers


def change_readers(change_id: UUID) -> set[int]:
    """Who may read this step of the history right now; nobody if there is no such step.

    The same rule as :func:`reviewer_week_changes`, for one step: a reviewer needs a week
    the step touches that they can see and that was first submitted before the change.
    """
    step = TimeEntryChange.objects.filter(pk=change_id).first()
    if step is None:
        return set()
    weeks = {week_monday(day) for day in (step.old_date, step.new_date) if day}
    submitted = first_submissions(step.owner_id, [step])
    open_weeks = [w for w in weeks if w in submitted and step.created_at >= submitted[w]]
    readers = {step.owner_id}
    return readers.union(*week_readers(step.owner_id, open_weeks).values())


def _touches_week(monday: date) -> Q:
    # engine-boundary-ok: calendar bookkeeping, not schedule math
    week = (monday, monday + timedelta(days=6))
    return Q(old_date__range=week) | Q(new_date__range=week)


def changed_after_submit(submissions: Collection[TimesheetSubmission]) -> set[int]:
    """Whose week has changes their reviewer can see, in one query.

    ``submissions`` are all for the same week. The same rule as
    :func:`reviewer_week_changes`, without reading the changes themselves.
    """
    first = {
        sub.user_id: sub.first_submitted_at
        for sub in submissions
        if reviewer_visible(sub) and sub.first_submitted_at is not None
    }
    if not first:
        return set()
    newest = (
        TimeEntryChange.objects.filter(
            _touches_week(next(iter(submissions)).week_start), owner_id__in=first
        )
        .order_by()
        .values("owner_id")
        .annotate(newest=Max("created_at"))
        .values_list("owner_id", "newest")
    )
    return {owner_id for owner_id, at in newest if at >= first[owner_id]}


def reviewer_week_changes(
    sub: TimesheetSubmission | None, openable: Collection[UUID]
) -> list[dict[str, Any]]:
    """The changes to a person's week that their reviewer may see, newest first.

    The only builder of the reviewer's view, for the page and for the export. The caller
    has checked the reporting line; ``openable`` is the projects the reviewer can open.

    - None while the week is a draft, and none from before it was **first** submitted.
      It is this week's own first submission that counts: an entry moved here from a week
      submitted earlier was still private to its owner until this one was.
    - A change that moved the entry between weeks shows only this week's side. What the
      entry says in the other week belongs to that week's review, if it ever has one.
    - Project, task and notes are left out for a project the reviewer cannot open, and
      notes for an entry that is or ever was not project work (:func:`personal_entry_ids`).
    """
    if sub is None or not reviewer_visible(sub) or sub.first_submitted_at is None:
        return []
    steps = list(
        TimeEntryChange.objects.filter(
            _touches_week(sub.week_start),
            owner_id=sub.user_id,
            created_at__gte=sub.first_submitted_at,
        ).order_by("-created_at", "-entry_version", "id")
    )
    if not steps:
        return []
    personal = personal_entry_ids(step.entry_id for step in steps)
    tasks = {
        pk: (name, project_id)
        for pk, name, project_id in Task.objects.filter(
            pk__in={step.task_id for step in steps if step.task_id}
        ).values_list("pk", "name", "project_id")
    }
    names = dict(
        Project.objects.filter(
            pk__in={step.project_id for step in steps if step.project_id} & set(openable)
        ).values_list("pk", "name")
    )

    def shown(step: TimeEntryChange) -> bool:
        if step.task_id is None:
            return True
        # Both the project it was on and, if the task has moved since, the one it is on now.
        task = tasks.get(step.task_id)
        return step.project_id in names and (task is None or task[1] in openable)

    rows = []
    for step in steps:
        restricted = not shown(step)
        no_notes = restricted or step.entry_id in personal
        in_old = week_monday(step.old_date) == sub.week_start
        in_new = step.new_date is not None and week_monday(step.new_date) == sub.week_start
        moved = None
        if step.new_date is not None and in_old != in_new:
            moved = "out" if in_old else "in"
        task = tasks.get(step.task_id) if step.task_id and not restricted else None
        rows.append(
            {
                "id": str(step.pk),
                "entry": str(step.entry_id),
                "kind": step.kind,
                "at": step.created_at.isoformat(),
                "restricted": restricted,
                "task": str(step.task_id) if step.task_id and not restricted else None,
                "task_name": task[0] if task else None,
                "project": str(step.project_id) if step.project_id and not restricted else None,
                "project_name": (
                    names[step.project_id] if step.project_id and not restricted else None
                ),
                "moved": moved,
                "old": {
                    "minutes": step.old_minutes,
                    "entry_date": step.old_date.isoformat(),
                    "note": None if no_notes else step.old_note,
                    "category": step.old_category,
                }
                if in_old
                else None,
                "new": {
                    "minutes": step.new_minutes,
                    "entry_date": step.new_date.isoformat(),
                    "note": None if no_notes else step.new_note,
                    "category": step.new_category,
                }
                if in_new and step.new_date is not None
                else None,
                "written_by": step.written_by,
                "after_first_submit": True,
                "note_withheld": no_notes,
            }
        )
    return rows
