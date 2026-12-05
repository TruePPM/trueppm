"""Writes that break only the program's merged schedule are refused (#5046).

The program recalculation merges every member project, so a loop or a link-type
collision can run through another project while each project alone is fine. In every
test here the written project's own graph schedules before and after the write.
"""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient
from trueppm_scheduler import SchedulerError

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    ProjectLifecycle,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.program_schedule import gather_program_schedule
from trueppm_api.apps.projects.summary_link_guard import (
    UNSCHEDULABLE_CHANGE_CODE,
    recalc_transition_block,
)

User = get_user_model()


@pytest.fixture
def program(db: object) -> Program:
    return Program.objects.create(name="Program")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def mine(program: Program, calendar: Calendar) -> Project:
    return Project.objects.create(
        name="Mine", start_date=date(2026, 1, 5), calendar=calendar, program=program
    )


@pytest.fixture
def theirs(program: Program, calendar: Calendar) -> Project:
    return Project.objects.create(
        name="Theirs", start_date=date(2026, 1, 5), calendar=calendar, program=program
    )


@pytest.fixture
def client(mine: Project) -> APIClient:
    """Owner of ``mine`` and a member of nothing else."""
    user = User.objects.create_user(username="owner", password="pw")
    ProjectMembership.objects.create(project=mine, user=user, role=Role.OWNER)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _task(project: Project, name: str, path: str, **extra: Any) -> Task:
    return Task.objects.create(project=project, name=name, duration=2, wbs_path=path, **extra)


def _link(pred: Task, succ: Task, dep_type: str = "FS", *, pending: bool = False) -> Dependency:
    return Dependency.objects.create(
        predecessor=pred, successor=succ, dep_type=dep_type, pending_acceptance=pending
    )


def _send(client: APIClient, method: str, url: str, body: Any = None) -> tuple[Any, Any]:
    with (
        patch("django.db.transaction.on_commit", side_effect=lambda fn, *a, **kw: fn()),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
    ):
        response = getattr(client, method)(url, body if body is not None else {}, format="json")
    return response, broadcast


def _gather(program: Program) -> None:
    """The program recalculation's own gather and CPM pass; raises what it refuses."""
    gather_program_schedule(program, enforce_max=False)


def _loop_through(mine: Project, theirs: Project, *, pending: bool = False) -> dict[str, Task]:
    """``Phase -> Outside`` and ``Outside -> Parked``, with Parked in Phase and the backlog.

    Committing Parked makes Phase expand onto it, so the plan waits on itself.
    """
    phase = _task(mine, "Phase", "1")
    parked = _task(mine, "Parked", "1.1", status=TaskStatus.BACKLOG)
    outside = _task(theirs, "Secret outside", "1")
    _link(phase, outside)
    _link(outside, parked, pending=pending)
    return {"phase": phase, "parked": parked, "outside": outside}


def _commit(client: APIClient, task: Task) -> Any:
    response, _ = _send(client, "patch", f"/api/v1/tasks/{task.pk}/", {"status": "NOT_STARTED"})
    task.refresh_from_db()
    return response


def test_the_hole_a_committed_child_makes_the_program_schedule_raise(
    program: Program, mine: Project, theirs: Project
) -> None:
    tasks = _loop_through(mine, theirs)
    _gather(program)
    Task.objects.filter(pk=tasks["parked"].pk).update(status=TaskStatus.NOT_STARTED)
    with pytest.raises(SchedulerError):
        _gather(program)


def test_committing_a_child_that_closes_a_loop_through_another_project_is_refused(
    program: Program, mine: Project, theirs: Project, client: APIClient
) -> None:
    tasks = _loop_through(mine, theirs)
    response = _commit(client, tasks["parked"])
    assert response.status_code == 400, response.content
    message = str(response.data["status"])
    assert "form a loop" in message
    assert "Parked" in message
    assert "Secret" not in str(response.data)
    assert str(tasks["outside"].pk) not in str(response.data)
    assert tasks["parked"].status == TaskStatus.BACKLOG
    _gather(program)


@pytest.mark.parametrize(("dep_type", "refused"), [("FF", True), ("FS", False)])
def test_a_link_type_collision_across_projects_is_refused(
    program: Program,
    mine: Project,
    theirs: Project,
    client: APIClient,
    dep_type: str,
    refused: bool,
) -> None:
    """``Phase -FS-> Outside`` and ``Parked -FF-> Outside`` meet on one pair of tasks."""
    phase = _task(mine, "Phase", "1")
    parked = _task(mine, "Parked", "1.1", status=TaskStatus.BACKLOG)
    outside = _task(theirs, "Secret outside", "1")
    _link(phase, outside, "FS")
    _link(parked, outside, dep_type)
    response = _commit(client, parked)
    if refused:
        assert response.status_code == 400, response.content
        assert "different type" in str(response.data["status"])
        assert "Secret" not in str(response.data)
        assert parked.status == TaskStatus.BACKLOG
    else:
        assert response.status_code == 200, response.content
    _gather(program)


@pytest.mark.parametrize("closes", [True, False])
def test_a_loop_through_a_third_project_is_seen(
    program: Program,
    calendar: Calendar,
    mine: Project,
    theirs: Project,
    client: APIClient,
    closes: bool,
) -> None:
    third = Project.objects.create(
        name="Third", start_date=date(2026, 1, 5), calendar=calendar, program=program
    )
    phase = _task(mine, "Phase", "1")
    parked = _task(mine, "Parked", "1.1", status=TaskStatus.BACKLOG)
    a, b = _task(theirs, "A", "1"), _task(theirs, "B", "2")
    c = _task(third, "C", "1")
    _link(phase, a)
    if closes:
        _link(a, b)
    _link(b, c)
    _link(c, parked)
    response = _commit(client, parked)
    assert response.status_code == (400 if closes else 200), response.content


def test_a_pending_link_counts_because_accepting_it_writes_no_structure(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    tasks = _loop_through(mine, theirs, pending=True)
    assert _commit(client, tasks["parked"]).status_code == 400


def test_a_draft_project_counts_because_committing_it_writes_no_structure(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    Project.objects.filter(pk=theirs.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    tasks = _loop_through(mine, theirs)
    assert _commit(client, tasks["parked"]).status_code == 400


def test_a_program_already_failing_is_not_refused(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    tasks = _loop_through(mine, theirs)
    other = _task(theirs, "Other", "2")
    _link(tasks["outside"], other)
    _link(other, tasks["outside"])
    assert _commit(client, tasks["parked"]).status_code == 200


def test_a_pending_link_that_already_fails_does_not_switch_the_check_off(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    tasks = _loop_through(mine, theirs)
    other = _task(theirs, "Other", "2")
    mine_x = _task(mine, "X", "2")
    _link(other, mine_x)
    _link(mine_x, other, pending=True)
    assert _commit(client, tasks["parked"]).status_code == 400


def test_the_same_links_outside_a_program_are_not_checked(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    """No program, no merged schedule to break."""
    Project.objects.filter(pk__in=[mine.pk, theirs.pk]).update(program=None)
    tasks = _loop_through(mine, theirs)
    assert _commit(client, tasks["parked"]).status_code == 200


def test_indent_that_closes_a_loop_is_refused(
    program: Program, mine: Project, theirs: Project, client: APIClient
) -> None:
    phase = _task(mine, "Phase", "1")
    target = _task(mine, "Target", "2")
    outside = _task(theirs, "Secret outside", "1")
    _link(phase, outside)
    _link(outside, target)
    response, _ = _send(client, "post", f"/api/v1/projects/{mine.pk}/tasks/{target.pk}/indent/")
    assert response.status_code == 400, response.content
    assert response.data["code"] == UNSCHEDULABLE_CHANGE_CODE
    assert "Secret" not in str(response.data)
    target.refresh_from_db()
    assert str(target.wbs_path) == "2"
    _gather(program)


@pytest.mark.parametrize(("inner_type", "refused"), [("FF", True), ("FS", False)])
def test_ungroup_that_collides_across_projects_is_refused(
    program: Program,
    mine: Project,
    theirs: Project,
    client: APIClient,
    inner_type: str,
    refused: bool,
) -> None:
    """A backlog wrapper hides Child from Phase; dissolving it does not."""
    phase = _task(mine, "Phase", "1")
    wrapper = _task(mine, "Wrapper", "1.1", status=TaskStatus.BACKLOG)
    child = _task(mine, "Child", "1.1.1")
    outside = _task(theirs, "Secret outside", "1")
    _link(phase, outside, "FS")
    _link(child, outside, inner_type)
    _gather(program)
    response, _ = _send(
        client,
        "post",
        f"/api/v1/projects/{mine.pk}/tasks/ungroup/",
        {"task_id": str(wrapper.pk)},
    )
    child.refresh_from_db()
    if refused:
        assert response.status_code == 400, response.content
        assert response.data["code"] == UNSCHEDULABLE_CHANGE_CODE
        assert "Secret" not in str(response.data)
        assert str(child.wbs_path) == "1.1.1"
    else:
        assert response.status_code == 200, response.content


def test_restore_that_closes_a_loop_is_refused(
    program: Program, mine: Project, theirs: Project, client: APIClient
) -> None:
    """The trash restore revives the child together with its cross-project link."""
    phase = _task(mine, "Phase", "1")
    _task(mine, "Kept", "1.2", status=TaskStatus.BACKLOG)
    child = _task(mine, "Child", "1.1")
    outside = _task(theirs, "Secret outside", "1")
    _link(outside, child)
    child.soft_delete()
    _link(phase, outside)
    response, _ = _send(client, "post", f"/api/v1/tasks/{child.pk}/restore/")
    assert response.status_code == 400, response.content
    assert "Secret" not in str(response.data)
    child.refresh_from_db()
    assert child.is_deleted is True
    _gather(program)


# ---------------------------------------------------------------------------
# Dependency writes inside one project
# ---------------------------------------------------------------------------


def _dependency(client: APIClient, pred: Task, succ: Task, dep_type: str = "FS") -> Any:
    response, _ = _send(
        client,
        "post",
        "/api/v1/dependencies/",
        {"predecessor": str(pred.pk), "successor": str(succ.pk), "dep_type": dep_type},
    )
    return response


def test_a_same_project_link_that_closes_a_loop_through_another_project_is_refused(
    program: Program, mine: Project, theirs: Project, client: APIClient
) -> None:
    a1, a2 = _task(mine, "A1", "1"), _task(mine, "A2", "2")
    outside = _task(theirs, "Secret outside", "1")
    _link(a1, outside)
    _link(outside, a2)
    response = _dependency(client, a2, a1)
    assert response.status_code == 400, response.content
    assert "Secret" not in str(response.content)
    assert not Dependency.objects.filter(predecessor=a2).exists()
    # The other direction is ordinary work and stays allowed.
    assert _dependency(client, a1, a2).status_code == 201
    _gather(program)


def test_a_same_project_link_is_not_blamed_for_a_loop_already_in_the_program(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    a1, a2 = _task(mine, "A1", "1"), _task(mine, "A2", "2")
    b1, b2 = _task(theirs, "B1", "1"), _task(theirs, "B2", "2")
    _link(a1, b1)
    _link(b1, b2)
    _link(b2, b1)
    assert _dependency(client, a1, a2).status_code == 201


# ---------------------------------------------------------------------------
# Cost
# ---------------------------------------------------------------------------


def test_the_program_is_read_only_when_a_link_leaves_the_project(
    mine: Project, theirs: Project
) -> None:
    a, b = _task(mine, "A", "1"), _task(mine, "B", "2")
    _link(a, b)
    with CaptureQueriesContext(connection) as alone:
        assert recalc_transition_block(mine.pk, changes={a.pk: {"status": "BACKLOG"}}) is None
    assert len(alone) == 3
    outside = _task(theirs, "Outside", "1")
    _link(b, outside)
    with CaptureQueriesContext(connection) as linked:
        assert recalc_transition_block(mine.pk, changes={a.pk: {"status": "BACKLOG"}}) is None
    assert len(linked) == 6


# ---------------------------------------------------------------------------
# Bulk link writes
# ---------------------------------------------------------------------------


def _bulk_link(client: APIClient, project: Project, pred: Task, succ: Task) -> Any:
    response, _ = _send(
        client,
        "post",
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {
            "operations": [{"op": "update", "id": str(pred.pk), "data": {"name": pred.name}}],
            "dependencies": {"created": [{"predecessor": str(pred.pk), "successor": str(succ.pk)}]},
        },
    )
    return response


def test_a_bulk_same_project_link_that_closes_a_loop_through_another_project_is_refused(
    program: Program, mine: Project, theirs: Project, client: APIClient
) -> None:
    """``tasks/bulk`` refuses ``A -> B`` when ``B -> X -> A`` runs through another project.

    The batch guard reads only this project's links, so it is the per-row
    ``DependencySerializer`` validation, which checks a same-project link against the
    merged program graph, that refuses the row, the same way the REST endpoint does.
    """
    a, b = _task(mine, "A", "1"), _task(mine, "B", "2")
    outside = _task(theirs, "Secret outside", "1")
    _link(b, outside)
    _link(outside, a)
    response = _bulk_link(client, mine, a, b)
    assert response.status_code == 207, response.content
    assert response.data["dependencies"]["applied"] == []
    rejected = response.data["dependencies"]["rejected"]
    assert [row["code"] for row in rejected] == ["cyclic_dependency"]
    # The task in the project the caller cannot read is a blank placeholder.
    assert str(outside.pk) not in rejected[0]["offending"]
    assert "Secret" not in str(response.content)
    assert not Dependency.objects.filter(predecessor=a, successor=b).exists()
    _gather(program)


def test_the_same_bulk_link_without_the_outside_link_is_applied(
    program: Program, mine: Project, theirs: Project, client: APIClient
) -> None:
    a, b = _task(mine, "A", "1"), _task(mine, "B", "2")
    outside = _task(theirs, "Secret outside", "1")
    _link(b, outside)
    response = _bulk_link(client, mine, a, b)
    assert response.status_code == 207, response.content
    assert response.data["dependencies"]["rejected"] == []
    assert Dependency.objects.filter(predecessor=a, successor=b, is_deleted=False).exists()
    _gather(program)


def test_a_bulk_link_is_not_blamed_for_a_loop_already_in_the_program(
    mine: Project, theirs: Project, client: APIClient
) -> None:
    a, b = _task(mine, "A", "1"), _task(mine, "B", "2")
    x, y = _task(theirs, "X", "1"), _task(theirs, "Y", "2")
    _link(a, x)
    _link(x, y)
    _link(y, x)
    response = _bulk_link(client, mine, a, b)
    assert response.status_code == 207, response.content
    assert response.data["dependencies"]["rejected"] == []
    assert Dependency.objects.filter(predecessor=a, successor=b, is_deleted=False).exists()
