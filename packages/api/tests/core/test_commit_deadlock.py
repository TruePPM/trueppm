"""A deadlock raised at the request's COMMIT answers the retryable 409 (#5534).

The deadlock is real. The request inserts a time entry, whose foreign key to the task is
checked at COMMIT, and holds the project row from its sync-cursor draw. The contender
locks the task ``FOR UPDATE`` and then waits for the project row. COMMIT asks for ``FOR
KEY SHARE`` on the task and closes the cycle. The contender's ``deadlock_timeout`` is set
far above the server's, so PostgreSQL always aborts the request, never the contender.
"""

from __future__ import annotations

import json
import secrets
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from asgiref.sync import async_to_sync
from django.contrib.auth import get_user_model
from django.db import OperationalError, connection, transaction
from django.http import HttpResponse
from django.test import AsyncClient, RequestFactory
from psycopg.errors import DeadlockDetected
from rest_framework.test import APIClient
from rest_framework_simplejwt.tokens import AccessToken

from tests.apps.projects.test_retro_lock_order import _hold_and_contend
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents import services as agent_services
from trueppm_api.apps.agents.models import AgentAction, AgentActionChainHead
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.idempotency.models import IdempotencyKey
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_API_FULL, ApiToken, Project, Task
from trueppm_api.apps.timetracking.models import TimeEntry
from trueppm_api.core.commit_deadlock import CommitDeadlockMiddleware
from trueppm_api.core.exception_handlers import DEADLOCK_DETAIL

pytestmark = pytest.mark.django_db(transaction=True)

BODY = {"minutes": 30}
Send = Callable[[], Any]


def _deadlock() -> OperationalError:
    try:
        raise OperationalError("deadlock detected") from DeadlockDetected("deadlock detected")
    except OperationalError as exc:
        return exc


@pytest.fixture
def user() -> Any:
    return get_user_model().objects.create_user(username="commit_owner", password="pw")


@pytest.fixture
def task(user: Any) -> Task:
    project = Project.objects.create(name="P", start_date=date(2026, 4, 1))
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    return Task.objects.create(project=project, name="Shared", duration=1, wbs_path="1")


def _url(task: Task) -> str:
    return f"/api/v1/tasks/{task.pk}/time-entries/"


def _session(user: Any, task: Task, **headers: str) -> Send:
    client = APIClient(raise_request_exception=False)
    client.force_authenticate(user=user)
    return lambda: client.post(_url(task), BODY, format="json", headers=headers)


def _asgi(user: Any, task: Task) -> Send:
    """The path production serves on: the exception crosses the async adapters."""
    client = AsyncClient(raise_request_exception=False)
    return lambda: async_to_sync(client.post)(
        _url(task),
        data=json.dumps(BODY),
        content_type="application/json",
        headers={"Authorization": f"Bearer {AccessToken.for_user(user)}"},
    )


def _token(user: Any, task: Task) -> Send:
    AgentActionChainHead.objects.get_or_create(pk=1)
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=user,
        name="ci",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
        scopes=[SCOPE_API_FULL],
    )
    client = APIClient(raise_request_exception=False)
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return lambda: client.post(_url(task), BODY, format="json")


def _lose_a_deadlock_at_commit(send: Send, task: Task) -> Any:
    """Send the request into the forced cycle and return its response."""

    def holder(gate: Callable[[], None]) -> Any:
        original = TimeEntry.save

        def gated_save(self: TimeEntry, *args: Any, **kwargs: Any) -> None:
            original(self, *args, **kwargs)
            gate()

        with patch.object(TimeEntry, "save", gated_save):
            return send()

    def contender() -> str:
        with transaction.atomic(), connection.cursor() as cur:
            cur.execute("SET LOCAL deadlock_timeout = '60s'")
            cur.execute("SET LOCAL lock_timeout = '20s'")
            cur.execute("SELECT 1 FROM projects_task WHERE id = %s FOR UPDATE", [task.pk])
            cur.execute(
                "SELECT 1 FROM projects_project WHERE id = %s FOR UPDATE", [task.project_id]
            )
        return "ok"

    results = _hold_and_contend(holder, contender)
    assert results["contender_blocked"] is True
    assert results["contender"] == "ok", results
    return results["holder"]


def _assert_conflict(response: Any) -> None:
    assert response.status_code == 409, response.content
    assert response.json() == {"detail": DEADLOCK_DETAIL, "code": "conflict"}
    assert response["Content-Type"] == "application/json"
    assert not TimeEntry.objects.exists()


@pytest.mark.parametrize("client", [_session, _asgi])
def test_a_deadlock_at_commit_is_the_retryable_409(
    user: Any, task: Task, client: Callable[[Any, Task], Send]
) -> None:
    _assert_conflict(_lose_a_deadlock_at_commit(client(user, task), task))


@pytest.mark.parametrize("settled", [True, False], ids=["in-the-append", "at-commit"])
def test_a_token_write_lost_to_a_deadlock_leaves_no_audit_row(
    user: Any, task: Task, settled: bool
) -> None:
    """The audit middleware holds the real transaction, so its COMMIT is the one that fails.

    It normally runs the deferred checks just before the audit row is appended, so the
    deadlock lands there, still outside the view. With that step off it lands on COMMIT,
    after the success row was written: the row must go with the write.
    """
    send = _token(user, task)
    if settled:
        response = _lose_a_deadlock_at_commit(send, task)
    else:
        with patch.object(agent_services, "settle_deferred_constraints", lambda: None):
            response = _lose_a_deadlock_at_commit(send, task)
    _assert_conflict(response)
    assert not AgentAction.objects.exists()


def test_a_retry_with_the_same_idempotency_key_runs_the_write(user: Any, task: Task) -> None:
    """The stored success rolled back with the write, and the 409 is never stored."""
    send = _session(user, task, **{"Idempotency-Key": "retry-me"})
    _assert_conflict(_lose_a_deadlock_at_commit(send, task))
    assert not IdempotencyKey.objects.exists()

    retried = send()
    assert retried.status_code == 201, retried.content
    assert "Idempotent-Replay" not in retried
    assert TimeEntry.objects.count() == 1


def test_a_deadlock_after_the_view_handler_but_before_commit_is_a_409(
    user: Any, task: Task
) -> None:
    """DRF runs ``finalize_response`` outside its own exception handling."""
    send = _session(user, task, **{"Idempotency-Key": "k"})
    with patch.object(IdempotencyMixin, "_storable_body", side_effect=_deadlock()):
        _assert_conflict(send())


def _after_save(action: Callable[[TimeEntry], None]) -> Any:
    original = TimeEntry.save

    def save(self: TimeEntry, *args: Any, **kwargs: Any) -> None:
        original(self, *args, **kwargs)
        action(self)

    return patch.object(TimeEntry, "save", save)


@pytest.mark.parametrize("client", [_session, _asgi, _token])
def test_a_deadlock_in_an_after_commit_callback_is_not_reported_as_unsaved(
    user: Any, task: Task, client: Callable[[Any, Task], Send]
) -> None:
    """The write is saved by then, so "nothing was saved; retry it" would duplicate it."""

    def fail() -> None:
        raise _deadlock()

    send = client(user, task)
    with _after_save(lambda _entry: transaction.on_commit(fail)):
        response = send()
    assert response.status_code == 500
    assert TimeEntry.objects.count() == 1


@pytest.mark.parametrize("client", [_session, _token])
def test_any_other_database_error_at_commit_is_still_a_500(
    user: Any, task: Task, client: Callable[[Any, Task], Send]
) -> None:
    def orphan(entry: TimeEntry) -> None:
        # A foreign key to no row fails only when the deferred check runs.
        TimeEntry.objects.filter(pk=entry.pk).update(user_id=2_000_000_000)

    send = client(user, task)
    with _after_save(orphan):
        response = send()
    assert response.status_code == 500
    assert not TimeEntry.objects.exists()
    assert not AgentAction.objects.exists()


def test_a_page_outside_the_api_keeps_its_own_error_handling() -> None:
    middleware = CommitDeadlockMiddleware(lambda _request: HttpResponse())
    factory = RequestFactory()
    for path, answered in (("/admin/", False), ("/api/v1/tasks/", True)):
        request = factory.post(path)
        request.resolver_match = None
        assert (middleware.process_exception(request, _deadlock()) is not None) is answered


def test_a_view_that_opted_out_of_the_request_transaction_is_not_mapped() -> None:
    """It commits as it goes, so "nothing was saved" may be false."""

    @transaction.non_atomic_requests
    def view(_request: Any) -> HttpResponse:
        return HttpResponse()

    class Match:
        func = staticmethod(view)

    request = RequestFactory().post("/api/v1/x/")
    request.resolver_match = Match()  # type: ignore[assignment]
    middleware = CommitDeadlockMiddleware(view)
    assert middleware.process_exception(request, _deadlock()) is None
