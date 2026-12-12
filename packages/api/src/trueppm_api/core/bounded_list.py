"""A row ceiling for list endpoints that deliberately return a bare JSON array."""

from __future__ import annotations

from typing import Any

from rest_framework.response import Response

#: Most rows a bare-array list returns. Roster-sized lists (memberships, mention
#: groups, one user's entries on one task) stay far below it; a program with
#: thousands of SSO-provisioned members does not, and would otherwise return a
#: multi-megabyte body on every settings-page load (#4658).
BARE_LIST_ROW_CEILING = 2000

TRUNCATED_HEADER = "X-Truncated"
TOTAL_COUNT_HEADER = "X-Total-Count"


def bounded(qs: Any, *, ceiling: int | None = None) -> tuple[list[Any], int | None]:
    """Return ``(rows, total)``: at most ``ceiling`` rows, and the full count if cut.

    Fetches ``ceiling + 1`` rows so the common (under-ceiling) case costs one query
    and no COUNT; only an over-ceiling list pays a second query for the total.
    ``total`` is ``None`` when nothing was cut.
    """
    ceiling = BARE_LIST_ROW_CEILING if ceiling is None else ceiling
    rows = list(qs[: ceiling + 1])
    if len(rows) <= ceiling:
        return rows, None
    return rows[:ceiling], qs.count()


def mark_truncated(response: Response, total: int | None) -> Response:
    """Flag a cut list in response headers, leaving the bare-array body unchanged.

    Headers, not a body field, because turning a bare array into an envelope is a
    contract change for every client (and the e2e schema guard); a client that
    does not read the headers behaves exactly as before.
    """
    if total is not None:
        response[TRUNCATED_HEADER] = "true"
        response[TOTAL_COUNT_HEADER] = str(total)
    return response
