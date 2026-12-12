"""#5308 — ``resolve/`` and ``keys/`` apply the token guards of the other token reads."""

from __future__ import annotations

from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.authentication import sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Calendar,
    Program,
    Project,
)
from trueppm_api.apps.workspace.models import Workspace

_RAW = "tppm_" + "a" * 64


@pytest.fixture
def minter(db: object) -> Any:
    return get_user_model().objects.create_user(username="minter5308", password="pw")


@pytest.fixture
def project(minter: Any) -> Project:
    calendar = Calendar.objects.create(name="Std5308")
    project = Project.objects.create(name="P5308", calendar=calendar, start_date="2026-01-05")
    ProjectMembership.objects.create(project=project, user=minter, role=Role.OWNER)
    return project


def _client(scopes: list[str], **binding: Any) -> APIClient:
    ApiToken.objects.create(
        name="t5308",
        token_prefix=_RAW[:8],
        token_hash=sha256_hex(_RAW),
        scopes=scopes,
        **binding,
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {_RAW}")
    return client


def _urls(project: Project) -> list[str]:
    return [
        f"/api/v1/resolve/?kind=project&ref={project.pk}",
        "/api/v1/keys/?kind=project&name=Platform",
    ]


def _statuses(client: APIClient, project: Project) -> list[int]:
    return [client.get(url).status_code for url in _urls(project)]


@pytest.mark.django_db
def test_read_scoped_token_is_admitted(project: Project, minter: Any) -> None:
    client = _client([SCOPE_MCP_READ], project=project, created_by=minter)
    assert _statuses(client, project) == [200, 200]


@pytest.mark.django_db
def test_mcp_disabled_refuses_agent_token(project: Project, minter: Any, settings: Any) -> None:
    client = _client([SCOPE_MCP_READ], project=project, created_by=minter)
    settings.TRUEPPM_MCP_ENABLED = False
    assert _statuses(client, project) == [403, 403]


@pytest.mark.django_db
def test_token_without_a_read_scope_is_refused(project: Project, minter: Any) -> None:
    client = _client([], project=project, created_by=minter)
    assert _statuses(client, project) == [403, 403]


@pytest.mark.django_db
def test_deactivated_minter_is_401(project: Project, minter: Any) -> None:
    client = _client(["api:full"], project=project, created_by=minter)
    minter.is_active = False
    minter.save(update_fields=["is_active"])
    assert _statuses(client, project) == [401, 401]


@pytest.mark.django_db
def test_opted_out_project_does_not_resolve_for_an_agent(project: Project, minter: Any) -> None:
    client = _client([SCOPE_MCP_READ], owner=minter)
    project.mcp_enabled = False
    project.save()
    assert client.get(_urls(project)[0]).status_code == 404


@pytest.mark.django_db
def test_opted_out_program_does_not_resolve_for_an_agent(minter: Any) -> None:
    program = Program.objects.create(name="Prog5308")
    ProgramMembership.objects.create(program=program, user=minter, role=Role.OWNER)
    client = _client([SCOPE_MCP_READ], owner=minter)
    url = f"/api/v1/resolve/?kind=program&ref={program.pk}"
    assert client.get(url).status_code == 200
    program.mcp_enabled = False
    program.save()
    assert client.get(url).status_code == 404


@pytest.mark.django_db
@pytest.mark.parametrize(("kind", "key"), [("project", "OPT5308"), ("program", "opt-5308")])
def test_object_id_of_an_opted_out_object_is_ignored_for_an_agent(
    project: Project, minter: Any, kind: str, key: str
) -> None:
    obj: Project | Program = project
    if kind == "program":
        obj = Program.objects.create(name="Prog5308")
        ProgramMembership.objects.create(program=obj, user=minter, role=Role.OWNER)
    obj.code = key
    obj.save()
    client = _client([SCOPE_MCP_READ], owner=minter)
    url = f"/api/v1/keys/?kind={kind}&key={key}&object_id={obj.pk}"
    # Readable: the object's own key is available to it.
    assert client.get(url).data["available"] is True
    obj.mcp_enabled = False
    obj.save()
    assert client.get(url).data["reason"] == "taken"


@pytest.mark.django_db
def test_workspace_mcp_switch_refuses_agent_token(project: Project, minter: Any) -> None:
    client = _client([SCOPE_MCP_READ], project=project, created_by=minter)
    workspace = Workspace.load()
    workspace.mcp_enabled = False
    workspace.save()
    assert _statuses(client, project) == [403, 403]


@pytest.mark.django_db
def test_webhooks_manage_token_is_401(project: Project, minter: Any) -> None:
    client = _client([SCOPE_WEBHOOKS_MANAGE], project=project, created_by=minter)
    assert _statuses(client, project) == [401, 401]
