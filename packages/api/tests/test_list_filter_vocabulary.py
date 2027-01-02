"""List filters over a closed vocabulary refuse an unknown value and are declared (#4662).

An exact filter that returned ``200 []`` for a value outside its vocabulary read as "no
such rows". Each route below now answers 400 naming the valid values, and publishes the
parameter (with its enum) in the OpenAPI schema.
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project

User = get_user_model()

SCHEMA = Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.json"


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    user = User.objects.create_user(username="vocab-owner", password="pw")
    program = Program.objects.create(name="P")
    ProgramMembership.objects.create(program=program, user=user, role=Role.OWNER)
    project = Project.objects.create(
        name="Pr",
        start_date=date(2026, 4, 1),
        calendar=Calendar.objects.create(name="C"),
        program=program,
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    client = APIClient()
    client.force_authenticate(user=user)
    return {"client": client, "program": program, "project": project}


def _routes(w: dict[str, Any]) -> list[tuple[str, str, str]]:
    pid, gid = w["project"].pk, w["program"].pk
    return [
        (f"/api/v1/projects/{pid}/risks/", "status", "open"),
        (f"/api/v1/programs/{gid}/backlog-items/", "item_type", "Epic"),
        (f"/api/v1/programs/{gid}/backlog-items/", "status", "PROPOSED"),
        (f"/api/v1/projects/{pid}/scheduler-runs/", "status", "SUCCESS"),
        ("/api/v1/agent-actions/", "verdict", "ALLOWED"),
        (f"/api/v1/task-relations/?project={pid}", "relation_type", "friends"),
        ("/api/v1/dependencies/", "pending_acceptance", "True"),
    ]


@pytest.mark.parametrize("index", range(7))
def test_unknown_vocabulary_value_is_a_400_naming_the_valid_values(
    world: dict[str, Any], index: int
) -> None:
    path, name, bad = _routes(world)[index]
    sep = "&" if "?" in path else "?"
    resp = world["client"].get(f"{path}{sep}{name}={bad}")
    assert resp.status_code == 400, resp.content
    assert name in resp.json()
    assert "Valid values" in json.dumps(resp.json())


def test_known_values_still_filter(world: dict[str, Any]) -> None:
    pid, gid = world["project"].pk, world["program"].pk
    c = world["client"]
    for url in (
        f"/api/v1/projects/{pid}/risks/?status=OPEN",
        f"/api/v1/programs/{gid}/backlog-items/?item_type=epic&status=proposed",
        f"/api/v1/projects/{pid}/scheduler-runs/?status=success&status=failed",
        "/api/v1/agent-actions/?verdict=refused",
        f"/api/v1/task-relations/?project={pid}&relation_type=blocks",
    ):
        assert c.get(url).status_code == 200, url


def _op(schema: dict[str, Any], path: str) -> dict[str, Any]:
    return schema["paths"][path]["get"]


def test_filter_params_are_declared_with_their_enums() -> None:
    schema = json.loads(SCHEMA.read_text())

    def params(path: str) -> dict[str, dict[str, Any]]:
        return {
            p["name"]: p["schema"]
            for p in _op(schema, path).get("parameters", [])
            if p["in"] == "query"
        }

    expected: dict[str, dict[str, bool]] = {
        "/api/v1/task-relations/": {"task": False, "project": False, "relation_type": True},
        "/api/v1/projects/{project_pk}/risks/": {"short_id": False, "status": True, "task": False},
        "/api/v1/agent-actions/": {
            "verdict": True,
            "constraint": False,
            "project": False,
            "program": False,
            "since": False,
        },
        "/api/v1/programs/{program_pk}/backlog-items/": {
            "item_type": True,
            "status": True,
            "tags": False,
            "q": False,
        },
        "/api/v1/projects/{project_pk}/scheduler-runs/": {
            "status": True,
            "started_after": False,
            "started_before": False,
        },
        "/api/v1/me/recent-projects/": {"limit": False},
        "/api/v1/acceptance-criteria/": {"task": False},
        "/api/v1/dependencies/": {"pending_for_project": False, "pending_acceptance": True},
        "/api/v1/projects/{id}/schedule/derivation/": {"quantity": True},
        "/api/v1/projects/{project_pk}/board/activity/": {"type": False},
        "/api/v1/projects/health-summary/": {"program__isnull": False},
        "/api/v1/projects/{project_pk}/members/": {"self": False},
        "/api/v1/programs/{program_pk}/members/": {"self": False},
        "/api/v1/projects/{project_pk}/tasks/{task_pk}/attachments/{id}/signed-url/": {
            "ttl": False
        },
    }
    for path, want in expected.items():
        got = params(path)
        for name, is_enum in want.items():
            assert name in got, f"{path} does not declare ?{name}="
            schema_ = got[name]
            declared_enum = "enum" in schema_ or "enum" in schema_.get("items", {})
            assert declared_enum == is_enum, f"{path} ?{name}= enum={declared_enum}"
