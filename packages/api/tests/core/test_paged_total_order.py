"""Every list the web app follows page by page is paged over a total order.

Offset pages over an order with ties can repeat one row and skip another. PostgreSQL
happens to return small tied sets consistently often enough that "no duplicates" alone
passes without the fix, so the tests pin the tie-break itself: tied rows come back in
primary-key order.
"""

from __future__ import annotations

from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.urls import resolve
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.msproject.models import ImportRequest
from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Risk, Task
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.core.pagination import TotalOrderPageMixin, total_order

User = get_user_model()
_X = "00000000-0000-0000-0000-000000000000"
ROWS = 55  # past the default PAGE_SIZE of 50


@pytest.mark.parametrize(
    "path",
    [
        f"programs/{_X}/backlog-items/",
        f"programs/{_X}/label-tasks/",
        "tasks/",
        f"projects/{_X}/api-tokens/",
        f"programs/{_X}/api-tokens/",
        "me/api-tokens/",
        "calendars/",
        "dependencies/",
        "me/external-items/",
        f"projects/{_X}/labels/",
        "programs/",
        "project-resources/",
        "project-templates/",
        "resource-skills/",
        f"projects/{_X}/risks/",
        f"projects/{_X}/risks/{_X}/comments/",
        "task-resources/",
        f"projects/{_X}/tasks/{_X}/attachments/",
        f"projects/{_X}/tasks/{_X}/comments/",
        f"projects/{_X}/tasks/{_X}/notes/",
        "projects/",
        "velocity-suggestions/",
        f"projects/{_X}/webhooks/",
        f"programs/{_X}/webhooks/",
    ],
)
def test_followed_list_views_page_over_a_total_order(path: str) -> None:
    func: Any = resolve(f"/api/v1/{path}").func
    assert issubclass(func.cls, TotalOrderPageMixin)


@pytest.mark.django_db
def test_total_order_keeps_the_ordering_and_appends_the_key() -> None:
    # Explicit ordering, Meta.ordering (with an expression), and no ordering at all.
    assert total_order(Project.objects.order_by("name")).query.order_by == ("name", "pk")
    assert total_order(Task.objects.all()).query.order_by == (*Task._meta.ordering, "pk")
    assert total_order(Dependency.objects.all()).query.order_by == ("pk",)


@pytest.fixture
def client(project: Project) -> APIClient:
    # Superuser for the workspace-gated reads, project OWNER for the project-gated ones.
    user = User.objects.create_superuser(username="root", password="pw")
    ProjectMembership.objects.create(user=user, project=project, role=Role.OWNER)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Standard", hours_per_day=8.0)
    return Project.objects.create(name="Alpha", start_date="2025-01-01", calendar=calendar)


def _every_page(api: APIClient, url: str) -> list[str]:
    ids: list[str] = []
    next_url: str | None = url
    while next_url:
        response = api.get(next_url)
        assert response.status_code == 200, response.data
        ids += [str(row["id"]) for row in response.data["results"]]
        next_url = response.data["next"]
    return ids


def _tied_tasks(project: Project, count: int) -> list[Task]:
    # Same name, distinct outline paths: live paths are unique within a project.
    return [
        Task.objects.create(project=project, name="Same", wbs_path=str(i), duration=1)
        for i in range(1, count + 1)
    ]


@pytest.mark.django_db
def test_assignments_pages_break_name_ties_by_key(client: APIClient, project: Project) -> None:
    resource = Resource.objects.create(name="Ada")
    rows = [
        TaskResource.objects.create(task=task, resource=resource)
        for task in _tied_tasks(project, ROWS)
    ]
    ids = _every_page(client, f"/api/v1/resources/{resource.pk}/assignments/")
    assert ids == sorted(str(r.pk) for r in rows)


@pytest.mark.django_db
def test_meta_ordered_list_breaks_ties_by_key(client: APIClient, project: Project) -> None:
    rows = [
        Risk.objects.create(project=project, title="Same", probability=3, impact=3)
        for _ in range(ROWS)
    ]
    ids = _every_page(client, f"/api/v1/projects/{project.pk}/risks/")
    assert ids == sorted(str(r.pk) for r in rows)


@pytest.mark.django_db
def test_explicitly_ordered_list_breaks_ties_by_key(client: APIClient, project: Project) -> None:
    # Distinct people who share a name, which is what the view sorts by.
    people = [Resource.objects.create(name="Ada") for _ in range(ROWS)]
    rows = [ProjectResource.objects.create(project=project, resource=p) for p in people]
    ids = _every_page(client, f"/api/v1/project-resources/?project={project.pk}")
    assert ids == sorted(str(r.pk) for r in rows)


@pytest.mark.django_db
def test_unordered_list_pages_by_key(client: APIClient, project: Project) -> None:
    tasks = _tied_tasks(project, ROWS + 1)
    rows = [Dependency.objects.create(predecessor=tasks[0], successor=t) for t in tasks[1:]]
    ids = _every_page(client, f"/api/v1/dependencies/?task={tasks[0].pk}")
    assert ids == sorted(str(r.pk) for r in rows)


@pytest.mark.django_db
def test_import_provenance_breaks_timestamp_ties_by_key(
    client: APIClient, project: Project
) -> None:
    rows = [ImportRequest.objects.create(project=project) for _ in range(ROWS)]
    ImportRequest.objects.all().update(requested_at=rows[0].requested_at)
    ids = _every_page(client, f"/api/v1/projects/{project.pk}/imports/")
    assert ids == sorted(str(r.pk) for r in rows)
