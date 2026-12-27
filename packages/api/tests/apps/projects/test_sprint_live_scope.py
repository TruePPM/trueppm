"""``Sprint.current_points`` / ``done_points`` and their counts: live scope totals (#4501)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    Sprint,
    SprintState,
    Task,
    TaskStatus,
    TaskType,
)
from trueppm_api.apps.projects.serializers import SprintSerializer

pytestmark = pytest.mark.django_db
FIELDS = ("current_points", "done_points", "current_task_count", "done_task_count")


@pytest.fixture
def project() -> Project:
    cal = Calendar.objects.create(name="Std")
    return Project.objects.create(name="P", start_date=date(2026, 9, 1), calendar=cal)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = get_user_model().objects.create_user(username="m", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _sprint(project: Project, name: str = "S") -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=name,
        start_date=date(2026, 9, 1),
        finish_date=date(2026, 9, 14),
        state=SprintState.ACTIVE if name == "S" else SprintState.PLANNED,
        committed_points=30,
    )


def _task(sprint: Sprint, points: int | None, **over: Any) -> Task:
    return Task.objects.create(
        project=sprint.project, sprint=sprint, name="t", duration=1, story_points=points, **over
    )


def _totals(data: dict[str, Any]) -> tuple[Any, ...]:
    return tuple(data[f] for f in FIELDS)


def test_counts_accepted_live_work_and_nothing_else(client: APIClient, project: Project) -> None:
    s = _sprint(project)
    _task(s, 5)
    _task(s, 3, status=TaskStatus.COMPLETE)
    _task(s, None, status=TaskStatus.COMPLETE)  # unestimated: a task, no points
    _task(s, 8, sprint_pending=True, status=TaskStatus.COMPLETE)
    _task(s, 13, is_deleted=True)
    _task(s, 21, type=TaskType.EPIC)
    detail = client.get(f"/api/v1/sprints/{s.pk}/").json()
    assert _totals(detail) == (8, 3, 3, 2)
    # An instance built outside the annotated queryset answers the same.
    assert _totals(SprintSerializer(Sprint.objects.get(pk=s.pk)).data) == (8, 3, 3, 2)
    # The activation and close snapshots are untouched.
    assert detail["committed_points"] == 30 and detail["completed_points"] is None


def test_a_removed_task_drops_out_and_an_empty_sprint_is_zero(
    client: APIClient, project: Project
) -> None:
    s = _sprint(project)
    t = _task(s, 5)
    Task.objects.filter(pk=t.pk).update(sprint=None)
    assert _totals(client.get(f"/api/v1/sprints/{s.pk}/").json()) == (0, 0, 0, 0)


def test_the_list_does_not_query_per_sprint(client: APIClient, project: Project) -> None:
    url = f"/api/v1/projects/{project.pk}/sprints/"
    _task(_sprint(project), 5)
    client.get(url)
    with CaptureQueriesContext(
        connection,
    ) as one:
        client.get(url)
    for i in range(3):
        _task(_sprint(project, f"S{i}"), i)
    with CaptureQueriesContext(connection) as four:
        rows = client.get(url).json()
    rows = rows["results"] if isinstance(rows, dict) else rows
    assert sorted(r["current_points"] for r in rows) == [0, 1, 2, 5]
    assert len(four) == len(one)
