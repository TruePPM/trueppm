"""Qualified task references on the payloads that name a task outside TaskSerializer (#5383)."""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    ChangesetEntry,
    Project,
    Sprint,
    SprintScopeChange,
    Task,
    format_qualified_task_ref,
)
from trueppm_api.apps.resources.models import Resource, TaskResource
from trueppm_api.apps.scheduling.views import _qualify_run_sensitivity

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="Ares",
        code="ARES",
        start_date="2026-01-05",
        calendar=Calendar.objects.create(name="Standard"),
    )


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="qid_admin", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _task(project: Project, name: str, wbs: str, **extra: Any) -> Task:
    return Task.objects.create(project=project, name=name, wbs_path=wbs, **extra)


@pytest.mark.django_db
def test_blocking_task_detail_carries_the_qualified_id(client: APIClient, project: Project) -> None:
    blocker = _task(project, "Blocker", "1")
    task = _task(project, "Waiting", "2", blocking_task=blocker)

    detail = client.get(f"/api/v1/tasks/{task.pk}/").json()["blocking_task_detail"]

    assert detail["qualified_id"] == format_qualified_task_ref(blocker)
    assert detail["qualified_id"].startswith("ARES-T-")


@pytest.mark.django_db
def test_phases_carry_the_qualified_id(client: APIClient, project: Project) -> None:
    phase = _task(project, "Phase", "1")

    rows = client.get(f"/api/v1/projects/{project.pk}/phases/").json()

    assert [r["qualified_id"] for r in rows] == [format_qualified_task_ref(phase)]


@pytest.mark.django_db
def test_resource_allocation_task_carries_the_qualified_id(
    client: APIClient, project: Project
) -> None:
    day = datetime.date(2026, 1, 5)
    task = _task(project, "Assigned", "1", early_start=day, early_finish=day)
    TaskResource.objects.create(task=task, resource=Resource.objects.create(name="Sam"), units=1)

    body = client.get(
        f"/api/v1/projects/{project.pk}/resource-allocation/",
        {"start": "2026-01-01", "end": "2026-01-31"},
    ).json()

    assert body["resources"][0]["tasks"][0]["qualified_id"] == format_qualified_task_ref(task)


@pytest.mark.django_db
def test_sprint_scope_change_event_carries_the_qualified_id(
    client: APIClient, project: Project
) -> None:
    sprint = Sprint.objects.create(
        project=project, name="S1", start_date="2026-01-05", finish_date="2026-01-16"
    )
    task = _task(project, "Injected", "1", sprint=sprint)
    SprintScopeChange.objects.create(sprint=sprint, task=task)

    events = client.get(f"/api/v1/sprints/{sprint.pk}/scope-changes/").json()["events"]

    assert events[0]["task_qualified_id"] == format_qualified_task_ref(task)


@pytest.mark.django_db
def test_changeset_entry_lists_qualified_ids_in_task_id_order(
    client: APIClient, project: Project
) -> None:
    task = _task(project, "Moved", "1")
    gone = "00000000-0000-4000-8000-000000000000"
    ChangesetEntry.objects.create(
        project=project,
        kind="duration",
        surface="api",
        task_ids=[str(task.pk), gone],
        task_names=["Moved", "Gone"],
    )

    entry = client.get(f"/api/v1/projects/{project.pk}/changeset/").json()["entries"][0]

    assert entry["task_qualified_ids"] == [format_qualified_task_ref(task), ""]


@pytest.mark.django_db
def test_expanded_run_sensitivity_is_qualified_without_mutating_the_stored_row(
    project: Project,
) -> None:
    task = _task(project, "Driver", "1")
    stored = {"sensitivity": [{"task_id": str(task.pk), "index": 0.9}]}
    runs: list[dict[str, Any]] = [{"distribution": stored}, {"distribution": None}]

    _qualify_run_sensitivity(project, runs)

    assert runs[0]["distribution"]["sensitivity"][0]["qualified_id"] == (
        format_qualified_task_ref(task)
    )
    assert "qualified_id" not in stored["sensitivity"][0]
    assert runs[1]["distribution"] is None
