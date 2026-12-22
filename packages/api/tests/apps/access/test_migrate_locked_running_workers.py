"""``migrate_locked`` bounds its lock waits and can wait for workers (#5428, ADR-1683).

``helm upgrade`` and a dev ``docker compose restart api`` both migrate while
Celery workers are running. These tests assert the two behaviors that make that
safe: a migration statement waits for a table lock no longer than
``--ddl-lock-timeout`` and the command retries the rollback; and
``--drain-workers`` holds the migration until no worker answers a ping.
"""

from __future__ import annotations

import threading
from io import StringIO
from typing import Any
from unittest import mock

import psycopg
import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import OperationalError, connection, transaction

from trueppm_api.apps.access.management.commands import migrate_locked as cmd

pytestmark = pytest.mark.django_db

_CALL = "trueppm_api.apps.access.management.commands.migrate_locked.call_command"
_SLEEP = "trueppm_api.apps.access.management.commands.migrate_locked.time.sleep"


def _lock_timeout_seen_by_a_migration(*extra: str) -> tuple[str, str]:
    """``lock_timeout`` as a schema statement sees it, and as the next data statement does."""
    seen: list[str] = []

    def _fake_migrate(*args: object, **kwargs: object) -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            # CREATE is a schema statement: the bound must be in force while it runs.
            cursor.execute(
                "CREATE TEMP TABLE _seen_lock_timeout AS "
                "SELECT current_setting('lock_timeout') AS v"
            )
            cursor.execute("SELECT v FROM _seen_lock_timeout")
            seen.append(cursor.fetchone()[0])
            cursor.execute("SHOW lock_timeout")
            seen.append(cursor.fetchone()[0])

    with mock.patch(_CALL, side_effect=_fake_migrate):
        call_command("migrate_locked", *extra, stdout=StringIO())
    assert len(seen) == 2
    return seen[0], seen[1]


def test_a_schema_statement_carries_the_lock_timeout_and_data_statements_do_not() -> None:
    assert _lock_timeout_seen_by_a_migration("--ddl-lock-timeout", "7") == ("7s", "0")


def test_zero_disables_the_lock_timeout() -> None:
    assert _lock_timeout_seen_by_a_migration("--ddl-lock-timeout", "0") == ("0", "0")


@pytest.mark.parametrize(
    ("sql", "expected"),
    [
        ('ALTER TABLE "x" ADD COLUMN "y" integer', True),
        ("  create index x on y (z)", True),
        ("-- note\n/* block */ DROP TABLE x", True),
        ("LOCK TABLE x IN ACCESS EXCLUSIVE MODE", True),
        ("UPDATE x SET y = 1; ALTER TABLE x ADD COLUMN z int", True),
        ("DO $$ BEGIN ALTER TABLE x ADD COLUMN z int; END $$", True),
        ("SELECT * FROM x FOR UPDATE", False),
        ("UPDATE x SET y = 1 WHERE id = %s", False),
        ('INSERT INTO "django_migrations" ("app") VALUES (%s)', False),
        ("SAVEPOINT s1", False),
    ],
)
def test_only_schema_statements_are_classified_as_taking_a_table_lock(
    sql: str, expected: bool
) -> None:
    assert cmd._takes_schema_lock(sql) is expected


def test_a_server_side_iterator_and_executemany_run_under_the_wrapper() -> None:
    """``QuerySet.iterator()`` uses a server-side cursor, where a SET is a syntax error.

    The wrapper must never send its statement on the wrapped cursor: before the
    fix every atomic data migration using ``.iterator()`` (teams 0002/0004, the
    webhooks and notifications squashes, profiles, timetracking) failed with
    ``syntax error at or near "SET"`` on a fresh install.
    """
    from django.contrib.contenttypes.models import ContentType

    assert not connection.settings_dict.get("DISABLE_SERVER_SIDE_CURSORS")
    with connection.execute_wrapper(cmd._bounded_lock_wrapper(1000)), transaction.atomic():
        rows = list(ContentType.objects.order_by("pk").iterator(chunk_size=2))
        with connection.cursor() as cursor:
            cursor.execute("CREATE TEMP TABLE _iter_probe (n integer)")
            cursor.executemany("INSERT INTO _iter_probe (n) VALUES (%s)", [(1,), (2,)])
            cursor.execute("SELECT count(*) FROM _iter_probe")
            inserted = cursor.fetchone()[0]
        # A schema statement after the iterator still gets the bound.
        more = list(ContentType.objects.order_by("pk").iterator(chunk_size=2))
    assert rows and rows == more
    assert inserted == 2


def test_real_migrations_using_iterator_apply_under_migrate_locked() -> None:
    """A real ``RunPython`` using ``.iterator()`` (teams 0004) runs under the wrapper."""
    from django.db.migrations.recorder import MigrationRecorder

    target = ("teams", "0004_backfill_default_teams_on_upgrade")
    call_command("migrate", "teams", "0003", verbosity=0, stdout=StringIO())
    assert target not in MigrationRecorder(connection).applied_migrations()

    call_command("migrate_locked", "--db-wait", "0", stdout=StringIO())
    assert target in MigrationRecorder(connection).applied_migrations()


def test_a_row_lock_wait_in_a_data_statement_is_not_bounded() -> None:
    """A backfill waiting for a worker's row lock waits; it is not rolled back and redone."""
    from django.contrib.contenttypes.models import ContentType

    pk = ContentType.objects.order_by("pk").values_list("pk", flat=True).first()
    params = {**connection.get_connection_params(), "autocommit": False}
    blocker = psycopg.connect(**params)
    blocker.execute("SELECT 1 FROM django_content_type WHERE id = %s FOR UPDATE", [pk])
    release = threading.Timer(2.0, blocker.rollback)
    attempts: list[str] = []

    def _fake_migrate(*args: object, **kwargs: object) -> None:
        attempts.append("attempt")
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute("UPDATE django_content_type SET model = model WHERE id = %s", [pk])

    release.start()
    try:
        with mock.patch(_CALL, side_effect=_fake_migrate):
            call_command("migrate_locked", "--ddl-lock-timeout", "1", stdout=StringIO())
    finally:
        release.join()
        blocker.close()
    assert attempts == ["attempt"]


def test_a_real_lock_conflict_times_out_and_is_retried() -> None:
    """End to end: another session holds a lock, the migration gives up and retries.

    Without the bound the first attempt would block for as long as the other
    session held its lock; here it fails after one second with PostgreSQL's
    own LockNotAvailable, the command retries, and the second attempt (the
    blocker gone) succeeds.
    """
    params = {**connection.get_connection_params(), "autocommit": False}
    blocker = psycopg.connect(**params)
    blocker.execute("LOCK TABLE django_content_type IN ACCESS SHARE MODE")
    attempts: list[str] = []

    def _fake_migrate(*args: object, **kwargs: object) -> None:
        try:
            with transaction.atomic(), connection.cursor() as cursor:
                cursor.execute("LOCK TABLE django_content_type IN ACCESS EXCLUSIVE MODE")
        except OperationalError:
            attempts.append("timed out")
            raise
        attempts.append("locked")

    def _release(_: float) -> None:
        blocker.rollback()

    out = StringIO()
    try:
        with mock.patch(_CALL, side_effect=_fake_migrate), mock.patch(_SLEEP, side_effect=_release):
            call_command("migrate_locked", "--ddl-lock-timeout", "1", stdout=out)
    finally:
        blocker.close()
    assert attempts == ["timed out", "locked"]
    assert "retrying" in out.getvalue()


def test_a_data_migration_can_still_recover_from_an_error_in_a_savepoint() -> None:
    """A failed statement inside a nested atomic() must still roll back to its savepoint."""
    from django.db import IntegrityError

    recovered: list[int] = []

    def _fake_migrate(*args: object, **kwargs: object) -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            try:
                with transaction.atomic():
                    # A schema statement, so the wrapper is active when it fails.
                    cursor.execute("CREATE TEMP TABLE _sp_fail AS SELECT 1/0 AS v")
            except (IntegrityError, Exception):
                pass
            cursor.execute("CREATE TEMP TABLE _sp_ok (n integer)")
            cursor.execute("SELECT 1")
            recovered.append(cursor.fetchone()[0])

    with mock.patch(_CALL, side_effect=_fake_migrate):
        call_command("migrate_locked", stdout=StringIO())
    assert recovered == [1]


def _lock_error() -> OperationalError:
    err = OperationalError("canceling statement due to lock timeout")
    err.__cause__ = psycopg.errors.LockNotAvailable("lock timeout")
    return err


def test_a_deadlock_is_retried_like_a_lock_timeout() -> None:
    err = OperationalError("deadlock detected")
    err.__cause__ = psycopg.errors.DeadlockDetected("deadlock detected")
    with mock.patch(_CALL, side_effect=[err, None]) as migrate, mock.patch(_SLEEP):
        call_command("migrate_locked", stdout=StringIO())
    assert migrate.call_count == 2


def test_any_other_database_error_is_not_retried() -> None:
    err = OperationalError("column does not exist")
    err.__cause__ = psycopg.errors.UndefinedColumn("column does not exist")
    with (
        mock.patch(_CALL, side_effect=err) as migrate,
        mock.patch(_SLEEP),
        pytest.raises(OperationalError),
    ):
        call_command("migrate_locked", stdout=StringIO())
    assert migrate.call_count == 1


def test_retries_stop_at_the_lock_timeout_budget() -> None:
    clock = iter([0.0, 0.0, 5.0, 11.0, 11.0, 11.0])

    with (
        mock.patch(_CALL, side_effect=_lock_error()),
        mock.patch(_SLEEP),
        mock.patch.object(cmd.time, "monotonic", side_effect=lambda: next(clock)),
        mock.patch.object(cmd.Command, "_wait_for_database"),
        pytest.raises(CommandError, match="could not take its locks within 10s"),
    ):
        call_command("migrate_locked", "--lock-timeout", "10", stdout=StringIO())


def _drain_run(pending: bool, pings: list[list[str]], *extra: str) -> tuple[list[str], str]:
    events: list[str] = []
    replies = iter(pings)

    def _ping() -> list[str]:
        workers = next(replies)
        events.append(f"ping:{len(workers)}")
        return workers

    out = StringIO()
    with (
        mock.patch.object(cmd, "_has_pending_migrations", return_value=pending),
        mock.patch.object(cmd, "_live_workers", side_effect=_ping),
        mock.patch(_CALL, side_effect=lambda *a, **k: events.append("migrate")),
        mock.patch(_SLEEP),
    ):
        call_command("migrate_locked", *extra, stdout=out, stderr=out)
    return events, out.getvalue()


def test_drain_waits_for_the_workers_before_migrating() -> None:
    events, _ = _drain_run(True, [["celery@a"], ["celery@a"], []], "--drain-workers", "60")
    assert events == ["ping:1", "ping:1", "ping:0", "migrate"]


def test_drain_does_nothing_without_pending_migrations() -> None:
    events, _ = _drain_run(False, [], "--drain-workers", "60")
    assert events == ["migrate"]


def test_drain_is_off_by_default() -> None:
    events, _ = _drain_run(True, [])
    assert events == ["migrate"]


def test_drain_gives_up_at_its_timeout_and_migrates_anyway() -> None:
    ticks = iter(range(0, 10**6, 1000))
    with (
        mock.patch.object(cmd.time, "monotonic", side_effect=lambda: float(next(ticks))),
        mock.patch.object(cmd.Command, "_wait_for_database"),
    ):
        events, output = _drain_run(True, [["celery@a"]] * 5, "--drain-workers", "1")
    assert events == ["ping:1", "migrate"]
    assert "Migrating alongside them" in output


def test_drain_proceeds_when_the_broker_is_unreachable() -> None:
    def _down() -> Any:
        raise ConnectionError("broker down")

    with (
        mock.patch.object(cmd, "_has_pending_migrations", return_value=True),
        mock.patch.object(cmd, "_live_workers", side_effect=_down),
        mock.patch(_CALL) as migrate,
    ):
        call_command(
            "migrate_locked", "--drain-workers", "60", stdout=StringIO(), stderr=StringIO()
        )
    assert migrate.call_count == 1


def test_pending_migration_check_sees_a_migrated_database_as_in_sync() -> None:
    result: list[bool] = []

    # Its own thread, so it gets its own connection outside the test transaction.
    def _check() -> None:
        try:
            result.append(cmd._has_pending_migrations())
        finally:
            connection.close()  # the thread's own connection, or teardown sees it open

    worker = threading.Thread(target=_check)
    worker.start()
    worker.join()
    assert result == [False]
