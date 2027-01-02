"""Time read from Jira: the live copy, the week, and what submitting fixes (ADR-1813, #5673).

The rule under test throughout: once a week is submitted, nothing Jira says and no switch
the person uses moves its hours.
"""

from __future__ import annotations

import re
import secrets
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.services import hard_delete_projects
from trueppm_api.apps.integrations.jira_worklogs import TIME_STATUS_OK, TIME_STATUS_PARTIAL
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
)
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    InboundTaskLink,
    Project,
    Task,
)
from trueppm_api.apps.timetracking import external_time, views
from trueppm_api.apps.timetracking.external_time import (
    ExternalWorklog,
    apply_span,
    record_status,
    report_minutes,
    set_reading,
)
from trueppm_api.apps.timetracking.models import (
    ExternalTimeEntry,
    ExternalTimeState,
    ReportingLine,
    SubmittedExternalTime,
    TimeEntry,
    TimesheetSubmission,
)
from trueppm_api.apps.timetracking.review import week_digest

User = get_user_model()
pytestmark = pytest.mark.django_db

URL = "/api/v1/me/time-entries/"
TODAY = timezone.now().date()
# Last week, so that every day of it is in the past whatever day the suite runs on.
MONDAY = TODAY - timedelta(days=TODAY.weekday() + 7)
TUESDAY = MONDAY + timedelta(days=1)
SUNDAY = MONDAY + timedelta(days=6)
WEEK = {"start": MONDAY.isoformat(), "end": SUNDAY.isoformat()}
SRC = Path(external_time.__file__).parents[2]


def _log(
    number: int, minutes: int = 90, day: date = MONDAY, key: str = "MT-118", hour: int = 9
) -> ExternalWorklog:
    return ExternalWorklog(
        external_id=str(number),
        issue_key=key,
        title="Anchor spec",
        url=f"https://example.atlassian.net/browse/{key}",
        started_at=datetime(day.year, day.month, day.day, hour, tzinfo=UTC),
        minutes=minutes,
    )


def _pull(
    user: Any,
    *rows: ExternalWorklog,
    complete: bool = True,
    account: str = "acc-1",
    zone: str = "UTC",
    start: date = MONDAY,
    end: date = SUNDAY,
) -> None:
    """What the worker does for one span of days."""
    with transaction.atomic():
        apply_span(
            user_id=user.pk,
            source="jira",
            account_ref=account,
            time_zone=zone,
            start=start,
            end=end,
            rows=rows,
            complete=complete,
        )
    status = TIME_STATUS_OK if complete else TIME_STATUS_PARTIAL
    with transaction.atomic():
        record_status(user_id=user.pk, source="jira", status=status)


def _switch(user: Any, *, on: bool) -> None:
    with transaction.atomic():
        set_reading(user_id=user.pk, source="jira", enabled=on)


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _agent(user: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        name="t",
        token_hash=sha256_hex(raw),
        token_prefix=raw[:8],
        created_by=user,
        owner=user,
        scopes=[SCOPE_MCP_READ],
        expires_at=timezone.now() + timedelta(days=30),
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _read(client: APIClient, **params: str) -> dict[str, Any]:
    resp = client.get(URL, params or WEEK)
    assert resp.status_code == 200, resp.data
    return dict(resp.json())


def _jira(body: dict[str, Any]) -> list[dict[str, Any]]:
    return [row for row in body["results"] if row["source"] == "jira"]


def _submit(user: Any) -> None:
    resp = _client(user).post(f"/api/v1/me/timesheets/{MONDAY.isoformat()}/submit/")
    assert resp.status_code == 200, resp.data


def _review(manager: Any, user: Any, action: str, **body: str) -> Any:
    path = f"/api/v1/me/reports/{user.pk}/timesheets/{MONDAY.isoformat()}/{action}/"
    return _client(manager).post(path, body, format="json")


def _approve(manager: Any, user: Any) -> None:
    resp = _review(manager, user, "approve")
    assert resp.status_code == 200, resp.data


def _inbox(user: Any) -> int:
    return Notification.objects.filter(
        recipient=user, event_type=NotificationEventType.TIMESHEET_EXTERNAL_CHANGED
    ).count()


@pytest.fixture
def manager() -> Any:
    return User.objects.create_user(username="manager", password="pw")


@pytest.fixture
def me(manager: Any) -> Any:
    """Someone with a manager, who has just turned reading on."""
    user = User.objects.create_user(username="aisha", password="pw")
    ReportingLine.objects.create(user=user, manager=manager)
    _switch(user, on=True)
    return user


@pytest.fixture
def task(me: Any) -> Task:
    calendar, _ = Calendar.objects.get_or_create(name="Standard")
    project = Project.objects.create(
        name="Riverside", start_date=date(2026, 1, 1), calendar=calendar
    )
    ProjectMembership.objects.create(project=project, user=me, role=Role.MEMBER)
    return Task.objects.create(project=project, name="Structural review", duration=1)


def _match(task: Task, key: str = "MT-118") -> None:
    """The project's link from the issue, and the match the next read would make of it."""
    InboundTaskLink.objects.create(project=task.project, task=task, source="jira", external_id=key)
    ExternalTimeEntry.objects.filter(issue_key=key).update(task=task)


# ---------------------------------------------------------------------------
# The live copy
# ---------------------------------------------------------------------------


def test_totals_include_jira(me: Any, task: Task) -> None:
    TimeEntry.objects.create(task=task, user=me, minutes=30, entry_date=MONDAY)
    _pull(me, _log(1, 90), _log(2, 45, TUESDAY, key="MT-7"))
    _match(task, "MT-7")
    body = _read(_client(me))
    monday, tuesday = MONDAY.isoformat(), TUESDAY.isoformat()
    assert body["totals"]["by_day"] == {monday: 120, tuesday: 45}
    assert body["totals"]["week_minutes"] == 165
    assert body["totals"]["by_cell"] == {
        f"{task.pk}|{monday}": 30,
        f"jira:MT-118|{monday}": 90,
        f"{task.pk}|{tuesday}": 45,
    }
    unmatched, matched = _jira(body)
    assert unmatched["external"] == {
        "key": "MT-118",
        "title": "Anchor spec",
        "title_withheld": False,
        "url": "https://example.atlassian.net/browse/MT-118",
    }
    assert (unmatched["task"], unmatched["category"], unmatched["read_only"]) == (
        None,
        "task",
        True,
    )
    assert (matched["task"], matched["project_name"]) == (str(task.pk), "Riverside")
    # The same fields on every row, so a typed client needs one shape.
    (entry,) = [row for row in body["results"] if row["source"] == "manual"]
    assert entry.keys() == unmatched.keys()
    assert entry["external"] is None
    external = body["external"]
    assert external.pop("as_of") is not None
    assert external == {
        "source": "jira",
        "enabled": True,
        "status": "ok",
        "skipped_issues": 0,
        "range_minutes": 135,
        "changed_since_submit": False,
    }


def test_today_is_counted_in_the_zone_of_the_jira_profile(me: Any) -> None:
    now = timezone.now()
    zone = "Pacific/Kiritimati"  # UTC+14: most of the day it is already tomorrow there.
    from zoneinfo import ZoneInfo

    there = now.astimezone(ZoneInfo(zone)).date()
    row = ExternalWorklog("1", "MT-1", "", "", now, 20)
    _pull(me, row, zone=zone, start=there, end=there)
    day = there.isoformat()
    assert _read(_client(me), start=day, end=day)["totals"]["today_minutes"] == 20


def test_never_turned_on_says_nothing_and_costs_one_query(manager: Any) -> None:
    body = _read(_client(manager))
    assert body["external"] is None
    assert body["double_counted"] is None
    with CaptureQueriesContext(connection) as queries:
        _read(_client(manager))
    assert sum("external_time" in query["sql"] for query in queries) == 1


def test_query_count_does_not_grow_with_rows_or_weeks(me: Any, task: Task) -> None:
    client = _client(me)
    _pull(me, _log(1))
    _match(task)
    _submit(me)
    with CaptureQueriesContext(connection) as few:
        _read(client)
    older = [_log(n, day=MONDAY - timedelta(days=n), key=f"MT-{n}") for n in range(2, 40)]
    start = MONDAY - timedelta(days=45)
    _pull(me, _log(1), *older, start=start)
    ExternalTimeEntry.objects.update(task=task)
    with CaptureQueriesContext(connection) as many:
        assert len(_jira(_read(client, start=start.isoformat(), end=WEEK["end"]))) == 39
    assert len(many) == len(few)


def test_a_repeat_updates_and_a_complete_span_removes(me: Any) -> None:
    _pull(me, _log(1, 90), _log(2, 30))
    (kept,) = ExternalTimeEntry.objects.filter(external_id="1").values_list("pk", flat=True)
    outside = MONDAY - timedelta(days=1)
    _pull(me, _log(3, 15, outside), start=outside, end=outside)
    _pull(me, _log(1, 60))
    rows = ExternalTimeEntry.objects.order_by("external_id")
    assert [(row.external_id, row.minutes) for row in rows] == [("1", 60), ("3", 15)]
    assert rows[0].pk == kept


def test_a_repeat_keeps_the_match(me: Any, task: Task) -> None:
    _pull(me, _log(1))
    _match(task)
    _pull(me, _log(1, 60))
    assert ExternalTimeEntry.objects.get().task_id == task.pk


def test_incomplete_span_never_removes(me: Any) -> None:
    _pull(me, _log(1, 90), _log(2, 30))
    _pull(me, _log(1, 60), _log(3, 10), complete=False)
    minutes = dict(ExternalTimeEntry.objects.values_list("external_id", "minutes"))
    assert minutes == {"1": 60, "2": 30, "3": 10}
    assert _read(_client(me))["external"]["status"] == "partial"


def test_the_day_is_the_one_in_the_jira_profile(me: Any) -> None:
    late = _log(1, hour=23)
    _pull(me, late, zone="Europe/Berlin")
    assert ExternalTimeEntry.objects.get().entry_date == TUESDAY


def test_worklog_longer_than_a_day(me: Any) -> None:
    _pull(me, _log(1, 3000))
    _submit(me)
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == 3000
    assert SubmittedExternalTime.objects.get().minutes == 3000


def test_the_longest_accepted_key_and_address_fit(me: Any) -> None:
    key = f"{'A' * 64}-{'9' * 18}"
    base = "https://" + "h" * 504
    _pull(
        me,
        ExternalWorklog("9" * 64, key, "t" * 255, f"{base}/browse/{key}", timezone.now(), 1),
        start=TODAY,
        end=TODAY,
    )
    assert ExternalTimeEntry.objects.get().issue_key == key


def test_another_account_replaces_the_copy(me: Any) -> None:
    _pull(me, _log(1))
    _submit(me)
    _pull(me, _log(2, 5, TUESDAY), complete=False, account="acc-2")
    assert list(ExternalTimeEntry.objects.values_list("external_id", flat=True)) == ["2"]
    # The submitted week was another account's time, so it says nothing about this one's.
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == 90
    assert body["external"]["changed_since_submit"] is False


def test_a_failed_read_keeps_the_copy_and_its_age(me: Any) -> None:
    _pull(me, _log(1))
    before = ExternalTimeState.objects.get().as_of
    with transaction.atomic():
        record_status(user_id=me.pk, source="jira", status="auth_failed", skipped=0)
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == 90
    assert body["external"]["status"] == "auth_failed"
    assert ExternalTimeState.objects.get().as_of == before


def test_nothing_is_stored_while_reading_is_off(me: Any) -> None:
    _switch(me, on=False)
    _pull(me, _log(1))
    assert not ExternalTimeEntry.objects.exists()
    assert _read(_client(me))["external"]["status"] is None


def test_off_and_on_again_clears_and_on_twice_does_not(me: Any) -> None:
    _pull(me, _log(1))
    _switch(me, on=True)
    assert ExternalTimeEntry.objects.count() == 1
    with transaction.atomic():
        for enabled in (False, True):
            set_reading(user_id=me.pk, source="jira", enabled=enabled)
    assert not ExternalTimeEntry.objects.exists()
    state = ExternalTimeState.objects.get()
    assert (state.as_of, state.account_ref, state.enabled_at is None) == (None, "", False)


def test_turning_off_what_was_never_on_leaves_no_trace(manager: Any) -> None:
    _switch(manager, on=False)
    assert not ExternalTimeState.objects.exists()


# ---------------------------------------------------------------------------
# Submitting and approving
# ---------------------------------------------------------------------------


def test_submitted_week_ignores_later_changes(me: Any, manager: Any) -> None:
    _pull(me, _log(1, 90), _log(2, 30))
    _submit(me)
    _pull(me, _log(1, 600))
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == 120
    (row,) = _jira(body)  # one row per issue and day
    assert (row["minutes"], row["external"]["title"]) == (120, "Anchor spec")
    assert body["external"]["changed_since_submit"] is True
    # The reviewer approves what was submitted, and that does not move it either.
    _approve(manager, me)
    assert _read(_client(me))["totals"]["week_minutes"] == 120


def test_a_change_undone_in_jira_is_no_longer_a_change(me: Any) -> None:
    _pull(me, _log(1, 90))
    _submit(me)
    for minutes, changed in ((60, True), (90, False)):
        _pull(me, _log(1, minutes))
        assert _read(_client(me))["external"]["changed_since_submit"] is changed


def test_a_part_of_a_week_is_compared_as_a_whole(me: Any) -> None:
    _pull(me, _log(1, 90), _log(2, 30, TUESDAY))
    _submit(me)
    _pull(me, _log(1, 90), _log(2, 31, TUESDAY))
    body = _read(_client(me), start=MONDAY.isoformat(), end=MONDAY.isoformat())
    assert body["totals"]["week_minutes"] == 90
    assert body["external"]["changed_since_submit"] is True


def test_approved_week_flags_once_in_inbox(me: Any, manager: Any) -> None:
    _pull(me, _log(1))
    _submit(me)
    _approve(manager, me)
    _pull(me, _log(1))
    assert _inbox(me) == 0
    for minutes in (60, 90, 30):
        _pull(me, _log(1, minutes))
    assert _inbox(me) == 1
    assert _inbox(manager) == 0
    assert _read(_client(me))["totals"]["week_minutes"] == 90
    note = Notification.objects.get(event_type=NotificationEventType.TIMESHEET_EXTERNAL_CHANGED)
    assert "MT-118" not in note.subject + note.body
    # The web opens the week named here (`NotificationRow.tsx`).
    assert re.search(r"week of \d{4}-\d{2}-\d{2}$", note.subject)


def test_a_change_before_approval_reaches_the_inbox_at_approval(me: Any, manager: Any) -> None:
    _pull(me, _log(1))
    _submit(me)
    _pull(me, _log(1, 60))
    assert _inbox(me) == 0
    _approve(manager, me)
    assert _inbox(me) == 1
    _pull(me, _log(1, 30))
    assert _inbox(me) == 1


def test_the_inbox_item_can_be_switched_off(me: Any, manager: Any) -> None:
    NotificationPreference.objects.update_or_create(
        user=me,
        event_type=NotificationEventType.TIMESHEET_EXTERNAL_CHANGED,
        channel=NotificationChannel.IN_APP,
        defaults={"enabled": False},
    )
    _pull(me, _log(1))
    _submit(me)
    _approve(manager, me)
    _pull(me, _log(1, 60))
    assert _inbox(me) == 0
    assert _read(_client(me))["external"]["changed_since_submit"] is True


def test_week_submitted_before_opt_in_is_not_flagged(me: Any, manager: Any) -> None:
    _switch(me, on=False)
    _submit(me)
    _approve(manager, me)
    _switch(me, on=True)
    _pull(me, _log(1))
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == 0
    assert body["external"]["changed_since_submit"] is False
    assert TimesheetSubmission.objects.get().external_as_of is None
    assert _inbox(me) == 0


def test_hours_that_arrive_after_submitting_right_after_opting_in_are_a_change(me: Any) -> None:
    _submit(me)
    _pull(me, _log(1))
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == 0
    assert body["external"]["changed_since_submit"] is True


@pytest.mark.parametrize(
    ("state", "minutes"), [("open", 0), ("returned", 0), ("submitted", 90), ("approved", 90)]
)
def test_turning_off_by_week_state(me: Any, manager: Any, state: str, minutes: int) -> None:
    _pull(me, _log(1))
    if state != "open":
        _submit(me)
    if state == "returned":
        assert _review(manager, me, "return", reason="Friday").status_code == 200
    if state == "approved":
        _approve(manager, me)
    _switch(me, on=False)
    assert not ExternalTimeEntry.objects.exists()
    body = _read(_client(me))
    assert body["totals"]["week_minutes"] == minutes
    assert body["external"]["enabled"] is False
    assert body["external"]["changed_since_submit"] is False
    # Turned on again, the copy starts empty. That is not a change in Jira.
    _switch(me, on=True)
    _pull(me, complete=False)
    assert _read(_client(me))["external"]["changed_since_submit"] is False
    assert _inbox(me) == 0


def test_submitting_again_replaces_the_copy_and_withdrawing_removes_it(me: Any) -> None:
    _pull(me, _log(1, 90))
    _submit(me)
    _pull(me, _log(1, 60))
    _submit(me)
    assert SubmittedExternalTime.objects.get().minutes == 60
    assert _read(_client(me))["external"]["changed_since_submit"] is False
    path = f"/api/v1/me/timesheets/{MONDAY.isoformat()}/submit/"
    assert _client(me).delete(path).status_code == 204
    assert not SubmittedExternalTime.objects.exists()
    assert TimesheetSubmission.objects.get().external_as_of is None
    _pull(me, _log(1, 45))
    assert _read(_client(me))["totals"]["week_minutes"] == 45


def test_a_returned_week_shows_the_live_copy(me: Any, manager: Any) -> None:
    _pull(me, _log(1, 90))
    _submit(me)
    assert _review(manager, me, "return", reason="Friday").status_code == 200
    _pull(me, _log(1, 60))
    assert _read(_client(me))["totals"]["week_minutes"] == 60
    # What was submitted is still what the reviewer is told.
    assert report_minutes(user_ids=[me.pk], week_starts=[MONDAY]) == {(me.pk, None, MONDAY): 90}


def test_the_digest_covers_the_copy(me: Any, manager: Any) -> None:
    empty = week_digest(me.pk, MONDAY)
    _pull(me, _log(1))
    assert week_digest(me.pk, MONDAY) == empty  # the live copy is not what is approved
    _submit(me)
    assert week_digest(me.pk, MONDAY) != empty
    SubmittedExternalTime.objects.update(minutes=1)
    resp = _review(manager, me, "approve")
    assert resp.status_code == 409
    assert resp.json()["code"] == "timesheet_changed_since_submit"


def test_deleting_the_task_moves_no_submitted_hours(me: Any, manager: Any, task: Task) -> None:
    _pull(me, _log(1))
    _match(task)
    _submit(me)
    project_id = task.project_id
    Task.objects.filter(pk=task.pk).delete()
    _approve(manager, me)
    assert report_minutes(user_ids=[me.pk], week_starts=[MONDAY]) == {
        (me.pk, project_id, MONDAY): 90
    }


def test_report_minutes_is_one_query_and_leaves_drafts_out(
    me: Any, manager: Any, task: Task, django_assert_num_queries: Any
) -> None:
    _switch(manager, on=True)
    for user in (me, manager):
        _pull(user, _log(1, 90), _log(2, 10, TUESDAY), _log(3, 5, key="MT-7"))
    _match(task, "MT-7")
    _submit(me)
    wanted = {"user_ids": [me.pk, manager.pk], "week_starts": [MONDAY, MONDAY + timedelta(7)]}
    with django_assert_num_queries(1):
        found = report_minutes(**wanted)
    assert found == {(me.pk, None, MONDAY): 100, (me.pk, task.project_id, MONDAY): 5}


# ---------------------------------------------------------------------------
# Who sees and changes what
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("submitted", [False, True])
def test_patch_is_read_only(me: Any, manager: Any, submitted: bool) -> None:
    _pull(me, _log(1))
    if submitted:
        _submit(me)
    (row,) = _jira(_read(_client(me)))
    path = f"{URL}{row['id']}/"
    for resp in (
        _client(me).patch(path, {"minutes": 1}, format="json"),
        _client(me).delete(path),
    ):
        assert resp.status_code == 403
        assert resp.json() == {
            "detail": "This time is logged in Jira. Change it there.",
            "code": "entry_read_only",
        }
    # To anyone else the row does not exist.
    assert _client(manager).patch(path, {"minutes": 1}, format="json").status_code == 404
    assert _read(_client(me))["totals"]["week_minutes"] == 90


def test_no_one_else_reads_the_rows(me: Any, manager: Any) -> None:
    _pull(me, _log(1))
    _switch(manager, on=True)
    assert _jira(_read(_client(manager))) == []


def test_double_counted(me: Any, task: Task) -> None:
    other = Task.objects.create(project=task.project, name="Other", duration=1)
    both = [
        TimeEntry.objects.create(task=task, user=me, minutes=m, entry_date=MONDAY) for m in (30, 60)
    ]
    TimeEntry.objects.create(task=task, user=me, minutes=5, entry_date=TUESDAY)
    TimeEntry.objects.create(task=other, user=me, minutes=5, entry_date=MONDAY)
    TimeEntry.objects.create(task=task, user=me, minutes=7, entry_date=MONDAY, category="training")
    _pull(me, _log(1, 90), _log(2, 10), _log(3, 10, key="MT-9"))
    _match(task)
    body = _read(_client(me))
    (pair,) = body["double_counted"]
    assert sorted(pair.pop("entries")) == sorted(str(entry.pk) for entry in both)
    assert pair == {
        "task": str(task.pk),
        "entry_date": MONDAY.isoformat(),
        "entry_minutes": 90,
        "external_minutes": 100,
    }
    # Pointed out, never subtracted.
    assert body["totals"]["week_minutes"] == 90 + 5 + 5 + 7 + 110


@pytest.mark.parametrize("how", ["left", "trashed project", "trashed task"])
def test_a_task_the_person_cannot_open_is_not_named(me: Any, task: Task, how: str) -> None:
    _pull(me, _log(1))
    _match(task)
    _submit(me)
    if how == "left":
        ProjectMembership.objects.filter(user=me).update(is_deleted=True)
    elif how == "trashed project":
        Project.objects.update(is_deleted=True)
    else:
        Task.objects.update(is_deleted=True)
    body = _read(_client(me))
    (row,) = _jira(body)
    assert (row["task"], row["project"], row["minutes"]) == (None, None, 90)
    assert "Structural review" not in str(body)


@pytest.mark.parametrize("submitted", [False, True])
def test_agent_gets_no_title(me: Any, submitted: bool) -> None:
    _pull(me, _log(1))
    if submitted:
        _submit(me)
    body = _read(_agent(me))
    (row,) = _jira(body)
    assert row["external"]["title"] == ""
    assert row["external"]["title_withheld"] is True
    assert (row["external"]["key"], row["minutes"]) == ("MT-118", 90)
    assert "Anchor spec" not in str(body)


@pytest.mark.parametrize("submitted", [False, True])
def test_agent_is_not_given_time_on_a_closed_project(me: Any, task: Task, submitted: bool) -> None:
    TimeEntry.objects.create(task=task, user=me, minutes=30, entry_date=MONDAY)
    _pull(me, _log(1, 90), _log(2, 10, key="MT-7"))
    _match(task, "MT-7")
    if submitted:
        _submit(me)
    Project.objects.update(mcp_enabled=False)
    body = _read(_agent(me))
    assert body["totals"]["week_minutes"] == body["external"]["range_minutes"] == 90
    assert body["double_counted"] == []
    assert "MT-7" not in str(body)
    assert _read(_client(me))["totals"]["week_minutes"] == 130


def _pull_linked(user: Any) -> None:
    """An hour on MT-1, which the tests below link to a project, and 90 minutes on MT-118."""
    _pull(user, _log(1, 60, key="MT-1"), _log(2, 90))


@pytest.mark.parametrize("submitted", [False, True])
@pytest.mark.parametrize("how", ["left", "demoted", "trashed", "purged"])
def test_agent_is_not_given_time_once_the_match_is_lost(
    me: Any, task: Task, how: str, submitted: bool
) -> None:
    InboundTaskLink.objects.create(
        project=task.project, task=task, source="jira", external_id="MT-1"
    )
    _pull_linked(me)
    if submitted:
        _submit(me)
    Project.objects.update(mcp_enabled=False)
    if how == "left":
        ProjectMembership.objects.filter(user=me).update(is_deleted=True)
    elif how == "demoted":
        ProjectMembership.objects.filter(user=me).update(role=Role.VIEWER)
    elif how == "trashed":
        Project.objects.update(is_deleted=True)
    else:
        # The only closed project: afterwards nothing on the instance is opted out.
        hard_delete_projects([task.project_id])
    _pull_linked(me)  # the next pull, which drops the match

    body = _read(_agent(me))

    assert "MT-1'" not in str(body)
    assert body["totals"]["week_minutes"] == body["external"]["range_minutes"] == 90
    # Still the person's own time.
    assert _read(_client(me))["totals"]["week_minutes"] == 150


NEXT_MONDAY = MONDAY + timedelta(days=7)
NEXT_WEEK = {
    "start": NEXT_MONDAY.isoformat(),
    "end": (NEXT_MONDAY + timedelta(days=6)).isoformat(),
}


@pytest.mark.parametrize("closed", [False, True])
@pytest.mark.parametrize("switched", [False, True])
@pytest.mark.parametrize("how", ["task", "project", "kept"])
def test_agent_is_not_given_a_later_week_once_the_link_is_gone(
    me: Any, task: Task, how: str, switched: bool, closed: bool
) -> None:
    """Worklogs read after the match was lost never had one of their own."""
    link = InboundTaskLink.objects.create(
        project=task.project, task=task, source="jira", external_id="MT-1"
    )
    _pull_linked(me)
    Project.objects.update(mcp_enabled=not closed)
    if how == "task":
        Task.objects.filter(pk=task.pk).delete()
    elif how == "project":
        hard_delete_projects([task.project_id])
    assert InboundTaskLink.objects.filter(pk=link.pk).exists() is (how == "kept")
    if switched:
        _switch(me, on=False)
        assert not ExternalTimeEntry.objects.exists()
        _switch(me, on=True)
    _pull(
        me,
        _log(1, 60, key="MT-1"),
        _log(2, 90),
        _log(3, 45, day=NEXT_MONDAY, key="MT-1"),
        end=NEXT_MONDAY + timedelta(days=6),
    )

    # A purged project counts as closed: nothing is left to say that it was open.
    withheld = closed or how == "project"
    agent = _agent(me)
    assert _read(agent)["totals"]["week_minutes"] == (90 if withheld else 150)
    assert _read(agent, **NEXT_WEEK)["totals"]["week_minutes"] == (0 if withheld else 45)
    assert _read(_client(me), **NEXT_WEEK)["totals"]["week_minutes"] == 45


def test_a_submitted_week_keeps_a_later_one_from_an_agent(me: Any, task: Task) -> None:
    """The submitted copy alone is enough to know the project of an issue."""
    InboundTaskLink.objects.create(
        project=task.project, task=task, source="jira", external_id="MT-1"
    )
    _pull_linked(me)
    _submit(me)
    Project.objects.update(mcp_enabled=False)
    Task.objects.filter(pk=task.pk).delete()
    _switch(me, on=False)
    ExternalTimeState.objects.update(matched_projects={})
    _switch(me, on=True)
    sunday = NEXT_MONDAY + timedelta(days=6)
    _pull(me, _log(3, 45, day=NEXT_MONDAY, key="MT-1"), start=NEXT_MONDAY, end=sunday)
    assert _read(_agent(me), **NEXT_WEEK)["totals"]["week_minutes"] == 0


def test_a_new_match_replaces_the_remembered_project(me: Any, task: Task) -> None:
    link = InboundTaskLink.objects.create(
        project=task.project, task=task, source="jira", external_id="MT-1"
    )
    _pull_linked(me)
    other = Project.objects.create(name="Elsewhere", start_date=date(2026, 1, 1))
    ProjectMembership.objects.create(project=other, user=me, role=Role.MEMBER)
    link.delete()
    InboundTaskLink.objects.create(
        project=other,
        task=Task.objects.create(project=other, name="Pour", duration=1),
        source="jira",
        external_id="MT-1",
    )
    _pull_linked(me)
    state = ExternalTimeState.objects.get(user=me)
    assert state.matched_projects == {"MT-1": [str(other.pk)]}


@pytest.mark.parametrize("closed", [False, True])
def test_agent_and_an_issue_linked_by_a_project_the_person_is_not_in(me: Any, closed: bool) -> None:
    """Never matched, so only the link says which project the issue belongs to."""
    other = Project.objects.create(
        name="Elsewhere", start_date=date(2026, 1, 1), mcp_enabled=not closed
    )
    InboundTaskLink.objects.create(
        project=other,
        task=Task.objects.create(project=other, name="Pour", duration=1),
        source="jira",
        external_id="MT-1",
    )
    _pull_linked(me)
    assert _read(_agent(me))["totals"]["week_minutes"] == (90 if closed else 150)


def test_an_agents_rows_are_cut_with_the_entries(
    me: Any, task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(views, "AGENT_TIME_ENTRY_ROWS", 2)
    TimeEntry.objects.create(task=task, user=me, minutes=1, entry_date=TUESDAY)
    _pull(me, _log(1, 90), _log(2, 10, SUNDAY))
    body = _read(_agent(me))
    assert [row["minutes"] for row in body["results"]] == [90, 1]
    assert (body["truncated"], body["total_count"]) == (True, 3)
    assert body["totals"]["week_minutes"] == 101


def test_only_listed_modules_read_these_tables() -> None:
    """Cost, exports, sync and broadcasts must never see these hours (ADR-1813 §1).

    If this fails for a module you added, go through ``external_time`` instead: that is
    where a submitted week is kept apart from the live copy and titles are withheld.
    """
    tables = re.compile(
        r"ExternalTimeEntry|ExternalTimeState|SubmittedExternalTime"
        r"|timetracking_(external_time|submitted_external)"
        r"|external_time_(entries|states)\b"
    )
    readers = {
        str(path.relative_to(SRC))
        for path in SRC.rglob("*.py")
        if "migrations" not in path.parts and tables.search(path.read_text(encoding="utf-8"))
    }
    assert readers == {
        "apps/timetracking/external_time.py",
        "apps/timetracking/external_time_models.py",
        "apps/timetracking/models.py",
    }


def test_a_range_that_ends_on_the_last_day_of_all_is_answered(me: Any) -> None:
    """The last week of the year 9999 has no Sunday, which was a 500."""
    _pull(me, _log(1))

    response = _client(me).get(URL, {"start": MONDAY.isoformat(), "end": "9999-12-31"})

    assert response.status_code == 200
    assert response.json()["external"]["range_minutes"] == 90
