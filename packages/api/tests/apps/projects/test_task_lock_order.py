"""Row locks on ``Task`` must not block a foreign-key check on it (#5520).

The nightly fuzz run answered 500 to a time-entry ``DELETE``: PostgreSQL aborted it as a
deadlock at ``COMMIT``. The two sides of the cycle:

* **The child write.** ``VersionedModel.save()`` updates its row twice in one transaction
  (the ``server_version`` bump, then the field write), and PostgreSQL re-checks every
  foreign key of a row its own transaction already wrote, changed or not. Django's
  foreign keys are ``DEFERRABLE INITIALLY DEFERRED``, so the ``FOR KEY SHARE`` on the
  parent task is requested at ``COMMIT``, while the transaction holds the project row
  from its sync-cursor draw. An INSERT queues the same check.
* **The task locker.** Every task edit locks the task row first and draws the project's
  cursor second. A plain ``FOR UPDATE`` conflicts with ``FOR KEY SHARE``.

So each waited for the row the other held. ``TaskQuerySet`` now locks tasks
``FOR NO KEY UPDATE``, which admits the key check and still excludes every other locker.

Each race is forced: the child write takes the project row and does not commit until the
task locker is observably waiting on it.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import OperationalError, connection, models, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from tests.apps.projects.test_retro_lock_order import _hold_and_contend
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.integrations.models import TaskLink
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    Sprint,
    Task,
    TaskQuerySet,
    TaskRecurrenceRule,
    TaskRelation,
    TaskSuggestedAssignee,
)
from trueppm_api.apps.sync.sequence import OWNER_RESOLVERS
from trueppm_api.apps.sync.tasks import detach_recurrence_occurrences
from trueppm_api.apps.timetracking.models import TimeEntry

Gate = Callable[[], None]


@pytest.fixture
def user(db: object) -> Any:
    return get_user_model().objects.create_user(username="lock_owner", password="pw")


@pytest.fixture
def project(user: Any) -> Project:
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=cal)
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    return project


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="Shared", duration=1, wbs_path="1")


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _bound_lock_waits() -> None:
    """Fail a wait nothing resolves, so a regression can never hang the suite."""
    with connection.cursor() as cur:
        cur.execute("SET lock_timeout = '20s'")


def _task_patch(user: Any, task: Task) -> Callable[[], int]:
    """An ordinary task edit: locks the task row, then draws the project's cursor."""

    def contender() -> int:
        _bound_lock_waits()
        resp = _client(user).patch(f"/api/v1/tasks/{task.pk}/", {"name": "Edited"}, format="json")
        return int(resp.status_code)

    return contender


def _time_entry_request(
    user: Any, method: str, url: str, body: Any = None
) -> Callable[[Gate], int]:
    """A time-entry request, paused after its save and before its transaction commits."""

    def holder(gate: Gate) -> int:
        _bound_lock_waits()
        original = TimeEntry.save

        def gated_save(self: TimeEntry, *args: Any, **kwargs: Any) -> None:
            original(self, *args, **kwargs)
            gate()

        with patch.object(TimeEntry, "save", gated_save):
            return int(getattr(_client(user), method)(url, body, format="json").status_code)

    return holder


def _entry(user: Any, task: Task) -> TimeEntry:
    return TimeEntry.objects.create(user=user, task=task, minutes=30, entry_date=date(2026, 4, 6))


@pytest.mark.django_db(transaction=True)
def test_time_entry_delete_and_a_task_edit_do_not_deadlock(user: Any, task: Task) -> None:
    entry = _entry(user, task)
    results = _hold_and_contend(
        _time_entry_request(user, "delete", f"/api/v1/me/time-entries/{entry.pk}/"),
        _task_patch(user, task),
    )
    assert results == {"contender_blocked": True, "holder": 204, "contender": 200}
    entry.refresh_from_db()
    task.refresh_from_db()
    assert entry.is_deleted is True
    assert task.name == "Edited"


@pytest.mark.django_db(transaction=True)
def test_time_entry_create_and_a_task_edit_do_not_deadlock(user: Any, task: Task) -> None:
    """The INSERT path: its foreign-key check is unconditional, not a repeat-write effect."""
    results = _hold_and_contend(
        _time_entry_request(
            user,
            "post",
            f"/api/v1/tasks/{task.pk}/time-entries/",
            {"minutes": 30},
        ),
        _task_patch(user, task),
    )
    assert results == {"contender_blocked": True, "holder": 201, "contender": 200}
    assert TimeEntry.objects.filter(task=task).count() == 1


@pytest.mark.django_db(transaction=True)
def test_negative_control_a_plain_for_update_deadlocks(user: Any, task: Task) -> None:
    """With tasks locked ``FOR UPDATE`` again, the same race is the nightly's deadlock."""
    entry = _entry(user, task)

    def for_update(self: TaskQuerySet, *args: Any, **kwargs: Any) -> Any:
        return models.QuerySet.select_for_update(self, *args, **kwargs)

    with patch.object(TaskQuerySet, "select_for_update", for_update):
        results = _hold_and_contend(
            _time_entry_request(user, "delete", f"/api/v1/me/time-entries/{entry.pk}/"),
            _task_patch(user, task),
        )
    # PostgreSQL picks the victim: the delete dies at COMMIT, or the edit answers 409.
    lost_at_commit = isinstance(results["holder"], OperationalError) and "deadlock" in str(
        results["holder"]
    )
    assert lost_at_commit or results["contender"] == 409, results


#: How to build one live row of every synced model with a foreign key to a task.
_CHILDREN: dict[type[models.Model], Callable[[Any, Task, Task], models.Model]] = {
    TimeEntry: lambda user, task, _other: _entry(user, task),
    TaskLink: lambda user, task, _other: TaskLink.objects.create(
        task=task, url="https://example.com/x", provider="generic", created_by=user
    ),
    TaskSuggestedAssignee: lambda user, task, _other: TaskSuggestedAssignee.objects.create(
        task=task, suggested_user=user, suggested_by=user
    ),
    TaskRecurrenceRule: lambda _user, task, _other: TaskRecurrenceRule.objects.create(task=task),
    Dependency: lambda _user, task, other: Dependency.objects.create(
        predecessor=task, successor=other
    ),
    TaskRelation: lambda _user, task, other: TaskRelation.objects.create(source=task, target=other),
    Sprint: lambda _user, task, _other: Sprint.objects.create(
        project=task.project,
        name="S1",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        target_milestone=task,
    ),
}


@pytest.mark.django_db
def test_every_synced_child_of_a_task_is_raced() -> None:
    """A new synced model with a foreign key to ``Task`` must join the race below."""
    children = {
        model
        for model in OWNER_RESOLVERS
        if model is not Task and any(f.related_model is Task for f in model._meta.concrete_fields)
    }
    assert children == set(_CHILDREN)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("model", list(_CHILDREN), ids=lambda m: m.__name__)
def test_an_edit_of_any_synced_child_and_a_task_edit_do_not_deadlock(
    user: Any, project: Project, task: Task, model: type[Any]
) -> None:
    """Every child's ``save()`` holds the project and key-share locks the task at COMMIT."""
    other = Task.objects.create(project=project, name="Other", duration=1, wbs_path="2")
    child = _CHILDREN[model](user, task, other)

    def holder(gate: Gate) -> str:
        _bound_lock_waits()
        with transaction.atomic():
            model.objects.get(pk=child.pk).save()
            gate()
        return "ok"

    results = _hold_and_contend(holder, _task_patch(user, task))
    assert results == {"contender_blocked": True, "holder": "ok", "contender": 200}


@pytest.mark.django_db
def test_every_way_to_lock_tasks_admits_foreign_key_checks(project: Project, task: Task) -> None:
    """The default lives on the queryset, so no call site has to remember it."""
    spellings = [
        Task.objects.select_for_update(),
        Task.objects.filter(pk=task.pk).select_for_update(),
        Task.objects.select_for_update(of=("self",)).select_related("project"),
        Task._default_manager.select_for_update(),
        Task.committed.select_for_update(),
        project.tasks.select_for_update(),
    ]
    with transaction.atomic(), CaptureQueriesContext(connection) as ctx:
        for qs in spellings:
            list(qs)
    locks = [q["sql"] for q in ctx.captured_queries if " FOR " in q["sql"]]
    assert len(locks) == len(spellings)
    for sql in locks:
        assert sql.rsplit(" FOR ", 1)[1].startswith("NO KEY UPDATE"), sql


@pytest.mark.django_db
def test_a_caller_can_still_ask_for_the_full_lock(task: Task) -> None:
    with transaction.atomic(), CaptureQueriesContext(connection) as ctx:
        list(Task.objects.select_for_update(no_key=False).filter(pk=task.pk))
    assert ctx.captured_queries[-1]["sql"].endswith("FOR UPDATE")


@pytest.mark.django_db
def test_detaching_occurrences_locks_them_without_blocking_foreign_key_checks(
    project: Project, task: Task
) -> None:
    """The one task locker on ``_base_manager``, which the queryset default cannot reach."""
    rule = TaskRecurrenceRule.objects.create(task=task)
    Task.objects.create(
        project=project, name="Occurrence", duration=1, wbs_path="2", recurrence_rule=rule
    )
    with transaction.atomic(), CaptureQueriesContext(connection) as ctx:
        assert detach_recurrence_occurrences(project.pk, [rule.pk]) == 1
    locks = [q["sql"] for q in ctx.captured_queries if " FOR " in q["sql"]]
    assert locks
    assert all(sql.endswith("FOR NO KEY UPDATE") for sql in locks), locks
