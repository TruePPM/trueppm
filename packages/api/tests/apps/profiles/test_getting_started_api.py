"""Tests for GET /api/v1/auth/me/getting-started/ — the checklist's facts (#1413)."""

from __future__ import annotations

from datetime import date, timedelta

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Program, Project, Task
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
        "commitment_set": False,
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
def test_commitment_set_follows_the_rule_the_health_band_uses() -> None:
    user = User.objects.create_user(username="gs_commit", password="pw")
    project = _project("P", user)
    assert _client(user).get(URL).data["commitment_set"] is False

    program = Program.objects.create(name="Prog", target_date=date(2026, 6, 1))
    project.program = program
    project.save(update_fields=["program"])
    assert _client(user).get(URL).data["commitment_set"] is True

    program.target_date = None
    program.save(update_fields=["target_date"])
    assert _client(user).get(URL).data["commitment_set"] is False
    project.commitment_date = date(2026, 6, 1)
    project.save(update_fields=["commitment_date"])
    assert _client(user).get(URL).data["commitment_set"] is True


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


def _revoke(project: Project, user: object) -> None:
    """Revoke access the way the product does: soft-delete the membership row."""
    ProjectMembership.objects.filter(project=project, user=user).update(is_deleted=True)


@pytest.mark.django_db
def test_revoked_membership_is_not_counted() -> None:
    """Revoking access soft-deletes the row; the checklist must not still see it."""
    user = User.objects.create_user(username="gs_revoked", password="pw")
    project = _project("Revoked", user)
    Task.objects.create(project=project, name="A", duration=1)
    _revoke(project, user)
    assert _client(user).get(URL).data == {
        "project_count": 0,
        "teammate_invited": False,
        "schedule_project_id": None,
        "schedule_has_items": False,
        "schedule_has_dependencies": False,
        "commitment_set": False,
    }


@pytest.mark.django_db
def test_newest_project_skips_a_newer_revoked_membership() -> None:
    user = User.objects.create_user(username="gs_revoked_new", password="pw")
    live = _project("Live", user)
    revoked = _project("Revoked", user)
    ProjectMembership.objects.filter(project=live, user=user).update(
        joined_at=timezone.now() - timedelta(days=2)
    )
    ProjectMembership.objects.filter(project=revoked, user=user).update(
        joined_at=timezone.now() - timedelta(days=1)
    )
    _revoke(revoked, user)
    data = _client(user).get(URL).data
    assert data["project_count"] == 1
    assert data["schedule_project_id"] == str(live.pk)


@pytest.mark.django_db
def test_newest_project_tie_break_is_deterministic() -> None:
    """Two memberships joined at the same instant (a bulk add) pick the same project every time."""
    user = User.objects.create_user(username="gs_tie", password="pw")
    first = _project("Tie-A", user)
    second = _project("Tie-B", user)
    instant = timezone.now() - timedelta(hours=1)
    ProjectMembership.objects.filter(user=user).update(joined_at=instant)
    expected = str(max(first.pk, second.pk))
    for _ in range(3):
        assert _client(user).get(URL).data["schedule_project_id"] == expected


@pytest.mark.django_db
def test_dependency_written_in_bulk_is_seen() -> None:
    """Importers ``bulk_create`` edges; the probe filters the denormalized column they stamp."""
    user = User.objects.create_user(username="gs_bulk", password="pw")
    project = _project("Bulk", user)
    t1 = Task.objects.create(project=project, name="A", duration=1)
    t2 = Task.objects.create(project=project, name="B", duration=1)
    Dependency.objects.bulk_create([Dependency(predecessor=t1, successor=t2, dep_type="FS")])
    assert _client(user).get(URL).data["schedule_has_dependencies"] is True


@pytest.mark.django_db
def test_soft_deleted_dependency_does_not_count() -> None:
    user = User.objects.create_user(username="gs_dep_del", password="pw")
    project = _project("DepDel", user)
    t1 = Task.objects.create(project=project, name="A", duration=1)
    t2 = Task.objects.create(project=project, name="B", duration=1)
    dep = Dependency.objects.create(predecessor=t1, successor=t2, dep_type="FS")
    Dependency.objects.filter(pk=dep.pk).update(is_deleted=True)
    data = _client(user).get(URL).data
    assert (data["schedule_has_items"], data["schedule_has_dependencies"]) == (True, False)


@pytest.mark.django_db
def test_another_active_member_counts_as_a_teammate() -> None:
    admin = User.objects.create_user(username="gs_admin", password="pw")
    _ws_member(admin, WorkspaceRole.ADMIN)
    assert _client(admin).get(URL).data["teammate_invited"] is False
    _ws_member(User.objects.create_user(username="gs_mate", password="pw"))
    assert _client(admin).get(URL).data["teammate_invited"] is True


@pytest.mark.django_db
def test_removed_member_is_not_a_teammate() -> None:
    """A soft-deleted (removed) membership is not someone the admin invited in."""
    admin = User.objects.create_user(username="gs_rm_admin", password="pw")
    _ws_member(admin, WorkspaceRole.ADMIN)
    gone = _ws_member(User.objects.create_user(username="gs_rm_gone", password="pw"))
    WorkspaceMembership.objects.filter(pk=gone.pk).update(is_deleted=True)
    assert _client(admin).get(URL).data["teammate_invited"] is False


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
def test_pending_invite_ignores_a_soft_deleted_admin_membership() -> None:
    """The role comes from the shared resolver, which skips a removed row."""
    admin = User.objects.create_user(username="gs_inv_removed", password="pw")
    row = _ws_member(admin, WorkspaceRole.ADMIN)
    _pending_invite(admin)
    WorkspaceMembership.objects.filter(pk=row.pk).update(is_deleted=True)
    assert _client(admin).get(URL).data["teammate_invited"] is False


@pytest.mark.django_db
def test_pending_invite_counts_for_a_superuser_with_no_membership_row() -> None:
    """A bootstrap superuser is the implicit workspace OWNER, as everywhere else."""
    root = User.objects.create_superuser(username="gs_inv_root", password="pw")
    assert not WorkspaceMembership.objects.filter(user=root).exists()
    _pending_invite(root)
    assert _client(root).get(URL).data["teammate_invited"] is True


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


@pytest.mark.django_db
def test_query_count_does_not_grow_with_tasks() -> None:
    """Many tasks and no links (the common state) cost the same as one task."""
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    user = User.objects.create_user(username="gs_q_tasks", password="pw")
    _ws_member(user, WorkspaceRole.ADMIN)
    client = _client(user)
    project = _project("Tasks", user)
    Task.objects.create(project=project, name="T0", duration=1)

    def _cost() -> int:
        with CaptureQueriesContext(connection) as ctx:
            data = client.get(URL).data
        assert data["schedule_has_items"] is True
        assert data["schedule_has_dependencies"] is False
        return len(ctx.captured_queries)

    one = _cost()
    for i in range(1, 25):
        Task.objects.create(project=project, name=f"T{i}", duration=1)
    assert _cost() == one


@pytest.mark.django_db
def test_dismissed_column_keeps_a_database_default() -> None:
    """Rolling-update safety (migration rule 8): an old pod's INSERT omits the column.

    AddField drops the column default unless ``db_default`` is set, so an old pod
    creating a UserProfile mid-upgrade would hit NOT NULL. Assert the DB carries it.
    """
    from django.db import connection

    from trueppm_api.apps.profiles.models import UserProfile

    with connection.cursor() as cur:
        cur.execute(
            "SELECT column_default FROM information_schema.columns "
            "WHERE table_name = %s AND column_name = 'getting_started_dismissed'",
            [UserProfile._meta.db_table],
        )
        (default,) = cur.fetchone()
    assert default is not None
    assert default.lower() == "false"
