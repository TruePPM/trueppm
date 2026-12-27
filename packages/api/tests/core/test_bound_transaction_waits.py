"""``bound_transaction_waits`` only ever tightens the limits already in force (#5522)."""

from __future__ import annotations

import pytest
from django.db import connection, transaction

from trueppm_api.core.db import bound_transaction_waits

pytestmark = pytest.mark.django_db(transaction=True)


def _limits() -> tuple[int, int]:
    """(lock_timeout, statement_timeout) in milliseconds, as this session has them."""
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT (SELECT setting::int FROM pg_settings WHERE name = 'lock_timeout'),"
            " (SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout')"
        )
        lock, statement = cursor.fetchone()
    return lock, statement


@pytest.mark.parametrize(
    ("lock", "statement", "expected"),
    [
        ("0", "0", (5_000, 15_000)),
        ("2s", "3s", (2_000, 3_000)),
        ("1min", "1h", (5_000, 15_000)),
        ("2s", "1h", (2_000, 15_000)),
        ("0", "3s", (5_000, 3_000)),
    ],
)
def test_the_smaller_limit_wins_and_the_session_value_comes_back(
    lock: str, statement: str, expected: tuple[int, int]
) -> None:
    try:
        with connection.cursor() as cursor:
            # A session value, as a limit set on the database or the role arrives.
            cursor.execute("SELECT set_config('lock_timeout', %s, false)", [lock])
            cursor.execute("SELECT set_config('statement_timeout', %s, false)", [statement])
        session = _limits()
        with transaction.atomic():
            bound_transaction_waits(lock_ms=5_000, statement_ms=15_000)
            assert _limits() == expected
            # A second call inside the transaction cannot loosen the first.
            bound_transaction_waits(lock_ms=60_000, statement_ms=60_000)
            assert _limits() == expected
        assert _limits() == session
    finally:
        connection.close()


@pytest.mark.parametrize(("lock_ms", "statement_ms"), [(0, 1), (1, 0)])
def test_zero_is_refused_because_it_would_remove_the_limit(lock_ms: int, statement_ms: int) -> None:
    with pytest.raises(ValueError, match="switch the limit off"):
        bound_transaction_waits(lock_ms=lock_ms, statement_ms=statement_ms)
