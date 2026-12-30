"""Program-managed digest recipients and the signed-out opt-out (ADR-1738, #2705)."""

from __future__ import annotations

import datetime
import re
from typing import Any
from unittest.mock import patch

import pytest
from django.core import mail, signing
from django.core.cache import cache
from rest_framework.test import APIClient

from tests.apps.projects import cost_helpers as h
from tests.test_openapi_response_conformance import (
    assert_response_matches_schema,
    load_committed_schema,
)
from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.access.services import create_program
from trueppm_api.apps.notifications import digest_recipients as dr
from trueppm_api.apps.notifications.digests import send_due_digests
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationPreference,
    ProgramDigestRecipient,
    UserNotificationSettings,
)
from trueppm_api.apps.notifications.tasks import drain_notification_emails
from trueppm_api.apps.projects.models import Methodology, Program, Task, TaskStatus

pytestmark = pytest.mark.django_db

UNSUBSCRIBE = "/api/v1/digest-unsubscribe/"
#: The default slot: Sunday 17:00 in the server's zone, which the suite runs in UTC.
SUNDAY_1700 = datetime.datetime(2026, 7, 19, 17, 5, tzinfo=datetime.UTC)
NEXT_SUNDAY = SUNDAY_1700 + datetime.timedelta(days=7)


@pytest.fixture(autouse=True)
def _env(settings: Any) -> None:
    settings.FRONTEND_BASE_URL = "https://ppm.example.test"
    settings.TIME_ZONE = "UTC"
    cache.clear()


def _person(name: str) -> Any:
    who = h.user(name)
    who.email = f"{name}@example.test"
    who.is_active = True
    who.save()
    return who


def _program(name: str, owner: Any) -> Program:
    return create_program(
        name=name, description="", methodology=Methodology.HYBRID, created_by=owner
    )


@pytest.fixture
def world() -> dict[str, Any]:
    owner, sponsor = _person("dr-owner"), _person("dr-sponsor")
    prog = _program("Apollo", owner)
    ProgramMembership.objects.create(program=prog, user=sponsor, role=Role.VIEWER)
    return {"owner": owner, "sponsor": sponsor, "program": prog}


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user)
    return client


def _url(program: Program, row: Any = None) -> str:
    base = f"/api/v1/programs/{program.pk}/digest-recipients/"
    return f"{base}{row.pk}/" if row else base


def _add(world: dict[str, Any], user: Any = None, by: Any = None) -> Any:
    who = user or world["sponsor"]
    return _client(by or world["owner"]).post(
        _url(world["program"]), {"user": who.pk}, format="json"
    )


def _row(world: dict[str, Any]) -> ProgramDigestRecipient:
    return ProgramDigestRecipient.objects.create(
        program=world["program"], user=world["sponsor"], added_by=world["owner"]
    )


def _end_membership(world: dict[str, Any]) -> None:
    ProgramMembership.objects.get(program=world["program"], user=world["sponsor"]).soft_delete()


def _rejoin(world: dict[str, Any]) -> None:
    """The owner adds the person back through the members endpoint."""
    response = _client(world["owner"]).post(
        f"/api/v1/programs/{world['program'].pk}/members/",
        {"user": world["sponsor"].pk, "role": int(Role.VIEWER)},
        format="json",
    )
    assert response.status_code == 201, response.content


def _listed(world: dict[str, Any]) -> list[Any]:
    listed = _client(world["owner"]).get(_url(world["program"])).json()
    return [r["user"] for r in listed["recipients"]]


def _token(world: dict[str, Any]) -> str:
    return dr.make_unsubscribe_token(world["program"].pk, world["sponsor"].pk)


# ---------------------------------------------------------------- managing the list


def test_an_admin_adds_lists_and_removes_a_member(world: dict[str, Any]) -> None:
    created = _add(world)
    assert created.status_code == 201, created.content
    assert created.json()["added_by_name"]
    assert _add(world).status_code == 200  # already there: no second row
    listed = _client(world["owner"]).get(_url(world["program"])).json()
    assert listed["email_ready"] is True
    assert [r["user"] for r in listed["recipients"]] == [world["sponsor"].pk]
    assert "@example.test" not in str(listed)
    row = ProgramDigestRecipient.objects.get()
    assert _client(world["owner"]).delete(_url(world["program"], row)).status_code == 204
    assert not ProgramDigestRecipient.objects.exists()


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER])
def test_below_program_admin_can_neither_read_nor_change_the_list(
    world: dict[str, Any], role: Role
) -> None:
    row = _row(world)
    other = _person("dr-lower")
    ProgramMembership.objects.create(program=world["program"], user=other, role=role)
    client = _client(other)
    assert client.get(_url(world["program"])).status_code == 403
    assert _add(world, by=other).status_code == 403
    assert client.delete(_url(world["program"], row)).status_code == 403


def test_an_admin_of_another_program_reaches_nothing(world: dict[str, Any]) -> None:
    row = _row(world)
    stranger = _person("dr-stranger")
    theirs = _program("Gemini", stranger)
    client = _client(stranger)
    assert client.get(_url(world["program"])).status_code in (403, 404)
    # A row of Apollo addressed through a program they do administer.
    assert client.delete(_url(theirs, row)).status_code == 404
    assert ProgramDigestRecipient.objects.filter(pk=row.pk).exists()


def test_a_closed_program_refuses_changes(world: dict[str, Any]) -> None:
    Program.objects.filter(pk=world["program"].pk).update(is_closed=True)
    assert _add(world).status_code == 403


def test_a_non_member_and_an_unknown_user_get_the_same_refusal(world: dict[str, Any]) -> None:
    outsider = _add(world, user=_person("dr-outsider"))
    unknown = _client(world["owner"]).post(
        _url(world["program"]), {"user": 2_000_000_000}, format="json"
    )
    assert outsider.status_code == unknown.status_code == 400
    assert outsider.json() == unknown.json()
    assert outsider.json()["code"] == "not_a_member"


def test_a_free_form_address_is_not_accepted(world: dict[str, Any]) -> None:
    client = _client(world["owner"])
    for body in ({"email": "x@example.test"}, {"user": "x@example.test"}, [], {"user": None}):
        assert client.post(_url(world["program"]), body, format="json").status_code == 400
    assert not ProgramDigestRecipient.objects.exists()


@pytest.mark.parametrize(
    "body,key",
    [
        ({}, "user"),
        ({"user": 2**31}, "user"),
        ({"user": "x@example.test"}, "user"),
        ([], "non_field_errors"),
        ({"user": 2_000_000_000}, "code"),
    ],
)
def test_every_shape_of_add_refusal_matches_the_declared_400(
    world: dict[str, Any], body: Any, key: str
) -> None:
    response = _client(world["owner"]).post(_url(world["program"]), body, format="json")
    assert key in response.json()
    assert_response_matches_schema(
        load_committed_schema(),
        response,
        "/api/v1/programs/{program_pk}/digest-recipients/",
        method="post",
        status_code="400",
    )


@pytest.mark.parametrize("field,value", [("is_active", False), ("email", "")])
def test_an_unreachable_member_is_refused(world: dict[str, Any], field: str, value: Any) -> None:
    setattr(world["sponsor"], field, value)
    world["sponsor"].save()
    response = _add(world)
    assert (response.status_code, response.json()["code"]) == (400, "recipient_unreachable")


def test_nobody_is_added_when_no_unsubscribe_link_can_be_written(
    world: dict[str, Any], settings: Any
) -> None:
    settings.FRONTEND_BASE_URL = ""
    assert _add(world).json()["code"] == "unsubscribe_link_unavailable"
    assert _client(world["owner"]).get(_url(world["program"])).json()["email_ready"] is False
    _row(world)
    send_due_digests(SUNDAY_1700)
    assert not Notification.objects.exists()


# ---------------------------------------------------------------- the opt-out


def test_the_link_stops_the_email_and_an_admin_cannot_undo_it(world: dict[str, Any]) -> None:
    row = _row(world)
    response = APIClient().post(UNSUBSCRIBE, {"token": _token(world)}, format="json")
    assert response.status_code == 200
    row.refresh_from_db()
    first = row.opted_out_at
    assert first is not None
    readd = _add(world)
    assert (readd.status_code, readd.json()["code"]) == (409, "recipient_opted_out")
    assert _client(world["owner"]).delete(_url(world["program"], row)).status_code == 409
    # A replay answers the same and does not move the timestamp.
    again = APIClient().post(UNSUBSCRIBE, {"token": _token(world)}, format="json")
    assert again.json() == response.json()
    row.refresh_from_db()
    assert row.opted_out_at == first
    send_due_digests(SUNDAY_1700)
    assert not Notification.objects.exists()


def test_an_old_link_works_after_the_admin_removed_the_person(world: dict[str, Any]) -> None:
    assert APIClient().post(UNSUBSCRIBE, {"token": _token(world)}, format="json").status_code == 200
    assert _add(world).status_code == 409


@pytest.mark.parametrize("method", ["get", "head", "options", "put", "patch", "delete"])
def test_only_post_unsubscribes(world: dict[str, Any], method: str) -> None:
    """A mail scanner that prefetches the address changes nothing."""
    row = _row(world)
    getattr(APIClient(), method)(f"{UNSUBSCRIBE}?token={_token(world)}")
    row.refresh_from_db()
    assert row.opted_out_at is None


def test_a_forged_or_foreign_token_is_refused_identically(world: dict[str, Any]) -> None:
    row = _row(world)
    good = _token(world)
    payload = [str(world["program"].pk), world["sponsor"].pk]
    bad = [
        good[:-1] + ("A" if good[-1] != "A" else "B"),
        signing.dumps(payload, salt="another-purpose"),
        signing.dumps(payload),
        signing.dumps(["not-a-uuid", 1], salt=dr._TOKEN_SALT),
        signing.dumps({"p": 1}, salt=dr._TOKEN_SALT),
        "",
        "x",
    ]
    answers = [APIClient().post(UNSUBSCRIBE, {"token": t}, format="json") for t in bad]
    answers.append(APIClient().post(UNSUBSCRIBE, ["x"], format="json"))
    assert {a.status_code for a in answers} == {400}
    assert len({a.content for a in answers}) == 1
    row.refresh_from_db()
    assert row.opted_out_at is None


def test_a_valid_token_for_something_gone_looks_like_any_other(world: dict[str, Any]) -> None:
    present = APIClient().post(UNSUBSCRIBE, {"token": _token(world)}, format="json")
    gone = dr.make_unsubscribe_token(world["program"].pk, 2_000_000_000)
    missing = APIClient().post(UNSUBSCRIBE, {"token": gone}, format="json")
    assert (missing.status_code, missing.content) == (present.status_code, present.content)
    assert ProgramDigestRecipient.objects.count() == 1


# ---------------------------------------------------------------- delivery


def _late_project(program: Program, name: str) -> None:
    Task.objects.create(
        project=h.project(name, budget=None, program=program),
        name="Overdue",
        duration=1,
        early_finish=datetime.date(2026, 2, 1),
        status=TaskStatus.IN_PROGRESS,
        percent_complete=0,
    )


def test_a_recipient_is_emailed_one_program_with_a_link_that_works(world: dict[str, Any]) -> None:
    _late_project(world["program"], "Lander")
    other = _program("Gemini", world["owner"])
    ProgramMembership.objects.create(program=other, user=world["sponsor"], role=Role.VIEWER)
    _late_project(other, "Capsule")
    _row(world)
    assert send_due_digests(SUNDAY_1700) == 1
    assert send_due_digests(SUNDAY_1700 + datetime.timedelta(minutes=20)) == 0  # once a week
    notif = Notification.objects.get()
    assert notif.email_pending and notif.is_read
    assert "Apollo" in notif.subject
    assert "unsubscribe" not in notif.body  # the link is never stored in the inbox row

    drain_notification_emails()
    (message,) = mail.outbox
    assert message.to == [world["sponsor"].email]
    assert "Gemini" not in message.body + message.subject
    assert "Capsule" not in message.body
    # A program Viewer who is on no project is not told which project drives the health.
    assert "Lander" not in message.body
    link = re.search(r"https://ppm\.example\.test/digest-unsubscribe#token=(\S+)", message.body)
    assert link
    assert message.extra_headers["List-Unsubscribe"] == f"<{link.group(0)}>"
    assert "List-Unsubscribe-Post" not in message.extra_headers
    assert APIClient().post(UNSUBSCRIBE, {"token": link.group(1)}, format="json").status_code == 200
    send_due_digests(NEXT_SUNDAY)
    assert Notification.objects.count() == 1


def test_the_email_is_not_sent_outside_the_weekly_slot(world: dict[str, Any]) -> None:
    _row(world)
    assert send_due_digests(SUNDAY_1700 + datetime.timedelta(hours=1)) == 0


@pytest.mark.parametrize("sweep_while_away", [True, False])
def test_an_ex_member_gets_nothing_and_rejoining_does_not_resume_it(
    world: dict[str, Any], sweep_while_away: bool
) -> None:
    _row(world)
    _end_membership(world)
    if sweep_while_away:
        assert send_due_digests(SUNDAY_1700) == 0
        assert not ProgramDigestRecipient.objects.exists()
    _rejoin(world)
    assert _listed(world) == []
    assert not dr.deliverable_recipients().exists()
    assert send_due_digests(SUNDAY_1700) == 0
    assert not Notification.objects.exists()
    assert not ProgramDigestRecipient.objects.exists()


def test_a_membership_deleted_and_made_again_does_not_resume_it(world: dict[str, Any]) -> None:
    _row(world)
    ProgramMembership.objects.get(program=world["program"], user=world["sponsor"]).delete()
    ProgramMembership.objects.create(
        program=world["program"], user=world["sponsor"], role=Role.VIEWER
    )
    assert send_due_digests(SUNDAY_1700) == 0
    assert not ProgramDigestRecipient.objects.exists()


def test_adding_someone_again_after_they_rejoined_works(world: dict[str, Any]) -> None:
    old = _row(world)
    _end_membership(world)
    _rejoin(world)
    assert _add(world).status_code == 201  # a new row, not "already listed"
    assert ProgramDigestRecipient.objects.get().pk != old.pk
    assert _listed(world) == [world["sponsor"].pk]
    assert send_due_digests(SUNDAY_1700) == 1
    assert ProgramDigestRecipient.objects.count() == 1


def test_a_queued_email_is_not_sent_to_someone_who_left_and_rejoined(world: dict[str, Any]) -> None:
    _row(world)
    assert send_due_digests(SUNDAY_1700) == 1
    notif = Notification.objects.get()
    _end_membership(world)
    _rejoin(world)
    assert dr.email_extras(notif) is None  # the check at send time
    drain_notification_emails()  # and the one when the queue is drained
    assert not any("digest-unsubscribe" in m.body for m in mail.outbox)
    notif.refresh_from_db()
    assert not notif.email_pending


def test_a_closed_program_sends_nothing_and_keeps_its_list(world: dict[str, Any]) -> None:
    _row(world)
    Program.objects.filter(pk=world["program"].pk).update(is_closed=True)
    assert send_due_digests(SUNDAY_1700) == 0
    assert ProgramDigestRecipient.objects.count() == 1


def test_an_opt_out_survives_leaving_and_rejoining(world: dict[str, Any]) -> None:
    _row(world)
    dr.opt_out(world["program"].pk, world["sponsor"].pk)
    _end_membership(world)
    send_due_digests(SUNDAY_1700)
    assert _listed(world) == []
    _rejoin(world)
    assert send_due_digests(SUNDAY_1700) == 0
    assert ProgramDigestRecipient.objects.get().opted_out_at is not None
    assert _listed(world) == [world["sponsor"].pk]
    assert _add(world).status_code == 409


@pytest.mark.parametrize("stop", ["left", "opted_out", "removed", "deactivated"])
def test_a_queued_email_is_not_sent_after_the_person_stops(
    world: dict[str, Any], stop: str
) -> None:
    row = _row(world)
    assert send_due_digests(SUNDAY_1700) == 1
    if stop == "left":
        _end_membership(world)
    elif stop == "opted_out":
        dr.opt_out(world["program"].pk, world["sponsor"].pk)
    elif stop == "removed":
        dr.remove_recipient(row, world["owner"])
    else:
        world["sponsor"].is_active = False
        world["sponsor"].save()
    drain_notification_emails()
    assert mail.outbox == []
    assert not Notification.objects.filter(email_pending=True).exists()


def test_a_stop_between_the_queue_read_and_the_send_is_honored(world: dict[str, Any]) -> None:
    _row(world)
    send_due_digests(SUNDAY_1700)
    notif = Notification.objects.get()
    assert dr.email_extras(notif) is not None
    dr.opt_out(world["program"].pk, world["sponsor"].pk)
    assert dr.email_extras(notif) is None


def test_someone_who_already_gets_their_own_digest_is_not_sent_two(world: dict[str, Any]) -> None:
    _row(world)
    for channel in ("in_app", "email"):
        NotificationPreference.objects.update_or_create(
            user=world["sponsor"],
            event_type="program.health_digest",
            channel=channel,
            defaults={"enabled": True},
        )
    send_due_digests(SUNDAY_1700)
    assert Notification.objects.count() == 1
    assert not Notification.objects.filter(group_key__startswith=dr.GROUP_KEY_PREFIX).exists()


def test_do_not_disturb_is_respected(world: dict[str, Any]) -> None:
    _row(world)
    UserNotificationSettings.objects.create(user=world["sponsor"], dnd_enabled=True)
    assert send_due_digests(SUNDAY_1700) == 0


def test_one_failing_recipient_does_not_stop_the_next(world: dict[str, Any]) -> None:
    _row(world)
    second = _person("dr-zed")
    ProgramMembership.objects.create(program=world["program"], user=second, role=Role.VIEWER)
    ProgramDigestRecipient.objects.create(program=world["program"], user=second)
    real = dr._queue_for_recipient

    def flaky(row: Any, *args: Any) -> int:
        if row.user_id == world["sponsor"].pk:
            raise RuntimeError("boom")
        return real(row, *args)

    with patch.object(dr, "_queue_for_recipient", flaky):
        assert send_due_digests(SUNDAY_1700) == 1
    assert Notification.objects.get().recipient_id == second.pk
