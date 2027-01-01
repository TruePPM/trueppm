""" "What if we hire one more?": a 13-week capacity model that writes nothing.

One question, answered from the load the viewer can already read: if one more person
with a given role started on a given date, how much of the work that takes that role's
people over 100% could they absorb? The base load is :func:`utilization.people_weeks`,
the read under ``/me/people-load/``, so the "before" grid is the People capacity view's
own figures. This module only moves unit-days between those rows and the modeled seat.

Rules the model keeps to:

- **Only the overflow moves.** A person-week that is not over capacity is untouched, and
  one that is gives up no more than takes it back to 100%. Moving more would be a
  rebalancing plan, which is a different question.
- **Only work on the chosen projects moves.** Overflow booked elsewhere stays.
- **The seat works whole weeks.** Load is judged by the week, so a start date inside a
  week counts from the following Monday. Counting part of a week would credit the hire
  with work booked before they arrived.
- **The seat works Monday to Friday, with no time off**, because a person who has not
  been hired has no calendar yet.
- **The most loaded person is relieved first**, ties by name, so when the seat cannot
  take everything the answer favors the worst case, not the largest count of cleared weeks.

Scope is deliberately one stateless question. Saving, naming, comparing or sharing
scenarios is Enterprise and has no hook here.
"""

from __future__ import annotations

import dataclasses
import datetime
from collections.abc import Collection, Sequence
from typing import Any

from trueppm_api.apps.projects.utilization import (
    PEOPLE_LOAD_ALL_WITHHELD,
    PEOPLE_LOAD_NO_PEOPLE,
    PEOPLE_LOAD_NO_PROJECTS,
    UNIT_DAY_EPSILON,
    PersonWeeks,
    most_loaded_first,
    people_load_cell,
    person_cells,
    person_load_row,
)
from trueppm_api.apps.resources.profile_rules import NON_HUMAN_KINDS

#: The horizon: 13 weeks, a 90-day look ahead in whole weeks.
WHATIF_WEEKS = 13
#: Weeks from this Monday to the default start date. Nobody starts today.
DEFAULT_START_OFFSET_WEEKS = 4
DEFAULT_RAMP_WEEKS = 4
DEFAULT_RAMP_FROM_PCT = 25
DEFAULT_CAPACITY_PCT = 100
#: Working days in the modeled seat's week (Monday to Friday).
SEAT_DAYS_PER_WEEK = 5

WHATIF_NO_ROLES = "no_roles"
WHATIF_NO_PEOPLE_IN_ROLE = "no_people_in_role"
#: Why the grids are empty (rule 119). The first three are ``/me/people-load/``'s codes.
WHATIF_REASON_CHOICES = [
    PEOPLE_LOAD_NO_PROJECTS,
    PEOPLE_LOAD_NO_PEOPLE,
    PEOPLE_LOAD_ALL_WITHHELD,
    WHATIF_NO_ROLES,
    WHATIF_NO_PEOPLE_IN_ROLE,
]


@dataclasses.dataclass(frozen=True)
class HireInputs:
    """The modeled hire.

    Attributes:
        start: The date asked for; the seat works from :attr:`start_week`.
        ramp_weeks: Weeks until full productivity; 0 means productive from the first week.
        ramp_from_pct: Productivity in the first week, percent.
        capacity_pct: Weekly capacity once ramped, percent of a full-time week.
        project_ids: The projects the hire can take work from.
    """

    start: datetime.date
    ramp_weeks: int
    ramp_from_pct: int
    capacity_pct: int
    project_ids: Collection[str]

    @property
    def start_week(self) -> datetime.date:
        """The Monday on or after :attr:`start`: the first whole week the seat works."""
        to_monday = -self.start.weekday() % 7
        # engine-boundary-ok: rounds a date to a week boundary, no working time involved
        return self.start + datetime.timedelta(days=to_monday)

    def seat_unit_days(self, week_start: datetime.date) -> float:
        """Unit-days of work the seat can take in the week of *week_start*.

        Productivity rises evenly from ``ramp_from_pct`` in the first week to 100% in the
        week after the ramp ends: 4 weeks from 25% reads 25, 44, 63, 81, then 100.
        """
        weeks_in = (week_start - self.start_week).days // 7
        if weeks_in < 0:
            return 0.0
        productivity = 100.0
        if weeks_in < self.ramp_weeks:
            rise = 100 - self.ramp_from_pct
            productivity = self.ramp_from_pct + rise * weeks_in / self.ramp_weeks
        return SEAT_DAYS_PER_WEEK * self.capacity_pct * productivity / 10_000


def role_key(role: str) -> str:
    """The form two job roles are compared in: job role is free text on the resource."""
    return " ".join(role.split()).casefold()


def _is_over(cell: dict[str, Any]) -> bool:
    return bool(cell["overallocated"])


def _before_row(person: PersonWeeks, weeks: Sequence[datetime.date]) -> dict[str, Any]:
    return person_load_row(person, person_cells(person, weeks))


def role_options(rows: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """The roles a hire can be modeled for, by name, with each role's over-100% weeks.

    *rows* are ``person_load_row`` rows. People with no job role belong to no option:
    there is no way to say which role would relieve them.
    """
    groups: dict[str, dict[str, Any]] = {}
    for row in sorted(rows, key=lambda r: r["job_role"]):
        key = role_key(row["job_role"])
        if not key:
            continue
        group = groups.setdefault(
            key,
            {
                "role": " ".join(row["job_role"].split()),
                "people_count": 0,
                "over_person_weeks": 0,
            },
        )
        group["people_count"] += 1
        group["over_person_weeks"] += sum(map(_is_over, row["cells"]))
    return [groups[key] for key in sorted(groups)]


def _peak_from(
    rows: Sequence[dict[str, Any]], weeks: Sequence[datetime.date], first: datetime.date
) -> int | None:
    loads = [
        cell["load_pct"]
        for row in rows
        for week, cell in zip(weeks, row["cells"], strict=True)
        if week >= first and cell["load_pct"] is not None
    ]
    return max(loads, default=None)


def model_hire(
    people: Sequence[PersonWeeks],
    weeks: Sequence[datetime.date],
    role: str | None,
    hire: HireInputs,
) -> dict[str, Any]:
    """Move one role's overflow onto a modeled seat and report before and after.

    Args:
        people: Everyone in the viewer's scope, from ``utilization.people_weeks``.
        weeks: The Mondays *people* was read for, in order.
        role: The role hired for. ``None`` picks the role with the most over-100%
            person-weeks (ties by name), the one the question is most likely about.
        hire: The other inputs.

    Returns:
        The response's computed fields. ``before`` and ``after`` hold the same people in
        the same order, so the two grids line up row for row. Figures cover people with
        the role only; the other roles' overflow is counted apart, in
        ``remaining.other_roles``, because this hire cannot touch it. ``remaining`` gives
        each person-week still over 100% exactly one cause.
    """
    # A hire relieves people. An agent or machine with a job role is not one of them: its
    # tasks at once are not hours a new person could take over.
    people = [p for p in people if p.resource.resource_kind not in NON_HUMAN_KINDS]
    rows = {id(person): _before_row(person, weeks) for person in people}
    roles = role_options(list(rows.values()))
    if role is None and roles:
        role = max(roles, key=lambda r: r["over_person_weeks"])["role"]
    key = role_key(role or "")

    pool = sorted(
        (p for p in people if key and role_key(p.resource.job_role or "") == key),
        key=lambda p: most_loaded_first(rows[id(p)]),
    )
    before = [rows[id(p)] for p in pool]
    all_over = sum(_is_over(cell) for row in rows.values() for cell in row["cells"])
    over_before = sum(_is_over(cell) for row in before for cell in row["cells"])

    after_cells: list[list[dict[str, Any]]] = [[] for _ in pool]
    seat_cells: list[dict[str, Any]] = []
    remaining = {"before_start": 0, "seat_full": 0, "other_projects": 0}
    for i, week in enumerate(weeks):
        available = free = hire.seat_unit_days(week)
        # ISO dates compare in date order, so a day's week needs no parsing.
        first_day, next_week = week.isoformat(), (week + datetime.timedelta(weeks=1)).isoformat()
        # Each over person's booked unit-days after the hire, most loaded first.
        booked = {n: person.booked[i] for n, person in enumerate(pool)}
        cause: dict[int, str] = {}
        over = [n for n in booked if _is_over(before[n]["cells"][i])]
        for n in sorted(over, key=lambda n: _relief_order(before[n], i)):
            person = pool[n]
            excess = person.booked[i] - person.capacity[i]
            on_chosen = sum(
                units
                for pid, days in person.days_by_project.items()
                if pid in hire.project_ids
                for iso, units in days.items()
                if first_day <= iso < next_week
            )
            movable = min(excess, on_chosen)
            taken = min(movable, free)
            free -= taken
            booked[n] -= taken
            if week < hire.start_week:
                cause[n] = "before_start"
            elif taken < movable - UNIT_DAY_EPSILON:
                cause[n] = "seat_full"
            else:
                cause[n] = "other_projects"
        for n, person in enumerate(pool):
            # Moving all of a person's work off a week they have no capacity in leaves
            # a float remainder, which must not read as work still booked there.
            left = booked[n] if booked[n] > UNIT_DAY_EPSILON else 0.0
            had = person.booked[i]
            cell = people_load_cell(
                week,
                left,
                person.capacity[i],
                person.estimated[i],
                # What moves is a slice of the whole week, bookings and tasks alike.
                from_booking=person.from_booking[i] * left / had if had > 0 else 0.0,
                # The model moves work by the week, so it cannot say which day it leaves.
                busiest_day_over=person.busiest_day_over[i] if left == had else None,
            )
            after_cells[n].append(cell)
            if _is_over(cell):
                remaining[cause[n]] += 1
        seat_cells.append(people_load_cell(week, available - free, available, False))

    after = [person_load_row(p, cells) for p, cells in zip(pool, after_cells, strict=True)]
    return {
        "role": role,
        "roles": roles,
        "before": before,
        "after": after,
        "seat": seat_cells if pool else [],
        "over_person_weeks": {"before": over_before, "after": sum(remaining.values())},
        "peak_after_start_pct": {
            "before": _peak_from(before, weeks, hire.start_week),
            "after": _peak_from(after, weeks, hire.start_week),
        },
        "remaining": {**remaining, "other_roles": all_over - over_before},
        "reason": _empty_reason(people, roles, pool),
    }


def _relief_order(row: dict[str, Any], week: int) -> tuple[bool, int, str]:
    """Sort key within one week: work with no capacity at all first, then highest load."""
    pct = row["cells"][week]["load_pct"]
    return (pct is not None, -(pct or 0), row["name"].lower())


def _empty_reason(
    people: Sequence[PersonWeeks], roles: Sequence[dict[str, Any]], pool: Sequence[PersonWeeks]
) -> str | None:
    if pool:
        return None
    if not people:
        return PEOPLE_LOAD_NO_PEOPLE
    return WHATIF_NO_PEOPLE_IN_ROLE if roles else WHATIF_NO_ROLES
