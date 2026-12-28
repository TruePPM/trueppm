"""What a project row may say and link about its program (ADR-1740, #558)."""

from __future__ import annotations

import datetime as dt

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project, Visibility

User = get_user_model()


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def member(db):
    return User.objects.create_user(username="priya", password="pw")


@pytest.fixture
def program(db):
    return Program.objects.create(name="Atlas", visibility=Visibility.PRIVATE)


def _project(name: str, program: Program | None, **kwargs: object) -> Project:
    calendar = Calendar.objects.create(name=name)
    return Project.objects.create(
        name=name, start_date=dt.date(2026, 1, 1), calendar=calendar, program=program, **kwargs
    )


def _affordance(user: object, project: Project) -> tuple[object, object]:
    """``(program_name, can_open_program)``, asserting list and detail agree."""
    c = _client(user)
    detail = c.get(f"/api/v1/projects/{project.pk}/").data
    row = next(r for r in c.get("/api/v1/projects/").data["results"] if r["id"] == str(project.pk))
    pair = (row["program_name"], row["can_open_program"])
    assert pair == (detail["program_name"], detail["can_open_program"])
    return pair


@pytest.mark.django_db
def test_project_member_outside_the_program_sees_the_name_but_cannot_open_it(member, program):
    project = _project("P", program)
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)
    assert _affordance(member, project) == ("Atlas", False)
    # The fact is true: the page it would have linked refuses them.
    assert _client(member).get(f"/api/v1/programs/{program.pk}/").status_code == 404


@pytest.mark.django_db
def test_program_member_can_open_it_until_the_membership_is_removed(member, program):
    project = _project("P", program)
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)
    membership = ProgramMembership.objects.create(program=program, user=member, role=Role.VIEWER)
    assert _affordance(member, project) == ("Atlas", True)
    assert _client(member).get(f"/api/v1/programs/{program.pk}/rollup/").status_code == 200

    ProgramMembership.objects.filter(pk=membership.pk).update(is_deleted=True)
    assert _affordance(member, project) == ("Atlas", False)


@pytest.mark.django_db
def test_a_workspace_program_is_named_but_not_openable_without_membership(member, program):
    """Its record is readable (ADR-1434); the pages under it refuse a non-member."""
    Program.objects.filter(pk=program.pk).update(visibility=Visibility.WORKSPACE)
    project = _project("P", program)
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)
    assert _affordance(member, project) == ("Atlas", False)
    assert _client(member).get(f"/api/v1/programs/{program.pk}/rollup/").status_code in (403, 404)


@pytest.mark.django_db
def test_a_private_programs_name_is_withheld_from_a_workspace_only_reader(member, program):
    project = _project("P", program, visibility=Visibility.WORKSPACE)
    assert _affordance(member, project) == (None, False)


@pytest.mark.django_db
def test_standalone_project_has_neither(member):
    project = _project("P", None)
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)
    assert _affordance(member, project) == (None, False)


@pytest.mark.django_db
def test_create_response_answers_without_the_list_annotation(member, program):
    ProgramMembership.objects.create(program=program, user=member, role=Role.ADMIN)
    calendar = Calendar.objects.create(name="c")
    resp = _client(member).post(
        "/api/v1/projects/",
        {
            "name": "New",
            "start_date": "2026-01-01",
            "calendar": str(calendar.pk),
            "program": str(program.pk),
        },
        format="json",
    )
    assert resp.status_code == 201, resp.data
    assert (resp.data["program_name"], resp.data["can_open_program"]) == ("Atlas", True)


@pytest.mark.django_db
def test_list_query_count_does_not_grow_with_programs(member):
    def add(n: int) -> None:
        for i in range(n):
            project = _project(f"P{n}-{i}", Program.objects.create(name=f"G{n}-{i}"))
            ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)

    def count() -> int:
        with CaptureQueriesContext(
            connection,
        ) as ctx:
            assert _client(member).get("/api/v1/projects/").status_code == 200
        return len(ctx)

    add(2)
    count()  # warm per-process caches
    few = count()
    add(6)
    assert count() == few
