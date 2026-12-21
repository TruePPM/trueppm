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


def _lock_timeout_seen_by_a_migration(*extra: str) -> str:
    seen: list[str] = []

    def _fake_migrate(*args: object, **kwargs: object) -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute("SHOW lock_timeout")
            seen.append(cursor.fetchone()[0])

    with mock.patch(_CALL, side_effect=_fake_migrate):
        call_command("migrate_locked", *extra, stdout=StringIO())
    assert len(seen) == 1
    return seen[0]


def test_a_migration_transaction_carries_the_lock_timeout() -> None:
    assert _lock_timeout_seen_by_a_migration("--ddl-lock-timeout", "7") == "7s"


def test_zero_disables_the_lock_timeout() -> None:
    assert _lock_timeout_seen_by_a_migration("--ddl-lock-timeout", "0") == "0"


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
                    cursor.execute("SELECT 1/0")
            except (IntegrityError, Exception):
                pass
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
    worker = threading.Thread(target=lambda: result.append(cmd._has_pending_migrations()))
    worker.start()
    worker.join()
    assert result == [False]
