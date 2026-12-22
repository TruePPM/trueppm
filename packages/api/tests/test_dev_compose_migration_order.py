"""The development Compose stack never migrates alongside a running worker (#5428).

``depends_on`` orders a first boot only (#5426). A ``docker compose restart api``
with new migrations is ordered by three pieces of wiring, and removing any one
of them still boots a healthy stack, so they are asserted here:

  - ``api`` migrates through ``migrate_locked --drain-workers``, which waits for
    the workers to stop when migrations are pending;
  - ``celery`` opts into the schema guard, which stops the worker when it sees
    those same pending migrations;
  - ``celery``'s entrypoint waits for ``migrate --check`` before starting Celery,
    so the restart after the guard's stop does not start a worker mid-migrate.

The behavior behind each is tested in ``test_worker_schema_guard.py`` and
``apps/access/test_migrate_locked_running_workers.py``.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import yaml

_COMPOSE_DEV = Path(__file__).resolve().parents[3] / "docker-compose.yml"


def _services() -> dict[str, Any]:
    return yaml.safe_load(_COMPOSE_DEV.read_text())["services"]


def _as_text(value: Any) -> str:
    return " ".join(value) if isinstance(value, list) else str(value)


def test_api_migrates_through_migrate_locked_with_a_worker_drain() -> None:
    command = _as_text(_services()["api"]["command"])
    match = re.search(r"manage\.py migrate_locked --drain-workers (\d+)", command)
    assert match, "api must migrate with `migrate_locked --drain-workers N` (#5428)"
    assert int(match.group(1)) > 0
    assert not re.search(r"manage\.py migrate(\s|$)", command), "a bare `migrate` skips the drain"


def test_the_worker_opts_into_the_schema_guard() -> None:
    env = _services()["celery"]["environment"]
    assert str(env.get("TRUEPPM_CELERY_WORKER_SCHEMA_GUARD")) == "1"
    assert _services()["celery"].get("restart") == "unless-stopped", (
        "the guard stops the worker; only a restart policy brings it back"
    )


def test_the_worker_waits_for_migrations_before_starting() -> None:
    entrypoint = _as_text(_services()["celery"]["entrypoint"])
    wait = entrypoint.find("until python manage.py migrate --check --noinput")
    start = entrypoint.find('exec "$$@"')
    assert wait != -1, "celery's entrypoint must wait for `migrate --check` (#5428)"
    assert start > wait, "the wait must come before Celery starts"
