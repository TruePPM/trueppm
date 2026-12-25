"""No-op task PATCH leaves no trace, and the before-image is row-locked (#4937)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import DatabaseError, connection, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.projects.views import _snapshot_task_columns

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Std")
    return Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=cal)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="T1", duration=5)


@pytest.mark.django_db
def test_noop_patch_leaves_no_version_cursor_or_history(
    client: APIClient, task: Task, project: Project
) -> None:
    task.refresh_from_db()
    project.refresh_from_db()
    version, seq, watermark = task.server_version, task.sync_seq, project.last_sync_version
    history_rows = task.history.count()

    r = client.patch(f"/api/v1/tasks/{task.pk}/", {"duration": 5}, format="json")

    assert r.status_code == 200
    assert r.json()["server_version"] == version  # the response echoes the stored row
    task.refresh_from_db()
    project.refresh_from_db()
    assert (task.server_version, task.sync_seq) == (version, seq)
    assert project.last_sync_version == watermark
    assert task.history.count() == history_rows


@pytest.mark.django_db
def test_real_patch_still_bumps_version(client: APIClient, task: Task) -> None:
    task.refresh_from_db()
    version = task.server_version
    r = client.patch(f"/api/v1/tasks/{task.pk}/", {"name": "Renamed"}, format="json")
    assert r.status_code == 200
    task.refresh_from_db()
    assert task.name == "Renamed"
    assert task.server_version == version + 1


@pytest.mark.django_db
def test_version_only_bump_does_not_conflict_with_a_peers_disjoint_write(
    client: APIClient, task: Task
) -> None:
    """#4937 "to verify": a content-free save moves server_version but check_field_conflict
    is field-level, so another user's stale write to a different field is not rejected,
    and neither is one to the same field (no field changed in the intervening version)."""
    task.refresh_from_db()
    base = task.server_version
    task.save()  # what a no-op PATCH used to do: bump with an empty diff
    task.refresh_from_db()
    assert task.server_version == base + 1

    r = client.patch(
        f"/api/v1/tasks/{task.pk}/",
        {"name": "Peer edit"},
        format="json",
        HTTP_X_BASE_VERSION=str(base),
    )
    assert r.status_code == 200, r.content


@pytest.mark.django_db
def test_before_snapshot_takes_a_row_lock(task: Task) -> None:
    with transaction.atomic(), CaptureQueriesContext(connection) as ctx:
        _snapshot_task_columns(task.pk, lock=True)
    assert any(
        "FOR NO KEY UPDATE" in q["sql"] and "projects_task" in q["sql"]
        for q in ctx.captured_queries
    )


@pytest.mark.django_db(transaction=True)
def test_locked_snapshot_blocks_a_second_connection(task: Task) -> None:
    """Two connections: while one holds the before-image lock, another cannot take it."""
    import threading

    outcome: list[Any] = []

    def other_connection() -> None:
        from django.db import connection as conn

        try:
            with transaction.atomic():
                list(Task.objects.select_for_update(nowait=True).filter(pk=task.pk))
            outcome.append("acquired")
        except DatabaseError:
            outcome.append("blocked")
        finally:
            conn.close()

    with transaction.atomic():
        _snapshot_task_columns(task.pk, lock=True)
        t = threading.Thread(target=other_connection)
        t.start()
        t.join(10)
    assert outcome == ["blocked"]


@pytest.mark.django_db
def test_readiness_ignores_soft_deleted_predecessor_edge(
    client: APIClient, project: Project
) -> None:
    """#5173: a task whose only incoming link was deleted is 'estimated', not 'ready'."""
    from trueppm_api.apps.projects.models import Dependency

    owner = User.objects.create_user(username="owner", password="pw")
    pred = Task.objects.create(project=project, name="A", duration=1)
    succ = Task.objects.create(project=project, name="B", duration=1, assignee=owner)
    dep = Dependency.objects.create(predecessor=pred, successor=succ)

    def readiness() -> str:
        r = client.get(f"/api/v1/tasks/{succ.pk}/")
        assert r.status_code == 200, r.content
        return str(r.json()["readiness"])

    assert readiness() == "ready"
    dep.soft_delete()
    assert readiness() == "estimated"


def _stale_serializer(task: Task, user: Any, data: dict[str, Any]) -> Any:
    """A TaskSerializer bound to an in-memory instance read before a peer committed."""
    from rest_framework.request import Request
    from rest_framework.test import APIRequestFactory

    from trueppm_api.apps.projects.serializers import TaskSerializer

    req = APIRequestFactory().patch("/x/")
    req.user = user
    ser = TaskSerializer(
        task, data=data, partial=True, context={"request": Request(req), "project": task.project}
    )
    ser.is_valid(raise_exception=True)
    return ser


@pytest.mark.django_db
def test_peer_commit_after_get_object_makes_a_reverting_write_a_change(
    task: Task, project: Project
) -> None:
    """#4937: the before-image is read under the lock, after a peer commits.

    ``stale`` stands in for the instance ``get_object`` returned. A peer then commits
    ``name="Peer"``. A PATCH re-sending the stale value ``name="T1"`` reverts the peer,
    so it must be classed a change and bump the version, never a no-op.
    """
    from trueppm_api.apps.projects.views import save_task_unless_noop

    user = User.objects.create_user(username="pm2", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    stale = Task.objects.get(pk=task.pk)
    Task.objects.filter(pk=task.pk).update(name="Peer")
    version = Task.objects.get(pk=task.pk).server_version

    with transaction.atomic():
        _saved, changed, noop = save_task_unless_noop(
            _stale_serializer(stale, user, {"name": "T1"})
        )

    assert noop is False
    assert "name" in changed
    task.refresh_from_db()
    assert task.name == "T1"
    assert task.server_version == version + 1


@pytest.mark.django_db
def test_amend_reason_on_a_noop_edit_writes_no_history(task: Task, project: Project) -> None:
    """record_amend_reason only stamps the in-memory instance; a no-op writes no history."""
    from trueppm_api.apps.projects.amend import record_amend_reason
    from trueppm_api.apps.projects.views import save_task_unless_noop

    user = User.objects.create_user(username="pm3", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    task.refresh_from_db()
    history_rows = task.history.count()
    version = task.server_version
    inst = Task.objects.get(pk=task.pk)
    record_amend_reason(inst, "why")

    with transaction.atomic():
        _saved, _changed, noop = save_task_unless_noop(
            _stale_serializer(inst, user, {"duration": 5})
        )

    assert noop is True
    task.refresh_from_db()
    assert task.history.count() == history_rows
    assert task.server_version == version
    assert not task.history.filter(history_change_reason__startswith="Amend").exists()


def _commit_from_another_connection(task_id: Any, **values: Any) -> None:
    """Commit ``values`` to the task row on a second database connection."""
    import threading

    errors: list[BaseException] = []

    def peer() -> None:
        from django.db import connection as conn

        try:
            with transaction.atomic():
                Task.objects.filter(pk=task_id).update(**values)
        except BaseException as exc:  # surfaced to the test thread below
            errors.append(exc)
        finally:
            conn.close()

    t = threading.Thread(target=peer)
    t.start()
    t.join(10)
    assert not t.is_alive()
    assert errors == []


@pytest.mark.django_db(transaction=True)
def test_peer_commit_to_another_column_between_load_and_save_is_not_reverted(
    task: Task, project: Project
) -> None:
    """#5289: a PATCH writes only the columns it changed.

    The instance is loaded, a second connection commits ``notes``, then the PATCH of
    ``name`` saves. A full-row save wrote the stale ``notes=""`` back; the
    column-scoped save leaves the peer's value alone, and the history row and the
    returned instance carry it too.
    """
    from trueppm_api.apps.projects.views import save_task_unless_noop

    user = User.objects.create_user(username="pm5289", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    stale = Task.objects.get(pk=task.pk)  # what get_object() returned
    ser = _stale_serializer(stale, user, {"name": "Mine"})

    _commit_from_another_connection(task.pk, notes="peer notes")

    with transaction.atomic():
        saved, changed, noop = save_task_unless_noop(ser)

    assert noop is False
    assert "notes" not in changed
    task.refresh_from_db()
    assert (task.name, task.notes) == ("Mine", "peer notes")
    assert saved.notes == "peer notes"  # the response echoes the stored row
    assert task.history.latest("history_date").notes == "peer notes"


@pytest.mark.django_db(transaction=True)
def test_derived_write_still_lands_under_the_column_scoped_save(
    task: Task, project: Project
) -> None:
    """A column the serializer derives (``status`` from 100 %) is written though never
    submitted, while the peer's concurrent ``notes`` survives."""
    from trueppm_api.apps.projects.views import save_task_unless_noop

    user = User.objects.create_user(username="pm5289b", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    Task.objects.filter(pk=task.pk).update(planned_start=date(2026, 4, 1))
    stale = Task.objects.get(pk=task.pk)
    ser = _stale_serializer(stale, user, {"percent_complete": 100})

    _commit_from_another_connection(task.pk, notes="peer notes")

    with transaction.atomic():
        save_task_unless_noop(ser)

    task.refresh_from_db()
    assert task.percent_complete == 100
    assert task.status in {"REVIEW", "COMPLETE"}  # derived from 100 %, never submitted
    assert task.actual_finish is not None
    assert task.notes == "peer notes"


@pytest.mark.django_db
def test_column_scope_is_one_shot(task: Task) -> None:
    """The marker is consumed by the save it scopes; the next save is full-row again."""
    from trueppm_api.apps.projects.models import task_column_baseline

    inst = Task.objects.get(pk=task.pk)
    inst.scope_next_save_to_changes(task_column_baseline(inst), submitted=())
    inst.name = "Scoped"
    inst.save()
    assert "_column_scoped_save" not in inst.__dict__
    Task.objects.filter(pk=task.pk).update(notes="db")
    inst.save()  # unscoped: writes the in-memory notes="" over the DB value
    task.refresh_from_db()
    assert (task.name, task.notes) == ("Scoped", "")


@pytest.mark.django_db
def test_api_patch_does_not_revert_a_column_it_did_not_touch(
    client: APIClient, task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    """End to end through the PATCH: a peer write landing after get_object() survives."""
    from trueppm_api.apps.projects import views

    real = views._snapshot_task_columns

    def peer_commits_first(task_id: Any, *, lock: bool = False) -> dict[str, Any]:
        if lock:  # the moment after get_object() loaded the instance, before the save
            Task.objects.filter(pk=task_id).update(notes="peer notes")
        return real(task_id, lock=lock)

    monkeypatch.setattr(views, "_snapshot_task_columns", peer_commits_first)
    r = client.patch(f"/api/v1/tasks/{task.pk}/", {"name": "Mine"}, format="json")

    assert r.status_code == 200, r.content
    assert r.json()["notes"] == "peer notes"
    task.refresh_from_db()
    assert (task.name, task.notes) == ("Mine", "peer notes")


@pytest.mark.django_db(transaction=True)
def test_phase_patch_does_not_revert_a_column_it_did_not_touch(
    client: APIClient, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5289: PhaseViewSet.perform_update had the same load-then-full-row-save bug.

    A second connection commits ``notes`` after ``get_object()`` loaded the phase and
    before the save; renaming the phase must not write the stale ``notes`` back.
    """
    from trueppm_api.apps.projects import views

    phase = Task.objects.create(project=project, name="Phase", wbs_path="1", duration=0)
    real = views._snapshot_task_columns

    def peer_commits_first(task_id: Any, *, lock: bool = False) -> dict[str, Any]:
        if lock:  # after get_object(), before the row lock and the save
            _commit_from_another_connection(task_id, notes="peer notes")
        return real(task_id, lock=lock)

    monkeypatch.setattr(views, "_snapshot_task_columns", peer_commits_first)
    r = client.patch(
        f"/api/v1/projects/{project.pk}/phases/{phase.pk}/", {"name": "Renamed"}, format="json"
    )

    assert r.status_code == 200, r.content
    phase.refresh_from_db()
    assert (phase.name, phase.notes) == ("Renamed", "peer notes")
