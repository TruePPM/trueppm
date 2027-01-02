"""Personal webhooks and the two events only they receive (ADR-1810 §7).

What an event carries, and who still receives it, are the point: ids only, and nothing to
someone who may no longer read that time.
"""

from __future__ import annotations

import json
import secrets
from collections.abc import Iterator
from datetime import timedelta
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from django.test import override_settings
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from tests.apps.timetracking.report_helpers import (
    MONDAY,
    NEXT,
    WEEK,
    log,
    person,
    project,
    reports_to,
    session,
    submit,
    task,
)
from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.services import revoke_personal_durable_grants
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Program,
)
from trueppm_api.apps.timetracking import review
from trueppm_api.apps.timetracking.models import (
    ReportingLine,
    TimeEntry,
    TimeEntryChange,
    TimesheetStatus,
    TimesheetSubmission,
)
from trueppm_api.apps.webhooks.dispatch import dispatch_workspace_webhooks
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery
from trueppm_api.apps.webhooks.tasks import deliver_webhook

pytestmark = pytest.mark.django_db

URL = "/api/v1/me/webhooks/"
#: A public address, so neither registration nor delivery needs DNS.
TARGET = "https://93.184.216.34/hook"
CHANGED = "time_entry.changed"
STATUS = "timesheet.status_changed"
BOTH = [CHANGED, STATUS]


@pytest.fixture(autouse=True)
def _no_broker() -> Iterator[None]:
    with patch("trueppm_api.apps.webhooks.tasks.deliver_webhook.delay"):
        yield


@pytest.fixture
def ana() -> Any:
    return person("ana")


@pytest.fixture
def boss(ana: Any) -> Any:
    manager = person("boss")
    reports_to(ana, manager)
    return manager


def hook(owner: Any, **fields: Any) -> Webhook:
    values = {"url": TARGET, "secret": "s" * 40, "events": BOTH, "created_by": owner, "user": owner}
    return Webhook.objects.create(**{**values, **fields})


def edit(entry: TimeEntry, minutes: int = 90) -> TimeEntryChange:
    entry.minutes = minutes
    entry.save()
    return TimeEntryChange.objects.filter(entry_id=entry.pk).latest("entry_version")


def sent_to(webhook: Webhook, event: str | None = None) -> list[dict[str, Any]]:
    rows = WebhookDelivery.objects.filter(webhook=webhook).order_by("sequence_number")
    if event:
        rows = rows.filter(event_type=event)
    return [row.payload for row in rows]


def attempt(delivery: WebhookDelivery, status: int = 200) -> MagicMock:
    """Run one delivery attempt; the returned mock is the request the receiver would get."""
    response = MagicMock(status=status)
    response.__enter__.return_value = response
    with patch(
        "trueppm_api.apps.webhooks.tasks._personal_opener.open", return_value=response
    ) as opened:
        deliver_webhook.run(str(delivery.pk))
    delivery.refresh_from_db()
    return opened


def token_client(owner: Any, *scopes: str) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        name="t",
        token_hash=sha256_hex(raw),
        token_prefix=raw[:8],
        created_by=owner,
        owner=owner,
        scopes=list(scopes),
        expires_at=timezone.now() + timedelta(days=30),
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


# --- which webhooks take which events ---------------------------------------------


def test_only_personal_scope_takes_these_events(ana: Any) -> None:
    program = Program.objects.create(name="Prog")
    ProgramMembership.objects.create(program=program, user=ana, role=Role.ADMIN)
    made = project("P", program=program)
    ProjectMembership.objects.create(project=made, user=ana, role=Role.ADMIN)
    client = session(ana)

    for event in BOTH:
        body = {"url": TARGET, "events": [event]}
        for scope in (f"projects/{made.pk}", f"programs/{program.pk}"):
            refused = client.post(f"/api/v1/{scope}/webhooks/", body, format="json")
            assert refused.status_code == 400
            assert "Only a personal webhook" in str(refused.data["events"])
        created = client.post(URL, body, format="json")
        assert created.status_code == 201, created.data
        assert created.data["user"] == ana.pk
        assert created.data["project"] is None and created.data["program"] is None
        assert created.data["secret"]

    for other in ("task.created", "time_entry.logged", "capabilities.changed"):
        refused = client.post(URL, {"url": TARGET, "events": [CHANGED, other]}, format="json")
        assert refused.status_code == 400
        assert other in str(refused.data["events"])
    mine = client.get(URL).data["results"][0]["id"]
    patched = client.patch(f"{URL}{mine}/", {"events": ["task.created"]}, format="json")
    assert patched.status_code == 400


def test_project_webhook_never_gets_them(ana: Any) -> None:
    """Not even one whose row lists the events, written past the API."""
    program = Program.objects.create(name="Prog")
    ProgramMembership.objects.create(program=program, user=ana, role=Role.OWNER)
    made = project("P", program=program)
    ProjectMembership.objects.create(project=made, user=ana, role=Role.OWNER)
    shared = [hook(ana, user=None, project=made), hook(ana, user=None, program=program)]
    mine = hook(ana)

    edit(log(ana, task(made)))
    review.submit_week(user=ana, week_start=MONDAY)

    assert [sent_to(webhook) for webhook in shared] == [[], []]
    assert len(sent_to(mine)) == 2


def test_personal_webhook_gets_no_workspace_event(ana: Any) -> None:
    mine = hook(ana, events=["capabilities.changed"])
    dispatch_workspace_webhooks("capabilities.changed", {"name": "x"})
    assert sent_to(mine) == []


def test_a_webhook_has_exactly_one_scope(ana: Any) -> None:
    made = project("P")
    for scope in ({"project": made}, {"user": None}):
        with pytest.raises(IntegrityError, match="webhook_scope_xor"), transaction.atomic():
            hook(ana, **scope)


# --- what they carry --------------------------------------------------------------


def test_payload_is_ids_only(ana: Any) -> None:
    mine = hook(ana)
    entry = log(ana, task(project("Secret project", ana)), note="private note")
    change = edit(entry)
    review.submit_week(user=ana, week_start=MONDAY)

    assert sent_to(mine) == [
        {"id": str(entry.pk), "change": str(change.pk), "_meta": {"sequence": 1}},
        {"user": ana.pk, "week_start": WEEK, "_meta": {"sequence": 2}},
    ]
    first = WebhookDelivery.objects.get(webhook=mine, sequence_number=1)
    request = attempt(first).call_args.args[0]
    assert json.loads(request.data) == first.payload
    assert request.get_header("X-trueppm-event") == CHANGED
    assert request.get_header("X-trueppm-signature-v2").startswith("t=")


def test_slack_format_says_nothing_about_the_time(ana: Any) -> None:
    mine = hook(ana, format="slack")
    edit(log(ana, task(project("Secret project", ana)), note="private note"))
    (body,) = sent_to(mine)
    text = json.dumps(body)
    assert "Time entry changed" in text
    assert not any(word in text for word in ("Secret", "private", "Pour"))
    # The stored body holds no ids to check, so the right to it must still be found.
    assert attempt(WebhookDelivery.objects.get(webhook=mine)).called


def test_every_edit_and_deletion_is_sent_once_and_creation_is_not(ana: Any) -> None:
    mine = hook(ana)
    entry = log(ana, None, category="pto")
    assert sent_to(mine) == []
    edit(entry)
    entry.save()  # changes nothing
    entry.soft_delete(actor=ana)
    steps = TimeEntryChange.objects.order_by("entry_version").values_list("pk", flat=True)
    assert [p["change"] for p in sent_to(mine)] == [str(pk) for pk in steps]
    assert len(steps) == 2


def test_an_entry_removed_by_a_cascade_is_sent_after_the_commit(
    ana: Any, django_capture_on_commit_callbacks: Any
) -> None:
    mine = hook(ana)
    made = project("P", ana)
    entry = log(ana, task(made))
    with django_capture_on_commit_callbacks(execute=True):
        made.tasks.all().delete()
        assert sent_to(mine) == []
    assert [p["id"] for p in sent_to(mine)] == [str(entry.pk)]


def test_a_cascade_looks_up_webhooks_once_per_person(
    ana: Any, boss: Any, django_capture_on_commit_callbacks: Any
) -> None:
    mine = hook(ana)
    made = project("P", ana, boss)
    on = task(made)
    for owner in (ana, boss):
        for _ in range(3):
            log(owner, on)
    with (
        CaptureQueriesContext(connection) as captured,
        django_capture_on_commit_callbacks(execute=True),
    ):
        made.tasks.all().delete()
    assert len(sent_to(mine)) == 3
    assert len([q for q in captured if 'FROM "webhooks_webhook"' in q["sql"]]) == 2


def test_deleting_an_account_with_a_personal_webhook_works(
    ana: Any, boss: Any, django_capture_on_commit_callbacks: Any
) -> None:
    """Its time and its webhook go in one cascade, which must not write a delivery to either."""
    hook(ana)
    bosses = hook(boss)
    submit(ana)
    log(ana, None, category="pto")
    with django_capture_on_commit_callbacks(execute=True):
        ana.delete()
        connection.check_constraints()
    assert list(Webhook.objects.all()) == [bosses]
    assert not WebhookDelivery.objects.exists()


def test_a_failing_webhook_does_not_undo_the_edit(ana: Any) -> None:
    hook(ana)
    entry = log(ana, None, category="pto")
    with patch("trueppm_api.apps.webhooks.personal._create_and_enqueue", side_effect=RuntimeError):
        edit(entry, minutes=33)
    entry.refresh_from_db()
    assert entry.minutes == 33


def test_an_edit_costs_one_query_without_a_personal_webhook(ana: Any, boss: Any) -> None:
    entry = log(ana, None, category="pto")
    with CaptureQueriesContext(
        connection,
    ) as captured:
        edit(entry)
    assert len([q for q in captured if "webhooks_webhook" in q["sql"]]) == 1


# --- who receives them ------------------------------------------------------------


def test_reviewer_gets_changes_only_after_submit(ana: Any, boss: Any) -> None:
    theirs = hook(boss)
    entry = log(ana, None, category="pto")
    edit(entry, 10)
    assert sent_to(theirs) == []

    submit(ana)
    change = edit(entry, 20)
    assert [p["change"] for p in sent_to(theirs, CHANGED)] == [str(change.pk)]

    TimesheetSubmission.objects.update(status=TimesheetStatus.DRAFT)
    edit(entry, 30)
    assert len(sent_to(theirs, CHANGED)) == 1

    # A change in a week that was never submitted is not theirs because another week was.
    TimesheetSubmission.objects.update(status=TimesheetStatus.SUBMITTED)
    edit(log(ana, None, category="pto", day=NEXT), 40)
    assert len(sent_to(theirs, CHANGED)) == 1


def test_reviewer_gets_the_status_of_a_week_they_can_read(ana: Any, boss: Any) -> None:
    theirs, hers = hook(boss), hook(ana)
    review.submit_week(user=ana, week_start=MONDAY)
    review.return_week(reviewer=boss, user_id=ana.pk, week_start=MONDAY, reason="Look")
    review.withdraw_week(user=ana, week_start=MONDAY)
    review.submit_week(user=ana, week_start=MONDAY)
    review.approve_week(reviewer=boss, user_id=ana.pk, week_start=MONDAY)
    # Withdrawn is a draft again, and a draft week is hers alone.
    assert len(sent_to(hers, STATUS)) == 5
    assert len(sent_to(theirs, STATUS)) == 4


def test_nobody_else_gets_them(ana: Any, boss: Any) -> None:
    grand = person("grand")
    reports_to(boss, grand)
    peer = person("peer")
    reports_to(peer, boss)
    admin = person("admin", is_staff=True, is_superuser=True)
    others = [hook(user) for user in (grand, peer, admin)]
    submit(ana)
    edit(log(ana, None, category="pto"))
    review.withdraw_week(user=ana, week_start=MONDAY)
    assert [sent_to(webhook) for webhook in others] == [[], [], []]


def test_former_manager_is_dropped_before_delivery(ana: Any, boss: Any) -> None:
    theirs = hook(boss)
    submit(ana)
    edit(log(ana, None, category="pto"))
    review.withdraw_week(user=ana, week_start=MONDAY)
    review.submit_week(user=ana, week_start=MONDAY)
    waiting = list(WebhookDelivery.objects.filter(webhook=theirs))
    assert {row.event_type for row in waiting} == set(BOTH)

    ReportingLine.objects.filter(user=ana).delete()

    for row in waiting:
        assert not attempt(row).called
        assert (row.status, row.attempt_count) == ("failed", 0)
    theirs.refresh_from_db()
    assert theirs.consecutive_failures == 0

    # Neither the log nor a replay gives them what was held back.
    client = session(boss)
    listed = client.get(f"{URL}{theirs.pk}/deliveries/").data["results"]
    assert [row["payload"] for row in listed] == [{}, {}]
    replayed = client.post(f"{URL}{theirs.pk}/deliveries/{waiting[0].pk}/replay/")
    assert replayed.status_code == 202
    assert not attempt(waiting[0]).called


def test_the_right_is_checked_before_a_retry_too(ana: Any, boss: Any) -> None:
    theirs = hook(boss)
    submit(ana)
    edit(log(ana, None, category="pto"))
    row = WebhookDelivery.objects.get(webhook=theirs)
    with (
        patch.object(deliver_webhook, "retry", side_effect=RuntimeError("retry")),
        pytest.raises(RuntimeError, match="retry"),
    ):
        attempt(row, status=503)
    row.refresh_from_db()
    assert (row.status, row.attempt_count) == ("pending", 1)

    TimesheetSubmission.objects.update(status=TimesheetStatus.DRAFT)
    assert not attempt(row).called
    assert row.status == "failed"


def test_a_delivery_that_cannot_be_checked_is_not_sent(ana: Any) -> None:
    mine = hook(ana)
    edit(log(ana, None, category="pto"))
    WebhookDelivery.objects.update(subject=None)
    assert not attempt(WebhookDelivery.objects.get(webhook=mine)).called


def test_an_inactive_registrant_gets_nothing(ana: Any) -> None:
    mine = hook(ana)
    entry = log(ana, None, category="pto")
    edit(entry)
    get_user_model().objects.filter(pk=ana.pk).update(is_active=False)
    assert not attempt(WebhookDelivery.objects.get(webhook=mine)).called
    edit(entry, 15)
    assert WebhookDelivery.objects.filter(webhook=mine).count() == 1


# --- the routes -------------------------------------------------------------------


def test_sixth_is_refused(ana: Any) -> None:
    client = session(ana)
    body = {"url": TARGET, "events": BOTH}
    made = [client.post(URL, body, format="json") for _ in range(5)]
    assert {r.status_code for r in made} == {201}
    sixth = client.post(URL, body, format="json")
    assert sixth.status_code == 400
    assert sixth.data["code"] == "webhook_limit_reached"
    assert Webhook.objects.filter(user=ana).count() == 5

    # One person's five do not count against another's, and deleting one makes room.
    assert session(person("ben")).post(URL, body, format="json").status_code == 201
    assert client.delete(f"{URL}{made[0].data['id']}/").status_code == 204
    assert client.post(URL, body, format="json").status_code == 201


def test_token_cannot_create_one(ana: Any) -> None:
    mine = hook(ana)
    body = {"url": TARGET, "events": BOTH}
    # `webhooks:manage` is recognized only on project and program webhooks.
    for scope in (SCOPE_API_FULL, SCOPE_MCP_READ, SCOPE_WEBHOOKS_MANAGE):
        client = token_client(ana, scope)
        answers = [
            client.post(URL, body, format="json"),
            client.get(URL),
            client.get(f"{URL}{mine.pk}/"),
            client.patch(f"{URL}{mine.pk}/", {"is_active": False}, format="json"),
            client.get(f"{URL}{mine.pk}/deliveries/"),
            client.post(f"{URL}{mine.pk}/test/"),
            client.delete(f"{URL}{mine.pk}/"),
        ]
        assert {answer.status_code for answer in answers} <= {401, 403}, scope
    assert APIClient().get(URL).status_code == 401
    assert list(Webhook.objects.all()) == [mine]


def test_another_persons_webhook_is_not_found(ana: Any, boss: Any) -> None:
    mine = hook(ana)
    edit(log(ana, None, category="pto"))
    row = WebhookDelivery.objects.get()
    row.status = "failed"
    row.save()
    client = session(boss)
    assert client.get(URL).data["results"] == []
    one = f"{URL}{mine.pk}/"
    assert client.get(one).status_code == 404
    assert client.patch(one, {"url": TARGET}, format="json").status_code == 404
    assert client.delete(one).status_code == 404
    assert client.post(f"{one}test/").status_code == 404
    assert client.get(f"{one}deliveries/").status_code == 404
    assert client.post(f"{one}deliveries/{row.pk}/replay/").status_code == 404


def test_a_project_webhook_is_not_reachable_through_the_personal_route(ana: Any) -> None:
    made = project("P")
    ProjectMembership.objects.create(project=made, user=ana, role=Role.ADMIN)
    shared = hook(ana, user=None, project=made, events=["task.created"])
    assert session(ana).get(f"{URL}{shared.pk}/").status_code == 404
    mine = hook(ana)
    listed = session(ana).get(f"/api/v1/projects/{made.pk}/webhooks/{mine.pk}/")
    assert listed.status_code == 404


def test_owner_reads_url_log_and_test_ping(ana: Any) -> None:
    mine = hook(ana)
    client = session(ana)
    got = client.get(f"{URL}{mine.pk}/").data
    assert got["url"] == TARGET and "secret" not in got
    edit(log(ana, None, category="pto"))
    (row,) = client.get(f"{URL}{mine.pk}/deliveries/").data["results"]
    assert set(row["payload"]) == {"id", "change", "_meta"}
    assert "subject" not in row

    ping = client.post(f"{URL}{mine.pk}/test/")
    assert ping.status_code == 202
    sent = attempt(WebhookDelivery.objects.get(pk=ping.data["delivery_id"]))
    assert json.loads(sent.call_args.args[0].data)["event"] == "ping"


def test_allowed_hosts_do_not_apply(ana: Any) -> None:
    """An operator's exemption is trust in project admins, and anyone can make one of these."""
    made = project("P")
    ProjectMembership.objects.create(project=made, user=ana, role=Role.ADMIN)
    inside = "https://10.0.0.5/hook"
    client = session(ana)
    with override_settings(EGRESS_ALLOWLISTED_HOSTS_WEBHOOKS=["10.0.0.5"]):
        allowed = client.post(
            f"/api/v1/projects/{made.pk}/webhooks/",
            {"url": inside, "events": ["task.created"]},
            format="json",
        )
        assert allowed.status_code == 201
        refused = client.post(URL, {"url": inside, "events": BOTH}, format="json")
        assert refused.status_code == 400 and "url" in refused.data

        mine = hook(ana, url=inside)
        edit(log(ana, None, category="pto"))
        row = WebhookDelivery.objects.get(webhook=mine)
        assert not attempt(row).called
        assert row.status == "failed"


def test_the_connection_honors_no_allowed_host_either(ana: Any) -> None:
    from trueppm_api.apps.integrations.http import EgressBlocked
    from trueppm_api.apps.webhooks.tasks import _personal_opener

    with (
        override_settings(EGRESS_ALLOWLISTED_HOSTS_WEBHOOKS=["10.0.0.5"]),
        pytest.raises(EgressBlocked),
    ):
        _personal_opener.open("https://10.0.0.5/hook", timeout=1)


def test_a_credential_sweep_switches_it_off(ana: Any) -> None:
    mine = hook(ana)
    revoke_personal_durable_grants(ana)
    mine.refresh_from_db()
    assert mine.is_active is False
