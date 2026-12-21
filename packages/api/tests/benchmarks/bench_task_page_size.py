"""Opt-in benchmark of the Schedule's task reads at 5,000 tasks (#5334, #3382).

#5334 asks whether ``/tasks/?page_size=500`` (the ``ScheduleFetchPagination`` ceiling,
which the web Schedule's keyset walk requests) is slow enough per request to justify
clamping the ceiling to 200. A clamp only pays if a 500-row page costs more than 2.5
times a 200-row page: otherwise it multiplies round trips and buys nothing. So this
times both page sizes over the same seeded project, plus the one-request Schedule
bootstrap (``/schedule-tasks/``, #3382) as the reference point for a whole-project read.

The project is ``seed_capacity --tasks 5000``, the capacity harness's own generator, so
the rows carry its labels, assignments and dependency graph rather than bare tasks.
``ANALYZE`` runs after the seed so the plans measured are the steady-state ones, not
whatever the planner picks before statistics exist (sizing.md, "Statistics").

What this measures: in-process request time through the Django test client (URL
routing, middleware, permissions, the queryset, serialization) against the worktree's
test database. It does not include uvicorn, the network or JSON parsing in a browser, so
compare its numbers with each other, not with the capacity harness's HTTP figures.

Opt-in: the filename is ``bench_*.py``, which the default ``test_*.py`` collection does
not match, so a bare ``pytest`` never runs it. Name the file::

    pytest tests/benchmarks/bench_task_page_size.py -s -p no:randomly --timeout=0

``TRUEPPM_BENCH_PAGE_SIZE_WALKS`` sets the measured walks per page size (default 10,
after 2 warm-up walks, the two sizes interleaved). ``TRUEPPM_BENCH_PAGE_SIZE_JSON``
names a file to also write the numbers to. ``TRUEPPM_BENCH_PAGE_SIZE_TASKS`` sets the
seeded project size (default 5,000). It also records the SQL statements one whole-project
read issues on each path (``queries_per_walk``), the cost that does not depend on the host.
It asserts no time budget, only that every walk reads every task.
"""

from __future__ import annotations

import json
import os
import statistics
from time import perf_counter
from typing import Any
from urllib.parse import urlsplit

import pytest
from django.core.management import call_command
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.projects.management.commands.seed_capacity import (
    CAPACITY_OWNER_EMAIL,
    CAPACITY_OWNER_PASSWORD_ENV,
)
from trueppm_api.apps.projects.models import Project, Task

TASKS = int(os.environ.get("TRUEPPM_BENCH_PAGE_SIZE_TASKS", "5000"))
WARMUP_WALKS = 2


def _pct(values: list[float], q: float) -> float:
    """Nearest-rank percentile; with 10-50 samples interpolation adds false precision."""
    ordered = sorted(values)
    rank = max(1, round(q * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def _summary(ms: list[float], sizes: list[int]) -> dict[str, float]:
    return {
        "n": len(ms),
        "p50_ms": statistics.median(ms),
        "p95_ms": _pct(ms, 0.95),
        "max_ms": max(ms),
        "mean_bytes": statistics.fmean(sizes),
    }


def _walk(client: APIClient, project_id: str, page_size: int) -> tuple[list[float], list[int], int]:
    """One keyset walk of the project's tasks, timing each page request."""
    url = f"/api/v1/tasks/?project={project_id}&page_size={page_size}&pagination=keyset"
    times: list[float] = []
    sizes: list[int] = []
    rows = 0
    while url:
        started = perf_counter()
        response = client.get(url)
        times.append((perf_counter() - started) * 1000)
        assert response.status_code == 200, response.content[:300]
        sizes.append(len(response.content))
        body: dict[str, Any] = response.json()
        rows += len(body["results"])
        nxt = body.get("next")
        url = f"/api/v1/tasks/?{urlsplit(nxt).query}" if nxt else ""
    return times, sizes, rows


@pytest.mark.django_db(transaction=True)
def test_task_page_size_at_5k(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(CAPACITY_OWNER_PASSWORD_ENV, "bench-only-capacity-pw-5334")
    call_command("seed_capacity", tasks=TASKS, projects=1)
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE")

    project = Project.objects.get(program__code="CAPACITY")
    live = Task.objects.filter(project=project).count()
    from django.contrib.auth import get_user_model

    client = APIClient()
    client.force_authenticate(get_user_model().objects.get(email=CAPACITY_OWNER_EMAIL))
    pid = str(project.pk)
    walks = int(os.environ.get("TRUEPPM_BENCH_PAGE_SIZE_WALKS", "10"))

    results: dict[str, Any] = {"tasks": live, "load_avg_start": os.getloadavg()}
    sizes_under_test = (500, 200)
    for _ in range(WARMUP_WALKS):
        for page_size in sizes_under_test:
            _walk(client, pid, page_size)
    per_request: dict[int, list[float]] = {s: [] for s in sizes_under_test}
    page_bytes: dict[int, list[int]] = {s: [] for s in sizes_under_test}
    totals: dict[int, list[float]] = {s: [] for s in sizes_under_test}
    requests_per_walk: dict[int, int] = {}
    # Interleaved, one walk of each size per round: the host's load drifts over a
    # multi-minute run, and measuring one size after the other hands that drift to
    # whichever size runs second.
    for _ in range(walks):
        for page_size in sizes_under_test:
            times, sizes, rows = _walk(client, pid, page_size)
            assert rows == live
            per_request[page_size] += times
            page_bytes[page_size] += sizes
            totals[page_size].append(sum(times))
            requests_per_walk[page_size] = len(times)
    queries_per_walk: dict[int, int] = {}
    for page_size in sizes_under_test:
        with CaptureQueriesContext(connection) as captured:
            _walk(client, pid, page_size)
        queries_per_walk[page_size] = len(captured.captured_queries)
    for page_size in sizes_under_test:
        results[f"page_size_{page_size}"] = {
            "requests_per_walk": requests_per_walk[page_size],
            "queries_per_walk": queries_per_walk[page_size],
            "per_request": _summary(per_request[page_size], page_bytes[page_size]),
            "walk_p50_ms": statistics.median(totals[page_size]),
            "walk_p95_ms": _pct(totals[page_size], 0.95),
        }

    boot_url = f"/api/v1/schedule-tasks/?project={pid}"
    for _ in range(WARMUP_WALKS):
        client.get(boot_url)
    boot_ms: list[float] = []
    boot_bytes: list[int] = []
    for _ in range(walks):
        started = perf_counter()
        response = client.get(boot_url)
        boot_ms.append((perf_counter() - started) * 1000)
        assert response.status_code == 200, response.content[:300]
        assert len(response.json()["results"]) == live
        boot_bytes.append(len(response.content))
    results["schedule_bootstrap"] = _summary(boot_ms, boot_bytes)
    with CaptureQueriesContext(connection) as captured:
        client.get(boot_url)
    results["schedule_bootstrap"]["queries_per_walk"] = len(captured.captured_queries)
    results["load_avg_end"] = os.getloadavg()

    print("\n" + json.dumps(results, indent=2, sort_keys=True))
    path = os.environ.get("TRUEPPM_BENCH_PAGE_SIZE_JSON")
    if path:
        with open(path, "w") as fh:
            json.dump(results, fh, indent=2, sort_keys=True)
