"""``migrate`` serialized behind a PostgreSQL advisory lock (#3188).

The chart runs ``migrate`` as a **per-pod init container**, not as a
``pre-upgrade`` hook Job. At ``replicaCount: 1`` that is harmless; at 2 or more
every pod runs it concurrently against one database, and Django has no
concurrency control of its own — each process reads ``django_migrations``,
decides the same migration is unapplied, and both run it. The outcomes are a
duplicate-key error on the ``django_migrations`` insert, a lock timeout between
two concurrent ``ALTER TABLE``s, or a partially-applied DDL sequence, depending
on timing. All three surface as a crash-looping init container during a rollout,
which is the worst moment to be debugging schema state.

A session-level advisory lock is the cheap fix and needs no new infrastructure:
PostgreSQL already arbitrates it, the losers block rather than fail, and by the
time they acquire the lock the winner has finished so their own ``migrate`` is a
no-op. Advisory locks are also released automatically if the holder's connection
dies, so a killed init container cannot wedge the next rollout.

Deliberately a separate command rather than an override of ``migrate``: an
operator running ``manage.py migrate`` by hand should get Django's command with
Django's semantics, and a wrapper that silently changed it would be a surprise
in exactly the situation where surprises are expensive.

Before taking the lock the command waits, bounded, for the database to answer
(#5314). A ``helm upgrade`` can replace the PostgreSQL pod at the same moment it
starts the pods and hook Jobs that run this, and a Job has only ``backoffLimit``
attempts, so exiting on the first refused connection fails the whole release.

Running migrations alongside live workers (#5428, ADR-1683). ``helm upgrade``
migrates in the new api pods while the previous release's worker pods are still
running tasks, and nothing orders the two. A migration that needs an ACCESS
EXCLUSIVE lock (``ALTER TABLE``, ``AddConstraint``, a non-concurrent index) then
queues behind a worker transaction, and every later query on that table queues
behind the migration: the whole application stalls for as long as the worker
holds its lock, or the two deadlock. So every schema statement a migration runs
inside its transaction (``ALTER``, ``CREATE``, ``DROP``, ``LOCK`` and the other
table-lock-taking verbs, see ``_takes_schema_lock``) carries ``SET LOCAL
lock_timeout`` (``--ddl-lock-timeout``): the migration waits at most that long
for the table lock, rolls back, and the command retries the whole ``migrate``
until the ``--lock-timeout`` budget runs out. A deadlock that PostgreSQL
resolves by cancelling the migration is retried the same way. Data statements
(a ``RunPython`` backfill's ``UPDATE``/``SELECT``) are left unbounded: their
row-lock waits do not queue other queries behind an ACCESS EXCLUSIVE request,
and bounding them would turn a backfill that waits a few seconds for a worker's
row into a full rollback and redo. ``SET LOCAL`` rather than a session ``SET``
because it is scoped to one transaction, which is also all a transaction pooler
guarantees to keep on one server connection. A migration declared ``atomic =
False`` runs in autocommit and gets no bound; nor does this do anything about
old worker code reading a schema it predates (version skew, CLAUDE.md migration
rule 8).

``--drain-workers`` (the development Compose stack only): when migrations are
pending, wait until no Celery worker answers a ping before migrating. It does
not stop anything itself: a worker started with
``TRUEPPM_CELERY_WORKER_SCHEMA_GUARD`` sees the same pending migrations and
shuts itself down (``trueppm_api.core.worker_schema_guard``).
"""

from __future__ import annotations

import contextlib
import os
import re
import time
from collections.abc import Iterator
from typing import Any

from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import DatabaseError, connection

#: Env var naming a direct (non-pooled) PostgreSQL URL for the lock connection.
#: A session-level advisory lock only means something if every statement of the
#: session runs on ONE server connection. Behind a transaction pooler
#: (``TRUEPPM_DB_TRANSACTION_POOLING``, #2275) the lock call and the later unlock
#: can land on different server connections: the lock is then held by a pooled
#: connection some other client reuses, and never released. ``migrate`` itself is
#: fine through the pooler (each DDL statement runs in a transaction); only the
#: lock needs the real database.
DIRECT_URL_ENV = "DATABASE_DIRECT_URL"


#: Default for ``--db-wait``. Long enough to cover a PostgreSQL pod replacement
#: (start plus readiness probe). It adds to ``--lock-timeout`` (600s), and the sum
#: must stay below the chart's ``demo.activeDeadlineSeconds`` (#4355, #5314).
DEFAULT_DB_WAIT_SECONDS = 120

#: Default for ``--ddl-lock-timeout``: the longest a migration's schema statement
#: waits for a table lock, which is also the longest every other query on that table
#: queues behind it (#5428).
DEFAULT_DDL_LOCK_TIMEOUT_SECONDS = 5

#: Pause before re-running ``migrate`` after a lock timeout or deadlock.
DDL_RETRY_INTERVAL_SECONDS = 2

#: Pause between worker pings while ``--drain-workers`` waits.
DRAIN_POLL_SECONDS = 2

#: Pause between connection attempts.
DB_RETRY_INTERVAL_SECONDS = 2

#: Per-attempt cap, so a black-holed address cannot sit in one connect() call for
#: libpq's much longer default and overrun the deadline.
DB_CONNECT_TIMEOUT_SECONDS = 10


def _ping_database(connect_timeout: int) -> None:
    """Open, query and close every database connection this command depends on.

    Both are checked because they can fail independently: the lock uses
    ``DATABASE_DIRECT_URL`` when set, while ``migrate`` always uses the default
    connection. The query matters behind a pooler, which accepts connections
    while the database behind it is still down.
    """
    import psycopg

    options: dict[str, Any] = {"autocommit": True, "connect_timeout": connect_timeout}
    with psycopg.connect(**{**connection.get_connection_params(), **options}) as default:
        default.execute("SELECT 1")
    direct_url = os.environ.get(DIRECT_URL_ENV, "").strip()
    if direct_url:
        with psycopg.connect(direct_url, **options) as direct:
            direct.execute("SELECT 1")


def _is_lock_conflict(exc: BaseException) -> bool:
    """True when ``exc`` is a lock timeout or a deadlock, at any wrapping depth.

    Django re-raises driver errors as its own ``OperationalError`` with the
    psycopg error as ``__cause__``; ``migrate`` can wrap once more.
    """
    from psycopg import errors

    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        if isinstance(current, (errors.LockNotAvailable, errors.DeadlockDetected)):
            return True
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return False


#: Leading keywords of the statements that take a table-level lock strong enough
#: to queue every later query on the table (ACCESS EXCLUSIVE, EXCLUSIVE, SHARE
#: ...). ``DO`` is included because a ``RunSQL`` ``DO`` block is how a migration
#: runs conditional DDL. A data statement that happens to start with none of
#: these runs unbounded, which is the behavior before #5428.
_SCHEMA_LOCK_KEYWORDS = frozenset(
    {
        "ALTER",
        "CLUSTER",
        "COMMENT",
        "CREATE",
        "DO",
        "DROP",
        "GRANT",
        "LOCK",
        "REFRESH",
        "REINDEX",
        "REVOKE",
        "TRUNCATE",
    }
)

_LEADING_NOISE = re.compile(r"(?:\s+|--[^\n]*(?:\n|$)|/\*.*?\*/)*", re.DOTALL)
_FIRST_WORD = re.compile(r"[A-Za-z]+")


def _takes_schema_lock(sql: Any) -> bool:
    """True when any statement in ``sql`` starts with a schema-lock keyword.

    Splitting on ``;`` is naive (a literal or a dollar-quoted body can contain
    one), but a misread fragment can only add a bound, never remove the one on a
    real leading ``ALTER``.
    """
    text = sql if isinstance(sql, str) else str(sql)
    for piece in text.split(";"):
        # The noise pattern always matches at position 0, possibly empty.
        word = _FIRST_WORD.match(_LEADING_NOISE.sub("", piece, count=1))
        if word and word.group(0).upper() in _SCHEMA_LOCK_KEYWORDS:
            return True
    return False


def _bounded_lock_wrapper(timeout_ms: int) -> Any:
    """Return an execute wrapper that bounds table-lock waits of schema statements.

    Applies to a schema statement (``_takes_schema_lock``) run inside an atomic
    block, which is every DDL statement of a migration that is not ``atomic =
    False``. The bound is set immediately before the statement and reset to the
    session default immediately after it, so the data statements of the same
    transaction keep waiting for row locks as they always did.

    The ``SET LOCAL`` goes to the raw psycopg connection on a fresh client cursor,
    never to ``context["cursor"]``: for ``QuerySet.iterator()`` that is a
    server-side cursor, where any statement becomes ``DECLARE ... CURSOR FOR
    <statement>`` and a ``SET`` is a syntax error. ``executemany`` is never a
    schema statement and passes straight through.

    Skipped outside a transaction (a ``SET LOCAL`` there is a no-op with a
    warning) and once the transaction has failed: the only statement that can
    run then is ``ROLLBACK TO SAVEPOINT``, and a ``SET LOCAL`` ahead of it would
    fail too and leave the transaction unrecoverable.
    """
    from psycopg.pq import TransactionStatus

    bound = f"SET LOCAL lock_timeout = '{int(timeout_ms)}ms'"
    unbound = "SET LOCAL lock_timeout TO DEFAULT"

    def _send(raw: Any, statement: str) -> None:
        with raw.cursor() as cursor:
            cursor.execute(statement)

    def wrapper(execute: Any, sql: Any, params: Any, many: bool, context: dict[str, Any]) -> Any:
        db = context["connection"]
        raw = db.connection
        if (
            many
            or not db.in_atomic_block
            or raw.info.transaction_status == TransactionStatus.INERROR
            or not _takes_schema_lock(sql)
        ):
            return execute(sql, params, many, context)
        _send(raw, bound)
        result = execute(sql, params, many, context)
        _send(raw, unbound)
        return result

    return wrapper


def _has_pending_migrations() -> bool:
    """True when this code knows a migration the database has not applied."""
    from django.db.migrations.executor import MigrationExecutor

    executor = MigrationExecutor(connection)
    return bool(executor.migration_plan(executor.loader.graph.leaf_nodes()))


def _live_workers() -> list[str]:
    """Names of the Celery workers that answer a broadcast ping."""
    from trueppm_api.celery import app

    replies = app.control.ping(timeout=1.0) or []
    return sorted(name for reply in replies for name in reply)


@contextlib.contextmanager
def _lock_cursor() -> Iterator[Any]:
    """Yield a cursor on a connection that is safe to hold a session lock on."""
    direct_url = os.environ.get(DIRECT_URL_ENV, "").strip()
    if not direct_url:
        with connection.cursor() as cursor:
            yield cursor
        return
    import psycopg

    # autocommit: the lock must not sit inside a transaction a rollback could end.
    with psycopg.connect(direct_url, autocommit=True) as direct, direct.cursor() as cursor:
        yield cursor


#: Arbitrary but FIXED 64-bit key. Every TruePPM process must use the same one or
#: the lock arbitrates nothing; it is namespaced by the database, so two
#: TruePPM installs on separate databases never contend. Derived by hand rather
#: than hashed from a string so it is stable across Python versions —
#: ``hash()`` is salted per process and would silently give each pod its own lock.
MIGRATION_ADVISORY_LOCK_KEY = 4_113_188_001


class Command(BaseCommand):
    help = "Run `migrate` while holding a PostgreSQL advisory lock (#3188)."

    def add_arguments(self, parser: Any) -> None:
        parser.add_argument(
            "--lock-timeout",
            type=int,
            default=600,
            help=(
                "Seconds to wait for the lock before giving up. Must exceed the "
                "longest migration run, since every other pod waits out the "
                "winner. 0 waits forever."
            ),
        )

        parser.add_argument(
            "--db-wait",
            type=int,
            default=DEFAULT_DB_WAIT_SECONDS,
            help=(
                "Seconds to keep retrying while the database refuses or drops "
                "connections, before taking the lock. 0 tries once."
            ),
        )

        parser.add_argument(
            "--ddl-lock-timeout",
            type=int,
            default=DEFAULT_DDL_LOCK_TIMEOUT_SECONDS,
            help=(
                "Seconds a migration's schema statement (ALTER, CREATE, DROP, ...) "
                "may wait for a table lock before the migration rolls back and is "
                "retried (#5428). Data statements are not bounded. Retries share "
                "the --lock-timeout budget. 0 disables the bound."
            ),
        )

        parser.add_argument(
            "--drain-workers",
            type=int,
            default=0,
            help=(
                "When migrations are pending, wait up to this many seconds for "
                "every Celery worker to stop answering pings before migrating "
                "(#5428). 0 (the default) does not wait."
            ),
        )

    def _drain_workers(self, timeout: int) -> None:
        """Wait, bounded, until no Celery worker is running, if a migration is pending.

        A timeout or an unreachable broker logs a warning and returns: the
        lock bound still protects the migration, and a dev stack that cannot
        migrate is worse than one that migrates alongside a worker.
        """
        if not _has_pending_migrations():
            return
        deadline = time.monotonic() + timeout
        self.stdout.write("Migrations are pending: waiting for the Celery workers to stop.")
        while True:
            try:
                workers = _live_workers()
            except Exception as exc:  # broker down or misconfigured
                self.stderr.write(f"Could not ping the Celery workers ({exc}); migrating anyway.")
                return
            if not workers:
                self.stdout.write("No Celery worker is running; migrating.")
                return
            if time.monotonic() >= deadline:
                self.stderr.write(
                    f"Celery workers still running after {timeout}s (--drain-workers): "
                    f"{', '.join(workers)}. Migrating alongside them."
                )
                return
            self.stdout.write(f"Waiting for Celery workers to stop: {', '.join(workers)}")
            time.sleep(DRAIN_POLL_SECONDS)

    def _migrate(self, ddl_timeout: int, deadline: float | None, budget: int) -> None:
        """Run ``migrate``, retrying a lock timeout or deadlock until ``deadline``."""
        wrapper = _bounded_lock_wrapper(ddl_timeout * 1000) if ddl_timeout > 0 else None
        while True:
            try:
                if wrapper is None:
                    call_command("migrate", "--noinput")
                else:
                    with connection.execute_wrapper(wrapper):
                        call_command("migrate", "--noinput")
                return
            except DatabaseError as exc:
                if not _is_lock_conflict(exc):
                    raise
                reason = " ".join(str(exc).split())
                if deadline is not None and time.monotonic() >= deadline:
                    raise CommandError(
                        f"A migration could not take its locks within {budget}s "
                        f"(--lock-timeout). Last error: {reason}"
                    ) from exc
                self.stdout.write(
                    "A migration could not take a table lock that running queries "
                    f"hold, and was rolled back; retrying in {DDL_RETRY_INTERVAL_SECONDS}s: "
                    f"{reason}"
                )
                time.sleep(DDL_RETRY_INTERVAL_SECONDS)

    def _wait_for_database(self, timeout: int) -> None:
        """Retry until the database answers, or raise once ``timeout`` has passed.

        Every ``OperationalError`` is retried, a wrong password included: libpq
        does not reliably tell it apart from a server that is still starting, so
        the last error is logged on each attempt and repeated in the failure.
        """
        import psycopg

        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            # libpq treats a connect_timeout below 2s as 2s.
            attempt_timeout = max(2, min(DB_CONNECT_TIMEOUT_SECONDS, int(remaining)))
            try:
                _ping_database(attempt_timeout)
                return
            except psycopg.OperationalError as exc:
                reason = " ".join(str(exc).split())
                if time.monotonic() >= deadline:
                    raise CommandError(
                        f"The database was still unavailable after {timeout}s "
                        f"(--db-wait). Last error: {reason}"
                    ) from exc
                self.stdout.write(f"Waiting for the database: {reason}")
                time.sleep(DB_RETRY_INTERVAL_SECONDS)

    def handle(self, *args: Any, **options: Any) -> None:
        if connection.vendor != "postgresql":
            # SQLite has no advisory locks, and a non-PostgreSQL backend is
            # necessarily a single-process dev setup where the race cannot occur.
            self.stdout.write("Not PostgreSQL — running migrate without a lock.")
            call_command("migrate", "--noinput")
            return

        self._wait_for_database(int(options["db_wait"]))

        timeout = int(options["lock_timeout"])
        deadline = time.monotonic() + timeout if timeout else None

        with _lock_cursor() as cursor:
            acquired = False
            while not acquired:
                # try_advisory_lock, not advisory_lock: blocking inside the
                # database would hold the connection with no way to report
                # progress or honor --lock-timeout. Polling costs one cheap
                # round trip a second and keeps the timeout ours to enforce.
                cursor.execute("SELECT pg_try_advisory_lock(%s)", [MIGRATION_ADVISORY_LOCK_KEY])
                row = cursor.fetchone()
                acquired = bool(row and row[0])
                if acquired:
                    break
                if deadline is not None and time.monotonic() >= deadline:
                    raise CommandError(
                        f"Timed out after {timeout}s waiting for the migration "
                        "advisory lock. Another pod is still migrating, or a "
                        "previous run's connection is still open."
                    )
                self.stdout.write("Waiting for the migration advisory lock…")
                time.sleep(1)

            self.stdout.write(self.style.SUCCESS("Acquired the migration advisory lock."))
            try:
                if int(options["drain_workers"]) > 0:
                    self._drain_workers(int(options["drain_workers"]))
                self._migrate(int(options["ddl_lock_timeout"]), deadline, timeout)
            finally:
                # Explicit unlock so a long-lived connection (the init container
                # exits right after, but tests and manual runs do not) does not
                # hold it until disconnect.
                cursor.execute("SELECT pg_advisory_unlock(%s)", [MIGRATION_ADVISORY_LOCK_KEY])
