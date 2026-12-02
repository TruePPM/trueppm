"""Per-project monotonic sequence backing the sync delta cursor (ADR-0686, #2491).

``Project.last_sync_version`` is the allocator for a project's ``sync_seq``
sequence. Every synced write draws the next value in one statement::

    UPDATE projects_project SET last_sync_version = last_sync_version + 1
     WHERE id = %s RETURNING last_sync_version

and stamps it on the row's ``sync_seq``. Because every synced row in a project is
drawn from the same counter, the values are totally ordered within the project,
``MAX`` is a meaningful checkpoint, and the delta filter ``sync_seq__gt=since`` is
correct.

This replaces the ADR-0142 watermark *receivers*, which cached
``MAX(server_version)`` on the same column. That cache was faithful; the thing it
cached was not a valid ordering — ``server_version`` counts a single row's saves,
so comparing it against a project-wide maximum let a frequently-edited row raise
the checkpoint above every other row's counter and drop those rows from the delta
permanently (#2491). ``server_version`` keeps its per-row meaning (optimistic
lock, and the 1:1 history-row correspondence the ADR-0217 field-level merge
counts on); ``sync_seq`` is the replication cursor.

**The project row lock is load-bearing.** Allocation ``UPDATE``s the project row
and holds its write lock until commit, so concurrent synced writes to one project
serialize on allocation and commit order equals allocation order. Without that a
transaction could allocate 100, a later one allocate 101 and commit first, and a
pull between the two commits would report 101 and permanently skip 100 — this
same bug, reintroduced as a race. Under ``READ COMMITTED`` readers neither block
nor observe an uncommitted allocation, so a pull always reports a checkpoint whose
rows are all committed.

For a single write this adds no contention ADR-0142 did not already have: its
receivers issued ``UPDATE projects_project SET last_sync_version = Greatest(…)``
on every synced save, taking the same lock. For a *batch* the lock is held
longer. The old ``coalesce_watermark_bumps`` deferred its one UPDATE to context
exit, so the project row was locked only for the tail of the transaction; the
allocator cannot defer, because it must return a value to stamp on the first row.
Two concurrent uploads to the same project therefore serialize across the whole
apply rather than just its tail. That is the price of an ordered cursor — the
ordering is exactly what the lock buys — but it is a real change, not a wash.

``Dependency`` and ``TaskRelation`` carry no project FK, but they *are* delivered
as their own collections, so they allocate through their edge's owning task
(``predecessor`` / ``source``) exactly like any other synced row. They must: the
delta filters each collection on its own ``sync_seq``, so a row that never
allocates stays at 0 and ``sync_seq__gt=since`` never returns it — not even on a
cold start with ``since=0``.

Deliberately *not* allocated: every ``VersionedModel`` outside the sync union
(``PulseResponse``, ``RetroBoardItem``, ``BacklogItem``, ``ApiToken``, resources,
teams, …). They keep ``sync_seq = 0``; nothing reads it for them.

CPM output writes use ``bulk_update`` (ADR-0091) — no ``save()`` — and then stamp the
rows whose output changed through :func:`stamp_rows_with_sync_seq`, one draw per
project. The delta pull returns those columns, and no client recomputes them, so a
recompute that moved a row must move its cursor too. A recompute that changed nothing
draws nothing.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable, Collection, Iterable, Iterator
from contextlib import contextmanager
from typing import Any

from django.conf import settings
from django.db import connection, models
from django.db.models import F, Value
from django.db.models.functions import Greatest

#: A resolver maps a synced instance to the project ids whose sequence it draws
#: from. Direct FKs read the id off the instance (no query). Indirect ones return
#: a queryset that ``allocate`` materializes, costing one extra SELECT per save:
#: ``_next_seq`` needs a concrete id for its ``UPDATE … WHERE id = %s``, so unlike
#: the ADR-0142 receivers it replaces, the queryset cannot stay an IN-subquery.
Resolver = Callable[[Any], Iterable[Any]]

# Per-thread allocation cache for the coalesced-batch context (see
# ``coalesce_sync_seq``). ``None`` outside a batch, so a non-batch save allocates
# its own value exactly as before.
_batch_state = threading.local()


def _batch_cache() -> dict[Any, int] | None:
    return getattr(_batch_state, "active", None)


logger = logging.getLogger(__name__)


class SyncSeqOutsideTransactionError(RuntimeError):
    """A sync cursor was drawn in autocommit, apart from the row it stamps (#2617)."""


def _require_atomic() -> None:
    """Refuse (or, in production, loudly report) a cursor draw in autocommit.

    Every draw is an ``UPDATE`` that commits on its own in autocommit. The row it
    stamps is written by a *later* statement, so for that gap the allocator reads
    ``W`` while the row carrying ``W`` is invisible — a pull there publishes ``W``
    as the client's next ``since`` and the row is skipped by every pull after it,
    permanently and silently (#2617). ``VersionedModel.save()`` opens its own
    transaction for this reason; the bulk writers that call the allocator directly
    (``bulk_create`` / ``QuerySet.update`` paths) must run inside one.

    Strict mode (``TRUEPPM_SYNC_SEQ_REQUIRE_ATOMIC``, on in dev and tests) raises,
    so a new autocommit caller fails the first test that exercises it outside a
    test transaction. Production logs an error instead of failing the write: the
    caller's work is still correct apart from this window, and turning a narrow
    race into a hard outage is the worse trade for an operator.
    """
    if connection.in_atomic_block:
        return
    message = (
        "sync_seq drawn in autocommit: the allocator bump commits before the row it "
        "stamps, so a concurrent delta pull can skip that row permanently. Wrap the "
        "write in transaction.atomic() (#2617)."
    )
    if getattr(settings, "TRUEPPM_SYNC_SEQ_REQUIRE_ATOMIC", False):
        raise SyncSeqOutsideTransactionError(message)
    logger.error(message, stack_info=True)


def _next_seq(project_id: Any) -> int:
    """Draw the next value of ``project_id``'s sequence, or 0 if the row is gone.

    Returns 0 when the ``UPDATE`` matches no row — the project was hard-deleted
    concurrently, or (for a ``Project`` being INSERTed) does not exist yet. The
    caller decides what that means; a 0 cursor is simply never delivered.

    The statement lives in :func:`trueppm_api.core.db.increment_returning`, shared
    with the ``server_version`` bump so the API has one raw-SQL site.
    """
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.core.db import increment_returning

    _require_atomic()
    seq = increment_returning(Project, "last_sync_version", project_id)
    return seq if seq is not None else 0


def allocate_program_seq() -> int:
    """Draw the next value of the installation-wide program sequence (ADR-0747).

    The program slice of the sync protocol has no owning row to sequence from the
    way a task has its project: the accessible set is the per-user union of the
    caller's programs, and those programs are independent. A scalar cursor over
    per-program sequences would reintroduce the same defect one level up — a hot
    program's sequence outrunning a cold one's and dropping the cold program's rows
    from the delta permanently (#2498). One counter for every program-scoped write
    is what makes the scalar cursor sound again.

    Returns 0 if the singleton row is missing (a database predating the backfill
    migration). A row left at ``sync_seq = 0`` is simply never delivered, so this
    fails closed toward "not yet replicated" rather than toward a false checkpoint.
    """
    from trueppm_api.apps.sync.models import ProgramSyncSequence
    from trueppm_api.core.db import increment_returning

    _require_atomic()
    seq = increment_returning(ProgramSyncSequence, "value", ProgramSyncSequence.SINGLETON_PK)
    return seq if seq is not None else 0


def raise_program_tombstone_floor() -> int:
    """Mark every current program-pull cursor as unable to see a hard delete (#2474).

    Call inside the transaction that hard-deletes ``Program`` or
    ``ProgramMembership`` rows. Those rows vanish without a tombstone, so *every*
    client that already holds them — not just a stale one — would keep them
    forever. The floor therefore has to sit above every cursor a client can hold,
    which is the sequence head. Drawing a fresh value (rather than reading the
    head) both lands the floor strictly above every adopted ``since`` and takes
    the singleton's row lock, so commit order with concurrent program writes is
    preserved. The new head equals the floor, so the ``timestamp`` a full re-sync
    adopts is never below it and recovery cannot loop.

    Returns the new floor, or 0 when the singleton row is missing (a database
    predating its backfill migration — then no client holds a program cursor).
    """
    from trueppm_api.apps.sync.models import ProgramSyncSequence

    seq = allocate_program_seq()
    if seq:
        ProgramSyncSequence.objects.filter(pk=ProgramSyncSequence.SINGLETON_PK).update(
            tombstone_floor=Greatest(F("tombstone_floor"), Value(seq))
        )
    return seq


def backfill_tombstone_floors(
    project_model: Any, program_sequence_model: Any, run_model: Any
) -> None:
    """Raise every tombstone floor just above its sequence head (#2474 upgrade).

    Called by ``sync.0008_backfill_tombstone_floor`` with the historical models.
    Tombstones reaped before the floor existed never raised it, so the server
    cannot tell which clients missed one: every cursor a client holds has to be
    treated as stale, once. Each non-empty sequence therefore draws one fresh
    value and its floor is set to it — strictly above every ``since`` already
    handed out (``_below_tombstone_floor`` is a strict comparison, so a floor
    equal to the old head would spare a client sitting exactly on it), and still
    equal to the new head, so the ``timestamp`` a full re-sync adopts is never
    below the floor. A sequence at 0 has handed out no cursor and is left alone.

    One ``UPDATE`` per table: PostgreSQL evaluates every ``SET`` expression
    against the pre-update row, so both columns receive ``old head + 1``.

    **The head bump is not a plan change, so the plan-version copies move with
    it.** ``Project.last_sync_version`` is also the Monte Carlo plan version
    (``scheduling/forecast_staleness.py``, compared with ``!=``): a
    ``MonteCarloRun`` recorded at the pre-upgrade head would otherwise read
    ``project_changed`` after the upgrade — on the web, and to MCP clients — when
    nothing in the plan moved. Runs at exactly the old head are therefore bumped
    by one first, in the same transaction; a run already behind stays behind. The
    other copy, the cached ``monte-carlo/latest/`` entry, is not a database row:
    :func:`bump_cached_forecast_plan_versions` handles it after commit, best effort.
    """
    # Before the project UPDATE, while ``project__last_sync_version`` still holds
    # the old head the run was compared against.
    run_model._base_manager.filter(
        plan_version__isnull=False,
        plan_version=F("project__last_sync_version"),
        project__last_sync_version__gt=0,
    ).update(plan_version=F("plan_version") + 1)
    project_model._base_manager.filter(last_sync_version__gt=0).update(
        last_sync_version=F("last_sync_version") + 1,
        tombstone_floor=Greatest(F("tombstone_floor"), F("last_sync_version") + 1),
    )
    program_sequence_model._base_manager.filter(value__gt=0).update(
        value=F("value") + 1,
        tombstone_floor=Greatest(F("tombstone_floor"), F("value") + 1),
    )


def bump_cached_forecast_plan_versions(project_model: Any) -> int:
    """Move cached Monte Carlo entries along with the backfill's head bump (#2474).

    The 24-hour ``monte-carlo/latest/`` cache entry carries its own
    ``plan_version``, which a Scheduler+ run writes alongside its persisted row (#5181).
    An entry recorded at the old head (``last_sync_version - 1`` once the
    backfill committed) is bumped to the new head so it keeps reading ``current``.
    Best effort by design: the cache is not transactional, and an unreachable
    cache must not fail ``migrate`` — the cost of a miss is one forecast reading
    ``project_changed`` until it expires or is re-run. Returns the entries updated.
    """
    try:
        from django.core.cache import cache

        from trueppm_api.apps.scheduling.views import mc_latest_cache_key

        heads = {
            pk: int(head)
            for pk, head in project_model._base_manager.filter(last_sync_version__gt=1).values_list(
                "pk", "last_sync_version"
            )
        }
        keys = {mc_latest_cache_key(pk): head for pk, head in heads.items()}
        updated = 0
        for key, entry in cache.get_many(list(keys)).items():
            head = keys[key]
            version = entry.get("plan_version") if isinstance(entry, dict) else None
            if type(version) is int and version == head - 1:
                cache.set(key, {**entry, "plan_version": head}, timeout=86400)
                updated += 1
        return updated
    except Exception:  # a cache outage must not fail the migration
        return 0


def _raise_to(project_ids: Iterable[Any], seq: int) -> None:
    """Raise every project's allocator to at least ``seq`` (monotonic)."""
    from trueppm_api.apps.projects.models import Project

    Project.objects.filter(pk__in=project_ids).update(
        last_sync_version=Greatest(F("last_sync_version"), Value(seq))
    )


def allocate_for_projects(project_ids: list[Any]) -> int:
    """Return a cursor value valid for every project in ``project_ids``.

    The single-owner case — every synced model except ``Calendar`` — is one
    ``UPDATE … RETURNING``.

    A row owned by several projects (a ``Calendar`` shared by more than one) can
    carry only one ``sync_seq``, so it draws from *every* owner and keeps the
    maximum. The follow-up ``_raise_to`` is what preserves the invariant
    ``sync_seq <= last_sync_version`` for the owners whose draw came in lower —
    without it the shared row would sit permanently above one project's
    checkpoint and be redelivered on every single pull.
    """
    if not project_ids:
        return 0
    # Sort before taking any lock. A multi-owner row locks several project rows in
    # sequence, and the resolver's queryset has no ORDER BY — two concurrent saves
    # of the same shared calendar could otherwise grab the same two rows in
    # opposite orders and deadlock. A total order on the ids removes the cycle.
    project_ids = sorted(project_ids, key=str)
    batch = _batch_cache()
    if batch is None:
        seq = max(_next_seq(pid) for pid in project_ids)
    else:
        for pid in project_ids:
            if pid not in batch:
                batch[pid] = _next_seq(pid)
        seq = max(batch[pid] for pid in project_ids)
    if len(project_ids) > 1 and seq:
        _raise_to(project_ids, seq)
        if batch is not None:
            # Keep the cache consistent with the watermarks just raised. A later
            # row in the same batch owned only by a lower-drawing project would
            # otherwise reuse a value now *below* that project's watermark — and
            # a row at or below the checkpoint is never delivered.
            for pid in project_ids:
                batch[pid] = seq
    return seq


#: Rows per ``UPDATE … SET sync_seq`` in :func:`stamp_rows_with_sync_seq`; sized like
#: the CPM write-back's own batches so the ``pk IN (…)`` parameter list stays bounded.
STAMP_BATCH_SIZE = 500


def stamp_rows_with_sync_seq(
    model: Any, rows: Iterable[tuple[Any, Any]], batch_size: int = STAMP_BATCH_SIZE
) -> dict[Any, int]:
    """Give already-written rows a fresh cursor value, one draw per owning project.

    For bulk writers that change delivered columns without ``save()`` — the CPM
    write-back, whose dates, float and criticality are returned by the delta pull. A
    write that leaves ``sync_seq`` alone is invisible to every client already past it:
    the pull is ``sync_seq > since``, so a reconnecting or offline client would keep
    the old dates for as long as nobody edits the row by hand.

    ``rows`` is ``(pk, project_id)`` pairs. Every row of one project shares one value,
    as in :func:`coalesce_sync_seq`: the checkpoint is a maximum and the filter is
    strict, so a batch is wholly before or wholly after any client's cursor. That is
    one allocator ``UPDATE`` per project plus one ``UPDATE`` per ``batch_size`` rows,
    however large the cascade.

    **Call after the transaction's last task-row write, in the same transaction.**
    The draw locks the project row until commit. ``save()`` locks the task row first
    and the project row second (its ``server_version`` bump precedes the draw), so a
    caller that draws and then writes more task rows takes the two in the opposite
    order: a concurrent ``save()`` holding one of those later rows while it waits on
    the project lock deadlocks with the caller, and every ``save()`` in the project
    queues behind the rest of the caller's transaction. The stamp therefore runs after
    this transaction's last task-row write and holds the project lock only until
    commit. A phase-status rollup that runs earlier in the same transaction still draws
    before it writes phase rows (tracked in #5235). Projects are visited in a total
    order so two stampers cannot cycle on project rows either.

    ``server_version`` is deliberately left alone: it counts saves 1:1 with history
    rows, and the field-level merge (ADR-0217) reads a version gap with no history
    row behind it as ambiguous and refuses the next edit with a 409.

    Returns the value drawn for each project; a project that no longer exists draws 0
    and its rows are left untouched.
    """
    by_project: dict[Any, list[Any]] = {}
    for pk, project_id in rows:
        by_project.setdefault(project_id, []).append(pk)
    seqs: dict[Any, int] = {}
    for project_id in sorted(by_project, key=str):
        seq = allocate_for_projects([project_id])
        seqs[project_id] = seq
        if not seq:
            continue
        pks = by_project[project_id]
        for start in range(0, len(pks), batch_size):
            model._base_manager.filter(pk__in=pks[start : start + batch_size]).update(sync_seq=seq)
    return seqs


def allocate(instance: Any) -> None:
    """Stamp ``instance.sync_seq`` with a fresh cursor value from its owner(s).

    A no-op for models outside the sync union and for a synced row whose owning
    project cannot be resolved yet (a ``Calendar`` no project points at). Such a
    row keeps ``sync_seq = 0`` and is not delivered until an owner appears — see
    :func:`register_sequence_receivers`, which allocates a calendar the moment a
    project links to it.
    """
    # Program-scoped rows draw from the installation-wide sequence instead of a
    # project's (ADR-0747) — they have no owning project, and the per-user
    # accessible set makes a per-program sequence unusable under a scalar cursor.
    if type(instance) in PROGRAM_SEQUENCE_MODELS:
        seq = allocate_program_seq()
        if seq:
            instance.sync_seq = seq
        return

    resolver = OWNER_RESOLVERS.get(type(instance))
    if resolver is None:
        return
    project_ids = list(resolver(instance))
    if not project_ids:
        return
    seq = allocate_for_projects(project_ids)
    if not seq:
        return
    instance.sync_seq = seq
    if hasattr(instance, "last_sync_version") and instance.pk in project_ids:
        # A project drawing from its own sequence: keep the in-memory allocator in
        # step with the row the UPDATE just wrote. `last_sync_version` is excluded
        # from save()'s update_fields, so the DB value is already correct — this
        # only stops a caller reading a stale watermark off the saved instance.
        instance.last_sync_version = seq


def seed_project_sequence(project: Any) -> None:
    """Start a not-yet-INSERTed project's sequence at 1, in memory.

    ``Project`` is itself a synced row, but on the INSERT path there is no row to
    ``UPDATE`` — the allocator column and the cursor are written by the INSERT
    itself. Called from ``VersionedModel.save()``.
    """
    project.last_sync_version = 1
    project.sync_seq = 1
    # A row being INSERTed has no stored calendar FK to compare against, and the
    # calendar-link receiver allocates on ``created`` regardless. Recording "no
    # prior FK" here lets ``_on_project_pre_save`` skip its lookup: the pk has a
    # uuid4 default, so ``pk is None`` never short-circuits an INSERT (#2513).
    project._sync_loaded_calendar_id = None


@contextmanager
def coalesce_sync_seq() -> Iterator[None]:
    """Draw one cursor value per project for the whole block.

    Rows written together may share a ``sync_seq``: the delta is ``> since`` and
    the checkpoint is the maximum, so a batch is either wholly before or wholly
    after any client checkpoint. Sharing keeps the #1527 optimization that stopped
    a 500-row sync upload from issuing 500 ``UPDATE projects_project`` statements
    — it now issues one per project instead of one per row.

    The allocations run *inside* the caller's transaction, so a rollback discards
    them along with the rows. Re-entrancy is a no-op: a nested call shares the
    outermost cache.
    """
    if _batch_cache() is not None:
        yield
        return
    # Only the first draw per project reaches the allocator; later saves in the
    # batch reuse the cached value. If the batch itself runs in autocommit, each
    # save commits separately and the #2617 window reopens, so gate the batch here.
    _require_atomic()
    _batch_state.active = {}
    try:
        yield
    finally:
        _batch_state.active = None


def _resolvers() -> dict[type[models.Model], Resolver]:
    """Build the model → owning-project-ids map (imports are deferred to app-ready)."""
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.integrations.models import TaskLink
    from trueppm_api.apps.projects.models import (
        Calendar,
        Dependency,
        Label,
        Project,
        RetroActionItem,
        Risk,
        Sprint,
        SprintRetro,
        Task,
        TaskRecurrenceRule,
        TaskRelation,
        TaskSuggestedAssignee,
    )
    from trueppm_api.apps.timetracking.models import TimeEntry

    return {
        Project: lambda i: [i.pk],
        Task: lambda i: [i.project_id],
        ProjectMembership: lambda i: [i.project_id],
        Risk: lambda i: [i.project_id],
        Sprint: lambda i: [i.project_id],
        # Label catalog (ADR-0400) — direct project FK. The TaskLabel through-row
        # is deliberately absent: it has no cursor of its own, and attach/detach
        # saves the Task, which allocates there instead.
        Label: lambda i: [i.project_id],
        # A calendar may be shared by several projects — draw from all of them.
        Calendar: lambda i: list(
            Project.objects.filter(calendar_id=i.pk).values_list("pk", flat=True)
        ),
        SprintRetro: lambda i: Sprint.objects.filter(pk=i.sprint_id).values_list(
            "project_id", flat=True
        ),
        RetroActionItem: lambda i: SprintRetro.objects.filter(pk=i.retro_id).values_list(
            "sprint__project_id", flat=True
        ),
        TaskSuggestedAssignee: lambda i: Task.objects.filter(pk=i.task_id).values_list(
            "project_id", flat=True
        ),
        TaskLink: lambda i: Task.objects.filter(pk=i.task_id).values_list("project_id", flat=True),
        # Graph edges have no project FK of their own. Both are delivered as their
        # own sync collection filtered on their own `sync_seq`, so both must
        # allocate — otherwise they sit at 0 and are never delivered at all. The
        # owner is read off the endpoint the delta already scopes and orders by
        # (`predecessor` / `source`), matching their composite indexes.
        Dependency: lambda i: Task.objects.filter(pk=i.predecessor_id).values_list(
            "project_id", flat=True
        ),
        TaskRelation: lambda i: Task.objects.filter(pk=i.source_id).values_list(
            "project_id", flat=True
        ),
        TaskRecurrenceRule: lambda i: Task.objects.filter(pk=i.task_id).values_list(
            "project_id", flat=True
        ),
        # A time entry's owning project is reached through its task (ADR-0185 §6).
        # Any user's entry advances the project cursor; the per-user sync filter
        # lives in the delta query, not here — a cursor value the caller cannot
        # see only costs a pull that returns nothing for that row.
        TimeEntry: lambda i: Task.objects.filter(pk=i.task_id).values_list("project_id", flat=True),
    }


#: Populated by :func:`register_sequence_receivers` at app-ready. Empty before
#: then, which makes ``allocate`` a no-op — correct during app loading.
OWNER_RESOLVERS: dict[type[models.Model], Resolver] = {}

#: Models whose ``sync_seq`` is drawn from the installation-wide program sequence
#: rather than an owning project's (ADR-0747, #2498). Populated at app-ready
#: alongside ``OWNER_RESOLVERS`` — empty before then, so ``allocate`` is a no-op
#: during app loading, exactly as for the project path.
PROGRAM_SEQUENCE_MODELS: set[type[models.Model]] = set()


def _writes_calendar(update_fields: Collection[str] | None) -> bool:
    """Whether a save with these ``update_fields`` can change ``Project.calendar``."""
    return update_fields is None or bool({"calendar", "calendar_id"} & set(update_fields))


def register_sequence_receivers() -> None:
    """Populate the resolver map and connect the calendar-link receiver.

    Called from ``SyncConfig.ready``.
    """
    from django.db.models.signals import post_save, pre_save

    from trueppm_api.apps.access.models import ProgramMembership
    from trueppm_api.apps.projects.models import Calendar, Program, Project

    OWNER_RESOLVERS.clear()
    OWNER_RESOLVERS.update(_resolvers())

    # ADR-0747: the two program-scoped synced models. Deliberately NOT in
    # OWNER_RESOLVERS — they resolve to no project, and adding them there would
    # make them silently unallocated rather than program-allocated.
    PROGRAM_SEQUENCE_MODELS.clear()
    PROGRAM_SEQUENCE_MODELS.update({Program, ProgramMembership})

    def _on_project_pre_save(sender: type, instance: Any, **kwargs: Any) -> None:
        """Read the stored calendar FK when the instance did not load it (#2513).

        ``Project.from_db`` records ``_sync_loaded_calendar_id`` so the hot path
        needs no query. An instance built in memory — ``Project(pk=…).save()``,
        ``get_or_create``, fixtures — or loaded with ``calendar_id`` deferred has
        no such attribute, and treating "unknown" as "changed" re-ran the whole
        shared-calendar fan-out on a save that did not touch the FK. One SELECT
        on exactly those saves replaces the guess with the stored value.
        """
        if kwargs.get("raw") or "_sync_loaded_calendar_id" in instance.__dict__:
            return
        # An INSERT records "no prior FK" in ``seed_project_sequence`` before this
        # runs, so it returns above. ``_state.adding`` cannot stand in for that:
        # ``Project(pk=existing.pk).save()`` is still "adding" but is an UPDATE.
        if instance.pk is None or not _writes_calendar(kwargs.get("update_fields")):
            return
        instance._sync_loaded_calendar_id = (
            Project._base_manager.filter(pk=instance.pk)
            .values_list("calendar_id", flat=True)
            .first()
        )

    def _on_project_saved(sender: type, instance: Any, created: bool, **kwargs: Any) -> None:
        """Allocate the calendar when a project starts pointing at it.

        A ``Calendar`` created before any project references it resolves to no
        owner, so it keeps ``sync_seq = 0`` and would never be delivered. The
        moment a project links to it — at creation, or when the FK is repointed —
        it gains an owner and must be allocated, exactly once.

        ``raw`` saves (loaddata) bypass app logic; the DB may be mid-fixture-load,
        so skip — the backfill migration or a later real save establishes it.
        """
        if kwargs.get("raw") or instance.calendar_id is None:
            return
        if not created and not _writes_calendar(kwargs.get("update_fields")):
            # A partial save that does not write the FK cannot repoint it.
            return
        previous = getattr(instance, "_sync_loaded_calendar_id", None)
        if not created and previous == instance.calendar_id:
            return
        instance._sync_loaded_calendar_id = instance.calendar_id
        calendar = Calendar.objects.filter(pk=instance.calendar_id).first()
        if calendar is None:
            return
        allocate(calendar)
        if calendar.sync_seq:
            # A plain .update(): the calendar's own content did not change, so
            # this must not bump server_version or write a history row.
            Calendar.objects.filter(pk=calendar.pk).update(sync_seq=calendar.sync_seq)

    pre_save.connect(
        _on_project_pre_save,
        sender=Project,
        dispatch_uid="sync_sequence_project_calendar_prior",
        weak=False,
    )
    post_save.connect(
        _on_project_saved,
        sender=Project,
        dispatch_uid="sync_sequence_project_calendar_link",
        weak=False,
    )


def allocate_board_event_seq(project_id: Any) -> int | None:
    """Draw the next WebSocket replay ``seq`` for ``project_id`` (ADR-1285, #4386).

    **Must run inside the same ``transaction.atomic()`` as the ``BoardEvent``
    INSERT that carries the value.** The ``UPDATE … RETURNING`` takes the
    project's :class:`~trueppm_api.apps.sync.models.BoardEventSequence` row lock
    and holds it until that transaction commits, so a second event on the project
    waits for the first to commit before drawing — commit order equals allocation
    order — and a rolled-back event takes its value back with it, so the committed
    values stay dense.

    The counter row is created lazily on a project's first replayable event. Two
    concurrent first events are safe: ``get_or_create`` resolves the INSERT race
    inside its own savepoint, and both then serialize on the row lock.

    Returns ``None`` when the project does not exist (a broadcast that names a
    deleted or non-project id): the caller then broadcasts without a ``seq``,
    exactly as for an ephemeral event.
    """
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.sync.models import BoardEventSequence
    from trueppm_api.core.db import increment_returning

    seq = increment_returning(BoardEventSequence, "value", project_id)
    if seq is not None:
        return seq
    # Checked before the INSERT rather than left to the FK: Django's FKs are
    # DEFERRABLE INITIALLY DEFERRED, so a missing project would only fail at the
    # outermost COMMIT — outside any except clause the caller can put around this.
    if not Project.objects.filter(pk=project_id).exists():
        return None
    BoardEventSequence.objects.get_or_create(project_id=project_id)
    return increment_returning(BoardEventSequence, "value", project_id)


#: Gap placed between the old global ``BoardEvent`` id space and every project's new
#: per-project ``seq`` space by the #4386 migration (ADR-1285 §6).
#:
#: Seeding a project at its highest old id is not enough on its own. During a
#: rolling update the old pods keep minting *global* ids from the same identity
#: sequence, just above that seed, while the new pods hand out per-project values
#: in the same range. A client fed by both could then hold a cursor equal to a
#: project's head while having skipped one of its seqs, and the replay would owe it
#: nothing. Shifting every seed up by 2**32 puts the two spaces about four billion
#: apart: no id an old pod can mint during a minutes-long window reaches a
#: project's seq space, and every pre-upgrade cursor sits below its project's seed.
#:
#: Range: the column is a signed 64-bit ``BIGINT`` (max 2**63 - 1), and the web
#: client compares seqs as JavaScript numbers, exact up to 2**53 - 1. A seed is
#: an existing id plus 2**32 (about 4.3e9), so both limits are many orders of
#: magnitude away. The allocator's ``value + 1`` and the ``(project, seq)``
#: uniqueness work on the shifted values exactly as on small ones.
BOARD_EVENT_SEQ_UPGRADE_OFFSET = 2**32
