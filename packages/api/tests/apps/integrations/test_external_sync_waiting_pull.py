"""One pull runs and one waits per connection, whatever order things happen in (#2707).

The outbox allows one PENDING and one DISPATCHED row per (user, source). A second pull can
be queued while the first runs: opening My Work does it, and so does the poll. Moving
either row then has to respect the other one. Each test here used to end in an
``IntegrityError`` from one of the two constraints, or in a pull sent twice.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from datetime import timedelta
from typing import Any

import pytest
from celery.exceptions import SoftTimeLimitExceeded
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AbstractBaseUser
from django.db import IntegrityError, connection, connections, transaction
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.integrations import services, tasks
from trueppm_api.apps.integrations.encryption import encrypt_secret
from trueppm_api.apps.integrations.external_sources import (
    EXTERNAL_TASK_SOURCES,
    ExternalFetchResult,
    ExternalSourceError,
    ExternalSourceRateLimited,
)
from trueppm_api.apps.integrations.models import (
    ExternalSyncRequest,
    ExternalSyncRequestStatus,
    IntegrationCredential,
)

User = get_user_model()

pytestmark = pytest.mark.django_db

PENDING = ExternalSyncRequestStatus.PENDING
DISPATCHED = ExternalSyncRequestStatus.DISPATCHED
DONE = ExternalSyncRequestStatus.DONE
DEAD = ExternalSyncRequestStatus.DEAD

_TIMEOUT = 20.0
_WAIT = 300.0
_EMPTY = ExternalFetchResult(items=[], total_available=0, page_size=100)
_BUSY = ExternalSourceRateLimited("429", retry_after=_WAIT)


@pytest.fixture(autouse=True)
def sent(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Request ids handed to Celery, in order. Nothing reaches a broker."""
    ids: list[str] = []
    result = type("_FakeResult", (), {"id": "fake-task-id"})()

    def delay(request_id: str) -> Any:
        ids.append(request_id)
        return result

    monkeypatch.setattr(tasks.external_sync, "delay", delay)
    return ids


@pytest.fixture
def user() -> AbstractBaseUser:
    return User.objects.create_user(username="waiting_pull_user", password="pw")


@pytest.fixture
def client(user: AbstractBaseUser) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def cred(user: AbstractBaseUser) -> IntegrationCredential:
    """A connection that was never pulled, so opening My Work asks for a pull."""
    return IntegrationCredential.objects.create(
        user=user,
        provider="jira",
        kind="external_source",
        secret_ciphertext=encrypt_secret("token"),
        base_url="https://acme.atlassian.net",
        config={"account_email": "p@acme.io", "jql": "", "status": "connected"},
    )


def _row(
    user: AbstractBaseUser, status: ExternalSyncRequestStatus, *, age: int = 0, **fields: Any
) -> ExternalSyncRequest:
    """An outbox row requested, and if running dispatched, ``age`` minutes ago."""
    at = timezone.now() - timedelta(minutes=age)
    if status == DISPATCHED:
        fields.setdefault("dispatched_at", at)
    row = ExternalSyncRequest.objects.create(user=user, source="jira", status=status, **fields)
    ExternalSyncRequest.objects.filter(pk=row.pk).update(requested_at=at)
    return row


def _run(
    monkeypatch: pytest.MonkeyPatch,
    row: ExternalSyncRequest,
    outcome: ExternalFetchResult | ExternalSourceError = _EMPTY,
    during: Callable[[], object] = lambda: None,
) -> None:
    """Run ``row`` as the worker does, calling ``during`` while the source answers."""

    def fetch(self: object, **kwargs: Any) -> ExternalFetchResult:
        during()
        if isinstance(outcome, ExternalSourceError):
            raise outcome
        return outcome

    monkeypatch.setattr(EXTERNAL_TASK_SOURCES.get("jira"), "fetch_assigned_items_result", fetch)
    tasks._do_sync(str(row.pk))


def _statuses() -> list[str]:
    return sorted(ExternalSyncRequest.objects.values_list("status", flat=True))


# --- Starting a pull while another one runs ---------------------------------------------


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("outcome", [_EMPTY, ExternalSourceError("503")], ids=["ok", "failed"])
def test_opening_my_work_during_a_pull_queues_one_that_runs_after_it(
    user: AbstractBaseUser,
    client: APIClient,
    cred: IntegrationCredential,
    monkeypatch: pytest.MonkeyPatch,
    sent: list[str],
    outcome: ExternalFetchResult | ExternalSourceError,
) -> None:
    running = _row(user, DISPATCHED)

    def open_twice() -> None:
        for _ in range(2):
            assert client.get("/api/v1/me/work/").status_code == 200
        assert _statuses() == [DISPATCHED, PENDING]
        assert sent == []

    _run(monkeypatch, running, outcome, open_twice)

    waiting = ExternalSyncRequest.objects.exclude(pk=running.pk).get()
    assert waiting.status == DISPATCHED
    assert waiting.celery_task_id == "fake-task-id"
    assert sent == [str(waiting.pk)]
    _run(monkeypatch, waiting)
    waiting.refresh_from_db()
    assert waiting.status == DONE


def test_the_drain_leaves_a_waiting_pull_until_the_running_one_ends(
    user: AbstractBaseUser, sent: list[str]
) -> None:
    running = _row(user, DISPATCHED)
    waiting = _row(user, PENDING, age=5)
    other = _row(User.objects.create_user(username="other", password="pw"), PENDING, age=5)

    tasks._do_drain()
    waiting.refresh_from_db()
    assert waiting.status == PENDING
    assert sent == [str(other.pk)], "one connection must not hold up another"

    ExternalSyncRequest.objects.filter(pk=running.pk).update(status=DONE)
    tasks._do_drain()
    waiting.refresh_from_db()
    assert waiting.status == DISPATCHED
    assert sent == [str(other.pk), str(waiting.pk)]


def test_a_failed_send_leaves_the_pull_waiting(
    user: AbstractBaseUser, monkeypatch: pytest.MonkeyPatch
) -> None:
    waiting = _row(user, PENDING)

    def down(*a: object) -> None:
        raise ConnectionError("broker down")

    monkeypatch.setattr(tasks.external_sync, "delay", down)
    assert services.dispatch_external_sync(user.pk, "jira") is False
    waiting.refresh_from_db()
    assert (waiting.status, waiting.dispatched_at) == (PENDING, None)


@pytest.mark.parametrize("error", [IntegrityError("another constraint"), SoftTimeLimitExceeded()])
def test_only_the_two_expected_refusals_are_swallowed(
    user: AbstractBaseUser, monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    waiting = _row(user, PENDING)

    def fail(*a: object, **k: object) -> None:
        raise error

    target = tasks.external_sync if isinstance(error, SoftTimeLimitExceeded) else None
    if target is not None:
        monkeypatch.setattr(target, "delay", fail)
    else:
        monkeypatch.setattr(ExternalSyncRequest, "save", fail)
    with pytest.raises(type(error)):
        services.dispatch_external_sync(user.pk, "jira")
    waiting.refresh_from_db()
    assert waiting.status == PENDING


def test_a_duplicate_message_does_not_run_a_waiting_pull(
    user: AbstractBaseUser, cred: IntegrationCredential, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A parked pull is sitting out the source's wait; an old message must not end it."""
    parked = _row(user, PENDING, next_attempt_at=timezone.now() + timedelta(minutes=5))
    fetched: list[bool] = []
    _run(monkeypatch, parked, during=lambda: fetched.append(True))
    parked.refresh_from_db()
    assert parked.status == PENDING
    assert fetched == []


def _old_release_marks_it_sent(row: ExternalSyncRequest) -> None:
    """What a pod of the previous release does after its ``delay()`` returned."""
    ExternalSyncRequest.objects.filter(pk=row.pk, status=PENDING).update(
        status=DISPATCHED, celery_task_id="old", dispatched_at=timezone.now()
    )


def test_a_message_from_the_previous_release_runs_before_its_row_is_marked(
    user: AbstractBaseUser, cred: IntegrationCredential, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rolling deploy: the old code sends first and marks the row afterwards."""
    row = _row(user, PENDING)
    seen: list[str] = []

    def during() -> None:
        _old_release_marks_it_sent(row)
        row.refresh_from_db()
        seen.append(row.celery_task_id)

    _run(monkeypatch, row, during=during)
    _old_release_marks_it_sent(row)
    _run(monkeypatch, row, during=during)
    row.refresh_from_db()
    assert row.status == DONE
    assert seen == [""], "fetched once, on the worker's own claim"


def test_a_message_for_a_ready_pull_does_not_overtake_the_running_one(
    user: AbstractBaseUser, cred: IntegrationCredential, monkeypatch: pytest.MonkeyPatch
) -> None:
    _row(user, DISPATCHED)
    waiting = _row(user, PENDING)
    fetched: list[bool] = []
    _run(monkeypatch, waiting, during=lambda: fetched.append(True))
    assert fetched == []
    assert _statuses() == [DISPATCHED, PENDING]


# --- Returning a running pull to the queue ----------------------------------------------


def _assert_parked(row: ExternalSyncRequest, since: Any) -> None:
    row.refresh_from_db()
    assert row.status == PENDING
    assert row.next_attempt_at is not None
    assert row.next_attempt_at >= since + timedelta(seconds=_WAIT)


@pytest.mark.parametrize(
    ("used", "failed"), [(0, False), (tasks._MAX_RATE_LIMIT_ATTEMPTS - 1, True)]
)
def test_a_rate_limited_pull_hands_its_wait_to_the_one_already_queued(
    user: AbstractBaseUser,
    cred: IntegrationCredential,
    monkeypatch: pytest.MonkeyPatch,
    sent: list[str],
    django_capture_on_commit_callbacks: Any,
    used: int,
    failed: bool,
) -> None:
    running = _row(user, DISPATCHED, attempt_count=used)
    waiting = _row(user, PENDING, age=5)
    since = timezone.now()

    with django_capture_on_commit_callbacks(execute=True):
        _run(monkeypatch, running, _BUSY)
    tasks._do_drain()

    _assert_parked(waiting, since)
    assert sent == [], "sent before the source said it could be"
    running.refresh_from_db()
    assert running.status == DEAD
    cred.refresh_from_db()
    assert cred.config["status"] == "connected"
    # Only a pull that gave up is a failure the owner should see.
    assert ("last_sync" in cred.config) is failed
    if failed:
        assert cred.config["last_sync"]["reason"] == "rate_limited"
    # The budget carries over, or opening My Work during each pull would reset it.
    assert waiting.attempt_count == (0 if failed else 1)


def test_a_longer_wait_already_queued_is_kept(
    user: AbstractBaseUser, cred: IntegrationCredential, monkeypatch: pytest.MonkeyPatch
) -> None:
    running = _row(user, DISPATCHED)
    later = timezone.now() + timedelta(hours=1)
    waiting = _row(user, PENDING, next_attempt_at=later, attempt_count=2)
    _run(monkeypatch, running, _BUSY)
    waiting.refresh_from_db()
    assert (waiting.next_attempt_at, waiting.attempt_count) == (later, 2)


def test_the_drain_recovers_a_lost_pull_that_has_one_waiting(
    user: AbstractBaseUser, sent: list[str]
) -> None:
    """The bulk reset failed here, which stopped the drain for every connection."""
    lost = _row(user, DISPATCHED, age=30)
    waiting = _row(user, PENDING, age=5)
    other = _row(User.objects.create_user(username="other", password="pw"), DISPATCHED, age=30)

    tasks._do_drain()

    for row in (lost, waiting, other):
        row.refresh_from_db()
    assert (lost.status, waiting.status, other.status) == (DEAD, DISPATCHED, DISPATCHED)
    assert sorted(sent) == sorted([str(waiting.pk), str(other.pk)])


# --- Real transactions ------------------------------------------------------------------


class _Racer:
    """Run ``work`` on its own connection and report whether it waits for a lock."""

    def __init__(self, work: Callable[[], object]) -> None:
        self._work = work
        self._pid = 0
        self.result: object = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        try:
            self._pid = _backend_pid()
            self.result = self._work()
        except Exception as exc:
            self.result = exc
        finally:
            connections.close_all()

    def start(self) -> None:
        self._thread.start()

    def join(self) -> object:
        self._thread.join(_TIMEOUT)
        assert not self._thread.is_alive()
        return self.result

    def settle(self) -> str:
        """Wait until the thread ends or its backend waits for a lock."""
        deadline = time.monotonic() + _TIMEOUT
        while time.monotonic() < deadline:
            if not self._thread.is_alive():
                return "finished"
            if self._pid and _is_blocked(self._pid):
                return "blocked"
            time.sleep(0.02)
        return "neither"


def _backend_pid() -> int:
    with connection.cursor() as cur:
        cur.execute("SELECT pg_backend_pid()")
        return int(cur.fetchone()[0])


def _is_blocked(pid: int) -> bool:
    with connection.cursor() as cur:
        cur.execute("SELECT cardinality(pg_blocking_pids(%s)) > 0", [pid])
        return bool(cur.fetchone()[0])


@pytest.mark.django_db(transaction=True)
def test_two_dispatchers_racing_send_the_pull_once(
    user: AbstractBaseUser, monkeypatch: pytest.MonkeyPatch, sent: list[str]
) -> None:
    waiting = _row(user, PENDING)
    record = tasks.external_sync.delay
    second = _Racer(lambda: services.dispatch_external_sync(user.pk, "jira"))
    states: list[str] = []

    def delay(request_id: str) -> Any:
        if not states:
            states.append("started")
            second.start()
            states.append(second.settle())
        return record(request_id)

    monkeypatch.setattr(tasks.external_sync, "delay", delay)
    assert services.dispatch_external_sync(user.pk, "jira") is True
    assert second.join() is False
    assert states == ["started", "blocked"]
    assert sent == [str(waiting.pk)]
    waiting.refresh_from_db()
    assert waiting.status == DISPATCHED


def test_a_send_does_not_touch_the_result_store() -> None:
    """Subscribing to it retries for about 20 s when Valkey is down (#2707)."""
    assert tasks.external_sync.ignore_result is True


@pytest.mark.django_db(transaction=True)
def test_opening_my_work_does_not_wait_for_a_send_in_progress(
    user: AbstractBaseUser,
    client: APIClient,
    cred: IntegrationCredential,
    monkeypatch: pytest.MonkeyPatch,
    sent: list[str],
) -> None:
    """One request is stuck on a broker that does not answer; the next ones must load."""
    record = tasks.external_sync.delay
    sending, release = threading.Event(), threading.Event()

    def delay(request_id: str) -> Any:
        sending.set()
        assert release.wait(_TIMEOUT)
        return record(request_id)

    def open_page() -> int:
        own = APIClient()
        own.force_authenticate(user=user)
        return own.get("/api/v1/me/work/").status_code

    monkeypatch.setattr(tasks.external_sync, "delay", delay)
    first, second = _Racer(open_page), _Racer(open_page)
    try:
        first.start()
        assert sending.wait(_TIMEOUT)
        second.start()
        assert second.settle() == "finished"
        assert second.result == 200
    finally:
        release.set()
        first.join()
        second.join()
    assert first.result == 200
    assert _statuses() == [DISPATCHED]
    assert len(sent) == 1


@pytest.mark.django_db(transaction=True)
def test_a_finishing_pull_waits_for_a_trigger_that_looked_too_early(
    user: AbstractBaseUser,
    cred: IntegrationCredential,
    monkeypatch: pytest.MonkeyPatch,
    sent: list[str],
) -> None:
    """A trigger saw the running pull and is about to give up. The one that ends must not
    skip the row the trigger still holds, or nothing starts it until the next drain."""
    running = _row(user, DISPATCHED)
    waiting = _row(user, PENDING)
    worker = _Racer(lambda: _run(monkeypatch, running))
    states: list[str] = []
    claim = services.claim

    def slow_claim(req: ExternalSyncRequest, now: Any) -> bool:
        claimed = claim(req, now)
        if not states:
            assert claimed is False
            states.append("looked")
            worker.start()
            states.append(worker.settle())
        return claimed

    monkeypatch.setattr(services, "claim", slow_claim)
    assert services.dispatch_external_sync(user.pk, "jira", wait=False) is False
    assert worker.join() is None
    assert states == ["looked", "blocked"]
    assert sent == [str(waiting.pk)]


@pytest.mark.django_db(transaction=True)
def test_a_pull_queued_while_a_rate_limited_one_is_parked_still_waits(
    user: AbstractBaseUser, cred: IntegrationCredential, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The new row is not committed when the worker looks, so only the constraint sees it."""
    running = _row(user, DISPATCHED)
    worker_pid = _backend_pid()
    inserted = threading.Event()
    states: list[str] = []

    def queue() -> None:
        with transaction.atomic():
            _row(user, PENDING)
            inserted.set()
            deadline = time.monotonic() + _TIMEOUT
            while not _is_blocked(worker_pid) and time.monotonic() < deadline:
                time.sleep(0.02)
            states.append("blocked" if _is_blocked(worker_pid) else "free")

    request = _Racer(queue)

    def during() -> None:
        request.start()
        assert inserted.wait(_TIMEOUT)

    since = timezone.now()
    _run(monkeypatch, running, _BUSY, during)
    assert request.join() is None
    assert states == ["blocked"]
    running.refresh_from_db()
    assert running.status == DEAD
    _assert_parked(ExternalSyncRequest.objects.exclude(pk=running.pk).get(), since)
