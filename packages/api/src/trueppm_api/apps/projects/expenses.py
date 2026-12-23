"""Expense occurrences and totals for the cost summary (ADR-1462, #4905).

An expense is stored once. Its occurrences (the dates money is spent) are computed
here every time cost is read, and never stored. So editing a recurring expense
cannot leave old occurrence rows that disagree with it.

- A **one-time** expense has one occurrence, on its ``date``.
- A **recurring** expense has an occurrence on ``start`` and then every week, month
  or quarter after it, up to and including ``end``. A monthly expense that starts on
  the 31st falls on the last day of shorter months, and returns to the 31st after.

Two totals come out per project:

- ``expenses_to_date``: occurrences on or before today.
- ``expenses_at_completion``: every occurrence, past and future.

This is calendar arithmetic on whole dates, not schedule math, so it does not belong
in ``trueppm_scheduler``: no working calendar, duration or dependency is involved.
"""

from __future__ import annotations

import calendar
import datetime
from collections.abc import Collection, Iterator
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

#: The most occurrences one recurring expense may produce. Ten years of weekly
#: occurrences is 522, so this only stops a typo (an ``end`` in the year 9999) from
#: making every cost read slow.
MAX_OCCURRENCES = 600

_ZERO = Decimal("0.00")


@dataclass(frozen=True)
class Occurrence:
    """One date on which an expense is spent, and how much."""

    expense_id: Any
    date: datetime.date
    amount: Decimal


@dataclass
class ExpenseTotals:
    """A project's expense totals and the occurrences that make them up."""

    to_date: Decimal = _ZERO
    at_completion: Decimal = _ZERO
    occurrences: list[Occurrence] = field(default_factory=list)


def _add_months(start: datetime.date, months: int) -> datetime.date:
    """``start`` moved by ``months``, clamped to the month's last day."""
    month_index = start.month - 1 + months
    year = start.year + month_index // 12
    month = month_index % 12 + 1
    day = min(start.day, calendar.monthrange(year, month)[1])
    return datetime.date(year, month, day)


def recurring_dates(
    start: datetime.date, end: datetime.date, cadence: str
) -> Iterator[datetime.date]:
    """Each occurrence date of a recurring expense, from ``start`` up to ``end``.

    Every date is computed from ``start``, never from the previous date, so a
    monthly expense on the 31st does not drift to the 28th after February.
    """
    step = 0
    while step < MAX_OCCURRENCES:
        if cadence == "weekly":
            current = start + datetime.timedelta(weeks=step)
        elif cadence == "quarterly":
            current = _add_months(start, 3 * step)
        else:
            current = _add_months(start, step)
        if current > end:
            return
        yield current
        step += 1


def occurrences_of(expense: Any) -> list[Occurrence]:
    """Every occurrence of one expense row (a model instance or a values() dict)."""

    def get(name: str) -> Any:
        return expense[name] if isinstance(expense, dict) else getattr(expense, name)

    amount = get("amount")
    if get("kind") == "one_time":
        day = get("date")
        return [] if day is None else [Occurrence(get("id"), day, amount)]
    start, end, cadence = get("start"), get("end"), get("cadence")
    if start is None or end is None or not cadence:
        return []
    return [Occurrence(get("id"), day, amount) for day in recurring_dates(start, end, cadence)]


def project_expense_totals(
    project_ids: Collection[Any], *, today: datetime.date | None = None
) -> dict[Any, ExpenseTotals]:
    """Expense totals per project: one query for any number of projects.

    Soft-deleted expenses do not count. A project with no expenses gets zero totals
    and no occurrences.
    """
    from trueppm_api.apps.projects.models import Expense
    from trueppm_api.apps.scheduling.services import project_today, project_todays

    out: dict[Any, ExpenseTotals] = {pid: ExpenseTotals() for pid in project_ids}
    if not out:
        return out
    todays = dict.fromkeys(out, today) if today is not None else project_todays(list(out))
    rows = (
        Expense.objects.filter(project_id__in=list(out), is_deleted=False)
        .order_by("created_at", "id")
        .values("id", "project_id", "kind", "amount", "date", "start", "end", "cadence")
    )
    for row in rows:
        totals = out[row["project_id"]]
        day = todays.get(row["project_id"]) or project_today(None)
        for occ in occurrences_of(row):
            totals.occurrences.append(occ)
            totals.at_completion += occ.amount
            if occ.date <= day:
                totals.to_date += occ.amount
    for totals in out.values():
        totals.occurrences.sort(key=lambda o: (o.date, str(o.expense_id)))
    return out
