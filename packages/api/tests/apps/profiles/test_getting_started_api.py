"""Tests for GET /api/v1/auth/me/getting-started/ — the checklist's facts (#1413)."""

from __future__ import annotations

from datetime import date, timedelta

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task
from trueppm_api.apps.workspace.models import (
    InviteStatus,
    Workspace,
    WorkspaceInvite,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()
URL = "/api/v1/auth/me/getting-started/"


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _project(name: str, member: object, role: int = Role.OWNER) -> Project:
    cal = Calendar.objects.create(name=f"Cal-{name}")
    project = Project.objects.create(name=name, start_date=date(2026, 1, 1), calendar=cal)
    ProjectMembership.objects.create(project=project, user=member, role=role)
    return project


def _ws_member(user: object, role: int = WorkspaceRole.MEMBER) -> WorkspaceMembership:
    return WorkspaceMembership.objects.create(workspace=Workspace.load(), user=user, role=role)


@pytest.mark.django_db
def test_unauthenticated_is_401() -> None:
    assert APIClient().get(URL).status_code == 401


@pytest.mark.django_db
def test_fresh_workspace_reports_nothing_done() -> None:
    user = User.objects.create_user(username="gs_fresh", password="pw")
    data = _client(user).get(URL).data
    assert data == {
        "project_count": 0,
        "teammate_invited": False,
        "schedule_project_id": None,
        "schedule_has_items": False,
        "schedule_has_dependencies": False,
    }


@pytest.mark.django_db
def test_schedule_facts_follow_the_newest_member_project() -> None:
    """Items without links is the compound "1 of 2" state; a link completes it."""
    user = User.objects.create_user(username="gs_sched", password="pw")
    _project("Older", user)
    newest = _project("Newest", user)
    data = _client(user).get(URL).data
    assert data["project_count"] == 2
    assert data["schedule_project_id"] == str(newest.pk)
    assert data["schedule_has_items"] is False

    t1 = Task.objects.create(project=newest, name="A", duration=1)
    t2 = Task.objects.create(project=newest, name="B", duration=1)
    data = _client(user).get(URL).data
    assert (data["schedule_has_items"], data["schedule_has_dependencies"]) == (True, False)

    Dependency.objects.create(predecessor=t1, successor=t2, dep_type="FS")
    data = _client(user).get(URL).data
    assert (data["schedule_has_items"], data["schedule_has_dependencies"]) == (True, True)


@pytest.mark.django_db
def test_projects_the_caller_is_not_a_member_of_are_not_counted() -> None:
    owner = User.objects.create_user(username="gs_owner", password="pw")
    outsider = User.objects.create_user(username="gs_out", password="pw")
    _project("Theirs", owner)
    data = _client(outsider).get(URL).data
    assert data["project_count"] == 0
    assert data["schedule_project_id"] is None


@pytest.mark.django_db
def test_archived_projects_are_not_counted() -> None:
    user = User.objects.create_user(username="gs_arch", password="pw")
    project = _project("Gone", user)
    Project.objects.filter(pk=project.pk).update(is_archived=True)
    assert _client(user).get(URL).data["project_count"] == 0


@pytest.mark.django_db
def test_another_active_member_counts_as_a_teammate() -> None:
    admin = User.objects.create_user(username="gs_admin", password="pw")
    _ws_member(admin, WorkspaceRole.ADMIN)
    assert _client(admin).get(URL).data["teammate_invited"] is False
    _ws_member(User.objects.create_user(username="gs_mate", password="pw"))
    assert _client(admin).get(URL).data["teammate_invited"] is True


def _pending_invite(admin: object) -> None:
    WorkspaceInvite.objects.create(
        workspace=Workspace.load(),
        email="new@example.com",
        token_hash="h" * 64,
        invited_by=admin,
        status=InviteStatus.PENDING,
        expires_at=timezone.now() + timedelta(days=7),
    )


@pytest.mark.django_db
def test_pending_invite_counts_for_an_admin_only() -> None:
    """Invites are ADMIN+-readable (#1724): a member learns nothing about them here."""
    admin = User.objects.create_user(username="gs_inv_admin", password="pw")
    member = User.objects.create_user(username="gs_inv_member", password="pw")
    _ws_member(admin, WorkspaceRole.ADMIN)
    _pending_invite(admin)
    assert _client(admin).get(URL).data["teammate_invited"] is True
    # The member does see the admin as an active teammate, which is membership
    # they could already see; drop that to isolate the invite fact.
    WorkspaceMembership.objects.filter(user=admin).update(status="deactivated")
    _ws_member(member)
    assert _client(member).get(URL).data["teammate_invited"] is False


@pytest.mark.django_db
def test_query_count_does_not_grow_with_projects() -> None:
    """Every fact is an aggregate (count / exists), so the cost is constant."""
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    user = User.objects.create_user(username="gs_q", password="pw")
    _ws_member(user, WorkspaceRole.ADMIN)
    client = _client(user)

    def _cost() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert client.get(URL).status_code == 200
        return len(ctx.captured_queries)

    project = _project("P0", user)
    Task.objects.create(project=project, name="A", duration=1)
    one = _cost()
    for i in range(1, 6):
        project = _project(f"P{i}", user)
        Task.objects.create(project=project, name="A", duration=1)
    assert _cost() == one
