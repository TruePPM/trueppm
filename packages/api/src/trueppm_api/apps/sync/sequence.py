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

``Dependency`` and ``TaskRelation`` have no ``project`` FK of their own, but they
*are* delivered as their own collections, so they allocate through their edge's
owning task (``predecessor`` / ``source``), read off the denormalized
``sync_project`` column the pull also filters on (#4098). They must: the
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

``Calendar`` is delivered by the project pull but is *not* sequenced here. One
calendar may be shared by many projects, and stamping it from their sequences
meant locking every one of them for the editor's whole transaction and raising
them all to the busiest one's count. The pull keys it on the calendar's own
``server_version`` through a separate ``calendar_cursor`` instead (ADR-0686
amendment).
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.conf import settings
from django.db import connection, models, transaction
from django.db.models import F, Value
from django.db.models.functions import Greatest

from trueppm_api.core.db import bound_transaction_waits, is_deadlock_abort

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


def batch_cache_keys() -> frozenset[Any]:
    """Projects whose coalesced-batch draw is already cached (empty outside a batch)."""
    cache = _batch_cache()
    return frozenset(cache) if cache is not None else frozenset()


def forget_batch_draws_since(keys_before: frozenset[Any]) -> None:
    """Drop coalesced-batch draws made after ``keys_before`` was captured.

    A write rolled back to a savepoint (a no-op edit, #4935) also rolls back the
    ``UPDATE`` that raised the project's sequence, but the batch cache still holds
    the value it returned. A later row in the same batch would then be stamped with
    a cursor above the project's reverted watermark, and a row above the watermark
    is never delivered. Forgetting the draw makes the next row draw afresh.
    """
    cache = _batch_cache()
    if cache is None:
        return
    for pid in set(cache) - keys_before:
        del cache[pid]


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

    The single-owner case — every resolver in ``_resolvers`` today — is one
    ``UPDATE … RETURNING``.

    A row owned by several projects can carry only one ``sync_seq``, so it draws
    from *every* owner and keeps the maximum. No synced model is resolved that
    way any longer: ``Calendar`` was, and that both locked every co-owner for the
    writer's whole transaction and raised each to the busiest one's count, so it
    moved to its own cursor. A new multi-owner model should do the same.

    The follow-up ``_raise_to`` is what preserves the invariant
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
    order so two stampers cannot cycle on project rows either. For rows the transaction
    did not write, use :func:`restamp_rows`, which never waits for one.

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


#: Tries at a deferred restamp before it is logged as lost (:class:`_Restamp`).
_DEFERRED_RESTAMP_ATTEMPTS = 3

#: How long one transaction's deferred restamps may take together before they stop waiting
#: for locks (:class:`_RestampBudget`). They run in the request thread after the response's
#: transaction has committed, and TruePPM configures no database-wide ``lock_timeout`` or
#: ``statement_timeout``, so without this a long-held row lock would keep a web worker.
_DEFERRED_RESTAMP_BUDGET_MS = 5_000

#: Run time a statement keeps on top of the budget, so that a row which is free can still
#: be stamped when the budget is spent.
_DEFERRED_RESTAMP_WORK_MS = 1_000

#: Row ids named in the failure log; the rest are counted.
_DEFERRED_RESTAMP_LOGGED_PKS = 20


class _RestampBudget:
    """The time all deferred restamps of one transaction share.

    A bulk write calls :func:`restamp_rows` once per task and each call gets its own
    callback, so a limit per callback would add up to one full wait per held row.

    It is reached only through the callbacks that hold it. A rolled-back savepoint takes
    its callbacks away and leaves nothing behind here, and the budget is gone with the
    last callback, so no later transaction on the connection can inherit a spent one.
    """

    def __init__(self) -> None:
        self._spent = 0.0
        self._started = 0.0

    @contextmanager
    def spend(self) -> Iterator[None]:
        """Charge the time the block takes; :meth:`bound_waits` is called inside it."""
        self._started = time.monotonic()
        try:
            yield
        finally:
            self._spent += time.monotonic() - self._started

    def bound_waits(self) -> None:
        """Limit the current transaction's lock waits to what is left.

        Never below 1 ms, because ``0`` means "no limit". At 1 ms a free row is still
        stamped and a held one fails at once, so a spent budget costs the held rows only.
        """
        spent = self._spent + time.monotonic() - self._started
        left = max(1, int(_DEFERRED_RESTAMP_BUDGET_MS - spent * 1000))
        # lock_timeout restarts for each row a statement locks; statement_timeout is what
        # keeps one statement over many rows inside the budget.
        bound_transaction_waits(lock_ms=left, statement_ms=left + _DEFERRED_RESTAMP_WORK_MS)


class _Restamp:
    """One :func:`restamp_rows` call, kept in the transaction's own commit hooks.

    It does two jobs. As a **record** it says which rows this transaction has already
    dealt with. Django drops a commit hook when the savepoint it was registered under
    rolls back, and empties the list when the transaction ends, which is exactly when
    the stamps themselves are undone or published. A set kept anywhere else would have
    to rebuild that bookkeeping. As a **callback** it stamps the rows in ``deferred``,
    which another transaction held when the call ran.
    """

    def __init__(
        self, model: Any, block: Any, pks: set[str], deferred: set[str], budget: _RestampBudget
    ) -> None:
        self.model = model
        self.block = block
        self.pks = pks
        self.deferred = deferred
        self.budget = budget

    def __call__(self) -> None:
        """Stamp the deferred rows in a transaction of their own, waiting for each lock.

        The wait is safe here: nothing is held yet, and the rows are locked (in pk
        order) before the draw locks the project, as ``save()`` does. A writer that
        saves several rows can still form a cycle with it, so a lost deadlock is
        retried. Nothing else is: a lock timeout means the holder is slow. The time comes
        out of the transaction's shared :class:`_RestampBudget`. The write
        that asked for the restamp has committed, so a failure is logged and never
        raised into its request.
        """
        if not self.deferred:
            return
        with self.budget.spend():
            self._stamp()

    def _stamp(self) -> None:
        for attempt in range(1, _DEFERRED_RESTAMP_ATTEMPTS + 1):
            try:
                with transaction.atomic():
                    self.budget.bound_waits()
                    rows = list(
                        self.model._base_manager.select_for_update(no_key=True)
                        .filter(pk__in=self.deferred)
                        .order_by("pk")
                        .values_list("pk", "project_id")
                    )
                    # The project row is a second wait, so take off what the first one used.
                    self.budget.bound_waits()
                    stamp_rows_with_sync_seq(self.model, rows)
                return
            except SoftTimeLimitExceeded:
                raise
            except Exception as exc:
                if is_deadlock_abort(exc) and attempt < _DEFERRED_RESTAMP_ATTEMPTS:
                    continue
                logger.exception(
                    "deferred sync restamp failed for %d %s rows (first %d: %s): offline "
                    "clients keep the old rollup until the row or its subtree next changes",
                    len(self.deferred),
                    self.model.__name__,
                    _DEFERRED_RESTAMP_LOGGED_PKS,
                    sorted(self.deferred)[:_DEFERRED_RESTAMP_LOGGED_PKS],
                )
                return


def _outermost_block() -> Any:
    """The atomic block that is this connection's real transaction.

    A test case wraps every request in one database transaction; its blocks are
    skipped so that each request counts as the transaction it is in production.
    """
    for block in connection.atomic_blocks:
        if not getattr(block, "_from_testcase", False):
            return block
    return None


def restamp_rows(model: Any, pks: Iterable[Any]) -> None:
    """Re-serve rows this transaction did **not** write to the delta pull, once each.

    For a row whose read-time rollup changed because another row stopped pointing at
    it: a task's former parent, the sprint it left. :func:`stamp_rows_with_sync_seq` is
    for rows the caller already wrote, and so already has locked.

    **It never waits for a row.** The caller's own saves have drawn from the project's
    sequence, so it holds the project row, while a concurrent ``save()`` of one of these
    rows holds that row and waits for the project. Waiting for the row here would close
    the cycle and Postgres would abort one side. Taking the locks before the caller's
    first write is not open either: the set is known only from what each write found,
    row by row in a bulk request, and locking a row's ancestors after its siblings would
    cycle with the restructures that lock a parent before its descendants. So free rows
    are stamped at once (``SKIP LOCKED``), committing with the change that moved their
    rollup, and only rows another transaction holds are left for :class:`_Restamp` to
    stamp just after commit.

    A deferred stamp can be lost only if the process dies between the commit and that
    callback, or the callback fails, *and* the holder does not itself stamp the row. A
    holder that saves it does: it waits for the project row, so it draws after this
    commit and re-serves the row with the new rollup.

    **Once per transaction is enough.** The first draw holds the project row until
    commit, so no client can have a cursor at or above a value drawn here: a row stamped
    early is delivered in its final state however much later in the transaction its
    rollup moves again. A deferred row draws after the commit, above any cursor handed
    out in between.
    """
    # Text, because callers hold a pk as a UUID or as the string they were sent.
    wanted = {str(pk) for pk in pks}
    if not wanted:
        return
    # atomic: a savepoint inside the writer's transaction; for a caller in autocommit it
    # keeps the draw, the stamp and the record in one commit (#2617).
    with transaction.atomic():
        block = _outermost_block()
        budget: _RestampBudget | None = None
        for _sids, func, *_ in connection.run_on_commit:
            if isinstance(func, _Restamp) and func.block is block:
                # Every surviving callback of a transaction holds the same budget, because
                # each new one takes it from those before it, whatever their model.
                budget = func.budget
                if func.model is model:
                    wanted -= func.pks
                    if not wanted:
                        return
        rows = list(
            model._base_manager.select_for_update(skip_locked=True, no_key=True)
            .filter(pk__in=wanted)
            .order_by("pk")
            .values_list("pk", "project_id")
        )
        if rows:
            stamp_rows_with_sync_seq(model, rows)
        deferred = wanted - {str(pk) for pk, _project_id in rows}
        # on-commit-ok: stamps rows in its own transaction, no Celery dispatch
        transaction.on_commit(_Restamp(model, block, wanted, deferred, budget or _RestampBudget()))


def allocate(instance: Any) -> None:
    """Stamp ``instance.sync_seq`` with a fresh cursor value from its owner(s).

    A no-op for models outside the sync union, which includes ``Calendar``: the
    project pull delivers it on its own ``calendar_cursor`` rather than on any
    project's sequence (see ``_resolvers``).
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
        # ``Calendar`` is deliberately absent. It is an org-wide library row many
        # projects may share, so a value from their sequences would have to be
        # drawn from — and lock — every one of them, and raise each to the
        # busiest one's count (a cross-project write, and a side channel on
        # activity volume). The project pull delivers it on its own
        # ``calendar_cursor``, keyed on the calendar's ``server_version`` instead.
        SprintRetro: lambda i: Sprint.objects.filter(pk=i.sprint_id).values_list(
            "project_id", flat=True
        ),
        RetroActionItem: lambda i: SprintRetro.objects.filter(pk=i.retro_id).values_list(
            "sprint__project_id", flat=True
        ),
        # Task-child collections and graph edges (#4098). Each carries a
        # denormalized ``sync_project`` that ``SyncProjectMixin.save()`` derives
        # from its task (edges: ``predecessor`` / ``source``) just before this
        # resolver runs. Reading the cursor's owner off that column, rather than
        # re-walking the task, is what keeps the invariant the pull depends on:
        # the project whose sequence stamped ``sync_seq`` is exactly the project
        # the pull filters ``sync_project`` on. Both must allocate — a row left at
        # ``sync_seq = 0`` is never delivered, not even on a cold start.
        #
        # A time entry's owner is its task's project (ADR-0185 §6). Any user's
        # entry advances the project cursor; the per-user sync filter lives in the
        # delta query, not here — a cursor value the caller cannot see only costs
        # a pull that returns nothing for that row.
        TaskSuggestedAssignee: lambda i: [i.sync_project_id],
        TaskLink: lambda i: [i.sync_project_id],
        Dependency: lambda i: [i.sync_project_id],
        TaskRelation: lambda i: [i.sync_project_id],
        TaskRecurrenceRule: lambda i: [i.sync_project_id],
        # A task-less (non-project) entry has no project and is outside sync scope
        # (ADR-1495 §4 amendment): resolve no owner, so it draws no ``sync_seq``.
        TimeEntry: lambda i: [i.sync_project_id] if i.sync_project_id else [],
    }


#: Populated by :func:`register_sequence_receivers` at app-ready. Empty before
#: then, which makes ``allocate`` a no-op — correct during app loading.
OWNER_RESOLVERS: dict[type[models.Model], Resolver] = {}

#: Models whose ``sync_seq`` is drawn from the installation-wide program sequence
#: rather than an owning project's (ADR-0747, #2498). Populated at app-ready
#: alongside ``OWNER_RESOLVERS`` — empty before then, so ``allocate`` is a no-op
#: during app loading, exactly as for the project path.
PROGRAM_SEQUENCE_MODELS: set[type[models.Model]] = set()


def register_sequence_receivers() -> None:
    """Populate the owner-resolver map and the program-sequence model set.

    Called from ``SyncConfig.ready``.
    """
    from trueppm_api.apps.access.models import ProgramMembership
    from trueppm_api.apps.projects.models import Program

    OWNER_RESOLVERS.clear()
    OWNER_RESOLVERS.update(_resolvers())

    # ADR-0747: the two program-scoped synced models. Deliberately NOT in
    # OWNER_RESOLVERS — they resolve to no project, and adding them there would
    # make them silently unallocated rather than program-allocated.
    PROGRAM_SEQUENCE_MODELS.clear()
    PROGRAM_SEQUENCE_MODELS.update({Program, ProgramMembership})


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
