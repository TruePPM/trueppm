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

That default covers locks taken on a task queryset. A lock on another model whose queryset
joins the task used to lock it plain ``FOR UPDATE`` as well (a running timer, a sprint
scope change), and those paths are raced here too; ``test_task_lock_joins.py`` refuses any
new one.

Each race is forced: the child write takes the project row and does not commit until the
task locker is observably waiting on it.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from datetime import date
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import OperationalError, connection, models, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from tests.apps.projects.test_retro_lock_order import _hold_and_contend
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.integrations.models import TaskLink
from trueppm_api.apps.projects import services as project_services
from trueppm_api.apps.projects.inbound_sync import upsert_inbound_task
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    InboundTaskLink,
    Project,
    ProjectApiToken,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    TaskQuerySet,
    TaskRecurrenceRule,
    TaskRelation,
    TaskSuggestedAssignee,
    bulk_soft_delete_tasks,
    cascade_task_synced_children_restore,
    restore_task_synced_children_by_id,
)
from trueppm_api.apps.projects.structural_operation_services import _restore_dependencies
from trueppm_api.apps.sync.sequence import OWNER_RESOLVERS
from trueppm_api.apps.sync.tasks import detach_recurrence_occurrences
from trueppm_api.apps.timetracking import services as timer_services
from trueppm_api.apps.timetracking.models import ActiveTimer, TimeEntry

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
    """A time-entry request, paused after its save and before its transaction commits.

    Only this thread's save is paused: a contender that writes a time entry of its own
    (stopping a timer) runs under the same patch, and must not wait at the gate.
    """

    def holder(gate: Gate) -> int:
        _bound_lock_waits()
        original = TimeEntry.save
        holder_thread = threading.get_ident()

        def gated_save(self: TimeEntry, *args: Any, **kwargs: Any) -> None:
            original(self, *args, **kwargs)
            if threading.get_ident() == holder_thread:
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


def _running_timer(user: Any, project: Project, task: Task) -> Any:
    other = get_user_model().objects.create_user(username="timer_owner", password="pw")
    ProjectMembership.objects.create(project=project, user=other, role=Role.MEMBER)
    ActiveTimer.objects.create(user=other, task=task, started_at=timezone.now())
    return other


def _stop_timer(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    owner = _running_timer(user, project, task)
    return lambda: timer_services.stop_timer(user=owner)


def _start_timer(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    """A second start, which finalizes the timer already running on ``task``."""
    owner = _running_timer(user, project, task)
    return lambda: timer_services.start_timer(user=owner, task=task)


def _pending_injection(project: Project, task: Task) -> SprintScopeChange:
    sprint, _ = Sprint.objects.get_or_create(
        project=project,
        name="Active",
        defaults={
            "start_date": date(2026, 4, 1),
            "finish_date": date(2026, 4, 14),
            "state": SprintState.ACTIVE,
        },
    )
    Task.objects.filter(pk=task.pk).update(sprint=sprint, sprint_pending=True)
    return SprintScopeChange.objects.create(
        sprint=sprint, task=task, subtask_name=task.name, status=ScopeChangeStatus.PENDING
    )


def _accept_scope(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    row = _pending_injection(project, task)
    return lambda: project_services.accept_scope_change(row, user)


def _reject_scope(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    row = _pending_injection(project, task)
    return lambda: project_services.reject_scope_change(row, user)


def _delete_pending_task(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    """The delete path's scope step, which closes the injection, then a cursor draw."""
    row = _pending_injection(project, task)

    def contender() -> None:
        project_services._revert_pending_injections(task, row.sprint)
        Task.objects.get(pk=task.pk).save()

    return contender


def _inbound_push(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    token = ProjectApiToken.objects.create(
        project=project, name="sync", token_prefix="abcd1234", token_hash="x" * 64, created_by=user
    )
    InboundTaskLink.objects.create(project=project, task=task, source="jira", external_id="X-1")
    payload = {"source": "jira", "external_id": "X-1", "name": "Pushed"}
    return lambda: upsert_inbound_task(
        project=project, token=token, payload=payload, source_ip=None
    )


def _tombstoned_relation(project: Project, task: Task) -> tuple[Task, TaskRelation]:
    other = Task.objects.create(project=project, name="Restored", duration=1, wbs_path="2")
    relation = TaskRelation.objects.create(source=other, target=task)
    relation.soft_delete()
    return other, relation


def _restore_relations(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    other, _ = _tombstoned_relation(project, task)
    return lambda: cascade_task_synced_children_restore([other.pk], project.pk)


def _restore_relation_by_id(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    _, relation = _tombstoned_relation(project, task)
    ids = {TaskRelation._meta.label: [str(relation.pk)]}
    return lambda: restore_task_synced_children_by_id(ids, project.pk)


def _bulk_delete_successor(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    """Deletes another task whose edge from ``task`` goes with it; ``task`` survives."""
    victim = Task.objects.create(project=project, name="Victim", duration=1, wbs_path="2")
    Dependency.objects.create(predecessor=task, successor=victim)
    return lambda: bulk_soft_delete_tasks([victim])


def _undo_restores_edge(user: Any, project: Project, task: Task) -> Callable[[], Any]:
    other = Task.objects.create(project=project, name="Successor", duration=1, wbs_path="2")
    edge = Dependency.objects.create(predecessor=task, successor=other)
    edge.soft_delete()
    operation = SimpleNamespace(removed_dependency_ids=[edge.pk], project_id=project.pk)
    return lambda: _restore_dependencies(operation, Task, Dependency)


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(
    "contending",
    [
        _stop_timer,
        _start_timer,
        _accept_scope,
        _reject_scope,
        _delete_pending_task,
        _inbound_push,
        _restore_relations,
        _restore_relation_by_id,
        _bulk_delete_successor,
        _undo_restores_edge,
    ],
    ids=lambda f: f.__name__.lstrip("_"),
)
def test_a_lock_on_a_row_that_joins_the_task_does_not_deadlock(
    user: Any, project: Project, task: Task, contending: Callable[..., Callable[[], Any]]
) -> None:
    """Each of these locks a row of its own whose query joins the task, then the project."""
    entry = _entry(user, task)
    act = contending(user, project, task)

    def contender() -> str:
        _bound_lock_waits()
        with transaction.atomic():
            act()
        return "ok"

    results = _hold_and_contend(
        _time_entry_request(user, "delete", f"/api/v1/me/time-entries/{entry.pk}/"), contender
    )
    assert results == {"contender_blocked": True, "holder": 204, "contender": "ok"}


@pytest.mark.django_db(transaction=True)
def test_a_bulk_scope_decision_and_an_edit_of_one_of_its_tasks_do_not_deadlock(
    user: Any, project: Project, task: Task
) -> None:
    """The batch locks every task before its first decision takes the project row."""
    older = _pending_injection(project, task)
    other = Task.objects.create(project=project, name="Decided first", duration=1, wbs_path="2")
    newer = _pending_injection(project, other)

    def holder(gate: Gate) -> str:
        _bound_lock_waits()
        with transaction.atomic():
            edited = Task.objects.select_for_update().get(pk=task.pk)
            gate()
            edited.name = "Edited"
            edited.save(update_fields=["name"])
        return "ok"

    def contender() -> list[Any]:
        _bound_lock_waits()
        failed: list[dict[str, str]] = []
        with transaction.atomic():
            done = project_services.decide_scope_change_batch(
                sprint=older.sprint, by=user, accept=True, failed=failed
            )
        assert failed == []
        return [row.pk for row in done]

    results = _hold_and_contend(holder, contender)
    assert results == {
        "contender_blocked": True,
        "holder": "ok",
        "contender": [newer.pk, older.pk],
    }
    assert not Task.objects.filter(project=project, sprint_pending=True).exists()


@pytest.mark.django_db
def test_every_task_queryset_locks_tasks_for_no_key_update(project: Project, task: Task) -> None:
    """The default lives on the queryset, so a caller locking tasks need not remember it."""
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
    """This locker uses ``_base_manager``, which skips the queryset default."""
    rule = TaskRecurrenceRule.objects.create(task=task)
    Task.objects.create(
        project=project, name="Occurrence", duration=1, wbs_path="2", recurrence_rule=rule
    )
    with transaction.atomic(), CaptureQueriesContext(connection) as ctx:
        assert detach_recurrence_occurrences(project.pk, [rule.pk]) == 1
    locks = [q["sql"] for q in ctx.captured_queries if " FOR " in q["sql"]]
    assert locks
    assert all(sql.endswith("FOR NO KEY UPDATE") for sql in locks), locks
