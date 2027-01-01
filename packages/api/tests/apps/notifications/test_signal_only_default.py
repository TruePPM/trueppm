"""Signal-only is the default for new non-admin accounts only (#1137, ADR-1768)."""

from __future__ import annotations

import datetime

import pytest
from django.contrib import admin
from django.contrib.auth import get_user_model
from django.test import RequestFactory
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications import services
from trueppm_api.apps.notifications.models import (
    DEFAULT_PREFERENCES,
    PROJECT_OPT_IN_EVENTS,
    Notification,
    NotificationPreference,
    ProjectNotificationPreference,
    UserNotificationSettings,
    _default_matrix,
)
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskStatus
from trueppm_api.apps.workspace import services as workspace_services
from trueppm_api.apps.workspace.models import (
    MemberStatus,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()

PREFS_URL = "/api/v1/me/notification-preferences/"
ASSIGNED = "task.assigned"
BLOCKED = "task.blocked"


def _new_account(name: str = "new") -> object:
    user = User.objects.create_user(username=name, password="pw")
    services.apply_new_account_defaults(user)
    return user


def _existing_account(name: str = "old") -> object:
    return User.objects.create_user(username=name, password="pw")


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="P", start_date=datetime.date(2026, 1, 5), calendar=Calendar.objects.create(name="c")
    )


def _send(user: object, project: Project, event: str) -> int:
    return services.create_event_notifications(
        event_type=event,
        recipient_ids=[user.pk],
        subject="s",
        body="b",
        project_id=project.pk,
    )


def _listed(user: object) -> dict[tuple[str, str], bool]:
    client = APIClient()
    client.force_authenticate(user)
    res = client.get(PREFS_URL)
    assert res.status_code == 200
    body = res.json()
    rows = body["results"] if isinstance(body, dict) else body
    return {(r["event_type"], r["channel"]): r["enabled"] for r in rows}


FULL = {(str(e), str(c)): v for e, c, v in DEFAULT_PREFERENCES}


@pytest.mark.django_db
def test_new_account_is_quiet_on_delivery_before_it_ever_opens_settings(project: Project) -> None:
    user = _new_account()
    assert _send(user, project, ASSIGNED) == 0
    assert _send(user, project, BLOCKED) == 1
    assert not Notification.objects.get(recipient=user).email_pending
    assert not NotificationPreference.objects.filter(user=user).exists()


@pytest.mark.django_db
def test_existing_rowless_account_is_unchanged(project: Project) -> None:
    user = _existing_account()
    assert _send(user, project, ASSIGNED) == 1
    assert _listed(user) == FULL


@pytest.mark.django_db
def test_existing_account_with_only_a_settings_row_is_unchanged(project: Project) -> None:
    user = _existing_account()
    services.get_or_create_notification_settings(user)
    assert _send(user, project, ASSIGNED) == 1


@pytest.mark.django_db
def test_seeded_rows_match_what_delivery_would_have_done(project: Project) -> None:
    user = _new_account()
    listed = _listed(user)
    assert listed == {key: services.default_enabled(*key, quiet=True) for key in FULL}
    on = {key for key, enabled in listed.items() if enabled}
    assert on == {
        ("task.blocked", "in_app"),
        ("task.due_date_changed", "in_app"),
        ("mention_individual", "in_app"),
        ("mention_group", "in_app"),
        ("risk.opened", "in_app"),
        ("risk.escalated", "in_app"),
        ("sprint.activated", "in_app"),
        ("sprint.closed", "in_app"),
        ("task.overdue", "in_app"),
        ("task.status_changed", "in_app"),
        ("milestone.reached", "in_app"),
        ("budget.exceeded", "in_app"),
        ("sprint.scope_change_requested", "in_app"),
        ("sprint.commitment_at_risk", "in_app"),
    }


@pytest.mark.django_db
@pytest.mark.parametrize("how", ["project_admin", "workspace_admin", "superuser"])
def test_an_admin_resolves_full_defaults_even_with_the_marker(project: Project, how: str) -> None:
    user = _new_account()
    if how == "project_admin":
        ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    elif how == "workspace_admin":
        WorkspaceMembership.objects.create(
            workspace=Workspace.load(),
            user=user,
            role=WorkspaceRole.ADMIN,
            status=MemberStatus.ACTIVE,
        )
    else:
        User.objects.filter(pk=user.pk).update(is_superuser=True)
    assert _send(user, project, ASSIGNED) == 1
    assert _listed(user) == FULL


@pytest.mark.django_db
def test_a_member_role_stays_quiet(project: Project) -> None:
    user = _new_account()
    ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
    assert _send(user, project, ASSIGNED) == 0


@pytest.mark.django_db
def test_stale_sweep_honors_the_quiet_default(project: Project) -> None:
    new, old = _new_account(), _existing_account()
    for user in (new, old):
        task = Task.objects.create(
            project=project,
            name=user.username,
            duration=1,
            assignee=user,
            status=TaskStatus.IN_PROGRESS,
        )
        Task.objects.filter(pk=task.pk).update(
            status_changed_at=timezone.now() - datetime.timedelta(days=90)
        )
    services.create_stale_task_notifications()
    assert set(
        Notification.objects.filter(event_type="task.stale").values_list("recipient_id", flat=True)
    ) == {old.pk}


@pytest.mark.django_db
def test_preset_choice_moves_the_marker(project: Project) -> None:
    user = _new_account()
    client = APIClient()
    client.force_authenticate(user)
    for preset, quiet in (("everything", False), ("signal_only", True)):
        res = client.post(f"{PREFS_URL}apply-preset/", {"preset": preset}, format="json")
        assert res.status_code == 200
        assert UserNotificationSettings.objects.get(user=user).signal_only_default is quiet
    client.post(f"{PREFS_URL}apply-preset/", {"preset": "everything"}, format="json")
    assert _listed(user) == FULL


@pytest.mark.django_db
def test_invite_accept_marks_only_an_account_it_creates() -> None:
    owner = _existing_account("owner")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(),
        user=owner,
        role=WorkspaceRole.OWNER,
        status=MemberStatus.ACTIVE,
    )
    User.objects.create_user(username="had", email="had@example.com", password="pw")
    accepted = {}
    for email in ("hire@example.com", "had@example.com"):
        invite = workspace_services.create_invite(
            workspace=Workspace.load(),
            email=email,
            role=WorkspaceRole.MEMBER,
            invited_by=owner,
        )
        accepted[email] = workspace_services.accept_invite(
            token=invite.email_token, username=email.split("@")[0], password="Sup3r-Long-Pass!"
        )
    marked = set(
        UserNotificationSettings.objects.filter(signal_only_default=True).values_list(
            "user_id", flat=True
        )
    )
    assert marked == {accepted["hire@example.com"].pk}


@pytest.mark.django_db
def test_django_admin_add_marks_the_account_and_edit_does_not() -> None:
    model_admin = admin.site._registry[User]
    request = RequestFactory().post("/admin/")
    added = User(username="added")
    model_admin.save_model(request, added, form=None, change=False)
    edited = _existing_account("edited")
    model_admin.save_model(request, edited, form=None, change=True)
    assert set(
        UserNotificationSettings.objects.filter(signal_only_default=True).values_list(
            "user_id", flat=True
        )
    ) == {added.pk}


_ROWS = (
    "risk_created",
    "sprint_start",
    "sprint_end",
    "task_overdue",
    "status_change",
    "milestone_reached",
    "budget_alert",
)


def _follow(user: object, project: Project) -> None:
    on = {"in_app": True, "email": True, "slack": False, "mobile_push": False}
    ProjectNotificationPreference.objects.create(
        project=project,
        user=user,
        schema_version=3,
        matrix=_default_matrix() | dict.fromkeys(_ROWS, on),
    )


def test_the_opt_in_set_is_every_mapped_event_but_assignment() -> None:
    assert set(services.PROJECT_MATRIX_ROW_FOR_EVENT) - {ASSIGNED} == PROJECT_OPT_IN_EVENTS


@pytest.mark.django_db
@pytest.mark.parametrize("event", sorted(PROJECT_OPT_IN_EVENTS))
def test_a_quiet_account_that_turns_the_project_row_on_is_told(
    project: Project, event: str
) -> None:
    user = _new_account()
    assert _send(user, project, event) == 0  # the project row is off by default
    _follow(user, project)
    assert _send(user, project, event) == 1
    assert not Notification.objects.get(recipient=user).email_pending


@pytest.mark.django_db
def test_the_signal_only_preset_keeps_a_project_opt_in(project: Project) -> None:
    user = _existing_account()
    _follow(user, project)
    client = APIClient()
    client.force_authenticate(user)
    res = client.post(f"{PREFS_URL}apply-preset/", {"preset": "signal_only"}, format="json")
    assert res.status_code == 200
    for event in PROJECT_OPT_IN_EVENTS:
        assert _send(user, project, event) == 1
