"""Requests the nightly ``api:fuzz`` answered with a 500 or an off-schema body (#5093)."""

from __future__ import annotations

import datetime
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any, cast

import pytest
from django.contrib.auth.models import User
from django.db import DataError
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.profiles.serializers import RecentProjectSerializer
from trueppm_api.apps.profiles.views import _pinned_item
from trueppm_api.apps.projects import (
    attachment_policy,
    calendar_settings,
    estimation_scale,
    iteration_label,
    mcp_settings,
    methodology,
    near_critical_threshold,
    sharing_settings,
    sprint_picker_settings,
    task_duration_settings,
)
from trueppm_api.apps.projects.asset_feed import _project_ref
from trueppm_api.apps.projects.models import (
    Program,
    Project,
    RetroBoardItem,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.program_access import program_of
from trueppm_api.apps.projects.serializers import (
    MeWorkTaskSerializer,
    ProjectDetailSerializer,
    ProjectSerializer,
)
from trueppm_api.apps.scheduling import forecast_history_settings
from trueppm_api.core.dateparse import parse_date, parse_datetime
from trueppm_api.core.exception_handlers import trueppm_exception_handler

NUL_BODY = {
    "detail": "Text values must not contain NUL (0x00) characters.",
    "code": "nul_byte",
}
SURROGATE_BODY = {
    "detail": "Text values must not contain unpaired surrogate characters.",
    "code": "unpaired_surrogate",
}


def _assert_declared_400(body: object, path: str, method: str) -> None:
    """Validate a live refusal against the 400 schema the API contract declares."""
    import json
    from pathlib import Path

    import jsonschema

    schema = json.loads((Path(__file__).parents[3] / "docs" / "api" / "openapi.json").read_text())
    declared = schema["paths"][path][method]["responses"]["400"]["content"]["application/json"][
        "schema"
    ]
    jsonschema.validate(body, {**declared, "components": schema["components"]})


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
        # A sticky write on any other state is refused before its body is read.
        state=SprintState.ACTIVE,
    )


def _board_url(sprint: Sprint) -> str:
    return f"/api/v1/sprints/{sprint.pk}/retro-board/"


def _sticky(client: APIClient, sprint: Sprint) -> str:
    body = {"column": "went_well", "text": "ok", "color": "x" * 16}
    response = client.post(_board_url(sprint), body, format="json")
    assert response.status_code == 201, response.content
    return str(response.json()["id"])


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


def test_retro_sticky_control_is_accepted(client: APIClient, sprint: Sprint) -> None:
    _sticky(client, sprint)


@pytest.mark.parametrize("field", ["text", "color"])
def test_retro_sticky_refuses_a_nul(client: APIClient, sprint: Sprint, field: str) -> None:
    body = {"column": "went_well", "text": "ok", field: "a\u0000b"}
    response = client.post(_board_url(sprint), body, format="json")
    assert response.status_code == 400
    assert response.json() == NUL_BODY


def test_retro_sticky_refuses_an_over_long_color(client: APIClient, sprint: Sprint) -> None:
    body = {"column": "went_well", "text": "ok", "color": "x" * 17}
    response = client.post(_board_url(sprint), body, format="json")
    assert response.status_code == 400
    assert "color" in response.json()


def test_retro_sticky_update_refuses_an_over_long_color(client: APIClient, sprint: Sprint) -> None:
    item = _sticky(client, sprint)
    response = client.patch(f"/api/v1/retro-items/{item}/", {"color": "x" * 17}, format="json")
    assert response.status_code == 400
    assert "color" in response.json()
    assert RetroBoardItem.objects.get(pk=item).color == "x" * 16


def test_retro_sticky_refuses_a_lone_surrogate(client: APIClient, sprint: Sprint) -> None:
    # Raw body: the test client cannot encode a surrogate, but JSON can escape one.
    response = client.post(
        _board_url(sprint),
        data=b'{"column": "went_well", "text": "\\ud800"}',
        content_type="application/json",
    )
    assert response.status_code == 400
    assert response.json() == SURROGATE_BODY
    _assert_declared_400(response.json(), "/api/v1/sprints/{id}/retro-board/", "post")


@pytest.fixture
def story(project: Project) -> Task:
    return Task.objects.create(project=project, name="n" * 512, type="story")


@pytest.mark.parametrize("name", ["x" * 600, 7, ["a"], {"a": 1}])
def test_split_refuses_an_unstorable_name(client: APIClient, story: Task, name: object) -> None:
    response = client.post(f"/api/v1/tasks/{story.pk}/split/", {"name": name}, format="json")
    assert response.status_code == 400
    assert "name" in response.json()


@pytest.mark.parametrize("name", ["   ", "\t\n"])
def test_split_refuses_a_whitespace_only_name(
    client: APIClient, story: Task, project: Project, name: str
) -> None:
    before = Task.objects.filter(project=project).count()
    response = client.post(f"/api/v1/tasks/{story.pk}/split/", {"name": name}, format="json")
    assert response.status_code == 400
    assert "name" in response.json()
    assert Task.objects.filter(project=project).count() == before


@pytest.mark.parametrize("body", [{}, {"name": "y" * 512}])
def test_split_accepts_a_name_at_the_limit(
    client: APIClient, story: Task, body: dict[str, str]
) -> None:
    # With no name, the default built from a parent at the limit must still fit.
    response = client.post(f"/api/v1/tasks/{story.pk}/split/", body, format="json")
    assert response.status_code == 201, response.content
    assert len(response.json()["name"]) == 512


def test_handler_leaves_an_unrelated_data_error_unhandled() -> None:
    exc = DataError("value too long for type character varying(16)")
    assert trueppm_exception_handler(exc, {}) is None


def test_handler_answers_a_nul_data_error_with_400() -> None:
    exc = DataError("PostgreSQL text fields cannot contain NUL (0x00) bytes")
    response = trueppm_exception_handler(exc, {})
    assert response is not None
    assert response.status_code == 400
    assert response.data is not None
    assert str(response.data["detail"]) == NUL_BODY["detail"]


@pytest.mark.parametrize("sample", [[], {}, 7, None])
def test_load_sample_refuses_a_non_string_key(client: APIClient, sample: object) -> None:
    response = client.post("/api/v1/programs/load-sample/", {"sample": sample}, format="json")
    assert response.status_code == 400
    assert "detail" in response.json()


def _inheriting_methodology(project: Project) -> object:
    project.methodology = ""  # an own value would return before the program is read
    return methodology.resolve_effective_methodology(project)


def _me_work_field(field: str) -> Callable[[Project], object]:
    def read(project: Project) -> object:
        method = getattr(MeWorkTaskSerializer(), f"get_{field}")
        return method(SimpleNamespace(project=project))

    return read


PROGRAM_READERS: dict[str, Callable[[Project], object]] = {
    "accessor": program_of,
    "calendar": calendar_settings.resolve_effective_base_calendar,
    "estimation_scale": estimation_scale.resolve_effective_estimation_scale,
    "sprint_picker": sprint_picker_settings.resolve_effective_sprint_picker_ready_only,
    "near_critical": near_critical_threshold.resolve_effective_near_critical_threshold,
    "iteration_label": iteration_label.resolve_effective_iteration_label,
    "attachments_enabled": attachment_policy.resolve_attachments_enabled,
    "attachment_types": attachment_policy.resolve_effective_attachment_types,
    "mcp": mcp_settings.resolve_mcp_enabled,
    "methodology": _inheriting_methodology,
    "methodology_inherited": methodology.resolve_inherited_methodology,
    "serializer_iteration_label": lambda p: ProjectSerializer().get_inherited_iteration_label(p),
    "me_work_program_name": _me_work_field("program_name"),
    "me_work_program_color": _me_work_field("program_color"),
    "task_duration": task_duration_settings.resolve_inherited_duration_policy,
    "sharing": lambda p: sharing_settings.resolve_inherited_sharing(p, "public_sharing"),
    "forecast_history": lambda p: forecast_history_settings.resolve_inherited_mc_history(
        p, "mc_history_enabled"
    ),
    "recent_project_program_name": lambda p: RecentProjectSerializer().get_program_name(
        SimpleNamespace(project=p)
    ),
    "pinned_project": lambda p: _pinned_item(
        cast(Any, SimpleNamespace(project=p, program=None, pinned_at=None, position=None))
    ),
    # The class-level guard: every program read the project payload makes, including
    # resolvers no entry above names.
    "project_serializer": lambda p: ProjectSerializer(p).data,
    "project_detail_program": lambda p: ProjectDetailSerializer().get_program_detail(p),
    "asset_feed_project_ref": lambda p: _project_ref(SimpleNamespace(project=p)),
}


@pytest.mark.parametrize("reader", PROGRAM_READERS.values(), ids=PROGRAM_READERS.keys())
def test_program_reads_survive_a_concurrently_deleted_program(
    project: Project, reader: Callable[[Project], object]
) -> None:
    program = Program.objects.create(name="Gone")
    project.program = program
    project.save()
    stale = Project.objects.get(pk=project.pk)  # program_id set, relation not loaded
    Project.objects.filter(pk=project.pk).update(program=None)
    Program.objects.filter(pk=program.pk).delete()
    assert stale.program_id == program.pk

    reader(stale)  # must not raise Program.DoesNotExist


def test_remove_sample_refusal_body(client: APIClient, owner: User) -> None:
    program = Program.objects.create(name="Real work")
    ProgramMembership.objects.create(program=program, user=owner, role=Role.OWNER)

    response = client.post(f"/api/v1/programs/{program.pk}/remove-sample/")

    assert response.status_code == 400
    assert response.json() == {"detail": "This program is not sample data."}
