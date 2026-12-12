"""``methodology`` / ``effective_methodology`` are advisory presets, not constraints (#2620).

The value drives which surfaces the web client shows; nothing on the write path reads
it. This pins both halves of that contract: a sprint can be created on a WATERFALL
project, and the schema says so, so an integrator or agent reading the spec alone does
not take the field for a gate.
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Methodology, Project

User = get_user_model()


@pytest.fixture
def waterfall_project(db: object) -> Project:
    return Project.objects.create(
        name="Waterfall",
        start_date=date(2026, 4, 1),
        calendar=Calendar.objects.create(name="Std"),
        methodology=Methodology.WATERFALL,
    )


@pytest.fixture
def client(waterfall_project: Project) -> APIClient:
    user = User.objects.create_user(username="m2620-owner", password="pw")
    ProjectMembership.objects.create(project=waterfall_project, user=user, role=Role.OWNER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.mark.django_db
def test_sprint_create_succeeds_on_a_waterfall_project(
    client: APIClient, waterfall_project: Project
) -> None:
    detail = client.get(f"/api/v1/projects/{waterfall_project.pk}/")
    assert detail.status_code == 200, detail.data
    assert detail.data["effective_methodology"] == "WATERFALL"

    resp = client.post(
        f"/api/v1/projects/{waterfall_project.pk}/sprints/",
        {
            "name": "S1",
            "start_date": "2026-04-01",
            "finish_date": "2026-04-14",
        },
        format="json",
    )
    assert resp.status_code == 201, resp.data


_SCHEMA_PATH = Path(__file__).resolve().parents[5] / "docs" / "api" / "openapi.json"


@pytest.fixture(scope="module")
def schema() -> dict[str, Any]:
    """The committed schema; ``api:schema-drift`` proves it matches the serializers."""
    loaded: dict[str, Any] = json.loads(_SCHEMA_PATH.read_text())
    return loaded


_ADVISORY = "Advisory presentation preset, not a constraint"
_NOT_A_GATE = "does not restrict which resources can be created"


@pytest.mark.parametrize("schema_name", ["Project", "Program"])
def test_effective_methodology_schema_says_advisory(
    schema: dict[str, Any], schema_name: str
) -> None:
    desc = schema["components"]["schemas"][schema_name]["properties"]["effective_methodology"][
        "description"
    ]
    desc = " ".join(desc.split())  # docstring-derived descriptions keep their line wraps
    assert _ADVISORY in desc
    assert _NOT_A_GATE in desc


@pytest.mark.parametrize(
    "schema_name",
    [
        "Project",
        "ProjectRequest",
        "Program",
        "WorkspaceSettings",
        "PatchedWorkspaceSettingsRequest",
        "SeedDocumentProject",
        "SeedDocumentProgram",
        "ProjectTemplate",
        "ProjectTemplateDetail",
    ],
)
def test_methodology_schema_says_advisory(schema: dict[str, Any], schema_name: str) -> None:
    desc = schema["components"]["schemas"][schema_name]["properties"]["methodology"]["description"]
    desc = " ".join(desc.split())  # docstring-derived descriptions keep their line wraps
    assert _ADVISORY in desc
    assert _NOT_A_GATE in desc
    assert "NOT enforced on writes" not in desc
