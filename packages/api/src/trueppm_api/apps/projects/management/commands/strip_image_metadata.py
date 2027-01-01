"""Remove location, camera, and editing metadata from images already in storage."""

from __future__ import annotations

import logging
from collections import Counter
from collections.abc import Iterator
from typing import Any

from django.core.files.storage import Storage
from django.core.management.base import BaseCommand, CommandError, CommandParser
from django.db import models, transaction
from django.utils import timezone

from trueppm_api.apps.projects.models import TaskAttachment
from trueppm_api.apps.workspace.models import Workspace
from trueppm_api.core.image_metadata import ImageFormatError, clean_uploaded_image

logger = logging.getLogger(__name__)


class Command(BaseCommand):
    """Apply the upload-time image cleaning to stored attachments and the workspace logo.

    A cleaned copy is stored (under a new key, unless the storage backend overwrites in
    place), the rows are pointed at it, and only then is the original deleted. A run
    that is interrupted can be started again: a cleaned image has nothing left to remove.

    A hard kill between the repoint and the delete can leave one original in storage
    that no row names, and a rerun does not find it. A failed delete is reported on
    stderr with its key and the run exits non-zero. Stop the workers and beat while it
    runs: recurring-task generation copies a template's file key into new rows.
    """

    help = (
        "Remove location, camera, and editing metadata from stored image attachments and "
        "the workspace logo. Reports only, unless --commit is given."
    )

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument(
            "--commit",
            action="store_true",
            help="Rewrite the files. Without it the command only reports what it would do.",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        commit = bool(options["commit"])
        totals: Counter[str] = Counter()
        leftovers: list[str] = []
        for field, name in _stored_images():
            outcome = _process(field, name, commit=commit, leftovers=leftovers)
            totals[outcome] += 1
            if outcome in ("unreadable", "missing"):
                self.stderr.write(f"skipped ({outcome}): {name}")
        self.stdout.write(
            f"{'Cleaned' if commit else 'Would clean'}: {totals['cleaned']}. "
            f"Nothing to remove: {totals['unchanged']}. "
            f"Skipped: {totals['unreadable']} unreadable, {totals['missing']} missing."
        )
        if not commit and totals["cleaned"]:
            self.stdout.write("No file was changed. Run again with --commit to rewrite them.")
        if leftovers:
            for key in leftovers:
                self.stderr.write(f"could not delete, remove it from storage by hand: {key}")
            raise CommandError(f"{len(leftovers)} file(s) could not be deleted from storage.")


def _stored_images() -> Iterator[tuple[models.FileField, str]]:
    """Every stored image key once, soft-deleted attachments included.

    Recurring tasks share one stored file between several attachment rows, so the unit
    of work is the key, not the row.
    """
    attachments = (
        TaskAttachment.objects.filter(file_mime__startswith="image/")
        .exclude(file="")
        .order_by("file")
        .values_list("file", flat=True)
        .distinct()
    )
    field = TaskAttachment._meta.get_field("file")
    for name in list(attachments):
        yield field, name
    field = Workspace._meta.get_field("logo")
    for name in list(Workspace.objects.exclude(logo="").values_list("logo", flat=True)):
        yield field, name


def _process(field: models.FileField, name: str, *, commit: bool, leftovers: list[str]) -> str:
    """Clean one stored file and say what happened to it."""
    storage = field.storage
    try:
        stored = storage.open(name, "rb")
    except OSError:
        return "missing"
    with stored:
        try:
            cleaned = clean_uploaded_image(stored)
        except ImageFormatError:
            return "unreadable"
        if cleaned is stored:
            return "unchanged"
        with cleaned:
            if commit:
                new_name = storage.save(name, cleaned, max_length=field.max_length)
                leftover = _repoint(storage, name, new_name, int(cleaned.size))
                if leftover:
                    leftovers.append(leftover)
    return "cleaned"


def _repoint(storage: Storage, old: str, new: str, size: int) -> str | None:
    """Point every row at the cleaned file, then delete whichever file is now unused.

    Returns the key of a file that could not be deleted, otherwise ``None``.
    """
    if new == old:
        # A custom backend that overwrites in place: the rows already name the file.
        TaskAttachment.objects.filter(file=old).update(file_size=size)
        # ``updated_at`` is the publicly cached logo URL's cache key.
        Workspace.objects.filter(logo=old).update(updated_at=timezone.now())
        return None
    with transaction.atomic():
        moved = TaskAttachment.objects.filter(file=old).update(file=new, file_size=size)
        # ``updated_at`` is the logo URL's cache key, so browsers fetch the new copy.
        moved += Workspace.objects.filter(logo=old).update(logo=new, updated_at=timezone.now())
    if moved:
        # A recurrence sweep that read the template before the repoint may have added
        # rows under the old key since.
        TaskAttachment.objects.filter(file=old).update(file=new, file_size=size)
    unused = old if moved else new
    try:
        storage.delete(unused)
    except Exception:  # storage backends raise their own error types, not only OSError
        logger.exception("strip_image_metadata could not delete %s", unused)
        return unused
    return None
