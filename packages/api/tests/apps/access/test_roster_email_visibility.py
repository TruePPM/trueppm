"""Roster ``user_detail.email`` visibility (#1727).

The address is returned only to the member themself, to a stored workspace Admin,
and to an Admin of that roster's own container. Everyone else gets ``null``.
"""

from __future__ import annotations

from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Program, Project
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

pytestmark = pytest.mark.django_db

User = get_user_model()


def _user(name: str) -> Any:
    return User.objects.create_user(username=name, email=f"{name}@example.test", password="pw")


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _rows(response: Any) -> list[dict[str, Any]]:
    assert response.status_code == 200, response.content
    body = response.json()
    return body["results"] if isinstance(body, dict) else body


def _emails(response: Any) -> dict[str, str | None]:
    return {r["user_detail"]["username"]: r["user_detail"]["email"] for r in _rows(response)}


@pytest.fixture
def people() -> dict[str, Any]:
    names = ("target", "viewer", "member", "scheduler", "admin", "ws_admin", "selfmade")
    return {name: _user(name) for name in names}


ROLES = {
    "target": Role.MEMBER,
    "viewer": Role.VIEWER,
    "member": Role.MEMBER,
    "scheduler": Role.SCHEDULER,
    "admin": Role.ADMIN,
    "ws_admin": Role.VIEWER,
    "selfmade": Role.VIEWER,
}


def _workspace_roles(people: dict[str, Any]) -> None:
    for name, user in people.items():
        WorkspaceMembership.objects.update_or_create(
            workspace=Workspace.load(),
            user=user,
            defaults={"role": WorkspaceRole.ADMIN if name == "ws_admin" else WorkspaceRole.MEMBER},
        )


@pytest.fixture
def project(people: dict[str, Any]) -> Project:
    from datetime import date

    _workspace_roles(people)
    project = Project.objects.create(name="P", start_date=date(2026, 1, 5))
    for name, role in ROLES.items():
        ProjectMembership.objects.create(project=project, user=people[name], role=role)
    # Owner of an unrelated project: satisfies IsOrgAdmin, which must NOT unlock email.
    other = Project.objects.create(name="Mine", start_date=date(2026, 1, 5))
    ProjectMembership.objects.create(project=other, user=people["selfmade"], role=Role.OWNER)
    return project


@pytest.fixture
def program(people: dict[str, Any]) -> Program:
    _workspace_roles(people)
    program = Program.objects.create(name="Prog")
    for name, role in ROLES.items():
        ProgramMembership.objects.create(program=program, user=people[name], role=role)
    return program


@pytest.mark.parametrize("container", ["project", "program"])
@pytest.mark.parametrize("caller", ["viewer", "member", "scheduler", "selfmade"])
def test_below_admin_sees_only_their_own_email(
    request: pytest.FixtureRequest, people: dict[str, Any], container: str, caller: str
) -> None:
    obj = request.getfixturevalue(container)
    emails = _emails(_client(people[caller]).get(f"/api/v1/{container}s/{obj.pk}/members/"))
    assert emails.pop(caller) == f"{caller}@example.test"
    assert set(emails.values()) == {None}


@pytest.mark.parametrize("container", ["project", "program"])
@pytest.mark.parametrize("caller", ["admin", "ws_admin"])
def test_roster_admin_and_workspace_admin_see_every_email(
    request: pytest.FixtureRequest, people: dict[str, Any], container: str, caller: str
) -> None:
    obj = request.getfixturevalue(container)
    emails = _emails(_client(people[caller]).get(f"/api/v1/{container}s/{obj.pk}/members/"))
    assert emails == {name: f"{name}@example.test" for name in ROLES}


@pytest.mark.parametrize("container", ["project", "program"])
def test_retrieve_is_gated_like_list(
    request: pytest.FixtureRequest, people: dict[str, Any], container: str
) -> None:
    obj = request.getfixturevalue(container)
    base = f"/api/v1/{container}s/{obj.pk}/members/"
    row = next(
        r
        for r in _rows(_client(people["admin"]).get(base))
        if r["user_detail"]["username"] == "target"
    )
    for caller, expected in (("viewer", None), ("admin", "target@example.test")):
        response = _client(people[caller]).get(f"{base}{row['id']}/")
        assert response.status_code == 200, response.content
        assert response.json()["user_detail"]["email"] == expected


def test_team_roster_email_is_self_team_admin_or_workspace_admin(
    people: dict[str, Any], project: Project
) -> None:
    team, _ = Team.objects.get_or_create(
        project=project, is_default=True, defaults={"name": "Delivery"}
    )
    for name in ("target", "viewer", "member", "ws_admin"):
        TeamMembership.objects.update_or_create(
            team=team,
            user=people[name],
            defaults={"role": TeamRole.ADMIN if name == "member" else TeamRole.MEMBER},
        )
    url = f"/api/v1/teams/{team.pk}/members/"

    viewer = _emails(_client(people["viewer"]).get(url))
    assert viewer["viewer"] == "viewer@example.test"
    assert viewer["target"] is None
    assert _emails(_client(people["member"]).get(url))["target"] == "target@example.test"
    assert _emails(_client(people["ws_admin"]).get(url))["target"] == "target@example.test"
