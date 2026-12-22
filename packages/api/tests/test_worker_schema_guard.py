"""The dev worker stops itself when its code has unapplied migrations (#5428)."""

from __future__ import annotations

import importlib
import shutil
import threading
from pathlib import Path
from typing import Any

import pytest

from trueppm_api.apps.notifications import migrations as notification_migrations
from trueppm_api.apps.observability import selectors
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


@pytest.mark.django_db(transaction=True)
def test_pending_migrations_sees_a_file_added_after_an_earlier_check(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, settings: Any
) -> None:
    """The worker imports the /readyz disk cache with its tasks; it must not blind the guard."""
    package = tmp_path / "guard_notification_migrations"
    shutil.copytree(
        Path(str(notification_migrations.__file__)).parent,
        package,
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.setattr(selectors, "_disk_migration_cache", None)
    settings.MIGRATION_MODULES = {**settings.MIGRATION_MODULES, "notifications": package.name}

    def _check() -> list[str]:
        result: list[list[str]] = []
        worker = threading.Thread(target=lambda: result.append(guard.pending_migrations()))
        worker.start()
        worker.join()
        return result[0]

    assert _check() == []
    leaf = max(p.stem for p in package.glob("[0-9]*.py"))
    (package / "9999_added_later.py").write_text(
        "from django.db import migrations\n\n\n"
        "class Migration(migrations.Migration):\n"
        f"    dependencies = [('notifications', '{leaf}')]\n"
        "    operations = []\n"
    )
    # FileFinder caches a directory listing by mtime; a coarse-mtime filesystem would
    # otherwise miss a file written within the same tick as the first scan.
    importlib.invalidate_caches()
    assert _check() == ["notifications.9999_added_later"]
