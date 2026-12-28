"""A level with a gap still hands out a free position (#2791).

A deleted child leaves ``1.1, 1.3``; ``child count + 1`` then named ``1.3``, which a
live row holds, and the request failed with a 500 at COMMIT.
"""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.inbound_sync import _allocate_wbs
from trueppm_api.apps.projects.models import Calendar, Project, Task

# The (project, wbs_path) constraint is deferred, so only a real COMMIT checks it.
pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def project() -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Gaps", start_date=date(2026, 1, 5), calendar=calendar)


@pytest.fixture
def owner(project: Project) -> APIClient:
    user = get_user_model().objects.create_user(username="owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _tasks(project: Project, *paths: str) -> dict[str, Task]:
    return {
        p: Task.objects.create(project=project, name=f"T{p}", duration=1, wbs_path=p) for p in paths
    }


def _shape(project: Project) -> dict[str, str]:
    rows = Task.objects.filter(project=project, is_deleted=False)
    return {name: str(path) for name, path in rows.values_list("name", "wbs_path")}


def _post(client: APIClient, url: str, body: dict[str, Any]) -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        return client.post(url, body, format="json")


def test_create_under_a_parent_with_a_gap(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "1.1", "1.3")

    r = _post(
        owner,
        "/api/v1/tasks/",
        {"project": str(project.pk), "name": "new", "duration": 1, "parent_id": str(t["1"].pk)},
    )

    assert r.status_code == 201, r.content
    assert _shape(project)["new"] == "1.4"


def test_bulk_creates_under_a_parent_with_a_gap(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "1.1", "1.3")
    data = {"duration": 1, "parent_id": str(t["1"].pk)}

    r = _post(
        owner,
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {"operations": [{"op": "create", "data": {**data, "name": n}} for n in ("a", "b")]},
    )

    assert (r.status_code, r.data["rejected"]) == (207, [])
    assert (_shape(project)["a"], _shape(project)["b"]) == ("1.4", "1.5")


def test_indent_under_a_parent_with_a_gap(owner: APIClient, project: Project) -> None:
    t = _tasks(project, "1", "1.1", "1.3", "2")

    r = _post(owner, f"/api/v1/projects/{project.pk}/tasks/{t['2'].pk}/indent/", {})

    assert r.status_code == 200, r.content
    assert _shape(project)["T2"] == "1.4"


def test_outdent_adopts_followers_past_a_gap(owner: APIClient, project: Project) -> None:
    """The outdented task already has ``.2`` and no ``.1``; its follower goes to ``.3``."""
    t = _tasks(project, "1", "1.1", "1.1.2", "1.2")

    r = _post(owner, f"/api/v1/projects/{project.pk}/tasks/{t['1.1'].pk}/outdent/", {})

    assert r.status_code == 200, r.content
    assert _shape(project) == {"T1": "1", "T1.1": "2", "T1.1.2": "2.2", "T1.2": "2.3"}


def test_an_inbound_subtask_under_a_parent_with_a_gap(project: Project) -> None:
    _tasks(project, "1", "1.1", "1.3")

    assert _allocate_wbs(project, "1") == ("1.4", True)
