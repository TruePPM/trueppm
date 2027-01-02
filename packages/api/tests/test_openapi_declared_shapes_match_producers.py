"""The shapes declared for formerly free-form properties match what their producers return.

Typing a ``DictField`` is only worth anything if the declared keys are the keys the code
emits, so each pure producer is called and its keys compared with the declared serializer.
"""

from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from django.test import RequestFactory

from trueppm_api.apps.projects import services
from trueppm_api.apps.projects.serializers import (
    SprintBurndownDeltaSerializer,
    SprintCommitmentSerializer,
    SprintDidntShipSummarySerializer,
    SprintLoadSerializer,
    SprintOutcomeVelocitySerializer,
    SprintReviewAcceptanceSerializer,
    SprintReviewCommitmentSerializer,
    SprintReviewSerializer,
    SprintReviewShippedSerializer,
    VelocitySprintEntrySerializer,
    VelocitySummarySerializer,
)
from trueppm_api.core.schema_fields import ArbitraryValueMapField, SyncChangesField

_SCHEMA_PATH = Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.json"


def _declared(serializer_cls: Any) -> set[str]:
    return set(serializer_cls().fields)


def _component(name: str) -> dict[str, Any]:
    """A component of the committed schema (the ``api:schema-drift`` gate keeps it current)."""
    schemas: dict[str, Any] = json.loads(_SCHEMA_PATH.read_text())["components"]["schemas"]
    return schemas[name]


def _assert_keys_match(
    payload: dict[str, Any], component: str, *, allow_extra: bool = False
) -> None:
    """Every produced key is declared and every required declared key is produced."""
    schema = _component(component)
    declared = set(schema["properties"])
    required = set(schema.get("required", []))
    assert required <= set(payload), f"{component}: required but not produced"
    if not allow_extra:
        assert set(payload) <= declared, f"{component}: produced but undeclared"


def test_commitment_block_keys_are_declared() -> None:
    sprint = SimpleNamespace(
        committed_points=10, completed_points=5, committed_task_count=4, completed_task_count=2
    )
    assert set(services._commitment_block(sprint)) == _declared(SprintCommitmentSerializer)


def test_didnt_ship_summary_keys_are_declared() -> None:
    payload = services._didnt_ship_summary([], epic_task_ids=set(), velocity_readable=False)
    assert set(payload) == _declared(SprintDidntShipSummarySerializer)


def test_sprint_load_suppressed_keys_are_declared() -> None:
    payload = services._sprint_load(SimpleNamespace(), velocity_readable=False)
    assert set(payload) == _declared(SprintLoadSerializer)


def test_open_maps_declare_additional_properties() -> None:
    from drf_spectacular.openapi import AutoSchema

    for field in (ArbitraryValueMapField(), SyncChangesField()):
        schema = AutoSchema()._map_serializer_field(field, "response")
        assert schema["type"] == "object"
        assert schema["additionalProperties"]


def test_shipped_entry_keys_and_nullability_are_declared() -> None:
    entry = {
        "outcome_id": None,
        "task_id": None,
        "short_id": "T-1",
        "qualified_id": "P-T-1",
        "title": "t",
        "points": 3,
        "review_note": None,
        "flagged_to_backlog": False,
        "demo_ready": False,
        "demo_order": None,
        "presenter": None,
    }
    payload = services._shipped_entry(entry, met=1, total=2, unmet={}, velocity_readable=True)
    assert set(payload) == _declared(SprintReviewShippedSerializer)
    assert set(payload["acceptance"]) == _declared(SprintReviewAcceptanceSerializer)
    # The nullable declarations are the ones the producer emits as None.
    fields = SprintReviewShippedSerializer().fields
    for key in ("outcome_id", "task_id", "review_note", "demo_order", "presenter"):
        assert payload[key] is None and fields[key].allow_null


def test_velocity_sprint_entries_keys_are_declared() -> None:
    sprint = SimpleNamespace(
        pk="00000000-0000-0000-0000-000000000001",
        short_id="00000001",
        project=SimpleNamespace(code="PLAT"),
        name="S",
        start_date=date(2026, 1, 1),
        finish_date=date(2026, 1, 14),
        committed_points=None,
        completed_points=5,
        committed_task_count=None,
        completed_task_count=2,
        exclude_from_velocity=False,
    )
    (entry,) = services._velocity_sprint_entries([sprint])
    assert set(entry) == _declared(VelocitySprintEntrySerializer)


def test_full_verdict_skipped_keys_are_declared(monkeypatch: pytest.MonkeyPatch) -> None:
    from trueppm_api.apps.scheduling import selfcheck

    monkeypatch.setattr(selfcheck, "_within_envelope", lambda _n: False)
    verdict = selfcheck.full_verdict(SimpleNamespace(), SimpleNamespace(tasks=[]))
    _assert_keys_match(verdict, "ScheduleBugReportVerdict")
    allowed = set(
        _component("ScheduleBugReportVerdict")["properties"]["checks"]["additionalProperties"][
            "enum"
        ]
    )
    assert set(verdict["checks"].values()) <= allowed


def test_sso_discovered_endpoints_keys_are_declared() -> None:
    # GitHub's reachability probe builds the endpoints block from module constants.
    from unittest import mock

    from trueppm_api.apps.sso import services as sso_services
    from trueppm_api.apps.sso.serializers import SsoDiscoveredEndpointsSerializer

    with (
        mock.patch.object(sso_services.egress, "assert_url_allowed"),
        mock.patch.object(sso_services.egress, "get", return_value=SimpleNamespace(status=401)),
    ):
        result = sso_services._check_github_reachability()
    assert set(result["endpoints"]) == _declared(SsoDiscoveredEndpointsSerializer)


def test_client_address_keys_are_declared() -> None:
    from trueppm_api.core.throttling import describe_client_address

    request = RequestFactory().get("/", HTTP_X_FORWARDED_FOR="203.0.113.9")
    payload = describe_client_address(request)
    _assert_keys_match(payload, "SystemHealthClientAddress")


def test_export_health_disabled_block_is_valid_for_the_open_live_shape(
    settings: Any,
) -> None:
    from trueppm_api.apps.observability.otel import export_health

    settings.TRUEPPM_OTEL_EXPORT_HEALTH_ENABLED = False
    live = export_health.read_export_health(traces_enabled=True, metrics_enabled=True)
    declared = set(_component("SystemHealthTelemetry")["properties"]["live"]["properties"])
    assert live == {"available": False} and set(live) <= declared


def test_csv_summary_declares_the_keys_the_job_adds() -> None:
    from trueppm_api.apps.csvimport.tasks import _finalize_summary

    parsed = SimpleNamespace(
        row_errors=[],
        error_count=0,
        warning_count=0,
        total_rows=3,
        warnings=[],
        unresolved_rows=[],
        review_task_count=0,
    )
    summary: dict[str, Any] = {"tasks_created": 3}
    _finalize_summary(summary, parsed, "f.csv")
    declared = set(_component("CsvImportStatusResponse")["properties"]["summary"]["properties"])
    assert set(summary) <= declared


def test_history_user_id_is_a_plain_string_not_a_uuid() -> None:
    from trueppm_api.apps.history.serializers import HistoryUserSerializer

    user = SimpleNamespace(pk=7, id=7, first_name="A", last_name="B", username="ab")
    assert HistoryUserSerializer(user).data["id"] == "7"
    assert "format" not in _component("HistoryUser")["properties"]["id"]


def test_workflow_step_failure_reason_admits_the_blank_of_a_row_that_has_not_failed() -> None:
    from trueppm_api.apps.workflow_engine.models import WorkflowOutboxRow
    from trueppm_api.apps.workflow_engine.serializers import WorkflowStepSerializer

    row = WorkflowOutboxRow(step_name="s", failure_reason="")
    assert WorkflowStepSerializer(row).data["failure_reason"] == ""
    refs = [o["$ref"] for o in _component("WorkflowStep")["properties"]["failure_reason"]["oneOf"]]
    assert "#/components/schemas/BlankEnum" in refs


@pytest.mark.django_db
def test_db_backed_producers_keys_are_declared() -> None:
    from trueppm_api.apps.observability import selectors
    from trueppm_api.apps.projects.models import (
        Project,
        Sprint,
        SprintBurnSnapshot,
        SprintState,
    )

    project = Project.objects.create(name="P", start_date=date(2026, 1, 1))
    sprint = Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.COMPLETED,
        completed_points=5,
        completed_task_count=2,
    )
    for i in range(2):
        SprintBurnSnapshot.objects.create(
            sprint=sprint,
            snapshot_date=date(2026, 1, 6) + timedelta(days=i),
            remaining_points=10 - i,
            remaining_task_count=5,
            completed_points=i,
            completed_task_count=0,
        )

    delta = services._burndown_delta(sprint)
    assert delta is not None
    assert set(delta) == _declared(SprintBurndownDeltaSerializer)

    summary = services.velocity_summary_unfiltered(project.pk)
    assert set(summary) == _declared(VelocitySummarySerializer)

    velocity = services._velocity_block(sprint)
    assert set(velocity) == _declared(SprintOutcomeVelocitySerializer)

    review = services._sprint_review_block(sprint, is_closed=True, velocity_readable=True)
    assert set(review) == _declared(SprintReviewSerializer)
    assert set(review["commitment"]) == _declared(SprintReviewCommitmentSerializer)

    request = RequestFactory().get("/")
    health = selectors.get_system_health(request)
    for key, component in (
        ("beat", "SystemHealthBeat"),
        ("dead_letter", "SystemHealthDeadLetter"),
        ("board_events", "SystemHealthBoardEvents"),
        ("security", "SystemHealthSecurity"),
    ):
        _assert_keys_match(health[key], component)
    _assert_keys_match(health["telemetry"], "SystemHealthTelemetry")
