"""Every payload that names an assigned resource says what kind it is (rule 471, ADR-1751).

A client that cannot tell an AI agent from a person draws it as one, so the kind sits
beside the name on the task, assignment and sprint capacity reads. It is read off the
resource row those reads already join: the last test holds the query count flat.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Sprint, Task
from trueppm_api.apps.projects.services import capacity_summaries_for_sprints, capacity_summary
from trueppm_api.apps.resources.capacity import EVERY_BASELINE
from trueppm_api.apps.resources.models import (
    ProjectResource,
    Resource,
    ResourceKind,
    TaskResource,
)

User = get_user_model()

pytestmark = pytest.mark.django_db

MONDAY, FRIDAY = date(2026, 3, 2), date(2026, 3, 6)
KINDS = {"Ada": "person", "Bot": "ai_agent", "Crew": "crew", "Press": "machine"}


@pytest.fixture
def project() -> Project:
    cal = Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)
    return Project.objects.create(name="Atlas", start_date=MONDAY, calendar=cal)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="owner_5621", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(project=project, name="S1", start_date=MONDAY, finish_date=FRIDAY)


@pytest.fixture
def task(project: Project, sprint: Sprint) -> Task:
    task = Task.objects.create(
        project=project,
        name="Draft tests",
        duration=5,
        sprint=sprint,
        early_start=MONDAY,
        early_finish=FRIDAY,
    )
    for name, kind in KINDS.items():
        _assign(project, task, name, kind)
    return task


def _assign(project: Project, task: Task, name: str, kind: str) -> TaskResource:
    resource = Resource.objects.create(name=name, resource_kind=kind)
    ProjectResource.objects.create(project=project, resource=resource)
    return TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))


def _kinds(rows: list[dict[str, Any]], name: str = "resource_name") -> dict[str, str]:
    return {row[name]: row["resource_kind"] for row in rows}


@pytest.mark.parametrize("query", ["", "&fields=schedule_bootstrap"])
def test_task_list_assignments_carry_the_kind(
    client: APIClient, project: Project, task: Task, query: str
) -> None:
    resp = client.get(f"/api/v1/tasks/?project={project.pk}{query}")
    assert resp.status_code == 200, resp.content
    (row,) = resp.json()["results"]
    assert _kinds(row["assignments"]) == KINDS


def test_task_detail_assignments_carry_the_kind(client: APIClient, task: Task) -> None:
    resp = client.get(f"/api/v1/tasks/{task.pk}/")
    assert _kinds(resp.json()["assignments"]) == KINDS


def test_task_resource_rows_carry_the_kind(client: APIClient, project: Project, task: Task) -> None:
    resp = client.get(f"/api/v1/task-resources/?task={task.pk}")
    assert _kinds(resp.json()["results"]) == KINDS

    press = Resource.objects.create(name="Press 2", resource_kind=ResourceKind.MACHINE)
    ProjectResource.objects.create(project=project, resource=press)
    created = client.post(
        "/api/v1/task-resources/",
        {"task": str(task.pk), "resource": str(press.pk), "units": "1", "resource_kind": "person"},
        format="json",
    )
    assert created.status_code == 201, created.content
    # Read-only: the kind an assignment echoes is the resource's own.
    assert created.json()["resource_kind"] == "machine"
    press.refresh_from_db()
    assert press.resource_kind == ResourceKind.MACHINE


def test_sprint_capacity_members_carry_the_kind(
    project: Project, sprint: Sprint, task: Task
) -> None:
    single = capacity_summary(sprint, EVERY_BASELINE)
    assert _kinds(single["members"], "member_name") == KINDS
    assert capacity_summaries_for_sprints([sprint], EVERY_BASELINE)[sprint.pk] == single

    # A team member: the per-person rows are team-private by default.
    user = User.objects.create_user(username="member_5621", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    member = APIClient()
    member.force_authenticate(user=user)
    resp = member.get(f"/api/v1/sprints/{sprint.pk}/capacity/")
    assert resp.status_code == 200, resp.content
    assert _kinds(resp.json()["members"], "member_name") == KINDS


def test_people_load_names_the_kind_on_the_grid_and_behind_a_cell(
    project: Project, task: Task
) -> None:
    scheduler = User.objects.create_user(username="rm_5621", password="pw")
    ProjectMembership.objects.create(project=project, user=scheduler, role=Role.SCHEDULER)
    client = APIClient()
    client.force_authenticate(user=scheduler)
    url = "/api/v1/me/people-load/"
    grid = client.get(url, {"week_start": str(MONDAY), "weeks": 1})
    assert grid.status_code == 200, grid.data
    assert {p["name"]: p["resource_kind"] for p in grid.data["people"]} == KINDS
    for person in grid.data["people"]:
        week = client.get(f"{url}{person['resource_id']}/", {"week_start": str(MONDAY)})
        assert week.status_code == 200, week.data
        assert week.data["resource_kind"] == KINDS[person["name"]]


def test_the_kind_costs_no_query_per_assignment(
    client: APIClient, project: Project, task: Task
) -> None:
    urls = (f"/api/v1/tasks/?project={project.pk}", f"/api/v1/task-resources/?task={task.pk}")

    def counts() -> list[int]:
        out = []
        for url in urls:
            with CaptureQueriesContext(
                connection,
            ) as ctx:
                assert client.get(url).status_code == 200
            out.append(len(ctx))
        return out

    counts()  # warm per-process caches
    before = counts()
    for i in range(5):
        _assign(project, task, f"Extra {i}", ResourceKind.AI_AGENT)
    assert counts() == before
