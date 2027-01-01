"""Signal receivers for time tracking."""

from __future__ import annotations

from typing import Any

from django.db.models.signals import pre_delete
from django.dispatch import receiver

from trueppm_api.apps.timetracking.models import (
    _STORED_FIELDS,
    SYSTEM_AUTHOR,
    TimeEntry,
    TimeEntryChange,
    TimeEntryChangeKind,
    _StoredEntry,
)


@receiver(pre_delete, sender=TimeEntry, dispatch_uid="timetracking_record_hard_delete")
def record_hard_delete(sender: type[TimeEntry], instance: TimeEntry, **kwargs: Any) -> None:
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
    TimeEntryChange.build(
        instance.pk, stored, TimeEntryChangeKind.DELETED, instance._author or SYSTEM_AUTHOR
    ).save()
