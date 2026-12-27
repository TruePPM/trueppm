"""Tests for the System Health overview endpoint (#692, ADR-0172).

Covers:
  - GET /api/v1/health/system/ IsWorkspaceOperator gating (401 unauth, 403
    non-operator, 403 for a stored WorkspaceRole.ADMIN, 403 for a formerly-allowed
    is_staff-only account) — moved off Django is_staff/IsAdminUser by #4009
  - Response shape: 5 components (fixed order), beat panel, scheduled tasks,
    dead-letter summary, retention config
  - Beat component is crit when no heartbeat, ok when fresh
  - Dead-letter summary reflects only DEAD rows + by-status breakdown
  - Scheduled tasks are derived from CELERY_BEAT_SCHEDULE (config, not last-run)
"""

from __future__ import annotations

from typing import Any

import pytest
from django.conf import settings
from django.contrib.auth import get_user_model
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.observability.models import BeatHeartbeat
from trueppm_api.apps.scheduling.models import FailedTask, FailedTaskStatus

User = get_user_model()

URL = "/api/v1/health/system/"

_COMPONENT_ORDER = [
    "outbox_dispatcher",
    "celery_beat",
    "dead_letter",
    "notification_dispatcher",
    "retention_purge",
    "trash_purge",
]


def _admin_client() -> APIClient:
    admin = User.objects.create_user(username="sh_admin", password="pw", is_superuser=True)
    client = APIClient()
    client.force_authenticate(user=admin)
    return client


def _failed(task_name: str, task_id: str, status: str = FailedTaskStatus.DEAD) -> FailedTask:
    return FailedTask.objects.create(
        task_name=task_name,
        task_id=task_id,
        args=[],
        kwargs={},
        exception_type="ConnectionError",
        exception_message="refused",
        traceback="Traceback ...",
        status=status,
    )


def _components_by_key(payload: dict) -> dict[str, dict]:
    return {c["key"]: c for c in payload["components"]}


@pytest.mark.django_db
class TestSystemHealthGating:
    def test_requires_authentication(self) -> None:
        assert APIClient().get(URL).status_code in (401, 403)

    def test_forbidden_for_non_operator(self) -> None:
        user = User.objects.create_user(username="sh_member", password="pw")
        client = APIClient()
        client.force_authenticate(user=user)
        assert client.get(URL).status_code == 403

    def test_forbidden_for_staff_only(self) -> None:
        """A formerly-allowed ``is_staff`` account with no superuser flag is refused.

        Pre-#4009 this account passed ``IsAdminUser``. ``IsWorkspaceOperator`` checks
        ``is_superuser`` only, so ``is_staff`` alone no longer buys access.
        """
        user = User.objects.create_user(username="sh_staff_only", password="pw", is_staff=True)
        client = APIClient()
        client.force_authenticate(user=user)
        assert client.get(URL).status_code == 403

    def test_forbidden_for_workspace_admin(self, grant_workspace_admin: Any) -> None:
        """A stored ``WorkspaceRole.ADMIN`` is a different principal and is refused.

        ``IsWorkspaceOperator`` checks ``is_superuser`` only; it does not resolve a
        workspace ADMIN membership the way ``IsWorkspaceAdminStrict`` does. System
        Health is install-operator work, not something a workspace owner can
        delegate in-app (#4009).
        """
        user = grant_workspace_admin(
            User.objects.create_user(username="sh_ws_admin", password="pw")
        )
        client = APIClient()
        client.force_authenticate(user=user)
        assert client.get(URL).status_code == 403


@pytest.mark.django_db
class TestSystemHealthShape:
    def test_returns_all_components_in_order(self) -> None:
        res = _admin_client().get(URL)
        assert res.status_code == 200
        keys = [c["key"] for c in res.data["components"]]
        assert keys == _COMPONENT_ORDER
        # Every component carries the contract fields.
        for c in res.data["components"]:
            assert set(c) >= {"key", "label", "status", "state_label", "meta"}
            assert c["status"] in {"ok", "warn", "crit", "unknown"}

    def test_top_level_sections_present(self) -> None:
        data = _admin_client().get(URL).data
        assert "generated_at" in data
        assert {"last_heartbeat", "seconds_since", "stale", "stale_threshold_seconds"} <= set(
            data["beat"]
        )
        assert isinstance(data["scheduled_tasks"], list) and data["scheduled_tasks"]
        assert {"parked", "oldest_age_seconds", "top_cause", "by_status"} <= set(
            data["dead_letter"]
        )
        assert isinstance(data["retention"], list) and data["retention"]

    def test_scheduled_tasks_are_config_shape(self) -> None:
        tasks = _admin_client().get(URL).data["scheduled_tasks"]
        sample = tasks[0]
        assert {"name", "task", "cadence", "category"} <= set(sample)
        # Category is one of the known buckets — derived from the task name.
        assert {t["category"] for t in tasks} <= {
            "heartbeat",
            "drain",
            "purge",
            "snapshot",
            "other",
        }

    def test_retention_config_lists_known_keys(self) -> None:
        retention = _admin_client().get(URL).data["retention"]
        keys = {r["key"] for r in retention}
        assert "TRUEPPM_WEBHOOK_RETENTION_DAYS" in keys
        assert "HISTORY_RETENTION_DAYS" in keys
        for row in retention:
            assert {"key", "label", "unit", "value", "disabled"} <= set(row)


@pytest.mark.django_db
class TestComponentStatuses:
    # The retention-purge component's unknown → ok/warn/crit derivation from the
    # latest PurgeRun (ADR-0173) is covered by test_retention.py::TestSystemHealthCard.

    def test_beat_crit_when_no_heartbeat(self) -> None:
        data = _admin_client().get(URL).data
        assert data["beat"]["stale"] is True
        assert data["beat"]["last_heartbeat"] is None
        assert _components_by_key(data)["celery_beat"]["status"] == "crit"

    def test_beat_ok_when_fresh_heartbeat(self) -> None:
        BeatHeartbeat.objects.create(singleton_key=1, last_heartbeat=timezone.now())
        data = _admin_client().get(URL).data
        assert data["beat"]["stale"] is False
        assert _components_by_key(data)["celery_beat"]["status"] == "ok"

    def test_dead_letter_summary_counts_only_dead(self) -> None:
        _failed("scheduling.recalculate_schedule", "d-1")
        _failed("scheduling.recalculate_schedule", "d-2")
        _failed("t.dismissed", "x-1", status=FailedTaskStatus.DISMISSED)

        data = _admin_client().get(URL).data
        assert data["dead_letter"]["parked"] == 2
        assert data["dead_letter"]["top_cause"] == "ConnectionError"
        assert data["dead_letter"]["by_status"][FailedTaskStatus.DEAD] == 2
        assert data["dead_letter"]["by_status"][FailedTaskStatus.DISMISSED] == 1
        # parked > 0 → component warns (not crit, since these are fresh).
        assert _components_by_key(data)["dead_letter"]["status"] in {"warn", "crit"}

    def test_dead_letter_clear_when_no_parked(self) -> None:
        data = _admin_client().get(URL).data
        assert data["dead_letter"]["parked"] == 0
        assert _components_by_key(data)["dead_letter"]["status"] == "ok"


@pytest.mark.django_db
class TestTelemetryStatus:
    """The read-only OTel exporter posture block (#2022)."""

    def test_telemetry_block_present_with_expected_keys(self) -> None:
        telemetry = _admin_client().get(URL).data["telemetry"]
        assert {
            "enabled",
            "endpoint",
            "endpoint_configured",
            "protocol",
            "service_name",
            "traces_enabled",
            "metrics_enabled",
            "sampler",
            "sampler_arg",
        } <= set(telemetry)

    @override_settings(OTEL_EXPORTER_OTLP_ENDPOINT="")
    def test_disabled_when_endpoint_unset(self) -> None:
        telemetry = _admin_client().get(URL).data["telemetry"]
        assert telemetry["endpoint_configured"] is False
        assert telemetry["enabled"] is False
        assert telemetry["endpoint"] == ""

    @override_settings(OTEL_EXPORTER_OTLP_ENDPOINT="")
    def test_live_block_unavailable_when_export_off(self) -> None:
        # The live export strip (ADR-0601, #2109) is skipped entirely when export is
        # off — no Valkey round-trip, and the card keeps the config-only posture.
        telemetry = _admin_client().get(URL).data["telemetry"]
        assert telemetry["live"] == {"available": False}

    @override_settings(
        OTEL_EXPORTER_OTLP_ENDPOINT="otel-collector.internal:4317",
        TRUEPPM_OTEL_ENABLED=True,
    )
    def test_enabled_when_endpoint_set_and_switch_on(self) -> None:
        telemetry = _admin_client().get(URL).data["telemetry"]
        assert telemetry["endpoint_configured"] is True
        assert telemetry["enabled"] is True
        assert telemetry["endpoint"] == "otel-collector.internal:4317"

    @override_settings(
        OTEL_EXPORTER_OTLP_ENDPOINT="otel-collector.internal:4317",
        TRUEPPM_OTEL_ENABLED=False,
    )
    def test_endpoint_set_but_master_switch_off_is_not_enabled(self) -> None:
        telemetry = _admin_client().get(URL).data["telemetry"]
        assert telemetry["endpoint_configured"] is True
        assert telemetry["enabled"] is False

    @override_settings(
        OTEL_EXPORTER_OTLP_ENDPOINT="otel-collector.internal:4317",
        OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer super-secret-token",
    )
    def test_headers_never_disclosed(self) -> None:
        # The OTLP headers carry the export bearer token and must never appear in
        # the payload, at any depth.
        import json

        blob = json.dumps(_admin_client().get(URL).data["telemetry"])
        assert "super-secret-token" not in blob
        assert "authorization" not in blob.lower()


@pytest.mark.django_db
class TestSecurityStatus:
    """The read-only security posture block (ADR-0604, #2316)."""

    def test_security_block_present_and_enabled_by_default(self) -> None:
        security = _admin_client().get(URL).data["security"]
        assert "rate_limiting_enabled" in security
        assert security["rate_limiting_enabled"] is True

    @override_settings(RATE_LIMIT_ENABLED=False)
    def test_reflects_disabled_flag(self) -> None:
        security = _admin_client().get(URL).data["security"]
        assert security["rate_limiting_enabled"] is False

    def test_client_address_reads_back_the_calling_request(self) -> None:
        """#4020: the admin sees which address the per-IP throttles keyed them on."""
        with override_settings(REST_FRAMEWORK={**settings.REST_FRAMEWORK, "NUM_PROXIES": 1}):
            self._assert_readback()

    def _assert_readback(self) -> None:
        security = (
            _admin_client()
            .get(URL, HTTP_X_FORWARDED_FOR="93.184.216.34", REMOTE_ADDR="10.42.0.17")
            .data["security"]
        )
        client_address = security["client_address"]
        assert client_address["num_proxies"] == 1
        assert client_address["resolved"] == "93.184.216.34"
        assert client_address["remote_addr"] == "10.42.0.17"
        assert client_address["forwarded_for"] == ["93.184.216.34"]
        assert client_address["status"] == "ok"


@pytest.mark.django_db
class TestBoardEventStorage:
    """#4097: the replay buffer's size is visible to the operator, estimated not counted."""

    def test_board_events_block_reports_estimate_and_size(self) -> None:
        block = _admin_client().get(URL).data["board_events"]
        assert block["table"] == "sync_boardevent"
        assert block["total_bytes"] > 0
        assert block["estimated_rows"] is None or block["estimated_rows"] >= 0

    def test_board_events_does_not_count_rows(self) -> None:
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        with CaptureQueriesContext(connection) as ctx:
            _admin_client().get(URL)
        assert not any(
            "COUNT(" in q["sql"].upper() and "SYNC_BOARDEVENT" in q["sql"].upper()
            for q in ctx.captured_queries
        )

    def test_board_events_requires_operator(self) -> None:
        user = User.objects.create_user(username="sh_plain", password="pw")
        client = APIClient()
        client.force_authenticate(user=user)
        assert client.get(URL).status_code == 403


@pytest.mark.django_db
class TestTrashPurgeCard:
    """System health states when Trash was last purged, and whether it failed."""

    def _card(self) -> dict[str, str]:
        return _components_by_key(_admin_client().get(URL).data)["trash_purge"]

    def test_unknown_until_the_reaper_has_run(self) -> None:
        assert self._card()["status"] == "unknown"

    def test_a_run_is_recorded_and_healthy(self) -> None:
        from trueppm_api.apps.sync.tasks import reap_domain_tombstones

        reap_domain_tombstones.apply()
        card = self._card()
        assert card["status"] == "ok"
        assert "0 rows" in card["meta"]

    def test_a_run_that_raised_is_critical(self) -> None:
        from unittest.mock import patch

        from trueppm_api.apps.sync.tasks import reap_domain_tombstones

        with patch("trueppm_api.apps.sync.tasks._do_reap", side_effect=RuntimeError("disk full")):
            reap_domain_tombstones.apply()
        assert self._card()["status"] == "crit"

    def test_a_skipped_project_is_a_warning(self) -> None:
        from unittest.mock import patch

        from trueppm_api.apps.sync.tasks import reap_domain_tombstones

        def _partial(*, failed_projects: list[str]) -> dict[str, int]:
            failed_projects.append("p1")
            return {"projects.task": 3}

        with patch("trueppm_api.apps.sync.tasks._do_reap", side_effect=_partial):
            reap_domain_tombstones.apply()
        card = self._card()
        assert card["status"] == "warn"
        assert "1 projects skipped" in card["meta"]
