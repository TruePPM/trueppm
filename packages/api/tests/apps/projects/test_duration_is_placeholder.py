"""``duration_is_placeholder``: a duration the server defaulted because nobody sent one (#2760).

A bulk create without ``duration`` stores the model default of 1 day, which is also a
legitimate estimate. These tests pin the two halves of the signal that tells them apart:
it is set only where the default stood in for a missing value, and it is cleared only by
a write that supplies one.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _no_recalculate() -> Any:
    with patch("trueppm_api.apps.projects.views._enqueue_recalculate"):
        yield


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Paste", start_date=date(2027, 1, 4), calendar=calendar)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = get_user_model().objects.create_user(username="ph-owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _bulk(client: APIClient, project: Project, *ops: dict[str, Any]) -> Any:
    resp = client.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": list(ops)}, format="json"
    )
    assert resp.status_code == 207, resp.data
    assert resp.data["rejected"] == []
    return resp


def _create(client: APIClient, project: Project, **data: Any) -> Task:
    row_id = str(uuid.uuid4())
    _bulk(client, project, {"op": "create", "id": row_id, "data": {"name": "Row", **data}})
    return Task.objects.get(pk=row_id)


def _patch(client: APIClient, task: Task, **data: Any) -> dict[str, Any]:
    resp = client.patch(f"/api/v1/tasks/{task.pk}/", data, format="json")
    assert resp.status_code == 200, resp.data
    return dict(resp.data)


def _served(client: APIClient, task: Task) -> bool:
    return bool(client.get(f"/api/v1/tasks/{task.pk}/").data["duration_is_placeholder"])


# --- set -------------------------------------------------------------------


def test_bulk_create_flags_only_the_row_that_sent_no_duration(
    client: APIClient, project: Project
) -> None:
    missing = _create(client, project)
    one_day = _create(client, project, duration=1)

    assert (missing.duration, missing.duration_is_placeholder) == (1, True)
    assert (one_day.duration, one_day.duration_is_placeholder) == (1, False)


def test_a_finish_date_is_a_duration(client: APIClient, project: Project) -> None:
    """The server derives the duration from ``planned_finish``, so nothing was defaulted."""
    task = _create(client, project, planned_start="2027-01-04", planned_finish="2027-01-08")
    assert task.duration == 5
    assert task.duration_is_placeholder is False


def test_every_task_read_model_serves_it(client: APIClient, project: Project) -> None:
    task = _create(client, project)
    pk = str(task.pk)

    listed = client.get("/api/v1/tasks/", {"project": str(project.pk)}).data["results"]
    assert [r["duration_is_placeholder"] for r in listed if r["id"] == pk] == [True]
    assert _served(client, task) is True

    bootstrap = client.get("/api/v1/schedule-tasks/", {"project": str(project.pk)}).data["results"]
    assert [r["duration_is_placeholder"] for r in bootstrap if str(r["id"]) == pk] == [True]

    pulled = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": 0}).json()
    rows = pulled["changes"]["tasks"]
    synced = [r for bucket in ("created", "updated") for r in rows[bucket] if r["id"] == pk]
    assert [r["duration_is_placeholder"] for r in synced] == [True]


def test_a_client_cannot_set_it(client: APIClient, project: Project) -> None:
    flagged = _create(client, project)
    _patch(client, flagged, duration_is_placeholder=False)
    assert _served(client, flagged) is True

    chosen = _create(client, project, duration=3, duration_is_placeholder=True)
    assert chosen.duration_is_placeholder is False
    _patch(client, chosen, duration_is_placeholder=True)
    assert _served(client, chosen) is False


# --- cleared ---------------------------------------------------------------


@pytest.mark.parametrize("duration", [5, 1])
def test_patching_a_duration_clears_it(client: APIClient, project: Project, duration: int) -> None:
    """Including the same value: confirming that one day is right answers the question."""
    task = _create(client, project)
    before = task.server_version

    assert _patch(client, task, duration=duration)["duration_is_placeholder"] is False

    task.refresh_from_db()
    assert task.duration == duration
    assert task.duration_is_placeholder is False
    assert task.server_version > before, "an offline client must receive the cleared flag"


def test_dragging_the_finish_clears_it(client: APIClient, project: Project) -> None:
    task = _create(client, project, planned_start="2027-01-04")
    assert task.duration_is_placeholder is True
    assert _patch(client, task, planned_finish="2027-01-06")["duration_is_placeholder"] is False


def test_an_unrelated_write_keeps_it(client: APIClient, project: Project) -> None:
    task = _create(client, project)
    body = _patch(client, task, name="Renamed", notes="n", duration_unit="hours")
    assert body["duration_is_placeholder"] is True


def test_bulk_update_and_replayed_create_follow_the_same_rule(
    client: APIClient, project: Project
) -> None:
    task = _create(client, project)
    pk = str(task.pk)
    # A replay of the same create still sends no duration, so it answers nothing.
    _bulk(client, project, {"op": "create", "id": pk, "data": {"name": "Row"}})
    _bulk(client, project, {"op": "update", "id": pk, "data": {"name": "Row 2"}})
    assert _served(client, task) is True
    _bulk(client, project, {"op": "update", "id": pk, "data": {"duration": 4}})
    assert _served(client, task) is False


def test_offline_upload_clears_it(client: APIClient, project: Project) -> None:
    task = _create(client, project)
    with (
        patch("trueppm_api.apps.sync.throttles.SyncUploadThrottle.allow_request", lambda *a: True),
    ):
        resp = client.post(
            f"/api/v1/projects/{project.pk}/sync/",
            {
                "client_batch_id": str(uuid.uuid4()),
                "changes": {
                    "tasks": {
                        "created": [],
                        "updated": [{"id": str(task.pk), "duration": 6}],
                        "deleted": [],
                    }
                },
            },
            format="json",
        )
    assert resp.status_code == 200, resp.data
    assert _served(client, task) is False


# --- a row whose duration is not an estimate --------------------------------


def test_a_phase_reads_false_and_gets_its_answer_back(client: APIClient, project: Project) -> None:
    """``duration`` on a phase is a rollup; the parked estimate is still a default."""
    parent = _create(client, project)
    child_id = str(uuid.uuid4())
    _bulk(
        client,
        project,
        {
            "op": "create",
            "id": child_id,
            "data": {"name": "Child", "duration": 3, "parent_id": str(parent.pk)},
        },
    )
    assert _served(client, parent) is False

    # A duration sent for a phase does not reach the parked estimate, so it is no answer.
    _patch(client, parent, duration=9)
    assert client.delete(f"/api/v1/tasks/{child_id}/").status_code == 204
    parent.refresh_from_db()
    assert parent.duration == 1
    assert _served(client, parent) is True


def test_a_milestone_reads_false_and_unflagging_restores_the_default(
    client: APIClient, project: Project
) -> None:
    task = _create(client, project)
    # The web sends the zero alongside the flag; it is the gate's, not an estimate.
    assert _patch(client, task, is_milestone=True, duration=0)["duration_is_placeholder"] is False

    body = _patch(client, task, is_milestone=False)
    assert (body["duration"], body["duration_is_placeholder"]) == (1, True)


def test_unflagging_a_milestone_with_a_duration_clears_it(
    client: APIClient, project: Project
) -> None:
    task = _create(client, project, is_milestone=True)
    body = _patch(client, task, is_milestone=False, duration=2)
    assert (body["duration"], body["duration_is_placeholder"]) == (2, False)


def test_history_does_not_track_it(project: Project) -> None:
    """Tracked, it would be named in the merge header as a field no client sent (ADR-0217)."""
    assert "duration_is_placeholder" not in {f.name for f in Task.history.model._meta.get_fields()}
