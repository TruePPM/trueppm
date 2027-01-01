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

A third lock comes after both: writing a webhook delivery locks the webhook row until
commit. So the order is task rows, then the project, then webhooks, and the last section
races the deletes that announce more than one event.

Each race is forced: the child write takes the project row and does not commit until the
task locker is observably waiting on it.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager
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
from trueppm_api.apps.projects import models as project_models
from trueppm_api.apps.projects import services as project_services
from trueppm_api.apps.projects import views as project_views
from trueppm_api.apps.projects.inbound_sync import upsert_inbound_task
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    InboundTaskLink,
    Project,
    ProjectApiToken,
    ProjectTemplate,
    ScopeChangeKind,
    ScopeChangeStatus,
    Sprint,
    SprintCloseRequest,
    SprintScopeChange,
    SprintState,
    Task,
    TaskQuerySet,
    TaskRecurrenceRule,
    TaskRelation,
    TaskSuggestedAssignee,
    TemplateApplication,
    TemplateApplicationStatus,
    bulk_soft_delete_tasks,
    cascade_task_synced_children_restore,
    restore_task_synced_children_by_id,
)
from trueppm_api.apps.projects.structural_operation_services import _restore_dependencies
from trueppm_api.apps.projects.task_batch_services import record_paste_many_operation
from trueppm_api.apps.projects.tasks import close_sprint
from trueppm_api.apps.sync.sequence import OWNER_RESOLVERS
from trueppm_api.apps.sync.tasks import detach_recurrence_occurrences
from trueppm_api.apps.timetracking import services as timer_services
from trueppm_api.apps.timetracking.models import ActiveTimer, TimeEntry
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery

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


# --------------------------------------------------------------------------- #
# A scope decision against its task leaving the sprint, and against the close
# --------------------------------------------------------------------------- #
#
# A decision locks the sprint, then the task, then its row, and its first save takes the
# project. A task leaving the sprint holds the task and the project when it reaches the
# sprint it left, to re-serve it to the delta pull: that step must not wait for the sprint
# (``restamp_rows`` skips a held row and stamps it after commit), or the two form a cycle.
# The close locks the sprint first as well, and writes the tasks and the rows after it.


def _pending_slip(project: Project, task: Task) -> SprintScopeChange:
    """A committed task in the ACTIVE sprint with an undecided date slip on it."""
    row = _pending_injection(project, task)
    start = row.sprint.start_date
    Task.objects.filter(pk=task.pk).update(sprint_pending=False, planned_start=start, duration=3)
    SprintScopeChange.objects.filter(pk=row.pk).update(
        kind=ScopeChangeKind.SLIP,
        proposed_start=start,
        proposed_finish=date(2026, 4, 10),
        proposed_duration=8,
        base_start=start,
        base_duration=3,
    )
    return row


def _answer(resp: Any) -> str:
    """The status of a response, marked when it is the retryable deadlock refusal."""
    refused = "deadlock" in str(getattr(resp, "data", "")).lower()
    return f"{resp.status_code}{' deadlock' if refused else ''}"


def _deadlocks() -> int:
    """How many deadlocks PostgreSQL has broken in this database.

    A request can lose one and still answer normally (a bulk row retried in its
    savepoint, a close the drain re-queues), so the answers alone do not prove there
    was none. A backend reports the count when it exits, hence the short wait.
    """
    time.sleep(0.3)
    with connection.cursor() as cur:
        cur.execute("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        return int(cur.fetchone()[0])


@contextmanager
def _gated(
    gate: Gate, *, before: tuple[str, ...] = (), saved: Task | None = None
) -> Iterator[None]:
    """Pause this thread once: before a service in ``before``, or after it saves ``saved``."""
    me = threading.get_ident()
    fired: list[bool] = []

    def once() -> None:
        if threading.get_ident() == me and not fired:
            fired.append(True)
            gate()

    def pausing(original: Callable[..., Any]) -> Callable[..., Any]:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            once()
            return original(*args, **kwargs)

        return wrapper

    with ExitStack() as stack:
        for name in before:
            paused = pausing(getattr(project_services, name))
            stack.enter_context(patch.object(project_services, name, paused))
        if saved is not None:
            original_save = Task.save

            def gated_save(self: Task, *args: Any, **kwargs: Any) -> None:
                original_save(self, *args, **kwargs)
                if self.pk == saved.pk:
                    once()

            stack.enter_context(patch.object(Task, "save", gated_save))
        yield


def _accept_one(user: Any, row: SprintScopeChange) -> Callable[[], str]:
    url = f"/api/v1/scope-changes/{row.pk}/accept/"
    return lambda: _answer(_client(user).post(url, {"reason": "Agreed."}, format="json"))


def _reject_one(user: Any, row: SprintScopeChange) -> Callable[[], str]:
    url = f"/api/v1/scope-changes/{row.pk}/reject/"
    return lambda: _answer(_client(user).post(url, {"reason": "Not now."}, format="json"))


def _accept_batch(user: Any, row: SprintScopeChange) -> Callable[[], str]:
    url = f"/api/v1/sprints/{row.sprint_id}/scope-changes/accept/"
    return lambda: _answer(_client(user).post(url, {"reason": "Agreed."}, format="json"))


def _unassign(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    url = f"/api/v1/tasks/{row.task_id}/"
    return lambda: _answer(_client(user).patch(url, {"sprint": None}, format="json"))


def _move_to_another_sprint(
    user: Any, project: Project, row: SprintScopeChange
) -> Callable[[], str]:
    other = Sprint.objects.create(
        project=project,
        name="Next",
        start_date=date(2026, 4, 15),
        finish_date=date(2026, 4, 28),
        state=SprintState.PLANNED,
    )
    url = f"/api/v1/tasks/{row.task_id}/"
    return lambda: _answer(_client(user).patch(url, {"sprint": str(other.pk)}, format="json"))


def _bulk_unassign(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    body = {"operations": [{"op": "update", "id": str(row.task_id), "data": {"sprint": None}}]}
    url = f"/api/v1/projects/{project.pk}/tasks/bulk/"
    return lambda: _answer(_client(user).post(url, body, format="json"))


def _sync_upload_unassign(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    version = Task.objects.get(pk=row.task_id).server_version
    updated = [{"id": str(row.task_id), "server_version": version, "sprint": None}]
    body = {
        "client_batch_id": "5a1c7b1e-0b7e-4d57-9a54-0d2a7f1f5520",
        "changes": {"tasks": {"created": [], "updated": updated, "deleted": []}},
    }
    url = f"/api/v1/projects/{project.pk}/sync/"
    return lambda: _answer(_client(user).post(url, body, format="json"))


def _delete_task(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    return lambda: _answer(_client(user).delete(f"/api/v1/tasks/{row.task_id}/"))


def _close_the_sprint(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    request = SprintCloseRequest.objects.create(sprint=row.sprint, requested_by=user)

    def act() -> str:
        close_sprint.run(str(request.pk))
        request.refresh_from_db()
        return f"close {request.status}"

    return act


#: What each side may answer. A decision that arrives after its task left finds the
#: row closed or stale (``409``), and one for a deleted task finds nothing (``404``).
_SETTLED = {"200", "204", "207", "404", "409", "close completed"}


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("decision_first", [False, True], ids=["task_first", "decision_first"])
@pytest.mark.parametrize(
    "decide", [_accept_one, _reject_one, _accept_batch], ids=lambda f: f.__name__.lstrip("_")
)
@pytest.mark.parametrize(
    ("pending", "leave"),
    [
        (_pending_slip, _unassign),
        (_pending_slip, _move_to_another_sprint),
        (_pending_slip, _bulk_unassign),
        (_pending_slip, _sync_upload_unassign),
        (_pending_slip, _delete_task),
        (_pending_slip, _close_the_sprint),
        # A task still pending acceptance cannot be unassigned or moved by an update (the
        # serializer refuses it before any lock, ADR-0102); it can be deleted or closed over.
        (_pending_injection, _delete_task),
        (_pending_injection, _close_the_sprint),
    ],
    ids=lambda f: f.__name__.lstrip("_"),
)
def test_a_scope_decision_and_its_task_leaving_the_sprint_do_not_deadlock(
    user: Any,
    project: Project,
    task: Task,
    pending: Callable[..., SprintScopeChange],
    decide: Callable[..., Callable[[], str]],
    leave: Callable[..., Callable[[], str]],
    decision_first: bool,
) -> None:
    """Whichever of the two holds its first locks, the other waits and both finish.

    ``task_first``: the task has been written (task and project held, or the sprint for
    the close) before the decision starts. ``decision_first``: the decision holds its
    locks before the other request starts.
    """
    row = pending(project, task)
    decision, leaving = decide(user, row), leave(user, project, row)
    before = _deadlocks()

    def holder(gate: Gate) -> str:
        _bound_lock_waits()
        if decision_first:
            with _gated(gate, before=("_stamp_decision", "_slip_stale_reason")):
                return decision()
        if leave is _close_the_sprint:
            with _gated(gate, before=("snapshot_completed_metrics",)):
                return leaving()
        with _gated(gate, saved=task):
            return leaving()

    def contender() -> str:
        _bound_lock_waits()
        return leaving() if decision_first else decision()

    results = _hold_and_contend(holder, contender)
    print(f"RACE {results} deadlocks={_deadlocks() - before}")
    assert results["contender_blocked"] is True
    assert results["holder"] in _SETTLED, results
    assert results["contender"] in _SETTLED, results
    assert _deadlocks() == before


# --------------------------------------------------------------------------- #
# Webhook rows are locked last, after the tasks and the project
# --------------------------------------------------------------------------- #
#
# Writing a delivery locks its webhook row until commit. Deleting a committed sprint task
# announces ``sprint.scope_changed`` before it draws the project's cursor, and every other
# delete announces itself after. ``collect_webhooks`` holds both until the last write.


def _webhook(user: Any, project: Project, *events: str) -> Webhook:
    return Webhook.objects.create(
        project=project,
        url="https://hooks.example.com/t",
        events=list(events),
        secret="s",
        created_by=user,
    )


def _sent(event: str) -> list[str]:
    return [
        str(payload.get("id"))
        for payload in WebhookDelivery.objects.filter(event_type=event)
        .order_by("sequence_number")
        .values_list("payload", flat=True)
    ]


def _bulk_delete(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    body = {"operations": [{"op": "delete", "id": str(row.task_id)}]}
    url = f"/api/v1/projects/{project.pk}/tasks/bulk/"
    return lambda: _answer(_client(user).post(url, body, format="json"))


def _sync_upload_delete(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    body = {
        "client_batch_id": "5a1c7b1e-0b7e-4d57-9a54-0d2a7f1f1779",
        "changes": {"tasks": {"created": [], "updated": [], "deleted": [str(row.task_id)]}},
    }
    url = f"/api/v1/projects/{project.pk}/sync/"
    return lambda: _answer(_client(user).post(url, body, format="json"))


def _undo_paste(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    operation = record_paste_many_operation(project, user, [row.task_id])
    assert operation is not None
    url = f"/api/v1/paste-many-operations/{operation.pk}/undo/"
    return lambda: _answer(_client(user).post(url))


def _delete_untouched(user: Any, project: Project, row: SprintScopeChange) -> Callable[[], str]:
    Task.objects.filter(pk=row.task_id).update(
        source_kind="template", seeded_at=timezone.now(), edited_at=None
    )
    body = {"project": str(project.pk)}
    url = "/api/v1/tasks/delete-untouched-seeded/"
    return lambda: _answer(_client(user).post(url, body, format="json"))


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(
    "leave",
    [_delete_task, _bulk_delete, _sync_upload_delete, _undo_paste, _delete_untouched],
    ids=lambda f: f.__name__.lstrip("_"),
)
def test_a_delete_out_of_a_sprint_and_another_delete_do_not_deadlock(
    user: Any, project: Project, task: Task, leave: Callable[..., Callable[[], str]]
) -> None:
    """The plain delete holds the project and wants the webhook while the other starts."""
    other = Task.objects.create(project=project, name="Plain", duration=1, wbs_path="2")
    row = _pending_injection(project, task)
    SprintScopeChange.objects.filter(pk=row.pk).update(status=ScopeChangeStatus.ACCEPTED)
    Task.objects.filter(pk=task.pk).update(sprint_pending=False)
    leaving = leave(user, project, row)
    _webhook(user, project, "task.deleted", "sprint.scope_changed")
    before = _deadlocks()

    def holder(gate: Gate) -> str:
        _bound_lock_waits()
        announce = project_views._announce_deleted_tasks
        me = threading.get_ident()

        def gated(*args: Any) -> None:
            if threading.get_ident() == me:
                gate()
            announce(*args)

        with patch.object(project_views, "_announce_deleted_tasks", gated):
            return _answer(_client(user).delete(f"/api/v1/tasks/{other.pk}/"))

    def contender() -> str:
        _bound_lock_waits()
        return leaving()

    results = _hold_and_contend(holder, contender)
    answer = "207" if leave is _bulk_delete else "200"
    assert results == {"contender_blocked": True, "holder": "200", "contender": answer}
    assert _deadlocks() == before
    assert not Task.objects.filter(pk__in=[task.pk, other.pk], is_deleted=False).exists()
    assert sorted(_sent("task.deleted")) == sorted([str(task.pk), str(other.pk)])
    assert len(_sent("sprint.scope_changed")) == 1


@pytest.mark.django_db(transaction=True)
def test_two_undos_of_one_template_delete_and_announce_once(
    user: Any, project: Project, task: Task
) -> None:
    """Both pass the view's status check; the second waits and repeats the first's answer."""
    Task.objects.filter(pk=task.pk).update(edited_at=None)
    application = TemplateApplication.objects.create(
        template=ProjectTemplate.objects.create(name="T", structure={}),
        project=project,
        applied_by=user,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=[task.pk],
    )
    _webhook(user, project, "task.deleted", "schedule.change_undone")
    url = f"/api/v1/template-applications/{application.pk}/undo/"

    def undo() -> tuple[int, Any]:
        _bound_lock_waits()
        resp = _client(user).post(url)
        return resp.status_code, resp.json().get("undo")

    def holder(gate: Gate) -> tuple[int, Any]:
        delete = project_models.bulk_soft_delete_tasks
        me = threading.get_ident()

        def gated(tasks: Any) -> int:
            if threading.get_ident() == me:
                gate()
            return delete(tasks)

        with patch.object(project_models, "bulk_soft_delete_tasks", gated):
            return undo()

    results = _hold_and_contend(holder, undo)
    once = (200, {"deleted": 1, "kept": 0})
    assert results == {"contender_blocked": True, "holder": once, "contender": once}
    assert _sent("task.deleted") == [str(task.pk)]
    assert len(_sent("schedule.change_undone")) == 1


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
