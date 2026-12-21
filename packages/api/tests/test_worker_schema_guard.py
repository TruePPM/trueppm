"""The dev worker stops itself when its code has unapplied migrations (#5428)."""

from __future__ import annotations

import threading
from typing import Any

import pytest

from trueppm_api.core import worker_schema_guard as guard


def _run(checks: list[Any], ticks: int) -> list[str]:
    stops: list[str] = []
    results = iter(checks)
    remaining = iter([False] * ticks + [True])

    def _check() -> list[str]:
        value = next(results)
        if isinstance(value, Exception):
            raise value
        return value

    guard._guard_loop(
        check=_check,
        wait=lambda _interval: next(remaining),
        stop_worker=lambda: stops.append("stop"),
        interval=0,
    )
    return stops


def test_stops_the_worker_once_a_migration_is_pending() -> None:
    assert _run([[], [], ["projects.0300_new"]], ticks=5) == ["stop"]


def test_keeps_running_while_the_schema_is_in_sync() -> None:
    assert _run([[], [], []], ticks=3) == []


def test_a_failed_check_is_not_treated_as_pending() -> None:
    assert _run([RuntimeError("db blip"), []], ticks=2) == []


@pytest.mark.parametrize(
    ("value", "enabled"), [("1", True), ("true", True), ("", False), ("0", False)]
)
def test_opt_in(monkeypatch: pytest.MonkeyPatch, value: str, enabled: bool) -> None:
    monkeypatch.setenv("TRUEPPM_CELERY_WORKER_SCHEMA_GUARD", value)
    assert guard.schema_guard_enabled() is enabled


def test_disabled_guard_starts_no_thread(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TRUEPPM_CELERY_WORKER_SCHEMA_GUARD", raising=False)
    before = {t.name for t in threading.enumerate()}
    guard._on_worker_ready()
    assert "worker-schema-guard" not in {t.name for t in threading.enumerate()} - before


@pytest.mark.django_db(transaction=True)
def test_pending_migrations_is_empty_on_a_migrated_database() -> None:
    result: list[list[str]] = []
    worker = threading.Thread(target=lambda: result.append(guard.pending_migrations()))
    worker.start()
    worker.join()
    assert result == [[]]
