"""Pytest configuration — PostgreSQL via CI service or testcontainers for local dev."""

from __future__ import annotations

import os
import socket
from collections.abc import Callable, Iterator
from typing import Any
from urllib.parse import urlsplit

import pytest
from pytest_socket import enable_socket, socket_allow_hosts

from tests.on_commit import capture_on_commit_callbacks


def _resolve(host: str) -> set[str]:
    """Return ``host`` plus every IP it resolves to (empty on resolution failure).

    ``pytest-socket``'s ``allow_hosts`` matches the address literally passed to
    ``socket.connect()`` — for a TCP connection that is the *resolved IP*, not the
    hostname. So an allowlist built from a hostname (CI's ``postgres`` / ``valkey``
    service aliases) must carry the resolved IPs too, or the DB connect is blocked.
    Resolution uses ``getaddrinfo``, which pytest-socket does not intercept.
    """
    resolved = {host}
    try:
        for info in socket.getaddrinfo(host, None):
            resolved.add(info[4][0])
    except OSError:
        # Unresolvable at collection time (e.g. a service alias not yet in
        # /etc/hosts) — keep the literal name; a later connect still matches it
        # if resolution succeeds by then.
        pass
    return resolved


@pytest.fixture(scope="session")
def _socket_allowed_hosts() -> list[str]:
    """Infrastructure hosts the socket ban permits: the test DB, Redis, loopback.

    Derived from Django settings so the same code works in CI (``postgres`` /
    ``valkey`` service aliases) and locally (``127.0.0.1`` via testcontainers)
    without a hardcoded host. Everything *not* on this list — an external webhook
    URL, a cloud metadata IP (#1652), any unmocked outbound call — is blocked.
    """
    from django.conf import settings

    allowed: set[str] = {"127.0.0.1", "::1", "localhost"}
    for db in settings.DATABASES.values():
        host = str(db.get("HOST") or "").strip()
        if host:  # empty HOST = a local unix socket, covered by allow_unix_socket
            allowed |= _resolve(host)
    redis_host = urlsplit(str(getattr(settings, "REDIS_URL", ""))).hostname
    if redis_host:
        allowed |= _resolve(redis_host)
    return sorted(allowed)


@pytest.fixture(autouse=True)
def _ban_external_sockets(
    request: pytest.FixtureRequest, _socket_allowed_hosts: list[str]
) -> Iterator[None]:
    """Fail fast when a test opens a *real* outbound socket to a non-infra host (#1653).

    A non-hermetic test — one whose mock is misdirected and reaches the live
    network — hangs on the connect timeout and flakes order-dependently in CI (the
    #1652 webhook-SSRF incident: a real 10s connect to ``169.254.169.254``). This
    autouse guard turns that into an instant, deterministic ``SocketBlockedError``
    at author time. Connections to the configured DB / Redis hosts are allowed so
    the ORM and any legitimately-networked fixture still work; unix sockets are
    allowed so local IPC is unaffected.

    A test that genuinely needs the network opts out explicitly and reviewably with
    ``@pytest.mark.enable_socket``.
    """
    if request.node.get_closest_marker("enable_socket"):
        yield
        return
    socket_allow_hosts(_socket_allowed_hosts, allow_unix_socket=True)
    try:
        yield
    finally:
        # Restore the real socket for teardown / the next test's setup, so fixture
        # finalizers and pytest-django's DB handling are never caught by the ban.
        enable_socket()


@pytest.fixture(autouse=True)
def _reset_throttle_cache() -> Iterator[None]:
    """Clear the throttle counter cache after every test (#1080).

    The global ``DEFAULT_THROTTLE_CLASSES`` (probe-exempt anon/user) is active under
    the dev settings pytest uses, backed by ``LocMemCache``, so one test's request
    counts would otherwise persist into the next within the same worker — the anon
    scope shares a single ``127.0.0.1`` bucket, which would surface as an
    order-dependent 429 flake. Clearing at teardown resets the counters between tests
    without ever wiping a test's own setup (the clear runs after the test body).
    """
    yield
    from django.core.cache import cache

    cache.clear()


@pytest.fixture(autouse=True)
def _run_config_notices_inline(settings: Any) -> Iterator[None]:
    """Run queued config-change notices in place of the broker (#3009, ADR-1174).

    ``config_notice`` writes a ``ConfigNoticeRequest`` outbox row and dispatches
    ``projects.emit_config_notice`` from ``on_commit``. Celery is not eager under
    test, so an unpatched dispatch would put a message on the real broker and never
    write the notice — every test asserting an inbox after a board or preset change
    would go silently empty. Running the worker's business logic in place keeps those
    tests about rendering and cohorts; outbox tests patch ``delay`` again locally.

    The cooldown defaults off so no test depends on a live Valkey or on keys another
    test left behind; the cooldown tests turn it on against a fake client.
    """
    from types import SimpleNamespace
    from unittest.mock import patch

    from trueppm_api.apps.projects.config_notice import run_config_notice_request
    from trueppm_api.apps.projects.tasks import emit_config_notice

    settings.TRUEPPM_CONFIG_NOTICE_COOLDOWN_SECONDS = 0

    def _inline(request_id: str) -> SimpleNamespace:
        run_config_notice_request(request_id)
        return SimpleNamespace(id="inline")

    with patch.object(emit_config_notice, "delay", side_effect=_inline):
        yield


@pytest.fixture(autouse=True)
def _no_broker_for_email_drain_nudges() -> Iterator[None]:
    """Keep the on_commit email-drain nudges off the real broker (#4191).

    Creating an invite or an email-queuing notification nudges its drain from
    ``on_commit``. Celery is not eager under test, so an executed callback would
    publish to the live broker, where a dev-stack worker could run the drain against
    a different database. The nudge is a latency optimization with no effect on what
    a test asserts; tests about the nudge patch ``delay`` again locally.
    """
    from unittest.mock import patch

    from trueppm_api.apps.notifications.tasks import drain_notification_emails
    from trueppm_api.apps.workspace.tasks import drain_invite_emails

    with (
        patch.object(drain_notification_emails, "delay"),
        patch.object(drain_invite_emails, "delay"),
    ):
        yield


@pytest.fixture
def mc_async() -> None:
    """Opt a test out of ``_monte_carlo_runs_to_completion``.

    Request it in a test that asserts the asynchronous contract itself — the 202
    handle, the PENDING run, the on_commit dispatch — rather than the forecast.
    """


@pytest.fixture(autouse=True)
def _monte_carlo_runs_to_completion(request: pytest.FixtureRequest) -> Iterator[None]:
    """Run a queued Monte Carlo simulation in place and answer as a polling client sees it.

    ``POST /projects/{id}/monte-carlo/`` answers 202 and simulates on a Celery worker
    (#2273). Roughly a hundred tests across twenty modules assert on what a run
    computes — percentiles, diagnostics, persistence, refusals — not on how it was
    delivered. Emulating the client that polls the run to completion keeps them
    about the forecast: the worker's business logic runs in place, then the 202 is
    replaced by what the client ends with — ``GET .../monte-carlo/latest/`` plus the
    run's ``run_id`` on success, or the refusal body and ``status_code`` from the
    failed run's ``result_summary``. The asynchronous contract itself is pinned in
    ``tests/apps/scheduling/test_monte_carlo_async.py``, which opts out via the
    ``mc_async`` fixture.
    """
    if "mc_async" in request.fixturenames:
        yield
        return

    import json
    import re
    from types import SimpleNamespace
    from unittest.mock import patch

    from rest_framework.test import APIClient

    from trueppm_api.apps.scheduling import views as scheduling_views
    from trueppm_api.apps.scheduling.tasks import execute_monte_carlo_task_run
    from trueppm_api.apps.taskruns.models import TaskRun, TaskRunStatus

    run_path = re.compile(r"^/api/v1/projects/[^/]+/monte-carlo/$")
    original_post = APIClient.post

    def _inline_enqueue(*, task_run_id: str, project_id: str, **kwargs: Any) -> None:
        celery_task = SimpleNamespace(request=SimpleNamespace(id="inline"), name="inline")
        execute_monte_carlo_task_run(celery_task, task_run_id, project_id, **kwargs)

    def _post(self: APIClient, path: str, *args: Any, **kwargs: Any) -> Any:
        resp = original_post(self, path, *args, **kwargs)
        if not run_path.match(path.split("?", 1)[0]) or resp.status_code != 202:
            return resp
        run = TaskRun.objects.get(pk=resp.data["task_run_id"])
        summary = run.result_summary or {}
        if run.status == TaskRunStatus.SUCCESS and summary.get("stored_as_latest") is False:
            # A run that was not stored as the shared latest (#5181) carries its own
            # result on the run; `latest/` would answer for somebody else's forecast.
            body = {**summary["result"], "stored_as_latest": False}
            resp.status_code = 200
            resp.data = body
            resp.content = json.dumps(body, default=str).encode()
            return resp
        if run.status == TaskRunStatus.SUCCESS:
            latest = self.get(f"{path}latest/")
            latest.data = {**latest.data, "stored_as_latest": True}
            # The synchronous endpoint carried run_id only when a row was persisted.
            if summary.get("run_id") is not None:
                latest.data = {**latest.data, "run_id": summary["run_id"]}
            latest.content = json.dumps(latest.data, default=str).encode()
            return latest
        body = {k: v for k, v in summary.items() if k != "status_code"}
        resp.status_code = summary.get("status_code", 500)
        resp.data = body
        resp.content = json.dumps(body).encode()
        return resp

    with (
        patch.object(scheduling_views, "_enqueue_monte_carlo_on_commit", _inline_enqueue),
        patch.object(APIClient, "post", _post),
    ):
        yield


@pytest.fixture(autouse=True)
def _agent_chain_head_survives_flush(request: pytest.FixtureRequest) -> None:
    """Re-seed the agent-action chain head for a ``transaction=True`` test (#4193).

    The singleton is seeded by a data migration, and the flush that ends every
    transactional test does not restore migration-seeded rows. Since #4193 every
    successful token write appends to the chain, so a transactional test making one
    after another transactional test's flush would 500 on ``DoesNotExist`` — a failure
    about test ordering, not about the code under test.
    """
    marker = request.node.get_closest_marker("django_db")
    transactional = "transactional_db" in request.fixturenames or bool(
        marker is not None and marker.kwargs.get("transaction")
    )
    if not transactional:
        return
    request.getfixturevalue("transactional_db")
    from trueppm_api.apps.agents.models import AgentActionChainHead

    AgentActionChainHead.objects.get_or_create(pk=1)


@pytest.fixture
def django_capture_on_commit_callbacks() -> Callable[..., Any]:
    """Override pytest-django's fixture with the savepoint-safe capture (#2945).

    pytest-django hands back Django's ``TestCase.captureOnCommitCallbacks``, which
    harvests the callbacks by list index and therefore silently returns nothing when a
    savepoint unwind shrinks ``run_on_commit`` below the offset it memorized on entry.
    Roughly fifty test modules assert "this work is deferred to ``on_commit``" through
    this fixture, so the fix belongs here rather than in any one of them — see
    ``tests/on_commit.py`` for the full mechanism.
    """
    return capture_on_commit_callbacks


@pytest.fixture
def grant_workspace_admin() -> Callable[[Any], Any]:
    """Factory: give a user a stored ``WorkspaceRole.ADMIN`` membership (#3600).

    The gate ``IsWorkspaceAdminStrict`` asks for a real ``WorkspaceMembership`` row,
    which is precisely what a project role cannot buy — that is the defect it exists
    to close. A superuser would also pass (``workspace_role_for_user`` resolves one
    with no membership row to implicit OWNER), but promoting a user that way proves
    the superuser bypass rather than the ADMIN boundary, so this grants the explicit
    role instead.
    """

    def _grant(user: Any) -> Any:
        from trueppm_api.apps.workspace.models import (
            MemberStatus,
            Workspace,
            WorkspaceMembership,
            WorkspaceRole,
        )

        WorkspaceMembership.objects.update_or_create(
            workspace=Workspace.load(),
            user=user,
            defaults={"role": WorkspaceRole.ADMIN, "status": MemberStatus.ACTIVE},
        )
        return user

    return _grant


def pytest_configure(config: object) -> None:
    """Start a testcontainers PostgreSQL instance when DATABASE_URL is not set.

    In CI, DATABASE_URL is injected by the GitLab service block and django-environ
    picks it up from settings/dev.py.  Locally, we spin up a container and export
    the URL so that django-environ reads the same variable — pytest-django's built-in
    django_db_setup then creates the test database and runs migrations as normal.
    """
    if os.environ.get("DATABASE_URL"):
        return

    from testcontainers.postgres import PostgresContainer  # type: ignore[import-untyped]

    container = PostgresContainer("postgres:16-alpine")
    container.start()
    os.environ["DATABASE_URL"] = container.get_connection_url()
    # Container lives for the process; no explicit stop needed.
