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

A membership revocation and a project trash evict on commit the same way, so the
role is re-read at the same point; those tests revoke between the first role read
and ``group_add``. Negative control: removing the post-join role re-read makes them
fail. The ordering tests run against a real in-memory channel layer: the first
pins that ``group_add`` precedes the re-checks (moving the re-check above
``group_add`` turns it red), the second drives the other interleaving, where the
reset commits after the re-read and its eviction is queued on the joined channel.
"""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from channels.db import database_sync_to_async
from channels.layers import InMemoryChannelLayer
from django.contrib.auth import get_user_model
from django.db import connections, transaction

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.sync import consumers as consumers_module
from trueppm_api.apps.sync import ws_auth
from trueppm_api.apps.sync.consumers import (
    WS_CLOSE_FORBIDDEN,
    WS_CLOSE_UNAUTHENTICATED,
    ProjectConsumer,
)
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


def _revoke_after_first_role_read(revoke: Any) -> Any:
    """Patch ``_get_role`` so ``revoke`` commits right after the handshake's first read.

    That is the window #5167 names: the role was read as sufficient, ``group_add``
    has not run, so the eviction the revocation sends on commit reaches nobody.
    """
    real_get_role = ProjectConsumer._get_role
    calls: list[int] = []

    async def _role_then_revoke(self: Any, u: Any, pk: str) -> Any:
        role = await real_get_role(self, u, pk)
        calls.append(1)
        if len(calls) == 1:
            await database_sync_to_async(revoke)()
        return role

    return _role_then_revoke


def _soft_delete_membership(user: Any, project: Project) -> Any:
    def _revoke() -> None:
        membership = ProjectMembership.objects.get(project=project, user=user)
        membership.is_deleted = True
        membership.save()  # the real path: _evict_on_revocation fires on commit

    return _revoke


def _demote_to_viewer(user: Any, project: Project) -> Any:
    def _revoke() -> None:
        membership = ProjectMembership.objects.get(project=project, user=user)
        membership.role = Role.VIEWER
        membership.save()

    return _revoke


def _trash_project(user: Any, project: Project) -> Any:
    def _revoke() -> None:
        Project.objects.filter(pk=project.pk).update(is_deleted=True)

    return _revoke


@pytest.mark.parametrize(
    "revoke",
    [_soft_delete_membership, _demote_to_viewer, _trash_project],
    ids=["membership-removed", "demoted-to-viewer", "project-trashed"],
)
async def test_access_revoked_between_the_role_read_and_the_join_is_refused(
    revoke: Any, user: Any, project: Project
) -> None:
    consumer = _consumer(project)

    with (
        patch.object(ws_auth, "consume_ticket", new=AsyncMock(return_value=_pre_reset_claim(user))),
        patch.object(
            ProjectConsumer, "_get_role", new=_revoke_after_first_role_read(revoke(user, project))
        ),
        # The revocation's own eviction goes nowhere either way; keep it off Valkey.
        patch("channels.layers.get_channel_layer", return_value=None),
    ):
        await _connect(consumer)

    consumer.close.assert_awaited_once_with(code=WS_CLOSE_FORBIDDEN)
    group = f"project_{project.pk}"
    consumer.channel_layer.group_discard.assert_awaited_once_with(group, "test.channel")
    assert not hasattr(consumer, "group_name"), "a refused socket must not be discarded twice"
    assert not hasattr(consumer, "_user"), "a refused socket must not register presence"


class _RecordingLayer(InMemoryChannelLayer):  # type: ignore[misc]
    """A real in-memory layer that also records when the socket joins its group."""

    def __init__(self, order: list[str]) -> None:
        super().__init__()
        self.order = order

    async def group_add(self, group: str, channel: str) -> None:
        self.order.append("group_add")
        await super().group_add(group, channel)


def _recording_rechecks(order: list[str]) -> tuple[Any, Any]:
    real_recheck = ws_auth.recheck_after_join
    real_get_role = ProjectConsumer._get_role

    async def _recheck(result: Any) -> bool:
        order.append("recheck_cutoff")
        return await real_recheck(result)

    async def _get_role(self: Any, u: Any, pk: str) -> Any:
        order.append("role")
        return await real_get_role(self, u, pk)

    return _recheck, _get_role


async def _stop_keepalive(consumer: ProjectConsumer) -> None:
    task = getattr(consumer, "_presence_task", None)
    if task is not None:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


async def test_the_rechecks_run_after_the_socket_joins_its_group(
    user: Any, project: Project
) -> None:
    order: list[str] = []
    consumer = _consumer(project)
    consumer.channel_layer = _RecordingLayer(order)
    recheck, get_role = _recording_rechecks(order)

    with (
        patch.object(ws_auth, "consume_ticket", new=AsyncMock(return_value=_pre_reset_claim(user))),
        patch.object(consumers_module, "recheck_after_join", new=recheck),
        patch.object(ProjectConsumer, "_get_role", new=get_role),
    ):
        await _connect(consumer)
    await _stop_keepalive(consumer)

    consumer.close.assert_not_called()
    assert order == ["role", "group_add", "recheck_cutoff", "role"], order


async def test_reset_committing_after_the_recheck_evicts_the_joined_socket(
    user: Any, project: Project
) -> None:
    """The other interleaving: the re-read passes, then the reset commits.

    Its eviction is sent after ``group_add``, so it is queued on this socket's
    channel and closes it with 4003 once ``websocket_connect`` returns.
    """
    from trueppm_api.apps.access.signals import evict_all_live_project_sockets

    layer = InMemoryChannelLayer()
    consumer = _consumer(project)
    consumer.channel_layer = layer
    real_recheck = ws_auth.recheck_after_join

    def _reset() -> None:
        with transaction.atomic():
            mark_credentials_revoked(user)
            evict_all_live_project_sockets(user.pk)

    async def _recheck_then_reset(result: Any) -> bool:
        ok = await real_recheck(result)
        await database_sync_to_async(_reset)()
        return ok

    with (
        patch.object(ws_auth, "consume_ticket", new=AsyncMock(return_value=_pre_reset_claim(user))),
        patch.object(consumers_module, "recheck_after_join", new=_recheck_then_reset),
        patch("channels.layers.get_channel_layer", return_value=layer),
    ):
        await _connect(consumer)
    await _stop_keepalive(consumer)

    consumer.close.assert_not_called()  # it passed every check it ran
    message = await asyncio.wait_for(layer.receive("test.channel"), _TIMEOUT)
    assert message == {"type": "connection.evict", "user_id": str(user.pk)}
    await consumer.dispatch(message)
    consumer.close.assert_awaited_once_with(code=WS_CLOSE_FORBIDDEN)
