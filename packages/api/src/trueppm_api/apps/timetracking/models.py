"""Time-tracking domain models — logged effort and the running timer (ADR-0185 §2).

``TimeEntry`` is the durable, sync-eligible fact; ``ActiveTimer`` is transient live
state. The split is deliberate (ADR-0185 §2): a ticking timer is derived state, not a
logged fact, so it is *not* a ``VersionedModel`` and a stopped timer is hard-deleted,
not soft-deleted. Nothing here broadcasts — a time entry mutates no shared board state
(ADR-0185 §5).
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from dataclasses import dataclass, fields
from datetime import date, datetime, timedelta
from typing import Any, ClassVar, cast

from django.conf import settings
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import models, transaction
from django.db.models import F, Q
from django.utils import timezone
from rest_framework.exceptions import APIException

from trueppm_api.apps.projects.models import (
    ImmutableModelError,
    SyncProjectManager,
    SyncProjectMixin,
    VersionedModel,
)
from trueppm_api.apps.timetracking.signals import time_entry_changed
from trueppm_api.core.extension_signals import dispatch_extension_signal


class TimeEntrySource(models.TextChoices):
    """Where logged time came from. An open list.

    ``jira`` is never stored on a :class:`TimeEntry`: it marks the read-only rows that
    ``external_time`` adds to the person's own week (ADR-1813 §4).
    """

    MANUAL = "manual", "Manual"
    TIMER = "timer", "Timer"
    JIRA = "jira", "Jira"


class TimeEntryCategory(models.TextChoices):
    """What kind of time an entry is (ADR-1495 §4).

    ``task`` is project work and is the only category costed to a project. ``pto``,
    ``admin`` and ``training`` are non-project time: excluded from project actual cost
    (PTO is never cost, and admin/training time is not project work). A non-project
    entry may carry no task at all (ADR-1495 §4 amendment, #5243); entries made before
    that against a task keep it.
    """

    TASK = "task", "Task work"
    PTO = "pto", "Paid time off"
    ADMIN = "admin", "Admin"
    TRAINING = "training", "Training"


#: Categories that count toward a project's actual cost. Everything else is recorded
#: time that is not project work (ADR-1495 §4).
COSTED_CATEGORIES: frozenset[str] = frozenset({TimeEntryCategory.TASK})

#: The categories a task-less entry may carry (ADR-1495 §4 amendment, #5243).
NON_PROJECT_CATEGORIES: frozenset[str] = frozenset(
    {TimeEntryCategory.PTO, TimeEntryCategory.ADMIN, TimeEntryCategory.TRAINING}
)


class TimeEntryWriter(models.TextChoices):
    """Who wrote an entry, or a step in its history (ADR-1810 §3). An open list."""

    PERSON = "person", "Person"
    TOKEN = "token", "API token"
    SYSTEM = "system", "System"


class TimeEntryChangeKind(models.TextChoices):
    """What a step in an entry's history records (ADR-1810 §3). An open list."""

    EDITED = "edited", "Edited"
    DELETED = "deleted", "Deleted"


@dataclass(frozen=True)
class EntryAuthor:
    """Who is making a write to a :class:`TimeEntry`.

    Built from a request by ``changes.author_from_request`` and handed to the entry with
    :meth:`TimeEntry.set_author`. A write with no author is recorded as ``system``: an
    unattributed step is honest, a missing one is not.
    """

    written_by: str = TimeEntryWriter.SYSTEM
    actor_id: int | None = None
    token_id: uuid.UUID | None = None
    token_name: str = ""


SYSTEM_AUTHOR = EntryAuthor()


class TimesheetStatus(models.TextChoices):
    """The review states of a timesheet week (ADR-1495 §2)."""

    DRAFT = "draft", "Draft"
    SUBMITTED = "submitted", "Submitted"
    APPROVED = "approved", "Approved"
    RETURNED = "returned", "Returned"


class TimesheetWeekLocked(APIException):
    """A write into a week whose timesheet has been approved (ADR-1495 §3).

    Raised from :meth:`TimeEntry.save` and :meth:`TimeEntry.delete`, so every ORM write
    path that goes through them (REST create/edit/delete, timer stop, the serializer)
    refuses it with one shared guard. ``bulk_create`` and ``QuerySet.update`` bypass ``save()``; the
    write-path enumeration test pins the callers that may use them.
    """

    status_code = 409
    default_detail = "This week's timesheet is approved and is read-only."
    default_code = "time_week_locked"

    def __init__(self, detail: str | None = None, code: str | None = None) -> None:
        # ``code`` in the body, not only on the ErrorDetail: DRF's handler sends just
        # ``detail`` for a string, and the code is the documented value (errors.md).
        code = code or self.default_code
        super().__init__({"detail": detail or self.default_detail, "code": code}, code)


def week_monday(d: date) -> date:
    """The Monday of ``d``'s ISO week — the timesheet submission key (ADR-0224)."""
    # engine-boundary-ok: calendar bookkeeping, not schedule math
    return d - timedelta(days=d.weekday())


def week_is_approved(user_id: Any, d: date, *, lock: bool = False) -> bool:
    """True when ``user_id``'s timesheet for the week containing ``d`` is approved.

    ``lock=True`` takes ``FOR UPDATE`` on the week's submission row (caller must be in
    a transaction). The entry-write guard locks so it serializes against approve,
    which holds the same row lock while it re-hashes the entry set: whichever commits
    first wins, and the other sees it (an edit is refused, or approve answers 409).
    """
    qs = TimesheetSubmission.objects.filter(user_id=user_id, week_start=week_monday(d))
    if lock:
        qs = qs.select_for_update()
    status = qs.values_list("status", flat=True).first()
    return status == TimesheetStatus.APPROVED


@dataclass(frozen=True)
class _StoredEntry:
    """An entry's row as the database holds it, read before a write replaces it."""

    server_version: int
    user_id: int
    task_id: uuid.UUID | None
    sync_project_id: uuid.UUID | None
    minutes: int
    entry_date: date
    note: str
    category: str
    source: str
    is_deleted: bool
    edited_at: datetime | None
    written_by: str | None
    written_by_token_name: str


_STORED_FIELDS = tuple(f.name for f in fields(_StoredEntry))

#: The columns whose old value an edit keeps. ``task_id`` and ``user_id`` have no
#: writer today; they are compared so that one added later leaves a step.
_TRACKED_FIELDS = ("minutes", "entry_date", "note", "category", "task_id", "user_id")

#: Server-owned provenance: always written back from the stored row, so a stale or
#: tampered instance cannot rewrite who made an entry or un-mark it as edited.
_PROVENANCE_FIELDS = ("edited_at", "written_by", "written_by_token_name")


class TimeEntry(SyncProjectMixin, VersionedModel):
    """A contributor's logged effort against a task (ADR-0185 §2).

    The durable, sync-eligible record of *where a user's hours went*. The row is owned
    by the logger: ``user`` is server-set to ``request.user`` and is never client-
    supplied, so the entry is IDOR-safe by construction. Duration is canonical integer
    ``minutes`` (1..1440) to avoid the decimal-hours rounding drift the constraint
    exists to prevent — the client formats ``h:mm``.

    There is **no** uniqueness constraint on ``(user, task, entry_date)``: a contributor
    may legitimately log multiple entries against the same task on the same day (two
    sessions). The weekly grid aggregates them.

    ``task`` is null only for non-project time (PTO, admin, training — ADR-1495 §4
    amendment, #5243). Such an entry belongs to no project: every project-scoped read
    (cost, sync, export, activity, utilization) joins through ``task__project`` and so
    never sees it. Only its owner reads or writes it, plus the owner's reporting-line
    manager through the review routes. ``category='task'`` always has a task (DB check).
    """

    objects: ClassVar[SyncProjectManager[TimeEntry]] = cast(
        "SyncProjectManager[TimeEntry]", SyncProjectManager()
    )

    task = models.ForeignKey(
        "projects.Task",
        on_delete=models.CASCADE,
        related_name="time_entries",
        null=True,
        blank=True,
    )
    # Overrides the mixin's NOT NULL column: a task-less entry has no owning project,
    # so ``fill_sync_project`` derives ``None`` for it. That keeps it out of every
    # project sync pull (the pull filters ``sync_project``) and out of the sequence
    # allocator, which draws no ``sync_seq`` for it — non-project time is outside
    # sync scope (ADR-1495 §4 amendment). Task-bound rows still derive it from the task.
    # The ignore: narrowing a mixin field to nullable is the point, and mypy types the
    # override as an incompatible assignment to the base's non-optional ``Project``.
    sync_project = models.ForeignKey(  # type: ignore[assignment]
        "projects.Project",
        on_delete=models.CASCADE,
        related_name="+",
        editable=False,
        null=True,
        help_text="Owning project, copied from the parent task for sync scoping (#4098).",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="time_entries",
    )
    minutes = models.PositiveIntegerField(
        validators=[MinValueValidator(1), MaxValueValidator(1440)],
    )
    entry_date = models.DateField(default=timezone.localdate)
    note = models.CharField(max_length=500, blank=True)
    source = models.CharField(
        max_length=10,
        choices=TimeEntrySource.choices,
        default=TimeEntrySource.MANUAL,
    )
    # ADR-1495 §4. Existing rows are project work, so the column's default is the
    # backfill: every pre-0.5 entry reads as ``task``.
    category = models.CharField(
        max_length=10,
        choices=TimeEntryCategory.choices,
        default=TimeEntryCategory.TASK,
    )
    created_at = models.DateTimeField(auto_now_add=True)

    # Soft-delete accountability (issue #1888). The base ``VersionedModel.soft_delete()``
    # only flips ``is_deleted``, so a removed entry left no trace of *when* or *by whom*
    # — and the task activity stream, which filtered ``is_deleted=False``, silently
    # dropped its ``time_logged`` event too. That is an EVM/billing integrity gap: logged
    # hours could be revised or removed with no record. These fields let the stream
    # synthesize a ``time_deleted`` event, mirroring the ``TaskComment``/``TaskAttachment``
    # soft-delete precedent. ``deleted_by`` is the acting user (always the owner — entries
    # are self-scoped) and SET_NULLs on account deletion, so the event actor goes null.
    deleted_at = models.DateTimeField(null=True, blank=True)
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="deleted_time_entries",
    )

    # Provenance (ADR-1810 §3). ``written_by`` is who created the entry; who made each
    # later edit is on its :class:`TimeEntryChange`. Null means the entry predates these
    # columns and nothing recorded it. ``edited_at`` is the newest edit's time.
    edited_at = models.DateTimeField(null=True, blank=True, editable=False)
    written_by = models.CharField(  # noqa: DJ001 -- null is "not recorded", not "no one"
        max_length=16, choices=TimeEntryWriter.choices, null=True, blank=True, editable=False
    )
    # ``db_default`` too: a pod still on the previous release inserts without the column.
    written_by_token_name = models.CharField(
        max_length=128, blank=True, default="", db_default="", editable=False
    )

    _author: EntryAuthor | None = None
    _stored_before_delete: _StoredEntry | None = None

    class Meta:
        db_table = "timetracking_time_entry"
        indexes = [
            # Header today/week rollup + weekly grid read.
            models.Index(fields=["user", "entry_date"]),
            # Grid cell (task, date) upsert/aggregate.
            models.Index(fields=["user", "task", "entry_date"]),
            # Per-project sync delta pull (task → server_version).
            models.Index(fields=["task", "server_version"]),
            # Project sync pull keyset seek, per caller (#4098, ADR-0185 §6).
            models.Index(
                fields=["sync_project", "user", "sync_seq", "id"],
                name="timeentry_proj_syncseq_idx",
            ),
        ]
        constraints = [
            # Project work always names its task; only non-project time may omit it.
            models.CheckConstraint(
                condition=Q(task__isnull=False) | ~Q(category="task"),
                name="timeentry_task_category_has_task",
            ),
        ]

    def __str__(self) -> str:
        return f"TimeEntry({self.user_id}, {self.minutes}m, {self.entry_date})"

    def set_author(self, author: EntryAuthor) -> None:
        """Name who is making the next ``save()`` or ``delete()`` of this instance.

        Used once: the write clears it, so a later write by other code on the same
        instance is not credited to this author.
        """
        self._author = author

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Write the entry, refusing an approved week and keeping what it replaces.

        The approved-week lock lives here rather than in a view (ADR-1495 §3) because
        entries are written by several paths — the REST create and edit, soft delete,
        and timer stop — and a lock that one of them skips is no lock. Moving an entry
        *out* of an approved week is checked too (against the stored ``entry_date``),
        or an edit could empty an approved week one row at a time.

        The edit history is written here for the same reason (ADR-1810 §3), in the same
        transaction: a change and its step commit together or not at all.
        """
        if kwargs.get("update_fields") is not None:
            kwargs["update_fields"] = list(kwargs["update_fields"])  # read more than once
        with transaction.atomic():
            # Look for the row rather than trust ``_state.adding``: an instance built around
            # an existing pk and saved with ``force_update`` is an edit too.
            stored = None if kwargs.get("force_insert") else self._read_stored()
            self._refuse_if_week_approved(stored)
            author, self._author = self._author or SYSTEM_AUTHOR, None
            if stored is None:
                if self.written_by is None:
                    self.written_by = author.written_by
                    self.written_by_token_name = author.token_name
                super().save(*args, **kwargs)
                return
            step = self._step_for_save(stored, author, kwargs.get("update_fields"))
            for name in _PROVENANCE_FIELDS:
                setattr(self, name, getattr(stored, name))
            if step is not None and step.kind == TimeEntryChangeKind.EDITED:
                self.edited_at = step.created_at
                if kwargs.get("update_fields") is not None:
                    kwargs["update_fields"] = [*kwargs["update_fields"], "edited_at"]
            # The read above already answered the versioned save's existence probe.
            kwargs["known_exists"] = True
            super().save(*args, **kwargs)
            if step is not None:
                step.save()
                step.announce()

    def delete(self, *args: Any, **kwargs: Any) -> tuple[int, dict[str, int]]:
        """Refuse a hard delete of an entry in an approved week (ADR-1495 §3).

        Instance deletes only: ``QuerySet.delete`` and cascades from a parent row
        never call this. The history step is written by the ``pre_delete`` receiver,
        which all three reach (``receivers.record_hard_delete``).
        """
        with transaction.atomic():
            stored = self._read_stored()
            self._refuse_if_week_approved(stored)
            self._stored_before_delete = stored
            try:
                return super().delete(*args, **kwargs)
            finally:
                self._stored_before_delete = self._author = None

    def _read_stored(self) -> _StoredEntry | None:
        """This entry's row, locked, or ``None`` if it has none.

        Locked so that two edits at once record two true steps: the second waits, then
        reads the first one's values and version instead of the ones both replaced.
        """
        row = (
            TimeEntry.objects.select_for_update().filter(pk=self.pk).values(*_STORED_FIELDS).first()
        )
        return None if row is None else _StoredEntry(**row)

    def _refuse_if_week_approved(self, stored: _StoredEntry | None) -> None:
        """Lock and check the week the entry is in, and the week its stored row is in."""
        weeks = {self.entry_date}
        if stored is not None:
            weeks.add(stored.entry_date)
        for d in weeks:
            if isinstance(d, date) and week_is_approved(self.user_id, d, lock=True):
                raise TimesheetWeekLocked()

    def _step_for_save(
        self, stored: _StoredEntry, author: EntryAuthor, update_fields: Iterable[str] | None
    ) -> TimeEntryChange | None:
        """The unsaved history step this save owes, or ``None`` if it changes nothing.

        Only columns the save will really write count: one left out of
        ``update_fields``, or deferred, keeps its stored value whatever the instance says.
        """
        written = None if update_fields is None else set(update_fields)
        deferred = self.get_deferred_fields()

        def after(name: str) -> Any:
            field = cast("models.Field[Any, Any]", self._meta.get_field(name.removesuffix("_id")))
            if name in deferred or not (
                written is None or field.name in written or name in written
            ):
                return getattr(stored, name)
            # Through the field, so "90" or an ISO date string equals what it is stored as.
            return field.to_python(getattr(self, name))

        if after("is_deleted") and not stored.is_deleted:
            return TimeEntryChange.build(self.pk, stored, TimeEntryChangeKind.DELETED, author)
        new = {name: after(name) for name in _TRACKED_FIELDS}
        if all(new[name] == getattr(stored, name) for name in _TRACKED_FIELDS):
            return None
        return TimeEntryChange.build(
            self.pk,
            stored,
            TimeEntryChangeKind.EDITED,
            author,
            new_minutes=new["minutes"],
            new_date=new["entry_date"],
            new_note=new["note"],
            new_category=new["category"],
        )

    def soft_delete(self, *, actor: Any | None = None) -> None:
        """Stamp ``deleted_at``/``deleted_by`` before delegating to the base soft-delete.

        Mirrors ``Dependency.soft_delete()``'s stamping (issue #1888): the base
        ``VersionedModel.soft_delete()`` persists the whole row, so setting these two
        fields first writes them in the same UPDATE that flips ``is_deleted``. Without
        the timestamp the activity stream could not order or surface the ``time_deleted``
        event, so a removed entry vanished from the ``time_logged`` feed with no trace.
        """
        self.deleted_at = timezone.now()
        self.deleted_by = actor
        super().soft_delete()


class TimeEntryChangeQuerySet(models.QuerySet["TimeEntryChange"]):
    """Refuses every bulk way to change or remove a step (``bulk_update`` calls ``update``)."""

    def update(self, **kwargs: Any) -> int:
        raise ImmutableModelError("TimeEntryChange rows are append-only.")

    def delete(self) -> tuple[int, dict[str, int]]:
        raise ImmutableModelError("TimeEntryChange rows cannot be deleted.")

    def bulk_create(
        self, objs: Iterable[TimeEntryChange], *args: Any, **kwargs: Any
    ) -> list[TimeEntryChange]:
        # An upsert is an update by another name.
        if kwargs.get("update_conflicts"):
            raise ImmutableModelError("TimeEntryChange rows are append-only.")
        return super().bulk_create(objs, *args, **kwargs)


class TimeEntryChange(models.Model):
    """One edit or deletion of a :class:`TimeEntry`: what it said before (ADR-1810 §3).

    Append-only, with no exception: nothing updates or deletes a row, and **no field is a
    relation**. Ids are plain columns so that no cascade or ``SET_NULL`` — a task, a
    project, an account or a cleaned-up tombstone going away — can remove or blank a
    step. Do not add a foreign key here, and do not add a cleanup job for this table.

    Private to the entry's owner, plus their reviewer for changes made after the week was
    first submitted. ``entry_version`` is the entry's ``server_version`` before the
    change; with ``entry_id`` it orders the steps and refuses a double write.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    entry_id = models.UUIDField()
    entry_version = models.BigIntegerField()
    owner_id = models.BigIntegerField()
    task_id = models.UUIDField(null=True)
    project_id = models.UUIDField(null=True)
    kind = models.CharField(max_length=16, choices=TimeEntryChangeKind.choices)
    old_minutes = models.PositiveIntegerField()
    new_minutes = models.PositiveIntegerField(null=True)
    old_date = models.DateField()
    new_date = models.DateField(null=True)
    old_note = models.CharField(max_length=500, blank=True)
    new_note = models.CharField(max_length=500, blank=True, null=True)  # noqa: DJ001
    old_category = models.CharField(max_length=16)
    new_category = models.CharField(max_length=16, null=True)  # noqa: DJ001
    entry_source = models.CharField(max_length=16)
    written_by = models.CharField(max_length=16, choices=TimeEntryWriter.choices)
    actor_id = models.BigIntegerField(null=True)
    token_id = models.UUIDField(null=True)
    token_name = models.CharField(max_length=128, blank=True, default="")
    created_at = models.DateTimeField(default=timezone.now)

    objects = TimeEntryChangeQuerySet.as_manager()

    class Meta:
        db_table = "timetracking_time_entry_change"
        # The default base manager is a plain one, which would skip the refusals above.
        base_manager_name = "objects"
        constraints = [
            models.UniqueConstraint(
                fields=["entry_id", "entry_version"], name="uniq_time_entry_change_version"
            ),
        ]
        indexes = [
            models.Index(fields=["owner_id", "created_at"], name="timeentrychg_owner_at_idx"),
            models.Index(fields=["owner_id", "old_date"], name="timeentrychg_owner_old_idx"),
            models.Index(fields=["owner_id", "new_date"], name="timeentrychg_owner_new_idx"),
        ]

    def __str__(self) -> str:
        return f"TimeEntryChange({self.entry_id} v{self.entry_version}, {self.kind})"

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Insert only: a step, once written, is never rewritten."""
        if not self._state.adding:
            raise ImmutableModelError(f"TimeEntryChange {self.pk} is append-only.")
        kwargs["force_insert"] = True
        super().save(*args, **kwargs)

    def delete(self, *args: Any, **kwargs: Any) -> tuple[int, dict[str, int]]:
        raise ImmutableModelError(f"TimeEntryChange {self.pk} cannot be deleted.")

    def announce(self) -> None:
        """Tell listeners this saved step exists (``signals.time_entry_changed``)."""
        dispatch_extension_signal(
            time_entry_changed,
            sender=TimeEntryChange,
            change_id=str(self.pk),
            entry_id=str(self.entry_id),
            owner_id=self.owner_id,
        )

    @classmethod
    def build(
        cls,
        entry_id: uuid.UUID,
        stored: _StoredEntry,
        kind: str,
        author: EntryAuthor,
        **new: Any,
    ) -> TimeEntryChange:
        """An unsaved step holding ``stored`` as the old side and ``new`` as the new one."""
        return cls(
            entry_id=entry_id,
            entry_version=stored.server_version,
            owner_id=stored.user_id,
            task_id=stored.task_id,
            project_id=stored.sync_project_id,
            kind=kind,
            old_minutes=stored.minutes,
            old_date=stored.entry_date,
            old_note=stored.note,
            old_category=stored.category,
            entry_source=stored.source,
            written_by=author.written_by,
            actor_id=author.actor_id,
            token_id=author.token_id,
            token_name=author.token_name,
            **new,
        )


class ActiveTimer(models.Model):
    """The running stopwatch — transient live state, deliberately NOT versioned (ADR-0185 §2).

    Elapsed time is derived (``now - started_at``); the row carries no logged fact, so
    syncing it as versioned WatermelonDB rows would churn for a value the client
    recomputes locally. The ``OneToOneField(user)`` is the singleton guarantee — a user
    has at most one running timer at the DB level (cleaner than a partial unique on a
    status flag). ``stop`` finalizes it into a ``TimeEntry`` and *deletes* this row
    (no tombstone to sync); it is recovered after a reload via ``GET /me/timer/``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="active_timer",
    )
    task = models.ForeignKey(
        "projects.Task",
        on_delete=models.CASCADE,
        related_name="+",
    )
    started_at = models.DateTimeField()
    note = models.CharField(max_length=500, blank=True)

    class Meta:
        db_table = "timetracking_active_timer"

    def __str__(self) -> str:
        return f"ActiveTimer({self.user_id} -> {self.task_id})"


class TimesheetSubmission(models.Model):
    """A contributor's "I marked this week done" signal — a per-user-per-week marker (ADR-0224).

    Deliberately **not** a :class:`VersionedModel` (mirrors :class:`ActiveTimer`): submitting a
    week is an inherently *online* action on a web-first surface, and the row carries no field a
    client edits offline, so WatermelonDB version/tombstone machinery would churn sync for a
    boolean-shaped signal. It is the whole submission state machine 0.4 ships — no approver, no
    lock, no return; the 0.5 approval epic (#100) reads or extends this row's existence +
    ``submitted_at`` as its "Submitted" signal without migrating :class:`TimeEntry`.

    ``week_start`` is canonicalized to the ISO Monday by the view before write, so the
    ``(user, week_start)`` uniqueness cannot fragment into off-by-a-day rows. Un-submit hard-
    deletes the row (no tombstone — not sync-eligible).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="timesheet_submissions",
    )
    week_start = models.DateField()
    submitted_at = models.DateTimeField()
    # When the week was submitted for the first time. Unlike ``submitted_at`` a resubmit
    # never moves it: the reviewer may see entry edits made from this moment on (ADR-1810
    # §4), and moving it would hide what was changed while the week was returned.
    first_submitted_at = models.DateTimeField(null=True, blank=True, editable=False)
    # Review state (ADR-1495 §2). A missing row and ``draft`` both mean "not
    # submitted"; ``draft`` is what a withdrawn week becomes, so the transition log
    # (which hangs off this row) survives a withdraw. Existing 0.4 rows are markers
    # of a submitted week, so the column default is their backfill.
    status = models.CharField(
        max_length=10,
        choices=TimesheetStatus.choices,
        default=TimesheetStatus.SUBMITTED,
    )
    # Set server-side to ``request.user`` on approve/return — never client-supplied.
    reviewer = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="reviewed_timesheets",
    )
    reviewed_at = models.DateTimeField(null=True, blank=True)
    # Confidential personal text: serialized only to the submitter and the reviewer.
    return_reason = models.TextField(blank=True, default="")
    # sha256 of the week's live entry set at submit time. Approve recomputes it and
    # answers 409 on a mismatch, so a reviewer can only approve what was submitted.
    entries_digest = models.CharField(max_length=64, blank=True, default="")
    # How fresh the copy of time from another system was when this week was submitted with
    # it. Null when reading was off: such a week is never compared with that system.
    external_as_of = models.DateTimeField(null=True, blank=True, editable=False)
    # When the person was told that this approved week no longer matches it. They are told once.
    external_change_notified_at = models.DateTimeField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "timetracking_timesheet_submission"
        constraints = [
            models.UniqueConstraint(
                fields=["user", "week_start"],
                name="uniq_timesheet_submission_user_week",
            ),
            models.CheckConstraint(
                condition=~Q(status=TimesheetStatus.RETURNED) | ~Q(return_reason=""),
                name="timesheet_returned_has_reason",
            ),
        ]

    def __str__(self) -> str:
        return f"TimesheetSubmission({self.user_id}, week of {self.week_start})"


class TimesheetTransition(models.Model):
    """One append-only step in a week's review history (ADR-1495 §2).

    Never updated or deleted by application code: the "last state" columns on
    :class:`TimesheetSubmission` are a cache of the newest row here. ``actor`` is the
    authenticated caller; it SET_NULLs on account deletion so history outlives users.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    submission = models.ForeignKey(
        TimesheetSubmission, on_delete=models.CASCADE, related_name="transitions"
    )
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="+",
    )
    from_status = models.CharField(max_length=10, choices=TimesheetStatus.choices)
    to_status = models.CharField(max_length=10, choices=TimesheetStatus.choices)
    reason = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = "timetracking_timesheet_transition"
        ordering = ["created_at"]
        indexes = [models.Index(fields=["submission", "created_at"])]

    def __str__(self) -> str:
        return f"TimesheetTransition({self.from_status} -> {self.to_status})"


class ReportingLine(models.Model):
    """A person's single direct manager, who reviews their timesheet (ADR-1495 §1).

    Deliberately its own row rather than a field on ``UserProfile`` (written by the
    owner through ``PATCH /auth/me/profile/``, the self-grantable shape) or on
    ``Resource`` (project staffing rows: a person may have none or several). Written
    only by a workspace admin. ``manager != user`` is a DB constraint; longer cycles
    are refused by the service, so no chain of reports can lead back to self-approval.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="reporting_line"
    )
    manager = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="direct_reports",
    )
    updated_at = models.DateTimeField(auto_now=True)
    updated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="+"
    )

    class Meta:
        db_table = "timetracking_reporting_line"
        constraints = [
            models.CheckConstraint(condition=~Q(manager=F("user")), name="reporting_line_not_self"),
        ]

    def __str__(self) -> str:
        return f"ReportingLine({self.user_id} -> {self.manager_id})"


class ReportingLineChange(models.Model):
    """Append-only audit of reporting-line edits (ADR-1495 §1).

    Setting a manager grants approval authority over a person's time, so every
    change records who made it and what it replaced.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+")
    previous_manager = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="+"
    )
    new_manager = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="+"
    )
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="+"
    )
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = "timetracking_reporting_line_change"
        ordering = ["created_at"]
        indexes = [models.Index(fields=["user", "created_at"])]

    def __str__(self) -> str:
        return f"ReportingLineChange({self.user_id}: -> {self.new_manager_id})"


# At the end, because Django only finds models through this module.
from trueppm_api.apps.timetracking.external_time_models import (  # noqa: E402, F401
    ExternalTimeEntry,
    ExternalTimeState,
    SubmittedExternalTime,
)
