"""A committed task leaving an ACTIVE sprint records a ``removal`` scope change (#5282).

Covers every way a task leaves the sprint (REST delete and PATCH unassign/move, the
bulk endpoint, the sync upload), the notify-only notice to the sprint leads, the
silent ``reverted`` close of an undecided injection, the scope that records nothing
(planned/completed sprints, subtasks), the undo service #1779's Undo will call, the
Trash restore that re-enters the accept gate, and the read and webhook surfaces.
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import Notification, NotificationEventType
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ScopeChangeKind,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import (
    accept_scope_change,
    current_committed_points,
    record_scope_removals_for_delete,
    record_sprint_scope_change,
    sprint_scope_change_payload,
    undo_sprint_scope_removals,
)
from trueppm_api.apps.projects.signals import sprint_scope_changed
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole

User = get_user_model()

pytestmark = pytest.mark.django_db


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def po() -> Any:
    return User.objects.create_user(username="po", password="pw")


@pytest.fixture
def project(owner: Any, po: Any) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=cal)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    ProjectMembership.objects.create(project=p, user=po, role=Role.MEMBER)
    team, _ = Team.objects.get_or_create(
        project=p,
        is_default=True,
        is_deleted=False,
        defaults={"name": "Default Team", "short_id": "T01", "server_version": 1},
    )
    TeamMembership.objects.create(team=team, user=po, role=TeamRole.MEMBER, is_product_owner=True)
    return p


def _sprint(project: Project, name: str, state: str = SprintState.ACTIVE) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=name,
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=state,
    )


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return _sprint(project, "Sprint 1")


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


def _task(project: Project, name: str, **kw: Any) -> Task:
    kw.setdefault("duration", 1)
    return Task.objects.create(project=project, name=name, **kw)


def _removals(sprint: Sprint) -> list[SprintScopeChange]:
    return list(SprintScopeChange.objects.filter(sprint=sprint, kind=ScopeChangeKind.REMOVAL))


def _removal_notices(user: Any) -> list[Notification]:
    return list(
        Notification.objects.filter(
            recipient=user, event_type=NotificationEventType.SPRINT_MEMBERSHIP_CHANGED
        )
    )


# --------------------------------------------------------------------------- #
# Each way out of an ACTIVE sprint writes one REMOVAL
# --------------------------------------------------------------------------- #


def test_rest_delete_records_removal_signal_and_notice(
    client: APIClient, project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    task = _task(project, "Committed", sprint=sprint, story_points=5)
    received: list[Any] = []

    def _receiver(sender: Any, scope_change: Any, **kw: Any) -> None:
        received.append(scope_change)

    sprint_scope_changed.connect(_receiver)
    try:
        resp = client.delete(f"/api/v1/tasks/{task.pk}/")
    finally:
        sprint_scope_changed.disconnect(_receiver)
    assert resp.status_code == 204, resp.content

    (row,) = _removals(sprint)
    assert row.status == ScopeChangeStatus.RECORDED
    assert row.added_by_id == owner.pk
    assert row.added_at is not None
    assert row.points == 5
    assert row.task_id == task.pk
    assert [r.pk for r in received] == [row.pk]
    # The PO facet holder is told; the actor is not.
    (notice,) = _removal_notices(po)
    assert "removed" in notice.body and "Committed" in notice.body and "Sprint 1" in notice.body
    assert not notice.is_read
    assert _removal_notices(owner) == []


def test_scrum_master_facet_holder_is_told_of_a_removal(
    client: APIClient, project: Project, sprint: Sprint, owner: Any
) -> None:
    sm = User.objects.create_user(username="sm", password="pw")
    ProjectMembership.objects.create(project=project, user=sm, role=Role.MEMBER)
    team = Team.objects.get(project=project, is_default=True)
    TeamMembership.objects.create(team=team, user=sm, role=TeamRole.MEMBER, is_scrum_master=True)
    task = _task(project, "Committed", sprint=sprint, story_points=5)
    assert client.delete(f"/api/v1/tasks/{task.pk}/").status_code == 204
    (notice,) = _removal_notices(sm)
    assert "Committed" in notice.body
    assert _removal_notices(owner) == []


def test_rest_unassign_records_removal_and_one_notice(
    client: APIClient,
    project: Project,
    sprint: Sprint,
    po: Any,
    django_capture_on_commit_callbacks: Any,
) -> None:
    task = _task(project, "Committed", sprint=sprint, story_points=3)
    with django_capture_on_commit_callbacks(execute=True):
        resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"sprint": None}, format="json")
    assert resp.status_code == 200, resp.content
    (row,) = _removals(sprint)
    assert row.status == ScopeChangeStatus.RECORDED
    # The ADR-0412 membership notice no longer also fires its "removed" half.
    assert len(_removal_notices(po)) == 1


def test_rest_move_records_removal_and_pending_injection(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    other = _sprint(project, "Sprint 2")
    task = _task(project, "Committed", sprint=sprint, story_points=2)
    resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"sprint": str(other.pk)}, format="json")
    assert resp.status_code == 200, resp.content
    assert len(_removals(sprint)) == 1
    injection = SprintScopeChange.objects.get(sprint=other)
    assert injection.kind == ScopeChangeKind.INJECTION
    assert injection.status == ScopeChangeStatus.PENDING
    task.refresh_from_db()
    assert task.sprint_pending is True


def test_bulk_update_and_delete_record_removals(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    a = _task(project, "A", sprint=sprint)
    b = _task(project, "B", sprint=sprint)
    resp = client.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/",
        {
            "operations": [
                {"op": "update", "id": str(a.pk), "data": {"sprint": None}},
                {"op": "delete", "id": str(b.pk)},
            ]
        },
        format="json",
    )
    assert resp.status_code in (200, 207), resp.data
    assert {r.task_id for r in _removals(sprint)} == {a.pk, b.pk}


def test_sync_update_and_delete_record_removals(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    a = _task(project, "A", sprint=sprint)
    b = _task(project, "B", sprint=sprint)
    resp = client.post(
        f"/api/v1/projects/{project.pk}/sync/",
        {
            "client_batch_id": str(uuid.uuid4()),
            "changes": {
                "tasks": {
                    "created": [],
                    "updated": [{"id": str(a.pk), "server_version": 0, "sprint": None}],
                    "deleted": [str(b.pk)],
                }
            },
        },
        format="json",
    )
    assert resp.status_code == 200, resp.data
    assert {r.task_id for r in _removals(sprint)} == {a.pk, b.pk}


# --------------------------------------------------------------------------- #
# What records nothing
# --------------------------------------------------------------------------- #


def _leave_planned_or_closed(client: APIClient, project: Project, state: str) -> Sprint:
    s = _sprint(project, "Not running", state=state)
    a = _task(project, "A", sprint=s)
    b = _task(project, "B", sprint=s)
    assert (
        client.patch(f"/api/v1/tasks/{a.pk}/", {"sprint": None}, format="json").status_code == 200
    )
    assert client.delete(f"/api/v1/tasks/{b.pk}/").status_code == 204
    return s


def test_planned_sprint_removal_records_nothing(
    client: APIClient, project: Project, po: Any
) -> None:
    s = _leave_planned_or_closed(client, project, SprintState.PLANNED)
    assert not SprintScopeChange.objects.filter(sprint=s).exists()
    assert _removal_notices(po) == []


def test_closed_sprint_removal_records_nothing(
    client: APIClient, project: Project, po: Any
) -> None:
    s = _leave_planned_or_closed(client, project, SprintState.COMPLETED)
    assert not SprintScopeChange.objects.filter(sprint=s).exists()
    assert _removal_notices(po) == []


def test_move_out_of_active_sprint_sends_exactly_one_notice(
    client: APIClient,
    project: Project,
    sprint: Sprint,
    po: Any,
    django_capture_on_commit_callbacks: Any,
) -> None:
    """ADR-0412's leave notice is suppressed once the removal recorder has noticed (#5282)."""
    other = _sprint(project, "Sprint 2")
    task = _task(project, "Committed", sprint=sprint, story_points=3)
    with django_capture_on_commit_callbacks(execute=True):
        resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"sprint": str(other.pk)}, format="json")
    assert resp.status_code == 200, resp.content
    notices = _removal_notices(po)
    leave = [n for n in notices if str(sprint.name) in n.body and "removed" in n.body]
    assert len(leave) == 1, [n.body for n in notices]
    assert all(n.group_key.startswith("scope-removal:") for n in leave)


# --------------------------------------------------------------------------- #
# Other delete paths: an undone paste/import leaves its injection REVERTED
# --------------------------------------------------------------------------- #


def _pending_injection(project: Project, sprint: Sprint, owner: Any) -> tuple[Task, Any]:
    task = _task(project, "Pasted", sprint=sprint, story_points=2)
    injection = record_sprint_scope_change(task=task, sprint=sprint, by=owner)
    task.refresh_from_db()
    assert task.sprint_pending is True
    return task, injection


def test_undo_paste_reverts_pending_injection_without_removal(
    project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    from trueppm_api.apps.projects.models import PasteManyOperation
    from trueppm_api.apps.projects.task_batch_services import (
        _snapshot_versions,
        undo_paste_many_operation,
    )

    task, injection = _pending_injection(project, sprint, owner)
    op = PasteManyOperation.objects.create(
        project=project, created_task_versions=_snapshot_versions([task.pk], project.pk)
    )
    with (
        patch("django.db.transaction.on_commit", side_effect=lambda f: f()),
        patch("trueppm_api.apps.projects.task_batch_services._broadcast_and_recalc"),
    ):
        result = undo_paste_many_operation(op)
    assert result["deleted"] == 1
    injection.refresh_from_db()
    assert injection.status == ScopeChangeStatus.REVERTED
    assert _removals(sprint) == []
    assert _removal_notices(po) == []


def test_undo_csv_import_reverts_pending_injection_without_removal(
    project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
    from trueppm_api.apps.projects.task_batch_services import (
        finalize_import_fix_operation,
        undo_import_fix_operation,
    )

    task, injection = _pending_injection(project, sprint, owner)
    req = CsvImportRequest.objects.create(
        project=project, filename="plan.csv", file_content_b64="", status=CsvImportStatus.DONE
    )
    finalize_import_fix_operation(str(req.pk), project.pk, [task.pk])
    req.refresh_from_db()
    with (
        patch("django.db.transaction.on_commit", side_effect=lambda f: f()),
        patch("trueppm_api.apps.projects.task_batch_services._broadcast_and_recalc"),
    ):
        result = undo_import_fix_operation(req)
    assert result["deleted"] == 1
    injection.refresh_from_db()
    assert injection.status == ScopeChangeStatus.REVERTED
    assert _removals(sprint) == []
    assert _removal_notices(po) == []


def test_delete_untouched_seeded_records_removal_for_committed_row(
    client: APIClient, project: Project, sprint: Sprint, po: Any
) -> None:
    from django.utils import timezone

    from trueppm_api.apps.projects.models import TaskSource

    task = _task(
        project,
        "Seeded",
        sprint=sprint,
        story_points=4,
        source_kind=TaskSource.TEMPLATE,
        seeded_at=timezone.now(),
    )
    Task.objects.filter(pk=task.pk).update(edited_at=None)
    resp = client.post(
        "/api/v1/tasks/delete-untouched-seeded/", {"project": str(project.pk)}, format="json"
    )
    assert resp.status_code == 200, resp.content
    assert resp.data["deleted"] == 1
    (row,) = _removals(sprint)
    assert row.task_id == task.pk


def test_deleting_pending_injection_reverts_it_without_removal_or_notice(
    client: APIClient, project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    task = _task(project, "Late", sprint=sprint, story_points=3)
    injection = record_sprint_scope_change(task=task, sprint=sprint, by=owner)
    resp = client.delete(f"/api/v1/tasks/{task.pk}/")
    assert resp.status_code == 204, resp.content
    injection.refresh_from_db()
    assert injection.status == ScopeChangeStatus.REVERTED
    assert _removals(sprint) == []
    assert _removal_notices(po) == []
    # Reverted rows are not decidable: accept leaves them alone.
    accept_scope_change(injection, owner)
    injection.refresh_from_db()
    assert injection.status == ScopeChangeStatus.REVERTED


# --------------------------------------------------------------------------- #
# sprint_impact and the undo #1779 will call
# --------------------------------------------------------------------------- #


def test_subtree_delete_impact_lists_each_row_with_points(
    project: Project, sprint: Sprint, owner: Any
) -> None:
    _task(project, "Stays", sprint=sprint, story_points=10, wbs_path="1")
    parent = _task(project, "Parent", sprint=sprint, story_points=5, wbs_path="2")
    _task(project, "Child", sprint=sprint, story_points=3, wbs_path="2.1")
    pending = _task(project, "Pending child", sprint=sprint, story_points=8, wbs_path="2.2")
    record_sprint_scope_change(task=pending, sprint=sprint, by=owner)

    impact = record_scope_removals_for_delete(parent, owner)

    kinds = sorted(i["kind"] for i in impact)
    assert kinds == ["injection", "removal", "removal"]
    assert {i["points_before"] for i in impact} == {18}
    assert {i["points_after"] for i in impact} == {10}
    assert all(i["sprint"] == str(sprint.pk) for i in impact)


def test_undo_reverts_removal_and_restores_pending_injection(
    project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    committed = _task(project, "Committed", sprint=sprint, story_points=5, wbs_path="1")
    late = _task(project, "Late", sprint=sprint, story_points=2, wbs_path="1.1")
    injection = record_sprint_scope_change(task=late, sprint=sprint, by=owner)
    impact = record_scope_removals_for_delete(committed, owner)
    committed.soft_delete()
    notices_before = Notification.objects.count()

    changed = undo_sprint_scope_removals([i["scope_change_id"] for i in impact])

    assert changed == 2
    (removal,) = _removals(sprint)
    assert removal.status == ScopeChangeStatus.REVERTED
    injection.refresh_from_db()
    assert injection.status == ScopeChangeStatus.PENDING
    late.refresh_from_db()
    assert late.sprint_pending is True
    # No second notice; the unread one is marked read (out of the digest).
    assert Notification.objects.count() == notices_before
    (notice,) = _removal_notices(po)
    assert notice.is_read and notice.read_at is not None
    # A repeat undo is a no-op.
    assert undo_sprint_scope_removals([i["scope_change_id"] for i in impact]) == 0


def test_undo_marks_an_already_read_notice_reverted(
    project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    task = _task(project, "Committed", sprint=sprint)
    impact = record_scope_removals_for_delete(task, owner)
    Notification.objects.filter(recipient=po).update(is_read=True)
    undo_sprint_scope_removals([i["scope_change_id"] for i in impact])
    (notice,) = _removal_notices(po)
    assert notice.subject.startswith("Reverted · ")


def test_undo_prefixes_only_the_already_opened_notice(
    project: Project, sprint: Sprint, owner: Any, po: Any
) -> None:
    sm = User.objects.create_user(username="sm", password="pw")
    ProjectMembership.objects.create(project=project, user=sm, role=Role.MEMBER)
    team = Team.objects.get(project=project, is_default=True)
    TeamMembership.objects.create(team=team, user=sm, role=TeamRole.MEMBER, is_scrum_master=True)
    task = _task(project, "Committed", sprint=sprint)
    impact = record_scope_removals_for_delete(task, owner)
    Notification.objects.filter(recipient=po).update(is_read=True)
    undo_sprint_scope_removals([i["scope_change_id"] for i in impact])
    (opened,) = _removal_notices(po)
    (unread,) = _removal_notices(sm)
    assert opened.subject.startswith("Reverted · ")
    assert unread.is_read and not unread.subject.startswith("Reverted")


def test_removal_and_reverted_injection_stay_off_the_task_chip(
    client: APIClient, project: Project, sprint: Sprint, owner: Any
) -> None:
    task = _task(project, "Committed", sprint=sprint, story_points=3)
    assert (
        client.patch(f"/api/v1/tasks/{task.pk}/", {"sprint": None}, format="json").status_code
        == 200
    )
    assert _removals(sprint)
    assert client.get(f"/api/v1/tasks/{task.pk}/").json()["sprint_scope_changes"] == []

    late = _task(project, "Late", sprint=sprint, story_points=2, wbs_path="2")
    injection = record_sprint_scope_change(task=late, sprint=sprint, by=owner)
    injection.status = ScopeChangeStatus.REVERTED
    injection.save(update_fields=["status"])
    assert client.get(f"/api/v1/tasks/{late.pk}/").json()["sprint_scope_changes"] == []


# --------------------------------------------------------------------------- #
# Trash restore re-enters the accept gate
# --------------------------------------------------------------------------- #


def _age_removals(sprint: Sprint, seconds: int) -> None:
    """Move the recorded removals back in time, as if the delete happened earlier."""
    SprintScopeChange.objects.filter(sprint=sprint, kind=ScopeChangeKind.REMOVAL).update(
        added_at=timezone.now() - timedelta(seconds=seconds)
    )


def test_restore_into_active_sprint_records_pending_injection(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    """Outside the undo window a Trash restore is a re-add and re-enters the accept gate."""
    task = _task(project, "Committed", sprint=sprint, story_points=5)
    assert client.delete(f"/api/v1/tasks/{task.pk}/").status_code == 204
    _age_removals(sprint, 3600)
    resp = client.post(f"/api/v1/tasks/{task.pk}/restore/")
    assert resp.status_code == 200, resp.content
    injection = SprintScopeChange.objects.get(sprint=sprint, kind=ScopeChangeKind.INJECTION)
    assert injection.status == ScopeChangeStatus.PENDING
    task.refresh_from_db()
    assert task.sprint_pending is True
    # The delete's REMOVAL stays: a restore from Trash is a re-add, not an undo.
    assert _removals(sprint)[0].status == ScopeChangeStatus.RECORDED


def test_restore_inside_undo_window_reverts_the_removal_without_an_injection(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    """The delete toast's Undo calls restore: the task is committed again, nothing re-added."""
    task = _task(project, "Committed", sprint=sprint, story_points=5)
    assert client.delete(f"/api/v1/tasks/{task.pk}/").status_code == 204
    notices_after_delete = Notification.objects.count()
    assert current_committed_points(sprint.pk) == 0

    resp = client.post(f"/api/v1/tasks/{task.pk}/restore/")
    assert resp.status_code == 200, resp.content

    assert _removals(sprint)[0].status == ScopeChangeStatus.REVERTED
    assert not SprintScopeChange.objects.filter(kind=ScopeChangeKind.INJECTION).exists()
    task.refresh_from_db()
    assert task.sprint_pending is False
    assert task.is_deleted is False
    assert current_committed_points(sprint.pk) == 5
    # No second accept-request notice: nothing new is created, unread ones are read.
    assert Notification.objects.count() == notices_after_delete
    assert not Notification.objects.filter(
        event_type=NotificationEventType.SPRINT_MEMBERSHIP_CHANGED, is_read=False
    ).exists()


def test_restore_after_the_removal_was_already_reverted_is_a_plain_readd(
    client: APIClient, project: Project, sprint: Sprint, owner: Any
) -> None:
    task = _task(project, "Committed", sprint=sprint, story_points=5)
    assert client.delete(f"/api/v1/tasks/{task.pk}/").status_code == 204
    undo_sprint_scope_removals([r.pk for r in _removals(sprint)])
    resp = client.post(f"/api/v1/tasks/{task.pk}/restore/")
    assert resp.status_code == 200, resp.content
    # Nothing RECORDED to revert, so the restore is gated like any addition.
    injection = SprintScopeChange.objects.get(sprint=sprint, kind=ScopeChangeKind.INJECTION)
    assert injection.status == ScopeChangeStatus.PENDING


# --------------------------------------------------------------------------- #
# Read and webhook surfaces
# --------------------------------------------------------------------------- #


def test_scope_change_read_counts_removals_and_ignores_reverted(
    client: APIClient, project: Project, sprint: Sprint, owner: Any
) -> None:
    gone = _task(project, "Gone", sprint=sprint, story_points=5)
    undone = _task(project, "Undone", sprint=sprint, story_points=7)
    record_scope_removals_for_delete(gone, owner)
    impact = record_scope_removals_for_delete(undone, owner)
    undo_sprint_scope_removals([i["scope_change_id"] for i in impact])

    payload = sprint_scope_change_payload(sprint)
    assert payload["summary"]["points_removed"] == 5
    assert payload["summary"]["points_added"] == 0
    assert payload["summary"]["added_mid_sprint_count"] == 0
    kinds = {(e["kind"], e["status"], e["points"]) for e in payload["events"]}
    assert kinds == {("removal", "recorded", 5), ("removal", "reverted", 7)}

    resp = client.get(f"/api/v1/sprints/{sprint.pk}/scope-changes/")
    assert resp.status_code == 200, resp.content
    assert {e["kind"] for e in resp.json()["events"]} == {"removal"}


def test_removal_emits_scope_changed_webhook(project: Project, sprint: Sprint, owner: Any) -> None:
    task = _task(project, "Committed", sprint=sprint, story_points=4)
    with patch("trueppm_api.apps.projects.views._dispatch_webhooks") as dispatch:
        record_scope_removals_for_delete(task, owner)
    (call,) = dispatch.call_args_list
    _pid, event_type, payload = call.args
    assert event_type == "sprint.scope_changed"
    assert payload["kind"] == "removal"
    assert payload["status"] == "recorded"
    assert payload["closed_by"] == "person"
    assert payload["requested_by"] == str(owner.pk)
