"""Opt-in benchmark of the per-project write lock (#4469).

Every synced write draws its ``sync_seq`` by updating the project row and holds that row's
lock until it commits (``apps/sync/sequence.py``), so writes to one project run one at a
time. An MS Project import takes the same lock early and keeps it for its whole
transaction. This measures both:

* ``one_save``: how long a plain task save holds the lock, from the statement that first
  updates the project row to the end of the request. ``1000 / lock_held_p50_ms`` is the
  most saves per second one project can take, however many workers serve it;
* ``same_project_during_import``: editors saving tasks of a project while a file is
  imported into it;
* ``other_project_during_import``: the control, the same editors and the same import into
  another project. The gap between the two is the lock; the rest is the host.

An editor is a thread that PATCHes a task name in a loop through the Django test client,
with its own database connection. What is measured is in-process request time: no HTTP
server and no network. The editors and the import share one Python process, so the
control is slow too: read the two against each other, not as capacity figures.

Opt-in: the filename is ``bench_*.py``, which the default ``test_*.py`` collection does not
match, so a bare ``pytest`` never runs it. Name the file::

    pytest tests/benchmarks/bench_project_write_lock.py -s -p no:randomly --timeout=0

``TRUEPPM_BENCH_WRITE_LOCK_EDITORS`` (default 4), ``_SAVES`` (default 30, for ``one_save``)
and ``_IMPORT_TASKS`` (default 5,000) set the size, and ``_JSON`` names a file to also
write the numbers to. It asserts no time budget, only that every save succeeded and that
the lock statement was seen.
"""

from __future__ import annotations

import json
import os
import statistics
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from time import perf_counter
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, connections, transaction
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.msproject.dataclasses import ProjectData, TaskData
from trueppm_api.apps.msproject.importer import import_project
from trueppm_api.apps.projects.models import Calendar, Project, Task

_PREFIX = "TRUEPPM_BENCH_WRITE_LOCK_"
EDITORS = int(os.environ.get(f"{_PREFIX}EDITORS", "4"))
SAVES = int(os.environ.get(f"{_PREFIX}SAVES", "30"))
IMPORT_TASKS = int(os.environ.get(f"{_PREFIX}IMPORT_TASKS", "5000"))
TASKS_PER_PROJECT = 50
_LOCK_SQL = f'UPDATE "{Project._meta.db_table}"'


def _seed(user: Any, name: str) -> tuple[str, list[str]]:
    """One project owned by ``user``; returns its id and its task ids."""
    project = Project.objects.create(
        name=name,
        start_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name=f"Calendar {name}"),
        object_sequence=TASKS_PER_PROJECT,  # the import numbers its tasks after these
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    rows = [
        Task(
            project=project,
            name=f"T{i}",
            duration=1,
            short_id=f"{i:08X}",
            wbs_path=str(i + 1),
            server_version=1,
        )
        for i in range(TASKS_PER_PROJECT)
    ]
    Task.objects.bulk_create(rows)  # safe-bulk-create: benchmark fixture
    return str(project.pk), [str(row.pk) for row in rows]


def _save(client: APIClient, task: str, name: str) -> float:
    """Rename one task through the API; returns the request's milliseconds."""
    started = perf_counter()
    response = client.patch(f"/api/v1/tasks/{task}/", {"name": name}, format="json")
    elapsed = (perf_counter() - started) * 1000
    assert response.status_code == 200, response.content[:300]
    return elapsed


def _one_save(user: Any, tasks: list[str]) -> dict[str, float]:
    """Time single saves, and how much of each holds the project row."""
    client = APIClient()
    client.force_authenticate(user)
    locked_at: list[float] = []

    def watch(execute: Any, sql: str, params: Any, many: bool, context: Any) -> Any:
        if sql.startswith(_LOCK_SQL) and not locked_at:
            locked_at.append(perf_counter())
        return execute(sql, params, many, context)

    request_ms: list[float] = []
    held_ms: list[float] = []
    for i in range(SAVES + 3):
        locked_at.clear()
        with connection.execute_wrapper(watch):
            elapsed = _save(client, tasks[i % len(tasks)], f"Solo {i}")
            ended = perf_counter()
        assert locked_at, "the save never updated the project row"
        # The first saves pay for URL resolution and lazy imports.
        if i >= 3:
            request_ms.append(elapsed)
            held_ms.append((ended - locked_at[0]) * 1000)
    held = statistics.median(held_ms)
    return {
        "request_p50_ms": round(statistics.median(request_ms), 1),
        "lock_held_p50_ms": round(held, 1),
        "max_saves_per_second": round(1000 / held, 1),
    }


def _edit(
    user: Any, tasks: list[str], editor: int, start: threading.Barrier, stop: threading.Event
) -> list[float]:
    """Save one task after another until ``stop``; returns each save's milliseconds."""
    client = APIClient()
    client.force_authenticate(user)
    times: list[float] = []
    # Each editor keeps to its own rows, so no two saves wait on a *task* row.
    own = tasks[editor::EDITORS]
    try:
        start.wait()
        while not stop.is_set():
            times.append(
                _save(client, own[len(times) % len(own)], f"Editor {editor}, {len(times)}")
            )
    finally:
        connections.close_all()
    return times


def _during(user: Any, tasks: list[str], work: Callable[[], None]) -> dict[str, float]:
    """Keep every editor saving ``tasks`` while ``work`` runs in this thread."""
    stop = threading.Event()
    start = threading.Barrier(EDITORS + 1)
    with ThreadPoolExecutor(EDITORS) as pool:
        editors = [pool.submit(_edit, user, tasks, i, start, stop) for i in range(EDITORS)]
        start.wait()
        began = perf_counter()
        try:
            work()
        finally:
            stop.set()
            worked = perf_counter() - began
        times = [ms for editor in editors for ms in editor.result()]
    return {
        "import_seconds": round(worked, 2),
        "saves": len(times),
        "save_p50_ms": round(statistics.median(times), 1),
        "save_max_ms": round(max(times), 1),
    }


def _import_into(project_id: str) -> Callable[[], None]:
    """The transaction ``import_msproject`` runs, without its parsing or task tracking."""
    data = ProjectData(
        name="Import",
        tasks=[
            TaskData(uid=i, name=f"Imported {i}", duration_days=2, outline_number=str(i))
            for i in range(1, IMPORT_TASKS + 1)
        ],
    )

    def work() -> None:
        with transaction.atomic():
            summary = import_project(project_id, data)
        assert summary["tasks_created"] == IMPORT_TASKS

    return work


@pytest.mark.django_db(transaction=True)
def test_project_write_lock() -> None:
    user = get_user_model().objects.create_user(username="bench-write-lock", password="x")
    edited, edited_tasks = _seed(user, "Edited")
    other, _ = _seed(user, "Other")
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE")

    results: dict[str, Any] = {
        "editors": EDITORS,
        "import_tasks": IMPORT_TASKS,
        "load_avg_start": os.getloadavg(),
    }
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        results["one_save"] = _one_save(user, edited_tasks)
        results["other_project_during_import"] = _during(user, edited_tasks, _import_into(other))
        results["same_project_during_import"] = _during(user, edited_tasks, _import_into(edited))
    results["load_avg_end"] = os.getloadavg()

    print("\n" + json.dumps(results, indent=2))
    path = os.environ.get(f"{_PREFIX}JSON")
    if path:
        with open(path, "w") as fh:
            json.dump(results, fh, indent=2)
