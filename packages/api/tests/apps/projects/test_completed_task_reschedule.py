"""A rescheduled completed task never reads as starting after it finished.

The engine pins completed work: with no actual dates it is capped at the data date,
and ``planned_start`` yields to that cap. ``planned_start`` is still stored as sent,
because the cap moves with the data date and the constraint may apply later. What
must hold is the span every reader draws, ``early_start`` / ``scheduled_start`` to
``early_finish``, on each write path and before the recalculation as well as after it.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskStatus
from trueppm_api.apps.scheduling.tasks import _run_schedule

User = get_user_model()

DATA_DATE = date(2027, 3, 10)  # Wednesday
PAST_THE_FINISH = date(2027, 3, 15)


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="P",
        start_date=date(2027, 2, 1),
        status_date=DATA_DATE,
        calendar=Calendar.objects.create(name="Std"),
    )


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture(autouse=True)
def _quiet() -> Any:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
        patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule.delay"),
    ):
        yield


def _scheduled(project: Project, **fields: Any) -> Task:
    task = Task.objects.create(project=project, name="T", duration=10, **fields)
    _run_schedule(str(project.pk))
    task.refresh_from_db()
    return task


def _done(project: Project, **fields: Any) -> Task:
    return _scheduled(project, status=TaskStatus.COMPLETE, percent_complete=100, **fields)


def _assert_span_in_order(task: Task) -> None:
    task.refresh_from_db()
    assert task.early_start is not None
    assert task.early_finish is not None
    assert task.early_start <= task.early_finish
    assert (task.scheduled_start or task.early_start) <= task.early_finish


def _via_patch(client: APIClient, task: Task, start: str) -> None:
    resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"planned_start": start}, format="json")
    assert resp.status_code == 200, resp.data
    assert resp.data["early_start"] <= resp.data["early_finish"]


def _via_bulk(client: APIClient, task: Task, start: str) -> None:
    resp = client.post(
        f"/api/v1/projects/{task.project_id}/tasks/bulk/",
        {"operations": [{"op": "update", "id": str(task.pk), "data": {"planned_start": start}}]},
        format="json",
    )
    assert resp.status_code == 207, resp.data
    assert not resp.data["rejected"]


def _via_sync(client: APIClient, task: Task, start: str) -> None:
    row = {"id": str(task.pk), "planned_start": start}
    resp = client.post(
        f"/api/v1/projects/{task.project_id}/sync/",
        {
            "client_batch_id": str(uuid.uuid4()),
            "changes": {"tasks": {"created": [], "updated": [row], "deleted": []}},
        },
        format="json",
    )
    assert resp.status_code == 200, resp.data


@pytest.mark.parametrize("write", [_via_patch, _via_bulk, _via_sync])
def test_a_drop_past_the_capped_finish_keeps_the_span_in_order(
    client: APIClient, project: Project, write: Callable[[APIClient, Task, str], None]
) -> None:
    task = _done(project, planned_start=date(2027, 3, 1))
    assert (task.scheduled_start, task.early_finish) == (date(2027, 2, 25), DATA_DATE)

    write(client, task, PAST_THE_FINISH.isoformat())

    _assert_span_in_order(task)
    # Accepted as sent, not refused and not rewritten.
    assert task.planned_start == PAST_THE_FINISH
    _run_schedule(str(project.pk))
    _assert_span_in_order(task)
    assert (task.scheduled_start, task.early_finish) == (date(2027, 2, 25), DATA_DATE)


def test_a_recorded_finish_is_not_passed_either(client: APIClient, project: Project) -> None:
    task = _done(project, actual_finish=date(2027, 3, 5))

    _via_patch(client, task, PAST_THE_FINISH.isoformat())

    _assert_span_in_order(task)
    assert task.planned_start == PAST_THE_FINISH


def test_completing_and_rescheduling_in_one_write(client: APIClient, project: Project) -> None:
    """The completion is judged on the write's outcome, not on the stored row."""
    task = _scheduled(project)
    assert task.early_finish is not None

    resp = client.patch(
        f"/api/v1/tasks/{task.pk}/",
        {"planned_start": "2027-06-01", "status": "COMPLETE"},
        format="json",
    )

    assert resp.status_code == 200, resp.data
    _assert_span_in_order(task)


def test_reopening_and_rescheduling_in_one_write_takes_the_new_start(
    client: APIClient, project: Project
) -> None:
    task = _done(project, actual_finish=date(2027, 3, 5))

    resp = client.patch(
        f"/api/v1/tasks/{task.pk}/",
        {"planned_start": "2027-06-01", "status": "IN_PROGRESS", "percent_complete": 0},
        format="json",
    )

    assert resp.status_code == 200, resp.data
    task.refresh_from_db()
    assert task.actual_finish is None
    assert task.early_start == date(2027, 6, 1)


def test_an_open_task_still_moves_at_once(client: APIClient, project: Project) -> None:
    task = _scheduled(project)

    resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"planned_start": "2027-06-01"}, format="json")

    assert resp.status_code == 200, resp.data
    task.refresh_from_db()
    assert task.early_start == date(2027, 6, 1)
