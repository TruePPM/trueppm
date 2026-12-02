"""A request that recomputes several projects writes their outbox rows in one sorted
order across the WHOLE request, not per call.

Task delete enqueues the far side of a cascaded cross-project edge inside the cascade
helper and its own project afterwards; task and project restore do the reverse. Two
such requests on projects P and Q would otherwise take the pending-row locks in
opposite orders and one of them would be aborted by Postgres.
"""

from __future__ import annotations

import uuid
from contextlib import nullcontext
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Program, Project, Task
from trueppm_api.apps.scheduling import services
from trueppm_api.apps.scheduling.models import ScheduleRequestReason

START = date(2030, 3, 4)
# Chosen so the PREDECESSOR project sorts AFTER the successor project.
PRED_PID = "ffffffff-0000-4000-8000-00000000aaaa"
SUCC_PID = "00000000-0000-4000-8000-00000000bbbb"
SORTED = [SUCC_PID, PRED_PID]


@pytest.fixture
def client(db: object) -> APIClient:
    owner = get_user_model().objects.create_user(username="owner-order", password="pw")
    c = APIClient()
    c.force_authenticate(user=owner)
    c.owner = owner  # type: ignore[attr-defined]
    return c


@pytest.fixture
def world(client: APIClient) -> dict[str, Any]:
    cal = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="Order")
    pred = Project.objects.create(
        id=PRED_PID, name="Pred", start_date=START, calendar=cal, program=program
    )
    succ = Project.objects.create(
        id=SUCC_PID, name="Succ", start_date=START, calendar=cal, program=program
    )
    for p in (pred, succ):
        ProjectMembership.objects.create(
            project=p,
            user=client.owner,  # type: ignore[attr-defined]
            role=Role.OWNER,
        )
    p1 = Task.objects.create(project=pred, name="P1", duration=5)
    s1 = Task.objects.create(project=succ, name="S1", duration=2)
    Dependency.objects.create(
        predecessor=p1,
        successor=s1,
        dep_type="FS",
        lag=0,
        pending_acceptance=False,
        accepted_at=timezone.now(),
    )
    return {"pred": pred, "succ": succ, "p1": p1, "s1": s1}


class _Order:
    """Record the project ids whose outbox row is written, in order."""

    def __init__(self) -> None:
        self.seen: list[str] = []
        self._real = services.ensure_pending_schedule_request

    def __call__(self, project_id: str, reason: Any = ScheduleRequestReason.TASK_CHANGE) -> Any:
        self.seen.append(str(project_id))
        return self._real(project_id, reason)


def _recorded() -> Any:
    order = _Order()
    return patch.object(services, "ensure_pending_schedule_request", side_effect=order), order


@pytest.mark.django_db
class TestSortedAcrossTheRequest:
    def test_task_destroy_in_the_lower_project(
        self, client: APIClient, world: dict[str, Any]
    ) -> None:
        """Far side (sorts after) was enqueued first by the cascade; own project last."""
        cm, order = _recorded()
        with cm:
            r = client.delete(f"/api/v1/tasks/{world['s1'].pk}/")
        assert r.status_code == 204, r.data
        assert order.seen == SORTED

    def test_task_restore_in_the_higher_project(
        self, client: APIClient, world: dict[str, Any]
    ) -> None:
        """Own project (sorts after) was enqueued first; the revived edge's far side last."""
        assert client.delete(f"/api/v1/tasks/{world['p1'].pk}/").status_code == 204
        cm, order = _recorded()
        with cm:
            r = client.post(f"/api/v1/tasks/{world['p1'].pk}/restore/")
        assert r.status_code == 200, r.data
        assert order.seen == SORTED

    def test_project_restore_of_the_higher_project(
        self, client: APIClient, world: dict[str, Any]
    ) -> None:
        """Own project (sorts after) was enqueued inside the savepoint; far side after it."""
        assert client.delete(f"/api/v1/projects/{PRED_PID}/").status_code == 204
        cm, order = _recorded()
        with cm:
            r = client.post(f"/api/v1/projects/{PRED_PID}/restore/")
        assert r.status_code == 200, r.data
        assert order.seen == SORTED

    def test_bulk_delete_in_the_lower_project(
        self, client: APIClient, world: dict[str, Any]
    ) -> None:
        """A bulk delete cascades the same cross-project edge as a single delete."""
        cm, order = _recorded()
        with cm:
            r = client.post(
                f"/api/v1/projects/{SUCC_PID}/tasks/bulk/",
                {"operations": [{"op": "delete", "id": str(world["s1"].pk)}]},
                format="json",
            )
        assert r.status_code in (200, 207), r.data
        assert r.data["applied"], r.data
        assert order.seen == SORTED

    def test_sync_upload_delete_in_the_lower_project(
        self, client: APIClient, world: dict[str, Any]
    ) -> None:
        """A synced tombstone cascades the edge, then the view enqueues its own project."""
        body = {
            "client_batch_id": str(uuid.uuid4()),
            "changes": {"tasks": {"created": [], "updated": [], "deleted": [str(world["s1"].pk)]}},
        }
        cm, order = _recorded()
        with (
            cm,
            patch(
                "trueppm_api.apps.sync.throttles.SyncUploadThrottle.allow_request",
                return_value=True,
            ),
            patch(
                "trueppm_api.apps.sync.throttles.sync_batch_concurrency_slot",
                return_value=nullcontext(),
            ),
        ):
            r = client.post(f"/api/v1/projects/{SUCC_PID}/sync/", body, format="json")
        assert r.status_code == 200, r.data
        assert len(r.data["applied"]["tasks"]["deleted"]) == 1, r.data
        assert order.seen == SORTED
