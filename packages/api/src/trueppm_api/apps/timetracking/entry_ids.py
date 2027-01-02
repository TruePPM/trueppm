"""Creating a time entry once under an id the device chose (ADR-1810 §5).

A phone that logs time offline cannot tell a request that was lost from one whose answer
was lost, so it sends again. The id it made is what the server recognizes the second send
by: an id is used once, for good, and a repeat is answered with the entry it made.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import TYPE_CHECKING, Any
from uuid import UUID

from django.db import IntegrityError
from rest_framework.exceptions import APIException

from trueppm_api.apps.timetracking.models import (
    TimeEntry,
    TimeEntryChange,
    TimeEntryChangeKind,
    TimesheetWeekLocked,
)

if TYPE_CHECKING:
    from django.contrib.auth.models import User as _User


class EntryIdConflict(APIException):
    """The id belongs to another entry: someone else's, or the caller's with another body.

    One class with one fixed body for both, so a guessed id cannot tell its sender whether
    a colleague's entry exists.
    """

    status_code = 422
    default_code = "entry_id_conflict"

    def __init__(self) -> None:
        super().__init__(
            {"detail": "This entry id is already in use.", "code": self.default_code},
            self.default_code,
        )


class EntryDeleted(APIException):
    """The id belongs to an entry of the caller's that was deleted."""

    status_code = 410
    default_code = "entry_deleted"

    def __init__(self) -> None:
        super().__init__(
            {"detail": "This entry was deleted.", "code": self.default_code}, self.default_code
        )


class EntryChanged(APIException):
    """An edit named a version of the entry that is no longer the current one."""

    status_code = 409
    default_code = "entry_changed"

    def __init__(self, current: dict[str, Any]) -> None:
        # Set directly: ``APIException`` turns every value of a dict detail into a string,
        # and ``current`` is the entry exactly as a read returns it.
        body: dict[str, Any] = {
            "detail": "This entry was changed after you opened it.",
            "code": self.default_code,
            "current": current,
        }
        self.detail = body


@dataclass(frozen=True)
class SentEntry:
    """A validated create body and the id it came with.

    ``entry_date`` is ``None`` when the body left it out.
    """

    id: UUID
    task_id: UUID | None
    minutes: int
    entry_date: date | None
    note: str
    category: str


def find_saved(user: _User, sent: SentEntry) -> TimeEntry | None:
    """The entry an earlier send of ``sent`` made, or ``None`` if its id is unused.

    Raises :class:`EntryIdConflict` or :class:`EntryDeleted` when the id cannot be used.
    The history is asked as well as the table because the nightly cleanup removes a deleted
    entry's row, and its id must stay refused after that.
    """
    # The row before its history: an edit that lands between the two reads is then seen in
    # the history, where the original body is. The other order would compare against the
    # edited values and refuse a true repeat.
    saved = TimeEntry.objects.filter(pk=sent.id).first()
    steps = TimeEntryChange.objects.filter(entry_id=sent.id).order_by("entry_version")
    if saved is None:
        # Only a deletion step proves the entry is gone. Any other step without a row means
        # the entry was created between the two reads, which the insert then finds.
        gone = steps.filter(kind=TimeEntryChangeKind.DELETED).first()
        if gone is None:
            return None
        if gone.owner_id != user.pk:
            raise EntryIdConflict()
        raise EntryDeleted()
    if saved.user_id != user.pk:
        raise EntryIdConflict()
    if saved.is_deleted:
        raise EntryDeleted()
    if not _first_saved_with(saved, steps.first(), sent):
        raise EntryIdConflict()
    return saved


def _first_saved_with(saved: TimeEntry, first: TimeEntryChange | None, sent: SentEntry) -> bool:
    """Whether ``sent`` is the body the entry was created with, before any edit.

    A body with no date means "today", which is another day by the time a late repeat
    arrives, so a missing date agrees with whatever was saved.
    """
    if first is None:
        original = (saved.task_id, saved.minutes, saved.note, saved.category)
        original_date = saved.entry_date
    else:
        original = (first.task_id, first.old_minutes, first.old_note, first.old_category)
        original_date = first.old_date
    return original == (sent.task_id, sent.minutes, sent.note, sent.category) and (
        sent.entry_date is None or sent.entry_date == original_date
    )


def create_once(
    user: _User, sent: SentEntry | None, create: Callable[[], TimeEntry]
) -> tuple[TimeEntry, bool]:
    """Run ``create`` and return its entry, or the one a simultaneous send just made.

    The second value is whether this call made it. Two sends can both find the id unused.
    The primary key lets one insert through, and the other is answered as the repeat it is.
    An approval can land between them too, in which case the loser meets the week lock
    first: its time was saved, so it must not be told that it was refused.

    ``TimeEntry.save()`` opens its own savepoint, so a failed insert leaves the request's
    transaction usable for the second read.
    """
    try:
        return create(), True
    except (IntegrityError, TimesheetWeekLocked):
        saved = find_saved(user, sent) if sent is not None else None
        if saved is None:
            raise
        return saved, False
