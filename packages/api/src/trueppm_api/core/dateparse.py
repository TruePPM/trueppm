"""Total wrappers around Django's ISO 8601 parsers.

``django.utils.dateparse`` returns ``None`` for text that does not look like a
date, but **raises** ``ValueError`` for text that does and names an impossible one
(``2024-13-01``). A caller that only checks for ``None`` therefore answers 500 to
a typo in a query parameter (#5093). These return ``None`` for both, so each
caller keeps its one existing "unparsable" branch.
"""

from __future__ import annotations

import datetime

from django.utils import dateparse


def parse_date(value: str) -> datetime.date | None:
    """Parse ``YYYY-MM-DD``; ``None`` when malformed or out of range."""
    try:
        return dateparse.parse_date(value)
    except ValueError:
        return None


def parse_datetime(value: str) -> datetime.datetime | None:
    """Parse an ISO 8601 datetime; ``None`` when malformed or out of range."""
    try:
        return dateparse.parse_datetime(value)
    except ValueError:
        return None


# ``date.fromisoformat`` accepts up to 9999-12-31, and handlers then add days or
# weeks to the result (a week window, a per-day walk), which raises OverflowError
# (a 500) at the top of the range. A request-derived date that feeds such
# arithmetic is refused past this ceiling instead (#5389). It is far beyond any
# schedule, so it only ever refuses an abusive value.
LATEST_WINDOW_DATE = datetime.date(9998, 1, 1)


def exceeds_window_ceiling(value: datetime.date) -> bool:
    """True when ``value`` is too close to ``date.max`` to do window arithmetic on."""
    return value > LATEST_WINDOW_DATE
