"""The requester of a mid-sprint addition is told whether it was accepted or rejected."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
)
from trueppm_api.apps.projects.commitment_risk import notify_scope_change_decided
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import (
    accept_scope_change,
    apply_pending_disposition,
    record_sprint_scope_change,
    reject_scope_change,
)

User = get_user_model()
pytestmark = pytest.mark.django_db

DECIDED = NotificationEventType.SPRINT_SCOPE_CHANGE_DECIDED


@pytest.fixture(autouse=True)
def _no_broker() -> Iterator[None]:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.projects.views._dispatch_webhooks"),
    ):
        yield


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Decide", start_date=date(2026, 1, 1), calendar=cal)


def _user(project: Project, name: str, role: int) -> Any:
    user = User.objects.create_user(username=name, password="pw", first_name=name.title())
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def admin(project: Project) -> Any:
    return _user(project, "dana", Role.ADMIN)


@pytest.fixture
def member(project: Project) -> Any:
    return _user(project, "mo", Role.MEMBER)


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 4",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )


def _inject(sprint: Sprint, by: Any, name: str = "Spike") -> SprintScopeChange:
    task = Task.objects.create(
        project=sprint.project, name=name, duration=1, sprint=sprint, sprint_pending=True
    )
    record_sprint_scope_change(task=task, sprint=sprint, by=by)
    return SprintScopeChange.objects.get(task=task)


def _notices(user: Any) -> list[Notification]:
    return list(Notification.objects.filter(recipient=user, event_type=DECIDED))


def test_accept_tells_the_requester_once(sprint: Sprint, admin: Any, member: Any) -> None:
    row = _inject(sprint, member)
    accept_scope_change(row, admin, reason="fine by me")
    accept_scope_change(row, admin)  # idempotent re-accept adds nothing
    (notice,) = _notices(member)
    assert notice.subject == "A task you added to Sprint 4 was accepted by Dana"
    assert notice.body == '"Spike" is now part of the commitment.'
    assert notice.task_id == row.task_id
    assert notice.email_pending is False
    assert _notices(admin) == []


def test_reject_carries_the_reason(sprint: Sprint, admin: Any, member: Any) -> None:
    reject_scope_change(_inject(sprint, member), admin, reason="Not this sprint")
    (notice,) = _notices(member)
    assert notice.subject == "A task you added to Sprint 4 was rejected by Dana"
    assert notice.body == '"Spike" was removed from Sprint 4. Reason: Not this sprint'


def test_self_decision_is_silent(sprint: Sprint, admin: Any) -> None:
    accept_scope_change(_inject(sprint, admin), admin)
    assert _notices(admin) == []


def test_revoked_requester_is_told_nothing(sprint: Sprint, admin: Any, member: Any) -> None:
    row = _inject(sprint, member)
    ProjectMembership.objects.filter(user=member).update(is_deleted=True)
    reject_scope_change(row, admin, reason="gone")
    assert _notices(member) == []


def test_trashed_project_requester_is_told_nothing(sprint: Sprint, admin: Any, member: Any) -> None:
    row = _inject(sprint, member)
    Project.objects.filter(pk=sprint.project_id).update(is_deleted=True)
    # The decision services refuse a trashed project, so drive the notice directly:
    # its membership read must not name a requester whose project is gone.
    notify_scope_change_decided([row], accepted=False, decider=admin, reason="gone")
    assert _notices(member) == []


def test_in_app_mute_is_honored(sprint: Sprint, admin: Any, member: Any) -> None:
    NotificationPreference.objects.update_or_create(
        user=member,
        event_type=DECIDED,
        channel=NotificationChannel.IN_APP,
        defaults={"enabled": False},
    )
    accept_scope_change(_inject(sprint, member), admin)
    assert _notices(member) == []


def test_a_removal_creates_none(sprint: Sprint, member: Any) -> None:
    task = Task.objects.create(project=sprint.project, name="Old", duration=1, sprint=sprint)
    from trueppm_api.apps.projects.services import record_sprint_scope_removal

    record_sprint_scope_removal(task=task, sprint=sprint, by=member)
    assert not Notification.objects.filter(event_type=DECIDED).exists()


@pytest.mark.parametrize("accept", [True, False])
def test_bulk_sends_one_notice_per_requester(
    sprint: Sprint, project: Project, admin: Any, member: Any, accept: bool
) -> None:
    other = _user(project, "sam", Role.MEMBER)
    _inject(sprint, member, "A")
    _inject(sprint, member, "B")
    _inject(sprint, other, "C")
    _inject(sprint, admin, "Mine")
    client = APIClient()
    client.force_authenticate(user=admin)
    verb = "accept" if accept else "reject"
    response = client.post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/{verb}/", {"reason": "why"}, format="json"
    )
    assert response.status_code == 200, response.data
    (mine,) = _notices(member)
    assert mine.subject == f"2 tasks you added to Sprint 4 were {verb}ed by Dana"
    assert '"A"' in mine.body and '"B"' in mine.body and '"C"' not in mine.body
    assert ("Reason: why" in mine.body) is not accept
    assert mine.task_id is None
    assert len(_notices(other)) == 1
    assert _notices(admin) == []


def test_reject_at_sprint_close_tells_the_requester(
    sprint: Sprint, admin: Any, member: Any
) -> None:
    _inject(sprint, member)
    apply_pending_disposition(sprint, "reject", by=admin)
    (notice,) = _notices(member)
    assert notice.subject == "A task you added to Sprint 4 was rejected by Dana"
    assert notice.body == '"Spike" was rejected when Sprint 4 closed.'


def _long_sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S" * 240,
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )


def test_a_long_sprint_name_still_tells_the_requester(
    project: Project, admin: Any, member: Any
) -> None:
    # 240 characters plus the sentence overflows the 255-character subject column;
    # the insert used to fail inside the best-effort notice and nobody was told.
    long = _long_sprint(project)
    accept_scope_change(_inject(long, member), admin)
    (notice,) = _notices(member)
    limit = Notification._meta.get_field("subject").max_length
    assert len(notice.subject) == limit
    assert notice.subject.endswith("…")
    assert notice.subject.startswith("A task you added to SSSS")


def test_a_long_sprint_name_still_tells_the_accept_authority(
    project: Project, admin: Any, member: Any
) -> None:
    long = _long_sprint(project)
    _inject(long, member)
    (notice,) = Notification.objects.filter(
        recipient=admin, event_type=NotificationEventType.SPRINT_SCOPE_CHANGE_REQUESTED
    )
    assert len(notice.subject) == Notification._meta.get_field("subject").max_length
    assert notice.subject.endswith("…")


def test_a_short_subject_is_left_alone() -> None:
    from trueppm_api.apps.projects.commitment_risk import _notice_subject

    assert _notice_subject("Sprint 4") == "Sprint 4"
