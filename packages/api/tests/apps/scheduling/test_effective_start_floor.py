"""The served start floor is the one the engine schedules with (#5460, ADR-0168).

The drag preview floors a task at ``effective_start_floor``. If that value could
differ from what ``build_sched_tasks`` hands the engine, the preview would show a
date the server contradicts on commit, so every case here compares the two.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.scheduling.services import build_sched_tasks

pytestmark = pytest.mark.django_db

SPRINT_START = date(2027, 3, 8)


@pytest.fixture
def user() -> Any:
    return get_user_model().objects.create_user(username="floor-pm", password="pw")


@pytest.fixture
def client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _project(name: str, **extra: Any) -> Project:
    return Project.objects.create(
        name=name,
        start_date=date(2027, 3, 1),
        calendar=Calendar.objects.create(name=f"{name} calendar"),
        **extra,
    )


@pytest.fixture
def project(user: Any) -> Project:
    project = _project("Floors")
    ProjectMembership.objects.create(project=project, user=user, role=Role.VIEWER)
    return project


def _sprint(project: Project, **extra: Any) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=extra.pop("name", "S"),
        start_date=SPRINT_START,
        finish_date=SPRINT_START + timedelta(days=11),
        **extra,
    )


def _list(client: APIClient, project: Project) -> dict[str, Any]:
    resp = client.get("/api/v1/tasks/", {"project": str(project.pk), "page_size": 500})
    assert resp.status_code == 200, resp.data
    return {row["name"]: row["effective_start_floor"] for row in resp.data["results"]}


def test_every_read_serves_the_floor_the_engine_is_given(
    client: APIClient, project: Project
) -> None:
    live = _sprint(project, state=SprintState.ACTIVE)
    cancelled = _sprint(project, name="C", state=SprintState.CANCELLED)
    deleted = _sprint(project, name="D")
    cases: dict[str, tuple[dict[str, Any], str | None]] = {
        "no sprint": ({}, None),
        "own date": ({"planned_start": date(2027, 3, 3)}, "2027-03-03"),
        "sprint": ({"sprint": live}, "2027-03-08"),
        "own date wins": ({"sprint": live, "planned_start": date(2027, 3, 3)}, "2027-03-03"),
        "milestone": ({"sprint": live, "is_milestone": True, "duration": 0}, None),
        "canceled sprint": ({"sprint": cancelled}, None),
        "deleted sprint": ({"sprint": deleted}, None),
    }
    for i, (name, (fields, _)) in enumerate(cases.items(), start=1):
        Task.objects.create(
            project=project, name=name, wbs_path=str(i), **{"duration": 2, **fields}
        )
    deleted.soft_delete()

    expected = {name: want for name, (_, want) in cases.items()}
    assert _list(client, project) == expected

    slim = client.get("/api/v1/schedule-tasks/", {"project": str(project.pk)})
    assert {r["name"]: r["effective_start_floor"] for r in slim.data["results"]} == expected

    rows = list(Task.committed.filter(project=project).select_related("sprint"))
    engine = {
        t.name: t.planned_start.isoformat() if t.planned_start else None
        for t in build_sched_tasks(rows, suggest_approve=False)
    }
    assert engine == expected


def test_a_write_cannot_set_the_floor(project: Project, user: Any, client: APIClient) -> None:
    ProjectMembership.objects.filter(project=project, user=user).update(role=Role.OWNER)
    task = Task.objects.create(project=project, name="T", duration=2, sprint=_sprint(project))
    resp = client.patch(
        f"/api/v1/tasks/{task.pk}/", {"effective_start_floor": "2027-01-01"}, format="json"
    )
    assert resp.status_code == 200, resp.data
    assert resp.data["effective_start_floor"] == "2027-03-08"
    task.refresh_from_db()
    assert task.planned_start is None


def test_the_list_reads_no_sprint_per_row(client: APIClient, project: Project) -> None:
    def add(n: int) -> None:
        for _ in range(n):
            i = Task.objects.filter(project=project).count() + 1
            sprint = _sprint(project, name=f"S{i}")
            Task.objects.create(
                project=project, name=f"t{i}", wbs_path=str(i), duration=1, sprint=sprint
            )

    def queries() -> int:
        with CaptureQueriesContext(
            connection,
        ) as ctx:
            _list(client, project)
        return len(ctx)

    add(2)
    queries()  # warm any per-process cache
    small = queries()
    add(12)
    assert queries() == small


def test_an_incoming_link_discloses_only_the_card(
    client: APIClient, project: Project, user: Any
) -> None:
    """The Schedule reads both directions (#5462). A member of the successor's project
    alone gets the ADR-0120 D5 card for the predecessor, never its other fields."""
    program = Program.objects.create(name="Prog")
    Project.objects.filter(pk=project.pk).update(program=program)
    other = _project("Other", program=program)
    pred = Task.objects.create(
        project=other,
        name="EXT",
        wbs_path="1",
        duration=10,
        early_start=date(2027, 3, 1),
        early_finish=date(2027, 3, 12),
        actual_start=date(2027, 2, 22),
        notes="private",
    )
    succ = Task.objects.create(project=project, name="B", wbs_path="1", duration=3)
    Dependency.objects.create(predecessor=pred, successor=succ, dep_type="FS")

    params = {"involves_project": str(project.pk)}
    resp = client.get("/api/v1/dependencies/", params)
    assert resp.status_code == 200, resp.data
    [row] = resp.data["results"]
    assert set(row["predecessor_card"]) == {
        "id",
        "title",
        "hex_id",
        "project_id",
        "project_name",
        "is_milestone",
        "early_start",
        "early_finish",
        "is_critical",
        "milestone_at_day_end",
    }
    # The one-directional read the Schedule used before misses it.
    assert client.get("/api/v1/dependencies/", {"project": str(project.pk)}).data["count"] == 0

    outsider = APIClient()
    outsider.force_authenticate(
        user=get_user_model().objects.create_user(username="floor-out", password="pw")
    )
    assert outsider.get("/api/v1/dependencies/", params).data["count"] == 0
