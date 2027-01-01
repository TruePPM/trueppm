"""Card-moved, milestone, overdue and over-budget notices (#3016, ADR-1797)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date, timedelta
from decimal import Decimal
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationEpisode,
    NotificationEpisodeKind,
    ProjectNotificationPreference,
    _default_matrix,
)
from trueppm_api.apps.projects.models import (
    Calendar,
    Expense,
    ExpenseCategory,
    ExpenseKind,
    Project,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.project_event_sweeps import (
    sweep_budget_alerts,
    sweep_overdue_tasks,
)
from trueppm_api.apps.projects.tasks import sweep_project_event_notices
from trueppm_api.apps.scheduling.services import project_today
from trueppm_api.apps.workspace.models import Workspace

User = get_user_model()
pytestmark = pytest.mark.django_db

_ON = {"in_app": True, "email": True, "slack": False, "mobile_push": False}
_ROWS = ("task_overdue", "status_change", "budget_alert", "milestone_reached")
MOVED = "task.status_changed"
MILESTONE = "milestone.reached"
OVERDUE = "task.overdue"
BUDGET = "budget.exceeded"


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


def _follow(project: Project, user: Any) -> None:
    ProjectNotificationPreference.objects.create(
        project=project,
        user=user,
        schema_version=4,
        matrix=_default_matrix() | dict.fromkeys(_ROWS, _ON),
    )


def _member(project: Project, name: str, role: int = Role.MEMBER, *, follows: bool = True) -> Any:
    user = User.objects.create_user(username=name, password="pw", first_name=name.title())
    ProjectMembership.objects.create(project=project, user=user, role=role)
    if follows:
        _follow(project, user)
    return user


def _lose_access(project: Project, user: Any) -> None:
    ProjectMembership.objects.filter(project=project, user=user).update(is_deleted=True)


def _client(user: Any) -> APIClient:
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _task(project: Project, name: str = "Pour", **extra: Any) -> Task:
    return Task.objects.create(project=project, name=name, duration=1, **extra)


def _patch(client: APIClient, task: Task, status: str) -> None:
    response = client.patch(f"/api/v1/tasks/{task.pk}/", {"status": status}, format="json")
    assert response.status_code == 200, response.content


def _notes(event: str, user: Any) -> list[Notification]:
    return list(Notification.objects.filter(event_type=event, recipient=user))


def _recipients(event: str) -> set[str]:
    return set(
        Notification.objects.filter(event_type=event).values_list("recipient__username", flat=True)
    )


# ---------------------------------------------------------------------------
# Card moved
# ---------------------------------------------------------------------------


def test_a_move_reaches_only_live_members_who_opted_in_and_not_the_mover(
    project: Project,
) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    _member(project, "sam", Role.VIEWER)
    _member(project, "quiet", follows=False)
    _lose_access(project, _member(project, "gone"))

    _patch(_client(dana), _task(project), TaskStatus.IN_PROGRESS)

    assert _recipients(MOVED) == {"sam"}


def test_moves_in_one_hour_collapse_to_one_notice_and_one_email(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    sam = _member(project, "sam")
    client = _client(dana)
    first, second = _task(project, "Pour"), _task(project, "Cure")

    _patch(client, first, TaskStatus.IN_PROGRESS)
    [note] = _notes(MOVED, sam)
    assert (note.subject, note.task_id) == ("Card moved: Pour", first.pk)
    Notification.objects.filter(pk=note.pk).update(is_read=True)
    _patch(client, second, TaskStatus.IN_PROGRESS)

    [note] = _notes(MOVED, sam)
    assert note.subject == "Cards moved in Apollo"
    assert "Cure" in note.body
    assert note.task_id is None
    assert note.is_read is False


def test_a_member_who_turns_the_row_off_has_no_notice_rewritten(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    sam = _member(project, "sam")
    client = _client(dana)
    _patch(client, _task(project, "Pour"), TaskStatus.IN_PROGRESS)
    ProjectNotificationPreference.objects.filter(user=sam).update(paused=True)

    _patch(client, _task(project, "Cure"), TaskStatus.IN_PROGRESS)

    assert [n.subject for n in _notes(MOVED, sam)] == ["Card moved: Pour"]


def test_an_old_seed_row_sends_nothing(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    sam = _member(project, "sam", follows=False)
    ProjectNotificationPreference.objects.create(
        project=project,
        user=sam,
        schema_version=3,
        matrix=_default_matrix()
        | {"status_change": {"in_app": True, "email": False, "slack": False, "mobile_push": False}},
    )

    _patch(_client(dana), _task(project), TaskStatus.IN_PROGRESS)

    assert _recipients(MOVED) == set()


def test_writes_outside_a_request_and_new_tasks_send_nothing(project: Project) -> None:
    """Imports, seeds and worker writes must not flood."""
    _member(project, "sam")
    task = _task(project, "Gate", is_milestone=True)
    _task(project, "Born done", is_milestone=True, status=TaskStatus.COMPLETE)
    task.status = TaskStatus.COMPLETE
    task.save()

    assert not Notification.objects.exists()


def test_the_agile_area_switch_stops_card_notices(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    _member(project, "sam")
    workspace = Workspace.load()
    workspace.agile_enabled = False
    workspace.save()

    _patch(_client(dana), _task(project), TaskStatus.IN_PROGRESS)

    assert _recipients(MOVED) == set()


def test_a_move_costs_one_query_when_nobody_follows_it(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN, follows=False)
    client = _client(dana)
    task = _task(project)

    with CaptureQueriesContext(connection) as queries:
        _patch(client, task, TaskStatus.IN_PROGRESS)

    mine = [q for q in queries if "notifications_project_preference" in q["sql"].lower()]
    assert len(mine) == 1


# ---------------------------------------------------------------------------
# Milestone reached
# ---------------------------------------------------------------------------


def test_completing_a_milestone_notifies_followers_but_not_the_actor(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    sam = _member(project, "sam")
    _member(project, "quiet", follows=False)
    gate = _task(project, "Permit", is_milestone=True)

    _patch(_client(dana), gate, TaskStatus.COMPLETE)

    assert _recipients(MILESTONE) == {"sam"}
    [note] = _notes(MILESTONE, sam)
    assert (note.subject, note.task_id) == ("Milestone reached: Permit", gate.pk)


def test_completing_an_ordinary_task_is_not_a_milestone(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    _member(project, "sam")

    _patch(_client(dana), _task(project), TaskStatus.COMPLETE)

    assert _recipients(MILESTONE) == set()


def test_reopen_and_batch_completion_stay_one_notice_in_the_hour(project: Project) -> None:
    dana = _member(project, "dana", Role.ADMIN)
    sam = _member(project, "sam")
    client = _client(dana)
    first = _task(project, "Permit", is_milestone=True)
    second = _task(project, "Roof", is_milestone=True)

    _patch(client, first, TaskStatus.COMPLETE)
    _patch(client, first, TaskStatus.IN_PROGRESS)
    _patch(client, first, TaskStatus.COMPLETE)
    assert [n.subject for n in _notes(MILESTONE, sam)] == ["Milestone reached: Permit"]

    _patch(client, second, TaskStatus.COMPLETE)
    [note] = _notes(MILESTONE, sam)
    assert note.subject == "2 milestones reached in Apollo"
    assert "Roof" in note.body and "Permit" in note.body


# ---------------------------------------------------------------------------
# Overdue
# ---------------------------------------------------------------------------


def _late(project: Project, user: Any, name: str = "Pour", days: int = 1, **extra: Any) -> Task:
    finish = project_today(project) - timedelta(days=days)
    return _task(project, name, assignee=user, early_finish=finish, **extra)


def test_overdue_goes_to_the_assignee_once_per_episode(project: Project) -> None:
    sam = _member(project, "sam")
    _member(project, "other")
    task = _late(project, sam)

    assert sweep_overdue_tasks() == 1
    assert sweep_overdue_tasks() == 0
    assert _recipients(OVERDUE) == {"sam"}

    # The episode ends when the task is done, and a new one notifies again.
    Task.objects.filter(pk=task.pk).update(status=TaskStatus.COMPLETE)
    assert sweep_overdue_tasks() == 0
    assert not NotificationEpisode.objects.exists()
    Task.objects.filter(pk=task.pk).update(status=TaskStatus.IN_PROGRESS)
    assert sweep_overdue_tasks() == 1


def test_overdue_skips_the_unasked_the_removed_and_the_old_backlog(project: Project) -> None:
    quiet = _member(project, "quiet", follows=False)
    gone = _member(project, "gone")
    _lose_access(project, gone)
    sam = _member(project, "sam")
    _late(project, quiet, "a")
    _late(project, gone, "b")
    _late(project, sam, "ancient", days=30)
    _late(project, sam, "done", status=TaskStatus.COMPLETE)
    _task(project, "unassigned", early_finish=project_today(project) - timedelta(days=1))

    assert sweep_overdue_tasks() == 0
    # Turning the row on later does not send what was already overdue.
    _follow(project, quiet)
    assert sweep_overdue_tasks() == 0


def test_overdue_batches_are_bounded_and_query_count_is_flat(project: Project) -> None:
    sam = _member(project, "sam")
    _late(project, sam, "one")
    with CaptureQueriesContext(connection) as one:
        assert sweep_overdue_tasks() == 1
    for index in range(5):
        _late(project, sam, f"t{index}")
    with CaptureQueriesContext(connection) as five:
        assert sweep_overdue_tasks() == 5
    assert len(five) == len(one)

    for index in range(3):
        _late(project, sam, f"u{index}")
    with patch("trueppm_api.apps.projects.project_event_sweeps.OVERDUE_BATCH_SIZE", 2):
        assert [sweep_overdue_tasks() for _ in range(3)] == [2, 1, 0]


def test_an_overlapping_run_cannot_send_twice(project: Project) -> None:
    task = _late(project, _member(project, "sam"))
    sweep_overdue_tasks()
    with pytest.raises(IntegrityError), transaction.atomic():
        NotificationEpisode.objects.create(
            kind=NotificationEpisodeKind.TASK_OVERDUE, subject_id=task.pk, project=project
        )


# ---------------------------------------------------------------------------
# Over budget
# ---------------------------------------------------------------------------


def _spend(project: Project, amount: str) -> Expense:
    return Expense.objects.create(
        project=project,
        category=ExpenseCategory.choices[0][0],
        kind=ExpenseKind.ONE_TIME,
        amount=Decimal(amount),
        date=project_today(project),
    )


def test_over_budget_tells_project_managers_once_per_crossing(project: Project) -> None:
    _member(project, "dana", Role.ADMIN)
    _member(project, "sam", Role.MEMBER)
    _member(project, "quiet", Role.OWNER, follows=False)
    Project.objects.filter(pk=project.pk).update(budget=Decimal("100"))
    _spend(project, "100")
    assert sweep_budget_alerts() == 0  # spent, not passed

    extra = _spend(project, "1")
    assert sweep_budget_alerts() == 1
    assert sweep_budget_alerts() == 0
    assert _recipients(BUDGET) == {"dana"}
    assert "100" not in Notification.objects.get(event_type=BUDGET).body

    extra.delete()
    sweep_budget_alerts()
    _spend(project, "1")
    assert sweep_budget_alerts() == 1


def test_the_time_and_cost_switch_stops_budget_notices(project: Project) -> None:
    _member(project, "dana", Role.ADMIN)
    Project.objects.filter(pk=project.pk).update(budget=Decimal("1"))
    _spend(project, "5")
    workspace = Workspace.load()
    workspace.time_cost_enabled = False
    workspace.save()

    assert sweep_budget_alerts() == 0
    assert not NotificationEpisode.objects.exists()


def test_the_beat_task_runs_overdue_even_if_costing_fails(project: Project) -> None:
    _late(project, _member(project, "sam"))
    with patch(
        "trueppm_api.apps.projects.project_event_sweeps.sweep_budget_alerts",
        side_effect=RuntimeError("boom"),
        __name__="sweep_budget_alerts",
    ):
        sweep_project_event_notices.apply(throw=True)

    assert _recipients(OVERDUE) == {"sam"}
