"""A PostgreSQL deadlock abort answers a retryable 409, not a 500 (#4911)."""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import OperationalError
from psycopg.errors import DeadlockDetected
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task
from trueppm_api.apps.projects.views import DependencyViewSet

pytestmark = pytest.mark.django_db


def _deadlock() -> OperationalError:
    try:
        raise OperationalError("deadlock detected") from DeadlockDetected("deadlock detected")
    except OperationalError as exc:
        return exc


@pytest.fixture
def setup() -> tuple[APIClient, Project, Task, Task]:
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="DL", start_date=date(2026, 1, 1), calendar=cal)
    user = get_user_model().objects.create_user(username="dl_owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    a = Task.objects.create(project=project, name="A", duration=1, wbs_path="1")
    b = Task.objects.create(project=project, name="B", duration=1, wbs_path="2")
    client = APIClient()
    client.force_authenticate(user=user)
    return client, project, a, b


def _assert_retryable(resp: Any) -> None:
    assert resp.status_code == 409, resp.content
    assert resp.json()["code"] == "conflict"
    assert "retry" in resp.json()["detail"].lower()


def test_dependency_create_deadlock_is_a_retryable_409(setup: Any) -> None:
    client, _project, a, b = setup
    with patch.object(DependencyViewSet, "perform_create", side_effect=_deadlock()):
        resp = client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(a.pk), "successor": str(b.pk), "dep_type": "FS"},
            format="json",
        )
    _assert_retryable(resp)


def test_dependency_patch_deadlock_is_a_retryable_409(setup: Any) -> None:
    client, _project, a, b = setup
    dep = Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
    with patch.object(DependencyViewSet, "perform_update", side_effect=_deadlock()):
        resp = client.patch(f"/api/v1/dependencies/{dep.pk}/", {"lag": 1}, format="json")
    _assert_retryable(resp)


@pytest.mark.parametrize("action", ["indent", "outdent", "reparent"])
def test_structural_move_deadlock_is_a_retryable_409(setup: Any, action: str) -> None:
    client, project, a, b = setup
    body = {"new_parent_id": str(a.pk)} if action == "reparent" else None
    with patch("trueppm_api.apps.projects.views.structural_parent", side_effect=_deadlock()):
        resp = client.post(
            f"/api/v1/projects/{project.pk}/tasks/{b.pk}/{action}/", body, format="json"
        )
    _assert_retryable(resp)


def test_other_operational_errors_are_not_reclassified(setup: Any) -> None:
    client, project, _a, b = setup
    boom = OperationalError("connection lost")
    with (
        patch("trueppm_api.apps.projects.views.structural_parent", side_effect=boom),
        pytest.raises(OperationalError),
    ):
        client.post(f"/api/v1/projects/{project.pk}/tasks/{b.pk}/indent/")
