"""The deprecated query-parameter names answer like the canonical ones (#4480)."""

from __future__ import annotations

import json
import re
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.integrations.models import TaskLink
from trueppm_api.apps.projects.models import BacklogItem, Program, Project, Task, TaskType
from trueppm_api.apps.scheduling.models import MonteCarloRun

SCHEMA = Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.json"

#: (schema path, request path)
SEARCHES = [
    ("/api/v1/assets/", "/api/v1/assets/"),
    ("/api/v1/projects/{project_pk}/assets/", "/api/v1/projects/{project}/assets/"),
    ("/api/v1/programs/{program_pk}/assets/", "/api/v1/programs/{program}/assets/"),
    ("/api/v1/me/search/", "/api/v1/me/search/"),
    ("/api/v1/programs/{id}/task-search/", "/api/v1/programs/{program}/task-search/"),
    (
        "/api/v1/programs/{program_pk}/backlog-items/",
        "/api/v1/programs/{program}/backlog-items/",
    ),
    ("/api/v1/tasks/search/", "/api/v1/tasks/search/?project={project}"),
    ("/api/v1/users/search/", "/api/v1/users/search/"),
]
HISTORY = "/api/v1/projects/{id}/monte-carlo/history/"


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    """Two of everything searchable; only one of each matches ``girder``."""
    users = get_user_model().objects
    user = users.create_user(username="girder_owner", password="pw")
    users.create_user(username="someone_else", password="pw")
    program = Program.objects.create(name="Bridge", created_by=user)
    ProgramMembership.objects.create(program=program, user=user, role=Role.OWNER)
    project = Project.objects.create(name="North", start_date=date(2026, 4, 1), program=program)
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    for word in ("Girder", "Paint"):
        task = Task.objects.create(
            project=project, name=f"{word} task", duration=1, type=TaskType.STORY
        )
        TaskLink.objects.create(
            task=task,
            url=f"https://example.com/{word.lower()}",
            provider="generic",
            created_by=user,
        )
        BacklogItem.objects.create(program=program, title=word, created_by=user)
    client = APIClient()
    client.force_authenticate(user=user)
    return {"client": client, "project": project, "program": program}


def _get(world: dict[str, Any], path: str, **params: str) -> Any:
    url, _, query = path.format(project=world["project"].pk, program=world["program"].pk).partition(
        "?"
    )
    response = world["client"].get(url, {**dict(parse_qsl(query)), **params})
    assert response.status_code == 200, response.content
    return response


def _rows(response: Any) -> list[Any]:
    body = response.json()
    return body if isinstance(body, list) else body["results"]


@pytest.mark.parametrize("path", [path for _, path in SEARCHES], ids=[s for s, _ in SEARCHES])
def test_q_matches_like_search_and_is_flagged(world: dict[str, Any], path: str) -> None:
    canonical = _get(world, path, search="girder")
    legacy = _get(world, path, q="girder")

    assert _rows(canonical)
    assert _rows(canonical) != _rows(_get(world, path, search="no-such-term"))
    assert _rows(legacy) == _rows(canonical)
    assert "Deprecation" not in canonical
    assert legacy["Deprecation"].startswith("@")
    assert "Sunset" in legacy

    both = _get(world, path, search="girder", q="paint")
    assert _rows(both) == _rows(canonical)
    assert "Deprecation" not in both


def test_a_blank_legacy_term_is_flagged_too(world: dict[str, Any]) -> None:
    """The early return for a blank term must not skip the headers."""
    response = _get(world, "/api/v1/me/search/", q="")
    assert _rows(response) == []
    assert "Deprecation" in response


def test_expand_answers_like_include_and_is_flagged(world: dict[str, Any]) -> None:
    today = timezone.localdate()
    distribution = {"histogram_buckets": [], "confidence_curve": [], "sensitivity": []}
    MonteCarloRun.objects.create(
        project=world["project"],
        p50=today,
        p80=today + timedelta(days=1),
        p95=today + timedelta(days=2),
        n_simulations=100,
        distribution=distribution,
    )
    path = "/api/v1/projects/{project}/monte-carlo/history/"
    plain = _get(world, path)
    canonical = _get(world, path, include="distribution")
    legacy = _get(world, path, expand="distribution")

    assert plain.json()["results"][0]["distribution"] is None
    assert canonical.json()["results"][0]["distribution"] is not None
    assert legacy.json() == canonical.json()
    assert "Deprecation" not in plain
    assert "Deprecation" not in canonical
    assert "Deprecation" in legacy


def test_the_schema_marks_only_the_old_names_deprecated() -> None:
    paths = json.loads(SCHEMA.read_text())["paths"]
    pairs = [(path, "search", "q") for path, _ in SEARCHES] + [(HISTORY, "include", "expand")]
    for path, canonical, legacy in pairs:
        params = {p["name"]: p for p in paths[path]["get"]["parameters"]}
        assert "deprecated" not in params[canonical], path
        assert params[legacy]["deprecated"] is True, path
        # Requiring the new name would refuse a client that still sends the old one.
        assert not params[canonical].get("required"), path
        assert not params[legacy].get("required"), path


def test_no_description_presents_a_deprecated_name_as_current() -> None:
    """A published description names the old parameter only to say it is deprecated."""
    paths = json.loads(SCHEMA.read_text())["paths"]
    checked, stale = set(), []
    for path, operations in paths.items():
        for method, operation in operations.items():
            if not isinstance(operation, dict):
                continue
            params = operation.get("parameters", [])
            old = {p["name"] for p in params if p["in"] == "query" and p.get("deprecated")}
            if not old:
                continue
            checked.add(path)
            texts = [operation.get("summary", ""), operation.get("description", "")]
            texts += [p.get("description", "") for p in params if p["name"] not in old]
            mention = re.compile(rf"`[?&]?({'|'.join(sorted(old))})\b|[?&]({'|'.join(old)})=")
            for block in re.split(r"\n\s*\n|\n\s*\* ", "\n\n".join(texts)):
                if mention.search(block) and "deprecated" not in block.lower():
                    stale.append((method, path, block.strip()[:80]))
    assert checked >= {path for path, _ in SEARCHES} | {HISTORY, "/api/v1/me/time-entries/"}
    assert stale == []


def test_no_other_operation_declares_an_undeprecated_q_or_expand() -> None:
    """A new endpoint uses the vocabulary; ``/tasks/`` has a real second filter named ``q``."""
    paths = json.loads(SCHEMA.read_text())["paths"]
    offenders = {
        (path, param["name"])
        for path, operations in paths.items()
        for operation in operations.values()
        if isinstance(operation, dict)
        for param in operation.get("parameters", [])
        if param.get("in") == "query"
        and param.get("name") in {"q", "expand"}
        and not param.get("deprecated")
    }
    assert offenders == {("/api/v1/tasks/", "q")}
