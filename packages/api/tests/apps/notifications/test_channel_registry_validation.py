"""Matrix channel validation derives from the ADR-0049 registry (#3252)."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any, ClassVar

import pytest

from trueppm_api.apps.integrations.registry import NOTIFICATION_CHANNELS, NotificationChannel
from trueppm_api.apps.notifications.channels import valid_matrix_channels
from trueppm_api.apps.notifications.serializers import ProjectNotificationPreferenceSerializer
from trueppm_api.apps.notifications.views import _merge_matrix


class _FakeSlackDm(NotificationChannel):
    key: ClassVar[str] = "fake_slack_dm"
    label: ClassVar[str] = "Fake Slack DM"

    def send(self, user: Any, event: Any) -> Any:
        return None


@pytest.fixture
def registered_channel(monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    monkeypatch.setitem(NOTIFICATION_CHANNELS._registry, _FakeSlackDm.key, _FakeSlackDm)
    yield _FakeSlackDm.key


def _serializer(channel: str) -> ProjectNotificationPreferenceSerializer:
    return ProjectNotificationPreferenceSerializer(
        data={"matrix": {"comment_mention": {channel: True}}}, partial=True
    )


def test_serializer_accepts_a_registered_channel(registered_channel: str) -> None:
    serializer = _serializer(registered_channel)
    assert serializer.is_valid(), serializer.errors


def test_serializer_rejects_an_unregistered_channel() -> None:
    assert not _serializer(_FakeSlackDm.key).is_valid()


def test_oss_columns_without_a_handler_stay_valid() -> None:
    assert {"in_app", "email", "slack", "mobile_push"} <= valid_matrix_channels()


def test_stored_cell_for_an_unregistered_channel_is_omitted_on_read() -> None:
    merged = _merge_matrix({"comment_mention": {_FakeSlackDm.key: True}}, {})
    assert _FakeSlackDm.key not in merged["comment_mention"]
