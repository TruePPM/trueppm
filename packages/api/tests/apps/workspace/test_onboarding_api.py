"""First-run onboarding state and API (ADR-1543, #1407)."""

from __future__ import annotations

import secrets
from datetime import date, timedelta
from io import StringIO
from typing import Any

import pytest
from django.apps import apps as django_apps
from django.contrib.auth import get_user_model
from django.db import connection
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.operations import RunPython
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_LEGACY_FULL, ApiToken, Program, Project
from trueppm_api.apps.workspace import services
from trueppm_api.apps.workspace.backfill import onboarding_state_for_existing_install
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()
URL = "/api/v1/workspace/onboarding/"
ME = "/api/v1/auth/me/"


def _user(name: str, role: int | None = None, **extra: Any) -> Any:
    user = User.objects.create_user(
        username=name, password="pw", email=f"{name}@example.com", **extra
    )
    if role is not None:
        WorkspaceMembership.objects.create(workspace=Workspace.load(), user=user, role=role)
    return user


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _bearer(owner: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="pat",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[SCOPE_LEGACY_FULL],
        expires_at=timezone.now() + timedelta(days=30),
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


@pytest.fixture
def owner(db: object) -> Any:
    return _user("ob_owner", WorkspaceRole.OWNER)


@pytest.fixture
def admin(db: object) -> Any:
    return _user("ob_admin", WorkspaceRole.ADMIN)


@pytest.mark.django_db
@pytest.mark.parametrize("role", [WorkspaceRole.OWNER, WorkspaceRole.ADMIN])
def test_admin_and_owner_can_read_and_write(role: int) -> None:
    user = _user("u", role)
    c = _client(user)
    assert c.get(URL).json() == {"state": "pending", "stage": "workspace", "completed_at": None}
    resp = c.patch(URL, {"stage": "first_project"}, format="json")
    assert resp.status_code == 200
    assert resp.json()["stage"] == "first_project"


@pytest.mark.django_db
def test_superuser_without_membership_is_implicit_owner() -> None:
    su = User.objects.create_superuser(username="root", password="pw", email="r@example.com")
    c = _client(su)
    assert c.get(URL).status_code == 200
    assert c.patch(URL, {"state": "dismissed"}, format="json").status_code == 200


@pytest.mark.django_db
@pytest.mark.parametrize("role", [WorkspaceRole.MEMBER, None])
def test_member_and_implicit_member_are_refused_on_every_method(role: int | None) -> None:
    # None: no WorkspaceMembership row, the implicit MEMBER every account resolves to.
    c = _client(_user("low", role))
    assert c.get(URL).status_code == 403
    assert c.patch(URL, {"state": "completed"}, format="json").status_code == 403
    assert Workspace.load().onboarding_state == "pending"


@pytest.mark.django_db
def test_anonymous_is_refused() -> None:
    c = APIClient()
    assert c.get(URL).status_code == 401
    assert c.patch(URL, {"state": "completed"}, format="json").status_code == 401


@pytest.mark.django_db
def test_token_write_is_refused_but_session_still_works(owner: Any) -> None:
    resp = _bearer(owner).patch(URL, {"state": "completed"}, format="json")
    assert resp.status_code == 403
    assert Workspace.load().onboarding_state == "pending"
    assert _client(owner).patch(URL, {"state": "completed"}, format="json").status_code == 200


@pytest.mark.django_db
def test_happy_path_through_the_stages(admin: Any) -> None:
    c = _client(admin)
    for stage in ("first_project", "invite"):
        assert c.patch(URL, {"stage": stage}, format="json").json()["stage"] == stage
    done = c.patch(URL, {"state": "completed"}, format="json").json()
    assert done["state"] == "completed"
    assert done["completed_at"] is not None
    ws = Workspace.load()
    assert ws.onboarding_state == "completed"
    assert (
        AuditEvent.objects.filter(
            event_type=AuditEventType.SETTINGS_CHANGED, target_label="Workspace onboarding"
        ).count()
        == 1
    )


@pytest.mark.django_db
def test_repeated_completion_is_idempotent_and_keeps_first_timestamp(admin: Any) -> None:
    c = _client(admin)
    first = c.patch(URL, {"state": "completed"}, format="json").json()
    second = c.patch(URL, {"state": "completed"}, format="json")
    assert second.status_code == 200
    assert second.json()["completed_at"] == first["completed_at"]
    assert AuditEvent.objects.filter(target_label="Workspace onboarding").count() == 1, (
        "a repeat must not audit a second completion"
    )


@pytest.mark.django_db
def test_nothing_leaves_completed(admin: Any) -> None:
    c = _client(admin)
    c.patch(URL, {"state": "completed"}, format="json")
    for body in ({"state": "pending"}, {"state": "dismissed"}, {"stage": "invite"}):
        resp = c.patch(URL, body, format="json")
        assert resp.status_code == 400
        assert resp.json()["code"] == "onboarding_completed"
    assert Workspace.load().onboarding_state == "completed"


@pytest.mark.django_db
def test_dismiss_and_resume_keep_the_stage(admin: Any) -> None:
    c = _client(admin)
    c.patch(URL, {"stage": "invite"}, format="json")
    assert c.patch(URL, {"state": "dismissed"}, format="json").json()["state"] == "dismissed"
    # A dismissed workspace cannot move stage until it is resumed.
    refused = c.patch(URL, {"stage": "workspace"}, format="json")
    assert refused.status_code == 400
    assert refused.json()["code"] == "onboarding_invalid_transition"
    # dismissed -> completed is not in the table.
    assert c.patch(URL, {"state": "completed"}, format="json").status_code == 400
    resumed = c.patch(URL, {"state": "pending"}, format="json").json()
    assert (resumed["state"], resumed["stage"]) == ("pending", "invite")


@pytest.mark.django_db
def test_resume_and_stage_in_one_body_applies_the_resume_first(admin: Any) -> None:
    c = _client(admin)
    c.patch(URL, {"state": "dismissed"}, format="json")
    resp = c.patch(URL, {"state": "pending", "stage": "invite"}, format="json")
    assert resp.status_code == 200
    assert (resp.json()["state"], resp.json()["stage"]) == ("pending", "invite")


@pytest.mark.django_db
def test_stage_then_leave_in_one_body_records_the_stage(admin: Any) -> None:
    c = _client(admin)
    resp = c.patch(URL, {"state": "dismissed", "stage": "invite"}, format="json")
    assert resp.status_code == 200
    assert (resp.json()["state"], resp.json()["stage"]) == ("dismissed", "invite")
    resp = c.patch(URL, {"state": "pending", "stage": "first_project"}, format="json")
    done = c.patch(URL, {"state": "completed", "stage": "invite"}, format="json")
    assert done.status_code == 200
    assert (done.json()["state"], done.json()["stage"]) == ("completed", "invite")


@pytest.mark.django_db
def test_combined_bodies_still_refused_and_rolled_back(admin: Any) -> None:
    c = _client(admin)
    c.patch(URL, {"state": "dismissed"}, format="json")
    # dismissed -> completed is not in the table; the stage must not land either.
    resp = c.patch(URL, {"state": "completed", "stage": "invite"}, format="json")
    assert resp.status_code == 400
    assert resp.json()["code"] == "onboarding_invalid_transition"
    ws = Workspace.load()
    assert (ws.onboarding_state, ws.onboarding_stage) == ("dismissed", "workspace")
    c.patch(URL, {"state": "pending"}, format="json")
    c.patch(URL, {"state": "completed"}, format="json")
    resp = c.patch(URL, {"state": "pending", "stage": "invite"}, format="json")
    assert resp.status_code == 400
    assert resp.json()["code"] == "onboarding_completed"
    assert Workspace.load().onboarding_state == "completed"


@pytest.mark.django_db
def test_empty_and_invalid_bodies_are_400(admin: Any) -> None:
    c = _client(admin)
    assert c.patch(URL, {}, format="json").status_code == 400
    assert c.patch(URL, {"state": "bogus"}, format="json").status_code == 400
    assert c.patch(URL, {"stage": "bogus"}, format="json").status_code == 400


@pytest.mark.django_db
def test_me_flag_true_only_for_admin_on_pending(admin: Any) -> None:
    member = _user("plain", WorkspaceRole.MEMBER)
    assert _client(admin).get(ME).json()["onboarding_required"] is True
    assert _client(member).get(ME).json()["onboarding_required"] is False
    services.set_onboarding_state(target="dismissed", actor=admin)
    assert _client(admin).get(ME).json()["onboarding_required"] is False
    services.set_onboarding_state(target="pending", actor=admin)
    assert _client(admin).get(ME).json()["onboarding_required"] is True
    services.set_onboarding_state(target="completed", actor=admin)
    assert _client(admin).get(ME).json()["onboarding_required"] is False


@pytest.mark.django_db
def test_me_flag_true_for_implicit_owner_superuser_on_fresh_install() -> None:
    su = User.objects.create_superuser(username="root2", password="pw", email="r2@example.com")
    assert _client(su).get(ME).json()["onboarding_required"] is True


@pytest.mark.django_db
def test_factory_reset_rearms_onboarding(admin: Any) -> None:
    services.set_onboarding_state(target="completed", actor=admin)
    services.purge_workspace()
    ws = Workspace.load()
    assert ws.onboarding_state == "pending"
    assert ws.onboarding_stage == "workspace"
    assert ws.onboarding_completed_at is None


@pytest.mark.django_db
def test_mark_onboarding_completed_is_what_the_demo_path_uses() -> None:
    services.mark_onboarding_completed()
    first = Workspace.load().onboarding_completed_at
    assert Workspace.load().onboarding_state == "completed"
    services.mark_onboarding_completed()
    assert Workspace.load().onboarding_completed_at == first


# --- upgrade backfill ------------------------------------------------------


def test_backfill_decision() -> None:
    assert onboarding_state_for_existing_install(False, False) == "pending"
    assert onboarding_state_for_existing_install(True, False) == "completed"
    assert onboarding_state_for_existing_install(False, True) == "completed"


def _run_backfill() -> None:
    """Run the migration's RunPython against the live schema, found by function name.

    Never imports a migration module by file name (CLAUDE.md migration rule 3): the
    loader hands back the operation, so a squash that keeps the step still passes.
    """
    loader = MigrationLoader(connection, ignore_no_migrations=True)
    for (app, _name), migration in loader.disk_migrations.items():
        if app != "workspace":
            continue
        for op in migration.operations:
            if isinstance(op, RunPython) and op.code.__name__ == "backfill_onboarding_state":
                op.code(django_apps, None)
                return
    raise AssertionError("onboarding backfill RunPython not found in the workspace migrations")


@pytest.mark.django_db
def test_upgrade_empty_install_stays_pending() -> None:
    Workspace.load()
    _run_backfill()
    ws = Workspace.load()
    assert ws.onboarding_state == "pending"
    assert ws.onboarding_completed_at is None


@pytest.mark.django_db
def test_upgrade_install_with_a_project_is_completed() -> None:
    Workspace.load()
    Project.objects.create(name="Existing", start_date=date(2026, 1, 5))
    _run_backfill()
    ws = Workspace.load()
    assert ws.onboarding_state == "completed"
    assert ws.onboarding_completed_at is not None


@pytest.mark.django_db
def test_upgrade_install_with_projects_but_no_workspace_row_is_completed() -> None:
    """The singleton is lazy: an upgraded install may have projects and no row yet.

    Deliberately does NOT call ``Workspace.load()`` first, which would hide the case.
    """
    Workspace.objects.all().delete()
    Project.objects.create(name="Existing", start_date=date(2026, 1, 5))
    _run_backfill()
    assert Workspace.objects.count() == 1
    ws = Workspace.load()
    assert ws.onboarding_state == "completed"
    assert ws.onboarding_completed_at is not None


@pytest.mark.django_db
def test_upgrade_empty_install_with_no_workspace_row_creates_nothing() -> None:
    Workspace.objects.all().delete()
    _run_backfill()
    assert not Workspace.objects.exists()
    assert Workspace.load().onboarding_state == "pending"


@pytest.mark.django_db
def test_upgrade_install_with_only_a_program_is_completed() -> None:
    Workspace.load()
    Program.objects.create(name="Existing program")
    _run_backfill()
    assert Workspace.load().onboarding_state == "completed"


@pytest.mark.django_db
def test_upgrade_ignores_trashed_projects() -> None:
    Workspace.load()
    Project.objects.create(name="Gone", start_date=date(2026, 1, 5), is_deleted=True)
    _run_backfill()
    assert Workspace.load().onboarding_state == "pending"


@pytest.mark.django_db
def test_load_sample_project_command_marks_onboarding_completed() -> None:
    from django.core.management import call_command

    assert Workspace.load().onboarding_state == "pending"
    call_command("load_sample_project", stdout=StringIO())
    assert Workspace.load().onboarding_state == "completed"


@pytest.mark.django_db
def test_workspace_profile_patch_is_refused_below_admin() -> None:
    """The setup step's PATCH /workspace/ is gated on the serializer's own role check."""
    member = _user("onb_member", WorkspaceRole.MEMBER)
    before = Workspace.load().name
    resp = _client(member).patch("/api/v1/workspace/", {"name": "Hijacked"}, format="json")
    assert resp.status_code == 403
    assert Workspace.load().name == before


@pytest.mark.django_db
def test_profile_and_stage_round_trip_through_the_api(admin: Any) -> None:
    """Name + methodology saved on step 1, then the stage move, all read back."""
    c = _client(admin)
    saved = c.patch("/api/v1/workspace/", {"name": "Acme", "methodology": "AGILE"}, format="json")
    assert saved.status_code == 200, saved.content
    assert c.patch(URL, {"stage": "first_project"}, format="json").status_code == 200
    ws = c.get("/api/v1/workspace/").json()
    assert (ws["name"], ws["methodology"]) == ("Acme", "AGILE")
    onboarding = c.get(URL).json()
    assert (onboarding["state"], onboarding["stage"]) == ("pending", "first_project")
