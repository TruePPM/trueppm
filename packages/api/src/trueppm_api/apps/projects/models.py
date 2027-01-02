"""Core project scheduling domain models."""

from __future__ import annotations

import copy
import re
import uuid
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Sequence
from dataclasses import dataclass
from datetime import time, timedelta
from typing import Any, ClassVar, TypeGuard, TypeVar, cast

from django.conf import settings
from django.contrib.postgres.constraints import ExclusionConstraint
from django.contrib.postgres.fields import ArrayField
from django.contrib.postgres.indexes import GinIndex
from django.contrib.postgres.search import SearchVector
from django.core.exceptions import ValidationError
from django.core.serializers.json import DjangoJSONEncoder
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import IntegrityError, models, router, transaction
from django.db.models import Exists, F, OuterRef, Q, QuerySet, Value
from django.db.models.functions import Lower, Upper
from django.utils import timezone
from simple_history.manager import HistoryManager
from simple_history.models import HistoricalRecords
from simple_history.utils import get_history_manager_for_model

from trueppm_api.apps.projects.wbs_paths import WbsSortKey
from trueppm_api.apps.scheduling.models import MCAttributionAudience
from trueppm_api.fields import LtreeField

# Lazy FK target for the several models pointing at Program. Django serializes
# the FK target to this resolved string, so using the constant produces no
# migration change.
_PROGRAM_MODEL = "projects.Program"

# Engine input bounds — mirror of trueppm_scheduler.engine.MAX_DURATION_DAYS /
# MAX_LAG_DAYS (~100 years). Kept as local constants so loading models does not
# pull numpy in through the scheduler engine (the engine is imported
# lazily inside the views). test_scheduler_bound_parity asserts these stay in
# lockstep with the engine's exported values. See issue #749.
MAX_TASK_DURATION_DAYS = 36_525
MAX_DEPENDENCY_LAG_DAYS = 36_525
# Cumulative span cap — mirror of trueppm_scheduler.engine.MAX_PROJECT_SPAN_DAYS
# (366 * 1000). Per-task duration and per-lag are each capped above, but the CPM
# engine *also* rejects a project whose durations + lags SUM past this ceiling
# (the schedule cannot be represented within the date range). Without a
# write-boundary check for the sum, ~11 tasks at the per-task max persist fine and
# then every recalculate_schedule throws InvalidScheduleInput → the run goes
# FAILED and Monte Carlo returns 400 until the data is hand-corrected (#1862). The
# sum is validated at write time so the failure surfaces on the offending write.
# test_scheduler_bound_parity asserts this stays in lockstep with the engine.
MAX_PROJECT_SPAN_DAYS = 366 * 1000


def validate_working_day_mask(value: int) -> None:
    """Reject a calendar bitmask with no working weekday.

    ``is_working_day`` only consults bits 0-6 (Mon-Sun), so a mask of 0 — or one
    that sets only bits >= 7 — has no working day at all. Feeding that to the CPM
    engine would drive its day-by-day calendar walk into a multi-million-iteration
    spin; reject it at the write boundary instead. See trueppm_scheduler and #749.
    """
    if value & 0b111_1111 == 0:
        raise ValidationError("working_days must set at least one weekday bit (Mon=1 … Sun=64).")


def project_span_days(
    project_id: Any,
    *,
    exclude_task_pk: Any = None,
    exclude_dependency_pk: Any = None,
    added_task_duration_days: int = 0,
    added_lag_days: int = 0,
) -> int:
    """Return an upper bound (working days) on a project's cumulative schedule span.

    Sums the durations of every live task and the absolute lag of every live
    same-project dependency — the two quantities the CPM engine adds up when it
    guards :data:`MAX_PROJECT_SPAN_DAYS`. ``added_*`` and ``exclude_*`` let a
    write path model the *post-write* state: exclude the row being edited from the
    stored sum and add the incoming value, so an update is measured against what
    it would become, not what it currently is.

    This is a deliberately conservative mirror of the engine's span bound (it does
    not fold in PERT/velocity worst-cases or planned-start offsets, which the
    engine also counts) — it exists to catch the common, high-value case (many
    max-duration tasks summing past the ceiling) at the write boundary. The engine
    remains the exhaustive backstop.

    Args:
        project_id: The project whose span to measure.
        exclude_task_pk: A task to omit from the stored duration sum (the task
            being created/updated), or ``None``.
        exclude_dependency_pk: A dependency to omit from the stored lag sum, or
            ``None``.
        added_task_duration_days: Duration (days) of the incoming/updated task to
            add to the sum.
        added_lag_days: Lag (days, signed) of the incoming/updated dependency;
            counted by absolute value like the engine.

    Returns:
        The projected total span in working days.
    """
    from django.db.models import Sum

    task_qs = Task.objects.filter(project_id=project_id, is_deleted=False)
    if exclude_task_pk is not None:
        task_qs = task_qs.exclude(pk=exclude_task_pk)
    duration_sum = task_qs.aggregate(total=Sum("duration"))["total"] or 0

    # Only same-project edges contribute to a single project's span: a
    # cross-project edge is scheduled in the program graph, not this project's
    # recalculate, so folding its lag in here would over-count.
    dep_qs = Dependency.objects.filter(
        predecessor__project_id=project_id,
        successor__project_id=project_id,
        is_deleted=False,
    )
    if exclude_dependency_pk is not None:
        dep_qs = dep_qs.exclude(pk=exclude_dependency_pk)
    lag_sum = sum(abs(lag) for lag in dep_qs.values_list("lag", flat=True))

    return duration_sum + max(0, added_task_duration_days) + lag_sum + abs(added_lag_days)


def validate_project_span(
    project_id: Any,
    *,
    exclude_task_pk: Any = None,
    exclude_dependency_pk: Any = None,
    added_task_duration_days: int = 0,
    added_lag_days: int = 0,
) -> None:
    """Reject a write whose projected project span exceeds :data:`MAX_PROJECT_SPAN_DAYS`.

    Fails early at the write boundary with an actionable message, rather than
    letting the oversized project persist and break every subsequent
    ``recalculate_schedule`` / Monte Carlo run (#1862). See
    :func:`project_span_days` for the span definition and its ``added_*`` /
    ``exclude_*`` semantics.

    Raises:
        ValidationError: If the projected span is over the cap.
    """
    span = project_span_days(
        project_id,
        exclude_task_pk=exclude_task_pk,
        exclude_dependency_pk=exclude_dependency_pk,
        added_task_duration_days=added_task_duration_days,
        added_lag_days=added_lag_days,
    )
    refuse_oversized_span(span)


def refuse_oversized_span(span: int) -> None:
    """Raise when ``span`` working days is over :data:`MAX_PROJECT_SPAN_DAYS`.

    The rule half of :func:`validate_project_span`, for a caller that already holds the
    project's stored span and adds to it itself.

    Raises:
        ValidationError: If the span is over the cap.
    """
    if span > MAX_PROJECT_SPAN_DAYS:
        raise ValidationError(
            f"Project span too large: the sum of task durations and dependency lags "
            f"({span} days) exceeds the maximum of {MAX_PROJECT_SPAN_DAYS} days. Shorten "
            "task durations or reduce lags so the schedule fits within the supported range."
        )


def three_point_estimates_ordered(
    optimistic: int | None,
    most_likely: int | None,
    pessimistic: int | None,
) -> bool:
    """Whether a task's three-point PERT estimates satisfy the engine invariant.

    Returns ``True`` when the triple is either incomplete — at least one value
    unset, which the scheduler ignores under its all-or-none rule — or fully
    present and ordered ``optimistic <= most_likely <= pessimistic``. Returns
    ``False`` only for a *complete* triple that violates the ordering, which is
    exactly the state ``trueppm_scheduler.engine._validate_project`` rejects at
    compute time.

    Centralizing the predicate keeps every write boundary consistent with the
    engine so no ingress can persist a triple the scheduler will later detonate
    on: an invalid triple in one member-project task fails the whole program's
    background recompute (#2002). The REST serializer, velocity-suggestion
    accept, and the MS Project importer all validate through this helper.
    """
    if optimistic is None or most_likely is None or pessimistic is None:
        return True
    return optimistic <= most_likely <= pessimistic


# CPM output fields and sync internals — excluded from history tracking.
# These are written by the scheduling engine via bulk_update (bypassing signals
# entirely), but also excluded defensively so any accidental .save() call in a
# CPM path can never produce misleading user-attributed audit rows.
# Fields excluded from django-simple-history tracking on all versioned models.
# CPM output fields only exist on Task; Project and Dependency use the base list.
# NOTE: simple_history's HistoricalRecords.get_instance() calls
# ``model._meta.get_field(name)`` for every entry in excluded_fields
# unconditionally (see simple_history/models.py get_extra_fields) — it does
# NOT no-op for a field the model lacks, it raises FieldDoesNotExist on the
# next post_save. So a field name may only appear in a model's excluded_fields
# list if that model actually declares it.
# ``sync_seq`` joins ``server_version`` here for the same reason: it is a
# server-owned counter, not a user-meaningful audit fact. Tracking it would also
# make it a "changed field" on literally every write, so the ADR-0217 merge would
# name it in the ``X-Merged-Concurrent-Fields`` header a client reconciles from.
_HISTORY_EXCLUDED_BASE = ["server_version", "sync_seq", "deleted_version"]


class SyncCheckpointHistory(models.Model):
    """Abstract base for a historical model: the row's two counters at write time.

    The sync upload resolves its conflict base from the client's project-scoped
    checkpoint (``last_pulled_at``, a ``sync_seq`` value) rather than a per-row save
    counter (ADR-1549, #2499). Doing that needs to know which history row was the
    current state at the checkpoint, so each history row records the ``sync_seq``
    and ``server_version`` its source row had when it was written. They are *extra*
    columns rather than tracked fields, so ``diff_against`` never reports them as a
    changed field — tracking ``sync_seq`` itself would name it in every
    ``X-Merged-Concurrent-Fields`` header (see ``_HISTORY_EXCLUDED_BASE``).

    Both are nullable: history written before ADR-1549 carries ``NULL`` and the
    resolver treats an anchor it cannot find as ambiguous (fail closed).
    """

    history_sync_seq = models.BigIntegerField(
        null=True,
        blank=True,
        editable=False,
        help_text="The source row's sync_seq when this history row was written.",
    )
    history_server_version = models.BigIntegerField(
        null=True,
        blank=True,
        editable=False,
        help_text="The source row's server_version when this history row was written.",
    )

    class Meta:
        abstract = True


def stamp_sync_checkpoint_history(
    sender: Any, instance: Any, history_instance: Any, **kwargs: Any
) -> None:
    """``pre_create_historical_record`` receiver filling :class:`SyncCheckpointHistory`.

    ``VersionedModel.save`` draws both counters before the row write, so by the
    time simple-history's ``post_save`` builds the history row they hold the values
    this write produced.
    """
    if isinstance(history_instance, SyncCheckpointHistory):
        history_instance.history_sync_seq = getattr(instance, "sync_seq", None)
        history_instance.history_server_version = getattr(instance, "server_version", None)


class SyncCheckpointHistoryManager(HistoryManager):  # type: ignore[misc]
    """History manager that stamps :class:`SyncCheckpointHistory` on the bulk path too.

    simple-history sends ``pre_create_historical_record`` only from its per-row
    ``post_save`` path, so :func:`stamp_sync_checkpoint_history` never sees a row
    written by ``bulk_history_create`` — which ``bulk_create_with_history`` and
    ``bulk_update_with_history`` both call. Left alone, those rows keep ``NULL``
    counters for good, and a row whose only history is bulk-written (a seeded task
    never saved since) has no conflict-base anchor, so every concurrent edit to it
    is refused as ambiguous (ADR-1549). Every bulk history write reaches this one
    method, so it is the single place to close that.

    The counters are read back from the source table rather than taken from the
    in-memory instances: a caller may have set ``server_version`` to an ``F()``
    expression (``_clear_sprint_ranks``) or updated the row with ``.update()`` and
    passed a refreshed instance (inbound sync). The caller has just written these
    rows inside its transaction, so the read sees exactly the values that write
    produced. Both columns are extra, untracked columns, so ``diff_against`` (and
    with it ``X-Merged-Concurrent-Fields``) is unaffected. Two statements per call,
    in the caller's transaction.
    """

    def bulk_history_create(self, objs: Any, *args: Any, **kwargs: Any) -> Any:
        objs = list(objs)
        rows = super().bulk_history_create(objs, *args, **kwargs)
        if not rows or not issubclass(self.model, SyncCheckpointHistory):
            return rows
        source = self.model.instance_type
        counters = {
            pk: (seq, version)
            for pk, seq, version in source._base_manager.filter(
                pk__in={row.id for row in rows}
            ).values_list("pk", "sync_seq", "server_version")
        }
        for row in rows:
            row.history_sync_seq, row.history_server_version = counters.get(row.id, (None, None))
        self.model.objects.bulk_update(
            rows,
            ["history_sync_seq", "history_server_version"],
            batch_size=kwargs.get("batch_size"),
        )
        return rows


# Shared suffix for every CPM output column's help_text (ADR-1152, #3578). One
# template rather than eight copies so the published contract cannot drift field by
# field — it reaches API clients through docs/api/openapi.json, where it is the only
# statement of what a null means.
CPM_OUTPUT_HELP = (
    "{what}. Read-only engine output. Null when the task is outside the "
    "schedulable set (BACKLOG status, EPIC type, a recurring template or "
    "occurrence, or soft-deleted) or has not been scheduled yet."
)

_HISTORY_EXCLUDED_TASK = [
    *_HISTORY_EXCLUDED_BASE,
    "deleted_at",
    "early_start",
    "early_finish",
    "late_start",
    "late_finish",
    "total_float",
    "free_float",
    "is_critical",
    # scheduled_start (ADR-0752) is CPM output, not a user-meaningful audit
    # fact, exactly like early_start/early_finish above — tracking it would
    # name it on every recalc in the ADR-0217 merge header.
    "scheduled_start",
    # milestone_at_day_end (#4079) is CPM output for the same reason.
    "milestone_at_day_end",
    # milestone_link_on (#5089) is CPM output too: the engine's link-instant
    # hand-back, never a user edit.
    "milestone_link_on",
    "milestone_link_at_day_end",
    # duration_is_placeholder (#2760) is server bookkeeping that only moves with a
    # `duration` write, which history already records. Tracking it would name a field
    # no client sent in the ADR-0217 merge header.
    "duration_is_placeholder",
    # Seed provenance (ADR-0786 §6). edited_at is excluded for a hard reason, not
    # to save space: it changes on *every* human write by construction, so tracking
    # it would name it in every ADR-0217 field-level merge header and make it a
    # permanent phantom conflict on every concurrent edit. The other four are
    # immutable after the write that sets them and have nothing to add to an audit.
    "source_kind",
    "source_id",
    "source_version",
    "seeded_at",
    "edited_at",
]
# ``deleted_at`` (Task, Dependency) is grouped with ``deleted_version`` as a
# tombstone-reap bookkeeping field, not a user-meaningful audit fact — the
# ``is_deleted`` transition it accompanies is already captured in history.
_HISTORY_EXCLUDED_DEPENDENCY = [
    *_HISTORY_EXCLUDED_BASE,
    "deleted_at",
    "is_driving",
    "previously_accepted",
]


#: Counters the server owns and writes with dedicated statements — an ordinary
#: ``save()`` must never carry them, or it would overwrite the atomic increment
#: (``server_version``) or the sequence allocation (``last_sync_version``,
#: ADR-0686) that ran moments earlier in the same call.
#: ``tombstone_floor`` (#2474) is raised by the tombstone reaper with a dedicated
#: ``UPDATE``; a request holding a stale in-memory ``Project`` must not lower it.
_SERVER_OWNED_FIELDS = frozenset({"server_version", "last_sync_version", "tombstone_floor"})

#: Counters a column-scoped task save (#5289) never lists itself: VersionedModel
#: bumps ``server_version`` and appends the freshly drawn ``sync_seq``.
_COLUMN_SCOPE_COUNTERS = frozenset({"server_version", "sync_seq"})


def task_column_baseline(task: Any) -> dict[str, Any]:
    """Copy every loaded, non-key column of ``task`` as it stands, keyed by attname.

    The baseline for :meth:`Task.scope_next_save_to_changes`. Deep-copied so a
    helper that mutates a list or dict column in place still reads as a change.
    """
    return copy.deepcopy(
        {
            f.attname: task.__dict__[f.attname]
            for f in task._meta.concrete_fields
            if not f.primary_key and f.attname in task.__dict__
        }
    )


#: Django app-label reference for the Project model.
#:
#: Used both as the lazy ``ForeignKey`` target and as the ``_meta.label`` compared
#: in ``VersionedModel._allocate_sequence`` — the sequence-seeding branch turns on
#: "is this row a Project?", so the comparison string and the FK target must name
#: the same model. A drifted copy would silently route Project inserts down the
#: ``allocate()`` path, where there is no row to UPDATE yet.
PROJECT_MODEL_LABEL = "projects.Project"


class ImmutableModelError(Exception):
    """Raised when code attempts to UPDATE an immutable model row.

    BaselineTask rows are written once (bulk_create at snapshot time) and must
    never be mutated — they are the historical record.  Any code path that calls
    BaselineTask.save() on an existing row has a bug; raising here surfaces it
    immediately rather than silently corrupting history.
    """


def _has_deleted_at(model: type[models.Model]) -> bool:
    """Whether ``model`` declares the ``deleted_at`` tombstone-reap clock column."""
    return any(f.attname == "deleted_at" for f in model._meta.concrete_fields)


class VersionedModel(models.Model):
    """Abstract base for all models that participate in offline sync.

    Two version fields with deliberately different jobs (ADR-0686):

    ``server_version`` counts **this row's own saves**. It starts at 1 and
    increments once per save, 1:1 with the ``HistoricalRecords`` row that save
    writes — arithmetic the ADR-0217 field-level merge depends on
    (``apps/sync/conflict.py`` slices exactly ``current - base_version`` history
    rows). It is the optimistic-lock token clients echo back as
    ``X-Base-Version``, and it is what the serializers publish.

    ``sync_seq`` is the **replication cursor**: a value drawn from the owning
    project's monotonic sequence (``Project.last_sync_version``), so every synced
    row in a project is totally ordered against every other one. The delta pull
    filters ``sync_seq__gt=since`` and reports ``last_sync_version`` as the next
    ``since``.

    The two are not interchangeable, and the reason is the bug that motivated the
    split (#2491): comparing a per-row save counter against a project-wide
    maximum is not a valid ordering, so a frequently-edited row raised the
    checkpoint above every other row's counter and those rows fell out of the
    delta permanently.

    Rows with no owning project (``PulseResponse``, ``ApiToken``, resources,
    teams, …) are outside the sync union and keep ``sync_seq = 0``; nothing reads
    it for them.

    is_deleted / deleted_version support soft-delete so the sync endpoint can
    return tombstones to mobile clients rather than silently dropping rows.
    ``deleted_version`` records the ``server_version`` at deletion as a GC marker
    only — tombstones are selected by the same ``sync_seq__gt=since`` filter and
    split on ``is_deleted``.

    Concurrency safety: server_version is updated via an atomic
    ``UPDATE … RETURNING``, so concurrent writes produce a strict order rather
    than a lost-update race. ``sync_seq`` allocation takes the owning project's
    row lock, which is what makes commit order equal allocation order.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    server_version = models.BigIntegerField(default=0, editable=False)
    #: Per-project replication cursor (ADR-0686). No ``db_index`` here — the
    #: synced models declare composite ``(owner, sync_seq, id)`` indexes in their own
    #: ``Meta``, and the ~30 non-synced VersionedModel tables need no index at all.
    sync_seq = models.BigIntegerField(default=0, editable=False)
    is_deleted = models.BooleanField(default=False, db_index=True)
    deleted_version = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        abstract = True

    def save(self, *args: Any, known_exists: bool | None = None, **kwargs: Any) -> None:
        """Advance both version fields on every save (INSERT and UPDATE).

        ``server_version`` increments atomically — this row's own save count.
        ``sync_seq`` is drawn from the owning project's sequence (ADR-0686) so the
        write is visible to the delta pull. A model outside the sync union skips
        the second step and keeps ``sync_seq = 0``.

        Args:
            known_exists: When the caller already knows whether this row exists in
                the database, pass ``True``/``False`` to skip the ``exists()`` probe
                this method otherwise runs to disambiguate INSERT from UPDATE. The
                sync upload holds a batched ``existing_by_id`` map, so it knows the
                state per row and passes it to avoid one query per row (#1527).
                Leave ``None`` (the default) for the authoritative probe — behavior
                is then byte-for-byte identical to every non-sync caller.

        On the UPDATE path the increment and read-back are a single
        ``UPDATE ... RETURNING`` round-trip (see
        :meth:`_increment_server_version_returning`), preserving the prior atomic
        ``F()`` semantics — concurrent writers serialize on the row lock and get a
        strict version order — while removing the separate refetch query (#1527).
        """
        # The ``sync_seq`` draw (an UPDATE on the owning project) and the row write
        # below are separate statements, and the delta pull is lossless only if they
        # commit together (#2617). Otherwise, in autocommit, the allocator bump
        # commits first: a pull in the gap reports ``last_sync_version = W`` while
        # the row stamped ``W`` is still invisible, the client adopts ``since = W``,
        # and ``sync_seq__gt=W`` excludes that row from every later pull. No reader
        # isolation level can close that window — a snapshot cannot reveal a row
        # that has not committed — so the writer must.
        #
        # Inside an existing transaction (every HTTP request via ATOMIC_REQUESTS,
        # and every batch writer) the statements already commit together, so the
        # block is opened ONLY in autocommit: the hot path issues no extra
        # SAVEPOINT round-trips and its error/rollback semantics are unchanged.
        using = kwargs.get("using") or router.db_for_write(type(self), instance=self)
        if transaction.get_connection(using).in_atomic_block:
            self._save_versioned(args, known_exists, kwargs)
            return
        with transaction.atomic(using=using):
            self._save_versioned(args, known_exists, kwargs)

    def _save_versioned(
        self, args: tuple[Any, ...], known_exists: bool | None, kwargs: dict[str, Any]
    ) -> None:
        """Body of :meth:`save`; must run inside a transaction (see ``save``)."""
        manager = type(self).objects  # type: ignore[attr-defined]
        # DRF's serializer.save() cannot forward an extra save() kwarg down to the
        # model, so the sync upload marks the instance instead; the marker is a
        # fallback source for ``known_exists`` and is scoped to the one instance it
        # is set on, so it cannot leak into a nested save of a different row.
        if known_exists is None:
            known_exists = getattr(self, "_sync_known_exists", None)

        if kwargs.get("update_fields") is not None:
            kwargs["update_fields"] = list(kwargs["update_fields"])
            if not kwargs["update_fields"]:
                # Django documents ``update_fields=[]`` as a no-op save. Honor it
                # *before* the counters move: otherwise the version and the cursor
                # would advance for a write that never happens (#2514).
                return
            named_counters = set(kwargs["update_fields"])
            if named_counters <= _SERVER_OWNED_FIELDS and not named_counters <= {"server_version"}:
                # Every name is a server-owned counter, so the filter below would
                # strip the list to empty and Django would skip the UPDATE: the
                # caller's ``last_sync_version`` / ``tombstone_floor`` write would
                # vanish while the version and cursor moved (#2514). Those two are
                # written only by their own queryset ``.update()`` paths, so a
                # ``save()`` naming them is a bug in the caller — refuse it before
                # any counter moves. ``["server_version"]`` alone is the touch
                # idiom and is handled on the UPDATE path below.
                raise ValueError(
                    f"{type(self).__name__}.save(update_fields={sorted(named_counters)!r}) "
                    "names only server-owned counters, which save() never writes; "
                    "write them with a queryset-level .update() call."
                )

        if kwargs.get("force_insert"):
            # Django/DRF ``create()`` always passes ``force_insert=True`` — this is
            # unambiguously an INSERT, so never spend a query probing for a row that
            # cannot yet exist (a duplicate pk would raise IntegrityError anyway).
            is_update = False
        elif known_exists is not None:
            is_update = known_exists
        else:
            is_update = bool(self.pk) and manager.filter(pk=self.pk).exists()

        if is_update:
            # UPDATE path: atomically increment and read back the new value in one
            # round-trip so concurrent writes produce a strict version order rather
            # than a lost-update race.
            self._increment_server_version_returning()
            self._allocate_sync_seq(is_insert=False)
            # Exclude the server-owned counters from the subsequent UPDATE so
            # super().save() does not overwrite the values the two statements above
            # already applied and read back. Passing update_fields also forces
            # Django to UPDATE (not INSERT) even when the instance was constructed
            # fresh with an explicit pk.
            if kwargs.get("update_fields") is not None:
                fields = [f for f in kwargs["update_fields"] if f not in _SERVER_OWNED_FIELDS]
                # The caller's list would otherwise drop the freshly allocated
                # cursor, leaving the row invisible to the delta pull (ADR-0686).
                if fields and "sync_seq" not in fields:
                    fields.append("sync_seq")
                if not fields and self.sync_seq:
                    # The caller named only ``server_version`` — the "touch"
                    # idiom ``save(update_fields=["server_version"])`` used to
                    # announce an M2M change on the parent row (``Task.save``
                    # widens it with ``edited_at``, so tasks never reach here). The
                    # version bump above already landed, but an empty list makes
                    # Django skip the UPDATE, which silently dropped the cursor just
                    # drawn: on a synced row the touch moved ``server_version`` and
                    # never reached the delta pull (#2514). Persist the cursor with
                    # a plain UPDATE so the touch is delivered, and keep Django's
                    # no-op for the rest — no signals, no history row, exactly as
                    # the touch behaved before. A model outside the sync union
                    # (``MentionGroup``) draws no cursor, so there is nothing to
                    # persist and no UPDATE is issued.
                    type(self)._base_manager.filter(pk=self.pk).update(sync_seq=self.sync_seq)
                kwargs["update_fields"] = fields
            else:
                kwargs["update_fields"] = [
                    f.attname
                    for f in self._meta.concrete_fields
                    if not f.primary_key and f.attname not in _SERVER_OWNED_FIELDS
                ]
        else:
            # INSERT path: a brand-new row has saved exactly once. Its visibility
            # to the delta pull comes from the cursor drawn below, not from this
            # counter.
            self.server_version = 1
            self._allocate_sync_seq(is_insert=True)
        super().save(*args, **kwargs)

    def _allocate_sync_seq(self, *, is_insert: bool) -> None:
        """Draw this row's sync delta cursor from its owning project (ADR-0686).

        A no-op for models outside the sync union. ``Project`` on the INSERT path
        is the one special case: it is both a synced row and the allocator's home,
        and there is no row to ``UPDATE`` yet — so its sequence is seeded in memory
        and written by the INSERT itself.
        """
        from trueppm_api.apps.sync.sequence import allocate, seed_project_sequence

        if is_insert and self._meta.label == PROJECT_MODEL_LABEL:
            seed_project_sequence(self)
            return
        allocate(self)

    def _increment_server_version_returning(self) -> None:
        """Atomically ``server_version += 1`` and read the new value in one round-trip.

        Folds the previous two-query dance (``update(server_version=F(...) + 1)``
        then a ``values_list(...).get()`` refetch) into a single
        ``UPDATE ... RETURNING`` statement (#1527). The increment stays one SQL
        expression evaluated under the row write lock, so concurrent writers still
        serialize and produce a strict version order — the lost-update guarantee is
        unchanged; only the redundant refetch query is removed.

        The statement itself lives in :func:`trueppm_api.core.db.increment_returning`,
        shared with the ``sync_seq`` allocator so the API has one raw-SQL site.
        """
        from trueppm_api.core.db import increment_returning

        model = type(self)
        version = increment_returning(model, "server_version", self.pk, instance=self)
        # ``None`` only if the pk vanished between the caller's existence check and
        # this UPDATE (e.g. a concurrent hard delete). Leave server_version
        # untouched; super().save()'s UPDATE then no-ops too.
        if version is not None:
            self.server_version = version

    def soft_delete(self) -> None:
        """Mark the row as deleted and increment server_version.

        The row is retained in the database so that the sync endpoint can
        return its ID in the 'deleted' tombstone list to mobile clients.

        A subclass that declares a ``deleted_at`` column gets it stamped here, and
        cleared again by :meth:`restore` (#2342). That column is the nightly
        tombstone reap's retention clock (``apps/sync/tasks.py``), so stamping it in
        the base class means a new synced model cannot be added to the reap registry
        with a clock its own delete path forgets to set — a NULL clock is never
        reaped, and a stale one (left by an earlier delete/restore round trip) would
        reap the row inside the grace window an offline client relies on.
        """
        self.is_deleted = True
        if _has_deleted_at(type(self)):
            # setattr: the column is declared per subclass, not on this abstract base.
            setattr(self, "deleted_at", timezone.now())  # noqa: B010
        # A row being soft-deleted was, by definition, loaded from the DB, so the
        # UPDATE path is known — skip the exists() probe (#1527).
        self.save(known_exists=True)
        # Record the version at which deletion occurred for GC purposes.
        type(self).objects.filter(pk=self.pk).update(  # type: ignore[attr-defined]
            deleted_version=self.server_version
        )
        self.deleted_version = self.server_version

    def restore(self) -> None:
        """Un-tombstone the row — the symmetric inverse of :meth:`soft_delete` (#1113).

        Clears ``is_deleted`` and the ``deleted_version`` GC marker and saves. The
        cursor ``save()`` draws is the load-bearing part: the offline sync pull
        splits rows into 'updated' (live) vs 'deleted' buckets purely on the current
        ``is_deleted`` value, gated by ``sync_seq__gt=since`` (ADR-0686) — so a
        restored row re-materializes on the client's next delta without any
        special-casing (ADR-0202). A row being restored was, by definition, loaded from
        the DB, so the UPDATE path is known — skip the exists() probe.
        """
        self.is_deleted = False
        self.deleted_version = None
        if _has_deleted_at(type(self)):
            setattr(self, "deleted_at", None)  # noqa: B010
        self.save(known_exists=True)


# ---------------------------------------------------------------------------
# Short ID helpers
# ---------------------------------------------------------------------------


def _next_short_id(project_id: uuid.UUID | str) -> str:
    """Atomically allocate the next short_id for a project.

    Increments Project.object_sequence and reads the new value back in one
    ``UPDATE ... RETURNING`` round-trip (#2343). The statement still takes the
    project row's write lock, so concurrent creates serialize and the sequence
    stays contiguous. Returns an 8-character uppercase hex string.
    """
    return f"{draw_project_sequence(project_id, 'object_sequence'):08X}"


def draw_project_sequence(project_id: uuid.UUID | str, field_name: str, by: int = 1) -> int:
    """Advance one ``Project`` counter by ``by``; return the new value (single statement).

    A batch caller reserves the block ``[new - by + 1, new]``.

    Raises ``Project.DoesNotExist`` when the project is absent, matching the
    previous UPDATE-then-``.get()`` behavior callers saw.
    """
    from trueppm_api.core.db import increment_returning

    seq = increment_returning(Project, field_name, project_id, by=by)
    if seq is None:
        raise Project.DoesNotExist(f"Project {project_id} does not exist")
    return seq


def _next_risk_short_id(project_id: uuid.UUID | str) -> str:
    """Atomically allocate the next risk short_id for a project (#929).

    Risks use a *dedicated* decimal counter (``Project.risk_sequence``), separate
    from the shared hex ``object_sequence`` used by Tasks and Sprints. The VoC
    panel on #929 settled the format: decimal, contiguous (gaps only from
    deletion), immutable for the life of the risk. We therefore store the raw
    sequence integer as a string (e.g. ``"7"``); the ``R-007`` / ``<CODE>-R-007``
    display forms are server-owned serializer fields so a headless/MCP client
    reads the identifier rather than re-deriving it (the bug this fixes was three
    web formatters independently mis-parsing the hex scheme as decimal).
    """
    return str(draw_project_sequence(project_id, "risk_sequence"))


def format_short_id_display(raw: str, prefix: str) -> str:
    """Decode a hex ``object_sequence`` short id into its display form (#2430, #2671).

    Tasks and Sprints share the hex ``object_sequence`` counter (``_next_short_id``
    above) — an 8-character zero-padded hex string, so the tenth object's raw
    ``short_id`` is ``0000000A``. This is the single decode routine every
    surface that renders such a short id must call: it decodes the sequence
    back to the integer it always was and renders it unpadded with the
    entity's marker, so the reference reads ``T-10`` / ``SP-10`` rather than
    the internal-looking hex. Server-owned so every client (web, mobile, MCP)
    renders the same string — #2430 fixed this once for Task's own serializer
    field, but #2671 found the identical naive ``f"SP-{sprint.short_id}"``
    shape hand-rolled at three more call sites (the Sprint serializer, the
    ``/me/active-sprints/`` card, and the sprint carryover preview), which is
    exactly the failure mode #929 already paid for on risks. Route every
    caller through this one function instead of re-deriving it.

    Falls back to the raw value for a non-hex short_id (hand-seeded or
    imported row) rather than blanking the reference.
    """
    if not raw:
        return ""
    try:
        return f"{prefix}-{int(raw, 16)}"
    except ValueError:
        return f"{prefix}-{raw}"


def format_risk_short_id_display(raw: str) -> str:
    """Render a risk's decimal ``short_id`` as ``R-007`` (#929).

    Risks do not share the hex task/sprint counter: their raw ``short_id`` is a
    decimal sequence, padded to three digits and overflowing naturally past 999
    (``R-1000``). The single routine for every surface that names a risk, the
    risk counterpart of :func:`format_short_id_display`. Falls back to the raw
    value for a non-numeric id rather than blanking the reference.
    """
    if not raw:
        return ""
    if raw.isdigit():
        return f"R-{int(raw):03d}"
    return f"R-{raw}"


def format_qualified_ref(code: str, display: str) -> str:
    """Prefix a display reference with its project key — ``PLAT-T-10`` (ADR-1237).

    The form ``GET /api/v1/resolve/`` accepts back as ``ref``. Falls back to the
    bare display form when the project has no key, so a reference is never blank
    just because a key is unset.
    """
    return f"{code}-{display}" if code and display else display


def format_stored_task_display(stored: str) -> str:
    """Display form of a task short id snapshotted as ``"T-<hex>"`` (#3888).

    ``SprintTaskOutcome.task_short_id`` and the sprint-review rows freeze the task
    reference as ``f"T-{task.short_id}"`` — the raw hex with a ``T-`` marker
    (``T-0000000A``), not the decoded ``T-10``. Rows are immutable once written, so
    the decode happens at read time: strip the marker, then decode as
    :func:`format_short_id_display` does. A bare hex value (no marker) is accepted
    too. A hex string never starts with ``T-``, so the strip is unambiguous.
    """
    if not stored:
        return ""
    raw = stored[2:] if stored.startswith("T-") else stored
    return format_short_id_display(raw, "T")


def format_qualified_task_ref(task: Any) -> str:
    """The qualified reference of a ``Task`` row whose ``project`` is loaded.

    For payloads built outside ``TaskSerializer`` (dependency rows, the driving
    chain) that name a task and would otherwise carry only its UUID. Reads
    ``task.project.code``, so the caller must ``select_related("project")`` or
    pass rows from one already-loaded project.
    """
    project = getattr(task, "project", None)
    return format_qualified_ref(
        getattr(project, "code", "") or "", format_short_id_display(task.short_id, "T")
    )


def qualified_task_refs(project: Any, task_ids: Any, *, live_only: bool = False) -> dict[str, str]:
    """``{task_id: qualified reference}`` for ids of ``project``'s tasks, in one query.

    For engine payloads, which name tasks by id alone. An id that is not a task of
    this project is absent, so callers choose their own blank. An id that is not a
    UUID at all is dropped before the query: a persisted forecast distribution is
    free-form JSON, and ``pk__in`` on a UUID column raises ``ValidationError`` (a 400
    on the Monte Carlo ``latest`` read) rather than matching nothing.

    ``live_only`` also leaves out soft-deleted tasks, for a payload that must not
    serve anything about one.
    """
    valid_ids = []
    for task_id in task_ids:
        try:
            valid_ids.append(uuid.UUID(str(task_id)))
        except ValueError:
            continue
    tasks = Task.objects.filter(project=project, pk__in=valid_ids)
    if live_only:
        tasks = tasks.filter(is_deleted=False)
    rows = tasks.values_list("pk", "short_id")
    return {
        str(pk): format_qualified_ref(project.code, format_short_id_display(short_id, "T"))
        for pk, short_id in rows
    }


# ---------------------------------------------------------------------------
# Calendar
# ---------------------------------------------------------------------------


class Calendar(VersionedModel):
    """Working calendar definition.

    Defines which days of the week are working days and hours per day.
    Exception date ranges (holidays, shutdowns) live in CalendarException.
    """

    name = models.CharField(max_length=255)
    # Bitmask: Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64
    working_days = models.SmallIntegerField(
        default=31,  # Mon–Fri
        help_text="Bitmask: Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64",
        validators=[validate_working_day_mask],
    )
    hours_per_day = models.FloatField(default=8.0)
    timezone = models.CharField(max_length=64, default="UTC")

    class Meta:
        db_table = "projects_calendar"

    def __str__(self) -> str:
        return self.name


class CalendarException(models.Model):
    """A non-working date range (holiday, shutdown) within a calendar."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    calendar = models.ForeignKey(Calendar, on_delete=models.CASCADE, related_name="exceptions")
    exc_start = models.DateField()
    exc_end = models.DateField()
    description = models.CharField(max_length=255, blank=True)

    class Meta:
        db_table = "projects_calendar_exception"

    def __str__(self) -> str:
        return f"{self.calendar} exception {self.exc_start} to {self.exc_end}"


class CalendarRole(models.TextChoices):
    """The part an applied calendar plays in a project's composed mask (#906, ADR-0251).

    ``PROJECT`` is reserved for the base ``Project.calendar`` FK — it is never
    stored on a ``ProjectCalendarLayer`` row (the layer table holds overlays
    only). ``HOLIDAYS`` and ``WORKSPACE`` are display/grouping labels; they do
    NOT affect composition, which is order-independent (mask AND, exception union).
    """

    PROJECT = "project", "Project"
    HOLIDAYS = "holidays", "Holidays"
    WORKSPACE = "workspace", "Workspace / shutdown"


_HISTORY_EXCLUDED_METHODOLOGY_STAMP = [
    "methodology_set_at",
    "methodology_set_by_label",
    "methodology_origin_unknown",
]


class MethodologyStampedModel(VersionedModel):
    """Remembers who last set ``methodology``, and when (ADR-1721).

    The change is also in simple-history, but ``HistoricalProject`` rows are purged after
    ``HISTORY_RETENTION_DAYS`` (90 by default), so history cannot tell "never changed" from
    "changed before the purge". The stamp outlives the purge.

    "Set" means a change of the stored value, or a person naming the value: at create (the
    caller adds :func:`methodology_stamp` to the new row), or on an update that repeats
    the stored value while nothing is recorded yet (the caller sets
    ``methodology_supplied`` before ``save()``). A create that fills the value from a
    default, a template, a seed, an import or ``copy_settings_from`` records nothing.
    """

    # Not a column. True for one save() when the write named ``methodology`` itself, so
    # that choosing the value already stored can be told from not choosing at all (#3430).
    methodology_supplied = False

    methodology_set_at = models.DateTimeField(null=True, blank=True, editable=False)
    # A name, not a foreign key: it has to survive the account being deleted. Blank when no
    # signed-in person made the change.
    methodology_set_by_label = models.CharField(
        max_length=255, blank=True, default="", db_default="", editable=False
    )
    # True only on a row that predates the stamp and whose history no longer reaches back
    # to its creation. It keeps "nobody changed it" from being claimed without evidence,
    # and the next change clears it. Never sent to clients (the response omits ``set_at``).
    methodology_origin_unknown = models.BooleanField(
        default=False, db_default=False, editable=False
    )

    class Meta:
        abstract = True

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Stamp when ``methodology`` moves, or is first named at its stored value.

        Compared with the stored row, not with the value this instance was loaded with: a
        full save from a stale instance puts the old methodology back, and that is a change.
        """
        requested = kwargs.get("update_fields")
        if not self._state.adding and (requested is None or "methodology" in requested):
            stored = (
                type(self)  # type: ignore[attr-defined]
                .objects.filter(pk=self.pk)
                .values_list("methodology", "methodology_set_at")
                .first()
            )
            if stored is not None and (
                stored[0] != self.methodology  # type: ignore[attr-defined]
                # A repeat of the stored value records only the first time, so a client
                # that resends it cannot take the attribution from whoever set it.
                or (self.methodology_supplied and stored[1] is None)
            ):
                for name, value in methodology_stamp().items():
                    setattr(self, name, value)
                self.methodology_origin_unknown = False
                if requested is not None:
                    kwargs["update_fields"] = [*requested, *_HISTORY_EXCLUDED_METHODOLOGY_STAMP]
        self.methodology_supplied = False
        super().save(*args, **kwargs)


def methodology_stamp() -> dict[str, Any]:
    """The stamp columns for a methodology a person is setting right now."""
    return {
        "methodology_set_at": timezone.now(),
        "methodology_set_by_label": _signed_in_person_label(),
    }


def _signed_in_person_label() -> str:
    """Name of the person whose request this is, or ``""`` outside one.

    Reads the request simple-history already tracks, so the stamp and ``history_user``
    cannot name different people. A worker has no request, and an API token is not its
    owner signing in, so an import, a system write or a token write is recorded without
    a name. Falls back to the username and never the email: readers of this name cannot
    necessarily read the address.
    """
    request = getattr(HistoricalRecords.context, "request", None)
    user = getattr(request, "user", None)
    if user is None or not user.is_authenticated:
        return ""
    from trueppm_api.apps.projects.authentication import API_TOKEN_REQUEST_MARKER

    if getattr(request, API_TOKEN_REQUEST_MARKER, False):
        return ""
    return str(user.get_full_name().strip() or user.get_username())[:255]


class ProjectCalendarLayer(VersionedModel):
    """An overlay calendar applied on top of a project's base calendar (#906, ADR-0251).

    The project's effective non-working mask for CPM is the overlay (union) of its
    base ``Calendar`` plus every applied overlay: a day is non-working if *any*
    applied calendar marks it so (masks AND-composed, exception ranges unioned).
    Because composition is commutative, ``sort_order`` is a **display** ordering
    only — it never changes the computed schedule.

    A shared library ``Calendar`` may be a base for one project and an overlay for
    another, so ``role`` lives on the application (this row), not on the calendar.
    """

    project = models.ForeignKey("Project", on_delete=models.CASCADE, related_name="calendar_layers")
    # PROTECT so a library calendar in use as an overlay cannot be deleted out
    # from under a project — parity with Project.calendar.
    calendar = models.ForeignKey(
        Calendar, on_delete=models.PROTECT, related_name="applied_to_layers"
    )
    role = models.CharField(
        max_length=16,
        choices=CalendarRole.choices,
        default=CalendarRole.HOLIDAYS,
    )
    sort_order = models.PositiveSmallIntegerField(default=0)

    class Meta:
        db_table = "projects_project_calendar_layer"
        ordering = ["sort_order"]
        constraints = [
            models.UniqueConstraint(
                fields=["project", "calendar"],
                name="uniq_project_calendar_layer",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.project} +{self.role} {self.calendar}"


# ---------------------------------------------------------------------------
# Project
# ---------------------------------------------------------------------------


class Methodology(models.TextChoices):
    """Project planning methodology preset (ADR-0041).

    Controls default tab visibility in the project workspace. The API
    surface is unchanged — any view remains reachable via direct URL
    regardless of methodology. Per-user overrides (issue #220) layer on
    top of the methodology defaults.
    """

    WATERFALL = "WATERFALL", "Waterfall"
    AGILE = "AGILE", "Agile"
    HYBRID = "HYBRID", "Hybrid"


class BoardCadence(models.TextChoices):
    """How the board runs work — sprint cadence vs continuous flow (ADR-0164, #410).

    Orthogonal to ``Methodology``: ``methodology`` is the planning preset that drives
    tab visibility (ADR-0041); ``board_cadence`` decides whether the board carries the
    sprint chrome (panel, burndown, sprint header) or runs continuous-flow Kanban that
    hides it and leans on the flow-analytics panel. Only meaningful for AGILE/HYBRID
    projects — WATERFALL already hides sprints via ``methodology``. ``SPRINT`` is the
    default so every pre-existing project keeps its current behavior.
    """

    SPRINT = "sprint", "Sprint-based"
    CONTINUOUS = "continuous", "Continuous flow (Kanban)"


class DurationChangePercentPolicy(models.TextChoices):
    """How ``percent_complete`` reacts when a task's ``duration`` changes (ADR-0151, #414).

    The non-null root of the Workspace → Program → Project inheritance chain;
    resolved computed-on-read in ``apps.projects.task_duration_settings``.

    - ``KEEP`` (default): the PM-entered ``%`` is the source of truth and is left
      untouched — extending a 30%/5d task to 10d still reads 30%. This locks
      today's de-facto behavior as an explicit decision.
    - ``PRORATE``: scale ``%`` by the duration ratio so earned-value stays
      proportional (``new% = old% * old_dur / new_dur``).
    - ``CONFIRM``: the server keeps ``%`` and records the change; the *client*
      offers an inline opt-in re-estimate. The server never auto-mutates, so the
      contract is uniform across web/mobile/MCP (mobile treats CONFIRM as KEEP).
    """

    KEEP = "keep", "Keep percent-complete"
    PRORATE = "prorate", "Prorate percent-complete"
    CONFIRM = "confirm", "Confirm percent-complete (client prompt)"


class EstimationScale(models.TextChoices):
    """Story-point estimation vocabulary (ADR-0510, #2027).

    The non-null root of the Workspace → Program → Project inheritance chain,
    resolved computed-on-read in ``apps.projects.estimation_scale``. Governs only
    the *input widget shape* and *display label* a client renders for the stored
    integer ``story_points`` — never the stored value or any velocity/rollup math.
    T-shirt sizes carry a hidden numeric map (client-side, ``lib/storyPoints.ts``):
    XS→1, S→2, M→3, L→5, XL→8, so ``story_points`` stays an integer under every
    scale and off-scale legacy values still display (no backend validation of
    on-scale membership — the scale constrains the picker, not the domain). The one
    exception is an estimation-poker card, checked against ``SCALE_CARD_VALUES``.
    """

    FIBONACCI = "fibonacci", "Fibonacci (1, 2, 3, 5, 8, 13, 21)"
    LINEAR = "linear", "Linear (1-10)"
    TSHIRT = "tshirt", "T-shirt (XS-XL)"


class DurationChangeSource(models.TextChoices):
    """What triggered a :class:`TaskDurationChangeEvent` (ADR-0151).

    Only ``USER_EDIT`` is emitted in 0.3 — a CPM cascade moves dates, not planned
    durations, so it records no events (ADR-0151 §5). ``CPM_CASCADE`` is reserved
    so a future engine that persists recomputed leaf durations via ``bulk_update``
    can record them without a schema change.
    """

    USER_EDIT = "user_edit", "User edit"
    CPM_CASCADE = "cpm_cascade", "CPM cascade"


class Health(models.TextChoices):
    """User-visible health state for a Program or Project (issue #523).

    ``AUTO`` defers to a future rollup computation; the explicit values are
    PM overrides that surface immediately in lists and dashboards. Shared
    between Program (this MR) and Project (queued under #520) so the same
    chip palette + UI labels can apply to both.
    """

    AUTO = "AUTO", "Auto"
    ON_TRACK = "ON_TRACK", "On track"
    AT_RISK = "AT_RISK", "At risk"
    CRITICAL = "CRITICAL", "Critical"


class Visibility(models.TextChoices):
    """Workspace-vs-private visibility scope (issue #523, enforced by ADR-1434).

    ``WORKSPACE`` means any active workspace member (not a guest) can list and
    retrieve the project/program *record*, read-only, without a membership row.
    ``PRIVATE`` (the default) keeps the record membership-scoped. Neither value
    reaches child data: tasks, board, schedule, rollups and the board WebSocket
    are membership-scoped either way. A program member still sees a PRIVATE
    project of that program as a row in the program's project list.
    """

    WORKSPACE = "WORKSPACE", "Workspace"
    PRIVATE = "PRIVATE", "Private"


class DefaultView(models.TextChoices):
    """Stated landing-view preference for a project (issue #520).

    **A hint only; nothing navigational reads this.** ``/projects/:id`` opens the
    view the viewer last used there, else their role-context lens's default, else
    Overview (ADR-0162): the viewer's own place and lens win over any project-wide
    preference. The only consumer is cosmetic: the web blank-schedule facts strip
    names the value beside the horizon so an empty ruler has something to explain
    it. The field stays writable because it is a real project-level statement of
    intent; do not describe it as driving which tab loads first.
    """

    SCHEDULE = "SCHEDULE", "Schedule"
    BOARD = "BOARD", "Board"
    TABLE = "TABLE", "Table"
    OVERVIEW = "OVERVIEW", "Overview"


class RollupKpi(models.TextChoices):
    """KPIs that can be enabled on the program-overview rollup (ADR-0169, #527).

    The set is closed — the serializer rejects unknown identifiers. Three KPIs
    that touched team-boundary or aggregation-correctness concerns were
    deliberately excluded after the VoC panel (``team_velocity``,
    ``scope_change_count``, ``resource_utilization``); follow-up issues will
    decide whether they re-enter through a different scope.
    """

    SCHEDULE_VARIANCE = "schedule_variance", "Schedule variance (SV)"
    COST_VARIANCE = "cost_variance", "Cost variance (CV)"
    BUDGET_UTILIZATION = "budget_utilization", "Budget utilization"
    SCHEDULE_HEALTH = "schedule_health", "Schedule health"
    CRITICAL_TASKS = "critical_tasks", "Critical task count"
    AT_RISK_TASKS = "at_risk_tasks", "At-risk tasks"
    BASELINE_VARIANCE = "baseline_variance", "Baseline variance"
    RISK_SCORE = "risk_score", "Risk score"
    MILESTONE_HEALTH = "milestone_health", "Milestone health"
    P80_COMPLETION = "p80_completion", "P80 completion date"
    OPEN_RISKS = "open_risks", "Open risks"


class AggregationPolicy(models.TextChoices):
    """How project health combines into the program health dot (ADR-0169, #527).

    ``WORST`` is the default and the only policy that does not dilute a single
    critical project — recommended for adoption by Sarah/Marcus, see the VoC
    panel notes in the ADR. The remaining policies are exposed because some
    program managers explicitly want them for client-facing rollups (a small
    fit-out should not drag down a large shell-and-core program).
    """

    WORST = "worst", "Worst-case"
    AVERAGE = "average", "Average"
    WEIGHTED_BY_BUDGET = "weighted_by_budget", "Budget-weighted"
    TASK_WEIGHTED = "task_weighted", "Task-weighted"


class SlipPropagation(models.TextChoices):
    """What a program does when a cross-project dependency slips (#529).

    The closed set is the union of "no action / surface / enforce" — three
    rungs the PM can step through as a program matures. ``WARN`` is the
    default because it matches how the program shell already renders a slip
    indicator on the program overview; ``NONE`` and ``BLOCK`` are explicit
    opt-outs in either direction.
    """

    NONE = "none", "No action"
    WARN = "warn", "Warn only"
    BLOCK = "block", "Block new links"


class Program(MethodologyStampedModel):
    """Named grouping of related projects for one PM or program team (ADR-0070).

    A program is the OSS unit of coordination — one PM's set of related
    projects with a shared backlog (#501), program-level membership, and
    a future combined burndown (0.3). Portfolio (cross-program governance,
    PMO oversight, multi-tenancy) is Enterprise scope per the Two-Repo Rule.

    Projects are optional members: ``Project.program=NULL`` is a fully
    supported standalone project. No existing rows are migrated when this
    model is added — assignment is at the PM's discretion.

    The OWNER membership row is created in the same transaction as the
    Program (see ``access.services.create_program``) so a Program can never
    exist without at least one Owner who can manage it.
    """

    name = models.CharField(max_length=255)
    description = models.TextField(blank=True, default="")
    # The program KEY (ADR-1237) — the wire name stays ``code``. A slug
    # (``atlas-platform-launch``) addressing this program in URLs, and the natural
    # key seed re-import upserts on. Written only through
    # ``services.assign_key()``, which also records it as an ``ObjectKey`` row;
    # the column is the denormalized *current* key.
    #
    # Unique, case-insensitively, across the install. #2025 made it non-unique
    # because the model had no workspace to scope a constraint to; ``Workspace`` is
    # now a singleton and hosted multi-tenancy is schema-per-tenant, so
    # "unique across the install" is "unique per workspace" and that reason no
    # longer holds. The constraint excludes ``""`` for one release (see
    # ``Meta.constraints``) so a pre-0.4 pod can still insert a blank during a
    # rolling upgrade; the service heals it on the next touch.
    code = models.CharField(max_length=40, blank=True, default="")
    methodology = models.CharField(
        max_length=16,
        choices=Methodology.choices,
        default=Methodology.HYBRID,
    )
    # Optional program-level override of the iteration-container label (ADR-0116,
    # #1106). NULL = inherit the workspace default; a value overrides it for every
    # project in this program whose own override is NULL. Display-only (ADR-0038/0111).
    iteration_label = models.CharField(  # noqa: DJ001 — null distinguishes "inherit" from ""
        max_length=32, null=True, blank=True
    )
    # Per-scope sharing overrides (ADR-0135, #978). NULL = inherit the workspace
    # value; True/False = explicit override for this program. The effective value
    # is resolved computed-on-read in ``apps.projects.sharing_settings`` and
    # exposed via the serializer's ``effective_*``/``inherited_*`` fields; clients
    # never re-implement the precedence. Not in ``_HISTORY_EXCLUDED_BASE``, so
    # every override write is captured by HistoricalRecords (audit requirement).
    public_sharing = models.BooleanField(null=True, blank=True)
    allow_guests = models.BooleanField(null=True, blank=True)
    # Per-scope Monte Carlo forecast-history overrides (ADR-0144, #1232). NULL =
    # inherit the workspace value; a non-null value overrides it for every project
    # in this program whose own override is NULL. Resolved computed-on-read in
    # ``scheduling.forecast_history_settings`` and surfaced via the serializer's
    # ``effective_mc_history_*``/``inherited_mc_history_*`` fields. No override_policy
    # on Program — only the root Workspace defines the policy (matching ADR-0135).
    mc_history_enabled = models.BooleanField(null=True, blank=True)
    mc_history_retention_cap = models.PositiveIntegerField(null=True, blank=True)
    mc_history_attribution_audience = models.CharField(  # noqa: DJ001 — null = inherit
        max_length=16,
        choices=MCAttributionAudience.choices,
        null=True,
        blank=True,
    )
    # Per-scope duration-change percent policy override (ADR-0151, #414). NULL =
    # inherit the workspace value; a non-null value overrides it for every project
    # in this program whose own override is NULL. Resolved computed-on-read in
    # ``apps.projects.task_duration_settings``. Not in ``_HISTORY_EXCLUDED_BASE``,
    # so each admin override write is captured by HistoricalRecords (audit).
    task_duration_change_percent_policy = models.CharField(  # noqa: DJ001 — null = inherit
        max_length=16,
        choices=DurationChangePercentPolicy.choices,
        null=True,
        blank=True,
    )
    # Per-scope estimation-scale override (ADR-0510, #2027). NULL = inherit the
    # workspace value; a non-null value overrides it for every project in this
    # program whose own override is NULL. Resolved computed-on-read in
    # ``apps.projects.estimation_scale``. Display/input-only — governs which point
    # widget clients render, never the stored integer ``story_points``. Not in
    # ``_HISTORY_EXCLUDED_BASE``, so each override write is captured (audit).
    estimation_scale = models.CharField(  # noqa: DJ001 — null = inherit
        max_length=16,
        choices=EstimationScale.choices,
        null=True,
        blank=True,
    )
    # Per-scope near-critical float threshold override, in working days (ADR-1381
    # amendment, #4907). NULL = inherit the workspace value; a non-null value
    # overrides it for every project in this program whose own override is NULL.
    # Resolved computed-on-read in ``apps.projects.near_critical_threshold``. Display
    # band only — never moves a date. Captured by HistoricalRecords (audit).
    near_critical_threshold_days = models.PositiveSmallIntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(1), MaxValueValidator(260)],
    )
    # Per-scope sprint-picker "Ready only" default override (ADR-0758, #2670). NULL
    # = inherit the workspace value; a non-null value overrides it for every
    # project in this program whose own override is NULL. Resolved computed-on-read
    # in ``apps.projects.sprint_picker_settings``. Not in ``_HISTORY_EXCLUDED_BASE``,
    # so each override write is captured (audit).
    sprint_picker_ready_only_default = models.BooleanField(null=True, blank=True)
    # Per-scope attachment-policy overrides (ADR-0153, #976). ``attachments_enabled``
    # NULL = inherit the workspace value; True/False = explicit override for every
    # project in this program whose own override is NULL. ``allowed_attachment_types``
    # is tri-state: NULL = inherit, [] = explicit empty (no type allowed), [...] =
    # explicit set. Resolved computed-on-read in ``apps.projects.attachment_policy``
    # and surfaced via the serializer's ``effective_*``/``inherited_*`` fields. Not in
    # ``_HISTORY_EXCLUDED_BASE``, so every override write is captured (audit). No
    # override_policy on Program — only the root Workspace defines it (ADR-0135).
    attachments_enabled = models.BooleanField(null=True, blank=True)
    allowed_attachment_types = ArrayField(
        models.CharField(max_length=255),
        null=True,
        blank=True,
    )
    # Program-scope MCP/agent read consent (ADR-0678, #2482). NULL = *no opinion*
    # (never "yes"); False = this program and every project under it are closed to
    # agent reads. Unlike the override-style settings above, the cascade is
    # RESTRICTIVE-ONLY: the effective value ANDs every scope, so a program can deny
    # for its projects but can never re-enable one that denied for itself. Resolved
    # computed-on-read in ``apps.projects.mcp_settings``. Not in
    # ``_HISTORY_EXCLUDED_BASE`` — a consent control whose flips are not audited is
    # not a consent control.
    mcp_enabled = models.BooleanField(null=True, blank=True)
    # Program-level working-calendar override (ADR-0441, #1987). NULL = inherit the
    # workspace calendar; a value overrides it for every project in this program whose
    # own ``Project.calendar`` is NULL. The effective base calendar CPM schedules
    # against is resolved computed-on-read in ``apps.projects.calendar_settings``
    # (project ?? program ?? workspace ?? system default) and exposed via the
    # serializer's ``effective_calendar``/``inherited_calendar``/``calendar_source``
    # fields; clients never re-implement the precedence. PROTECT so a Calendar still in
    # use as a program default cannot be deleted out from under a live schedule.
    calendar = models.ForeignKey(
        "projects.Calendar",
        on_delete=models.PROTECT,
        related_name="programs",
        null=True,
        blank=True,
    )
    # PM override for the program health chip. Defaults to AUTO so existing rows
    # render via the (future) rollup rather than implying a manual judgment.
    health = models.CharField(
        max_length=16,
        choices=Health.choices,
        default=Health.AUTO,
    )
    # The program's single headline target finish date (#560). A program spans
    # projects with independent CPM schedules, so there is no computed program
    # end date — the PM sets one explicitly to answer "what's in flight and when
    # is it supposed to finish?" (Jordan, VoC !291). Nullable: most programs run
    # open-ended. ADMIN+ to set (gated by the viewset's IsProgramAdmin on update).
    # A target_milestone FK is a deferred follow-up — see #560.
    target_date = models.DateField(null=True, blank=True)
    # Listing scope (ADR-1434). WORKSPACE = the program record is listable and
    # retrievable, read-only, by any active workspace member; PRIVATE = members
    # only. Defaults to PRIVATE so no program becomes workspace-visible without an
    # admin choosing it. Enforced in ProgramViewSet.get_queryset + its retrieve gate.
    visibility = models.CharField(
        max_length=16,
        choices=Visibility.choices,
        default=Visibility.PRIVATE,
    )
    # Accent color as #RRGGBB hex, or null (#698). Drives the program-scoped
    # identity square on the list card and rollup-chart accents. Null = unset,
    # which the card renders as a health-tinted neutral — distinct from "" so
    # the General settings swatch picker can show "no color chosen". Mirrors
    # the ``Task.color`` phase-accent pattern below.
    color = models.CharField(  # noqa: DJ001 — null is the only "unset" value; blank is not admissible
        max_length=7,
        null=True,
        blank=True,
        help_text="Program accent color as #RRGGBB hex, or null when unset.",
    )
    # Rollup config (ADR-0169, #527) — controls which KPIs appear on the
    # program overview and how project health is aggregated into the program
    # health dot. Stored as two columns on Program so the existing
    # HistoricalRecords audit and ``server_version`` bump on save() cover both
    # without a side table. Values are seeded methodology-aware by the
    # ``rollup_config_defaults`` helper (data migration + post_save signal).
    rollup_enabled_kpis = models.JSONField(default=list, blank=True)
    rollup_aggregation_policy = models.CharField(
        max_length=24,
        choices=AggregationPolicy.choices,
        default=AggregationPolicy.WORST,
    )
    # Risk & deps policy (#529) — controls cross-project dependency slip
    # behaviour at the program boundary. Two columns on Program for the same
    # reason as the rollup config above: HistoricalRecords gives audit for
    # free, and ``server_version`` bumps on save() so the sync protocol fans
    # out. No methodology-aware seeding — the static defaults (``WARN`` / 3
    # days) match the issue spec for both new and existing rows.
    risk_slip_propagation = models.CharField(
        max_length=8,
        choices=SlipPropagation.choices,
        default=SlipPropagation.WARN,
    )
    risk_escalation_days = models.PositiveSmallIntegerField(
        default=3,
        validators=[MinValueValidator(1), MaxValueValidator(30)],
    )
    # The single "Program lead" displayed on Settings → General (and the future
    # program header). A UI affordance pointing to one accountable person — it
    # grants nothing. Distinct from ``created_by`` (immutable historical fact)
    # and from OWNER membership rows (multiple owners are allowed; lead names
    # one). Deliberately NOT called "Program Manager": that is the program-scoped
    # label ``_PROGRAM_ROLE_LABELS`` gives ordinal 300 (``Role.ADMIN``), and the
    # two shared the phrase inside one dialog until #3513. Mirrors
    # ``Project.lead``, which is surfaced as "Project lead". SET_NULL so a user
    # account deletion does not break programs they once led.
    lead = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="programs_led",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="programs_created",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    # Lifecycle (#530). A closed program is read-only at the program-shell
    # level (members, settings, ceremonies); child projects are intentionally
    # not cascaded — they often outlive the program structure (re-org, hand-off).
    # The UI dialog explicitly warns "projects remain active." See
    # ``IsProgramNotClosed`` for the write-side enforcement.
    is_closed = models.BooleanField(default=False, db_index=True)
    closed_at = models.DateTimeField(null=True, blank=True)
    closed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="programs_closed",
    )

    # The anchor date a bundled sample's relative dates were resolved against
    # (ADR-1175, #3481). Set by the seed importer on a sample import only; NULL on
    # every program a person created, and NULL for samples loaded before #3481 —
    # those cannot be re-anchored and the banner says so rather than guessing.
    #
    # ADR-0114 authors seed dates as offsets from an anchor resolved at *import
    # day*, which makes a freshly loaded demo current and then lets it rot: seven
    # weeks later the sample shows an "Active" sprint that completed six weeks ago.
    # Persisting the anchor is what makes the drift computable — ``today - anchor``
    # is the delta ``shift_sample_dates`` applies, and advancing this field to today
    # in the same transaction is what makes that action idempotent (a second call
    # computes a zero delta and writes nothing).
    sample_anchor_date = models.DateField(null=True, blank=True)

    # Program Trash (#2587). Mirrors ``Project.deleted_at``/``deleted_by``: stamped
    # by the soft-delete paths, cleared on restore, NULL while the row is live and
    # for programs deleted before these columns existed. Programs have no retention
    # purge, so ``deleted_at`` is display-only ("Deleted 3 days ago"), never a
    # reap clock.
    deleted_at = models.DateTimeField(null=True, blank=True)
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="programs_deleted",
    )
    # The projects this program's delete detached (``program = NULL``), recorded so
    # ``POST /programs/{id}/restore/`` can re-attach them. Both delete paths detach
    # deliberately — ``delete_program_cascade`` so no live project points at a
    # tombstone, ``soft_delete_program_subtree`` (ADR-0726 §3) so a project restored
    # on its own comes back standalone — which is exactly why the link has to be
    # written down: after the detach nothing else remembers it. Nullable rather than
    # ``default=list`` so a pod from before this column can still INSERT a program
    # during a rolling upgrade (migration rule 8). NULL and ``[]`` mean the same.
    detached_project_ids = ArrayField(models.UUIDField(), null=True, blank=True)

    history = HistoricalRecords(
        # Both are bookkeeping for the is_deleted transition history already
        # records, the same reason Project excludes ``deleted_at``.
        excluded_fields=[
            *_HISTORY_EXCLUDED_BASE,
            *_HISTORY_EXCLUDED_METHODOLOGY_STAMP,
            "deleted_at",
            "detached_project_ids",
        ]
    )

    class Meta:
        db_table = "projects_program"
        ordering = ["name"]
        constraints = [
            # ROLLING-UPGRADE WINDOW (migration rule 8, ADR-1237 §4). The blank
            # exclusion exists because ``values-prod.yaml`` runs two API replicas
            # under the default RollingUpdate, so a pre-0.4 pod can still create a
            # program with ``code=""`` after this constraint lands; a full index
            # would 500 its second such create. 0.5 drops the condition and adds a
            # ``code <> ''`` check, after one release in which nothing writes a blank.
            # Residual gap, accepted (ADR-1237 §4): this only covers a BLANK code.
            # An old pod can still save two case-insensitively identical NON-blank
            # codes during the window — the index still catches it, but as an
            # unhandled IntegrityError (500), not the new pod's graceful 400. Needs
            # two users typing the same code inside a minutes-long rollout; it
            # self-resolves once every pod is on the new image, and an old pod
            # cannot be patched retroactively to catch it more gracefully.
            models.UniqueConstraint(
                Upper("code"),
                condition=~Q(code=""),
                name="program_code_upper_uniq",
            ),
        ]

    def __str__(self) -> str:
        return self.name

    def soft_delete(self) -> None:
        """Tombstone the program and stamp ``deleted_at`` in the same UPDATE (#2587).

        Callers set ``deleted_by`` and ``detached_project_ids`` before calling, so
        all three ride the one ``save()`` that writes ``is_deleted``.
        """
        self.deleted_at = timezone.now()
        super().soft_delete()

    def restore(self) -> None:
        """Clear the Trash bookkeeping and un-tombstone the row (#2587).

        Re-attaching the detached projects is the caller's job
        (:func:`~trueppm_api.apps.projects.services.restore_program`), which reads
        ``detached_project_ids`` before this clears it.
        """
        self.deleted_at = None
        self.deleted_by = None
        self.detached_project_ids = None
        super().restore()

    @property
    def sample_days_stale(self) -> int | None:
        """Calendar days since this sample's dates were anchored (ADR-1175).

        ``None`` for a non-sample program and for a sample that predates #3481 —
        two different situations that both mean "no drift can be computed", which
        the banner distinguishes using ``is_sample`` alongside this.

        Never negative: an anchor in the future would only come from a
        hand-edited fixture, and reporting "-3 days stale" would put a nonsense
        number in front of an evaluator. Clamped to 0, which reads as "current"
        and is the honest rendering of an anchor we cannot be behind.
        """
        if self.sample_anchor_date is None:
            return None
        return max(0, (timezone.localdate() - self.sample_anchor_date).days)


class CeremonyCadenceType(models.TextChoices):
    """Recurrence pattern for a program-level ceremony template (ADR-0079).

    ``ON_MILESTONE`` ceremonies are tied to phase boundary milestones rather
    than a wall-clock schedule, so they carry no ``cadence_day``/``cadence_time``.
    """

    WEEKLY = "weekly", "Weekly"
    BIWEEKLY = "biweekly", "Bi-weekly"
    MONTHLY = "monthly", "Monthly"
    ON_MILESTONE = "on_milestone", "On milestone"


# Reserved Scrum vocabulary that must not be created as program-level
# ceremonies — Sprint Planning, Review, Retrospective, etc. live at the
# team/sprint level and routing them through Program Settings silently
# absorbs them into PMO surface (Morgan/Alex VoC blocker; ADR-0079).
# Comparison is performed on ``value.strip().casefold()``.
RESERVED_SCRUM_CEREMONY_NAMES: frozenset[str] = frozenset(
    {
        "sprint planning",
        "sprint review",
        "sprint retrospective",
        "retrospective",
        "retro",
        "daily scrum",
        "standup",
        "daily standup",
        "scrum of scrums",
    }
)


class CeremonyTemplate(VersionedModel):
    """Recurring program ceremony (ADR-0079).

    Program-scoped configuration — e.g. weekly Program Sync, monthly Steering
    Committee, on-milestone Phase Gate Review. Sprint events (Planning, Review,
    Retrospective, Daily Scrum) are explicitly disallowed at this layer; they
    are configured per-sprint at the team level.

    The row is config-only: it does NOT generate calendar invite instances or
    notifications today. Downstream calendar integration is tracked as a
    follow-up (see ADR-0079 §Out-of-scope follow-ups).
    """

    program = models.ForeignKey(
        Program,
        on_delete=models.CASCADE,
        related_name="ceremony_templates",
    )
    name = models.CharField(max_length=120)
    cadence_type = models.CharField(
        max_length=16,
        choices=CeremonyCadenceType.choices,
    )
    # Free-form day specifier interpreted by ``cadence_type``:
    #   weekly / biweekly → weekday slug ("monday", "tuesday", ...)
    #   monthly           → ordinal+weekday slug ("1st-thursday", "last-friday")
    #   on_milestone      → empty string
    # Stored as text rather than parsed columns so the schedule UI can evolve
    # without a migration; serializer-level validation keeps inputs sane.
    cadence_day = models.CharField(max_length=32, blank=True, default="")
    # NULL for on_milestone ceremonies; required for weekly/biweekly/monthly.
    cadence_time = models.TimeField(null=True, blank=True)
    duration_minutes = models.PositiveSmallIntegerField(default=60)
    # Descriptive "who chairs this" label (e.g. "Program Manager", "Risk Lead").
    # Free-form rather than the access-control Role enum — chair-of-meeting is
    # a different concept from RBAC, and orgs use custom titles (David VoC).
    owner_role = models.CharField(max_length=64, blank=True, default="")
    enabled = models.BooleanField(default=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="ceremony_templates_created",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    history = HistoricalRecords(excluded_fields=_HISTORY_EXCLUDED_BASE)

    class Meta:
        db_table = "projects_ceremony_template"
        ordering = ["name"]
        constraints = [
            # Active rows are unique by (program, name). Soft-deleted rows are
            # excluded so a name can be reused after deletion without a
            # 409 collision with the tombstone.
            models.UniqueConstraint(
                fields=["program", "name"],
                condition=Q(is_deleted=False),
                name="ceremony_template_unique_name_per_program",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.name} ({self.program_id})"


class PhaseGateConfig(VersionedModel):
    """Singleton phase-gate calendar template per program (ADR-0079).

    One row per Program (1:1). Created lazily on first GET via ``get_or_create``
    in the view layer so existing programs do not need a data migration.

    v1 is config-only — the ``invite_template`` is a free-text body that
    references variables like ``{{milestone.name}}``; actual invite dispatch
    when a phase-boundary milestone is saved is an out-of-scope follow-up.
    """

    program = models.OneToOneField(
        Program,
        on_delete=models.CASCADE,
        related_name="phase_gate_config",
    )
    enabled = models.BooleanField(default=False)
    invite_template = models.TextField(blank=True, default="")
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_phase_gate_config"

    def __str__(self) -> str:
        return f"PhaseGateConfig({self.program_id})"


class EstimationMode(models.TextChoices):
    """Controls who may write three-point estimates on tasks within a project.

    OPEN (default): any Contributor or above may edit estimate fields directly.
    SUGGEST_APPROVE: Contributors submit suggestions (estimate_status=pending);
        a Scheduler-role user must approve before estimates feed Monte Carlo.
    PM_ONLY: only Project Manager (``Role.ADMIN``) and above may write estimate
        fields; Contributors see read-only values. Enforced server-side by
        ``TaskSerializer._validate_estimate_write_permitted`` via the shared
        ``can_user_write_estimates`` predicate (ADR-0743) — the client control in
        ``EstimatesTab`` is the second line, not the only one (#2596). Note the
        threshold is ADMIN, *not* ``Role.SCHEDULER``: that role is labelled
        "Resource Manager" and is refused task content outright by
        ``can_user_edit_task``, so a Scheduler-keyed check would be unreachable.

    Program/portfolio-level policy defaults for this setting are an Enterprise
    concern; the project-level field is the authoritative OSS control.
    """

    OPEN = "open", "Open"
    SUGGEST_APPROVE = "suggest_approve", "Suggest & Approve"
    PM_ONLY = "pm_only", "PM Only"


class PrioritizationModel(models.TextChoices):
    """Prioritization scoring model for a project's product backlog (ADR-0105, #922).

    Per-project setting (``Project.prioritization_model``). Drives which distinct input
    columns on ``Task`` are read and how the computed ``prioritization_score`` is derived:
    WSJF = (business_value+time_criticality+risk_reduction)/job_size,
    RICE = (reach*impact*confidence)/effort, VALUE_EFFORT = value/effort_estimate.
    The score is computed on read (never stored) so it cannot go stale; the one-shot
    auto-rank action writes the *resulting order* into the shared ``priority_rank``.
    NONE (default) hides the scoring surface — pure manual drag until a PM/PO opts in.
    """

    NONE = "none", "None"
    WSJF = "wsjf", "WSJF"
    RICE = "rice", "RICE"
    VALUE_EFFORT = "value_effort", "Value / Effort"


# The RBAC ``Role`` enum lives in the access app, which imports ``VersionedModel``
# *from this module* — so a top-level ``from ...access.models import Role`` here would
# be circular (ADR-0363). Django 5 accepts a callable for ``choices``, evaluated lazily
# after app-load, so the import is deferred to first use and the generated migration
# serializes this function by dotted path rather than importing ``Role``.
def _member_role_choices() -> list[tuple[int, str]]:
    """Deferred ``Role.choices`` for ``Project.default_member_role`` (ADR-0363)."""
    from trueppm_api.apps.access.models import Role

    return Role.choices


# Literal ordinal for the stored default; ``== Role.MEMBER`` (100). Kept as a literal
# (not ``Role.MEMBER``) to avoid the circular import described on _member_role_choices.
_DEFAULT_MEMBER_ROLE = 100
# Literal bounds of ``Role`` (VIEWER=1, OWNER=400) for the CHECK on
# ``default_member_role``; literal for the same circular-import reason. Pinned to
# the enum by ``test_project_role_bounds_match_enum``.
_ROLE_BAND_MIN = 1
_ROLE_BAND_MAX = 400


class ProjectLifecycle(models.TextChoices):
    """Whether a plan has been committed to (#2962).

    **Deliberately not ``is_archived``.** Archived is hard read-only — writes are
    refused on the project and every nested viewset — which would make Resume
    impossible, and Resume is the entire point of a draft. The two answer
    different questions:

    * ``is_archived`` — "this is history, do not touch it."
    * ``lifecycle`` — "nobody has agreed to this yet."

    A draft is fully writable. What it is *not* is visible: it stays out of
    program rollup, portfolio health, search and notifications, because a
    half-built plan appearing in an aggregate makes that aggregate a guess with
    a chart around it.

    One deliberate exception, and it is a correction to the design: the **MCP
    read surface does not exclude drafts** — it returns ``lifecycle`` as an
    ordinary field. Hiding a project from an agent's reads is indistinguishable
    from a 404 or a scope miss, so the agent cannot tell "not committed" from
    "does not exist" and cannot debug its way out. Filtering on a stated fact is
    something a client can do; recovering from silence is not.
    """

    DRAFT = "draft", "Draft"
    ACTIVE = "active", "Active"


class Project(MethodologyStampedModel):
    """A project — the top-level container for tasks and scheduling."""

    name = models.CharField(max_length=255)
    description = models.TextField(blank=True)
    start_date = models.DateField()
    # Data date / status date for progress-aware forecasting (ADR-0132). The
    # "as-of" anchor: completed work is held fixed and remaining/not-started work
    # is forecast from this date. Null means "no explicit anchor" — both the
    # Monte Carlo forecast and the deterministic CPM plan floor at today
    # (ADR-0752 §4; resolved via ``resolve_cpm_status_date()``,
    # ``scheduling/services.py``). PM-settable so a forecast can be frozen for a
    # report rather than drifting every run.
    status_date = models.DateField(null=True, blank=True)
    # Set the first time a CPM recalculation resolves a null ``status_date`` to
    # today for this project (ADR-0752 §4/§7). Before this field existed, a null
    # ``status_date`` fed the CPM path raw (no floor at all); arming the floor
    # moves dates once, on the first recalculation after it ships, for every
    # project that carries progress and no explicit ``status_date`` — most of
    # them. That first recalculation is not a user action, so its per-task
    # movement is suppressed from the activity feed and the ADR-0091 broadcast
    # (``scheduling/tasks.py::_run_schedule``); every recalculation after this
    # timestamp is set reports genuine data-date-driven movement normally.
    # Server-owned bookkeeping, not a domain fact — excluded from
    # HistoricalRecords below, same treatment as ``recalculated_at``.
    status_date_floor_armed_at = models.DateTimeField(null=True, blank=True)
    calendar = models.ForeignKey(
        Calendar,
        on_delete=models.PROTECT,
        related_name="projects",
        null=True,
        blank=True,
    )
    # The project KEY (ADR-1237) — the wire name stays ``code``. Prefixes every
    # human reference (``PLAT-T-10``, ``PLAT-R-7``) and addresses the project in
    # URLs. New keys are ``[A-Z][A-Z0-9]{1,9}``; pre-0.4 hyphenated codes (<=12)
    # are grandfathered as-is. Written only through ``services.assign_key()``,
    # which also records it as an ``ObjectKey`` row; this column is the
    # denormalized *current* key. Unique case-insensitively across the install,
    # for the reason given on ``Program.code`` above (#2025 no longer holds).
    code = models.CharField(max_length=12, blank=True, default="")
    # PM override for the project health chip (issue #520). Defaults to AUTO so
    # existing rows render via the (future) rollup rather than implying a
    # manual judgment. Reuses the Health enum shared with Program (#523).
    health = models.CharField(
        max_length=16,
        choices=Health.choices,
        default=Health.AUTO,
    )
    # When the report above was filed or last reconfirmed (ADR-1464). Null while
    # health is AUTO, and null on a report filed before the column existed: that age
    # is unknown, which a client shows as such rather than as fresh.
    health_reported_at = models.DateTimeField(null=True, blank=True)
    # Why the project manager reported it: the decision's own words, kept in history.
    health_report_note = models.TextField(blank=True, default="", db_default="", max_length=500)
    # The date this project is committed to when no baseline says so (ADR-1464).
    # Commitment order: active baseline finish, this, then Program.target_date. A plain
    # stated fact; the scheduler never reads it, so writing it starts no recalculation.
    commitment_date = models.DateField(null=True, blank=True)
    # Listing scope (ADR-1434). WORKSPACE = the project record is listable and
    # retrievable, read-only, by any active workspace member; PRIVATE = members
    # only. Defaults to PRIVATE so no project becomes workspace-visible without an
    # admin choosing it. Enforced in ProjectScopedViewSet (workspace_visible_actions)
    # + IsProjectMemberOrWorkspaceVisible. Shares the Visibility enum with Program.
    visibility = models.CharField(
        max_length=16,
        choices=Visibility.choices,
        default=Visibility.PRIVATE,
    )
    # IANA timezone identifier for this project (issue #520). Empty string defers
    # to ``Workspace.timezone``, then to ``settings.TIME_ZONE`` (#3377).
    # It has two readers, both through ``notifications.services.resolve_quiet_hours_timezone``:
    # the project's notification quiet-hours window, and the default CPM / Monte Carlo
    # data date ("today" on this zone's wall clock, ``scheduling.services.project_today``,
    # #5189). It does NOT drive due dates, Gantt rendering, or sprint cutovers — those are calendar-
    # and date-based, and instants shown to a person are re-clocked from that
    # person's ``profiles.Profile.timezone`` (ADR-0410). This comment previously
    # claimed all three; none was ever wired.
    # Stored as free text — full IANA validation is a future change.
    timezone = models.CharField(max_length=64, blank=True, default="")
    # Stated landing-view preference (issue #520). A hint: the viewer's last view
    # and lens decide where a project opens. See the ``DefaultView`` docstring.
    default_view = models.CharField(
        max_length=16,
        choices=DefaultView.choices,
        default=DefaultView.SCHEDULE,
    )
    # The single "Project lead" displayed on Settings → General and the (future)
    # project header (#966). A UI affordance pointing to one person — distinct
    # from ``created_by`` (immutable historical fact) and from OWNER membership
    # rows (multiple owners allowed; lead names one). Mirrors ``Program.lead``.
    # SET_NULL so a user-account deletion does not break projects they once led.
    # Member-of-scope (the lead must already hold a ProjectMembership) is
    # enforced in ``ProjectSerializer.validate_lead``, not at the DB level.
    lead = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="projects_led",
    )
    # Per-project sequential counter for generating short_id values on Tasks
    # and Risks.  Incremented atomically via F() on every INSERT to either model.
    # Tasks and Sprints share this counter so that short_id is unique across
    # those entity types within a project (no "task #3 vs sprint #3" ambiguity).
    # Risks moved off this shared hex counter to their own decimal sequence
    # (``risk_sequence``) in #929 — see ``_next_risk_short_id``.
    object_sequence = models.BigIntegerField(default=0, editable=False)
    # Dedicated per-project decimal counter for Risk short_ids (#929). Separate
    # from ``object_sequence`` so risk IDs are contiguous (R-001, R-002, …) and
    # legible in status reports/exports rather than colliding hex values.
    # Monotonic: incremented on every risk INSERT, never reused after deletion
    # (deletion leaves a gap — the VoC's audit-trail requirement).
    risk_sequence = models.BigIntegerField(default=0, editable=False)
    # Governance mode for three-point estimates — see EstimationMode docstring.
    estimation_mode = models.CharField(
        max_length=16,
        choices=EstimationMode.choices,
        default=EstimationMode.OPEN,
    )
    # Default RBAC role applied when a member is added to this project WITHOUT an
    # explicit role (ADR-0363, #157). A convenience default only — no lock, no
    # enforcement, no audit (governance is Enterprise #47). MEMBER is the safe
    # middle: a person added to a project is presumed a contributor. Constrained to
    # ``< OWNER`` in serializer validation — a default of OWNER would make every
    # unspecified add an Owner and could never satisfy the "grant strictly below your
    # own role" guard for an Owner actor. Choices are deferred (see
    # _member_role_choices) to avoid a projects→access circular import.
    default_member_role = models.IntegerField(
        choices=_member_role_choices,
        default=_DEFAULT_MEMBER_ROLE,
    )
    # Project planning methodology preset (ADR-0041). Drives default tab
    # visibility; does not gate API access. HYBRID shows all tabs (preserves
    # existing behavior for projects created before this field landed).
    methodology = models.CharField(
        max_length=16,
        choices=Methodology.choices,
        default=Methodology.HYBRID,
    )
    # Board cadence (ADR-0164, #410). Orthogonal to ``methodology``: SPRINT (default)
    # runs the board on a sprint cadence, preserving existing behavior; CONTINUOUS runs
    # continuous-flow Kanban, which hides sprint chrome (panel, burndown, sprint header)
    # on the board and leans on the flow-analytics panel. Only meaningful for AGILE/
    # HYBRID projects — WATERFALL already hides sprints via ``methodology``. Switching is
    # non-destructive: Sprint rows are never mutated, only hidden, so they return verbatim
    # if a project switches back. Changes are audited via HistoricalProject.
    board_cadence = models.CharField(
        max_length=16,
        choices=BoardCadence.choices,
        default=BoardCadence.SPRINT,
    )
    # Stale-task nudge threshold in whole days (ADR-0200, #646). The daily
    # detect_stale_tasks scan notifies a task's assignee once the task has sat in a
    # non-terminal status longer than this many days. Board-level config lives as a
    # discrete Project column (matching board_cadence) rather than a
    # settings side-table — there is no Board model; a board is a view over this
    # project's tasks. Default 7. Distinct from the 3-day is_stalled board-card chip
    # (ADR-0115), which is a synchronous visual verdict, not an opt-in notification.
    stale_task_threshold_days = models.PositiveIntegerField(default=7)
    # Project-finish shift notification threshold in whole days (#1911, the third
    # #82 schedule-notification rule — companion to #1668's dependency-slip /
    # became-critical pair). notify_project_end_date_shift (scheduling app)
    # compares each ProjectForecastSnapshot's cpm_finish against the immediately
    # prior snapshot for this project; a delta strictly greater than this many
    # days notifies the project's PM/Owner cohort (role >= ADMIN). Same
    # per-project scalar-column shape as stale_task_threshold_days above (ADR-0200)
    # — no settings side-table. Default 5: material enough to skip routine
    # day-to-day float absorption, tight enough that a real multi-day slip is
    # still caught before it compounds.
    end_date_shift_threshold_days = models.PositiveIntegerField(default=5)
    # Product-backlog prioritization model (ADR-0105, #922). Drives which distinct input
    # columns on ``Task`` are read for the computed score. Scalar column (matches
    # ``methodology`` / ``estimation_mode``) — no settings side table needed. NONE hides
    # the scoring surface (pure manual drag); auto-rank is a one-shot PO action, not a
    # persistent lock — manual drag always wins afterward.
    prioritization_model = models.CharField(
        max_length=16,
        choices=PrioritizationModel.choices,
        default=PrioritizationModel.NONE,
    )
    # Display noun for the time-boxed iteration container (ADR-0111, #862).
    # Free text (Sprint / Iteration / PI / custom) so Scrumban/SAFe-adjacent teams
    # are not forced into Scrum-Guide vocabulary. Display-ONLY: it never gates tabs,
    # routes, API semantics, or CPM — the code symbol stays ``Sprint`` (ADR-0038).
    # Stored singular; the web derives plural/possessive forms. NULL = inherit the
    # program/workspace default (ADR-0116, #1106) — the effective label is resolved
    # server-side; clients read ``effective_iteration_label``, never this raw column.
    # No ``choices=`` (and thus no drf-spectacular enum pin) — the presets are a UI
    # affordance, not a DB set.
    iteration_label = models.CharField(  # noqa: DJ001 — null distinguishes "inherit" from ""
        max_length=32,
        null=True,
        blank=True,
    )
    # Per-scope sharing overrides (ADR-0135, #978). NULL = inherit from the
    # program (or workspace, if the program also inherits); True/False = explicit
    # override for this project. Resolved computed-on-read in
    # ``apps.projects.sharing_settings`` and surfaced via the serializer's
    # ``effective_*``/``inherited_*`` fields. Not in ``_HISTORY_EXCLUDED_BASE``,
    # so every override write is captured by HistoricalRecords (audit).
    public_sharing = models.BooleanField(null=True, blank=True)
    allow_guests = models.BooleanField(null=True, blank=True)
    # Per-scope Monte Carlo forecast-history overrides (ADR-0144, #1232). NULL =
    # inherit from the program (or workspace, if the program also inherits);
    # non-null = explicit override for this project. Resolved computed-on-read in
    # ``scheduling.forecast_history_settings`` and surfaced via the serializer's
    # ``effective_mc_history_*``/``inherited_mc_history_*`` fields. No override_policy
    # at the project level — only the root Workspace defines the policy (ADR-0135).
    mc_history_enabled = models.BooleanField(null=True, blank=True)
    mc_history_retention_cap = models.PositiveIntegerField(null=True, blank=True)
    mc_history_attribution_audience = models.CharField(  # noqa: DJ001 — null = inherit
        max_length=16,
        choices=MCAttributionAudience.choices,
        null=True,
        blank=True,
    )
    # Per-scope duration-change percent policy override (ADR-0151, #414). NULL =
    # inherit from the program (or workspace, if the program also inherits);
    # non-null = explicit override for this project. Resolved computed-on-read in
    # ``apps.projects.task_duration_settings`` and surfaced via the serializer's
    # ``effective_task_duration_change_percent_policy``. Captured by
    # HistoricalRecords (not in ``_HISTORY_EXCLUDED_BASE``) so admin writes audit.
    task_duration_change_percent_policy = models.CharField(  # noqa: DJ001 — null = inherit
        max_length=16,
        choices=DurationChangePercentPolicy.choices,
        null=True,
        blank=True,
    )
    # Per-scope estimation-scale override (ADR-0510, #2027). NULL = inherit from the
    # program (or workspace, if the program also inherits); non-null = explicit
    # override for this project. Resolved computed-on-read in
    # ``apps.projects.estimation_scale`` and surfaced via the serializer's
    # ``effective_estimation_scale``. Display/input-only — governs which point widget
    # clients render, never the stored integer ``story_points``. Captured by
    # HistoricalRecords (not in ``_HISTORY_EXCLUDED_BASE``) so admin writes audit.
    estimation_scale = models.CharField(  # noqa: DJ001 — null = inherit
        max_length=16,
        choices=EstimationScale.choices,
        null=True,
        blank=True,
    )
    # Per-scope near-critical float threshold override, in working days (ADR-1381
    # amendment, #4907). NULL = inherit from the program (or workspace, if the program
    # also inherits); non-null = explicit override for this project. Resolved
    # computed-on-read in ``apps.projects.near_critical_threshold`` and surfaced via
    # the serializer's ``effective_near_critical_threshold_days``. Display band only.
    near_critical_threshold_days = models.PositiveSmallIntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(1), MaxValueValidator(260)],
    )
    # Per-scope sprint-picker "Ready only" default override (ADR-0758, #2670). NULL
    # = inherit from the program (or workspace, if the program also inherits);
    # non-null = explicit override for this project. Resolved computed-on-read in
    # ``apps.projects.sprint_picker_settings`` and surfaced via the serializer's
    # ``effective_sprint_picker_ready_only_default``. Advisory only — governs which
    # stories the picker shows/defaults to by default, never a commit-time block.
    # Captured by HistoricalRecords (not in ``_HISTORY_EXCLUDED_BASE``) so admin
    # writes audit.
    sprint_picker_ready_only_default = models.BooleanField(null=True, blank=True)
    # Per-scope attachment-policy overrides (ADR-0153, #976). ``attachments_enabled``
    # NULL = inherit from the program (or workspace, if the program also inherits);
    # True/False = explicit override for this project. ``allowed_attachment_types``
    # is tri-state: NULL = inherit, [] = explicit empty (no type allowed), [...] =
    # explicit set. Resolved computed-on-read in ``apps.projects.attachment_policy``
    # and surfaced via the serializer's ``effective_*``/``inherited_*`` fields. Not in
    # ``_HISTORY_EXCLUDED_BASE``, so every override write is captured (audit).
    attachments_enabled = models.BooleanField(null=True, blank=True)
    allowed_attachment_types = ArrayField(
        models.CharField(max_length=255),
        null=True,
        blank=True,
    )
    # Project-scope MCP/agent read consent — the team's own switch (ADR-0678,
    # #2482). NULL = *no opinion* (never "yes"); False = no agent token may read
    # this project's data, whatever its scope and whatever any parent prefers.
    # The cascade is RESTRICTIVE-ONLY (AND across instance/workspace/program/
    # project), so this denial cannot be overridden from above — that is the whole
    # point of the control (Morgan's #2415 objection). An **agent** token cannot flip
    # it back: ``TokenReadOnlyMethods`` confines agent tokens to safe methods, so the
    # agent cannot lift the control that restrains it. Since #2877 that is a statement
    # about agent tokens specifically, not about tokens generally — a project Admin's
    # own ``legacy:full`` PAT can PATCH this field, exactly as their session can. The
    # chain "leaked PAT → re-enable consent → mint an mcp:read token → agent reads the
    # team's data" is closed at its second step by ``IsNotTokenAuthenticated`` on the
    # token-management surface (#2878): a token cannot mint a token. The two changes
    # are coupled and must not be reverted independently. Resolved
    # computed-on-read in ``apps.projects.mcp_settings``; surfaced as
    # ``effective_mcp_enabled``/``inherited_mcp_enabled``. Not in
    # ``_HISTORY_EXCLUDED_BASE`` so every flip is captured (audit).
    mcp_enabled = models.BooleanField(null=True, blank=True)
    # Independent leaf-surface visibility overrides (ADR-0193, #956). NULL =
    # inherit the methodology default (``surface_visibility.METHODOLOGY_SURFACE_DEFAULTS``
    # keyed on ``effective_methodology``); True/False = explicit per-project override.
    # Unlike sharing/attachments these do NOT cascade through program/workspace —
    # the default comes from the methodology preset, not a parent scope. Resolved
    # computed-on-read in ``apps.projects.surface_visibility`` and surfaced via the
    # serializer's ``effective_surface_visibility``/``inherited_surface_visibility``
    # fields. Hide-only (ADR-0041): no endpoint is disabled and no route gated — the
    # data is always computed; these toggle chrome, not access. Not in
    # ``_HISTORY_EXCLUDED_BASE``, so every override write is captured (audit).
    show_reporting = models.BooleanField(null=True, blank=True)
    # NOT ENFORCED (#3376). Its three siblings each have a reader — reporting in
    # the tab filter, baselines in the drawer section, monte_carlo on the Schedule
    # — and ``time_tracking`` has none, on web or mobile. ADR-0193 deferred the
    # gate "until a web time-entry surface ships"; the surfaces that then shipped
    # (#926/#1258 — the top-bar timer, Quick log, My Work, /me/timesheet) are all
    # **user-scoped and cross-project**, so a per-project boolean has nothing to
    # gate. Making it real needs a per-task delivery flag on the My Work payload,
    # which is a feature nobody has filed, not a wiring fix. Until then the
    # settings control renders inert with a bound note (Pattern A) and the
    # config-change notice suppresses this arm — both derive from
    # ``surface_visibility.SURFACE_CONSUMERS``, served as ``surface_consumers``.
    show_time_tracking = models.BooleanField(null=True, blank=True)
    show_baselines = models.BooleanField(null=True, blank=True)
    show_monte_carlo = models.BooleanField(null=True, blank=True)
    # Project default for "Customize views" (ADR-1801, #1593): view keys hidden for
    # every member who has not made their own choice. NULL = no default (the lens seed
    # and methodology decide); [] = a default that shows everything. Admin+ write.
    # Navigation only: it never gates a route or an endpoint, and a person's own
    # choice always outranks it.
    default_hidden_views = models.JSONField(null=True, blank=True)
    # Forecast-calibration capture consent (ADR-1511, #4747). Off by default and
    # deliberately NOT inherited from a program or workspace, and not copied by a
    # settings template: it is the project team's own opt-in (ADR-0104 §3 — a
    # project that changed nothing shares nothing). Turning it off stops capture
    # and removes the project's rows from every export; it does not delete them.
    # Not in ``_HISTORY_EXCLUDED_BASE``, so every consent flip is audited.
    # ``db_default`` keeps a previous-image pod's INSERT valid mid-rollout.
    forecast_calibration_capture = models.BooleanField(default=False, db_default=False)
    # Optional grouping into a Program (ADR-0070). NULL = standalone project.
    # SET_NULL on program delete so projects survive the cascade as standalone.
    # Program membership is independent of project membership: a project member
    # is not implicitly a program member, and vice versa.
    program = models.ForeignKey(
        _PROGRAM_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        db_index=True,
        related_name="projects",
    )

    # Lifecycle (#530). An archived project is hard read-only across all
    # writes (tasks, deps, members, settings) — enforced by ``IsProjectNotArchived``
    # applied to every write action on this and nested viewsets. Reads remain
    # unrestricted. Soft-archive (UI-only hide) was rejected in the architect
    # review because it invites accidental edits to historical projects and
    # confuses sync clients. Use ``POST /unarchive/`` to restore writes.
    # Has anyone agreed to this plan yet? (#2962) Distinct from is_archived —
    # see ProjectLifecycle. A draft is fully writable and simply not yet visible
    # in aggregates.
    lifecycle = models.CharField(
        max_length=6,
        choices=ProjectLifecycle.choices,
        default=ProjectLifecycle.ACTIVE,
        db_index=True,
        help_text=(
            "draft = nobody has committed to this plan yet; it stays out of "
            "rollup, portfolio health, search and notifications. active = "
            "committed. Not a write gate — use is_archived for that."
        ),
    )
    #: When the draft was created, for the 7-day resume window.
    draft_started_at = models.DateTimeField(null=True, blank=True)
    is_archived = models.BooleanField(default=False, db_index=True)
    archived_at = models.DateTimeField(null=True, blank=True)
    archived_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="projects_archived",
    )

    # Marks demo/sample data created by the sample-project loader (#375). Lets
    # the UI show a "this is sample data" banner and a one-click teardown, and
    # lets operators distinguish disposable demo content from real projects.
    is_sample = models.BooleanField(default=False, db_index=True)

    # Set by the CPM recalc task on success (ADR-0114). Null until the first
    # schedule pass completes — the web Schedule view shows a "recalculating"
    # badge while it is null/older than the import so a freshly-imported demo
    # never reads as broken with uncomputed dates (#1053). Not a domain field
    # (excluded from history); updated via bulk .update() to avoid a sync bump.
    recalculated_at = models.DateTimeField(null=True, blank=True)
    # When the most recent recalculation failed — the engine refused the stored data,
    # a pass (per-project or program) timed out, or a recompute failed with no retry
    # left to repair it (#5214) — and null once one succeeds (#5186). A failed pass
    # writes no dates and leaves ``recalculated_at`` where it was, so without this
    # the previous dates read as current to everyone who missed the transient
    # ``task_run_failed`` / ``cpm_error`` broadcast. It carries no reason: the
    # engine's message stays in the Admin-only ``FailedTask.error_detail``. Bulk
    # ``.update()`` bookkeeping like ``recalculated_at``, excluded from history.
    schedule_failed_at = models.DateTimeField(null=True, blank=True)
    # ``last_sync_version`` as the last successful recalculation left it, its own
    # write-back stamps included, so those never read as edits. Held back while a newer
    # recalculation is already queued: the write that queued it was not in this run
    # (``scheduling.services.recalculated_version_expr``). Null until the first pass
    # after upgrade. Bulk ``.update()`` bookkeeping like ``recalculated_at``.
    recalculated_version = models.BigIntegerField(null=True, blank=True, editable=False)

    # The project's sync sequence (ADR-0686, #2491). Every synced row in this
    # project draws its `sync_seq` from here via
    # `UPDATE … SET last_sync_version = last_sync_version + 1 … RETURNING`
    # (apps/sync/sequence.py), so it is simultaneously the allocator and the
    # watermark the sync pull returns as its `timestamp`.
    #
    # It began (ADR-0142, #822) as a cache of MAX(server_version) across the
    # project's synced rows. That cache was faithful; the value it cached was not
    # a valid ordering — server_version counts one row's own saves, so a
    # frequently-edited row raised the watermark above every other row's counter
    # and those rows fell out of `server_version__gt=since` permanently. It is now
    # authoritative rather than derived, which is why the 14-table UNION ALL and
    # its SYNC_WATERMARK_USE_COLUMN fallback are gone.
    #
    # Never written through save(): _SERVER_OWNED_FIELDS excludes it, so an
    # ordinary project save cannot clobber an allocation a concurrent row write
    # applied. Server-internal — editable=False, excluded from history and from
    # the sync serializer.
    last_sync_version = models.BigIntegerField(default=0, editable=False)

    # Tombstone-retention floor for the delta pull (#2474). The highest `sync_seq`
    # of any tombstone in this project that `sync.reap_domain_tombstones` has
    # hard-deleted. A client whose `since` is below it may hold a row whose
    # deletion can no longer be delivered, so the pull answers `resync_required`
    # instead of a delta that silently omits that deletion. Raised (never
    # lowered) with `Greatest()` in the same transaction as the reap, which is
    # what lets a pull that re-reads it after its delta queries detect a reap
    # that raced it. Server-internal like `last_sync_version`: in
    # _SERVER_OWNED_FIELDS, excluded from history and from every serializer.
    # ``db_default`` as well as ``default`` (migration rule 8): with only a Python
    # default, AddField DROPs the column default after backfilling, so an old pod
    # inserting a row during a rolling update would hit NOT NULL.
    tombstone_floor = models.BigIntegerField(default=0, db_default=0, editable=False)

    # Soft-delete timestamp, stamped in ``soft_delete()`` (mirrors Task/Dependency).
    # An ordinary save() never touches it, so it stays null while the row is live.
    # Drives the background hard-delete purge (#1114): a soft-deleted project is
    # permanently removed once ``deleted_at`` is older than the retention window.
    # NULL means "age unknown" — legacy projects soft-deleted before this column
    # existed carry no timestamp and are therefore NEVER auto-purged (the safe
    # default; an operator can still force-delete them via ?force=true).
    deleted_at = models.DateTimeField(null=True, blank=True)

    # Who soft-deleted the project (#1113). Powers the Trash list's "Deleted by X"
    # line so a team can see who moved a project to Trash before restoring it. Set
    # in the soft-delete path, cleared on restore. NULL for legacy projects deleted
    # before this column existed (and for a hard delete, which removes the row).
    # SET_NULL so deleting the actor's user account does not break the Trash row.
    # Mirrors ``archived_by`` / ``closed_by``.
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="projects_deleted",
    )

    # Budget at completion (BAC) in the workspace currency (ADR-1324, #754). The basis
    # of earned value (EV = BAC x percent complete) and the weight for the program
    # rollup's ``weighted_by_budget`` policy. NULL or 0 = no budget, which makes the
    # cost KPIs report ``no_budget`` rather than a fabricated number. Confidential:
    # readable and writable at project ADMIN+ only (ProjectSerializer), and hidden from
    # every history diff (``HISTORY_DIFF_PRIVACY_GATED``) though still tracked for audit.
    budget = models.DecimalField(
        max_digits=16,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(0)],
    )
    # Whether a status-update share link made from now on carries the project's cost
    # totals (ADR-1324 amendment, #4810). Off by default: a share page needs no sign-in.
    # Writable by a signed-in project Admin only (ProjectSerializer.validate) and tracked
    # by history, so who published cost, and when, is on record. Turning it off erases the
    # figures already frozen on links (``share_services.erase_shared_cost``).
    # ``db_default`` keeps a previous-image pod's INSERT valid mid-rollout.
    show_cost_on_share_links = models.BooleanField(default=False, db_default=False)

    # Nullable because rows older than the column may have no record of it left: the only
    # one is the history creation row, which the retention purge removes (ADR-1721).
    created_at = models.DateTimeField(auto_now_add=True, null=True, editable=False)

    history = HistoricalRecords(
        # ``deleted_at`` is tombstone-reap bookkeeping (grouped with
        # ``deleted_version``), not a user-meaningful audit fact — the
        # ``is_deleted`` transition it accompanies is already captured — so it is
        # excluded from history exactly as it is on Task/Dependency.
        excluded_fields=[
            *_HISTORY_EXCLUDED_BASE,
            *_HISTORY_EXCLUDED_METHODOLOGY_STAMP,
            "created_at",
            "recalculated_at",
            "schedule_failed_at",
            "recalculated_version",
            "last_sync_version",
            "tombstone_floor",
            "deleted_at",
            "status_date_floor_armed_at",
        ]
    )

    class Meta:
        db_table = "projects_project"
        ordering = ["start_date", "name"]
        indexes = [
            # Powers the background purge scan (#1114): soft-deleted projects past
            # the retention cutoff — ``WHERE is_deleted AND deleted_at <= cutoff``.
            models.Index(fields=["is_deleted", "deleted_at"], name="proj_isdel_deletedat_idx"),
            # Backs the default project-list ordering (Meta.ordering / ProjectViewSet).
            models.Index(fields=["start_date", "name"], name="proj_start_name_idx"),
        ]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(
                    default_member_role__gte=_ROLE_BAND_MIN,
                    default_member_role__lte=_ROLE_BAND_MAX,
                ),
                name="project_default_member_role_in_band",
            ),
            # ROLLING-UPGRADE WINDOW — same reason as ``Program.Meta`` (migration
            # rule 8, ADR-1237 §4). 0.5 drops the blank exclusion. Same residual
            # gap too: an old pod saving two identical NON-blank codes during the
            # window still 500s (IntegrityError) rather than getting a graceful
            # 400 — accepted, see ``Program.Meta`` above for why.
            models.UniqueConstraint(
                Upper("code"),
                condition=~Q(code=""),
                name="project_code_upper_uniq",
            ),
        ]

    def __str__(self) -> str:
        return self.name

    def soft_delete(self) -> None:
        """Soft-delete the project row only — the child cascade runs separately.

        Historically (#1111) this method cascaded synchronously to every task,
        dependency edge, sprint, risk, and baseline inside the request's
        ATOMIC_REQUESTS transaction. For a large project (≈1000 tasks / 10k edges
        ≈ 24k round-trips) that risked a request timeout and long-held row locks,
        so #1112 split the two concerns:

        * the project-row tombstone stays **synchronous** (this method) so the
          project reads as gone the instant the request commits — overview,
          retrieve, and list all filter ``is_deleted=False``, so a project whose
          child cascade is still draining is already invisible to every reader;
        * the child cascade is offloaded to
          :func:`cascade_project_children_soft_delete`, which the
          ``cascade_project_soft_delete`` Celery task invokes after commit.

        This method deliberately no longer cascades. A caller that needs the full
        effect without a worker (a management command, a test) calls
        ``cascade_project_children_soft_delete(self)`` immediately after this.

        The hard-delete path (``?force=true``) is unaffected — Django's DB-level
        CASCADE removes children directly; this split only governs soft-delete.

        ``deleted_at`` is stamped here (mirrors Task/Dependency ``soft_delete``) so
        the background purge (#1114) can measure soft-delete age. It is set before
        the ``super()`` save so it is written in the same UPDATE as ``is_deleted``.
        """
        self.deleted_at = timezone.now()
        super().soft_delete()

    def restore(self) -> None:
        """Restore the project row only — the child cascade runs separately (#1113).

        The inverse of :meth:`soft_delete`: clears ``deleted_at`` (so the retention
        purge no longer measures a soft-delete age against it) before delegating to
        ``VersionedModel.restore`` (which clears ``is_deleted``/``deleted_version`` and
        bumps ``server_version``). ``deleted_at`` is set before the ``super()`` save so
        it is written in the same UPDATE as ``is_deleted``.

        Like ``soft_delete``, this method deliberately does NOT cascade to children —
        the restore endpoint calls :func:`cascade_project_children_restore` inside the
        same atomic transaction so the whole restore is all-or-nothing (ADR-0202).
        """
        self.deleted_at = None
        self.deleted_by = None
        with transaction.atomic():
            self._detach_from_deleted_program()
            super().restore()

    def _detach_from_deleted_program(self) -> None:
        """Come back standalone if the parent program was deleted meanwhile (#4835).

        Every program-delete path now detaches trashed projects too, but rows a
        delete left attached before that fix are still stored. The id is appended
        to the program's ``detached_project_ids`` so restoring the program still
        re-attaches the project. The program row is locked so a concurrent program
        restore cannot clear that list underneath the append; ``.update()`` is used
        because the list is server-only bookkeeping no sync client reads.

        The lock is by primary key alone and ``is_deleted`` is read afterwards: a
        predicate on it would match nothing while a delete is still uncommitted, so
        it would not wait, and the restore would write the stale ``program_id`` back
        over the delete's detach. Program before project is the order both delete
        paths take.
        """
        if self.program_id is None:
            return
        program = Program.objects.select_for_update().filter(pk=self.program_id).first()
        if program is None or not program.is_deleted:
            return
        detached = list(program.detached_project_ids or [])
        if self.pk not in detached:
            Program.objects.filter(pk=program.pk).update(detached_project_ids=[*detached, self.pk])
        self.program = None


class ObjectKeyKind(models.TextChoices):
    PROJECT = "project", "Project"
    PROGRAM = "program", "Program"


class ObjectKeySource(models.TextChoices):
    """Why a key exists — answers "why is my project PLAT2?" from the row itself."""

    USER = "user", "Typed by a user"
    DERIVED = "derived", "Derived from the name"
    BACKFILL = "backfill", "Rewritten by the 0.4 upgrade"


class ObjectKey(models.Model):
    """Every key a project or program has ever held (ADR-1237 §3).

    One row per key. ``is_current`` marks the key ``code`` currently mirrors;
    the rest are retired aliases the resolver still honors, so a renamed
    project's old links keep opening it. The unique index spans current AND
    retired rows, which is what makes the namespace a database invariant rather
    than a service-layer check across two tables — and what makes a key never
    reusable: a purged owner's rows survive as ``SET_NULL`` tombstones, so an old
    link 404s instead of opening a different project.

    Rows are written only by ``services.assign_key()`` (and the upgrade repair).
    Not a ``VersionedModel``: keys are resolved server-side and never synced.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    kind = models.CharField(max_length=8, choices=ObjectKeyKind.choices)
    key = models.CharField(max_length=40)
    project = models.ForeignKey(
        Project,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="object_keys",
    )
    program = models.ForeignKey(
        Program,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="object_keys",
    )
    is_current = models.BooleanField(default=True)
    source = models.CharField(max_length=8, choices=ObjectKeySource.choices)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_objectkey"
        constraints = [
            # The namespace: one key per kind, case-insensitively, forever.
            models.UniqueConstraint(F("kind"), Upper("key"), name="objectkey_kind_key_uniq"),
            # A project key never points at a program and vice versa; after a
            # purge both are NULL (a tombstone), which this still admits.
            models.CheckConstraint(
                condition=(Q(kind="project") & Q(program__isnull=True))
                | (Q(kind="program") & Q(project__isnull=True)),
                name="objectkey_owner_matches_kind",
            ),
            # At most one current key per owner.
            models.UniqueConstraint(
                fields=["project"],
                condition=Q(is_current=True, project__isnull=False),
                name="objectkey_one_current_per_project",
            ),
            models.UniqueConstraint(
                fields=["program"],
                condition=Q(is_current=True, program__isnull=False),
                name="objectkey_one_current_per_program",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.kind}:{self.key}{'' if self.is_current else ' (retired)'}"


def _allocate_cascade_seq(project_id: uuid.UUID | str) -> int:
    """Draw one delta cursor for a whole cascade of bulk ``.update()`` writes.

    The cascades below write through ``QuerySet.update()`` rather than ``save()``
    — deliberately, so one statement replaces a per-row sweep — which means
    nothing allocates a ``sync_seq`` for them. Stamping the drawn value on every
    updated row is what makes a project delete or restore visible to an offline
    client; without it the rows keep whatever cursor they last had, which is at or
    below the client's checkpoint, and the change is never delivered (ADR-0686).

    Sharing one value across the cascade is correct for the same reason a batched
    upload shares one: the delta is ``> since`` and the checkpoint is the maximum,
    so the cascade is wholly before or wholly after any checkpoint.
    """
    from trueppm_api.apps.sync.sequence import allocate_for_projects

    return allocate_for_projects([project_id])


def _task_synced_children() -> list[tuple[Any, tuple[str, ...], bool]]:
    """Synced rows that hang off a task and are NOT swept by its soft delete (#4948).

    ``(model, task FK fields, has deleted_at)``. Every one is a delta-pull source
    keyed on the task, so a client that is fully synced when the task is
    tombstoned would keep them as orphans: the later hard delete removes them by
    ``on_delete=CASCADE`` without ever publishing a tombstone. Resolved through
    ``apps.get_model`` because ``TaskLink`` lives in the integrations app, a higher layer than
    ``projects``; a lazy string lookup
    adds no import edge. Two are deliberately absent. ``TaskCustomFieldValue`` is a
    plain ``models.Model`` (no ``sync_seq``, not a delta source), so there is nothing
    for a client to be left holding. ``TimeEntry`` is a ledger row, not a child of the
    task's lifecycle: ``is_deleted`` on it means "the user deleted this entry" and cost
    excludes such rows, while time on a soft-deleted task still counts as money spent
    (ADR-1324 §2, ``test_time_on_a_soft_deleted_task_still_counts``). Tombstoning it
    here would silently erase that cost; whether it needs its own delta signal is a
    product call.
    """
    from django.apps import apps as django_apps

    # Every entry carries ``deleted_at`` since #2342: it is the nightly reap's retention
    # clock, so a cascade that tombstoned a child without stamping it would leave the
    # child either never reaped (NULL) or reaped on a stale clock from an earlier delete.
    return [
        (TaskSuggestedAssignee, ("task",), True),
        (TaskRecurrenceRule, ("task",), True),
        (TaskRelation, ("source", "target"), True),
        (django_apps.get_model("integrations", "TaskLink"), ("task",), True),
    ]


def _task_child_filter(fields: tuple[str, ...], task_ids: Any) -> Q:
    q = Q()
    for field in fields:
        q |= Q(**{f"{field}__in": task_ids})
    return q


def cascade_task_synced_children_soft_delete(
    task_ids: Any, project_id: uuid.UUID | str, *, now: Any = None, seq: int | None = None
) -> None:
    """Tombstone the synced children of ``task_ids`` in the caller's transaction (#4948).

    Written with ``QuerySet.update()`` so one statement replaces a per-row sweep,
    which means nothing allocates a ``sync_seq`` for these writes; the cursor is
    drawn explicitly (once, lazily — only when some child actually exists) and
    stamped on every row, exactly as the parent's own tombstone is. Rows already
    tombstoned are skipped so a child is never bumped twice.

    ``task_ids`` may be a list or a subquery of task pks (the project cascade passes the
    project's tasks, #4951). A caller that already drew the cascade's cursor passes it as
    ``seq`` so the children share the parent rows' value.
    """
    for model, fields, has_deleted_at in _task_synced_children():
        pks = list(
            model.objects.filter(_task_child_filter(fields, task_ids), is_deleted=False)
            .select_for_update()
            .values_list("pk", flat=True)
        )
        if not pks:
            continue
        if seq is None:
            seq = _allocate_cascade_seq(project_id)
        values: dict[str, Any] = {
            "is_deleted": True,
            "server_version": F("server_version") + 1,
            "sync_seq": seq,
            "deleted_version": F("server_version") + 1,
        }
        if has_deleted_at:
            values["deleted_at"] = now or timezone.now()
        model.objects.filter(pk__in=pks).update(**values)


def cascade_task_synced_children_restore(
    task_ids: Any,
    project_id: uuid.UUID | str,
    *,
    seq: int | None = None,
    only: dict[str, list[str]] | None = None,
) -> None:
    """Un-tombstone the synced children of now-live ``task_ids`` — inverse of the above.

    Same restore-all tradeoff as :func:`cascade_task_children_restore`: no marker
    separates "tombstoned by the task's delete" from "deleted individually
    earlier", so an earlier individually-deleted child may return with its parent.
    A ``TaskRelation`` returns only when BOTH endpoints are live, and the live
    ``(source, target, relation_type)`` unique constraint is respected. ``task_ids`` and
    ``seq`` behave as in :func:`cascade_task_synced_children_soft_delete`. ``only``
    (ids keyed as :func:`live_task_synced_children` returns them) drops the tradeoff:
    nothing outside it comes back.
    """
    for model, fields, has_deleted_at in _task_synced_children():
        qs = model.objects.filter(_task_child_filter(fields, task_ids), is_deleted=True)
        if only is not None:
            qs = qs.filter(pk__in=only.get(model._meta.label, []))
        if model is TaskRelation:
            live_duplicate = TaskRelation.objects.filter(
                is_deleted=False,
                source=OuterRef("source"),
                target=OuterRef("target"),
                relation_type=OuterRef("relation_type"),
            )
            qs = qs.filter(source__is_deleted=False, target__is_deleted=False).exclude(
                Exists(live_duplicate)
            )
        # ``no_key``: a relation's filter joins both endpoint tasks, so this locks them
        # too. That is wanted, since an endpoint deleted before this commits would leave a
        # live relation to a tombstone, but a plain FOR UPDATE on a task deadlocks with a
        # child write's foreign-key check (see ``TaskQuerySet.select_for_update``).
        pks = list(qs.select_for_update(no_key=True).values_list("pk", flat=True))
        if not pks:
            continue
        if seq is None:
            seq = _allocate_cascade_seq(project_id)
        values: dict[str, Any] = {
            "is_deleted": False,
            "server_version": F("server_version") + 1,
            "sync_seq": seq,
            "deleted_version": None,
        }
        if has_deleted_at:
            values["deleted_at"] = None
        model.objects.filter(pk__in=pks).update(**values)


def live_task_synced_children(task_ids: list[Any]) -> dict[str, list[str]]:
    """Live synced children of ``task_ids``, keyed ``"<app_label>.<Model>"`` (#4948).

    Read BEFORE :meth:`Task.soft_delete` by a caller that must be able to reverse
    exactly that tombstoning (structural ungroup), because the cascade leaves no
    marker separating its rows from ones deleted earlier.
    """
    found: dict[str, list[str]] = {}
    for model, fields, _ in _task_synced_children():
        pks = [
            str(pk)
            for pk in model.objects.filter(
                _task_child_filter(fields, task_ids), is_deleted=False
            ).values_list("pk", flat=True)
        ]
        if pks:
            found[model._meta.label] = pks
    return found


def restore_task_synced_children_by_id(
    ids_by_model: dict[str, list[str]], project_id: uuid.UUID | str
) -> None:
    """Un-tombstone exactly the recorded synced children — id-scoped, never restore-all.

    Same guards as :func:`cascade_task_synced_children_restore` (a relation returns only
    when both endpoints are live and no live duplicate exists), but selected by the ids
    an act recorded, so a child deleted earlier by someone else stays deleted.
    """
    seq: int | None = None
    for model, _fields, has_deleted_at in _task_synced_children():
        pks = ids_by_model.get(model._meta.label)
        if not pks:
            continue
        qs = model.objects.filter(pk__in=pks, is_deleted=True)
        if model is TaskRelation:
            live_duplicate = TaskRelation.objects.filter(
                is_deleted=False,
                source=OuterRef("source"),
                target=OuterRef("target"),
                relation_type=OuterRef("relation_type"),
            )
            qs = qs.filter(source__is_deleted=False, target__is_deleted=False).exclude(
                Exists(live_duplicate)
            )
        # ``no_key`` because a relation's endpoint tasks are joined, and locked, here:
        # see ``cascade_task_synced_children_restore``.
        live_pks = list(qs.select_for_update(no_key=True).values_list("pk", flat=True))
        if not live_pks:
            continue
        if seq is None:
            seq = _allocate_cascade_seq(project_id)
        values: dict[str, Any] = {
            "is_deleted": False,
            "server_version": F("server_version") + 1,
            "sync_seq": seq,
            "deleted_version": None,
        }
        if has_deleted_at:
            values["deleted_at"] = None
        model.objects.filter(pk__in=live_pks).update(**values)


#: History rows written per statement when a set-based cascade records many at once.
_HISTORY_BATCH = 500


def _record_bulk_history(model: type[Task] | type[Dependency], pks: Collection[Any]) -> None:
    """Write the history row ``save()`` would have for each row an ``update()`` changed.

    Call it after the update, in its transaction: the rows are read back, so history
    holds exactly what was written. The actor is the request's user, as it is for a
    per-row save. ``history_record_created`` does not fire (see ``history.signals``).
    """
    if not pks:
        return
    rows = list(model._base_manager.filter(pk__in=pks))
    get_history_manager_for_model(model).bulk_history_create(
        rows, update=True, batch_size=_HISTORY_BATCH
    )


def bulk_soft_delete_tasks(tasks: Iterable[Task]) -> int:
    """Tombstone many tasks with the cascade :meth:`Task.soft_delete` performs, in O(1) queries.

    The set-based twin of calling ``soft_delete()`` on each row (#2765). The per-row
    path costs ~8 statements per task (edge scan, child scan, version bump, sync_seq
    draw, deleted_version write, history row), so a 2000-task template undo was
    ~16k round-trips in one request. The cascade is identical — each root, its whole
    WBS subtree (drawer subtasks and structural children, ``task_subtree``'s project
    scoping, so a same-shaped path in another project is untouched), and every live
    dependency edge touching any of them — but is resolved with set queries and
    written with ``QuerySet.update()``.

    Preserved on purpose, because ``update()`` skips ``save()``:

    * ``server_version`` / ``deleted_version`` — ``F() + 1`` on both, so within one
      UPDATE ``deleted_version`` equals the new ``server_version`` as the per-row path
      records it;
    * ``sync_seq`` — drawn explicitly, or the tombstones sit below every client
      checkpoint and never reach an offline client (ADR-0686). Two independent draws,
      each per owning project: edges are keyed by the *predecessor's* project (the
      resolver ``save()`` uses), tasks by their *own* project, so a cross-project edge
      is stamped against the predecessor's project rather than the victim's. Each pass
      draws in sorted project order, but the two passes can interleave across projects
      (edges by predecessor project, then tasks by own project, with every lock held
      until commit), exactly as the per-row path did, so this gives no global lock
      order across concurrent undos;
    * ``deleted_at`` — the nightly reap's retention clock;
    * ``edited_at`` is left alone: deleting is not editing (ADR-0786 §4);
    * the Task post_save soft-delete receivers' effects, which ``update()`` would
      otherwise skip: ``RetroActionItem.promoted_task_id`` is cleared (ADR-0071) with
      a bumped ``server_version`` and a fresh ``sync_seq``, through the same helper
      the receiver uses (:func:`~.retro_services.clear_promoted_task_links`), and a
      ``BacklogItem`` still ``PULLED`` from a victim goes back to ``PROPOSED``
      (ADR-0069). Both cost one query when nothing matches;
    * one ``django-simple-history`` row per task and per edge, with the request's user
      as its actor.

    Not preserved: the Enterprise ``history_record_created`` signal, which no bulk
    history write fires. No ``task_status_changed`` fires either — a delete never changes
    status, so ``Task.soft_delete`` does not fire it.

    Rows already tombstoned are skipped, so unlike a per-row loop over stale instances a
    child swept by its parent's cascade is not bumped a second time.

    Returns:
        The number of task rows tombstoned (roots plus swept descendants).
    """
    roots = list(tasks)
    if not roots:
        return 0
    now = timezone.now()

    # Roots plus their descendants, live rows only, row-locked like the per-row
    # path's ``select_for_update`` on children.
    victims = list(
        task_subtrees(roots)
        .filter(is_deleted=False)
        .select_for_update()
        .values_list("pk", "project_id")
    )
    if not victims:
        return 0
    victim_ids = [pk for pk, _ in victims]

    # Edges first, while their endpoints still resolve; both orders are equivalent
    # (soft-delete keeps project_id) but this keeps the read before any write.
    edges = list(
        Dependency.objects.filter(
            Q(predecessor_id__in=victim_ids) | Q(successor_id__in=victim_ids),
            is_deleted=False,
        )
        # ``of``: ``predecessor__project_id`` joins the predecessor task, which may be a
        # surviving row outside ``victims`` that this delete has no reason to lock.
        .select_for_update(of=("self",))
        .values_list("pk", "predecessor__project_id")
    )
    edge_ids_by_project: dict[Any, list[Any]] = {}
    for edge_id, pred_project in edges:
        edge_ids_by_project.setdefault(pred_project, []).append(edge_id)
    for pred_project in sorted(edge_ids_by_project, key=str):
        edge_ids = edge_ids_by_project[pred_project]
        Dependency.objects.filter(pk__in=edge_ids).update(
            is_deleted=True,
            server_version=F("server_version") + 1,
            sync_seq=_allocate_cascade_seq(pred_project),
            deleted_version=F("server_version") + 1,
            deleted_at=now,
        )

    ids_by_project: dict[Any, list[Any]] = {}
    for pk, project_id in victims:
        ids_by_project.setdefault(project_id, []).append(pk)
    for project_id in sorted(ids_by_project, key=str):
        ids = ids_by_project[project_id]
        Task.objects.filter(pk__in=ids).update(
            is_deleted=True,
            server_version=F("server_version") + 1,
            sync_seq=_allocate_cascade_seq(project_id),
            deleted_version=F("server_version") + 1,
            deleted_at=now,
        )
        cascade_task_synced_children_soft_delete(ids, project_id, now=now)

    _record_bulk_history(Dependency, [edge_id for edge_id, _ in edges])
    _record_bulk_history(Task, victim_ids)

    # The Task post_save soft-delete receivers never fire for ``update()``; run their
    # effects set-wise. Retro action items go through the receiver's own helper, so
    # the cleared link carries a bumped ``server_version`` and a fresh ``sync_seq``
    # drawn before the item UPDATE (#2514, #4628). Backlog items keep the service's
    # own ``save()`` so ``server_version`` and the program's ``sync_seq`` are drawn
    # exactly as before; only items actually still PULLED from a victim are visited.
    from trueppm_api.apps.projects.backlog_services import reset_pulled_item_on_task_delete
    from trueppm_api.apps.projects.retro_services import clear_promoted_task_links

    clear_promoted_task_links(victim_ids)
    pulled_task_ids = list(
        BacklogItem.objects.filter(
            pulled_task_id__in=victim_ids,
            is_deleted=False,
            status=BacklogItemStatus.PULLED,
        ).values_list("pulled_task_id", flat=True)
    )
    for task_id in pulled_task_ids:
        reset_pulled_item_on_task_delete(str(task_id))
    return len(victim_ids)


def revive_dependency_tombstones(candidates: QuerySet[Dependency], seq: int) -> None:
    """Un-tombstone the edges in ``candidates``, at most one per edge key.

    ``unique_dependency`` covers live rows only, so one (predecessor, successor,
    dep_type) key can have a live row and any number of tombstones (delete, re-add,
    delete again). Reviving two of them in one UPDATE would violate the constraint
    and abort the whole restore. A live row is authoritative; otherwise the most
    recently deleted tombstone wins, because it is the last state the user saw.

    An edge whose two projects are no longer in the same program stays tombstoned:
    cross-project dependencies are same-program only (ADR-0120 D1). A move refuses
    to separate an edge a restore would revive, but a tombstone a user deleted with
    both ends live is not counted there, so it can span two programs by the time a
    later trash-and-restore of one end makes it a candidate (#4492). The NULL case
    is spelled out: two standalone ends stay together (a program delete detaches
    both and keeps the edge for the program's restore), one standalone end does not.
    A bare ``~Q(program=F(...))`` would keep that second case, NULL comparing unknown.

    The program's "block" slip policy is not consulted: a restored edge is an existing
    link coming back, not a new one (ADR-1738). Its consent state is kept as it was, so
    a proposal nobody accepted returns pending and meets the policy when it is accepted.

    Bypasses ``save()``, so the caller supplies the sync cursor ``seq``.
    """
    live_twin = Dependency.objects.filter(
        is_deleted=False,
        predecessor=OuterRef("predecessor"),
        successor=OuterRef("successor"),
        dep_type=OuterRef("dep_type"),
    )
    same_program = (
        Q(predecessor__project_id=F("successor__project_id"))
        | Q(predecessor__project__program_id=F("successor__project__program_id"))
        | Q(
            predecessor__project__program_id__isnull=True,
            successor__project__program_id__isnull=True,
        )
    )
    winners = (
        candidates.filter(same_program, is_deleted=True)
        .exclude(Exists(live_twin))
        .order_by(
            "predecessor_id",
            "successor_id",
            "dep_type",
            F("deleted_at").desc(nulls_last=True),
            "-server_version",
            "pk",
        )
        .distinct("predecessor_id", "successor_id", "dep_type")
        .values("pk")
    )
    # The ``NOT EXISTS`` above reads a snapshot, so a request creating the same edge can
    # commit between that read and this UPDATE's index write, and the partial unique
    # index then refuses the revival (#5172). The savepoint keeps the surrounding
    # restore alive, and the retry re-reads: the committed live row now excludes that
    # key, so the restore skips the edge that already exists live instead of failing.
    for attempt in (1, 2):
        try:
            with transaction.atomic():
                Dependency.objects.filter(pk__in=winners).update(
                    is_deleted=False,
                    server_version=F("server_version") + 1,
                    sync_seq=seq,
                    deleted_version=None,
                    deleted_at=None,
                )
            return
        except IntegrityError:
            if attempt == 2:
                raise


def linked_or_restorable_cross_edges(program_id: Any) -> QuerySet[Dependency]:
    """Cross-project edges in ``program_id`` that exist now or a restore would revive.

    Reads ``Dependency.objects`` on purpose: a delete cascade tombstones the edges of
    a trashed project or task, and restoring it revives them (#4492). Not a scheduler
    input. A tombstone with both ends live was removed by a user and is left out.
    Live rows come first, so they name the edge when a key also has tombstones.
    """
    return (
        Dependency.objects.filter(
            _LIVE_OR_RESTORABLE_EDGE,
            predecessor__project__program_id=program_id,
            successor__project__program_id=program_id,
        )
        .exclude(predecessor__project_id=F("successor__project_id"))
        .order_by("is_deleted", "pk")
    )


def linked_or_restorable_edges_touching(project_ids: Iterable[Any]) -> QuerySet[Dependency]:
    """Cross-project edges with an end in ``project_ids``, live or restorable, any program.

    The project-scoped twin of :func:`linked_or_restorable_cross_edges`, for a
    reassignment whose project is in no program yet (a program delete detaches its
    projects and leaves their edges in place) or whose edge already reaches outside
    the program (#4492).
    """
    ids = list(project_ids)
    return (
        Dependency.objects.filter(
            Q(predecessor__project_id__in=ids) | Q(successor__project_id__in=ids),
            _LIVE_OR_RESTORABLE_EDGE,
        )
        .exclude(predecessor__project_id=F("successor__project_id"))
        .order_by("is_deleted", "pk")
    )


# Live, or tombstoned by a delete cascade that a restore of the trashed end undoes.
_LIVE_OR_RESTORABLE_EDGE = (
    Q(is_deleted=False)
    | Q(predecessor__is_deleted=True)
    | Q(successor__is_deleted=True)
    | Q(predecessor__project__is_deleted=True)
    | Q(successor__project__is_deleted=True)
)


def cascade_project_children_restore(project: Project | uuid.UUID | str) -> None:
    """Un-tombstone every child of a soft-deleted project (#1113, ADR-0202).

    The inverse of :func:`cascade_project_children_soft_delete`. Restores **all**
    currently-tombstoned children of the project — tasks, dependency edges, sprints,
    baselines, and risks — bumping ``server_version`` on each so sync clients
    re-materialize them.

    Restore-all is deliberate (ADR-0202 §3): ``server_version``/``deleted_version`` are
    per-row counters, not a global clock, so there is no reliable cross-row marker to
    distinguish "tombstoned by this project's delete cascade" from "individually deleted
    by the user earlier". Once a project is tombstoned it is invisible and write-locked,
    so no child can be independently deleted while it sits in Trash; the tombstoned set
    at restore time is therefore the cascade set plus at most a pre-delete individual
    deletion, and erring toward completeness matches the "half-restore is worse than
    none" requirement.

    Idempotent: every pass filters ``is_deleted=True``, so a re-run (double-click, retry)
    touches only still-tombstoned rows and is a safe no-op that bumps no versions. Callers
    MUST run this inside an atomic transaction — a failure part-way through must roll the
    whole restore back rather than leave a half-restored project.

    Two per-model subtleties mirror the delete cascade in reverse:

    * **dependency edges** — restored only when *both* endpoints are live after this
      project's own tasks are restored (``predecessor__is_deleted=False`` AND
      ``successor__is_deleted=False``). A cross-project edge whose other endpoint is still
      in another trashed project stays tombstoned and resurrects naturally when that
      project is later restored. ``unique_dependency`` allows one live row per
      (predecessor, successor, dep_type), so :func:`revive_dependency_tombstones` skips a
      key that is already live and revives only the newest tombstone of a key that has
      several. Tasks are therefore restored BEFORE edges.
    * **risks** — restored per-row via ``Risk.restore`` so ``Risk.save`` re-fires
      ``risk_changed(action="saved")`` (the OSS extension point for the Enterprise
      portfolio risk rollup). A bulk update would silently skip the signal, exactly the
      trap the delete cascade avoids by tombstoning risks per-row.
    """
    project_id = project.pk if isinstance(project, Project) else project
    with transaction.atomic():
        _cascade_project_children_restore(project_id)


def _cascade_project_children_restore(project_id: uuid.UUID | str) -> None:
    # Re-take the sprint locks (a no-op when the caller already holds them, as
    # ``ProjectViewSet.restore`` does before ``project.restore()`` so the sprint-then-
    # project order holds there, #4959). A caller that has not touched the project row
    # yet gets the same order from this call.
    _lock_project_sprints(project_id, deleted=True)

    # These bulk .update()s bypass save(), so they draw no delta cursor on their own
    # and the restored rows would stay below every client checkpoint — an offline
    # client would never learn the project came back (ADR-0686). One value for the
    # whole cascade is right: it is one logical operation.
    seq = _allocate_cascade_seq(project_id)

    # Tasks first — un-tombstoning a task makes it a live endpoint, which the edge
    # pass below relies on. Clear deleted_at/deleted_version and bump server_version;
    # within one UPDATE every F() reads the pre-update column, so server_version and the
    # cleared markers resolve correctly (mirrors the delete cascade's bulk+F() shape).
    Task.objects.filter(project_id=project_id, is_deleted=True).update(
        is_deleted=False,
        server_version=F("server_version") + 1,
        sync_seq=seq,
        deleted_version=None,
        deleted_at=None,
    )
    # Dependency edges: both endpoints live, one revival per edge key.
    revive_dependency_tombstones(
        Dependency.objects.filter(
            Q(predecessor__project_id=project_id) | Q(successor__project_id=project_id),
            predecessor__is_deleted=False,
            successor__is_deleted=False,
        ),
        seq,
    )
    # ADR-0370 (#4830): a revived link — typically a cross-project one — whose
    # predecessor became a summary while this project sat in the trash would fail
    # every recalculation of that predecessor's project. Retire it again.
    from trueppm_api.apps.projects.summary_link_guard import retire_revived_summary_start_links

    retire_revived_summary_start_links(Task.objects.filter(project_id=project_id, is_deleted=False))
    # Synced children of the now-live tasks (#4951), after the tasks and edges so a
    # relation's endpoint check sees both ends live.
    cascade_task_synced_children_restore(
        Task.objects.filter(project_id=project_id, is_deleted=False).values("pk"),
        project_id,
        seq=seq,
    )
    Sprint.objects.filter(project_id=project_id, is_deleted=True).update(
        is_deleted=False,
        server_version=F("server_version") + 1,
        sync_seq=seq,
        deleted_version=None,
    )
    # Baseline takes no cursor: it is not a sync delta source.
    Baseline.objects.filter(project_id=project_id, is_deleted=True).update(
        is_deleted=False,
        server_version=F("server_version") + 1,
        deleted_version=None,
    )
    # Risks per-row so risk_changed(action="saved") fires (send_robust) for the
    # Enterprise rollup; a bulk update would bypass Risk.save's signal path.
    for risk in Risk.objects.filter(project_id=project_id, is_deleted=True):
        risk.restore()


class WbsPathOccupied(Exception):
    """A tombstoned task's ``wbs_path`` was taken by a live row while it was deleted.

    Raised by :meth:`Task.restore` under its default ``refuse`` policy. Carries the
    occupying row so a caller can name it — a 409 that says only "conflict" leaves the
    user with a task they cannot get back and no way to find out why (#3071).
    """

    def __init__(self, task: Task, occupant: Task) -> None:
        self.task = task
        self.occupant = occupant
        super().__init__(f"WBS position {task.wbs_path} is held by a live task ({occupant.pk}).")


def wbs_path_occupant(project_id: Any, wbs_path: Any, *, exclude_pk: Any = None) -> Task | None:
    """The live task holding ``wbs_path`` in this project, if any.

    ``unique_task_wbs_path_per_project_live`` is scoped to live rows, so a tombstone
    never occupies anything — which is precisely why a tombstone's number can be handed
    out again while it is deleted, and why the row cannot simply be un-deleted later.
    """
    if not wbs_path:
        return None
    rows = Task.objects.filter(project_id=project_id, wbs_path=str(wbs_path), is_deleted=False)
    if exclude_pk is not None:
        rows = rows.exclude(pk=exclude_pk)
    return rows.first()


def next_free_wbs_path(project_id: Any, wbs_path: Any) -> str:
    """``wbs_path`` if it is free, otherwise the next free position at its own level.

    "Next" is one past the highest numeric label among that level's **live and
    tombstoned** rows, not one past the count: a level with a gap in it would otherwise
    be handed a number it already holds. Tombstones are counted for the same reason
    :func:`_next_root_wbs_path` counts them — a number a tombstone still holds is a
    number some later restore is going to want back.

    Only the last segment moves, so the row returns to the same parent it was deleted
    from. Its own descendants are **not** followed; a caller re-pathing a row that has a
    live subtree must move the subtree too, which is why the endpoint refuses instead.
    """
    path = str(wbs_path)
    prefix, _, _ = path.rpartition(".")
    if wbs_path_occupant(project_id, path) is None:
        return path

    level = Task.objects.filter(project_id=project_id, wbs_path__isnull=False)
    if prefix:
        level = level.filter(wbs_path__descendant=prefix).exclude(
            wbs_path__regex=rf"^{re.escape(prefix)}\.\d+\."
        )
    else:
        level = level.filter(wbs_path__regex=r"^\d+$")
    highest = 0
    for taken in level.values_list("wbs_path", flat=True):
        label = str(taken).rpartition(".")[2]
        if label.isdigit():
            highest = max(highest, int(label))
    return f"{prefix}.{highest + 1}" if prefix else str(highest + 1)


def task_subtree(task: Task) -> QuerySet[Task]:
    """The task plus its WBS descendants, scoped to its own project (#3010)."""
    return Task.objects.filter(
        Q(pk=task.pk) | Q(wbs_path__descendant=str(task.wbs_path)),
        project_id=task.project_id,
    )


def task_subtrees(tasks: Iterable[Task]) -> QuerySet[Task]:
    """Union of :func:`task_subtree` over many tasks — one queryset, one query (#4592)."""
    cond = Q(pk__in=[t.pk for t in tasks])
    for t in tasks:
        if t.wbs_path:
            cond |= Q(project_id=t.project_id, wbs_path__descendant=str(t.wbs_path))
    return Task.objects.filter(cond)


def rows_whose_delete_spares_all_others(task_ids: Iterable[Any]) -> set[Any]:
    """The subset of ``task_ids`` that can be deleted without taking any other row.

    A task delete cascades over its whole WBS subtree, so an undo or sweep that
    skips edited rows must also skip every row *above* one: deleting an untouched
    summary would tombstone the edited child it had just reported as kept
    (ADR-0789 §5, #4941). The same holds for any other live descendant outside the
    set, such as a row somebody added under a seeded summary. Keeping the ancestor,
    rather than deleting it and sparing the child, avoids stranding the child under a
    deleted parent.

    One pass is enough: a row outside the set that survives under a kept row is
    also under every ancestor of that row.
    """
    return rows_whose_deletes_spare_all_others([task_ids])[0]


def rows_whose_deletes_spare_all_others(id_sets: Iterable[Iterable[Any]]) -> list[set[Any]]:
    """:func:`rows_whose_delete_spares_all_others` for several separate sets at once.

    Two queries however many sets there are, so a page of undo ledgers can state what
    each undo would really delete. Each set is judged alone: a row is spared when any
    live row below it is outside *its own* set.
    """
    wanted = [{str(pk) for pk in ids} for ids in id_sets]
    rows = {
        str(pk): (pk, project_id, str(path or ""))
        for pk, project_id, path in Task.objects.filter(
            pk__in=set().union(*wanted), is_deleted=False
        ).values_list("pk", "project_id", "wbs_path")
    }
    live_below: Counter[tuple[Any, str]] = Counter()
    if rows:
        for project_id, path in Task.objects.filter(
            project_id__in={project_id for _, project_id, _ in rows.values()}, is_deleted=False
        ).values_list("project_id", "wbs_path"):
            live_below.update(_strict_ancestors(project_id, str(path or "")))
    result: list[set[Any]] = []
    for ids in wanted:
        members = [rows[pk] for pk in ids if pk in rows]
        own_below: Counter[tuple[Any, str]] = Counter()
        for _, project_id, path in members:
            own_below.update(_strict_ancestors(project_id, path))
        result.append(
            {
                pk
                for pk, project_id, path in members
                if own_below[(project_id, path)] == live_below[(project_id, path)]
            }
        )
    return result


def outermost_tasks(tasks: Iterable[Task]) -> list[Task]:
    """The rows of ``tasks`` that sit under no other row of it, in outline order.

    :meth:`Task.soft_delete` takes the whole subtree, so a caller deleting a set row by
    row must call it on these only. Calling it on a row its parent's delete already took
    would delete that row twice: a second version, and a second history entry.
    """
    rows = sorted(tasks, key=lambda t: str(t.wbs_path or ""))
    held = {(t.project_id, str(t.wbs_path)) for t in rows if t.wbs_path}
    return [
        t for t in rows if held.isdisjoint(_strict_ancestors(t.project_id, str(t.wbs_path or "")))
    ]


def _strict_ancestors(project_id: Any, path: str) -> list[tuple[Any, str]]:
    labels = path.split(".")
    return [(project_id, ".".join(labels[:depth])) for depth in range(1, len(labels))]


def cross_project_edge_rows(
    *, project_id: Any = None, tasks: QuerySet[Task] | None = None
) -> list[dict[str, Any]]:
    """Live cross-project edges touching a project or a set of tasks (#4592).

    Used to find the *other* project(s) a cascade (task or project soft-delete /
    restore) reaches, so they can be recalculated and notified. One query, no
    per-edge lookups. Rows carry ``id``, ``pending_acceptance``, ``pred_pid`` and
    ``succ_pid`` (string project ids). Callers collect BEFORE a delete cascade (the
    edges are live then) and AFTER a restore cascade.
    """
    if (project_id is None) == (tasks is None):
        raise ValueError("pass exactly one of project_id or tasks")
    if tasks is not None:
        scope = Q(predecessor__in=tasks) | Q(successor__in=tasks)
    else:
        scope = Q(predecessor__project_id=project_id) | Q(successor__project_id=project_id)
    rows = Dependency.objects.filter(scope, is_deleted=False).values_list(
        "id", "pending_acceptance", "predecessor__project_id", "successor__project_id"
    )
    return [
        {"id": str(i), "pending_acceptance": pend, "pred_pid": str(pp), "succ_pid": str(sp)}
        for i, pend, pp, sp in rows
        if pp != sp
    ]


@dataclass(frozen=True)
class DeletedRows:
    """Exactly what one delete tombstoned, for a restore that must bring back no more."""

    task_ids: frozenset[str]
    link_ids: frozenset[str]
    #: Keyed ``"<app_label>.<Model>"``, as :func:`live_task_synced_children` returns it.
    synced_children: dict[str, list[str]]


def cascade_task_children_restore(task: Task, *, only: DeletedRows | None = None) -> None:
    """Restore a task's tombstoned subtree and dependency edges — inverse of
    :meth:`Task.soft_delete`'s cascade (#2078).

    The subtree-scoped analog of :func:`cascade_project_children_restore`. Restores the
    **whole** tombstoned subtree — structural WBS children and drawer subtasks alike —
    matching the scope of :meth:`Task.soft_delete`'s cascade exactly. Until #3173 both
    sides were narrowed to ``is_subtask=True``; the delete half was the bug, and
    narrowing the restore to match it would have made Undo a partial inverse, which is
    worse than either consistent choice. Restores, in order (tasks before edges, so an
    un-tombstoned task is a live endpoint the edge pass relies on):

    1. **Descendants** — ``is_deleted=True`` tasks under
       ``wbs_path__descendant=task.wbs_path``.
    2. **Dependency edges** — tombstoned edges touching the restored subtree, restored
       only when BOTH endpoints are now live, at most one per
       (predecessor, successor, dep_type) and none where that key is already live
       (:func:`revive_dependency_tombstones`).
    3. **Assignments** need no action — the delete never tombstones them, so they return
       for free with the row.

    Idempotent: every pass filters ``is_deleted=True``, so a re-run touches only still-
    tombstoned rows and bumps no versions. Every restored row bumps ``server_version`` so
    the offline pull re-materializes it (ADR-0202). Caller MUST be inside ``atomic()``.

    Errs toward completeness like the project cascade: per-row ``server_version`` /
    ``deleted_version`` are counters, not a global clock, so there is no reliable marker
    distinguishing "tombstoned by this delete cascade" from "a subtask individually deleted
    earlier, then its parent deleted". Restoring the parent may resurrect that earlier-
    deleted subtask — the same bounded, accepted tradeoff ("half-restore is worse than
    none"), with a narrower blast radius (one task's wbs subtree, not a project).

    ``only`` removes that tradeoff for a caller that recorded what the delete took (the
    delete receipt's ``undo_token``, ADR-1719): no row, link or synced child outside it
    comes back, so what was deleted earlier stays in Trash.
    """
    # Bulk .update() bypasses save(), so the restored subtree needs an explicit
    # cursor or it stays below every client checkpoint and never syncs (ADR-0686).
    seq = _allocate_cascade_seq(task.project_id)

    if task.wbs_path:
        descendants = Task.objects.filter(
            # `wbs_path` is project-scoped and every project numbers from "1", so the
            # prefix alone is not a subtree — it matches the same-shaped path in EVERY
            # other project (#3010). Without this the restore un-deleted other projects'
            # tombstoned subtasks and stamped them with a sequence value drawn from THIS
            # project, corrupting their delta cursor as well.
            project_id=task.project_id,
            is_deleted=True,
            wbs_path__descendant=str(task.wbs_path),
        )
        if only is not None:
            descendants = descendants.filter(pk__in=only.task_ids)
        _repath_occupied_descendants(descendants, seq)
        # Named before the update, which empties ``descendants``.
        descendant_ids = list(descendants.values_list("pk", flat=True))
        Task.objects.filter(pk__in=descendant_ids, is_deleted=True).update(
            is_deleted=False,
            server_version=F("server_version") + 1,
            sync_seq=seq,
            deleted_version=None,
            deleted_at=None,
        )
        _record_bulk_history(Task, descendant_ids)

    # Edges touching the restored subtree (the task itself or any wbs descendant), gated
    # on both endpoints live, one revival per key — mirrors the project cascade's edge pass.
    # Same scoping bug, same fix: an unscoped prefix pulls other projects' rows into the
    # subtree and restores dependency edges that belong to them (#3010).
    subtree = Task.objects.filter(
        Q(pk=task.pk) | Q(wbs_path__descendant=str(task.wbs_path)),
        project_id=task.project_id,
    )
    links = Dependency.objects.filter(
        Q(predecessor__in=subtree) | Q(successor__in=subtree),
        predecessor__is_deleted=False,
        successor__is_deleted=False,
    )
    if only is not None:
        links = links.filter(pk__in=only.link_ids)
    deleted_link_ids = list(links.filter(is_deleted=True).values_list("pk", flat=True))
    revive_dependency_tombstones(links, seq)
    if deleted_link_ids:
        revived_links = Dependency.objects.filter(pk__in=deleted_link_ids, is_deleted=False)
        _record_bulk_history(Dependency, list(revived_links.values_list("pk", flat=True)))
    # ADR-0370 (#4830): a revived SS/SF link whose predecessor became a summary while
    # this subtree sat in the trash would fail every recalculation. Retire it again.
    from trueppm_api.apps.projects.summary_link_guard import retire_revived_summary_start_links

    retire_revived_summary_start_links(subtree.filter(is_deleted=False))

    # Synced children of the restored rows (#4948), after the tasks are live so a
    # relation's endpoint check sees them.
    revived = subtree.filter(is_deleted=False)
    if only is not None:
        revived = revived.filter(pk__in=only.task_ids)
    cascade_task_synced_children_restore(
        list(revived.values_list("pk", flat=True)),
        task.project_id,
        only=None if only is None else only.synced_children,
    )


def _repath_occupied_descendants(descendants: QuerySet[Task], seq: int) -> None:
    """Move any descendant whose path was taken while the subtree was tombstoned (#3071).

    The cascade below un-deletes the subtree with one bulk ``.update()``, which cannot
    see a per-row conflict — and ``unique_task_wbs_path_per_project_live`` is
    ``DEFERRED``, so the collision it creates surfaces at ``COMMIT`` as an
    ``IntegrityError`` naming a constraint and no row. A tombstoned row's slot can be
    reallocated the moment it is deleted, because the constraint covers live rows only,
    so this is reachable from delete / add-in-its-place / undo — for a structural child
    (since #3173) exactly as for a drawer subtask.

    **Re-path rather than refuse**, the opposite of the single-row endpoint's policy.
    A cascade has no person to ask and no useful partial outcome: abandoning the restore
    because one of forty descendants lost its slot leaves the caller with neither the
    old state nor the new one. A row that comes back one position over is findable; a
    row that does not come back is not.

    Runs *before* the bulk update, while the rows are still tombstoned, so each
    re-pathed row is written by a plain ``.update()`` that is itself collision-free —
    ``next_free_wbs_path`` reads live *and* tombstoned labels, so two conflicted
    siblings cannot be handed the same replacement.

    ``descendants`` is the tombstoned rows the caller is about to un-delete, one project's.
    """
    occupied = descendants.filter(
        Exists(
            Task.objects.filter(
                project_id=OuterRef("project_id"),
                wbs_path=OuterRef("wbs_path"),
                is_deleted=False,
            )
        )
    ).order_by("wbs_path")
    for row in occupied:
        Task.objects.filter(pk=row.pk).update(
            wbs_path=next_free_wbs_path(row.project_id, row.wbs_path),
            server_version=F("server_version") + 1,
            sync_seq=seq,
        )


def _lock_project_sprints(project_id: uuid.UUID | str, *, deleted: bool) -> None:
    """Lock the project's sprints, in pk order, before the cascade draws its cursor (#4959).

    Retro carryover locks its target sprint and then the project row
    (``lock_project_before_items``), as do activate, cancel and ``close_sprint``. The
    cascade used to take the project row first (its cursor draw) and update the
    sprints last, which closes a cycle with any of them. Taking the sprints first puts
    the cascade in the same sprint-then-project order, so there is no cycle to detect.
    ``FOR NO KEY UPDATE`` for the reason ``_lock_carryover_target_sprint`` gives: it
    still conflicts with the ``FOR UPDATE`` the state changers take, and does not block
    the key-share a task moving into a sprint takes. Pk order keeps two cascades (and a
    cascade against a multi-sprint locker) from forming a cycle among sprints. Caller
    must be inside ``atomic()``.
    """
    list(
        Sprint.objects.select_for_update(no_key=True)
        .filter(project_id=project_id, is_deleted=deleted)
        .order_by("pk")
        .values_list("pk", flat=True)
    )


def cascade_project_children_soft_delete(project: Project | uuid.UUID | str) -> None:
    """Tombstone every board-scoped child of a (soft-deleted) project.

    Runs in one transaction (opened here when the caller has none) because it takes row
    locks that must be held until its writes commit.

    Split out of ``Project.soft_delete`` in #1112 so the expensive cascade can run
    in a background Celery task instead of the request transaction. Callable
    directly for the synchronous full-effect path.

    Idempotent: every pass filters ``is_deleted=False``, so only still-live rows
    are touched and a re-run — a Celery retry after a broker hiccup, or a
    duplicate dispatch — is a safe no-op that bumps no versions and emits no
    duplicate tombstones.

    Bulk ``update()`` with ``F()`` replicates ``VersionedModel.soft_delete``'s
    version bump for tasks, dependency edges, sprints, and baselines in one
    round-trip per model instead of one per row (the #1112 win). Within a single
    UPDATE every ``F()`` reads the pre-update column, so ``server_version`` and
    ``deleted_version`` both resolve to ``old + 1`` — i.e. ``deleted_version``
    equals the new ``server_version``, exactly as the per-row path recorded it.

    Two per-model side effects that bulk update cannot express are handled
    explicitly, preserving the sync-tombstone semantics #1111 established:

    * **dependency edges** — ``Task.soft_delete`` tombstones each task's edges;
      here a single pass tombstones every edge whose predecessor *or* successor
      lives in the project (this also covers cross-project edges, whose surviving
      endpoint in another project loses the link, matching the per-row path);
    * **risks** — ``Risk.soft_delete`` emits the ``risk_changed`` signal (the OSS
      extension point for the Enterprise portfolio risk rollup, sent robustly), so
      risks go through their per-row ``soft_delete`` rather than a bulk update that
      would silently skip the signal. Risk counts are small, so per-row is cheap.

    Subtasks need no special traversal: every task in the project — subtask or not
    — is tombstoned by the single task update, so the WBS descendant walk that
    ``Task.soft_delete`` performs for drawer-subtasks is unnecessary here.

    Note: bulk ``update()`` does not create ``django-simple-history`` rows for the
    tombstoned children; sync and the nightly reap key off ``server_version`` /
    ``deleted_version`` (both set here), not history, so this is intended.
    """
    project_id = project.pk if isinstance(project, Project) else project
    with transaction.atomic():
        _cascade_project_children_soft_delete(project_id)


def _cascade_project_children_soft_delete(project_id: uuid.UUID | str) -> None:
    now = timezone.now()
    # Sprints before the cursor draw below: sprint-then-project is the order every
    # sprint locker uses, so this cannot deadlock with a retro carryover (#4959).
    _lock_project_sprints(project_id, deleted=False)

    # These tombstones are the *only* way an offline client learns the children are
    # gone, and bulk .update() bypasses save() — without an explicit cursor they sit
    # below every checkpoint and the client keeps showing deleted rows forever
    # (ADR-0686). One value for the whole cascade: it is one logical operation.
    seq = _allocate_cascade_seq(project_id)

    # Edges before tasks is not required for correctness — soft-delete leaves each
    # task's project_id in place, so the edge match by endpoint→project is stable
    # regardless of order — but tombstoning edges in one predecessor-or-successor
    # pass is the whole point: it replaces Task.soft_delete's per-task edge sweep.
    Dependency.objects.filter(
        Q(predecessor__project_id=project_id) | Q(successor__project_id=project_id),
        is_deleted=False,
    ).update(
        is_deleted=True,
        server_version=F("server_version") + 1,
        sync_seq=seq,
        deleted_version=F("server_version") + 1,
        deleted_at=now,
    )
    Task.objects.filter(project_id=project_id, is_deleted=False).update(
        is_deleted=True,
        server_version=F("server_version") + 1,
        sync_seq=seq,
        deleted_version=F("server_version") + 1,
        deleted_at=now,
    )
    # Synced children of the project's tasks (#4951): the task update above bypasses
    # Task.soft_delete, so without this the reap hard-deletes them and no client is
    # ever told. Same cursor as the tasks, so the delta is wholly one side of a checkpoint.
    cascade_task_synced_children_soft_delete(
        Task.objects.filter(project_id=project_id).values("pk"), project_id, now=now, seq=seq
    )
    Sprint.objects.filter(project_id=project_id, is_deleted=False).update(
        is_deleted=True,
        server_version=F("server_version") + 1,
        sync_seq=seq,
        deleted_version=F("server_version") + 1,
    )
    # Baseline takes no cursor: it is not a sync delta source.
    Baseline.objects.filter(project_id=project_id, is_deleted=False).update(
        is_deleted=True,
        server_version=F("server_version") + 1,
        deleted_version=F("server_version") + 1,
    )
    # Risks per-row so risk_changed fires (send_robust) for the Enterprise rollup;
    # a bulk update would bypass Risk.soft_delete's signal.
    for risk in Risk.objects.filter(project_id=project_id, is_deleted=False):
        risk.soft_delete()


# ---------------------------------------------------------------------------
# Task
# ---------------------------------------------------------------------------

DEPENDENCY_TYPE_CHOICES = [
    ("FS", "Finish-to-Start"),
    ("SS", "Start-to-Start"),
    ("FF", "Finish-to-Finish"),
    ("SF", "Start-to-Finish"),
]


class EstimateStatus(models.TextChoices):
    """Approval state for three-point estimates on a task.

    Only meaningful when the project's estimation_mode is SUGGEST_APPROVE.
    PENDING: a Contributor has submitted values; awaiting Scheduler approval.
    ACCEPTED: estimates are approved and eligible for Monte Carlo sampling.

    In OPEN mode this field is always null (not tracked).
    In PM_ONLY mode writes come from Scheduler+ directly and are always ACCEPTED.
    """

    PENDING = "pending", "Pending Approval"
    ACCEPTED = "accepted", "Accepted"


class EstimateAuthority(models.TextChoices):
    """Who was permitted to author a task's three-point estimate (#2646).

    ``estimate_status`` is ``None`` under both ``open`` and ``pm_only``, so it
    cannot tell a reader whether a range is PM-authored or contributor-authored.
    This is the discriminating server fact, stamped at write time from the
    project's ``estimation_mode``. It is ``None`` for rows written before the field
    existed ("unknown"): grandfathered rows are flagged, not backfilled, because a
    backfill would have to guess the mode in force at each historical write.
    """

    PM_AUTHORED = "pm_authored", "PM authored"
    OPEN = "open", "Open (any member)"


class DurationUnit(models.TextChoices):
    """Unit a task's estimate is authored and displayed in (#2975).

    Presentation only. ``Task.duration`` is always an integer count of working
    days — the engine, the WASM conformance fixtures, MS Project export and the
    ``TaskDurationChange`` audit all depend on that. ``HOURS`` changes what the
    user types and reads, converting through ``Calendar.hours_per_day``, and the
    client states any rounding out loud.
    """

    DAYS = "days", "Days"
    HOURS = "hours", "Hours"


class StructureRole(models.TextChoices):
    """What a row IS, declared by the author rather than inferred (#2950).

    The defect this closes: container-ness is derived from a live structural
    child-count probe (:func:`task_is_phase`), so a row's identity is
    **retroactive and silent** — a card now, a lane once someone drops work under
    it, a card again when that work is deleted. The Board has to decide "lane or
    card?" on every render from a fact that flips underneath it, which is why the
    same object rendered as both (ADR-0843, #2947).

    This field governs **rendering, board grouping, creation affordances and
    vocabulary — and nothing else.** It is deliberately NOT an input to
    computation:

    * ``is_summary`` / ``is_phase`` stay derived server-side from structural
      child count, and stay the only input to rollup. This design does not move
      one line of the rollup code.
    * The **derived fact wins for the math.** Declared ``WORK`` that somehow has
      children *is* a container for every computation; the declaration is a
      display claim the server refuses to accept once it is contradicted (the
      ``409`` on the write path), not a lever over the schedule.
    * A declared ``CONTAINER`` with no children computes as a leaf with nothing
      to roll up — **empty, not zero** — so it never drags a rollup down or
      reports false health, and still renders as a container everywhere.

    ``MILESTONE`` is the same object the existing ``is_milestone`` /
    ``DeliveryMode.MILESTONE`` / ``duration = 0`` invariant already describes;
    this field only lets the author *say so* on the create path instead of the
    server inferring it from a zero duration.
    """

    WORK = "work", "Work"
    CONTAINER = "container", "Container"
    MILESTONE = "milestone", "Milestone"


class TaskStatus(models.TextChoices):
    """Workflow state for a task on the Kanban board.

    5-column model (issue #178): BACKLOG → NOT_STARTED → IN_PROGRESS → REVIEW → COMPLETE.
    ON_HOLD is retained for backwards compatibility; existing ON_HOLD rows are migrated
    to BACKLOG in migration 0020. New tasks should never be set to ON_HOLD.

    status and percent_complete are loosely coupled: a task can be In Review at
    60% complete, but a task in COMPLETE is always 100%. The save() method
    coerces percent_complete to 100 whenever status is set to COMPLETE so the
    UI display, the SPI math, and the column the card lives in stay consistent
    (#381 follow-up). The CPM engine ignores status; it drives the schedule
    from duration and dependencies only.
    """

    BACKLOG = "BACKLOG", "Backlog"
    NOT_STARTED = "NOT_STARTED", "Not started"
    IN_PROGRESS = "IN_PROGRESS", "In progress"
    REVIEW = "REVIEW", "Review"
    ON_HOLD = "ON_HOLD", "On hold"  # legacy — maps to Backlog in board config
    COMPLETE = "COMPLETE", "Complete"


class BlockerType(models.TextChoices):
    """Optional structured classification of a contributor's blocker (#1135, ADR-0124).

    The *type* is the team-shareable triage signal — "3 tasks waiting on an external
    vendor" routes to one call, whereas three paragraphs of free text route to nobody.
    It is deliberately distinct from the free-text ``blocked_reason``, which stays
    private to the assignee + @-mentioned (the Morgan surveillance boundary): type, age,
    and actor are routable/queryable; the reason text is never a filterable field.

    Empty string = no type recorded (the flag may be raised with only free text). This
    is NOT a severity — it classifies *what kind* of impediment, to route the unblock.
    """

    DEPENDENCY = "dependency", "Waiting on dependency"
    RESOURCE = "resource", "Missing resource"
    VENDOR = "vendor", "External vendor"
    DECISION = "decision", "Decision needed"
    OTHER = "other", "Other"


class TaskType(models.TextChoices):
    """Work-item taxonomy for a task (ADR-0105, #363).

    Default is TASK so every pre-existing row keeps its current semantics — the
    field is purely additive. EPIC is special: an epic is a *grouping* node, not
    schedulable work. Epics are excluded from CPM input and every committed-delivery
    aggregate (see ``CommittedTaskManager`` and ``scheduling/tasks.py::_run_schedule``),
    exactly as ``is_recurring`` templates are. The epic→story link is the ``Task.epic``
    self-FK, deliberately parallel to (and independent of) the WBS ``wbs_path`` (#364).

    TECH_DEBT (ADR-0178, #1076) is the inverse of EPIC: it *is* schedulable work that
    consumes sprint capacity, so it deliberately is NOT added to the EPIC aggregate
    exclusion — debt counts toward velocity and committed-delivery aggregates like a
    STORY/TASK. Its only distinct treatment is reporting: it is filterable via the
    ``?type=`` task-list param and surfaced with its own board badge/toggle, which is
    what lets a team see "how much capacity went to debt" without hiding that capacity.
    """

    EPIC = "epic", "Epic"
    STORY = "story", "Story"
    TASK = "task", "Task"
    BUG = "bug", "Bug"
    SPIKE = "spike", "Spike"
    TECH_DEBT = "tech_debt", "Tech Debt"


class DorState(models.TextChoices):
    """Definition-of-Ready signal for a backlog story (ADR-0105, #731).

    Named ``dor`` (not ``readiness``) on the model because ``TaskSerializer`` already
    exposes a *computed* ``readiness`` field — the board-card ReadinessChip signal
    {idea/estimated/ready/baselined} from ADR-0057 — which is a different concept (a
    derived board affordance, not settable PO intent). This is the PO's stored DoR
    intent, set via the story drawer (Mark ready / Send to refine).

    The READY transition is gated server-side — see ``Task.dor_blockers`` and the
    serializer: a story may only become READY when it is estimated (``story_points``
    set) and every acceptance criterion has ``status == "met"``. A failing or pending
    AC, or an unestimated story, blocks Ready. IDEA is the default for new stories.
    """

    IDEA = "idea", "Idea"
    REFINE = "refine", "Refine"
    READY = "ready", "Ready"


class GovernanceClass(models.TextChoices):
    """A label saying which way of working a task's subtree follows (ADR-0036, ADR-1794).

    It is descriptive and blocks nothing: no gate, sprint or workflow code reads
    it. ``FLOW`` (the default) labels sprint or kanban work; ``GATED`` labels
    phase-gated waterfall work; ``HYBRID`` labels a mix, is still accepted and
    stored, and is no longer offered by the web pickers. Distinct from
    ``delivery_mode``, which selects *how the work is executed and estimated*.
    Default FLOW keeps every pre-existing row purely additive.
    """

    GATED = "gated", "Gated"
    FLOW = "flow", "Flow"
    HYBRID = "hybrid", "Hybrid"


#: Published on every ``governance_class`` field in the API schema (ADR-1794). Passed as
#: serializer ``help_text``, not model ``help_text``, so it needs no migration.
GOVERNANCE_CLASS_HELP = (
    "A descriptive label. It blocks nothing and changes no dates. `hybrid` is deprecated: "
    "use `flow` or `gated`. The API still accepts it, and no removal is planned."
)


class DeliveryMode(models.TextChoices):
    """How a task is executed, rendered, and rolled up (ADR-0036, #407).

    Drives the rollup engine's ``percent_complete`` interpretation (#408): a
    ``SCRUM`` node rolls up from story-point burndown, a ``KANBAN`` node from item
    throughput (done/total), a ``WATERFALL`` node from explicit percent entry, and
    a ``MILESTONE`` node is a zero-duration gate. Also feeds the agile-aware Monte
    Carlo (#411): SCRUM subtrees sample from the team velocity distribution. Default
    WATERFALL preserves every existing task's current behavior.
    """

    WATERFALL = "waterfall", "Waterfall"
    SCRUM = "scrum", "Scrum"
    KANBAN = "kanban", "Kanban"
    MILESTONE = "milestone", "Milestone"


class ExecutorKind(models.TextChoices):
    """Who performs a task: a person or an agent (ADR-1485 child 14, ADR-0112)."""

    HUMAN = "human", "Human"
    AGENT = "agent", "Agent"


class AgentTaskState(models.TextChoices):
    """Where an agent-executed task is in the agent's own lifecycle.

    Distinct from ``Task.status`` (the PM-visible board/schedule status): this is the
    agent's work state. The empty string is "not an agent task / not queued yet" and is
    the only value valid while ``executor_kind`` is ``human``.
    """

    QUEUED = "queued", "Queued"
    RUNNING = "running", "Running"
    DONE = "done", "Done"
    NEEDS_REVIEW = "needs_review", "Needs review"
    REFUSED = "refused", "Refused"


class TaskSource(models.TextChoices):
    """What wrote a task row (ADR-0786, #2730).

    Only bulk row-writing origins get their own value; everything a person typed
    one row at a time is ``HAND``, which is the field default so no existing row
    needs a backfill. ``HAND`` rows carry ``seeded_at IS NULL`` and are therefore
    outside the untouched-seed sweep by construction, whatever else is true of them.

    A member here is only correct if some write path actually sets it (#3038: a
    declared-and-never-written member answers the provenance question wrong rather
    than not at all — worse than no value). Every task creation path is responsible
    for stamping the member that names it explicitly; relying on the field default
    is only correct for a genuinely hand-authored row. See ``TaskBulkView``
    (``task_bulk.py``, ``TASK_BULK_ORIGIN_SOURCE_KINDS``) for how a single shared
    endpoint tells its distinct callers apart, and the importers
    (``msproject/importer.py``, ``csvimport/tasks.py``, ``jiraimport/tasks.py``,
    ``seed/importer.py``) for the bulk_create path.
    """

    HAND = "hand", "Hand-authored"
    TEMPLATE = "template", "Project template"
    SEED_IMPORT = "seed_import", "Native seed import"
    CSV_IMPORT = "csv_import", "CSV/Excel import"
    MSPROJECT_IMPORT = "msproject_import", "MS Project import"
    JIRA_IMPORT = "jira_import", "Jira import"
    PASTE = "paste", "Pasted rows"


#: Default window for "recently seeded" — the seven days the seeded landing offers
#: "Delete untouched rows (N)" for (ADR-0786 §2). Callers that measure retention
#: rather than offer a sweep pass their own window; nothing hard-codes this but the
#: default argument.
UNTOUCHED_SEED_WINDOW = timedelta(days=7)


class TaskQuerySet(models.QuerySet["Task"]):
    """Task queryset whose row locks do not block a foreign-key check on the task (#5520)."""

    def select_for_update(
        self,
        nowait: bool = False,
        skip_locked: bool = False,
        of: Sequence[str] = (),
        no_key: bool = True,
    ) -> TaskQuerySet:
        """Lock tasks ``FOR NO KEY UPDATE`` unless the caller passes ``no_key=False``.

        PostgreSQL takes ``FOR KEY SHARE`` on a task to check a foreign key that points
        at it, and Django defers that check to ``COMMIT``. By then a write to a synced
        child (a time entry, a link, a dependency) holds the project row from its
        ``sync_seq`` draw. The check runs on edits as well as inserts: ``VersionedModel.save``
        updates its row twice, and PostgreSQL re-checks every foreign key of a row the
        same transaction already wrote, changed or not. Task writers take the two rows
        the other way round, task first and project second, so a plain ``FOR UPDATE``,
        which conflicts with ``FOR KEY SHARE``, deadlocks the pair.

        ``FOR NO KEY UPDATE`` conflicts with itself and with ``FOR UPDATE``, so task
        lockers still exclude each other, and it is the lock an ordinary ``UPDATE`` of
        the row takes anyway. What it stops doing is parking a child write at ``COMMIT``.
        That never protected an invariant: by then the child is validated and written,
        and it commits as soon as the lock goes. A guard over a task's children has to
        lock the task on both sides, as the summary-link and link-cap guards do.

        The default is here rather than at each call site so that a lock taken through
        ``Task.objects``, ``Task.committed`` or a relation to tasks has the right mode
        without the caller choosing it. It does not reach two other ways to lock a task:

        * ``Task._base_manager``, which does not use this class. Pass ``no_key=True``.
        * A lock on another model whose queryset joins the task, through
          ``select_related`` or a lookup such as ``task__status``. Without ``of=``
          PostgreSQL locks every joined row, plain ``FOR UPDATE``. Pass
          ``of=("self",)``, and lock the task through ``Task.objects`` if it must be
          locked. ``tests/apps/projects/test_task_lock_joins.py`` refuses the bare form.

        Pass ``no_key=False`` before hard-deleting tasks, where the full lock is the
        point.
        """
        return super().select_for_update(
            nowait=nowait, skip_locked=skip_locked, of=of, no_key=no_key
        )


class TaskManager(models.Manager["Task"]):
    """Default (unfiltered) task manager, plus the untouched-seed predicate.

    Stays unfiltered — the Board renders BACKLOG cards through it and it must remain
    ``_default_manager`` (ADR-0057). It exists only so ``untouched_seeded`` has one
    home; no manager is registered for migrations, so swapping ``models.Manager``
    for this class is not a schema change.
    """

    def get_queryset(self) -> TaskQuerySet:
        return TaskQuerySet(self.model, using=self._db)

    def untouched_seeded(
        self,
        project: Any,
        *,
        within: timedelta | None = UNTOUCHED_SEED_WINDOW,
    ) -> models.QuerySet[Task]:
        """Rows a machine wrote into ``project`` that no person has touched since.

        THE single definition of "untouched" (ADR-0786 §3). The seeded-landing count,
        the outline margin tick, B4's bulk delete, and Epic E's divergence digest all
        call this — none of them re-writes the filter.

        That is not fastidiousness about DRY. This predicate decides what gets
        **deleted**, and the closest precedent in this codebase is capacity: two call
        sites that looked like they detected the same fact re-derived it independently,
        one read the wrong column, and a whole class of load went silently missing. A
        second copy of this filter that drifts by one clause deletes work someone typed.

        ``edited_at IS NULL`` rather than ``edited_at > seeded_at``: once a person
        touches a seeded row it leaves the set permanently, and a null says that
        without needing a comparison to be right.

        Args:
            project: The owning project, or its id.
            within: Only rows seeded inside this window. ``None`` disables the window
                entirely (the retention measurement wants every seeded row ever).
        """
        qs = self.get_queryset().filter(
            project=project,
            is_deleted=False,
            seeded_at__isnull=False,
            edited_at__isnull=True,
        )
        if within is not None:
            qs = qs.filter(seeded_at__gte=timezone.now() - within)
        return qs


class CommittedTaskManager(models.Manager["Task"]):
    """Tasks that represent committed delivery.

    Four exclusions, not two: **not BACKLOG, not EPIC, not recurring, and not
    soft-deleted** (the body below is the authority). This summary line used to
    name only BACKLOG and soft-deleted, which understated the filter for exactly
    the reader it exists to help — someone choosing between this manager and
    ``Task.objects`` for a new aggregate.

    Use this for any aggregate where BACKLOG cards would distort the picture —
    capacity heat maps, Schedule/Gantt view, Monte Carlo input, client PDF
    export, Board phase progress. Default ``Task.objects`` is intentionally
    unfiltered so the Board can still render BACKLOG cards inside the
    band-above-grid layout (ADR-0057).

    This set is also the domain of the CPM output columns: ADR-1152 (#3578) makes
    ``early_start``/``early_finish``/``late_start``/``late_finish``/
    ``scheduled_start``/``total_float``/``free_float``/``is_critical`` non-null if
    and only if the row is in here, and the recompute clears them on every row
    outside it. An aggregate over those columns that reaches for ``Task.objects``
    is no longer reading residue — but it is still counting rows that carry no
    schedule, so prefer this manager and mean it.
    """

    def get_queryset(self) -> TaskQuerySet:
        # is_recurring=False excludes recurrence templates and their generated
        # occurrences from every committed-delivery aggregate (Monte Carlo input,
        # capacity heat map, Schedule/Gantt, client PDF export). Recurring tasks are
        # parallel, calendar-driven activities — admitting them to these scheduling
        # inputs would corrupt float, the critical path, and Monte Carlo P50/P80/P95.
        # The CPM feed (scheduling/tasks.py::_run_schedule) applies the same exclusion
        # at its own boundary. See ADR-0090.
        #
        # type=EPIC is excluded for the same reason (ADR-0105): an epic is a grouping
        # node, not schedulable work. Its dates/points in the rollup card are query-time
        # annotations computed from child stories — admitting an epic to CPM input,
        # capacity, or Monte Carlo would corrupt float and the P50/P80/P95 bands.
        return (
            TaskQuerySet(self.model, using=self._db)
            .exclude(status=TaskStatus.BACKLOG)
            .exclude(type=TaskType.EPIC)
            .filter(is_deleted=False, is_recurring=False)
        )


def committed_sprint_tasks(sprint_id: Any) -> models.QuerySet[Task]:
    """Return the tasks that count toward a sprint's committed scope (ADR-0102).

    The single source of truth for "which of a sprint's tasks are in the
    commitment" — non-soft-deleted tasks linked to the sprint, *excluding*
    pending mid-sprint injections (``sprint_pending=True``). Every commitment /
    burndown / rollup aggregate routes through this helper so a future query
    author cannot forget the ``sprint_pending=False`` filter and silently
    re-inflate the math with un-accepted scope (the ADR-0102 §Risk #2 mitigation).

    Pending tasks remain queryable for the board/My-Work surfaces via the plain
    ``Task.objects.filter(sprint_id=...)`` — only the *math* excludes them.

    Epics are excluded too (ADR-0105): an epic is a grouping node whose points are
    the sum of its stories, so counting an epic that sits in a sprint next to its
    own stories double-counts committed points and burndown. ``CommittedTaskManager``
    already leaves epics out of schedule and capacity aggregates; this keeps the two
    definitions of "committed" from disagreeing about the same row. The inlined
    multi-sprint mirrors in ``services`` (``_sprint_rollup_aggregates`` and the
    reforecast remaining-points query) apply the same exclusion.
    """
    return Task.objects.filter(sprint_id=sprint_id, is_deleted=False, sprint_pending=False).exclude(
        type=TaskType.EPIC
    )


def task_is_phase(task: Task) -> bool:
    """Is ``task`` a *phase* (ADR-0293) — a rollup, not a leaf?

    A phase is a non-subtask task that has at least one **structural** (non-subtask)
    child in the WBS. A phase's status, percent, and logged time roll up from its
    children. Its three-point estimate and assignee have no rollup (#5211). None of
    them may be set on a phase; a leftover one may be cleared.

    This is the runtime single-source-of-truth probe behind every phase rollup lock
    (``phase_status_rollup_locked``, ``phase_estimate_rollup_locked``,
    ``assignee_on_phase``, ``time_log_on_phase``). It mirrors the ``is_phase``
    read-only annotation in ``annotate_tasks_queryset`` but runs directly against
    the DB, because a serializer ``validate`` may see an instance loaded without
    that annotation (a bare PATCH, or a task reached through a nested route).

    Returns False for a task with no ``wbs_path`` (recurring tasks), for a subtask
    (a drawer leaf never has structural children), and on a not-yet-saved task.
    The child probe excludes subtasks (``is_subtask=False``), so a leaf-with-subtasks
    is ``is_summary=True`` but ``task_is_phase=False`` — the critical distinction.
    """
    from django.db.models import BooleanField
    from django.db.models.expressions import RawSQL

    if task is None or task.pk is None or task.wbs_path is None:
        return False
    if getattr(task, "is_subtask", False):
        return False

    return (
        Task.objects.filter(
            project_id=task.project_id,
            is_deleted=False,
            is_subtask=False,
        )
        .annotate(
            # Parameterized ltree query (%s placeholder) — no user-input
            # interpolation; the ltree operator can't be expressed in the ORM.
            # nosemgrep: avoid-raw-sql
            _is_direct_child=RawSQL(
                "wbs_path ~ (%s || '.*{1}')::lquery",
                [str(task.wbs_path)],
                output_field=BooleanField(),
            )
        )
        .filter(_is_direct_child=True)
        .exclude(pk=task.pk)
        .exists()
    )


def structural_parent(task: Task, *, lock: bool = False) -> Task | None:
    """The task one WBS level up, or None at the root (#2950).

    Parenthood in this tree is the ltree ``wbs_path``, not a FK — there is no
    ``parent_id`` column to read. ``1.2.3`` therefore resolves through ``1.2``.
    Subtasks are excluded on both sides: a subtask is a checklist item, never
    structural, so it neither has nor is a structural parent.

    ``lock=True`` takes the row's write lock. The restructure endpoints use it to
    claim the parent **before** locking the level below it, so every path acquires
    parent-then-children and two concurrent restructures cannot deadlock by taking
    the same two rows in opposite orders (#3010). Only legal inside ``atomic()``.
    """
    if task.wbs_path is None or task.is_subtask:
        return None
    parts = str(task.wbs_path).split(".")
    if len(parts) < 2:
        return None
    manager = Task.objects.select_for_update() if lock else Task.objects
    return (
        manager.filter(
            project_id=task.project_id,
            wbs_path=".".join(parts[:-1]),
            is_deleted=False,
            is_subtask=False,
        )
        .exclude(pk=task.pk)
        .first()
    )


def sync_structure_shadow_values(task: Task, *, is_container: bool | None = None) -> bool:
    """Park or restore a task's own status and estimate around the container line (#2950).

    Called after any write that can change a row's structural child count — task
    create with a parent, delete, and reparent. It is the whole mechanism behind
    "kept, not cleared":

    * **Gained its first child** — copy ``status`` / ``duration`` into
      ``own_status`` / ``own_estimate`` and mark the row a container if it was
      declared work. The live fields keep whatever the rollup writes; the
      author's values survive underneath.
    * **Lost its last child** — restore the parked values, but *only* if the row
      became a container by accident. A **declared** container stays declared and
      becomes an empty lane; reverting it is offered to the user, never applied
      here. Silently un-declaring somebody's phase because its last task moved is
      the same class of silent identity change this field exists to remove.

    ``is_container`` overrides the live child-count probe with an answer the caller
    already holds. It exists for the **bulk insert** paths (#3030), which decide
    container-ness for a whole batch in one in-memory sweep of the WBS paths and
    run this *before* the INSERT — at which point :func:`task_is_phase` would query
    for children that are not in the table yet and answer False for every row. The
    override is deliberately the only thing those paths change: the promote /
    de-promote branch below stays the single definition of what a declaration is,
    so a bulk-written container and an indented one are the same object.

    Returns True when it changed something, so callers can skip a pointless save.
    """
    if task.pk is None or task.is_subtask:
        return False

    is_container_now = task_is_phase(task) if is_container is None else is_container

    if is_container_now:
        if task.own_estimate is None and task.own_status is None:
            task.own_status = task.status
            task.own_estimate = task.duration
            # An accidental container is one that was DECLARED work. Recording
            # the promotion is what lets the reverse be automatic and safe.
            if task.structure_role == StructureRole.WORK:
                task.structure_role = StructureRole.CONTAINER
                task.auto_container = True
            return True
        return False

    # No children any more.
    if task.auto_container:
        if task.own_status is not None:
            task.status = task.own_status
        if task.own_estimate is not None:
            task.duration = task.own_estimate
        task.structure_role = StructureRole.WORK
        task.auto_container = False
        task.own_status = None
        task.own_estimate = None
        return True

    # Declared container with nothing in it: legal, visible, and left alone.
    return False


def resync_structural_parent_after_delete(parent: Task | None) -> Task | None:
    """Revert an accidental container's rollup after its last live child is deleted.

    Factored out of the REST ``TaskViewSet.perform_destroy`` delete path (#2950)
    so every delete path shares the exact same repair — originally only REST ran
    it; the mobile sync upload delete (``_apply_deleted_row``, #4463) skipped it
    entirely, leaving an accidental container's ``auto_container``/rolled-up
    ``duration`` in place. The CPM write-back (``apps/scheduling/tasks.py``)
    then found what looked like a still-has-children row and never repaired it
    (the #4371 lost-update class, reached through a sibling path).

    ``parent`` must be the task's structural parent, captured by the caller with
    :func:`structural_parent` — before or after the child's own
    ``soft_delete()`` both work (the parent lookup does not depend on the
    child's delete state), but capturing it before mirrors every other call
    site and reads clearer next to the delete it precedes.

    A declared container stays declared and becomes an empty lane; only a
    container that was promoted by accident (never declared by the user)
    reverts to its own estimate — see :func:`sync_structure_shadow_values`.

    Returns the saved parent when its shadow values actually changed, so a
    caller that must version/broadcast the write (the sync upload path does —
    an offline client needs the corrected duration on its next pull; REST's
    full-list cache invalidation does not) can tell whether one happened.
    Returns ``None`` for a root task (no parent), an already-stale reference,
    or a container that is still legitimately a container (nothing to revert).
    """
    if parent is None:
        return None
    parent.refresh_from_db()
    if not sync_structure_shadow_values(parent):
        return None
    parent.save(
        update_fields=[
            "status",
            "duration",
            "structure_role",
            "auto_container",
            "own_status",
            "own_estimate",
            "server_version",
        ]
    )
    return parent


#: Columns a **promotion** writes: the declaration and the parked copies. It reads
#: ``status`` / ``duration`` and does not touch them, so they are deliberately absent —
#: naming a column the branch cannot change would silently revert a concurrent PATCH
#: that landed between the re-read and the save.
STRUCTURE_SHADOW_PROMOTE_FIELDS = (
    "structure_role",
    "auto_container",
    "own_status",
    "own_estimate",
    "server_version",
)

#: Columns a **de-promotion** writes: the same set plus the two it un-parks.
STRUCTURE_SHADOW_RESTORE_FIELDS = ("status", "duration", *STRUCTURE_SHADOW_PROMOTE_FIELDS)


def resync_container_declarations(
    *candidates: Task | None,
    already_locked: bool = False,
    is_container: bool | None = None,
) -> list[Task]:
    """Re-derive **and persist** the container declaration on rows whose child set moved.

    :func:`sync_structure_shadow_values` only mutates the instance; it returns a bool
    so the caller can skip a pointless UPDATE. That split is easy to half-implement —
    a caller that forgets the ``save`` converges in memory and not in the database —
    so every restructure path goes through this instead of open-coding the pair.

    Each candidate is re-read **under a row lock**. Two reasons, and the second is the
    one that is easy to miss: a restructure renumbers siblings through *other* instances
    of the same rows, so an object captured before the move can hold a stale ``wbs_path``
    and probe the wrong subtree; and a bare ``refresh_from_db()`` takes no lock, which
    makes this a read-modify-write that a concurrent PATCH can be lost to. Being inside
    ``atomic()`` gives atomicity, not isolation — under ``READ COMMITTED`` the parent is
    usually *outside* the endpoint's own ``select_for_update`` set (indent locks the
    sibling level, not the level above it; reorder locks neither).

    ``already_locked=True`` skips the re-read for a caller that has just fetched the
    rows itself under ``select_for_update()`` — the undo path hands over a whole
    queryset, and re-SELECTing each row one at a time made that pass O(N) in round
    trips for no gain.

    ``is_container`` overrides the child-count probe for **every** candidate, and is
    the other half of that saving: skipping the pk re-read while leaving
    :func:`task_is_phase` to run per row still puts an ltree ``EXISTS`` query on the
    row count, which on the bulk path is the very cost the caller came here to avoid.
    Pass it only when the caller can prove the answer for the whole set — the bulk
    funnel can, because every row it hands over is by construction an ancestor of a
    child it just inserted.

    ``None`` and duplicate candidates are skipped, which lets a call site pass "the new
    parent and the former parent" without testing whether they are the same row or
    whether one exists.

    ``server_version`` is in both update lists because the declaration is a **synced**
    fact: a promotion that skips the version bump never reaches the offline delta pull,
    and the row stays a task on every mobile client (ADR-0686).

    Must be called inside the restructure's own ``transaction.atomic()`` block — the
    declaration and the move it follows from are one act, and a promotion that survived
    a rolled-back move would describe a tree that does not exist.

    Returns the rows it actually wrote, so a caller can report or broadcast them.
    """
    changed: list[Task] = []
    seen: set[Any] = set()
    for candidate in candidates:
        if candidate is None or candidate.pk is None or candidate.pk in seen:
            continue
        seen.add(candidate.pk)
        if already_locked:
            row = candidate
        else:
            try:
                row = Task.objects.select_for_update().get(pk=candidate.pk)
            except Task.DoesNotExist:
                # Deleted by the same act (ungroup dissolves its container).
                continue
        before_status, before_duration = row.status, row.duration
        if not sync_structure_shadow_values(row, is_container=is_container):
            continue
        # Name `status` / `duration` only when this transition actually moved them.
        # Asked as "did these columns change", not "which branch do I think ran" —
        # inferring the branch from a side effect is exactly the mistake that made
        # `perform_ungroup` persist a de-promotion with the promotion's field list.
        fields = list(STRUCTURE_SHADOW_PROMOTE_FIELDS)
        if row.status != before_status or row.duration != before_duration:
            fields = list(STRUCTURE_SHADOW_RESTORE_FIELDS)
        # `system_write=True`: nobody typed here. The row was re-derived because a
        # NEIGHBOUR moved, and `edited_at` is read as "a human touched this" by
        # template-apply undo and the ADR-0786 seed-retention sweep — so stamping it
        # would make indenting row B mark row A as hand-edited (ADR-0786 §4).
        # `known_exists=True`: it was just read back, so skip both existence probes.
        row.save(update_fields=fields, system_write=True, known_exists=True)
        changed.append(row)
    return changed


def restamp_wbs_lineage(task_ids: Iterable[Any]) -> None:
    """Re-serve the rows that LOST a descendant to an offline delta pull (#5400).

    A summary row's ``percent_complete`` and ``is_phase`` are read-time rollups of its
    subtree. The delta pull serves the ancestors of every changed row
    (``ProjectSyncView._rollup_task_rows``), but it reads the changed rows' *current*
    paths, so a row a child moved *out of* is invisible to it: the former parent keeps
    its old rollup on every offline client until something edits it. Every structural
    path that takes a row out of a subtree (outdent, move, undo) calls this with the
    former parent(s), after its own writes and inside its transaction.

    Each id's row is re-read for its **current** path (a move can renumber the former
    parent's level), then it and every ancestor of it is stamped with a fresh
    ``sync_seq`` through :func:`~trueppm_api.apps.sync.sequence.restamp_rows`, which
    leaves ``server_version`` alone: nobody edited these rows, so a version gap with no
    history row behind it would make the field-level merge refuse the next upload of
    them with a 409 (ADR-0217). It also never waits for an ancestor somebody else is
    editing, which the restructure, already holding the project row, could not do
    without risking a deadlock.
    """
    from trueppm_api.apps.sync.sequence import restamp_rows

    ids = {pk for pk in task_ids if pk is not None}
    if not ids:
        return
    paths_by_project: dict[Any, set[str]] = {}
    for project_id, path in Task._base_manager.filter(
        pk__in=ids, is_deleted=False, wbs_path__isnull=False
    ).values_list("project_id", "wbs_path"):
        paths_by_project.setdefault(project_id, set()).add(str(path))
    pks: list[Any] = []
    for project_id, paths in paths_by_project.items():
        lineage = paths | wbs_ancestor_paths(paths)
        pks.extend(
            Task._base_manager.filter(
                project_id=project_id, wbs_path__in=sorted(lineage), is_deleted=False
            ).values_list("pk", flat=True)
        )
    restamp_rows(Task, pks)


def wbs_ancestor_paths(paths: Iterable[str]) -> set[str]:
    """Every **strict** ancestor path implied by ``paths``, in one O(N·depth) sweep.

    ``{"1.1", "2"}`` yields ``{"1"}``: a path is an ancestor iff some *other* path
    is strictly descended from it, so each path contributes its own proper prefixes
    and never itself. Ancestors that no row occupies are included — a caller that
    needs "rows which are containers" intersects this with the paths it holds, and
    a caller that needs "rows outside the batch which just gained a child"
    subtracts them.
    """
    ancestors: set[str] = set()
    for path in paths:
        if not path:
            continue
        parts = str(path).split(".")
        for end in range(1, len(parts)):
            ancestors.add(".".join(parts[:end]))
    return ancestors


def declare_containers_in_batch(rows: Sequence[Task]) -> set[str]:
    """Declare, **in memory and before the INSERT**, the containers a batch creates.

    :func:`sync_structure_shadow_values` is what declares a row a container, and it
    is reached from every single-row write path. The bulk writers — MS Project /
    Jira / CSV import, template materialization, seed packs — reach it from none,
    because ``bulk_create`` does not call ``Task.save()``. So a parent written by a
    bulk path landed as ``structure_role='work'`` *with children*, and the Board's
    rendering rule (ADR-0843) had nothing to key on: an imported project showed
    every phase as a card (#3030).

    Container-ness is decided here by sweeping the batch's own ``wbs_path`` values
    rather than by asking the database once per row. That is not a micro-optimization
    — an import is thousands of rows, and a per-row :func:`task_is_phase` probe would
    turn one INSERT into N ltree queries. The sweep is exactly the derivation
    ``task_is_phase`` performs, applied to a set the caller already has in hand.

    Returns the WBS paths of ancestors the batch did **not** contain: pre-existing
    rows that this batch has just given their first child. Those cannot be declared
    in memory (the caller does not hold them) and are resynced after the INSERT by
    :func:`bulk_create_tasks`. For a batch that builds a whole project the set is
    empty, which is the common case and costs nothing.
    """
    structural = [row for row in rows if row.wbs_path and not row.is_subtask and row.pk is not None]
    in_batch = {str(row.wbs_path) for row in structural}
    ancestors = wbs_ancestor_paths(in_batch)
    for row in structural:
        if str(row.wbs_path) in ancestors:
            sync_structure_shadow_values(row, is_container=True)
    return ancestors - in_batch


#: Ceiling on one ``wbs_path__in`` lookup for the outside-ancestor resync. PostgreSQL
#: caps a statement at 65535 bound parameters, and the ancestor set is derived from
#: whatever tree the caller hands over — the load fixture alone can reach ~22 000 paths.
#: Chunking keeps a pathological shape a slow query rather than a hard failure.
_OUTSIDE_ANCESTOR_CHUNK = 1000


def bulk_create_tasks(
    rows: Sequence[Task],
    *,
    batch_size: int | None = None,
    insert: Callable[[Sequence[Task]], Any] | None = None,
) -> list[Task]:
    """INSERT ``rows`` **and declare the containers among them** (#3030).

    Every bulk writer of ``Task`` goes through this instead of calling
    ``Task.objects.bulk_create`` itself. That is the point: this defect has been
    fixed three times at three call sites (#2950 on create/delete, #3010 on the four
    restructure endpoints, and here), and patching each writer as it is discovered is
    what let the class survive all three rounds. A funnel makes the *next* bulk
    writer inherit the declaration instead of quietly reintroducing the hole, and
    ``test_structure_declaration_on_bulk_writes.py`` fails on any module that goes
    around it.

    ``insert`` overrides the INSERT itself for a caller that needs a different one —
    the seed importer writes through ``simple_history``'s ``bulk_create_with_history``
    so its rows carry a history row. The declaration pass is identical either way.

    The owning project is read off the rows rather than taken as an argument. A
    caller-supplied id is a second, unchecked source of truth for the same fact: the
    ancestor sweep is over the batch's paths, so an id that disagreed with them would
    apply one project's path set as a promotion filter against another's rows. Every
    row must belong to one project, and a batch that spans two is refused rather than
    silently scoped to whichever one the caller named.

    The whole pass — declare, insert, resync — runs in one ``atomic()`` block, so the
    declaration and the insert it follows from are one act even for a caller that is
    not itself atomic. Every caller today is, and this is what keeps that from being
    an unstated precondition that fails silently the first time it stops being true.
    """
    if not rows:
        return []
    project_ids = {row.project_id for row in rows}
    if len(project_ids) > 1:
        raise ValueError(
            "bulk_create_tasks was handed rows from several projects; the WBS ancestor "
            f"sweep is only meaningful within one ({len(project_ids)} seen)."
        )
    project_id = next(iter(project_ids))
    # The funnel owns the INSERT-path ``server_version = 1`` that ``save()`` would
    # have set, so no caller (or a future one) can publish a zero lock token. A row
    # a caller already versioned is left alone.
    for row in rows:
        if not row.server_version:
            row.server_version = 1
    with transaction.atomic():
        outside = declare_containers_in_batch(rows)
        if insert is not None:
            insert(rows)
        elif batch_size is not None:
            Task.objects.bulk_create(rows, batch_size=batch_size)
        else:
            Task.objects.bulk_create(rows)
        if outside:
            _resync_ancestor_paths(project_id, outside)
    return list(rows)


def declare_ancestors_of_paths(project_id: Any, paths: Iterable[str]) -> list[Task]:
    """Declare the rows that ``paths`` have just given a first structural child.

    The counterpart to :func:`declare_containers_in_batch` for a writer whose rows are
    **already in the table**. ``declare_containers_in_batch`` sweeps a batch in memory
    *before* the INSERT, because :func:`task_is_phase` cannot see rows that are not
    written yet; a caller that has already inserted has the opposite problem and the
    easier one — every ancestor of a written row provably has a child, so the
    child-count question is answered without probing for it.

    This exists because the ``bulk_create`` funnel is not the only way to write a row
    that gives a parent its first child, and the guard built around that funnel could
    not see the other way. ``POST /projects/{pk}/tasks/bulk/`` applies its ops through
    a per-row ``TaskSerializer.save()`` — so it calls neither ``bulk_create`` (which
    the funnel owns) nor the viewset's ``perform_create`` (which declares inline), and
    landed parents ``structure_role='work'`` with children for its whole life (#3036).
    Routing it here rather than open-coding a third declaration keeps one definition of
    what a declaration is.

    Ancestors are derived from the paths rather than taken from the caller: a caller
    that knew which rows were parents would be a second source of truth for the fact
    this function exists to compute.

    Returns the rows it actually declared, because a promotion the caller cannot name
    is a promotion it cannot broadcast — and this one changes how the Board draws the
    row (card to lane), which is precisely what a collaborator needs told.
    """
    ancestors = wbs_ancestor_paths({p for p in paths if p})
    if not ancestors:
        return []
    return _resync_ancestor_paths(project_id, ancestors)


def _resync_ancestor_paths(project_id: Any, outside: set[str]) -> list[Task]:
    """Declare the rows the batch did not carry but has just given a first child.

    ``resync_container_declarations`` picks the field list from the transition that
    actually fired, so this is the same code the restructure endpoints run — only the
    way the rows are reached differs. Two arguments carry the whole cost story:

    * ``already_locked=True`` — the rows were just locked and read in one statement, so
      the helper's default per-candidate re-SELECT would put the round-trip count back
      on the row count.
    * ``is_container=True`` — provable here rather than probed. Every path in
      ``outside`` is a strict ancestor of a row the INSERT above just wrote, so the
      child-count question is already answered; leaving it to :func:`task_is_phase`
      would run an ltree ``EXISTS`` per row, which is the cost this design exists to
      avoid.

    ``no_key=True`` because a plain ``FOR UPDATE`` conflicts with the ``FOR KEY SHARE``
    PostgreSQL takes on a referenced row for every FK insert — so it would block any
    concurrent write creating a ``Dependency`` / ``TaskResource`` / subtask pointing at
    one of these parents, none of which can change the parent's child count.

    Residual, and deliberately not worked around: these locks are held until the
    *caller's* transaction commits (an import holds them through its dependency and
    assignment passes), and the caller already holds the project row's write lock,
    while the restructure endpoints take a task lock first and the project row second.
    That is an ABBA pair, so a concurrent indent on one of these exact parents during
    an additive import can deadlock; PostgreSQL aborts one side and the import rolls
    back whole. It cannot be ordered away — any write to a pre-existing parent inside
    an import transaction has it — and it needs ``outside`` to be non-empty, which no
    shipping importer, template or seed pack produces (they all carry their own
    ancestors). Availability, bounded, and loud.
    """
    ordered = sorted(outside)
    changed: list[Task] = []
    for start in range(0, len(ordered), _OUTSIDE_ANCESTOR_CHUNK):
        changed.extend(
            resync_container_declarations(
                *Task.objects.select_for_update(no_key=True).filter(
                    project_id=project_id,
                    wbs_path__in=ordered[start : start + _OUTSIDE_ANCESTOR_CHUNK],
                    is_deleted=False,
                    is_subtask=False,
                ),
                already_locked=True,
                is_container=True,
            )
        )
    return changed


class Task(VersionedModel):
    """A schedulable unit of work within a project.

    CPM output fields (early_start through is_critical) are written by the
    Celery scheduling task after running the trueppm_scheduler engine. They
    are read-only from the REST API perspective.

    wbs_path is a PostgreSQL ltree value (e.g. "1.2.3") for WBS hierarchy,
    indexed with GiST for fast subtree and ancestor queries.
    """

    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="tasks")
    # Human-readable, project-scoped identifier — e.g. "000A3F".  Assigned on
    # INSERT from Project.object_sequence; immutable after creation.
    short_id = models.CharField(max_length=8, editable=False, blank=True)
    name = models.CharField(max_length=512)
    # Assignee: the Team Member responsible for this task. Nullable — unassigned
    # tasks may only be edited by Project Manager (Role.ADMIN) or above.
    # Used by IsProjectMemberWriteOrOwn to enforce the "own tasks" restriction.
    assignee = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="assigned_tasks",
    )
    wbs_path = LtreeField(
        help_text="WBS hierarchy path in ltree format, e.g. '1.2.3'",
        null=True,
        blank=True,
    )
    # Duration in working days — mirrors trueppm_scheduler.Task.duration.days
    duration = models.IntegerField(
        default=1,
        help_text="Duration in working days",
        validators=[MinValueValidator(0), MaxValueValidator(MAX_TASK_DURATION_DAYS)],
    )
    # How this task's estimate is WRITTEN and READ — not how it is stored or
    # scheduled (#2975). `duration` above stays the integer working-day value the
    # engine consumes, because `_effective_duration_days() -> int` and its whole-day
    # elapsed rule are part of the Python/Rust conformance contract (ADR-0132).
    # Hours entry converts through the project calendar's `hours_per_day` and
    # rounds to whole days; the UI states the rounding rather than hiding it.
    # Sub-day scheduling is deliberately NOT what this enables.
    duration_unit = models.CharField(
        max_length=5,
        choices=DurationUnit.choices,
        default=DurationUnit.DAYS,
        help_text=(
            "Unit this task's duration is entered and displayed in. "
            "Presentation only — `duration` is always working days."
        ),
    )
    # Nobody has given this row a duration: `tasks/bulk/` created it without one and
    # the model default filled in (#2760). Kept as a column because the default (1) is
    # also a legitimate estimate, so the value alone cannot say which it is. It is a
    # fact about the AUTHOR's estimate, so it survives the row becoming a container
    # (the estimate is parked in `own_estimate`) or a milestone. Readers want
    # `has_placeholder_duration`, which answers for `duration` as it stands now.
    # `db_default` keeps a previous-image pod's INSERT valid mid-rollout.
    duration_is_placeholder = models.BooleanField(
        default=False,
        db_default=False,
        editable=False,
        help_text=(
            "Set when a bulk create omitted the duration and the default was stored; "
            "cleared by the next write that supplies one."
        ),
    )
    # Declared identity (#2950). Governs rendering, board grouping, creation
    # affordances and vocabulary — never computation. See StructureRole.
    structure_role = models.CharField(
        max_length=9,
        choices=StructureRole.choices,
        default=StructureRole.WORK,
        db_index=True,
        help_text=(
            "What this row is, as declared by its author: work, container or "
            "milestone. Presentation and grouping only — rollup still derives "
            "from structural child count."
        ),
    )
    # Shadow values (#2950). A work task's own status and estimate are RETAINED
    # when it gains a first child, unused while it has one, and RESTORED when it
    # loses the last. That is the difference between a transition and a data
    # loss: today the values are simply gone, silently, the moment someone else
    # drops work underneath.
    own_status = models.CharField(  # noqa: DJ001 — null = never parked
        max_length=12,
        choices=TaskStatus.choices,
        null=True,
        blank=True,
        help_text=(
            "Status this task had before it became a container. Parked, not "
            "used, while it has children; restored when it loses the last one."
        ),
    )
    own_estimate = models.IntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(0), MaxValueValidator(MAX_TASK_DURATION_DAYS)],
        help_text=(
            "Working-day duration this task had before it became a container. "
            "Parked, not used, while it has children."
        ),
    )
    # True when the row became a container by GAINING A CHILD rather than by
    # anyone saying so (#2950). It is what makes the reverse safe to automate:
    # an accidental container reverts to a task when it loses its last child, a
    # declared one stays declared and becomes an empty lane.
    auto_container = models.BooleanField(
        default=False,
        help_text=(
            "Set when this row became a container by gaining a child rather than "
            "by declaration. Governs whether losing the last child reverts it."
        ),
    )
    status = models.CharField(
        max_length=12,
        choices=TaskStatus.choices,
        default=TaskStatus.NOT_STARTED,
        db_index=True,
    )
    # Named board lane WITHIN the card's status column (#2967). Deliberately a
    # separate axis from ``status`` above, not an extension of it: a team gets
    # Review / QA / Blocked as distinct board stages while ``status`` keeps one of
    # the five canonical values, so burndown, throughput rollup, MS Project
    # export, saved views and every external integration read it unchanged.
    #
    # Stores the bare lane key from ``BoardColumnConfig.columns[].lanes[].key``,
    # which the config validator keeps unique project-wide — so a key names
    # exactly one (status, lane) pair and can never alias into another column's
    # lane. Empty string = the column's first lane, which is also what a key that
    # no longer exists in the config resolves to (the board resolves lanes on
    # read rather than rewriting task rows when a lane is deleted; a bulk UPDATE
    # would bypass the ``server_version`` bump every synced write depends on).
    board_lane = models.CharField(
        max_length=32,
        blank=True,
        default="",
        help_text=(
            "Named lane within this task's status column. Empty = the column's "
            "first lane. Presentation only — never affects scheduling or rollup."
        ),
    )
    # Bounded to [0, 100] (#1720). bulk_create (used by the MS Project / Jira
    # importers) bypasses these validators, but they backstop every full_clean
    # write path and document the invariant the rest of the code relies on
    # (progress + EVM math treats this as a 0-100 percent). The parser-side
    # finite guard is what stops nan/inf reaching an import; this stops an
    # out-of-range value on the interactive API path.
    percent_complete = models.FloatField(
        default=0.0,
        validators=[MinValueValidator(0), MaxValueValidator(100)],
    )
    notes = models.TextField(blank=True, default="")

    # Contributor "blocked" signal (#476). A team member raises this from the
    # board / My Work to flag that the work cannot proceed — it is the data source
    # for the My Work blocked badge (#484) and the ``task.blocked`` notification
    # (#855). The flag IS the reason: a non-empty ``blocked_reason`` means flagged
    # blocked, an empty string means clear. Modeling it as reason-only (rather than
    # a separate boolean) keeps it to one field AND avoids a name collision with
    # the existing computed ``is_blocked`` annotation (ADR-0035), which is a
    # *dependency-readiness* signal ("has incomplete predecessors") — a different
    # concept that the board card owns. This is the EXPLICIT human flag, never
    # derived from predecessors. Rides the existing ``PATCH /tasks/{id}/`` write
    # path, so it is gated to Member+ by task-edit permission — a Viewer cannot
    # set it. Always-present-when-blocked because a blocker with no reason is
    # low-signal ("a button that silently fails is worse than no button").
    blocked_reason = models.TextField(
        blank=True,
        default="",
        help_text="Why the task is blocked; empty means not blocked.",
    )

    # Structured blocker fields (#1135, ADR-0124) — the team-shareable half of the
    # blocker signal that ``blocked_reason`` (private free text) is the other half of.
    # All optional/derived; ``blocked_reason`` stays the flag-of-record (non-empty =
    # blocked). ``blocked_since`` and the unflag-clear are stamped in ``save()``;
    # ``blocked_by`` is the actor, set by the serializer on the flag transition.
    blocker_type = models.CharField(
        max_length=12,
        choices=BlockerType.choices,
        blank=True,
        default="",
        help_text="Optional structured classification of the blocker (triage signal).",
    )
    # A SOFT "waiting on" link — NOT a CPM dependency. Deliberately distinct from the
    # ``Dependency`` edge (which feeds the scheduler's float/date/Monte-Carlo math); a
    # soft blocker must never enter CPM input or it would corrupt the schedule, the
    # same reason ``blocked_reason`` is kept distinct from the ``is_blocked``
    # dependency-readiness annotation. SET_NULL so the blocked task survives deletion
    # of the thing it was waiting on (the blocker simply reads as cleared of its link).
    blocking_task = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="blocking",
        help_text="Soft 'waiting on' link to another task; does NOT affect the schedule.",
    )
    # Derived: stamped on the empty->non-empty ``blocked_reason`` transition, cleared
    # to null on the inverse, in ``save()`` (mirrors ``status_changed_at``). Drives the
    # "Xd Xh blocked" age the badge/roll-ups show — and age is what triggers escalation.
    blocked_since = models.DateTimeField(null=True, blank=True)
    # The actor who raised the flag — Task's first actor-attribution column. SET_NULL
    # (deleting a user must never delete their tasks). Set by the serializer, which has
    # the request user; direct ORM saves leave it as-is.
    blocked_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
        help_text="Who flagged the task as blocked.",
    )

    # SNET constraint — set by the PM (e.g. via Gantt drag-to-reschedule).
    # The CPM forward pass applies this as a floor:
    #   early_start = max(CPM-computed early_start, planned_start)
    # Absence of constraint_type implies SNET for alpha; a constraint_type
    # column may be added post-alpha without breaking changes.
    planned_start = models.DateField(
        null=True,
        blank=True,
        db_index=True,
        help_text="Start no earlier than (SNET). CPM floor applied during forward pass.",
    )

    # Soft deadline (#690, ADR-1049 §2) — the date the PM committed to, distinct from
    # the CPM-computed ``early_finish``. It never moves an early date or the project
    # finish. The backward pass reads it as a reporting ceiling (ADR-1763), so
    # ``total_float`` is negative by the working days it is missed by. It also drives
    # the "past deadline" reading in the task drawer and the outbound
    # ``task.due_date_changed`` webhook. Not named ``planned_finish``: that key is
    # already the write-only Gantt-resize input on the task serializer (#951), which
    # derives ``duration``.
    deadline = models.DateField(
        null=True,
        blank=True,
        help_text=(
            "Soft deadline (committed finish date, inclusive). It never moves the task or "
            "the project finish. Late dates and float are measured against it: when it "
            "cannot be met, `total_float` is negative by the working days it is missed by, "
            "on this task and on what feeds it. On a phase it applies to every task inside. "
            "Null means no deadline."
        ),
    )

    # CPM output fields — populated by the scheduling Celery task.
    #
    # ADR-1152 (#3578) makes their contract TOTAL: each is non-null if and only if
    # the row is in ``Task.committed``. The recompute clears them on every row
    # outside that set, so a groomed-out card can no longer render dates it has no
    # claim to. The help_text below is the only place a schema-only API client — one
    # not going through trueppm-mcp's hand-written tool docstrings — can learn that,
    # so it is load-bearing rather than decorative; it reaches docs/api/openapi.json
    # through drf-spectacular.
    early_start = models.DateField(
        null=True, blank=True, help_text=CPM_OUTPUT_HELP.format(what="CPM early start")
    )
    early_finish = models.DateField(
        null=True, blank=True, help_text=CPM_OUTPUT_HELP.format(what="CPM early finish")
    )
    late_start = models.DateField(
        null=True, blank=True, help_text=CPM_OUTPUT_HELP.format(what="CPM late start")
    )
    late_finish = models.DateField(
        null=True, blank=True, help_text=CPM_OUTPUT_HELP.format(what="CPM late finish")
    )
    # The task's SPAN start (ADR-0752), distinct from early_start's
    # remaining-work window (ADR-0132). Not started/complete: equals
    # early_start. In progress with actual_start recorded: equals
    # actual_start (the span may then exceed ``duration`` — a task running
    # long, which is deliberate, see the ADR). In progress with no
    # actual_start: the calendar-aware full-duration back-off from
    # early_finish. Written by the same bulk_update that writes early_start;
    # never client-writable. No ``scheduled_finish`` column exists — it is
    # always identical to early_finish, so read that under its existing name.
    scheduled_start = models.DateField(
        null=True, blank=True, help_text=CPM_OUTPUT_HELP.format(what="CPM span start")
    )
    total_float = models.IntegerField(
        null=True,
        blank=True,
        help_text=CPM_OUTPUT_HELP.format(
            what="Total float in working days (negative: days behind a deadline)"
        ),
    )
    free_float = models.IntegerField(
        null=True,
        blank=True,
        help_text=CPM_OUTPUT_HELP.format(what="Free float in working days"),
    )
    is_critical = models.BooleanField(
        null=True, blank=True, help_text=CPM_OUTPUT_HELP.format(what="Critical-path membership")
    )
    # Which edge of its shown day a zero-duration milestone sits on (#4079). The
    # engine treats a milestone as an instant; early_start == early_finish is only
    # the day it is *shown* on. True: the END of that day — it follows work
    # (A(Mon..Fri) -FS-> M shows M at the close of Friday). False: the START — held
    # by a floor (project start, SNET, data date, actual start) or an SS link from
    # work — and always False for work. Without it a client cannot tell the two
    # apart and draws every diamond at the start of the day, overlapping the
    # predecessor's last day. Non-null (False is a real answer for every row, not
    # "unscheduled"); written by the CPM write-back only, never client-writable.
    milestone_at_day_end = models.BooleanField(
        default=False,
        help_text=(
            "CPM output: True when a zero-duration milestone sits at the END of its "
            "early_start day (it follows work), False when it sits at the start of "
            "that day or the task is not a milestone. Read-only engine output."
        ),
    )
    # The midnight a zero-duration milestone's successors measure from (#5089),
    # persisted so the next recalc hands it back as the engine's ``live_link_on``.
    # Once the milestone is signed off at the start of its recorded day that
    # hand-back alone picks the midnight a calendar-day lag out of it counts from;
    # without it the engine re-reads it from the completed predecessors, and an
    # edit to one of them moved the milestone's lagged successors. Null on work and
    # on a row never scheduled; written by the CPM write-back only, and not on the
    # serializer: it is an engine hand-back, not a date anyone reads.
    milestone_link_on = models.DateField(
        null=True,
        blank=True,
        help_text=(
            "CPM output: for a milestone, the date of the midnight its successors' "
            "links measure from, handed back to the engine on the next recalc. "
            "Read-only engine output."
        ),
    )
    # The edge ``milestone_link_on`` is read on, handed back with it as the engine's
    # ``live_link_at_day_end``. A milestone the project start alone holds is shown at
    # the start of that day but links from an earlier point that can be the end of a
    # working day, and a zero-lag link into another milestone passes that edge on, so
    # closing the milestone without it moved that successor. The midnight does not
    # imply it. False on a row last scheduled before the column existed, which is the
    # reading the engine takes with no hand-back; never on a serializer.
    milestone_link_at_day_end = models.BooleanField(
        db_default=False,
        default=False,
        help_text=(
            "CPM output: True when milestone_link_on is read as the end of the day "
            "before it, handed back to the engine on the next recalc. Read-only "
            "engine output."
        ),
    )

    # Explicit milestone flag — set by the PM or preserved from MS Project / P6 import.
    # Canonical milestone invariant (#1773): a milestone is the coupled state
    # ``is_milestone=True`` ⟺ ``delivery_mode='milestone'`` ⟺ ``duration=0``.
    # External formats disagree on the signal (MS Project carries a separate
    # <Milestone> flag, P6 uses task_type=TT_Mile), so every write path — the
    # TaskSerializer plus the ORM-direct mints (MSP importer, sprint-to-milestone
    # promotion, recurring-occurrence spawn, template/seed importer) — normalizes
    # to this coupled state rather than trusting a single field. The CPM engine
    # reads ``duration`` only
    # (which the coupling forces to 0), and the phase rollup weights on
    # ``delivery_mode`` (which the coupling forces to 'milestone').
    is_milestone = models.BooleanField(default=False)

    # Actual execution dates — auto-set on status transition to IN_PROGRESS /
    # COMPLETE (via TaskSerializer.update), manually overridable by PMs.
    actual_start = models.DateField(null=True, blank=True, db_index=True)
    actual_finish = models.DateField(null=True, blank=True, db_index=True)

    # Three-point PERT estimates (optional; used by Monte Carlo if present).
    # All three must be set for the scheduler to use them (all-or-none rule).
    # estimate_status governs approval when project.estimation_mode=SUGGEST_APPROVE.
    optimistic_duration = models.IntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(0), MaxValueValidator(MAX_TASK_DURATION_DAYS)],
    )
    most_likely_duration = models.IntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(0), MaxValueValidator(MAX_TASK_DURATION_DAYS)],
    )
    pessimistic_duration = models.IntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(0), MaxValueValidator(MAX_TASK_DURATION_DAYS)],
    )
    estimate_status = models.CharField(  # noqa: DJ001 — null distinguishes "unset" from ""
        max_length=12,
        choices=EstimateStatus.choices,
        null=True,
        db_index=True,
        help_text="Approval state for three-point estimates (suggest_approve mode only).",
    )
    estimate_authority = models.CharField(  # noqa: DJ001 — null means "unknown/not stamped"
        max_length=12,
        choices=EstimateAuthority.choices,
        null=True,
        blank=True,
        help_text=(
            "Trust level of the estimate's author, stamped from the project's "
            "estimation_mode when an estimate is created or edited (open / "
            "pm_only). Null means either suggest_approve (read estimate_status, "
            "which is then non-null, to tell) or a row that predates the field "
            "or was imported with its estimate accepted directly."
        ),
    )

    # Timestamp of the most recent status column transition.  Auto-set by save()
    # whenever the status field changes (including on initial creation).  Used by
    # board cards to render entry stamps ("Entered at 72% · 3d ago") and stall
    # detection logic (issue #105).
    status_changed_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="When this task last entered its current status column.",
    )

    # User-assigned priority rank within the project.  Lower = higher priority.
    # Drives the default board sort order when sort=priority (issue #105).
    # Nullable — tasks without an explicit rank sort last (9999 sentinel in the client).
    priority_rank = models.PositiveIntegerField(
        null=True,
        blank=True,
        help_text="Priority rank within the project; lower is higher priority.",
    )

    # Sprint membership (ADR-0037 Q1).  A task may belong to at most one sprint
    # at a time; carry-over moves the FK on close.  Sprint-less tasks are the
    # project backlog.  Historical sprint membership is reconstructable from
    # HistoricalTask within the 90-day retention window.
    sprint = models.ForeignKey(
        "Sprint",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="tasks",
        db_index=True,
    )
    # Mid-sprint scope-injection pending-acceptance flag (ADR-0102). True ⇔ the
    # task is linked to its sprint but NOT yet accepted into the commitment —
    # set automatically when a task is linked to an ACTIVE sprint *after*
    # activation, cleared on accept, forced False on reject (which also nulls
    # ``sprint``). The flag is meaningless (and must stay False) whenever
    # ``sprint_id`` is null or the sprint is PLANNED — pre-activation links are
    # part of the commitment baseline by definition; only post-activation
    # injection is gated.
    #
    # This is the LOAD-BEARING math-exclusion key (ADR-0102 §2): the three
    # sprint-math paths (snapshot_committed_metrics, upsert_burndown_for_sprint,
    # compute_milestone_rollup_payload) all query Task directly and exclude
    # ``sprint_pending=True`` via the ``committed_in_sprint`` queryset helper, so
    # a pending task contributes ZERO to committed_points / burndown / rollup
    # until accepted. Indexed so the exclusion is a cheap index range scan.
    #
    # NOT client-writable (read-only on TaskSerializer): the only writers are the
    # accept_scope_change / reject_scope_change services, so a contributor cannot
    # self-accept by PATCHing the field. Rides VersionedModel sync to the mobile
    # client for free (the exclusion is offline-evaluable).
    sprint_pending = models.BooleanField(default=False, db_index=True)
    # Agile estimate (ADR-0037 Q1).  Nullable — story_points is fully optional
    # so non-agile projects do not see a "0 pts" badge on every card.
    story_points = models.PositiveSmallIntegerField(null=True, blank=True)
    # Live burndown signal (issue #366).  Tracks remaining effort within a sprint;
    # auto-set to 0 on COMPLETE and restored from story_points on reopen.
    # Null means "not separately estimated" — burndown falls back to story_points.
    remaining_points = models.PositiveSmallIntegerField(null=True, blank=True)

    # ── Product-backlog / PO grooming (ADR-0105) ────────────────────────────────
    # Work-item taxonomy (#363). Default TASK keeps every pre-existing row's
    # semantics. EPIC is excluded from CPM/capacity (see CommittedTaskManager).
    # Field name ``type`` matches ADR-0099's committed shape.
    type = models.CharField(
        max_length=16,
        choices=TaskType.choices,
        default=TaskType.TASK,
        db_index=True,
    )
    # Epic grouping (#364): the parent epic for a story, a self-FK parallel to — and
    # independent of — the WBS ``wbs_path``. Only a ``type=EPIC`` task may be referenced
    # here (serializer-validated); epics do not nest in 0.3. SET_NULL so a story
    # survives epic deletion as ungrouped.
    parent_epic = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="epic_children",
        db_index=True,
    )
    # Definition-of-Ready signal (#731). Stored PO intent; the READY transition is gated
    # server-side but advisory (see DorState docstring). Named ``dor`` to avoid colliding
    # with the existing computed ``readiness`` serializer field (ADR-0057). Acceptance
    # criteria (the AcceptanceCriterion child model) inform Ready but never auto-flip it.
    dor = models.CharField(
        max_length=8,
        choices=DorState.choices,
        default=DorState.IDEA,
        db_index=True,
    )
    # Sprint-scoped execution order (#365). Meaningful only when ``sprint`` is non-null:
    # the team's within-sprint sequence, seeded from ``priority_rank`` at sprint commit
    # and freely reorderable (Member+) WITHOUT writing back to ``priority_rank`` — the
    # product backlog is never mutated by in-sprint sequencing (ADR-0105 §5).
    sprint_rank = models.PositiveIntegerField(null=True, blank=True)
    # ── Prioritization scoring inputs (#922) — distinct per model so switching the
    # project's active model is non-destructive and reversible (ADR-0105 §3). All
    # nullable; the computed score is derived on read (never stored). ──
    # WSJF
    business_value = models.PositiveSmallIntegerField(null=True, blank=True)
    time_criticality = models.PositiveSmallIntegerField(null=True, blank=True)
    risk_reduction = models.PositiveSmallIntegerField(null=True, blank=True)
    job_size = models.PositiveSmallIntegerField(null=True, blank=True)
    # RICE
    reach = models.PositiveIntegerField(null=True, blank=True)
    impact = models.FloatField(null=True, blank=True)
    confidence = models.FloatField(null=True, blank=True)
    effort = models.FloatField(null=True, blank=True)
    # Value / Effort
    value = models.PositiveSmallIntegerField(null=True, blank=True)
    effort_estimate = models.FloatField(null=True, blank=True)

    # ── Hybrid governance / delivery model (ADR-0036, #407) ─────────────────────
    # The three foundational fields of the hybrid taxonomy. They are NOT read to
    # the same depth, and the comment that claimed they were sent readers looking
    # for consumers that do not exist (#3303):
    #   `delivery_mode` — the rollup engine (#408) and the agile-aware Monte Carlo
    #     (#411) both branch on it, as does the Schedule's row presentation.
    #   `type` — board lane, work-item badge, schedulable-effort rule.
    #   `governance_class` — stored, cascaded, imported and exported faithfully,
    #     but exactly ONE place branches on its value: the template gate count in
    #     `project_templates.extract_structure`. It stays a descriptive label that
    #     blocks nothing (ADR-1794); real gating is #2983. Do not describe it as
    #     more than that.
    # All carry defaults so every pre-existing row keeps its current waterfall/flow
    # semantics — purely additive, no behavioral change. db_index on the two choice
    # fields because the rollup queries filter subtrees by them, and because a
    # classification cascade selects a subtree by them.
    governance_class = models.CharField(
        max_length=8,
        choices=GovernanceClass.choices,
        default=GovernanceClass.FLOW,
        db_index=True,
    )
    delivery_mode = models.CharField(
        max_length=10,
        choices=DeliveryMode.choices,
        default=DeliveryMode.WATERFALL,
        db_index=True,
    )
    # When True the node inherits its parent's governance_class; when False it
    # overrides with its own. Default True so a subtree governs uniformly unless a
    # node explicitly breaks inheritance.
    parent_governance_inherited = models.BooleanField(default=True)

    # Subtask discriminator (ADR-0060 #308).  True only for tasks created via the
    # drawer subtask action.  Distinguishes drawer-created decomposition children
    # from WBS phase/milestone children created via indent/reparent.
    # Depth-1 enforcement: tasks with is_subtask=True cannot themselves have subtasks.
    is_subtask = models.BooleanField(
        default=False,
        db_index=True,
        help_text="True for tasks created via the drawer subtask action (ADR-0060).",
    )

    # Accent color as #RRGGBB hex, or null. Only meaningful on root-level (phase)
    # tasks where the Workflow settings page surfaces it; the schedule view and
    # board grouping treat null as "use the default tint" (#521).
    color = models.CharField(  # noqa: DJ001 — null distinguishes "unset" from ""
        max_length=7,
        null=True,
        blank=True,
        help_text="Phase accent color as #RRGGBB hex (root tasks only).",
    )

    # Recurrence (ADR-0090). A task is either a recurrence *template* (has a
    # TaskRecurrenceRule via the `recurrence` reverse one-to-one) or a generated
    # *occurrence* (recurrence_rule set). Both carry is_recurring=True.
    #
    # is_recurring is the LOAD-BEARING CPM-exclusion key. Recurring tasks are
    # parallel, calendar-driven activities and MUST NOT enter the scheduling-engine
    # inputs — admitting them would corrupt CPM float, the critical path, and Monte
    # Carlo P50/P80/P95. A single indexed boolean (rather than deriving exclusion from
    # the FK + reverse one-to-one at every call site) guarantees the template and its
    # occurrences are filtered together and can never be half-excluded. Enforced at
    # both engine boundaries: scheduling/tasks.py::_run_schedule (CPM) and
    # CommittedTaskManager (Monte Carlo, capacity, PDF, Schedule view).
    is_recurring = models.BooleanField(default=False, db_index=True)
    # Set on generated occurrences only; the template is reached via the rule's
    # `task` one-to-one. CASCADE: hard-deleting a rule removes its generated
    # occurrences. The nightly tombstone reap is the one path that hard-deletes a
    # soft-deleted rule while its occurrences may still be live, so it unlinks them
    # first, with a fresh sync_seq (sync/tasks.py::_detach_reaped_rule_occurrences).
    recurrence_rule = models.ForeignKey(
        "TaskRecurrenceRule",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="occurrences",
    )
    # The calendar date a generated occurrence represents — the idempotency key for
    # lazy generation (paired with recurrence_rule in the unique constraint below).
    recurrence_occurrence_date = models.DateField(null=True, blank=True)

    # Timestamp of the most recent soft_delete() call — mirrors Attachment.deleted_at.
    # Registered as the tombstone reap age_field (sync/tasks.py) so a soft-deleted
    # task survives TRUEPPM_TOMBSTONE_RETENTION_DAYS before hard-deletion, giving an
    # offline mobile client a grace window to reconnect and receive the tombstone
    # instead of it disappearing on the very next nightly reap. Set only by
    # soft_delete(); an ordinary save() never touches it, so it stays null while
    # the row is live.
    deleted_at = models.DateTimeField(null=True, blank=True)

    # ---- Seed provenance (ADR-0786, #2730) --------------------------------
    # Together these answer "did a machine write this row, what wrote it, and has
    # a person touched it since" — the input to "Delete untouched rows (N)". All
    # five are server-owned and read-only on every serializer: provenance a caller
    # asserts about itself is not provenance, and a client that could clear
    # edited_at could make the sweep delete work it had typed.
    source_kind = models.CharField(
        max_length=20,
        choices=TaskSource.choices,
        default=TaskSource.HAND,
        help_text="What wrote this row (ADR-0786).",
    )
    # Deliberately not a FK: it points at four different tables (CsvImportRequest,
    # ProgramImportJob, the MS Project job, and #2729's template), and a generic
    # relation would buy referential integrity at the cost of a join on the hottest
    # read in the product. A dangling id degrades to "a template wrote this, we no
    # longer know which" — which is why source_kind is its own column rather than
    # being inferred from whatever source_id points at.
    source_id = models.UUIDField(null=True, blank=True)
    source_version = models.CharField(
        max_length=32,
        blank=True,
        default="",
        help_text="Template version this row was seeded from; empty for other sources.",
    )
    # Non-null iff a machine wrote this row in bulk. Set on the instances the
    # importers hand to bulk_create — which never reaches save() — so it can never
    # be stamped by an ordinary edit.
    seeded_at = models.DateTimeField(null=True, blank=True)
    # Last human-caused write. Stamped by save() unless the caller declares a system
    # write; see Task.save(). Null means "no person has ever touched this row".
    edited_at = models.DateTimeField(null=True, blank=True)

    # Agent-task fields (ADR-1485 child 14, extends ADR-0112). Data model only: the
    # Schedule's agent glyph / run strip read these. Write rules (who may set which)
    # live in TaskSerializer._validate_agent_task_fields so REST and sync share them.
    executor_kind = models.CharField(
        max_length=5,
        choices=ExecutorKind.choices,
        default=ExecutorKind.HUMAN,
        help_text="Whether a person or an agent performs this task.",
    )
    agent_state = models.CharField(
        max_length=12,
        choices=AgentTaskState.choices,
        blank=True,
        default="",
        help_text="Agent lifecycle state; empty unless executor_kind is 'agent'.",
    )
    agent_refusal_reason = models.CharField(
        max_length=500,
        blank=True,
        default="",
        help_text="Why the agent refused the task; non-empty only when agent_state is 'refused'.",
    )
    # The human an agent acts for. SET_NULL: deleting the user must not delete or
    # corrupt the task; the audit trail (AgentAction.principal) keeps the identity.
    on_behalf_of = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="agent_tasks_on_behalf",
        help_text="The person an agent task is performed for.",
    )

    # The sync upload's checkpoint conflict base reads the extra columns (ADR-1549).
    history = HistoricalRecords(
        excluded_fields=_HISTORY_EXCLUDED_TASK,
        bases=[SyncCheckpointHistory],
        history_manager=SyncCheckpointHistoryManager,
    )

    # Default manager — unfiltered. Listed first so it remains _default_manager
    # (Board view depends on seeing BACKLOG cards).
    objects: TaskManager = TaskManager()
    # Aggregate manager — filters out BACKLOG and soft-deleted. Used by Schedule
    # view, capacity, Monte Carlo, PDF export. See CommittedTaskManager docstring.
    committed: CommittedTaskManager = CommittedTaskManager()

    class Meta:
        db_table = "projects_task"
        # Numeric-aware: a bare "wbs_path" sorts labels as text, so "10" lands before "2"
        # (#4854). ``task_proj_wbs_sort_idx`` below serves this order.
        ordering = [WbsSortKey("wbs_path"), "name"]
        indexes = [
            models.Index(fields=["project"]),
            models.Index("project", WbsSortKey("wbs_path"), "name", name="task_proj_wbs_sort_idx"),
            # Covers the default list ordering (`Meta.ordering` above), which
            # `GET /api/v1/tasks/` now actually reaches (#2814 removed the GROUP BY
            # that used to sit between this queryset and its ORDER BY, sinking the
            # sort above the aggregate where no index — this one included — could
            # be reached: see #2814's issue body for the 5,753ms measurement with
            # this exact index already in place but unreachable). Adding it before
            # #2814 landed would have been dead weight; it is only worth its
            # maintenance cost now that the planner can use it to satisfy the ORDER
            # BY under a LIMIT instead of a top-N sort.
            models.Index(fields=["project", "wbs_path", "name"], name="task_proj_wbs_name_idx"),
            # Composite index for the utilization window filter:
            # WHERE project_id = X AND early_start <= window_end AND early_finish >= window_start
            models.Index(
                fields=["project", "early_start", "early_finish"],
                name="task_utilization_window_idx",
            ),
            # Partial covering index for the cross-project My Work endpoint
            # (ADR-0065 Gap 2). Filters on (assignee, status) with soft-deleted
            # rows excluded — the contributor surface never shows them.
            models.Index(
                fields=["assignee", "status"],
                condition=models.Q(is_deleted=False),
                name="task_assignee_status_idx",
            ),
            # Sync delta pull filters WHERE project_id = X AND server_version > since
            # (sync/views.py). Without server_version trailing the project column,
            # Postgres visits every project row on a near-high-water-mark resync
            # (#810). The composite turns it into a single index range seek.
            models.Index(fields=["project", "server_version"], name="task_proj_serverver_idx"),
            models.Index(fields=["project", "sync_seq", "id"], name="task_proj_syncseq_idx"),
            # Untouched-seed sweep (ADR-0786 §2). Partial on the two conditions that
            # never vary between callers, leaving only the seeded_at window as a
            # range seek — so the landing count, the 14-day retention measurement
            # and B4's delete all read the same small index rather than scanning
            # every task in the project.
            models.Index(
                fields=["project", "seeded_at"],
                condition=models.Q(edited_at__isnull=True, is_deleted=False),
                name="task_untouched_seeded_idx",
            ),
            # Board card full-text search (#323, ADR-0145). gin_trgm_ops GIN indexes
            # turn the `?q=` board search's `name ILIKE '%q%' OR notes ILIKE '%q%'`
            # into index scans instead of per-row seq-scans — the same pattern the
            # backlog search uses (0050_backlog_item_trgm_search). pg_trgm is already
            # enabled by that earlier migration.
            GinIndex(fields=["name"], opclasses=["gin_trgm_ops"], name="task_name_trgm"),
            GinIndex(fields=["notes"], opclasses=["gin_trgm_ops"], name="task_notes_trgm"),
            # Daily stale-task scan (ADR-0200) runs once per project:
            # WHERE project_id = X AND NOT is_deleted AND status IN (non-terminal)
            #   AND status_changed_at < cutoff.
            # Leading project_id equality confines each per-project query to that
            # project's rows before the low-selectivity status/time range; the partial
            # on is_deleted=False keeps it small — soft-deleted rows are never nudged.
            models.Index(
                fields=["project", "status", "status_changed_at"],
                condition=models.Q(is_deleted=False),
                name="task_status_changed_idx",
            ),
            # Program rollup KPI counts (#1544): `_critical_task_total` and
            # `_at_risk_task_total` run on every GET /programs/{id}/rollup/ and filter
            # project_id IN (...) AND NOT is_deleted AND is_critical (resp.
            # total_float <= 5). Partial on the predicates that never vary so the
            # index holds only the (small) critical / near-critical subset instead
            # of every task in the program.
            models.Index(
                fields=["project"],
                condition=models.Q(is_deleted=False, is_critical=True),
                name="task_proj_critical_idx",
            ),
            models.Index(
                fields=["project", "total_float"],
                condition=models.Q(is_deleted=False, total_float__isnull=False),
                name="task_proj_float_idx",
            ),
        ]
        constraints = [
            # safe-constraint: executor_kind defaults to 'human' and agent_state /
            # agent_refusal_reason default to '' on every existing row, so both
            # constraints below hold for all pre-existing data (columns are new).
            models.CheckConstraint(
                name="task_agent_state_requires_agent",
                condition=models.Q(executor_kind="agent") | models.Q(agent_state=""),
            ),
            models.CheckConstraint(
                name="task_refusal_reason_only_when_refused",
                condition=models.Q(agent_refusal_reason="") | models.Q(agent_state="refused"),
            ),
            models.UniqueConstraint(
                fields=["project", "short_id"],
                name="unique_task_short_id_per_project",
            ),
            # Lazy generation idempotency (ADR-0090): an occurrence is created at most
            # once per (rule, date). NULL recurrence_rule (normal tasks) is distinct in
            # Postgres, so non-recurring tasks are unconstrained by this.
            models.UniqueConstraint(
                fields=["recurrence_rule", "recurrence_occurrence_date"],
                name="unique_recurrence_occurrence_per_date",
            ),
            # A complete three-point PERT triple must be ordered
            # (optimistic <= most_likely <= pessimistic) — the exact invariant the
            # scheduler engine enforces at compute time (_validate_project). Enforced
            # here at the DB level so NO ingress — REST serializer, velocity accept,
            # MS Project / seed import, a raw bulk_create, or the admin/shell — can
            # persist a mis-ordered triple that would later detonate the next CPM /
            # program-schedule recompute and blank the whole cross-project view for
            # every member (#2005; the failure #2002 fixed only at the code paths).
            # A partial triple (any of the three NULL) is unconstrained — the engine
            # ignores an incomplete estimate under its all-or-none rule — matching
            # three_point_estimates_ordered().
            models.CheckConstraint(
                name="task_three_point_estimate_ordered",
                condition=(
                    models.Q(optimistic_duration__isnull=True)
                    | models.Q(most_likely_duration__isnull=True)
                    | models.Q(pessimistic_duration__isnull=True)
                    | (
                        models.Q(optimistic_duration__lte=models.F("most_likely_duration"))
                        & models.Q(most_likely_duration__lte=models.F("pessimistic_duration"))
                    )
                ),
            ),
            # #3048: wbs_path is the ONLY parenthood/ordering mechanism for this tree
            # (see structural_parent()'s docstring — there is no parent_id column), and
            # nothing previously stopped two live tasks in the same project from holding
            # the same path. A duplicate silently corrupts the next rewrite_level pass
            # (a collapsed _subtree_snapshot and a stale sibling offset) instead of
            # raising anywhere. Scoped to is_deleted=False, matching every other partial
            # index on this model (task_assignee_status_idx et al.): a soft-deleted row
            # keeps its old path for tombstone/history purposes, and that path must be
            # free for reassignment to a new live task without tripping the constraint.
            # NULL wbs_path (subtasks mid-flight, recurrence templates) stays
            # unconstrained under Postgres's default NULLS DISTINCT behavior.
            #
            # This is an ExclusionConstraint, not a plain UniqueConstraint, because it
            # must be DEFERRABLE — checked at COMMIT, not after each row's UPDATE.
            # Every WBS-rewrite path (indent/outdent/reorder/group/ungroup, structural
            # undo) assigns final positions to a whole sibling level one row at a time
            # inside one transaction.atomic() block, and that necessarily passes
            # through invalid intermediate states: moving task A from position 1 to
            # position 3 writes some row to "1" before A vacates it. A non-deferred
            # constraint (Django's UniqueConstraint) raises IntegrityError on that
            # intermediate UPDATE even though the transaction's *final* state is
            # unique — which is the only state the invariant actually cares about.
            # Django's UniqueConstraint refuses condition + deferrable together
            # (ValueError: "cannot be deferred") because a plain partial unique INDEX
            # is not backed by a real constraint object in Postgres; ExclusionConstraint
            # is, because EXCLUDE is implemented as a GiST index plus a true deferrable
            # constraint. The GiST index needs the btree_gist extension for the `=`
            # operator on the UUID `project` column (see the migration) — wbs_path's
            # own ltree GiST opclass already supports `=` natively.
            ExclusionConstraint(
                name="unique_task_wbs_path_per_project_live",
                expressions=[("project", "="), ("wbs_path", "=")],
                condition=models.Q(is_deleted=False),
                deferrable=models.Deferrable.DEFERRED,
            ),
        ]

    def __str__(self) -> str:
        return f"{self.project.name} / {self.name}"

    def save(self, *args: Any, system_write: bool | None = None, **kwargs: Any) -> None:
        """Save the task, stamping ``edited_at`` unless this is a system write.

        Args:
            system_write: Pass ``True`` when the write is not attributable to a
                person, so ``edited_at`` is left alone (ADR-0786 §4). Defaults to
                the instance's ``_system_write`` marker, then to ``False`` — i.e.
                **a write is treated as human unless it says otherwise.**

        The direction of that default is the decision, and it is chosen for its
        failure mode. A system path that forgets to opt out marks a seeded row as
        edited, so the row is *retained*; a human path that slipped past ``save()``
        would leave the row looking untouched, so the sweep would *delete* work
        someone typed. Only the first failure is acceptable, so the default must
        produce it.

        The second failure is closed structurally rather than by vigilance: CPM is
        the one bulk writer of task rows and it persists via ``bulk_update``, which
        bypasses ``save()`` entirely and deliberately (ADR-0091,
        ``scheduling/tasks.py``). Every authoring path — ``TaskViewSet``,
        ``TaskBulkView`` (per row), the backlog/poker/retro services, and the offline
        sync upload — goes through here.
        """
        # Assign short_id on INSERT (first save).
        is_new = not type(self).objects.filter(pk=self.pk).exists() if self.pk else True
        if is_new and not self.short_id:
            self.short_id = _next_short_id(self.project_id)
        # One-shot: consumed by this save whichever path it takes, so a later save of
        # the same instance is a plain full-row save again (#5289).
        scope = self.__dict__.pop("_column_scoped_save", None)
        if scope is not None and not is_new:
            kwargs = self._scope_save_to_changed_columns(kwargs, scope)

        # Read the caller's update_fields once, before any stamp widens it — the
        # "is this column being written?" questions must be answered against what
        # the caller asked for, not against what we have since appended.
        requested = kwargs.get("update_fields")
        kwargs, old_status, status_changed = self._stamp_status_change(
            kwargs, is_new=is_new, tracked=requested is None or "status" in requested
        )
        if requested is None or "blocked_reason" in requested:
            kwargs = self._stamp_blocker_transition(kwargs, is_new=is_new)
        kwargs = self._coerce_signoff_percent(kwargs)
        # DRF's serializer.save() cannot forward an extra save() kwarg down to the
        # model, so system callers that go through a serializer mark the instance
        # instead — the same escape hatch VersionedModel.save() uses for
        # _sync_known_exists, and scoped to the one instance it is set on.
        if system_write is None:
            system_write = bool(getattr(self, "_system_write", False))
        if not system_write:
            self.edited_at = timezone.now()
            kwargs = self._also_write(kwargs, "edited_at")

        super().save(*args, **kwargs)

        if status_changed:
            from trueppm_api.apps.projects.signals import task_status_changed

            # An OSS extension point Enterprise connects against. A raising
            # third-party receiver must never propagate out of and break this OSS
            # write path — dispatch_extension_signal is send_robust plus a log
            # line, so the failure is contained AND visible (#2606).
            from trueppm_api.core.extension_signals import dispatch_extension_signal

            # sender=Task, not type(self): the literal class is what a receiver
            # registers against, and it keeps matching if Task is ever
            # subclassed (#3777).
            dispatch_extension_signal(
                task_status_changed,
                sender=Task,
                task=self,
                old_status=old_status,
                new_status=self.status,
            )

    @property
    def has_placeholder_duration(self) -> bool:
        """Whether ``duration``, as it reads now, is a default nobody chose (#2760).

        False while the row is a container or a milestone even if the column is set:
        ``duration`` is then a rollup or a pinned zero, not the default. The column is
        left alone so the answer comes back if the row returns to being work.
        Reads only columns of this row, so serializing it adds no query.
        """
        return self.duration_is_placeholder and self.own_estimate is None and not self.is_milestone

    def clean_fields(self, exclude: Collection[str] | None = None) -> None:
        """Validate fields, keeping NULL ``estimate_status`` valid while ``''`` is not.

        ``estimate_status`` drops ``blank=True`` so ``''`` — a third state the
        published contract declares impossible — fails validation. But Django's blank
        check fires for every value in ``empty_values``, NULL included, and NULL
        ("not tracked") is the column's normal state. Skipping the field only when it
        is NULL restores that case without readmitting ``''``.
        """
        if self.estimate_status is None:
            exclude = {*(exclude or ()), "estimate_status"}
        super().clean_fields(exclude=exclude)

    def scope_next_save_to_changes(
        self,
        baseline: dict[str, Any],
        *,
        submitted: Collection[str],
        locked_row: dict[str, Any] | None = None,
    ) -> None:
        """Make the next ``save()`` write only the columns this edit changed (#5289).

        A full-row save writes every column from the in-memory instance, so a peer
        write that committed after the instance was loaded is silently reverted by
        the stale value still held for a column this edit never touched. With this
        set, ``save()`` writes a column only when it was submitted or its value now
        differs from ``baseline`` (the instance as loaded, before the serializer
        touched it): a derived write (``status`` from a past ``planned_start``,
        ``actual_finish`` from 100 %) still counts, an untouched column does not.

        Residual: every key in ``validated_data`` counts as submitted, including keys
        ``validate()`` injects from the stale instance (``duration`` from
        ``instance.duration``, ``remaining_points`` from ``story_points``). Those
        columns are written from the stale value, so they stay last-writer-wins.

        Args:
            baseline: :func:`task_column_baseline` of this instance, taken before any
                value of this edit was applied to it.
            submitted: The field names the caller submitted; written even when the
                value equals the loaded one, so an explicit write still lands.
            locked_row: The row as read under the task row lock just before
                the save, keyed by attname. Every column the edit leaves alone is
                set from it on the instance, so the history row, the response and
                the broadcast echo the stored value rather than the stale one.
        """
        self._column_scoped_save = (baseline, frozenset(submitted), locked_row)

    def _scope_save_to_changed_columns(
        self, kwargs: dict[str, Any], scope: tuple[dict[str, Any], frozenset[str], Any]
    ) -> dict[str, Any]:
        """Turn a full-row save into an ``update_fields`` save (see ``scope_next_save_to_changes``).

        A caller that already passed ``update_fields`` chose its own columns and is
        left alone. The version counters are not listed here: ``VersionedModel``
        bumps and appends them itself, and the stamps ``save()`` adds afterwards
        (``edited_at``, ``status_changed_at``, ...) go through ``_also_write``.
        """
        if kwargs.get("update_fields") is not None:
            return kwargs
        baseline, submitted, locked_row = scope
        written: list[str] = []
        for field in self._meta.concrete_fields:
            attname = field.attname
            if field.primary_key or attname in _COLUMN_SCOPE_COUNTERS:
                continue
            if attname not in self.__dict__:
                # Deferred and never loaded: nothing in memory to write or to fix.
                continue
            if (
                field.name in submitted
                or attname in submitted
                or attname not in baseline
                or self.__dict__[attname] != baseline[attname]
            ):
                written.append(field.name)
            elif locked_row is not None and attname in locked_row:
                setattr(self, attname, locked_row[attname])
        return {**kwargs, "update_fields": written}

    @staticmethod
    def _also_write(kwargs: dict[str, Any], *names: str) -> dict[str, Any]:
        """Add implicitly-stamped columns to a partial save's ``update_fields``.

        A caller passing ``update_fields=("status",)`` has no way to know that
        ``save()`` also stamps ``status_changed_at``; without this the stamp is
        computed and then silently dropped by the UPDATE. A full save
        (``update_fields=None``) already writes every column, so it is left alone.
        """
        current = kwargs.get("update_fields")
        if current is None:
            return kwargs
        missing = [name for name in names if name not in current]
        if not missing:
            return kwargs
        return {**kwargs, "update_fields": (*current, *missing)}

    def _stamp_status_change(
        self, kwargs: dict[str, Any], *, is_new: bool, tracked: bool
    ) -> tuple[dict[str, Any], str | None, bool]:
        """Stamp ``status_changed_at`` when the status column actually moves.

        Returns the (possibly widened) kwargs, the pre-save status, and whether
        it changed — the caller needs the last two to fire ``task_status_changed``
        after ``super().save()`` succeeds.
        """
        old_status: str | None = None
        if tracked and not is_new:
            old_status = (
                type(self).objects.filter(pk=self.pk).values_list("status", flat=True).first()
            )
        changed = tracked and old_status != self.status
        if changed:
            self.status_changed_at = timezone.now()
            kwargs = self._also_write(kwargs, "status_changed_at")
        return kwargs, old_status, changed

    def _stamp_blocker_transition(self, kwargs: dict[str, Any], *, is_new: bool) -> dict[str, Any]:
        """Stamp ``blocked_since`` on block, and clear the whole blocker on unblock.

        Mirrors ``status_changed_at``. ``blocked_reason`` stays the flag-of-record;
        the caller only invokes this when ``blocked_reason`` is actually being
        written (cold path), so it adds no query to the common task save.
        ``blocked_by`` (actor) is set by the serializer.
        """
        old_reason = ""
        if not is_new:
            old_reason = (
                type(self)
                .objects.filter(pk=self.pk)
                .values_list("blocked_reason", flat=True)
                .first()
                or ""
            )
        was_blocked = bool(old_reason.strip())
        is_blocked = bool((self.blocked_reason or "").strip())

        if is_blocked and not was_blocked:
            self.blocked_since = timezone.now()
            return self._also_write(kwargs, "blocked_since")
        if was_blocked and not is_blocked:
            self.blocked_since = None
            self.blocker_type = ""
            self.blocking_task = None
            self.blocked_by = None
            return self._also_write(
                kwargs, "blocked_since", "blocker_type", "blocking_task", "blocked_by"
            )
        return kwargs

    def _coerce_signoff_percent(self, kwargs: dict[str, Any]) -> dict[str, Any]:
        """Force ``percent_complete`` to 100 in the two sign-off states.

        REVIEW and COMPLETE both imply 100% delivered work — a card in the Review
        column is "work done, awaiting sign-off" and DONE is finished by
        definition; the only difference is whether the PM has signed off yet.
        Without this, the popover/ring/strip/SPI math disagree with the column the
        card lives in. The inverse direction (progress=100 → auto-flip status)
        lives in ``TaskSerializer.update()`` where actor role can be inspected:
        contributor → REVIEW, PM/PMO → COMPLETE.
        """
        if self.status in (TaskStatus.REVIEW, TaskStatus.COMPLETE) and self.percent_complete != 100:
            self.percent_complete = 100.0
            return self._also_write(kwargs, "percent_complete")
        return kwargs

    def soft_delete(self) -> None:
        """Soft-delete the task, its dependency edges, and its whole WBS subtree.

        Dependency rows that reference this task are themselves soft-deleted so
        the sync endpoint can tombstone them on connected mobile clients.

        **Both kinds of child cascade** (#3173): drawer subtasks
        (``is_subtask=True``) and structural WBS children. This method used to
        tombstone only the former, on the reasoning that "the PM deletes structure
        explicitly" — but nothing enforced that, so deleting a summary row left its
        structural children live with a ``wbs_path`` under a deleted ancestor. Those
        rows serialize with ``parent_id = NULL`` (the annotation resolves parents
        ``is_deleted=False``), which the client renders at **root depth** still
        labelled ``3.1`` — the #3048 dangling-path class, reached from an ordinary
        delete. The schedule's confirm dialog had meanwhile promised the cascade and
        promised Undo would reverse it; both are now true.

        Only **direct** children are selected here; depth is handled by their own
        ``soft_delete()``. Selecting the whole subtree instead would re-visit rows an
        inner pass had already tombstoned and double-bump their ``server_version``.
        The "not a deeper level" exclusion is the same idiom
        :func:`next_free_wbs_path` uses.

        Stamps ``deleted_at`` before delegating to ``VersionedModel.soft_delete()``
        (which performs the actual save), so the nightly tombstone reap can apply
        the TRUEPPM_TOMBSTONE_RETENTION_DAYS grace window instead of treating every
        soft-deleted task as immediately eligible for hard deletion.

        Any new side effect added here, or to a Task ``post_save`` receiver, must also
        be mirrored in :func:`bulk_soft_delete_tasks`, its set-based twin.
        """
        # Soft-delete all edges where this task is predecessor or successor.
        edges = Dependency.objects.filter(predecessor=self) | Dependency.objects.filter(
            successor=self
        )
        for dep in list(edges):
            if not dep.is_deleted:
                dep.soft_delete()
        # Synced children keyed on this task (links, suggested assignees, recurrence
        # rule, relations) — tombstoned in this transaction so a client
        # that pulls from before the delete does not keep them as orphans (#4948).
        cascade_task_synced_children_soft_delete([self.pk], self.project_id)
        if self.wbs_path:
            path = str(self.wbs_path)
            children = (
                Task.objects.filter(
                    # `wbs_path` is project-scoped and every project numbers from "1",
                    # so the prefix alone is not a subtree — it matches the same-shaped
                    # path in EVERY other project (#3010). Without this, deleting a row
                    # here tombstoned live rows under the same path in every project.
                    project_id=self.project_id,
                    is_deleted=False,
                    wbs_path__descendant=path,
                )
                .exclude(wbs_path__regex=rf"^{re.escape(path)}\.\d+\.")
                .select_for_update()
            )
            for child in children:
                child.soft_delete()
        self.deleted_at = timezone.now()
        # Deleting a row is not editing its content (ADR-0786 §4). Without this a
        # trash round-trip would silently convert an untouched seeded row into an
        # edited one, so B4's undo could restore a row the sweep would then refuse
        # to re-offer. try/finally so the marker cannot leak onto a later real edit
        # of the same instance.
        self._system_write = True
        try:
            super().soft_delete()
        finally:
            self._system_write = False

    def restore(self, *, on_conflict: str = "refuse") -> None:
        """Un-tombstone this single task, clearing ``deleted_at`` (#2078).

        The symmetric inverse of :meth:`soft_delete`'s ``deleted_at`` stamping, mirroring
        :meth:`Project.restore`. The base :meth:`VersionedModel.restore` clears ``is_deleted``
        / ``deleted_version`` and bumps ``server_version``; ``deleted_at`` (the tombstone-reap
        clock) must be cleared too or a nightly reap could still consider the live row eligible.
        The subtree + dependency-edge cascade is a separate module function
        (:func:`cascade_task_children_restore`); this covers only the single top row.

        **The tombstone's ``wbs_path`` may no longer be free (#3071).** The uniqueness
        constraint is scoped to live rows, so a tombstone occupies nothing while it is
        deleted and its number can be allocated to a new task. Un-deleting the row then
        puts two live tasks on one path — which, because ``wbs_path`` is the *only* thing
        recording parenthood, is not a numbering clash but a corrupted tree. The
        constraint is ``DEFERRED``, so it raises at ``COMMIT``, far from the call that
        caused it. This is the same reasoning step 2 of ``undo_structural_operation``
        already applies to ``unique_dependency``, carried to rows.

        Args:
            on_conflict: What to do when a live row already holds this path.

                * ``"refuse"`` (default) — raise :class:`WbsPathOccupied` naming the
                  occupant. Correct for an explicit single-row restore: the user asked
                  for *this* row back *here*, a person is present to decide, and moving
                  it silently would also strand any live subtree that is still hanging
                  off the old path.
                * ``"repath"`` — move onto the next free position at the same level and
                  restore there. Correct inside a cascade or an undo, where refusing one
                  row would abandon the operation part-way; a row that comes back
                  somewhere findable beats a row that does not come back.

        Raises:
            WbsPathOccupied: Under ``on_conflict="refuse"`` when the path is taken.
        """
        occupant = wbs_path_occupant(self.project_id, self.wbs_path, exclude_pk=self.pk)
        if occupant is not None:
            if on_conflict == "repath":
                self.wbs_path = next_free_wbs_path(self.project_id, self.wbs_path)
            else:
                raise WbsPathOccupied(self, occupant)
        self.deleted_at = None
        # Symmetric with soft_delete: restoring a row is not editing it, so an
        # undo of B4's sweep returns rows to the untouched set rather than
        # permanently disqualifying them (ADR-0786 §4).
        self._system_write = True
        try:
            super().restore()
        finally:
            self._system_write = False


class AcceptanceCriterion(VersionedModel):
    """A single tickable acceptance criterion on a story (ADR-0105 §2, #493/#731).

    First-class child rows (not a JSONField) so criteria have stable manual ordering,
    a per-item sprint-review pass/fail trail, and a queryable met-count for
    release-readiness. ``met_by``/``met_at`` are the review trail — surfaced as the
    *criterion's* team-level status with attribution only on drill-down inside the
    sprint/story context; never a per-person column and never aggregated to a PMO
    surface (the VoC privacy guard, same posture as ADR-0104).

    Decoupled from ``percent_complete`` and any CPM percent: a story may be
    schedule-complete with unmet criteria and vice versa. Criteria drive sprint-review
    pass/fail and the PO's Mark-ready gate, not the schedule.
    """

    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="acceptance_criteria")
    text = models.CharField(max_length=1000)
    # Optional structured Given/When/Then (DA-13). Blank when the team uses plain text.
    given = models.CharField(max_length=1000, blank=True, default="")
    when = models.CharField(max_length=1000, blank=True, default="")
    then = models.CharField(max_length=1000, blank=True, default="")
    met = models.BooleanField(default=False)
    # Stable manual ordering within a story (drag to reorder).
    position = models.PositiveIntegerField(default=0)
    # Review trail — who marked it met and when (privacy-guarded; see docstring).
    met_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    met_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_acceptance_criterion"
        ordering = ["task", "position"]
        indexes = [models.Index(fields=["task", "position"])]

    def __str__(self) -> str:
        return f"{'✓' if self.met else '○'} {self.text[:60]}"

    @property
    def project_id(self) -> Any:
        """Expose the owning project so the RBAC object-permission helpers
        (`_get_project_id_from_obj`) resolve criteria to their project."""
        return self.task.project_id


# ---------------------------------------------------------------------------
# Task recurrence (ADR-0090)
# ---------------------------------------------------------------------------


def fill_sync_project(model: type[models.Model], objs: Iterable[Any]) -> None:
    """Stamp ``sync_project_id`` on task-child rows from their owning task (#4098).

    The value is always re-derived, never trusted from the caller, so a row whose
    owning task changed (a time entry moved to another task) follows it, and no
    client payload can point a row at a project it does not belong to. A parent
    already cached on the instance is read for free; the rest cost one query for
    the whole batch.

    Args:
        model: A model mixing in :class:`SyncProjectMixin`.
        objs: Unsaved or loaded instances of ``model``.
    """
    source: str = model.SYNC_PROJECT_SOURCE  # type: ignore[attr-defined]
    field = cast("models.ForeignKey[Any, Any]", model._meta.get_field(source))
    pending: dict[Any, list[Any]] = {}
    for obj in objs:
        if field.is_cached(obj):
            parent = getattr(obj, source)
            obj.sync_project_id = parent.project_id if parent is not None else None
            continue
        parent_id = getattr(obj, f"{source}_id")
        if parent_id is None:
            # No owner, so no project: only a model whose column is nullable (a
            # task-less ``TimeEntry``) saves this; for the rest NOT NULL refuses it.
            obj.sync_project_id = None
            continue
        # Keyed on str: a caller may assign the FK as a string UUID, while the
        # lookup below returns ``uuid.UUID`` values.
        pending.setdefault(str(parent_id), []).append(obj)
    if not pending:
        return
    parent_model = field.related_model
    assert isinstance(parent_model, type)
    rows = parent_model._default_manager.filter(pk__in=list(pending)).values_list(
        "pk", "project_id"
    )
    for parent_id, project_id in rows:
        for obj in pending[str(parent_id)]:
            obj.sync_project_id = project_id


_SyncM = TypeVar("_SyncM", bound=models.Model)


class SyncProjectQuerySet(QuerySet[_SyncM]):
    """QuerySet whose ``bulk_create`` stamps :attr:`SyncProjectMixin.sync_project`.

    ``bulk_create`` skips ``save()``, and several writers (the MS Project and seed
    importers, project templates, the capacity seeder) build these rows in bulk.
    Filling the column here, on the default manager, covers every one of them —
    including callers that hold the model in a variable — instead of trusting each
    call site to remember a denormalized column.
    """

    def bulk_create(self, objs: Iterable[_SyncM], *args: Any, **kwargs: Any) -> list[_SyncM]:
        objs = list(objs)
        fill_sync_project(self.model, objs)
        return super().bulk_create(objs, *args, **kwargs)


class SyncProjectManager(models.Manager[_SyncM]):
    """Default manager for :class:`SyncProjectMixin` models (see the queryset)."""

    def get_queryset(self) -> SyncProjectQuerySet[_SyncM]:
        return SyncProjectQuerySet(self.model, using=self._db)


class SyncProjectMixin(models.Model):
    """Denormalized owning project for a task-child sync collection (#4098).

    The project sync pull scopes each collection by project and seeks on
    ``(project, sync_seq, id)``. Task-child rows reached their project only through
    a join on the task, so an incremental pull probed every task in the project and
    could not use an index for its keyset order: a poll that changed nothing still
    cost O(project tasks). This column lets the pull filter, order and page on one
    composite index, so cost tracks the delta instead.

    Invariant: ``sync_project_id`` is the project whose sequence draws the row's
    ``sync_seq`` (``apps/sync/sequence.py`` resolves the owner from this column),
    so the pull's filter and the row's cursor can never name different projects.
    It is derived from ``SYNC_PROJECT_SOURCE`` on every save and bulk insert and is
    not writable through any serializer (``editable=False``).

    Deliberately not named ``project``: ``access.permissions._get_project_id_from_obj``
    resolves object-level RBAC from a ``project_id`` attribute, and models such as
    ``TimeEntry`` and ``TaskSuggestedAssignee`` rely on lacking one to stay
    fail-closed. A sync-scoping column must not quietly change who may act on a row.
    """

    #: The FK to the owning task (``"task"``) or edge endpoint (``"predecessor"`` /
    #: ``"source"``) the project is read from. Overridden per model.
    SYNC_PROJECT_SOURCE = "task"

    objects: ClassVar[SyncProjectManager[Any]] = SyncProjectManager()

    sync_project = models.ForeignKey(
        "projects.Project",
        on_delete=models.CASCADE,
        related_name="+",
        editable=False,
        help_text="Owning project, copied from the parent task for sync scoping (#4098).",
    )

    class Meta:
        abstract = True

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Re-derive ``sync_project`` before the versioned save draws ``sync_seq``."""
        fill_sync_project(type(self), [self])
        update_fields = kwargs.get("update_fields")
        if update_fields is not None and f"{self.SYNC_PROJECT_SOURCE}_id" in {
            *update_fields,
            *(f"{name}_id" for name in update_fields),
        }:
            kwargs["update_fields"] = [*update_fields, "sync_project"]
        super().save(*args, **kwargs)


class TaskRecurrenceFrequency(models.TextChoices):
    """How often a recurrence rule spawns a new task occurrence."""

    DAILY = "DAILY", "Daily"
    WEEKLY = "WEEKLY", "Weekly"
    MONTHLY = "MONTHLY", "Monthly"
    CUSTOM = "CUSTOM", "Custom"


class RecurrenceEndType(models.TextChoices):
    """When a recurrence series stops generating occurrences."""

    NEVER = "NEVER", "Never"
    ON_DATE = "ON_DATE", "On date"
    AFTER_N = "AFTER_N", "After N occurrences"


class TaskRecurrenceRule(SyncProjectMixin, VersionedModel):
    """A calendar rule that lazily spawns parallel task occurrences from a template.

    One rule per template task (OneToOne). The generator
    (``projects.tasks.generate_recurring_occurrences``) creates upcoming
    occurrences within a bounded horizon — never the full series — honoring the
    per-occurrence inheritance toggles.

    Recurrence templates and their occurrences are excluded from CPM and the
    scheduling-engine inputs via ``Task.is_recurring`` (ADR-0090): they are
    parallel, calendar-driven activities, not nodes in the project's logical
    network. Extends VersionedModel so rule changes sync to mobile clients.
    """

    objects: ClassVar[SyncProjectManager[TaskRecurrenceRule]] = cast(
        "SyncProjectManager[TaskRecurrenceRule]", SyncProjectManager()
    )

    task = models.OneToOneField(
        Task,
        on_delete=models.CASCADE,
        related_name="recurrence",
        help_text="The template task this rule recurs from.",
    )
    frequency = models.CharField(
        max_length=8,
        choices=TaskRecurrenceFrequency.choices,
        default=TaskRecurrenceFrequency.WEEKLY,
    )
    # "Every N" units — 1 = every period, 2 = every other, … Drives CUSTOM and any
    # >1 multiple of the base frequency.
    interval = models.PositiveSmallIntegerField(
        default=1,
        validators=[MinValueValidator(1), MaxValueValidator(365)],
    )
    # WEEKLY only: bitmask of weekdays (Mon=1, Tue=2, … Sun=64), mirroring the
    # Calendar.working_days convention. 0 for non-weekly frequencies.
    weekdays = models.SmallIntegerField(
        default=0,
        help_text="Weekly only: bitmask Mon=1 … Sun=64.",
    )
    # MONTHLY only: day-of-month 1–31, clamped to the month length at generation.
    day_of_month = models.PositiveSmallIntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(1), MaxValueValidator(31)],
    )
    time_of_day = models.TimeField(
        default=time(9, 0),
        help_text="Local time the occurrence is due (morning-notification slot).",
    )
    timezone = models.CharField(max_length=64, default="UTC")

    end_type = models.CharField(
        max_length=8,
        choices=RecurrenceEndType.choices,
        default=RecurrenceEndType.NEVER,
    )
    end_date = models.DateField(null=True, blank=True)
    end_count = models.PositiveIntegerField(null=True, blank=True)

    # Per-occurrence inheritance toggles — which template attributes each generated
    # occurrence copies.
    inherit_assignee = models.BooleanField(default=True)
    inherit_subtasks = models.BooleanField(default=False)
    inherit_attachments = models.BooleanField(default=False)
    # Stored for #738 and a future notification feature; OSS morning-digest delivery
    # is net-new (the digest sender is trueppm-enterprise#112), so this toggle does
    # not send anything yet. See ADR-0090.
    inherit_morning_notification = models.BooleanField(default=False)

    # Generation cursor — the date through which occurrences have been materialized.
    # Lets the generator resume without rescanning the whole horizon. Null = none yet.
    generated_through = models.DateField(null=True, blank=True)
    # Tombstone-reap retention clock (#2342): stamped by VersionedModel.soft_delete()
    # and the set-based cascades, cleared on restore. Never serialized.
    deleted_at = models.DateTimeField(null=True, blank=True, editable=False)

    # ``sync_project`` is derived from ``task`` (#4098); history would only echo it.
    history = HistoricalRecords(excluded_fields=[*_HISTORY_EXCLUDED_BASE, "sync_project"])

    class Meta:
        db_table = "projects_taskrecurrencerule"
        # Deterministic default order so list pagination is stable (one rule per task).
        ordering = ["task_id"]
        indexes = [
            # Sync delta pull joins via task then filters server_version (#810).
            models.Index(fields=["task", "server_version"], name="trr_task_serverver_idx"),
            # Project sync pull keyset seek (#4098).
            models.Index(fields=["sync_project", "sync_seq", "id"], name="trr_proj_syncseq_idx"),
        ]

    def __str__(self) -> str:
        return f"Recurrence({self.frequency}) for task {self.task_id}"

    @property
    def project_id(self) -> Any:
        """Surface the parent project's id for the RBAC helpers.

        ``_get_project_id_from_obj`` (apps/access/permissions.py) derives object-level
        project context by reading ``obj.project_id``. A recurrence rule is task-scoped
        (project lives two hops away via ``task``), so without this property every
        object-level permission check (retrieve/update/destroy) would fail closed.
        Same pattern as ``TaskAttachment.project_id``.
        """
        return self.task.project_id

    def clean(self) -> None:
        """Enforce the conditional-field invariants per frequency and end type.

        Defined on the model so the DRF serializer (which calls clean() in validate)
        and the Django admin (which calls full_clean) enforce one set of rules. Code
        paths that bypass both — bulk writes, raw sync upserts — must call full_clean
        themselves if they need the same guarantees.
        """
        errors: dict[str, str] = {}
        if self.frequency == TaskRecurrenceFrequency.WEEKLY and not (self.weekdays & 0b111_1111):
            errors["weekdays"] = "Weekly recurrence requires at least one weekday."
        if self.frequency == TaskRecurrenceFrequency.MONTHLY and self.day_of_month is None:
            errors["day_of_month"] = "Monthly recurrence requires a day of month."
        if self.end_type == RecurrenceEndType.ON_DATE and self.end_date is None:
            errors["end_date"] = "end_date is required when end_type is ON_DATE."
        if self.end_type == RecurrenceEndType.AFTER_N and not self.end_count:
            errors["end_count"] = "end_count is required when end_type is AFTER_N."
        if errors:
            raise ValidationError(errors)


# ---------------------------------------------------------------------------
# Dependency
# ---------------------------------------------------------------------------


class LiveDependencyManager(SyncProjectManager["Dependency"]):
    """Dependency edges that still constrain the schedule: not soft-deleted.

    Use this for every read that builds a scheduling network — CPM input, Monte
    Carlo input, what-if input, the derivation ("why") network, and the merged
    program pass. Default ``Dependency.objects`` is intentionally unfiltered: the
    sync delta pull must SEE soft-deleted edges to emit their tombstones
    (``apps/sync/views.py``), the nightly tombstone reap selects on them, the
    unique-edge probes distinguish a live duplicate from a tombstoned one, and
    restore paths resurrect them. A filtered *default* manager would break all
    four, which is why the split mirrors ``Task.objects`` / ``Task.committed``
    rather than filtering in place.

    The bug this exists to make unrepeatable (#3532): three of the four scheduler
    input builders queried ``Dependency.objects`` with no ``is_deleted`` filter,
    so an edge the user had deleted in the UI kept constraining CPM, the
    persisted Monte Carlo forecast, the what-if forecast, and the derivation
    endpoint — which then explained a constraint that no longer existed.
    ``scripts/check-dependency-soft-delete.sh`` keeps the split mechanical.
    """

    def get_queryset(self) -> SyncProjectQuerySet[Dependency]:
        return super().get_queryset().filter(is_deleted=False)


class Dependency(SyncProjectMixin, VersionedModel):
    """A scheduling dependency between two tasks.

    Extends VersionedModel so that dependency changes and deletions are
    visible to the mobile sync endpoint.
    """

    #: An edge belongs to its predecessor's project, matching the sync owner (#4098).
    SYNC_PROJECT_SOURCE = "predecessor"

    predecessor = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="successors")
    successor = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="predecessors")
    dep_type = models.CharField(max_length=2, choices=DEPENDENCY_TYPE_CHOICES, default="FS")
    lag = models.IntegerField(
        default=0,
        help_text="Lag in calendar days (positive = delay, negative = lead)",
        validators=[
            MinValueValidator(-MAX_DEPENDENCY_LAG_DAYS),
            MaxValueValidator(MAX_DEPENDENCY_LAG_DAYS),
        ],
    )
    # Cross-project consent gate (ADR-0120 D2). Same-project edges are always
    # accepted (the writer already holds Scheduler+ on the one project). A
    # cross-project edge whose successor sits in a project the creator cannot
    # schedule is created ``pending_acceptance=True`` and is *inert* — the
    # downstream team must accept before it binds. Boolean (not an enum) by
    # deliberate ADR choice to avoid a drf-spectacular enum-name collision.
    pending_acceptance = models.BooleanField(default=False)
    accepted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="accepted_dependencies",
    )
    accepted_at = models.DateTimeField(null=True, blank=True)
    # True while the edge is pending only because a change of lag or type sent an
    # accepted edge between these same two tasks back for consent. The program's
    # "block" slip policy refuses new links, never existing ones, so accepting this
    # one again must not run it (ADR-1738). A stored marker because nothing else keeps
    # the fact: the edit clears ``accepted_by``/``accepted_at``, and history rows are
    # purged after ``HISTORY_RETENTION_DAYS``. Re-pointing the edge or accepting it
    # clears the marker. Server-internal: not serialized, not synced.
    previously_accepted = models.BooleanField(default=False, db_default=False)

    # Driving-link flag (#2095): True when the engine reports this edge as a
    # driving edge — it binds the successor or has zero free float (#4704) — so the
    # schedule view draws it at full weight while non-driving links recede.
    # A CPM *output*, written back by the recompute task via bulk_update (like
    # Task.is_critical) so it never bumps server_version, and history-excluded.
    # Defaults False so a freshly-created edge reads as non-driving until the next
    # recompute resolves it (avoids a NOT NULL-without-default migration).
    is_driving = models.BooleanField(default=False)

    # Timestamp of the most recent soft_delete() call — mirrors Task.deleted_at /
    # Attachment.deleted_at. Registered as the tombstone reap age_field (sync/tasks.py)
    # so a soft-deleted dependency edge survives TRUEPPM_TOMBSTONE_RETENTION_DAYS
    # before hard-deletion, giving an offline mobile client a grace window to
    # reconnect and receive the tombstone. Set only by soft_delete(); an ordinary
    # save() never touches it, so it stays null while the edge is live.
    deleted_at = models.DateTimeField(null=True, blank=True)

    history = HistoricalRecords(excluded_fields=[*_HISTORY_EXCLUDED_DEPENDENCY, "sync_project"])

    # Default manager — unfiltered. Listed first so it remains _default_manager
    # (the sync delta pull, the tombstone reap and the restore paths all need to
    # see soft-deleted edges).
    objects: ClassVar[SyncProjectManager[Dependency]] = cast(
        "SyncProjectManager[Dependency]", SyncProjectManager()
    )
    # Scheduling-input manager — excludes soft-deleted edges. See the
    # LiveDependencyManager docstring (#3532).
    live: LiveDependencyManager = LiveDependencyManager()

    class Meta:
        db_table = "projects_dependency"
        constraints = [
            # Conditional on liveness: perform_destroy soft-deletes, so an
            # unconditional constraint let a tombstone own the edge's slot forever and
            # a deleted dependency could never be re-added (#4901, the #3437 class).
            # Several tombstones may therefore share one key, so every revival path
            # must bring back at most one of them (revive_dependency_tombstones).
            # DRF derives no validator from a constraint whose condition field the
            # serializer does not expose; DependencySerializer refuses live duplicates.
            models.UniqueConstraint(
                fields=["predecessor", "successor", "dep_type"],
                condition=Q(is_deleted=False),
                name="unique_dependency",
            )
        ]
        indexes = [
            # Sync delta pull filters predecessor__project then server_version (#810).
            # Dependency has no direct project FK; (predecessor, server_version) lets
            # the per-predecessor join seek the changed rows without a full scan.
            models.Index(fields=["predecessor", "server_version"], name="dep_pred_serverver_idx"),
            # Project sync pull keyset seek (#4098).
            models.Index(fields=["sync_project", "sync_seq", "id"], name="dep_proj_syncseq_idx"),
        ]

    def __str__(self) -> str:
        return f"{self.predecessor} {self.dep_type}+{self.lag}d {self.successor}"

    def soft_delete(self) -> None:
        """Stamp deleted_at before delegating to VersionedModel.soft_delete().

        Mirrors Task.soft_delete()'s stamping so the nightly tombstone reap can
        apply the same TRUEPPM_TOMBSTONE_RETENTION_DAYS grace window to dependency
        edges as it does to the tasks they connect.
        """
        self.deleted_at = timezone.now()
        super().soft_delete()


# ---------------------------------------------------------------------------
# TaskRelation (informational task-to-task links)
# ---------------------------------------------------------------------------


class RelationType(models.TextChoices):
    """Informational task-to-task relationship kinds (ADR-0455).

    Distinct from a scheduling :class:`Dependency`: a relation is a
    *cross-reference*, never a CPM edge — it does not constrain dates, carries no
    lag, and cannot form a schedule cycle. ``RELATES_TO`` is symmetric; ``BLOCKS``
    and ``DUPLICATES`` are directional and render an inverse label ("Blocked by" /
    "Duplicated by") on the target's side.
    """

    RELATES_TO = "relates_to", "Relates to"
    BLOCKS = "blocks", "Blocks"
    DUPLICATES = "duplicates", "Duplicates"


class TaskRelation(SyncProjectMixin, VersionedModel):
    """An informational, non-scheduling cross-reference between two tasks (ADR-0455).

    Extends :class:`VersionedModel` so relation changes/deletions reach the mobile
    sync delta (pull-only, mirroring :class:`Dependency`). Stored as one directed
    row; the inverse is derived when a task lists its relations. Endpoints may sit
    in the same project or in two projects of the same *program* (the ADR-0120 D1
    envelope); cross-*program* is rejected at the serializer. Because a relation is
    inert (no CPM effect) there is deliberately NO consent gate and NO schedule
    recompute — the two differences from Dependency's write path.
    """

    objects: ClassVar[SyncProjectManager[TaskRelation]] = cast(
        "SyncProjectManager[TaskRelation]", SyncProjectManager()
    )

    #: A relation belongs to its source task's project, matching the sync owner (#4098).
    SYNC_PROJECT_SOURCE = "source"

    source = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="relations_out")
    target = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="relations_in")
    relation_type = models.CharField(
        max_length=16, choices=RelationType.choices, default=RelationType.RELATES_TO
    )
    note = models.CharField(max_length=280, blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_task_relations",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    # Tombstone reap age field — mirrors Dependency.deleted_at (registered in
    # sync/tasks.py so a soft-deleted relation survives the retention grace window).
    deleted_at = models.DateTimeField(null=True, blank=True)

    history = HistoricalRecords(excluded_fields=[*_HISTORY_EXCLUDED_DEPENDENCY, "sync_project"])

    class Meta:
        db_table = "projects_task_relation"
        constraints = [
            # One live row per (source, target, type). Partial on is_deleted=False so
            # a re-create after soft-delete is not blocked by the tombstone.
            models.UniqueConstraint(
                fields=["source", "target", "relation_type"],
                condition=models.Q(is_deleted=False),
                name="uniq_task_relation_live",
            ),
            # Self-link prevention at the DB level (belt-and-braces with the serializer).
            models.CheckConstraint(
                condition=~models.Q(source=models.F("target")),
                name="task_relation_no_self",
            ),
        ]
        indexes = [
            # Sync delta pull: TaskRelation has no project FK, so the pull joins via
            # source. Mirrors dep_pred_serverver_idx.
            models.Index(fields=["source", "server_version"], name="taskrel_source_ver_idx"),
            # Project sync pull keyset seek (#4098).
            models.Index(
                fields=["sync_project", "sync_seq", "id"], name="taskrel_proj_syncseq_idx"
            ),
            # Incoming-relations lookup for GET ?task=<id> (target side of the union).
            models.Index(fields=["target"], name="taskrel_target_idx"),
            # Tombstone reap seek — mirrors the Dependency deleted_at reap index.
            models.Index(fields=["is_deleted", "deleted_at"], name="taskrel_isdel_del_idx"),
        ]

    def __str__(self) -> str:
        return f"{self.source_id} {self.relation_type} {self.target_id}"

    @property
    def project_id(self) -> Any:
        """The owning project (via the source task) — lets RBAC object-permission
        helpers reach the project the same way :class:`TaskLabel` does."""
        return self.source.project_id

    def soft_delete(self) -> None:
        # Stamp deleted_at so the nightly tombstone reap applies the retention grace
        # window, exactly as Dependency.soft_delete() does.
        self.deleted_at = timezone.now()
        super().soft_delete()


# ---------------------------------------------------------------------------
# Baseline
# ---------------------------------------------------------------------------


class Baseline(VersionedModel):
    """A frozen snapshot of all task dates at a point in time.

    Baselines enable plan-vs-actual tracking: BaselineTask.start / .finish reach
    the client as the baseline_start / baseline_finish annotation on tasks, which
    feeds the baseline comparison table and the per-task variance in the detail
    drawer. ADR-0376 defers the Gantt ghost-bar overlay to 0.5, so nothing is
    drawn on the canvas from these dates — do not describe one as existing.

    Only one baseline per project may be "active" at a time; the active baseline
    is overlaid automatically on GET /api/v1/tasks/ without a ?baseline= param.
    The UniqueConstraint below enforces this at the DB level — race conditions
    between two concurrent activate calls cannot produce two active baselines.

    has_cpm_dates=False means the snapshot was taken before the CPM engine ran;
    some or all BaselineTask rows may have null start/finish.  The API includes
    this flag so the frontend can display a soft warning.
    """

    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="baselines")
    name = models.CharField(max_length=255)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_baselines",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    is_active = models.BooleanField(default=False, db_index=True)
    # True when every snapshotted task had a non-null early_start at creation time.
    has_cpm_dates = models.BooleanField(default=False)
    # The working calendar this baseline's dates were computed against, frozen
    # (ADR-0845). A calendar id alone would not do it: calendars are editable, so
    # a reference gives exactly the silent drift the ADR rejects — the anchor
    # would quietly agree with whatever the calendar last became.
    #
    # Nullable because every baseline captured before ADR-0845 has no snapshot,
    # and inventing one from today's calendar would be a fabrication.
    calendar_working_days = models.SmallIntegerField(null=True, blank=True)
    calendar_hours_per_day = models.FloatField(null=True, blank=True)
    calendar_id_at_capture = models.UUIDField(
        null=True,
        blank=True,
        help_text=(
            "Which calendar produced these dates. Recorded for provenance, not read for arithmetic."
        ),
    )

    class Meta:
        db_table = "projects_baseline"
        ordering = ["created_at"]
        constraints = [
            # At most one active baseline per project — enforced at the DB level.
            models.UniqueConstraint(
                fields=["project"],
                condition=Q(is_active=True),
                name="unique_active_baseline_per_project",
            )
        ]

    def __str__(self) -> str:
        return f"{self.project.name} / {self.name}"


class BaselineAcknowledgment(models.Model):
    """One person confirmed they were starting to edit a baselined plan (ADR-1749).

    Written when the Read to Author confirm is accepted, one row per person per
    baseline, so the answer follows the person to another device and teammates can
    see it in the project changelog. Activating a different baseline has no row yet,
    which is what re-arms the confirm.

    A plan-history fact, not a governance record: it gates nothing on the server,
    carries no immutability or retention promise, and is removed with its baseline,
    project or account.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project, on_delete=models.CASCADE, related_name="baseline_acknowledgments"
    )
    baseline = models.ForeignKey(Baseline, on_delete=models.CASCADE, related_name="acknowledgments")
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+")
    acknowledged_at = models.DateTimeField(auto_now_add=True)

    # The project changelog reads history tables only, so this is its reader.
    history = HistoricalRecords()

    class Meta:
        db_table = "projects_baselineacknowledgment"
        ordering = ["acknowledged_at", "id"]
        constraints = [
            # The dedupe key under concurrent tabs and replayed offline confirms.
            # A baseline belongs to one project, so the project is implied.
            models.UniqueConstraint(
                fields=["user", "baseline"], name="unique_baseline_ack_per_user"
            )
        ]

    def __str__(self) -> str:
        return f"BaselineAcknowledgment(baseline={self.baseline_id} user={self.user_id})"


class BaselineTask(models.Model):
    """Immutable snapshot of a single task's dates within a Baseline.

    task_id is a plain UUIDField (not FK to Task) so that the snapshot survives
    task soft-delete.  task_name is denormalized for the same reason — the name
    at the time of snapshot is historically meaningful.

    start / finish mirror early_start / early_finish at snapshot time; they may
    be null when the CPM engine had not yet run (Baseline.has_cpm_dates=False).

    Mutation after creation raises ImmutableModelError.  BaselineTask rows are
    only ever written via BaselineTask.objects.bulk_create() inside the snapshot
    transaction; no code path should call .save() on an existing row.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    baseline = models.ForeignKey(Baseline, on_delete=models.CASCADE, related_name="tasks")
    # Plain UUID — not FK — so the snapshot survives task soft-delete.
    task_id = models.UUIDField(db_index=True)
    task_name = models.CharField(max_length=512)
    start = models.DateField(null=True, blank=True)
    finish = models.DateField(null=True, blank=True)
    # Whether ``finish`` is the START of that day (a milestone the engine shows at
    # the start of its day, #4079/#4173) rather than its end (#4197). The start of
    # a Monday is the same point in working time as the end of the Friday before
    # it, so every baseline-drift consumer compares through this bit with
    # ``finish_reading.finish_shift_days`` instead of subtracting shown days.
    # NULL = unknown: a row captured before the field existed (the milestone edge
    # was never snapshotted, so it cannot be backfilled), a seeded row, or one
    # written by a pod still on the previous image mid-upgrade. finish_shift_days
    # reads an unknown edge as unmoved on the same day, else as the end of its day.
    finish_at_day_start = models.BooleanField(null=True, blank=True)
    duration = models.IntegerField()
    actual_start = models.DateField(null=True, blank=True)
    actual_finish = models.DateField(null=True, blank=True)
    # Story-point scope at snapshot time (ADR-0108 §3, #408). Nullable: a task may
    # have no points, and baselines captured before this field existed have None —
    # in which case scope_delta is reported as null (no baseline scope), never a
    # misleading zero. Mirrors the dates: a frozen snapshot of the committed scope.
    story_points = models.PositiveSmallIntegerField(null=True, blank=True)

    class Meta:
        db_table = "projects_baseline_task"
        indexes = [
            models.Index(fields=["baseline", "task_id"], name="baseline_task_lookup_idx"),
        ]

    def __str__(self) -> str:
        return f"BaselineTask {self.task_id} @ {self.baseline}"

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Prevent mutation after creation."""
        if self.pk and BaselineTask.objects.filter(pk=self.pk).exists():
            raise ImmutableModelError(
                f"BaselineTask {self.pk} is immutable — snapshot rows cannot be updated."
            )
        super().save(*args, **kwargs)


# ---------------------------------------------------------------------------
# Baseline changeset and the two exits (ADR-1477, #3150)
# ---------------------------------------------------------------------------


class ChangesetEntryKind(models.TextChoices):
    """The three structural kinds. Only these join a changeset (#3150 Q3.7)."""

    ADD = "add", "Add"
    MOVE = "move", "Move"
    DELETE = "delete", "Delete"


class ChangesetSurface(models.TextChoices):
    """Where the act was made. Part of the grouping key (D10).

    A Board drag never groups with a Grid restructure: a reason that covers both
    is a reason that covers neither.
    """

    GRID = "grid", "Grid"
    GANTT = "gantt", "Gantt"
    BOARD = "board", "Board"
    OUTLINE = "outline", "Outline"
    API = "api", "API"
    SYNC = "sync", "Sync"
    IMPORT = "import", "Import"


class ChangesetEntry(models.Model):
    """One structural act on a committed plan, or one batched group of them (ADR-1477 §1).

    The reason is a property of the entry, not a precondition of the edit (#3150
    D9): the entry exists the moment the edit applies, with ``reason`` null, and
    the reason is answered later. ``reason_state`` is derived from ``reason IS
    NULL`` and never stored, so the two cannot disagree.

    ``task_ids`` / ``task_names`` are JSON snapshots rather than an M2M because a
    ``delete`` entry has to outlive the purged task it names.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="changeset_entries")
    baseline = models.ForeignKey(
        Baseline,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="changeset_entries",
    )
    kind = models.CharField(max_length=8, choices=ChangesetEntryKind.choices)
    surface = models.CharField(max_length=8, choices=ChangesetSurface.choices)
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="changeset_entries",
    )
    # ADR-0112 Actor, reserved: agents have no structural write in 0.5, so this is
    # always null until they do. A plain UUID keeps the projects app from importing
    # the agents app upward (app-layering.toml).
    agent_actor_id = models.UUIDField(null=True, blank=True)
    task_ids = models.JSONField(default=list)
    task_names = models.JSONField(default=list)
    # User ids already told about this entry, direct assignees and downstream
    # alike (ADR-1477 §6). The `(entry_id, recipient)` idempotency key: a batched
    # drag, a re-stamp after an absorbed act, or a recalc re-run sends nothing new.
    notified_user_ids = models.JSONField(default=list)
    # Null is meaningful, not a blank: "no reason given yet" (D11) is the state
    # that blocks re-baselining, and an empty string would read as answered.
    reason = models.TextField(max_length=500, null=True, blank=True)  # noqa: DJ001
    reason_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="changeset_reasons",
    )
    reason_at = models.DateTimeField(null=True, blank=True)
    finish_before = models.DateField(null=True, blank=True)
    finish_after = models.DateField(null=True, blank=True)
    opened_at = models.DateTimeField(default=timezone.now)
    last_act_at = models.DateTimeField(default=timezone.now)
    closed_at = models.DateTimeField(null=True, blank=True)
    resolved_by = models.ForeignKey(
        "BaselineDecision",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="resolved_entries",
    )

    objects: models.Manager[ChangesetEntry] = models.Manager()

    class Meta:
        db_table = "projects_changeset_entry"
        ordering = ["opened_at", "id"]
        indexes = [
            # The open-set read and the recalc stamp both filter on these
            # (ADR-1477 Consequences: bounded to open entries).
            models.Index(
                fields=["project", "finish_after"],
                condition=Q(resolved_by__isnull=True),
                name="changeset_open_finish_idx",
            ),
            models.Index(
                fields=["project", "kind", "surface", "author", "last_act_at"],
                condition=Q(resolved_by__isnull=True, closed_at__isnull=True),
                name="changeset_group_key_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"ChangesetEntry {self.kind} x{len(self.task_ids)} @ {self.project_id}"

    @property
    def reason_state(self) -> str:
        return "unreasoned" if self.reason is None else "reasoned"


class BaselineDecisionKind(models.TextChoices):
    TAKEN = "taken", "Took a new baseline"
    KEPT = "kept", "Kept the baseline, let variance stand"


class RebaselineReasonCode(models.TextChoices):
    """#4813's six codes. Apply to the *decision* only; per-edit reasons stay free text."""

    APPROVED_SCOPE_CHANGE = "approved_scope_change", "Approved scope change"
    SPONSOR_MOVED_COMMITMENT = "sponsor_moved_commitment", "Sponsor moved the commitment"
    EXTERNAL_DELAY = "external_delay", "External delay"
    ESTIMATE_CORRECTION = "estimate_correction", "Estimate correction"
    TEAM_CHANGE = "team_change", "Team change"
    CALENDAR_CHANGE = "calendar_change", "Calendar change"


class BaselineDecisionQuerySet(models.QuerySet["BaselineDecision"]):
    """Refuses bulk ``update()`` and ``delete()``: the decision trail is evidence.

    A project's hard delete still removes its decisions: the deletion collector
    issues its own SQL through the base manager and never calls
    ``QuerySet.delete()`` or ``Model.delete()`` here (the ``StatusUpdate`` pattern).
    """

    def update(self, **kwargs: Any) -> int:
        raise ImmutableModelError("BaselineDecision rows are append-only.")

    def delete(self) -> tuple[int, dict[str, int]]:
        raise ImmutableModelError("BaselineDecision rows cannot be deleted.")


class BaselineDecision(models.Model):
    """One exit from the changeset: v(n+1) taken, or v(n) kept (ADR-1477 §1).

    Append-only change-control evidence. ``save()`` refuses to update an existing
    row, and ``delete()`` and the queryset's bulk ``update()``/``delete()`` refuse
    outright; no route edits or deletes one. The one way a row leaves is with its
    project, through a hard delete's cascade. Keeping
    the baseline is a recorded decision, not an absence — otherwise "nobody
    looked" and "we looked and chose to live with the variance" are the same row.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project, on_delete=models.CASCADE, related_name="baseline_decisions"
    )
    kind = models.CharField(max_length=8, choices=BaselineDecisionKind.choices)
    # RESTRICT, not PROTECT: a baseline a decision names cannot be deleted on its
    # own (the trail would lose what it points at), but a project hard-delete
    # cascades to both the baseline and the decision, and RESTRICT lets that one
    # collector pass remove them together where PROTECT refuses it outright.
    from_baseline = models.ForeignKey(
        Baseline, on_delete=models.RESTRICT, null=True, blank=True, related_name="+"
    )
    to_baseline = models.ForeignKey(
        Baseline, on_delete=models.RESTRICT, null=True, blank=True, related_name="+"
    )
    # Blank for `kept`: the code applies only to the decision to re-baseline.
    reason_code = models.CharField(
        max_length=32, choices=RebaselineReasonCode.choices, blank=True, default=""
    )
    reason = models.TextField(max_length=500, blank=True, default="")
    note = models.TextField(max_length=500, blank=True, default="")
    commitment_moved = models.BooleanField(default=False)
    decision = models.ForeignKey(
        "ProgramDecision",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="baseline_decisions",
    )
    entry_ids = models.JSONField(default=list)
    finish_at_decision = models.DateField(null=True, blank=True)
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="baseline_decisions",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    objects = BaselineDecisionQuerySet.as_manager()

    class Meta:
        db_table = "projects_baseline_decision"
        ordering = ["-created_at", "-id"]
        indexes = [
            models.Index(fields=["project", "-created_at"], name="baseline_decision_trail_idx"),
        ]

    def __str__(self) -> str:
        return f"BaselineDecision {self.kind} @ {self.project_id}"

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Append-only: the trail is evidence, so an existing row is never rewritten."""
        if not self._state.adding:
            raise ImmutableModelError(f"BaselineDecision {self.pk} is append-only.")
        super().save(*args, **kwargs)

    def delete(self, *args: Any, **kwargs: Any) -> tuple[int, dict[str, int]]:
        raise ImmutableModelError(f"BaselineDecision {self.pk} cannot be deleted.")


# ---------------------------------------------------------------------------
# Risk register
# ---------------------------------------------------------------------------


class RiskStatus(models.TextChoices):
    """Lifecycle states for a project risk."""

    OPEN = "OPEN", "Open"
    MITIGATING = "MITIGATING", "Mitigating"
    RESOLVED = "RESOLVED", "Resolved"
    ACCEPTED = "ACCEPTED", "Accepted"
    CLOSED = "CLOSED", "Closed"


class RiskCategory(models.TextChoices):
    """Standard risk source categories (risk framework, ADR-0043)."""

    TECHNICAL = "TECHNICAL", "Technical"
    EXTERNAL = "EXTERNAL", "External"
    ORGANIZATIONAL = "ORGANIZATIONAL", "Organizational"
    PROJECT_MANAGEMENT = "PROJECT_MANAGEMENT", "Project Management"


class RiskResponse(models.TextChoices):
    """Standard risk response strategies (risk framework, ADR-0043).

    The bare verb forms (ACCEPT, not ACCEPTED) are deliberate to avoid the
    visual collision with RiskStatus.ACCEPTED in serializers, audit logs, and
    UI labels — a risk's status describes its lifecycle, while its response
    describes the chosen handling strategy.
    """

    AVOID = "AVOID", "Avoid"
    MITIGATE = "MITIGATE", "Mitigate"
    TRANSFER = "TRANSFER", "Transfer"
    ACCEPT = "ACCEPT", "Accept"


class Risk(VersionedModel):
    """A project risk with probability × impact severity scoring.

    Severity is computed (probability * impact) rather than stored to avoid
    write-consistency hazards. The RiskSerializer exposes it as a read-only
    field. The viewset annotates it on the queryset so OrderingFilter can sort
    by severity without a round-trip to Python.

    Tasks linked to a risk are advisory — they indicate which tasks are
    affected by or related to this risk. The link is many-to-many and
    optional.
    """

    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="risks",
    )
    short_id = models.CharField(max_length=8, editable=False, blank=True)
    title = models.CharField(max_length=512)
    description = models.TextField(blank=True)
    status = models.CharField(
        max_length=12,
        choices=RiskStatus.choices,
        default=RiskStatus.OPEN,
        db_index=True,
    )
    probability = models.PositiveSmallIntegerField()
    impact = models.PositiveSmallIntegerField()
    category = models.CharField(  # noqa: DJ001 — null distinguishes "unset" from ""
        max_length=20,
        choices=RiskCategory.choices,
        null=True,
        blank=True,
    )
    response = models.CharField(  # noqa: DJ001 — null distinguishes "unset" from ""
        max_length=10,
        choices=RiskResponse.choices,
        null=True,
        blank=True,
    )
    mitigation_due_date = models.DateField(null=True, blank=True)
    trigger = models.TextField(blank=True, default="")
    contingency = models.TextField(blank=True, default="")
    notes = models.TextField(blank=True, default="")
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="owned_risks",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_risks",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    tasks: models.ManyToManyField[Task, RiskTask] = models.ManyToManyField(
        Task,
        through="RiskTask",
        blank=True,
        related_name="risks",
    )
    history = HistoricalRecords(excluded_fields=_HISTORY_EXCLUDED_BASE)

    class Meta:
        db_table = "projects_risk"
        ordering = ["-impact", "-probability", "title"]
        indexes = [
            models.Index(fields=["project", "status"], name="risk_project_status_idx"),
            # Sync delta pull: WHERE project_id = X AND server_version > since (#810).
            models.Index(fields=["project", "server_version"], name="risk_proj_serverver_idx"),
            models.Index(fields=["project", "sync_seq", "id"], name="risk_proj_syncseq_idx"),
            # The register loads project-scoped in the model's default order
            # (-impact, -probability, title). This index covers that ORDER BY so
            # RiskViewSet stops sorting the register in memory past ~register size.
            models.Index(
                fields=["project", "-impact", "-probability", "title"],
                name="risk_project_register_idx",
            ),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=["project", "short_id"],
                name="unique_risk_short_id_per_project",
            ),
        ]

    def __str__(self) -> str:
        return f"[{self.status}] {self.title}"

    def save(self, *args: Any, **kwargs: Any) -> None:
        # Assign short_id on INSERT (first save).
        is_new = not type(self).objects.filter(pk=self.pk).exists() if self.pk else True
        if is_new and not self.short_id:
            self.short_id = _next_risk_short_id(self.project_id)
        # Capture update_fields before super() expands it so we can tell
        # which fields the caller intended to change.
        _update_fields = kwargs.get("update_fields")
        super().save(*args, **kwargs)
        # Suppress "saved" signal when this call is from soft_delete() — the
        # deletion signal is emitted by soft_delete() instead.
        if self.is_deleted:
            return
        _scoring_fields = frozenset(("probability", "impact", "status"))
        if _update_fields is None or not _scoring_fields.isdisjoint(_update_fields):
            from trueppm_api.apps.projects.signals import risk_changed
            from trueppm_api.core.extension_signals import dispatch_extension_signal

            # risk_changed is the OSS extension point for the Enterprise portfolio
            # risk rollup. A raising receiver must not propagate out of and break
            # this OSS write path.
            dispatch_extension_signal(risk_changed, sender=Risk, risk=self, action="saved")

    def soft_delete(self) -> None:
        # VersionedModel.soft_delete() calls self.save(); the save() override
        # above suppresses the "saved" signal when is_deleted is True, so we
        # emit a single "deleted" signal here after the deletion is committed.
        super().soft_delete()
        from trueppm_api.apps.projects.signals import risk_changed
        from trueppm_api.core.extension_signals import dispatch_extension_signal

        # A raising Enterprise risk-rollup receiver must not propagate out of and
        # break this OSS soft-delete write path.
        dispatch_extension_signal(risk_changed, sender=Risk, risk=self, action="deleted")


class RiskTask(models.Model):
    """Explicit through table for the Risk ↔ Task many-to-many relationship.

    Using an explicit through table rather than a hidden auto-generated one
    keeps the schema legible and leaves the door open for attaching metadata
    (e.g. impact direction) to the link in a future migration.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    risk = models.ForeignKey(Risk, on_delete=models.CASCADE)
    task = models.ForeignKey(Task, on_delete=models.CASCADE)

    class Meta:
        db_table = "projects_risk_task"
        constraints = [
            models.UniqueConstraint(fields=["risk", "task"], name="uniq_risk_task_risk_task"),
        ]

    def __str__(self) -> str:
        return f"RiskTask risk={self.risk_id} task={self.task_id}"


class RiskComment(models.Model):
    """Append-only discussion note on a Risk.

    Plain models.Model (not VersionedModel): comments are not synced to mobile
    and immutability makes server_version unnecessary. No HistoricalRecords —
    nothing to diff in an append-only log.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    risk = models.ForeignKey(Risk, on_delete=models.CASCADE, related_name="comments")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="risk_comments",
    )
    message = models.TextField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_riskcomment"
        ordering = ["created_at"]

    def __str__(self) -> str:
        return f"RiskComment({self.risk_id}, by={self.author_id})"


# ---------------------------------------------------------------------------
# Task labels
# ---------------------------------------------------------------------------


class LabelColor(models.TextChoices):
    """Fixed categorical palette for task labels (ADR-0400).

    Color is stored as a stable enum *key*, never a raw ``#RRGGBB`` hex: the
    frontend maps each key to a precomputed, theme-aware ``{light,dark} ×
    {bg,text,border}`` token set verified at WCAG-AA (≥ 4.5:1) in both themes via
    ``labelTokenStyle`` (the ``identityColors`` categorical precedent, rule 208).
    A raw hex cannot carry a theme-aware AA-safe foreground/background pair and
    the design system is semantic-first, so persisting a hue is prohibited.
    """

    SLATE = "slate", "Slate"
    TEAL = "teal", "Teal"
    PURPLE = "purple", "Purple"
    BLUE = "blue", "Blue"
    ROSE = "rose", "Rose"
    AMBER = "amber", "Amber"
    GREEN = "green", "Green"
    CYAN = "cyan", "Cyan"


class Label(VersionedModel):
    """A project-scoped, colored task label (ADR-0400, closes #1089).

    Distinct from ``BacklogItem.tags`` (free-text on program-backlog intake
    items): a label is a first-class, curated, colored catalog entry shared
    across a project's board and schedule. Synced to mobile as its own
    ``VersionedModel`` collection; assignment to a task rides
    ``Task.server_version`` via the ``TaskLabel`` through-table (see the
    reverse ``Task.labels`` accessor), mirroring the ``Risk.tasks`` M2M-as-id-list
    sync pattern rather than syncing the join table independently.
    """

    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="labels",
    )
    name = models.CharField(max_length=50)
    color = models.CharField(
        max_length=16,
        choices=LabelColor.choices,
        default=LabelColor.SLATE,
    )
    # Stable display order for the pill row / legend / settings manager. Added
    # now to avoid the retrofit-and-backfill Visiban left as a noted gap.
    position = models.SmallIntegerField(default=0)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_labels",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    # M2M declared on Label so ``task.labels`` returns Labels in (position, name)
    # order for the pill row; the through row carries no synced version of its own.
    tasks: models.ManyToManyField[Task, TaskLabel] = models.ManyToManyField(
        Task,
        through="TaskLabel",
        blank=True,
        related_name="labels",
    )

    class Meta:
        db_table = "projects_label"
        ordering = ["position", "name"]
        indexes = [
            # Sync delta pull: WHERE project_id = X AND server_version > since.
            models.Index(fields=["project", "server_version"], name="label_proj_serverver_idx"),
            models.Index(fields=["project", "sync_seq", "id"], name="label_proj_syncseq_idx"),
        ]
        constraints = [
            # Conditional on liveness: LabelViewSet.perform_destroy soft-deletes, so an
            # unconditional constraint let a tombstone keep owning its (project, name)
            # slot and re-creating the name 500'd (#3437). A conditional constraint
            # (not tombstone revival) because a label is a catalog entry with no
            # identity beyond its name/color; the old row's TaskLabel history should
            # stay with the old row rather than silently reattach to a new label.
            models.UniqueConstraint(
                fields=["project", "name"],
                condition=Q(is_deleted=False),
                name="uniq_label_name_per_project",
            ),
        ]

    def __str__(self) -> str:
        return f"Label({self.project_id}, {self.name!r})"


class TaskLabel(models.Model):
    """Through table for the Task ↔ Label many-to-many (ADR-0400).

    Plain ``models.Model`` (not ``VersionedModel``): the assignment is not synced
    as its own collection. Attaching/detaching a label bumps ``Task.server_version``
    and the assignment reaches mobile as a flat ``label_ids`` array on the task's
    sync payload — the ``Risk.tasks`` → ``task_ids`` pattern, endorsed for the
    low-cardinality (1–5 labels/task) relation. ``unique(task, label)`` makes the
    attach endpoint idempotent by construction.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(Task, on_delete=models.CASCADE)
    label = models.ForeignKey(Label, on_delete=models.CASCADE)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_task_label"
        constraints = [
            models.UniqueConstraint(fields=["task", "label"], name="uniq_task_label_task_label"),
        ]

    def __str__(self) -> str:
        return f"TaskLabel task={self.task_id} label={self.label_id}"

    @property
    def project_id(self) -> Any:
        # Lets sync watermark + IDOR resolvers reach the owning project via the task.
        return self.task.project_id


# ---------------------------------------------------------------------------
# Board column configuration
# ---------------------------------------------------------------------------


class BoardColumnConfig(models.Model):
    """Per-project Kanban board column configuration.

    Stores an ordered list of column definitions so PMs can rename, reorder,
    or hide the five canonical task status columns (BACKLOG | NOT_STARTED |
    IN_PROGRESS | REVIEW | COMPLETE). The API returns hardcoded defaults when
    no config row exists, so the model is created lazily.

    columns JSON schema (list of objects):
        status:    TaskStatus canonical value (see _CANONICAL_STATUSES in serializers.py)
        label:     display label (max 32 chars)
        visible:   boolean — hidden columns still hold tasks but don't appear on the board
        color:     accent hue as a ``#RRGGBB`` hex string, or null for no tint (#698).
                   Normalized by ``BoardColumnConfigSerializer.validate_color``.
        wip_limit: per-column work-in-progress ceiling as a positive int, or null
                   for no limit (#232). Drives the column-header WIP badge's
                   under/at/over three-band state on the board.
        lanes:     ordered list of named lanes *inside* this column (#2967):
                   ``[{key, label, wip_limit}]``. Empty (the default) means one
                   implicit lane — the board as it rendered before lanes existed.

    Lanes are nested under a column on purpose. The serializer rejects a repeated
    status key, and that rejection is load-bearing: it is what keeps
    ``Task.status`` one of the five canonical values for every downstream reader.
    Hanging the lane list off the column makes a duplicate status *unexpressible*
    by the lane model, so a team can add Review / QA / Blocked as distinct board
    stages without a single consumer of ``status`` having to change.
    """

    project = models.OneToOneField(
        Project,
        on_delete=models.CASCADE,
        related_name="board_column_config",
    )
    columns = models.JSONField(
        default=list,
        help_text="Ordered list of {status, label, visible} objects.",
    )

    class Meta:
        verbose_name = "board column config"
        verbose_name_plural = "board column configs"

    def __str__(self) -> str:
        return f"BoardColumnConfig({self.project_id})"


# ---------------------------------------------------------------------------
# Board saved views (#191)
# ---------------------------------------------------------------------------

# These four are imported by projects.serializers for saved-view config validation;
# CodeQL's py/unused-global-variable does not track cross-module imports (#2067).
_VALID_SORT_KEYS = frozenset(  # codeql[py/unused-global-variable]
    {"priority", "start_date", "percent_complete"}
)
_VALID_EVM_MODES = frozenset({"off", "spi", "cpi", "both"})  # codeql[py/unused-global-variable]
_VALID_PRIORITY_BANDS = frozenset(  # codeql[py/unused-global-variable]
    {"high", "medium", "low", "unranked"}
)
_VALID_DUE_WINDOWS = frozenset({"overdue", "this_week"})  # codeql[py/unused-global-variable]


class BoardSavedView(models.Model):
    """Per-project named view: a filter someone saved on the Board, Grid, Schedule or backlog.

    The name predates ADR-1795, which opened saved views to every filtered project view.
    Stores the filter/sort/display state that a PM has saved so they can
    quickly restore it. Views are project-scoped and visible to all members.
    Only the creator or a Scheduler-role member may rename or delete a view.

    config JSON schema (v4, ADR-1795):
        sort:             "priority" | "start_date" | "percent_complete"
        show_wip:         bool
        show_col_tints:   bool
        evm_mode:         "off" | "spi" | "cpi" | "both"
        show_cost:        bool
        risk_linked_only: bool
        filter_assignees: list[str]   -- resource ids, "me" (whoever is reading), or the
                                         client's "unassigned" sentinel
        filter_priority:  list["high" | "medium" | "low" | "unranked"]
        filter_due:       list["overdue" | "this_week"]
        filter_labels:    list[str]   -- label ids (#2385)
        home_view:        "board" | "grid" | "schedule" | "backlog"  -- where it was saved
        filter_q:         str
        filter_status:    list[TaskStatus]
        filter_governance: list["flow" | "gated" | "hybrid"]
        filter_sprint:    str | None  -- sprint id or "none"
        filter_epic:      str | None
        filter_critical, filter_blocked, filter_leaf: bool
        filter_readiness: list["idea" | "refine" | "ready"]  -- Product backlog only
        filter_unestimated: bool                             -- Product backlog only

    The four ``filter_*`` keys (#1918, #2385) mirror the board filter-bar facets
    (issue 1091, ADR-0199, ADR-0400) so a saved view carries its filter state
    instead of leaving it stranded in the URL/localStorage. They are opaque
    filter *criteria*, not access grants: an assignee or label id that is not a
    current project member/label is a harmless no-op match, never a permission
    escalation, so ``validate_config`` checks shape/membership-in-enum only and
    does not cross-reference project membership or the label catalog. Keeping a
    dangling label id is deliberate — it is what lets the client tell "this view
    filtered on a label that was deleted" apart from "this view had no label
    filter", instead of the config being silently rewritten (#2385).

    schema_version tracks the shape of ``config`` (ADR-0086 / ADR-0204). On read,
    ``BoardSavedViewSerializer`` runs the payload through the forward-migration
    registry (``schema_migrations.migrate_payload``) keyed on this column, so a
    stale payload is upgraded to the current shape before any client sees it.
    Rows created before this field existed are backfilled to ``schema_version=1``
    by the migration default; they already passed through ``validate_config`` on
    their last write, so they were at the (then-current) 6-key shape and the v0
    chain is a no-op for them. The ``v0`` path is defensive — reserved for
    payloads that never went through ``validate_config`` (e.g. externally
    imported state).

    #1918 bumped the surface to schema_version=2 (registered in
    ``schema_migrations.py``) to add the three ``filter_*`` keys. This field's
    Python-level ``default=1`` is deliberately left unchanged rather than
    migrated to 2: per the schema_migrations module contract ("writes always
    emit the current version"), the view layer (``BoardSavedViewListView.post``
    / ``BoardSavedViewDetailView.patch``) stamps ``schema_version`` explicitly
    from ``schema_migrations.current_version()`` on every write, the same way
    it already stamps ``server_version`` explicitly rather than trusting a
    model default. That keeps a schema-version bump a pure Python/data change
    with **no migration** — the JSONField has no declared shape for Django to
    track, and the IntegerField's Python-only default (no ``db_default``) never
    reaches the database schema either way.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="board_saved_views",
    )
    name = models.CharField(max_length=64)
    config = models.JSONField()
    schema_version = models.IntegerField(
        default=1,
        help_text="Config shape version; upgraded on read via the migration registry (ADR-0086).",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="+",
    )
    server_version = models.BigIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["name"]
        constraints = [
            models.UniqueConstraint(
                fields=["project", "name"],
                name="unique_board_saved_view_name",
            )
        ]
        verbose_name = "board saved view"
        verbose_name_plural = "board saved views"

    def __str__(self) -> str:
        return f"BoardSavedView({self.project_id}, {self.name!r})"


# ---------------------------------------------------------------------------
# Public read-only share links (#283, ADR-0245)
# ---------------------------------------------------------------------------


class ShareContentKind(models.TextChoices):
    """What a :class:`ShareLink` exposes.

    ``BOARD`` shipped in 0.4 (#283); ``SCHEDULE`` (#1486) extends this same model
    rather than adding a second table — the endpoint, throttle, kill switch, and
    web shell are all shared. The discriminator is validated at the public
    endpoint (``resolve_share_link`` filters on ``content_kind``) so a board token
    can never resolve a schedule view or vice-versa.
    """

    BOARD = "board", "Board"
    SCHEDULE = "schedule", "Schedule"
    # #4803: one posted StatusUpdate's frozen snapshot. The link is bound to that
    # update (``ShareLink.status_update``), never to "the latest".
    STATUS_UPDATE = "status_update", "Status update"


class ShareLink(models.Model):
    """A public, read-only, revocable link to a single project's board (ADR-0245).

    Plain ``models.Model`` (not :class:`VersionedModel`): a share link is a
    server-side credential/config, never part of the mobile offline delta —
    matching :class:`ApiToken`, ``WorkspaceInvite``, and ``ProjectExportJob``.

    The raw token is shown exactly once at creation, then only its SHA-256
    ``token_hash`` (unique-indexed) lives here, so a database leak cannot be
    replayed into board access. Lookup is O(1) on the hash. ``token_prefix``
    carries the first 12 urlsafe chars for non-revealing display in the
    management list.

    Revocation is a soft-delete (``revoked_at``) so the row — and its
    ``created_by`` plus access-metering attribution — survives for the operator.
    Assignee identity is exposed ONLY when ``show_assignees`` is explicitly
    enabled; the default is off so publishing a board never leaks who is working
    on what without a deliberate opt-in (the Morgan/Priya VoC boundary).

    ``show_milestone_dates`` is the mirror-image reveal control for schedule links
    and defaults **on** — milestones are the headline an external audience wants,
    so the #1486 design made them visible by default and the opt-*out* exists for
    the narrower vendor/client case where committed dates must stay internal. The
    True default is load-bearing: it keeps every link minted before this field
    existed exposing exactly what it exposed before. It applies to SCHEDULE links
    only — the board projection publishes milestone cards with their due dates and
    ignores this flag, so ``ShareLinkCreateSerializer`` normalizes it back to True
    on any non-schedule kind rather than storing a guarantee nothing enforces.

    Scope limit, stated so nobody over-reads the guarantee: hiding milestones
    removes their rows and any dependency edge that touched them, but the
    surviving rows still carry ``wbs_path`` and the CPM dates they were given with
    the milestone in the graph — so a gap in the numbering, plus a successor that
    starts when the hidden gate said it must, bounds the withheld date. This is the
    same inference the backlog exclusion has always allowed, and closing it would
    mean falsifying the schedule. The control withholds the dates; it is not an
    anti-inference guarantee.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="share_links",
    )
    content_kind = models.CharField(
        max_length=16,
        choices=ShareContentKind.choices,
        default=ShareContentKind.BOARD,
        help_text="What the link exposes — 'board' (#283) or 'schedule' (#1486).",
    )
    token_prefix = models.CharField(
        max_length=12,
        db_index=True,
        help_text="First 12 chars of the raw token, for non-revealing display.",
    )
    token_hash = models.CharField(
        max_length=64,
        unique=True,
        help_text="SHA-256 hex digest of the raw token. The raw token is never stored.",
    )
    label = models.CharField(
        max_length=120,
        blank=True,
        help_text="Optional human label, e.g. 'Client review board'.",
    )
    show_assignees = models.BooleanField(
        default=False,
        help_text="When false (default), assignee names are omitted from the public "
        "view so no individual is exposed without an explicit opt-in.",
    )
    show_milestone_dates = models.BooleanField(
        default=True,
        help_text="Schedule links only. When false, milestone rows (and their dated "
        "diamonds) are omitted from the public schedule. Defaults true — milestones "
        "are the headline an external audience wants.",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="Optional auto-expiry (#1486). Null = never expires. Once past, the "
        "public endpoint returns 410 (gone) exactly like a revoked link.",
    )
    revoked_at = models.DateTimeField(
        null=True,
        blank=True,
        db_index=True,
        help_text="Set when an Admin revokes the link. Non-null = inactive.",
    )
    revoked_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    access_count = models.PositiveIntegerField(
        default=0,
        help_text="Successful public views; incremented atomically per hit.",
    )
    last_accessed_at = models.DateTimeField(null=True, blank=True)
    # Status-update links only (#4803). The link is bound to ONE posted update, so it
    # can never return data newer than that update's frozen snapshot. Null on every
    # board and schedule link.
    status_update = models.ForeignKey(
        "projects.StatusUpdate",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="share_links",
    )
    show_risks = models.BooleanField(
        default=False,
        help_text="Status-update links only. When false (default), the snapshot's top "
        "risks are withheld; risk titles are internal.",
    )
    show_decisions = models.BooleanField(
        default=False,
        help_text="Status-update links only. When false (default), the snapshot's open "
        "decisions are withheld; decision titles are internal.",
    )
    # ``db_default`` keeps a previous-image pod's INSERT valid mid-rollout.
    show_phases = models.BooleanField(
        default=False,
        db_default=False,
        help_text="Status-update links only. When false (default), the snapshot's "
        "phases are withheld: their names, plan and commitment dates, and slip.",
    )
    # Status-update links only (#4810). The project's cost totals, frozen when the link was
    # made, or null when the link carries none. They live here and not in
    # ``StatusUpdate.snapshot`` because every project member reads that snapshot, while cost
    # is project Admin+ (ADR-1324 §4). Never served directly: read it through
    # ``share_services.published_cost``, which re-checks the project's setting.
    cost_snapshot = models.JSONField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "projects_sharelink"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["project", "revoked_at"]),
        ]

    def __str__(self) -> str:
        return f"ShareLink({self.project_id}, {self.content_kind}, {self.token_prefix}…)"

    @property
    def is_expired(self) -> bool:
        """Whether an expiry was set and has passed (#1486)."""
        return self.expires_at is not None and self.expires_at <= timezone.now()

    @property
    def is_active(self) -> bool:
        """Whether the link still resolves (neither soft-revoked nor expired).

        Backward-compatible with #283: a link with no ``expires_at`` is active iff
        it is not revoked, exactly as before.
        """
        return self.revoked_at is None and not self.is_expired


# ---------------------------------------------------------------------------
# Project status update (#4803)
# ---------------------------------------------------------------------------


class StatusUpdateRag(models.TextChoices):
    """The project manager's own call on the update. Distinct from computed health."""

    GREEN = "green", "Green"
    AMBER = "amber", "Amber"
    RED = "red", "Red"


class StatusUpdateImmutableError(Exception):
    """Raised on any attempt to change or delete a posted :class:`StatusUpdate`."""


class StatusUpdateQuerySet(models.QuerySet["StatusUpdate"]):
    """Refuses bulk ``update()`` and ``delete()`` so no service path can rewrite history.

    A project's hard delete still removes its updates: the deletion collector issues
    its own SQL and never calls ``QuerySet.delete()`` on this manager.
    """

    def update(self, **kwargs: Any) -> int:
        raise StatusUpdateImmutableError("Status updates are immutable; post a new one.")

    def delete(self) -> tuple[int, dict[str, int]]:
        raise StatusUpdateImmutableError("Status updates are immutable; post a new one.")


class StatusUpdate(models.Model):
    """One posted project status update: the PM's call plus a server-frozen snapshot.

    Immutable by construction. A correction is a new update with the next ``seq``;
    there is no PATCH or DELETE route, ``save()`` refuses an existing row, and the
    queryset refuses bulk writes. The snapshot is a JSON document built by
    ``status_update_services.build_snapshot`` at ``posted_at`` and never recomputed on
    read; ``snapshot_sha256`` is the SHA-256 of the canonical JSON of every served
    field (project, seq, rag, narrative, author, posted_at, computed_health and the
    snapshot; ``status_update_services.record_sha256``), checked on every read so a
    row altered outside the ORM is reported rather than served. The column keeps its
    name; what it digests is the whole row a reader sees, not the snapshot alone. The
    one sanctioned rewrite is the digest itself, re-sealed with no author just before
    the author's account is deleted (``reseal_for_deleted_author``), so the
    ``SET_NULL`` that follows leaves a row that still verifies.

    Plain ``models.Model`` (not ``VersionedModel``): a posted update never changes,
    so there is no version to bump and nothing for the offline delta to reconcile.
    The row itself is the audit record of the post (author, time, call, hash).

    ``computed_health`` is the engine's health band at post time (ADR-1464, the
    PM's ``Project.health`` override deliberately ignored), stored beside ``rag`` so
    a reader can see where the PM's call and the plan disagreed.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="status_updates",
    )
    seq = models.PositiveIntegerField(
        help_text="1-based sequence number within the project, allocated under a lock."
    )
    rag = models.CharField(max_length=8, choices=StatusUpdateRag.choices)
    narrative = models.CharField(max_length=600, blank=True, default="")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    posted_at = models.DateTimeField(default=timezone.now)
    computed_health = models.CharField(
        max_length=16,
        help_text=(
            "Derived health band at post time: on_track, at_risk, critical or not_computable."
        ),
    )
    snapshot = models.JSONField(default=dict)
    snapshot_sha256 = models.CharField(max_length=64)

    objects = StatusUpdateQuerySet.as_manager()

    class Meta:
        db_table = "projects_statusupdate"
        ordering = ["-seq"]
        constraints = [
            models.UniqueConstraint(
                fields=["project", "seq"], name="projects_statusupdate_project_seq_uniq"
            ),
        ]

    def __str__(self) -> str:
        return f"StatusUpdate({self.project_id}, #{self.seq}, {self.rag})"

    def save(self, *args: Any, **kwargs: Any) -> None:
        if not self._state.adding:
            raise StatusUpdateImmutableError("Status updates are immutable; post a new one.")
        super().save(*args, **kwargs)

    def delete(self, *args: Any, **kwargs: Any) -> tuple[int, dict[str, int]]:
        raise StatusUpdateImmutableError("Status updates are immutable; post a new one.")


# ---------------------------------------------------------------------------
# Sprint (ADR-0037)
# ---------------------------------------------------------------------------


class SprintState(models.TextChoices):
    """Lifecycle state of a sprint.

    PLANNED   — sprint exists with goal/dates; no commitment snapshot yet.
    ACTIVE    — sprint is in progress; committed_* are snapshotted on entry.
    COMPLETED — sprint has closed; completed_* and velocity are frozen.
    CANCELLED — sprint was abandoned (PLANNED → only) or hard-closed (admin).
    """

    PLANNED = "PLANNED", "Planned"
    ACTIVE = "ACTIVE", "Active"
    COMPLETED = "COMPLETED", "Completed"
    CANCELLED = "CANCELLED", "Cancelled"


class SprintGoalOutcome(models.TextChoices):
    """Verdict on whether a sprint met its goal (#983), set at close.

    Defaulted at close from completion_ratio_points (>=0.8 MET / >=0.5 PARTIAL /
    else MISSED) and overridable by SCHEDULER+ — it is a team judgement, not a
    pure math result, so the override stands above the derived default. Null when
    no commitment baseline exists (teams that don't size in points).
    """

    MET = "MET", "Met"
    PARTIAL = "PARTIAL", "Partially met"
    MISSED = "MISSED", "Missed"


class Sprint(VersionedModel):
    """A time-boxed iteration container for tasks (ADR-0037).

    Project-scoped; a task can be in at most one sprint at a time. Velocity is
    snapshotted on close into ``completed_points`` / ``completed_task_count``;
    these survive the 90-day HistoricalTask retention so sprints older than
    that still report velocity. Burndown points are written to
    ``SprintBurnSnapshot``.
    """

    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="sprints")
    short_id = models.CharField(max_length=8, editable=False, blank=True)
    name = models.CharField(max_length=255)
    goal = models.TextField(blank=True, default="")
    notes = models.TextField(blank=True, default="")
    start_date = models.DateField()
    finish_date = models.DateField()
    state = models.CharField(
        max_length=12,
        choices=SprintState.choices,
        default=SprintState.PLANNED,
        db_index=True,
    )
    target_milestone = models.ForeignKey(
        Task,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="targeting_sprints",
        help_text="Optional milestone task this sprint progresses toward.",
    )
    # ADR-0106 §1 — binding provenance. The FK above is the single binding
    # edge; these three record WHO promoted, WHEN, and the committed-points
    # baseline AT PROMOTE TIME. The baseline is what drift is measured against
    # (binding_drifted = snapshot != current committed points), so a later
    # scope change lights a "scope changed since this milestone was bound"
    # caveat rather than silently moving the bound forecast underneath the PM.
    # The FK + these fields are immutable except through the promote/unbind
    # endpoints — that is the structural answer to "is the binding trustworthy?"
    # All three are NULL whenever target_milestone is NULL (unbound).
    milestone_bound_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    milestone_bound_at = models.DateTimeField(null=True, blank=True)
    binding_committed_snapshot = models.PositiveIntegerField(null=True, blank=True)
    # Planning target — what the team thinks they can take on at planning
    # time, set pre-activation by SCHEDULER+ and revisable mid-sprint as
    # people join/leave or take PTO (ADR-0073). Distinct from
    # committed_points (the immutable snapshot of what the backlog actually
    # held at activation) and from services.capacity_summary (which is
    # resource-allocation-based in hours). Null = "no points-based
    # planning target set" — the correct sentinel for teams that don't
    # size in points and for sprints created before ADR-0073.
    capacity_points = models.PositiveIntegerField(null=True, blank=True)
    # Optional WIP-overload threshold for the active sprint (#546). The
    # SprintPanel header surfaces "WIP {in-progress count}/{wip_limit}"
    # and flips to an at-risk color once the in-progress count exceeds it. This
    # is the cheap per-sprint signal, NOT a flow engine — per-column WIP limits
    # (BoardColumnConfig.wip_limit) and Kanban delivery_mode (#410) are separate.
    # Null = no limit set (chip suppressed). Editable on PLANNED + ACTIVE,
    # locked on COMPLETED + CANCELLED, SCHEDULER+ writes only — same field-level
    # gate as capacity_points (ADR-0073 sovereignty rule).
    wip_limit = models.PositiveIntegerField(null=True, blank=True)
    # Goal verdict (#983) — defaulted at close from completion_ratio_points and
    # overridable by SCHEDULER+ (the team's call beats the derived default). NOT
    # locked on COMPLETED like the planning knobs above: it is the *post-close*
    # judgement and stays editable. Null = no verdict (no commitment baseline, or
    # not yet closed).
    goal_outcome = models.CharField(  # noqa: DJ001 — null distinguishes "no verdict" from ""
        max_length=12,
        choices=SprintGoalOutcome.choices,
        null=True,
        blank=True,
    )
    # Team-owned escape hatch (ADR-0113): keep a setup/ramp-up sprint (a "Sprint 0")
    # out of the velocity average/band and the ADR-0106 milestone forecast, so its low
    # throughput does not contaminate the baseline. Editable in EVERY state — including
    # COMPLETED — because teams usually realise the contamination retrospectively; it only
    # filters which sprints `velocity_eligible_sprints()` selects and never mutates the
    # committed_*/completed_* snapshots. Change provenance is captured for free by the
    # HistoricalRecords audit trail below (who/when/old→new).
    exclude_from_velocity = models.BooleanField(default=False)
    # Snapshotted on activation; never recomputed.  Stored values survive
    # HistoricalTask retention pruning (90-day cap).
    committed_points = models.PositiveIntegerField(null=True, blank=True)
    committed_task_count = models.PositiveIntegerField(null=True, blank=True)
    # Snapshotted on close; reflects tasks that completed within the sprint
    # window — carry-over does NOT inflate completed_*.
    completed_points = models.PositiveIntegerField(null=True, blank=True)
    completed_task_count = models.PositiveIntegerField(null=True, blank=True)
    activated_at = models.DateTimeField(null=True, blank=True)
    closed_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="created_sprints",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    history = HistoricalRecords(excluded_fields=_HISTORY_EXCLUDED_BASE)

    class Meta:
        db_table = "projects_sprint"
        ordering = ["start_date", "name"]
        constraints = [
            models.UniqueConstraint(
                fields=["project", "short_id"],
                name="unique_sprint_short_id_per_project",
            ),
            models.CheckConstraint(
                condition=Q(finish_date__gt=F("start_date")),
                name="sprint_finish_after_start",
            ),
        ]
        indexes = [
            models.Index(fields=["project", "state"], name="sprint_project_state_idx"),
            models.Index(fields=["project", "start_date"], name="sprint_project_start_idx"),
            # SprintViewSet exposes `finish_date` as an ordering field; without
            # this the project-scoped finish-date sort is an in-memory pass.
            models.Index(fields=["project", "finish_date"], name="sprint_project_finish_idx"),
            # Sync delta pull: WHERE project_id = X AND server_version > since (#810).
            models.Index(fields=["project", "server_version"], name="sprint_proj_serverver_idx"),
            models.Index(fields=["project", "sync_seq", "id"], name="sprint_proj_syncseq_idx"),
            # Velocity rollup scan (ADR-0113): velocity_eligible_sprints() filters
            # WHERE project_id = X AND exclude_from_velocity = false AND state = 'COMPLETED'
            # ORDER BY closed_at DESC. The leading equality columns (project,
            # exclude_from_velocity, state) let PG seek straight to the eligible
            # set, and the trailing closed_at supplies the sort order so the
            # newest-first window slice needs no separate sort step.
            models.Index(
                fields=["project", "exclude_from_velocity", "state", "-closed_at"],
                name="ix_sprint_velocity",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.project_id}/SP-{self.short_id}: {self.name}"

    def save(self, *args: Any, **kwargs: Any) -> None:
        # Assign short_id on INSERT, sharing the per-project sequence with
        # Task and Risk so a single short_id never refers to two entities.
        is_new = not type(self).objects.filter(pk=self.pk).exists() if self.pk else True
        if is_new and not self.short_id:
            self.short_id = _next_short_id(self.project_id)
        super().save(*args, **kwargs)


class SprintBurnSnapshot(models.Model):
    """Daily burndown row for a sprint (ADR-0037 Q4).

    One row per (sprint, snapshot_date). The unique constraint makes
    real-time UPSERTs from the task_status_changed signal naturally idempotent
    — concurrent writes converge on a single row per day. Ideal-line is
    computed client-side from sprint.committed_points and the date range, so
    the server returns only actual values.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sprint = models.ForeignKey(Sprint, on_delete=models.CASCADE, related_name="burn_snapshots")
    snapshot_date = models.DateField()
    remaining_points = models.PositiveIntegerField()
    remaining_task_count = models.PositiveIntegerField()
    completed_points = models.PositiveIntegerField()
    completed_task_count = models.PositiveIntegerField()
    # Signed: positive = scope added during sprint, negative = scope removed.
    # Mid-sprint scope churn is signal, not noise — the chart shows it.
    scope_change_points = models.IntegerField(default=0)
    scope_change_task_count = models.IntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_sprintburnsnapshot"
        ordering = ["sprint_id", "snapshot_date"]
        constraints = [
            models.UniqueConstraint(
                fields=["sprint", "snapshot_date"],
                name="unique_sprint_snapshot_per_day",
            ),
        ]
        indexes = [
            models.Index(fields=["sprint", "snapshot_date"], name="sprint_burn_lookup_idx"),
        ]

    def __str__(self) -> str:
        return f"BurnSnapshot({self.sprint_id} @ {self.snapshot_date})"


class SlipConflictResolution(models.TextChoices):
    """Lifecycle state of a :class:`CrossProjectSlipConflict` (ADR-0120 D4)."""

    UNRESOLVED = "unresolved", "Unresolved"
    # The program pass re-ran and the task no longer slips past its sprint
    # (moved out, sprint extended, edge rejected, or float absorbed the push).
    # Kept for audit; excluded from the open-conflict badge.
    AUTO_RESOLVED = "auto_resolved", "Auto-resolved"


class CrossProjectSlipConflict(models.Model):
    """A committed sprint task pushed past its boundary by a cross-project edge (ADR-0120 D4).

    The sprint-boundary firewall. The program-scoped CPM pass (ADR-0120 D3)
    computes honest dates — it never freezes them — so when an accepted
    cross-project dependency pushes a task in an ACTIVE sprint past its
    ``sprint.finish_date``, this row records the conflict for the **downstream**
    team to acknowledge. Acknowledgment is an audit act ("seen, handling it"),
    never a schedule mutation: the ripple can never alter ``Sprint`` dates,
    task↔sprint membership, status, points, or any commitment math. The team
    resolves it through their own surfaces (move the task, extend the sprint,
    accept the risk). No actor outside the downstream project may acknowledge —
    management-inert, ADR-0102 §3.

    Plain ``models.Model`` (not ``VersionedModel``) — server-generated,
    online-read, not on the mobile sync surface; mirrors ``SprintBurnSnapshot``.

    Idempotent under re-run: the unique ``(sprint, task)`` key means each program
    pass *upserts* one row per slipping task rather than duplicating. The
    attributed ``dependency`` (the tightest-constraining cross edge, chosen
    deterministically) is metadata, **not** part of the key — so a re-run that
    attributes a different edge updates the row in place instead of spawning a
    second one.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sprint = models.ForeignKey(Sprint, on_delete=models.CASCADE, related_name="slip_conflicts")
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="slip_conflicts")
    # The cross-project edge attributed as the tightest constraint pushing the
    # task past its sprint. SET_NULL so deleting the edge does not destroy the
    # audit row — the next program pass auto-resolves it instead.
    dependency = models.ForeignKey(
        "projects.Dependency",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="slip_conflicts",
    )
    # The program-true early_finish the task was pushed to. Strictly greater than
    # the sprint's (inclusive) finish_date while the row is UNRESOLVED.
    pushed_to = models.DateField()
    detected_at = models.DateTimeField(auto_now_add=True)
    # Bumped each time an already-acknowledged conflict slips *further* (pushed_to
    # increases): the acknowledgment is cleared and the badge re-lights so the SM
    # sees the conflict came back worse rather than a silent date change.
    re_slip_count = models.PositiveIntegerField(default=0)
    resolution = models.CharField(
        max_length=16,
        choices=SlipConflictResolution.choices,
        default=SlipConflictResolution.UNRESOLVED,
    )
    resolved_at = models.DateTimeField(null=True, blank=True)
    # SET_NULL + related_name="+": acknowledgment attribution is optional audit
    # metadata; deleting the actor's account never cascades away the conflict.
    acknowledged_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    acknowledged_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_crossprojectslipconflict"
        ordering = ["-detected_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["sprint", "task"],
                name="unique_slip_conflict_per_sprint_task",
            ),
        ]
        indexes = [
            # The open-conflict badge / acknowledge queue: unresolved + unacked.
            models.Index(
                fields=["resolution", "acknowledged_at"],
                name="slip_conflict_open_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"SlipConflict(sprint={self.sprint_id}, task={self.task_id})"

    @property
    def project_id(self) -> object:
        """Expose the downstream project so ``_get_project_id_from_obj`` resolves it.

        The conflict has no direct Project FK; the threatened sprint's task is in
        the downstream project, which is the project whose scope-manager facet
        gates acknowledgment (ADR-0120 D4 / ADR-0102 §3). Mirrors the same pattern
        on ``VelocitySuggestion``.
        """
        return self.task.project_id

    @property
    def is_open(self) -> bool:
        """True when unresolved and not yet acknowledged — what the badge counts."""
        return self.resolution == SlipConflictResolution.UNRESOLVED and self.acknowledged_at is None


class SprintTaskDisposition(models.TextChoices):
    """What happened to a task that was a member of a sprint at its close (#982)."""

    COMPLETED = "completed", "Completed in sprint"
    CARRIED = "carried", "Carried to another sprint"
    DROPPED = "dropped", "Dropped (not carried forward)"


class SprintTaskOutcome(models.Model):
    """Per-task membership-at-close snapshot for sprint review (ADR-0176, #982).

    One immutable row per task that was linked to the sprint at the instant it
    closed — written inside the close transaction *before* ``apply_carry_over``
    reassigns the task ``sprint`` FK. Without it, the "what didn't ship" set is
    destroyed at close: carried-over tasks move to the next sprint, dropped tasks
    move to the backlog, and the only trace is ``HistoricalTask`` for 90 days.

    The one exception to immutability: inside the close transaction, before commit,
    a carry that ``apply_carry_over`` blocks on an ADR-0101 guardrail (#5401) flips
    that row from ``carried`` to ``dropped``, so committed rows always match where
    each task actually landed.

    Denormalized (``task_short_id`` / ``task_title`` / ``story_points`` /
    ``final_status``) so the review survives the FK move, the 90-day history
    window, and even a later hard-delete of the task (``task`` FK is SET_NULL).
    Append-only audit — like ``SprintBurnSnapshot`` it is unsynced and carries no
    ``server_version`` (immutability makes it unnecessary; review is an online
    read via the ``/outcome/`` endpoint, not an offline-synced row).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sprint = models.ForeignKey(Sprint, on_delete=models.CASCADE, related_name="task_outcomes")
    task = models.ForeignKey(
        Task,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="sprint_outcomes",
    )
    # Denormalized task identity — retained even if the task is later deleted.
    task_short_id = models.CharField(max_length=12)
    task_title = models.CharField(max_length=512)
    story_points = models.PositiveSmallIntegerField(null=True, blank=True)
    final_status = models.CharField(max_length=20, choices=TaskStatus.choices)
    disposition = models.CharField(max_length=12, choices=SprintTaskDisposition.choices)
    # For CARRIED rows: the sprint the task moved to. SET_NULL so deleting the
    # destination sprint doesn't cascade away this audit row.
    next_sprint = models.ForeignKey(
        Sprint,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    # ADR-0102 sprint_pending at close — distinguishes committed work that didn't
    # ship from uncommitted injected work that didn't ship.
    was_pending = models.BooleanField(default=False)
    # True when written by the optional backfill command (best-effort from
    # HistoricalTask), False for rows captured live at close (ADR-0176 §4).
    backfilled = models.BooleanField(default=False)
    # Review-time curation (ADR-0118, #924): whether the team will walk
    # stakeholders through this story in the Sprint Review demo. The close-snapshot
    # fields above are immutable; this one flag is deliberately mutable post-close
    # (curation happens *at* the review). Toggled team-owned (Member+) via the
    # toggle-demo endpoint; not synced (this model has no server_version — the
    # review is an online read, propagated by the board broadcast + refetch).
    demo_ready = models.BooleanField(default=False)
    # Review-time curation (ADR-0118 amend, #1130): the order the team will walk
    # stakeholders through the demo (dense 1..N within demo-flagged rows; 0 = unset)
    # and a free-text presenter name per story. Mutable post-close like demo_ready —
    # curation happens *at* the review; the close-snapshot fields above stay immutable.
    demo_order = models.PositiveIntegerField(default=0)
    presenter = models.CharField(max_length=120, blank=True, default="")
    # Contributor note left at review on a criteria-incomplete / criteria-not-set
    # story (#1131) — optional, "visible to reviewers", never required (Priya's
    # no-required-data-entry constraint). Mutable post-close.
    review_note = models.CharField(max_length=200, blank=True, default="")
    # One-tap carry-forward (#1132): the backlog Task created from this not-shipped
    # story, so the action is idempotent (a second tap is a no-op) and the UI can
    # show a flagged state. SET_NULL so deleting the backlog item doesn't cascade
    # away this audit row.
    flagged_to_backlog_task = models.ForeignKey(
        Task,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_sprinttaskoutcome"
        ordering = ["sprint_id", "task_short_id"]
        constraints = [
            models.UniqueConstraint(
                fields=["sprint", "task"],
                name="uniq_sprint_task_outcome",
            ),
        ]
        indexes = [
            models.Index(fields=["sprint", "disposition"], name="sprint_outcome_disp_idx"),
        ]

    def __str__(self) -> str:
        return f"SprintTaskOutcome({self.sprint_id} {self.task_short_id} {self.disposition})"

    @property
    def project_id(self) -> Any:
        """Project PK via sprint, so RBAC's ``_get_project_id_from_obj`` resolves
        object-level permission on the flat /sprint-task-outcomes/ route (ADR-0118)."""
        return self.sprint.project_id


class ConfigNoticeRequestStatus(models.TextChoices):
    """Lifecycle of a config-change notice outbox row (ADR-1174)."""

    PENDING = "pending", "Pending"
    DISPATCHED = "dispatched", "Dispatched"
    RUNNING = "running", "Running"
    DONE = "done", "Done"
    DEAD = "dead", "Dead"


class ConfigNoticeRequest(models.Model):
    """Transactional outbox for one config-change notice (#3009, ADR-1174).

    ``config_notice`` writes the row in the same transaction as the board or surface
    write it describes, so the notice commits or rolls back with that write. An
    on-commit callback dispatches ``projects.emit_config_notice``; if the broker is
    down the row stays PENDING and ``drain_config_notice_requests`` sends it. The
    worker claims the row with a conditional UPDATE before emitting, which is what
    lets a drain re-dispatch race the on-commit dispatch and still send once.

    ``kind`` is ``"board"`` or ``"surface"`` — the values of
    ``config_notice.KIND_BOARD`` / ``KIND_SURFACE``. ``payload`` carries everything
    the emit needs, resolved at enqueue time. There is deliberately no project FK:
    one surface row spans up to ``MAX_BULK_TARGETS`` projects, and a row must still
    drain after its project is deleted — the emit then simply finds no recipients.

    Does NOT inherit VersionedModel — not synced to mobile clients.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    kind = models.CharField(max_length=8)
    payload = models.JSONField()
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    status = models.CharField(
        max_length=12,
        choices=ConfigNoticeRequestStatus.choices,
        default=ConfigNoticeRequestStatus.PENDING,
    )
    attempt_count = models.PositiveIntegerField(default=0)
    celery_task_id = models.CharField(max_length=255, blank=True, default="")
    requested_at = models.DateTimeField(auto_now_add=True)
    claimed_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["requested_at"]
        indexes = [
            models.Index(fields=["status", "requested_at"], name="config_notice_status_idx"),
            # Serves the drain's lost-row recovery, which ranges on claimed_at.
            models.Index(fields=["status", "claimed_at"], name="config_notice_recovery_idx"),
        ]

    def __str__(self) -> str:
        return f"ConfigNoticeRequest({self.kind}, {self.status})"


class ProjectCascadeRequestStatus(models.TextChoices):
    """Lifecycle of a project soft-delete cascade outbox row (#1602)."""

    PENDING = "pending", "Pending"
    DISPATCHED = "dispatched", "Dispatched"
    DONE = "done", "Done"


class ProjectCascadeRequest(models.Model):
    """Transactional outbox for a soft-deleted project's child cascade (#1602).

    ``soft_delete_project`` writes the row in the same transaction as the project
    tombstone and dispatches ``cascade_project_soft_delete`` on commit. If the
    broker is down at that instant the row stays PENDING and
    ``drain_project_cascade_requests`` dispatches it, so a project that reads as
    gone cannot keep live children for want of one broker round-trip (#1111).
    The cascade task is idempotent, so a drain re-dispatch racing the on-commit
    one is harmless; the task marks the row DONE when the cascade completes.

    The FK cascades on hard delete: a purged project needs no further cascade.

    Does NOT inherit VersionedModel — not synced to mobile clients.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        "projects.Project", on_delete=models.CASCADE, related_name="cascade_requests"
    )
    status = models.CharField(
        max_length=12,
        choices=ProjectCascadeRequestStatus.choices,
        default=ProjectCascadeRequestStatus.PENDING,
    )
    attempt_count = models.PositiveIntegerField(default=0)
    requested_at = models.DateTimeField(auto_now_add=True)
    dispatched_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["requested_at"]
        indexes = [
            # Serves the drain's pending sweep and its stuck-dispatched recovery
            # (status equality + range on requested_at / dispatched_at).
            models.Index(fields=["status", "requested_at"], name="proj_cascade_status_idx"),
            models.Index(fields=["status", "dispatched_at"], name="proj_cascade_recovery_idx"),
        ]

    def __str__(self) -> str:
        return f"ProjectCascadeRequest({self.project_id}, {self.status})"


class SprintCloseRequestStatus(models.TextChoices):
    """Lifecycle of a transactional outbox row for sprint close (ADR-0037)."""

    PENDING = "pending", "Pending"
    IN_FLIGHT = "in_flight", "In Flight"
    COMPLETED = "completed", "Completed"
    FAILED = "failed", "Failed"


class SprintCloseRequestFailureReason(models.TextChoices):
    """Why a sprint close failed, as a server fact rather than prose (#2894).

    ``error_message`` carries a raw ``str(exc)`` and is therefore Admin-gated, but
    two of the three failure writers record a deterministic, non-sensitive
    structural cause the server already knows. Classifying them here means every
    reader — including an agent asking why a sprint is still open — gets the
    reason without the operational detail, instead of a verdict with no
    derivation. Derived state must not be reconstructed by matching on the
    message text: that couples every reader to prose nobody treats as an API.
    """

    CANCELLED = "cancelled", "Sprint was cancelled before the close completed"
    NOT_CLOSABLE = "not_closable", "Sprint state is not closable"
    STALLED = "stalled", "Stopped responding on every attempt and was abandoned"
    ERROR = "error", "Raised an exception (detail in error_message)"


class SprintCloseRequest(models.Model):
    """Transactional outbox record for sprint close operations (ADR-0037).

    Sprint close is async: the API endpoint inserts one of these rows in the
    same DB transaction as the state transition to ``ACTIVE→`` and returns
    202 Accepted.  A Celery Beat drain (``drain_sprint_close_requests``) picks
    up PENDING rows every 30 seconds, applies the close transition with
    ``select_for_update``, and on success enqueues a ScheduleRequest with
    ``reason=SPRINT_CLOSED`` for downstream CPM recompute.

    Idempotency: the row PK is the lock key. If a concurrent dispatch is in
    flight the drain skips the row; if the sprint is already COMPLETED at
    drain time the row is short-circuited to COMPLETED without touching the
    sprint state.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sprint = models.ForeignKey(Sprint, on_delete=models.CASCADE, related_name="close_requests")
    # Verbatim copy of the API request payload — replayable from this row alone.
    carry_over_to = models.CharField(
        max_length=64,
        default="backlog",
        help_text="Either 'backlog', 'none', or a sprint UUID string.",
    )
    # ADR-0102 §7: how to dispose of tasks still pending acceptance at close.
    # 'carry' (default) re-flags carried-over pending tasks sprint_pending=True
    # into the incoming sprint and records a fresh PENDING SprintScopeChange
    # against it; 'reject' rejects them (removes from the sprint). Closing is
    # never blocked by pending items — pending was never in committed_points, so
    # velocity is correct either way.
    pending_disposition = models.CharField(
        max_length=8,
        default="carry",
        help_text="'carry' (default) or 'reject' — pending-scope disposition at close.",
    )
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="sprint_close_requests",
    )
    status = models.CharField(
        max_length=12,
        choices=SprintCloseRequestStatus.choices,
        default=SprintCloseRequestStatus.PENDING,
        db_index=True,
    )
    requested_at = models.DateTimeField(auto_now_add=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    error_message = models.TextField(blank=True, default="")
    # Set alongside every FAILED transition; blank on any other status. Unlike
    # error_message this is safe to expose at Viewer+ — see the TextChoices above.
    failure_reason = models.CharField(
        max_length=16,
        choices=SprintCloseRequestFailureReason.choices,
        blank=True,
        default="",
    )
    # ADR-0101 guardrail verdicts from the close-time carry-over (#5401): one entry
    # per tripped rule, ``{task_id, task_name, rule, detail, blocked}``. ``blocked``
    # entries are tasks that stayed in the closed sprint; the rest carried with a
    # WARN. Empty for a backlog/none close and until the close completes.
    carry_over_warnings = models.JSONField(default=list, blank=True)
    attempt_count = models.PositiveIntegerField(default=0)
    # The retry clock, and the single source of truth for whether a FAILED row is
    # done (#2894). The invariant is one line: **null means no further attempt
    # will be made.** A transient failure sets it to now + backoff and the drain
    # re-queues the row once that time passes; a failure nothing can fix — the
    # sprint was cancelled, or is in a state that is not closable — leaves it
    # null, and so does exhausting ``attempt_count``. Before this existed a
    # FAILED row was terminal unconditionally: the task marked FAILED without
    # re-raising (so the decorator's ``max_retries`` never fired), the task
    # short-circuits on re-entry into a FAILED row, and the drain recovers only
    # IN_FLIGHT — leaving the sprint ACTIVE forever with no path back but manual
    # DB surgery.
    next_attempt_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text=(
            "When the drain may retry a FAILED row. Null means terminal — either "
            "the failure is unfixable or the attempt budget is spent."
        ),
    )

    class Meta:
        db_table = "projects_sprintcloserequest"
        ordering = ["requested_at"]
        indexes = [
            models.Index(
                fields=["status", "requested_at"],
                name="sprint_close_status_idx",
            ),
            # Serves the drain's retry sweep, which is a partial scan over FAILED
            # rows ordered by when they became eligible again.
            models.Index(
                fields=["status", "next_attempt_at"],
                name="sprint_close_retry_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"SprintCloseRequest({self.sprint_id}, {self.status})"

    @classmethod
    def live_for_sprint(cls, sprint_id: Any) -> models.QuerySet[SprintCloseRequest]:
        """Close requests for ``sprint_id`` that still expect to run (#2996).

        "Live" is the same notion of *not finished* that
        ``purge_sprint_close_requests`` already applies from the other side: a
        row is live while it is PENDING or IN_FLIGHT, and a FAILED row is live
        exactly while ``next_attempt_at`` is non-null, because that field is the
        single source of truth for whether another attempt will be made (#2894).
        A terminally-FAILED row (cancelled sprint, non-closable state, exhausted
        budget) and a COMPLETED row are both finished and neither is returned.

        This is the dedupe predicate for :func:`enqueue_sprint_close`: at most
        one live request per sprint means a repeated ``POST /sprints/{id}/close/``
        cannot multiply worker load, and the ``close-request`` read route has a
        single unambiguous row to report on rather than "whichever was newest".
        """
        return cls.objects.filter(sprint_id=sprint_id).filter(
            models.Q(
                status__in=[
                    SprintCloseRequestStatus.PENDING,
                    SprintCloseRequestStatus.IN_FLIGHT,
                ]
            )
            | models.Q(
                status=SprintCloseRequestStatus.FAILED,
                next_attempt_at__isnull=False,
            )
        )


# ---------------------------------------------------------------------------
# Sprint retrospective (issue #231)
# ---------------------------------------------------------------------------


class RetroVisibility(models.TextChoices):
    """Who can read raw retro notes and action item text (ADR-0071 §3).

    Aggregate counts (action_items_count, promoted_count) are always
    visible to project members regardless of visibility — only the
    free-text body is gated. The enterprise portfolio rollup consumes
    only aggregate counts, never raw text.
    """

    TEAM_ONLY = "team_only"  # role >= MEMBER on the project (default)
    PROJECT = "project"  # any project member including VIEWER
    # any member of a project in the same program (Program from ADR-0070;
    # falls back to PROJECT until programs ship)
    ORG = "org"


class SprintRetro(VersionedModel):
    """Retrospective notes attached to a sprint (one-to-one).

    Created by the team during or after sprint close. The free-text
    ``notes`` field captures the meeting summary; structured action items
    live on the related ``RetroActionItem`` rows. The Sprints view renders
    the retro panel beneath the timeline strip when the sprint is in
    ``COMPLETED`` state, and inline during the active close window.

    Extends VersionedModel (ADR-0071) so the retro participates in mobile
    delta sync and so the audit history is queryable per ADR-0010.
    """

    sprint = models.OneToOneField(
        Sprint,
        on_delete=models.CASCADE,
        related_name="retro",
    )
    notes = models.TextField(blank=True, default="")
    team_visibility = models.CharField(
        max_length=12,
        choices=RetroVisibility.choices,
        default=RetroVisibility.TEAM_ONLY,
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_sprint_retros",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_sprintretro"
        indexes = [
            # Sync delta pull joins via sprint then filters server_version (#810).
            models.Index(fields=["sprint", "server_version"], name="retro_sprint_serverver_idx"),
            models.Index(fields=["sprint", "sync_seq", "id"], name="retro_sprint_syncseq_idx"),
        ]

    def __str__(self) -> str:
        return f"Retro({self.sprint_id})"


class RetroActionItem(VersionedModel):
    """A single action item from a sprint retrospective.

    Items can be promoted to actual tasks in a future sprint via the
    ``promoted_task_id`` field — set to the new task's UUID once the
    promote endpoint creates it. Until promoted the item is a free-floating
    note; after promotion the UI renders a `T-XXX` link back to the task
    so the team can see the action item closed the loop.

    Extends VersionedModel (ADR-0071) so action items participate in
    mobile delta sync alongside their parent retro.
    """

    retro = models.ForeignKey(
        SprintRetro,
        on_delete=models.CASCADE,
        related_name="action_items",
    )
    text = models.TextField()
    assignee = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="retro_action_items",
    )
    story_points = models.PositiveSmallIntegerField(null=True, blank=True)
    # FK as plain UUID — the task may live in a different sprint and the
    # snapshot survives task soft-delete. Nullable until promotion happens.
    # On Task soft-delete, a post_delete signal resets this column to NULL
    # so the action item can be re-promoted (ADR-0071 §2 rollback).
    promoted_task_id = models.UUIDField(null=True, blank=True, db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)
    # Tombstone-reap retention clock (#2342): stamped by VersionedModel.soft_delete()
    # and the set-based cascades, cleared on restore. Never serialized.
    deleted_at = models.DateTimeField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "projects_retroactionitem"
        ordering = ["created_at"]
        indexes = [
            # Sync delta pull joins via retro then filters server_version (#810).
            models.Index(fields=["retro", "server_version"], name="rai_retro_serverver_idx"),
            models.Index(fields=["retro", "sync_seq", "id"], name="rai_retro_syncseq_idx"),
        ]

    def __str__(self) -> str:
        return f"RetroActionItem({self.id}, retro={self.retro_id})"


# ---------------------------------------------------------------------------
# Live multi-writer retro board + team-health pulse (ADR-0117, #851 / #923)
# ---------------------------------------------------------------------------


class RetroColumn(models.TextChoices):
    """The three fixed columns of the live retro board (ADR-0117 §2).

    Stored as a string key (not an FK) so a future per-team configurable
    column template (ADR-0107) is additive with no data migration of existing
    stickies. The three columns cover the dominant retro formats — Glad/Sad/Mad
    and Start/Stop/Continue both map onto went-well / to-improve / ideas.
    """

    WENT_WELL = "went_well", "What went well"
    TO_IMPROVE = "to_improve", "What to improve"
    IDEAS = "ideas", "Ideas & discussion"


class RetroBoardItem(VersionedModel):
    """A single live sticky-note on the multi-writer retro board (ADR-0117 §1).

    Distinct from ``RetroActionItem``: a board item is *discussion* content the
    whole team brainstorms concurrently during the live ceremony, whereas an
    action item is a *distilled outcome* that carries an assignee + story points
    and promotes to the backlog (#858). Conflating them was rejected (ADR-0117
    Alternative B) — the outcome fields would pollute a brainstorm sticky and the
    single-author upsert endpoint is the wrong write path for concurrent editing.

    Concurrency is per-item last-write-wins on ``server_version`` (ADR-0117 §3):
    each sticky is an independent row, the common case is different people editing
    different stickies, and the rare same-sticky collision resolves by
    last-save-wins with the loser reconciling on the next sync delta — the same
    contract the board-event channel already runs on. ``VersionedModel`` makes the
    board ride the existing WatermelonDB delta protocol offline for free.
    """

    retro = models.ForeignKey(
        SprintRetro,
        on_delete=models.CASCADE,
        related_name="board_items",
    )
    column = models.CharField(
        max_length=12,
        choices=RetroColumn.choices,
        default=RetroColumn.WENT_WELL,
    )
    text = models.TextField()
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="retro_board_items",
    )
    # Fractional index for ordering within a column: inserting between two
    # neighbours uses the midpoint of their positions, so a drag-reorder rewrites
    # one row, not the whole column (ADR-0110 reorder idiom). Float is sufficient
    # at retro scale (a few dozen short stickies, rare reorders).
    position = models.FloatField(default=0.0)
    # Optional Design-System swatch key (presentation only, e.g. "sage"); never
    # carries meaning — color is decorative on a sticky (ADR-0117 §8 a11y).
    color = models.CharField(max_length=16, blank=True, default="")
    # Set to the RetroActionItem.id once this sticky has been converted to an
    # action item (ADR-0117 §1). Makes convert-to-action idempotent: a second
    # convert is a no-op returning the existing action item (ADR-0117 §DE.7).
    converted_action_item_id = models.UUIDField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_retroboarditem"
        ordering = ["column", "position", "created_at"]
        indexes = [
            # Board read groups by column then position; sync delta filters on
            # server_version after joining via retro (#810 pattern).
            models.Index(fields=["retro", "column", "position"], name="rbi_retro_col_pos_idx"),
            models.Index(fields=["retro", "server_version"], name="rbi_retro_serverver_idx"),
        ]

    def __str__(self) -> str:
        return f"RetroBoardItem({self.id}, retro={self.retro_id}, col={self.column})"

    @property
    def project_id(self) -> Any:
        """Project PK via retro→sprint, so RBAC's ``_get_project_id_from_obj`` resolves.

        Object-level permission checks read ``obj.project_id``; the board item reaches
        the project through ``retro.sprint``. Viewsets ``select_related('retro__sprint')``
        so this property never N+1s on a list.
        """
        return self.retro.sprint.project_id


class PulseResponse(VersionedModel):
    """One team member's mood/energy/confidence answer for a sprint's retro (#923).

    The team-health pulse (ADR-0117 §5) consumes ADR-0104's already-built ``pulse``
    signal gate verbatim: the per-sprint trend is read **only** by the team + Scrum
    Master/coach band, omitted *entirely* (no redacted aggregate) for the PM/PMO
    band, and denied to non-members — Morgan's hard 🔴. This model stores only the
    raw responses; the trend is computed as an aggregate (never an individual's raw
    answer is exposed, except the requester's own echoed back so they can change it).

    ``unique(retro, respondent)`` makes the answer a one-tap upsert: re-tapping
    updates rather than duplicating, satisfying "one tap" without locking the
    answer. ``confidence`` is the optional third dimension.
    """

    retro = models.ForeignKey(
        SprintRetro,
        on_delete=models.CASCADE,
        related_name="pulse_responses",
    )
    respondent = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="retro_pulse_responses",
    )
    mood = models.PositiveSmallIntegerField()  # 1..5
    energy = models.PositiveSmallIntegerField()  # 1..5
    confidence = models.PositiveSmallIntegerField(null=True, blank=True)  # 1..5, optional
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_pulseresponse"
        constraints = [
            # One response per person per sprint retro — the upsert key. Scoped to
            # live rows so a soft-deleted prior response never blocks a re-answer.
            models.UniqueConstraint(
                fields=["retro", "respondent"],
                condition=models.Q(is_deleted=False),
                name="uniq_pulse_retro_respondent_live",
            ),
        ]
        indexes = [
            models.Index(fields=["retro", "server_version"], name="pulse_retro_serverver_idx"),
        ]

    def __str__(self) -> str:
        return f"PulseResponse({self.id}, retro={self.retro_id}, by={self.respondent_id})"


class SuggestionSource(models.TextChoices):
    """Why a TaskSuggestedAssignee was created (ADR-0071 §5)."""

    RETROSPECTIVE = "retrospective"
    OTHER = "other"  # reserved for future suggestion sources


class SuggestionState(models.TextChoices):
    """Lifecycle states for TaskSuggestedAssignee.

    PENDING → ACCEPTED: suggested_user accepted; Task.assignee bound.
    PENDING → DECLINED: suggested_user declined; no binding.
    PENDING → REVOKED: suggested_by (or ADMIN) withdrew before action.
    """

    PENDING = "pending"
    ACCEPTED = "accepted"
    DECLINED = "declined"
    REVOKED = "revoked"


class TaskSuggestedAssignee(SyncProjectMixin, VersionedModel):
    """A soft suggestion that a user own a Task, awaiting their acceptance.

    Created when a retro action item is promoted with an assignee who is
    not the actor of the promote call (i.e. the SM suggests another team
    member). The suggested_user sees the suggestion on their My Work
    surface and accepts (binds Task.assignee) or declines.

    A Task may carry many suggestions over its lifetime (one per
    suggested_user); the partial unique constraint allows at most one
    PENDING suggestion per (task, suggested_user) pair so a repeated
    promote does not flood the user with duplicates.
    """

    objects: ClassVar[SyncProjectManager[TaskSuggestedAssignee]] = cast(
        "SyncProjectManager[TaskSuggestedAssignee]", SyncProjectManager()
    )

    task = models.ForeignKey(
        Task,
        on_delete=models.CASCADE,
        related_name="suggested_assignees",
    )
    suggested_user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="task_suggestions",
    )
    suggested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="suggestions_made",
    )
    reason = models.TextField(blank=True, default="")
    source = models.CharField(
        max_length=24,
        choices=SuggestionSource.choices,
        default=SuggestionSource.RETROSPECTIVE,
    )
    state = models.CharField(
        max_length=12,
        choices=SuggestionState.choices,
        default=SuggestionState.PENDING,
        db_index=True,
    )
    created_at = models.DateTimeField(auto_now_add=True)
    accepted_at = models.DateTimeField(null=True, blank=True)
    declined_at = models.DateTimeField(null=True, blank=True)
    # Tombstone-reap retention clock (#2342): stamped by VersionedModel.soft_delete()
    # and the set-based cascades, cleared on restore. Never serialized.
    deleted_at = models.DateTimeField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "projects_tasksuggestedassignee"
        constraints = [
            models.UniqueConstraint(
                fields=["task", "suggested_user"],
                condition=Q(state="pending", is_deleted=False),
                name="unique_pending_suggestion_per_user_per_task",
            ),
        ]
        indexes = [
            models.Index(
                fields=["suggested_user", "state"],
                name="suggestion_user_state_idx",
            ),
            models.Index(
                fields=["task", "state"],
                name="suggestion_task_state_idx",
            ),
            # Sync delta pull joins via task then filters server_version (#810).
            models.Index(fields=["task", "server_version"], name="tsa_task_serverver_idx"),
            # Project sync pull keyset seek (#4098).
            models.Index(fields=["sync_project", "sync_seq", "id"], name="tsa_proj_syncseq_idx"),
        ]

    def __str__(self) -> str:
        return (
            f"TaskSuggestedAssignee(task={self.task_id}, "
            f"user={self.suggested_user_id}, state={self.state})"
        )


# ---------------------------------------------------------------------------
# Sprint scope-change audit (ADR-0060 #308)
# ---------------------------------------------------------------------------


class ScopeChangeStatus(models.TextChoices):
    """Decision outcome for a mid-sprint scope injection (ADR-0102 §1).

    The *audit* record of the accept-gate decision (who, when, outcome). It is
    NOT the source of truth for the commitment/burndown math — that is
    ``Task.sprint_pending`` (the three math paths query Task, not this audit
    row). The two are written together in one transaction by the accept/reject
    service functions and can never disagree.

    ADR-0102 §3 invariant — *no policy input*: the PENDING→ACCEPTED/REJECTED
    transition has zero policy/extension hook. The ONLY writers of ACCEPTED /
    REJECTED are the human-invoked ``accept_scope_change`` / ``reject_scope_change``
    services behind the role>=ADMIN + project-membership gated endpoints. The
    ``sprint_scope_changed`` signal is notify-only; the external guardrail-policy
    seam (``guardrail_policy_source.apply_external_guardrail_policy``, which replaced
    the never-built ``guardrail_policy_resolving`` signal in #3780) supplies policy,
    never actions. Enterprise authors must not mistake
    this for an extensible hook — there is no auto-accept path by design (the
    sprint-sovereignty back-door close, VoC 🔴 #1).
    """

    PENDING = "pending", "Pending acceptance"
    ACCEPTED = "accepted", "Accepted into commitment"
    REJECTED = "rejected", "Rejected — removed from sprint"
    # Notify-only kinds (``REMOVAL``) are created RECORDED: there is nothing to
    # decide, so they never enter the accept gate and never count as pending.
    RECORDED = "recorded", "Recorded — no decision needed"
    # A row that no longer applies (#5282): a REMOVAL undone inside the delete's
    # undo window, or a PENDING INJECTION whose task was deleted or unassigned
    # before anyone decided. Neither is decidable, so the gate skips both.
    REVERTED = "reverted", "Reverted — no longer applies"


class ScopeChangeKind(models.TextChoices):
    """What a ``SprintScopeChange`` row records (ADR-1485 D1).

    ``INJECTION`` is the ADR-0102 original: an item linked into an ACTIVE sprint
    after activation. ``SLIP`` is a *commitment slip*: a date write that would move
    a committed task's finish past its ACTIVE sprint's end. A slip row carries the
    proposed dates; accepting applies them, rejecting discards them. Neither kind
    has an auto-accept path.
    """

    INJECTION = "injection", "Scope injection"
    SLIP = "slip", "Commitment slip"
    # #5282: a committed task (``sprint_pending=False``) left an ACTIVE sprint —
    # deleted, unassigned or moved to another sprint. Notify-only: created as
    # ``RECORDED``, never ``PENDING``, so it has no accept/reject.
    REMOVAL = "removal", "Scope removal"


class ScopeDecisionAuthority(models.TextChoices):
    """In which capacity the decider of a ``SprintScopeChange`` acted (ADR-0102 amendment).

    The accept gate admits two kinds of decider: the team's own Scrum Master or
    Product Owner, and a project Admin/Owner. Both may decide, but only the first is
    the team deciding. Someone who is both acts as the team, so ``ADMIN_OVERRIDE``
    means the decider held *no* team facet when they decided.
    """

    TEAM = "team", "Team decision"
    ADMIN_OVERRIDE = "admin_override", "Admin override"


class SprintScopeChange(models.Model):
    """Records each item injected into a task's ACTIVE sprint mid-sprint.

    Generalized in ADR-0101 §5 / ADR-0102 beyond the original subtask-spawn
    path: a row is now written whenever *any* task is linked to an ACTIVE sprint
    after activation (subtask spawn, direct assignment, drawer, API), all routed
    through the ``record_sprint_scope_change`` service helper.

    Rows are the canonical source for the scope-change indicator surfaced in the
    parent task's drawer SprintSection.  They survive subtask deletion (subtask_name
    is denormalized) so the audit trail is complete even if the subtask is later
    removed.  Rows are cleared when the sprint closes (SprintCloseRequest drain
    deletes rows for the sprint on completion).

    The ``sprint_scope_changed`` signal is fired after the row is saved so that
    Enterprise audit receivers can capture the event without modifying OSS code.

    ADR-0102: ``status`` is the audit of the accept-gate decision; the math
    exclusion lives on ``Task.sprint_pending``. See ``ScopeChangeStatus`` for the
    no-auto-accept invariant.

    Plain models.Model (not VersionedModel): scope-change rows are not synced to
    mobile; they are display metadata for the scope-change indicator chip only.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    # The parent task whose sprint membership is affected.
    task = models.ForeignKey(
        Task,
        on_delete=models.CASCADE,
        related_name="sprint_scope_changes",
    )
    sprint = models.ForeignKey(
        "Sprint",
        on_delete=models.CASCADE,
        related_name="scope_changes",
    )
    # Denormalized — survives subtask deletion.
    #
    # Generalized in ADR-0101: this column now labels *any* item injected into an
    # active sprint, not only a spawned subtask. The legacy name is retained as a
    # column so existing rows and the deprecated read alias keep working for one
    # release; ``item_name`` is the forward-looking accessor (see ``item_name``).
    subtask_name = models.CharField(max_length=512)
    added_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="sprint_scope_changes_added",
    )
    added_at = models.DateTimeField(auto_now_add=True)
    # ADR-0101 §5: does this injected item advance the sprint's target_milestone
    # (or carry committed points)? Surfaces the "goal impact" flag on the board
    # banner and the drawer scope-change rows so the team can see at a glance
    # whether the late addition threatens the Sprint Goal, not just the count.
    goal_impact = models.BooleanField(default=False)
    # ADR-0102 §1: audit of the accept-gate decision. Default PENDING; flipped to
    # ACCEPTED/REJECTED only by the accept/reject services (no auto-accept path).
    # Indexed so the per-sprint pending list / pending_count are cheap.
    status = models.CharField(
        max_length=12,
        choices=ScopeChangeStatus.choices,
        default=ScopeChangeStatus.PENDING,
        db_index=True,
    )
    # ADR-1485 D1: ``slip`` rows record a commitment slip. ``added_by`` is the
    # requester for both kinds. The proposed_* columns are set only on a slip:
    # PENDING slips hold the write that was NOT applied, and accepting replays
    # exactly these values (duration is stored so the replay is exact rather than
    # re-derived from a finish on a calendar that may have changed since).
    kind = models.CharField(
        max_length=12,
        choices=ScopeChangeKind.choices,
        default=ScopeChangeKind.INJECTION,
    )
    proposed_start = models.DateField(null=True, blank=True)
    proposed_finish = models.DateField(null=True, blank=True)
    proposed_duration = models.IntegerField(null=True, blank=True)
    # The task's planned_start/duration when the slip was proposed. Accepting a
    # PENDING slip replays the proposed dates only while the task still holds these
    # values; anything else means the dates moved underneath it (an Admin edit, a
    # later proposal) and replaying would silently revert that change.
    base_start = models.DateField(null=True, blank=True)
    base_duration = models.IntegerField(null=True, blank=True)
    # One id per request: every slip one write produced (a multi-select drag, a
    # bulk edit, one sync push) shares it, so accept/reject can act on the batch.
    batch_id = models.UUIDField(null=True, blank=True, db_index=True)
    # The requester's reason (required when an authority holder slips directly),
    # and the decider's reason on accept/reject (feeds the Decisions view).
    reason = models.TextField(blank=True, default="")
    decision_reason = models.TextField(blank=True, default="")
    decided_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="sprint_scope_changes_decided",
    )
    decided_at = models.DateTimeField(null=True, blank=True)
    # The capacity ``decided_by`` acted in, resolved by the gate at decision time.
    # Stored because roles and facets change afterwards: deriving it on read would
    # rewrite history. Null means *not known*, never a kind: the row is undecided, the
    # system closed it, it was decided before this was recorded, or a sprint close
    # rejected it for someone who no longer passed the gate when the close ran.
    decided_via = models.CharField(  # noqa: DJ001 — null is "not known", distinct from any choice
        max_length=16,
        choices=ScopeDecisionAuthority.choices,
        null=True,
        blank=True,
    )
    # The task's ``story_points`` when the row was written (#5282). Display only —
    # the removal text and a delete's ``sprint_impact`` read it after the task is
    # gone. Never an input to ``current_points``, which is computed from live
    # sprint membership.
    points = models.IntegerField(null=True, blank=True)

    class Meta:
        db_table = "projects_sprintscopechange"
        ordering = ["added_at"]
        indexes = [
            models.Index(fields=["task", "sprint"], name="scope_change_task_sprint_idx"),
            # Per-sprint pending list (bulk accept/reject body resolution) and the
            # sprint.pending_count annotation filter on (sprint, status).
            models.Index(fields=["sprint", "status"], name="scope_change_sprint_status_idx"),
        ]

    def __str__(self) -> str:
        return f"SprintScopeChange(task={self.task_id}, sprint={self.sprint_id})"

    @property
    def item_name(self) -> str:
        """Forward-looking accessor for the injected item's display name.

        ADR-0101 generalized scope-injection beyond subtasks; ``item_name`` is the
        name new code should read. Backed by ``subtask_name`` until that column is
        renamed in a later release (kept now to avoid a breaking sync/payload change).
        """
        return self.subtask_name


class SprintCommitmentRisk(models.Model):
    """A committed task last seen finishing after its ACTIVE sprint's end (ADR-1485 D3).

    One row per (sprint, task) the post-recalculation detector has already
    announced. It exists only so a recalculation that leaves the task at risk does
    not re-announce it every run: the detector diffs the current at-risk set against
    these rows, announces the newly flagged tasks once, and deletes the rows of tasks
    that recovered. The read endpoint does not read this table; it computes from the
    task's current ``early_finish``.

    Plain models.Model: detector bookkeeping, not synced to clients.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sprint = models.ForeignKey("Sprint", on_delete=models.CASCADE, related_name="commitment_risks")
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="sprint_commitment_risks")
    # The finish the engine gave the task when it was flagged or last re-flagged.
    finish = models.DateField()
    flagged_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_sprintcommitmentrisk"
        constraints = [
            models.UniqueConstraint(
                fields=["sprint", "task"], name="sprint_commitment_risk_unique_task"
            )
        ]

    def __str__(self) -> str:
        return f"SprintCommitmentRisk(task={self.task_id}, sprint={self.sprint_id})"


class GuardrailRule(models.TextChoices):
    """Sprint/Phase/WBS guardrail rule keys (ADR-0101).

    Each rule is a legal-but-usually-wrong state the model permits but that almost
    always indicates a mistake. The string values are the stable contract shared
    with the web client (which evaluates the same rules offline) and with the
    structured ``guardrail_blocked`` error payload — do not rename without a
    coordinated frontend + sync change.

    The first four are *sprint-composition* rules: they may be escalated to a hard
    block, but only by the project Owner (or an acknowledged external policy) —
    sprint composition is the team's domain. ``SUBTASKS_SPLIT`` is advisory-only
    (it has no single offending assignment to block) and is never escalatable.
    """

    SUMMARY_IN_SPRINT = "summary_in_sprint", "Summary task in a sprint"
    PHASE_IN_SPRINT = "phase_in_sprint", "Phase in a sprint"
    TASK_OUTSIDE_SPRINT_WINDOW = (
        "task_outside_sprint_window",
        "Task scheduled outside its sprint window",
    )
    RECURRING_IN_SPRINT = "recurring_in_sprint", "Recurring task in a sprint"
    SUBTASKS_SPLIT = "subtasks_split", "Subtasks split across sprints"


# Composition rules that may be escalated warn->block (ADR-0101 §3). SUBTASKS_SPLIT
# is intentionally excluded: it is advisory and has no single assignment to reject.
COMPOSITION_GUARDRAIL_RULES: frozenset[str] = frozenset(
    {
        GuardrailRule.SUMMARY_IN_SPRINT,
        GuardrailRule.PHASE_IN_SPRINT,
        GuardrailRule.TASK_OUTSIDE_SPRINT_WINDOW,
        GuardrailRule.RECURRING_IN_SPRINT,
    }
)


class GuardrailLevel(models.TextChoices):
    """Enforcement level for a guardrail rule (ADR-0101).

    WARN (default): the assignment proceeds; the client shows a non-blocking notice
    with a one-tap override and an always-optional reason.
    BLOCK: the serializer rejects the assignment with a structured
    ``guardrail_blocked`` error, overridable only by removing the offending state.
    """

    WARN = "warn", "Warn"
    BLOCK = "block", "Block"


class GuardrailPolicySource(models.TextChoices):
    """Origin of a guardrail policy (ADR-0101 sprint-sovereignty gate).

    OWNER: set by the project's own Owner — takes effect immediately.
    EXTERNAL: supplied by a registered Enterprise resolver (cross-program policy
        template / org-imposed enforcement). An EXTERNAL block is *inert* until the
        team acknowledges it (``acknowledged_by_team``), and a persistent banner
        names who set it — enforced here in OSS so a high-ordinal custom role
        (ADR-0072) cannot silently impose a block over the team.
    """

    OWNER = "owner", "Project owner"
    EXTERNAL = "external", "External policy"


class ProjectGuardrailPolicy(VersionedModel):
    """Per-project guardrail enforcement policy (ADR-0101 §3).

    One row per Project (1:1), created lazily on first GET via ``get_or_create`` in
    the view layer so existing projects need no data migration. ``levels`` maps each
    :class:`GuardrailRule` value to a :class:`GuardrailLevel` value; a rule absent
    from the map defaults to WARN.

    Composition rules may only be set to BLOCK when ``source == OWNER`` *or*
    ``source == EXTERNAL and acknowledged_by_team`` — the OSS-enforced sprint-
    sovereignty gate. The level write itself is additionally permission-gated at the
    view (``role >= Role.OWNER``); the inertness rule lives here, on the model, so a
    caller that reaches the model directly (e.g. the Enterprise resolver) still gets
    it on every read of :meth:`effective_level`.

    That is the whole of what the model can guarantee, and this docstring used to
    claim more (#3780). A direct ORM writer can set ``source = EXTERNAL`` and
    ``acknowledged_by_team = True`` in one ``save()`` and the gate evaporates —
    nothing on a Django model can prevent that. What closes the gap is the *declared*
    write path, ``guardrail_policy_source.apply_external_guardrail_policy``, which
    validates the policy and refuses to touch the acknowledgement flag; bypassing it
    is now a documented contract violation rather than the only available route.
    """

    project = models.OneToOneField(
        Project,
        on_delete=models.CASCADE,
        related_name="guardrail_policy",
    )
    # {rule_key: level}. Rules absent default to WARN. Stored as JSON rather than
    # a column-per-rule so adding a future rule needs no migration.
    levels = models.JSONField(default=dict, blank=True)
    # unconsumed: the EXTERNAL half of these three fields has no OSS writer by design.
    # ``source``/``source_label`` are set only through the declared seam
    # ``guardrail_policy_source.apply_external_guardrail_policy`` (#3780), whose
    # consumer is trueppm-enterprise#200 (cross-program guardrail templates). Until
    # that ships, EXTERNAL is unreachable in a community install and the OSS banner on
    # ProjectGuardrailsPage never renders — that is expected, not a bug.
    # ``acknowledged_by_team`` is the exception: it is OSS-owned team state, written by
    # the project's own PATCH, and the seam must never set it.
    source = models.CharField(
        max_length=16,
        choices=GuardrailPolicySource.choices,
        default=GuardrailPolicySource.OWNER,
    )
    # Who set an EXTERNAL policy (display name for the team-ack banner). Empty for
    # OWNER-sourced policies. Free text — the Enterprise caller supplies it, and the
    # seam refuses a blank one so the banner can always name a source.
    source_label = models.CharField(max_length=255, blank=True, default="")
    # An EXTERNAL composition-block is inert until this is True (ADR-0101). Only the
    # team sets it (PATCH); re-applying a *changed* external policy resets it.
    acknowledged_by_team = models.BooleanField(default=False)
    acknowledged_at = models.DateTimeField(null=True, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    history = HistoricalRecords(excluded_fields=_HISTORY_EXCLUDED_BASE)

    # Declared explicitly so django-stubs resolves the manager and the FK_id on a
    # VersionedModel subclass that also carries HistoricalRecords (the plugin
    # otherwise loses ``objects``/``project_id`` here — see project memory
    # feedback_cross_app_versionedmodel_stubs).
    objects = models.Manager()

    class Meta:
        db_table = "projects_guardrail_policy"

    def __str__(self) -> str:
        return f"ProjectGuardrailPolicy({self.pk})"

    def effective_level(self, rule: str) -> str:
        """Return the *enforced* level for ``rule``, applying the sovereignty gate.

        A composition rule set to BLOCK by an EXTERNAL source that the team has not
        acknowledged is downgraded to WARN — the block is inert until acknowledged.
        OWNER-sourced blocks, and acknowledged EXTERNAL blocks, are returned as-is.
        """
        level = self.levels.get(rule, GuardrailLevel.WARN)
        if level != GuardrailLevel.BLOCK:
            return GuardrailLevel.WARN
        if (
            rule in COMPOSITION_GUARDRAIL_RULES
            and self.source == GuardrailPolicySource.EXTERNAL
            and not self.acknowledged_by_team
        ):
            return GuardrailLevel.WARN
        return GuardrailLevel.BLOCK


# ---------------------------------------------------------------------------
# Team-signal privacy — ADR-0104 (#553 / #854 / #923)
# ---------------------------------------------------------------------------


class SignalAudience(models.TextChoices):
    """How far a team signal may travel — one ordered ladder (ADR-0104 §1).

    Strictly ordered: TEAM < TEAM_SM < TEAM_SM_PM < PROGRAM_SHARED. The order is
    load-bearing — ``audience_can_read`` compares a requester's tier against the
    signal's configured audience on this ladder, and the ``audience <= ceiling``
    invariant is an ordinal comparison. :data:`SIGNAL_AUDIENCE_LADDER` pins the
    canonical order so the comparison never depends on enum declaration order or
    string sorting.

    PROGRAM_SHARED is the single opt-in rung that makes a signal eligible for the
    cross-team rollup (the Enterprise extension point); nothing reaches it without
    a team raising a ceiling there.
    """

    TEAM = "team", "Team only"
    TEAM_SM = "team_sm", "Team + Scrum Master"
    TEAM_SM_PM = "team_sm_pm", "Team + SM + PM"
    PROGRAM_SHARED = "program_shared", "Shared to program rollup (opt-in)"


# Canonical rung order for ordinal comparisons (ladder position 0..3). A reader's
# tier and a signal's audience/ceiling are all SignalAudience values; comparing
# them means comparing these positions, never the raw strings.
SIGNAL_AUDIENCE_LADDER: list[str] = [
    SignalAudience.TEAM,
    SignalAudience.TEAM_SM,
    SignalAudience.TEAM_SM_PM,
    SignalAudience.PROGRAM_SHARED,
]


def signal_audience_rank(value: str) -> int:
    """Ladder position (0..3) of a SignalAudience value, for ordinal comparison."""
    return SIGNAL_AUDIENCE_LADDER.index(value)


# The governed signals and their coded {audience, ceiling} defaults
# (ADR-0104 §1). An absent signal — or an absent key — resolves to these. Every
# audience defaults to TEAM (nothing is exposed upward by default); the ceiling
# encodes how far the team has authorized a signal *may* go.
SIGNAL_DEFAULTS: dict[str, dict[str, str]] = {
    # velocity (#553): TEAM/TEAM preserves today's any-member read and makes even
    # raising it a deliberate team-owned ceiling act.
    "velocity": {"audience": SignalAudience.TEAM, "ceiling": SignalAudience.TEAM},
    # throughput_rollup (#854): the per-project rollup opt-in *is* raising audience
    # to PROGRAM_SHARED; the ceiling already permits it, so consent is one step.
    "throughput_rollup": {
        "audience": SignalAudience.TEAM,
        "ceiling": SignalAudience.PROGRAM_SHARED,
    },
    # pulse (#923): most private; locked to team by default, team-raisable only.
    "pulse": {"audience": SignalAudience.TEAM, "ceiling": SignalAudience.TEAM},
    # flow_metrics (#1072, ADR-0130): cycle/lead-time distributions, the CFD series,
    # and the weekly throughput series are team-health performance analytics — a PM/PMO
    # reading them by default makes them a surveillance metric (Morgan's hard-NO).
    # Strictest posture, mirroring pulse: TEAM/TEAM, team-raisable only, so the PM band
    # never reads the historical distributions until the team explicitly shares upward.
    # Current board state (D2 per-column counts + breach) is operational, not historical,
    # and is NOT gated — it is the same live state the board already shows every member.
    "flow_metrics": {"audience": SignalAudience.TEAM, "ceiling": SignalAudience.TEAM},
    # capacity (#2854): per-person committed/available sprint hours, served by name.
    # It is an individual workload figure, the closest shipped surface to "PMO has
    # real-time visibility into who is working on what", so it takes the strictest
    # posture, mirroring pulse and flow_metrics (TEAM/TEAM, team-raisable only).
    # Only the per-member breakdown is gated; the aggregate totals block stays
    # visible (suppress, don't 403 - ADR-0104 section 2.1).
    "capacity": {"audience": SignalAudience.TEAM, "ceiling": SignalAudience.TEAM},
}


class ProjectSignalPrivacyPolicy(VersionedModel):
    """Per-project team-signal privacy posture — one ladder for three signals.

    One row per Project (1:1), created lazily on first GET via ``get_or_create`` so
    existing projects need no data migration (the ``ProjectGuardrailPolicy`` idiom).
    ``signal_visibility`` maps each signal key to a ``{audience, ceiling}`` pair;
    an absent signal or key resolves to :data:`SIGNAL_DEFAULTS`. Stored as JSON so a
    future signal needs no migration.

    The two values per signal carry the sprint-sovereignty contract (ADR-0104 §1.1):
    ``audience`` is where a signal sits now and ``ceiling`` is the furthest the team
    has authorized, with the invariant ``audience <= ceiling`` on the ladder. The
    invariant and the two write gates (set-audience vs the team-owned raise-ceiling)
    are enforced in ``signal_privacy_services`` — a JSON map cannot carry a per-key
    DB ``CheckConstraint``, and the model deliberately exposes no bare field write.
    """

    project = models.OneToOneField(
        Project,
        on_delete=models.CASCADE,
        related_name="signal_privacy_policy",
    )
    # {signal_key: {"audience": SignalAudience, "ceiling": SignalAudience}}. Absent
    # signals/keys resolve to SIGNAL_DEFAULTS. JSON (not column-per-signal) so a new
    # signal needs no migration.
    signal_visibility = models.JSONField(default=dict, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    history = HistoricalRecords(excluded_fields=_HISTORY_EXCLUDED_BASE)

    # Declared explicitly so django-stubs resolves the manager / project_id on a
    # VersionedModel subclass that also carries HistoricalRecords (project memory
    # feedback_cross_app_versionedmodel_stubs).
    objects = models.Manager()

    class Meta:
        db_table = "projects_signal_privacy_policy"

    def __str__(self) -> str:
        return f"ProjectSignalPrivacyPolicy({self.pk})"

    def resolved(self, signal_key: str) -> dict[str, str]:
        """Return the effective ``{audience, ceiling}`` for a signal.

        Merges the stored override (which may carry only one of the two keys) over
        the coded default, so a partially-written entry never loses the missing
        half. Unknown signal keys fall back to a TEAM/TEAM (fully private) shape.
        """
        default = SIGNAL_DEFAULTS.get(
            signal_key, {"audience": SignalAudience.TEAM, "ceiling": SignalAudience.TEAM}
        )
        stored = self.signal_visibility.get(signal_key, {})
        return {
            "audience": stored.get("audience", default["audience"]),
            "ceiling": stored.get("ceiling", default["ceiling"]),
        }

    def audience_of(self, signal_key: str) -> str:
        """Current audience of a signal (the value the read gate consults)."""
        return self.resolved(signal_key)["audience"]

    def ceiling_of(self, signal_key: str) -> str:
        """Team-authorized ceiling of a signal (bounds writes, never reads)."""
        return self.resolved(signal_key)["ceiling"]


class ProjectDecisionsPolicy(VersionedModel):
    """Per-project visibility posture for the Decisions view (ADR-0167, #748).

    One row per Project (1:1), created lazily on first read via ``get_or_create`` so
    existing projects need no data migration (the ``ProjectSignalPrivacyPolicy`` idiom).

    ``oversight_visible`` is the team's single upward-exposure switch for the project
    Decisions view. Default-closed: the Decisions list is visible to the "team + PM" band
    (``Role.MEMBER`` and above) only; an *oversight reader* — a Viewer, or an Enterprise
    read-augmented/auditor role in the reserved 1–99 ordinal band (ADR-0072) — sees it only
    once a project Admin opts in here. This is single-project, team-owned consent (Morgan's
    resolution, ADR-0167 §3), never org policy. Cross-project Decision rollup stays
    Enterprise.

    The signal-privacy ladder (ADR-0104) is deliberately *not* reused: its rungs exclude
    the PM by default and its top rung is cross-team ``PROGRAM_SHARED`` (Enterprise),
    whereas this gate is a two-state, team+PM-by-default switch.
    """

    project = models.OneToOneField(
        Project,
        on_delete=models.CASCADE,
        related_name="decisions_policy",
    )
    oversight_visible = models.BooleanField(default=False)
    updated_at = models.DateTimeField(auto_now=True)

    history = HistoricalRecords(excluded_fields=_HISTORY_EXCLUDED_BASE)

    # Declared explicitly so django-stubs resolves the manager / project_id on a
    # VersionedModel subclass that also carries HistoricalRecords (project memory
    # feedback_cross_app_versionedmodel_stubs).
    objects = models.Manager()

    class Meta:
        db_table = "projects_decisions_policy"

    def __str__(self) -> str:
        return f"ProjectDecisionsPolicy({self.pk})"


class CeilingRaiseStatus(models.TextChoices):
    """Lifecycle of a ceiling-raise ratification proposal (ADR-0104 Amendment A, #930).

    OPEN is the only state a vote can be cast in; the four resolved states are
    terminal. RATIFIED is the single state in which the ceiling is actually applied —
    every other outcome leaves the ceiling unchanged (silence is never consent for
    *widening* a team signal's exposure).
    """

    OPEN = "open", "Open for ratification"
    RATIFIED = "ratified", "Ratified — raise applied"
    REJECTED = "rejected", "Rejected by the team"
    EXPIRED = "expired", "Expired unratified"
    SUPERSEDED = "superseded", "Superseded by a ceiling change"


class CeilingVoteChoice(models.TextChoices):
    """A team member's stance on a ceiling-raise proposal (ADR-0104 Amendment A)."""

    APPROVE = "approve", "Approve the raise"
    REJECT = "reject", "Reject the raise"


class SignalCeilingRaiseProposal(models.Model):
    """A pending team ratification to raise one signal's ceiling (ADR-0104 Amendment A, #930).

    Raising a signal's ceiling authorizes *wider* upward exposure, so ADR-0104 §1.1
    makes it the team-owned act. This row is opened in place of an immediate raise:
    the ceiling is applied only when the team ratifies (a strict majority of the
    current team roster approves — :func:`signal_privacy_services.ratification_threshold`),
    so a lone facilitator can never widen exposure alone. Lowering a ceiling and
    set-audience moves never open a proposal — they stay immediate, because tightening
    is never gated heavier than loosening.

    Plain ``models.Model`` (not ``VersionedModel``): like ``SprintScopeChange`` /
    ``AuditEvent`` this is a server-side governance record, never synced to mobile.
    The proposal plus its votes ARE the team-readable audit of the decision; applying
    the raise additionally writes the policy's ``history_change_reason`` and fires
    ``team_signal_consent_changed`` (the Enterprise audit seam).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="signal_ceiling_proposals",
    )
    signal_key = models.CharField(max_length=64)
    from_ceiling = models.CharField(max_length=20, choices=SignalAudience.choices)
    to_ceiling = models.CharField(max_length=20, choices=SignalAudience.choices)
    proposed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="signal_ceiling_proposals",
    )
    status = models.CharField(
        max_length=12,
        choices=CeilingRaiseStatus.choices,
        default=CeilingRaiseStatus.OPEN,
        db_index=True,
    )
    created_at = models.DateTimeField(auto_now_add=True)
    # Stored (not computed) so the lazy-expiry filter is a cheap timestamp compare;
    # set on open to created_at + SIGNAL_CEILING_PROPOSAL_TTL_HOURS (Amendment A.3).
    expires_at = models.DateTimeField()
    resolved_at = models.DateTimeField(null=True, blank=True)
    # The counts the proposal was decided against (approve/reject/eligible/threshold/
    # disregarded), frozen when it leaves OPEN so the audit trail keeps reconciling
    # with its outcome after the roster moves (ADR-0104 C.5). Null while OPEN, and on
    # rows resolved before this column existed: those are still tallied live, because
    # the roster they were decided against was never recorded and is not guessed.
    resolution_tally = models.JSONField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "projects_signal_ceiling_proposal"
        ordering = ["-created_at"]
        constraints = [
            # At most one OPEN proposal per (project, signal): a second raise while one
            # is open returns 409 — no superseding-proposal loop (Amendment A.4).
            models.UniqueConstraint(
                fields=["project", "signal_key"],
                condition=models.Q(status=CeilingRaiseStatus.OPEN),
                name="crp_one_open_per_signal",
            ),
        ]
        indexes = [
            models.Index(
                fields=["project", "signal_key", "status"],
                name="crp_proj_signal_status_idx",
            ),
        ]

    def __str__(self) -> str:
        return (
            f"SignalCeilingRaiseProposal({self.signal_key}: "
            f"{self.from_ceiling}->{self.to_ceiling}, {self.status})"
        )


class SignalCeilingRaiseVote(models.Model):
    """One team member's vote on a ceiling-raise proposal (ADR-0104 Amendment A, #930).

    One vote per member (``unique(proposal, voter)``), changeable while the proposal
    is OPEN — the ``PulseResponse`` one-response-per-member template. The vote rows
    are the team-readable record of who ratified widening the signal's exposure.

    Plain ``models.Model`` — a governance record, not synced to mobile.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    proposal = models.ForeignKey(
        "SignalCeilingRaiseProposal",
        on_delete=models.CASCADE,
        related_name="votes",
    )
    voter = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="signal_ceiling_votes",
    )
    choice = models.CharField(max_length=8, choices=CeilingVoteChoice.choices)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_signal_ceiling_vote"
        ordering = ["created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["proposal", "voter"],
                name="crv_one_vote_per_member",
            ),
        ]
        indexes = [
            models.Index(fields=["proposal", "choice"], name="crv_proposal_choice_idx"),
        ]

    def __str__(self) -> str:
        return f"SignalCeilingRaiseVote({self.voter_id}: {self.choice})"


class PokerSessionState(models.TextChoices):
    """Lifecycle of one estimation-poker round on a single task (ADR-0179, #863).

    ``open`` is the only state a vote can be cast in. ``revealed`` exposes the votes for
    the discussion; the facilitator may ``reopen`` (revealed → open) for a re-vote, or
    ``commit`` the agreed points (terminal). ``cancelled`` abandons the round (terminal).
    """

    OPEN = "open", "Open for voting"
    REVEALED = "revealed", "Revealed"
    COMMITTED = "committed", "Committed"
    CANCELLED = "cancelled", "Cancelled"


# Upper bound on the facilitator's note about a committed estimate (#3307).
POKER_RATIONALE_MAX_CHARS = 1000


class PokerSession(models.Model):
    """One estimation-poker round on a single task during sprint planning (ADR-0179, #863).

    A facilitator (Scrum-Master/Product-Owner facet or Admin) opens a session for an
    unestimated candidate; team members vote on a card from the project's estimation scale,
    hidden until reveal; the facilitator commits the agreed value, which writes
    ``Task.story_points``.

    Plain ``models.Model`` — a single-team ceremony record, NOT a ``VersionedModel`` and
    deliberately NOT in the sync union or any project export (the ``SignalCeilingRaise*``
    posture). Votes are surfaced only within their own session's reveal; there is no
    cross-session or per-user aggregation, so individual votes never become a standing
    "who votes high/low" signal (ADR-0179 §1, Morgan's privacy boundary).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sprint = models.ForeignKey(
        Sprint,
        on_delete=models.CASCADE,
        related_name="poker_sessions",
    )
    task = models.ForeignKey(
        Task,
        on_delete=models.CASCADE,
        related_name="poker_sessions",
    )
    state = models.CharField(
        max_length=12,
        choices=PokerSessionState.choices,
        default=PokerSessionState.OPEN,
        db_index=True,
    )
    # Set on commit — the agreed value written to Task.story_points (kept here as the
    # ceremony record of what the round concluded).
    committed_points = models.PositiveSmallIntegerField(null=True, blank=True)
    # The facilitator's optional note on why the round landed there (#3307). Set only on
    # commit and never filled from vote comments, which stay scoped to their round.
    # ``db_default`` keeps a previous-image pod's INSERT valid mid-rollout.
    rationale = models.CharField(
        max_length=POKER_RATIONALE_MAX_CHARS, blank=True, default="", db_default=""
    )
    started_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="opened_poker_sessions",
    )
    started_at = models.DateTimeField(auto_now_add=True)
    closed_at = models.DateTimeField(null=True, blank=True)

    objects = models.Manager()

    class Meta:
        db_table = "projects_poker_session"
        ordering = ["-started_at"]
        constraints = [
            # A task can be in at most one *live* (open or revealed) round at a time;
            # committed/cancelled rounds are historical and don't block a new one.
            models.UniqueConstraint(
                fields=["task"],
                condition=models.Q(state__in=["open", "revealed"]),
                name="poker_one_live_per_task",
            ),
        ]
        indexes = [
            models.Index(fields=["sprint", "state"], name="poker_sprint_state_idx"),
        ]

    def __str__(self) -> str:
        return f"PokerSession({self.id}, task={self.task_id}, {self.state})"


class PokerVote(models.Model):
    """One participant's estimate in a poker round (ADR-0179, #863).

    One vote per member (``unique(session, voter)``), changeable via upsert while the
    session is ``open`` — the ``SignalCeilingRaiseVote`` template. ``value`` is a card
    from the project's estimation scale when the vote was cast, or ``null`` for the
    "?" / unsure card. The scale can change afterwards, so a stored value may be off the
    current one. Plain ``models.Model``; never synced, exported, or aggregated across
    sessions (ADR-0179 §1).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    session = models.ForeignKey(
        PokerSession,
        on_delete=models.CASCADE,
        related_name="votes",
    )
    voter = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="poker_votes",
    )
    # null == the "?" / unsure card.
    value = models.PositiveSmallIntegerField(null=True, blank=True)
    comment = models.CharField(max_length=280, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    objects = models.Manager()

    class Meta:
        db_table = "projects_poker_vote"
        ordering = ["created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["session", "voter"],
                name="poker_one_vote_per_member",
            ),
        ]

    def __str__(self) -> str:
        return f"PokerVote({self.voter_id}: {self.value})"


# ---------------------------------------------------------------------------
# Inbound task-sync — ADR-0068 / issue #500 (Gap 3 of ADR-0065)
# ---------------------------------------------------------------------------

# API-token scopes (ADR-0186 §E — minimal read-only-MCP slice, issue #601).
#
# ``api:full`` is the unrestricted scope: it acts as a superset that satisfies
# any read scope, and inbound task-sync writes require it explicitly. It is the
# default for every newly minted token (#4388).
#
# ``legacy:full`` is the *same scope under its original name*. Every token minted
# before scopes existed was backfilled to it, and until #4388 it was also the mint
# default — so rows and integrator scripts carry it. It stays accepted on mint and
# on every read; nothing compares against either literal directly. All checks go
# through :func:`has_full_scope`, which normalizes the two names to one, so a
# future taxonomy (0.6) can retire ``legacy:full`` with a data migration and no
# behavior change, instead of inheriting it as the name of the default.
#
# ``mcp:read`` grants safe-method access to the read viewsets the MCP wraps and is
# rejected at every write path. The full scope taxonomy is deferred to 0.6.
SCOPE_API_FULL = "api:full"
SCOPE_LEGACY_FULL = "legacy:full"
SCOPE_MCP_READ = "mcp:read"
# ``webhooks:manage`` (#2414) is the one narrow *write* scope: it authenticates a
# personal token on the outbound-webhook routes only (CRUD + test ping, never the
# delivery log) and on nothing else; on a project or program token it authenticates
# only on that one project's or program's webhook routes (ADR-1536).
# It is the least-privilege alternative to
# handing a CI bot a full-access token just to register a webhook, and it is the
# only token that may create or update one — a full-access token is still refused
# there, because a webhook's signing secret outlives the token that minted it (#4461).
SCOPE_WEBHOOKS_MANAGE = "webhooks:manage"
# ``api:read`` (ADR-1722) is the read-only tier for a project or program token. It
# authenticates only on views that opted in through ``ApiReadTokenMixin``, only for the
# exact project or program it is bound to, and never on an unsafe method or on the MCP
# surface. It is not mintable on a personal token: ``mcp:read`` is that credential.
SCOPE_API_READ = "api:read"

#: Every spelling of the unrestricted scope. Order is irrelevant; membership is all.
FULL_SCOPE_ALIASES: frozenset[str] = frozenset({SCOPE_API_FULL, SCOPE_LEGACY_FULL})

# Allowed scopes, in the order surfaced to API clients. Any scope a caller
# requests at token-creation time is validated against this tuple.
API_TOKEN_SCOPES: tuple[str, ...] = (
    SCOPE_API_FULL,
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    SCOPE_API_READ,
)
API_TOKEN_SCOPE_CHOICES = [(scope, scope) for scope in API_TOKEN_SCOPES]

# Upper bound (days) on ``expires_at`` for a token carrying the ``mcp:read``
# scope (#2764). The blast-radius rule (#1713) only rejects a *null* expiry —
# nothing stopped a caller from minting a functionally non-expiring token
# (e.g. ``expires_at=9999-01-01``), which defeats the "leaked read credential
# is self-limiting" intent the null check exists for. `legacy:full` tokens are
# intentionally unaffected: they predate scopes and legitimately never expire.
MCP_READ_TOKEN_MAX_EXPIRY_DAYS = 365

# The same bound for ``api:read``, for the same reason: a leaked read credential leaves
# no trace in the data, so nothing but its expiry is guaranteed to end it (ADR-1722).
API_READ_TOKEN_MAX_EXPIRY_DAYS = MCP_READ_TOKEN_MAX_EXPIRY_DAYS

# Default cap on the number of *active* personal access tokens (PATs) a single
# user may hold at once (ADR-0214, issue #648). "Active" = owner-scoped, not
# revoked, not soft-deleted, not past expiry. Bounds the blast radius of a leaked
# account and keeps the /me/api-tokens/ list navigable; mirrors the count-gate
# precedent used for per-task comments. This is only the DEFAULT — the enforced
# value is read from ``settings.TRUEPPM_MAX_PERSONAL_ACCESS_TOKENS`` at request
# time (#2021, ADR-0497), so an operator can retune it per deployment; Enterprise
# can later raise/lower it via policy.
MAX_PERSONAL_ACCESS_TOKENS = 10


def _default_api_token_scopes() -> list[str]:
    """Default scope set for a newly minted token.

    A callable (not a literal list) so the default survives a migration squash
    and no two tokens share a mutable list instance. Defaults to the full
    scope under its non-legacy name (#4388), preserving the pre-scopes behavior
    for any caller that does not opt into a narrower scope.
    """
    return [SCOPE_API_FULL]


def normalize_token_scopes(scopes: Iterable[str] | None) -> frozenset[str]:
    """Return a token's scopes with ``legacy:full`` read as ``api:full``.

    The normalization happens on read rather than in the stored column so that
    backfilled rows and tokens minted by scripts that still send ``legacy:full``
    keep working unchanged, and so the API echoes back exactly what was minted.
    """
    return frozenset(SCOPE_API_FULL if s == SCOPE_LEGACY_FULL else s for s in scopes or ())


def has_full_scope(scopes: Iterable[str] | None) -> bool:
    """Whether a scope list grants the unrestricted scope, under either name."""
    return SCOPE_API_FULL in normalize_token_scopes(scopes)


class ApiToken(VersionedModel):
    """API token for inbound integrations — polymorphically scoped to either
    a Project or a Program (ADR-0068 + ADR-0076 extension).

    The raw token is shown exactly once at creation, then stored as a SHA-256 hex
    digest in ``token_hash``.  Lookup is O(1) via the unique index on the hash;
    a non-match returns no row, which prevents the timing-attack class that
    constant-time string compare would defend against.

    ``token_prefix`` carries the first 8 hex chars of the raw token so audit-log
    entries can identify which token was used without revealing it.  The
    ``tppm_`` prefix on the raw token is greppable for secret-scanners
    (GitGuardian, GitHub) but is *not* stored — only the random portion counts.

    **Scope**: exactly one of ``project`` or ``program`` is set. A program-scoped
    token authorizes inbound writes into a project within that program only
    when the token's minter also holds a live ``ProjectMembership`` on that
    specific project AND that membership's role is Member or above (#4324,
    #4331), checked at request time (``IsTokenForProject``); the caller
    specifies the target project on each request via the URL. A minter who is
    a live member but Viewer-only cannot write through this path, and the
    minter must also hold a live Member+ ``ProgramMembership`` on the program
    (#4584). The DB
    constraint enforces the XOR — neither both-set nor both-null is a valid
    row. A project-scoped token gets its own request-time check
    (``IsTokenForProject``, #4334): the Member+ floor is applied to the role on
    the minter's most recent ``ProjectMembership`` row for the token's project,
    live or soft-deleted. A minter demoted to Viewer loses write authority on
    the next request; a minter removed while still Member+ keeps a working
    token (the org-asset, survives-off-boarding contract in
    ``workspace-settings.md``); a minter demoted and then removed — including
    by self-removal — stays refused. A token whose minter's account was
    deleted (``created_by`` NULL) is refused on the write endpoints by
    ``IsAuthenticated``, because the authenticator resolves it to
    ``AnonymousUser`` — pre-existing behavior, not part of #4334.

    ``status_map`` is immutable after creation by design: changing it requires
    minting a new token and revoking the old one, so the team can see (via the
    audit log + broadcast) when their status mapping changes.  Prevents the
    silent-remap-of-done failure mode (Morgan's 🟡 VoC concern).

    The DB table is kept at ``projects_api_token`` for migration safety —
    renaming the table would require coordinated cutovers; the Python class
    rename is purely cosmetic at the DB level.
    """

    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="api_tokens",
        null=True,
        blank=True,
        help_text="Set when the token authorizes writes into a single project. "
        "Exactly one of project/program is non-null (DB constraint).",
    )
    program = models.ForeignKey(
        _PROGRAM_MODEL,
        on_delete=models.CASCADE,
        related_name="api_tokens",
        null=True,
        blank=True,
        help_text="Set when the token authorizes writes into any project within "
        "this program. Exactly one of project/program is non-null (DB constraint).",
    )
    name = models.CharField(
        max_length=128,
        help_text="Human-readable label (e.g. 'Jira Production').  Not unique.",
    )
    token_prefix = models.CharField(
        max_length=8,
        db_index=True,
        help_text="First 8 hex chars of the raw token (for audit identification).",
    )
    token_hash = models.CharField(
        max_length=64,
        unique=True,
        help_text="SHA-256 hex digest of the raw token.",
    )
    status_map = models.JSONField(
        default=dict,
        blank=True,
        help_text="Maps external source-status strings → TaskStatus values.  "
        "Empty dict falls back to the default map: "
        "{'todo': 'NOT_STARTED', 'in_progress': 'IN_PROGRESS', 'done': 'COMPLETE'}.",
    )
    scopes = ArrayField(
        models.CharField(max_length=64, choices=API_TOKEN_SCOPE_CHOICES),
        default=_default_api_token_scopes,
        blank=True,
        help_text="Capabilities this token grants. 'api:full' is the "
        "unrestricted scope (and a superset satisfying any read scope); "
        "'legacy:full' is the same scope under its original name, still accepted; "
        "'mcp:read' grants read-only access to the MCP-wrapped viewsets "
        "and is rejected at every write path; 'webhooks:manage' grants create, "
        "read, update, delete and test-ping of outbound webhooks and nothing else; "
        "'api:read' grants read-only access to one project or program and is refused "
        "on every write.",
    )
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="personal_api_tokens",
        help_text="Set for a user-scoped Personal Access Token (ADR-0214). The "
        "token acts as this user, so RBAC applies exactly as their session would. "
        "CASCADE — a deleted account takes its full-access credentials with it. "
        "Exactly one of project/program/owner is non-null (DB constraint).",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="api_tokens_created",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    last_used_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="Updated by the authenticator on each successful inbound request.",
    )
    expires_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="Optional expiry (ADR-0214). Null = non-expiring. The "
        "authenticator rejects a token whose expiry is in the past. 'mcp:read' and "
        "'api:read' tokens require one.",
    )
    revoked_at = models.DateTimeField(
        null=True,
        blank=True,
        db_index=True,
        help_text="Set when an Admin/PM revokes the token.  Non-null = inactive.",
    )
    # Agent control plane (#4814). Meaningful only for an agent token (owner-scoped,
    # not full scope). Kept on the token row rather than a side table so the MCP guard
    # reads them from the row the authenticator already loaded on this request: there
    # is no cache to invalidate, so a pause or revoke takes effect on the next call.
    agent_paused_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="Set while the agent is paused; every call it makes is refused.",
    )
    agent_paused_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
        help_text="Who paused the agent. Shown to people, never sent to the agent.",
    )
    agent_scope = models.JSONField(
        null=True,
        blank=True,
        help_text="Capability grant, area → none|read|propose (agent_scope.py). "
        "Null = the default grant: read on every area.",
    )

    class Meta:
        db_table = "projects_api_token"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["project", "revoked_at"]),
            models.Index(fields=["program", "revoked_at"]),
            models.Index(fields=["owner", "revoked_at"]),
        ]
        constraints = [
            models.CheckConstraint(
                # Three-way scope XOR (ADR-0214): exactly one of project / program /
                # owner is non-null. This is a *relaxation* of the original
                # project-XOR-program rule — every existing (project XOR program) row
                # still satisfies it, so it is safe on shipped data with no data
                # migration. The invariant prevents an ambiguous "confused deputy"
                # credential (e.g. project + owner both set) at the database layer:
                # a token authorizes exactly one scope, never a mixture.
                condition=(
                    Q(project__isnull=False, program__isnull=True, owner__isnull=True)
                    | Q(project__isnull=True, program__isnull=False, owner__isnull=True)
                    | Q(project__isnull=True, program__isnull=True, owner__isnull=False)
                ),
                name="api_token_scope_xor",
            ),
        ]

    def __str__(self) -> str:
        if self.owner_id is not None:
            return f"ApiToken({self.token_prefix}…, owner={self.owner_id})"
        if self.program_id is not None:
            return f"ApiToken({self.token_prefix}…, program={self.program_id})"
        return f"ApiToken({self.token_prefix}…, project={self.project_id})"

    @property
    def is_program_scoped(self) -> bool:
        """True when this token authorizes writes into any project in a program."""
        return self.program_id is not None

    @property
    def is_personal(self) -> bool:
        """True when this is a user-scoped Personal Access Token (ADR-0214)."""
        return self.owner_id is not None

    @property
    def is_expired(self) -> bool:
        """True when a non-null ``expires_at`` is in the past.

        Mirrors the authenticator's expiry filter so the serializer and the cap
        counter agree on what "active" means — an expired token is inactive even
        though ``revoked_at`` is still null.
        """
        return self.expires_at is not None and self.expires_at <= timezone.now()

    @classmethod
    def active_personal_tokens_for(cls, user: Any) -> models.QuerySet[ApiToken]:
        """Return a user's currently-active Personal Access Tokens (ADR-0214).

        "Active" means owner-scoped to ``user``, not revoked, not soft-deleted, and
        not past its expiry — the exact set the ``/me/api-tokens/`` cap counts and
        the password-change revocation sweeps. Centralizing the definition here
        keeps the authenticator, the create cap, and the serializer's ``is_expired``
        from drifting apart.

        Args:
            user: The account whose active PATs to return.

        Returns:
            A queryset of the user's active ``ApiToken`` rows (newest first).
        """
        now = timezone.now()
        return cls.objects.filter(
            owner=user,
            is_deleted=False,
            revoked_at__isnull=True,
        ).filter(Q(expires_at__isnull=True) | Q(expires_at__gt=now))


# Backwards-compat alias for any external code that still imports the old name.
# Slated for removal in 0.4 once the rename has propagated through downstream
# consumers (Helm chart, OSS contrib docs).
ProjectApiToken = ApiToken


def is_agent_token(auth: object) -> TypeGuard[ApiToken]:
    """Whether ``auth`` is an *agent* (MCP) credential rather than a human's own (#2877).

    The whole MCP control layer — the operator kill switch (ADR-0497), the team
    read opt-out (ADR-0678), the read-only method guard, the row filtering, the
    agent-action audit — exists to govern **agent** traffic. Every one of those
    controls used to discriminate on ``isinstance(auth, ApiToken)``, and while an
    ``ApiToken`` on those views could only ever be an agent that was the same
    question. #2547 made ``legacy:full`` a first-class *general* API credential —
    "the user's own CI script", authenticated by
    ``OwnerScopedApiTokenAuthentication`` and confined to its owner's own RBAC —
    and no guard was taught the difference, so every MCP control silently applied
    to it: writes 403'd across the core CRUD API and the kill switch blanked its
    reads to ``count: 0`` (#2877). This predicate is the one place that
    distinction is made, so the guards cannot drift apart from each other.

    The test is *"does this token carry the full scope?"* (``api:full``, or its
    original spelling ``legacy:full`` — :func:`has_full_scope`), negated — deliberately
    **not** *"does it carry ``mcp:read``?"* — so it fails **closed**: a token with
    no scopes, or carrying some future narrower scope, is treated as an agent and
    stays confined to the read-only surface. Only the explicit full-authority
    scope opts out, and that scope is exactly the one whose meaning is "acts as
    the owner, with the owner's permissions and nothing more."

    A token carrying *both* scopes resolves to full authority (not an agent). New
    mints reject the combination as incoherent
    (``MyApiTokenCreateSerializer.validate_scopes``), but a row predating that
    validation must resolve somewhere, and full authority is the honest reading:
    ``legacy:full`` already granted everything ``mcp:read`` does, so treating such
    a token as an agent would restrict a credential that was never restricted.

    The residual gap this predicate creates, stated so it is not rediscovered as a
    surprise: because the agent controls no longer bind ``legacy:full``, an operator's
    instance kill switch does not reach a member who points an MCP client at a
    ``legacy:full`` token. That gap is not closable here — restraining ``legacy:full``
    is what #2877 removed — but it no longer travels silently: ``GET /auth/me/`` now
    echoes the caller's own scopes and this predicate's verdict
    (``MeSerializer.get_token``), and ``trueppm-mcp`` refuses to boot on a non-agent
    token rather than running unprotected (#2938).

    Typed as a ``TypeGuard`` so a caller that branches on it also gets ``auth`` narrowed
    to ``ApiToken`` and can read ``.pk``/``.owner`` without a second ``isinstance``.
    ``TypeGuard`` narrows the **positive** branch only, so a guard written as
    ``if not is_agent_token(x): return`` still needs its own ``isinstance`` if it goes on
    to touch attributes.
    """
    if not isinstance(auth, ApiToken):
        return False
    return not has_full_scope(auth.scopes)


class InboundTaskLink(VersionedModel):
    """One row per (project, source, external_id) — links a Task to its external origin.

    The unique constraint is partial on ``is_deleted=False`` so a re-push of the
    same external_id after the Task is soft-deleted creates a new link + new
    Task.  The historical link row is preserved for audit.

    ``parent_external_id`` records the external system's parent (e.g. Jira epic
    key) so the receiver can re-establish hierarchy when the parent's own link
    row arrives.  Resolution happens at write time: if a matching parent link
    exists in the same (project, source) scope, the new Task is created as a
    subtask under the parent's wbs_path.  No match → flat BACKLOG item.

    ``pending_assignee_email`` is populated when the inbound assignee_email
    does not match any project member.  The PM-visible
    ``unresolved_assignee_count`` field on the project detail response surfaces
    this so PMs have a triage signal (Sarah's 🟡 VoC concern).

    ``created_via_token`` and ``last_synced_via_token`` are SET_NULL so token
    deletion does not cascade-delete the link rows that depended on it.
    """

    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="inbound_links",
    )
    task = models.ForeignKey(
        Task,
        on_delete=models.CASCADE,
        related_name="inbound_links",
    )
    source = models.CharField(
        max_length=32,
        help_text="External source key — 'jira', 'linear', 'github', 'custom'.",
    )
    external_id = models.CharField(
        max_length=255,
        help_text="The external system's identifier (e.g. 'PROJ-123').",
    )
    external_url = models.URLField(  # noqa: DJ001 — null distinguishes "not provided" from ""
        max_length=2000,
        null=True,
        blank=True,
        help_text="Optional canonical URL of the external task.",
    )
    parent_external_id = models.CharField(  # noqa: DJ001
        max_length=255,
        null=True,
        blank=True,
        help_text="External system's parent identifier (e.g. Jira epic key).",
    )
    pending_assignee_email = models.EmailField(  # noqa: DJ001
        max_length=254,
        null=True,
        blank=True,
        help_text="Set when assignee_email did not match a project member.  "
        "Resolved on a subsequent push if the user joins the project.",
    )
    created_via_token = models.ForeignKey(
        ProjectApiToken,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_links",
    )
    last_synced_via_token = models.ForeignKey(
        ProjectApiToken,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    last_synced_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_inbound_task_link"
        ordering = ["-last_synced_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["project", "source", "external_id"],
                condition=Q(is_deleted=False),
                name="uniq_inbound_link_per_source",
            ),
        ]
        indexes = [
            models.Index(
                fields=["project", "pending_assignee_email"],
                condition=Q(is_deleted=False, pending_assignee_email__isnull=False),
                name="inbound_link_pending_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"InboundTaskLink({self.source}:{self.external_id} → task={self.task_id})"


class ApiTokenAuditAction(models.TextChoices):
    MINTED = "minted", "Minted"
    REVOKED = "revoked", "Revoked"
    USED = "used", "Used"


class ApiTokenAuditEntry(models.Model):
    """Append-only audit log for project API token lifecycle and use.

    Resolves Marcus + Morgan VoC 🟡: every mint/revoke/use is queryable for the
    auditor and visible to project members.  Status-map changes are not a
    distinct action because status_map is immutable (a change requires a new
    token, which lands as a ``minted`` entry).

    ``token_prefix`` is denormalized so the row remains identifiable after the
    parent token is deleted (FK is SET_NULL).  Plain models.Model (not
    VersionedModel) — audit rows are not synced to mobile.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    # Scope mirrors ApiToken: project XOR program (ADR-0076 program extension).
    # project becomes nullable so program-scoped tokens can be audited; existing
    # rows are all project-scoped and satisfy the XOR (program null).
    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="api_token_audit",
        null=True,
        blank=True,
    )
    program = models.ForeignKey(
        _PROGRAM_MODEL,
        on_delete=models.CASCADE,
        related_name="api_token_audit",
        null=True,
        blank=True,
    )
    # owner-scoped audit rows record Personal Access Token mint/revoke events
    # (ADR-0214). CASCADE so a deleted account's audit trail dies with it, matching
    # ApiToken.owner. Existing rows are all project/program-scoped (owner null).
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="personal_api_token_audit",
        null=True,
        blank=True,
    )
    token = models.ForeignKey(
        ProjectApiToken,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="audit_entries",
    )
    token_prefix = models.CharField(
        max_length=8,
        help_text="Denormalized — preserved after token deletion.",
    )
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        help_text="The user who performed the action.  NULL for 'used' entries "
        "(inbound requests have no Django user — the actor is the token itself).",
    )
    action = models.CharField(max_length=16, choices=ApiTokenAuditAction.choices)
    source_ip = models.GenericIPAddressField(null=True, blank=True)
    detail = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        db_table = "projects_api_token_audit"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["project", "-created_at"], name="api_token_audit_proj_idx"),
            models.Index(fields=["program", "-created_at"], name="api_token_audit_prog_idx"),
            # The owner scope's counterpart, added with its reader (#2878). Owner-scoped
            # rows existed from ADR-0214 but nothing queried them, so the composite that
            # the other two scopes have was never needed; `MyApiTokenAuditView` runs
            # exactly this shape (`filter(owner=…).order_by("-created_at")`, plus the
            # paginator's COUNT).
            models.Index(fields=["owner", "-created_at"], name="api_token_audit_owner_idx"),
        ]
        constraints = [
            models.CheckConstraint(
                # Three-way scope XOR — mirrors ApiToken (ADR-0214): exactly one of
                # project / program / owner is non-null. A pure relaxation of the
                # original project-XOR-program rule; every shipped row (all
                # project/program-scoped) still satisfies it, so no data migration.
                condition=(
                    Q(project__isnull=False, program__isnull=True, owner__isnull=True)
                    | Q(project__isnull=True, program__isnull=False, owner__isnull=True)
                    | Q(project__isnull=True, program__isnull=True, owner__isnull=False)
                ),
                name="api_token_audit_scope_xor",
            ),
        ]

    def __str__(self) -> str:
        if self.owner_id is not None:
            scope = f"owner={self.owner_id}"
        elif self.program_id is not None:
            scope = f"program={self.program_id}"
        else:
            scope = f"project={self.project_id}"
        return f"ApiTokenAuditEntry({self.action} {self.token_prefix} {scope})"


class TaskDurationChangeEvent(models.Model):
    """Append-only audit of a duration change and its percent-complete outcome (ADR-0151, #414).

    Plain ``models.Model`` (not ``VersionedModel``) — like ``ApiTokenAuditEntry``
    these are audit rows, never synced to mobile. Exactly one row is written, in
    the same transaction as the triggering task update, whenever a user edit
    changes ``Task.duration`` on a task with ``percent_complete > 0``. The
    effective :class:`DurationChangePercentPolicy` decides whether ``%`` was kept
    (``percent_complete_after`` null) or prorated (``percent_complete_after`` set);
    ``confirm`` keeps ``%`` server-side and defers the re-estimate to the client.

    Feeds the ``task_duration_changed`` WS event and the
    ``GET /api/v1/tasks/{id}/duration-events/`` read action; the future unified
    activity timeline (ADR-0096) consumes the same rows.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(
        Task,
        on_delete=models.CASCADE,
        related_name="duration_change_events",
    )
    # SET_NULL (not CASCADE): the audit row must outlive the actor's account
    # deletion. Null for non-user sources (reserved for cpm_cascade, ADR-0151 §5).
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
        help_text="The user who changed the duration. NULL for automated sources.",
    )
    old_duration = models.IntegerField(help_text="Working-day duration before the change.")
    new_duration = models.IntegerField(help_text="Working-day duration after the change.")
    percent_complete_at_change = models.FloatField(
        help_text="percent_complete immediately before the duration changed."
    )
    # Set only when the policy mutated % (prorate); null for keep/confirm so a
    # reader distinguishes "policy changed the number" from "policy left it alone".
    percent_complete_after = models.FloatField(null=True, blank=True)
    policy_applied = models.CharField(
        max_length=16,
        choices=DurationChangePercentPolicy.choices,
    )
    source = models.CharField(
        max_length=16,
        choices=DurationChangeSource.choices,
        default=DurationChangeSource.USER_EDIT,
    )
    # The active sprint the task was in at change time, for burndown / changes-log
    # surfacing (ADR-0151 §6). SET_NULL so the row outlives the sprint; null when
    # the task was not in an active sprint.
    sprint = models.ForeignKey(
        "projects.Sprint",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        db_table = "projects_task_duration_change_event"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["task", "-created_at"], name="task_dur_evt_task_idx"),
            # Serves the per-sprint changes-log read (issue 1254): filter by sprint,
            # newest first. Rows persist for the project's lifetime (sprint FK is
            # SET_NULL), so the filter must be an index range scan, not a table scan.
            models.Index(fields=["sprint", "-created_at"], name="task_dur_evt_sprint_idx"),
        ]

    def __str__(self) -> str:
        return (
            f"TaskDurationChangeEvent(task={self.task_id} "
            f"{self.old_duration}->{self.new_duration}d {self.policy_applied})"
        )


class TaskActivityEventType(models.TextChoices):
    """Event types persisted in :class:`TaskActivityEvent` (ADR-0207, #1604)."""

    CPM_RECALCULATED = "cpm_recalculated", "CPM Recalculated"
    BASELINE_DRIFT_DETECTED = "baseline_drift_detected", "Baseline Drift Detected"
    RISK_LINKED = "risk_linked", "Risk Linked"
    RISK_UNLINKED = "risk_unlinked", "Risk Unlinked"
    # TaskResource is a through-table with no HistoricalRecords (like RiskTask), so the
    # assignment change is recorded here rather than read from history (ADR-0394, #1886).
    ASSIGNEE_ADDED = "assignee_added", "Assignee Added"
    ASSIGNEE_REMOVED = "assignee_removed", "Assignee Removed"
    ASSIGNEE_UNITS_CHANGED = "assignee_units_changed", "Assignee Allocation Changed"


class TaskActivityEvent(models.Model):
    """Append-only per-task source for schedule-shift and risk-link events (ADR-0207, #1604).

    Plain ``models.Model`` (not ``VersionedModel``) — like ``TaskDurationChangeEvent``
    these are audit rows, never synced to mobile. Each row backs one of the three
    ``?include=`` activity-feed event types (issue #413) that previously had no OSS
    per-task source and so were deliberately skipped:

    * ``cpm_recalculated`` — CPM writes only the history-excluded ``early_*`` /
      ``late_*`` fields via ``bulk_update`` (see ``scheduling.tasks``), so a recompute
      leaves no HistoricalTask row; this model records the shift instead.
    * ``baseline_drift_detected`` — drift was computed on the fly and never persisted;
      one row is written the moment a task crosses from within-baseline to drifted.
    * ``risk_linked`` / ``risk_unlinked`` — the ``RiskTask`` through-table carries no
      timestamp, actor, or unlink record, so the link/unlink is captured here.

    ``detail`` holds the ``{event_type, actor, timestamp, detail}`` feed row's ``detail``
    payload verbatim (its shape varies by ``event_type`` — see the emit sites). ``actor``
    is null for system events (CPM writeback and baseline-drift crossings run in Celery
    with no request user); it is the acting member for risk link/unlink.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="activity_events")
    # SET_NULL (not CASCADE): the audit row must outlive the actor's account deletion.
    # Null for system sources (cpm_recalculated, baseline_drift_detected).
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
        help_text="The member who caused the event. NULL for system events (CPM/baseline).",
    )
    event_type = models.CharField(max_length=32, choices=TaskActivityEventType.choices)
    detail = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        db_table = "projects_task_activity_event"
        ordering = ["-created_at"]
        indexes = [
            # Serves the per-task, per-token newest-first read in
            # views._build_activity_events, which always filters event_type__in for
            # a token (schedule / risks). event_type sits between task and the sort
            # key so each token's subset is an index range scan, not a full-task scan
            # of a table dominated by cpm_recalculated rows.
            models.Index(
                fields=["task", "event_type", "-created_at"], name="task_activity_evt_idx"
            ),
        ]

    def __str__(self) -> str:
        return f"TaskActivityEvent(task={self.task_id} {self.event_type})"


# ---------------------------------------------------------------------------
# Task collaboration — ADR-0075
#   TaskAttachment, TaskComment, CommentAcknowledgement, CommentReaction
# ---------------------------------------------------------------------------


def _task_attachment_upload_to(instance: TaskAttachment, filename: str) -> str:
    """Year/month-partitioned upload path scoped by task UUID.

    Filename collisions are impossible because the row UUID prefixes the
    storage key — see TaskAttachment.save() override.
    """
    return f"attachments/{instance.task_id}/{instance.id}_{filename}"


class TaskAttachment(models.Model):
    """File or external link attached to a task. First-class (ADR-0075 §A.1).

    Plain Model (not VersionedModel) — synced via direct REST in 0.2; mobile
    WatermelonDB integration deferred to post-ADR-0026. Soft-delete preserves
    `[[attachment:uuid]]` comment references — rendered as
    "(deleted attachment)" rather than 404.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="attachments")

    # XOR: file XOR external_url (DB CheckConstraint below). Locked constraints
    # from ADR-0075 threat-model pass: 100 MB max file size; allow-listed MIME
    # types enforced at upload handler (TaskAttachmentSerializer). file uses
    # the FileField default convention (empty string = "no file"), so the XOR
    # check compares against "" rather than NULL.
    file = models.FileField(upload_to=_task_attachment_upload_to, blank=True, default="")
    file_name = models.CharField(max_length=255, blank=True, default="")
    file_size = models.BigIntegerField(null=True, blank=True)  # bytes
    file_mime = models.CharField(max_length=128, blank=True, default="")
    # Empty string = no external URL (Django convention DJ001).
    external_url = models.URLField(max_length=2048, blank=True, default="")
    external_title = models.CharField(max_length=255, blank=True, default="")

    is_pinned = models.BooleanField(default=False)
    uploaded_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="uploaded_attachments",
    )
    # OSS-side accountability hook — captures actor without full Enterprise
    # audit trail (trueppm-enterprise#113 covers immutable log).
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="deleted_attachments",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    is_deleted = models.BooleanField(default=False, db_index=True)
    deleted_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_taskattachment"
        ordering = ["-is_pinned", "-created_at"]
        constraints = [
            # file XOR external_url: exactly one of the two must be set.
            # Both fields default to "" (per Django convention DJ001 — no
            # nullable string-based columns).
            models.CheckConstraint(
                condition=(
                    (~models.Q(file="") & models.Q(external_url=""))
                    | (models.Q(file="") & ~models.Q(external_url=""))
                ),
                name="taskattachment_file_xor_url",
            ),
        ]
        indexes = [
            models.Index(
                fields=["task", "is_deleted", "-created_at"], name="ix_attach_task_recent"
            ),
        ]

    def __str__(self) -> str:
        kind = "url" if self.external_url else "file"
        return f"TaskAttachment({kind}, task={self.task_id})"

    @property
    def project_id(self) -> Any:
        # The RBAC helpers (`_get_project_id_from_obj`) traverse `obj.project_id`
        # to enforce object-level membership. TaskAttachment is task-scoped, so
        # we surface the parent project's id through this property — keeps the
        # permission classes unchanged.
        return self.task.project_id

    def soft_delete(self, *, actor: Any | None = None) -> None:
        """Soft-delete preserves `[[attachment:uuid]]` references in comments."""
        self.is_deleted = True
        self.deleted_at = timezone.now()
        self.deleted_by = actor
        self.save(update_fields=["is_deleted", "deleted_at", "deleted_by"])


class TaskComment(models.Model):
    """Append-only comment thread on a task (ADR-0075 §A.2).

    Mirrors RiskComment (ADR-0044) shape — plain Model, immutable after the
    15-min edit window. Single-level reply nesting enforced at the serializer
    layer (parent.parent_id must be NULL).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="comments")
    parent = models.ForeignKey(
        "self",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="replies",
    )
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="task_comments",
    )
    # Renderable markdown — supports @mention syntax and [[attachment:uuid]]
    # references. Body length capped at 10 000 chars in the serializer
    # (ADR-0075 locked constraint #3). HTML is escaped at render time.
    body = models.TextField()
    edited_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    is_deleted = models.BooleanField(default=False)
    deleted_at = models.DateTimeField(null=True, blank=True)
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="deleted_task_comments",
    )

    class Meta:
        db_table = "projects_taskcomment"
        ordering = ["created_at"]
        indexes = [
            models.Index(
                fields=["task", "is_deleted", "created_at"], name="ix_comment_task_chrono"
            ),
            # Board card search matches comment bodies with ``icontains`` (#3058);
            # a trigram GIN is what lets ILIKE '%q%' use an index.
            GinIndex(fields=["body"], opclasses=["gin_trgm_ops"], name="comment_body_trgm"),
        ]

    def __str__(self) -> str:
        return f"TaskComment({self.id}, task={self.task_id})"

    @property
    def project_id(self) -> Any:
        # See TaskAttachment.project_id — surfaces task.project_id so the RBAC
        # helpers can enforce object-level membership without bespoke wiring.
        return self.task.project_id

    def soft_delete(self, *, actor: Any | None = None) -> None:
        self.is_deleted = True
        self.deleted_at = timezone.now()
        self.deleted_by = actor
        self.save(update_fields=["is_deleted", "deleted_at", "deleted_by"])


# Text search configuration for note search (#751). ``english`` so "blocker" finds
# "blockers"; ``simple`` does no stemming. The index and the query must use the same
# expression, or PostgreSQL silently stops using the index.
TASK_NOTE_SEARCH_CONFIG = "english"
TASK_NOTE_SEARCH_VECTOR = SearchVector("body", config=TASK_NOTE_SEARCH_CONFIG)


class TaskNote(models.Model):
    """Per-author, append-with-edit-window note on a task (ADR-0143, #740).

    The collaborative *why/decision log* for a task — distinct from the legacy
    ``Task.notes`` scalar (machine-written description/scratch + MSPDI/seed/sync
    target, kept as-is) and from ``TaskComment`` (threaded discussion). Modeled
    on ``TaskComment``: plain Model, immutable after the 15-min self-edit window,
    soft-deleted. NOT a ``VersionedModel`` and NOT in the sync union — immutable
    rows make ``server_version`` moot (ADR-0044 reasoning) and there is no mobile
    consumer yet; clients reconcile via REST refetch + WS broadcast.

    ``related_name="notes_log"`` deliberately avoids the existing ``Task.notes``
    scalar attribute. ``decision`` is the additive seam for #748 (sprint-bound
    Decisions) — the column lands now, exposed read-only, so #748 needs no second
    migration; it is not toggleable in #740.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="notes_log")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="task_notes",
    )
    # Plain text. Length capped in the serializer (MAX_NOTE_BODY_CHARS); HTML is
    # escaped at render time on the web client (no markdown/@mention in #740).
    body = models.TextField()
    # Pin is curation, not authorship — any project writer (Member+) may toggle it
    # and it is exempt from the edit window. Drives the "-pinned" lead in ordering.
    pinned = models.BooleanField(default=False)
    # Seam for #748 — see class docstring. Read-only in the #740 serializer.
    decision = models.BooleanField(default=False)
    edited_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    is_deleted = models.BooleanField(default=False)
    deleted_at = models.DateTimeField(null=True, blank=True)
    deleted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="deleted_task_notes",
    )

    class Meta:
        db_table = "projects_tasknote"
        # Pinned-first, then newest — the list endpoint returns this order directly.
        ordering = ["-pinned", "-created_at"]
        indexes = [
            models.Index(
                fields=["task", "is_deleted", "-created_at"], name="ix_tasknote_task_recent"
            ),
            GinIndex(TASK_NOTE_SEARCH_VECTOR, name="ix_tasknote_body_fts"),
        ]

    def __str__(self) -> str:
        return f"TaskNote({self.id}, task={self.task_id})"

    @property
    def project_id(self) -> Any:
        # See TaskAttachment.project_id — surfaces task.project_id so the RBAC
        # helpers (`_get_project_id_from_obj`) enforce object-level membership
        # without bespoke wiring.
        return self.task.project_id

    def soft_delete(self, *, actor: Any | None = None) -> None:
        self.is_deleted = True
        self.deleted_at = timezone.now()
        self.deleted_by = actor
        self.save(update_fields=["is_deleted", "deleted_at", "deleted_by"])


class CommentAcknowledgement(models.Model):
    """First-class "I saw this / I'm on it" signal (ADR-0075 §A.3).

    Structurally separate from CommentReaction per Morgan VoC blocker —
    acknowledgements are queryable by team but NOT by PMO (enforced in
    viewset). Never triggers a notification.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    comment = models.ForeignKey(
        TaskComment, on_delete=models.CASCADE, related_name="acknowledgements"
    )
    # CASCADE: an unattributed acknowledgement has no archival value once the
    # user is hard-deleted (differs from comment authorship — the comment text
    # survives the user via SET_NULL on TaskComment.author).
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="comment_acknowledgements",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_commentacknowledgement"
        constraints = [
            models.UniqueConstraint(
                fields=["comment", "user"],
                name="uq_commentack_comment_user",
            ),
        ]
        ordering = ["created_at"]

    def __str__(self) -> str:
        return f"CommentAcknowledgement(comment={self.comment_id}, user={self.user_id})"

    @property
    def project_id(self) -> Any:
        return self.comment.task.project_id


class CommentReaction(models.Model):
    """Lightweight emoji reaction (ADR-0075 §A.4).

    Structurally separate from CommentAcknowledgement — reactions are chatter,
    queryable by anyone in the project, NEVER trigger notifications. 0.2 allow-
    list is single emoji ("👍") enforced in serializer; expanded picker is 0.3.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    comment = models.ForeignKey(TaskComment, on_delete=models.CASCADE, related_name="reactions")
    # CASCADE: same rationale as CommentAcknowledgement — an unattributed
    # reaction is noise once the user is hard-deleted.
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="comment_reactions",
    )
    emoji = models.CharField(max_length=16)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "projects_commentreaction"
        constraints = [
            models.UniqueConstraint(
                fields=["comment", "user", "emoji"],
                name="uq_commentreaction_comment_user_emoji",
            ),
        ]
        ordering = ["created_at"]

    def __str__(self) -> str:
        return f"CommentReaction({self.emoji}, comment={self.comment_id}, user={self.user_id})"

    @property
    def project_id(self) -> Any:
        return self.comment.task.project_id


# ---------------------------------------------------------------------------
# Project custom fields (#521)
# ---------------------------------------------------------------------------


class CustomFieldType(models.TextChoices):
    """Type of a project-scoped custom field.

    SINGLE_SELECT / MULTI_SELECT require non-empty ``options``; all others
    must leave ``options`` as an empty list.  USER carries a person reference
    (no options).  BOOLEAN is a checkbox.  Values for these fields are not
    yet persisted on tasks — that ships in a follow-up (custom-field values
    on TaskCustomFieldValue).
    """

    TEXT = "TEXT", "Text"
    NUMBER = "NUMBER", "Number"
    DATE = "DATE", "Date"
    SINGLE_SELECT = "SINGLE_SELECT", "Single-select"
    MULTI_SELECT = "MULTI_SELECT", "Multi-select"
    USER = "USER", "Person"
    BOOLEAN = "BOOLEAN", "Boolean"


# Soft cap on number of custom fields per project — defensive against admin
# sprawl. Mirrors typical PPM tool limits; raise if a real customer hits it.
PROJECT_CUSTOM_FIELD_MAX = 32


class ProjectCustomField(models.Model):
    """Project-scoped custom field definition for tasks (#521).

    This model stores *definitions only* (name + type + required + options).
    Per-task values come in a follow-up. Built-in fields (Phase, Owner,
    Duration, Risk, Critical-path) are not modeled here — they're a static
    catalog in the web client that the Fields settings page stitches above
    the dynamic custom list.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project,
        on_delete=models.CASCADE,
        related_name="custom_fields",
    )
    name = models.CharField(max_length=64)
    field_type = models.CharField(max_length=16, choices=CustomFieldType.choices)
    required = models.BooleanField(default=False)
    # Choice list for SINGLE_SELECT / MULTI_SELECT — list of {value, label, color?}.
    # Empty list for every other type; the serializer enforces the constraint.
    options = models.JSONField(default=list, blank=True)
    # Display order on the Workflow settings page. Drag-to-reorder is implemented
    # by issuing PATCHes on individual rows; no dedicated reorder endpoint.
    order = models.PositiveSmallIntegerField(default=0, db_index=True)
    # Opt-in to rendering this field's value on the board card face (#2143/#1989).
    # Off by default so cards stay scannable — a Scheduler+ author flips it per
    # field; the board card treats custom fields as the lowest-priority, first-to-
    # collapse content (see docs/design/board-card-custom-fields.md).
    show_on_card = models.BooleanField(default=False)
    server_version = models.BigIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_projectcustomfield"
        ordering = ["order", "name"]
        constraints = [
            # Case-insensitive uniqueness so "Vendor" / "vendor" can't both exist.
            models.UniqueConstraint(
                Lower("name"),
                "project",
                name="unique_custom_field_name_per_project_ci",
            ),
        ]
        indexes = [models.Index(fields=["project", "order"])]
        verbose_name = "project custom field"
        verbose_name_plural = "project custom fields"

    def __str__(self) -> str:
        return f"ProjectCustomField({self.project_id}, {self.name!r}, {self.field_type})"


class TaskCustomFieldValue(models.Model):
    """A typed per-task value for one ProjectCustomField (#2143, ADR-0528).

    One row per ``(task, field)``. Exactly one ``value_*`` column is meaningful per
    row, chosen by ``field.field_type``; the rest stay at their empty default. Typed
    columns (rather than a single JSON blob) buy DB-level typing and — the deciding
    factor — a *real* FK for USER-typed values: a person value is integrity-checked
    on write and set null when the referenced user is removed, so the card renders
    nothing instead of dangling on an orphaned id.

    **Plain model, mirrors ``TaskLabel`` (ADR-0400).** The value is NOT independently
    synced: it reaches clients as a flat ``custom_fields`` map on the Task read payload
    that rides ``Task.server_version``. Setting a value upserts this row and bumps the
    parent task's version; clearing hard-deletes the row and bumps the task's version,
    so the map re-syncs with the key removed. ``field.project_id`` must equal
    ``task.project_id`` (serializer-enforced; no cross-FK DB CHECK).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(
        Task,
        on_delete=models.CASCADE,
        related_name="custom_field_values",
    )
    field = models.ForeignKey(
        ProjectCustomField,
        on_delete=models.CASCADE,
        related_name="values",
    )

    # Exactly one is populated per field_type; the rest stay at their empty default.
    value_text = models.TextField(blank=True, default="")  # TEXT
    value_number = models.DecimalField(  # NUMBER
        max_digits=20, decimal_places=6, null=True, blank=True
    )
    value_date = models.DateField(null=True, blank=True)  # DATE
    value_bool = models.BooleanField(null=True, blank=True)  # BOOLEAN (null = unset)
    value_option = models.CharField(max_length=32, blank=True, default="")  # SINGLE_SELECT
    value_multi = models.JSONField(default=list, blank=True)  # MULTI_SELECT (list of keys)
    value_user = models.ForeignKey(  # USER
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_taskcustomfieldvalue"
        constraints = [
            # Covers both one-value-per-(task,field) and the by-task prefetch (leftmost
            # column). No explicit Meta.indexes: this unique btree serves the board-feed
            # lookup and the ``field`` FK is auto-indexed for cascade / per-field queries.
            models.UniqueConstraint(
                fields=["task", "field"],
                name="uniq_taskcustomfieldvalue_task_field",
            ),
        ]
        verbose_name = "task custom field value"
        verbose_name_plural = "task custom field values"

    def __str__(self) -> str:
        return f"TaskCustomFieldValue(task={self.task_id}, field={self.field_id})"

    @property
    def project_id(self) -> Any:
        """Owning project — bridges to task's project for IDOR/permission resolvers."""
        return self.task.project_id


# ---------------------------------------------------------------------------
# Program backlog (ADR-0069 + Erratum, #733/#737/#739)
# ---------------------------------------------------------------------------


class BacklogItemType(models.TextChoices):
    """Item type bridging PM and PO vocabulary (ADR-0069).

    The same intake pool serves a waterfall PM (who thinks in WBS-style tasks)
    and a product owner (who thinks in epics/stories). ``item_type`` lets each
    framing coexist without forcing either onto the other; on pull it is carried
    into the Task via ``_ITEM_TYPE_TO_TASK_TYPE`` so a pulled story/bug/spike
    keeps its kind on the Board and Schedule.

    This set mirrors ``TaskType`` (#1995): every value except ``FEATURE`` maps
    1:1 onto a Task type, so the web create dropdown, this enum, and the pull map
    stay one reconciled taxonomy. ``FEATURE`` is retained for existing data and
    has no dedicated Task analogue — it maps to ``TASK`` on pull. ``CHORE`` maps
    to ``TaskType.TECH_DEBT`` (the project-side name for the same maintenance work).
    """

    EPIC = "epic", "Epic"
    FEATURE = "feature", "Feature"
    STORY = "story", "Story"
    TASK = "task", "Task"
    BUG = "bug", "Bug"
    SPIKE = "spike", "Spike"
    CHORE = "chore", "Chore"


class BacklogItemStatus(models.TextChoices):
    """Lifecycle of a program backlog item (ADR-0069).

    Deliberately distinct from ``TaskStatus`` — a BacklogItem is a *candidate*,
    not committed delivery. ``PROPOSED`` items are pullable; ``pull`` transitions
    to ``PULLED`` and records the Task it became; ``ARCHIVED`` removes an item
    from the active pool without ever creating a Task.
    """

    PROPOSED = "proposed", "Proposed"
    PULLED = "pulled", "Pulled"
    ARCHIVED = "archived", "Archived"


class BacklogItem(VersionedModel):
    """A program-level intake-pool item (ADR-0069 Erratum, #733).

    The program backlog is the holding area for work *proposed* to a program but
    not yet committed to any one project. It lives at the ``Program`` level (not
    ``Project``) so a PM can pull a feature into whichever of the program's
    projects is ready for it — the core program-increment-planning use case.
    Cross-program/portfolio aggregation stays Enterprise per the Two-Repo Rule.

    Extends ``VersionedModel``, so the row is offline-sync ready: ``server_version``
    bumps atomically on every save and ``soft_delete()`` writes a tombstone
    (``is_deleted``/``deleted_version``). The model is not yet fanned into the
    project-scoped sync delta endpoint — that endpoint cannot reach program-scoped
    rows, mirroring the deliberate deferral already documented for ``Program`` and
    ``ProgramMembership`` in ``sync/serializers.py``. Program-level offline sync
    (Program, ProgramMembership, BacklogItem together) is a tracked follow-up.

    The status machine (PROPOSED → PULLED / ARCHIVED) is enforced by the pull
    service, not the model — see ``backlog_services.pull_to_project_backlog``.
    """

    program = models.ForeignKey(
        Program,
        on_delete=models.CASCADE,
        related_name="backlog_items",
    )
    title = models.CharField(max_length=512)
    description = models.TextField(blank=True, default="")
    item_type = models.CharField(
        max_length=16,
        choices=BacklogItemType.choices,
        default=BacklogItemType.TASK,
    )
    status = models.CharField(
        max_length=16,
        choices=BacklogItemStatus.choices,
        default=BacklogItemStatus.PROPOSED,
        db_index=True,
    )
    # Free-form labels. JSON list matches the repo convention for tag-like data
    # (Program.rollup_enabled_kpis, BoardColumnConfig.columns). The backlog list
    # filters with `tags__contains=[tag]` (jsonb `@>`), so a GIN index on this
    # column (see Meta.indexes) keeps tag filtering from seq-scanning the pool.
    tags = models.JSONField(default=list, blank=True)
    # Lower = higher priority. Nullable so an unranked pool is valid; drives the
    # default list ordering for the backlog UI (#742).
    priority_rank = models.PositiveIntegerField(null=True, blank=True)
    # Agile estimate, optional. Mapped onto Task.story_points on pull.
    story_points = models.PositiveSmallIntegerField(null=True, blank=True)
    # Set by the pull action — the Task this item became. SET_NULL (not CASCADE)
    # so deleting the Task never deletes the originating item; a post_save
    # rollback receiver instead resets the item to PROPOSED so it can be re-pulled.
    pulled_task = models.OneToOneField(
        "Task",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="source_backlog_item",
    )
    pulled_at = models.DateTimeField(null=True, blank=True)
    pulled_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_backlog_item"
        ordering = ["priority_rank", "-created_at"]
        indexes = [
            # List + filter: the program backlog list is always program-scoped
            # and almost always status-filtered (PROPOSED by default).
            models.Index(fields=["program", "status"]),
            # Trigram fuzzy search on title (#739). gin_trgm_ops requires the
            # pg_trgm extension, enabled in the same migration that adds this
            # index (migration runs TrigramExtension before AddIndex).
            GinIndex(
                fields=["title"],
                opclasses=["gin_trgm_ops"],
                name="backlogitem_title_trgm",
            ),
            # Tag filtering uses jsonb `@>` containment (`tags__contains=[tag]`);
            # a default jsonb_ops GIN index accelerates it instead of seq-scanning.
            GinIndex(fields=["tags"], name="backlogitem_tags_gin"),
        ]

    def __str__(self) -> str:
        return f"BacklogItem({self.program_id}, {self.title!r}, {self.status})"


class ProgramDecisionStatus(models.TextChoices):
    """Lifecycle of a program decision (ADR-1310).

    ``AWAITING`` is the open question; ``MADE`` records that it was decided;
    ``WITHDRAWN`` takes it off the log without pretending it was decided. The
    legal moves between them live in ``PROGRAM_DECISION_TRANSITIONS``.
    """

    AWAITING = "awaiting", "Awaiting"
    MADE = "made", "Made"
    WITHDRAWN = "withdrawn", "Withdrawn"


#: Allowed status moves (ADR-1310 §3). ``made`` and ``withdrawn`` are terminal
#: except for a reopen to ``awaiting``: flipping a made decision straight to
#: withdrawn would rewrite history without the reopen that explains it.
PROGRAM_DECISION_TRANSITIONS: dict[str, frozenset[str]] = {
    ProgramDecisionStatus.AWAITING: frozenset(
        {ProgramDecisionStatus.MADE, ProgramDecisionStatus.WITHDRAWN}
    ),
    ProgramDecisionStatus.MADE: frozenset({ProgramDecisionStatus.AWAITING}),
    ProgramDecisionStatus.WITHDRAWN: frozenset({ProgramDecisionStatus.AWAITING}),
}


class ProgramDecision(VersionedModel):
    """A decision a program is waiting on, or has made (ADR-1310, #4772).

    Deliberately **not** the decision-flagged ``TaskNote`` (ADR-0167). That log is
    retrospective and project-scoped — a note saying "we decided X" on a task,
    with no owner, no due date and no open state. This is the forward-looking
    register: a named question, the person who owns the call, when it is due, and
    whether it is still open. The two answer different questions and share only a
    word.

    ``impact_note`` is the **owner's own estimate**, free text, and stays that way:
    the UI renders it as "Owner's estimate · as of <updated_at>" and never as a
    forecast figure, because nothing on the server computed it. A computed impact
    (delta from the live P80 for the linked task or risk) is a separate fact,
    tracked in #4773.

    ``linked_task`` / ``linked_risk`` must belong to a project in this program —
    the serializer enforces it, since a cross-program link would make a program's
    log a window into another program's plan. At most one of the two is set.

    Program-scoped like ``BacklogItem``, so it is outside the project sync union
    (``sync_seq`` stays 0) and no WebSocket group carries it: there is no program
    channel group to fan out on (``routing.py``).
    """

    program = models.ForeignKey(
        Program,
        on_delete=models.CASCADE,
        related_name="decisions",
    )
    title = models.CharField(max_length=512)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    due_date = models.DateField(null=True, blank=True)
    status = models.CharField(
        max_length=16,
        choices=ProgramDecisionStatus.choices,
        default=ProgramDecisionStatus.AWAITING,
    )
    # Server-stamped when status moves to MADE, cleared on reopen. Not writable:
    # a client-supplied "decided at" would be a claim, not a record.
    decided_at = models.DateTimeField(null=True, blank=True)
    linked_task = models.ForeignKey(
        "Task",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    linked_risk = models.ForeignKey(
        Risk,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    impact_note = models.TextField(blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_program_decision"
        ordering = ["due_date", "-created_at"]
        indexes = [
            # The list is always program-scoped and almost always status-filtered
            # (the Decisions tab reads `awaiting` and `made` separately).
            models.Index(fields=["program", "status"], name="progdecision_prog_status"),
        ]
        constraints = [
            models.CheckConstraint(
                condition=Q(linked_task__isnull=True) | Q(linked_risk__isnull=True),
                name="progdecision_one_link",
            ),
        ]

    def __str__(self) -> str:
        return f"ProgramDecision({self.program_id}, {self.title!r}, {self.status})"


# ---------------------------------------------------------------------------
# Forecast snapshot — the agile/waterfall bridge reforecast-on-close (ADR-0106 §5)
# ---------------------------------------------------------------------------


class ForecastBasis(models.TextChoices):
    """Which engine produced a ``ForecastSnapshot`` range (ADR-0106 §5).

    ``VELOCITY_BAND`` is the coarse fallback (avg ± 1σ re-paced to calendar days);
    ``MONTE_CARLO`` is the agile-aware simulation (#411). The on-close reforecast
    records the path it actually took so the UI can label the confidence honestly.
    """

    MONTE_CARLO = "monte_carlo", "Monte Carlo"
    VELOCITY_BAND = "velocity_band", "Velocity band"


class ForecastConfidence(models.TextChoices):
    """Coarse confidence band emitted upward with a milestone forecast (ADR-0106 §5).

    A *band*, never the raw velocity series — this is the only throughput-derived
    signal the privacy model lets cross the team boundary (§3/§6).
    """

    HIGH = "high", "High"
    MEDIUM = "medium", "Medium"
    LOW = "low", "Low"


class ForecastSnapshot(models.Model):
    """One persisted milestone reforecast (ADR-0106 §5 / #860 / #388).

    Written per reforecast-on-close and per explicit refresh; the forecast read
    returns the latest row per milestone. A plain ``models.Model`` (not a
    ``VersionedModel``) — display/forecast metadata, consistent with
    ``SprintBurnSnapshot`` / ``SprintScopeChange``; not on the mobile sync surface.

    **Velocity-privacy guarantee at rest (§3/§D):** stores only the derived
    ``velocity_low``/``velocity_high`` *band*, never the per-sprint
    ``completed_points`` series. The band — not the throughput — is the only
    thing that crosses upward, at the broadcast, the signal, and here at rest.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project, on_delete=models.CASCADE, related_name="forecast_snapshots"
    )
    # SET_NULL (not CASCADE): a deleted milestone leaves its forecast history
    # readable for the demo narrative ("P50 moved across the last K sprints").
    milestone = models.ForeignKey(
        Task,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="forecast_snapshots",
    )
    taken_at = models.DateTimeField(auto_now_add=True)
    basis = models.CharField(max_length=20, choices=ForecastBasis.choices)
    # The deterministic CPM spine (the milestone's early_finish at reforecast
    # time). A velocity band's p50/p80 are anchored on it; simulated ones (basis
    # monte_carlo) come from their own run. Nullable: a milestone with no CPM pass
    # yet has no finish to show.
    cpm_finish = models.DateField(null=True, blank=True)
    # Whether cpm_finish is the START of that day (a milestone the engine shows at
    # the start of its day, #4079/#4173) rather than its end (#4178). The start of
    # a Monday is the same point in working time as the end of the Friday before
    # it, so the digest and the bridge card compare finishes through this bit
    # instead of subtracting shown days. NULL = unknown: a row written before the
    # field existed, or by a pod still on the previous image mid-upgrade.
    cpm_finish_at_day_start = models.BooleanField(null=True, blank=True)
    p50 = models.DateField(null=True, blank=True)
    p80 = models.DateField(null=True, blank=True)
    # The band, NEVER the series (§3 privacy). Null below the 2-closed-sprint floor.
    velocity_low = models.PositiveIntegerField(null=True, blank=True)
    velocity_high = models.PositiveIntegerField(null=True, blank=True)
    confidence = models.CharField(max_length=10, choices=ForecastConfidence.choices)
    unmodeled_dependency = models.BooleanField(default=False)

    class Meta:
        db_table = "projects_forecastsnapshot"
        ordering = ["-taken_at"]
        indexes = [
            # Latest-per-milestone read (the forecast endpoint + nightly purge).
            models.Index(fields=["milestone", "-taken_at"], name="forecast_milestone_recent_idx"),
            models.Index(fields=["project", "-taken_at"], name="forecast_project_recent_idx"),
        ]

    def __str__(self) -> str:
        return f"ForecastSnapshot({self.milestone_id} @ {self.taken_at:%Y-%m-%d} {self.basis})"


class ForecastCalibrationKind(models.TextChoices):
    """Which plan event produced a forecast-calibration capture (ADR-1511)."""

    # A first or manual baseline: the commit moment, or a named comparison capture.
    BASELINE = "baseline", "Baseline"
    # A taken baseline decision (v(n+1), ADR-1477): the plan was deliberately re-set.
    REPLAN = "replan", "Replan"


class ForecastCalibrationScope(models.TextChoices):
    """Grain of one forecast-calibration row (ADR-1511)."""

    TASK = "task", "Task"
    PROJECT = "project", "Project"


class ForecastCalibrationRecord(models.Model):
    """One forecast made at a baseline or replan, kept for calibration (ADR-1511, #4747).

    Captured only for a project whose ``forecast_calibration_capture`` is on, at
    every baseline snapshot. Holds what was forecast and when, never the actual:
    actual start and finish are joined at export from ``Task``, the system
    of record, so a corrected actual is never contradicted by a stale copy and no
    completion path needs a hook.

    A separate table rather than more columns on ``ForecastSnapshot``: that model
    is milestone-grain, read latest-per-milestone, and subject to the #952 90-day
    purge, while a calibration row must outlive the months between a forecast and
    its actual. The Monte Carlo percentiles are *copied* from the project's latest
    ``MonteCarloRun`` (not referenced) because those runs are capped and purged.

    Aggregate only (ADR-0104): no user, assignee, name or free text is stored —
    task identity is a plain UUID, so the row survives task deletion.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        Project, on_delete=models.CASCADE, related_name="forecast_calibration_records"
    )
    # SET_NULL: a deleted baseline does not unmake the forecast it carried.
    baseline = models.ForeignKey(
        Baseline,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="forecast_calibration_records",
    )
    # Groups the rows written by one capture (one project row + N task rows).
    capture_id = models.UUIDField()
    captured_at = models.DateTimeField()
    kind = models.CharField(max_length=10, choices=ForecastCalibrationKind.choices)
    scope = models.CharField(max_length=10, choices=ForecastCalibrationScope.choices)
    # Plain UUID, not an FK: the forecast survives task soft- or hard-delete.
    # Null on the project-scope row.
    task_id = models.UUIDField(null=True, blank=True)
    is_milestone = models.BooleanField(default=False)
    # Whether the work already had an actual finish when this row was written. Such
    # a row is a record of history, not a forecast, and an analysis must be able to
    # drop it or it inflates the hit rate. Project scope: every committed task had one.
    finished_at_capture = models.BooleanField(default=False)
    # The estimate as it stood at capture, task scope only (null on the project
    # row). Frozen here because the live task's values are re-estimated later and
    # #2299's actual-vs-estimated duration cannot be backfilled.
    duration = models.IntegerField(null=True, blank=True)
    optimistic_duration = models.IntegerField(null=True, blank=True)
    most_likely_duration = models.IntegerField(null=True, blank=True)
    pessimistic_duration = models.IntegerField(null=True, blank=True)
    estimate_status = models.CharField(  # noqa: DJ001 — mirrors Task: null is "unset"
        max_length=12, null=True, blank=True
    )
    # The CPM finish at capture time (the task's early_finish, or the project's
    # latest committed finish) and which edge of that day it sits on (#4178).
    deterministic_finish = models.DateField(null=True, blank=True)
    deterministic_finish_at_day_start = models.BooleanField(null=True, blank=True)
    # Probabilistic finish percentiles. Project scope: copied from the latest
    # MonteCarloRun (null when Monte Carlo never ran). Task scope: null. A run
    # carries milestone percentiles (#4135), but the capture does not copy them (#5582).
    p50 = models.DateField(null=True, blank=True)
    p80 = models.DateField(null=True, blank=True)
    p95 = models.DateField(null=True, blank=True)
    # Which edge of its day each copied percentile sits on (#4178), as on MonteCarloRun.
    p50_at_day_start = models.BooleanField(null=True, blank=True)
    p80_at_day_start = models.BooleanField(null=True, blank=True)
    p95_at_day_start = models.BooleanField(null=True, blank=True)
    # When the copied distribution was computed — it can predate captured_at.
    distribution_computed_at = models.DateTimeField(null=True, blank=True)
    # The CPM finish that run was computed against (and its day edge). When it
    # differs from deterministic_finish the plan moved after the run, so an
    # analysis can drop a stale distribution.
    distribution_cpm_finish = models.DateField(null=True, blank=True)
    distribution_cpm_finish_at_day_start = models.BooleanField(null=True, blank=True)
    mc_iterations = models.PositiveIntegerField(null=True, blank=True)

    class Meta:
        db_table = "projects_forecast_calibration_record"
        ordering = ["captured_at", "scope", "task_id"]
        indexes = [
            models.Index(fields=["project", "captured_at"], name="fcal_project_captured_idx"),
        ]

    def __str__(self) -> str:
        return f"ForecastCalibrationRecord({self.project_id} {self.scope} @ {self.captured_at})"


class ExportJobStatus(models.TextChoices):
    """Lifecycle of an async project export bundle (ADR-0219, #1266).

    Deliberately a *local* copy of the same four states used by
    ``workspace.models.ExportJobStatus`` (ADR-0174): the dependency direction is
    one-way ``workspace → projects`` (workspace imports Project), so importing the
    enum back the other way would create a circular import. A four-value enum is
    cheaper to duplicate than a circular-import risk is to carry.
    """

    PENDING = "pending", "Pending"
    RUNNING = "running", "Running"
    SUCCESS = "success", "Success"
    FAILED = "failed", "Failed"


class ExportEncryptionMode(models.TextChoices):
    """How an export bundle is encrypted at rest (#2400). Values match ``export_crypto``."""

    NONE = "none", "None"
    PASSPHRASE = "passphrase", "Passphrase"
    RECIPIENT = "recipient", "Recipient public key"


class ProjectExportJob(models.Model):
    """Tracks one asynchronous *project* export bundle (ADR-0219, #1266).

    The richer, async counterpart to the synchronous JSON seed export (#967): a
    ``.tar.gz`` containing the JSON seed, MS Project XML, task attachments, time
    entries, and the project's change/audit history. Mirrors
    ``workspace.WorkspaceExportJob`` (ADR-0174) — the status/timestamp/file shape
    is identical — but is scoped to one ``project`` rather than the workspace
    singleton, so it carries a ``project`` FK and its indexes lead with it.

    Plain (non-synced) model: an export job is server-side bookkeeping, never a
    mobile-offline entity, so it has no ``server_version``. The row itself is the
    audit record of who triggered the export (``requested_by`` + ``created_at``).
    The drain re-dispatches ``pending`` rows whose ``celery_task_id`` never got set
    (broker down at ``on_commit``); the nightly purge deletes rows past
    ``expires_at`` and their stored files.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.CASCADE,
        related_name="export_jobs",
    )
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="project_exports",
    )
    status = models.CharField(
        max_length=10,
        choices=ExportJobStatus.choices,
        default=ExportJobStatus.PENDING,
        db_index=True,
    )
    celery_task_id = models.CharField(max_length=255, blank=True, default="", db_index=True)
    # Storage key (relative to the configured default storage), populated on success.
    file_path = models.CharField(max_length=512, blank=True, default="")
    file_size = models.BigIntegerField(null=True, blank=True)
    # Lowercase hex SHA-256 of the finished .tar.gz (#2399); "" for jobs built before
    # digests existed. Verifiable client-side with ``sha256sum``.
    file_sha256 = models.CharField(max_length=64, blank=True, default="")
    # Opt-in encryption at rest (#2400, ADR-0634 §5): "none", "passphrase" or
    # "recipient". ``encryption_params`` holds only PUBLIC values (the age public key
    # and, for a passphrase, the scrypt salt and work factor); the passphrase itself
    # is never stored, so nothing on this row can decrypt the file. They are still
    # enough to test passphrase guesses offline, so the worker clears them when the
    # job finishes (success or failure), and the export drain fails and clears a
    # pending/running job its worker abandoned once it is older than
    # ``tasks.EXPORT_STALE_JOB_MINUTES`` (two hours). Only a row younger than that
    # bound, still pending or running, holds them.
    encryption_mode = models.CharField(
        max_length=12, choices=ExportEncryptionMode.choices, default=ExportEncryptionMode.NONE
    )
    encryption_params = models.JSONField(default=dict, blank=True)
    error_detail = models.TextField(blank=True, default="")
    # Download-link validity; past this the purge deletes the row + file (410 Gone).
    expires_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_export_job"
        ordering = ["-created_at"]
        indexes = [
            # Drives the per-project drain scan: pending rows awaiting (re-)dispatch.
            models.Index(
                fields=["project", "status", "created_at"],
                name="projexport_proj_status_idx",
            ),
            # Drives the nightly purge scan of expired download links.
            models.Index(fields=["expires_at"], name="projexport_expires_idx"),
        ]

    def __str__(self) -> str:
        return f"ProjectExportJob({self.id}, {self.project_id}, {self.status})"


class ProgramExportJob(models.Model):
    """Tracks one asynchronous *program* export bundle (ADR-0219, #1958).

    The program-grain sibling of :class:`ProjectExportJob` — same status /
    timestamp / file shape and the same ADR-0092 durable-execution machinery
    (``transaction.on_commit`` dispatch, a drain re-dispatcher, a nightly purge) —
    but scoped to one ``program`` rather than a single project. Its ``.tar.gz``
    aggregates the program's seed plus attachments, time entries, and change/audit
    history **across every member project** of the program.

    A deliberate sibling model rather than a generalized job carrying a nullable
    scope: the codebase already keeps per-scope job siblings
    (``workspace.WorkspaceExportJob`` → ``ProjectExportJob``), each with its own FK,
    indexes, and drain/purge task. A discriminator column would leak nullability
    through the serializer, services, and tasks for no gain.

    Plain (non-synced) model: an export job is server-side bookkeeping, never a
    mobile-offline entity, so it has no ``server_version``. The row itself is the
    audit record of who triggered the export (``requested_by`` + ``created_at``).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    program = models.ForeignKey(
        _PROGRAM_MODEL,
        on_delete=models.CASCADE,
        related_name="export_jobs",
    )
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="program_exports",
    )
    status = models.CharField(
        max_length=10,
        choices=ExportJobStatus.choices,
        default=ExportJobStatus.PENDING,
        db_index=True,
    )
    celery_task_id = models.CharField(max_length=255, blank=True, default="", db_index=True)
    # Storage key (relative to the configured default storage), populated on success.
    file_path = models.CharField(max_length=512, blank=True, default="")
    file_size = models.BigIntegerField(null=True, blank=True)
    # Lowercase hex SHA-256 of the finished .tar.gz (#2399); "" for jobs built before
    # digests existed. Verifiable client-side with ``sha256sum``.
    file_sha256 = models.CharField(max_length=64, blank=True, default="")
    # Opt-in encryption at rest (#2400, ADR-0634 §5): "none", "passphrase" or
    # "recipient". ``encryption_params`` holds only PUBLIC values (the age public key
    # and, for a passphrase, the scrypt salt and work factor); the passphrase itself
    # is never stored, so nothing on this row can decrypt the file. They are still
    # enough to test passphrase guesses offline, so the worker clears them when the
    # job finishes (success or failure), and the export drain fails and clears a
    # pending/running job its worker abandoned once it is older than
    # ``tasks.EXPORT_STALE_JOB_MINUTES`` (two hours). Only a row younger than that
    # bound, still pending or running, holds them.
    encryption_mode = models.CharField(
        max_length=12, choices=ExportEncryptionMode.choices, default=ExportEncryptionMode.NONE
    )
    encryption_params = models.JSONField(default=dict, blank=True)
    error_detail = models.TextField(blank=True, default="")
    # Download-link validity; past this the purge deletes the row + file (410 Gone).
    expires_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "programs_export_job"
        ordering = ["-created_at"]
        indexes = [
            # Drives the per-program drain scan: pending rows awaiting (re-)dispatch.
            models.Index(
                fields=["program", "status", "created_at"],
                name="progexport_prog_status_idx",
            ),
            # Drives the nightly purge scan of expired download links.
            models.Index(fields=["expires_at"], name="progexport_expires_idx"),
        ]

    def __str__(self) -> str:
        return f"ProgramExportJob({self.id}, {self.program_id}, {self.status})"


class ImportJobStatus(models.TextChoices):
    """Lifecycle of an async program seed import (ADR-0726, #2574).

    The same four states as :class:`ExportJobStatus`, kept as a separate enum
    rather than reused: an ``ExportJobStatus`` value on an import row is a wart
    that every future reader has to re-reason about, and the enum is already
    duplicated once in this codebase for a comparable reason.
    """

    PENDING = "pending", "Pending"
    RUNNING = "running", "Running"
    SUCCESS = "success", "Success"
    FAILED = "failed", "Failed"


class ProgramImportJob(models.Model):
    """Tracks one asynchronous program seed import (ADR-0726, #2574, #2581).

    The import-side sibling of :class:`ProgramExportJob`, with the same
    ADR-0092 durable-execution machinery: the row and its stored payload commit
    with the request, dispatch is attempted from ``transaction.on_commit``, a
    drain re-dispatches anything the broker dropped, and a nightly purge reaps
    terminal rows plus their payload files.

    ``program`` is deliberately **non-null**. The request creates the program
    shell synchronously and queues only the O(n) subtree build (ADR-0726 §4), so
    a job always has a program by the time it is written — which is what lets the
    status endpoint be program-scoped and inherit the export job's IDOR guard
    through ``get_object()`` instead of needing its own ownership check.

    ``file_path`` holds the *input* payload in ``default_storage``, not an output
    artifact. Storing a 5 MB seed document in a ``JSONField`` would bloat an
    operational table that is scanned by the drain every 30 seconds, and the
    purge already knows how to delete a storage file.

    ``replaced_program_id`` is a plain UUID column rather than an FK: it records
    what this import tombstoned, and must survive that program being hard-deleted
    by the retention purge later. It is the only durable record of the
    replacement, so it outlives its referent by design.

    Plain (non-synced) model: an import job is server-side bookkeeping, never a
    mobile-offline entity, so it has no ``server_version``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    program = models.ForeignKey(
        _PROGRAM_MODEL,
        on_delete=models.CASCADE,
        related_name="import_jobs",
    )
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="program_imports",
    )
    status = models.CharField(
        max_length=10,
        choices=ImportJobStatus.choices,
        default=ImportJobStatus.PENDING,
        db_index=True,
    )
    celery_task_id = models.CharField(max_length=255, blank=True, default="", db_index=True)
    # Storage key (relative to the configured default storage) of the uploaded seed.
    file_path = models.CharField(max_length=512, blank=True, default="")
    filename = models.CharField(max_length=255, blank=True, default="")
    # True when this import was authorized to replace a colliding live program.
    replace = models.BooleanField(default=False)
    # The program this import tombstoned, if any. Not an FK — see the class docstring.
    replaced_program_id = models.UUIDField(null=True, blank=True)
    # Ids of the projects the request moved to Trash. The replace detaches them
    # (``program = NULL``), so this is the worker's only way back to them: it
    # moves their keys to the rebuilt projects inside the build's transaction
    # (ADR-1237 §3). A failed build rolls that back, leaving the originals keyed.
    replaced_project_ids = models.JSONField(default=list, blank=True)
    # Terminal entity counts the polling client renders ({"projects": n, "tasks": n, ...}).
    result_summary = models.JSONField(default=dict, blank=True)
    error_detail = models.TextField(blank=True, default="")
    # Past this the purge deletes the row and its stored payload.
    expires_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "programs_import_job"
        ordering = ["-created_at"]
        indexes = [
            # Drives ``enqueue_program_import``'s in-flight de-dupe — the
            # ``(program, status in [pending, running])`` probe under the
            # ``-created_at`` default ordering. The drain's own scan has no
            # ``program`` predicate, so it uses the standalone ``status`` index
            # instead; ``pending`` is highly selective in steady state.
            models.Index(
                fields=["program", "status", "created_at"],
                name="progimport_prog_status_idx",
            ),
            # Drives the nightly retention purge scan.
            models.Index(fields=["expires_at"], name="progimport_expires_idx"),
        ]

    def __str__(self) -> str:
        return f"ProgramImportJob({self.id}, {self.program_id}, {self.status})"


# ---------------------------------------------------------------------------
# Project templates (ADR-0789, #2729)
# ---------------------------------------------------------------------------


class TemplateSource(models.TextChoices):
    """Who published a skeleton — the gallery's provenance chip (ADR-0789 §2).

    Stored at publish rather than derived at read time. A chip computed from
    ``owner_id == request.user.id`` would make the same template read "Yours" to
    one person and "Workspace" to another, which is right for ``PERSONAL`` and
    wrong for the other two. ``PERSONAL`` is the one value additionally narrowed
    by ownership when the gallery is read.
    """

    WORKSPACE = "workspace", "Workspace"
    COMMUNITY = "community", "Community"
    PERSONAL = "personal", "Yours"


class TemplateApplicationStatus(models.TextChoices):
    """Lifecycle of one template application (ADR-0789 §Durable Execution).

    A separate enum from ``ImportJobStatus`` on purpose — it carries ``UNDONE``,
    which has no meaning for an import, and reusing an import enum here would be
    a wart every future reader has to re-reason about.
    """

    PENDING = "pending", "Pending"
    RUNNING = "running", "Running"
    SUCCESS = "success", "Success"
    FAILED = "failed", "Failed"
    UNDONE = "undone", "Undone"


class ProjectTemplate(models.Model):
    """A reusable project *shape* — phases, gates, dependencies, durations.

    Carries structure and strips moment and person (ADR-0789 §1). Owners, dates,
    baselines, comments, files and time entries are never serialized into a
    template: a user id from the publisher's workspace is unresolvable or, worse,
    resolvable to the wrong person in the adopter's, and a template applied in
    November must not schedule to the publisher's March.

    ``structure`` is a **frozen document**, not a live pointer at the project it
    was published from. The source gets edited, archived and deleted; a template
    whose content moved after two teams adopted it is unexplainable, and
    "delete this project" must not silently mutate everybody's template. This is
    the same copy-at-create-not-live-binding decision ADR-0242 made for settings,
    for the same reason.

    Plain (non-synced) model: a template is workspace-level authoring furniture,
    never a mobile-offline entity, so it has no ``server_version``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=200)
    description = models.TextField(blank=True, default="")
    source_kind = models.CharField(
        max_length=10,
        choices=TemplateSource.choices,
        default=TemplateSource.WORKSPACE,
        db_index=True,
        help_text="Provenance chip shown in the gallery before adoption (ADR-0789).",
    )
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="published_templates",
    )
    # Null means workspace-wide. A program-scoped template is offered only inside
    # that program, which is what "templates available to this program" means in
    # the Start sheet.
    program = models.ForeignKey(
        _PROGRAM_MODEL,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="project_templates",
    )
    # Increments on each republish. An application records the version it adopted,
    # so "this project came from Delivery Skeleton v3" survives the template moving
    # to v4 (ADR-0789 §1).
    version = models.PositiveIntegerField(default=1)
    # The project this shape was frozen from (#2909). Advisory and nullable:
    # SET_NULL rather than CASCADE because deleting the source project must not
    # take the template — and every project already created from it — with it.
    # The template's `structure` is a frozen document, so a dangling source is
    # a lost provenance line, never a broken template.
    source_project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="published_templates",
    )
    # The earlier version this one replaces (#2909). Republishing writes a NEW
    # row rather than editing in place, because projects already created from v1
    # are the only audit trail a PMO has for why they look the way they do —
    # and a version edited under them makes that trail a lie.
    supersedes = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="superseded_by",
    )
    # What this publish carried, recorded at publish time so a reader can see the
    # answer without re-deriving it from the structure document (issue §1).
    carries = models.JSONField(default=list, blank=True)
    # The frozen shape. JSONB rather than normalized TemplateTask/TemplateDependency
    # tables because it is only ever written whole and read whole — no query asks
    # "which templates contain a task named X" (ADR-0789 Alternatives).
    structure = models.JSONField(default=dict, blank=True)
    is_published = models.BooleanField(default=True, db_index=True)
    # Withdrawn from the gallery and closed to new applications (ADR-1720). Not a
    # delete and not ``is_published=False``: the row stays readable by id, because the
    # projects already seeded from it are why it has to stay legible. Set on the whole
    # chain up to the retired version, so an older version never comes back in its place.
    retired_at = models.DateTimeField(null=True, blank=True)
    published_at = models.DateTimeField(auto_now_add=True)
    published_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="template_publishes",
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects_project_template"
        ordering = ["name"]
        indexes = [
            # The gallery read: published templates for this program (or workspace
            # wide, program IS NULL), ordered by name.
            models.Index(
                fields=["program", "is_published", "name"],
                name="projtmpl_prog_pub_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"ProjectTemplate({self.name} v{self.version})"


class TemplateApplication(models.Model):
    """One application of a template to a project — the adoption record and the undo target.

    Two jobs in one row, and they are the same fact seen twice:

    * the **versioned adoption link** the issue asks for (§1) — which template, at
      which version, applied to which project, by whom;
    * the **undo target** — ``created_task_ids`` is exactly what this application
      wrote, so "undo" has a precise set rather than a heuristic.

    Self-sufficient by design (ADR-0789 §4). #2730 adds per-row provenance columns
    that answer a *different* question ("what wrote this row", for the outline
    margin tick and the divergence digest); this row answers "which application
    wrote this batch". Both earn their place — one is not a substitute for the other.

    Also the **idempotency token** for the seeding job: the task claims the row
    ``pending -> running`` under ``select_for_update`` and returns immediately if the
    claim fails, so a redelivery finds nothing to claim and skips.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    template = models.ForeignKey(
        ProjectTemplate,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="applications",
    )
    # Denormalized so the adoption record survives the template being deleted —
    # "this project came from Delivery Skeleton v3" must outlive v3 being unpublished.
    template_name = models.CharField(max_length=200, blank=True, default="")
    template_version = models.PositiveIntegerField(default=1)
    project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.CASCADE,
        related_name="template_applications",
    )
    applied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="template_applications",
    )
    status = models.CharField(
        max_length=10,
        choices=TemplateApplicationStatus.choices,
        default=TemplateApplicationStatus.PENDING,
        db_index=True,
    )
    celery_task_id = models.CharField(max_length=255, blank=True, default="", db_index=True)
    # Exactly the rows this application wrote — the undo set. A plain UUID array
    # rather than an FK table: it must survive the tasks being hard-deleted by the
    # tombstone reap, and it is only ever read whole.
    created_task_ids = ArrayField(models.UUIDField(), default=list, blank=True)
    # The top-level rows the adopter left out, as ``[{"wbs_path", "name"}]`` in WBS order
    # (ADR-1720). Written with the row rather than passed to the job, so a re-dispatch by
    # the drain makes the same choice. The name is kept so the record still reads once
    # the template is gone.
    excluded_phases = models.JSONField(
        default=list, db_default=Value([], output_field=models.JSONField()), blank=True
    )
    result_summary = models.JSONField(default=dict, blank=True)
    error_detail = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    undone_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_template_application"
        ordering = ["-created_at"]
        indexes = [
            # The drain's scan: pending rows older than the orphan window. No
            # project predicate — the drain is global.
            models.Index(fields=["status", "created_at"], name="tmplapply_status_idx"),
            models.Index(fields=["project", "created_at"], name="tmplapply_proj_idx"),
        ]

    def __str__(self) -> str:
        return f"TemplateApplication({self.id}, {self.project_id}, {self.status})"


class SyncBatchOperationStatus(models.TextChoices):
    """Lifecycle of a *synchronous* batch operation (ADR-0810).

    Paste-many and cascade classification write inside the request/response
    cycle — there is no pending/running/failed window to represent, unlike the
    async ``TemplateApplicationStatus``/``ImportFixOperationStatus`` siblings. A
    row only ever exists once its write has already succeeded (it is created
    inside the same ``transaction.atomic()`` block as the write), so the only
    question a status can answer is whether it has since been undone.
    """

    ACTIVE = "active", "Active"
    UNDONE = "undone", "Undone"


class PasteManyOperation(models.Model):
    """One paste-many batch create — the undo target (ADR-0810, #2724, #2756).

    A sibling to :class:`TemplateApplication`, not a shared polymorphic table:
    the codebase's house style is per-operation-type models (see
    ``ProjectExportJob`` / ``ProgramExportJob``) rather than one row with a
    nullable discriminator, which would leak nullability through the
    serializer, service, and undo endpoint for no real gain.

    ``created_task_versions`` maps each written row's id to the
    ``server_version`` it held the moment this operation finished writing —
    deliberately **not** a plain id list like ``TemplateApplication.
    created_task_ids``. Paste-many creates through the normal
    ``TaskSerializer``/``Task.save()`` path (not ``bulk_create``), so
    ``edited_at`` is stamped at creation time by the paste itself (a write is
    treated as human unless it opts out, ADR-0786 §4) — reusing
    ``TemplateApplication``'s "touched = edited_at is not None" check would
    report every freshly pasted row as already touched and undo nothing.
    Comparing a row's *current* ``server_version`` against the value
    snapshotted here answers "has anyone changed this since the paste"
    correctly regardless of write-path attribution.

    Plain (non-synced) model, like ``TemplateApplication``: this is server-side
    operation bookkeeping, never a mobile-offline entity.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.CASCADE,
        related_name="paste_many_operations",
    )
    applied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="paste_many_operations",
    )
    status = models.CharField(
        max_length=10,
        choices=SyncBatchOperationStatus.choices,
        default=SyncBatchOperationStatus.ACTIVE,
        db_index=True,
    )
    # {"<task id>": <server_version int>} for every row this operation created.
    created_task_versions = models.JSONField(default=dict, blank=True)
    result_summary = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    undone_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_paste_many_operation"
        ordering = ["-created_at"]
        indexes = [
            # The nightly purge scan (ADR-0810 §Durable Execution 6).
            models.Index(fields=["created_at"], name="pastemany_created_idx"),
            models.Index(fields=["project", "created_at"], name="pastemany_proj_idx"),
        ]

    def __str__(self) -> str:
        return f"PasteManyOperation({self.id}, {self.project_id}, {self.status})"


class BulkEditOperation(models.Model):
    """One batch of field edits through ``tasks/bulk/`` — the undo target (ADR-0810, #2792).

    A sibling of :class:`PasteManyOperation`, with one real difference: undoing a
    create is a delete, so ids are enough, but undoing an edit needs the values the
    edit replaced. ``task_snapshots`` maps each changed row to::

        {"version": <server_version right after the edit>,
         "fingerprint": "<digest of the columns no recalculation writes>",
         "before": {"<field>": <value>}, "after": {"<field>": <value>},
         "owners": [{"resource": "<id>", "before": "<units>" | null, "after": "<units>"}],
         "scope_removal": "<SprintScopeChange id>" | null}

    ``before``/``after`` hold every authored column the write changed, including the
    ones the server derived (``status`` from a past start, ``actual_finish`` from
    100 %), because restoring only what the caller sent would leave those behind.
    Owners are recorded separately: a ``TaskResource`` row is not a task column and
    does not move the task's ``server_version`` when it changes later.

    Plain (non-synced) model, like its siblings: server-side bookkeeping, never a
    mobile-offline entity.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.CASCADE,
        related_name="bulk_edit_operations",
    )
    applied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="bulk_edit_operations",
    )
    status = models.CharField(
        max_length=10,
        choices=SyncBatchOperationStatus.choices,
        default=SyncBatchOperationStatus.ACTIVE,
        db_index=True,
    )
    task_snapshots = models.JSONField(default=dict, blank=True, encoder=DjangoJSONEncoder)
    result_summary = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    undone_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_bulk_edit_operation"
        ordering = ["-created_at"]
        indexes = [
            # The nightly purge scan (ADR-0810 §Durable Execution 6).
            models.Index(fields=["created_at"], name="bulkedit_created_idx"),
            models.Index(fields=["project", "created_at"], name="bulkedit_proj_idx"),
        ]

    def __str__(self) -> str:
        return f"BulkEditOperation({self.id}, {self.project_id}, {self.status})"


class CascadeClassificationOperation(models.Model):
    """One subtree classification cascade — the undo target (ADR-0810, #2735, #2756).

    ``task_snapshots`` records, per touched row, the governance/delivery field
    values from *before* the cascade plus the ``server_version`` the row held
    immediately after — enough both to restore the prior classification and to
    detect whether anyone has changed the row since. Cascade rows always
    pre-exist (never created by this operation), so undo restores fields on
    existing rows rather than deleting anything.

    Plain (non-synced) model, like ``TemplateApplication``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.CASCADE,
        related_name="cascade_classification_operations",
    )
    applied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cascade_classification_operations",
    )
    # Plain UUID, not an FK: the root may be reparented or deleted after the
    # cascade without invalidating this record's undo capability, which acts on
    # task_snapshots's keys, never on the root itself.
    subtree_id = models.UUIDField()
    status = models.CharField(
        max_length=10,
        choices=SyncBatchOperationStatus.choices,
        default=SyncBatchOperationStatus.ACTIVE,
        db_index=True,
    )
    # {"<task id>": {"before": {...}, "after": {...}, "version": <int>}}
    task_snapshots = models.JSONField(default=dict, blank=True)
    result_summary = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    undone_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_cascade_classification_operation"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["created_at"], name="cascclass_created_idx"),
            models.Index(fields=["project", "created_at"], name="cascclass_proj_idx"),
        ]

    def __str__(self) -> str:
        return f"CascadeClassificationOperation({self.id}, {self.project_id}, {self.status})"


class StructuralOperationKind(models.TextChoices):
    """Which outline gesture produced a :class:`StructuralOperation` (ADR-0880).

    Purely descriptive. The undo path **never branches on this value** — every
    kind is reversed by the same code, which is what makes the mechanism
    general rather than six inverses sharing a table. It exists so the session
    trail can name the act and so operators can see what a project's history is
    made of.
    """

    INDENT = "indent", "Indent"
    OUTDENT = "outdent", "Outdent"
    REPARENT = "reparent", "Reparent"
    REORDER = "reorder", "Reorder"
    GROUP = "group", "Group"
    UNGROUP = "ungroup", "Ungroup"


class StructuralOperation(models.Model):
    """One reversible WBS restructure — the undo target (ADR-0880, #2974, #3006).

    Deliberately **one** model for all six outline gestures rather than the
    sibling-per-operation shape ADR-0810 used for paste-many and cascade. The
    argument is that these six are not six operations sharing a table; they are
    one operation — *a WBS restructure* — with six names. Parenthood in this
    tree is ``wbs_path`` and nothing else (there is no ``parent_id`` column, see
    ``structural_parent``), so "restore the outline shape" is "restore N
    strings" for every one of them, and ``undo_structural_operation()`` is a
    single kind-agnostic function. A future structural act becomes undoable by
    recording a snapshot, with no new inverse code.

    That also puts this on the accepted side of the house style rather than the
    rejected one. What ``ProgramExportJob``'s docstring argues against is a
    discriminator whose per-kind columns "leak nullability through the
    serializer, services, and tasks" — rows that each need their own service
    logic. The counter-examples (``AuditEvent``, ``TaskActivityEvent``,
    ``WebhookDelivery``) are one table plus a discriminator over a homogeneous
    stream handled by one code path, which is this.

    The four payload fields are not per-kind columns either. They are the three
    ways *any* structural act can change a row set — it can move rows
    (``shape_before``/``shape_after``), add rows (``created_task_ids``), or
    remove them (``deleted_task_ids`` + ``removed_dependency_ids``). An act that
    touches none of them is not structural.

    ``shape_after`` exists so undo can verify nothing has shifted since. That
    check is **all-or-nothing** and covers all four dimensions — see
    ``structural_operation_services`` for why a partial restore is unsafe here
    when it is fine for paste-many.

    Plain (non-synced) model, like its ADR-0810 siblings: server-side operation
    bookkeeping, never a mobile-offline entity. It is a working undo buffer and
    **not an audit record** — ``TRUEPPM_STRUCTURAL_OPERATION_RETENTION_DAYS``
    purges it, and ADR-0112 places durable audit retention on the Enterprise
    side of the split.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey(
        PROJECT_MODEL_LABEL,
        on_delete=models.CASCADE,
        related_name="structural_operations",
    )
    applied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="structural_operations",
    )
    # Separate from applied_by because ADR-0880 §4 lets an Admin reverse another
    # member's act: undone_at alone records that it happened, not who did it.
    undone_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="structural_operations_undone",
    )
    kind = models.CharField(max_length=10, choices=StructuralOperationKind.choices)
    # No standalone db_index, unlike the ADR-0810 siblings: this column has two values,
    # so a btree on it selects nothing useful, and it is already the third column of
    # `structop_stack_idx` — which serves the only query that filters on it. The table
    # is high-write (a row per indent, per drag), so an index that earns nothing costs
    # something.
    status = models.CharField(
        max_length=10,
        choices=SyncBatchOperationStatus.choices,
        default=SyncBatchOperationStatus.ACTIVE,
    )
    # False when the affected region exceeded STRUCTURAL_OPERATION_MAX_REGION.
    # The act still succeeded; only its reversal is refused. Recording the row
    # anyway keeps the session trail honest about what happened (ADR-0880 §7).
    undoable = models.BooleanField(default=True)
    # {"<task id>": "<wbs_path>"} — the affected region before and after.
    shape_before = models.JSONField(default=dict, blank=True)
    shape_after = models.JSONField(default=dict, blank=True)
    # The minimal set of wbs_path prefixes bounding the affected region ("" is
    # the project root). Stored rather than re-derived from shape_after so a bug
    # in the reduction cannot silently narrow the precondition's scope later.
    region_roots = ArrayField(models.TextField(), default=list, blank=True)
    # The rows the forward act itself gated on. Undo re-checks authority against
    # these and not the whole region: the forward endpoints only ever check the
    # named row (descendants and renumbered siblings move unchecked), so gating
    # the region on undo would be stricter than the act it reverses (§4).
    anchor_task_ids = ArrayField(models.UUIDField(), default=list, blank=True)
    # Rows this act minted (group's container) — undo soft-deletes them.
    created_task_ids = ArrayField(models.UUIDField(), default=list, blank=True)
    # Rows this act soft-deleted (ungroup's wrapper) — undo restores them, which
    # is what returns the container's original id, name, notes and labels.
    deleted_task_ids = ArrayField(models.UUIDField(), default=list, blank=True)
    # {"<task id>": <server_version int>} for created_task_ids, so undo can tell
    # whether anyone has edited a minted row before deleting it again.
    created_task_versions = models.JSONField(default=dict, blank=True)
    removed_dependency_ids = ArrayField(models.UUIDField(), default=list, blank=True)
    # {"<app_label>.<Model>": [<id>, ...]} — synced task children (links, relations,
    # recurrence rule, suggested assignees) this act tombstoned with its soft-deleted
    # rows. Undo restores exactly these ids (#4948).
    # `db_default` as well as `default` (migration rule 8): an old pod's INSERT omits
    # this column during a rolling update and would otherwise hit NOT NULL.
    removed_synced_child_ids = models.JSONField(
        default=dict, db_default=Value({}, output_field=models.JSONField()), blank=True
    )
    result_summary = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    undone_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "projects_structural_operation"
        ordering = ["-created_at"]
        indexes = [
            # The nightly purge scan (ADR-0880 §9).
            models.Index(fields=["created_at"], name="structop_created_idx"),
            models.Index(fields=["project", "created_at"], name="structop_proj_idx"),
            # The top-of-stack lookup (§8): newest ACTIVE row for one actor in
            # one project, run on every undo and on every list serialization.
            models.Index(
                fields=["project", "applied_by", "status", "created_at"],
                name="structop_stack_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"StructuralOperation({self.id}, {self.kind}, {self.status})"


class ExpenseCategory(models.TextChoices):
    """What a non-labor expense pays for (ADR-1462). An open enum (ADR-1291): new values
    may be added later, so a client must show an unknown value rather than fail on it."""

    RENTAL = "rental", "Rental"
    CLOUD = "cloud", "Cloud"
    LICENSE = "license", "License"
    AGENT_TOKENS = "agent_tokens", "Agent tokens"
    TRAVEL = "travel", "Travel"
    OTHER = "other", "Other"


class ExpenseKind(models.TextChoices):
    ONE_TIME = "one_time", "One-time"
    RECURRING = "recurring", "Recurring"


class ExpenseCadence(models.TextChoices):
    WEEKLY = "weekly", "Weekly"
    MONTHLY = "monthly", "Monthly"
    QUARTERLY = "quarterly", "Quarterly"


class Expense(models.Model):
    """A non-labor cost on a project: a rental, a cloud bill, a license (ADR-1462).

    A one-time expense has a ``date``. A recurring one has ``start``, ``end`` and a
    ``cadence``, and its occurrences are computed when cost is read, never stored, so
    editing a recurring expense cannot leave stale occurrence rows behind
    (``projects/expenses.py``). There is no currency field: every amount is in
    ``Workspace.currency`` (ADR-1324, no FX). Soft-deleted rows stop counting in cost.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey("Project", on_delete=models.CASCADE, related_name="expenses")
    task = models.ForeignKey(
        "Task", on_delete=models.SET_NULL, null=True, blank=True, related_name="expenses"
    )
    category = models.CharField(max_length=32, choices=ExpenseCategory.choices)
    kind = models.CharField(max_length=16, choices=ExpenseKind.choices)
    amount = models.DecimalField(max_digits=14, decimal_places=2, validators=[MinValueValidator(0)])
    date = models.DateField(null=True, blank=True)
    start = models.DateField(null=True, blank=True)
    end = models.DateField(null=True, blank=True)
    cadence = models.CharField(
        max_length=16, choices=ExpenseCadence.choices, blank=True, default=""
    )
    note = models.TextField(blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="+"
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    is_deleted = models.BooleanField(default=False)

    class Meta:
        ordering = ["project", "created_at"]
        indexes = [
            models.Index(fields=["project", "is_deleted"], name="expense_project_live_idx"),
        ]
        constraints = [
            models.CheckConstraint(condition=Q(amount__gte=0), name="expense_amount_non_negative"),
        ]

    def __str__(self) -> str:
        return f"Expense({self.id}, {self.category}, {self.amount})"
