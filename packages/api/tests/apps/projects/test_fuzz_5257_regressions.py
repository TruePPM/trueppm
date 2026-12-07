"""Regressions for the findings the nightly ``api:fuzz`` kept reporting on main (#5257).

Each case pins one finding at its root rather than at the response:

* a label write accepted a negative ``position``, so ``GET /projects/{id}/export/``
  emitted a seed document that violates its own ``minimum: 0``;
* the idempotency store saved a response body holding a NUL, which ``jsonb``
  refuses, so a ``PUT /tasks/{id}/`` that had succeeded answered 500;
* ``PATCH /auth/me/profile/`` fanned ``hidden_views`` out to a project that a
  concurrent hard delete removed, and the deferred FK check failed the commit;
* ``promote-to-milestone`` locked the sprint ``FOR UPDATE`` together with its
  project, an ABBA pair against any task write pointing at the sprint; activate,
  cancel, the close enqueue, the close worker and commitment-risk detection took
  the same ``FOR UPDATE`` on the sprint and are pinned alongside it.

The two concurrency findings cannot be raced deterministically in one test
connection, so each is pinned on the mechanism: the stale read the race produces,
and the lock clause the deadlock needed.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.idempotency.models import IdempotencyKey
from trueppm_api.apps.profiles import services as profile_services
from trueppm_api.apps.projects.models import Calendar, Label, Project, Sprint, SprintState, Task

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="Fuzz", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )


@pytest.fixture
def owner(project: Project) -> Any:
    user = User.objects.create_user(username="fuzz5257-owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    return user


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


# ---------------------------------------------------------------------------
# Label position: the write path, and the export of a row written before it
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_label_create_refuses_a_negative_position(client: APIClient, project: Project) -> None:
    resp = client.post(
        f"/api/v1/projects/{project.pk}/labels/",
        {"name": "Neg", "color": "teal", "position": -4},
        format="json",
    )
    assert resp.status_code == 400, resp.data
    assert "position" in resp.data
    assert not Label.objects.filter(project=project, name="Neg").exists()


@pytest.mark.django_db
def test_label_update_refuses_a_negative_position(client: APIClient, project: Project) -> None:
    label = Label.objects.create(project=project, name="L", color="teal", position=2)
    resp = client.patch(
        f"/api/v1/projects/{project.pk}/labels/{label.pk}/", {"position": -339}, format="json"
    )
    assert resp.status_code == 400, resp.data
    assert "position" in resp.data
    label.refresh_from_db()
    assert label.position == 2


@pytest.mark.django_db
def test_label_position_zero_is_still_accepted(client: APIClient, project: Project) -> None:
    resp = client.post(
        f"/api/v1/projects/{project.pk}/labels/",
        {"name": "Zero", "color": "teal", "position": 0},
        format="json",
    )
    assert resp.status_code == 201, resp.data


def _label_blocks(node: Any) -> list[dict[str, Any]]:
    """Every block under a ``labels`` list anywhere in an exported seed document."""
    found: list[dict[str, Any]] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "labels" and isinstance(value, list):
                found.extend(v for v in value if isinstance(v, dict) and "slug" in v)
            else:
                found.extend(_label_blocks(value))
    elif isinstance(node, list):
        for item in node:
            found.extend(_label_blocks(item))
    return found


@pytest.mark.django_db
def test_export_never_emits_a_negative_label_position(client: APIClient, project: Project) -> None:
    # A row written before the write path was bounded, so it bypasses the serializer.
    Label.objects.create(project=project, name="Legacy", color="teal", position=0)
    Label.objects.filter(project=project, name="Legacy").update(position=-50)
    Label.objects.create(project=project, name="Later", color="rose", position=3)

    resp = client.get(f"/api/v1/projects/{project.pk}/export/")
    assert resp.status_code == 200, resp.content[:500]
    blocks = {b["name"]: b for b in _label_blocks(resp.json())}
    assert set(blocks) >= {"Legacy", "Later"}
    assert "position" not in blocks["Legacy"]  # exported as the default 0
    assert blocks["Later"]["position"] == 3


@pytest.mark.django_db
def test_negative_label_position_repair_resets_to_zero_and_reaches_the_sync_delta(
    project: Project,
) -> None:
    """The one-time repair the 0196 migration runs (tested through its frozen helper).

    Rows written before the write path was bounded still hold a negative position,
    which the read paths serve against ``minimum: 0``. The repair resets them and
    draws a fresh sync cursor, because a bulk ``update()`` skips ``save()``.
    """
    from trueppm_api.apps.projects.backfill import frozen_clamp_negative_label_positions

    legacy = Label.objects.create(project=project, name="Legacy", color="teal")
    gone = Label.objects.create(project=project, name="Gone", color="rose")
    fine = Label.objects.create(project=project, name="Fine", color="blue", position=4)
    Label.objects.filter(pk=legacy.pk).update(position=-50)
    Label.objects.filter(pk=gone.pk).update(position=-1, is_deleted=True)
    before = {lb.pk: (lb.server_version, lb.sync_seq) for lb in Label.objects.all()}
    cursor_before = Project.objects.get(pk=project.pk).last_sync_version

    assert frozen_clamp_negative_label_positions(Label, Project) == 2

    cursor_after = Project.objects.get(pk=project.pk).last_sync_version
    assert cursor_after == cursor_before + 1
    for label in (legacy, gone):
        label.refresh_from_db()
        assert label.position == 0
        assert label.server_version == before[label.pk][0] + 1
        assert label.sync_seq == cursor_after > before[label.pk][1]
    fine.refresh_from_db()
    assert (fine.position, fine.server_version, fine.sync_seq) == (4, *before[fine.pk])

    # Idempotent: nothing left to change, and no cursor is drawn for nothing.
    assert frozen_clamp_negative_label_positions(Label, Project) == 0
    assert Project.objects.get(pk=project.pk).last_sync_version == cursor_after


# ---------------------------------------------------------------------------
# Idempotency store: a NUL in the response body
# ---------------------------------------------------------------------------


def test_jsonb_safe_replaces_nul_in_keys_and_values_only() -> None:
    from trueppm_api.apps.idempotency.mixins import _jsonb_safe

    body = {"a\x00b": ["x\x00", {"k": "v\x00"}], "n": 1, "t": True, "none": None}
    assert _jsonb_safe(body) == {
        "a�b": ["x�", {"k": "v�"}],
        "n": 1,
        "t": True,
        "none": None,
    }
    # A literal backslash-u sequence is text, not a NUL, and is left alone.
    assert _jsonb_safe({"k": "\\u0000"}) == {"k": "\\u0000"}


@pytest.mark.django_db
def test_idempotent_put_whose_response_echoes_a_nul_key_does_not_500(
    client: APIClient, project: Project
) -> None:
    task = Task.objects.create(project=project, name="T", duration=1, wbs_path="1")
    key = str(uuid.uuid4())
    # An unknown key is echoed back in the response's ignored-keys note; this one
    # carries a NUL, which PostgreSQL jsonb cannot store.
    resp = client.put(
        f"/api/v1/tasks/{task.pk}/",
        {"name": "Renamed", "project": str(project.pk), "bad\x00key": None},
        format="json",
        HTTP_IDEMPOTENCY_KEY=key,
    )
    assert resp.status_code == 200, resp.content[:500]
    row = IdempotencyKey.objects.get(key=key)
    assert row.status == IdempotencyKey.Status.COMPLETED
    assert "\x00" not in str(row.response_body)


# ---------------------------------------------------------------------------
# PATCH /auth/me/profile/: hidden_views fan-out against a vanished project
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_hidden_views_fan_out_skips_a_project_deleted_after_the_membership_read(
    client: APIClient, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The membership read can name a project a concurrent hard delete then removes.

    The test stands that stale read in directly. ``SET CONSTRAINTS ALL IMMEDIATE``
    makes the deferred FK fire at the INSERT, as it would at COMMIT outside the
    test transaction, so the pre-fix code fails here with an IntegrityError.
    """
    vanished = uuid.uuid4()
    real = profile_services._live_member_project_ids

    def stale_read(user: Any) -> list[Any]:
        return [*real(user), vanished]

    monkeypatch.setattr(profile_services, "_live_member_project_ids", stale_read)
    with connection.cursor() as cursor:
        cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")

    with CaptureQueriesContext(connection) as ctx:
        resp = client.patch("/api/v1/auth/me/profile/", {"hidden_views": []}, format="json")
    assert resp.status_code == 200, resp.content[:500]
    assert any("FOR KEY SHARE" in q["sql"] for q in ctx.captured_queries)


# ---------------------------------------------------------------------------
# promote-to-milestone / unbind-milestone: the sprint lock
# ---------------------------------------------------------------------------


def _sprint_lock_sql(ctx: CaptureQueriesContext) -> list[str]:
    """Locking queries that read FROM the sprint table or name it in the lock clause.

    A query that only joins the sprint and locks another table (``FOR UPDATE OF
    "projects_sprintscopechange"``) does not lock the sprint row and is skipped.
    """
    out = []
    for q in ctx.captured_queries:
        sql = q["sql"]
        if " FOR " not in sql:
            continue
        clause = sql.rsplit(" FOR ", 1)[1]
        if 'FROM "projects_sprint"' in sql or '"projects_sprint"' in clause:
            out.append(sql)
    return out


@pytest.mark.django_db
@pytest.mark.parametrize("action", ["promote-to-milestone", "unbind-milestone"])
def test_milestone_binding_locks_only_the_sprint_and_without_blocking_fk_checks(
    client: APIClient, project: Project, action: str
) -> None:
    """The sprint lock must not include the project row, nor conflict with KEY SHARE.

    A task write draws its sync cursor (locking the project row) and then takes FOR
    KEY SHARE on the sprint its FK names. ``FOR UPDATE`` on the sprint joined to its
    project made the bind the other half of that pair: the fuzz run deadlocked on
    exactly this (``while locking tuple ... in relation "projects_project"``).
    """
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        goal="Goal",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.PLANNED,
    )
    with CaptureQueriesContext(connection) as ctx:
        resp = client.post(f"/api/v1/sprints/{sprint.pk}/{action}/", {}, format="json")
    assert resp.status_code in (200, 201), resp.data
    locks = _sprint_lock_sql(ctx)
    assert locks, "the bind no longer locks the sprint at all"
    first = locks[0]
    assert 'FOR NO KEY UPDATE OF "projects_sprint"' in first, first
    assert '"projects_project"' not in first.split(" FOR ", 1)[1], first


def _assert_sprint_only_no_key_lock(ctx: CaptureQueriesContext) -> None:
    locks = _sprint_lock_sql(ctx)
    assert locks, "the path no longer locks the sprint at all"
    for sql in locks:
        clause = sql.rsplit(" FOR ", 1)[1]
        assert clause.startswith('NO KEY UPDATE OF "projects_sprint"'), sql
        assert '"projects_project"' not in clause, sql


def _sprint(project: Project, state: str, name: str = "S") -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=name,
        goal="Goal",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=state,
    )


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("action", "state", "expected"),
    [
        ("activate", SprintState.PLANNED, 200),
        ("cancel", SprintState.PLANNED, 200),
        ("close", SprintState.ACTIVE, 202),
    ],
)
def test_sprint_state_actions_lock_the_sprint_no_key_and_alone(
    client: APIClient, project: Project, action: str, state: str, expected: int
) -> None:
    """Activate, cancel and the close enqueue take FOR NO KEY UPDATE on the sprint only.

    FOR UPDATE on the sprint blocked the FOR KEY SHARE a task write takes on it while
    that write holds the project from its sync-cursor draw; the sprint locker then
    drew the same cursor (ABBA). NO KEY UPDATE conflicts with itself, so these stay
    serialized against one another.
    """
    sprint = _sprint(project, state)
    with CaptureQueriesContext(connection) as ctx:
        resp = client.post(f"/api/v1/sprints/{sprint.pk}/{action}/", {}, format="json")
    assert resp.status_code == expected, resp.data
    _assert_sprint_only_no_key_lock(ctx)


@pytest.mark.django_db
def test_activate_locks_the_project_after_the_sprint(client: APIClient, project: Project) -> None:
    """The project lock keeps the single-active-sprint check race-free, sprint first."""
    sprint = _sprint(project, SprintState.PLANNED)
    with CaptureQueriesContext(connection) as ctx:
        resp = client.post(f"/api/v1/sprints/{sprint.pk}/activate/", {}, format="json")
    assert resp.status_code == 200, resp.data
    sqls = [q["sql"] for q in ctx.captured_queries]
    sprint_at = next(i for i, q in enumerate(sqls) if 'FOR NO KEY UPDATE OF "projects_sprint"' in q)
    project_at = next(
        i for i, q in enumerate(sqls) if 'FOR NO KEY UPDATE OF "projects_project"' in q
    )
    assert sprint_at < project_at


@pytest.mark.django_db
def test_activate_still_refuses_a_second_active_sprint(client: APIClient, project: Project) -> None:
    _sprint(project, SprintState.ACTIVE, name="Live")
    planned = _sprint(project, SprintState.PLANNED, name="Next")
    resp = client.post(f"/api/v1/sprints/{planned.pk}/activate/", {}, format="json")
    assert resp.status_code == 409, resp.data


@pytest.mark.django_db
def test_close_worker_locks_the_sprint_no_key_and_alone(
    project: Project, owner: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import MagicMock

    from trueppm_api.apps.projects.models import SprintCloseRequest
    from trueppm_api.apps.projects.tasks import close_sprint
    from trueppm_api.core import idempotent

    # The task's per-request Redis lock is not what this pins; stand it in.
    monkeypatch.setattr(idempotent.valkey, "client", lambda *_a, **_k: MagicMock())

    sprint = _sprint(project, SprintState.ACTIVE)
    req = SprintCloseRequest.objects.create(sprint=sprint, requested_by=owner)
    with CaptureQueriesContext(connection) as ctx:
        close_sprint.run(str(req.id))
    sprint.refresh_from_db()
    assert sprint.state == SprintState.COMPLETED
    _assert_sprint_only_no_key_lock(ctx)


@pytest.mark.django_db
def test_commitment_risk_detection_locks_the_sprint_no_key_and_alone(project: Project) -> None:
    from trueppm_api.apps.projects.commitment_risk import _detect_for_sprint

    sprint = _sprint(project, SprintState.ACTIVE)
    with CaptureQueriesContext(connection) as ctx:
        _detect_for_sprint(sprint)
    _assert_sprint_only_no_key_lock(ctx)


# ---------------------------------------------------------------------------
# A NUL inside a jsonb value: the exception handler's 400
# ---------------------------------------------------------------------------

_NUL_BODY = {
    "detail": "Text values must not contain NUL (0x00) characters.",
    "code": "nul_byte",
}


@pytest.mark.django_db
def test_a_nul_in_a_writable_json_field_is_a_400_not_a_500(
    client: APIClient, project: Project, owner: Any
) -> None:
    """``BoardSavedView.config`` is a JSONField whose facet lists take any string.

    Django serializes it with ``json.dumps``, which escapes the NUL, so the text
    check never fires and PostgreSQL refuses the value while parsing the jsonb.
    """
    from trueppm_api.apps.projects.models import BoardSavedView

    view = BoardSavedView.objects.create(project=project, name="V", config={}, created_by=owner)
    client.raise_request_exception = False  # the pre-fix failure is a 500, not a raise
    resp = client.patch(
        f"/api/v1/projects/{project.pk}/board-views/{view.pk}/",
        {"config": {"filter_labels": ["a\x00b"]}},
        format="json",
    )
    assert resp.status_code == 400, resp.content[:500]
    assert resp.json() == _NUL_BODY
    view.refresh_from_db()
    assert view.config == {}


class _DriverError(Exception):
    """Stands in for the psycopg error Django chains as ``DataError.__cause__``."""

    def __init__(self, sqlstate: str, detail: str) -> None:
        from types import SimpleNamespace

        super().__init__("unsupported Unicode escape sequence")
        self.sqlstate = sqlstate
        self.diag = SimpleNamespace(message_detail=detail)


def _data_error(sqlstate: str, detail: str) -> Exception:
    from django.db import DataError

    exc = DataError("unsupported Unicode escape sequence")
    exc.__cause__ = _DriverError(sqlstate, detail)
    return exc


@pytest.mark.parametrize(
    ("sqlstate", "detail", "mapped"),
    [
        ("22P05", "\\u0000 cannot be converted to text.", True),
        # Same SQLSTATE, a different refusal: not a NUL, so still a 500.
        ("22P05", "Unicode escape value could not be translated to the server's encoding.", False),
        # Same detail text under another SQLSTATE is not the jsonb parser's refusal.
        ("22023", "\\u0000 cannot be converted to text.", False),
    ],
)
def test_the_jsonb_nul_match_is_narrow(sqlstate: str, detail: str, mapped: bool) -> None:
    from trueppm_api.core.exception_handlers import trueppm_exception_handler

    response = trueppm_exception_handler(_data_error(sqlstate, detail), {})
    if mapped:
        assert response is not None
        assert response.status_code == 400
        assert str(response.data["detail"]) == _NUL_BODY["detail"]
    else:
        assert response is None
