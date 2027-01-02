"""Who is writing a time entry, and what its owner may read back (ADR-1810 §3, §4).

The history itself is written by ``TimeEntry.save()`` and the ``pre_delete`` receiver;
this module turns a request into the author those record, and builds the owner's read.
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import date, datetime
from typing import TYPE_CHECKING, cast
from uuid import UUID

from django.db.models import Q, QuerySet
from rest_framework.request import Request

from trueppm_api.apps.projects.mcp_settings import mcp_visible_project_ids
from trueppm_api.apps.projects.models import ApiToken, Project, is_agent_token
from trueppm_api.apps.timetracking.models import (
    EntryAuthor,
    TimeEntryCategory,
    TimeEntryChange,
    TimeEntryWriter,
    TimesheetSubmission,
    week_monday,
)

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


def personal_entry_ids(steps: Sequence[TimeEntryChange]) -> set[UUID]:
    """The entries among ``steps`` that are, or ever were, not project work.

    An agent gets no note from **any** step of these. Judging each step by its own two
    categories is not enough: a note written on paid time off is still there after the
    entry became project work, and the next edit then holds it as the old note of a step
    that is project work on both sides.
    """
    personal = ~Q(old_category=TimeEntryCategory.TASK) | (
        Q(new_category__isnull=False) & ~Q(new_category=TimeEntryCategory.TASK)
    )
    return set(
        TimeEntryChange.objects.filter(personal, entry_id__in={step.entry_id for step in steps})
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
