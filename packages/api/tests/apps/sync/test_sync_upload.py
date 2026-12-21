"""Tests for the mobile sync upload (push) endpoint — ADR-0082 / issue #667.

Covers the acceptance criteria: batch atomicity (drop-mid-commit reruns cleanly),
idempotent retry (duplicate client_batch_id is a no-op), expired-batch re-run,
per-row RBAC parity with the REST path, LWW conflict handling, and the
unsupported-collection guard.
"""

from __future__ import annotations

import importlib
import uuid
from contextlib import nullcontext
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.exceptions import Throttled
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    TaskStatus,
    TaskType,
)
from trueppm_api.apps.projects.services import recompute_milestone_rollup
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.sync.models import SyncBatch, SyncBatchStatus
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole
from trueppm_api.settings import base

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _bypass_upload_throttle() -> Any:
    """Bypass the upload rate throttle AND the concurrency slot for these tests.

    Both hit Redis, so leaving them live would couple every upload assertion to a
    running Redis and turn a cache blip into a spurious 429. The rate throttle fails
    *closed* on error (#1719); the concurrency slot (#1756) fails *open*, but pinning
    it to a plain passthrough keeps these integration tests deterministic regardless
    of Redis state. Each guard's own behavior is covered directly — the rate throttle
    in ``test_upload_throttle.py``, the slot in ``test_sync_concurrency.py`` (unit)
    and ``test_concurrency_slot_returns_429`` below (wiring). Mirrors the
    throttle-bypass pattern in ``test_task_collaboration.py``.
    """
    with (
        patch(
            "trueppm_api.apps.sync.throttles.SyncUploadThrottle.allow_request",
            return_value=True,
        ),
        patch(
            "trueppm_api.apps.sync.throttles.sync_batch_concurrency_slot",
            return_value=nullcontext(),
        ),
    ):
        yield


@pytest.fixture
def user(db: object) -> Any:
    return User.objects.create_user(username="up_user", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Std")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="UpProj", start_date=date(2026, 1, 1), calendar=calendar)


def _make_membership(project: Project, user: Any, role: int) -> ProjectMembership:
    return ProjectMembership.objects.create(project=project, user=user, role=role)


def _grant_po_facet(project: Project, user: Any) -> None:
    """Give ``user`` the Product Owner facet on ``project``'s default team.

    Mirrors ``test_product_backlog._grant_facet``: the facet lives on the
    TeamMembership row, and the on_commit mirror signal does not run under the test
    transaction, so materialize the default team + facet row directly.
    """
    team, _ = Team.objects.get_or_create(
        project=project,
        is_default=True,
        is_deleted=False,
        defaults={"name": "Default Team", "short_id": "T01", "server_version": 1},
    )
    TeamMembership.objects.update_or_create(
        team=team,
        user=user,
        is_deleted=False,
        defaults={"role": TeamRole.MEMBER, "is_product_owner": True},
    )


@pytest.fixture
def admin_client(project: Project, user: Any) -> APIClient:
    """A Project Manager (ADMIN) — may edit any task. Used for golden paths."""
    _make_membership(project, user, Role.ADMIN)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/sync/"


def _payload(client_batch_id: str | None = None, **collections: Any) -> dict[str, Any]:
    """Build a WatermelonDB-shaped upload envelope for the tasks collection."""
    tasks = {
        "created": collections.get("created", []),
        "updated": collections.get("updated", []),
        "deleted": collections.get("deleted", []),
    }
    return {
        "client_batch_id": client_batch_id or str(uuid.uuid4()),
        "changes": {"tasks": tasks},
    }


# ---------------------------------------------------------------------------
# Auth / RBAC
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_upload_requires_auth(project: Project) -> None:
    resp = APIClient().post(_url(project), _payload(), format="json")
    assert resp.status_code == 401


@pytest.mark.django_db
def test_upload_requires_membership(project: Project) -> None:
    outsider = User.objects.create_user(username="out", password="pw")
    c = APIClient()
    c.force_authenticate(user=outsider)
    resp = c.post(_url(project), _payload(), format="json")
    assert resp.status_code == 403


@pytest.mark.django_db
def test_viewer_cannot_upload(project: Project) -> None:
    viewer = User.objects.create_user(username="viewer", password="pw")
    _make_membership(project, viewer, Role.VIEWER)
    c = APIClient()
    c.force_authenticate(user=viewer)
    resp = c.post(
        _url(project),
        _payload(created=[{"id": str(uuid.uuid4()), "name": "X"}]),
        format="json",
    )
    assert resp.status_code == 403
    assert not Task.objects.exists()


@pytest.mark.django_db
def test_upload_404_for_missing_project(admin_client: APIClient) -> None:
    resp = admin_client.post(f"/api/v1/projects/{uuid.uuid4()}/sync/", _payload(), format="json")
    assert resp.status_code == 404


# ---------------------------------------------------------------------------
# Golden paths: create / update / delete
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_create_task(admin_client: APIClient, project: Project) -> None:
    task_id = str(uuid.uuid4())
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": task_id, "name": "Field note"}]),
        format="json",
    )
    assert resp.status_code == 200
    task = Task.objects.get(pk=task_id)
    assert task.name == "Field note"
    # The per-row optimistic-lock token: a fresh row has saved once.
    assert task.server_version == 1
    body = resp.json()
    assert body["applied"]["tasks"]["created"] == [{"id": task_id, "server_version": 1}]
    # The response watermark is on the *cursor* scale, not the save-count scale
    # (ADR-0686) — it is the value the client adopts as its next `since`.
    assert body["timestamp"] == task.sync_seq
    project.refresh_from_db()
    assert body["timestamp"] == project.last_sync_version


@pytest.mark.django_db
def test_update_task_lww(admin_client: APIClient, project: Project) -> None:
    task = Task.objects.create(project=project, name="Orig", notes="")
    start_version = task.server_version
    resp = admin_client.post(
        _url(project),
        # Send a deliberately stale server_version — LWW applies anyway (no 409).
        _payload(updated=[{"id": str(task.pk), "server_version": 0, "notes": "edited offline"}]),
        format="json",
    )
    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.notes == "edited offline"
    assert task.server_version > start_version
    assert resp.json()["applied"]["tasks"]["updated"][0]["id"] == str(task.pk)


@pytest.mark.django_db
def test_delete_task_tombstones(admin_client: APIClient, project: Project) -> None:
    task = Task.objects.create(project=project, name="Doomed")
    start_version = task.server_version
    resp = admin_client.post(_url(project), _payload(deleted=[str(task.pk)]), format="json")
    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.is_deleted is True
    assert task.deleted_version == task.server_version
    assert task.server_version > start_version


# ---------------------------------------------------------------------------
# Idempotent retry (duplicate client_batch_id) — the lost-ACK case
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_duplicate_batch_is_noop(admin_client: APIClient, project: Project) -> None:
    task_id = str(uuid.uuid4())
    batch_id = str(uuid.uuid4())
    payload = _payload(client_batch_id=batch_id, created=[{"id": task_id, "name": "Once"}])

    first = admin_client.post(_url(project), payload, format="json")
    assert first.status_code == 200

    # Replay the identical batch — the lost-ACK retry.
    second = admin_client.post(_url(project), payload, format="json")
    assert second.status_code == 200
    # Identical stored response, and crucially no double-apply: still one task,
    # still at server_version 1 (a second create/update would have bumped it).
    assert second.json() == first.json()
    assert Task.objects.filter(pk=task_id).count() == 1
    assert Task.objects.get(pk=task_id).server_version == 1
    assert SyncBatch.objects.filter(client_batch_id=batch_id).count() == 1


@pytest.mark.django_db
def test_expired_batch_reruns(admin_client: APIClient, project: Project, user: Any) -> None:
    """A duplicate of an *expired* batch re-runs rather than replaying."""
    batch_id = uuid.uuid4()
    # Simulate a completed batch from >24h ago that has aged out of the dedup
    # window (and whose applied task was since removed). actor_user is set to the
    # same uploading user so the expired-row collision path is exercised (#894).
    stale = SyncBatch.objects.create(
        client_batch_id=batch_id,
        project=project,
        actor_user=user,
        status=SyncBatchStatus.COMPLETED,
        response_body={"stale": True},
    )
    SyncBatch.objects.filter(pk=stale.pk).update(created_at=timezone.now() - timedelta(hours=25))

    task_id = str(uuid.uuid4())
    resp = admin_client.post(
        _url(project),
        _payload(client_batch_id=str(batch_id), created=[{"id": task_id, "name": "Re-run"}]),
        format="json",
    )
    assert resp.status_code == 200
    # It re-ran (applied the create) instead of replaying the stale body.
    assert resp.json() != {"stale": True}
    assert Task.objects.filter(pk=task_id).exists()
    # The stale row was replaced by a fresh completed one.
    fresh = SyncBatch.objects.get(client_batch_id=batch_id)
    assert fresh.is_fresh()
    assert fresh.status == SyncBatchStatus.COMPLETED


# ---------------------------------------------------------------------------
# Atomicity — all-or-nothing per batch
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_forbidden_row_rolls_back_whole_batch(project: Project) -> None:
    """A batch with one forbidden op applies none of its rows (all-or-nothing)."""
    member = User.objects.create_user(username="member", password="pw")
    _make_membership(project, member, Role.MEMBER)
    c = APIClient()
    c.force_authenticate(user=member)

    # Row B is owned by someone else — a Member may not edit it.
    other = User.objects.create_user(username="other", password="pw")
    not_mine = Task.objects.create(project=project, name="Theirs", assignee=other)

    new_id = str(uuid.uuid4())
    resp = c.post(
        _url(project),
        _payload(
            created=[{"id": new_id, "name": "Mine"}],
            updated=[{"id": str(not_mine.pk), "notes": "sneaky edit"}],
        ),
        format="json",
    )
    assert resp.status_code == 403
    # The valid created row must NOT have been persisted — the forbidden row
    # rolled the whole batch back.
    assert not Task.objects.filter(pk=new_id).exists()
    not_mine.refresh_from_db()
    assert not_mine.notes == ""
    # And no SyncBatch row was left behind to block a corrected re-upload.
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_apply_failure_rolls_back_and_reruns_cleanly(
    admin_client: APIClient, project: Project, user: Any
) -> None:
    """Drop-mid-commit: a failure leaves nothing committed and a retry succeeds."""
    task_id = str(uuid.uuid4())
    batch_id = str(uuid.uuid4())
    payload = _payload(client_batch_id=batch_id, created=[{"id": task_id, "name": "Resilient"}])

    # Simulate the connection dropping mid-commit by raising inside apply.
    crash_client = APIClient(raise_request_exception=False)
    crash_client.force_authenticate(user=user)
    with patch(
        "trueppm_api.apps.sync.upload.apply_task_changes",
        side_effect=RuntimeError("connection dropped"),
    ):
        crashed = crash_client.post(_url(project), payload, format="json")
    assert crashed.status_code == 500
    # Nothing committed — neither the task nor the batch envelope.
    assert not Task.objects.filter(pk=task_id).exists()
    assert not SyncBatch.objects.filter(client_batch_id=batch_id).exists()

    # The client retries the same batch id; this time it applies cleanly.
    retry = admin_client.post(_url(project), payload, format="json")
    assert retry.status_code == 200
    assert Task.objects.filter(pk=task_id).exists()


# ---------------------------------------------------------------------------
# Per-row RBAC parity with IsProjectMemberWriteOrOwn
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_member_can_edit_own_task(project: Project) -> None:
    member = User.objects.create_user(username="m2", password="pw")
    _make_membership(project, member, Role.MEMBER)
    mine = Task.objects.create(project=project, name="Mine", assignee=member)
    c = APIClient()
    c.force_authenticate(user=member)
    resp = c.post(
        _url(project),
        _payload(updated=[{"id": str(mine.pk), "notes": "my update"}]),
        format="json",
    )
    assert resp.status_code == 200
    mine.refresh_from_db()
    assert mine.notes == "my update"


@pytest.mark.django_db
def test_scheduler_cannot_edit_task_content(project: Project) -> None:
    sched = User.objects.create_user(username="sched", password="pw")
    _make_membership(project, sched, Role.SCHEDULER)
    task = Task.objects.create(project=project, name="T", assignee=sched)
    c = APIClient()
    c.force_authenticate(user=sched)
    resp = c.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "notes": "nope"}]),
        format="json",
    )
    assert resp.status_code == 403
    task.refresh_from_db()
    assert task.notes == ""


@pytest.mark.django_db
def test_scheduler_cannot_create_task_via_sync(project: Project) -> None:
    """Sync create applies REST create's IsProjectPlanAuthor rule (#4466).

    The Scheduler band clears the endpoint's ``>= MEMBER`` floor but is refused task
    content, so a create it could push would commit a row it can never edit or delete
    (the half-authored plan, ADR-0773). The refusal is a 403 and nothing survives:
    no Task row and no SyncBatch envelope. The batch carries a create ONLY — a rider
    update would be refused on its own (the band cannot edit content) and make the
    rollback assertion pass for the wrong reason, which is how the first draft of
    this test went green before the fix.
    """
    sched = User.objects.create_user(username="sched_create", password="pw")
    _make_membership(project, sched, Role.SCHEDULER)
    new_id = str(uuid.uuid4())
    c = APIClient()
    c.force_authenticate(user=sched)
    resp = c.post(
        _url(project),
        _payload(created=[{"id": new_id, "name": "Half-authored"}]),
        format="json",
    )
    assert resp.status_code == 403
    assert not Task.objects.filter(pk=new_id).exists()
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_viewer_cannot_create_task_via_sync(project: Project) -> None:
    viewer = User.objects.create_user(username="viewer_create", password="pw")
    _make_membership(project, viewer, Role.VIEWER)
    new_id = str(uuid.uuid4())
    c = APIClient()
    c.force_authenticate(user=viewer)
    resp = c.post(_url(project), _payload(created=[{"id": new_id, "name": "Nope"}]), format="json")
    assert resp.status_code == 403
    assert not Task.objects.filter(pk=new_id).exists()


@pytest.mark.django_db
@pytest.mark.parametrize("role", [Role.MEMBER, Role.ADMIN])
def test_plan_authoring_roles_can_create_task_via_sync(project: Project, role: int) -> None:
    author = User.objects.create_user(username=f"author_{role}", password="pw")
    _make_membership(project, author, role)
    new_id = str(uuid.uuid4())
    c = APIClient()
    c.force_authenticate(user=author)
    resp = c.post(
        _url(project), _payload(created=[{"id": new_id, "name": "Authored"}]), format="json"
    )
    assert resp.status_code == 200
    assert Task.objects.filter(pk=new_id).exists()


@pytest.mark.django_db
def test_scheduler_cannot_delete_task(project: Project) -> None:
    sched = User.objects.create_user(username="sched2", password="pw")
    _make_membership(project, sched, Role.SCHEDULER)
    task = Task.objects.create(project=project, name="T", assignee=sched)
    c = APIClient()
    c.force_authenticate(user=sched)
    resp = c.post(_url(project), _payload(deleted=[str(task.pk)]), format="json")
    assert resp.status_code == 403
    task.refresh_from_db()
    assert task.is_deleted is False


@pytest.mark.django_db
def test_product_owner_can_edit_unowned_story_via_sync(project: Project) -> None:
    """A PO-facet Member may edit an unowned STORY via sync — REST parity (#1771).

    The upload path previously re-implemented the role matrix without the Product
    Owner facet, so a PO grooming stories offline was 403'd (and the whole batch
    rolled back). It now calls ``can_user_edit_task`` directly, so PATCH-parity holds.
    """
    po = User.objects.create_user(username="po_sync", password="pw")
    _make_membership(project, po, Role.MEMBER)
    _grant_po_facet(project, po)
    story = Task.objects.create(
        project=project, name="Groom me", type=TaskType.STORY, status=TaskStatus.BACKLOG
    )
    c = APIClient()
    c.force_authenticate(user=po)
    resp = c.post(
        _url(project),
        _payload(updated=[{"id": str(story.pk), "notes": "groomed offline"}]),
        format="json",
    )
    assert resp.status_code == 200
    story.refresh_from_db()
    assert story.notes == "groomed offline"


@pytest.mark.django_db
def test_product_owner_facet_does_not_widen_schedule_task_edit_via_sync(
    project: Project,
) -> None:
    """The PO facet is EPIC/STORY-scoped: a PO-facet Member still cannot edit an
    unowned schedule TASK via sync, matching the REST serializer gate."""
    po = User.objects.create_user(username="po_sync2", password="pw")
    _make_membership(project, po, Role.MEMBER)
    _grant_po_facet(project, po)
    task = Task.objects.create(project=project, name="Sched", type=TaskType.TASK)
    c = APIClient()
    c.force_authenticate(user=po)
    resp = c.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "notes": "nope"}]),
        format="json",
    )
    assert resp.status_code == 403
    task.refresh_from_db()
    assert task.notes == ""


@pytest.mark.django_db
def test_product_owner_facet_cannot_delete_unowned_story_via_sync(project: Project) -> None:
    """The PO widening is edit-only — deleting an unowned STORY via sync stays an
    Admin/assignee act, so the delete bucket passes method='DELETE' and 403s the PO."""
    po = User.objects.create_user(username="po_sync3", password="pw")
    _make_membership(project, po, Role.MEMBER)
    _grant_po_facet(project, po)
    story = Task.objects.create(
        project=project, name="Del me", type=TaskType.STORY, status=TaskStatus.BACKLOG
    )
    c = APIClient()
    c.force_authenticate(user=po)
    resp = c.post(_url(project), _payload(deleted=[str(story.pk)]), format="json")
    assert resp.status_code == 403
    story.refresh_from_db()
    assert story.is_deleted is False


# ---------------------------------------------------------------------------
# Validation guards
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_unsupported_collection_rejected(admin_client: APIClient, project: Project) -> None:
    body = {
        "client_batch_id": str(uuid.uuid4()),
        "changes": {"dependencies": {"created": [{"id": str(uuid.uuid4())}]}},
    }
    resp = admin_client.post(_url(project), body, format="json")
    assert resp.status_code == 400
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_missing_client_batch_id_rejected(admin_client: APIClient, project: Project) -> None:
    resp = admin_client.post(_url(project), {"changes": {"tasks": {"created": []}}}, format="json")
    assert resp.status_code == 400


# ---------------------------------------------------------------------------
# Typed envelope shape (#786) — the changes map is a typed nested serializer
# (per-collection created/updated/deleted) instead of an opaque DictField. A
# well-formed batch is still accepted byte-identically; a malformed envelope is
# rejected at serializer validation with a 400 before any batch row is written.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_typed_envelope_accepts_well_formed(admin_client: APIClient, project: Project) -> None:
    """A valid WatermelonDB-shaped batch is still accepted under the typed envelope."""
    task_id = str(uuid.uuid4())
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": task_id, "name": "Typed"}]),
        format="json",
    )
    assert resp.status_code == 200
    assert Task.objects.filter(pk=task_id).exists()


@pytest.mark.django_db
@pytest.mark.parametrize(
    "bad_changes",
    [
        pytest.param("not-an-object", id="changes-is-a-string"),
        pytest.param(["a", "list"], id="changes-is-a-list"),
        pytest.param({"tasks": {"deleted": "should-be-a-list"}}, id="deleted-not-a-list"),
        pytest.param(
            {"tasks": {"created": ["row-must-be-an-object"]}}, id="created-row-not-object"
        ),
    ],
)
def test_malformed_envelope_rejected(
    admin_client: APIClient, project: Project, bad_changes: Any
) -> None:
    """The typed nested serializer rejects a malformed changes envelope with a 400.

    Each case is shape-invalid at the envelope level (before per-row task
    validation), so it is caught by ``SyncUploadRequestSerializer`` and no
    ``SyncBatch`` row is written.
    """
    body = {"client_batch_id": str(uuid.uuid4()), "changes": bad_changes}
    resp = admin_client.post(_url(project), body, format="json")
    assert resp.status_code == 400
    assert not SyncBatch.objects.exists()
    assert not Task.objects.exists()


@pytest.mark.django_db
def test_cross_project_sprint_rejected(admin_client: APIClient, project: Project) -> None:
    """Assigning a sprint from another project is an IDOR — rejected at validate."""
    other = Project.objects.create(name="Other", start_date=date(2026, 1, 1))
    foreign_sprint = Sprint.objects.create(
        project=other, name="S", start_date=date(2026, 1, 1), finish_date=date(2026, 1, 14)
    )
    task = Task.objects.create(project=project, name="T")
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "sprint": str(foreign_sprint.pk)}]),
        format="json",
    )
    assert resp.status_code == 400
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_archived_project_rejects_upload(admin_client: APIClient, project: Project) -> None:
    """Archived projects are hard read-only — the upload must not bypass that (#530)."""
    project.is_archived = True
    project.save(update_fields=["is_archived"])
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": str(uuid.uuid4()), "name": "X"}]),
        format="json",
    )
    assert resp.status_code == 403
    assert not Task.objects.exists()


@pytest.mark.django_db
def test_batch_too_large_rejected(admin_client: APIClient, project: Project, settings: Any) -> None:
    settings.TRUEPPM_SYNC_BATCH_MAX_ROWS = 2
    rows = [{"id": str(uuid.uuid4()), "name": f"T{i}"} for i in range(3)]
    resp = admin_client.post(_url(project), _payload(created=rows), format="json")
    assert resp.status_code == 400
    assert not Task.objects.exists()
    assert not SyncBatch.objects.exists()


# ---------------------------------------------------------------------------
# Batch-wide owners budget (#3643) — the per-row ``MAX_TASK_OWNERS_PER_WRITE``
# cap (serializers.py, #3596) alone still lets DEFAULT_MAX_BATCH_ROWS rows of
# 100 owners each compose 50,000 entries in one push, same shape as the batch
# task-write endpoint.
# ---------------------------------------------------------------------------


@pytest.fixture
def ana(project: Project) -> Resource:
    """A resource ON the project roster — the only kind ``owners`` accepts."""
    r = Resource.objects.create(name="Ana Rivera", email="ana@example.com")
    ProjectResource.objects.create(project=project, resource=r)
    return r


@pytest.mark.django_db
def test_batch_owners_budget_rejected(
    admin_client: APIClient, project: Project, settings: Any
) -> None:
    """Two rows of 3 owners each sums to 6, over a 5-entry batch-wide budget.

    Checked in ``_validate_and_extract_tasks`` up front, alongside the row-count
    cap above — rejected before the write transaction opens, so nothing partially
    applies.
    """
    settings.TRUEPPM_SYNC_BATCH_MAX_OWNERS = 5
    resource_id = str(uuid.uuid4())
    owners = [{"resource": resource_id, "units": "0.5"}] * 3
    rows = [
        {"id": str(uuid.uuid4()), "name": "T0", "owners": owners},
        {"id": str(uuid.uuid4()), "name": "T1", "owners": owners},
    ]
    resp = admin_client.post(_url(project), _payload(created=rows), format="json")
    assert resp.status_code == 400
    assert not Task.objects.exists()
    assert not SyncBatch.objects.exists()
    message = str(resp.data)
    assert "6" in message
    assert "5" in message


@pytest.mark.django_db
def test_batch_owners_budget_accepted_at_the_cap(
    admin_client: APIClient, project: Project, settings: Any, ana: Resource
) -> None:
    """Exactly the batch-wide owners budget, summed across rows, is accepted.

    An off-by-one here is a shipped 400 on legitimate work, so the at-cap payload
    gets its own test rather than being inferred from the over-cap one.
    """
    settings.TRUEPPM_SYNC_BATCH_MAX_OWNERS = 3
    rows = [
        {
            "id": str(uuid.uuid4()),
            "name": "T0",
            "owners": [{"resource": str(ana.pk), "units": "0.5"}],
        },
        {
            "id": str(uuid.uuid4()),
            "name": "T1",
            "owners": [{"resource": str(ana.pk), "units": "0.25"}] * 2,
        },
    ]
    resp = admin_client.post(_url(project), _payload(created=rows), format="json")
    assert resp.status_code == 200, resp.data
    assert Task.objects.filter(project=project).count() == 2
    assert TaskResource.objects.filter(resource=ana).count() == 2


def test_batch_max_owners_env_var_reaches_the_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    """TRUEPPM_SYNC_BATCH_MAX_OWNERS must be registered via ``env.int()``, not only
    settable in-test via ``django.conf.settings`` (#3735) — the two tests above
    override the live Django setting directly and would stay green even if
    ``settings/base.py`` never read the env var at all. Reload ``settings/base``
    with the var set/unset and assert its module attribute picks up the value,
    the same technique ``test_env_namespace.py`` uses for other TRUEPPM_ vars.
    """
    monkeypatch.setenv("TRUEPPM_SYNC_BATCH_MAX_OWNERS", "42")
    try:
        importlib.reload(base)
        assert base.TRUEPPM_SYNC_BATCH_MAX_OWNERS == 42
    finally:
        importlib.reload(base)  # restore module state for other tests


def test_batch_max_owners_defaults_to_500_when_env_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TRUEPPM_SYNC_BATCH_MAX_OWNERS", raising=False)
    importlib.reload(base)
    assert base.TRUEPPM_SYNC_BATCH_MAX_OWNERS == 500


@pytest.mark.django_db
def test_batch_id_isolated_per_project(
    admin_client: APIClient, project: Project, user: Any
) -> None:
    """The same client_batch_id in two projects does not cross-replay (IDOR guard)."""
    other = Project.objects.create(name="Other2", start_date=date(2026, 1, 1))
    _make_membership(other, user, Role.ADMIN)
    batch_id = str(uuid.uuid4())

    r1 = admin_client.post(
        _url(project),
        _payload(client_batch_id=batch_id, created=[{"id": str(uuid.uuid4()), "name": "InA"}]),
        format="json",
    )
    assert r1.status_code == 200
    # Same batch id, different project — must apply fresh, not replay project A's body.
    r2 = admin_client.post(
        _url(other),
        _payload(client_batch_id=batch_id, created=[{"id": str(uuid.uuid4()), "name": "InB"}]),
        format="json",
    )
    assert r2.status_code == 200
    assert r2.json() != r1.json()
    assert Task.objects.filter(project=other, name="InB").exists()
    assert SyncBatch.objects.filter(client_batch_id=batch_id).count() == 2


@pytest.mark.django_db
def test_wbs_path_not_writable_via_upload(admin_client: APIClient, project: Project) -> None:
    """wbs_path is server-managed and stripped from uploaded rows."""
    task = Task.objects.create(project=project, name="T")
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "notes": "ok", "wbs_path": "9.9.9"}]),
        format="json",
    )
    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.notes == "ok"
    assert str(task.wbs_path or "") != "9.9.9"


@pytest.mark.django_db
def test_update_of_deleted_task_is_skipped(admin_client: APIClient, project: Project) -> None:
    """A benign offline/online race: updating an already-tombstoned row is a no-op."""
    task = Task.objects.create(project=project, name="Gone")
    task.soft_delete()
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "notes": "late edit"}]),
        format="json",
    )
    assert resp.status_code == 200
    assert resp.json()["applied"]["tasks"]["updated"] == []


@pytest.mark.django_db
def test_recreate_of_tombstoned_row_is_skipped(admin_client: APIClient, project: Project) -> None:
    """#1730: re-pushing a created row whose id matches a tombstone is a no-op.

    Without the created-bucket is_deleted guard this ran a full serializer save
    on the dead row, bumping server_version and emitting a spurious task_updated.
    """
    task = Task.objects.create(project=project, name="Gone")
    task.soft_delete()
    task.refresh_from_db()
    version_after_delete = task.server_version

    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": str(task.pk), "name": "Resurrected"}]),
        format="json",
    )
    assert resp.status_code == 200
    # Not reported as created, and no version bump / no content change on the grave.
    assert resp.json()["applied"]["tasks"]["created"] == []
    task.refresh_from_db()
    assert task.is_deleted is True
    assert task.name == "Gone"
    assert task.server_version == version_after_delete


# ---------------------------------------------------------------------------
# Push-path hardening: malformed row ids → clean 400, not 500 (#1730)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_malformed_deleted_id_is_400(admin_client: APIClient, project: Project) -> None:
    resp = admin_client.post(
        _url(project),
        _payload(deleted=["not-a-uuid"]),
        format="json",
    )
    assert resp.status_code == 400


@pytest.mark.django_db
def test_malformed_created_id_is_400(admin_client: APIClient, project: Project) -> None:
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": "nope", "name": "X"}]),
        format="json",
    )
    assert resp.status_code == 400
    assert not Task.objects.exists()


@pytest.mark.django_db
def test_malformed_updated_id_is_400(admin_client: APIClient, project: Project) -> None:
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": "12345", "notes": "x"}]),
        format="json",
    )
    assert resp.status_code == 400


# ---------------------------------------------------------------------------
# Purge task
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Scaling: broadcast coalescing + bulk existing-row fetch (#809)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_bulk_upload_coalesces_into_single_broadcast(
    admin_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: object,
) -> None:
    """A multi-row batch emits ONE tasks_bulk_mutated event, not one per row (#809).

    The previous behavior issued a separate broadcast_board_event per applied row,
    which under a reconnect storm overflowed the channel-layer inbox.
    """
    ids = [str(uuid.uuid4()) for _ in range(5)]
    with (
        # Both helpers are imported function-locally in sync.views, so they must be
        # patched at their source modules where the local import resolves them.
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
    ):
        with django_capture_on_commit_callbacks(execute=True):  # type: ignore[operator]
            resp = admin_client.post(
                _url(project),
                _payload(created=[{"id": tid, "name": f"T{n}"} for n, tid in enumerate(ids)]),
                format="json",
            )
        assert resp.status_code == 200

    # The project is committed (lifecycle ACTIVE), so the adds also form one
    # changeset entry and its counts-only `changeset_updated` (ADR-1477 §2/§5);
    # the task rows themselves still coalesce into one event.
    calls = [c.args for c in mock_bcast.call_args_list if c.args[1] != "changeset_updated"]
    assert len(calls) == 1
    _project_id, event_type, payload = calls[0]
    assert event_type == "tasks_bulk_mutated"
    assert sorted(payload["task_ids"]) == sorted(ids)


@pytest.mark.django_db
def test_owners_write_in_upload_batch_does_not_broadcast_per_entry(
    admin_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: object,
    ana: Resource,
) -> None:
    """#3643: the #809 coalesced ``tasks_bulk_mutated`` already covers an owners row.

    ``_apply_and_record`` fires exactly one ``tasks_bulk_mutated`` per upload,
    unconditionally covering every task id ``applied.events`` names — which already
    includes any row an inline ``owners`` write applied to. A per-entry
    ``assignment_created`` broadcast on top of that would be pure duplicate load, the
    same reasoning that applies to ``POST /tasks/bulk/``.
    """
    task_id = str(uuid.uuid4())
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        resp = admin_client.post(
            _url(project),
            _payload(
                created=[
                    {
                        "id": task_id,
                        "name": "Owned",
                        "owners": [{"resource": str(ana.pk), "units": "0.5"}],
                    }
                ]
            ),
            format="json",
        )
    assert resp.status_code == 200, resp.data
    assert TaskResource.objects.filter(task_id=task_id, resource=ana).exists()

    event_types = {call.args[1] for call in mock_bcast.call_args_list}
    assert "tasks_bulk_mutated" in event_types
    assert "assignment_created" not in event_types


@pytest.mark.django_db
def test_existing_row_lookup_is_a_single_bulk_fetch(
    admin_client: APIClient, project: Project
) -> None:
    """The existing-row lookup is one IN query for the whole batch, not one per row.

    Before #809, apply_task_changes issued Task.objects.filter(pk=row).first() per
    row (N SELECT ... LIMIT 1). Now a single filter(pk__in=...) prefetch serves every
    bucket. Asserting exactly one `id IN (...)` query proves the per-row SELECT is gone.
    """
    tasks = [Task.objects.create(project=project, name=f"T{i}") for i in range(10)]
    payload = _payload(
        updated=[{"id": str(t.pk), "notes": f"note {i}"} for i, t in enumerate(tasks)]
    )
    with CaptureQueriesContext(connection) as ctx:
        resp = admin_client.post(_url(project), payload, format="json")
    assert resp.status_code == 200

    bulk_fetches = [q for q in ctx.captured_queries if '"projects_task"."id" IN (' in q["sql"]]
    assert len(bulk_fetches) == 1


# ---------------------------------------------------------------------------
# Write-amplification regression (#1527)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_bulk_upload_watermark_updates_project_once(
    admin_client: APIClient, project: Project
) -> None:
    """A multi-row batch issues ONE watermark UPDATE, not one per row (#1527).

    The per-row ``post_save`` watermark receiver used to UPDATE projects_project
    once per saved task, re-locking the same project row N times inside the batch
    transaction. ``coalesce_sync_seq`` now draws one cursor for the
    whole batch. Ten updated rows must produce exactly one project-row write.
    """
    tasks = [Task.objects.create(project=project, name=f"T{i}") for i in range(10)]
    payload = _payload(
        updated=[{"id": str(t.pk), "notes": f"note {i}"} for i, t in enumerate(tasks)]
    )
    with CaptureQueriesContext(connection) as ctx:
        resp = admin_client.post(_url(project), payload, format="json")
    assert resp.status_code == 200

    watermark_updates = [
        q
        for q in ctx.captured_queries
        if 'UPDATE "projects_project"' in q["sql"] and "last_sync_version" in q["sql"]
    ]
    assert len(watermark_updates) == 1


@pytest.mark.django_db
def test_bulk_upload_server_version_increment_uses_returning(
    admin_client: APIClient, project: Project
) -> None:
    """Each row's server_version bump is one ``UPDATE ... RETURNING`` (#1527).

    Previously VersionedModel.save() did ``update(server_version=F(...) + 1)`` then a
    separate ``values_list(...).get()`` refetch — two queries per row. It is now a
    single statement, so a five-row update batch produces five RETURNING updates and
    no separate server_version refetch.
    """
    tasks = [Task.objects.create(project=project, name=f"T{i}") for i in range(5)]
    payload = _payload(
        updated=[{"id": str(t.pk), "notes": f"note {i}"} for i, t in enumerate(tasks)]
    )
    with CaptureQueriesContext(connection) as ctx:
        resp = admin_client.post(_url(project), payload, format="json")
    assert resp.status_code == 200

    returning_bumps = [
        q
        for q in ctx.captured_queries
        if 'UPDATE "projects_task"' in q["sql"]
        and "server_version" in q["sql"]
        and "RETURNING" in q["sql"]
    ]
    assert len(returning_bumps) == 5


@pytest.mark.django_db
def test_bulk_batch_versions_and_watermark_are_correct(
    admin_client: APIClient, project: Project
) -> None:
    """A 50-row mixed batch yields per-row versions and one shared delta cursor.

    The two fields are asserted separately because they mean different things
    (ADR-0686). ``server_version`` stays a per-row save count: created rows land
    at 1, updated rows (created at 1) advance to 2. ``sync_seq`` is drawn once for
    the whole batch (#1527's coalescing), so all 50 rows share one value — which
    is also the project watermark and the response ``timestamp``, so the client's
    next pull returns nothing and the batch is delivered exactly once.
    """
    before = Project.objects.values_list("last_sync_version", flat=True).get(pk=project.pk)
    existing = [Task.objects.create(project=project, name=f"E{i}") for i in range(25)]
    created_ids = [str(uuid.uuid4()) for _ in range(25)]
    payload = _payload(
        created=[{"id": cid, "name": f"C{i}"} for i, cid in enumerate(created_ids)],
        updated=[{"id": str(t.pk), "notes": f"u{i}"} for i, t in enumerate(existing)],
    )
    resp = admin_client.post(_url(project), payload, format="json")
    assert resp.status_code == 200

    for cid in created_ids:
        assert Task.objects.get(pk=cid).server_version == 1
    for t in existing:
        t.refresh_from_db()
        assert t.server_version == 2

    batch_ids = [*created_ids, *[str(t.pk) for t in existing]]
    cursors = set(Task.objects.filter(pk__in=batch_ids).values_list("sync_seq", flat=True))
    assert len(cursors) == 1, "a coalesced batch must draw exactly one cursor value"
    cursor = cursors.pop()
    assert cursor > before

    project.refresh_from_db()
    assert project.last_sync_version == cursor
    assert resp.json()["timestamp"] == cursor


@pytest.mark.django_db
def test_versioned_save_default_path_still_probes_existence() -> None:
    """Outside a sync batch, save() still runs the exists() probe (unchanged path).

    #1527 only skips the probe when the caller passes ``known_exists`` (or Django's
    ``force_insert``). The default path must be byte-for-byte identical for every
    other caller, so an update of a loaded row still issues the disambiguating
    ``SELECT ... LIMIT 1`` probe. Uses Calendar — a VersionedModel that does not
    override save() — to isolate the base behavior from Task's own probes.
    """
    cal = Calendar.objects.create(name="Cal")
    cal.name = "Cal2"
    with CaptureQueriesContext(connection) as ctx:
        cal.save()
    sqls = [q["sql"] for q in ctx.captured_queries]
    assert any(s.lstrip().startswith("SELECT") and " LIMIT 1" in s for s in sqls)
    assert any("RETURNING" in s and "server_version" in s for s in sqls)


@pytest.mark.django_db
def test_versioned_save_known_exists_skips_probe() -> None:
    """``save(known_exists=True)`` skips the exists() probe but still increments (#1527)."""
    cal = Calendar.objects.create(name="Cal")
    start = cal.server_version
    cal.name = "Cal2"
    with CaptureQueriesContext(connection) as ctx:
        cal.save(known_exists=True)
    sqls = [q["sql"] for q in ctx.captured_queries]
    assert not any(s.lstrip().startswith("SELECT") and " LIMIT 1" in s for s in sqls)
    assert any("RETURNING" in s and "server_version" in s for s in sqls)
    cal.refresh_from_db()
    assert cal.name == "Cal2"
    assert cal.server_version == start + 1


# ---------------------------------------------------------------------------
# Cross-project IDOR in the created (upsert) bucket (#887)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_created_bucket_cross_project_collision_is_409(
    admin_client: APIClient, project: Project, user: Any
) -> None:
    """A created-row id colliding with a task in another project is a 409, not a write.

    Regression for #887: the created-bucket upsert used to bulk-fetch existing
    rows unscoped by project, so a user who is ADMIN on project A but a
    non-member of project B could push created:[{id: <task in B>}] to A and have
    its content applied to B's task under A's role. The lookup is now scoped to
    the URL project; a foreign id collision forces a 409 (regenerate the id).
    """
    # A second project the uploading user has NO membership on.
    other = Project.objects.create(name="Foreign", start_date=date(2026, 1, 1))
    victim = Task.objects.create(project=other, name="Untouched", notes="original")

    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": str(victim.pk), "name": "hijacked", "notes": "pwned"}]),
        format="json",
    )

    assert resp.status_code == 409
    # The foreign task must be completely unchanged.
    victim.refresh_from_db()
    assert victim.name == "Untouched"
    assert victim.notes == "original"
    assert victim.project_id == other.pk
    # And no batch envelope committed (the whole transaction rolled back).
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_created_bucket_same_project_recreate_still_idempotent(
    admin_client: APIClient, project: Project
) -> None:
    """A created-row id that already exists *in the same project* still upserts.

    Guards that the #887 fix did not break the legitimate idempotent re-create
    path (a row that landed in a prior batch and is re-pushed on reconnect).
    """
    task = Task.objects.create(project=project, name="Orig", notes="")
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": str(task.pk), "name": "Orig", "notes": "re-created"}]),
        format="json",
    )
    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.notes == "re-created"


@pytest.mark.django_db
def test_created_bucket_identical_repush_is_a_noop(
    admin_client: APIClient, project: Project
) -> None:
    """A byte-identical re-push of a created row (a lost-response retry) is applied
    at its unchanged version: no 500, no version or cursor advance, no event (#4935)."""
    task = Task.objects.create(project=project, name="Orig")
    task.refresh_from_db()
    project.refresh_from_db()
    version, seq, watermark = task.server_version, task.sync_seq, project.last_sync_version

    resp = admin_client.post(
        _url(project), _payload(created=[{"id": str(task.pk), "name": "Orig"}]), format="json"
    )

    assert resp.status_code == 200, resp.content
    body = resp.json()
    created = body["applied"]["tasks"]["created"]
    task.refresh_from_db()
    project.refresh_from_db()
    assert (task.server_version, task.sync_seq) == (version, seq)
    assert project.last_sync_version == watermark
    assert created == [{"id": str(task.pk), "server_version": version}]


# ---------------------------------------------------------------------------
# Cross-actor SyncBatch replay leak (#894)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_batch_replay_is_isolated_per_actor(project: Project) -> None:
    """One user cannot replay another user's batch response by reusing its id.

    Regression for #894: SyncBatch was keyed by (project, client_batch_id) only,
    so a second member reusing the same client_batch_id received the first user's
    stored response body (task ids, server_versions, watermark) — an information
    leak across actors. Dedup is now scoped to (project, actor_user,
    client_batch_id): the reused id is a distinct batch and applies fresh.
    """
    admin = User.objects.create_user(username="actor_admin", password="pw")
    _make_membership(project, admin, Role.ADMIN)
    member = User.objects.create_user(username="actor_member", password="pw")
    _make_membership(project, member, Role.MEMBER)

    batch_id = str(uuid.uuid4())

    admin_c = APIClient()
    admin_c.force_authenticate(user=admin)
    admin_task = str(uuid.uuid4())
    r_admin = admin_c.post(
        _url(project),
        _payload(client_batch_id=batch_id, created=[{"id": admin_task, "name": "AdminRow"}]),
        format="json",
    )
    assert r_admin.status_code == 200

    # The member reuses the *same* client_batch_id. It must NOT replay the
    # admin's stored body — it applies the member's own batch.
    member_c = APIClient()
    member_c.force_authenticate(user=member)
    member_task = str(uuid.uuid4())
    r_member = member_c.post(
        _url(project),
        _payload(client_batch_id=batch_id, created=[{"id": member_task, "name": "MemberRow"}]),
        format="json",
    )
    assert r_member.status_code == 200
    # Crucially, the member did not receive the admin's response body.
    assert r_member.json() != r_admin.json()
    assert r_member.json()["applied"]["tasks"]["created"][0]["id"] == member_task
    # Two distinct batch rows, one per actor.
    assert SyncBatch.objects.filter(client_batch_id=batch_id).count() == 2
    assert SyncBatch.objects.filter(client_batch_id=batch_id, actor_user=admin).count() == 1
    assert SyncBatch.objects.filter(client_batch_id=batch_id, actor_user=member).count() == 1


@pytest.mark.django_db
def test_same_actor_replay_still_idempotent(
    admin_client: APIClient, project: Project, user: Any
) -> None:
    """The same user replaying their own batch id still gets the stored response.

    Guards that actor-scoping (#894) did not break the legitimate lost-ACK retry.
    """
    batch_id = str(uuid.uuid4())
    task_id = str(uuid.uuid4())
    payload = _payload(client_batch_id=batch_id, created=[{"id": task_id, "name": "Once"}])

    first = admin_client.post(_url(project), payload, format="json")
    assert first.status_code == 200
    second = admin_client.post(_url(project), payload, format="json")
    assert second.status_code == 200
    assert second.json() == first.json()
    assert Task.objects.filter(pk=task_id).count() == 1
    assert SyncBatch.objects.filter(client_batch_id=batch_id, actor_user=user).count() == 1


@pytest.mark.django_db
def test_purge_deletes_expired_batches(project: Project) -> None:
    from trueppm_api.apps.sync.tasks import _do_purge

    fresh = SyncBatch.objects.create(client_batch_id=uuid.uuid4(), project=project)
    old = SyncBatch.objects.create(client_batch_id=uuid.uuid4(), project=project)
    SyncBatch.objects.filter(pk=old.pk).update(created_at=timezone.now() - timedelta(hours=48))

    _do_purge()

    assert SyncBatch.objects.filter(pk=fresh.pk).exists()
    assert not SyncBatch.objects.filter(pk=old.pk).exists()


@pytest.mark.django_db
def test_sync_link_to_active_sprint_enters_pending_acceptance(
    admin_client: APIClient, project: Project
) -> None:
    """ADR-0102 §4: a task linked to an ACTIVE sprint via the sync upload enters
    pending-acceptance (sprint_pending=True + a PENDING SprintScopeChange) — it
    does NOT land straight in the commitment. Closes the bypass where the gate
    lived only in TaskViewSet.perform_update and the sync path skipped it.
    """
    sprint = Sprint.objects.create(
        project=project,
        name="Active",
        start_date=date(2026, 1, 3),
        finish_date=date(2026, 1, 17),
        state=SprintState.ACTIVE,
    )
    task = Task.objects.create(project=project, name="Injected via sync", duration=1)
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "sprint": str(sprint.pk)}]),
        format="json",
    )
    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.sprint_id == sprint.pk
    assert task.sprint_pending is True
    assert SprintScopeChange.objects.filter(
        sprint=sprint, task=task, status=ScopeChangeStatus.PENDING
    ).exists()


@pytest.mark.django_db
def test_sync_upload_of_20_sprint_rows_emits_one_milestone_rollup(
    admin_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: Any,
) -> None:
    """#4654: a batch linking 20 tasks into a milestone-targeting sprint recomputes
    and broadcasts that milestone's rollup once, not once per row. The upload runs in
    one atomic block, so the deferred flush fires a single time at commit."""
    milestone = Task.objects.create(
        project=project,
        name="Launch",
        duration=0,
        is_milestone=True,
        early_finish=date(2026, 4, 30),
        early_start=date(2026, 4, 30),
    )
    sprint = Sprint.objects.create(
        project=project,
        name="Planned",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.PLANNED,
        target_milestone=milestone,
    )
    tasks = [Task.objects.create(project=project, name=f"R{i}", duration=1) for i in range(20)]
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        patch(
            "trueppm_api.apps.projects.services.recompute_milestone_rollup",
            wraps=recompute_milestone_rollup,
        ) as recompute,
        django_capture_on_commit_callbacks(execute=True),
    ):
        resp = admin_client.post(
            _url(project),
            _payload(updated=[{"id": str(t.pk), "sprint": str(sprint.pk)} for t in tasks]),
            format="json",
        )
    assert resp.status_code == 200
    assert recompute.call_count == 1
    rollups = [c for c in broadcast.call_args_list if c.args[1] == "milestone_rollup_updated"]
    assert len(rollups) == 1
    assert rollups[0].args[2]["milestone_id"] == str(milestone.pk)


# ---------------------------------------------------------------------------
# Assignee membership (#684) — the sync upload reuses TaskSerializer, so its
# validate_assignee gate applies here identically to the REST path.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_sync_create_with_non_member_assignee_rejected(
    admin_client: APIClient, project: Project
) -> None:
    """A sync-created task cannot be assigned to a user with no project membership —
    the serializer rejects it (400) and the whole batch rolls back."""
    outsider = User.objects.create_user(username="sync_outsider", password="pw")
    task_id = str(uuid.uuid4())
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": task_id, "name": "Foreign owner", "assignee": outsider.pk}]),
        format="json",
    )
    assert resp.status_code == 400
    assert not Task.objects.filter(pk=task_id).exists()


@pytest.mark.django_db
def test_sync_update_assignee_to_non_member_rejected(
    admin_client: APIClient, project: Project
) -> None:
    """A sync update cannot re-point an existing task at a non-member assignee."""
    outsider = User.objects.create_user(username="sync_outsider2", password="pw")
    task = Task.objects.create(project=project, name="Orig", duration=1)
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "assignee": outsider.pk}]),
        format="json",
    )
    assert resp.status_code == 400
    task.refresh_from_db()
    assert task.assignee_id is None


@pytest.mark.django_db
def test_sync_create_with_member_assignee_succeeds(
    admin_client: APIClient, project: Project
) -> None:
    """A sync-created task assigned to a live project member is accepted."""
    member = User.objects.create_user(username="sync_member", password="pw")
    _make_membership(project, member, Role.MEMBER)
    task_id = str(uuid.uuid4())
    resp = admin_client.post(
        _url(project),
        _payload(created=[{"id": task_id, "name": "Owned via sync", "assignee": member.pk}]),
        format="json",
    )
    assert resp.status_code == 200
    assert Task.objects.get(pk=task_id).assignee_id == member.pk


# ---------------------------------------------------------------------------
# Field-level lost-update guard on the push path (#1718, ADR-0217)
#
# A stale /sync/ upload of a field a concurrent REST writer changed must NOT
# silently clobber it (the pre-#1718 last-writer-wins hole). It is reported as a
# per-row conflict and skipped, mirroring the REST 409 — without aborting the
# whole batch, so a non-conflicting row in the same batch still commits.
# ---------------------------------------------------------------------------


def _conflict_payload(base: int, **collections: Any) -> dict[str, Any]:
    """An upload envelope carrying the client's last-pull watermark as the base."""
    payload = _payload(**collections)
    payload["last_pulled_at"] = base
    return payload


@pytest.mark.django_db
def test_stale_sync_update_conflicts_and_does_not_clobber(
    admin_client: APIClient, project: Project
) -> None:
    task = Task.objects.create(project=project, name="Design", notes="orig")
    # The checkpoint a client pulling right after creation adopts (ADR-1549).
    base = task.sync_seq

    # A concurrent writer (e.g. a REST PATCH) changes the SAME field the offline
    # batch is about to edit, bumping server_version past the client's base.
    task.name = "Their name"
    task.save()
    task.refresh_from_db()
    concurrent_version = task.server_version
    assert task.sync_seq > base  # the row moved past the client's checkpoint

    resp = admin_client.post(
        _url(project),
        _conflict_payload(base, updated=[{"id": str(task.pk), "name": "My name"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()

    # The stale row is reported as a conflict, NOT applied.
    assert body["applied"]["tasks"]["updated"] == []
    conflicts = body["conflicts"]["tasks"]
    assert len(conflicts) == 1
    entry = conflicts[0]
    assert entry["id"] == str(task.pk)
    assert entry["conflict_fields"] == ["name"]
    assert entry["server_value"]["name"] == "Their name"
    assert entry["client_value"]["name"] == "My name"
    assert entry["server_version"] == concurrent_version

    # No clobber and — crucially — no server_version bump for the rejected row.
    task.refresh_from_db()
    assert task.name == "Their name"
    assert task.server_version == concurrent_version


@pytest.mark.django_db
def test_push_gap_over_history_cap_is_ambiguous_conflict_and_not_saved(
    admin_client: APIClient, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row further behind than the cap is reported ambiguous, never applied (#2347)."""
    from trueppm_api.apps.sync import conflict as sync_conflict

    task = Task.objects.create(project=project, name="Design", notes="orig")
    # The checkpoint a client pulling right after creation adopts (ADR-1549).
    base = task.sync_seq
    for n in range(2):
        task.notes = f"concurrent {n}"
        task.save()
    task.refresh_from_db()
    concurrent_version = task.server_version
    monkeypatch.setattr(sync_conflict, "MAX_CONFLICT_HISTORY_GAP", 1)

    # The edit touches a DIFFERENT field than the concurrent writes, so only the
    # gap cap can make it a conflict.
    resp = admin_client.post(
        _url(project),
        _conflict_payload(base, updated=[{"id": str(task.pk), "name": "My name"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["applied"]["tasks"]["updated"] == []
    conflicts = body["conflicts"]["tasks"]
    assert [c["id"] for c in conflicts] == [str(task.pk)]
    assert conflicts[0]["ambiguous"] is True

    task.refresh_from_db()
    assert task.name == "Design"
    assert task.server_version == concurrent_version


@pytest.mark.django_db
def test_nonconflicting_row_applies_alongside_a_conflict(
    admin_client: APIClient, project: Project
) -> None:
    stale = Task.objects.create(project=project, name="Stale", notes="")
    fresh = Task.objects.create(project=project, name="Fresh", notes="")
    base = max(stale.sync_seq, fresh.sync_seq)

    # Only `stale` is edited concurrently; `fresh` is untouched since the pull.
    stale.name = "Their name"
    stale.save()

    resp = admin_client.post(
        _url(project),
        _conflict_payload(
            base,
            updated=[
                {"id": str(stale.pk), "name": "My name"},
                {"id": str(fresh.pk), "notes": "field note"},
            ],
        ),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()

    # The untouched row applies; the concurrently-edited one conflicts.
    assert [r["id"] for r in body["applied"]["tasks"]["updated"]] == [str(fresh.pk)]
    assert [c["id"] for c in body["conflicts"]["tasks"]] == [str(stale.pk)]

    stale.refresh_from_db()
    fresh.refresh_from_db()
    assert stale.name == "Their name"  # not clobbered
    assert fresh.notes == "field note"  # applied


@pytest.mark.django_db
def test_disjoint_sync_edit_still_merges(admin_client: APIClient, project: Project) -> None:
    """A stale edit to a DIFFERENT field than the concurrent writer merges (not a conflict).

    Parity with the REST field-level merge: disjoint edits are not data loss, so the
    upload applies rather than blocking on a bare version regression.
    """
    task = Task.objects.create(project=project, name="Design", notes="orig")
    # The checkpoint a client pulling right after creation adopts (ADR-1549).
    base = task.sync_seq

    # Concurrent writer changes `status`; the offline batch edits `notes`.
    task.status = TaskStatus.IN_PROGRESS
    task.save()

    resp = admin_client.post(
        _url(project),
        _conflict_payload(base, updated=[{"id": str(task.pk), "notes": "edited offline"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["conflicts"]["tasks"] == []
    assert [r["id"] for r in body["applied"]["tasks"]["updated"]] == [str(task.pk)]

    task.refresh_from_db()
    assert task.notes == "edited offline"  # our edit landed
    assert task.status == TaskStatus.IN_PROGRESS  # the concurrent edit survived


# ---------------------------------------------------------------------------
# The batch checkpoint is a project sync_seq, not a row counter (#2499, ADR-1549)
#
# `last_pulled_at` is the `timestamp` the client adopted from its last pull — a
# value on the project's `sync_seq` number line. It used to be compared to the
# row's own `server_version`, so for any row whose save counter sat below the
# project watermark (almost every row) the guard said "client is current" and the
# offline edit silently clobbered a concurrent one.
# ---------------------------------------------------------------------------


def _task_below_watermark(project: Project, watermark: int = 500) -> tuple[Task, int]:
    """A task created after the project's sequence passed ``watermark``.

    Returns the task and the checkpoint a client that pulled right after its
    creation would hold (the task's own ``sync_seq``).
    """
    Project.objects.filter(pk=project.pk).update(last_sync_version=watermark)
    task = Task.objects.create(project=project, name="Design", notes="orig")
    task.refresh_from_db()
    assert task.sync_seq > watermark
    return task, task.sync_seq


@pytest.mark.django_db
def test_checkpoint_guard_fires_for_row_far_below_project_watermark(
    admin_client: APIClient, project: Project
) -> None:
    """The exact inert case: row counter 2, project checkpoint ~500, overlapping edit."""
    task, checkpoint = _task_below_watermark(project)
    task.name = "Their name"
    task.save()
    task.refresh_from_db()
    # The row's own counter is far below the checkpoint the client sends — the
    # comparison that used to read "client is current".
    assert task.server_version < checkpoint
    # Each history row records both counters as they stood after its write.
    latest = task.history.order_by("-history_id").first()
    assert latest is not None
    assert latest.history_sync_seq == task.sync_seq
    assert latest.history_server_version == task.server_version

    resp = admin_client.post(
        _url(project),
        _conflict_payload(checkpoint, updated=[{"id": str(task.pk), "name": "My name"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["applied"]["tasks"]["updated"] == []
    conflicts = body["conflicts"]["tasks"]
    assert [c["id"] for c in conflicts] == [str(task.pk)]
    assert conflicts[0]["conflict_fields"] == ["name"]
    assert conflicts[0]["server_value"]["name"] == "Their name"
    assert "ambiguous" not in conflicts[0]

    concurrent_version = task.server_version
    task.refresh_from_db()
    assert task.name == "Their name"  # not clobbered
    assert task.server_version == concurrent_version  # rejected row not saved


@pytest.mark.django_db
def test_checkpoint_disjoint_edit_merges_and_reports_concurrent_fields(
    admin_client: APIClient, project: Project
) -> None:
    task, checkpoint = _task_below_watermark(project)
    task.status = TaskStatus.IN_PROGRESS
    task.save()

    resp = admin_client.post(
        _url(project),
        _conflict_payload(checkpoint, updated=[{"id": str(task.pk), "notes": "edited offline"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["conflicts"]["tasks"] == []
    [entry] = body["applied"]["tasks"]["updated"]
    assert entry["id"] == str(task.pk)
    assert "status" in entry["concurrent_fields"]
    assert "notes" not in entry["concurrent_fields"]

    task.refresh_from_db()
    assert task.notes == "edited offline"
    assert task.status == TaskStatus.IN_PROGRESS


@pytest.mark.django_db
def test_checkpoint_unmoved_row_applies_without_concurrent_fields(
    admin_client: APIClient, project: Project
) -> None:
    """A row not written since the checkpoint is current: applied, nothing to reconcile."""
    task, checkpoint = _task_below_watermark(project)

    resp = admin_client.post(
        _url(project),
        _conflict_payload(checkpoint, updated=[{"id": str(task.pk), "name": "My name"}]),
        format="json",
    )
    assert resp.status_code == 200
    [entry] = resp.json()["applied"]["tasks"]["updated"]
    assert "concurrent_fields" not in entry
    task.refresh_from_db()
    assert task.name == "My name"


@pytest.mark.django_db
def test_checkpoint_without_an_anchor_fails_closed(
    admin_client: APIClient, project: Project
) -> None:
    """History written before ADR-1549 has no checkpoint stamp: ambiguous, never merged."""
    task, checkpoint = _task_below_watermark(project)
    task.history.update(history_sync_seq=None, history_server_version=None)
    task.status = TaskStatus.IN_PROGRESS
    task.save()

    resp = admin_client.post(
        _url(project),
        _conflict_payload(checkpoint, updated=[{"id": str(task.pk), "notes": "edited offline"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["applied"]["tasks"]["updated"] == []
    [entry] = body["conflicts"]["tasks"]
    assert entry["ambiguous"] is True
    task.refresh_from_db()
    assert task.notes == "orig"


@pytest.mark.django_db
def test_row_base_version_overrides_the_batch_checkpoint(
    admin_client: APIClient, project: Project
) -> None:
    """A row's own base_version is on the server_version scale and wins over the checkpoint."""
    task, _checkpoint = _task_below_watermark(project)
    base = task.server_version
    task.name = "Their name"
    task.save()

    # A stale checkpoint (0) would be ambiguous on its own; the row's base names
    # the exact version it last saw, so the overlap is resolved precisely.
    resp = admin_client.post(
        _url(project),
        _conflict_payload(
            0, updated=[{"id": str(task.pk), "name": "My name", "base_version": base}]
        ),
        format="json",
    )
    assert resp.status_code == 200
    [entry] = resp.json()["conflicts"]["tasks"]
    assert entry["conflict_fields"] == ["name"]
    assert "ambiguous" not in entry


@pytest.mark.django_db
def test_no_base_version_keeps_last_writer_wins(admin_client: APIClient, project: Project) -> None:
    """Omitting last_pulled_at (and base_version) preserves LWW — backward compatible."""
    task = Task.objects.create(project=project, name="Design", notes="orig")
    task.name = "Their name"
    task.save()

    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "name": "My name"}]),
        format="json",
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["conflicts"]["tasks"] == []
    task.refresh_from_db()
    assert task.name == "My name"  # last-writer-wins, unchanged behavior


@pytest.mark.django_db
def test_unflagging_sprint_targeted_milestone_rejects_batch(
    admin_client: APIClient, project: Project
) -> None:
    """Un-flagging a sprint-targeted milestone via sync is rejected at validate,
    rolling back the whole batch — consistent with every other serializer
    validation on the upload path (#1773). An offline diamond-toggle-off on a
    milestone a live sprint still targets would otherwise silently break the
    sprint's rollup and dangle its FK.
    """
    milestone = Task.objects.create(
        project=project, name="Gate", duration=0, is_milestone=True, wbs_path="9"
    )
    Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.PLANNED,
        target_milestone=milestone,
    )
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(milestone.pk), "is_milestone": False}]),
        format="json",
    )
    assert resp.status_code == 400
    assert not SyncBatch.objects.exists()
    milestone.refresh_from_db()
    assert milestone.is_milestone is True  # unchanged — batch rolled back


# ---------------------------------------------------------------------------
# Per-user concurrency semaphore wiring (#1756)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_concurrency_slot_returns_429(admin_client: APIClient, project: Project) -> None:
    """The POST is wrapped in ``sync_batch_concurrency_slot``: when the slot rejects
    (per-user concurrency cap exceeded), the endpoint responds 429 and never applies
    the batch — no SyncBatch row is written.

    Patches the guard to raise ``Throttled`` (overriding the autouse passthrough for
    this test) so the wiring is asserted deterministically without a live Redis. The
    slot's own accept/reject/release logic is unit-tested in ``test_sync_concurrency``.
    """
    with patch(
        "trueppm_api.apps.sync.throttles.sync_batch_concurrency_slot",
        side_effect=Throttled(wait=1),
    ):
        resp = admin_client.post(
            _url(project),
            _payload(created=[{"id": str(uuid.uuid4()), "name": "Blocked"}]),
            format="json",
        )

    assert resp.status_code == 429
    # Rejected before the apply — nothing committed.
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_concurrency_slot_does_not_block_replay(admin_client: APIClient, project: Project) -> None:
    """A fast-path idempotent replay returns BEFORE the concurrency slot, so a
    duplicate upload never consumes a slot even when the cap is exhausted.

    Records a completed batch, then patches the guard to always reject; the replay
    must still return the stored 200 response because it short-circuits ahead of the
    slot (the guard is asserted to never be entered).
    """
    batch_id = str(uuid.uuid4())
    task_id = str(uuid.uuid4())
    payload = _payload(client_batch_id=batch_id, created=[{"id": task_id, "name": "Once"}])

    # First upload completes (autouse passthrough slot).
    first = admin_client.post(_url(project), payload, format="json")
    assert first.status_code == 200

    # Now the cap is "exhausted": the guard would reject any real apply. The replay
    # must still succeed because it never reaches the guard.
    with patch(
        "trueppm_api.apps.sync.throttles.sync_batch_concurrency_slot",
        side_effect=AssertionError("replay must not enter the concurrency slot"),
    ):
        replay = admin_client.post(_url(project), payload, format="json")

    assert replay.status_code == 200
    assert replay.json() == first.json()
    assert SyncBatch.objects.filter(client_batch_id=batch_id).count() == 1


# ---------------------------------------------------------------------------
# Structured TaskSerializer refusals are a 400 with the REST body (#4649)
# ---------------------------------------------------------------------------

# The REST bodies, written out as literals rather than derived from the exception
# classes: the point is that sync returns exactly what `PATCH /tasks/{id}/` returned
# before these refusals became `APIException`s, so deriving the expectation from the
# code under test would make it vacuous.
_PROGRESS_BODY = {
    "code": "progress_requires_anchor",
    "detail": "Cannot record progress without a planned start date or sprint assignment.",
    "suggested_action": "assign_sprint",
}
_ROLLUP_BODY = {
    "code": "milestone_rollup_locked",
    "detail": (
        "This milestone's progress is rolled up from its linked sprint(s) "
        "and cannot be edited manually. Close or unlink the sprint to edit."
    ),
    "suggested_action": "unlink_or_close_sprint",
}
_ZERO_DURATION_BODY = {
    "code": "zero_duration_not_milestone",
    "detail": (
        "A task with zero duration is a milestone — send is_milestone=true (or "
        "delivery_mode='milestone') to make one. To record work with no estimate, use "
        "a duration of at least 1."
    ),
    "suggested_action": "set_is_milestone",
}
_GUARDRAIL_BODY = {
    "code": "guardrail_blocked",
    "rule": "summary_in_sprint",
    "detail": "This double-counts in velocity — its child tasks already carry the points.",
    "suggested_action": "assign_child_tasks",
}

_SPRINT_DATES_LOCKED_BODY = {
    "code": "sprint_committed_dates_locked",
    "detail": (
        "This backlog task is targeted at a planned or active sprint and has no scheduled "
        "date. Its timing comes from the sprint; remove it from the sprint to date it "
        "directly."
    ),
    "suggested_action": "remove_from_sprint",
}


def _refusal_progress(project: Project, user: Any) -> tuple[int, Task, dict[str, Any]]:
    """A Team Member records progress on an unanchored task (ADMIN+ is exempt)."""
    task = Task.objects.create(project=project, name="Unanchored", duration=3, assignee=user)
    return Role.MEMBER, task, {"percent_complete": 50}


def _refusal_rollup(project: Project, user: Any) -> tuple[int, Task, dict[str, Any]]:
    """A milestone a live sprint targets has computed progress (ADR-0074)."""
    milestone = Task.objects.create(project=project, name="Launch", duration=0, is_milestone=True)
    Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.ACTIVE,
        target_milestone=milestone,
    )
    return Role.ADMIN, milestone, {"percent_complete": 50}


def _refusal_zero_duration(project: Project, user: Any) -> tuple[int, Task, dict[str, Any]]:
    """A bare ``duration: 0`` on a work row (#3265)."""
    task = Task.objects.create(project=project, name="Work", duration=5)
    return Role.ADMIN, task, {"duration": 0}


def _refusal_guardrail(project: Project, user: Any) -> tuple[int, Task, dict[str, Any]]:
    """A summary assigned to a sprint under an Owner-escalated BLOCK (ADR-0101 §3)."""
    from trueppm_api.apps.projects.models import (
        GuardrailLevel,
        GuardrailPolicySource,
        ProjectGuardrailPolicy,
    )

    # Off the WBS L1 root so the escalatable summary rule fires, not the phase hard block.
    Task.objects.create(project=project, name="Feature", wbs_path="2", duration=1)
    summary = Task.objects.create(project=project, name="Sub-feature", wbs_path="2.1", duration=1)
    Task.objects.create(
        project=project, name="Subtask", wbs_path="2.1.1", duration=1, is_subtask=True
    )
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )
    ProjectGuardrailPolicy.objects.create(
        project=project,
        levels={"summary_in_sprint": GuardrailLevel.BLOCK},
        source=GuardrailPolicySource.OWNER,
    )
    return Role.OWNER, summary, {"sprint": str(sprint.pk)}


def _refusal_sprint_dates_locked(project: Project, user: Any) -> tuple[int, Task, dict[str, Any]]:
    """An undated BACKLOG task in an ACTIVE sprint is dated offline (#2984).

    Sprint sovereignty holds on the sync write path too, for every role: the upload
    validates through the same ``TaskSerializer`` guard as ``PATCH /tasks/{id}/``.
    """
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )
    task = Task.objects.create(
        project=project, name="Idea", duration=3, sprint=sprint, status=TaskStatus.BACKLOG
    )
    return Role.OWNER, task, {"planned_start": "2026-01-07"}


_PRIORITY_RANK_BODY = {
    "code": "reorder_deprecated",
    "detail": (
        "priority_rank cannot be written directly. Use POST /api/v1/tasks/{id}/reorder instead."
    ),
    "endpoint": "tasks/{id}/reorder",
}


def _refusal_priority_rank(project: Project, user: Any) -> tuple[str, Task, dict[str, Any]]:
    """An uploaded row that changes an existing task's rank (ADR-0217 section 2, #1648)."""
    task = Task.objects.create(project=project, name="Ranked", duration=3, priority_rank=5)
    return Role.OWNER, task, {"priority_rank": 9}


_REFUSAL_CASES = [
    pytest.param(_refusal_priority_rank, _PRIORITY_RANK_BODY, id="reorder_deprecated"),
    pytest.param(_refusal_progress, _PROGRESS_BODY, id="progress_requires_anchor"),
    pytest.param(_refusal_rollup, _ROLLUP_BODY, id="milestone_rollup_locked"),
    pytest.param(_refusal_zero_duration, _ZERO_DURATION_BODY, id="zero_duration_not_milestone"),
    pytest.param(_refusal_guardrail, _GUARDRAIL_BODY, id="guardrail_blocked"),
    pytest.param(
        _refusal_sprint_dates_locked,
        _SPRINT_DATES_LOCKED_BODY,
        id="sprint_committed_dates_locked",
    ),
]


@pytest.mark.django_db
@pytest.mark.parametrize(("arrange", "expected_body"), _REFUSAL_CASES)
def test_structured_refusal_is_400_with_the_rest_body(
    project: Project, user: Any, arrange: Any, expected_body: dict[str, str]
) -> None:
    """Each structured refusal is a 400 carrying REST's exact body — not a 500.

    These exceptions bypass ``ValidationError`` so their ``code`` survives, which
    used to mean ``is_valid()`` let them escape the upload as an unstructured 500 —
    and a 5xx tells an offline client to retry a refusal forever. The REST PATCH of the
    same change on the same state must answer with the identical bytes: one refusal,
    one wire shape, whichever path the client took.
    """
    role, task, change = arrange(project, user)
    _make_membership(project, user, role)
    client = APIClient()
    client.force_authenticate(user=user)
    before = Task.objects.values().get(pk=task.pk)
    batch_id = str(uuid.uuid4())

    resp = client.post(
        _url(project),
        _payload(client_batch_id=batch_id, updated=[{"id": str(task.pk), **change}]),
        format="json",
    )

    assert resp.status_code == 400, resp.content
    assert resp.json() == expected_body
    # All-or-nothing: the refused row did not land, and the batch is not recorded.
    assert Task.objects.values().get(pk=task.pk) == before
    assert not SyncBatch.objects.filter(client_batch_id=batch_id).exists()

    # Replaying the same client_batch_id re-validates (a refusal is never recorded
    # against the batch id, like every other 4xx here) and refuses identically.
    replay = client.post(
        _url(project),
        _payload(client_batch_id=batch_id, updated=[{"id": str(task.pk), **change}]),
        format="json",
    )
    assert replay.status_code == 400
    assert replay.content == resp.content
    assert Task.objects.values().get(pk=task.pk) == before
    assert not SyncBatch.objects.filter(client_batch_id=batch_id).exists()

    rest = client.patch(f"/api/v1/tasks/{task.pk}/", change, format="json")
    assert rest.status_code == 400, rest.content
    assert rest.content == resp.content


@pytest.mark.django_db
def test_structured_refusal_in_created_bucket_is_400(project: Project, user: Any) -> None:
    """A brand-new row refused by the progress-anchor gate is a 400, not a 500.

    The created bucket runs ``TaskSerializer`` unbound, a separate ``is_valid()`` call
    from the updated bucket, and the progress-anchor gate is the one structured
    refusal that can fire on a create.
    """
    _make_membership(project, user, Role.MEMBER)
    client = APIClient()
    client.force_authenticate(user=user)
    row_id = str(uuid.uuid4())

    resp = client.post(
        _url(project),
        _payload(created=[{"id": row_id, "name": "Ghost progress", "percent_complete": 50}]),
        format="json",
    )

    assert resp.status_code == 400, resp.content
    assert resp.json() == _PROGRESS_BODY
    assert not Task.objects.filter(pk=row_id).exists()
    assert not SyncBatch.objects.exists()


@pytest.mark.django_db
def test_refused_batch_applies_once_the_blocking_state_is_fixed(
    project: Project, user: Any
) -> None:
    """Why a refusal is not recorded against ``client_batch_id``.

    The milestone lock is state-dependent: unlinking the sprint lifts it. Had the 400
    been stored as the batch's outcome, the client's retry of the same batch would
    replay the stale refusal for the whole retention window instead of applying.
    """
    _role, milestone, change = _refusal_rollup(project, user)
    _make_membership(project, user, Role.ADMIN)
    client = APIClient()
    client.force_authenticate(user=user)
    batch_id = str(uuid.uuid4())
    payload = _payload(client_batch_id=batch_id, updated=[{"id": str(milestone.pk), **change}])

    assert client.post(_url(project), payload, format="json").status_code == 400

    Sprint.objects.filter(target_milestone=milestone).update(target_milestone=None)
    resp = client.post(_url(project), payload, format="json")

    assert resp.status_code == 200, resp.content
    milestone.refresh_from_db()
    assert milestone.percent_complete == 50
    assert SyncBatch.objects.get(client_batch_id=batch_id).status == SyncBatchStatus.COMPLETED


# ---------------------------------------------------------------------------
# Project FK priming on the batch fetch (#2591)
# ---------------------------------------------------------------------------


def _project_row_selects(admin_client: APIClient, project: Project, rows: int) -> int:
    """SELECTs against ``projects_project`` for an N-row ``planned_start`` push."""
    tasks = [Task.objects.create(project=project, name=f"P{rows}-{i}") for i in range(rows)]
    payload = _payload(updated=[{"id": str(t.pk), "planned_start": "2026-02-02"} for t in tasks])
    with CaptureQueriesContext(connection) as ctx:
        resp = admin_client.post(_url(project), payload, format="json")
    assert resp.status_code == 200, resp.data
    return sum(
        1
        for q in ctx.captured_queries
        if q["sql"].lstrip().startswith("SELECT") and 'FROM "projects_project"' in q["sql"]
    )


@pytest.mark.django_db
def test_upload_project_reads_are_constant_in_the_row_count(
    admin_client: APIClient, project: Project
) -> None:
    """The batch's tasks arrive with ``project`` primed, so its hooks don't re-read it (#2591).

    ``fetch_project_scoped_tasks`` filters ON the project FK, which does not populate
    the FK cache; every ``TaskSerializer.update()`` hook that touches
    ``instance.project`` (the start-shift hook fires on any ``planned_start``
    write) then issued one SELECT per row for the same project. The project-row
    reads must not grow with the batch.

    Counts the ``projects_project`` SELECTs rather than wrapping the request in
    ``django_assert_num_queries``: the batch as a whole is O(N) by design — one
    ``UPDATE ... RETURNING`` per row (#1527) — so a total count cannot be constant,
    and pinning an exact total would break on every unrelated hook change.
    """
    small = _project_row_selects(admin_client, project, rows=3)
    large = _project_row_selects(admin_client, project, rows=12)
    assert large == small, f"project re-read per row: {small} for 3 rows, {large} for 12"


# ---------------------------------------------------------------------------
# Agent-task fields (ADR-1485 child 14) round-trip through upload
# ---------------------------------------------------------------------------


def _member_client(project: Project, name: str, role: int) -> tuple[Any, APIClient]:
    u = User.objects.create_user(username=name, password="pw")
    _make_membership(project, u, role)
    c = APIClient()
    c.force_authenticate(user=u)
    return u, c


@pytest.mark.django_db
def test_upload_carries_agent_fields_and_bumps_version(
    admin_client: APIClient, project: Project, user: Any
) -> None:
    task_id = str(uuid.uuid4())
    create = _payload(
        created=[
            {
                "id": task_id,
                "name": "Agent",
                "executor_kind": "agent",
                "agent_state": "queued",
                "on_behalf_of": user.pk,
            }
        ]
    )
    assert admin_client.post(_url(project), create, format="json").status_code == 200
    t = Task.objects.get(pk=task_id)
    assert (t.executor_kind, t.agent_state, t.on_behalf_of_id) == ("agent", "queued", user.pk)
    v1 = t.server_version

    upd = _payload(
        updated=[{"id": task_id, "agent_state": "refused", "agent_refusal_reason": "no"}]
    )
    assert admin_client.post(_url(project), upd, format="json").status_code == 200
    t.refresh_from_db()
    assert (t.agent_state, t.agent_refusal_reason) == ("refused", "no")
    assert t.server_version > v1


@pytest.mark.django_db
def test_member_upload_setting_executor_kind_is_refused(project: Project) -> None:
    _, member_client = _member_client(project, "m_up", Role.MEMBER)
    t = Task.objects.create(project=project, name="T", duration=1)
    resp = member_client.post(
        _url(project),
        _payload(updated=[{"id": str(t.pk), "executor_kind": "agent"}]),
        format="json",
    )
    assert resp.status_code == 403
    t.refresh_from_db()
    assert t.executor_kind == "human"


@pytest.mark.django_db
def test_member_upload_echoing_unchanged_on_behalf_of_succeeds(project: Project, user: Any) -> None:
    _make_membership(project, user, Role.ADMIN)
    m, member_client = _member_client(project, "m_echo", Role.MEMBER)
    t = Task.objects.create(
        project=project,
        name="T",
        duration=1,
        assignee=m,
        executor_kind="agent",
        on_behalf_of=user,
    )
    row = {"id": str(t.pk), "name": "Renamed", "executor_kind": "agent", "on_behalf_of": user.pk}
    resp = member_client.post(_url(project), _payload(updated=[row]), format="json")
    assert resp.status_code == 200, resp.content
    t.refresh_from_db()
    assert (t.name, t.on_behalf_of_id) == ("Renamed", user.pk)


@pytest.mark.django_db
def test_member_upload_echoing_string_on_behalf_of_with_deactivated_principal(
    project: Project, user: Any
) -> None:
    """A string-typed echo of the unchanged id is a no-op even once the principal is inactive."""
    _make_membership(project, user, Role.ADMIN)
    m, member_client = _member_client(project, "m_echo_str", Role.MEMBER)
    t = Task.objects.create(
        project=project,
        name="T",
        duration=1,
        assignee=m,
        executor_kind="agent",
        on_behalf_of=user,
    )
    type(user).objects.filter(pk=user.pk).update(is_active=False)
    row = {
        "id": str(t.pk),
        "name": "Renamed",
        "executor_kind": "agent",
        "on_behalf_of": str(user.pk),
    }
    resp = member_client.post(_url(project), _payload(updated=[row]), format="json")
    assert resp.status_code == 200, resp.content
    t.refresh_from_db()
    assert (t.name, t.on_behalf_of_id) == ("Renamed", user.pk)


@pytest.mark.django_db
def test_byte_identical_upload_row_is_not_saved_or_announced(
    admin_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: object,
) -> None:
    """#4935: an offline row equal to the stored one moves no version, cursor or event."""
    task = Task.objects.create(project=project, name="Design", notes="orig")
    task.refresh_from_db()
    project.refresh_from_db()
    version, seq, watermark = task.server_version, task.sync_seq, project.last_sync_version
    history_rows = task.history.count()

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        resp = admin_client.post(
            _url(project),
            _payload(updated=[{"id": str(task.pk), "name": "Design", "notes": "orig"}]),
            format="json",
        )
    assert resp.status_code == 200

    task.refresh_from_db()
    project.refresh_from_db()
    assert (task.server_version, task.sync_seq) == (version, seq)
    assert project.last_sync_version == watermark
    assert task.history.count() == history_rows
    assert not [c for c in mock_bcast.call_args_list if c.args[1] != "changeset_updated"]
    # The client is still told the row is applied, at the unchanged version.
    assert resp.json()["applied"]["tasks"]["updated"] == [
        {"id": str(task.pk), "server_version": version}
    ]


@pytest.mark.django_db
def test_noop_row_does_not_poison_the_batch_cursor_for_the_next_row(
    admin_client: APIClient, project: Project
) -> None:
    """#4935: a rolled-back no-op must not leave a stale coalesced draw for a later row."""
    noop = Task.objects.create(project=project, name="Same")
    real = Task.objects.create(project=project, name="Before")

    resp = admin_client.post(
        _url(project),
        _payload(
            updated=[
                {"id": str(noop.pk), "name": "Same"},
                {"id": str(real.pk), "name": "After"},
            ]
        ),
        format="json",
    )
    assert resp.status_code == 200
    real.refresh_from_db()
    project.refresh_from_db()
    assert real.name == "After"
    # sync_seq <= the project's watermark is the delta pull's invariant.
    assert 0 < real.sync_seq <= project.last_sync_version


@pytest.mark.django_db
def test_upload_row_with_one_real_change_still_applies(
    admin_client: APIClient, project: Project
) -> None:
    task = Task.objects.create(project=project, name="Design", notes="orig")
    task.refresh_from_db()
    version = task.server_version
    resp = admin_client.post(
        _url(project),
        _payload(updated=[{"id": str(task.pk), "name": "Design", "notes": "new"}]),
        format="json",
    )
    assert resp.status_code == 200
    task.refresh_from_db()
    assert task.notes == "new"
    assert task.server_version == version + 1
