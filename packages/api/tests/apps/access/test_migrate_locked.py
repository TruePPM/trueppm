"""The migration advisory lock actually serializes (#3188).

The chart runs `migrate` as a per-pod init container, so at replicaCount >= 2
every pod runs it concurrently against one database. These tests assert the
lock is real — held for the duration, released afterwards, and mutually
exclusive against a second holder — rather than that the command exits 0, which
it would do with the lock removed entirely.
"""

from __future__ import annotations

import threading
from io import StringIO
from unittest import mock

import psycopg
import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection, connections

from trueppm_api.apps.access.management.commands.migrate_locked import (
    MIGRATION_ADVISORY_LOCK_KEY,
    _ping_database,
)

pytestmark = pytest.mark.django_db


def _lock_is_held() -> bool:
    """True when any session holds our advisory lock on this database."""
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND "
            "((classid::bigint << 32) | objid::bigint) = %s",
            [MIGRATION_ADVISORY_LOCK_KEY],
        )
        row = cursor.fetchone()
        return bool(row and row[0])


def test_lock_is_held_during_migrate_and_released_after() -> None:
    observed: list[bool] = []

    def _observe(*args: object, **kwargs: object) -> None:
        observed.append(_lock_is_held())

    with mock.patch(
        "trueppm_api.apps.access.management.commands.migrate_locked.call_command",
        side_effect=_observe,
    ):
        call_command("migrate_locked")

    assert observed == [True], "the lock was not held while migrate ran"
    assert not _lock_is_held(), "the lock survived the command"


def test_a_second_holder_blocks_until_timeout() -> None:
    """The whole point: two concurrent runs must not both proceed.

    Uses a second real connection as the competing 'pod'. With the lock removed
    from the command this test fails — the command would migrate immediately
    instead of timing out.
    """
    other = connections.create_connection("default")
    try:
        with other.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_lock(%s)", [MIGRATION_ADVISORY_LOCK_KEY])

        migrate_ran = threading.Event()
        with (
            mock.patch(
                "trueppm_api.apps.access.management.commands.migrate_locked.call_command",
                side_effect=lambda *a, **k: migrate_ran.set(),
            ),
            pytest.raises(CommandError, match="Timed out"),
        ):
            call_command("migrate_locked", "--lock-timeout", "1")

        assert not migrate_ran.is_set(), (
            "migrate ran while another session held the lock — the lock is not serializing"
        )
    finally:
        with other.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_unlock(%s)", [MIGRATION_ADVISORY_LOCK_KEY])
        other.close()


def test_lock_is_released_when_migrate_raises() -> None:
    """A failed migration must not wedge the next rollout."""
    with (
        mock.patch(
            "trueppm_api.apps.access.management.commands.migrate_locked.call_command",
            side_effect=RuntimeError("boom"),
        ),
        pytest.raises(RuntimeError, match="boom"),
    ):
        call_command("migrate_locked")

    assert not _lock_is_held(), "a failed migrate left the advisory lock held"


def test_non_postgres_backend_skips_the_lock() -> None:
    """SQLite has no advisory locks; the command must still run migrate."""
    ran: list[bool] = []
    # `connection` is a ConnectionProxy; patch the wrapper the command resolves
    # through, not the proxy class, which has no `vendor` of its own.
    with (
        mock.patch.object(connections["default"], "vendor", "sqlite"),
        mock.patch(
            "trueppm_api.apps.access.management.commands.migrate_locked.call_command",
            side_effect=lambda *a, **k: ran.append(True),
        ),
    ):
        call_command("migrate_locked")
    assert ran == [True]
    assert not _lock_is_held(), "the non-PostgreSQL path must take no lock"


def test_lock_is_taken_on_the_direct_connection_not_the_pooled_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#2275: behind a transaction pooler the lock must live on a real session.

    With DATABASE_DIRECT_URL set, the advisory lock is taken by a separate
    connection (its own backend pid), so the pooled default connection never
    carries a session-level lock that the pooler could hand to another client.
    """
    cfg = connection.settings_dict
    url = (
        f"postgresql://{cfg['USER']}:{cfg['PASSWORD']}@{cfg['HOST'] or 'localhost'}"
        f":{cfg['PORT'] or 5432}/{cfg['NAME']}"
    )
    monkeypatch.setenv("DATABASE_DIRECT_URL", url)
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        django_pid = cursor.fetchone()[0]  # type: ignore[index]

    holders: list[int] = []

    def _observe(*args: object, **kwargs: object) -> None:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND "
                "((classid::bigint << 32) | objid::bigint) = %s AND granted",
                [MIGRATION_ADVISORY_LOCK_KEY],
            )
            holders.extend(r[0] for r in cursor.fetchall())

    with mock.patch(
        "trueppm_api.apps.access.management.commands.migrate_locked.call_command",
        side_effect=_observe,
    ):
        call_command("migrate_locked")

    assert len(holders) == 1, "the lock was not held during migrate"
    assert holders[0] != django_pid, "the lock sits on the (poolable) default connection"
    assert not _lock_is_held(), "the lock survived the command"


_MODULE = "trueppm_api.apps.access.management.commands.migrate_locked"


class _FakeClock:
    """Stands in for the command's ``time`` module so no test really sleeps."""

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def _refused() -> psycopg.OperationalError:
    return psycopg.OperationalError("connection failed:\nConnection refused")


def _run_with_database(ping: object, *args: str) -> tuple[_FakeClock, mock.MagicMock, str]:
    """Run the command with a faked database probe, clock, lock and migrate."""
    clock = _FakeClock()
    out = StringIO()
    with (
        mock.patch(f"{_MODULE}.time", clock),
        mock.patch(f"{_MODULE}._ping_database", side_effect=ping),
        mock.patch(f"{_MODULE}._lock_cursor"),
        mock.patch(f"{_MODULE}.call_command") as migrate,
    ):
        call_command("migrate_locked", *args, stdout=out)
    return clock, migrate, out.getvalue()


def test_an_available_database_is_not_waited_for() -> None:
    clock, migrate, output = _run_with_database(None)

    assert clock.sleeps == []
    assert "Waiting for the database" not in output
    migrate.assert_called_once_with("migrate", "--noinput")


def test_a_refused_database_is_retried_until_it_answers() -> None:
    """#5314: the PostgreSQL pod is being replaced while this starts."""
    clock, migrate, output = _run_with_database([_refused(), _refused(), None])

    assert clock.sleeps == [2, 2]
    assert "Waiting for the database: connection failed: Connection refused" in output
    migrate.assert_called_once_with("migrate", "--noinput")


def test_a_database_that_never_answers_fails_at_the_deadline() -> None:
    clock = _FakeClock()
    with (
        mock.patch(f"{_MODULE}.time", clock),
        mock.patch(f"{_MODULE}._ping_database", side_effect=_refused()),
        mock.patch(f"{_MODULE}._lock_cursor") as lock,
        mock.patch(f"{_MODULE}.call_command") as migrate,
        pytest.raises(CommandError, match=r"still unavailable after 120s.*Connection refused"),
    ):
        call_command("migrate_locked", stdout=StringIO())

    assert clock.now == 120
    lock.assert_not_called()
    migrate.assert_not_called()


def test_db_wait_zero_tries_once() -> None:
    with pytest.raises(CommandError, match="still unavailable after 0s"):
        _run_with_database(_refused(), "--db-wait", "0")


@pytest.mark.parametrize("direct_url", ["", "postgresql://u:p@direct.invalid:5432/db"])
def test_the_probe_covers_every_connection_the_command_uses(
    monkeypatch: pytest.MonkeyPatch, direct_url: str
) -> None:
    """#2275/#5314: the direct lock URL is probed as well as the default one."""
    monkeypatch.setenv("DATABASE_DIRECT_URL", direct_url)
    with mock.patch("psycopg.connect") as connect:
        _ping_database(7)

    assert connect.call_count == (2 if direct_url else 1)
    assert connect.call_args_list[0].kwargs["dbname"] == connection.settings_dict["NAME"]
    assert all(c.kwargs["connect_timeout"] == 7 for c in connect.call_args_list)
    if direct_url:
        assert connect.call_args_list[1].args == (direct_url,)
    executed = connect.return_value.__enter__.return_value.execute
    assert executed.call_args_list == [mock.call("SELECT 1")] * connect.call_count
