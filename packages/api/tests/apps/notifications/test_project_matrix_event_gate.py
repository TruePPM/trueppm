"""The project notification matrix gates ``task.assigned`` — suppress-only (#3016).

Before #3016 the per-project matrix was consulted by the mention fan-out alone; the
``task_assigned`` row rendered, persisted and did nothing. These tests pin the
relationship #3016 settled between the two preference models: a channel delivers
only when the account-wide ``NotificationPreference`` AND the recipient's project
matrix (with its pause switch) both allow it, so a project cell can turn a channel off
but never on. The project's quiet hours do not apply: they would drop an assignment
email, not delay it, and they are on by default.

They also pin the v1 -> v2 matrix upgrade: rows seeded between #2904 and #3016
carry ``task_assigned`` OFF on every channel, which nobody chose, and must not start
suppressing assignment notices the moment the gate goes live.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, date, datetime
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    PROJECT_NOTIFICATION_DISPATCHED_EVENTS,
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
    ProjectNotificationPreference,
    _default_matrix,
)
from trueppm_api.apps.notifications.schema_migrations import (
    _project_notification_matrix_v1_to_v2,
    _project_notification_matrix_v2_to_v3,
    _project_notification_matrix_v3_to_v4,
)
from trueppm_api.apps.notifications.services import (
    PROJECT_MATRIX_ROW_FOR_EVENT,
    _build_project_matrix_gate,
    create_event_notifications,
    create_event_notifications_multi_project,
    should_deliver,
)
from trueppm_api.apps.projects import views as project_views
from trueppm_api.apps.projects.models import Calendar, Project, Task

User = get_user_model()

ASSIGNED = NotificationEventType.TASK_ASSIGNED.value
_ALL_OFF = {"in_app": False, "email": False, "slack": False, "mobile_push": False}


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Gate", start_date=date(2026, 3, 1), calendar=calendar)


@pytest.fixture
def other_project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Other", start_date=date(2026, 3, 1), calendar=calendar)


@pytest.fixture
def dev(project: Project) -> Any:
    user = User.objects.create_user(username="gate_dev", password="pw", email="dev@x.io")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return user


def _assign(project: Project, user: Any) -> int:
    return create_event_notifications(
        event_type=ASSIGNED,
        recipient_ids=[user.pk],
        subject="You were assigned to T",
        body="body",
        project_id=project.pk,
    )


def _pref(project: Project, user: Any, **fields: Any) -> ProjectNotificationPreference:
    return ProjectNotificationPreference.objects.create(project=project, user=user, **fields)


def _with_row(row: dict[str, bool]) -> dict[str, dict[str, bool]]:
    matrix = _default_matrix()
    matrix["task_assigned"] = dict(row)
    return matrix


def _opt_into_email(user: Any) -> None:
    NotificationPreference.objects.update_or_create(
        user=user,
        event_type=ASSIGNED,
        channel=NotificationChannel.EMAIL.value,
        defaults={"enabled": True},
    )


def test_the_map_is_exactly_the_wired_events() -> None:
    """The map is the whole wiring; widening it is a decision, not a side effect."""
    assert PROJECT_MATRIX_ROW_FOR_EVENT == {
        ASSIGNED: "task_assigned",
        "risk.opened": "risk_created",
        "risk.escalated": "risk_created",
        "sprint.activated": "sprint_start",
        "sprint.closed": "sprint_end",
        "task.overdue": "task_overdue",
        "task.status_changed": "status_change",
        "milestone.reached": "milestone_reached",
        "budget.exceeded": "budget_alert",
    }


def test_every_mapped_row_is_declared_dispatched_and_the_reverse() -> None:
    """Mentions are the one dispatched row with their own path outside the map."""
    assert (
        set(PROJECT_MATRIX_ROW_FOR_EVENT.values()) | {"comment_mention"}
        == PROJECT_NOTIFICATION_DISPATCHED_EVENTS
    )


def test_no_project_row_delivers_in_app_by_default(project: Project, dev: Any) -> None:
    assert _assign(project, dev) == 1
    note = Notification.objects.get(recipient=dev, event_type=ASSIGNED)
    # Account-level email for task.assigned is opt-in (default OFF); the project's
    # ON email default does not enable it.
    assert note.email_pending is False


def test_project_in_app_off_suppresses_the_row(project: Project, dev: Any) -> None:
    _pref(
        project,
        dev,
        schema_version=2,
        matrix=_with_row({**_ALL_OFF, "email": True}),
    )
    assert _assign(project, dev) == 0


def test_project_pause_suppresses_task_assigned(project: Project, dev: Any) -> None:
    _pref(project, dev, schema_version=2, paused=True)
    assert _assign(project, dev) == 0


def test_project_email_off_keeps_in_app_and_drops_email(project: Project, dev: Any) -> None:
    _opt_into_email(dev)
    _pref(
        project,
        dev,
        schema_version=2,
        matrix=_with_row({**_ALL_OFF, "in_app": True}),
    )
    assert _assign(project, dev) == 1
    assert Notification.objects.get(recipient=dev).email_pending is False


def test_both_layers_on_sends_email(project: Project, dev: Any) -> None:
    _opt_into_email(dev)
    assert _assign(project, dev) == 1
    assert Notification.objects.get(recipient=dev).email_pending is True


def test_project_cannot_enable_what_the_account_turned_off(project: Project, dev: Any) -> None:
    """Suppress-only: an ON project cell does not override an account-level OFF."""
    NotificationPreference.objects.update_or_create(
        user=dev,
        event_type=ASSIGNED,
        channel=NotificationChannel.IN_APP.value,
        defaults={"enabled": False},
    )
    _pref(project, dev, schema_version=2, matrix=_default_matrix())
    assert _assign(project, dev) == 0


# 13:30 UTC is 22:30 in Tokyo and 23:30 UTC is 08:30 there: the first is inside the
# default 20:00-07:00 window in the project's zone only, the second in UTC's only.
_TOKYO_NIGHT = datetime(2026, 3, 4, 13, 30, tzinfo=UTC)
_TOKYO_MORNING = datetime(2026, 3, 4, 23, 30, tzinfo=UTC)


@pytest.fixture(params=[_TOKYO_NIGHT, _TOKYO_MORNING], ids=["project-night", "project-day"])
def tokyo_clock(request: pytest.FixtureRequest, project: Project) -> Any:
    """The project in Tokyo, at an instant inside and one outside its quiet window."""
    project.timezone = "Asia/Tokyo"
    project.save(update_fields=["timezone"])
    with patch("django.utils.timezone.now", return_value=request.param):
        yield request.param


def test_the_night_instant_is_inside_the_default_quiet_window(project: Project, dev: Any) -> None:
    """Guards the clock the cases below use: a mention email is held at it."""
    project.timezone = "Asia/Tokyo"
    project.save(update_fields=["timezone"])
    mention = ("comment_mention", NotificationChannel.EMAIL.value)
    assert should_deliver(dev, project, *mention, now=_TOKYO_NIGHT) is False
    assert should_deliver(dev, project, *mention, now=_TOKYO_MORNING) is True


@pytest.mark.usefixtures("tokyo_clock")
class TestAssignmentEmailIgnoresQuietHours:
    """An opted-in member gets assignment email day and night; only a choice stops it."""

    def test_with_no_project_row(self, project: Project, dev: Any) -> None:
        _opt_into_email(dev)
        assert not ProjectNotificationPreference.objects.exists()
        assert _assign(project, dev) == 1
        assert Notification.objects.get(recipient=dev).email_pending is True

    def test_with_a_row_created_by_opening_the_settings_page(
        self, project: Project, dev: Any
    ) -> None:
        _opt_into_email(dev)
        client = APIClient()
        client.force_authenticate(user=dev)
        assert client.get(_url(project)).status_code == 200
        pref = ProjectNotificationPreference.objects.get(project=project, user=dev)
        assert pref.quiet_hours_enabled is True
        assert _assign(project, dev) == 1
        assert Notification.objects.get(recipient=dev).email_pending is True

    def test_with_the_email_cell_off(self, project: Project, dev: Any) -> None:
        _opt_into_email(dev)
        _pref(project, dev, schema_version=2, matrix=_with_row({**_ALL_OFF, "in_app": True}))
        assert _assign(project, dev) == 1
        assert Notification.objects.get(recipient=dev).email_pending is False

    def test_with_the_project_paused(self, project: Project, dev: Any) -> None:
        _opt_into_email(dev)
        _pref(project, dev, schema_version=2, paused=True)
        assert _assign(project, dev) == 0


def test_the_gate_costs_one_query_whatever_the_project_count(
    project: Project,
    other_project: Project,
    dev: Any,
    django_assert_num_queries: Any,
) -> None:
    pairs = [(dev.pk, project.pk), (dev.pk, other_project.pk)]
    with django_assert_num_queries(1):
        gate = _build_project_matrix_gate(ASSIGNED, pairs)
        assert all(gate(user, pid, "email") for user, pid in pairs)


def test_an_unmapped_event_ignores_the_project_matrix(project: Project, dev: Any) -> None:
    """The gate is per mapped event: a paused project does not mute task.blocked."""
    _pref(project, dev, schema_version=2, paused=True)
    created = create_event_notifications(
        event_type=NotificationEventType.TASK_BLOCKED.value,
        recipient_ids=[dev.pk],
        subject="s",
        body="b",
        project_id=project.pk,
    )
    assert created == 1


def test_multi_project_fan_out_gates_each_project_separately(
    project: Project, other_project: Project, dev: Any
) -> None:
    ProjectMembership.objects.create(project=other_project, user=dev, role=Role.MEMBER)
    _pref(other_project, dev, schema_version=2, paused=True)
    created = create_event_notifications_multi_project(
        event_type=ASSIGNED,
        rows=[
            (dev.pk, project.pk, "s", "b", None),
            (dev.pk, other_project.pk, "s", "b", None),
        ],
    )
    assert created == 1
    assert Notification.objects.get(recipient=dev).project_id == project.pk


def test_a_v1_row_holding_the_all_off_seed_still_delivers(project: Project, dev: Any) -> None:
    """Rows seeded between #2904 and #3016 hold task_assigned all-off by default,
    not by choice. The gate reads the upgraded matrix, so they keep delivering."""
    _pref(project, dev, schema_version=1, matrix=_with_row(_ALL_OFF))
    assert _assign(project, dev) == 1


def test_a_v1_row_with_in_app_on_is_a_choice_and_is_kept() -> None:
    row = {**_ALL_OFF, "in_app": True, "slack": True}
    upgraded = _project_notification_matrix_v1_to_v2(_with_row(row))
    assert upgraded["task_assigned"] == row


def test_a_v1_row_with_in_app_off_and_email_on_gets_in_app_on() -> None:
    """The seed, then the member switched on Email only. Nothing read that cell, so
    in-app off was never a choice, and it would drop the inbox row and the email."""
    upgraded = _project_notification_matrix_v1_to_v2(_with_row({**_ALL_OFF, "email": True}))
    assert upgraded["task_assigned"] == {**_ALL_OFF, "in_app": True, "email": True}


def test_a_v1_email_only_row_still_gets_the_inbox_row_and_the_email(
    project: Project, dev: Any
) -> None:
    _opt_into_email(dev)
    _pref(project, dev, schema_version=1, matrix=_with_row({**_ALL_OFF, "email": True}))

    assert _assign(project, dev) == 1

    note = Notification.objects.get(recipient=dev, event_type=ASSIGNED)
    assert note.email_pending is True


def test_v1_to_v2_resets_only_the_all_off_seed() -> None:
    upgraded = _project_notification_matrix_v1_to_v2(_with_row(_ALL_OFF))
    assert upgraded["task_assigned"]["in_app"] is True
    assert upgraded["task_assigned"]["email"] is True
    assert upgraded["task_assigned"]["slack"] is False
    # Every other row passes through untouched.
    assert upgraded["sprint_start"] == _ALL_OFF


_FULL_SEED = {"in_app": True, "email": True, "slack": True, "mobile_push": True}
_SPRINT_SEED = {**_FULL_SEED, "mobile_push": False}


def test_v2_to_v3_reads_the_untouched_pre_2904_opt_in_seeds_as_off() -> None:
    matrix = _default_matrix() | {
        "risk_created": _FULL_SEED,
        "sprint_start": _SPRINT_SEED,
        "sprint_end": _SPRINT_SEED,
        "budget_alert": _FULL_SEED,
    }
    upgraded = _project_notification_matrix_v2_to_v3(matrix)
    assert upgraded["risk_created"] == _ALL_OFF
    assert upgraded["sprint_start"] == _ALL_OFF
    assert upgraded["sprint_end"] == _ALL_OFF
    # Not one of the rows this step reads; v3 to v4 does.
    assert upgraded["budget_alert"] == _FULL_SEED


def test_v2_to_v3_keeps_an_edited_row() -> None:
    edited = {**_FULL_SEED, "slack": False}
    upgraded = _project_notification_matrix_v2_to_v3(_default_matrix() | {"risk_created": edited})
    assert upgraded["risk_created"] == edited


def _url(project: Project) -> str:
    return reverse("project-notification-preferences", kwargs={"pk": project.pk})


def test_get_shows_the_upgraded_seed_and_reports_task_assigned_delivered(
    project: Project, dev: Any
) -> None:
    _pref(project, dev, schema_version=1, matrix=_with_row(_ALL_OFF))
    client = APIClient()
    client.force_authenticate(user=dev)

    body = client.get(_url(project)).json()

    assert body["matrix"]["task_assigned"]["in_app"] is True
    assert body["event_delivery"]["task_assigned"] is True


def test_a_deliberate_opt_out_after_3016_is_stamped_and_honored(project: Project, dev: Any) -> None:
    """PATCH stamps the current version, so v1 -> v2 never rewrites a real choice."""
    _pref(project, dev, schema_version=1, matrix=_with_row(_ALL_OFF))
    client = APIClient()
    client.force_authenticate(user=dev)

    response = client.patch(
        _url(project), {"matrix": {"task_assigned": {"in_app": False}}}, format="json"
    )

    assert response.status_code == 200
    pref = ProjectNotificationPreference.objects.get(project=project, user=dev)
    assert pref.schema_version == 4
    # Untouched cells were upgraded before the merge, so email is the v2 default.
    assert pref.matrix["task_assigned"]["email"] is True
    assert pref.matrix["task_assigned"]["in_app"] is False
    assert _assign(project, dev) == 0


def test_a_patch_that_skips_the_matrix_echoes_the_grid_get_shows(
    project: Project, dev: Any
) -> None:
    """The web client caches the PATCH body, so a raw v1 echo would flip the row off."""
    _pref(project, dev, schema_version=1, matrix=_with_row(_ALL_OFF))
    client = APIClient()
    client.force_authenticate(user=dev)

    patched = client.patch(_url(project), {"quiet_hours_enabled": False}, format="json")

    assert patched.status_code == 200
    assert patched.json()["matrix"]["task_assigned"]["in_app"] is True
    assert patched.json()["matrix"] == client.get(_url(project)).json()["matrix"]


def test_should_deliver_reads_the_upgraded_matrix_and_skips_quiet_hours(
    project: Project, dev: Any
) -> None:
    """The single-recipient check agrees with the fan-out gate on a stored v1 row: the
    seed is read as the default and the project's quiet hours do not apply."""
    project.timezone = "Asia/Tokyo"
    project.save(update_fields=["timezone"])
    _pref(project, dev, schema_version=1, matrix=_with_row(_ALL_OFF))
    for channel in ("in_app", "email"):
        assert should_deliver(dev, project, "task_assigned", channel, now=_TOKYO_NIGHT) is True


def test_a_row_ahead_of_this_code_does_not_break_the_fan_out(project: Project, dev: Any) -> None:
    """A rolled-back deploy can leave a row at a newer schema_version; the on_commit
    fan-out must gate on its stored cells rather than raise and drop every notice."""
    _pref(project, dev, schema_version=99, matrix=_default_matrix())
    assert _assign(project, dev) == 1


# ---------------------------------------------------------------------------
# A real assignment, through the API, reaches the gate
# ---------------------------------------------------------------------------
#
# The tests above call ``create_event_notifications`` directly, which proves the gate
# but not that the assignment path hands it the project. These PATCH a task's
# assignee and run the ``transaction.on_commit`` callbacks, so the notice is created
# the way production creates it.


@pytest.fixture
def assigner(project: Project) -> Any:
    user = User.objects.create_user(username="gate_assigner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return user


def _assign_through_api(
    project: Project,
    assigner: Any,
    assignee: Any,
    capture: Callable[..., Any],
) -> None:
    task = Task.objects.create(project=project, name="Foundation pour", duration=1)
    client = APIClient()
    client.force_authenticate(user=assigner)
    # Webhook delivery is not under test and would try to reach a queue.
    with (
        patch.object(project_views, "_dispatch_webhooks"),
        capture(execute=True),
    ):
        response = client.patch(
            f"/api/v1/tasks/{task.pk}/", {"assignee": assignee.pk}, format="json"
        )
    assert response.status_code == 200, response.data


def _assigned_notices(user: Any) -> int:
    return Notification.objects.filter(recipient=user, event_type=ASSIGNED).count()


def test_api_assignment_notifies_when_the_project_row_is_on(
    project: Project,
    dev: Any,
    assigner: Any,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    _pref(project, dev, schema_version=2, matrix=_with_row({**_ALL_OFF, "in_app": True}))

    _assign_through_api(project, assigner, dev, django_capture_on_commit_callbacks)

    assert _assigned_notices(dev) == 1


def test_api_assignment_is_suppressed_when_the_project_is_paused(
    project: Project,
    dev: Any,
    assigner: Any,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    _pref(project, dev, schema_version=2, paused=True)

    _assign_through_api(project, assigner, dev, django_capture_on_commit_callbacks)

    assert _assigned_notices(dev) == 0


def test_api_assignment_is_suppressed_when_the_project_row_is_off(
    project: Project,
    dev: Any,
    assigner: Any,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    _pref(project, dev, schema_version=2, matrix=_with_row(_ALL_OFF))

    _assign_through_api(project, assigner, dev, django_capture_on_commit_callbacks)

    assert _assigned_notices(dev) == 0


def test_the_v4_step_reads_the_old_seed_of_the_last_rows_as_off() -> None:
    seeds = {
        "task_overdue": _FULL_SEED,
        "status_change": {**_ALL_OFF, "in_app": True},
        "budget_alert": _FULL_SEED,
        "milestone_reached": _SPRINT_SEED,
    }
    upgraded = _project_notification_matrix_v3_to_v4(_default_matrix() | seeds)
    assert all(upgraded[event] == _ALL_OFF for event in seeds)

    edited = {**_FULL_SEED, "slack": False}
    upgraded = _project_notification_matrix_v3_to_v4(_default_matrix() | {"budget_alert": edited})
    assert upgraded["budget_alert"] == edited
