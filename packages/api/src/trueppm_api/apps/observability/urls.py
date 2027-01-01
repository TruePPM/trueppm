"""URL routes for observability (ADR-0081, ADR-0173)."""

from __future__ import annotations

from django.urls import path

from trueppm_api.apps.observability.views import (
    beat_health,
    dead_letter_metrics,
    diagnostics_bundle,
    email_metrics,
    mcp_metrics,
    retention_impact,
    retention_runs,
    retention_settings,
    system_health,
    telemetry_test_export,
)

urlpatterns = [
    path("health/beat/", beat_health, name="beat-health"),
    path("health/dead-letter/", dead_letter_metrics, name="dead-letter-metrics"),
    path("health/diagnostics/", diagnostics_bundle, name="diagnostics-bundle"),
    path("health/email/", email_metrics, name="email-metrics"),
    path("health/mcp/", mcp_metrics, name="mcp-metrics"),
    path("health/system/", system_health, name="system-health"),
    path("health/retention/", retention_settings, name="retention-settings"),
    path("health/retention/impact/", retention_impact, name="retention-impact"),
    path("health/retention/runs/", retention_runs, name="retention-runs"),
    path("health/telemetry/test/", telemetry_test_export, name="telemetry-test-export"),
]
