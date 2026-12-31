"""Opt-in risk and sprint notices: who gets one, and that nobody gets one unasked (#3016).

Each event is offered to every live project member and delivered only to a member who
turned the matching project-matrix row on. The rows default off, so the first test below
is the one that keeps an upgrade silent.
"""

from __future__ import annotations

import csv
import io
from collections.abc import Callable, Iterator
from datetime import date
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from celery.exceptions import SoftTimeLimitExceeded
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    PROJECT_NOTIFICATION_DEFAULT_MATRIX,
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
    ProjectNotificationPreference,
    _default_matrix,
)
from trueppm_api.apps.projects import project_event_notices
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    Risk,
    RiskStatus,
    Sprint,
    SprintCloseRequest,
    SprintCloseRequestStatus,
    SprintState,
)
from trueppm_api.apps.projects.tasks import close_sprint

User = get_user_model()
pytestmark = pytest.mark.django_db

EVENTS = {
    NotificationEventType.RISK_OPENED.value,
    NotificationEventType.RISK_ESCALATED.value,
    NotificationEventType.SPRINT_ACTIVATED.value,
    NotificationEventType.SPRINT_CLOSED.value,
}
_ON = {"in_app": True, "email": True, "slack": False, "mobile_push": False}


@pytest.fixture(autouse=True)
def _no_broker() -> Iterator[None]:
    lock = MagicMock()
    lock.set.return_value = True
    lock.register_script.return_value = MagicMock(return_value=1)
    with (
        patch("trueppm_api.core.idempotent.valkey") as valkey,
        patch("trueppm_api.apps.projects.views._dispatch_webhooks"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        valkey.client.return_value = lock
        yield


@pytest.fixture
def project() -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Apollo", start_date=date(2026, 1, 1), calendar=calendar)


def _member(project: Project, name: str, role: int = Role.MEMBER, *, follows: bool = True) -> Any:
    user = User.objects.create_user(username=name, password="pw", first_name=name.title())
    ProjectMembership.objects.create(project=project, user=user, role=role)
    if follows:
        rows = {"risk_created": _ON, "sprint_start": _ON, "sprint_end": _ON}
        ProjectNotificationPreference.objects.create(
            project=project, user=user, schema_version=3, matrix=_default_matrix() | rows
        )
    return user


@pytest.fixture
def dana(project: Project) -> Any:
    """The actor. Follows every event, so a missing self-exclusion would show."""
    return _member(project, "dana", Role.ADMIN)


@pytest.fixture
def client(dana: Any) -> APIClient:
    api = APIClient()
    api.force_authenticate(user=dana)
    return api


def _sprint(project: Project, state: str) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 4",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=state,
    )


def _post_risk(client: APIClient, project: Project, **fields: Any) -> Any:
    body = {"title": "Crane delay", "probability": 4, "impact": 5, **fields}
    response = client.post(f"/api/v1/projects/{project.pk}/risks/", body, format="json")
    assert response.status_code == 201, response.data
    return response


def _close(sprint: Sprint, by: Any) -> SprintCloseRequest:
    request = SprintCloseRequest.objects.create(sprint=sprint, requested_by=by)
    close_sprint.run(str(request.pk))
    request.refresh_from_db()
    return request


def _notices(user: Any) -> list[Notification]:
    return list(Notification.objects.filter(recipient=user, event_type__in=EVENTS))


def test_a_member_who_asked_for_nothing_gets_nothing(
    project: Project, client: APIClient, dana: Any
) -> None:
    quiet = _member(project, "mo", follows=False)
    risk_id = _post_risk(client, project).data["id"]
    client.patch(
        f"/api/v1/projects/{project.pk}/risks/{risk_id}/", {"probability": 5}, format="json"
    )
    sprint = _sprint(project, SprintState.PLANNED)
    assert client.post(f"/api/v1/sprints/{sprint.pk}/activate/").status_code == 200
    _close(sprint, dana)
    assert _notices(quiet) == []


@pytest.mark.parametrize("row", ["risk_created", "sprint_start", "sprint_end"])
def test_the_opt_in_rows_default_off(row: str) -> None:
    assert not any(PROJECT_NOTIFICATION_DEFAULT_MATRIX[row].values())


def test_an_opened_risk_reaches_followers_but_not_the_person_who_logged_it(
    project: Project, client: APIClient, dana: Any
) -> None:
    viewer = _member(project, "vi", Role.VIEWER)
    _post_risk(client, project)
    (notice,) = _notices(viewer)
    assert notice.event_type == "risk.opened"
    assert notice.subject == "New risk: Crane delay"
    assert notice.body == (
        'Dana logged the risk "Crane delay" in Apollo. Severity 20 (probability 4, impact 5).'
    )
    assert notice.project_id == project.pk
    # The project row has Email on, but the account-wide email opt-in is still off.
    assert notice.email_pending is False
    assert _notices(dana) == []


def test_a_risk_created_closed_is_not_announced(project: Project, client: APIClient) -> None:
    member = _member(project, "mo")
    _post_risk(client, project, status=RiskStatus.CLOSED)
    assert _notices(member) == []


def test_only_a_rise_in_severity_is_an_escalation(
    project: Project, client: APIClient, dana: Any
) -> None:
    member = _member(project, "mo")
    risk = Risk.objects.create(
        project=project, title="Crane delay", probability=2, impact=3, created_by=dana
    )
    url = f"/api/v1/projects/{project.pk}/risks/{risk.pk}/"
    for change in ({"title": "Crane late"}, {"probability": 1}):
        assert client.patch(url, change, format="json").status_code == 200
    assert _notices(member) == []
    assert client.patch(url, {"probability": 4}, format="json").status_code == 200
    (notice,) = _notices(member)
    assert notice.event_type == "risk.escalated"
    assert notice.body == (
        'Dana raised the severity of "Crane late" in Apollo from 3. '
        "Severity 12 (probability 4, impact 3)."
    )


def _import(client: APIClient, project: Project, *rows: tuple[str, str]) -> None:
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(["Title", "Status", "P", "I"])
    writer.writerows([title, status, 3, 3] for title, status in rows)
    upload = SimpleUploadedFile("r.csv", buffer.getvalue().encode(), content_type="text/csv")
    response = client.post(
        f"/api/v1/projects/{project.pk}/risks/import/", {"file": upload}, format="multipart"
    )
    assert response.status_code == 200, response.data
    assert response.data["imported"] == len(rows)


def test_an_import_sends_one_notice_counting_open_risks(
    project: Project, client: APIClient
) -> None:
    member = _member(project, "mo")
    _import(client, project, ("A", "Open"), ("B", "Open"), ("C", "Closed"))
    (notice,) = _notices(member)
    assert notice.subject == "2 new risks in Apollo"


def test_an_import_of_one_open_risk_names_it_and_of_none_says_nothing(
    project: Project, client: APIClient
) -> None:
    member = _member(project, "mo")
    _import(client, project, ("C", "Closed"))
    assert _notices(member) == []
    _import(client, project, ("A", "Open"), ("D", "Closed"))
    assert [n.subject for n in _notices(member)] == ["New risk: A"]


def test_activating_and_closing_a_sprint_each_send_one_notice(
    project: Project, client: APIClient, dana: Any
) -> None:
    member = _member(project, "mo")
    sprint = _sprint(project, SprintState.PLANNED)
    url = f"/api/v1/sprints/{sprint.pk}/activate/"
    assert client.post(url).status_code == 200
    assert client.post(url).status_code == 400  # already active: nothing more to say
    request = _close(sprint, dana)
    assert request.status == SprintCloseRequestStatus.COMPLETED
    close_sprint.run(str(request.pk))  # a redelivered close is a no-op

    started, closed = sorted(_notices(member), key=lambda n: n.event_type)
    assert started.subject == "Sprint started: Sprint 4"
    assert started.body == (
        "Dana started Sprint 4 in Apollo. It runs from 2026-01-05 to 2026-01-16."
    )
    assert closed.subject == "Sprint closed: Sprint 4"
    # No points or completion figures: they follow the team's signal policy (ADR-0104).
    assert closed.body == "Dana closed Sprint 4 in Apollo."
    assert _notices(dana) == []


def test_a_close_with_no_requester_is_still_announced(project: Project) -> None:
    member = _member(project, "mo")
    _close(_sprint(project, SprintState.ACTIVE), None)
    (notice,) = _notices(member)
    assert notice.body == "Someone closed Sprint 4 in Apollo."


def test_people_without_live_access_are_never_told(project: Project, client: APIClient) -> None:
    revoked = _member(project, "rey")
    ProjectMembership.objects.filter(user=revoked).update(is_deleted=True)
    inactive = _member(project, "ina")
    User.objects.filter(pk=inactive.pk).update(is_active=False)
    outsider = User.objects.create_user(username="out", password="pw")
    ProjectNotificationPreference.objects.create(
        project=project,
        user=outsider,
        schema_version=3,
        matrix=_default_matrix() | {"risk_created": _ON},
    )
    _post_risk(client, project)
    assert not Notification.objects.filter(event_type__in=EVENTS).exists()


def test_the_account_preference_can_mute_and_email_needs_both(
    project: Project, client: APIClient
) -> None:
    muted, emailed = _member(project, "mo"), _member(project, "em")
    for user, channel, enabled in (
        (muted, NotificationChannel.IN_APP, False),
        (emailed, NotificationChannel.EMAIL, True),
    ):
        NotificationPreference.objects.update_or_create(
            user=user,
            event_type=NotificationEventType.RISK_OPENED,
            channel=channel,
            defaults={"enabled": enabled},
        )
    _post_risk(client, project)
    assert _notices(muted) == []
    (notice,) = _notices(emailed)
    assert notice.email_pending is True


def test_pausing_the_project_stops_these_notices(project: Project, client: APIClient) -> None:
    member = _member(project, "mo")
    ProjectNotificationPreference.objects.filter(user=member).update(paused=True)
    _post_risk(client, project)
    assert _notices(member) == []


def test_an_untouched_pre_2904_seed_does_not_switch_delivery_on(
    project: Project, client: APIClient
) -> None:
    """A 0.2 or 0.3 row was seeded ON while nothing read it. That is not an opt-in."""
    member = _member(project, "mo", follows=False)
    seed = {"in_app": True, "email": True, "slack": True, "mobile_push": True}
    ProjectNotificationPreference.objects.create(
        project=project,
        user=member,
        schema_version=1,
        matrix=_default_matrix() | {"risk_created": seed},
    )
    _post_risk(client, project)
    assert _notices(member) == []


def test_a_failing_notice_never_refuses_the_write(project: Project, client: APIClient) -> None:
    _member(project, "mo")

    def _database_error(**_: Any) -> None:
        # A real failed statement aborts the Postgres transaction; only the savepoint
        # around the notice lets the write that follows still commit.
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1/0")

    with patch(
        "trueppm_api.apps.notifications.services.create_event_notifications",
        side_effect=_database_error,
    ):
        _post_risk(client, project)
    assert Risk.objects.filter(project=project).count() == 1


def test_a_close_that_rolls_back_and_retries_leaves_one_notice(project: Project, dana: Any) -> None:
    member = _member(project, "mo")
    sprint = _sprint(project, SprintState.ACTIVE)
    request = SprintCloseRequest.objects.create(sprint=sprint, requested_by=dana)

    send = project_event_notices.notify_sprint_closed

    def _notice_then_fail(*args: Any, **kwargs: Any) -> None:
        send(*args, **kwargs)
        assert len(_notices(member)) == 1
        raise RuntimeError("after the notice")

    with patch(
        "trueppm_api.apps.projects.project_event_notices.notify_sprint_closed",
        side_effect=_notice_then_fail,
    ):
        close_sprint.run(str(request.pk))
    request.refresh_from_db()
    assert request.status != SprintCloseRequestStatus.COMPLETED
    assert _notices(member) == []

    SprintCloseRequest.objects.filter(pk=request.pk).update(status=SprintCloseRequestStatus.PENDING)
    close_sprint.run(str(request.pk))
    request.refresh_from_db()
    assert request.status == SprintCloseRequestStatus.COMPLETED
    assert len(_notices(member)) == 1


def test_a_time_limit_is_not_swallowed(project: Project, dana: Any) -> None:
    """The close's Celery limit must reach the handler that re-queues the request."""
    with (
        patch(
            "trueppm_api.apps.notifications.services.create_event_notifications",
            side_effect=SoftTimeLimitExceeded(),
        ),
        pytest.raises(SoftTimeLimitExceeded),
    ):
        project_event_notices.notify_sprint_closed(_sprint(project, SprintState.ACTIVE), actor=dana)


def test_a_long_title_still_produces_a_notice(project: Project, client: APIClient) -> None:
    member = _member(project, "mo")
    _post_risk(client, project, title="x" * 500)
    (notice,) = _notices(member)
    assert len(notice.subject) == 255


def test_query_count_does_not_grow_with_the_membership(
    project: Project, dana: Any, django_capture_on_commit_callbacks: Callable[..., Any]
) -> None:
    risk = Risk.objects.create(project=project, title="R", probability=2, impact=3, created_by=dana)

    def queries() -> int:
        with CaptureQueriesContext(
            connection,
        ) as captured:
            project_event_notices.notify_risk_opened(risk, actor=dana)
        return len(captured)

    _member(project, "one")
    few = queries()
    for i in range(8):
        _member(project, f"many{i}")
    assert queries() == few
