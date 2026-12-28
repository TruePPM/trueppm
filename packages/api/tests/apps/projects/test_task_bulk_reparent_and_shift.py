"""The ``reparent`` op and the relative date shift on ``tasks/bulk/`` (#2791, ADR-1732)."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    ChangesetEntry,
    Dependency,
    Project,
    StructuralOperation,
    StructureRole,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.task_bulk import MAX_SHIFT_DAYS

pytestmark = pytest.mark.django_db

User = get_user_model()

#: Far enough ahead that no shift in these tests lands on or before today, which would
#: start the task (#336).
MONDAY = date(2099, 1, 5)


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Moves", start_date=date(2026, 1, 5), calendar=calendar)


def _client(project: Project, username: str, role: int) -> APIClient:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def owner(project: Project) -> APIClient:
    return _client(project, "owner", Role.OWNER)


def _tasks(project: Project, *paths: str) -> dict[str, Task]:
    return {
        p: Task.objects.create(project=project, name=f"T{p}", duration=1, wbs_path=p) for p in paths
    }


def _shape(project: Project) -> dict[str, str]:
    rows = Task.objects.filter(project=project, is_deleted=False)
    return {name: str(path) for name, path in rows.values_list("name", "wbs_path")}


def _bulk(client: APIClient, project: Project, operations: list[dict[str, Any]], **kw: Any) -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        return client.post(
            f"/api/v1/projects/{project.pk}/tasks/bulk/",
            {"operations": operations},
            format="json",
            **kw,
        )


def _move(task: Task, parent: Task | None) -> dict[str, Any]:
    data = {"parent_id": str(parent.pk) if parent else None}
    return {"op": "reparent", "id": str(task.pk), "data": data}


def _shift(task: Task, days: int) -> dict[str, Any]:
    data = {"planned_start": {"shift_days": days}}
    return {"op": "update", "id": str(task.pk), "data": data}


# ---------------------------------------------------------------------------
# reparent: where rows land
# ---------------------------------------------------------------------------


def test_rows_move_under_a_phase_in_the_order_sent(owner: APIClient, project: Project) -> None:
    """The subtree comes along and both levels end numbered without a gap."""
    t = _tasks(project, "1", "1.1", "1.2", "1.2.1", "1.3", "1.4", "2", "2.1")

    r = _bulk(owner, project, [_move(t["1.2"], t["2"]), _move(t["1.1"], t["2"])])

    assert r.status_code == 207, r.data
    assert r.data["rejected"] == []
    assert [(e["op"], e["outcome"]) for e in r.data["applied"]] == [("reparent", "updated")] * 2
    assert [e["task"]["wbs_path"] for e in r.data["applied"]] == ["2.2", "2.3"]
    assert _shape(project) == {
        "T1": "1",
        "T1.3": "1.1",
        "T1.4": "1.2",
        "T2": "2",
        "T2.1": "2.1",
        "T1.2": "2.2",
        "T1.2.1": "2.2.1",
        "T1.1": "2.3",
    }


def test_the_batch_ends_where_single_moves_would(owner: APIClient, project: Project) -> None:
    """Closing the gaps once at the end gives the same outline as closing them per move.

    The moves leave the root level, which renumbers the destination itself, and go through
    a parent that another move of the batch relocates.
    """
    paths = ("1", "2", "3", "3.1", "4", "4.1", "4.2", "5")
    moves = (("1", "3"), ("4.1", "3"), ("4", "3.1"), ("2", "4"), ("3.1", None))
    t = _tasks(project, *paths)
    twin = Project.objects.create(name="Twin", start_date=date(2026, 1, 5))
    ProjectMembership.objects.create(
        project=twin, user=User.objects.get(username="owner"), role=Role.OWNER
    )
    u = _tasks(twin, *paths)

    r = _bulk(owner, project, [_move(t[a], t[b] if b else None) for a, b in moves])
    assert r.data["rejected"] == [], r.data
    for a, b in moves:
        single = owner.post(
            f"/api/v1/projects/{twin.pk}/tasks/{u[a].pk}/reparent/",
            {"new_parent_id": str(u[b].pk) if b else None},
            format="json",
        )
        assert single.status_code == 200, single.data

    assert _shape(project) == _shape(twin)


def test_null_moves_a_row_to_the_root(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "1.1", "2")
    r = _bulk(owner, project, [_move(t["1.1"], None)])
    assert r.data["rejected"] == []
    assert _shape(project) == {"T1": "1", "T2": "2", "T1.1": "3"}


def test_moving_a_subtask_closes_its_own_level(owner: APIClient, project: Project) -> None:
    """``structural_parent`` skips subtasks, so the vacated level is found by path."""
    t = _tasks(project, "1", "1.1", "1.2", "3")
    Task.objects.filter(pk__in=[t["1.1"].pk, t["1.2"].pk]).update(is_subtask=True)
    r = _bulk(owner, project, [_move(t["1.1"], t["3"])])
    assert r.data["rejected"] == [], r.data
    assert _shape(project) == {"T1": "1", "T1.2": "1.1", "T3": "3", "T1.1": "3.1"}


def test_a_new_phase_is_declared_and_the_emptied_one_reverts(
    owner: APIClient, project: Project
) -> None:
    t = _tasks(project, "1", "2")
    child = _tasks(project, "3")["3"]
    _bulk(owner, project, [_move(child, t["1"])])
    t["1"].refresh_from_db()
    assert t["1"].structure_role == StructureRole.CONTAINER

    _bulk(owner, project, [_move(child, t["2"])])
    t["1"].refresh_from_db()
    t["2"].refresh_from_db()
    assert t["1"].structure_role == StructureRole.WORK
    assert t["2"].structure_role == StructureRole.CONTAINER


def test_a_move_to_the_same_parent_is_unchanged(owner: APIClient, project: Project) -> None:
    """Replaying a move is harmless: nothing is written, announced or recorded."""
    t = _tasks(project, "1", "1.1", "1.2")
    r = _bulk(owner, project, [_move(t["1.1"], t["1"])])
    assert [e["outcome"] for e in r.data["applied"]] == ["unchanged"]
    assert r.data["structural_operation_id"] is None
    assert not StructuralOperation.objects.exists()
    assert _shape(project) == {"T1": "1", "T1.1": "1.1", "T1.2": "1.2"}


# ---------------------------------------------------------------------------
# reparent: refusals are per row
# ---------------------------------------------------------------------------


def test_each_refused_move_is_its_own_row(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "1.1", "2", "3", "4", "5", "6", "7")
    Task.objects.filter(pk=t["2"].pk).update(is_milestone=True, duration=0)
    other = Project.objects.create(name="Other", start_date=date(2026, 1, 5))
    foreign = Task.objects.create(project=other, name="F", duration=1, wbs_path="1")

    ops = [
        _move(t["1"], t["1.1"]),
        _move(t["3"], t["2"]),
        _move(t["4"], foreign),
        {"op": "reparent", "id": str(t["5"].pk), "data": {"parent_id": "nope"}},
        {"op": "reparent", "id": str(t["6"].pk), "data": {}},
        {"op": "reparent", "id": str(uuid.uuid4()), "data": {"parent_id": None}},
        {"op": "reparent", "id": str(foreign.pk), "data": {"parent_id": None}},
        _move(t["7"], t["1"]),
    ]
    r = _bulk(owner, project, ops)

    assert r.status_code == 207
    assert [(e["index"], e["code"]) for e in r.data["rejected"]] == [
        (0, "invalid"),
        (1, "invalid"),
        (2, "not_found"),
        (3, "malformed_id"),
        (4, "invalid"),
        (5, "not_found"),
        (6, "not_found"),
    ]
    assert [e["index"] for e in r.data["applied"]] == [7]
    foreign.refresh_from_db()
    assert str(foreign.wbs_path) == "1"
    assert _shape(project)["T7"] == "1.2"


def test_an_unknown_field_is_refused_rather_than_ignored(
    owner: APIClient, project: Project
) -> None:
    """``new_parent_id`` is the single-row spelling; ignoring it would read as "root"."""
    t = _tasks(project, "1", "1.1")
    op = {"op": "reparent", "id": str(t["1.1"].pk), "data": {"new_parent_id": None}}
    r = _bulk(owner, project, [op])
    assert r.data["rejected"][0]["code"] == "invalid"
    assert _shape(project)["T1.1"] == "1.1"


def test_a_move_the_schedule_cannot_take_is_refused(owner: APIClient, project: Project) -> None:
    """The link guards of the single-row endpoint, here one row of a batch.

    The second refusal exists only because of the first applied move: T3 becomes a phase
    in this batch, so the check has to read what the batch has already written.
    """
    t = _tasks(project, "1", "2", "3", "4", "5")
    Dependency.objects.create(predecessor=t["1"], successor=t["5"], dep_type="SS", lag=0)
    Dependency.objects.create(predecessor=t["3"], successor=t["5"], dep_type="FS", lag=0)

    ops = [_move(t["2"], t["1"]), _move(t["4"], t["3"]), _move(t["5"], t["3"])]
    r = _bulk(owner, project, ops)

    assert [(e["index"], e["code"]) for e in r.data["rejected"]] == [(0, "invalid"), (2, "invalid")]
    assert [e["index"] for e in r.data["applied"]] == [1]
    assert _shape(project) == {"T1": "1", "T2": "2", "T3": "3", "T4": "3.1", "T5": "4"}


def test_a_move_only_the_engine_refuses_costs_only_its_own_row(
    owner: APIClient, project: Project
) -> None:
    """A phase linked Finish-to-Start to T4 and a child linked to it Start-to-Start resolve
    to one pair of tasks. No narrower guard names that, so the batch's one engine check
    fails, and the rows are applied again one at a time.

    The updates prove the second pass reads rows afresh: the first one was rolled back.
    """
    t = _tasks(project, "1", "1.1", "2", "3", "4", "5")
    Dependency.objects.create(predecessor=t["1"], successor=t["4"], dep_type="FS", lag=0)
    Dependency.objects.create(predecessor=t["2"], successor=t["4"], dep_type="SS", lag=0)
    versions = dict(Task.objects.filter(project=project).values_list("name", "server_version"))

    ops = [
        {"op": "update", "id": str(t["5"].pk), "data": {"duration": 9}},
        _move(t["3"], t["1"]),
        _move(t["2"], t["1"]),
        {"op": "update", "id": str(t["3"].pk), "data": {"duration": 8}},
    ]
    r = _bulk(owner, project, ops)

    assert [(e["index"], e["code"]) for e in r.data["rejected"]] == [(2, "invalid")]
    assert "recalculated" in r.data["rejected"][0]["message"]
    assert [e["index"] for e in r.data["applied"]] == [0, 1, 3]
    assert _shape(project) == {
        "T1": "1",
        "T1.1": "1.1",
        "T3": "1.2",
        "T2": "2",
        "T4": "3",
        "T5": "4",
    }
    t["5"].refresh_from_db()
    assert t["5"].duration == 9
    # One update, then one renumber (5 to 4), and nothing left over from the first pass.
    assert t["5"].server_version == versions["T5"] + 2
    assert StructuralOperation.objects.get().anchor_task_ids == [t["3"].pk]


def test_a_member_moves_only_their_own_rows(project: Project) -> None:
    client = _client(project, "member", Role.MEMBER)
    t = _tasks(project, "1", "2", "3")
    Task.objects.filter(pk=t["2"].pk).update(assignee=User.objects.get(username="member"))

    r = _bulk(client, project, [_move(t["2"], t["1"]), _move(t["3"], t["1"])])

    assert [e["index"] for e in r.data["applied"]] == [0]
    assert [(e["index"], e["code"]) for e in r.data["rejected"]] == [(1, "forbidden")]
    assert _shape(project) == {"T1": "1", "T2": "1.1", "T3": "2"}


@pytest.mark.parametrize("role", [Role.VIEWER, Role.SCHEDULER])
def test_roles_that_cannot_author_the_plan_get_403(project: Project, role: int) -> None:
    client = _client(project, "reader", role)
    t = _tasks(project, "1", "2")
    assert _bulk(client, project, [_move(t["2"], t["1"])]).status_code == 403
    assert _shape(project) == {"T1": "1", "T2": "2"}


@pytest.mark.parametrize(
    "other",
    [{"op": "create", "data": {"name": "New", "duration": 1}}, {"op": "delete"}],
    ids=["create", "delete"],
)
def test_moves_do_not_share_a_batch_with_creates_or_deletes(
    owner: APIClient, project: Project, other: dict[str, Any]
) -> None:
    t = _tasks(project, "1", "2", "3")
    if other["op"] == "delete":
        other = {**other, "id": str(t["3"].pk)}
    r = _bulk(owner, project, [_move(t["2"], t["1"]), other])
    assert r.status_code == 400
    assert "not create or delete" in str(r.data)
    assert _shape(project) == {"T1": "1", "T2": "2", "T3": "3"}


# ---------------------------------------------------------------------------
# reparent beside updates
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("move_first", [True, False])
def test_one_batch_moves_and_updates_the_same_rows(
    owner: APIClient, project: Project, move_first: bool
) -> None:
    """An update after a move must not save the path it loaded before the move."""
    t = _tasks(project, "1", "1.1", "1.2", "1.3", "2")
    moves = [_move(t["1.1"], t["2"]), _move(t["1.2"], t["2"])]
    updates = [
        {"op": "update", "id": str(t[p].pk), "data": {"duration": 7}} for p in ("1.1", "1.2", "1.3")
    ]
    r = _bulk(owner, project, [*moves, *updates] if move_first else [*updates, *moves])

    assert r.data["rejected"] == [], r.data
    assert len(r.data["applied"]) == 5
    assert _shape(project) == {"T1": "1", "T1.3": "1.1", "T2": "2", "T1.1": "2.1", "T1.2": "2.2"}
    assert set(
        Task.objects.filter(project=project, wbs_path__in=["1.1", "2.1", "2.2"]).values_list(
            "duration", flat=True
        )
    ) == {7}


def test_updating_a_row_a_move_carried_keeps_its_new_path(
    owner: APIClient, project: Project
) -> None:
    """The child is not named by the move, so only a re-read gives it its new path."""
    t = _tasks(project, "1", "1.1", "1.1.1", "2")
    update = {"op": "update", "id": str(t["1.1.1"].pk), "data": {"duration": 7}}
    r = _bulk(owner, project, [_move(t["1.1"], t["2"]), update])

    assert r.data["rejected"] == [], r.data
    assert _shape(project) == {"T1": "1", "T2": "2", "T1.1": "2.1", "T1.1.1": "2.1.1"}
    assert Task.objects.get(pk=t["1.1.1"].pk).duration == 7


def test_two_moves_of_one_row_are_refused(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "2", "3")
    assert _bulk(owner, project, [_move(t["3"], t["1"]), _move(t["3"], t["2"])]).status_code == 400


# ---------------------------------------------------------------------------
# reparent: what follows the write
# ---------------------------------------------------------------------------


def test_one_undo_reverses_every_move_of_the_batch(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "1.1", "1.2", "1.3", "1.3.1", "2", "2.1", "3")
    before = _shape(project)
    ops = [_move(t["1.1"], t["2"]), _move(t["1.3"], t["2"]), _move(t["1"], t["3"])]
    r = _bulk(owner, project, ops)
    assert r.data["rejected"] == [], r.data
    assert r.data["operation_id"] is None

    row = StructuralOperation.objects.get()
    assert str(row.pk) == r.data["structural_operation_id"]
    assert row.kind == "reparent"
    assert set(row.anchor_task_ids) == {t["1.1"].pk, t["1.3"].pk, t["1"].pk}

    with (
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        undone = owner.post(f"/api/v1/structural-operations/{row.pk}/undo/", {}, format="json")
    assert undone.status_code == 200, undone.data
    assert _shape(project) == before


def test_a_member_can_undo_the_moves_they_made(project: Project) -> None:
    """``can_undo`` answers for the create ledger, whose floor is higher."""
    client = _client(project, "member", Role.MEMBER)
    t = _tasks(project, "1", "2")
    Task.objects.filter(pk=t["2"].pk).update(assignee=User.objects.get(username="member"))
    r = _bulk(client, project, [_move(t["2"], t["1"])])
    assert r.data["can_undo"] is False
    url = f"/api/v1/structural-operations/{r.data['structural_operation_id']}/undo/"
    with (
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        assert client.post(url, {}, format="json").status_code == 200
    assert _shape(project) == {"T1": "1", "T2": "2"}


def test_moves_recalculate_once_and_announce_after_commit(
    owner: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: Callable[..., AbstractContextManager[list[Any]]],
) -> None:
    t = _tasks(project, "1", "1.1", "1.2", "1.3", "2")
    url = f"/api/v1/projects/{project.pk}/tasks/bulk/"
    body = {"operations": [_move(t["1.1"], t["2"]), _move(t["1.2"], t["2"])]}
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as recalc,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as sent,
    ):
        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            assert owner.post(url, body, format="json").status_code == 207
        assert not sent.called, "nothing is announced before the commit"
        for callback in callbacks:
            callback()

    recalc.assert_called_once_with(str(project.pk))
    events = [(c.args[1], c.args[2]) for c in sent.call_args_list]
    # T1.3 was renumbered and no op named it, which `tasks_restructured` covers.
    assert [e for e, _ in events].count("tasks_restructured") == 1
    ids = next(p["task_ids"] for e, p in events if e == "tasks_bulk_mutated")
    assert sorted(ids) == sorted([str(t["1.1"].pk), str(t["1.2"].pk)])


def test_a_committed_plan_records_the_moves_as_one_change(
    owner: APIClient, project: Project
) -> None:
    from trueppm_api.apps.projects.models import Baseline

    t = _tasks(project, "1", "2", "3")
    Baseline.objects.create(project=project, name="B", is_active=True)
    with patch("trueppm_api.apps.projects.amend.is_amendable", return_value=True):
        r = _bulk(owner, project, [_move(t["2"], t["1"]), _move(t["3"], t["1"])])
    assert r.data["rejected"] == []
    entry = ChangesetEntry.objects.get(project=project)
    assert entry.kind == "move"


def test_a_long_level_is_renumbered_once(owner: APIClient, project: Project) -> None:
    """Moving many rows out of a level writes each remaining row once, not once per move."""
    t = _tasks(project, "1", "2", *(f"1.{i}" for i in range(1, 25)))
    ops = [_move(t[f"1.{i}"], t["2"]) for i in range(1, 13)]
    with CaptureQueriesContext(
        connection,
    ) as ctx:
        r = _bulk(owner, project, ops)
    assert r.data["rejected"] == []
    path_writes = [
        q
        for q in ctx.captured_queries
        if q["sql"].startswith('UPDATE "projects_task"')
        and '"wbs_path" =' in q["sql"].split("WHERE")[0]
    ]
    assert len(path_writes) == 24, "12 moves and 12 renumbered siblings"
    assert _shape(project)["T1.24"] == "1.12"


# ---------------------------------------------------------------------------
# relative date shift
# ---------------------------------------------------------------------------


def _start(task: Task) -> date | None:
    task.refresh_from_db()
    return task.planned_start


def test_a_shift_moves_each_row_from_its_own_stored_date(
    owner: APIClient, project: Project
) -> None:
    t = _tasks(project, "1", "2")
    Task.objects.filter(pk=t["1"].pk).update(planned_start=MONDAY, duration=3)
    Task.objects.filter(pk=t["2"].pk).update(planned_start=MONDAY + timedelta(days=2))

    r = _bulk(owner, project, [_shift(t["1"], 7), _shift(t["2"], -7)])
    assert r.data["rejected"] == [], r.data
    assert r.data["applied"][1]["task"]["planned_start"] == "2098-12-31"

    assert _start(t["1"]) == date(2099, 1, 12)
    assert t["1"].duration == 3, "moving a task does not resize it"
    assert _start(t["2"]) == date(2098, 12, 31)


def test_a_shift_counts_calendar_days_as_a_lag_does(owner: APIClient, project: Project) -> None:
    """Monday + 5 is stored as Saturday, and the engine starts the task where a 5-day lag
    from that Monday would put it: the next Monday."""
    from trueppm_scheduler import next_working_day
    from trueppm_scheduler.models import Calendar as EngineCalendar

    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY)
    _bulk(owner, project, [_shift(t, 5)])
    saturday = _start(t)
    assert saturday == date(2099, 1, 10)
    assert next_working_day(saturday, EngineCalendar(), inclusive=True) == date(2099, 1, 12)


def test_single_day_shifts_add_up_across_a_weekend(owner: APIClient, project: Project) -> None:
    """Snapping the stored date forward would leave a Monday stuck: -1 is Sunday, which
    snaps back to the same Monday. It would also stop -N from undoing +N."""
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY)
    for _ in range(3):
        _bulk(owner, project, [_shift(t, -1)])
    assert _start(t) == date(2099, 1, 2)
    _bulk(owner, project, [_shift(t, 3)])
    assert _start(t) == MONDAY


def test_an_undated_task_is_skipped_not_pinned(owner: APIClient, project: Project) -> None:
    """It follows its predecessors. Writing a date from its computed start would turn a
    linked task into a pinned one."""
    t = _tasks(project, "1", "2")
    Task.objects.filter(pk=t["1"].pk).update(early_start=MONDAY)
    Task.objects.filter(pk=t["2"].pk).update(planned_start=MONDAY)
    r = _bulk(owner, project, [_shift(t["1"], 7), _shift(t["2"], 7)])
    assert [(e["index"], e["code"]) for e in r.data["skipped"]] == [(0, "nothing_to_shift")]
    assert [e["index"] for e in r.data["applied"]] == [1]
    assert _start(t["1"]) is None


@pytest.mark.parametrize(
    "value",
    [
        {"shift_days": 0},
        {"shift_days": 1.5},
        {"shift_days": "7"},
        {"shift_days": True},
        {"shift_days": None},
        {"shift_days": MAX_SHIFT_DAYS + 1},
        {"shift_days": -MAX_SHIFT_DAYS - 1},
        {"shift_days": 7, "unit": "working"},
        {"shift": 7},
        {},
    ],
)
def test_a_malformed_shift_rejects_its_row(
    owner: APIClient, project: Project, value: dict[str, Any]
) -> None:
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY)
    op = {"op": "update", "id": str(t.pk), "data": {"planned_start": value}}
    r = _bulk(owner, project, [op])
    assert r.status_code == 207
    assert [e["code"] for e in r.data["rejected"]] == ["invalid"]
    assert _start(t) == MONDAY


def test_a_shift_past_the_calendar_is_refused(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=date(9999, 12, 30))
    assert _bulk(owner, project, [_shift(t, 7)]).data["rejected"][0]["code"] == "invalid"


@pytest.mark.parametrize("field", ["planned_finish", "deadline"])
def test_only_the_start_can_be_shifted(owner: APIClient, project: Project, field: str) -> None:
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY, deadline=MONDAY)
    op = {"op": "update", "id": str(t.pk), "data": {field: {"shift_days": 7}}}
    r = _bulk(owner, project, [op])
    assert r.data["rejected"][0]["code"] == "invalid"
    assert "planned_start" in r.data["rejected"][0]["message"]


def test_a_create_cannot_be_relative(owner: APIClient, project: Project) -> None:
    """Including a create whose id exists, which is applied as an edit."""
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY)
    data = {"name": "New", "duration": 1, "planned_start": {"shift_days": 7}}
    ops = [{"op": "create", "data": data}, {"op": "create", "id": str(t.pk), "data": data}]
    r = _bulk(owner, project, ops)
    assert [e["code"] for e in r.data["rejected"]] == ["invalid", "invalid"]
    assert _start(t) == MONDAY


def test_a_member_cannot_shift_a_colleagues_task(project: Project) -> None:
    client = _client(project, "member", Role.MEMBER)
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY)
    assert _bulk(client, project, [_shift(t, 7)]).data["rejected"][0]["code"] == "forbidden"
    assert _start(t) == MONDAY


def test_a_shift_that_lands_in_the_past_starts_the_task(owner: APIClient, project: Project) -> None:
    """A shift is an ordinary write of the date it resolves to, side effects included."""
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=date(2026, 2, 2))
    _bulk(owner, project, [_shift(t, 7)])
    t.refresh_from_db()
    assert t.planned_start == date(2026, 2, 9)
    assert t.status == TaskStatus.IN_PROGRESS


def test_a_retried_shift_is_applied_once_with_a_key(owner: APIClient, project: Project) -> None:
    """A shift is the one bulk write that is not safe to repeat, so the key matters."""
    t = _tasks(project, "1")["1"]
    Task.objects.filter(pk=t.pk).update(planned_start=MONDAY)
    ops = [_shift(t, 7)]
    first = _bulk(owner, project, ops, HTTP_IDEMPOTENCY_KEY="slip-a-week")
    again = _bulk(owner, project, ops, HTTP_IDEMPOTENCY_KEY="slip-a-week")
    assert again.status_code == 207
    assert again.headers["Idempotent-Replay"] == "true"
    assert again.json()["applied"][0]["id"] == first.json()["applied"][0]["id"]
    assert _start(t) == date(2099, 1, 12)

    _bulk(owner, project, ops)
    assert _start(t) == date(2099, 1, 19), "without a key the same request shifts again"
