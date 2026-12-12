"""Per-stage OTel spans of ``recalculate_schedule`` (#5340).

The CPM engine call was the only timed stage of the recompute; load, graph build,
self-check, write-back and broadcast dispatch were invisible, so nobody knew which one
a user actually waits on. Each now emits a ``schedule.stage.<name>`` child span with its
seconds and task count. These tests run the real task against the test database and
read the spans back from an in-memory exporter.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from unittest.mock import MagicMock, patch

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from trueppm_api.apps.observability.otel import attributes
from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task
from trueppm_api.apps.scheduling import telemetry

STAGES = ("load", "graph_build", "selfcheck", "writeback", "broadcast")


@pytest.fixture
def exporter(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    tracer = provider.get_tracer("test")
    monkeypatch.setattr(telemetry.otel, "get_tracer", lambda _name: tracer)
    yield exp
    exp.clear()


def _run(project: Project) -> None:
    from trueppm_api.apps.scheduling.tasks import recalculate_schedule

    lock = MagicMock()
    lock.set.return_value = "OK"
    with (
        patch("trueppm_api.core.idempotent.valkey") as valkey,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        valkey.client.return_value = lock
        recalculate_schedule.run(str(project.pk))


@pytest.mark.django_db(transaction=True)
def test_recompute_emits_one_span_per_stage(exporter: InMemorySpanExporter) -> None:
    """Every stage, plus the existing engine span, is emitted with seconds and task count."""
    project = Project.objects.create(
        name="Staged",
        start_date=date(2026, 1, 5),
        status_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name="Standard"),
    )
    a = Task.objects.create(project=project, name="A", duration=2, wbs_path="1")
    b = Task.objects.create(project=project, name="B", duration=3, wbs_path="2")
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")

    _run(project)

    by_name = {s.name: s for s in exporter.get_finished_spans()}
    for stage in STAGES:
        span = by_name[f"schedule.stage.{stage}"]
        attrs = dict(span.attributes or {})
        assert attrs[attributes.PROJECT_ID] == str(project.pk)
        assert attrs[attributes.SCHEDULE_STAGE_SECONDS] >= 0.0
        assert isinstance(attrs[attributes.SCHEDULE_TASK_COUNT], int)
    for stage in ("load", "graph_build", "selfcheck"):
        assert (
            dict(by_name[f"schedule.stage.{stage}"].attributes or {})[
                attributes.SCHEDULE_TASK_COUNT
            ]
            == 2
        )
    # The engine stage keeps its own span and now carries its seconds too.
    cpm = dict(by_name["schedule.cpm"].attributes or {})
    assert cpm[attributes.SCHEDULE_STAGE_SECONDS] >= 0.0
    assert cpm[attributes.SCHEDULE_TASK_COUNT] == 2


def test_record_stage_rejects_an_unknown_stage(exporter: InMemorySpanExporter) -> None:
    with pytest.raises(ValueError, match="unknown recompute stage"):
        telemetry.record_stage("p", "nope", 0.1, task_count=1)
    assert exporter.get_finished_spans() == ()


def test_record_stage_backdates_the_span_by_the_measured_seconds(
    exporter: InMemorySpanExporter,
) -> None:
    telemetry.record_stage("p", "load", 0.25, task_count=7)
    span = exporter.get_finished_spans()[0]
    assert span.name == "schedule.stage.load"
    assert span.end_time is not None and span.start_time is not None
    assert (span.end_time - span.start_time) / 1e9 == pytest.approx(0.25, abs=0.01)
    assert dict(span.attributes or {})[attributes.SCHEDULE_TASK_COUNT] == 7
