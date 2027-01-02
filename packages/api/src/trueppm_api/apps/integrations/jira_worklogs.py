"""Read a person's own worklogs from Jira (ADR-1813 §3).

Jira has no author filter on its worklog endpoint, so the answer for an issue carries
everyone's rows. This module is where the others are dropped: :meth:`WorklogReader.read_span`
returns only rows written by the account the token belongs to, and nothing it raises or
logs carries a row. What it returns is still text from outside, cleaned but untrusted.

Nothing here touches the database. ``tasks.py`` runs the reader between transactions and
stores each span.
"""

from __future__ import annotations

import re
import time
import unicodedata
import urllib.parse
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from datetime import time as clock
from typing import Any
from zoneinfo import ZoneInfo

from trueppm_api.apps.timetracking.external_time import ExternalWorklog

from .external_sources import (
    ExternalSourceAuthError,
    ExternalSourceConfigError,
    ExternalSourceError,
    ExternalSourceHttpError,
    ExternalSourceRateLimited,
    ExternalSourceTooLarge,
    JiraSource,
    _as_dict,
    _as_dicts,
    _as_non_negative_int,
    _compose_jql,
)

#: The sources whose connection can offer the ``read_time`` option.
TIME_SOURCES: frozenset[str] = frozenset({JiraSource.key})

# Values of ``time_status`` on the connection and of ``external.status`` on the week.
TIME_STATUS_OK = "ok"
TIME_STATUS_PARTIAL = "partial"
TIME_STATUS_RATE_LIMITED = "rate_limited"
TIME_STATUS_AUTH_FAILED = "auth_failed"
TIME_STATUS_UNAVAILABLE = "unavailable"
TIME_STATUS_TRACKING_OFF = "tracking_off"
TIME_STATUSES: frozenset[str] = frozenset(
    {
        TIME_STATUS_OK,
        TIME_STATUS_PARTIAL,
        TIME_STATUS_RATE_LIMITED,
        TIME_STATUS_AUTH_FAILED,
        TIME_STATUS_UNAVAILABLE,
        TIME_STATUS_TRACKING_OFF,
    }
)

SPAN_DAYS = 15
SPAN_COUNT = 4

#: How long one pull may take, its issue search included, before it stops asking.
MAX_PULL_SECONDS = 45.0

# An issue's worklogs carry their comments, so the answer is far larger than the rows kept.
_MAX_WORKLOG_BYTES = 2 * 1024 * 1024

_MAX_TITLE = 255
_MAX_WORKLOG_ID = 64
# Far above any real worklog, and below what an integer column holds.
_MAX_MINUTES = 366 * 24 * 60

_ISSUE_KEY_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,63}-[0-9]{1,18}")
# Direction overrides and isolates: they can make a title display as another text.
_BIDI_CONTROLS = frozenset(
    "\u200e\u200f\u061c\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
)


class TimeTrackingOff(ExternalSourceError):
    """Time tracking is switched off in this Jira, so there is nothing to read."""


class OutOfTime(ExternalSourceError):
    """The pull used up its time before everything was read."""


@dataclass(frozen=True)
class JiraAccount:
    """Who the token belongs to.

    Attributes:
        ref: ``accountId`` on Cloud, ``key`` on Data Center / Server.
        time_zone: The zone of the Jira profile. A worklog's day is its day there, which
            is the day the person sees in Jira.
    """

    ref: str
    time_zone: ZoneInfo


@dataclass(frozen=True)
class SpanReading:
    """The person's worklogs in one span of days.

    Attributes:
        start: First day.
        end: Last day.
        rows: Their worklogs, and no one else's.
        complete: Whether Jira was read to the end, so a row missing here is gone there.
        skipped: Issues whose worklogs could not be read.
        stopped: Why reading ended early, or ``None``. No later span should be tried.
    """

    start: date
    end: date
    rows: tuple[ExternalWorklog, ...]
    complete: bool
    skipped: int
    stopped: ExternalSourceError | None


def time_status_for(error: ExternalSourceError | None, *, partial: bool = False) -> str:
    """The status a read ends with, from what stopped it."""
    if isinstance(error, ExternalSourceRateLimited):
        return TIME_STATUS_RATE_LIMITED
    if isinstance(error, ExternalSourceAuthError):
        return TIME_STATUS_AUTH_FAILED
    if isinstance(error, TimeTrackingOff):
        return TIME_STATUS_TRACKING_OFF
    if isinstance(error, OutOfTime):
        return TIME_STATUS_PARTIAL
    if error is not None:
        return TIME_STATUS_UNAVAILABLE
    return TIME_STATUS_PARTIAL if partial else TIME_STATUS_OK


def _shift(day: date, days: int) -> date:
    """A calendar day so many days away. Bounds a query; schedules nothing."""
    return day + timedelta(days=days)  # engine-boundary-ok: bounds of a read, not a schedule


def spans_to_read(account: JiraAccount, now: datetime) -> list[tuple[date, date]]:
    """The spans of days to read, the last 15 days first.

    The older ones start from a different one each quarter of an hour. Someone whose pull
    runs out of time every time still gets all of them: the background poll reads time four
    or five quarters apart, which steps through all three.
    """
    today = now.astimezone(account.time_zone).date()
    spans = [
        (
            _shift(today, 1 - SPAN_DAYS * (index + 1)),
            _shift(today, -SPAN_DAYS * index),
        )
        for index in range(SPAN_COUNT)
    ]
    older = spans[1:]
    first = int(now.timestamp() // (15 * 60)) % len(older)
    return [spans[0], *older[first:], *older[:first]]


class WorklogReader:
    """Reads one connection's worklogs. Holds the plaintext token, so never log it."""

    def __init__(
        self, *, base_url: str, secret: str, config: dict[str, Any], deadline: float
    ) -> None:
        """Prepare to read.

        Args:
            base_url: The connection's Jira address, already allow-listed.
            secret: The plaintext token.
            config: The connection's settings.
            deadline: ``time.monotonic()`` value after which no request is started.
        """
        self._backend = JiraSource._backend(config)
        self._config = config
        self._base = self._backend._base(base_url)
        self._headers = self._backend._headers(secret, config)
        self._deadline = deadline
        self._tracking_on: bool | None = None

    def _get(self, path: str, *, what: str, max_bytes: int | None = None) -> dict[str, Any]:
        if time.monotonic() >= self._deadline:
            raise OutOfTime("the pull ran out of time")
        url = f"{self._base}/rest/api/{self._backend.rest_version}/{path}"
        return self._backend._get_json(url, self._headers, what=what, max_bytes=max_bytes)

    def read_account(self) -> JiraAccount:
        """Ask Jira whose token this is, on every pull: it may have been replaced.

        Raises:
            ExternalSourceError: Jira could not be read, or named no account. Without
                one, no row could be told from another person's.
        """
        payload = self._get("myself", what="account")
        ref = payload.get(self._backend.account_field)
        if not isinstance(ref, str) or not ref or len(ref) > 255 or not ref.isprintable():
            raise ExternalSourceError("Jira did not say whose token this is")
        name = payload.get("timeZone")
        try:
            zone = ZoneInfo(name if isinstance(name, str) and name else "UTC")
        except (ValueError, OSError, KeyError):
            # A zone this host does not know.
            zone = ZoneInfo("UTC")
        return JiraAccount(ref=ref, time_zone=zone)

    def read_span(self, account: JiraAccount, start: date, end: date) -> SpanReading:
        """Read the person's worklogs from ``start`` to ``end``, both included.

        Never raises for a failed request: what was read before it is returned, marked
        incomplete, with the failure in ``stopped``.
        """
        rows: dict[str, ExternalWorklog] = {}
        complete = True
        skipped = 0
        stopped: ExternalSourceError | None = None
        try:
            issues, all_issues = self._find_issues(start, end)
            complete = all_issues
            for issue in issues:
                key = issue.get("key")
                if not isinstance(key, str) or not _ISSUE_KEY_RE.fullmatch(key):
                    skipped += 1
                    continue
                try:
                    found, whole = self._own_worklogs(account, issue, key, start, end)
                except ExternalSourceTooLarge:
                    skipped += 1
                    continue
                except ExternalSourceHttpError as exc:
                    if exc.status != 404:
                        raise
                    # Deleted or hidden since the search, unless tracking is off.
                    self._require_tracking()
                    skipped += 1
                    continue
                rows.update((row.external_id, row) for row in found)
                if not whole:
                    skipped += 1
        except ExternalSourceError as exc:
            stopped = exc
        return SpanReading(
            start=start,
            end=end,
            rows=tuple(rows.values()),
            complete=complete and not skipped and stopped is None,
            skipped=skipped,
            stopped=stopped,
        )

    def _find_issues(self, start: date, end: date) -> tuple[list[dict[str, Any]], bool]:
        """The issues the person logged time on, and whether that is all of them.

        ``worklogDate`` compares days in the server's time zone, not the person's, so a
        day is added on each side and :meth:`_own_worklogs` decides the day. The
        connection's project filter applies here too: it says which projects may leave
        Jira at all. Its own query does not, because it selects assigned work.
        """
        jql = _compose_jql(
            "worklogAuthor = currentUser()"
            f' AND worklogDate >= "{_shift(start, -1).isoformat()}"'
            f' AND worklogDate <= "{_shift(end, 1).isoformat()}"'
            " ORDER BY updated DESC",
            self._config.get("project_keys"),
        )
        if time.monotonic() >= self._deadline:
            raise OutOfTime("the pull ran out of time")
        try:
            found = self._backend._search(
                base=self._base, headers=self._headers, jql=jql, fields="summary"
            )
        except (ExternalSourceConfigError, ExternalSourceHttpError) as exc:
            # Jira does not know the worklog fields while its time tracking is off.
            if isinstance(exc, ExternalSourceConfigError) or exc.status == 400:
                self._require_tracking()
            raise
        return found.issues, found.more is False

    def _require_tracking(self) -> None:
        """Raise :class:`TimeTrackingOff` if Jira says its time tracking is off."""
        if self._tracking_on is None:
            try:
                settings = self._get("configuration", what="settings")
            except (ExternalSourceRateLimited, OutOfTime):
                raise
            except ExternalSourceError:
                settings = {}
            self._tracking_on = settings.get("timeTrackingEnabled") is not False
        if not self._tracking_on:
            raise TimeTrackingOff("time tracking is switched off in Jira")

    def _own_worklogs(
        self, account: JiraAccount, issue: dict[str, Any], key: str, start: date, end: date
    ) -> tuple[list[ExternalWorklog], bool]:
        """The person's rows on one issue, and whether none of them was lost.

        Other people's rows end here: they are compared by account and dropped before any
        other field of theirs is looked at.
        """
        query = ""
        if self._backend.worklogs_take_dates:
            first = datetime.combine(start, clock.min, account.time_zone)
            after = datetime.combine(_shift(end, 1), clock.min, account.time_zone)
            # Both bounds exclude the moment they name, hence the millisecond before.
            bounds = {
                "startedAfter": int(first.timestamp() * 1000) - 1,
                "startedBefore": int(after.timestamp() * 1000),
            }
            query = "?" + urllib.parse.urlencode(bounds)
        payload = self._get(
            f"issue/{key}/worklog{query}", what="worklogs", max_bytes=_MAX_WORKLOG_BYTES
        )
        if not isinstance(payload.get("worklogs"), list):
            return [], False
        everyone = _as_dicts(payload["worklogs"])
        whole = (_as_non_negative_int(payload.get("total")) or 0) <= len(everyone)
        title = clean_title(_as_dict(issue.get("fields")).get("summary"))
        rows: list[ExternalWorklog] = []
        for raw in everyone:
            if _as_dict(raw.get("author")).get(self._backend.account_field) != account.ref:
                continue
            started_at = _parse_started(raw.get("started"))
            seconds = _as_non_negative_int(raw.get("timeSpentSeconds"))
            worklog_id = raw.get("id")
            if (
                started_at is None
                or seconds is None
                or seconds > _MAX_MINUTES * 60
                or not isinstance(worklog_id, str)
                or not worklog_id.isascii()
                or not worklog_id.isalnum()
                or len(worklog_id) > _MAX_WORKLOG_ID
            ):
                whole = False
                continue
            minutes = seconds // 60
            if minutes == 0 or not start <= started_at.astimezone(account.time_zone).date() <= end:
                continue
            rows.append(
                ExternalWorklog(
                    external_id=worklog_id,
                    issue_key=key,
                    title=title,
                    url=f"{self._base}/browse/{key}",
                    started_at=started_at,
                    minutes=minutes,
                )
            )
        return rows, whole


def clean_title(value: Any) -> str:
    """A title safe to store: no control or direction characters, at most 255 long."""
    if not isinstance(value, str):
        return ""
    kept = (
        " " if unicodedata.category(char) == "Cc" else char
        for char in value
        # A lone surrogate cannot be encoded, so the database would refuse the row.
        if char not in _BIDI_CONTROLS and unicodedata.category(char) != "Cs"
    )
    return " ".join("".join(kept).split())[:_MAX_TITLE]


def _parse_started(value: Any) -> datetime | None:
    """Parse Jira's ``2027-03-30T15:20:00.000+0000``; ``None`` if it has no offset."""
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
        # Converting near year 1 or 9999 overflows, and later code converts.
        parsed.astimezone(ZoneInfo("UTC"))
    except (ValueError, OverflowError):
        return None
    if parsed.tzinfo is None or not 2000 <= parsed.year <= 2200:
        return None
    return parsed
