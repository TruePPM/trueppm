"""A WebSocket handshake that overlaps an open password reset cannot stay joined (#5167).

The handshake reads the account's credential cutoff with a plain read, so while a
reset's transaction is open it sees the *old* cutoff and passes. The reset evicts
live sockets only after it commits, so a handshake that joins its project group
after that eviction was sent used to stay connected on a pre-reset ticket.

The race is driven with two real database connections: the reset runs in a thread
that stamps the cutoff and holds its transaction open; the handshake authenticates
against the uncommitted state, and the reset commits (sending its eviction to a
group the socket has not joined yet) between authentication and ``group_add``.
The consumer's post-join re-check must see the committed cutoff and refuse.

Negative control: removing the ``recheck_after_join`` call from
``ProjectConsumer.websocket_connect`` makes the race test fail (the socket joins
and is accepted).
"""

from __future__ import annotations

import threading
import time
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from channels.db import database_sync_to_async
from django.contrib.auth import get_user_model
from django.db import connections, transaction

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.sync import ws_auth
from trueppm_api.apps.sync.consumers import WS_CLOSE_UNAUTHENTICATED, ProjectConsumer
from trueppm_api.core.credential_cutoff import mark_credentials_revoked

User = get_user_model()

pytestmark = [pytest.mark.django_db(transaction=True), pytest.mark.asyncio]

_TIMEOUT = 10


class _OpenReset:
    """A reset that stamps the cutoff on its own connection and commits on demand."""

    def __init__(self, user: Any) -> None:
        self.user = user
        self.stamped, self.commit, self.done = (threading.Event() for _ in range(3))

    def _run(self) -> None:
        try:
            with transaction.atomic():
                mark_credentials_revoked(self.user)
                self.stamped.set()
                assert self.commit.wait(_TIMEOUT)
        finally:
            self.done.set()
            connections.close_all()

    def start(self) -> threading.Thread:
        thread = threading.Thread(target=self._run)
        thread.start()
        assert self.stamped.wait(_TIMEOUT), "the reset never stamped its cutoff"
        return thread


def _consumer(project: Project) -> ProjectConsumer:
    consumer = ProjectConsumer()
    consumer.scope = {
        "type": "websocket",
        "path": f"/ws/v1/projects/{project.pk}/",
        "query_string": b"ticket=pre-reset",
        "url_route": {"kwargs": {"pk": str(project.pk)}},
        "headers": [],
    }
    consumer.channel_layer = AsyncMock()
    consumer.channel_name = "test.channel"
    consumer.close = AsyncMock()  # type: ignore[method-assign]
    consumer.accept = AsyncMock()  # type: ignore[method-assign]
    return consumer


async def _connect(consumer: ProjectConsumer) -> None:
    redis = AsyncMock()
    with (
        patch(
            "channels.generic.websocket.AsyncJsonWebsocketConsumer.websocket_connect",
            new=AsyncMock(),
        ),
        patch.object(ProjectConsumer, "_get_redis", new=AsyncMock(return_value=redis)),
        patch("trueppm_api.apps.sync.broadcast.abroadcast_board_event", new=AsyncMock()),
    ):
        await consumer.websocket_connect({"type": "websocket.connect"})


@pytest.fixture
def user() -> Any:
    return User.objects.create_user(username="ws_race", password="pw")


@pytest.fixture
def project(user: Any) -> Project:
    proj = Project.objects.create(
        name="P", start_date="2026-04-01", calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=proj, user=user, role=Role.MEMBER)
    return proj


def _pre_reset_claim(user: Any) -> ws_auth.TicketClaim:
    return ws_auth.TicketClaim(user_id=str(user.pk), issued_at=time.time() - 5)


async def test_handshake_during_an_open_reset_is_refused_after_it_joins(
    user: Any, project: Project
) -> None:
    reset = _OpenReset(user)
    resetter = await database_sync_to_async(reset.start)()
    consumer = _consumer(project)
    real_get_role = ProjectConsumer._get_role

    async def _role_then_commit_the_reset(self: Any, u: Any, pk: str) -> Any:
        # Authentication already ran against the uncommitted reset and passed. The
        # reset commits here, before group_add: its eviction reaches nobody.
        role = await real_get_role(self, u, pk)
        reset.commit.set()
        assert await database_sync_to_async(reset.done.wait)(_TIMEOUT)
        return role

    with (
        patch.object(ws_auth, "consume_ticket", new=AsyncMock(return_value=_pre_reset_claim(user))),
        patch.object(ProjectConsumer, "_get_role", new=_role_then_commit_the_reset),
    ):
        await _connect(consumer)
    resetter.join(_TIMEOUT)

    assert reset.done.is_set()
    consumer.close.assert_awaited_once_with(code=WS_CLOSE_UNAUTHENTICATED)
    group = f"project_{project.pk}"
    consumer.channel_layer.group_discard.assert_awaited_once_with(group, "test.channel")
    assert not hasattr(consumer, "_user"), "a refused socket must not register presence"


async def test_handshake_with_no_reset_is_accepted(user: Any, project: Project) -> None:
    consumer = _consumer(project)

    with patch.object(
        ws_auth, "consume_ticket", new=AsyncMock(return_value=_pre_reset_claim(user))
    ):
        await _connect(consumer)

    consumer.close.assert_not_called()
    consumer.channel_layer.group_discard.assert_not_called()
    assert consumer.group_name == f"project_{project.pk}"


async def test_recheck_refuses_a_deactivated_account(user: Any) -> None:
    result = ws_auth.WsAuthResult(user=user, via="ticket", issued_at=time.time())
    await database_sync_to_async(User.objects.filter(pk=user.pk).update)(is_active=False)

    assert await ws_auth.recheck_after_join(result) is False


async def test_recheck_compares_a_legacy_jwt_on_the_whole_second(user: Any) -> None:
    """The ``?token=`` path's ``iat`` has second precision, as the authenticator treats it."""
    now = time.time()
    stamped = await database_sync_to_async(mark_credentials_revoked)(user)
    inside = ws_auth.WsAuthResult(
        user=user, via="token", issued_at=float(int(stamped.timestamp())), whole_seconds=True
    )
    after = ws_auth.WsAuthResult(
        user=user, via="token", issued_at=float(int(now) + 5), whole_seconds=True
    )

    assert await ws_auth.recheck_after_join(inside) is False
    assert await ws_auth.recheck_after_join(after) is True
