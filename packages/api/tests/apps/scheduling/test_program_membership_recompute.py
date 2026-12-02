"""Program-membership writes outside the project PATCH queue a recompute, and a
cancelled sprint stops flooring its tasks (ADR-0168 amendment)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.services import delete_program_cascade, split_program
from trueppm_api.apps.projects.models import (
    Calendar,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import restore_program, soft_delete_program_subtree
from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
from trueppm_api.apps.scheduling.services import build_sched_tasks

User = get_user_model()


def _pending(project: Project) -> bool:
    return ScheduleRequest.objects.filter(
        project=project, status=ScheduleRequestStatus.PENDING
    ).exists()


def _clear(*projects: Project) -> None:
    ScheduleRequest.objects.filter(project__in=projects).delete()


@pytest.fixture
def program(db: object) -> Program:
    return Program.objects.create(name="Prog")


@pytest.fixture
def child(program: Program) -> Project:
    return Project.objects.create(name="Child", program=program, start_date=date(2026, 4, 6))


@pytest.mark.django_db
def test_delete_program_enqueues_recompute_for_detached_project(
    program: Program, child: Project
) -> None:
    _clear(child)
    delete_program_cascade(program.pk, actor=None)
    child.refresh_from_db()
    assert child.program_id is None
    assert _pending(child)


@pytest.mark.django_db
def test_delete_program_skips_trashed_project(program: Program, child: Project) -> None:
    child.soft_delete()
    _clear(child)
    delete_program_cascade(program.pk, actor=None)
    assert not _pending(child)


@pytest.mark.django_db
def test_split_program_enqueues_recompute_for_moved_projects(
    program: Program, child: Project
) -> None:
    stay = Project.objects.create(name="Stay", program=program, start_date=date(2026, 4, 6))
    _clear(child, stay)
    split_program(
        program=program,
        splits=[{"name": "Sub", "project_ids": [str(child.pk)]}],
        actor=User.objects.create_user(username="own", password="pw"),
    )
    child.refresh_from_db()
    assert child.program_id != program.pk
    assert _pending(child)
    assert not _pending(stay)


@pytest.mark.django_db
def test_restore_program_enqueues_recompute_for_reattached_project(
    program: Program, child: Project
) -> None:
    delete_program_cascade(program.pk, actor=None)
    _clear(child)
    restore_program(Program.objects.get(pk=program.pk), actor=None)
    child.refresh_from_db()
    assert child.program_id == program.pk
    assert _pending(child)


@pytest.mark.django_db
def test_subtree_delete_queues_nothing_for_tombstoned_children(
    program: Program, child: Project
) -> None:
    """The subtree path tombstones every child, so there is no live schedule to refresh."""
    _clear(child)
    soft_delete_program_subtree(program, actor=None, reason="")
    assert not _pending(child)


@pytest.fixture
def sprint_project(db: object) -> tuple[Project, Sprint, Task]:
    project = Project.objects.create(
        name="P",
        start_date=date(2026, 4, 6),
        status_date=date(2026, 4, 6),
        calendar=Calendar.objects.create(name="Std"),
    )
    sprint = Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 4, 20),
        finish_date=date(2026, 5, 1),
        state=SprintState.PLANNED,
    )
    task = Task.objects.create(project=project, name="T", duration=2, sprint=sprint)
    return project, sprint, task


def _planned_start(project: Project) -> object:
    rows = list(Task.committed.filter(project=project).select_related("sprint"))
    return build_sched_tasks(rows, suggest_approve=False)[0].planned_start


@pytest.mark.django_db
def test_cancelled_sprint_does_not_floor_task(
    sprint_project: tuple[Project, Sprint, Task],
) -> None:
    project, sprint, _ = sprint_project
    assert _planned_start(project) == date(2026, 4, 20)
    Sprint.objects.filter(pk=sprint.pk).update(state=SprintState.CANCELLED)
    assert _planned_start(project) is None


@pytest.mark.django_db
def test_cancel_endpoint_enqueues_recompute_and_drops_floor(
    sprint_project: tuple[Project, Sprint, Task],
) -> None:
    project, sprint, _ = sprint_project
    user = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    client = APIClient()
    client.force_authenticate(user=user)
    _clear(project)
    resp = client.post(f"/api/v1/sprints/{sprint.pk}/cancel/")
    assert resp.status_code == 200
    assert _pending(project)
    assert _planned_start(project) is None
