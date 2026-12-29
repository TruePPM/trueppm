"""Who last changed a methodology, and when, at all three scopes (ADR-1721, #3297)."""

from __future__ import annotations

import secrets
from datetime import date, timedelta
from typing import Any

import pytest
from django.apps import apps as live_apps
from django.contrib.auth import get_user_model
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.backfill import backfill_methodology_stamps
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Program,
    Project,
)
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()

pytestmark = pytest.mark.django_db

WORKSPACE = "/api/v1/workspace/"
WORKSPACE_URL = f"{WORKSPACE}methodology-provenance/"


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _agent(user: Any, scope: str = SCOPE_MCP_READ) -> APIClient:
    """A client holding a real token (``mcp:read`` by default), so token guards run too."""
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=user,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
        scopes=[scope],
        expires_at=timezone.now() + timedelta(days=30),
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


def _user(username: str, **names: str) -> Any:
    return User.objects.create_user(
        username=username, password="pw", email=f"{username}@secret.example.com", **names
    )


@pytest.fixture
def owner() -> Any:
    return _user("kh", first_name="K.", last_name="Hair")


@pytest.fixture
def program(owner: Any) -> Program:
    p = Program.objects.create(name="Apollo", created_by=owner)
    ProgramMembership.objects.create(program=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def project(owner: Any) -> Project:
    p = Project.objects.create(
        name="Lander", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


def _url(obj: Program | Project) -> str:
    kind = "programs" if isinstance(obj, Program) else "projects"
    return f"/api/v1/{kind}/{obj.pk}/methodology-provenance/"


def _flip(obj: Program | Project, user: Any, value: str = "WATERFALL") -> None:
    kind = "programs" if isinstance(obj, Program) else "projects"
    resp = _client(user).patch(f"/api/v1/{kind}/{obj.pk}/", {"methodology": value}, format="json")
    assert resp.status_code == 200, resp.content


def _join(obj: Program | Project, role: int) -> Any:
    user = _user(f"role-{role}")
    if isinstance(obj, Program):
        ProgramMembership.objects.create(program=obj, user=user, role=role)
    else:
        ProjectMembership.objects.create(project=obj, user=user, role=role)
    return user


@pytest.fixture(params=["program", "project"])
def obj(request: pytest.FixtureRequest) -> Any:
    return request.getfixturevalue(request.param)


# --- the five states ---------------------------------------------------------


def test_a_change_names_the_person_and_the_time(obj: Any, owner: Any) -> None:
    before = timezone.now()
    _flip(obj, owner)
    data = _client(owner).get(_url(obj)).json()
    assert data["set_by"] == "K. Hair"
    obj.refresh_from_db()
    assert before <= obj.methodology_set_at <= timezone.now()
    assert data["set_at"] is not None


def test_never_changed_is_null_whatever_the_value(owner: Any, project: Project) -> None:
    """Created as Waterfall is still "never changed": the value proves nothing."""
    made = Project.objects.create(
        name="W", start_date=date(2026, 4, 1), calendar=project.calendar, methodology="WATERFALL"
    )
    ProjectMembership.objects.create(project=made, user=owner, role=Role.OWNER)
    data = _client(owner).get(_url(made)).json()
    assert "set_at" in data
    assert data["set_at"] is None
    assert data["set_by"] is None
    assert data["created_at"]


def test_the_name_outlives_the_account(obj: Any, owner: Any) -> None:
    author = _join(obj, Role.ADMIN)
    _flip(obj, author)
    author.delete()
    assert _client(owner).get(_url(obj)).json()["set_by"] == f"role-{Role.ADMIN}"


def test_a_system_write_is_stamped_without_a_name(obj: Any, owner: Any) -> None:
    """No request, so no person: a worker's import must not borrow anybody's name."""
    obj.methodology = "AGILE"
    obj.save(update_fields=["methodology"])
    data = _client(owner).get(_url(obj)).json()
    assert data["set_at"] is not None
    assert data["set_by"] is None


def test_unknown_leaves_the_key_out(obj: Any, owner: Any) -> None:
    type(obj).objects.filter(pk=obj.pk).update(methodology_origin_unknown=True)
    data = _client(owner).get(_url(obj)).json()
    assert set(data) == {"created_at"}
    # The next change settles it.
    _flip(obj, owner)
    assert _client(owner).get(_url(obj)).json()["set_by"] == "K. Hair"


# --- what counts as a change -------------------------------------------------


def test_only_a_move_stamps(obj: Any, owner: Any) -> None:
    obj.name = "Renamed"
    obj.save()
    obj.save(update_fields=["methodology"])
    obj.refresh_from_db()
    assert obj.methodology_set_at is None


# --- naming the stored value (#3430) -----------------------------------------


def test_choosing_the_stored_value_is_recorded_once(obj: Any, owner: Any) -> None:
    _flip(obj, owner, "HYBRID")
    obj.refresh_from_db()
    first = obj.methodology_set_at
    assert first is not None
    assert obj.methodology_set_by_label == "K. Hair"
    # A later repeat, by someone else, does not take the attribution.
    _flip(obj, _join(obj, Role.ADMIN), "HYBRID")
    obj.refresh_from_db()
    assert (obj.methodology_set_at, obj.methodology_set_by_label) == (first, "K. Hair")


def test_choosing_the_stored_value_settles_an_unknown(obj: Any, owner: Any) -> None:
    type(obj).objects.filter(pk=obj.pk).update(methodology_origin_unknown=True)
    _flip(obj, owner, "HYBRID")
    obj.refresh_from_db()
    assert obj.methodology_set_at is not None
    assert obj.methodology_origin_unknown is False


def test_an_update_that_omits_methodology_records_nothing(obj: Any, owner: Any) -> None:
    kind = "programs" if isinstance(obj, Program) else "projects"
    resp = _client(owner).patch(f"/api/v1/{kind}/{obj.pk}/", {"name": "Renamed"}, format="json")
    assert resp.status_code == 200, resp.content
    obj.refresh_from_db()
    assert obj.methodology_set_at is None


def test_the_bulk_matrix_records_the_stored_value(
    owner: Any, program: Program, project: Project
) -> None:
    Project.objects.filter(pk=project.pk).update(program=program)
    resp = _client(owner).post(
        f"/api/v1/programs/{program.pk}/bulk-project-fields/",
        {"ids": [str(project.pk)], "fields": {"methodology": "HYBRID"}},
        format="json",
    )
    assert resp.status_code == 200, resp.content
    project.refresh_from_db()
    assert project.methodology_set_by_label == "K. Hair"


@pytest.mark.parametrize(
    ("extra", "stamped"),
    [
        ({"methodology": "HYBRID"}, True),
        ({"methodology": "AGILE"}, True),
        ({}, False),
        ({"methodology": "AGILE", "methodology_is_default": True}, False),
    ],
)
def test_a_project_create_records_only_a_named_methodology(
    owner: Any, project: Project, extra: dict[str, Any], stamped: bool
) -> None:
    resp = _client(owner).post(
        "/api/v1/projects/",
        {"name": "N", "start_date": "2026-04-01", "calendar": str(project.calendar_id), **extra},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    assert "methodology_is_default" not in resp.json()
    made = Project.objects.get(pk=resp.json()["id"])
    assert (made.methodology_set_at is not None) is stamped
    assert made.methodology_set_by_label == ("K. Hair" if stamped else "")


def test_copying_settings_records_nothing(owner: Any, project: Project) -> None:
    Project.objects.filter(pk=project.pk).update(methodology="AGILE")
    resp = _client(owner).post(
        "/api/v1/projects/",
        {"name": "Copy", "start_date": "2026-04-01", "copy_settings_from": str(project.pk)},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    made = Project.objects.get(pk=resp.json()["id"])
    assert made.methodology == "AGILE"
    assert made.methodology_set_at is None


@pytest.mark.parametrize(
    ("extra", "stamped"),
    [
        ({"methodology": "HYBRID"}, True),
        ({}, False),
        ({"methodology": "AGILE", "methodology_is_default": True}, False),
    ],
)
def test_a_program_create_records_only_a_named_methodology(
    owner: Any, extra: dict[str, Any], stamped: bool
) -> None:
    resp = _client(owner).post("/api/v1/programs/", {"name": "P2", **extra}, format="json")
    assert resp.status_code == 201, resp.content
    assert "methodology_is_default" not in resp.json()
    made = Program.objects.get(pk=resp.json()["id"])
    assert made.methodology == extra.get("methodology", "HYBRID")
    assert (made.methodology_set_at is not None) is stamped


def test_the_default_marker_is_refused_on_update(obj: Any, owner: Any) -> None:
    kind = "programs" if isinstance(obj, Program) else "projects"
    url = f"/api/v1/{kind}/{obj.pk}/"
    resp = _client(owner).patch(
        url,
        {"methodology": obj.methodology, "methodology_is_default": True},
        format="json",
    )
    assert resp.status_code == 400, resp.content
    assert "methodology_is_default" in resp.json()
    obj.refresh_from_db()
    assert obj.methodology_set_at is None
    resp = _client(owner).patch(url, {"methodology_is_default": False}, format="json")
    assert resp.status_code == 200, resp.content


def test_the_bulk_matrix_stamps(owner: Any, program: Program, project: Project) -> None:
    Project.objects.filter(pk=project.pk).update(program=program)
    resp = _client(owner).post(
        f"/api/v1/programs/{program.pk}/bulk-project-fields/",
        {"ids": [str(project.pk)], "fields": {"methodology": "AGILE"}},
        format="json",
    )
    assert resp.status_code == 200, resp.content
    assert _client(owner).get(_url(project)).json()["set_by"] == "K. Hair"


def test_the_stamp_survives_the_history_purge(owner: Any, project: Project, settings: Any) -> None:
    """Why history is not the source: the purge takes the change with it (ADR-1721)."""
    from trueppm_api.apps.history.tasks import _do_history_purge

    _flip(project, owner)
    long_ago = timezone.now() - timedelta(days=200)
    Project.history.filter(id=project.pk).update(history_date=long_ago)
    _do_history_purge()
    assert not Project.history.filter(id=project.pk).exists()
    assert _client(owner).get(_url(project)).json()["set_by"] == "K. Hair"


def test_the_stamp_is_not_a_change_of_its_own(owner: Any, obj: Any) -> None:
    _flip(obj, owner)
    names = {f.name for f in type(obj).history.model._meta.fields}
    assert not {n for n in names if n.startswith("methodology_")}


# --- who may read what -------------------------------------------------------


@pytest.mark.parametrize(
    ("role", "on_project", "on_program"),
    [
        (Role.VIEWER, False, False),
        (Role.MEMBER, False, False),
        (Role.SCHEDULER, True, False),
        (Role.ADMIN, True, True),
        (Role.OWNER, True, True),
    ],
)
def test_the_name_goes_only_to_who_may_write_the_field(
    obj: Any, owner: Any, role: int, on_project: bool, on_program: bool
) -> None:
    _flip(obj, owner)
    reader = _join(obj, role)
    resp = _client(reader).get(_url(obj))
    assert resp.status_code == 200
    visible = on_program if isinstance(obj, Program) else on_project
    assert resp.json()["set_by"] == ("K. Hair" if visible else None)
    assert resp.json()["set_at"] is not None

    # The floor is the write gate itself, not a copy of it that can drift.
    kind = "programs" if isinstance(obj, Program) else "projects"
    wrote = _client(reader).patch(
        f"/api/v1/{kind}/{obj.pk}/", {"methodology": "AGILE"}, format="json"
    )
    assert (wrote.status_code == 200) is visible


def test_a_non_member_reads_nothing(obj: Any, owner: Any) -> None:
    _flip(obj, owner)
    assert _client(_user("stranger")).get(_url(obj)).status_code in (403, 404)


def test_an_api_token_never_gets_the_name(obj: Any, owner: Any) -> None:
    _flip(obj, owner)
    c = _agent(owner)
    data = c.get(_url(obj)).json()
    assert data["set_at"] is not None
    assert data["set_by"] is None


def test_the_email_is_never_the_name(obj: Any, owner: Any) -> None:
    """A reader of this line cannot necessarily read the address."""
    _flip(obj, _join(obj, Role.ADMIN))
    assert "@" not in _client(owner).get(_url(obj)).json()["set_by"]


def test_the_name_stays_when_the_control_cannot_be_used(
    owner: Any, program: Program, project: Project
) -> None:
    _flip(program, owner)
    _flip(project, owner)
    Program.objects.filter(pk=program.pk).update(is_closed=True)
    Project.objects.filter(pk=project.pk).update(is_archived=True)
    ws = Workspace.load()
    ws.methodology_override_policy = "inherit"
    ws.save()
    for locked in (program, project):
        assert _client(owner).get(_url(locked)).json()["set_by"] == "K. Hair"


def test_the_read_is_bounded(obj: Any, owner: Any, django_assert_max_num_queries: Any) -> None:
    _flip(obj, owner)
    client = _client(owner)
    for i in range(20):
        obj.name = f"n{i}"
        obj.save(update_fields=["name"])
    with django_assert_max_num_queries(8):
        client.get(_url(obj))


# --- workspace ---------------------------------------------------------------


@pytest.fixture
def admin() -> Any:
    user = _user("wsadmin", first_name="Wes", last_name="Admin")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=user, role=WorkspaceRole.ADMIN
    )
    return user


def test_workspace_names_the_methodology_change_not_the_last_save(admin: Any) -> None:
    c = _client(admin)
    assert c.get(WORKSPACE_URL).json() == {"set_at": None, "set_by": None}

    c.patch(WORKSPACE, {"estimation_scale": "hours"}, format="json")
    assert c.get(WORKSPACE_URL).json() == {"set_at": None, "set_by": None}

    c.patch(WORKSPACE, {"methodology": "AGILE"}, format="json")
    changed = c.get(WORKSPACE_URL).json()
    assert changed["set_by"] == "Wes Admin"
    c.patch(WORKSPACE, {"methodology": "AGILE", "estimation_scale": "tshirt"}, format="json")
    assert c.get(WORKSPACE_URL).json() == changed


def test_choosing_the_workspace_default_is_recorded_once(admin: Any) -> None:
    c = _client(admin)
    c.patch(WORKSPACE, {"methodology": "HYBRID"}, format="json")
    first = c.get(WORKSPACE_URL).json()
    assert first["set_by"] == "Wes Admin"
    c.patch(WORKSPACE, {"methodology": "HYBRID"}, format="json")
    assert c.get(WORKSPACE_URL).json() == first
    rows = AuditEvent.objects.filter(event_type=AuditEventType.SETTINGS_CHANGED)
    assert rows.count() == 1


def test_a_row_from_before_the_fix_supports_no_claim(admin: Any) -> None:
    """It says a page holding the field was saved: not who changed it, and not "never"."""
    AuditEvent.objects.create(
        event_type=AuditEventType.SETTINGS_CHANGED,
        actor=admin,
        actor_label="Wes Admin",
        metadata={"fields": ["estimation_scale", "methodology"]},
    )
    c = _client(admin)
    assert c.get(WORKSPACE_URL).json() == {}
    c.patch(WORKSPACE, {"methodology": "WATERFALL"}, format="json")
    assert c.get(WORKSPACE_URL).json()["set_by"] == "Wes Admin"


def test_workspace_name_is_for_admins_signed_in_as_a_person(admin: Any) -> None:
    _client(admin).patch(WORKSPACE, {"methodology": "AGILE"}, format="json")
    member = _user("plain")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=member, role=WorkspaceRole.MEMBER
    )
    seen = _client(member).get(WORKSPACE_URL).json()
    assert seen["set_at"] is not None
    assert seen["set_by"] is None

    c = _agent(admin)
    assert c.get(WORKSPACE_URL).json()["set_by"] is None


def test_a_token_write_is_stamped_without_its_owners_name(obj: Any, owner: Any) -> None:
    kind = "programs" if isinstance(obj, Program) else "projects"
    _flip(obj, owner, "AGILE")  # a signed-in change first, so a stale name could survive
    resp = _agent(owner, SCOPE_LEGACY_FULL).patch(
        f"/api/v1/{kind}/{obj.pk}/", {"methodology": "WATERFALL"}, format="json"
    )
    assert resp.status_code == 200, resp.content
    data = _client(owner).get(_url(obj)).json()
    assert data["set_at"] is not None
    assert data["set_by"] is None


def test_a_workspace_token_write_is_dated_without_a_name(admin: Any) -> None:
    resp = _agent(admin, SCOPE_LEGACY_FULL).patch(
        WORKSPACE, {"methodology": "AGILE"}, format="json"
    )
    assert resp.status_code == 200, resp.content
    data = _client(admin).get(WORKSPACE_URL).json()
    assert data["set_at"] is not None
    assert data["set_by"] is None
    # The audit record still says whose token it was.
    row = AuditEvent.objects.get(event_type=AuditEventType.SETTINGS_CHANGED)
    assert row.actor == admin
    assert row.metadata["via_api_token"] is True


def test_workspace_save_locks_the_row_it_compares(admin: Any) -> None:
    """An overlapping save must not revert the methodology without a record."""
    with CaptureQueriesContext(connection) as queries:
        _client(admin).patch(WORKSPACE, {"methodology": "AGILE"}, format="json")
    assert any(
        "FOR NO KEY UPDATE" in q["sql"] and 'FROM "workspace_workspace"' in q["sql"]
        for q in queries.captured_queries
    )


# --- backfill ----------------------------------------------------------------


def _reset(obj: Any) -> None:
    type(obj).objects.filter(pk=obj.pk).update(
        methodology_set_at=None, methodology_set_by_label="", methodology_origin_unknown=False
    )


def _backfilled(obj: Any) -> Any:
    _reset(obj)
    backfill_methodology_stamps(live_apps, None)
    obj.refresh_from_db()
    return obj


def test_backfill_finds_the_newest_change(obj: Any, owner: Any) -> None:
    _flip(obj, owner, "AGILE")
    _flip(obj, _join(obj, Role.ADMIN), "WATERFALL")
    obj.refresh_from_db()
    obj.name = "Later edit"
    obj.save()
    flip = type(obj).history.filter(id=obj.pk, methodology="WATERFALL").earliest()
    _backfilled(obj)
    assert obj.methodology_set_at == flip.history_date
    assert obj.methodology_set_by_label == f"role-{Role.ADMIN}"
    assert obj.methodology_origin_unknown is False


def test_backfill_leaves_a_whole_unchanged_history_as_never(obj: Any) -> None:
    obj.name = "Renamed"
    obj.save()
    _backfilled(obj)
    assert obj.methodology_set_at is None
    assert obj.methodology_origin_unknown is False


def test_backfill_claims_nothing_from_a_purged_history(obj: Any) -> None:
    obj.name = "Renamed"
    obj.save()
    type(obj).history.filter(id=obj.pk, history_type="+").delete()
    assert _backfilled(obj).methodology_origin_unknown is True
    type(obj).history.filter(id=obj.pk).delete()
    assert _backfilled(obj).methodology_origin_unknown is True


def test_backfill_dates_a_project_only_from_its_creation_row(project: Project) -> None:
    created = Project.history.get(id=project.pk, history_type="+").history_date
    Project.objects.filter(pk=project.pk).update(created_at=None)
    assert _backfilled(project).created_at == created

    Project.objects.filter(pk=project.pk).update(created_at=None)
    Project.history.filter(id=project.pk).delete()
    assert _backfilled(project).created_at is None


def test_an_unknown_creation_date_is_left_out(owner: Any, project: Project) -> None:
    Project.objects.filter(pk=project.pk).update(created_at=None)
    assert _client(owner).get(_url(project)).json() == {"set_at": None, "set_by": None}


def test_backfill_does_not_trust_a_value_history_never_saw(obj: Any) -> None:
    type(obj).objects.filter(pk=obj.pk).update(methodology="AGILE")
    assert _backfilled(obj).methodology_origin_unknown is True


@pytest.mark.django_db(transaction=True)
def test_the_upgrade_dates_no_project_it_cannot_prove() -> None:
    """The real migration, on rows that predate it (ADR-1721).

    ``AddField`` with ``auto_now_add`` fills existing rows with the time of the migration.
    Calling the backfill on its own cannot see that, so this runs the schema change too.
    """
    calendar = Calendar.objects.create(name="Std")
    proven, purged = (
        Project.objects.create(name=name, start_date=date(2026, 4, 1), calendar=calendar)
        for name in ("Proven", "Purged")
    )
    program = Program.objects.create(name="Purged program")
    long_ago = timezone.now() - timedelta(days=40)
    Project.history.filter(id=proven.pk).update(history_date=long_ago)
    Project.history.filter(id=purged.pk).delete()
    Program.history.filter(id=program.pk).delete()

    try:
        executor = MigrationExecutor(connection)
        targets = [("projects", "0204_task_milestone_link_at_day_end")]
        for migration, backwards in executor.migration_plan(targets):
            assert backwards
            state = executor.loader.project_state(
                (migration.app_label, migration.name), at_end=False
            )
            executor.unapply_migration(state, migration)
    finally:
        executor = MigrationExecutor(connection)
        executor.migrate(executor.loader.graph.leaf_nodes())

    for obj in (proven, purged, program):
        obj.refresh_from_db()
        assert obj.methodology_set_at is None
    assert proven.created_at == long_ago
    assert proven.methodology_origin_unknown is False
    assert purged.created_at is None
    assert purged.methodology_origin_unknown is True
    assert program.methodology_origin_unknown is True
    # New rows are still dated on insert.
    assert Project.objects.create(
        name="New", start_date=date(2026, 4, 1), calendar=calendar
    ).created_at
