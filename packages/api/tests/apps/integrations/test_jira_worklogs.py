"""Reading a person's own Jira worklogs (ADR-1813 §3).

Jira is a fake that answers by path, at ``integrations.http.get``. The functions that store
the copy are replaced by a recorder: what reaches them is everything that could reach the
database, so the tests assert on that.
"""

from __future__ import annotations

import json
import logging
import time
import urllib.parse
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from celery.exceptions import SoftTimeLimitExceeded
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AbstractBaseUser
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.integrations import connections, http, jira_worklogs, tasks
from trueppm_api.apps.integrations.encryption import encrypt_secret
from trueppm_api.apps.integrations.external_sources import ExternalSourceError
from trueppm_api.apps.integrations.jira_worklogs import (
    JiraAccount,
    WorklogReader,
    clean_title,
    spans_to_read,
)
from trueppm_api.apps.integrations.models import (
    ExternalSyncRequest,
    ExternalSyncRequestStatus,
    ExternalWorkItem,
    IntegrationCredential,
)
from trueppm_api.apps.timetracking.external_time_models import ExternalTimeState

User = get_user_model()

pytestmark = pytest.mark.django_db

_URL = "/api/v1/me/connections/jira/"
_BASE = "https://acme.atlassian.net"
_ME = "acc-me"
_OTHER_NAME = "Somebody Else"
_OTHER_COMMENT = "private remark"


def _started(day: date, hour: int = 12) -> str:
    return f"{day.isoformat()}T{hour:02d}:00:00.000+0000"


def _worklog(
    worklog_id: str, *, author: str = _ME, started: str | None = None, seconds: Any = 3600
) -> dict[str, Any]:
    mine = author == _ME
    return {
        "id": worklog_id,
        "author": {
            "accountId": author,
            "key": author,
            "displayName": "Priya" if mine else _OTHER_NAME,
        },
        "comment": "mine" if mine else _OTHER_COMMENT,
        "started": started or _started(timezone.now().date()),
        "timeSpentSeconds": seconds,
    }


class FakeJira:
    """Answers the five requests a pull makes. Tests change its attributes."""

    def __init__(self) -> None:
        self.account: dict[str, Any] = {"accountId": _ME, "key": _ME, "timeZone": "UTC"}
        self.issues: list[dict[str, Any]] = [
            {"key": "MT-1", "fields": {"summary": "Anchor spec"}, "self": "https://evil.example"}
        ]
        self.worklogs: dict[str, list[dict[str, Any]]] = {"MT-1": [_worklog("1")]}
        self.tracking: bool = True
        #: path fragment -> the response to give instead
        self.override: dict[str, http.EgressResponse] = {}
        #: called with each URL before it is answered
        self.hook: Callable[[str], None] = lambda url: None
        self.urls: list[str] = []
        self.limits: dict[str, int] = {}

    def get(self, url: str, **kwargs: Any) -> http.EgressResponse:
        self.urls.append(url)
        self.hook(url)
        path = urllib.parse.urlparse(url).path
        if "max_bytes" in kwargs:
            self.limits[path] = kwargs["max_bytes"]
        jql = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("jql", [""])[0]
        name = "time-search" if "worklogAuthor" in jql else path
        for fragment, response in self.override.items():
            if fragment in name:
                return response
        if path.endswith("/myself"):
            return _ok(self.account)
        if path.endswith("/configuration"):
            return _ok({"timeTrackingEnabled": self.tracking})
        if "/search" in path:
            issues = self.issues if name == "time-search" else []
            return _ok({"issues": issues, "total": len(issues)})
        rows = self.worklogs.get(path.split("/")[-2], [])
        return _ok({"worklogs": rows, "total": len(rows)})

    def count(self, fragment: str) -> int:
        return sum(fragment in url for url in self.urls)


def _ok(body: Any) -> http.EgressResponse:
    return http.EgressResponse(200, json.dumps(body).encode(), {})


def _status(code: int, **headers: str) -> http.EgressResponse:
    return http.EgressResponse(code, b"{}", headers)


class Recorder:
    """Stands in for ``timetracking/external_time.py``."""

    def __init__(self) -> None:
        self.spans: list[dict[str, Any]] = []
        self.statuses: list[tuple[str, int]] = []
        self.switches: list[bool] = []

    def apply_span(self, **kwargs: Any) -> None:
        self.spans.append(kwargs)

    def record_status(self, *, user_id: int, source: str, status: str, skipped: int = 0) -> None:
        self.statuses.append((status, skipped))

    def set_reading(self, *, user_id: int, source: str, enabled: bool) -> None:
        self.switches.append(enabled)

    @property
    def ids(self) -> set[str]:
        return {row.external_id for span in self.spans for row in span["rows"]}


@pytest.fixture
def jira(monkeypatch: pytest.MonkeyPatch) -> FakeJira:
    fake = FakeJira()
    monkeypatch.setattr(http, "get", fake.get)
    return fake


@pytest.fixture
def stored(monkeypatch: pytest.MonkeyPatch) -> Recorder:
    recorder = Recorder()
    monkeypatch.setattr(tasks, "apply_span", recorder.apply_span)
    monkeypatch.setattr(tasks, "record_status", recorder.record_status)
    monkeypatch.setattr(connections, "set_reading", recorder.set_reading)
    return recorder


@pytest.fixture(autouse=True)
def _no_broker(monkeypatch: pytest.MonkeyPatch) -> None:
    result = type("_FakeResult", (), {"id": "fake-task-id"})()
    monkeypatch.setattr(tasks.external_sync, "delay", lambda *a, **k: result)


@pytest.fixture
def user() -> AbstractBaseUser:
    return User.objects.create_user(username="jira_time_user", password="pw")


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
        secret_ciphertext=encrypt_secret("tok"),
        base_url=_BASE,
        config={
            "deployment": "cloud",
            "account_email": "priya@acme.io",
            "jql": "",
            "project_keys": [],
            "poll_enabled": True,
            "status": "connected",
            "read_time": True,
            **config,
        },
    )


def _pull(user: AbstractBaseUser, reason: str = "manual") -> ExternalSyncRequest:
    """Run one pull as the worker does, and return its row."""
    req = ExternalSyncRequest.objects.create(
        user=user,
        source="jira",
        reason=reason,
        status=ExternalSyncRequestStatus.DISPATCHED,
        dispatched_at=timezone.now(),
    )
    tasks._do_sync(str(req.pk))
    req.refresh_from_db()
    return req


def _reader(**config: Any) -> WorklogReader:
    return WorklogReader(
        base_url=_BASE,
        secret="tok",
        config={"account_email": "priya@acme.io", **config},
        deadline=time.monotonic() + 60,
    )


# --- Whose time ---------------------------------------------------------------


def test_other_authors_never_reach_db_log_or_error(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    _connect(user)
    jira.worklogs["MT-1"] = [
        _worklog("10", author="acc-other"),
        _worklog("11"),
        # A row with no usable author is not assumed to be the person's.
        {**_worklog("12"), "author": None},
        # Someone else's broken row must not surface as an error that quotes it.
        {**_worklog("13", author="acc-other"), "started": _OTHER_COMMENT},
    ]

    req = _pull(user)

    assert stored.ids == {"11"}
    assert all(span["complete"] for span in stored.spans)
    cred = IntegrationCredential.objects.get(user=user)
    everything = " ".join(
        [caplog.text, req.last_error, json.dumps(cred.config), repr(stored.spans)]
        + [str(v) for v in ExternalWorkItem.objects.values_list()]
    )
    for secret in ("acc-other", _OTHER_NAME, _OTHER_COMMENT):
        assert secret not in everything


def test_account_change_clears_copy(
    user: AbstractBaseUser, client: APIClient, jira: FakeJira, stored: Recorder
) -> None:
    """A new address or email clears at once; a new token is caught by the next pull."""
    _connect(user)
    body = {"secret": "tok", "base_url": _BASE, "account_email": "priya@acme.io"}

    assert client.put(_URL, body, format="json").status_code == 200
    assert stored.switches == []

    jira.account["accountId"] = "acc-new"
    jira.worklogs["MT-1"] = [_worklog("1"), _worklog("2", author="acc-new")]
    _pull(user)
    assert {span["account_ref"] for span in stored.spans} == {"acc-new"}
    assert stored.ids == {"2"}

    answer = client.put(_URL, {**body, "account_email": "other@acme.io"}, format="json")
    assert answer.json()["read_time"] is True
    assert stored.switches == [False, True]


def test_an_answer_without_an_account_reads_nothing(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder
) -> None:
    _connect(user)
    jira.account = {"displayName": "Priya"}
    jira.worklogs["MT-1"] = [{**_worklog("1"), "author": {}}]
    _pull(user)
    assert stored.spans == []
    assert stored.statuses == [("unavailable", 0)]


# --- Which day ------------------------------------------------------------------


def test_day_is_in_jira_profile_zone(jira: FakeJira) -> None:
    """23:30 UTC on the 9th is the 10th in Auckland, and belongs to the span it falls in."""
    day = date(2027, 3, 10)
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("Pacific/Auckland"))
    jira.worklogs["MT-1"] = [
        _worklog("in", started="2027-03-09T23:30:00.000+0000"),
        _worklog("before", started="2027-03-09T10:59:00.000+0000"),
        _worklog("after", started="2027-03-10T11:00:00.000+0000"),
    ]

    reading = _reader().read_span(account, day, day)

    assert [row.external_id for row in reading.rows] == ["in"]
    asked = urllib.parse.parse_qs(urllib.parse.urlparse(jira.urls[-1]).query)
    midnight = int(datetime(2027, 3, 9, 11, tzinfo=UTC).timestamp() * 1000)
    assert asked["startedAfter"] == [str(midnight - 1)]
    assert asked["startedBefore"] == [str(midnight + 24 * 3600 * 1000)]
    # The search compares days in the server's zone, so it asks for one more on each side.
    jql = urllib.parse.parse_qs(urllib.parse.urlparse(jira.urls[0]).query)["jql"][0]
    assert 'worklogDate >= "2027-03-09"' in jql
    assert 'worklogDate <= "2027-03-11"' in jql


@pytest.mark.parametrize("zone", [None, "Mars/Olympus", "../etc/passwd", 7])
def test_an_unknown_profile_zone_falls_back_to_utc(jira: FakeJira, zone: Any) -> None:
    jira.account["timeZone"] = zone
    assert _reader().read_account().time_zone.key == "UTC"


def test_spans_cover_sixty_days_newest_first_and_take_turns() -> None:
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("UTC"))
    now = datetime(2027, 3, 30, 12, tzinfo=UTC)
    orders = [spans_to_read(account, now + timedelta(minutes=15 * i)) for i in range(3)]
    for spans in orders:
        assert spans[0] == (date(2027, 3, 16), date(2027, 3, 30))
        days = {
            start + timedelta(days=i) for start, end in spans for i in range((end - start).days + 1)
        }
        assert len(days) == 60
    assert len({spans[1] for spans in orders}) == 3


# --- What is asked, and what comes back -----------------------------------------


def test_url_is_built_not_copied(jira: FakeJira) -> None:
    today = timezone.now().date()
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("UTC"))
    jira.issues.append({"key": "../../evil?x=", "fields": {"summary": "x"}})

    reading = _reader().read_span(account, today, today)

    assert [row.url for row in reading.rows] == [f"{_BASE}/browse/MT-1"]
    assert reading.skipped == 1 and not reading.complete
    assert not any("evil" in url for url in jira.urls)


def test_cloud_search_pages_by_token(jira: FakeJira, monkeypatch: pytest.MonkeyPatch) -> None:
    today = timezone.now().date()
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("UTC"))
    jira.worklogs["MT-2"] = [_worklog("2")]

    def _get(url: str, **kwargs: Any) -> http.EgressResponse:
        if "/search/jql" not in url:
            return jira.get(url, **kwargs)
        if "nextPageToken=abc" in url:
            return _ok({"issues": [{"key": "MT-2", "fields": {}}]})
        return _ok({"issues": [{"key": "MT-1", "fields": {}}], "nextPageToken": "abc"})

    monkeypatch.setattr(http, "get", _get)
    reading = _reader().read_span(account, today, today)
    assert {row.external_id for row in reading.rows} == {"1", "2"}
    assert reading.complete


def test_data_center_reads_the_whole_list_by_key(jira: FakeJira) -> None:
    today = timezone.now().date()
    jira.worklogs["MT-1"] = [
        _worklog("1"),
        _worklog("2", started=_started(today - timedelta(days=40))),
        _worklog("3", author="acc-other"),
    ]
    reader = WorklogReader(
        base_url="https://jira.corp.example/jira",
        secret="pat",
        config={"deployment": "server"},
        deadline=time.monotonic() + 60,
    )
    reading = reader.read_span(reader.read_account(), today, today)
    assert [row.external_id for row in reading.rows] == ["1"]
    assert reading.rows[0].url == "https://jira.corp.example/jira/browse/MT-1"
    assert jira.urls[-1] == "https://jira.corp.example/jira/rest/api/2/issue/MT-1/worklog"
    assert "/rest/api/2/search?" in jira.urls[1]


def test_project_filter_limits_time_too(jira: FakeJira) -> None:
    today = timezone.now().date()
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("UTC"))
    _reader(project_keys=["RIV"], jql="priority = High").read_span(account, today, today)
    jql = urllib.parse.parse_qs(urllib.parse.urlparse(jira.urls[0]).query)["jql"][0]
    assert 'AND project IN ("RIV")' in jql
    assert "priority" not in jql


@pytest.mark.parametrize(
    "broken",
    [
        {"started": "yesterday"},
        {"started": "2027-03-10T10:00:00"},
        {"started": "9999-12-31T23:59:59.000-1200"},
        {"timeSpentSeconds": "3600"},
        {"timeSpentSeconds": -60},
        {"timeSpentSeconds": 10**12},
        {"id": 5},
        {"id": "1\x00"},
        {"id": "9" * 65},
    ],
)
def test_an_unreadable_own_row_is_left_out_and_nothing_is_removed(
    jira: FakeJira, broken: dict[str, Any]
) -> None:
    today = timezone.now().date()
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("UTC"))
    jira.worklogs["MT-1"] = [_worklog("1"), {**_worklog("2"), **broken}]
    reading = _reader().read_span(account, today, today)
    assert [row.external_id for row in reading.rows] == ["1"]
    assert not reading.complete


def test_titles_are_cleaned() -> None:
    assert clean_title("a\x00b\n\tc\u202e d\ud800") == "a b c d"
    assert len(clean_title("x" * 999)) == 255
    assert clean_title({"not": "text"}) == ""


# --- Limits ---------------------------------------------------------------------


def test_oversized_issue_is_skipped_and_counted(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder
) -> None:
    _connect(user)
    jira.issues.append({"key": "MT-2", "fields": {"summary": "Huge"}})
    jira.override["/issue/MT-2/"] = http.EgressResponse(200, b'{"workl', {}, truncated=True)

    req = _pull(user)

    assert stored.ids == {"1"}
    assert not any(span["complete"] for span in stored.spans)
    assert stored.statuses == [("partial", 4)]
    assert jira.limits["/rest/api/3/issue/MT-1/worklog"] == 2 * 1024 * 1024
    assert req.status == ExternalSyncRequestStatus.DONE


def test_more_issues_than_the_cap_marks_the_span_incomplete(
    jira: FakeJira, monkeypatch: pytest.MonkeyPatch
) -> None:
    today = timezone.now().date()
    account = JiraAccount(ref=_ME, time_zone=ZoneInfo("UTC"))
    jira.issues = [{"key": f"MT-{i}", "fields": {}} for i in range(1, 102)]
    reading = _reader().read_span(account, today, today)
    assert jira.count("/worklog") == 100
    assert not reading.complete and reading.skipped == 0


def test_time_limit_marks_partial(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Running out during the second span keeps the first and removes nothing."""
    _connect(user)
    clock = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    def _slow(url: str) -> None:
        if jira.count("worklogAuthor") == 2:
            clock[0] += 60

    jira.hook = _slow
    req = _pull(user)

    assert [span["complete"] for span in stored.spans] == [True, False]
    assert stored.statuses == [("partial", 0)]
    assert IntegrationCredential.objects.get(user=user).config["time_status"] == "partial"
    assert req.status == ExternalSyncRequestStatus.DONE


def test_the_worker_time_limit_still_ends_the_pull(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder
) -> None:
    _connect(user)

    def _killed(url: str) -> None:
        if "/worklog" in url:
            raise SoftTimeLimitExceeded()

    jira.hook = _killed
    req = _pull(user)
    assert stored.statuses == [("partial", 0)]
    assert req.status == ExternalSyncRequestStatus.DONE


def test_orphan_window_exceeds_the_hard_limit() -> None:
    hard = tasks.external_sync.time_limit
    assert hard == 60
    assert jira_worklogs.MAX_PULL_SECONDS < tasks.external_sync.soft_time_limit < hard
    assert timedelta(seconds=hard) < tasks._DRAIN_ORPHAN_CUTOFF


# --- Failures -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("reason", "minutes_old", "status", "reads"),
    [
        ("poll", 59, "ok", False),
        ("poll", 59, "partial", False),
        ("poll", 61, "ok", True),
        ("poll", 59, "unavailable", True),
        ("on_open", 1, "ok", True),
        ("manual", 1, "ok", True),
    ],
)
def test_the_automatic_check_leaves_recently_read_time_alone(
    user: AbstractBaseUser, jira: FakeJira, reason: str, minutes_old: int, status: str, reads: bool
) -> None:
    """A read can hold a worker slot for a minute, and the chart has two (ADR-1813)."""
    credential = _connect(user)
    ExternalTimeState.objects.create(
        user=user,
        source="jira",
        enabled_at=timezone.now(),
        as_of=timezone.now() - timedelta(minutes=minutes_old),
        status=status,
    )

    req = _pull(user, reason)

    assert req.status == ExternalSyncRequestStatus.DONE
    assert any("/myself" in url for url in jira.urls) is reads
    credential.refresh_from_db()
    assert credential.last_used_at is not None  # the items were pulled either way


@pytest.mark.parametrize("refused", ["/search", "/worklog"])
def test_429_waits_for_both_reads(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder, refused: str
) -> None:
    """A pause asked for by either read holds the whole pull, and the other read with it."""
    _connect(user)
    jira.override[refused] = _status(429, **{"retry-after": "120"})
    before = timezone.now()

    req = _pull(user)

    assert req.status == ExternalSyncRequestStatus.PENDING
    assert req.next_attempt_at is not None
    assert req.next_attempt_at >= before + timedelta(seconds=115)
    assert stored.statuses == [("rate_limited", 0)]
    asked = len(jira.urls)
    tasks._do_sync(str(req.pk))
    assert len(jira.urls) == asked


def test_a_spent_rate_limit_budget_leaves_the_items_outcome_alone(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder
) -> None:
    _connect(user)
    jira.override["/worklog"] = _status(429)
    req = _pull(user)
    for _ in range(2):
        ExternalSyncRequest.objects.filter(pk=req.pk).update(next_attempt_at=None)
        tasks._do_sync(str(req.pk))
    req.refresh_from_db()
    assert req.status == ExternalSyncRequestStatus.DEAD
    config = IntegrationCredential.objects.get(user=user).config
    assert config["last_sync"]["ok"] is True
    assert config["time_status"] == "rate_limited"


@pytest.mark.parametrize(
    ("fragment", "code", "expected"),
    [
        ("/worklog", 403, "auth_failed"),
        ("/myself", 401, "auth_failed"),
        ("/worklog", 503, "unavailable"),
        ("time-search", 400, "unavailable"),
    ],
)
def test_a_failed_read_of_time_leaves_the_connection_working(
    user: AbstractBaseUser,
    jira: FakeJira,
    stored: Recorder,
    fragment: str,
    code: int,
    expected: str,
) -> None:
    _connect(user)
    jira.override[fragment] = _status(code)
    req = _pull(user)
    config = IntegrationCredential.objects.get(user=user).config
    assert stored.statuses == [(expected, 0)]
    assert config["status"] == "connected"
    assert config["last_sync"]["ok"] is True
    assert not any(span["complete"] for span in stored.spans)
    assert req.status == ExternalSyncRequestStatus.DONE


@pytest.mark.parametrize(("fragment", "code"), [("time-search", 400), ("/worklog", 404)])
def test_tracking_switched_off_is_told_apart(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder, fragment: str, code: int
) -> None:
    _connect(user)
    jira.tracking = False
    jira.override[fragment] = _status(code)
    _pull(user)
    assert stored.statuses == [("tracking_off", 0)]
    assert not any(span["complete"] for span in stored.spans)


def test_an_issue_that_vanished_is_skipped(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder
) -> None:
    _connect(user)
    jira.issues.insert(0, {"key": "MT-9", "fields": {}})
    jira.override["/issue/MT-9/"] = _status(404)
    _pull(user)
    assert stored.ids == {"1"}
    assert stored.statuses == [("partial", 4)]
    assert jira.count("/configuration") == 1


@pytest.mark.parametrize(
    ("code", "expected", "reads"),
    [
        # A refused filter: the time search does not use it, so time is still read.
        (400, "ok", True),
        (401, "auth_failed", False),
        (500, "unavailable", False),
        (429, "rate_limited", False),
    ],
)
def test_a_failed_item_pull_says_so_for_time(
    user: AbstractBaseUser,
    jira: FakeJira,
    stored: Recorder,
    code: int,
    expected: str,
    reads: bool,
) -> None:
    cred = _connect(user)
    jira.override["/search"] = _status(code)
    req = _pull(user)
    assert stored.statuses == [(expected, 0)]
    assert bool(stored.spans) is reads
    if reads:
        cred.refresh_from_db()
        assert cred.config["status"] == "invalid_filter"
        assert (req.status, req.last_error) == (ExternalSyncRequestStatus.DEAD, "invalid_filter")


def test_a_rate_limit_on_time_after_a_refused_filter_keeps_the_filter_outcome(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder
) -> None:
    cred = _connect(user)
    jira.override["/search"] = _status(400)
    jira.override["time-search"] = _status(429)
    req = _pull(user)
    cred.refresh_from_db()
    assert stored.statuses == [("rate_limited", 0)]
    assert req.status == ExternalSyncRequestStatus.PENDING
    assert cred.config["status"] == "invalid_filter"
    assert cred.config["last_sync"]["reason"] == "invalid_filter"


def test_a_refused_filter_leaves_a_fresh_time_status_alone(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A poll inside the hour reads no time, and must not call the last read unavailable."""
    _connect(user)
    jira.override["/search"] = _status(400)
    monkeypatch.setattr(tasks, "read_since", lambda **_: True)
    req = _pull(user, reason="poll")
    assert stored.statuses == []
    assert stored.spans == []
    assert req.status == ExternalSyncRequestStatus.DEAD


@pytest.mark.parametrize(
    "change",
    [
        lambda client: client.patch(_URL, {"read_time": False}, format="json"),
        lambda client: client.delete(_URL),
        lambda client: client.put(
            _URL,
            {"secret": "new", "base_url": _BASE, "account_email": "priya@acme.io"},
            format="json",
        ),
    ],
    ids=["switched_off", "disconnected", "new_token"],
)
def test_settings_changed_mid_pull_writes_nothing(
    user: AbstractBaseUser,
    client: APIClient,
    jira: FakeJira,
    stored: Recorder,
    change: Callable[[APIClient], Any],
) -> None:
    _connect(user)
    done: list[int] = []

    def _change(url: str) -> None:
        if "/worklog" in url and not done:
            done.append(1)
            assert change(client).status_code in (200, 204)

    jira.hook = _change
    req = _pull(user)

    assert done
    assert stored.spans == []
    assert stored.statuses == []
    assert req.status == ExternalSyncRequestStatus.DEAD


# --- The option -------------------------------------------------------------------


def test_option_is_off_for_existing_connections(
    user: AbstractBaseUser, client: APIClient, jira: FakeJira, stored: Recorder
) -> None:
    cred = _connect(user)
    del cred.config["read_time"]
    cred.save(update_fields=["config"])

    body = client.get(_URL).json()
    assert body["read_time"] is False
    assert body["time_status"] is None
    _pull(user)
    assert jira.count("worklog") == 0
    assert jira.count("/myself") == 0
    assert stored.spans == stored.statuses == []


@pytest.mark.parametrize("value", ["true", 1, None])
def test_only_a_stored_true_is_consent(
    user: AbstractBaseUser, jira: FakeJira, stored: Recorder, value: Any
) -> None:
    _connect(user, read_time=value)
    _pull(user)
    assert stored.spans == []


def test_connecting_never_turns_it_on(
    user: AbstractBaseUser, client: APIClient, jira: FakeJira, stored: Recorder
) -> None:
    body = {
        "secret": "tok",
        "base_url": _BASE,
        "account_email": "priya@acme.io",
        "read_time": True,
    }
    assert client.put(_URL, body, format="json").json()["read_time"] is False


def test_switching_on_queues_a_pull_and_off_clears(
    user: AbstractBaseUser, client: APIClient, jira: FakeJira, stored: Recorder
) -> None:
    _connect(user, read_time=False)
    # Inside the manual cooldown, as right after connecting.
    ExternalSyncRequest.objects.create(
        user=user, source="jira", status=ExternalSyncRequestStatus.DONE
    )

    on = client.patch(_URL, {"read_time": True}, format="json")
    assert on.status_code == 200
    assert on.json()["read_time"] is True
    assert on.json()["poll_enabled"] is True
    waiting = ExternalSyncRequest.objects.filter(user=user).exclude(
        status=ExternalSyncRequestStatus.DONE
    )
    assert waiting.count() == 1
    waiting.delete()

    _pull(user)
    assert client.get(_URL).json()["time_status"] == "ok"

    off = client.patch(_URL, {"read_time": False}, format="json").json()
    assert off["read_time"] is False
    assert off["time_status"] is None
    assert stored.switches == [True, False]


def test_the_poll_switch_leaves_reading_alone(
    user: AbstractBaseUser, client: APIClient, stored: Recorder
) -> None:
    _connect(user)
    body = client.patch(_URL, {"poll_enabled": False}, format="json").json()
    assert body["read_time"] is True
    assert body["poll_enabled"] is False
    assert stored.switches == []


@pytest.mark.parametrize("value", [None, "sometimes"])
def test_read_time_must_be_a_boolean(
    user: AbstractBaseUser, client: APIClient, stored: Recorder, value: Any
) -> None:
    _connect(user, read_time=False)
    assert client.patch(_URL, {"read_time": value}, format="json").status_code == 400
    assert stored.switches == []


def test_a_source_without_time_refuses_the_option(
    user: AbstractBaseUser,
    client: APIClient,
    stored: Recorder,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _connect(user, read_time=False)
    monkeypatch.setattr(connections, "TIME_SOURCES", frozenset())
    answer = client.patch(_URL, {"read_time": True}, format="json")
    assert answer.status_code == 400
    assert "read_time" in answer.json()


def test_nobody_can_switch_it_on_for_someone_else(
    user: AbstractBaseUser, client: APIClient, stored: Recorder
) -> None:
    other = User.objects.create_user(username="jira_time_other", password="pw")
    _connect(other, read_time=False)
    assert client.patch(_URL, {"read_time": True}, format="json").status_code == 404
    assert IntegrationCredential.objects.get(user=other).config["read_time"] is False
    assert stored.switches == []


def test_disconnecting_clears_the_copy(
    user: AbstractBaseUser, client: APIClient, stored: Recorder
) -> None:
    _connect(user)
    assert client.delete(_URL).status_code == 204
    assert stored.switches == [False]
    assert not IntegrationCredential.objects.filter(user=user).exists()


def test_an_unknown_stored_status_is_not_shown(user: AbstractBaseUser, client: APIClient) -> None:
    _connect(user, time_status="GET https://acme.atlassian.net failed")
    assert client.get(_URL).json()["time_status"] is None


def test_a_reader_error_never_carries_the_token(jira: FakeJira) -> None:
    jira.override["/myself"] = _status(500)
    with pytest.raises(ExternalSourceError) as caught:
        _reader().read_account()
    assert "tok" not in str(caught.value).split()


# --- From Jira to the week, with nothing stubbed but Jira ------------------------


def test_a_pull_reaches_the_week_and_a_switch_or_disconnect_empties_it(
    user: AbstractBaseUser, client: APIClient, jira: FakeJira
) -> None:
    today = timezone.now().date().isoformat()

    def week() -> dict[str, Any]:
        body = client.get("/api/v1/me/time-entries/", {"start": today, "end": today}).json()
        return dict(body)

    jira.worklogs["MT-1"] = [_worklog("1"), _worklog("2", author="acc-other")]
    _connect(user, read_time=False)
    for leave in (
        lambda: client.patch(_URL, {"read_time": False}, format="json"),
        lambda: client.delete(_URL),
    ):
        assert client.patch(_URL, {"read_time": True}, format="json").status_code == 200
        _pull(user)
        body = week()
        assert [row["external"]["key"] for row in body["results"]] == ["MT-1"]
        assert body["totals"]["week_minutes"] == 60
        assert (body["external"]["enabled"], body["external"]["status"]) == (True, "ok")
        assert _OTHER_NAME not in str(body)

        assert leave().status_code in (200, 204)
        body = week()
        assert body["results"] == []
        assert (body["external"]["enabled"], body["external"]["as_of"]) == (False, None)
