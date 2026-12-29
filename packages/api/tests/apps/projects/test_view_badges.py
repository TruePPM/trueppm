"""``view_badges`` on status-summary and its per-user opt-in (#1465)."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    BoardColumnConfig,
    Calendar,
    Project,
    ProjectSignalPrivacyPolicy,
    SignalAudience,
    Sprint,
    SprintBurnSnapshot,
    SprintState,
    Task,
    TaskStatus,
)
from trueppm_api.apps.scheduling.services import project_today

pytestmark = pytest.mark.django_db

User = get_user_model()


@pytest.fixture
def project() -> Project:
    cal = Calendar.objects.create(name="Std")
    return Project.objects.create(name="Badges", start_date=date(2026, 4, 1), calendar=cal)


def _client(project: Project, username: str, role: int) -> APIClient:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _get(client: APIClient, project: Project, query: str = "?view_badges=true") -> Any:
    response = client.get(f"/api/v1/projects/{project.pk}/status-summary/{query}")
    assert response.status_code == 200
    return response.data


def _active_sprint(project: Project) -> Sprint:
    today = project_today(project)
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        start_date=today - timedelta(days=5),
        finish_date=today + timedelta(days=4),
        state=SprintState.ACTIVE,
        committed_points=20,
    )
    SprintBurnSnapshot.objects.create(
        sprint=sprint,
        snapshot_date=today,
        remaining_points=15,
        completed_points=5,
        remaining_task_count=0,
        completed_task_count=0,
    )
    return sprint


def test_absent_unless_requested(project: Project) -> None:
    client = _client(project, "m", Role.MEMBER)
    assert "view_badges" not in _get(client, project, "")


def test_nothing_to_report(project: Project) -> None:
    client = _client(project, "m", Role.MEMBER)
    assert _get(client, project)["view_badges"] == {
        "sprint": None,
        "wip_over": False,
        "critical_overdue_count": 0,
    }


def test_sprint_day_and_trend(project: Project) -> None:
    _active_sprint(project)
    client = _client(project, "m", Role.MEMBER)
    # Day 6 of 10: the ideal line has 8 left, 15 remain, so 7 behind.
    assert _get(client, project)["view_badges"]["sprint"] == {
        "day": 6,
        "total": 10,
        "trend_points": -7,
    }


def test_trend_respects_the_velocity_signal_ceiling(project: Project) -> None:
    _active_sprint(project)
    ProjectSignalPrivacyPolicy.objects.create(
        project=project, signal_visibility={"velocity": {"audience": SignalAudience.TEAM}}
    )
    manager = _client(project, "pm", Role.ADMIN)
    sprint = _get(manager, project)["view_badges"]["sprint"]
    assert sprint == {"day": 6, "total": 10, "trend_points": None}


def test_wip_over_limit(project: Project) -> None:
    BoardColumnConfig.objects.create(
        project=project,
        columns=[{"status": TaskStatus.IN_PROGRESS, "label": "Doing", "wip_limit": 1}],
    )
    client = _client(project, "m", Role.MEMBER)
    Task.objects.create(project=project, name="a", duration=1, status=TaskStatus.IN_PROGRESS)
    assert _get(client, project)["view_badges"]["wip_over"] is False
    Task.objects.create(project=project, name="b", duration=1, status=TaskStatus.IN_PROGRESS)
    assert _get(client, project)["view_badges"]["wip_over"] is True


def test_counts_only_overdue_critical_incomplete_tasks(project: Project) -> None:
    today = project_today(project)
    past, future = today - timedelta(days=1), today + timedelta(days=1)
    rows = [
        ("overdue", True, past, TaskStatus.IN_PROGRESS),
        ("not critical", False, past, TaskStatus.IN_PROGRESS),
        ("not yet due", True, future, TaskStatus.IN_PROGRESS),
        ("done", True, past, TaskStatus.COMPLETE),
    ]
    for name, critical, finish, status in rows:
        Task.objects.create(
            project=project,
            name=name,
            duration=1,
            status=status,
            is_critical=critical,
            early_finish=finish,
        )
    client = _client(project, "m", Role.MEMBER)
    assert _get(client, project)["view_badges"]["critical_overdue_count"] == 1


def test_preference_is_off_by_default_and_per_user(project: Project) -> None:
    mine = _client(project, "a", Role.MEMBER)
    theirs = _client(project, "b", Role.MEMBER)
    assert mine.get("/api/v1/auth/me/").data["view_badges"] is False
    patched = mine.patch("/api/v1/auth/me/profile/", {"view_badges": True}, format="json")
    assert patched.status_code == 200
    assert mine.get("/api/v1/auth/me/").data["view_badges"] is True
    assert theirs.get("/api/v1/auth/me/").data["view_badges"] is False
