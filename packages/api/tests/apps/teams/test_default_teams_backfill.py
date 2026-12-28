"""teams 0004 re-runs ``create_default_teams`` for installs the squash never reached (#4320).

The ``teams`` app has no unsquashed released history (0001_initial and
0002_default_teams both first shipped already combined into
0001_squashed_0002_default_teams, v0.3.0-alpha.1). An install upgrading from before
teams existed applies *only* the squash for this app, against real pre-existing
``Project``/``ProjectMembership`` rows — so until the squash itself carried the
restored data step, the default-team backfill never ran for that population and
never will on its own. ``teams/migrations/0004_backfill_default_teams_on_upgrade.py``
closes that gap directly, as a non-elidable migration every install (fresh or
upgrading, healed or not) now applies.

These tests exercise the real ``create_default_teams`` callable, resolved through
Django's migration loader (never imported by module name, CLAUDE.md migration
rule 3) and invoked against the live app registry — the same shape
``test_matrix_cleanup_upgrade.py`` uses to test a migration's data step without
asserting on migration *file names*.

What this proves, precisely: that migration 0004's ``RunPython`` step exists in
the migration graph and is exercised, and that removing the step (or the
migration) breaks this test — which is this file's real value, since it is the
one thing standing between a future edit and silently dropping the backfill
again. It does **not** prove the callable has, via 0004's own declared
dependencies, the frozen historical model fields it reads available at that
point in the graph — these tests call ``create_default_teams`` against the
current global app registry (``django.apps.apps``), not the historical model
state Django's own migration executor would freeze and pass a real
``RunPython`` at that position.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.apps import apps as global_apps
from django.contrib.auth import get_user_model
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.operations import RunPython

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Project
from trueppm_api.apps.teams.models import Team, TeamMembership

User = get_user_model()
_BACKFILL = ("teams", "0004_backfill_default_teams_on_upgrade")


def _resolve_create_default_teams() -> Any:
    loader = MigrationLoader(None, ignore_no_migrations=True)
    migration = loader.disk_migrations[_BACKFILL]
    for op in migration.operations:
        if isinstance(op, RunPython) and not op.code.__qualname__.endswith("noop"):
            return op.code
    raise AssertionError("teams 0004 no longer carries a create_default_teams RunPython op")


@pytest.mark.django_db
def test_backfill_creates_default_team_on_an_upgraded_install_with_none() -> None:
    """Simulates a database whose teams app went straight to the squash with no healing.

    Real pre-existing Project + ProjectMembership rows, no Team at all — the
    population the squash restoration alone cannot reach because it is only
    applied once, and already was for this hypothetical install.
    """
    project = Project.objects.create(name="Proj", start_date=date(2026, 1, 1))
    owner = User.objects.create_user(username="owner", password="pw")
    member = User.objects.create_user(username="member", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)

    assert not Team.objects.filter(project=project).exists()

    create_default_teams = _resolve_create_default_teams()
    create_default_teams(global_apps, None)

    team = Team.objects.get(project=project, is_default=True, is_deleted=False)
    assert TeamMembership.objects.filter(team=team, user=owner, role="admin").exists()
    assert TeamMembership.objects.filter(team=team, user=member, role="member").exists()


@pytest.mark.django_db
def test_backfill_is_a_noop_when_a_default_team_already_exists() -> None:
    """Fresh installs (squash already created the team) and healed installs alike.

    Re-running must not create a second default team or duplicate memberships —
    the idempotency ``create_default_teams``'s own docstring promises.
    """
    project = Project.objects.create(name="Proj", start_date=date(2026, 1, 1))
    owner = User.objects.create_user(username="owner", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    team = Team.objects.create(
        project=project,
        name="Default Team",
        short_id="T01",
        is_default=True,
        server_version=1,
    )
    TeamMembership.objects.create(team=team, user=owner, role="admin", server_version=1)

    create_default_teams = _resolve_create_default_teams()
    create_default_teams(global_apps, None)

    assert Team.objects.filter(project=project, is_deleted=False).count() == 1
    assert TeamMembership.objects.filter(team=team, is_deleted=False).count() == 1


@pytest.mark.django_db
def test_backfill_rows_role_mapping_exclusions_and_rerun() -> None:
    """The exact rows the set-based insert writes, and that a re-run adds none (#1014)."""
    live = Project.objects.create(name="Live", start_date=date(2026, 1, 1))
    empty = Project.objects.create(name="Empty", start_date=date(2026, 1, 1))
    trashed = Project.objects.create(name="Trashed", start_date=date(2026, 1, 1))
    owner, admin, scheduler, gone, other = (
        User.objects.create_user(username=name, password="pw")
        for name in ("owner", "admin", "scheduler", "gone", "other")
    )
    for user, role in ((owner, Role.OWNER), (admin, Role.ADMIN), (scheduler, Role.SCHEDULER)):
        ProjectMembership.objects.create(project=live, user=user, role=role)
    ProjectMembership.objects.create(project=live, user=gone, role=Role.MEMBER, is_deleted=True)
    ProjectMembership.objects.create(project=trashed, user=other, role=Role.OWNER)
    Project.objects.filter(pk=trashed.pk).update(is_deleted=True)
    # The membership signals already mirrored these rows; start from no teams.
    TeamMembership.objects.all().delete()
    Team.objects.all().delete()

    def snapshot() -> tuple[set[tuple[Any, ...]], set[tuple[Any, ...]]]:
        teams = Team.objects.values_list(
            "pk", "project_id", "name", "short_id", "is_default", "server_version", "sync_seq"
        )
        members = TeamMembership.objects.values_list(
            "pk",
            "team__project_id",
            "user_id",
            "role",
            "is_scrum_master",
            "is_product_owner",
            "server_version",
            "sync_seq",
        )
        return set(teams), set(members)

    create_default_teams = _resolve_create_default_teams()
    create_default_teams(global_apps, None)
    teams, members = snapshot()

    assert {row[1:] for row in teams} == {
        (project.pk, "Default Team", "T01", True, 1, 0) for project in (live, empty)
    }
    assert {row[1:] for row in members} == {
        (live.pk, owner.pk, "admin", False, False, 1, 0),
        (live.pk, admin.pk, "admin", False, False, 1, 0),
        (live.pk, scheduler.pk, "member", False, False, 1, 0),
    }

    create_default_teams(global_apps, None)
    assert snapshot() == (teams, members)


@pytest.mark.django_db
def test_backfill_statement_count_does_not_grow_with_rows(
    django_assert_num_queries: Any,
) -> None:
    """Two reads of the source rows, two inserts, one team read-back (#1014)."""
    users = [User.objects.create_user(username=f"u{i}", password="pw") for i in range(3)]
    for i in range(3):
        project = Project.objects.create(name=f"P{i}", start_date=date(2026, 1, 1))
        for user in users:
            ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    TeamMembership.objects.all().delete()
    Team.objects.all().delete()

    create_default_teams = _resolve_create_default_teams()
    with django_assert_num_queries(5):
        create_default_teams(global_apps, None)

    assert TeamMembership.objects.count() == 9
