"""Undo of a bulk edit, and the project's list of undoable batches (#2792, #3392).

A bulk edit writes values, so its undo is only right if it puts back every column the
write changed — including the ones the server derived — and nothing anyone has touched
since. The list must agree with the undo endpoints about both.
"""

from __future__ import annotations

import re
import uuid
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
from trueppm_api.apps.projects.models import (
    BulkEditOperation,
    CascadeClassificationOperation,
    PasteManyOperation,
    Project,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    StructuralOperation,
    Task,
    TaskActivityEvent,
    TaskStatus,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.task_batch_services import bulk_edit_touched_ids
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

from ...test_openapi_response_conformance import (
    assert_response_matches_schema,
    load_committed_schema,
)

User = get_user_model()
pytestmark = pytest.mark.django_db

UNDO_PATH = "/api/v1/bulk-edit-operations/{id}/undo/"
LIST_PATH = "/api/v1/projects/{project_pk}/batch-operations/"


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def project() -> Project:
    return Project.objects.create(name="P", start_date=date(2030, 1, 1))


def _member(project: Project, username: str, role: int) -> Any:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def admin(project: Project) -> Any:
    return _member(project, "admin", Role.ADMIN)


@pytest.fixture
def tasks(project: Project) -> list[Task]:
    return [
        Task.objects.create(
            project=project,
            name=f"T{i}",
            wbs_path=str(i),
            duration=5,
            planned_start=date(2030, 2, i),
        )
        for i in (1, 2, 3)
    ]


def _resource(project: Project, name: str) -> Resource:
    resource = Resource.objects.create(name=name)
    ProjectResource.objects.create(project=project, resource=resource)
    return resource


def _edit(user: Any, project: Project, rows: list[Task], data: dict[str, Any]) -> Any:
    resp = _client(user).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "update", "id": str(t.pk), "data": data} for t in rows]},
        format="json",
    )
    assert resp.status_code == 207, resp.content
    assert not resp.data["rejected"], resp.data["rejected"]
    return resp.data


def _undo(user: Any, operation_id: str) -> Any:
    return _client(user).post(f"/api/v1/bulk-edit-operations/{operation_id}/undo/")


def _list(user: Any, project: Project, **params: str) -> Any:
    return _client(user).get(f"/api/v1/projects/{project.pk}/batch-operations/", params)


# ── Undo ────────────────────────────────────────────────────────────────────────


def test_undo_restores_every_value_and_answers_the_declared_shape(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    Task.objects.filter(pk=tasks[1].pk).update(duration=9)
    data = _edit(admin, project, tasks, {"duration": 12, "planned_start": "2030-03-01"})
    assert data["operation_id"] is None, "an edit creates no rows"
    assert {t.duration for t in Task.objects.filter(project=project)} == {12}

    resp = _undo(admin, data["bulk_edit_operation_id"])
    assert resp.status_code == 200, resp.content
    assert resp.data["undo"] == {"reverted": 3, "kept": 0, "refused": 0}
    assert resp.data["changed_fields"] == ["duration", "planned_start"]
    assert_response_matches_schema(load_committed_schema(), resp, UNDO_PATH, "post")
    got = {t.name: (t.duration, t.planned_start) for t in Task.objects.filter(project=project)}
    assert got == {
        "T1": (5, date(2030, 2, 1)),
        "T2": (9, date(2030, 2, 2)),
        "T3": (5, date(2030, 2, 3)),
    }


def test_undo_restores_columns_the_server_derived(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    """100 % completes a task and stamps its finish; the caller named neither column."""
    data = _edit(admin, project, tasks[:1], {"percent_complete": 100})
    edited = Task.objects.get(pk=tasks[0].pk)
    assert edited.status == TaskStatus.COMPLETE and edited.actual_finish is not None

    assert _undo(admin, data["bulk_edit_operation_id"]).status_code == 200
    back = Task.objects.get(pk=tasks[0].pk)
    assert (back.status, back.percent_complete, back.actual_finish, back.actual_start) == (
        TaskStatus.NOT_STARTED,
        0,
        None,
        None,
    )


def test_undo_does_not_start_a_task_whose_restored_start_is_past(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    Task.objects.filter(pk=tasks[0].pk).update(planned_start=date(2020, 1, 6))
    Project.objects.filter(pk=project.pk).update(start_date=date(2020, 1, 1))
    data = _edit(admin, project, tasks[:1], {"planned_start": "2030-05-01"})
    assert _undo(admin, data["bulk_edit_operation_id"]).status_code == 200
    back = Task.objects.get(pk=tasks[0].pk)
    assert (back.planned_start, back.status, back.actual_start) == (
        date(2020, 1, 6),
        TaskStatus.NOT_STARTED,
        None,
    )


def test_undo_removes_added_owners_and_restores_changed_units(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    ana, ben = _resource(project, "Ana"), _resource(project, "Ben")
    TaskResource.objects.create(task=tasks[0], resource=ana, units=Decimal("0.50"))
    TaskResource.objects.create(task=tasks[0], resource=ben, units=Decimal("0.25"))
    data = _edit(
        admin, project, tasks[:2], {"owners": [{"resource": str(ana.pk), "units": "1.00"}]}
    )
    before = Task.objects.get(pk=tasks[1].pk).server_version

    resp = _undo(admin, data["bulk_edit_operation_id"])
    assert resp.data["undo"] == {"reverted": 2, "kept": 0, "refused": 0}
    assert resp.data["changed_fields"] == ["owners"]
    held = set(TaskResource.objects.values_list("task__name", "resource__name", "units"))
    assert held == {("T1", "Ana", Decimal("0.50")), ("T1", "Ben", Decimal("0.25"))}
    assert TaskActivityEvent.objects.filter(
        task=tasks[1], event_type="assignee_removed", actor=admin
    ).exists()
    assert Task.objects.get(pk=tasks[1].pk).server_version > before


def test_a_task_changed_since_is_kept_whole(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    data = _edit(admin, project, tasks, {"duration": 12})
    row = Task.objects.get(pk=tasks[0].pk)
    row.name = "Renamed"
    row.save()
    resp = _undo(admin, data["bulk_edit_operation_id"])
    assert resp.data["undo"] == {"reverted": 2, "kept": 1, "refused": 0}
    kept = Task.objects.get(pk=tasks[0].pk)
    assert (kept.name, kept.duration) == ("Renamed", 12)


#: One UUID, as a client may legally spell it.
_ID_SPELLINGS = [
    pytest.param(str, id="canonical"),
    pytest.param(lambda pk: str(pk).upper(), id="uppercase"),
    pytest.param(lambda pk: pk.hex, id="unhyphenated"),
]


def _bulk(user: Any, project: Project, operations: list[dict[str, Any]]) -> Any:
    return _client(user).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": operations}, format="json"
    )


@pytest.mark.parametrize("op", ["update", "create"])
@pytest.mark.parametrize("spell", _ID_SPELLINGS)
def test_undo_keeps_owners_the_edit_never_touched_however_the_id_is_spelled(
    project: Project, admin: Any, tasks: list[Task], spell: Any, op: str
) -> None:
    ana, bo = _resource(project, "Ana"), _resource(project, "Bo")
    TaskResource.objects.create(task=tasks[0], resource=ana, units=Decimal("0.50"))
    owners = [{"resource": str(bo.pk), "units": "1.00"}]
    resp = _bulk(admin, project, [{"op": op, "id": spell(tasks[0].pk), "data": {"owners": owners}}])
    assert resp.status_code == 207 and not resp.data["rejected"], resp.content

    undone = _undo(admin, resp.data["bulk_edit_operation_id"])
    assert undone.status_code == 200, undone.content
    left = TaskResource.objects.filter(task=tasks[0]).values_list("resource__name", "units")
    assert list(left) == [("Ana", Decimal("0.50"))]


@pytest.mark.parametrize("respell", [p for p in _ID_SPELLINGS if p.id != "canonical"])
def test_one_task_sent_in_two_spellings_is_a_duplicate(
    project: Project, admin: Any, tasks: list[Task], respell: Any
) -> None:
    """A second row for one task would replace the values the first one recorded."""
    pk = tasks[0].pk
    resp = _bulk(
        admin,
        project,
        [
            {"op": "update", "id": str(pk), "data": {"duration": 7}},
            {"op": "update", "id": respell(pk), "data": {"duration": 9}},
        ],
    )
    assert resp.status_code == 400, resp.content
    assert "Duplicate id" in str(resp.data["operations"])
    tasks[0].refresh_from_db()
    assert tasks[0].duration == 5


def test_owners_that_were_not_read_are_not_recorded_or_removed(
    project: Project, admin: Any, tasks: list[Task], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Not knowing who owned a task before is not the same as knowing nobody did."""
    monkeypatch.setattr(
        "trueppm_api.apps.projects.task_bulk._load_owner_units", lambda operations, ctx: None
    )
    ana, bo = _resource(project, "Ana"), _resource(project, "Bo")
    TaskResource.objects.create(task=tasks[0], resource=ana, units=Decimal("0.50"))
    owners = [{"resource": str(bo.pk), "units": "1.00"}]
    data = _edit(admin, project, tasks[:1], {"duration": 8, "owners": owners})

    operation = BulkEditOperation.objects.get(pk=data["bulk_edit_operation_id"])
    assert operation.task_snapshots[str(tasks[0].pk)]["owners"] == []
    assert _undo(admin, str(operation.pk)).status_code == 200
    tasks[0].refresh_from_db()
    assert tasks[0].duration == 5
    held = TaskResource.objects.filter(task=tasks[0]).values_list("resource__name", flat=True)
    assert set(held) == {"Ana", "Bo"}


def test_a_task_with_no_recorded_version_and_no_live_row_counts_as_changed() -> None:
    """Two unknowns are not a match: the undo has no row to write to."""
    task_id = str(uuid.uuid4())
    assert bulk_edit_touched_ids({task_id: {"version": None}}, {}, {}, {}) == {task_id}


@pytest.mark.parametrize("first", ["edit", "move"])
def test_a_batch_that_edits_and_moves_a_task_undoes_the_edit_first(
    project: Project, admin: Any, tasks: list[Task], first: str
) -> None:
    """Undoing the move writes the task, so the edit's undo then sees it as changed."""
    pk = str(tasks[0].pk)
    resp = _bulk(
        admin,
        project,
        [
            {"op": "update", "id": pk, "data": {"duration": 8}},
            {"op": "reparent", "id": pk, "data": {"parent_id": str(tasks[2].pk)}},
        ],
    )
    assert resp.status_code == 207 and not resp.data["rejected"], resp.content
    move_undo = f"/api/v1/structural-operations/{resp.data['structural_operation_id']}/undo/"

    if first == "edit":
        assert _undo(admin, resp.data["bulk_edit_operation_id"]).status_code == 200
        assert _client(admin).post(move_undo).status_code == 200
    else:
        assert _client(admin).post(move_undo).status_code == 200
        assert _undo(admin, resp.data["bulk_edit_operation_id"]).status_code == 400
    tasks[0].refresh_from_db()
    assert (str(tasks[0].wbs_path), tasks[0].duration) == ("1", 5 if first == "edit" else 8)


def test_an_owner_reallocated_since_is_not_overwritten(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    """An assignment write leaves the task's version alone, so the version cannot tell."""
    ana = _resource(project, "Ana")
    data = _edit(
        admin, project, tasks[:2], {"owners": [{"resource": str(ana.pk), "units": "1.00"}]}
    )
    TaskResource.objects.filter(task=tasks[0]).update(units=Decimal("0.75"))
    resp = _undo(admin, data["bulk_edit_operation_id"])
    assert resp.data["undo"] == {"reverted": 1, "kept": 1, "refused": 0}
    assert TaskResource.objects.get().units == Decimal("0.75")


def test_second_undo_is_refused_and_writes_nothing(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    from trueppm_api.apps.projects.task_batch_services import undo_bulk_edit_operation

    op_id = _edit(admin, project, tasks, {"duration": 12})["bulk_edit_operation_id"]
    assert _undo(admin, op_id).status_code == 200
    versions = set(Task.objects.values_list("pk", "server_version"))
    assert _undo(admin, op_id).status_code == 400
    # The service under the view, which a racing second request reaches past the guard.
    operation = BulkEditOperation.objects.get(pk=op_id)
    assert undo_bulk_edit_operation(operation, None)["reverted"] == 3  # type: ignore[arg-type]
    assert set(Task.objects.values_list("pk", "server_version")) == versions


def test_undo_refusals_by_role_archive_and_project(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    op_id = _edit(admin, project, tasks, {"duration": 12})["bulk_edit_operation_id"]
    for name, role in (("mem", Role.MEMBER), ("sched", Role.SCHEDULER), ("view", Role.VIEWER)):
        assert _undo(_member(project, name, role), op_id).status_code == 403
    stranger = _member(Project.objects.create(name="Q", start_date=date(2030, 1, 1)), "q", 400)
    assert _undo(stranger, op_id).status_code == 404
    assert _client(stranger).get("/api/v1/bulk-edit-operations/").data["results"] == []
    assert _list(stranger, project).status_code == 403
    assert APIClient().post(f"/api/v1/bulk-edit-operations/{op_id}/undo/").status_code == 401
    Project.objects.filter(pk=project.pk).update(is_archived=True)
    assert _undo(admin, op_id).status_code == 403
    assert set(Task.objects.values_list("duration", flat=True)) == {12}


# ── Sprints ─────────────────────────────────────────────────────────────────────


def _sprint(project: Project, state: str) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=f"S-{state}-{uuid.uuid4().hex[:4]}",
        start_date=date(2030, 1, 1),
        finish_date=date(2030, 12, 31),
        state=state,
    )


def test_undo_withdraws_an_undecided_move_into_an_active_sprint(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    sprint = _sprint(project, SprintState.ACTIVE)
    data = _edit(admin, project, tasks[:1], {"sprint": str(sprint.pk), "duration": 7})
    assert Task.objects.get(pk=tasks[0].pk).sprint_pending

    resp = _undo(admin, data["bulk_edit_operation_id"])
    assert resp.data["undo"] == {"reverted": 1, "kept": 0, "refused": 0}
    back = Task.objects.get(pk=tasks[0].pk)
    assert (back.sprint_id, back.sprint_pending, back.duration) == (None, False, 5)
    assert SprintScopeChange.objects.get().status == ScopeChangeStatus.REVERTED


def test_undo_returns_a_committed_task_without_asking_the_team_again(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    sprint = _sprint(project, SprintState.ACTIVE)
    Task.objects.filter(pk=tasks[0].pk).update(sprint=sprint)
    data = _edit(admin, project, tasks[:1], {"sprint": None})
    assert SprintScopeChange.objects.get().status == ScopeChangeStatus.RECORDED

    _undo(admin, data["bulk_edit_operation_id"])
    back = Task.objects.get(pk=tasks[0].pk)
    assert (back.sprint_id, back.sprint_pending) == (sprint.pk, False)
    assert SprintScopeChange.objects.get().status == ScopeChangeStatus.REVERTED


def test_a_closed_sprint_is_not_rewritten(project: Project, admin: Any, tasks: list[Task]) -> None:
    sprint = _sprint(project, SprintState.PLANNED)
    Task.objects.filter(pk=tasks[0].pk).update(sprint=sprint)
    op_id = _edit(admin, project, tasks[:2], {"sprint": None, "duration": 7})[
        "bulk_edit_operation_id"
    ]
    Sprint.objects.filter(pk=sprint.pk).update(state=SprintState.COMPLETED)
    resp = _undo(admin, op_id)
    assert resp.data["undo"] == {"reverted": 1, "kept": 0, "refused": 1}
    assert Task.objects.get(pk=tasks[0].pk).duration == 7, "a refused row is untouched"


def test_an_undo_no_row_can_take_is_refused_and_stays_available(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    sprint = _sprint(project, SprintState.PLANNED)
    Task.objects.filter(pk=tasks[0].pk).update(sprint=sprint)
    op_id = _edit(admin, project, tasks[:1], {"sprint": None})["bulk_edit_operation_id"]
    Sprint.objects.filter(pk=sprint.pk).update(state=SprintState.COMPLETED)
    assert _undo(admin, op_id).status_code == 400
    assert BulkEditOperation.objects.get(pk=op_id).undone_at is None


# ── What records a row ──────────────────────────────────────────────────────────


def test_only_a_batch_that_changed_something_is_recorded(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    assert _edit(admin, project, tasks, {"duration": 5})["bulk_edit_operation_id"] is None
    created = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "create", "id": str(uuid.uuid4()), "data": {"name": "N"}}]},
        format="json",
    )
    assert created.data["operation_id"] and created.data["bulk_edit_operation_id"] is None
    assert not BulkEditOperation.objects.exists()


@pytest.mark.parametrize("unlinked", ["start_on_floor", "chain_in_list_order"])
def test_a_placement_is_undoable_unless_it_also_linked_tasks(
    project: Project, admin: Any, tasks: list[Task], unlinked: str
) -> None:
    resp = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {
            "place_by_dependencies": {
                "task_ids": [str(t.pk) for t in tasks],
                "floor_date": "2030-06-03",
                "unlinked": unlinked,
            }
        },
        format="json",
    )
    assert resp.status_code == 207, resp.content
    assert len(resp.data["placement"]["placed"]) == 3
    recorded = resp.data["bulk_edit_operation_id"] is not None
    assert recorded is (unlinked == "start_on_floor")


def test_a_rejected_row_is_not_in_the_ledger(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    resp = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {
            "operations": [
                {"op": "update", "id": str(tasks[0].pk), "data": {"duration": 8}},
                {"op": "update", "id": str(tasks[1].pk), "data": {"duration": -4}},
            ]
        },
        format="json",
    )
    assert len(resp.data["rejected"]) == 1
    assert set(BulkEditOperation.objects.get().task_snapshots) == {str(tasks[0].pk)}


def test_undo_recalculates_and_broadcasts_after_commit(
    project: Project,
    admin: Any,
    tasks: list[Task],
    monkeypatch: pytest.MonkeyPatch,
    django_capture_on_commit_callbacks: Any,
) -> None:
    from trueppm_api.apps.scheduling.models import ScheduleRequest

    op_id = _edit(admin, project, tasks, {"duration": 12})["bulk_edit_operation_id"]
    # The engine runs once for three rows edited together, and once for their undo.
    assert ScheduleRequest.objects.filter(project=project).count() == 1
    ScheduleRequest.objects.all().delete()
    sent: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        "trueppm_api.apps.sync.broadcast.broadcast_board_event",
        lambda pid, event, payload, **kw: sent.append((event, payload)),
    )
    with django_capture_on_commit_callbacks(execute=False) as callbacks:
        assert _undo(admin, op_id).status_code == 200
        assert sent == []
    for callback in callbacks:
        callback()
    bulk = [p for e, p in sent if e == "tasks_bulk_mutated"]
    assert len(bulk) == 1 and set(bulk[0]["task_ids"]) == {str(t.pk) for t in tasks}
    assert ScheduleRequest.objects.filter(project=project).count() == 1


def test_undo_puts_back_a_declared_structure_role(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    """An edit of that field alone is recorded too, not dropped without a word."""
    op_id = _edit(admin, project, tasks[:2], {"structure_role": "container"})[
        "bulk_edit_operation_id"
    ]
    [row] = _list(admin, project).data["results"]
    assert row["changed_fields"] == ["structure_role"]
    assert _undo(admin, op_id).data["undo"] == {"reverted": 2, "kept": 0, "refused": 0}
    assert set(Task.objects.values_list("structure_role", flat=True)) == {"work"}


def test_undo_does_not_call_a_row_work_once_it_has_children(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    op_id = _edit(admin, project, tasks[:2], {"structure_role": "container"})[
        "bulk_edit_operation_id"
    ]
    Task.objects.create(project=project, name="Child", wbs_path="1.1", duration=1)
    assert _undo(admin, op_id).data["undo"] == {"reverted": 1, "kept": 0, "refused": 1}
    roles = dict(
        Task.objects.filter(pk__in=[t.pk for t in tasks]).values_list("name", "structure_role")
    )
    assert roles == {"T1": "container", "T2": "work", "T3": "work"}


# ── A recalculation is not somebody's edit ──────────────────────────────────────


@pytest.fixture
def rolled_up_phase(project: Project, admin: Any) -> tuple[Task, str]:
    """A phase and its child edited together, then recalculated. Finishing the child
    completes the phase, which moves the phase's version."""
    from trueppm_api.apps.scheduling.tasks import recalculate_schedule

    phase = Task.objects.create(project=project, name="Phase", wbs_path="1", duration=5)
    child = Task.objects.create(project=project, name="Child", wbs_path="1.1", duration=5)
    resp = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {
            "operations": [
                {"op": "update", "id": str(phase.pk), "data": {"notes": "edited"}},
                {"op": "update", "id": str(child.pk), "data": {"percent_complete": 100}},
            ]
        },
        format="json",
    )
    assert not resp.data["rejected"], resp.data
    before = Task.objects.get(pk=phase.pk)
    recalculate_schedule.apply(args=[str(project.pk)])
    after = Task.objects.get(pk=phase.pk)
    assert after.server_version > before.server_version, "the roll-up must move the version"
    assert after.status == TaskStatus.COMPLETE
    return after, resp.data["bulk_edit_operation_id"]


def test_a_phase_only_the_roll_up_touched_is_still_undone(
    project: Project, admin: Any, rolled_up_phase: tuple[Task, str]
) -> None:
    phase, op_id = rolled_up_phase
    assert _list(admin, project).data["results"][0]["would_keep_count"] == 0
    assert _undo(admin, op_id).data["undo"] == {"reverted": 2, "kept": 0, "refused": 0}
    assert Task.objects.get(pk=phase.pk).notes == ""
    assert Task.objects.get(name="Child").percent_complete == 0


def test_a_phase_somebody_also_edited_is_kept(
    project: Project, admin: Any, rolled_up_phase: tuple[Task, str]
) -> None:
    phase, op_id = rolled_up_phase
    phase.notes = "newer"
    phase.save()
    assert _list(admin, project).data["results"][0]["would_keep_count"] == 1
    assert _undo(admin, op_id).data["undo"] == {"reverted": 1, "kept": 1, "refused": 0}
    assert Task.objects.get(pk=phase.pk).notes == "newer"


def test_an_accepted_sprint_move_is_not_mistaken_for_a_recalculation(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    """A write that moves the version without a person's save still counts as a change."""
    op_id = _edit(admin, project, tasks[:2], {"duration": 12})["bulk_edit_operation_id"]
    row = Task.objects.get(pk=tasks[0].pk)
    Task.objects.filter(pk=row.pk).update(
        sprint=_sprint(project, SprintState.ACTIVE), server_version=row.server_version + 1
    )
    assert _undo(admin, op_id).data["undo"] == {"reverted": 1, "kept": 1, "refused": 0}


# ── Undos that would reverse nothing ────────────────────────────────────────────


def test_a_bulk_edit_undo_with_every_task_changed_is_refused_and_stays_available(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    op_id = _edit(admin, project, tasks[:1], {"duration": 12})["bulk_edit_operation_id"]
    Task.objects.get(pk=tasks[0].pk).save()
    assert _undo(admin, op_id).status_code == 400
    assert BulkEditOperation.objects.get(pk=op_id).undone_at is None


def _ledger(kind: str, project: Project, user: Any, rows: list[Task]) -> tuple[Any, str]:
    """One batch that created ``rows``, and the endpoint that undoes it."""
    versions = dict(Task.objects.values_list("pk", "server_version"))
    snapshot = {str(t.pk): versions[t.pk] for t in rows}
    if kind == "paste":
        op: Any = PasteManyOperation.objects.create(
            project=project, applied_by=user, created_task_versions=snapshot
        )
        return op, f"/api/v1/paste-many-operations/{op.pk}/undo/"
    if kind == "template":
        # A template's rows carry no `edited_at` until somebody saves one.
        Task.objects.filter(pk__in=snapshot).update(edited_at=None)
        op = TemplateApplication.objects.create(
            project=project,
            applied_by=user,
            status=TemplateApplicationStatus.SUCCESS,
            created_task_ids=list(snapshot),
        )
        return op, f"/api/v1/template-applications/{op.pk}/undo/"
    op = CsvImportRequest.objects.create(
        project=project,
        initiated_by=user,
        filename="plan.csv",
        file_content_b64="",
        status=CsvImportStatus.DONE,
        created_task_versions=snapshot,
    )
    return op, f"/api/v1/projects/{project.pk}/import/csv/{op.pk}/undo/"


DELETE_KINDS = ("paste", "template", "csv_import")


@pytest.mark.parametrize("kind", DELETE_KINDS)
@pytest.mark.parametrize("change", ["edited child", "new child"])
def test_the_list_offers_no_undo_that_would_delete_nothing(
    project: Project, admin: Any, kind: str, change: str
) -> None:
    """A delete takes the subtree, so an unchanged parent of a surviving row stays too."""
    parent = Task.objects.create(project=project, name="A", wbs_path="1", duration=1)
    rows = [parent]
    if change == "edited child":
        rows.append(Task.objects.create(project=project, name="B", wbs_path="1.1", duration=1))
    op, url = _ledger(kind, project, admin, rows)
    if change == "edited child":
        Task.objects.get(pk=rows[1].pk).save()
    else:
        Task.objects.create(project=project, name="Mine", wbs_path="1.1", duration=1)

    [row] = _list(admin, project).data["results"]
    assert (row["would_keep_count"], row["undo_blocked_reason"]) == (len(rows), "rows_changed")

    refused = _client(admin).post(url)
    assert refused.status_code == 400 and "nothing left to undo" in str(refused.data)
    op.refresh_from_db()
    assert op.undone_at is None, "a call that did nothing must not use up the undo"
    assert not Task.objects.filter(is_deleted=True).exists()


@pytest.mark.parametrize("kind", DELETE_KINDS)
def test_the_list_counts_exactly_what_a_delete_undo_keeps(
    project: Project, admin: Any, kind: str
) -> None:
    rows = [
        Task.objects.create(project=project, name=p, wbs_path=p, duration=1)
        for p in ("1", "1.1", "1.2", "2", "3", "3.1")
    ]
    # Another batch on the page, so a set judged against its neighbor's rows would show.
    _ledger("paste", project, admin, rows[:1])
    _, url = _ledger(kind, project, admin, rows)
    Task.objects.get(pk=rows[1].pk).save()
    Task.objects.get(pk=rows[3].pk).soft_delete()

    listed = _list(admin, project).data["results"][0]
    assert (listed["would_keep_count"], listed["is_undoable"]) == (3, True)
    assert _client(admin).post(url).data["undo"] == {"deleted": 3, "kept": 3}
    live = set(Task.objects.filter(is_deleted=False).values_list("name", flat=True))
    assert live == {"1", "1.1"}


# ── Who may learn what ──────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "collection",
    [
        "paste-many-operations",
        "bulk-edit-operations",
        "cascade-classification-operations",
        "template-applications",
    ],
)
def test_a_ledger_names_its_author_only_to_admins_and_the_author(
    project: Project, admin: Any, collection: str
) -> None:
    author = _member(project, "author", Role.MEMBER)
    model, extra = {
        "paste-many-operations": (PasteManyOperation, {}),
        "bulk-edit-operations": (BulkEditOperation, {}),
        "cascade-classification-operations": (
            CascadeClassificationOperation,
            {"subtree_id": uuid.uuid4()},
        ),
        "template-applications": (TemplateApplication, {}),
    }[collection]
    op = model.objects.create(project=project, applied_by=author, **extra)
    for user, expected in (
        (admin, author.pk),
        (author, author.pk),
        (_member(project, "sched", Role.SCHEDULER), None),
        (_member(project, "view", Role.VIEWER), None),
    ):
        client = _client(user)
        [listed] = client.get(f"/api/v1/{collection}/").data["results"]
        detail = client.get(f"/api/v1/{collection}/{op.pk}/").data
        assert (listed["applied_by"], detail["applied_by"]) == (expected, expected)


def test_an_import_file_name_is_shown_only_to_those_who_can_read_the_import(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    _one_of_each(project, admin, Task.objects.get(pk=tasks[0].pk))
    labels = {}
    for name, role in (("v", Role.VIEWER), ("m", Role.MEMBER), ("s", Role.SCHEDULER)):
        rows = _list(_member(project, name, role), project).data["results"]
        labels[name] = {r["kind"]: r["label"] for r in rows}
    assert [labels[n]["csv_import"] for n in "vms"] == ["", "", "plan.csv"]
    assert {labels[n]["template"] for n in "vms"} == {"Skeleton"}


# ── Locks ───────────────────────────────────────────────────────────────────────


_ROW_LOCK = re.compile(r"FOR (NO KEY )?UPDATE")


def _position(queries: CaptureQueriesContext, table: str, verb: str) -> int:
    """Where the first ``verb`` on ``table`` ran; for ``SELECT``, the first locking one."""
    return next(
        i
        for i, q in enumerate(queries.captured_queries)
        if re.match(rf'{verb}\b.*?(FROM |UPDATE )?"{table}"', q["sql"])
        and (verb != "SELECT" or (f'FROM "{table}"' in q["sql"] and _ROW_LOCK.search(q["sql"])))
    )


def test_undo_locks_the_tasks_then_their_assignments_before_reading_units(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    ana = _resource(project, "Ana")
    op_id = _edit(
        admin, project, tasks[:1], {"owners": [{"resource": str(ana.pk), "units": "1.00"}]}
    )["bulk_edit_operation_id"]
    table = TaskResource._meta.db_table
    with CaptureQueriesContext(connection) as queries:
        assert _undo(admin, op_id).status_code == 200
    reads = [q["sql"] for q in queries.captured_queries if f'FROM "{table}"' in q["sql"]]
    assert _ROW_LOCK.search(reads[0]), "the first read of the units must hold the rows"
    task_lock = _position(queries, Task._meta.db_table, "SELECT")
    assert task_lock < _position(queries, table, "SELECT")


@pytest.mark.parametrize(
    ("method", "verb"), [("post", "INSERT"), ("patch", "UPDATE"), ("delete", "DELETE")]
)
def test_a_single_assignment_write_locks_the_task_first(
    project: Project, admin: Any, tasks: list[Task], method: str, verb: str
) -> None:
    """The same order as the batch writes, or the two could wait on each other."""
    ana = _resource(project, "Ana")
    path, body = "/api/v1/task-resources/", {"units": "0.50"}
    if method == "post":
        body |= {"task": str(tasks[0].pk), "resource": str(ana.pk)}
    else:
        row = TaskResource.objects.create(task=tasks[0], resource=ana, units=Decimal("1.00"))
        path += f"{row.pk}/"
    with CaptureQueriesContext(connection) as queries:
        resp = getattr(_client(admin), method)(path, body, format="json")
    assert resp.status_code in (200, 201, 204), resp.content
    write = _position(queries, TaskResource._meta.db_table, verb)
    assert _position(queries, Task._meta.db_table, "SELECT") < write


def test_taking_a_person_off_the_roster_locks_their_tasks_first(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    ana = _resource(project, "Ana")
    for task in tasks[:2]:
        TaskResource.objects.create(task=task, resource=ana, units=Decimal("1.00"))
    roster = ProjectResource.objects.get(project=project, resource=ana)
    with CaptureQueriesContext(connection) as queries:
        resp = _client(admin).delete(f"/api/v1/project-resources/{roster.pk}/?force=true")
    assert resp.status_code == 200, resp.content
    write = _position(queries, TaskResource._meta.db_table, "DELETE")
    assert _position(queries, Task._meta.db_table, "SELECT") < write


# ── The list ────────────────────────────────────────────────────────────────────


def _one_of_each(project: Project, user: Any, task: Task) -> None:
    snapshot = {str(task.pk): task.server_version}
    PasteManyOperation.objects.create(
        project=project, applied_by=user, created_task_versions=snapshot
    )
    BulkEditOperation.objects.create(
        project=project,
        applied_by=user,
        task_snapshots={
            str(task.pk): {"version": task.server_version, "before": {"duration": 1}, "owners": []}
        },
    )
    CascadeClassificationOperation.objects.create(
        project=project,
        applied_by=user,
        subtree_id=task.pk,
        task_snapshots={str(task.pk): {"version": task.server_version, "before": {}}},
    )
    TemplateApplication.objects.create(
        project=project,
        applied_by=user,
        template_name="Skeleton",
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=[uuid.uuid4()],
    )
    CsvImportRequest.objects.create(
        project=project,
        initiated_by=user,
        filename="plan.csv",
        file_content_b64="",
        status=CsvImportStatus.DONE,
        created_task_versions=snapshot,
    )
    StructuralOperation.objects.create(project=project, applied_by=user, kind="indent")


def test_list_covers_every_batch_kind_and_matches_the_schema(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    task = Task.objects.get(pk=tasks[0].pk)
    _one_of_each(project, admin, task)
    other = Project.objects.create(name="Other", start_date=date(2030, 1, 1))
    PasteManyOperation.objects.create(project=other, created_task_versions={"x": 1})

    resp = _list(admin, project)
    assert resp.status_code == 200, resp.content
    assert_response_matches_schema(load_committed_schema(), resp, LIST_PATH)
    rows = {r["kind"]: r for r in resp.data["results"]}
    assert set(rows) == {"paste", "bulk_edit", "classification", "template", "csv_import"}
    assert len(resp.data["results"]) == 5
    assert rows["csv_import"]["label"] == "plan.csv" and rows["template"]["label"] == "Skeleton"
    assert rows["bulk_edit"]["changed_fields"] == ["duration"]
    assert all(rows[k]["is_undoable"] for k in ("paste", "bulk_edit", "classification"))
    # The template's one task no longer exists, so undoing it would reverse nothing.
    assert rows["template"]["undo_blocked_reason"] == "rows_changed"


def test_list_reports_changed_undone_forbidden_and_archived(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    op_id = _edit(admin, project, tasks, {"duration": 12})["bulk_edit_operation_id"]
    for task in tasks[:2]:
        Task.objects.get(pk=task.pk).save()
    [row] = _list(admin, project).data["results"]
    assert (row["task_count"], row["would_keep_count"], row["is_undoable"]) == (3, 2, True)

    member = _member(project, "mem", Role.MEMBER)
    [seen] = _list(member, project).data["results"]
    assert seen["undo_blocked_reason"] == "forbidden"
    assert seen["applied_by"] is None, "a member does not learn who made a batch"
    assert row["applied_by"]["display_name"] == "admin"

    Project.objects.filter(pk=project.pk).update(is_archived=True)
    assert _list(admin, project).data["results"][0]["undo_blocked_reason"] == "project_archived"
    Project.objects.filter(pk=project.pk).update(is_archived=False)

    _undo(admin, op_id)
    [done] = _list(admin, project).data["results"]
    assert done["undo_blocked_reason"] == "already_undone" and done["undone_at"]
    assert done["undo_result"] == {"reversed": 1, "kept": 2}
    assert done["would_keep_count"] is None


def test_list_pages_without_loss_and_stops_at_the_retention_window(
    project: Project, admin: Any, tasks: list[Task], settings: Any
) -> None:
    settings.TRUEPPM_BATCH_OPERATION_RETENTION_DAYS = 30
    now = timezone.now()
    for i in range(30):
        op = PasteManyOperation.objects.create(
            project=project, applied_by=admin, created_task_versions={str(tasks[0].pk): 1}
        )
        # Pairs share an instant, so the page boundary falls inside a tie.
        PasteManyOperation.objects.filter(pk=op.pk).update(
            created_at=now - timedelta(days=(i + 1) // 2 + 0.5)
        )
    old = PasteManyOperation.objects.create(project=project, created_task_versions={"x": 1})
    PasteManyOperation.objects.filter(pk=old.pk).update(created_at=now - timedelta(days=31))

    first = _list(admin, project).json()
    second = _list(admin, project, cursor=first["next_cursor"]).json()
    ids = [r["id"] for r in first["results"] + second["results"]]
    assert (len(first["results"]), len(ids), len(set(ids))) == (25, 30, 30)
    assert second["next_cursor"] is None and str(old.pk) not in ids
    assert _list(admin, project, cursor="yesterday").status_code == 400


def test_list_query_count_does_not_grow_with_rows(
    project: Project, admin: Any, tasks: list[Task]
) -> None:
    task = Task.objects.get(pk=tasks[0].pk)
    _one_of_each(project, admin, task)
    # Moved versions, so the read that tells a roll-up from an edit runs in both.
    task.save()
    client = _client(admin)
    url = f"/api/v1/projects/{project.pk}/batch-operations/"
    with CaptureQueriesContext(
        connection,
    ) as few:
        client.get(url)
    for _ in range(4):
        _one_of_each(project, admin, task)
        task.save()
    with CaptureQueriesContext(connection) as many:
        client.get(url)
    assert len(many) == len(few)


def test_purge_deletes_old_bulk_edit_rows(project: Project, settings: Any) -> None:
    from trueppm_api.apps.projects.tasks import _do_purge_expired_batch_operations

    settings.TRUEPPM_BATCH_OPERATION_RETENTION_DAYS = 30
    old = BulkEditOperation.objects.create(project=project)
    fresh = BulkEditOperation.objects.create(project=project)
    BulkEditOperation.objects.filter(pk=old.pk).update(
        created_at=timezone.now() - timedelta(days=31)
    )
    _do_purge_expired_batch_operations()
    assert list(BulkEditOperation.objects.values_list("pk", flat=True)) == [fresh.pk]
