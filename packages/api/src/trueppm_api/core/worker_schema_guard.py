"""Stop a development Celery worker when its code has unapplied migrations (#5428).

Why this exists: on the development Compose stack every service bind-mounts the
same ``packages/api/src``, so pulling a branch with new migrations gives the
running worker the new migration files at the same moment it gives them to
``api``. ``depends_on`` orders containers only when Compose *starts* them, so
``docker compose restart api`` (or ``up -d --build api``) then runs ``migrate``
while the worker keeps executing tasks against the tables that migration locks,
the condition that deadlocked first boot in #5426.

A daemon thread polls the migration plan. Once it is non-empty the worker sends
itself SIGTERM, Celery's warm shutdown: it stops taking tasks, finishes the ones
in flight, and exits. ``restart: unless-stopped`` restarts the container, whose
entrypoint waits for ``manage.py migrate --check`` before starting Celery again.
The other half is ``migrate_locked --drain-workers`` in the api command, which
waits until no worker answers a ping before it migrates. Neither side needs the
Docker socket, which is why this is a self-exit and not a sidecar that stops
containers (the same reasoning as ``worker_selfheal``).

Opt-in (``TRUEPPM_CELERY_WORKER_SCHEMA_GUARD``), set only in
``docker-compose.yml``. A Helm or production Compose worker runs an image whose
migrations are fixed at build time, so a new migration arrives with a new image,
never under a running worker; there it would cost a query every few seconds for
nothing. ADR-1683 covers those paths.
"""

from __future__ import annotations

import inspect
import logging
import os
import signal
import threading
from collections.abc import Callable
from typing import Any

from celery.signals import worker_ready, worker_shutting_down

logger = logging.getLogger(__name__)

_ENABLE_ENV = "TRUEPPM_CELERY_WORKER_SCHEMA_GUARD"

#: Seconds between plan checks. Each is one ``django_migrations`` read plus a
#: directory scan; the api command's drain waits up to 120 s for the exit.
_CHECK_INTERVAL_SECONDS = 5.0

_stop = threading.Event()


def schema_guard_enabled() -> bool:
    """Return whether the guard should run. Read per call so tests can toggle it."""
    return os.environ.get(_ENABLE_ENV, "").strip().lower() in ("1", "true", "yes")


def pending_migrations() -> list[str]:
    """Return ``app.name`` for every migration on disk the database has not applied.

    Scans the disk on every call, so migration files added since the worker
    started are seen. A plain ``MigrationLoader`` does not: the readiness probe
    (``observability.selectors``, which the worker imports with its tasks)
    patches ``load_disk`` to scan once per process, right for an immutable image
    and wrong for a bind mount. Closes this thread's connection afterwards: the
    poll must not hold one open between checks.
    """
    from django.db import connection
    from django.db.migrations.executor import MigrationExecutor
    from django.db.migrations.loader import MigrationLoader

    class _RescanningLoader(MigrationLoader):
        def load_disk(self) -> None:
            inspect.unwrap(MigrationLoader.load_disk)(self)

    try:
        executor = MigrationExecutor(connection)
        executor.loader = _RescanningLoader(connection)
        plan = executor.migration_plan(executor.loader.graph.leaf_nodes())
        return [f"{migration.app_label}.{migration.name}" for migration, _ in plan]
    finally:
        connection.close()


def _guard_loop(
    *,
    check: Callable[[], list[str]] = pending_migrations,
    wait: Callable[[float], bool] = _stop.wait,
    stop_worker: Callable[[], None] = lambda: os.kill(os.getpid(), signal.SIGTERM),
    interval: float = _CHECK_INTERVAL_SECONDS,
) -> None:
    """Check the plan every ``interval`` seconds; stop the worker once it is non-empty.

    A failed check (database briefly unreachable) is logged and retried, never
    treated as pending: stopping every worker on a database blip would turn a
    transient error into an outage.
    """
    while not wait(interval):
        try:
            pending = check()
        except Exception:
            logger.warning("worker_schema_guard: migration check failed; retrying", exc_info=True)
            continue
        if pending:
            logger.warning(
                "worker_schema_guard: %d unapplied migration(s) on disk (%s); stopping this "
                "worker so the api can migrate without it (#5428). It restarts once "
                "`manage.py migrate --check` passes: run `docker compose restart api` if "
                "the api has not picked the migrations up.",
                len(pending),
                ", ".join(pending[:5]),
            )
            stop_worker()
            return


def _on_worker_ready(**_: Any) -> None:
    if not schema_guard_enabled():
        return
    _stop.clear()
    threading.Thread(target=_guard_loop, name="worker-schema-guard", daemon=True).start()


def _on_worker_shutting_down(**_: Any) -> None:
    _stop.set()


worker_ready.connect(_on_worker_ready)
worker_shutting_down.connect(_on_worker_shutting_down)
