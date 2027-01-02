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
from trueppm_api.apps.projects.program_schedule import ProgramScheduleTooLarge
from trueppm_api.apps.projects.serializers import UnsupportedAttachmentMediaType
from trueppm_api.apps.projects.summary_link_guard import UnschedulableTaskChange
from trueppm_api.apps.sync.upload import SyncIdCollision
from trueppm_api.apps.webhooks.views import ReplayRefused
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


#: ``default_code`` values whose class builds a dict body that already carries
#: ``code``, so the handler has nothing to promote.
SELF_RENDERED_CODES = frozenset(
    {
        "allocation_check_unavailable",
        "apply_in_progress",
        "conflict",
        "cross_project_dependencies",
        "cross_project_slip_blocked",
        "entry_changed",
        "entry_deleted",
        "entry_id_conflict",
        "entry_read_only",
        "guardrail_blocked",
        "idempotency_key_conflict",
        "invalid_body",
        "milestone_rollup_locked",
        "program_schedule_invalid_input",
        "progress_requires_anchor",
        "reorder_deprecated",
        "sprint_committed_dates_locked",
        "structure_role_contradicted",
        "sync_conflict",
        "template_retired",
        "time_week_locked",
        "timesheet_state_conflict",
        "webhook_limit_reached",
        "zero_duration_not_milestone",
    }
)


def _source_trees() -> list[ast.Module]:
    return [
        ast.parse(path.read_text())
        for path in Path(trueppm_api.__file__).parent.rglob("*.py")
        if "migrations" not in path.parts
    ]


def _declared_codes() -> tuple[set[str], set[str]]:
    """``code=`` keywords on refusal raisers, and ``default_code`` values.

    A bare name is resolved against the ``NAME = "literal"`` assignments of the
    whole package. ``__init__`` is a raiser so ``super().__init__(code=...)`` in a
    ``ValidationError`` subclass is seen. Positional codes and local variables
    are not.
    """
    raisers = {"ValidationError", "DRFValidationError", "ErrorDetail", "__init__"}
    raisers |= {"UnsupportedAttachmentMediaType", "ActualDateViolation"}
    trees = _source_trees()
    constants: dict[str, str] = {}
    for tree in trees:
        for node in tree.body:
            if (
                isinstance(node, ast.Assign)
                and isinstance(node.targets[0], ast.Name)
                and isinstance(node.value, ast.Constant)
                and isinstance(node.value.value, str)
            ):
                constants[node.targets[0].id] = node.value.value

    def resolve(value: ast.expr) -> str | None:
        if isinstance(value, ast.Constant) and isinstance(value.value, str):
            return value.value
        return constants.get(value.id) if isinstance(value, ast.Name) else None

    keywords: set[str | None] = set()
    defaults: set[str | None] = set()
    for tree in trees:
        for node in ast.walk(tree):
            target = node.targets[0] if isinstance(node, ast.Assign) else None
            if isinstance(node, ast.Assign) and getattr(target, "id", "") == "default_code":
                defaults.add(resolve(node.value))
            elif (
                isinstance(node, ast.Call)
                and getattr(node.func, "attr", getattr(node.func, "id", "")) in raisers
            ):
                keywords |= {resolve(kw.value) for kw in node.keywords if kw.arg == "code"}
    return {c for c in keywords if c}, {c for c in defaults if c}


def test_every_code_keyword_is_on_the_wire() -> None:
    keywords, _ = _declared_codes()
    assert "unschedulable_change" in keywords, "constant codes are not resolved"
    assert keywords - WIRE_REFUSAL_CODES == set()


def test_every_default_code_is_on_the_wire_or_in_its_own_body() -> None:
    _, defaults = _declared_codes()
    assert "program_schedule_too_large" in defaults, "the scan missed default_code"
    assert defaults - WIRE_REFUSAL_CODES - SELF_RENDERED_CODES == set()
    assert SELF_RENDERED_CODES - defaults == set(), "stale entry"


@pytest.mark.parametrize(
    ("exc", "code"),
    [
        (ProgramScheduleTooLarge(), "program_schedule_too_large"),
        (ReplayRefused(), "delivery_not_replayable"),
        (UnschedulableTaskChange("status", "No."), "unschedulable_change"),
        (
            serializers.ValidationError(
                {"parent_id": [ErrorDetail("No.", code="summary_start_link")]}
            ),
            "summary_start_link",
        ),
    ],
)
def test_default_code_and_constant_code_refusals_render_code(exc: Exception, code: str) -> None:
    assert _wire(exc)["code"] == code
