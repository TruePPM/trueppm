"""``lead_detail.email`` follows the #1727 roster rule on Project and Program (#5222)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project

User = get_user_model()
LEAD_EMAIL = "lead@example.com"


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _user(name: str, email: str = "") -> object:
    return User.objects.create_user(username=name, password="pw", email=email or f"{name}@x.io")


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Std")
    p = Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=cal)
    p.lead = _user("lead", LEAD_EMAIL)
    p.save()
    ProjectMembership.objects.create(project=p, user=p.lead, role=Role.MEMBER)
    return p


@pytest.fixture
def program(db: object) -> Program:
    pr = Program.objects.create(name="Prog")
    pr.lead = _user("plead", LEAD_EMAIL)
    pr.save()
    ProgramMembership.objects.create(program=pr, user=pr.lead, role=Role.MEMBER)
    return pr


def _project_lead(client: APIClient, project: Project) -> dict:
    resp = client.get(f"/api/v1/projects/{project.pk}/")
    assert resp.status_code == 200, resp.content
    assert LEAD_EMAIL not in resp.content.decode() or resp.data["lead_detail"]["email"]
    return resp.data["lead_detail"]


@pytest.mark.django_db
def test_project_viewer_gets_null_email(project: Project) -> None:
    viewer = _user("viewer")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    detail = _project_lead(_client(viewer), project)
    assert detail["username"] == "lead"
    assert detail["email"] is None


@pytest.mark.django_db
def test_project_member_gets_null_email(project: Project) -> None:
    m = _user("m")
    ProjectMembership.objects.create(project=project, user=m, role=Role.MEMBER)
    assert _project_lead(_client(m), project)["email"] is None


@pytest.mark.django_db
def test_project_admin_sees_email(project: Project) -> None:
    admin = _user("adm")
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    assert _project_lead(_client(admin), project)["email"] == LEAD_EMAIL


@pytest.mark.django_db
def test_project_lead_sees_own_email(project: Project) -> None:
    assert _project_lead(_client(project.lead), project)["email"] == LEAD_EMAIL


@pytest.mark.django_db
def test_project_list_viewer_gets_null_email(project: Project) -> None:
    viewer = _user("viewer")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    resp = _client(viewer).get("/api/v1/projects/")
    assert resp.status_code == 200
    assert LEAD_EMAIL not in resp.content.decode()


@pytest.mark.django_db
def test_program_viewer_gets_null_email(program: Program) -> None:
    viewer = _user("pv")
    ProgramMembership.objects.create(program=program, user=viewer, role=Role.VIEWER)
    resp = _client(viewer).get(f"/api/v1/programs/{program.pk}/")
    assert resp.status_code == 200, resp.content
    assert resp.data["lead_detail"]["username"] == "plead"
    assert resp.data["lead_detail"]["email"] is None
    assert LEAD_EMAIL not in resp.content.decode()


@pytest.mark.django_db
def test_program_admin_and_lead_see_email(program: Program) -> None:
    admin = _user("padm")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    for who in (admin, program.lead):
        resp = _client(who).get(f"/api/v1/programs/{program.pk}/")
        assert resp.data["lead_detail"]["email"] == LEAD_EMAIL
