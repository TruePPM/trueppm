"""The shapes declared for formerly free-form properties match what their producers return.

Typing a ``DictField`` is only worth anything if the declared keys are the keys the code
emits, so each pure producer is called and its keys compared with the declared serializer.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from trueppm_api.apps.projects import services
from trueppm_api.apps.projects.serializers import (
    SprintCommitmentSerializer,
    SprintDidntShipSummarySerializer,
    SprintLoadSerializer,
)
from trueppm_api.core.schema_fields import ArbitraryValueMapField, SyncChangesField


def _declared(serializer_cls: Any) -> set[str]:
    return set(serializer_cls().fields)


def test_commitment_block_keys_are_declared() -> None:
    sprint = SimpleNamespace(
        committed_points=10, completed_points=5, committed_task_count=4, completed_task_count=2
    )
    assert set(services._commitment_block(sprint)) == _declared(SprintCommitmentSerializer)


def test_didnt_ship_summary_keys_are_declared() -> None:
    payload = services._didnt_ship_summary([], velocity_readable=False)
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
