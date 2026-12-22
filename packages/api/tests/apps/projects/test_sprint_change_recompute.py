"""A task that leaves a sprint, or joins one, requests a schedule recompute.

A sprint-assigned task is floored at the sprint's start date (ADR-0168), so every
write that changes ``Task.sprint`` changes the task's computed dates.
"""

from __future__ import annotations

from datetime import date
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    RetroActionItem,
    Sprint,
    SprintRetro,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import record_sprint_scope_change, reject_scope_change
from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

User = get_user_model()


@pytest.fixture
def owner(db: object) -> object:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def project(owner: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=cal)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )


def _inject(project: Project, sprint: Sprint, by: object, name: str) -> SprintScopeChange:
    task = Task.objects.create(project=project, name=name, duration=1, sprint=sprint)
    return record_sprint_scope_change(task=task, sprint=sprint, by=by)


def _clear_requests() -> None:
    ScheduleRequest.objects.all().delete()


def _pending(project: Project) -> int:
    return ScheduleRequest.objects.filter(
        project=project, status=ScheduleRequestStatus.PENDING
    ).count()


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_single_reject_requests_a_recompute(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    sc = _inject(project, sprint, owner, "T")
    _clear_requests()

    reject_scope_change(sc, owner)

    assert _pending(project) == 1


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_reject_of_a_slip_requests_nothing(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    """A rejected slip leaves the task in its sprint, so its floor is unchanged."""
    from trueppm_api.apps.projects.models import ScopeChangeKind

    sc = _inject(project, sprint, owner, "T")
    SprintScopeChange.objects.filter(pk=sc.pk).update(kind=ScopeChangeKind.SLIP)
    sc.refresh_from_db()
    _clear_requests()

    reject_scope_change(sc, owner)

    assert _pending(project) == 0


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_batch_reject_requests_a_recompute(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    _inject(project, sprint, owner, "A")
    _inject(project, sprint, owner, "B")
    _clear_requests()
    client = APIClient()
    client.force_authenticate(user=owner)

    resp = client.post(f"/api/v1/sprints/{sprint.pk}/scope-changes/reject/", {}, format="json")

    assert resp.status_code == 200
    assert len(resp.data["rejected"]) == 2
    assert _pending(project) == 1  # both rows coalesce onto one request


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_retro_pull_of_a_promoted_item_requests_a_recompute(
    _broadcast: object, project: Project, owner: object
) -> None:
    closed = Sprint.objects.create(
        project=project,
        name="S0",
        start_date=date(2025, 12, 1),
        finish_date=date(2025, 12, 14),
        state=SprintState.COMPLETED,
    )
    planned = Sprint.objects.create(
        project=project,
        name="Next",
        start_date=date(2026, 3, 2),
        finish_date=date(2026, 3, 13),
        state=SprintState.PLANNED,
    )
    task = Task.objects.create(project=project, name="Promoted", duration=1)
    item = RetroActionItem.objects.create(
        retro=SprintRetro.objects.create(sprint=closed, notes="r"),
        text="x",
        promoted_task_id=task.pk,
    )
    _clear_requests()
    client = APIClient()
    client.force_authenticate(user=owner)

    resp = client.post(
        f"/api/v1/sprints/{closed.pk}/retrospective/action-items/{item.pk}/pull-to-sprint/",
        {"target_sprint_id": str(planned.pk)},
        format="json",
    )

    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.sprint_id == planned.pk
    assert _pending(project) == 1
