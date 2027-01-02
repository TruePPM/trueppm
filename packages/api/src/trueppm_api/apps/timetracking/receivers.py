"""Signal receivers for time tracking."""

from __future__ import annotations

from typing import Any

from django.db import transaction
from django.db.models.signals import post_delete, pre_delete
from django.dispatch import receiver

from trueppm_api.apps.timetracking.models import (
    _STORED_FIELDS,
    SYSTEM_AUTHOR,
    TimeEntry,
    TimeEntryChange,
    TimeEntryChangeKind,
    _StoredEntry,
)
from trueppm_api.apps.timetracking.signals import announcement_memo

#: Where one delete's steps wait: on the object the delete was called on.
_REMOVAL = "_time_entry_removal"


class _Removal:
    """The history steps of one hard delete: written together, announced after the commit.

    A project can hold thousands of entries and a permanent delete runs inside a web
    request, so neither may cost a query per entry.
    """

    def __init__(self) -> None:
        self.pending: list[TimeEntryChange] = []
        self.written: list[TimeEntryChange] = []

    def write(self) -> None:
        if self.pending:
            TimeEntryChange.objects.bulk_create(self.pending, batch_size=1000)
            self.written += self.pending
            self.pending = []

    def announce(self) -> None:
        token = announcement_memo.set({})
        try:
            for step in self.written:
                step.announce()
        finally:
            announcement_memo.reset(token)


def _removal(holder: Any, using: str) -> _Removal:
    """The :class:`_Removal` of the delete called on ``holder``.

    A delete that failed was rolled back together with its ``on_commit`` callback, so a
    removal whose callback is gone holds steps for rows that are still there.
    """
    removal: _Removal | None = getattr(holder, _REMOVAL, None)
    queued = transaction.get_connection(using).run_on_commit
    if removal is None or not any(item[1] == removal.announce for item in queued):
        removal = _Removal()
        setattr(holder, _REMOVAL, removal)
        # After the commit, unlike an edit. A webhook delivery written in the delete would
        # outlive the webhook when the cascade is removing the person who owns both, and
        # would lock webhooks while the rest of the cascade is still taking its own locks.
        # on-commit-ok: the steps are already committed; a lost announcement loses only the notice
        transaction.on_commit(removal.announce, using=using)
    return removal


@receiver(pre_delete, sender=TimeEntry, dispatch_uid="timetracking_record_hard_delete")
def record_hard_delete(
    sender: type[TimeEntry], instance: TimeEntry, using: str, origin: Any = None, **kwargs: Any
) -> None:
    """Keep a live entry in the history when its row is removed (ADR-1810 §3).

    Purging a project, task or account removes live entries by cascade, which never calls
    ``TimeEntry.delete()``. ``pre_delete`` is the one hook the cascade, ``QuerySet.delete``
    and an instance delete share, and it runs in the delete's own transaction. A tombstone
    is skipped: its step was written when its owner deleted it.

    A cascade hands over instances it has just loaded, so their values are the stored
    ones. An instance delete hands over the caller's, which may hold unsaved changes, so
    ``delete()`` leaves the row it read.
    """
    stored = instance._stored_before_delete or _StoredEntry(
        **{name: getattr(instance, name) for name in _STORED_FIELDS}
    )
    if stored.is_deleted:
        return
    step = TimeEntryChange.build(
        instance.pk, stored, TimeEntryChangeKind.DELETED, instance._author or SYSTEM_AUTHOR
    )
    _removal(instance if origin is None else origin, using).pending.append(step)


@receiver(post_delete, sender=TimeEntry, dispatch_uid="timetracking_write_hard_delete_steps")
def write_hard_delete_steps(
    sender: type[TimeEntry], instance: TimeEntry, origin: Any = None, **kwargs: Any
) -> None:
    """Insert the steps of this delete, all at once.

    Django sends every ``pre_delete`` before it removes any row, so the first
    ``post_delete`` finds the whole set, still inside the delete's transaction.
    """
    removal: _Removal | None = getattr(instance if origin is None else origin, _REMOVAL, None)
    if removal is not None:
        removal.write()
