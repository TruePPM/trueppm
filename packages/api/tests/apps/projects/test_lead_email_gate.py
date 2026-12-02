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


def _workspace_admin(name: str) -> object:
    from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

    u = _user(name)
    ws = Workspace.objects.first() or Workspace.objects.create()
    WorkspaceMembership.objects.create(workspace=ws, user=u, role=WorkspaceRole.ADMIN)
    return u


@pytest.mark.django_db
def test_workspace_admin_by_stored_role_sees_project_and_program_lead_email(
    project: Project, program: Program
) -> None:
    ws_admin = _workspace_admin("wsadm")
    ProjectMembership.objects.create(project=project, user=ws_admin, role=Role.VIEWER)
    ProgramMembership.objects.create(program=program, user=ws_admin, role=Role.VIEWER)
    assert _project_lead(_client(ws_admin), project)["email"] == LEAD_EMAIL
    resp = _client(ws_admin).get(f"/api/v1/programs/{program.pk}/")
    assert resp.data["lead_detail"]["email"] == LEAD_EMAIL


@pytest.mark.django_db
def test_org_admin_self_grant_does_not_unlock_lead_email(project: Project) -> None:
    """Owning an unrelated project satisfies the self-grantable IsOrgAdmin (#3569)."""
    viewer = _user("selfgrant")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    other = Project.objects.create(
        name="Mine", start_date=date(2026, 4, 1), calendar=project.calendar
    )
    ProjectMembership.objects.create(project=other, user=viewer, role=Role.OWNER)
    assert _project_lead(_client(viewer), project)["email"] is None


@pytest.mark.django_db
def test_project_list_admin_sees_email_viewer_does_not(project: Project) -> None:
    """Positive control: the list test above would pass vacuously if lead_detail vanished."""
    admin = _user("ladm")
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    rows = _client(admin).get("/api/v1/projects/").data["results"]
    assert [r["lead_detail"]["email"] for r in rows] == [LEAD_EMAIL]


def _count_queries(client: APIClient, url: str) -> int:
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    with CaptureQueriesContext(connection) as ctx:
        assert client.get(url).status_code == 200
    return len(ctx)


@pytest.mark.django_db
def test_project_list_query_count_does_not_grow_with_rows(project: Project) -> None:
    viewer = _user("nplus")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    client = _client(viewer)
    client.get("/api/v1/projects/")  # warm one-time caches (content types, etc.)
    one = _count_queries(client, "/api/v1/projects/")
    for i in range(5):
        p = Project.objects.create(
            name=f"P{i}", start_date=date(2026, 4, 1), calendar=project.calendar
        )
        p.lead = project.lead
        p.save()
        ProjectMembership.objects.create(project=p, user=viewer, role=Role.VIEWER)
    assert _count_queries(client, "/api/v1/projects/") == one


@pytest.mark.django_db
def test_program_list_query_count_does_not_grow_with_rows(program: Program) -> None:
    viewer = _user("pnplus")
    ProgramMembership.objects.create(program=program, user=viewer, role=Role.VIEWER)
    client = _client(viewer)
    client.get("/api/v1/programs/")
    one = _count_queries(client, "/api/v1/programs/")
    for i in range(5):
        pr = Program.objects.create(name=f"Prog{i}", lead=program.lead)
        ProgramMembership.objects.create(program=pr, user=viewer, role=Role.VIEWER)
    assert _count_queries(client, "/api/v1/programs/") == one


@pytest.mark.django_db
def test_program_create_response_shows_lead_email_when_creator_is_the_lead() -> None:
    """The write responses build the serializer by hand; without the request in its
    context the lead's address came back null to the very Admin who made the call."""
    creator = _user("creator")
    resp = _client(creator).post(
        "/api/v1/programs/", {"name": "New", "lead": creator.pk}, format="json"
    )
    assert resp.status_code == 201, resp.content
    assert resp.data["lead_detail"]["email"] == creator.email


@pytest.mark.django_db
def test_program_write_response_shows_lead_email_to_a_non_lead_admin(program: Program) -> None:
    """The Admin branch, not the "self" rule. A create cannot exercise it (a new
    program can only start with its creator as lead), so use the update response."""
    admin = _user("padm2")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    resp = _client(admin).patch(
        f"/api/v1/programs/{program.pk}/", {"name": "Renamed"}, format="json"
    )
    assert resp.status_code == 200, resp.content
    assert resp.data["lead_detail"]["email"] == LEAD_EMAIL
