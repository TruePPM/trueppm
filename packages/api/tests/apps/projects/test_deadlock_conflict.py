"""A PostgreSQL deadlock abort answers a retryable 409, not a 500 (#4911)."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import OperationalError
from psycopg.errors import DeadlockDetected
from rest_framework.test import APIClient

from tests.apps.projects.test_retro_lock_order import _hold_and_contend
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


# ── A real deadlock, not a mocked exception (#4911) ─────────────────────────────

#: Fixed pks so the dependency save's pk-ordered endpoint lock takes Design first.
DESIGN_PK = uuid.UUID("00000000-0000-4000-8000-0000000000d1")
BUILD_PK = uuid.UUID("00000000-0000-4000-8000-0000000000d2")


@pytest.mark.django_db(transaction=True)
def test_dependency_save_against_indent_real_deadlock_answers_409_and_keeps_nothing() -> None:
    """Close the #4911 lock cycle on two connections and read the loser's wire answer.

    The dependency save row-locks both endpoints in pk order (Design, then Build). The
    indent locks the moved task (Build) and then its level's siblings (Design). The
    indent is held at ``structural_parent`` while it holds Build until the dependency
    save is observably waiting on Build while holding Design; then it asks for Design,
    and PostgreSQL aborts one of the two. Whichever it picks must answer 409
    ``conflict`` through the API, and none of its writes may survive.
    """
    from trueppm_api.apps.projects.models import structural_parent as original

    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="DLR", start_date=date(2026, 1, 1), calendar=cal)
    user = get_user_model().objects.create_user(username="dl_real", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    Task.objects.create(pk=DESIGN_PK, project=project, name="Design", duration=1, wbs_path="1")
    Task.objects.create(pk=BUILD_PK, project=project, name="Build", duration=1, wbs_path="2")

    def client() -> APIClient:
        c = APIClient()
        c.force_authenticate(user=user)
        return c

    def indent_holder(gate: Callable[[], None]) -> int:
        def gated(task: Task, *, lock: bool = False) -> Task | None:
            # Reached holding Build's row lock and before the sibling lock on Design.
            gate()
            return original(task, lock=lock)

        with patch("trueppm_api.apps.projects.views.structural_parent", gated):
            resp = client().post(f"/api/v1/projects/{project.pk}/tasks/{BUILD_PK}/indent/")
        return int(resp.status_code)

    def dependency_save() -> Any:
        return client().post(
            "/api/v1/dependencies/",
            {"predecessor": str(DESIGN_PK), "successor": str(BUILD_PK), "dep_type": "FS"},
            format="json",
        )

    results = _hold_and_contend(indent_holder, dependency_save)

    assert results.get("contender_blocked") is True, results
    dep_resp = results["contender"]
    assert not isinstance(dep_resp, Exception), dep_resp
    indent_status = results["holder"]
    assert not isinstance(indent_status, Exception), indent_status
    statuses = sorted([indent_status, dep_resp.status_code])
    assert statuses == [200, 409] or statuses == [201, 409], results

    build = Task.objects.get(pk=BUILD_PK)
    if dep_resp.status_code == 409:
        assert dep_resp.json()["code"] == "conflict"
        assert "retry" in dep_resp.json()["detail"].lower()
        # The loser's link is not stored; the winner's indent is.
        assert not Dependency.objects.filter(predecessor_id=DESIGN_PK).exists()
        assert str(build.wbs_path) == "1.1"
    else:
        # The indent lost: Build is still a root task, and the link was saved.
        assert str(build.wbs_path) == "2"
        assert Dependency.objects.filter(
            predecessor_id=DESIGN_PK, successor_id=BUILD_PK, is_deleted=False
        ).exists()
