"""Deliveries written inside the transaction that made the change.

Two properties. A database error while writing one aborts the caller's transaction, so it
must reach the caller: swallowed, the COMMIT becomes a silent ROLLBACK, the on-commit
hooks run, and a delete that never happened is answered 200 and broadcast. And the webhook
rows are locked together, after everything else the transaction writes.

The errors here are real ones raised by PostgreSQL, because only those abort the
transaction.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from rest_framework.test import APIClient

from tests.apps.projects.test_retro_lock_order import _hold_and_contend
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import retro_services
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.task_batch_services import record_paste_many_operation
from trueppm_api.apps.webhooks import dispatch
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery

pytestmark = pytest.mark.django_db(transaction=True)

DEADLOCK = "40P01"
CANCELED = "57014"
ALLOCATE = "trueppm_api.apps.webhooks.models._next_delivery_sequence"


def _database_error(sqlstate: str) -> None:
    with connection.cursor() as cur:
        cur.execute(f"DO $$ BEGIN RAISE EXCEPTION 'forced' USING ERRCODE = '{sqlstate}'; END $$")


@pytest.fixture
def user() -> Any:
    return get_user_model().objects.create_user(username="hook_owner", password="pw")


@pytest.fixture
def project(user: Any) -> Project:
    p = Project.objects.create(
        name="P", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=p, user=user, role=Role.OWNER)
    return p


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="Kept", duration=1, wbs_path="1")


def _hooks(user: Any, project: Project, *subscriptions: list[str]) -> list[Webhook]:
    """One webhook per list of events, returned in the order their rows are locked."""
    hooks = [
        Webhook.objects.create(
            project=project,
            url=f"https://h{i}.example.com/t",
            events=[],
            secret="s",
            created_by=user,
        )
        for i in range(len(subscriptions))
    ]
    hooks.sort(key=lambda h: str(h.pk))
    for hook, events in zip(hooks, subscriptions, strict=True):
        hook.events = events
        hook.save()
    return hooks


def _client(user: Any) -> APIClient:
    client = APIClient(raise_request_exception=False)
    client.force_authenticate(user=user)
    return client


def _delete(user: Any, task: Task) -> Callable[[], Any]:
    return lambda: _client(user).delete(f"/api/v1/tasks/{task.pk}/")


def _bulk(user: Any, task: Task) -> Callable[[], Any]:
    url = f"/api/v1/projects/{task.project_id}/tasks/bulk/"
    body = {"operations": [{"op": "delete", "id": str(task.pk)}]}
    return lambda: _client(user).post(url, body, format="json")


def _sync(user: Any, task: Task) -> Callable[[], Any]:
    url = f"/api/v1/projects/{task.project_id}/sync/"
    body = {
        "client_batch_id": "5a1c7b1e-0b7e-4d57-9a54-0d2a7f1f5151",
        "changes": {"tasks": {"created": [], "updated": [], "deleted": [str(task.pk)]}},
    }
    return lambda: _client(user).post(url, body, format="json")


def _restore(user: Any, task: Task) -> Callable[[], Any]:
    token = _client(user).delete(f"/api/v1/tasks/{task.pk}/").json()["undo_token"]
    body = {"undo_token": token}
    return lambda: _client(user).post("/api/v1/tasks/restore/", body, format="json")


def _undo_paste(user: Any, task: Task) -> Callable[[], Any]:
    operation = record_paste_many_operation(task.project, user, [task.pk])
    assert operation is not None
    return lambda: _client(user).post(f"/api/v1/paste-many-operations/{operation.pk}/undo/")


SURFACES = [_delete, _bulk, _sync, _restore, _undo_paste]


@pytest.mark.parametrize("fails_at", [1, 2], ids=["first_webhook", "second_webhook"])
@pytest.mark.parametrize("surface", SURFACES, ids=lambda f: f.__name__.lstrip("_"))
def test_a_deadlock_on_a_webhook_refuses_the_write_instead_of_losing_it(
    user: Any,
    project: Project,
    task: Task,
    surface: Callable[..., Callable[[], Any]],
    fails_at: int,
) -> None:
    from trueppm_api.apps.webhooks.models import _next_delivery_sequence

    act = surface(user, task)
    events = ["task.deleted", "task.restored", "schedule.change_undone"]
    _hooks(user, project, events, events)
    task.refresh_from_db()
    was_deleted = task.is_deleted
    calls: list[Any] = []

    def allocate(webhook_id: Any, **kwargs: Any) -> int:
        calls.append(webhook_id)
        if len(calls) == fails_at:
            _database_error(DEADLOCK)
        return _next_delivery_sequence(webhook_id, **kwargs)

    with (
        patch(ALLOCATE, allocate),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
    ):
        resp = act()

    assert len(calls) == fails_at
    assert (resp.status_code, resp.json()["code"]) == (409, "conflict"), resp.content
    assert "undo_token" not in resp.json()
    task.refresh_from_db()
    assert task.is_deleted is was_deleted
    broadcast.assert_not_called()
    assert WebhookDelivery.objects.count() == 0
    # Nothing stands in the way of the retry the answer asks for.
    assert act().status_code == (207 if surface is _bulk else 200)
    task.refresh_from_db()
    assert task.is_deleted is not was_deleted


def test_another_database_error_is_not_answered_as_saved(
    user: Any, project: Project, task: Task
) -> None:
    _hooks(user, project, ["task.deleted"])
    with patch(ALLOCATE, lambda *_a, **_k: _database_error(CANCELED)):
        resp = _delete(user, task)()
    assert resp.status_code == 500
    task.refresh_from_db()
    assert task.is_deleted is False


def test_a_webhook_that_cannot_be_rendered_costs_only_itself(
    user: Any, project: Project, task: Task
) -> None:
    bad, good = _hooks(user, project, ["task.deleted"], ["task.deleted"])
    render = dispatch.build_delivery_body

    def build(webhook: Any, *args: Any) -> dict[str, Any]:
        if webhook.pk == bad.pk:
            raise ValueError("unrenderable")
        return render(webhook, *args)

    with patch.object(dispatch, "build_delivery_body", build):
        assert _delete(user, task)().status_code == 200
    task.refresh_from_db()
    assert task.is_deleted is True
    assert [d.webhook_id for d in WebhookDelivery.objects.all()] == [good.pk]


def test_a_database_error_in_a_delete_receiver_refuses_the_delete(
    user: Any, project: Project, task: Task
) -> None:
    """The receivers log and carry on, which is safe only while the transaction is alive."""
    with (
        patch.object(
            retro_services, "reset_promoted_task_on_delete", lambda _pk: _database_error(DEADLOCK)
        ),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
    ):
        resp = _delete(user, task)()
    assert (resp.status_code, resp.json()["code"]) == (409, "conflict")
    broadcast.assert_not_called()
    task.refresh_from_db()
    assert task.is_deleted is False


def test_a_python_error_in_a_delete_receiver_still_lets_the_delete_through(
    user: Any, project: Project, task: Task
) -> None:
    with patch.object(
        retro_services, "reset_promoted_task_on_delete", side_effect=ValueError("bug")
    ):
        assert _delete(user, task)().status_code == 200
    task.refresh_from_db()
    assert task.is_deleted is True


def test_a_bulk_row_that_was_rolled_back_announces_nothing(
    user: Any, project: Project, task: Task
) -> None:
    """Its scope change was announced before the write that failed."""
    sprint = Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.ACTIVE,
    )
    gone = Task.objects.create(project=project, name="Gone", duration=1, wbs_path="2")
    Task.objects.filter(project=project).update(sprint=sprint, sprint_pending=False)
    _hooks(user, project, ["task.deleted", "sprint.scope_changed"])
    soft_delete = Task.soft_delete

    def failing(self: Task) -> None:
        if self.pk == task.pk:
            _database_error("23505")
        soft_delete(self)

    url = f"/api/v1/projects/{project.pk}/tasks/bulk/"
    body = {"operations": [{"op": "delete", "id": str(t.pk)} for t in (task, gone)]}
    with patch.object(Task, "soft_delete", failing):
        resp = _client(user).post(url, body, format="json")
    assert [r["id"] for r in resp.json()["rejected"]] == [str(task.pk)], resp.content
    assert SprintScopeChange.objects.get().task_id == gone.pk
    sent = WebhookDelivery.objects.order_by("sequence_number")
    assert [(d.event_type, d.payload.get("task") or d.payload["id"]) for d in sent] == [
        ("sprint.scope_changed", str(gone.pk)),
        ("task.deleted", str(gone.pk)),
    ]


def test_one_block_takes_its_webhooks_in_one_order(user: Any, project: Project) -> None:
    """Two events for two webhooks, announced in opposite orders by two transactions."""
    _hooks(user, project, ["task.deleted"], ["task.restored"])
    orders = {"holder": ["task.restored", "task.deleted"]}
    orders["contender"] = orders["holder"][::-1]
    write = dispatch._create_and_enqueue

    def act(name: str, gate: Callable[[], None] | None = None) -> str:
        with connection.cursor() as cur:
            cur.execute("SET lock_timeout = '20s'")
        with transaction.atomic(), dispatch.collect_webhooks():
            for event in orders[name]:
                dispatch.dispatch_webhooks(
                    str(project.pk), event, {"id": name, "gate": bool(gate)}, enqueue_on_commit=True
                )
        return "ok"

    def holder(gate: Callable[[], None]) -> str:
        fired: list[bool] = []

        def paused(webhooks: Any, event: str, payloads: Any, *args: Any, **kwargs: Any) -> None:
            write(webhooks, event, payloads, *args, **kwargs)
            if payloads[0]["gate"] and not fired:
                fired.append(True)
                gate()

        with patch.object(dispatch, "_create_and_enqueue", paused):
            return act("holder", gate)

    results = _hold_and_contend(holder, lambda: act("contender"))
    assert results == {"contender_blocked": True, "holder": "ok", "contender": "ok"}
    assert WebhookDelivery.objects.count() == 4


def test_events_held_by_a_block_that_raises_are_dropped(user: Any, project: Project) -> None:
    _hooks(user, project, ["task.deleted"])

    def send(pk: str) -> None:
        dispatch.dispatch_webhooks(
            str(project.pk), "task.deleted", {"id": pk}, enqueue_on_commit=True
        )

    with transaction.atomic(), dispatch.collect_webhooks():
        send("kept")
        with pytest.raises(ValueError), dispatch.collect_webhooks():
            send("dropped")
            raise ValueError
        assert WebhookDelivery.objects.count() == 0
    assert [d.payload["id"] for d in WebhookDelivery.objects.all()] == ["kept"]
    with pytest.raises(ValueError), transaction.atomic(), dispatch.collect_webhooks():
        send("dropped")
        raise ValueError
    assert WebhookDelivery.objects.count() == 1
