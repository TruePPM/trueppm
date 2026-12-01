"""Requests the nightly ``api:fuzz`` answered with a 500 or an off-schema body (#5093)."""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth.models import User
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.calendar_settings import _program_of
from trueppm_api.apps.projects.models import Program, Project, Sprint
from trueppm_api.core.dateparse import parse_date, parse_datetime


@pytest.fixture
def owner(db: Any) -> User:
    return User.objects.create_user(username="fuzz-owner", password="pw")


@pytest.fixture
def client(owner: User) -> APIClient:
    api = APIClient()
    api.force_authenticate(user=owner)
    return api


@pytest.fixture
def project(owner: User) -> Project:
    project = Project.objects.create(name="Fuzz", start_date=datetime.date(2026, 1, 5))
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    return project


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=datetime.date(2026, 1, 5),
        finish_date=datetime.date(2026, 1, 16),
    )


@pytest.mark.parametrize("value", ["2024-13-01", "2024-02-30T00:00:00Z", "nonsense", ""])
def test_parsers_return_none_rather_than_raising(value: str) -> None:
    assert parse_date(value) is None
    assert parse_datetime(value) is None


@pytest.mark.parametrize("param", ["since", "until"])
def test_forecast_snapshots_ignores_an_impossible_date(
    client: APIClient, project: Project, param: str
) -> None:
    response = client.get(f"/api/v1/projects/{project.pk}/forecast-snapshots/?{param}=2024-13-01")
    assert response.status_code == 200


@pytest.mark.parametrize(
    "body",
    [
        {"text": "ok", "color": "\u0000"},
        {"text": "a\u0000b"},
        {"text": "ok", "color": "x" * 17},
    ],
)
def test_retro_sticky_refuses_unstorable_text(
    client: APIClient, sprint: Sprint, body: dict[str, str]
) -> None:
    response = client.post(f"/api/v1/sprints/{sprint.pk}/retro-board/", body, format="json")
    assert response.status_code == 400


@pytest.mark.parametrize("sample", [[], {}, 7, None])
def test_load_sample_refuses_a_non_string_key(client: APIClient, sample: object) -> None:
    response = client.post("/api/v1/programs/load-sample/", {"sample": sample}, format="json")
    assert response.status_code == 400
    assert "detail" in response.json()


def test_calendar_resolution_survives_a_concurrently_deleted_program(project: Project) -> None:
    program = Program.objects.create(name="Gone")
    project.program = program
    project.save()
    stale = Project.objects.get(pk=project.pk)  # program_id set, relation not loaded
    Project.objects.filter(pk=project.pk).update(program=None)
    Program.objects.filter(pk=program.pk).delete()

    assert _program_of(stale) is None


def test_remove_sample_refusal_body(client: APIClient, owner: User) -> None:
    program = Program.objects.create(name="Real work")
    ProgramMembership.objects.create(program=program, user=owner, role=Role.OWNER)

    response = client.post(f"/api/v1/programs/{program.pk}/remove-sample/")

    assert response.status_code == 400
    assert response.json() == {"detail": "This program is not sample data."}
