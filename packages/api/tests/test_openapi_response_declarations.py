"""Response-declaration completeness ratchets on ``docs/api/openapi.json`` (#4616).

The 0.4 pre-release audit found 579 of 584 authenticated operations declaring no ``401``,
270 writes declaring no ``403``, 35 ``2xx`` responses with no body schema, and the
anonymous password-reset routes inheriting the global security requirement (so a
generated client attached a credential to a call that has none).

Three of the four are now structural: ``TruePPMAutoSchema`` declares ``security: []`` from
the view's permission classes and stamps the shared ``401``/``403`` components, so these
tests assert *zero* rather than a ceiling. The two long-tail metrics (free-form object
properties, undescribed parameters) are ceilings that may only be lowered.
"""

from __future__ import annotations

import json
import pathlib
from typing import Any

import pytest

_SCHEMA = pathlib.Path(__file__).resolve().parents[2].parent / "docs" / "api" / "openapi.json"
_METHODS = ("get", "post", "put", "patch", "delete")

#: Lower these when the count falls; raising one needs the same review as a baseline bump.
FREEFORM_PROPERTY_CEILING = 0
UNDESCRIBED_PARAMETER_CEILING = 35

#: 2xx responses that legitimately carry no body (205 Reset Content has none by definition).
BODYLESS_2XX_ALLOWED = {("post", "/api/v1/auth/logout/", "205")}


@pytest.fixture(scope="module")
def schema() -> dict[str, Any]:
    return json.loads(_SCHEMA.read_text())


def _operations(schema: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
    return [
        (method, path, op)
        for path, item in schema["paths"].items()
        for method, op in item.items()
        if method in _METHODS
    ]


def _authenticated(schema: dict[str, Any], op: dict[str, Any]) -> bool:
    security = op.get("security", schema.get("security"))
    return bool(security) and {} not in security


def test_every_authenticated_operation_declares_401(schema: dict[str, Any]) -> None:
    missing = [
        f"{m.upper()} {p}"
        for m, p, op in _operations(schema)
        if _authenticated(schema, op) and "401" not in op["responses"]
    ]
    assert not missing, missing[:10]


def test_every_authenticated_write_declares_403(schema: dict[str, Any]) -> None:
    missing = [
        f"{m.upper()} {p}"
        for m, p, op in _operations(schema)
        if _authenticated(schema, op) and m != "get" and "403" not in op["responses"]
    ]
    assert not missing, missing[:10]


def test_default_401_and_403_reuse_the_shared_error_components(schema: dict[str, Any]) -> None:
    assert {"AuthRequiredError", "PermissionDeniedError"} <= set(schema["components"]["schemas"])
    op = schema["paths"]["/api/v1/tasks/{id}/"]["delete"]
    for status, component in (("401", "AuthRequiredError"), ("403", "PermissionDeniedError")):
        ref = op["responses"][status]["content"]["application/json"]["schema"]["$ref"]
        assert ref.endswith(f"/{component}")


def test_no_2xx_without_a_body_schema(schema: dict[str, Any]) -> None:
    bodyless = {
        (m, p, code)
        for m, p, op in _operations(schema)
        for code, resp in op["responses"].items()
        if code.startswith("2") and code != "204" and not resp.get("content")
    }
    assert bodyless == BODYLESS_2XX_ALLOWED


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/auth/password/reset/",
        "/api/v1/auth/password/reset/confirm/",
        "/api/v1/digest-unsubscribe/",
    ],
)
def test_signed_link_routes_are_anonymous_in_the_schema(schema: dict[str, Any], path: str) -> None:
    assert schema["paths"][path]["post"]["security"] == []


def test_export_routes_do_not_advertise_token_schemes(schema: dict[str, Any]) -> None:
    """#4928: the guard, not a hand list, withholds the token schemes and declares 403."""
    for kind in ("projects", "programs"):
        for path in (
            f"/api/v1/{kind}/{{id}}/export/",
            f"/api/v1/{kind}/{{id}}/export/jobs/",
            f"/api/v1/{kind}/{{id}}/export/jobs/{{job_id}}/",
            f"/api/v1/{kind}/{{id}}/export/jobs/{{job_id}}/download/",
        ):
            for method, op in schema["paths"][path].items():
                if method not in _METHODS:
                    continue
                names = {n for entry in op["security"] for n in entry}
                assert names == {"jwtAuth", "cookieAuth"}, (method, path, names)
                assert "403" in op["responses"]
                assert "token" in op["responses"]["403"]["description"].lower(), (method, path)


def test_free_form_object_properties_only_shrink(schema: dict[str, Any]) -> None:
    """Count component properties that are a bare ``type: object`` (#4616 step 3).

    "Bare" means no ``properties``, no non-empty ``additionalProperties`` and no
    ``allOf``: drf-spectacular emits ``additionalProperties: {}`` for a ``JSONField`` or
    a ``DictField`` with no child, and that still counts. The issue counted 39 beyond
    #3855's five; the first burn-down took 47 to 38 by typing the calendar, template
    ``counts`` and sprint ``target_milestone_detail`` payloads.
    """
    count = sum(
        1
        for comp in schema["components"]["schemas"].values()
        for prop in (comp.get("properties") or {}).values()
        if isinstance(prop, dict)
        and prop.get("type") == "object"
        and not (prop.get("properties") or prop.get("additionalProperties") or prop.get("allOf"))
    )
    assert count <= FREEFORM_PROPERTY_CEILING, (
        f"{count} free-form object properties (ceiling {FREEFORM_PROPERTY_CEILING}): "
        "declare the shape instead of adding a bare `type: object`."
    )


def test_undescribed_parameters_only_shrink(schema: dict[str, Any]) -> None:
    count = sum(
        1
        for _, _, op in _operations(schema)
        for p in op.get("parameters", [])
        if not p.get("description")
    )
    assert count <= UNDESCRIBED_PARAMETER_CEILING, (
        f"{count} parameters without a description (ceiling {UNDESCRIBED_PARAMETER_CEILING}): "
        "add `description=` to the OpenApiParameter / filter."
    )
