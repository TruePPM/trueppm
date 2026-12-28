"""An opt-out is recorded whatever commits at the same moment (ADR-1738 B4, #2705).

Real transactions on two connections. Each test pauses the opt-out inside its transaction,
runs a rival on a second connection, and lets the rival finish only if it does not have to
wait for the opt-out's lock.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.db.models import QuerySet

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.notifications import digest_recipients as dr
from trueppm_api.apps.notifications.models import ProgramDigestRecipient
from trueppm_api.apps.projects.models import Program

pytestmark = pytest.mark.django_db(transaction=True)

#: Long enough for an unblocked rival to finish, short enough to wait out when it is blocked.
GRACE = 1.0
TIMEOUT = 15.0


class _Rival:
    """Runs ``work`` on its own thread and connection, keeping what it raised."""

    def __init__(self, work: Callable[[], Any]) -> None:
        self._work = work
        self.error: BaseException | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET lock_timeout = '10s'")
            self._work()
        except BaseException as exc:
            self.error = exc
        finally:
            connection.close()

    def start(self, wait: float) -> None:
        self._thread.start()
        self._thread.join(wait)

    def finish(self) -> None:
        self._thread.join(TIMEOUT)
        assert not self._thread.is_alive(), "the rival never finished"


@pytest.fixture
def pair(settings: Any) -> tuple[Program, Any]:
    settings.FRONTEND_BASE_URL = "https://ppm.example.test"
    user = get_user_model().objects.create_user(
        username="race-sponsor", password="pw", email="race@example.test"
    )
    program = Program.objects.create(name="Apollo")
    ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
    return program, user


def _after_the_read(monkeypatch: pytest.MonkeyPatch, rival: _Rival) -> None:
    """Start ``rival`` once the opt-out has read the row and before it writes."""
    real = QuerySet.get_or_create
    main = threading.get_ident()

    def paused(self: Any, *args: Any, **kwargs: Any) -> Any:
        result = real(self, *args, **kwargs)
        if self.model is ProgramDigestRecipient and threading.get_ident() == main:
            monkeypatch.setattr(QuerySet, "get_or_create", real)  # once only
            rival.start(GRACE)
        return result

    monkeypatch.setattr(QuerySet, "get_or_create", paused)


def _assert_refused(program: Program, user: Any) -> None:
    row = ProgramDigestRecipient.objects.get(program=program, user=user)
    assert row.opted_out_at is not None
    with pytest.raises(dr.DigestRecipientRefused) as refused:
        dr.add_recipient(program, user.pk, user)
    assert refused.value.detail["code"] == "recipient_opted_out"


def test_an_admin_removing_the_person_does_not_lose_the_opt_out(
    pair: tuple[Program, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    program, user = pair
    row = ProgramDigestRecipient.objects.create(program=program, user=user)
    rival = _Rival(lambda: dr.remove_recipient(row, user))
    _after_the_read(monkeypatch, rival)
    dr.opt_out(program.pk, user.pk)
    rival.finish()
    # The removal waited, saw the refusal and said so.
    assert isinstance(rival.error, dr.DigestRecipientRefused)
    _assert_refused(program, user)


def test_the_hourly_prune_does_not_lose_the_opt_out(
    pair: tuple[Program, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    program, user = pair
    ProgramDigestRecipient.objects.create(program=program, user=user)
    ProgramMembership.objects.get(program=program, user=user).soft_delete()
    pruned: list[int] = []
    rival = _Rival(lambda: pruned.append(dr.prune_departed_recipients()))
    _after_the_read(monkeypatch, rival)
    dr.opt_out(program.pk, user.pk)
    rival.finish()
    assert (rival.error, pruned) == (None, [0])
    assert ProgramDigestRecipient.objects.get().opted_out_at is not None


@pytest.mark.parametrize("rival_deletes", [True, False])
def test_an_opt_out_that_waits_for_a_rival_is_still_recorded(
    pair: tuple[Program, Any], rival_deletes: bool
) -> None:
    """The other order: the rival holds the row, uncommitted, when the opt-out arrives.

    A removal leaves no row to lock; an admin's add is a row the opt-out cannot see until
    its own INSERT collides with it.
    """
    program, user = pair
    if rival_deletes:
        row = ProgramDigestRecipient.objects.create(program=program, user=user)
    opting_out = _Rival(lambda: dr.opt_out(program.pk, user.pk))
    with transaction.atomic():
        if rival_deletes:
            dr.remove_recipient(row, user)
        else:
            dr.add_recipient(program, user.pk, user)
        opting_out.start(GRACE)
        assert opting_out._thread.is_alive(), "the opt-out did not wait for the rival"
    opting_out.finish()
    assert opting_out.error is None
    _assert_refused(program, user)


def test_two_first_opt_outs_at_once_leave_one_refusal(pair: tuple[Program, Any]) -> None:
    program, user = pair
    second = _Rival(lambda: dr.opt_out(program.pk, user.pk))
    with transaction.atomic():
        dr.opt_out(program.pk, user.pk)
        first = ProgramDigestRecipient.objects.get().opted_out_at
        second.start(GRACE)
    second.finish()
    assert second.error is None
    assert ProgramDigestRecipient.objects.get().opted_out_at == first
