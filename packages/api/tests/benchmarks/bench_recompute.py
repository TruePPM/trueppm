"""Opt-in benchmark of the whole schedule recompute, stage by stage (#5340).

The scheduler's ``bench_engine.py`` times ``schedule()`` alone. What a user waits for
after an edit is the whole ``recalculate_schedule`` task (load, graph build, engine,
self-check, write-back, broadcast dispatch), so this runs the real task against a
seeded project on the test database and prints each stage's seconds.

Opt-in: the filename is ``bench_*.py``, which the default ``test_*.py`` collection does
not match, so a bare ``pytest`` never runs it. Name the file::

    pytest tests/benchmarks/bench_recompute.py -s -p no:randomly --timeout=0

It asserts no time budget. It asserts each stage span exists and that the stages account
for the task's wall time, so a stage that stops being measured fails here rather than
silently dropping out of the breakdown. Set ``TRUEPPM_BENCH_RECOMPUTE_JSON`` to a path
to also write the numbers as JSON for the per-release report (#4685).
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from datetime import date
from time import perf_counter
from unittest.mock import MagicMock, patch

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from trueppm_api.apps.observability.otel import attributes
from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task
from trueppm_api.apps.scheduling import telemetry

SIZES = [1_000, 5_000]


@pytest.fixture
def exporter(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    tracer = provider.get_tracer("bench")
    monkeypatch.setattr(telemetry.otel, "get_tracer", lambda _name: tracer)
    yield exp
    exp.clear()


def _seed(n: int) -> Project:
    """``n`` leaf tasks in 10-task FS chains, so there is real float and a real network."""
    project = Project.objects.create(
        name=f"Bench {n}",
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
        )
        for i in range(n)
    ]
    Task.objects.bulk_create(rows, batch_size=500)  # safe-bulk-create: benchmark fixture
    Dependency.objects.bulk_create(  # safe-bulk-create: benchmark fixture
        [
            Dependency(predecessor=rows[i], successor=rows[i + 1], dep_type="FS")
            for i in range(n - 1)
            if (i + 1) % 10
        ],
        batch_size=500,
    )
    return project


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("n", SIZES)
def test_recompute_stage_breakdown(n: int, exporter: InMemorySpanExporter) -> None:
    from trueppm_api.apps.scheduling.tasks import recalculate_schedule

    project = _seed(n)
    lock = MagicMock()
    lock.set.return_value = "OK"
    with (
        patch("trueppm_api.core.idempotent.valkey") as valkey,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        valkey.client.return_value = lock
        started = perf_counter()
        recalculate_schedule.run(str(project.pk))
        total = perf_counter() - started

    stages: dict[str, float] = {}
    for span in exporter.get_finished_spans():
        if span.name.startswith("schedule.stage."):
            stages[span.name.removeprefix("schedule.stage.")] = float(
                (span.attributes or {})[attributes.SCHEDULE_STAGE_SECONDS]  # type: ignore[arg-type]
            )
        elif span.name == "schedule.cpm":
            stages["engine"] = float((span.attributes or {})[attributes.SCHEDULE_STAGE_SECONDS])  # type: ignore[arg-type]

    assert set(stages) == set(telemetry.RECOMPUTE_STAGES) | {"engine"}
    assert sum(stages.values()) <= total * 1.05

    print(f"\nrecompute n={n}: total {total * 1000:.0f} ms")
    for name, seconds in sorted(stages.items(), key=lambda kv: -kv[1]):
        print(f"  {name:<12} {seconds * 1000:8.1f} ms  ({seconds / total:5.1%})")

    path = os.environ.get("TRUEPPM_BENCH_RECOMPUTE_JSON")
    if path:
        existing: dict[str, object] = {}
        if os.path.exists(path):
            with open(path) as fh:
                existing = json.load(fh)
        existing[str(n)] = {"total_s": total, "stages_s": stages}
        with open(path, "w") as fh:
            json.dump(existing, fh, indent=2, sort_keys=True)
