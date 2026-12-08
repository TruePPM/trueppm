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
"""

from __future__ import annotations

import contextlib
import os
import time
from collections.abc import Iterator
from typing import Any

from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import connection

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
                call_command("migrate", "--noinput")
            finally:
                # Explicit unlock so a long-lived connection (the init container
                # exits right after, but tests and manual runs do not) does not
                # hold it until disconnect.
                cursor.execute("SELECT pg_advisory_unlock(%s)", [MIGRATION_ADVISORY_LOCK_KEY])
