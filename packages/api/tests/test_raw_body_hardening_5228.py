"""Raw-body writes answer 400, never a 500 or a stringified value (#5228).

Each endpoint here reads ``request.data`` without a serializer, so the value reaches the
database as sent unless the handler checks it. The inventory of every such write is in
the MR for #5228.
"""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth.models import User
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Program, Project
from trueppm_api.core.request_body import require_text


@pytest.fixture
def owner(db: Any) -> User:
    return User.objects.create_user(username="raw-owner", password="pw")


@pytest.fixture
def client(owner: User) -> APIClient:
    api = APIClient()
    api.force_authenticate(user=owner)
    return api


@pytest.fixture
def project(owner: User) -> Project:
    project = Project.objects.create(name="Raw", start_date=datetime.date(2026, 1, 5))
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    return project


@pytest.fixture
def program(owner: User) -> Program:
    program = Program.objects.create(name="Raw program")
    ProgramMembership.objects.create(program=program, user=owner, role=Role.OWNER)
    return program


@pytest.mark.parametrize("bad", [[1], {"a": 1}])
def test_project_transfer_refuses_a_non_scalar_user_id(
    client: APIClient, project: Project, bad: object
) -> None:
    response = client.post(
        f"/api/v1/projects/{project.pk}/transfer/", {"new_owner_user_id": bad}, format="json"
    )
    assert response.status_code == 400


@pytest.mark.parametrize("field", ["new_owner_user_id", "new_lead_user_id"])
@pytest.mark.parametrize("bad", [[1], {"a": 1}])
def test_program_transfer_sponsorship_refuses_a_non_scalar_user_id(
    client: APIClient, program: Program, owner: User, field: str, bad: object
) -> None:
    body: dict[str, object] = {"new_owner_user_id": owner.pk}
    body[field] = bad
    response = client.post(
        f"/api/v1/programs/{program.pk}/transfer-sponsorship/", body, format="json"
    )
    assert response.status_code == 400


@pytest.mark.parametrize("bad", [["x"], {"a": 1}, 7, True])
def test_program_split_refuses_a_non_string_name(
    client: APIClient, program: Program, bad: object
) -> None:
    before = Program.objects.count()
    response = client.post(
        f"/api/v1/programs/{program.pk}/split/",
        {"splits": [{"name": bad, "project_ids": []}]},
        format="json",
    )
    # A truthy list persisted as "['x']" with a 201 before the type check.
    assert response.status_code == 400
    assert "name" in response.json()
    assert Program.objects.count() == before


def test_program_split_refuses_an_over_long_name(client: APIClient, program: Program) -> None:
    limit = Program._meta.get_field("name").max_length
    before = Program.objects.count()
    response = client.post(
        f"/api/v1/programs/{program.pk}/split/",
        {"splits": [{"name": "x" * (limit + 1), "project_ids": []}]},
        format="json",
    )
    assert response.status_code == 400
    assert "name" in response.json()
    assert Program.objects.count() == before


def test_program_split_accepts_a_name_at_the_limit(client: APIClient, program: Program) -> None:
    limit = Program._meta.get_field("name").max_length
    response = client.post(
        f"/api/v1/programs/{program.pk}/split/",
        {"splits": [{"name": "x" * limit, "project_ids": []}]},
        format="json",
    )
    assert response.status_code in (200, 201), response.content


@pytest.mark.parametrize("bad", ["x" * 300, ["a"], 5])
def test_require_text_refuses_what_the_column_cannot_hold(bad: object) -> None:
    from rest_framework.exceptions import ValidationError

    with pytest.raises(ValidationError) as exc:
        require_text(bad, "name", Program)
    assert "name" in exc.value.detail


def test_require_text_optional_none_and_strip() -> None:
    assert require_text(None, "name", Program, required=False) is None
    assert require_text("  ok ", "name", Program) == "ok"


@pytest.mark.parametrize("bad", ["", "   ", None])
def test_require_text_required_refuses_blank(bad: object) -> None:
    from rest_framework.exceptions import ValidationError

    with pytest.raises(ValidationError):
        require_text(bad, "name", Program)
