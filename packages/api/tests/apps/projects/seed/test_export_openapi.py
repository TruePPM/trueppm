"""The export responses' published schema matches what the exporter emits (#3706)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import jsonschema
import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.projects.seed import export_program, import_seed
from trueppm_api.apps.projects.seed.exporter import export_project
from trueppm_api.apps.projects.seed.openapi import seed_components

_REPO = Path(__file__).resolve().parents[6]
_SEEDS = _REPO / "packages/api/src/trueppm_api/apps/projects/fixtures/seeds"


def _published() -> dict[str, Any]:
    return json.loads((_REPO / "docs/api/openapi.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("path", ["/api/v1/programs/{id}/export/", "/api/v1/projects/{id}/export/"])
def test_export_get_declares_the_seed_document(path: str) -> None:
    body = _published()["paths"][path]["get"]["responses"]["200"]["content"]
    assert body["application/json"]["schema"] == {"$ref": "#/components/schemas/SeedDocument"}


def test_no_draft_2020_construct_survives_translation() -> None:
    def walk(node: Any) -> None:
        if isinstance(node, dict):
            assert not {"$defs", "$schema", "$id"} & set(node)
            assert not isinstance(node.get("type"), list)
            assert node.get("$ref", "#/components/").startswith("#/components/")
        for child in node.values() if isinstance(node, dict) else node:
            if isinstance(child, (dict, list)):
                walk(child)

    walk(seed_components())


def _validate(document: dict[str, Any]) -> None:
    """Validate against the published components, reading them as OpenAPI 3.0."""
    schemas = _published()["components"]["schemas"]
    root = {"$ref": "#/components/schemas/SeedDocument", "components": {"schemas": schemas}}
    jsonschema.Draft4Validator(root).validate(document)


@pytest.mark.django_db
@pytest.mark.parametrize("sample", sorted(_SEEDS.glob("*.json")), ids=lambda p: p.stem)
def test_exporter_output_matches_the_published_schema(sample: Path) -> None:
    owner = get_user_model().objects.create_user(username="seed-schema-owner")
    payload = json.loads(sample.read_text(encoding="utf-8"))
    program = import_seed(payload, owner=owner, create_users=True, is_sample=True)

    _validate(export_program(program))
    _validate(export_program(program, with_events=True))
    _validate(export_project(program.projects.first()))
    # Redacted form: a caller below workspace Admin gets no email keys.
    _validate(export_program(program, requesting_user=owner))
    # A caller who can read none of the member projects gets an empty list.
    unreadable = export_program(program, requesting_user=None)
    assert unreadable["projects"] == []
    _validate(unreadable)
