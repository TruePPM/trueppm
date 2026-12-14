"""``Task.assignee`` follows the task's resource assignments (#5366)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()

URL = "/api/v1/task-resources/"


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Std")
    return Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="T", duration=3)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="admin", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _person(project: Project, name: str, *, member: bool = True) -> tuple[Any, Resource]:
    user = User.objects.create_user(username=name, password="pw")
    if member:
        ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    resource = Resource.objects.create(name=name, user=user)
    ProjectResource.objects.create(project=project, resource=resource)
    return user, resource


def _assign(client: APIClient, task: Task, resource: Resource) -> str:
    res = client.post(URL, {"task": str(task.pk), "resource": str(resource.pk), "units": "1.00"})
    assert res.status_code == 201, res.data
    return str(TaskResource.objects.get(task=task, resource=resource).pk)


def _assignee(task: Task) -> Any:
    task.refresh_from_db()
    return task.assignee_id


@pytest.mark.django_db
def test_first_assignment_fills_an_empty_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, res = _person(project, "ana")
    version = task.server_version
    _assign(client, task, res)
    assert _assignee(task) == ana.pk
    assert task.server_version > version


@pytest.mark.django_db
def test_add_then_remove_moves_the_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, ana_res = _person(project, "ana")
    bo, bo_res = _person(project, "bo")
    first = _assign(client, task, ana_res)
    _assign(client, task, bo_res)
    assert _assignee(task) == ana.pk
    assert client.delete(f"{URL}{first}/").status_code == 204
    assert _assignee(task) == bo.pk


@pytest.mark.django_db
def test_removing_the_only_assignment_clears_the_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    _, res = _person(project, "ana")
    row = _assign(client, task, res)
    assert client.delete(f"{URL}{row}/").status_code == 204
    assert _assignee(task) is None


@pytest.mark.django_db
def test_repointing_hands_the_task_to_the_new_person(
    client: APIClient, project: Project, task: Task
) -> None:
    _, zed_res = _person(project, "zed")
    _, amy_res = _person(project, "amy")
    cy, cy_res = _person(project, "cy")
    row = _assign(client, task, zed_res)
    _assign(client, task, amy_res)
    res = client.patch(f"{URL}{row}/", {"resource": str(cy_res.pk)})
    assert res.status_code == 200, res.data
    assert _assignee(task) == cy.pk


@pytest.mark.django_db
def test_assignee_set_without_an_assignment_is_left_alone(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, _ = _person(project, "ana")
    _, bo_res = _person(project, "bo")
    Task.objects.filter(pk=task.pk).update(assignee=ana)
    row = _assign(client, task, bo_res)
    assert client.delete(f"{URL}{row}/").status_code == 204
    assert _assignee(task) == ana.pk


@pytest.mark.django_db
def test_non_member_resource_never_becomes_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    _, res = _person(project, "guest", member=False)
    _assign(client, task, res)
    assert _assignee(task) is None


@pytest.mark.django_db
def test_forced_roster_removal_moves_the_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    _, ana_res = _person(project, "ana")
    bo, bo_res = _person(project, "bo")
    _assign(client, task, ana_res)
    _assign(client, task, bo_res)
    roster = ProjectResource.objects.get(project=project, resource=ana_res)
    res = client.delete(f"/api/v1/project-resources/{roster.pk}/?force=true")
    assert res.status_code == 200, res.data
    assert _assignee(task) == bo.pk


@pytest.mark.django_db
def test_nested_assignments_list_the_assignee_first(
    client: APIClient, project: Project, task: Task
) -> None:
    zed, zed_res = _person(project, "zed")
    _, amy_res = _person(project, "amy")
    _, bo_res = _person(project, "bo")
    for resource in (zed_res, bo_res, amy_res):
        _assign(client, task, resource)
    assert _assignee(task) == zed.pk
    res = client.get(f"/api/v1/tasks/{task.pk}/")
    assert [a["resource_name"] for a in res.data["assignments"]] == ["zed", "amy", "bo"]
