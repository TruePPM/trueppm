"""Drive real telemetry out of the API into a live OTLP collector (#3944).

Opt-in: skipped unless ``scripts/otel-collector-e2e.sh`` set
``TRUEPPM_OTEL_E2E=1`` (plus the ``OTEL_EXPORTER_OTLP_*`` variables) before
pytest started, so ``ObservabilityConfig.ready()`` bootstraps the production
export pipeline itself. Nothing here swaps a provider, processor or exporter.

This half only *emits*. What the collector received is asserted afterwards by
``scripts/otel-e2e/verify.py``, from the collector's own output.
"""

from __future__ import annotations

import os
from datetime import date
from urllib.parse import urlsplit

import pytest
from celery import shared_task
from django.contrib.auth import get_user_model
from opentelemetry import metrics, trace
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.observability import otel
from trueppm_api.apps.projects.models import Project

pytestmark = pytest.mark.skipif(
    os.environ.get("TRUEPPM_OTEL_E2E") != "1",
    reason="needs a live OTLP collector; run scripts/otel-collector-e2e.sh",
)


@pytest.fixture
def _socket_allowed_hosts(_socket_allowed_hosts: list[str]) -> list[str]:
    """Also allow the collector host, for the tests in this module only.

    Under dind the collector is ``docker``, not loopback. The suite's socket ban
    blocks the HTTP/protobuf exporter there, while gRPC's C core never passes
    through Python's ``socket``. ``--allow-hosts`` cannot do this: the autouse
    ban sets its own list for every test, replacing the command-line one.
    """
    host = urlsplit(os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "")).hostname
    return [*_socket_allowed_hosts, host] if host else _socket_allowed_hosts


@shared_task(name="trueppm.otel_e2e.noop")
def _noop() -> None:
    return None


def _flush() -> None:
    assert trace.get_tracer_provider().force_flush()  # type: ignore[attr-defined]
    assert metrics.get_meter_provider().force_flush()  # type: ignore[attr-defined]


@pytest.mark.django_db(transaction=True)
def test_emit_to_collector() -> None:
    assert otel.bootstrap().enabled, "OTel did not bootstrap; is OTEL_EXPORTER_OTLP_ENDPOINT set?"
    # Drain the spans from test-database creation so the batch queue cannot be
    # full (and silently dropping) when the spans under test are recorded.
    _flush()

    user = get_user_model().objects.create_superuser(
        username="otel-e2e", email="otel-e2e@example.com", password="otel-e2e-password"
    )
    project = Project.objects.create(name="OTel e2e", start_date=date(2026, 1, 5))
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    client = APIClient()
    client.force_authenticate(user=user)

    # HTTP server span (with trueppm.* attributes), psycopg spans, http.server.*.
    response = client.get(f"/api/v1/projects/{project.pk}/")
    assert response.status_code == 200, response.content

    # Celery task span, flower.* runtime and trueppm.task.duration_seconds.
    _noop.apply().get()

    # The operator-facing canary (#2110): builds its own one-off exporter.
    canary = client.post("/api/v1/health/telemetry/test/")
    assert canary.status_code == 200, canary.content
    assert canary.json()["outcome"] == "success", canary.json()

    _flush()
    # Read back by the script: the verifier checks the span carries this id.
    with open(os.environ["TRUEPPM_OTEL_E2E_FACTS"], "w", encoding="utf-8") as handle:
        handle.write(f"{project.pk} {user.pk}\n")
