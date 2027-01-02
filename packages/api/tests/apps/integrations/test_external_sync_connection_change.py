"""The connection changes while a pull is fetching from the source (#2707).

A fetch can take seconds. Meanwhile the owner can disconnect, rotate the token, change
the filter or be deactivated, and the outcome of a fetch made with the old settings
must not reach the connection that replaced them. A pull that was dropped because the
settings changed is queued again, so the owner still gets one made with the new ones.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from datetime import timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AbstractBaseUser
from django.db import connection, connections
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.integrations import http, tasks
from trueppm_api.apps.integrations.encryption import encrypt_secret
from trueppm_api.apps.integrations.external_sources import (
    EXTERNAL_TASK_SOURCES,
    ExternalFetchResult,
    ExternalSourceAuthError,
    ExternalSourceConfigError,
    ExternalSourceError,
    ExternalSourceRateLimited,
    ExternalWorkItemDTO,
)
from trueppm_api.apps.integrations.models import (
    ExternalSyncRequest,
    ExternalSyncRequestReason,
    ExternalSyncRequestStatus,
    ExternalWorkItem,
    IntegrationCredential,
)
from trueppm_api.apps.integrations.services import dispatch_external_sync, enqueue_external_sync

User = get_user_model()

pytestmark = pytest.mark.django_db

_URL = "/api/v1/me/connections/jira/"
_BASE = "https://acme.atlassian.net"
_TIMEOUT = 20.0

_ITEM = ExternalWorkItemDTO(
    external_id="RIV-1",
    external_url=f"{_BASE}/browse/RIV-1",
    title="Old settings",
    external_status="Open",
    display_bucket="todo",
)
_OUTCOMES: dict[str, ExternalFetchResult | ExternalSourceError] = {
    "success": ExternalFetchResult(items=[_ITEM], total_available=1, page_size=100),
    "auth": ExternalSourceAuthError("401"),
    "filter": ExternalSourceConfigError("bad filter"),
    "rate_limit": ExternalSourceRateLimited("429", retry_after=30.0),
    "unreachable": ExternalSourceError("503"),
}
each_outcome = pytest.mark.parametrize("outcome", _OUTCOMES.values(), ids=_OUTCOMES.keys())


@pytest.fixture(autouse=True)
def _no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """No broker, and a connect whose verify call always passes."""
    result = type("_FakeResult", (), {"id": "fake-task-id"})()
    monkeypatch.setattr(tasks.external_sync, "delay", lambda *a, **k: result)
    monkeypatch.setattr(
        http, "get", lambda *a, **k: http.EgressResponse(200, b'{"displayName": "P"}', {})
    )


@pytest.fixture
def user() -> AbstractBaseUser:
    return User.objects.create_user(username="mid_pull_user", password="pw")


@pytest.fixture
def client(user: AbstractBaseUser) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _connect(user: AbstractBaseUser, **config: Any) -> IntegrationCredential:
    return IntegrationCredential.objects.create(
        user=user,
        provider="jira",
        kind="external_source",
        secret_ciphertext=encrypt_secret("old-token"),
        base_url=_BASE,
        config={
            "deployment": "cloud",
            "account_email": "priya@acme.io",
            "jql": "",
            "project_keys": [],
            "poll_enabled": True,
            "status": "connected",
            **config,
        },
    )


def _request(user: AbstractBaseUser, reason: str = "manual") -> ExternalSyncRequest:
    return ExternalSyncRequest.objects.create(
        user=user, source="jira", status=ExternalSyncRequestStatus.DISPATCHED, reason=reason
    )


def _put(client: APIClient, **overrides: Any) -> None:
    body = {"secret": "old-token", "base_url": _BASE, "account_email": "priya@acme.io"}
    response = client.put(_URL, {**body, **overrides}, format="json")
    assert response.status_code == 200, response.content


def _pull(
    monkeypatch: pytest.MonkeyPatch,
    req: ExternalSyncRequest,
    outcome: ExternalFetchResult | ExternalSourceError,
    during: Callable[[], object] = lambda: None,
) -> dict[str, Any]:
    """Run ``req``, calling ``during`` while the source is answering."""
    used: dict[str, Any] = {}

    def fetch(self: object, **kwargs: Any) -> ExternalFetchResult:
        used.update(kwargs)
        during()
        if isinstance(outcome, ExternalSourceError):
            raise outcome
        return outcome

    monkeypatch.setattr(EXTERNAL_TASK_SOURCES.get("jira"), "fetch_assigned_items_result", fetch)
    tasks._do_sync(str(req.id))
    req.refresh_from_db()
    return used


@each_outcome
def test_a_disconnect_during_the_fetch_leaves_nothing_behind(
    user: AbstractBaseUser,
    client: APIClient,
    monkeypatch: pytest.MonkeyPatch,
    outcome: ExternalFetchResult | ExternalSourceError,
) -> None:
    _connect(user)
    req = _request(user)

    def disconnect() -> None:
        assert client.delete(_URL).status_code == 204

    _pull(monkeypatch, req, outcome, disconnect)

    assert client.get("/api/v1/me/external-items/").json()["results"] == []
    assert not ExternalWorkItem.objects.filter(user=user).exists()
    assert client.get(_URL).json()["exists"] is False
    # Retired, and nothing queued to retry a connection that is gone.
    assert req.status == ExternalSyncRequestStatus.DEAD
    assert ExternalSyncRequest.objects.count() == 1


def _reconnect(client: APIClient) -> None:
    assert client.delete(_URL).status_code == 204
    _put(client)


_CHANGES: dict[str, Callable[[APIClient], None]] = {
    "token": lambda c: _put(c, secret="new-token"),
    "host": lambda c: _put(c, base_url="https://other.atlassian.net"),
    "jql": lambda c: _put(c, jql="labels = mine"),
    "project_keys": lambda c: _put(c, project_keys=["RIV"]),
    "account_email": lambda c: _put(c, account_email="sam@acme.io"),
    "disconnect_and_reconnect": _reconnect,
}


def _assert_dropped_and_replaced(
    client: APIClient, req: ExternalSyncRequest
) -> ExternalSyncRequest:
    body = client.get(_URL).json()
    assert body["status"] == "connected"
    assert body["last_sync"] is None
    assert body["last_synced_at"] is None
    assert not ExternalWorkItem.objects.exists()
    assert req.status == ExternalSyncRequestStatus.DEAD
    return ExternalSyncRequest.objects.exclude(pk=req.pk).get()


@each_outcome
def test_a_token_rotated_during_the_fetch_is_not_judged_by_the_old_one(
    user: AbstractBaseUser,
    client: APIClient,
    monkeypatch: pytest.MonkeyPatch,
    outcome: ExternalFetchResult | ExternalSourceError,
) -> None:
    _connect(user)
    req = _request(user)

    used = _pull(monkeypatch, req, outcome, lambda: _put(client, secret="new-token"))
    assert used["secret"] == "old-token"
    replacement = _assert_dropped_and_replaced(client, req)

    # The replacement uses the new token. A 429 came from the host, not from the token, so
    # its wait still applies; any other outcome says nothing about the replacement.
    assert replacement.status == ExternalSyncRequestStatus.PENDING
    if isinstance(outcome, ExternalSourceRateLimited):
        assert replacement.next_attempt_at is not None
        assert dispatch_external_sync(user.pk, "jira") is False
        ExternalSyncRequest.objects.filter(pk=replacement.pk).update(next_attempt_at=None)
    else:
        assert replacement.next_attempt_at is None
    assert dispatch_external_sync(user.pk, "jira") is True
    used = _pull(monkeypatch, replacement, _OUTCOMES["success"])
    assert used["secret"] == "new-token"
    assert replacement.status == ExternalSyncRequestStatus.DONE
    assert client.get(_URL).json()["last_sync"]["ok"] is True


@pytest.mark.parametrize("change", _CHANGES.values(), ids=_CHANGES.keys())
def test_any_setting_the_fetch_used_makes_its_outcome_stale(
    user: AbstractBaseUser,
    client: APIClient,
    monkeypatch: pytest.MonkeyPatch,
    change: Callable[[APIClient], None],
) -> None:
    _connect(user)
    req = _request(user)
    _pull(monkeypatch, req, _OUTCOMES["success"], lambda: change(client))
    _assert_dropped_and_replaced(client, req)


@pytest.mark.parametrize(
    ("retry_after", "wait"), [(600.0, 600), (None, 60), (86400.0, 900)], ids=str
)
@pytest.mark.parametrize("queued", [False, True], ids=["alone", "one_queued"])
@pytest.mark.parametrize("change", _CHANGES.values(), ids=_CHANGES.keys())
def test_a_rate_limit_outlives_a_change_of_settings_on_the_same_host(
    user: AbstractBaseUser,
    client: APIClient,
    monkeypatch: pytest.MonkeyPatch,
    django_capture_on_commit_callbacks: Any,
    change: Callable[[APIClient], None],
    queued: bool,
    retry_after: float | None,
    wait: int,
) -> None:
    """The host asked for a pause. Only a different host is free of it."""
    sent: list[str] = []
    result = type("_FakeResult", (), {"id": "fake-task-id"})()
    monkeypatch.setattr(tasks.external_sync, "delay", lambda i: (sent.append(i), result)[1])
    _connect(user)
    req = _request(user)

    def change_and_queue() -> None:
        change(client)
        if queued:
            ExternalSyncRequest.objects.create(
                user=user, source="jira", reason=ExternalSyncRequestReason.ON_OPEN
            )

    since = timezone.now()
    with django_capture_on_commit_callbacks(execute=True):
        _pull(
            monkeypatch,
            req,
            ExternalSourceRateLimited("429", retry_after=retry_after),
            change_and_queue,
        )
    replacement = _assert_dropped_and_replaced(client, req)

    if IntegrationCredential.objects.get(user=user).base_url != _BASE:
        assert replacement.next_attempt_at is None
        assert sent == [str(replacement.pk)]
        return
    assert sent == [], "sent before the source said it could be"
    assert replacement.status == ExternalSyncRequestStatus.PENDING
    assert replacement.next_attempt_at is not None
    waited = replacement.next_attempt_at - since
    assert timedelta(seconds=wait) <= waited < timedelta(seconds=wait + 30)


def test_a_source_that_edits_its_config_argument_is_pulled_once(
    user: AbstractBaseUser, client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The worker compares the connection with what it passed, not with what came back."""
    _connect(user, project_keys=["RIV"])
    req = _request(user)

    def fetch(self: object, *, config: dict[str, Any], **kwargs: Any) -> ExternalFetchResult:
        config["page_size"] = 50
        config["project_keys"].append("OPS")
        return ExternalFetchResult(items=[_ITEM], total_available=1, page_size=100)

    monkeypatch.setattr(EXTERNAL_TASK_SOURCES.get("jira"), "fetch_assigned_items_result", fetch)
    tasks._do_sync(str(req.id))

    req.refresh_from_db()
    assert req.status == ExternalSyncRequestStatus.DONE
    assert ExternalSyncRequest.objects.count() == 1
    config = IntegrationCredential.objects.get(user=user).config
    assert config["project_keys"] == ["RIV"]
    assert "page_size" not in config


def test_the_replacement_joins_a_pull_already_queued(
    user: AbstractBaseUser, client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Opening My Work after the rotation queued one; the worker must not fail on it."""
    _connect(user)
    req = _request(user)

    def rotate_and_queue() -> None:
        _put(client, secret="new-token")
        ExternalSyncRequest.objects.create(
            user=user, source="jira", reason=ExternalSyncRequestReason.ON_OPEN
        )

    _pull(monkeypatch, req, _OUTCOMES["success"], rotate_and_queue)
    queued = _assert_dropped_and_replaced(client, req)
    assert queued.reason == ExternalSyncRequestReason.ON_OPEN


@pytest.mark.parametrize("reason", ["poll", "manual"])
def test_a_dropped_pull_is_replaced_even_when_automatic_checks_are_now_off(
    user: AbstractBaseUser,
    client: APIClient,
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
) -> None:
    """The replacement answers the owner's edit; without it the new settings may never run."""
    _connect(user)
    req = _request(user, reason)
    change = {"secret": "new-token", "poll_enabled": False}
    _pull(monkeypatch, req, _OUTCOMES["success"], lambda: _put(client, **change))
    replacement = _assert_dropped_and_replaced(client, req)
    assert replacement.status == ExternalSyncRequestStatus.PENDING
    assert replacement.reason == ExternalSyncRequestReason.MANUAL  # an edit, not a check


@pytest.mark.parametrize(
    ("first", "then", "kept"),
    [
        ("poll", "manual", "manual"),
        ("poll", "on_open", "on_open"),
        ("on_open", "poll", "on_open"),
    ],
)
def test_a_request_that_joins_a_waiting_poll_is_no_longer_a_poll(
    user: AbstractBaseUser, first: str, then: str, kept: str
) -> None:
    """A poll reads time less often, which must not happen to what someone asked for."""
    _connect(user)
    for reason in (first, then):
        enqueue_external_sync(
            user.pk, "jira", reason=ExternalSyncRequestReason(reason), ignore_cooldown=True
        )

    assert ExternalSyncRequest.objects.get().reason == kept


@each_outcome
def test_a_deactivation_during_the_fetch_keeps_nothing(
    user: AbstractBaseUser,
    monkeypatch: pytest.MonkeyPatch,
    outcome: ExternalFetchResult | ExternalSourceError,
) -> None:
    before = _connect(user).config
    req = _request(user)

    def deactivate() -> None:
        User.objects.filter(pk=user.pk).update(is_active=False)

    _pull(monkeypatch, req, outcome, deactivate)

    row = IntegrationCredential.objects.get(user=user)
    assert (row.config, row.last_used_at) == (before, None)
    assert not ExternalWorkItem.objects.exists()
    assert req.status == ExternalSyncRequestStatus.DEAD
    assert ExternalSyncRequest.objects.count() == 1


def test_a_changed_poll_switch_keeps_the_outcome_and_the_new_setting(
    user: AbstractBaseUser, client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The switch does not change what was fetched, so the pull still counts."""
    _connect(user)
    req = _request(user)

    def turn_off() -> None:
        assert client.patch(_URL, {"poll_enabled": False}, format="json").status_code == 200

    _pull(monkeypatch, req, _OUTCOMES["success"], turn_off)

    body = client.get(_URL).json()
    assert body["poll_enabled"] is False
    assert body["last_sync"]["ok"] is True
    assert ExternalWorkItem.objects.filter(user=user).count() == 1
    assert req.status == ExternalSyncRequestStatus.DONE


def test_reencrypting_the_same_token_does_not_drop_the_pull(
    user: AbstractBaseUser, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``reencrypt_integration_secrets`` changes the ciphertext, not the token."""
    cred = _connect(user)
    req = _request(user)

    def reencrypt() -> None:
        IntegrationCredential.objects.filter(pk=cred.pk).update(
            secret_ciphertext=encrypt_secret("old-token")
        )

    _pull(monkeypatch, req, _OUTCOMES["success"], reencrypt)
    assert req.status == ExternalSyncRequestStatus.DONE
    assert ExternalSyncRequest.objects.count() == 1


# --- Real transactions ------------------------------------------------------------------


@pytest.mark.django_db(transaction=True)
def test_no_transaction_is_open_while_the_source_answers(
    user: AbstractBaseUser, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row lock lasts as long as its transaction, so none may span the fetch."""
    _connect(user)
    open_during: list[bool] = []
    _pull(
        monkeypatch,
        _request(user),
        _OUTCOMES["success"],
        lambda: open_during.append(connection.in_atomic_block),
    )
    assert open_during == [False]
    assert ExternalWorkItem.objects.count() == 1


def _finished_or_blocked(thread: threading.Thread, pid: list[int]) -> str:
    """Wait until ``thread`` ends or its Postgres backend waits for a lock."""
    deadline = time.monotonic() + _TIMEOUT
    while time.monotonic() < deadline:
        if not thread.is_alive():
            return "finished"
        with connection.cursor() as cur:
            # Not ``pg_stat_activity``: a transaction reads that view once and caches it.
            cur.execute("SELECT cardinality(pg_blocking_pids(%s)) > 0", [pid[0] if pid else 0])
            if cur.fetchone()[0]:
                return "blocked"
        time.sleep(0.02)
    return "neither"


@pytest.mark.django_db(transaction=True)
def test_a_disconnect_racing_the_write_waits_and_then_removes_the_items(
    user: AbstractBaseUser, client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The disconnect arrives after the check and before the items are written."""
    _connect(user)
    pid: list[int] = []
    responses: list[int] = []

    def disconnect() -> None:
        try:
            with connection.cursor() as cur:
                cur.execute("SELECT pg_backend_pid()")
                pid.append(cur.fetchone()[0])
            responses.append(client.delete(_URL).status_code)
        finally:
            connections.close_all()

    thread = threading.Thread(target=disconnect, daemon=True)
    state: list[str] = []
    apply_pull = tasks._apply_pull

    def racing(*args: Any) -> int:
        thread.start()
        state.append(_finished_or_blocked(thread, pid))
        return apply_pull(*args)

    monkeypatch.setattr(tasks, "_apply_pull", racing)
    _pull(monkeypatch, _request(user), _OUTCOMES["success"])
    thread.join(_TIMEOUT)

    assert state == ["blocked"]
    assert responses == [204]
    assert not IntegrationCredential.objects.exists()
    assert not ExternalWorkItem.objects.exists()
