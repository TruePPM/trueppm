"""RejectNullBytesMiddleware tests (#2229).

A NUL byte (``0x00``) in a query param reaches the ORM and makes PostgreSQL raise
an uncaught ``DataError`` (500). The middleware rejects it as a 400 before the
view, endpoint-agnostically. ``/api/v1/health/`` is unauthenticated and always
200, so it is a clean probe for the query-string guard.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import jsonschema
import pytest
from django.db import DataError
from rest_framework.test import APIClient

from trueppm_api.core.exception_handlers import trueppm_exception_handler

HEALTH = "/api/v1/health/"
SCHEMA = json.loads(
    (Path(__file__).resolve().parents[4] / "docs" / "api" / "openapi.json").read_text()
)


@pytest.mark.django_db
def test_null_byte_query_value_rejected_400() -> None:
    # APIClient urlencodes the NUL byte to %00 in the query string.
    resp = APIClient().get(HEALTH, {"q": "a\x00b"})
    assert resp.status_code == 400
    assert resp.json()["detail"].startswith("Query parameters must not contain NUL")


@pytest.mark.django_db
def test_encoded_null_byte_in_raw_query_rejected_400() -> None:
    resp = APIClient().get(f"{HEALTH}?q=a%00b")
    assert resp.status_code == 400


@pytest.mark.django_db
def test_null_byte_in_query_key_rejected_400() -> None:
    resp = APIClient().get(f"{HEALTH}?bad%00key=1")
    assert resp.status_code == 400


@pytest.mark.django_db
def test_clean_query_passes_through() -> None:
    resp = APIClient().get(HEALTH, {"q": "totally-fine"})
    assert resp.status_code == 200


@pytest.mark.django_db
def test_no_query_string_passes_through() -> None:
    resp = APIClient().get(HEALTH)
    assert resp.status_code == 200


def _declared_400_schemas() -> Iterator[tuple[str, dict[str, Any]]]:
    """Every JSON 400 schema in the published document, shared ``$ref`` responses resolved."""
    for path, item in SCHEMA["paths"].items():
        for method, operation in item.items():
            if method == "parameters":
                continue
            response = operation.get("responses", {}).get("400")
            if response is None:
                continue
            if "$ref" in response:
                response = SCHEMA["components"]["responses"][response["$ref"].rsplit("/", 1)[1]]
            media = response.get("content", {}).get("application/json")
            if media is not None:
                yield f"{method.upper()} {path}", media["schema"]


def _handler_body() -> dict[str, Any]:
    response = trueppm_exception_handler(
        DataError("PostgreSQL text fields cannot contain NUL (0x00) bytes"), {}
    )
    assert response is not None and response.data is not None
    return {key: str(value) for key, value in response.data.items()}


@pytest.mark.django_db
def test_both_nul_refusals_conform_to_every_declared_400() -> None:
    """The refusals are not the view's, so every declared 400 must admit them (#5294)."""
    query_body = APIClient().get(f"{HEALTH}?q=%00").json()
    text_body = _handler_body()
    assert query_body["code"] == text_body["code"] == "nul_byte"

    declared = list(_declared_400_schemas())
    # The operation the nightly api:fuzz failed on, declared through a shared $ref.
    assert "DELETE /api/v1/project-resources/{id}/" in dict(declared)
    failures = []
    for name, schema in declared:
        validator = jsonschema.Draft202012Validator({**schema, "components": SCHEMA["components"]})
        if not (validator.is_valid(query_body) and validator.is_valid(text_body)):
            failures.append(name)
    assert failures == []
