"""``seedDate`` ISO literals must be real calendar dates (#4823).

The schema's regex admits ``2026-13-40``; the ``seed-date`` format check is what
stops it reaching ``date.fromisoformat`` at import time as an unhandled
``ValueError``.
"""

from __future__ import annotations

import copy
import json
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.projects.seed import SeedValidationError, validate_seed
from trueppm_api.apps.projects.seed.validation import _SCHEMA_PATH_BY_MAJOR, _validator

from .test_validation import _valid_seed

BAD = "2026-13-40"


def _locations(
    node: Any, defs: dict[str, Any], path: str = "$"
) -> list[tuple[str, dict[str, Any]]]:
    """Every subschema that is a ``seedDate`` ref or an inlined copy of its ISO pattern."""
    found: list[tuple[str, dict[str, Any]]] = []
    if isinstance(node, dict):
        if node.get("$ref") == "#/$defs/seedDate":
            found.append((path, defs["seedDate"]))
        elif "\\d{4}-\\d{2}-\\d{2}" in str(node.get("pattern", "")) and "T" not in str(
            node.get("pattern", "")
        ):
            found.append((path, node))
        for key, child in node.items():
            if key != "$defs" or path == "$":
                found.extend(_locations(child, defs, f"{path}.{key}"))
    elif isinstance(node, list):
        for i, child in enumerate(node):
            found.extend(_locations(child, defs, f"{path}[{i}]"))
    return found


def test_every_seed_date_typed_field_rejects_an_impossible_date() -> None:
    schema = json.loads(_SCHEMA_PATH_BY_MAJOR["2"].read_text(encoding="utf-8"))
    defs = schema["$defs"]
    locations = _locations(schema, defs)
    # Guard against the walk silently finding nothing.
    assert len(locations) >= 25
    validator = _validator("2")
    for path, subschema in locations:
        sub = {"$defs": defs, **subschema}
        errors = list(
            type(validator)(sub, format_checker=validator.format_checker).iter_errors(BAD)
        )
        assert errors, f"{path} accepts the impossible date {BAD}"
        assert (
            list(
                type(validator)(sub, format_checker=validator.format_checker).iter_errors(
                    "2026-02-28"
                )
            )
            == []
        )


@pytest.mark.parametrize("value", ["A-120", "A+15", "A+3!", "2024-02-29"])
def test_relative_offsets_and_real_dates_still_pass(value: str) -> None:
    seed = _valid_seed()
    seed["schema_version"] = "2.0"
    seed["projects"][0]["start_date"] = value
    validate_seed(seed)


@pytest.mark.parametrize("bad", [BAD, "2025-02-29", "2026-00-10"])
def test_impossible_project_start_date_is_path_anchored(bad: str) -> None:
    seed = copy.deepcopy(_valid_seed())
    seed["schema_version"] = "2.0"
    seed["projects"][0]["start_date"] = bad
    with pytest.raises(SeedValidationError) as exc:
        validate_seed(seed)
    assert any(
        e.startswith("$.projects[0].start_date:") and bad in e and "not a valid date" in e
        for e in exc.value.errors
    )


@pytest.mark.django_db
def test_impossible_task_planned_start_is_refused_over_http_with_400() -> None:
    user = get_user_model().objects.create_user(username="seed-date-owner", email="d@example.com")
    client = APIClient()
    client.force_authenticate(user=user)
    seed = copy.deepcopy(_valid_seed())
    seed["schema_version"] = "2.0"
    seed["projects"][0]["tasks"][0]["planned_start"] = BAD
    resp = client.post("/api/v1/programs/import/", data=seed, format="json")
    assert resp.status_code == 400, resp.content
    assert BAD in json.dumps(resp.json())
