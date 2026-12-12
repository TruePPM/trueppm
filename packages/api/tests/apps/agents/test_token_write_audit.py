"""Every successful token-authenticated write leaves exactly one chain row (#4193).

The acceptance test the issue asked for first is
``test_token_bulk_write_records_one_agent_action``: one token ``POST
/projects/{id}/tasks/bulk/`` and an ``AgentAction`` row for it. On ``main`` before
#4193 it found zero rows.

Most of these run at savepoint depth, which is enough for the properties they pin: the
choke point's outer ``atomic`` is a savepoint inside the test transaction, so "the
write rolls back with a row it could not get" is observable without a real commit. The
two ``transaction=True`` tests at the bottom cover what only a real ``COMMIT`` shows:
a deferred foreign key is checked there, and a committed write must have committed its
row.
"""

from __future__ import annotations

import secrets
import threading
import time
import uuid
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.urls import get_resolver
from rest_framework.request import Request
from rest_framework.test import APIClient, APIRequestFactory
from rest_framework_simplejwt.tokens import AccessToken

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents import control
from trueppm_api.apps.agents.models import (
    AgentAction,
    AgentActionChainHead,
    AgentActionVerdict,
    AgentActorKind,
)
from trueppm_api.apps.agents.services import record_agent_action, verify_chain
from trueppm_api.apps.agents.write_audit import (
    MAX_SUMMARY_IDS,
    _affected_ids,
    _summary,
    mark_request_audited,
    needs_token_write_row,
)
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Project,
    Task,
)

User = get_user_model()


def _seed() -> tuple[Any, Project]:
    AgentActionChainHead.objects.get_or_create(pk=1)
    owner = User.objects.create_user(username=f"tw_{secrets.token_hex(4)}", password="pw")
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(
        name="TokenWriteProj", start_date=date(2026, 4, 1), calendar=calendar
    )
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    return owner, project


def _mint(owner: Any, scopes: list[str] | None = None) -> tuple[ApiToken, str]:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    token = ApiToken.objects.create(
        owner=owner,
        name="ci-script",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=scopes or [SCOPE_API_FULL],
    )
    return token, raw


def _token_client(raw: str) -> APIClient:
    client = APIClient(raise_request_exception=False)
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _bulk_body(n: int) -> dict[str, Any]:
    return {
        "operations": [
            {"op": "create", "id": str(uuid.uuid4()), "data": {"name": f"Row {i}"}}
            for i in range(n)
        ]
    }


def _bulk(project: Project) -> str:
    return f"/api/v1/projects/{project.id}/tasks/bulk/"


def _failing_recorder() -> Any:
    """Patch the chain writer to raise, after the URLconf is loaded.

    Loading it first matters: it imports modules that bind ``record_agent_action`` by
    name (``agents.control``), and importing them under the patch would leave the
    failing mock bound there for every later test in the worker.
    """
    get_resolver().url_patterns  # noqa: B018
    return mock.patch(
        "trueppm_api.apps.agents.services.record_agent_action",
        side_effect=RuntimeError("chain unavailable"),
    )


@pytest.mark.django_db
def test_token_bulk_write_records_one_agent_action() -> None:
    """The step-1 acceptance test: a bulk of N rows is exactly one chain row."""

    owner, project = _seed()
    token, raw = _mint(owner)
    body = _bulk_body(3)

    response = _token_client(raw).post(_bulk(project), body, format="json")

    assert response.status_code in (200, 207), response.content
    created = {op["id"] for op in body["operations"]}
    assert set(Task.objects.filter(project=project).values_list("id", flat=True).iterator()) == {
        uuid.UUID(i) for i in created
    }
    row = AgentAction.objects.get()
    assert row.verdict == AgentActionVerdict.ALLOWED
    assert row.actor_token_id == token.pk
    assert row.principal_id == owner.pk
    assert row.method == "POST"
    assert row.capability_used == SCOPE_API_FULL
    assert row.project_id == project.id
    # The batch's ids are in the hashed summary, so the chain proves what was touched.
    for task_id in created:
        assert task_id in row.summary
    assert "3 objects" in row.summary


@pytest.mark.django_db
def test_session_write_records_no_agent_action() -> None:
    """A person's JWT write stays out of the agent chain.

    Through the real authenticator, not ``force_authenticate``: forcing leaves
    ``request.auth`` ``None``, which would pass with the choke point disabled. A real
    JWT resolves ``request.auth`` to an ``AccessToken``, so the ``ApiToken`` check is
    what keeps the row out.
    """

    owner, project = _seed()
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {AccessToken.for_user(owner)}")

    response = client.post(_bulk(project), _bulk_body(2), format="json")

    assert response.status_code in (200, 207), response.content
    assert Task.objects.filter(project=project).count() == 2
    assert not AgentAction.objects.exists()


@pytest.mark.django_db
def test_forged_token_write_is_refused_and_records_nothing() -> None:
    """A ``Bearer tppm_`` header opens the outer transaction, but a credential that
    does not authenticate writes no row and changes nothing."""

    _, project = _seed()

    response = _token_client(f"{TOKEN_PREFIX}garbage").post(
        _bulk(project), _bulk_body(1), format="json"
    )

    assert response.status_code == 401
    assert not Task.objects.filter(project=project).exists()
    assert not AgentAction.objects.exists()


@pytest.mark.django_db
def test_token_single_object_write_names_the_object() -> None:
    owner, project = _seed()
    _, raw = _mint(owner)
    task = Task.objects.create(project=project, name="Before", duration=1)

    response = _token_client(raw).patch(
        f"/api/v1/tasks/{task.id}/", {"name": "After"}, format="json"
    )

    assert response.status_code == 200, response.content
    row = AgentAction.objects.get()
    assert row.object_id == str(task.id)
    assert row.object_type == "Task"
    assert row.method == "PATCH"


@pytest.mark.django_db
def test_failed_audit_append_rolls_the_write_back() -> None:
    """Fail-closed: a write whose row could not be appended does not survive."""

    owner, project = _seed()
    _, raw = _mint(owner)
    task = Task.objects.create(project=project, name="Before", duration=1)

    with _failing_recorder():
        response = _token_client(raw).patch(
            f"/api/v1/tasks/{task.id}/", {"name": "After"}, format="json"
        )

    assert response.status_code == 500
    task.refresh_from_db()
    assert task.name == "Before"
    assert not AgentAction.objects.exists()


@pytest.mark.django_db
def test_rejected_token_write_records_no_success() -> None:
    """A write the view refused (DRF set_rollback) is never recorded as allowed."""

    owner, project = _seed()
    _, raw = _mint(owner)
    task = Task.objects.create(project=project, name="Before", duration=1)

    response = _token_client(raw).patch(
        f"/api/v1/tasks/{task.id}/", {"duration": "not-a-number"}, format="json"
    )

    assert response.status_code == 400
    assert not AgentAction.objects.filter(verdict=AgentActionVerdict.ALLOWED).exists()


@pytest.mark.django_db
def test_payload_hash_covers_the_write_body() -> None:
    """The body is hashed, not recorded as ``unavailable`` after DRF read the stream."""

    owner, project = _seed()
    _, raw = _mint(owner)
    task = Task.objects.create(project=project, name="Before", duration=1)
    client = _token_client(raw)

    client.patch(f"/api/v1/tasks/{task.id}/", {"name": "One"}, format="json")
    client.patch(f"/api/v1/tasks/{task.id}/", {"name": "Two"}, format="json")

    hashes = list(AgentAction.objects.order_by("sequence").values_list("payload_hash", flat=True))
    assert len(hashes) == 2
    assert hashes[0] != hashes[1]


@pytest.mark.django_db
def test_chain_verifies_over_write_rows() -> None:
    """``audit_verify`` passes over a chain that holds write rows."""

    owner, project = _seed()
    _, raw = _mint(owner)
    client = _token_client(raw)
    client.post(_bulk(project), _bulk_body(2), format="json")
    client.post(_bulk(project), _bulk_body(1), format="json")

    result = verify_chain()
    assert result.ok
    assert result.record_count == AgentAction.objects.count() == 2


@pytest.mark.django_db
def test_marked_request_is_not_recorded_twice() -> None:
    """A producer that already appended inline (the MCP mixin) suppresses the choke point.

    The unit half. The end-to-end half is in ``tests/apps/projects/test_task_placement.py``:
    a token placement (an inline audit on a 207 write) records exactly one row, and two
    when the marker is disabled.
    """

    owner, _ = _seed()
    token, _ = _mint(owner)
    request = mock.Mock(method="POST", auth=token, spec=["method", "auth"])
    response = mock.Mock(status_code=201)

    assert needs_token_write_row(request, response)
    mark_request_audited(request)
    assert not needs_token_write_row(request, response)


def test_affected_ids_and_summary_cap() -> None:
    assert _affected_ids({"id": 7}) == ["7"]
    assert _affected_ids({"applied": [{"id": "a"}, {"id": "b"}]}) == ["a", "b"]
    assert _affected_ids([{"id": "x"}, {"nope": 1}]) == ["x"]
    assert _affected_ids("garbage") == []

    ids = [str(i) for i in range(MAX_SUMMARY_IDS + 5)]
    summary = _summary(mock.Mock(method="POST"), "bulk:post", 207, ids)
    assert f"{len(ids)} objects" in summary
    assert "(+5 more)" in summary


@pytest.mark.django_db
def test_idempotent_replay_is_not_recorded_as_a_second_write() -> None:
    owner, project = _seed()
    _, raw = _mint(owner)
    client = _token_client(raw)
    body = _bulk_body(1)
    key = str(uuid.uuid4())

    first = client.post(_bulk(project), body, format="json", HTTP_IDEMPOTENCY_KEY=key)
    second = client.post(_bulk(project), body, format="json", HTTP_IDEMPOTENCY_KEY=key)

    assert first.status_code == second.status_code
    assert second.get("Idempotent-Replay") == "true"
    rows = list(AgentAction.objects.order_by("sequence"))
    assert len(rows) == 2
    assert "idempotent replay" not in rows[0].summary
    assert "idempotent replay, no new write" in rows[1].summary


# ---------------------------------------------------------------------------
# Real COMMIT semantics
# ---------------------------------------------------------------------------


@pytest.mark.django_db(transaction=True)
def test_committed_token_delete_commits_its_row() -> None:
    """A committed write commits its row — including when it deleted the project.

    The row's ``project`` FK is checked at COMMIT. Naming the project this request just
    deleted would fail that commit and roll back a legitimate delete, which only a real
    commit can show.
    """

    owner, project = _seed()
    _, raw = _mint(owner)
    project_id = project.id

    response = _token_client(raw).delete(f"/api/v1/projects/{project_id}/")

    assert response.status_code in (200, 202, 204), response.content
    row = AgentAction.objects.get(method="DELETE")
    assert row.verdict == AgentActionVerdict.ALLOWED
    assert row.object_id == str(project_id)
    assert verify_chain().ok


@pytest.mark.django_db(transaction=True)
def test_rolled_back_token_write_leaves_neither_write_nor_row() -> None:
    owner, project = _seed()
    _, raw = _mint(owner)
    task = Task.objects.create(project=project, name="Before", duration=1)

    with _failing_recorder():
        response = _token_client(raw).patch(
            f"/api/v1/tasks/{task.id}/", {"name": "After"}, format="json"
        )

    assert response.status_code == 500
    task.refresh_from_db()
    assert task.name == "Before"
    assert not AgentAction.objects.exists()


# ---------------------------------------------------------------------------
# Lock order: referenced rows before the chain head
# ---------------------------------------------------------------------------
#
# A token write holds the chain head from its append until COMMIT, and the row's
# deferred foreign keys take FOR KEY SHARE on the referenced project/token/user only at
# that COMMIT. A second transaction that locks the same row FOR UPDATE and then appends
# would wait on the chain head while the first waits on the row: a deadlock, unless the
# appender takes the key-share locks before the chain head (``_lock_referenced_rows``).
# Each test forces that interleaving with two real connections.


def _race(
    first_appender: Callable[[], None], row_locker: Callable[[threading.Event], None]
) -> dict[str, str]:
    """Run the two sides of the race and return any error each raised.

    ``first_appender`` appends (holding the chain head), then waits up to 1.5 s for
    ``row_locker`` to lock its row before committing. ``row_locker`` starts once the
    append has happened, locks the row ``FOR UPDATE``, sets the event, then appends.
    With the fix the locker blocks on the row before it can set the event, the wait
    times out, the appender commits and the locker proceeds. Without it the two
    deadlock and PostgreSQL aborts one of them.
    """

    appended, locked = threading.Event(), threading.Event()
    errors: dict[str, str] = {}

    def appender() -> None:
        try:
            with transaction.atomic():
                first_appender()
                appended.set()
                locked.wait(1.5)
                time.sleep(0.2)
        except Exception as exc:
            errors["appender"] = repr(exc)
        finally:
            appended.set()
            connection.close()

    def locker() -> None:
        try:
            appended.wait(10)
            row_locker(locked)
        except Exception as exc:
            errors["locker"] = repr(exc)
        finally:
            locked.set()
            connection.close()

    threads = [threading.Thread(target=appender), threading.Thread(target=locker)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert not any(thread.is_alive() for thread in threads), "race did not finish"
    return errors


def _write_row(token: ApiToken, project_id: Any) -> None:
    record_agent_action(
        actor_kind=AgentActorKind.MCP_TOKEN,
        actor_token=token,
        principal=token.owner,
        action="tasks:update",
        method="PATCH",
        capability_used=SCOPE_API_FULL,
        verdict=AgentActionVerdict.ALLOWED,
        payload_hash="h",
        project_id=project_id,
    )


@pytest.mark.django_db(transaction=True)
def test_project_lock_racing_a_token_write_does_not_deadlock() -> None:
    """A view that locks the project FOR UPDATE, then appends, against a token write on
    the same project that already holds the chain head."""

    owner, project = _seed()
    token, _ = _mint(owner)

    def lock_project_then_append(locked: threading.Event) -> None:
        with transaction.atomic():
            list(Project.objects.select_for_update().filter(pk=project.pk))
            locked.set()
            _write_row(token, project.pk)

    errors = _race(lambda: _write_row(token, project.pk), lock_project_then_append)

    assert not errors, errors
    assert AgentAction.objects.filter(project_id=project.pk).count() == 2
    assert verify_chain().ok


@pytest.mark.django_db(transaction=True)
def test_revoke_racing_a_write_by_the_same_token_does_not_deadlock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The Agents-page revoke locks the token FOR UPDATE, then appends ``agent.revoke``,
    while a write made with that token already holds the chain head."""

    owner, project = _seed()
    token, _ = _mint(owner, scopes=[SCOPE_MCP_READ])
    request = Request(APIRequestFactory().post("/api/v1/agents/x/revoke/", {}, format="json"))
    real_locked = control._locked

    def revoke(locked: threading.Event) -> None:
        def _locked_then_signal(row: ApiToken) -> ApiToken:
            result = real_locked(row)
            locked.set()
            return result

        monkeypatch.setattr(control, "_locked", _locked_then_signal)
        control.revoke(request, token, owner)

    errors = _race(lambda: _write_row(token, project.pk), revoke)

    assert not errors, errors
    token.refresh_from_db()
    assert token.revoked_at is not None
    assert AgentAction.objects.filter(action="agent.revoke").count() == 1
    assert verify_chain().ok


# ---------------------------------------------------------------------------
# Control-plane rows and the choke point
# ---------------------------------------------------------------------------


def _control_request(auth: ApiToken) -> Request:
    request = Request(APIRequestFactory().post("/api/v1/agents/x/pause/", {}, format="json"))
    request.auth = auth
    return request


@pytest.mark.django_db
def test_control_row_naming_the_requests_own_token_suppresses_the_write_row() -> None:
    """When the control row already names the credential that made the request, it is
    that request's row: the choke point must not add a second."""

    owner, _ = _seed()
    token, _ = _mint(owner, scopes=[SCOPE_MCP_READ])
    request = _control_request(token)

    with transaction.atomic():
        control.pause(request, token, owner)

    assert AgentAction.objects.count() == 1
    assert not needs_token_write_row(request._request, mock.Mock(status_code=200))


@pytest.mark.django_db
def test_control_row_about_another_token_keeps_the_write_row() -> None:
    """A control row names the *target* agent. If a different token made the request,
    the write row is the only record of which credential acted, so it is kept."""

    owner, _ = _seed()
    target, _ = _mint(owner, scopes=[SCOPE_MCP_READ])
    acting, _ = _mint(owner)
    request = _control_request(acting)

    with transaction.atomic():
        control.pause(request, target, owner)

    assert AgentAction.objects.filter(actor_token=target).count() == 1
    assert needs_token_write_row(request._request, mock.Mock(status_code=200))
