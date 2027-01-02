"""Allocation conflict check: the weekly verdict for a proposed booking (#4806, ADR-1500).

One function, :func:`build_verdict`, answers both the dry run and the real save, so the
two cannot disagree. It also judges a proposed task assignment, and
:func:`build_roster_load` reads a whole roster as it stands; all three measure a week
with :func:`_week_load`, so a roster row and a verdict cannot disagree either. Nothing
here writes.

A booking is a share of full time held across an inclusive date window
(``ProjectResource.share_pct`` / ``share_start`` / ``share_end``). On any day, a
project's draw on a person is the **larger** of its booked share and the person's
assigned ``TaskResource.units`` there: a booking is a reservation that tasks draw
down, so adding the two would count the same work twice. ``Task.assignee`` is never
counted (``TaskResource`` is the capacity record).

Only the days inside the proposed window are judged: a week the window starts or
ends in is read over its overlap with the window, never over days the booking does
not touch. And a week **breaks** only when the proposal leaves it over the ceiling
*and* higher than it is today, so a change that lowers a booking, or that lands in a
week already over for reasons it does not add to, is never refused.

Load on a project whose per-person load the caller may not read (ADR-1500 §7) is
counted in full but never displayed as a number: any figure it is part of is
``None``, and the verdict says only whether the week fits.

This is load arithmetic, not scheduling: task spans are read from the CPM engine's own
output and nothing here dates, snaps or samples a task.
"""

from __future__ import annotations

import datetime
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from decimal import Decimal
from typing import Any, NamedTuple, cast

from django.db.models import DateField
from django.db.models.functions import Coalesce
from django.utils import timezone

from trueppm_api.apps.projects.lifecycle import exclude_draft_projects
from trueppm_api.apps.projects.metric_provenance import definitions_for
from trueppm_api.apps.projects.models import Task
from trueppm_api.apps.projects.utilization import (
    _DEFAULT_WORKING_DAYS,
    _count_working_days_in_range,
    _exception_ranges,
    _first_working_day_in,
    _peak_candidate_days,
    project_draw,
)
from trueppm_api.apps.resources.capacity import CapacityProfile, member_baselines, own_capacity
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.resources.profile import review_limit

#: Longest booking window one check accepts.
MAX_BOOKING_WEEKS = 104
#: How far later the "move" resolution looks for a window that fits.
MOVE_SEARCH_WEEKS = 26
#: ``reason`` on a figure left out because it includes load the caller may not read.
WITHHELD = "withheld"

_ONE_WEEK = datetime.timedelta(weeks=1)
_HUNDRED = Decimal("100")
_ZERO = Decimal("0")


class _Span(NamedTuple):
    """One dated draw on the person by one project."""

    project_id: str
    booked: bool  # True: a booked share. False: an assigned task.
    pct: Decimal
    start: datetime.date
    end: datetime.date
    hidden: bool  # The caller may not read this project's per-person load.
    proposal: bool = False
    task_id: str | None = None  # Set on an assigned task.


class _Week(NamedTuple):
    week_start: datetime.date
    load: Decimal
    time_off: Decimal
    by_project: dict[str, Decimal]
    proposal: Decimal  # The share on the peak day of the span marked ``proposal``.
    withheld: bool  # Hidden load falls on the judged days.
    ceiling: Decimal  # The person's capacity on the judged day.


class _Judged(NamedTuple):
    after: _Week  # With the proposal in place of this project's stored booking.
    before: _Week  # As things stand.


class _Calendar(NamedTuple):
    mask: int
    exceptions: list[tuple[datetime.date, datetime.date]]


def _monday(day: datetime.date) -> datetime.date:
    return day - day.resolution * day.weekday()


def whole_weeks(first: datetime.date, weeks: int) -> tuple[datetime.date, datetime.date]:
    """The Monday and Sunday bounding ``weeks`` whole weeks from the one holding ``first``."""
    start = _monday(first)
    return start, start + _ONE_WEEK * weeks - start.resolution


def _pct(value: Decimal) -> float:
    return float(value.quantize(Decimal("0.1")))


class _Ceilings(NamedTuple):
    """The person's capacity on the judged days of one week, as percents."""

    #: First working day of each run of days with one capacity, and that capacity.
    changes: list[tuple[datetime.date, Decimal]]
    lowest: Decimal

    def on(self, day: datetime.date) -> Decimal:
        """The ceiling on ``day``; before the first working day, the lowest of the week."""
        return next((pct for first, pct in reversed(self.changes) if first <= day), self.lowest)


def _ceilings(
    capacity: CapacityProfile, calendar: _Calendar, start: datetime.date, end: datetime.date
) -> _Ceilings:
    """The ceilings of ``start``..``end``, working days only.

    A baseline that takes effect on a Saturday says nothing about the week before it.
    """
    changes = [
        (first, period.capacity.units * _HUNDRED)
        for period in capacity.periods()
        if (part := period.clip(start, end)) is not None
        and (first := _first_working_day_in(calendar.mask, [], *part)) is not None
    ]
    return _Ceilings(
        changes,
        min((pct for _first, pct in changes), default=capacity.lowest(start, end).units * _HUNDRED),
    )


def _week_load(
    spans: list[_Span],
    calendar: _Calendar,
    week_start: datetime.date,
    window: tuple[datetime.date, datetime.date],
    capacity: CapacityProfile,
) -> _Week:
    """The judged day of one week that is furthest over its own ceiling, or closest to it.

    That is the busiest day, unless an availability baseline starts or ends inside the
    week: then a quieter day at a lower capacity can be the one that breaks. Its load
    includes the week's time off as a percent of that day's ceiling.

    The judged days are the week's overlap with ``window``: a draw on a day the
    booking does not cover says nothing about whether the booking fits.
    """
    part_start = max(week_start, window[0])
    part_end = min(week_start + _ONE_WEEK - week_start.resolution, window[1])
    clipped = [
        s._replace(start=max(s.start, part_start), end=min(s.end, part_end))
        for s in spans
        if s.start <= part_end and s.end >= part_start
    ]
    nominal = _count_working_days_in_range(calendar.mask, [], part_start, part_end)
    ceilings = _ceilings(capacity, calendar, part_start, part_end)
    off_share = _ZERO
    if nominal:
        working = _count_working_days_in_range(
            calendar.mask, calendar.exceptions, part_start, part_end
        )
        off_share = Decimal(nominal - working) / Decimal(nominal)

    withheld = any(s.hidden and s.pct > 0 for s in clipped)
    # With nothing booked, the tightest day: time off alone never exceeds a ceiling.
    judged = _Week(
        week_start,
        ceilings.lowest * off_share,
        ceilings.lowest * off_share,
        {},
        _ZERO,
        withheld,
        ceilings.lowest,
    )
    booked = False
    # Judged on the calendar's weekdays *ignoring* exceptions: time off is charged
    # once, as ``time_off``, and a booking inside an all-off week must still count.
    # Load peaks where a span starts; capacity changes where a period does.
    days = {
        *_peak_candidate_days([(s.pct, s.start, s.end) for s in clipped], calendar.mask, []),
        *(first for first, _pct_units in ceilings.changes),
    }
    for day in sorted(d for d in days if part_start <= d <= part_end):
        share: dict[str, Decimal] = defaultdict(Decimal)
        tasks: dict[str, Decimal] = defaultdict(Decimal)
        proposal = _ZERO
        for s in clipped:
            if s.start <= day <= s.end:
                (share if s.booked else tasks)[s.project_id] += s.pct
                if s.proposal:
                    proposal += s.pct
        by_project = {pid: project_draw(share[pid], tasks[pid]) for pid in {*share, *tasks}}
        total = sum(by_project.values(), _ZERO)
        if total <= 0:
            continue
        ceiling = ceilings.on(day)
        time_off = ceiling * off_share
        load = total + time_off
        if not booked or load - ceiling > judged.load - judged.ceiling:
            booked = True
            judged = _Week(week_start, load, time_off, by_project, proposal, withheld, ceiling)
    return judged


def _spans(
    resource_ids: Iterable[Any],
    range_start: datetime.date,
    range_end: datetime.date,
    visible: dict[str, str],
) -> dict[str, list[_Span]]:
    """Every existing draw on these people that overlaps the range, by resource id.

    Two queries, whatever the number of people. Draft projects are left out, as on
    ``/me/people-load/`` (a half-built plan would put someone over on paper); archived
    projects count, as they do there.
    """
    ids = list(resource_ids)
    out: dict[str, list[_Span]] = {str(rid): [] for rid in ids}
    bookings = exclude_draft_projects(
        ProjectResource.objects.active().filter(
            resource_id__in=ids,
            share_pct__isnull=False,
            share_start__lte=range_end,
            share_end__gte=range_start,
            project__is_deleted=False,
        )
    ).values_list("resource_id", "project_id", "share_pct", "share_start", "share_end")
    for rid, pid, pct, start, end in bookings:
        # The filter above excludes NULL share and window; ``cast`` narrows for mypy.
        out[str(rid)].append(
            _Span(
                str(pid),
                True,
                Decimal(cast("int", pct)),
                cast("datetime.date", start),
                cast("datetime.date", end),
                str(pid) not in visible,
            )
        )
    committed = exclude_draft_projects(Task.committed.filter(project__is_deleted=False)).exclude(
        status="COMPLETE"
    )
    rows = (
        TaskResource.objects.filter(resource_id__in=ids, task_id__in=committed.values("pk"))
        .annotate(
            _span_start=Coalesce(
                "task__scheduled_start", "task__early_start", output_field=DateField()
            )
        )
        .filter(_span_start__lte=range_end, task__early_finish__gte=range_start)
        .values_list(
            "resource_id",
            "task_id",
            "task__project_id",
            "units",
            "_span_start",
            "task__early_finish",
        )
    )
    for rid, task_id, pid, units, start, end in rows:
        out[str(rid)].append(
            _Span(
                str(pid),
                False,
                units * _HUNDRED,
                cast("datetime.date", start),
                cast("datetime.date", end),
                str(pid) not in visible,
                task_id=str(task_id),
            )
        )
    return out


def _calendar_of(resource: Resource, project: Any) -> _Calendar:
    """The person's own calendar, else the project's, else Monday to Friday."""
    row = resource.calendar or project.calendar
    return _Calendar(
        row.working_days if row else _DEFAULT_WORKING_DAYS,
        _exception_ranges(row.exceptions) if row else [],
    )


def _over(week: _Week) -> bool:
    return _pct(week.load) > _pct(week.ceiling)


def week_is_over(
    draws: Iterable[tuple[str, bool, Decimal, datetime.date, datetime.date]],
    working_days: int,
    exceptions: list[tuple[datetime.date, datetime.date]],
    window: tuple[datetime.date, datetime.date],
    capacity: CapacityProfile,
) -> bool:
    """Whether the check would call a week over capacity as it stands.

    For ``/me/people-load/``, which averages a week and marks one this judges over. The
    caller passes only load its reader may see.

    Args:
        draws: ``(project_id, booked, units, start, end)``, ``booked`` being true for a
            booking and false for a task.
        working_days: The calendar's weekday bitmask.
        exceptions: The calendar's non-working ranges.
        window: The days judged, inside one week.
        capacity: The person's capacity.
    """
    spans = [
        _Span(pid, booked, units * _HUNDRED, start, end, hidden=False)
        for pid, booked, units, start, end in draws
    ]
    return _over(
        _week_load(spans, _Calendar(working_days, exceptions), _monday(window[0]), window, capacity)
    )


class PersonLoad(NamedTuple):
    """One person's existing draws and capacity, read once to judge several changes."""

    spans: list[_Span]
    capacity: CapacityProfile


def read_person_load(
    resource: Resource, start: datetime.date, end: datetime.date, visible: dict[str, str]
) -> PersonLoad:
    """What :func:`build_verdict` needs for any window inside ``start``..``end``."""
    first, last = _monday(start), end + _ONE_WEEK
    return PersonLoad(
        _spans([resource.pk], first, last, visible)[str(resource.pk)], own_capacity(resource)
    )


def _figure(value: Decimal, withheld: bool) -> float | None:
    return None if withheld else _pct(value)


def _line(kind: str, pid: str | None, name: str | None, pct: Decimal | None) -> dict[str, Any]:
    return {
        "kind": kind,
        "project_id": pid,
        "project_name": name,
        "pct": None if pct is None else _pct(pct),
    }


def _contributions(
    week: _Week, own_lines: list[dict[str, Any]], own: str, visible: dict[str, str]
) -> list[dict[str, Any]]:
    """What adds up to a week's load, after ``own_lines`` for this project.

    A project the caller may not read is never named and its draw never shown: it is
    one ``other_work`` line with a null ``pct``, and the week's ``load_pct`` is null
    too, so no visible figure is a total the hidden part could be subtracted from.
    The hidden part can still be inferred across repeated checks (ADR-1500). When
    nothing is hidden the parts sum to ``load_pct``.
    """
    lines = list(own_lines)
    for pid, value in sorted(week.by_project.items()):
        if pid != own and pid in visible:
            lines.append(_line("other_project", pid, visible[pid], value))
    if week.withheld:
        lines.append(_line("other_work", None, None, None))
    if week.time_off > 0:
        lines.append(_line("time_off", None, None, week.time_off))
    return lines


def _change_lines(
    week: _Week, project: Any, visible: dict[str, str], *, assignment: bool
) -> list[dict[str, Any]]:
    """This project's part of a week under a proposal.

    A booking stands for the whole project, so its line is the project's draw. An
    assignment is one task of several, so the rest of the project's draw is a second
    ``this_project`` line; without it the picker would show the other tasks as part of
    the change being made.
    """
    own = str(project.pk)
    if own not in visible:
        return [_line("this_change", own, project.name, week.proposal)]
    total = week.by_project.get(own, _ZERO)
    if not assignment:
        return [_line("this_change", own, project.name, total)]
    lines = [_line("this_change", own, project.name, week.proposal)]
    if total > week.proposal:
        lines.append(_line("this_project", own, project.name, total - week.proposal))
    return lines


def _peak(weeks: list[_Judged]) -> float | None:
    if not weeks or any(w.after.withheld for w in weeks):
        return None
    return _pct(max(w.after.load for w in weeks))


def _resolution(
    available: bool,
    start: datetime.date | None,
    end: datetime.date | None,
    weeks: list[_Judged],
) -> dict[str, Any]:
    return {
        "available": available,
        "start": start.isoformat() if start else None,
        "end": end.isoformat() if end else None,
        "peak_pct": _peak(weeks),
        "peak_reason": WITHHELD if weeks and _peak(weeks) is None else None,
    }


def build_verdict(
    *,
    resource: Resource,
    project: Any,
    share_pct: int | Decimal,
    start: datetime.date,
    end: datetime.date,
    visible_projects: dict[str, str],
    task_id: Any = None,
    changing: Mapping[str, Decimal] | None = None,
    load: PersonLoad | None = None,
) -> dict[str, Any]:
    """Judge a proposed booking, or a proposed assignment to one task, week by week.

    Each week is judged against the person's own ceiling. The proposal replaces what is
    stored in its place: this project's booking, or the person's assignment to the task.

    Args:
        resource: The person; load their ``calendar__exceptions`` with them.
        project: The project the booking is on.
        share_pct: Proposed share of full time, every week of the window.
        start: First day of the window (inclusive).
        end: Last day of the window (inclusive).
        visible_projects: ``{project_id: name}`` whose per-person load the caller may
            read (Scheduler or above, and the ADR-0104 ``capacity`` signal). Every
            other project's load is counted but withheld.
        task_id: Set when the proposal is an assignment of ``share_pct`` to this task
            over its dates. ``None`` for a booking.
        changing: ``{task_id: percent}`` for the person's other assignments the same save
            changes. They count at their new percent after the change and at their stored
            one before it, so a set of raises that each fit alone is still judged whole.
        load: Their load, when the caller has read it for several changes. ``resolutions``
            is then null: a bulk change offers no dates, and the search for them would run
            past what was read.

    Returns:
        The verdict body described by ``AllocationVerdictSerializer``.
    """
    calendar = _calendar_of(resource, project)
    # The ceiling is the person's own capacity, not a project override: the check spans
    # every project they are on. It is their default units, capped by their workspace
    # availability baseline on the days it covers (see ``capacity.py``).
    capacity = load.capacity if load is not None else own_capacity(resource)
    share = Decimal(share_pct)
    own = str(project.pk)
    assignment = task_id is not None
    replaced_task = str(task_id) if assignment else None
    if load is not None:
        spans = load.spans
    else:
        horizon = end + _ONE_WEEK * (MOVE_SEARCH_WEEKS + 1)
        spans = _spans([resource.pk], _monday(start), horizon, visible_projects)[str(resource.pk)]
    others: list[_Span] = []
    others_after: list[_Span] = []
    stored: list[_Span] = []
    for span in spans:
        if span.project_id == own and span.booked != assignment and span.task_id == replaced_task:
            # The row being replaced. Every member of this project can read it on the
            # roster or the task, so it is not hidden load.
            stored.append(span._replace(hidden=False))
            continue
        others.append(span)
        new_pct = (changing or {}).get(span.task_id or "")
        others_after.append(
            span
            if new_pct is None
            # Part of this project's change too, so its line is the whole of that change.
            else span._replace(pct=new_pct, proposal=span.project_id == own)
        )

    def evaluate(window_start: datetime.date, window_end: datetime.date) -> list[_Judged]:
        # The proposal is the caller's own input, so it is never hidden.
        proposal = _Span(own, not assignment, share, window_start, window_end, False, True)
        after_spans = [proposal, *others_after]
        before_spans = [*stored, *others]
        window = (window_start, window_end)
        out = []
        cursor = _monday(window_start)
        while cursor <= window_end:
            out.append(
                _Judged(
                    _week_load(after_spans, calendar, cursor, window, capacity),
                    _week_load(before_spans, calendar, cursor, window, capacity),
                )
            )
            cursor += _ONE_WEEK
        return out

    def breaks(judged: _Judged) -> bool:
        # Over the ceiling *because of* this change: it raises the week's worst day.
        # Measured from each day's own ceiling, since the change can move which day that is.
        after, before = judged
        return _over(after) and _pct(after.load - after.ceiling) > _pct(
            before.load - before.ceiling
        )

    weeks = evaluate(start, end)
    broken = next((w for w in weeks if breaks(w)), None)
    breaking = broken.after if broken is not None else None

    resolutions: dict[str, Any] | None = None
    if breaking is not None and load is None:
        # Shorten: stop the booking the day before the first week that breaks.
        if breaking.week_start > start:
            new_end = breaking.week_start - start.resolution
            shorten = _resolution(True, start, new_end, evaluate(start, new_end))
        else:
            shorten = _resolution(False, None, None, [])
        # Move: same length, the earliest later start (whole weeks) with no breaking week.
        move = _resolution(False, None, None, [])
        for offset in range(1, MOVE_SEARCH_WEEKS + 1):
            moved_start = start + _ONE_WEEK * offset
            moved_end = end + _ONE_WEEK * offset
            moved = evaluate(moved_start, moved_end)
            if not any(breaks(w) for w in moved):
                move = _resolution(True, moved_start, moved_end, moved)
                break
        resolutions = {
            "shorten": shorten,
            "move": move,
            "accept": _resolution(True, start, end, weeks),
        }

    peak = _peak(weeks)
    return {
        "fits": breaking is None,
        "ceiling_pct": _pct(min(w.after.ceiling for w in weeks)),
        "peak_pct": peak,
        "peak_reason": WITHHELD if peak is None else None,
        "first_breaking_week": None
        if broken is None or breaking is None
        else {
            "week_start": breaking.week_start.isoformat(),
            "load_pct": _figure(breaking.load, breaking.withheld),
            "current_load_pct": _figure(broken.before.load, broken.before.withheld),
            "ceiling_pct": _pct(breaking.ceiling),
            "reason": WITHHELD if breaking.withheld else None,
            "contributions": _contributions(
                breaking,
                _change_lines(breaking, project, visible_projects, assignment=assignment),
                own,
                visible_projects,
            ),
        },
        "weeks": [
            {
                "week_start": w.after.week_start.isoformat(),
                "load_pct": _figure(w.after.load, w.after.withheld),
                "current_load_pct": _figure(w.before.load, w.before.withheld),
                "ceiling_pct": _pct(w.after.ceiling),
                "reason": WITHHELD if w.after.withheld else None,
                "over": _over(w.after),
                "breaks": breaks(w),
            }
            for w in weeks
        ],
        "resolutions": resolutions,
        "as_of": timezone.now().isoformat(),
        "definitions": definitions_for(["allocation.load_pct"]),
    }


def _withheld_row(row: ProjectResource) -> dict[str, Any]:
    """A roster row with the booking every member may read and no load figure."""
    booked = row.share_pct is not None
    return {
        "id": str(row.pk),
        "resource": str(row.resource_id),
        "resource_name": row.resource.name,
        "role_title": row.role_title or row.resource.job_role,
        "resource_kind": row.resource.resource_kind,
        "review": review_limit(row.resource),
        "booking": {
            "share_pct": row.share_pct,
            "start": row.share_start.isoformat() if row.share_start else None,
            "end": row.share_end.isoformat() if row.share_end else None,
        }
        if booked
        else None,
        "ceiling_pct": None,
        "peak_pct": None,
        "peak_week": None,
        "over": None,
        "reason": WITHHELD,
        "shares": [],
    }


def build_roster_load(
    *,
    rows: Sequence[ProjectResource],
    project: Any,
    start: datetime.date,
    end: datetime.date,
    visible_projects: dict[str, str],
    assessable: set[str],
) -> list[dict[str, Any]]:
    """Each rostered person's booking and load over a run of whole weeks, as it stands.

    A person's figures are those of one week, the one furthest over its own ceiling or
    closest to it, so ``over`` always agrees with ``peak_pct`` and ``ceiling_pct`` even
    when a dated availability baseline gives the weeks different ceilings.

    When any week includes load the caller may not read, the peak is withheld for the
    whole range, as in a verdict. The week shown is then the first one over, which a
    verdict names too, or else the busiest by readable load: choosing it by the full
    load would say when the hidden work peaks.

    Args:
        rows: Live roster rows, with ``resource__calendar__exceptions`` loaded.
        project: The project, with its calendar.
        start: First day, a Monday (:func:`whole_weeks`).
        end: Last day, a Sunday.
        visible_projects: As for :func:`build_verdict`.
        assessable: Ids of the people whose load the caller may ask about at all. The
            others keep their booking, which every member reads, and nothing else.

    Returns:
        One ``RosterLoadPersonSerializer`` body per row, in the order given.
    """
    judged = [row for row in rows if str(row.resource_id) in assessable]
    spans = _spans([row.resource_id for row in judged], start, end, visible_projects)
    baselines = member_baselines([row.resource.user_id for row in judged])
    return [
        _roster_row(
            row,
            project,
            spans[str(row.resource_id)],
            start,
            end,
            visible_projects,
            own_capacity(row.resource, baselines),
        )
        if str(row.resource_id) in assessable
        else _withheld_row(row)
        for row in rows
    ]


def _roster_row(
    row: ProjectResource,
    project: Any,
    spans: list[_Span],
    start: datetime.date,
    end: datetime.date,
    visible: dict[str, str],
    capacity: CapacityProfile,
) -> dict[str, Any]:
    own = str(project.pk)
    calendar = _calendar_of(row.resource, project)
    others = [s for s in spans if not (s.booked and s.project_id == own)]
    # Read from the row, not from ``spans``: it is shown to every member, and it counts
    # here even on a draft project, as the proposal does in a verdict.
    if row.share_pct is not None and row.share_start is not None and row.share_end is not None:
        booking = _Span(
            own, True, Decimal(row.share_pct), row.share_start, row.share_end, False, True
        )
        others = [booking, *others]

    def read(source: list[_Span]) -> list[_Week]:
        out = []
        cursor = start
        while cursor <= end:
            out.append(_week_load(source, calendar, cursor, (start, end), capacity))
            cursor += _ONE_WEEK
        return out

    def furthest(weeks: list[_Week]) -> int:
        return max(range(len(weeks)), key=lambda i: weeks[i].load - weeks[i].ceiling)

    full = read(others)
    withheld = any(week.withheld for week in full)
    first_over = next((i for i, week in enumerate(full) if _over(week)), None)
    if not withheld:
        shown = full[furthest(full)]
    elif first_over is not None:
        shown = full[first_over]
    else:
        shown = full[furthest(read([s for s in others if not s.hidden]))]
    # The booking alone when the project's task load is withheld from the caller.
    own_pct = shown.by_project.get(own, _ZERO) if own in visible else shown.proposal
    own_lines = [_line("this_project", own, project.name, own_pct)] if own_pct > 0 else []
    return {
        **_withheld_row(row),
        "ceiling_pct": _pct(shown.ceiling),
        "peak_pct": _figure(shown.load, withheld),
        "peak_week": shown.week_start.isoformat(),
        "over": first_over is not None,
        "reason": WITHHELD if withheld else None,
        "shares": _contributions(shown, own_lines, own, visible),
    }
