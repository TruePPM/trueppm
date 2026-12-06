"""Sprint close and task delete against the recalculation guard (#5046).

Both take tasks out of the set the recalculation schedules. The property tests pin why
that cannot by itself break a schedule, which is why sprint close has no check. One
delete also puts a task back in: emptying a parent makes it a leaf read by its own
status (an accidental container gets that status back first). That delete is guarded,
and so are the moves that empty an accidental container.
"""

from __future__ import annotations

import random
import uuid
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient
from trueppm_scheduler import SchedulerError

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.permissions import can_user_edit_task
from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    PasteManyOperation,
    Project,
    Sprint,
    SprintState,
    StructureRole,
    Task,
    TaskSource,
    TaskStatus,
    TaskType,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.services import apply_carry_over
from trueppm_api.apps.projects.summary_link_guard import (
    UNSCHEDULABLE_CHANGE_CODE,
    _both_views,
    _FeedRow,
)
from trueppm_api.apps.scheduling.graph_guard import recalc_refusal

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Guard", start_date=date(2026, 1, 5), calendar=cal)


@pytest.fixture
def owner_client(project: Project) -> APIClient:
    user = User.objects.create_user(username="owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _task(project: Project, name: str, path: str, **extra: Any) -> Task:
    return Task.objects.create(project=project, name=name, duration=2, wbs_path=path, **extra)


def _link(pred: Task, succ: Task, dep_type: str) -> Dependency:
    return Dependency.objects.create(predecessor=pred, successor=succ, dep_type=dep_type)


def _send(client: APIClient, method: str, url: str, body: Any = None) -> tuple[Any, Any]:
    with (
        patch("django.db.transaction.on_commit", side_effect=lambda fn, *a, **kw: fn()),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
    ):
        response = getattr(client, method)(url, body if body is not None else {}, format="json")
    return response, broadcast


def _recalculate(project: Project) -> None:
    """The recalculation and the follow-up the phase rollup asks for."""
    from trueppm_api.apps.scheduling.tasks import _run_schedule

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
    ):
        _run_schedule(str(project.pk))
        _run_schedule(str(project.pk))


# ---------------------------------------------------------------------------
# Taking tasks out of the feed cannot break it
# ---------------------------------------------------------------------------

_STATUSES = [TaskStatus.BACKLOG, TaskStatus.NOT_STARTED, TaskStatus.NOT_STARTED]


def _random_feed(rng: random.Random) -> tuple[dict[str, _FeedRow], list[tuple[str, str, str]]]:
    rows: dict[str, _FeedRow] = {}
    for i in range(rng.randint(3, 9)):
        # Only a structural row can hold children.
        parents = [None, *(t for t, r in rows.items() if not r.is_subtask)]
        rows[f"t{i}"] = _FeedRow(
            path=None,
            status=rng.choice(_STATUSES),
            task_type=TaskType.EPIC if rng.random() < 0.1 else TaskType.TASK,
            is_recurring=rng.random() < 0.05,
            is_subtask=rng.random() < 0.15,
            name=f"t{i}",
            parent=rng.choice(parents),
        )
    ids = list(rows)
    edges = {
        (p, s): rng.choice(["FS", "FS", "SS", "FF", "SF"])
        for p, s in (rng.sample(ids, 2) for _ in range(rng.randint(1, 5)))
    }
    return rows, [(p, s, t) for (p, s), t in edges.items()]


def _subtree(rows: dict[str, _FeedRow], root: str) -> set[str]:
    found = {root}
    while True:
        more = {t for t, r in rows.items() if r.parent in found} - found
        if not more:
            return found
        found |= more


def _random_program(rng: random.Random) -> tuple[dict[str, _FeedRow], list[tuple[str, str, str]]]:
    """Two random projects merged as the program recalculation merges them, linked across."""
    rows: dict[str, _FeedRow] = {}
    edges: list[tuple[str, str, str]] = []
    for prefix in ("p", "q"):
        own_rows, own_edges = _random_feed(rng)
        for tid, row in own_rows.items():
            row.parent = f"{prefix}{row.parent}" if row.parent is not None else None
            rows[f"{prefix}{tid}"] = row
        edges += [(f"{prefix}{p}", f"{prefix}{s}", t) for p, s, t in own_edges]
    p_ids = [t for t in rows if t.startswith("p")]
    q_ids = [t for t in rows if t.startswith("q")]
    pairs = {
        (rng.choice(p_ids), rng.choice(q_ids))[:: rng.choice([1, -1])]: rng.choice(
            ["FS", "SS", "FF", "SF"]
        )
        for _ in range(rng.randint(1, 3))
    }
    taken = {(p, s) for p, s, _t in edges}
    edges += [(p, s, t) for (p, s), t in pairs.items() if (p, s) not in taken]
    return rows, edges


@pytest.mark.parametrize("merged", [False, True], ids=["project", "program"])
def test_returning_tasks_to_the_backlog_never_breaks_a_schedule(merged: bool) -> None:
    """Why sprint close has no check: the rows left are a subset of what scheduled before.

    A task that stops being a summary expands to itself, where it used to expand to
    tasks under it. Mapping it back onto one of those turns any loop or collision after
    the change into one that was already there before it. ``merged`` runs it over two
    projects joined by links, as the program recalculation reads them.
    """
    rng = random.Random(5046)
    schedulable = broken = 0
    for _ in range(4_000):
        rows, edges = _random_program(rng) if merged else _random_feed(rng)
        before = _both_views(rows, edges)
        for row in rows.values():
            if row.status == TaskStatus.NOT_STARTED and rng.random() < 0.5:
                row.status = TaskStatus.BACKLOG
        after = _both_views(rows, edges)
        for old, new in zip(before, after, strict=True):
            if recalc_refusal(*old) is None:
                schedulable += 1
                assert recalc_refusal(*new) is None, (rows, edges)
            else:
                broken += 1
    # The sample has to hold both kinds, or it proves nothing.
    assert schedulable > 1_000
    assert broken > 200


def test_deleting_tasks_never_breaks_a_schedule() -> None:
    """Same argument for delete, when no row gets its own status back.

    A row that stops being a phase is read by its stored status, so the stored status
    here is the rolled-up one, which is what a recalculated project holds.
    """
    rng = random.Random(5046)
    schedulable = broken = 0
    for _ in range(4_000):
        rows, edges = _random_feed(rng)
        _store_rollup(rows)
        before = _both_views(rows, edges)
        for tid in _subtree(rows, rng.choice(list(rows))):
            rows.pop(tid)
        after = _both_views(rows, edges)
        for old, new in zip(before, after, strict=True):
            if recalc_refusal(*old) is None:
                schedulable += 1
                assert recalc_refusal(*new) is None, (rows, edges)
            else:
                broken += 1
    assert schedulable > 1_000
    assert broken > 200


def _parent_keeps_a_child(rows: dict[str, _FeedRow], root: str) -> bool:
    """The delete guard's pre-filter: deleting ``root`` leaves no new leaf behind."""
    gone = rows[root]
    if gone.parent is None or gone.is_subtask:
        return True
    return any(
        row.parent == gone.parent and not row.is_subtask for tid, row in rows.items() if tid != root
    )


@pytest.mark.parametrize("merged", [False, True], ids=["project", "program"])
def test_only_a_delete_that_empties_a_parent_can_break_a_schedule(merged: bool) -> None:
    """The delete guard's pre-filter is sound, with stored statuses as stale as they come.

    No ``_store_rollup`` here: a parent's stored status need not be what its children
    roll up to. Every delete that leaves its parent a non-subtask child keeps a graph
    that scheduled schedulable, in both views. The deletes that empty a parent do break
    some, which is why the guard reads the graph for exactly those. ``merged`` runs the
    same argument over two projects joined by links, as the program recalculation sees
    them (the merged graph is built by the same ``_feed_graph``).
    """
    rng = random.Random(5046)
    schedulable = newly_broken = 0
    for _ in range(4_000):
        rows, edges = _random_program(rng) if merged else _random_feed(rng)
        before = _both_views(rows, edges)
        root = rng.choice(list(rows))
        filtered_out = _parent_keeps_a_child(rows, root)
        for tid in _subtree(rows, root):
            rows.pop(tid)
        after = _both_views(rows, edges)
        for old, new in zip(before, after, strict=True):
            if recalc_refusal(*old) is not None:
                continue
            schedulable += 1
            if recalc_refusal(*new) is not None:
                newly_broken += 1
                assert not filtered_out, (root, rows, edges)
    assert schedulable > 1_000
    # The sample holds the case the guard exists for, or it proves nothing.
    assert newly_broken > 0


def _store_rollup(rows: dict[str, _FeedRow]) -> None:
    """Write each phase's derived status, as ``rollup_phase_statuses`` does."""

    def committed(tid: str) -> bool:
        kids = [t for t, r in rows.items() if r.parent == tid and not r.is_subtask]
        if not kids:
            return rows[tid].status != TaskStatus.BACKLOG
        return any([committed(t) for t in kids])

    derived = {
        tid: committed(tid)
        for tid in rows
        if any(r.parent == tid and not r.is_subtask for r in rows.values())
    }
    for tid, is_committed in derived.items():
        rows[tid].status = TaskStatus.NOT_STARTED if is_committed else TaskStatus.BACKLOG


@pytest.mark.django_db
def test_sprint_carry_over_to_the_backlog_leaves_the_project_schedulable(project: Project) -> None:
    """Every link type is in play: the phase loses its only scheduled child at close."""
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )
    phase = _task(project, "Phase", "1")
    child = _task(project, "Child", "1.1", sprint=sprint)
    other = _task(project, "Other", "2", sprint=sprint)
    _link(phase, other, "FS")
    _link(child, other, "FS")
    _link(other, _task(project, "End", "3"), "SS")
    _recalculate(project)

    moved = apply_carry_over(sprint, "backlog")

    assert set(moved) == {str(child.pk), str(other.pk)}
    child.refresh_from_db()
    assert child.status == TaskStatus.BACKLOG
    _recalculate(project)  # raises if the engine refuses the plan


# ---------------------------------------------------------------------------
# Deleting the last child of an accidental container
# ---------------------------------------------------------------------------


def _parked_container(
    project: Project,
    inbound_type: str = "FF",
    *,
    auto: bool = True,
    own_status: str | None = TaskStatus.NOT_STARTED,
) -> dict[str, Task]:
    """``X -<inbound_type>-> Phase{Holder{Child}}`` with only Child, in the backlog.

    Holder is work that became a container when Child was added, so the rollup parked
    it and Phase in the backlog. Emptying Holder gives it ``own_status`` back.
    """
    phase = _task(project, "Phase", "1", status=TaskStatus.BACKLOG)
    holder = _task(
        project,
        "Holder",
        "1.1",
        status=TaskStatus.BACKLOG,
        structure_role=StructureRole.CONTAINER,
        auto_container=auto,
        own_status=own_status,
        own_estimate=2,
    )
    child = _task(project, "Child", "1.1.1", status=TaskStatus.BACKLOG)
    x = _task(project, "X", "2")
    _link(x, phase, inbound_type)
    return {"phase": phase, "holder": holder, "child": child, "x": x}


@pytest.mark.django_db
def test_unguarded_delete_of_the_last_child_breaks_recalculation(
    project: Project, owner_client: APIClient
) -> None:
    """The hole itself, with the guard off: every later recalculation raises."""
    tasks = _parked_container(project)
    _recalculate(project)
    with patch("trueppm_api.apps.projects.views.task_delete_block", return_value=None):
        response, _ = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 204, response.content
    with pytest.raises(SchedulerError):
        _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize("inbound_type", ["FF", "SF"])
def test_delete_that_puts_a_container_back_in_the_schedule_is_refused(
    project: Project, owner_client: APIClient, inbound_type: str
) -> None:
    tasks = _parked_container(project, inbound_type)
    response, broadcast = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 400, response.content
    assert response.data["code"] == UNSCHEDULABLE_CHANGE_CODE
    assert "cannot be recalculated" in response.data["detail"]
    tasks["child"].refresh_from_db()
    tasks["holder"].refresh_from_db()
    assert tasks["child"].is_deleted is False
    assert tasks["holder"].status == TaskStatus.BACKLOG
    broadcast.assert_not_called()


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("inbound_type", "kwargs"),
    [
        # An FS link into a summary is legal.
        ("FS", {}),
        # A declared container stays one when emptied.
        ("FF", {"auto": False}),
        # Holder goes back to the backlog, so nothing enters the schedule.
        ("FF", {"own_status": TaskStatus.BACKLOG}),
    ],
)
def test_delete_that_changes_nothing_the_engine_refuses_is_allowed(
    project: Project, owner_client: APIClient, inbound_type: str, kwargs: dict[str, Any]
) -> None:
    tasks = _parked_container(project, inbound_type, **kwargs)
    response, _ = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 204, response.content
    _recalculate(project)


@pytest.mark.django_db
def test_delete_is_allowed_while_the_container_keeps_another_child(
    project: Project, owner_client: APIClient
) -> None:
    tasks = _parked_container(project)
    _task(project, "Sibling", "1.1.2", status=TaskStatus.BACKLOG)
    response, _ = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 204, response.content
    _recalculate(project)


@pytest.mark.django_db
def test_delete_in_an_already_broken_project_is_not_refused(
    project: Project, owner_client: APIClient
) -> None:
    tasks = _parked_container(project)
    a, b = _task(project, "A", "3"), _task(project, "B", "4")
    _link(a, b, "FS")
    _link(b, a, "FS")
    response, _ = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 204, response.content


@pytest.mark.django_db
def test_an_ordinary_delete_reads_no_graph(project: Project, owner_client: APIClient) -> None:
    """A delete that leaves its parent another child cannot add to the feed."""
    phase = _task(project, "Phase", "1")
    child = _task(project, "Child", "1.1")
    _task(project, "Sibling", "1.2")
    _link(_task(project, "X", "2"), phase, "FS")
    with patch("trueppm_api.apps.projects.summary_link_guard._load_feed") as load:
        response, _ = _send(owner_client, "delete", f"/api/v1/tasks/{child.pk}/")
    assert response.status_code == 204, response.content
    load.assert_not_called()


@pytest.mark.django_db
def test_sync_upload_delete_refusal_is_a_conflict_and_the_batch_commits(
    project: Project, owner_client: APIClient
) -> None:
    tasks = _parked_container(project)
    other = _task(project, "Other", "3")
    payload = {
        "client_batch_id": str(uuid.uuid4()),
        "changes": {
            "tasks": {
                "created": [],
                "updated": [],
                "deleted": [str(tasks["child"].pk), str(other.pk)],
            }
        },
    }
    response, _ = _send(owner_client, "post", f"/api/v1/projects/{project.pk}/sync/", payload)
    assert response.status_code == 200, response.content
    body = response.json()
    conflicts = body["conflicts"]["tasks"]
    assert [c["id"] for c in conflicts] == [str(tasks["child"].pk)]
    assert conflicts[0]["code"] == UNSCHEDULABLE_CHANGE_CODE
    assert conflicts[0]["fields"] == []
    assert [row["id"] for row in body["applied"]["tasks"]["deleted"]] == [str(other.pk)]
    tasks["child"].refresh_from_db()
    other.refresh_from_db()
    assert tasks["child"].is_deleted is False
    assert other.is_deleted is True


@pytest.mark.django_db
def test_bulk_delete_of_the_last_child_restores_nothing_and_still_schedules(
    project: Project, owner_client: APIClient
) -> None:
    """``tasks/bulk`` runs no container repair, so Holder keeps its stored backlog status.

    That is why this delete is allowed where the single-task delete of the same row is
    refused: nothing puts Holder back in the schedule. It is not a proof that a bulk
    delete is always safe. A parent whose stored status is out of date re-enters the
    schedule with no repair at all, and those deletes are checked below
    (``test_bulk_delete_under_a_stale_parent_is_rejected``).
    """
    tasks = _parked_container(project)
    response, _ = _send(
        owner_client,
        "post",
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "delete", "id": str(tasks["child"].pk)}]},
    )
    assert response.status_code == 207, response.content
    tasks["child"].refresh_from_db()
    tasks["holder"].refresh_from_db()
    assert tasks["child"].is_deleted is True
    assert tasks["holder"].status == TaskStatus.BACKLOG
    _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize(("inbound_type", "refused"), [("FF", True), ("FS", False)])
@pytest.mark.parametrize("move", ["reparent", "outdent"])
def test_moving_the_last_child_out_is_guarded_the_same_way(
    project: Project, owner_client: APIClient, move: str, inbound_type: str, refused: bool
) -> None:
    """A move empties the container just as a delete does."""
    child = _parked_container(project, inbound_type)["child"]
    body: dict[str, Any] = {}
    if move == "reparent":
        body = {"new_parent_id": str(_task(project, "Elsewhere", "3").pk)}
    response, _ = _send(
        owner_client, "post", f"/api/v1/projects/{project.pk}/tasks/{child.pk}/{move}/", body
    )
    child.refresh_from_db()
    if refused:
        assert response.status_code == 400, response.content
        assert response.data["code"] == UNSCHEDULABLE_CHANGE_CODE
        assert str(child.wbs_path) == "1.1.1"
    else:
        assert response.status_code == 200, response.content
        assert str(child.wbs_path) != "1.1.1"


def _stale_parent(project: Project, *, auto: bool) -> dict[str, Task]:
    """``X -FF-> Phase{Parent{Child}}``, Phase parked in the backlog, Parent's status stale.

    Parent is stored not started although its only child is in the backlog, which the
    next rollup would correct. Deleting Child makes Parent a scheduled leaf, so the
    rollup commits Phase, and Phase is then a summary that the FF link cannot drive.
    """
    phase = _task(project, "Phase", "1", status=TaskStatus.BACKLOG)
    extra: dict[str, Any] = (
        {"auto_container": True, "own_status": TaskStatus.NOT_STARTED, "own_estimate": 2}
        if auto
        else {}
    )
    parent = _task(
        project,
        "Parent",
        "1.1",
        status=TaskStatus.NOT_STARTED,
        structure_role=StructureRole.CONTAINER,
        **extra,
    )
    child = _task(project, "Child", "1.1.1", status=TaskStatus.BACKLOG)
    x = _task(project, "X", "2")
    _link(x, phase, "FF")
    return {"phase": phase, "parent": parent, "child": child, "x": x}


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
def test_unguarded_delete_under_a_stale_parent_breaks_recalculation(
    project: Project, owner_client: APIClient, auto: bool
) -> None:
    tasks = _stale_parent(project, auto=auto)
    with patch("trueppm_api.apps.projects.views.task_delete_block", return_value=None):
        response, _ = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 204, response.content
    with pytest.raises(SchedulerError):
        _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
def test_delete_under_a_stale_parent_is_refused(
    project: Project, owner_client: APIClient, auto: bool
) -> None:
    tasks = _stale_parent(project, auto=auto)
    response, broadcast = _send(owner_client, "delete", f"/api/v1/tasks/{tasks['child'].pk}/")
    assert response.status_code == 400, response.content
    assert response.data["code"] == UNSCHEDULABLE_CHANGE_CODE
    tasks["child"].refresh_from_db()
    tasks["parent"].refresh_from_db()
    assert tasks["child"].is_deleted is False
    assert tasks["parent"].status == TaskStatus.NOT_STARTED
    broadcast.assert_not_called()


@pytest.mark.django_db
def test_sync_upload_delete_under_a_stale_parent_is_a_conflict(
    project: Project, owner_client: APIClient
) -> None:
    tasks = _stale_parent(project, auto=False)
    payload = {
        "client_batch_id": str(uuid.uuid4()),
        "changes": {"tasks": {"created": [], "updated": [], "deleted": [str(tasks["child"].pk)]}},
    }
    response, _ = _send(owner_client, "post", f"/api/v1/projects/{project.pk}/sync/", payload)
    assert response.status_code == 200, response.content
    conflicts = response.json()["conflicts"]["tasks"]
    assert [(c["id"], c["code"]) for c in conflicts] == [
        (str(tasks["child"].pk), UNSCHEDULABLE_CHANGE_CODE)
    ]
    tasks["child"].refresh_from_db()
    assert tasks["child"].is_deleted is False


# ---------------------------------------------------------------------------
# The deletes that tombstone rows and repair no parent
# ---------------------------------------------------------------------------

_GUARD = "trueppm_api.apps.projects.summary_link_guard"


def _bulk(client: APIClient, project: Project, *deleted: Task) -> tuple[Any, Any]:
    operations = [{"op": "delete", "id": str(task.pk)} for task in deleted]
    return _send(
        client, "post", f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": operations}
    )


def _is_deleted(task: Task) -> bool:
    task.refresh_from_db()
    return task.is_deleted


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
def test_unguarded_bulk_delete_under_a_stale_parent_breaks_recalculation(
    project: Project, owner_client: APIClient, auto: bool
) -> None:
    """The hole itself, with the guard off: the row is deleted and nothing schedules."""
    tasks = _stale_parent(project, auto=auto)
    with patch(f"{_GUARD}.task_delete_block", return_value=None):
        response, _ = _bulk(owner_client, project, tasks["child"])
    assert response.status_code == 207, response.content
    assert _is_deleted(tasks["child"]) is True
    with pytest.raises(SchedulerError):
        _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
def test_bulk_delete_under_a_stale_parent_is_rejected(
    project: Project, owner_client: APIClient, auto: bool
) -> None:
    tasks = _stale_parent(project, auto=auto)
    response, broadcast = _bulk(owner_client, project, tasks["child"])
    assert response.status_code == 207, response.content
    body = response.json()
    assert body["applied"] == []
    assert [(row["index"], row["id"], row["code"]) for row in body["rejected"]] == [
        (0, str(tasks["child"].pk), "invalid")
    ]
    assert "cannot be recalculated" in body["rejected"][0]["message"]
    assert _is_deleted(tasks["child"]) is False
    broadcast.assert_not_called()
    _recalculate(project)


@pytest.mark.django_db
def test_bulk_delete_of_an_ordinary_row_reads_no_graph(
    project: Project, owner_client: APIClient
) -> None:
    phase = _task(project, "Phase", "1")
    child = _task(project, "Child", "1.1")
    _task(project, "Sibling", "1.2")
    _link(_task(project, "X", "2"), phase, "FS")
    with patch(f"{_GUARD}._load_feed") as load:
        response, _ = _bulk(owner_client, project, child)
    assert response.status_code == 207, response.content
    assert response.json()["rejected"] == []
    assert _is_deleted(child) is True
    load.assert_not_called()


@pytest.mark.django_db
def test_bulk_delete_of_every_child_under_a_stale_parent_keeps_the_last(
    project: Project, owner_client: APIClient
) -> None:
    """Each row is checked against the deletes before it in the batch.

    The first child leaves the parent another, so it goes. The second would empty the
    parent, so it is the one refused, and the rest of the batch is not held up.
    """
    tasks = _stale_parent(project, auto=False)
    second = _task(project, "Second", "1.1.2", status=TaskStatus.BACKLOG)
    other = _task(project, "Other", "3")
    response, _ = _bulk(owner_client, project, tasks["child"], second, other)
    assert response.status_code == 207, response.content
    body = response.json()
    assert [row["id"] for row in body["applied"]] == [str(tasks["child"].pk), str(other.pk)]
    assert [(row["index"], row["id"]) for row in body["rejected"]] == [(1, str(second.pk))]
    assert _is_deleted(tasks["child"]) is True
    assert _is_deleted(second) is False
    _recalculate(project)


@pytest.mark.django_db
def test_bulk_delete_of_every_child_of_an_ordinary_parent_applies(
    project: Project, owner_client: APIClient
) -> None:
    phase = _task(project, "Phase", "1")
    first, second = _task(project, "First", "1.1"), _task(project, "Second", "1.2")
    _link(_task(project, "X", "2"), phase, "FS")
    response, _ = _bulk(owner_client, project, first, second)
    assert response.status_code == 207, response.content
    assert response.json()["rejected"] == []
    assert _is_deleted(first) is True
    assert _is_deleted(second) is True
    _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
@pytest.mark.parametrize("order", ["parent_first", "child_first"])
def test_bulk_delete_of_a_whole_subtree_under_a_stale_parent_applies(
    project: Project, owner_client: APIClient, order: str, auto: bool
) -> None:
    """Deleting the parent with its child is the plain removal, in either order.

    Child first, the child's own delete is refused, and the parent's delete then takes
    it. It is reported as deleted, as it is when the parent comes first.
    """
    tasks = _stale_parent(project, auto=auto)
    rows = [tasks["parent"], tasks["child"]]
    if order == "child_first":
        rows.reverse()
    response, broadcast = _bulk(owner_client, project, *rows)
    assert response.status_code == 207, response.content
    body = response.json()
    assert body["rejected"] == []
    assert sorted((row["index"], row["id"], row["outcome"]) for row in body["applied"]) == [
        (index, str(row.pk), "deleted") for index, row in enumerate(rows)
    ]
    assert _is_deleted(tasks["parent"]) is True
    assert _is_deleted(tasks["child"]) is True
    (event,) = [call for call in broadcast.call_args_list if call.args[1] == "tasks_bulk_mutated"]
    assert set(event.args[2]["task_ids"]) == {str(row.pk) for row in rows}
    _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
def test_bulk_delete_child_is_rejected_when_the_parent_delete_is_denied(
    project: Project, owner_client: APIClient, auto: bool
) -> None:
    """The child's refusal assumes its parent goes too; a denied parent voids that.

    ``[delete child, delete parent]`` under a stale parent: the child alone would
    leave the schedule unrecalculable, and the parent's delete is refused for an
    unrelated reason, so the child must not slip through on the strength of a delete
    that never happens.
    """
    tasks = _stale_parent(project, auto=auto)
    parent_pk = tasks["parent"].pk
    real = can_user_edit_task

    def deny_parent(request: Any, task: Task, **kwargs: Any) -> bool:
        return False if task.pk == parent_pk else real(request, task, **kwargs)

    with patch("trueppm_api.apps.projects.task_bulk.can_user_edit_task", side_effect=deny_parent):
        response, _ = _bulk(owner_client, project, tasks["child"], tasks["parent"])
    assert response.status_code == 207, response.content
    rejected = {row["id"]: row for row in response.json()["rejected"]}
    assert str(tasks["child"].pk) in rejected
    assert "cannot be recalculated" in rejected[str(tasks["child"].pk)]["message"]
    assert _is_deleted(tasks["child"]) is False
    assert _is_deleted(tasks["parent"]) is False
    _recalculate(project)


_SET_DELETES = ["paste_undo", "csv_undo", "template_undo", "seeded_sweep"]


def _set_delete(kind: str, project: Project, child: Task) -> tuple[str, dict[str, Any]]:
    """Record ``child`` as the one row ``kind`` wrote; return the request that removes it."""
    versions = {str(child.pk): child.server_version}
    if kind == "paste_undo":
        operation = PasteManyOperation.objects.create(
            project=project, created_task_versions=versions
        )
        return f"/api/v1/paste-many-operations/{operation.pk}/undo/", {}
    if kind == "csv_undo":
        request = CsvImportRequest.objects.create(
            project=project,
            filename="plan.csv",
            file_content_b64="",
            status=CsvImportStatus.DONE,
            created_task_versions=versions,
        )
        return f"/api/v1/projects/{project.pk}/import/csv/{request.pk}/undo/", {}
    # The template undo and the sweep take only rows no person has edited.
    Task.objects.filter(pk=child.pk).update(
        edited_at=None, seeded_at=timezone.now(), source_kind=TaskSource.TEMPLATE
    )
    if kind == "template_undo":
        application = TemplateApplication.objects.create(
            project=project,
            status=TemplateApplicationStatus.SUCCESS,
            created_task_ids=[str(child.pk)],
        )
        return f"/api/v1/template-applications/{application.pk}/undo/", {}
    return "/api/v1/tasks/delete-untouched-seeded/", {"project": str(project.pk)}


@pytest.mark.django_db
@pytest.mark.parametrize("kind", _SET_DELETES)
def test_unguarded_set_delete_under_a_stale_parent_breaks_recalculation(
    project: Project, owner_client: APIClient, kind: str
) -> None:
    """The hole itself, with the guard off: a row the write made is a parent's only child."""
    tasks = _stale_parent(project, auto=False)
    url, body = _set_delete(kind, project, tasks["child"])
    with patch(f"{_GUARD}.recalc_transition_block", return_value=None):
        response, _ = _send(owner_client, "post", url, body)
    assert response.status_code == 200, response.content
    assert _is_deleted(tasks["child"]) is True
    with pytest.raises(SchedulerError):
        _recalculate(project)


@pytest.mark.django_db
@pytest.mark.parametrize("auto", [False, True], ids=["declared", "auto"])
@pytest.mark.parametrize("kind", _SET_DELETES)
def test_set_delete_under_a_stale_parent_is_refused_whole_and_stays_available(
    project: Project, owner_client: APIClient, kind: str, auto: bool
) -> None:
    """Refused before any write, so the same request succeeds once the link is gone."""
    tasks = _stale_parent(project, auto=auto)
    other = _task(project, "Other", "3")
    url, body = _set_delete(kind, project, tasks["child"])
    if kind == "paste_undo":
        # A second row of the same batch that could go: the refusal is of the whole undo.
        operation = PasteManyOperation.objects.get()
        operation.created_task_versions[str(other.pk)] = other.server_version
        operation.save(update_fields=["created_task_versions"])

    response, _ = _send(owner_client, "post", url, body)
    assert response.status_code == 400, response.content
    assert response.data["code"] == UNSCHEDULABLE_CHANGE_CODE
    assert "cannot be recalculated" in response.data["detail"]
    assert _is_deleted(tasks["child"]) is False
    assert _is_deleted(other) is False
    if kind == "paste_undo":
        assert PasteManyOperation.objects.get().undone_at is None
    _recalculate(project)

    Dependency.objects.get(successor=tasks["phase"]).soft_delete()
    response, _ = _send(owner_client, "post", url, body)
    assert response.status_code == 200, response.content
    assert _is_deleted(tasks["child"]) is True


@pytest.mark.django_db
@pytest.mark.parametrize("kind", _SET_DELETES)
def test_set_delete_that_repairs_no_parent_is_not_refused_for_a_repair(
    project: Project, owner_client: APIClient, kind: str
) -> None:
    """These writes leave Holder parked in the backlog, so nothing re-enters the schedule.

    The single-task delete of the same row is refused, because it gives Holder its own
    status back. Checking these as if they did the same would refuse a safe undo.
    """
    tasks = _parked_container(project)
    url, body = _set_delete(kind, project, tasks["child"])
    response, _ = _send(owner_client, "post", url, body)
    assert response.status_code == 200, response.content
    assert _is_deleted(tasks["child"]) is True
    tasks["holder"].refresh_from_db()
    assert tasks["holder"].status == TaskStatus.BACKLOG
    _recalculate(project)
