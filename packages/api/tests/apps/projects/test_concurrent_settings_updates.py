"""Two edits of one project or program in flight together must not undo each other.

``ModelSerializer.update`` writes every column, so each test loads two copies of a
row before either writes, which is what two overlapping PATCH requests do.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, connections, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.test import APIClient, APIRequestFactory

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.permissions import IsProgramNotClosed, IsProjectNotArchived
from trueppm_api.apps.projects.models import Baseline, Calendar, Program, Project, Sprint
from trueppm_api.apps.projects.program_views import ProgramViewSet
from trueppm_api.apps.projects.serializers import ProgramSerializer, ProjectSerializer
from trueppm_api.apps.projects.views import BaselineViewSet, ProjectViewSet
from trueppm_api.apps.scheduling.models import ScheduleRequestReason

User = get_user_model()


def _project() -> Project:
    return Project.objects.create(name="Apollo", start_date=date(2027, 1, 4))


def _edit(
    serializer_class: Any, instance: Any, data: dict[str, Any], **context: Any
) -> serializers.BaseSerializer[Any]:
    """A validated partial edit of an already-loaded row, not yet saved."""
    serializer = serializer_class(instance, data=data, partial=True, context=context)
    serializer.is_valid(raise_exception=True)
    return serializer


def _request(user: Any, **headers: Any) -> Request:
    request = Request(APIRequestFactory().patch("/", **headers))
    request.user = user
    return request


@pytest.mark.django_db
def test_project_edits_of_different_fields_both_survive() -> None:
    project = _project()
    first = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"name": "Artemis"})
    second = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"description": "Moon"})

    first.save()
    second.save()

    project.refresh_from_db()
    assert (project.name, project.description) == ("Artemis", "Moon")
    # The history row must match the committed row, or the field-level merge would
    # report the other writer's field as changed back.
    latest = project.history.order_by("-history_date").first()
    assert (latest.name, latest.description) == ("Artemis", "Moon")


@pytest.mark.django_db
def test_program_edits_of_different_fields_both_survive() -> None:
    program = Program.objects.create(name="Lunar")
    first = _edit(ProgramSerializer, Program.objects.get(pk=program.pk), {"name": "Mars"})
    second = _edit(ProgramSerializer, Program.objects.get(pk=program.pk), {"description": "Red"})

    first.save()
    second.save()

    program.refresh_from_db()
    assert (program.name, program.description) == ("Mars", "Red")


@pytest.mark.django_db
def test_an_echoed_value_that_went_stale_is_judged_as_a_change() -> None:
    """A Scheduler may not rename, even by sending back the name they loaded."""
    project = _project()
    scheduler = User.objects.create_user(username="sched", password="pw")
    ProjectMembership.objects.create(project=project, user=scheduler, role=Role.SCHEDULER)
    edit = _edit(
        ProjectSerializer,
        Project.objects.get(pk=project.pk),
        {"name": "Apollo"},
        request=_request(scheduler),
    )
    Project.objects.filter(pk=project.pk).update(name="Artemis")

    with pytest.raises(serializers.ValidationError), transaction.atomic():
        edit.save()

    project.refresh_from_db()
    assert project.name == "Artemis"


@pytest.mark.django_db(transaction=True)
def test_project_edit_waiting_on_an_uncommitted_one_keeps_it() -> None:
    project = _project()
    first = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"name": "Artemis"})
    second = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"description": "Moon"})
    errors: list[BaseException] = []

    def save_second() -> None:
        try:
            second.save()
        except BaseException as exc:  # surfaced on the main thread
            errors.append(exc)
        finally:
            connections.close_all()

    thread = threading.Thread(target=save_second)
    with transaction.atomic():
        first.save()
        thread.start()
        # It cannot finish: the row is locked until this block commits.
        thread.join(timeout=1)
    thread.join(timeout=30)

    assert not thread.is_alive()
    assert errors == []
    project.refresh_from_db()
    assert (project.name, project.description) == ("Artemis", "Moon")


# -- through the endpoints: another request commits after this one loaded the row --


def _commit_after_load(
    monkeypatch: pytest.MonkeyPatch, viewset: Any, commit: Callable[[], object]
) -> None:
    """Run ``commit`` once, right after the view has loaded its row."""
    original = viewset.get_object
    pending = [commit]

    def get_object(view: Any) -> Any:
        loaded = original(view)
        if pending:
            pending.pop()()
        return loaded

    monkeypatch.setattr(viewset, "get_object", get_object)


def _save_elsewhere(model: Any, pk: Any, **values: Any) -> Callable[[], None]:
    """A second writer's save: it bumps ``server_version`` and writes history."""

    def commit() -> None:
        row = model.objects.get(pk=pk)
        for name, value in values.items():
            setattr(row, name, value)
        row.save()

    return commit


def _member(role: Role = Role.ADMIN, **project_values: Any) -> tuple[Project, Any, APIClient]:
    project = Project.objects.create(name="Apollo", start_date=date(2027, 1, 4), **project_values)
    user = User.objects.create_user(username="caller", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return project, user, client


def _program_admin() -> tuple[Program, APIClient]:
    program = Program.objects.create(name="Lunar")
    user = User.objects.create_user(username="boss", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.ADMIN)
    client = APIClient()
    client.force_authenticate(user=user)
    return program, client


def _patch_project(client: APIClient, project: Project, data: dict[str, Any], **extra: Any) -> Any:
    return client.patch(f"/api/v1/projects/{project.pk}/", data, format="json", **extra)


@pytest.mark.django_db
def test_merged_write_reports_the_field_committed_meanwhile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, _, client = _member()
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, name="Artemis")
    )

    response = _patch_project(
        client,
        project,
        {"description": "Moon"},
        HTTP_X_BASE_VERSION=str(project.server_version),
    )

    assert response.status_code == 200, response.content
    assert response["X-Merged-Concurrent-Fields"] == "name"
    assert response.json()["name"] == "Artemis"


@pytest.mark.django_db
def test_same_field_committed_meanwhile_is_a_409(monkeypatch: pytest.MonkeyPatch) -> None:
    project, _, client = _member()
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, name="Artemis")
    )

    response = _patch_project(
        client, project, {"name": "Gemini"}, HTTP_X_BASE_VERSION=str(project.server_version)
    )

    # The refusal rolls back the request, the injected write with it, so the body is
    # what shows the check read the newer row.
    assert response.status_code == 409, response.content
    assert response.json()["server_value"] == {"name": "Artemis"}


@pytest.mark.django_db
def test_a_surface_change_committed_meanwhile_is_not_blamed_on_this_caller(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, _, client = _member(methodology="HYBRID")
    seen: list[tuple[str, str]] = []
    monkeypatch.setattr(
        "trueppm_api.apps.projects.config_notice.notify_project_surface_change",
        lambda instance, *, before, actor, workspace: seen.append(
            (before.methodology, instance.methodology)
        ),
    )
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, methodology="AGILE")
    )

    response = _patch_project(client, project, {"description": "Moon"})

    assert response.status_code == 200, response.content
    assert seen == [("AGILE", "AGILE")]


@pytest.mark.django_db
def test_setting_the_start_back_after_a_concurrent_move_recalculates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, _, client = _member()
    queued: list[Any] = []
    monkeypatch.setattr(
        "trueppm_api.apps.projects.views._enqueue_recalculate",
        lambda project_id, *, reason: queued.append(reason),
    )
    _commit_after_load(
        monkeypatch,
        ProjectViewSet,
        _save_elsewhere(Project, project.pk, start_date=date(2027, 3, 1)),
    )

    response = _patch_project(client, project, {"start_date": "2027-01-04"})

    assert response.status_code == 200, response.content
    assert queued == [ScheduleRequestReason.PROJECT_START_CHANGE]


@pytest.mark.django_db
def test_a_scheduler_echoing_a_stale_name_does_not_revert_the_rename(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, _, client = _member(role=Role.SCHEDULER)
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, name="Artemis")
    )

    response = _patch_project(client, project, {"name": "Apollo"})

    assert response.status_code == 400, response.content
    assert "Project Manager" in str(response.json())


@pytest.mark.django_db
def test_a_program_refusal_from_the_recheck_is_keyed_on_program(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    program = Program.objects.create(name="Lunar")
    project, _, client = _member(program=program)
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, program=None)
    )

    response = _patch_project(client, project, {"program": str(program.pk)})

    assert response.status_code == 400, response.content
    assert set(response.json()) == {"program"}


def _hard_delete(project_pk: Any) -> Callable[[], None]:
    def commit() -> None:
        ProjectMembership.objects.filter(project_id=project_pk).delete()
        Project.objects.filter(pk=project_pk).delete()

    return commit


@pytest.mark.django_db
def test_project_hard_deleted_before_the_lock_is_a_404(monkeypatch: pytest.MonkeyPatch) -> None:
    project, _, client = _member()
    _commit_after_load(monkeypatch, ProjectViewSet, _hard_delete(project.pk))

    assert _patch_project(client, project, {"description": "Moon"}).status_code == 404


@pytest.mark.django_db
def test_program_hard_deleted_before_the_lock_is_a_404(monkeypatch: pytest.MonkeyPatch) -> None:
    program, client = _program_admin()

    def commit() -> None:
        ProgramMembership.objects.filter(program_id=program.pk).delete()
        Program.objects.filter(pk=program.pk).delete()

    _commit_after_load(monkeypatch, ProgramViewSet, commit)

    response = client.patch(
        f"/api/v1/programs/{program.pk}/", {"description": "Red"}, format="json"
    )

    assert response.status_code == 404, response.content


@pytest.mark.django_db
def test_program_calendar_committed_meanwhile_is_not_recalculated_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    program, client = _program_admin()
    calendar = Calendar.objects.create(name="Night")
    recalculated: list[Any] = []
    monkeypatch.setattr(
        "trueppm_api.apps.projects.views._recalc_projects_for_program_calendar",
        lambda pk, *, actor: recalculated.append(pk),
    )
    _commit_after_load(
        monkeypatch, ProgramViewSet, _save_elsewhere(Program, program.pk, calendar=calendar)
    )

    response = client.patch(
        f"/api/v1/programs/{program.pk}/", {"description": "Red"}, format="json"
    )

    assert response.status_code == 200, response.content
    assert recalculated == []


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("path", "data"),
    [
        ("rollup-config", {"aggregation_policy": "average"}),
        ("risk-policy", {"escalation_days": 9}),
    ],
)
def test_program_settings_patch_keeps_a_concurrent_rename(
    monkeypatch: pytest.MonkeyPatch, path: str, data: dict[str, Any]
) -> None:
    program, client = _program_admin()
    _commit_after_load(
        monkeypatch, ProgramViewSet, _save_elsewhere(Program, program.pk, name="Mars")
    )

    response = client.patch(f"/api/v1/programs/{program.pk}/{path}/", data, format="json")

    assert response.status_code == 200, response.content
    program.refresh_from_db()
    assert program.name == "Mars"


@pytest.mark.django_db
def test_delete_keeps_a_concurrent_rename_on_the_tombstone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, _, client = _member(role=Role.OWNER)
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, name="Artemis")
    )

    response = client.delete(f"/api/v1/projects/{project.pk}/")

    assert response.status_code == 204, response.content
    project.refresh_from_db()
    assert (project.name, project.is_deleted) == ("Artemis", True)
    assert project.deleted_by is not None


GONE_PROJECT = {"detail": "No Project matches the given query."}
GONE_PROGRAM = {"detail": "No Program matches the given query."}


def _commit_after_permission_check(
    monkeypatch: pytest.MonkeyPatch, viewset: Any, commit: Callable[[], object]
) -> None:
    """For a restore, which loads its row without ``get_object()``."""
    original = viewset.check_object_permissions
    pending = [commit]

    def check(view: Any, request: Any, obj: Any) -> None:
        original(view, request, obj)
        if pending:
            pending.pop()()

    monkeypatch.setattr(viewset, "check_object_permissions", check)


def _hard_delete_program(program_pk: Any) -> Callable[[], None]:
    def commit() -> None:
        ProgramMembership.objects.filter(program_id=program_pk).delete()
        Program.objects.filter(pk=program_pk).delete()

    return commit


@pytest.mark.django_db
@pytest.mark.parametrize("query", ["", "?force=true"])
def test_a_delete_that_loses_to_a_permanent_delete_is_a_404(
    monkeypatch: pytest.MonkeyPatch, query: str
) -> None:
    project, _, client = _member(role=Role.OWNER, is_archived=bool(query))
    _commit_after_load(monkeypatch, ProjectViewSet, _hard_delete(project.pk))

    response = client.delete(f"/api/v1/projects/{project.pk}/{query}")

    assert (response.status_code, response.json()) == (404, GONE_PROJECT)


@pytest.mark.django_db
@pytest.mark.parametrize("winner", ["permanent delete", "another restore"])
def test_a_project_restore_that_loses_the_row_is_a_404(
    monkeypatch: pytest.MonkeyPatch, winner: str
) -> None:
    project, _, client = _member(role=Role.OWNER)
    assert client.delete(f"/api/v1/projects/{project.pk}/").status_code == 204
    commit = (
        _hard_delete(project.pk)
        if winner == "permanent delete"
        else lambda: Project.objects.filter(pk=project.pk).update(is_deleted=False)
    )
    _commit_after_permission_check(monkeypatch, ProjectViewSet, commit)

    response = client.post(f"/api/v1/projects/{project.pk}/restore/")

    assert (response.status_code, response.json()) == (404, GONE_PROJECT)


@pytest.mark.django_db
@pytest.mark.parametrize("method", ["delete", "restore"])
def test_a_program_delete_or_restore_that_loses_to_a_permanent_delete_is_a_404(
    monkeypatch: pytest.MonkeyPatch, method: str
) -> None:
    program, client = _program_admin()
    ProgramMembership.objects.filter(program=program).update(role=Role.OWNER)
    url = f"/api/v1/programs/{program.pk}/"
    if method == "delete":
        _commit_after_load(monkeypatch, ProgramViewSet, _hard_delete_program(program.pk))
        response = client.delete(url)
    else:
        assert client.delete(url).status_code == 204
        _commit_after_permission_check(
            monkeypatch, ProgramViewSet, _hard_delete_program(program.pk)
        )
        response = client.post(f"{url}restore/")

    assert (response.status_code, response.json()) == (404, GONE_PROGRAM)


@pytest.mark.django_db
@pytest.mark.parametrize("write", ["patch", "delete", "force delete", "restore"])
def test_a_project_write_locks_program_then_sprints_then_project(write: str) -> None:
    """Another order can deadlock: a sample teardown holds the program and then deletes
    the sprints, and a sprint close holds its sprint and then takes the project."""
    program = Program.objects.create(name="Lunar")
    project, _, client = _member(
        role=Role.OWNER, program=program, is_archived=write == "force delete"
    )
    Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2027, 1, 4),
        finish_date=date(2027, 1, 15),
        is_deleted=write == "restore",
    )
    url = f"/api/v1/projects/{project.pk}/"
    if write == "restore":
        # A trashed project left in a trashed program: restore() locks the program too.
        assert client.delete(url).status_code == 204
        Program.objects.filter(pk=program.pk).update(is_deleted=True)

    with CaptureQueriesContext(connection) as queries:
        if write == "patch":
            response = client.patch(url, {"name": "Artemis"}, format="json")
        elif write == "restore":
            response = client.post(f"{url}restore/")
        else:
            response = client.delete(url + ("?force=true" if write == "force delete" else ""))

    assert response.status_code < 300, response.content
    locks = [
        table
        for q in queries.captured_queries
        for table in ("program", "sprint", "project")
        if " FOR " in q["sql"] and q["sql"].split(" FROM ")[1].startswith(f'"projects_{table}"')
    ]
    expected = ["program", "project"]
    if write in ("force delete", "restore"):
        expected.insert(1, "sprint")
    assert locks[: len(expected)] == expected, locks


@pytest.mark.django_db
def test_an_edit_of_a_project_archived_meanwhile_is_the_archived_403(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, _, client = _member()
    _commit_after_load(
        monkeypatch, ProjectViewSet, _save_elsewhere(Project, project.pk, is_archived=True)
    )

    response = _patch_project(client, project, {"description": "Moon"})

    assert response.status_code == 403, response.content
    assert response.json()["detail"] == IsProjectNotArchived.message


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("path", "data"),
    [
        ("", {"description": "Red"}),
        ("rollup-config/", {"aggregation_policy": "average"}),
        ("risk-policy/", {"escalation_days": 9}),
    ],
)
def test_an_edit_of_a_program_closed_meanwhile_is_the_closed_403(
    monkeypatch: pytest.MonkeyPatch, path: str, data: dict[str, Any]
) -> None:
    program, client = _program_admin()
    _commit_after_load(
        monkeypatch, ProgramViewSet, _save_elsewhere(Program, program.pk, is_closed=True)
    )

    response = client.patch(f"/api/v1/programs/{program.pk}/{path}", data, format="json")

    assert response.status_code == 403, response.content
    assert response.json()["detail"] == IsProgramNotClosed.message


@pytest.mark.django_db
@pytest.mark.parametrize("how", ["trashed", "permanently deleted"])
def test_a_move_into_a_program_deleted_meanwhile_is_refused(
    monkeypatch: pytest.MonkeyPatch, how: str
) -> None:
    project, user, client = _member()
    target = Program.objects.create(name="Mars")
    ProgramMembership.objects.create(program=target, user=user, role=Role.ADMIN)
    commit = (
        _save_elsewhere(Program, target.pk, is_deleted=True)
        if how == "trashed"
        else _hard_delete_program(target.pk)
    )
    original = ProjectViewSet.perform_update

    def perform_update(view: Any, serializer: Any) -> None:
        commit()  # after validation accepted the target, before the write locks it
        original(view, serializer)

    monkeypatch.setattr(ProjectViewSet, "perform_update", perform_update)

    raced = _patch_project(client, project, {"program": str(target.pk)})

    assert raced.status_code == 400, raced.content
    assert set(raced.json()) == {"program"}
    if how == "trashed":
        # The refusal rolled the injected delete back; ask again with it committed.
        monkeypatch.undo()
        commit()
        late = _patch_project(client, project, {"program": str(target.pk)})
        assert (late.status_code, late.json()) == (400, raced.json())


def _baseline(**values: Any) -> tuple[Baseline, str, APIClient]:
    project, _, client = _member(role=Role.OWNER)
    baseline = Baseline.objects.create(project=project, name="Plan A", **values)
    return baseline, f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/", client


@pytest.mark.django_db
def test_a_baseline_rename_keeps_the_one_activated_meanwhile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    baseline, url, client = _baseline(is_active=True)

    def activate_another() -> None:
        Baseline.objects.filter(pk=baseline.pk).update(is_active=False)
        Baseline.objects.create(project=baseline.project, name="Plan B", is_active=True)

    _commit_after_load(monkeypatch, BaselineViewSet, activate_another)

    response = client.patch(url, {"name": "Old plan"}, format="json")

    assert response.status_code == 200, response.content
    assert dict(Baseline.objects.values_list("name", "is_active")) == {
        "Old plan": False,
        "Plan B": True,
    }


@pytest.mark.django_db
def test_a_baseline_activated_meanwhile_is_not_deleted(monkeypatch: pytest.MonkeyPatch) -> None:
    baseline, url, client = _baseline(is_active=False)
    _commit_after_load(
        monkeypatch, BaselineViewSet, _save_elsewhere(Baseline, baseline.pk, is_active=True)
    )

    response = client.delete(url)

    assert response.status_code == 409, response.content
    baseline.refresh_from_db()
    assert (baseline.is_active, baseline.is_deleted) == (True, False)


@pytest.mark.django_db
@pytest.mark.parametrize("method", ["patch", "delete"])
def test_a_write_to_a_baseline_deleted_meanwhile_is_a_404(
    monkeypatch: pytest.MonkeyPatch, method: str
) -> None:
    baseline, url, client = _baseline()
    _commit_after_load(
        monkeypatch, BaselineViewSet, _save_elsewhere(Baseline, baseline.pk, is_deleted=True)
    )

    response = getattr(client, method)(url, {"name": "Old plan"}, format="json")

    assert response.status_code == 404, response.content
