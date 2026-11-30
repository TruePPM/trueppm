"""``code=`` refusals reach the response body (#2550).

Assert the *rendered* mapping, never ``exc.detail.code``: that attribute was
present for the whole time the wire format was missing the code.
"""

from __future__ import annotations

import ast
import json
from pathlib import Path
from typing import Any

import pytest
from rest_framework import serializers
from rest_framework.exceptions import ErrorDetail
from rest_framework.renderers import JSONRenderer

import trueppm_api
from trueppm_api.apps.projects.serializers import UnsupportedAttachmentMediaType
from trueppm_api.apps.sync.upload import SyncIdCollision
from trueppm_api.core.exception_handlers import (
    WIRE_REFUSAL_CODES,
    trueppm_exception_handler,
)


def _wire(exc: Exception) -> Any:
    response = trueppm_exception_handler(exc, {})
    assert response is not None
    return json.loads(JSONRenderer().render(response.data))


@pytest.mark.parametrize(
    ("exc", "code"),
    [
        (
            serializers.ValidationError({"detail": "Full."}, code="attachment_count_cap"),
            "attachment_count_cap",
        ),
        # What ``Serializer.run_validation`` re-raises for a string raised in ``validate``.
        (
            serializers.ValidationError(
                {"non_field_errors": [ErrorDetail("One only.", code="attachment_file_xor_url")]}
            ),
            "attachment_file_xor_url",
        ),
        (
            serializers.ValidationError(
                {"status": ErrorDetail("Rolled up.", code="phase_status_rollup_locked")}
            ),
            "phase_status_rollup_locked",
        ),
        (
            UnsupportedAttachmentMediaType("Nope.", code="attachment_content_mismatch"),
            "attachment_content_mismatch",
        ),
        (SyncIdCollision(), "sync_id_collision"),
    ],
)
def test_refusal_code_is_a_sibling_key(exc: Exception, code: str) -> None:
    assert _wire(exc)["code"] == code


def test_drf_field_codes_are_not_promoted() -> None:
    exc = serializers.ValidationError({"name": [ErrorDetail("Required.", code="required")]})
    assert _wire(exc) == {"name": ["Required."]}


def test_a_field_named_code_is_not_overwritten() -> None:
    exc = serializers.ValidationError(
        {"code": ["Too long."], "status": ErrorDetail("x", code="assignee_on_phase")}
    )
    assert _wire(exc)["code"] == ["Too long."]


def test_a_top_level_array_is_left_alone() -> None:
    exc = serializers.ValidationError("x", code="time_log_on_phase")
    assert _wire(exc) == ["x"]


def _declared_codes() -> set[str]:
    """Every literal code a ``ValidationError``-family raise or class declares."""
    raisers = {"ValidationError", "ErrorDetail", "UnsupportedAttachmentMediaType"}
    raisers.add("ActualDateViolation")
    found: set[str] = set()
    for path in Path(trueppm_api.__file__).parent.rglob("*.py"):
        if "migrations" in path.parts:
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            if not isinstance(node, ast.Call):
                continue
            if getattr(node.func, "attr", getattr(node.func, "id", "")) not in raisers:
                continue
            for kw in node.keywords:
                if kw.arg == "code" and isinstance(kw.value, ast.Constant):
                    found.add(kw.value.value)
    return found


def test_every_code_passed_to_a_validation_error_is_on_the_wire() -> None:
    declared = _declared_codes()
    assert declared, "the scan matched nothing"
    assert declared - WIRE_REFUSAL_CODES == set()
