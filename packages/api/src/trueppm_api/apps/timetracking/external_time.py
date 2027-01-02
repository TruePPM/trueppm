"""Time a person logged in another system, kept as a read-only copy (ADR-1813).

The boundary between the worker that reads the other system (``apps/integrations``,
the higher layer) and the tables that hold the copy. The worker hands over rows that
are already the person's own, cleaned and in the person's time zone; everything that
depends on a timesheet week is decided on this side.

Not built yet: the functions raise ``NotImplementedError`` until the tables exist
(#5673). The option that leads here is off for everyone, and nothing in the product
offers it.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime


@dataclass(frozen=True)
class ExternalWorklog:
    """One worklog the person wrote in the other system.

    Attributes:
        external_id: The worklog's id there. Unique per person and source.
        issue_key: The issue it was logged on, such as ``MT-118``.
        title: The issue's title. Written by others, so untrusted even though control
            characters are gone and it is cut at 255 characters.
        url: Link to the issue, built from the connection's own address and the key.
        started_at: When the work started (aware). Its day is the day in the time zone
            passed to :func:`apply_span`.
        minutes: Minutes logged, above zero. One worklog can be longer than a day.
    """

    external_id: str
    issue_key: str
    title: str
    url: str
    started_at: datetime
    minutes: int


def apply_span(
    *,
    user_id: int,
    source: str,
    account_ref: str,
    time_zone: str,
    start: date,
    end: date,
    rows: Sequence[ExternalWorklog],
    complete: bool,
) -> None:
    """Store what was read for the days ``start`` to ``end``, both included.

    The caller holds a transaction and a lock on the connection.

    Args:
        user_id: The person the connection belongs to.
        source: The source key, ``"jira"``.
        account_ref: The account in the other system the rows belong to. If it is not
            the stored one, the whole copy is cleared before anything is written.
        time_zone: IANA name of the zone that decides a row's day.
        start: First day read.
        end: Last day read.
        rows: The person's worklogs in those days.
        complete: Whether ``rows`` is all of them. Only then may a stored row of these
            days that is missing from ``rows`` be removed.
    """
    raise NotImplementedError


def set_reading(*, user_id: int, source: str, enabled: bool) -> None:
    """Turn reading on or off. Off also deletes the live copy.

    The caller holds a transaction, so the switch and the deletion commit together.
    Turning it off when it was never on does nothing. Off followed by on in one
    transaction is how a connection that now points at another account is cleared.
    """
    raise NotImplementedError


def record_status(*, user_id: int, source: str, status: str, skipped: int = 0) -> None:
    """Record how the last read ended.

    Args:
        user_id: The person the connection belongs to.
        source: The source key.
        status: One of ``ok``, ``partial``, ``rate_limited``, ``auth_failed``,
            ``unavailable`` and ``tracking_off``. Only the first two mean that the copy
            is as fresh as this read.
        skipped: Issues whose time could not be read.
    """
    raise NotImplementedError
