"""Opt-in memory profile of the whole schedule recompute, phase by phase (#3831).

``bench_recompute.py`` says where the recalculation's *time* goes; this says where its
*memory* goes, which is what the Celery worker's memory limit is spent on. Each size
is seeded on the test database, then recalculated in a **fresh child process** (peak
RSS is a process high-water mark, so seeding or an earlier size would hide it):

* ``rss``: ``ru_maxrss`` at each phase boundary, without ``tracemalloc``.
* ``trace``: ``tracemalloc`` current and peak per phase, plus what holds the memory
  at the point the write-back starts. It slows the run and inflates RSS, which is why
  it is a separate run.

Every pass is a first-ever pass (every row moves), the write-back's worst case.

Opt-in like the other ``bench_*.py`` files::

    pytest tests/benchmarks/bench_recompute_memory.py -s -p no:randomly --timeout=0 \
        -k "16000"

``TRUEPPM_BENCH_MEMORY_SIZES`` (comma separated) overrides the sizes.
"""

from __future__ import annotations

import json
import os
import resource
import subprocess
import sys
import tracemalloc
from datetime import date
from time import perf_counter
from typing import Any

import pytest

SIZES = [int(s) for s in os.environ.get("TRUEPPM_BENCH_MEMORY_SIZES", "16000,32000").split(",")]

_CHILD_DB = "TRUEPPM_BENCH_MEMORY_DB"
_MIB = 1024 * 1024


def _seed(n: int) -> str:
    """``n`` leaf tasks in 10-task FS chains, the same shape ``bench_recompute`` seeds."""
    from django.db import connection

    from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task

    project = Project.objects.create(
        name=f"Memory {n}",
        start_date=date(2026, 1, 5),
        status_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name=f"Standard {n}"),
    )
    rows = [
        Task(
            project=project,
            name=f"T{i}",
            duration=1 + i % 5,
            short_id=f"{i:08X}",
            wbs_path=str(i + 1),
            server_version=1,
        )
        for i in range(n)
    ]
    Task.objects.bulk_create(rows, batch_size=1000)  # safe-bulk-create: benchmark fixture
    Dependency.objects.bulk_create(  # safe-bulk-create: benchmark fixture
        [
            Dependency(predecessor=rows[i], successor=rows[i + 1], dep_type="FS", server_version=1)
            for i in range(n - 1)
            if (i + 1) % 10
        ],
        batch_size=1000,
    )
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE")
    return str(project.pk)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("mode", ["rss", "trace"])
@pytest.mark.parametrize("n", SIZES)
def test_recompute_memory_profile(n: int, mode: str) -> None:
    from django.db import connection

    project_id = _seed(n)
    child = subprocess.run(
        [sys.executable, __file__, project_id, mode],
        env={
            **os.environ,
            _CHILD_DB: connection.settings_dict["NAME"],
            "PYTHONPATH": os.pathsep.join(p for p in sys.path if p),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert child.returncode == 0, child.stderr[-4000:]
    report = json.loads(child.stdout.strip().splitlines()[-1])
    assert report["written"] == n, "premise: the pass wrote every row"

    print(f"\nrecompute memory n={n} mode={mode}: {report['seconds']:.1f} s")
    if mode == "rss":
        print(f"  peak RSS before the pass {report['baseline_mib']:.0f} MiB")
        for name, peak in report["phases"]:
            print(f"  through {name:<28} peak RSS {peak:7.0f} MiB")
    else:
        print("  phase (ends at)               retained MiB   peak MiB")
        for name, current, peak in report["phases"]:
            print(f"  {name:<28} {current:12.1f} {peak:10.1f}")
        print("  held when the write-back starts, MiB by package:")
        for name, size in report["by_package"]:
            print(f"    {name:<24} {size:8.1f}")
        print("  top allocation sites:")
        for site, size in report["top"]:
            print(f"    {size:8.1f}  {site}")


def _package_of(filename: str) -> str:
    for name in ("trueppm_scheduler", "trueppm_api", "django", "psycopg"):
        if f"{os.sep}{name}" in filename:
            return name
    return "stdlib and other"


def _child(project_id: str, mode: str) -> None:
    """Run one recalculation in this process and print a one-line JSON report."""
    import django
    from django.conf import settings

    django.setup()
    # DEBUG keeps every query's SQL in memory, which the worker does not.
    settings.DEBUG = False
    from django.db import connections

    connections["default"].settings_dict["NAME"] = os.environ[_CHILD_DB]

    from unittest.mock import patch

    from trueppm_scheduler import engine

    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.scheduling import services
    from trueppm_api.apps.scheduling import tasks as sched_tasks

    trace = mode == "trace"
    phases: list[Any] = []
    held: dict[str, Any] = {}
    # ru_maxrss is bytes on macOS and KiB on Linux.
    rss_unit = 1 if sys.platform == "darwin" else 1024

    def peak_rss() -> float:
        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * rss_unit / _MIB

    def mark(name: str) -> None:
        if trace:
            current, peak = tracemalloc.get_traced_memory()
            phases.append((name, current / _MIB, peak / _MIB))
            tracemalloc.reset_peak()
        else:
            phases.append((name, peak_rss()))

    def around(real: Any, before: str | None = None, after: str | None = None) -> Any:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            if before:
                mark(before)
            if trace and before == "apply + shift events":
                snapshot = tracemalloc.take_snapshot()
                by_package: dict[str, float] = {}
                for stat in snapshot.statistics("filename"):
                    key = _package_of(stat.traceback[0].filename)
                    by_package[key] = by_package.get(key, 0.0) + stat.size / _MIB
                held["by_package"] = sorted(by_package.items(), key=lambda kv: -kv[1])
                held["top"] = [
                    (
                        f"{s.traceback[0].filename.split('site-packages/')[-1]}:"
                        f"{s.traceback[0].lineno}",
                        s.size / _MIB,
                    )
                    for s in snapshot.statistics("lineno")[:15]
                ]
                del snapshot
                tracemalloc.reset_peak()
            result = real(*args, **kwargs)
            if after:
                mark(after)
            return result

        return wrapper

    baseline = peak_rss()
    with (
        patch.object(
            services, "build_sched_tasks", around(services.build_sched_tasks, "ORM task load")
        ),
        patch.object(engine, "schedule", around(engine.schedule, "engine input + graph", "engine")),
        patch.object(
            sched_tasks,
            "_bulk_write_cpm_results",
            around(sched_tasks._bulk_write_cpm_results, "apply + shift events", "write-back"),
        ),
        patch.object(
            sched_tasks,
            "_member_cpm_delta",
            around(sched_tasks._member_cpm_delta, "notices", "delta payload"),
        ),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        if trace:
            tracemalloc.start()
        started = perf_counter()
        sched_tasks._run_schedule(project_id)
        seconds = perf_counter() - started
        mark("rest, commit, on_commit")
        if trace:
            tracemalloc.stop()

    written = Task.objects.filter(project_id=project_id, early_start__isnull=False).count()
    print(
        json.dumps(
            {
                "seconds": seconds,
                "written": written,
                "baseline_mib": baseline,
                "phases": phases,
                **held,
            }
        )
    )


if __name__ == "__main__":
    _child(sys.argv[1], sys.argv[2])
