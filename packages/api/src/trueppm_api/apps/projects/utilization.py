"""Calendar-aware resource utilization computation.

Computes per-resource daily load for the resource view (issue #22).

Design decisions:
  - Load is TaskResource units first. A TaskResource row carries units
    (fractional allocation) and, through its resource, the calendar.
  - A bare ``Task.assignee`` is a full-time estimate (#4936, ADR-1552). An open
    task (``Task.committed`` minus COMPLETE) whose assignee holds no TaskResource
    row on it, active or not, loads the assignee's resource at
    ``DEFAULT_MAX_UNITS`` over the task's span. The bridge is ``Resource.user``,
    never the task's other rows: the estimate lands on the first live resource
    linked to the assignee by (name, pk). This is #3059's rule (the task flag and
    the attention feed). #3047's assignment warning differs for a person with several
    resource rows: it suppresses only on a row of the resource being assigned and puts the
    estimate on that resource, while the engine suppresses on a row of any resource linked
    to the user and puts it on the first by (name, pk). Every surface built on this engine
    (the daily utilization, the weekly heat map, ``resources/summary``, the Overview KPI,
    the weekly digest, ``/me/people-load/`` and the schedule what-if) counts the
    same load for the same person. An estimated day carries ``estimated: True``
    so the payloads can say a figure includes one. An assignee with no live
    resource has nowhere to put load; such tasks are counted
    (``unlinked_assignee_task_count``) rather than dropped silently.
  - Load per working day = resource.calendar.hours_per_day × assignment.units.
    This is the standard resource planning convention: full allocation rate
    regardless of percent_complete; the scheduler decides what's "done".
  - "Resource calendar wins": if a resource has its own calendar that differs
    from the project calendar, the resource calendar governs which days are
    working. The API response flags this as calendar_differs_from_project=true
    so the frontend can show a tooltip.
  - Sparse output: only days with load > 0 are emitted. The frontend expands
    to a dense grid.
  - Windowed by the task's SPAN (ADR-0752's ``scheduled_start``..``early_finish``),
    not by ``early_start``..``early_finish`` (#2623). Since ADR-0132,
    ``early_start`` is the *remaining-work* window for an in-progress task —
    it shrinks toward ``early_finish`` as ``percent_complete`` rises. Windowing
    load on it made reporting progress look like shedding allocation: a person's
    real-world commitment to a task does not shrink because they finished part
    of it. ``scheduled_finish`` is identically ``early_finish`` in every task
    state (ADR-0752 §2) and is not a separate column, so only the start side
    needs to change. ``scheduled_start`` falls back to ``early_start`` via
    ``Coalesce`` for rows a CPM run has not yet populated it on (additive
    migration, no data backfill) — where the two windows coincide anyway for
    not-started and complete tasks.
"""

from __future__ import annotations

import dataclasses
import datetime
from collections import Counter, defaultdict
from collections.abc import Collection, Iterator, Mapping, Sequence
from decimal import Decimal
from functools import partial
from typing import TYPE_CHECKING, Any, NamedTuple, TypeVar, cast

from django.db.models import DateField, Exists, OuterRef, Prefetch, Q
from django.db.models.functions import Coalesce
from django.utils import timezone

if TYPE_CHECKING:
    from trueppm_api.apps.resources.capacity import (
        BaselineAccess,
        CapacityProfile,
        EffectiveCapacity,
    )

# weekday() returns 0=Mon, 1=Tue, …, 6=Sun.

# Sentinel calendar used when no calendar is configured: Mon–Fri, 8 h/day.
_DEFAULT_WORKING_DAYS = 31  # 0b0011111 = Mon–Fri
_DEFAULT_HOURS_PER_DAY = 8.0


_Draw = TypeVar("_Draw", Decimal, float)


#: Said with every server sentence that judges assigned task units only, so a person
#: booked with no task yet does not read as free (ADR-1500). Mirrors the web constant.
BOOKINGS_NOT_COUNTED_HERE = "Bookings made on the Team tab are not counted here."


def project_draw(booked: _Draw, assigned: _Draw) -> _Draw:
    """What one project draws on a person on one day (ADR-1500 decision 3).

    The larger of the booked share and the assigned task units. A booking is a
    reservation that tasks use up, so adding the two would count the same work twice.
    The booking check and the People load both read the rule from here.
    """
    return max(booked, assigned)


def _load_band(load_pct: float) -> str:
    """Daily load band — the server-owned overallocation verdict (#989 / #986).

    Mirrors ``resourceUtils.loadColor`` (web rule 91) and the weekly heatmap's
    ``u > 100`` overallocation check exactly, so a headless/MCP client reads the
    same verdict the board renders: ``>100`` critical, ``85–100`` at_risk, else
    on_track. The values are the API's one health vocabulary (``ThreeLevelBandEnum``,
    ADR-0126), published as ``load_health``; the web maps them to its own
    ``LoadColor`` presentation tokens (#4478).
    """
    if load_pct > 100:
        return "critical"
    if load_pct >= 85:
        return "at_risk"
    return "on_track"


def _booked_without_capacity(booked: float, capacity: float) -> bool:
    """Work booked where the person has none to give: over capacity with no percentage.

    The ratio is undefined and reads 0 in the fields that cannot be null, so every
    verdict asks this too rather than reading that 0 as idle.
    """
    return booked > 0 and capacity <= 0


#: The 0.4 hyphenated spelling of each band, still sent as the deprecated
#: ``load_band`` for one minor release (``api/stability.md`` § Current deprecations,
#: #4478). It was the web's presentation token leaking into the wire contract.
_LEGACY_LOAD_BAND: dict[str, str] = {
    "on_track": "on-track",
    "at_risk": "at-risk",
    "critical": "critical",
}


def _raw_calendar(
    working_days_mask: int,
    exception_ranges: list[tuple[datetime.date, datetime.date]],
) -> Any:
    """The scheduler ``Calendar`` for a RAW ``project.calendar`` mask + exception ranges.

    Every walk in this module (and ``standup``'s previous-working-day reach) is the
    engine's (``trueppm_scheduler`` working_day_count / next_working_day /
    previous_working_day, #5009) over this calendar. It is built from the project's
    own mask and exceptions, not ``compose_project_calendar()``: these read paths have
    always ignored inherited bases and layers, and widening them is a behavior change
    this module does not make silently. An inverted range (end before start) is
    dropped: it never matched a day before, and ``DateRange`` rejects it.
    """
    from trueppm_scheduler import Calendar, DateRange

    return Calendar(
        working_days=working_days_mask,
        exceptions=[DateRange(start=lo, end=hi) for lo, hi in exception_ranges if lo <= hi],
    )


def _iter_working_days(
    cal: Any, start: datetime.date, end: datetime.date
) -> Iterator[datetime.date]:
    """Yield every working day of ``cal`` in the inclusive ``[start, end]``, in order.

    Steps with the engine's ``next_working_day``. The engine raises
    ``InvalidScheduleInput`` when no working day lies within its scan bound (or the
    walk would leave the ``date`` range); every such case is past ``end`` here, so
    it ends the iteration rather than the request.
    """
    from trueppm_scheduler import InvalidScheduleInput, next_working_day

    if end < start:
        return
    try:
        d = next_working_day(start, cal, inclusive=True)
        while d <= end:
            yield d
            d = next_working_day(d, cal)
    except InvalidScheduleInput:
        return


def _exception_ranges(
    exceptions: Any,  # CalendarException queryset (already prefetched)
) -> list[tuple[datetime.date, datetime.date]]:
    return [(e.exc_start, e.exc_end) for e in exceptions.all()]


# Bound the scan so a degenerate calendar (no working day in its bitmask, or
# exceptions blanketing the window) can't spin to the date ceiling. Mirrors the
# scheduler engine's MAX_CALENDAR_SCAN_DAYS guard.
_MAX_FLOOR_SCAN_DAYS = 366


def first_working_day(project: Any) -> datetime.date:
    """Return the first working day on or after ``project.start_date``.

    This is the *effective* schedule floor — the CPM forward pass clamps every
    task's ``early_start`` to ``next_working_day(project.start_date)`` (see the
    scheduler engine; the one exception, a task with an SF link, whose floor is
    ``min(project start, SF placement)``, is placed by the network and is never
    user-authored, #4218/#4220), so a ``planned_start`` on a
    non-working project start date (e.g. a Saturday) is a ghost value the engine
    immediately pushes forward.
    The project-start floor guard must therefore compare against this date, not
    the literal ``start_date``, or "snap to project start" lands on a weekend and
    re-trips the guard (#884, a #868 regression).

    Uses the project's calendar (weekday bitmask + exception ranges); falls back
    to the Mon–Fri default when no calendar is configured — matching the
    scheduler's default and the API→scheduler conversion in scheduling/tasks.py.
    """
    cal = getattr(project, "calendar", None)
    mask = cal.working_days if cal is not None else _DEFAULT_WORKING_DAYS
    ranges = _exception_ranges(cal.exceptions) if cal is not None else []

    start: datetime.date = project.start_date
    # Degenerate calendar — no working day within a year. Fall back to the literal
    # start_date rather than raise; the floor guard is advisory, not load-bearing,
    # and a hard error here would block all task edits on a misconfigured calendar.
    from trueppm_scheduler import InvalidScheduleInput, next_working_day

    try:
        d: datetime.date = next_working_day(start, _raw_calendar(mask, ranges), inclusive=True)
    except InvalidScheduleInput:
        return start
    return d if (d - start).days < _MAX_FLOOR_SCAN_DAYS else start


# ---------------------------------------------------------------------------
# Peak concurrent allocation — the calendar-aware overallocation verdict for
# write-time callers that compare units against Resource.max_units (#3534)
# ---------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Allocation:
    """One commitment of a resource: ``units`` held across an inclusive day span.

    ``start`` / ``end`` are ``None`` for a task that carries no CPM span yet —
    see :func:`peak_concurrent_units` for how an undated commitment is folded in.
    """

    units: Decimal
    start: datetime.date | None
    end: datetime.date | None


def _first_working_day_in(
    working_days_mask: int,
    exception_ranges: list[tuple[datetime.date, datetime.date]],
    start: datetime.date,
    end: datetime.date,
) -> datetime.date | None:
    """First working day inside the inclusive ``[start, end]`` span, or ``None``.

    Bounded by ``_MAX_FLOOR_SCAN_DAYS`` so a degenerate calendar (empty weekday
    bitmask, or exceptions blanketing the span) cannot spin across a multi-year
    span — the same guard ``first_working_day`` applies.
    """
    cal = _raw_calendar(working_days_mask, exception_ranges)
    d = next(_iter_working_days(cal, start, end), None)
    if d is None or (d - start).days >= _MAX_FLOOR_SCAN_DAYS:
        return None
    return d


def _partition_allocations(
    allocations: Sequence[Allocation],
) -> tuple[Decimal, list[tuple[Decimal, datetime.date, datetime.date]]]:
    """Split `allocations` into the undated baseline sum and the dated spans.

    (units, span_start, span_end) tuples are narrowed to non-null dates so the
    sweep in :func:`peak_concurrent_units` needs no per-element None handling.
    """
    baseline = Decimal("0")
    dated: list[tuple[Decimal, datetime.date, datetime.date]] = []
    for alloc in allocations:
        if alloc.start is None or alloc.end is None or alloc.end < alloc.start:
            baseline += alloc.units
        else:
            dated.append((alloc.units, alloc.start, alloc.end))
    return baseline, dated


def _peak_candidate_days(
    dated: list[tuple[Decimal, datetime.date, datetime.date]],
    working_days_mask: int,
    exception_ranges: list[tuple[datetime.date, datetime.date]],
) -> list[datetime.date]:
    """One candidate peak-day per dated span — see :func:`peak_concurrent_units`.

    The peak of a sum of boxcars is always attained on the first working day of
    some allocation's span: if day D is a working-day maximum, let S be the
    allocations covering D and s the latest start among them. Every member of S
    spans [s, D], so the first working day at or after s is <= D, lies inside
    every member of S, and therefore carries at least as much load as D. That
    makes one candidate per allocation sufficient — no day-by-day walk of the
    union span, which could be years wide with no window to clamp it to.
    """
    candidates: list[datetime.date] = []
    for _units, span_start, span_end in dated:
        day = _first_working_day_in(working_days_mask, exception_ranges, span_start, span_end)
        if day is not None:
            candidates.append(day)
    if candidates:
        return candidates
    # Degenerate calendar: no span contains a working day at all. Falling back
    # to raw span starts keeps a genuine overlap detectable rather than
    # silently reporting the undated baseline as the peak.
    return [span_start for _units, span_start, _span_end in dated]


def peak_concurrent_units(
    allocations: Sequence[Allocation],
    working_days_mask: int,
    exception_ranges: list[tuple[datetime.date, datetime.date]],
) -> tuple[Decimal, datetime.date | None]:
    """Return ``(peak units held on any single working day, that day)``.

    This is the overallocation question a project-lifetime ``Sum(units)`` cannot
    answer: three 0.8-unit tasks that never share a calendar day are a peak of
    0.8, not 2.4 (#3534). It is the same verdict the daily engine above reaches
    in hours, kept in units here because write-time callers compare it directly
    against a units capacity and never need a calendar's ``hours_per_day``. Since
    #3574 that capacity is the caller's project-effective figure (the roster's
    ``units_override`` when set, else ``Resource.max_units``), not the raw default.

    Undated commitments — a task with no ``scheduled_start``/``early_start``
    span, which the daily engine simply drops — are folded in as a **baseline
    present on every day** rather than dropped. An unscheduled task has no window
    that could prove it does not overlap, so counting it as concurrent keeps the
    warning conservative on a project whose CPM has never run, which is exactly
    when the first assignments are made.

    Only working days are considered, under the *resource's* calendar: two tasks
    that touch only across a weekend are not a real conflict, and the heat map
    already refuses to color one. ``(baseline, None)`` comes back when nothing is
    dated — there is no busiest day to name, only a floor.

    Args:
        allocations: Every commitment the resource holds in the scope being
            checked. Units are summed as-is; the caller decides what counts.
        working_days_mask: ``Calendar.working_days`` bitmask for the resource.
        exception_ranges: Pre-fetched ``(start, end)`` non-working ranges.

    Returns:
        ``(peak, day)`` where ``day`` is ``None`` if the peak is the undated
        baseline rather than a dated overlap.
    """
    baseline, dated = _partition_allocations(allocations)
    if not dated:
        return baseline, None

    candidates = _peak_candidate_days(dated, working_days_mask, exception_ranges)

    # Sweep the candidate days in order, opening and closing spans as they are
    # reached. O(n log n) rather than re-scanning every span per candidate: one
    # resource can legitimately carry thousands of assignments in a project, and
    # this runs inside a write request.
    by_start = sorted(dated, key=lambda row: row[1])
    by_end = sorted(dated, key=lambda row: row[2])
    opened = closed = 0
    running = Decimal("0")

    peak = baseline
    peak_day: datetime.date | None = None
    for day in sorted(set(candidates)):
        while opened < len(by_start) and by_start[opened][1] <= day:
            running += by_start[opened][0]
            opened += 1
        while closed < len(by_end) and by_end[closed][2] < day:
            running -= by_end[closed][0]
            closed += 1
        total = baseline + running
        if total > peak:
            peak, peak_day = total, day
    return peak, peak_day


class CapacityBreach(NamedTuple):
    """The day a set of allocations exceeds a person's capacity by the most."""

    peak: Decimal
    day: datetime.date | None  # None: undated work alone is over.
    capacity: EffectiveCapacity


def worst_capacity_breach(
    allocations: Sequence[Allocation],
    working_days_mask: int,
    exception_ranges: list[tuple[datetime.date, datetime.date]],
    capacity: CapacityProfile,
) -> CapacityBreach | None:
    """The worst over-capacity day, or ``None`` when every day fits.

    :func:`peak_concurrent_units` answers "what is the busiest day", which is the same
    question only while capacity is one number. With a dated availability baseline
    (#5113) a quieter day inside the baseline can be over while the busiest day outside
    it is not, so each period of constant capacity is judged on its own part of every
    span. The day returned has the largest excess, the earliest on a tie.

    Undated work counts on every day, as it does there. In a period that has already
    ended it is not a breach by itself, because work nobody has scheduled cannot land in
    the past. It still counts beside dated work that falls inside that period.
    """
    periods = capacity.periods()
    today = timezone.localdate()
    worst: CapacityBreach | None = None
    for period in periods:
        judged = list(allocations)
        if len(periods) > 1:
            judged = []
            for alloc in allocations:
                if alloc.start is None or alloc.end is None or alloc.end < alloc.start:
                    judged.append(alloc)
                    continue
                part = period.clip(alloc.start, alloc.end)
                # A part with no working day must not reach the peak: its degenerate-
                # calendar fallback would then judge the weekend a period starts on.
                if part and _first_working_day_in(working_days_mask, exception_ranges, *part):
                    judged.append(dataclasses.replace(alloc, start=part[0], end=part[1]))
        peak, day = peak_concurrent_units(judged, working_days_mask, exception_ranges)
        if day is None and period.end is not None and period.end < today:
            continue
        excess = peak - period.capacity.units
        if excess > 0 and (worst is None or excess > worst.peak - worst.capacity.units):
            worst = CapacityBreach(peak, day, period.capacity)
    return worst


def compute_utilization(
    project: Any,  # trueppm_api.apps.projects.models.Project
    window_start: datetime.date,
    window_end: datetime.date,
) -> dict[str, Any]:
    """Compute per-resource daily utilization for *project* within the date window.

    Returns a plain dict matching the UtilizationResponse JSON contract:

    {
      "project_id": str,
      "window": {"start": str, "end": str},
      "resources": [
        {
          "resource_id": str,
          "resource_name": str,
          "resource_kind": str,      # person / ai_agent / machine / crew
          # Lowest capacity ON THIS PROJECT on any day of the window: the roster's
          # units_override when one is set, else Resource.max_units, capped by the
          # member's availability baseline. Decimal as string for stable serialization.
          "max_units": str,
          "max_units_source": str,   # which stored fact it is (CapacitySource)
          "calendar_id": str | null,
          "calendar_differs_from_project": bool,
          "overallocated": bool,     # true if any day exceeds 100% load
          "includes_estimate": bool, # true if any day carries a bare-assignee estimate
          "days": {
            "2026-03-03": {
              "hours": 6.4,
              "capacity_hours": 8.0,       # hours_per_day × that day's capacity
              "tasks": ["uuid", ...],
              "load_pct": 80.0,            # hours / capacity_hours × 100
              "load_health": "on_track",   # on_track | at_risk | critical (web rule 91)
              "load_band": "on-track",     # deprecated 0.4 spelling of load_health (#4478)
              "overallocated": false,      # load_pct > 100
              "includes_estimate": false   # a bare-assignee estimate is part of the hours
            },
            ...
          }
        }
      ],
      "unassigned_task_count": int,  # tasks with CPM dates in window but no assignments
      "estimated_task_count": int,   # open tasks loading their assignee as an estimate
      "unlinked_assignee_task_count": int  # open bare-assignee tasks with no resource to load
    }

    ``unassigned_task_count`` is unchanged by the estimate: a task with no
    TaskResource row counts there even when its assignee's estimate loads it.

    Callers must ensure the queryset passed via project.tasks already has
    prefetch_related("assignments__resource__calendar__exceptions") applied.
    The caller (ProjectViewSet.utilization) handles the prefetch.
    """
    # Imported here rather than at module scope: resources.models imports Task
    # from this app, so a top-level import would close the cycle.
    from trueppm_api.apps.resources.capacity import EVERY_BASELINE
    from trueppm_api.apps.resources.models import TaskResource

    # Delegate to the internal engine, then count unassigned tasks separately.
    rows, estimate_counts = _engine_rows_and_counts(
        project, window_start, window_end, EVERY_BASELINE
    )

    # Count tasks in window that have no assignments (unassigned_task_count).
    #
    # Asked as a correlated NOT EXISTS, not as a literal `NOT IN (<uuid>, …)`
    # built from the day expansion above (#3576). The old form shipped one UUID
    # of SQL text per in-window task — ~40 bytes each, and O(N) to evaluate per
    # candidate row — and it answered a subtly different question: its set came
    # from `_days`, which only holds a task if one of its assignments produced a
    # *working day of load* inside the window. A task whose span falls entirely
    # on non-working days therefore counted as unassigned despite plainly having
    # an assignment. `~Exists` answers the question the field name asks, and it
    # is served by the FK index on resources_task_resource.task_id.
    unassigned_count = (
        project.tasks.filter(is_deleted=False, early_start__isnull=False)
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .filter(_span_start__lte=window_end, early_finish__gte=window_start)
        .filter(~Exists(TaskResource.objects.filter(task=OuterRef("pk"))))
        .count()
    )

    # Build the public response — strip internal _mask/_exc_ranges/_days fields.
    # Per-day capacity = hours_per_day × the units in effect that day (web rule 92),
    # from the project-effective profile the engine resolved (#3574, #5113). The server now
    # emits load_pct / load_health / overallocated per day so the client renders the
    # verdict rather than re-deriving it from raw hours (#989) — and a resource-
    # level ``overallocated`` flag (any day over 100%) for the overallocation
    # drawer, so it needn't re-scan every day client-side.
    resources_out = []
    from trueppm_api.apps.projects.models import qualified_task_refs

    # One query for every task any day names (#5383).
    refs = qualified_task_refs(
        project, {t for row in rows for day in row["_days"].values() for t in day["tasks"]}
    )
    for row in rows:
        periods = row["_capacity"].periods()
        days_out: dict[str, Any] = {}
        resource_overallocated = False
        resource_estimated = False
        for key, day in row["_days"].items():
            date = datetime.date.fromisoformat(key)
            units = next(p.capacity.units for p in periods if p.clip(date, date))
            capacity = row["hours_per_day"] * float(units)
            load_pct = round(100.0 * day["hours"] / capacity, 1) if capacity > 0 else 0.0
            day_over = load_pct > 100 or _booked_without_capacity(day["hours"], capacity)
            band = "critical" if day_over else _load_band(load_pct)
            resource_overallocated = resource_overallocated or day_over
            resource_estimated = resource_estimated or day["estimated"]
            days_out[key] = {
                "hours": day["hours"],
                "capacity_hours": round(capacity, 4),
                "tasks": day["tasks"],
                "task_qualified_ids": [refs.get(t, "") for t in day["tasks"]],
                "load_pct": load_pct,
                "load_health": band,
                "load_band": _LEGACY_LOAD_BAND[band],
                "overallocated": day_over,
                "includes_estimate": day["estimated"],
            }
        resources_out.append(
            {
                "resource_id": row["resource_id"],
                "resource_name": row["resource_name"],
                "resource_kind": row["resource_kind"],
                "max_units": row["max_units"],
                "max_units_source": row["max_units_source"],
                # hours_per_day is the effective working hours for this resource
                # after calendar resolution. Divide a day's hours by its own
                # capacity_hours, not by hours_per_day × max_units: the latter is the
                # window's lowest day and overstates the others (#5113).
                "hours_per_day": row["hours_per_day"],
                "calendar_id": row["calendar_id"],
                "calendar_differs_from_project": row["calendar_differs_from_project"],
                "overallocated": resource_overallocated,
                "includes_estimate": resource_estimated,
                "days": days_out,
            }
        )

    return {
        "project_id": str(project.pk),
        "window": {
            "start": window_start.isoformat(),
            "end": window_end.isoformat(),
        },
        "resources": resources_out,
        "unassigned_task_count": unassigned_count,
        **estimate_counts,
    }


# ---------------------------------------------------------------------------
# Helpers for weekly aggregation
# ---------------------------------------------------------------------------

# 12-colour palette for deterministic avatar colours, hashed from resource UUID.
_AVATAR_COLORS = [
    "#1C6B3A",  # brand-primary green
    "#4F46E5",  # indigo
    "#7C3AED",  # violet
    "#DB2777",  # pink
    "#D97706",  # amber
    "#0891B2",  # cyan
    "#059669",  # emerald
    "#DC2626",  # red
    "#7C2D12",  # brown
    "#1D4ED8",  # blue
    "#B45309",  # yellow-brown
    "#0F766E",  # teal
]


def _resource_color(resource_id: str) -> str:
    h = int(resource_id.replace("-", "")[:8], 16)
    return _AVATAR_COLORS[h % len(_AVATAR_COLORS)]


def _initials(name: str) -> str:
    parts = name.split()
    if len(parts) >= 2:
        return f"{parts[0][0]}{parts[-1][0]}".upper()
    return name[:2].upper() if len(name) >= 2 else name.upper()


def _count_working_days_in_range(
    working_days_mask: int,
    exception_ranges: list[tuple[datetime.date, datetime.date]],
    start: datetime.date,
    end: datetime.date,
) -> int:
    """Count working days between start and end inclusive under the given calendar."""
    from trueppm_scheduler import working_day_count

    return int(working_day_count(start, end, _raw_calendar(working_days_mask, exception_ranges)))


def aggregate_utilization_weekly(
    project: Any,
    weeks_start: datetime.date,
    num_weeks: int,
    group_by: str = "none",
) -> dict[str, Any]:
    """Aggregate per-resource daily utilization into ISO-week percent buckets.

    ``weeks_start`` must be a Monday.  Returns:

    {
      "weeks": ["2026-W18", "2026-W19", ...],
      "resources": [
        {
          "id": str,
          "name": str,
          "initials": str,
          "resource_kind": str,     # person / ai_agent / machine / crew
          "job_role": str,
          "color": str,
          "calendar_differs_from_project": bool,
          "max_units": str,         # lowest capacity on this project in the window
          "max_units_source": str,  # which stored fact it is (CapacitySource)
          "util": [80, 90, 100, 110, 120, ...],  # integer percent per week
          "util_hours": [32.0, ...],             # assigned task hours, the numerator
          "util_capacity_hours": [40.0, ...],    # capacity hours, the denominator
          "util_overallocated": [false, ...],    # over 100, or booked with no capacity
          # per week, whether a bare-assignee estimate is part of that percent
          "util_includes_estimate": [false, true, ...]
        }
      ]
    }

    Util percent = (weekly_hours / weekly_capacity) × 100, where weekly_capacity
    is hours_per_day × the units in effect, summed over that week's working days
    (calendar-aware). The units are the project-effective capacity — the roster's
    ``units_override`` when one is set, else ``Resource.max_units`` (#3574) — capped by
    the member's availability baseline on the days it covers (#5113).
    """
    # Build ISO-week boundaries and labels
    week_dates: list[tuple[datetime.date, datetime.date]] = []
    week_labels: list[str] = []
    for i in range(num_weeks):
        wstart = weeks_start + datetime.timedelta(weeks=i)
        wend = wstart + datetime.timedelta(days=6)  # engine-boundary-ok: ISO week end, not a walk
        week_dates.append((wstart, wend))
        # strftime %G/%V is ISO year/week — handles year-boundary weeks correctly.
        week_labels.append(f"{wstart.strftime('%G')}-W{wstart.strftime('%V')}")

    window_end = week_dates[-1][1]

    # Reuse the daily engine — it handles calendar logic and prefetch contracts.
    from trueppm_api.apps.resources.capacity import EVERY_BASELINE

    daily = _compute_utilization_internal(project, weeks_start, window_end, EVERY_BASELINE)

    resources_out = [
        {
            "id": row["resource_id"],
            "name": row["resource_name"],
            "initials": _initials(row["resource_name"]),
            "resource_kind": row["resource_kind"],
            "job_role": row["job_role"],
            "color": _resource_color(row["resource_id"]),
            "calendar_differs_from_project": row["calendar_differs_from_project"],
            "max_units": row["max_units"],
            "max_units_source": row["max_units_source"],
            **_weekly_util_for_resource(row, week_dates),
            "util_includes_estimate": _weekly_estimate_flags(row["_days"], week_dates),
        }
        for row in daily
    ]

    # Client-side re-sort: server provides canonical order but supports group_by
    # as a sort hint so the client can resort without a round-trip.
    if group_by == "role":
        applied = "role"
        resources_out.sort(key=lambda r: (r["job_role"].lower(), r["name"].lower()))
    else:
        # "project" grouping needs cross-project data this endpoint does not have — it is
        # scoped to one project, so grouping its rows by project is a single group by
        # construction. The cross-portfolio heat map is Enterprise. So "project" falls
        # back to alphabetical, identically to "none".
        #
        # ``group_by`` in the response names the grouping that was ACTUALLY applied,
        # which is the whole point (#2907): the parameter is validated and accepted, so
        # without this a caller asking for "project" gets a 200 and reads an
        # alphabetical payload as project-grouped, with nothing anywhere to contradict
        # them. The 400 that would have told them is the one thing we cannot send —
        # "project" is a documented enum value in the published schema, and removing an
        # enum value is a Breaking change under the API stability contract. Echoing what
        # was applied is additive, so it closes the silence without breaking the
        # contract; the value is deprecated in the schema for removal after its window.
        applied = "none"
        resources_out.sort(key=lambda r: r["name"].lower())

    return {"weeks": week_labels, "resources": resources_out, "group_by": applied}


def _sum_week_hours(
    days: dict[str, Any], wstart: datetime.date, wend: datetime.date, key: str = "hours"
) -> float:
    """Sum a resource's daily load hours across an inclusive ``[wstart, wend]`` week."""
    total = 0.0
    d = wstart
    while d <= wend:
        iso = d.isoformat()
        if iso in days:
            total += days[iso][key]
        d += datetime.timedelta(days=1)  # engine-boundary-ok: sums every day of the week
    return total


def _weekly_estimate_flags(
    days: Mapping[str, Any], week_dates: list[tuple[datetime.date, datetime.date]]
) -> list[bool]:
    """Per week, whether any day in it carries a bare-assignee estimate."""
    flagged = [
        datetime.date.fromisoformat(iso) for iso, day in days.items() if day.get("estimated")
    ]
    return [any(wstart <= d <= wend for d in flagged) for wstart, wend in week_dates]


def _weekly_util_for_resource(
    row: dict[str, Any], week_dates: list[tuple[datetime.date, datetime.date]]
) -> dict[str, list[Any]]:
    """Utilization per ISO week for one daily-engine resource row, with its arithmetic.

    Returns four lists, one entry per week: ``util`` (integer percent),
    ``util_hours`` (booked), ``util_capacity_hours`` (what it is divided by) and
    ``util_overallocated`` (the verdict). A week with no capacity reads 0 percent; its 0.0
    capacity tells it from idle, and it is over-allocated if anything is booked in it.

    Util percent = (weekly_hours / weekly_capacity) × 100, where weekly_capacity is
    hours_per_day × the units in effect on each working day of the week, from the
    project-effective ``row["_capacity"]`` the engine resolved.
    """
    hrs = row["hours_per_day"]
    working_days = partial(_count_working_days_in_range, row["_mask"], row["_exc_ranges"])

    util_by_week: list[int] = []
    hours_by_week: list[float] = []
    capacity_by_week: list[float] = []
    over_by_week: list[bool] = []
    for wstart, wend in week_dates:
        weekly_hours = _sum_week_hours(row["_days"], wstart, wend)
        weekly_capacity = hrs * row["_capacity"].unit_days(wstart, wend, working_days)
        util_pct = round(100 * weekly_hours / weekly_capacity) if weekly_capacity > 0 else 0
        util_by_week.append(util_pct)
        over_by_week.append(
            util_pct > 100 or _booked_without_capacity(weekly_hours, weekly_capacity)
        )
        hours_by_week.append(round(weekly_hours, 4))
        capacity_by_week.append(round(weekly_capacity, 4))
    return {
        "util": util_by_week,
        "util_hours": hours_by_week,
        "util_capacity_hours": capacity_by_week,
        "util_overallocated": over_by_week,
    }


@dataclasses.dataclass(frozen=True)
class _Estimate:
    """Stand-in for a TaskResource row: a bare assignee's full-time estimate.

    Carries the two attributes :func:`_accumulate_assignment` reads from a real
    assignment, so the estimate is windowed, calendar-resolved and capacity-
    resolved by exactly the code that handles tracked units.
    """

    resource: Any
    units: Decimal


def _own_assignment_exists() -> Exists:
    """Correlated EXISTS: the task's assignee holds a TaskResource row on it.

    Any row, active or not, through any resource linked to the assignee: a
    deactivated resource's retained row still suppresses the estimate, so the
    person is not resurrected as an estimate (#3572), the same as #3059.
    """
    from trueppm_api.apps.resources.models import TaskResource

    return Exists(
        TaskResource.objects.filter(
            task_id=OuterRef("pk"), resource__user_id=OuterRef("assignee_id")
        )
    )


def _is_bare_assignee_task(task: Any) -> bool:
    """Whether *task* loads its assignee by estimate (see the module docstring).

    The open set is ``Task.committed`` minus COMPLETE, written out here because the
    engine's task query is not on that manager: tracked units on a complete task
    still draw historical load, while an estimate is only made for open work, as
    in #3059's task flag and the attention feed. ``_has_own_row`` comes from
    :func:`_own_assignment_exists`.
    """
    from trueppm_api.apps.projects.models import TaskStatus, TaskType

    return (
        task.assignee_id is not None
        and not task._has_own_row
        and not task.is_deleted
        and not task.is_recurring
        and task.type != TaskType.EPIC
        and task.status not in (TaskStatus.BACKLOG, TaskStatus.COMPLETE)
    )


def _estimate_resources(user_ids: Collection[Any]) -> dict[Any, Any]:
    """``{user_id: Resource}``: the live resource each assignee's estimate lands on.

    First by (name, pk), the tie-break the attention feed and the task flag use, so
    one person with several resource rows is loaded once and on the same row
    everywhere. Calendars are loaded with the resource, so this is two queries
    however many assignees there are, and none when there are no bare tasks.
    """
    from trueppm_api.apps.resources.models import Resource

    if not user_ids:
        return {}
    out: dict[Any, Any] = {}
    for res in (
        Resource.objects.filter(is_deleted=False, user_id__in=set(user_ids))
        .select_related("calendar")
        .prefetch_related("calendar__exceptions")
        .order_by("name", "pk")
    ):
        out.setdefault(res.user_id, res)
    return out


def bare_assignee_resource_ids(task_ids: Collection[Any]) -> set[str]:
    """Resource ids that a bare-assignee estimate on any of *task_ids* loads.

    For a caller that picks whose load to read from a set of tasks (the schedule
    what-if): a moved task with only an assignee moves that person's load too.
    Three queries at most, whatever the number of tasks.
    """
    from trueppm_api.apps.projects.models import Task

    bare_users = {
        task.assignee_id
        for task in Task.objects.filter(pk__in=list(task_ids)).annotate(
            _has_own_row=_own_assignment_exists()
        )
        if _is_bare_assignee_task(task)
    }
    return {str(res.pk) for res in _estimate_resources(bare_users).values()}


def _compute_utilization_internal(
    project: Any,
    window_start: datetime.date,
    window_end: datetime.date,
    access: BaselineAccess,
) -> list[dict[str, Any]]:
    """Resource rows of the daily engine; see :func:`_engine_rows_and_counts`."""
    return _engine_rows_and_counts(project, window_start, window_end, access)[0]


def _engine_rows_and_counts(
    project: Any,
    window_start: datetime.date,
    window_end: datetime.date,
    access: BaselineAccess,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Internal variant of compute_utilization that returns raw resource rows.

    Also returns ``{"estimated_task_count", "unlinked_assignee_task_count"}`` for
    the in-window bare-assignee tasks: the ones folded in as an estimate, and the
    ones whose assignee has no live resource to carry the load.

    Rows include the private ``_mask``, ``_exc_ranges``, and ``_days`` fields
    needed by ``aggregate_utilization_weekly``.  Not part of the public API.

    Deactivated resources are excluded (#3572) — see the ``Prefetch`` below. This is
    the ONE point at which the daily engine assembles its resource set, so every
    caller inherits it: :func:`compute_utilization` (heat map),
    :func:`aggregate_utilization_weekly` (weekly buckets, and through it
    ``resources/summary``), :func:`compute_team_utilization` (Overview KPI numerator),
    and the over-allocation digest.

    ``access`` says whose availability baselines may cap a row. The heat map reads and
    the digest pass ``EVERY_BASELINE`` because only Scheduler and above receive them; the
    Overview is open to every role and passes its reader's own.
    """
    from trueppm_api.apps.resources.capacity import CapacityLookup, capacity_fields
    from trueppm_api.apps.resources.models import TaskResource

    project_cal = project.calendar
    proj_mask, proj_exceptions, proj_cal_id = _resolve_project_calendar(project_cal)

    # Two queries for the whole project. ``ProjectResource.units_override`` is a
    # PER-PROJECT capacity statement, and this engine is the choke point every
    # per-project capacity read funnels through — the daily load bands, the weekly
    # heat map, ``resources/summary``, the Overview KPI and the weekly digest all
    # read the rows it returns. Resolving the override anywhere else would let two
    # adjacent surfaces report different numbers for the same person (#3574).
    capacities = CapacityLookup([project.pk], access)

    # Window by the task's SPAN (scheduled_start..early_finish), not its
    # remaining-work window (early_start..early_finish) — see the module
    # docstring and ADR-0752 / #2623. scheduled_finish has no column of its
    # own; it is always early_finish, so only the start side is swapped.
    # scheduled_start falls back to early_start for rows a CPM run has not
    # (re)populated it on yet, which is also correct: the two windows are
    # identical for not-started and complete tasks.
    tasks = (
        project.tasks.filter(is_deleted=False, early_start__isnull=False)
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .filter(_span_start__lte=window_end, early_finish__gte=window_start)
        .annotate(_has_own_row=_own_assignment_exists())
        .prefetch_related(
            # The deactivation filter lives HERE and only here: narrowing the first
            # prefetch level is what keeps a deactivated person's retained assignment
            # rows (kept on purpose, for audit) from drawing load on the heat map and
            # from carrying capacity into the Overview denominator. The chained
            # lookup below extends this same prefetch — it must stay second, or
            # Django rejects the pair as one lookup with two querysets.
            # ``select_related("resource")`` so the chained lookup below reuses the
            # already-cached resource and prefetches only the calendar level.
            Prefetch(
                "assignments", queryset=TaskResource.objects.active().select_related("resource")
            ),
            "assignments__resource__calendar__exceptions",
        )
    )

    resource_rows: dict[str, dict[str, Any]] = {}
    bare: list[tuple[Any, datetime.date, datetime.date]] = []

    for task in tasks:
        task_start = max(task._span_start, window_start)
        task_end = min(task.early_finish, window_end)
        if _is_bare_assignee_task(task):
            bare.append((task, task_start, task_end))

        for assignment in task.assignments.all():
            _accumulate_assignment(
                resource_rows,
                assignment,
                task,
                task_start,
                task_end,
                project_cal,
                proj_mask,
                proj_exceptions,
                proj_cal_id,
            )

    from trueppm_api.apps.resources.capacity import DEFAULT_MAX_UNITS

    linked = _estimate_resources({task.assignee_id for task, _s, _e in bare})
    estimated = unlinked = 0
    for task, task_start, task_end in bare:
        resource = linked.get(task.assignee_id)
        if resource is None:
            unlinked += 1
            continue
        estimated += 1
        _accumulate_assignment(
            resource_rows,
            _Estimate(resource=resource, units=DEFAULT_MAX_UNITS),
            task,
            task_start,
            task_end,
            project_cal,
            proj_mask,
            proj_exceptions,
            proj_cal_id,
        )

    for row in resource_rows.values():
        # The row's single capacity figure, already resolved. Every consumer (load_pct,
        # load_health, overallocated, the weekly heat map, the Overview KPI) divides by
        # this one profile, which is what keeps them from disagreeing (#3574).
        row["_capacity"] = capacities.of(project.pk, row["_resource"])
        row.update(capacity_fields(row["_capacity"].lowest(window_start, window_end)))

    rows = sorted(resource_rows.values(), key=lambda r: r["resource_name"])
    return rows, {"estimated_task_count": estimated, "unlinked_assignee_task_count": unlinked}


def _resolve_project_calendar(
    project_cal: Any,
) -> tuple[int, list[tuple[datetime.date, datetime.date]], Any]:
    """Resolve ``(mask, exception_ranges, calendar_id)`` for the project calendar.

    Falls back to the Mon–Fri default (no calendar configured).
    """
    if project_cal is not None:
        return project_cal.working_days, _exception_ranges(project_cal.exceptions), project_cal.pk
    return _DEFAULT_WORKING_DAYS, [], None


def _resolve_resource_calendar(
    resource: Any,
    project_cal: Any,
    proj_mask: int,
    proj_exceptions: list[tuple[datetime.date, datetime.date]],
    proj_cal_id: Any,
) -> tuple[int, float, list[tuple[datetime.date, datetime.date]], bool]:
    """Resolve ``(mask, hours_per_day, exception_ranges, calendar_differs)`` for a resource.

    "Resource calendar wins": a resource with its own calendar governs its working
    days and hours; otherwise it inherits the project calendar (and never differs).
    """
    res_cal = resource.calendar
    if res_cal is not None:
        return (
            res_cal.working_days,
            float(res_cal.hours_per_day),
            _exception_ranges(res_cal.exceptions),
            res_cal.pk != proj_cal_id,
        )
    hrs = float(project_cal.hours_per_day) if project_cal else _DEFAULT_HOURS_PER_DAY
    return proj_mask, hrs, proj_exceptions, False


def resolve_working_calendar(
    resource: Any, project: Any
) -> tuple[int, list[tuple[datetime.date, datetime.date]]]:
    """Return ``(working-days bitmask, non-working ranges)`` for *resource* on *project*.

    The same "resource calendar wins" resolution the daily engine applies,
    published for callers that need only the working-day question and not a load
    figure — :func:`peak_concurrent_units` takes exactly this pair. ``project`` may
    be ``None``, in which case the Mon-Fri default stands in, matching the engine.
    """
    project_cal = getattr(project, "calendar", None)
    proj_mask, proj_exceptions, proj_cal_id = _resolve_project_calendar(project_cal)
    mask, _hours, exception_ranges, _differs = _resolve_resource_calendar(
        resource, project_cal, proj_mask, proj_exceptions, proj_cal_id
    )
    return mask, exception_ranges


def _init_resource_row(
    rid: str,
    resource: Any,
    hrs: float,
    cal_differs: bool,
    mask: int,
    exc_ranges: list[tuple[datetime.date, datetime.date]],
) -> dict[str, Any]:
    """Build a fresh accumulator row for a resource (including internal `_` fields).

    It carries load only. Capacity depends on whether the read is about one project or
    the whole person, so the caller resolves it.
    """
    return {
        "resource_id": rid,
        "resource_name": resource.name,
        "resource_kind": resource.resource_kind,
        "job_role": resource.job_role or "",
        "hours_per_day": hrs,
        "calendar_id": str(resource.calendar_id) if resource.calendar_id else None,
        "calendar_differs_from_project": cal_differs,
        "_resource": resource,
        # Internal fields used by aggregate_utilization_weekly
        "_mask": mask,
        "_exc_ranges": exc_ranges,
        # ``estimated`` is True on a day a bare-assignee estimate contributes to.
        "_days": defaultdict(lambda: {"hours": 0.0, "tasks": [], "estimated": False}),
        # ``{task_id: (units, estimated)}``: what each task in ``_days`` draws per day.
        "_tasks": {},
        # ``(booked, units, start, end)`` of every draw, tasks and booking alike.
        "_draws": [],
        # The person's booking on this project, and its units per working day. Kept
        # apart from ``_days``: the per-project reads count task units only (ADR-1500).
        "_booking": None,
        "_booked_days": {},
    }


def _accumulate_days(
    days: dict[str, Any],
    task_start: datetime.date,
    task_end: datetime.date,
    mask: int,
    exc_ranges: list[tuple[datetime.date, datetime.date]],
    daily_hours: float,
    task_pk: str,
    estimated: bool = False,
) -> None:
    """Add ``daily_hours`` (and the task id) to every working day in the task window.

    ``estimated`` marks each such day as carrying a bare-assignee estimate.
    """
    for d in _iter_working_days(_raw_calendar(mask, exc_ranges), task_start, task_end):
        key = d.isoformat()
        days[key]["hours"] = round(days[key]["hours"] + daily_hours, 4)
        days[key]["tasks"].append(task_pk)
        if estimated:
            days[key]["estimated"] = True


def _accumulate_assignment(
    resource_rows: dict[str, dict[str, Any]],
    assignment: Any,
    task: Any,
    task_start: datetime.date,
    task_end: datetime.date,
    project_cal: Any,
    proj_mask: int,
    proj_exceptions: list[tuple[datetime.date, datetime.date]],
    proj_cal_id: Any,
) -> None:
    """Fold one TaskResource assignment (or an :class:`_Estimate`) into ``resource_rows``."""
    resource = assignment.resource
    rid = str(resource.pk)
    mask, hrs, exc_ranges, cal_differs = _resolve_resource_calendar(
        resource, project_cal, proj_mask, proj_exceptions, proj_cal_id
    )
    if rid not in resource_rows:
        resource_rows[rid] = _init_resource_row(
            rid,
            resource,
            hrs,
            cal_differs,
            mask,
            exc_ranges,
        )

    daily_hours = hrs * float(assignment.units)
    resource_rows[rid]["_tasks"][str(task.pk)] = (
        float(assignment.units),
        isinstance(assignment, _Estimate),
    )
    resource_rows[rid]["_draws"].append((False, assignment.units, task_start, task_end))
    _accumulate_days(
        resource_rows[rid]["_days"],
        task_start,
        task_end,
        mask,
        exc_ranges,
        daily_hours,
        str(task.pk),
        estimated=isinstance(assignment, _Estimate),
    )


# ---------------------------------------------------------------------------
# Project-level team utilization (single scalar for the Overview KPI, #2428)
# ---------------------------------------------------------------------------

# Machine-readable codes for "the team-utilization ratio is undefined". The web
# package maps each to a plain-language sentence (rule 119); the vocabulary is
# owned here, so a client never guesses at the cause of a blank card.
#
# Deliberately NOT a reason: a computable 0%. Nobody being allocated this week is
# a real, meaningful answer — and telling those two states apart is the whole
# point of the card (#2428). Only a genuinely undefined ratio gets a reason.
TEAM_UTILIZATION_NO_ROSTER = "no_roster"
TEAM_UTILIZATION_NO_CAPACITY = "no_capacity"


def _window_load_hours(row: dict[str, Any]) -> float:
    """Total assigned hours in one engine row. ``_days`` is already window-clamped."""
    return sum(float(day["hours"]) for day in row["_days"].values())


def compute_team_utilization(
    project: Any,  # trueppm_api.apps.projects.models.Project
    window_start: datetime.date,
    window_end: datetime.date,
    access: BaselineAccess,
) -> dict[str, Any]:
    """Collapse the per-resource daily engine into one project-level utilization percent.

    Returns ``{"pct": float | None, "reason": str | None}``. Exactly one of the two
    is populated: a computable ratio carries ``reason=None``, and an undefined one
    carries ``pct=None`` plus a code from the ``TEAM_UTILIZATION_*`` vocabulary
    above.

    ``pct = 100 × Σ assigned hours ÷ Σ capacity hours`` over the window, where
    capacity is the same calendar-aware ``hours_per_day × units × working_days``
    product the daily engine and the weekly heatmap use — so the Overview KPI, the
    heatmap, and a headless/MCP client cannot disagree about how loaded a team is.

    The measured population is the project roster **union** the resources carrying
    assignments in the window. The union matters: ``TaskResource`` does not require
    a matching ``ProjectResource`` row, so counting only the roster would put an
    off-roster assignee's hours in the numerator with no capacity in the
    denominator and report a phantom overallocation. Counting only assignees would
    instead hide idle capacity and peg a barely-booked team at 100%.

    Per-project ``units_override`` wins over ``Resource.max_units`` for anyone on
    the roster — that override exists precisely to say "this person is only half
    on this project", and ignoring it would understate their utilization. An
    availability baseline caps either on the days it covers (#5113), where ``access``
    lets the reader see it: on a small team the percent gives one person's cap away. Since
    #3574 that resolution happens once, inside the daily engine, so this card and
    every other per-project capacity read share one answer.
    """
    rows_by_id = {
        row["resource_id"]: row
        for row in _compute_utilization_internal(project, window_start, window_end, access)
    }

    project_cal = project.calendar
    proj_mask, proj_exceptions, proj_cal_id = _resolve_project_calendar(project_cal)

    roster = {
        str(pr.resource_id): pr
        # ``.active()`` (#3572): a deactivated person contributes no load (the engine
        # above dropped their assignments) but WOULD still contribute capacity here,
        # so leaving them in the denominator understates team load at exactly the
        # moment an off-boarding makes the remaining team busier.
        for pr in project.resource_pool.active().prefetch_related("resource__calendar__exceptions")
    }

    measured = set(roster) | set(rows_by_id)
    if not measured:
        return {"pct": None, "reason": TEAM_UTILIZATION_NO_ROSTER}

    from trueppm_api.apps.resources.capacity import CapacityLookup

    capacities = CapacityLookup([project.pk], access)
    load_total = 0.0
    capacity_total = 0.0
    for rid in measured:
        row = rows_by_id.get(rid)
        roster_entry = roster.get(rid)

        if row is not None:
            # The engine row already resolved this resource's calendar AND its
            # effective per-project capacity; reuse both rather than re-deriving
            # them, so numerator and denominator cannot drift and this card cannot
            # disagree with the heat map it links to (#3574).
            mask, hrs, exc_ranges = row["_mask"], row["hours_per_day"], row["_exc_ranges"]
            profile = row["_capacity"]
            load_total += _window_load_hours(row)
        else:
            # On the roster but carrying no assignments in the window — pure idle
            # capacity, which still belongs in the denominator. No engine row exists
            # to carry the resolved capacity, so resolve it from the roster entry.
            resource = roster_entry.resource  # type: ignore[union-attr]
            mask, hrs, exc_ranges, _ = _resolve_resource_calendar(
                resource, project_cal, proj_mask, proj_exceptions, proj_cal_id
            )
            profile = capacities.of(project.pk, resource)

        capacity_total += hrs * profile.unit_days(
            window_start, window_end, partial(_count_working_days_in_range, mask, exc_ranges)
        )

    # No working capacity in the window at all (every calendar closed, or every
    # roster member at 0 units). The ratio is undefined rather than zero, so this
    # is a reason and not a 0% reading.
    if capacity_total <= 0:
        return {"pct": None, "reason": TEAM_UTILIZATION_NO_CAPACITY}

    return {"pct": round(100.0 * load_total / capacity_total, 1), "reason": None}


# ---------------------------------------------------------------------------
# A person's load across projects (#4777, ADR-1314 amendment)
# ---------------------------------------------------------------------------

# Machine-readable "cannot be computed" codes (rule 119). The payload-level code
# says why there are no rows at all; the cell-level code says why one week of one
# person has no percentage. A computable 0% is never a reason.
PEOPLE_LOAD_NO_PROJECTS = "no_projects"
PEOPLE_LOAD_NO_PEOPLE = "no_people"
PEOPLE_LOAD_ALL_WITHHELD = "all_withheld"
PEOPLE_LOAD_NO_CAPACITY = "no_capacity"
PEOPLE_LOAD_REASON_CHOICES = [
    PEOPLE_LOAD_NO_PROJECTS,
    PEOPLE_LOAD_NO_PEOPLE,
    PEOPLE_LOAD_ALL_WITHHELD,
]
PEOPLE_LOAD_CELL_REASON_CHOICES = [PEOPLE_LOAD_NO_CAPACITY]


def _may_load(resource_ids: Collection[Any]) -> Q:
    """Tasks that can load any of *resource_ids*: a row of theirs, or their user as assignee."""
    from trueppm_api.apps.resources.models import Resource, TaskResource

    return Q(
        pk__in=TaskResource.objects.filter(resource_id__in=resource_ids).values("task_id")
    ) | Q(
        assignee_id__in=Resource.objects.filter(pk__in=resource_ids, user_id__isnull=False).values(
            "user_id"
        )
    )


def _project_engine_rows(
    project_ids: Sequence[Any],
    window_start: datetime.date,
    window_end: datetime.date,
    span_overrides: Mapping[str, tuple[datetime.date, datetime.date]] | None = None,
    only_resource_ids: Collection[Any] | None = None,
) -> dict[str, dict[str, dict[str, Any]]]:
    """Run the daily engine over many projects in a constant number of queries.

    Returns ``{project_id: {resource_id: engine_row}}``. Each project keeps its own
    rows because the engine resolves working days and hours per day against that
    project's calendar when the person has none of their own; merging rows across
    projects would mix two calendars' hours into one day. Same task window, same
    ``.active()`` assignment filter and same per-assignment fold as
    :func:`_compute_utilization_internal`, so a person on one project reads the same
    hours here as on that project's own ``/utilization/``.

    ``span_overrides`` (``{task_id: (start, finish)}``) replaces those tasks' spans
    with proposed ones before the fold, so a what-if (ADR-1485 D2) reads the load
    the move would produce through this same engine. An overridden task is read
    whatever its stored dates, since a move can bring an unscheduled or
    out-of-window task into the window; nothing is written.

    ``only_resource_ids`` reads only the tasks that can load those people
    (:func:`_may_load`). Their own rows are then the same as without it. Other people's
    rows are incomplete, so ignore them.
    """
    from trueppm_api.apps.projects.models import Project, Task

    overrides = dict(span_overrides or {})
    from trueppm_api.apps.resources.models import TaskResource

    projects = {
        str(p.pk): p
        for p in Project.objects.filter(pk__in=project_ids)
        .select_related("calendar")
        .prefetch_related("calendar__exceptions")
    }
    calendars = {pid: _resolve_project_calendar(p.calendar) for pid, p in projects.items()}
    in_window = Q(
        early_start__isnull=False, _span_start__lte=window_end, early_finish__gte=window_start
    )
    if overrides:
        in_window |= Q(pk__in=list(overrides))
    tasks = (
        Task.objects.filter(project_id__in=project_ids, is_deleted=False)
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .filter(in_window)
        .annotate(_has_own_row=_own_assignment_exists())
        .prefetch_related(
            Prefetch(
                "assignments", queryset=TaskResource.objects.active().select_related("resource")
            ),
            "assignments__resource__calendar__exceptions",
        )
    )
    if only_resource_ids is not None:
        tasks = tasks.filter(_may_load(only_resource_ids))
    rows: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    bare: list[tuple[str, Any, datetime.date, datetime.date]] = []
    for task in tasks:
        pid = str(task.project_id)
        project = projects.get(pid)
        if project is None:
            continue
        proj_mask, proj_exceptions, proj_cal_id = calendars[pid]
        span = overrides.get(str(task.pk))
        if span is not None:
            if span[0] > window_end or span[1] < window_start:
                continue
            task_start, task_end = max(span[0], window_start), min(span[1], window_end)
        else:
            # ``early_finish`` is non-null here: the window filter above compared it.
            task_end = min(cast("datetime.date", task.early_finish), window_end)
            task_start = max(task._span_start, window_start)
        if _is_bare_assignee_task(task):
            bare.append((pid, task, task_start, task_end))
        for assignment in task.assignments.all():
            _accumulate_assignment(
                rows[pid],
                assignment,
                task,
                task_start,
                task_end,
                project.calendar,
                proj_mask,
                proj_exceptions,
                proj_cal_id,
            )

    # Bare-assignee estimates, the same rule as the per-project engine (#4936).
    from trueppm_api.apps.resources.capacity import DEFAULT_MAX_UNITS

    linked = _estimate_resources({task.assignee_id for _p, task, _s, _e in bare})
    for pid, task, task_start, task_end in bare:
        resource = linked.get(task.assignee_id)
        if resource is None:
            continue
        proj_mask, proj_exceptions, proj_cal_id = calendars[pid]
        _accumulate_assignment(
            rows[pid],
            _Estimate(resource=resource, units=DEFAULT_MAX_UNITS),
            task,
            task_start,
            task_end,
            projects[pid].calendar,
            proj_mask,
            proj_exceptions,
            proj_cal_id,
        )
    _fold_bookings(rows, projects, calendars, window_start, window_end, only_resource_ids)
    return rows


class PlannedHours(NamedTuple):
    """Hours booked for one person on one project in one week."""

    hours: float
    includes_estimate: bool


def booking_project_ids(
    resource_ids: Collection[Any], window_start: datetime.date, window_end: datetime.date
) -> list[Any]:
    """The live, non-draft projects with dated work in the window that can load these people.

    Takes no reader: a caller that shows the projects, and not only their sum, has to
    decide which of them its reader may see. Drafts are left out as ``/me/people-load/``
    leaves them out: a half-built plan's bookings are not yet anyone's work.
    """
    from trueppm_api.apps.projects.lifecycle import exclude_draft_projects
    from trueppm_api.apps.projects.models import Task

    tasks = (
        Task.objects.filter(
            _may_load(resource_ids),
            is_deleted=False,
            project__is_deleted=False,
            early_start__isnull=False,
        )
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .filter(_span_start__lte=window_end, early_finish__gte=window_start)
    )
    return list(
        exclude_draft_projects(tasks).order_by().values_list("project_id", flat=True).distinct()
    )


def planned_hours_by_week(
    project_ids: Sequence[Any],
    week_dates: Sequence[tuple[datetime.date, datetime.date]],
    resource_ids: Collection[Any],
) -> dict[tuple[str, str, datetime.date], PlannedHours]:
    """Hours booked per ``(resource id, project id, Monday)``, from the daily engine.

    **Hours, not the unit-days of** :func:`people_weeks`: this is compared with logged
    time, and a full-time day on a 10-hour calendar is 10 hours of work. Only weeks with
    something booked have a key. *week_dates* must be consecutive.
    """
    wanted = {str(rid) for rid in resource_ids}
    if not project_ids or not wanted:
        return {}
    weeks = list(week_dates)
    rows = _project_engine_rows(
        project_ids, weeks[0][0], weeks[-1][1], only_resource_ids=resource_ids
    )
    out: dict[tuple[str, str, datetime.date], PlannedHours] = {}
    for pid, by_resource in rows.items():
        for rid, row in by_resource.items():
            if rid not in wanted:
                continue
            flags = _weekly_estimate_flags(row["_days"], weeks)
            for (monday, sunday), estimated in zip(weeks, flags, strict=True):
                hours = _sum_week_hours(row["_days"], monday, sunday)
                if hours > 0:
                    out[rid, pid, monday] = PlannedHours(hours, estimated)
    return out


def _fold_bookings(
    rows: dict[str, dict[str, dict[str, Any]]],
    projects: Mapping[str, Any],
    calendars: Mapping[str, tuple[int, list[tuple[datetime.date, datetime.date]], Any]],
    window_start: datetime.date,
    window_end: datetime.date,
    only_resource_ids: Collection[Any] | None,
) -> None:
    """Put each person's booking on its project's engine row, adding the row if needed.

    Only *projects* are read, so a booking on a project outside the caller's scope
    leaves no row, name or number. Constant queries, whatever the number of bookings.
    """
    from trueppm_api.apps.resources.models import ProjectResource

    booked = (
        ProjectResource.objects.active()
        .filter(
            project_id__in=list(projects),
            share_pct__gt=0,
            share_start__lte=window_end,
            share_end__gte=window_start,
        )
        .select_related("resource__calendar")
        .prefetch_related("resource__calendar__exceptions")
    )
    if only_resource_ids is not None:
        booked = booked.filter(resource_id__in=only_resource_ids)
    for entry in booked:
        pid, rid = str(entry.project_id), str(entry.resource_id)
        mask, hrs, exc_ranges, differs = _resolve_resource_calendar(
            entry.resource, projects[pid].calendar, *calendars[pid]
        )
        if rid not in rows[pid]:
            rows[pid][rid] = _init_resource_row(rid, entry.resource, hrs, differs, mask, exc_ranges)
        row = rows[pid][rid]
        # The filter above excludes a NULL share or window; ``cast`` narrows for mypy.
        units = Decimal(cast("int", entry.share_pct)) / 100
        start = max(cast("datetime.date", entry.share_start), window_start)
        end = min(cast("datetime.date", entry.share_end), window_end)
        row["_booking"] = entry
        row["_draws"].append((True, units, start, end))
        row["_booked_days"] = {
            day.isoformat(): float(units)
            for day in _iter_working_days(_raw_calendar(mask, exc_ranges), start, end)
        }


@dataclasses.dataclass(frozen=True)
class PersonWeeks:
    """One person's booked and available unit-days per week, before rounding.

    What :func:`compute_people_load` turns into percentages, and what the capacity
    what-if moves work between. The lists have one entry per week asked for.
    ``days_by_project`` keeps each project's share as ``{project_id: {iso: unit-days}}``
    so a caller can say which projects a week's load comes from.

    ``from_booking`` is the part of ``booked`` that a Team tab booking adds beyond the
    person's task units. ``busiest_day_over`` is the booking check's verdict on the week
    over the same projects: it judges the busiest day, while ``booked`` over ``capacity``
    averages the week, so it can be true where the average is under 100%.
    """

    resource: Any
    booked: list[float]
    capacity: list[float]
    estimated: list[bool]
    from_booking: list[float]
    busiest_day_over: list[bool]
    days_by_project: Mapping[str, Mapping[str, float]]


def week_ranges(
    weeks_start: datetime.date, num_weeks: int
) -> list[tuple[datetime.date, datetime.date]]:
    """``(Monday, Sunday)`` of each of *num_weeks* weeks from the Monday *weeks_start*."""
    return [
        (
            weeks_start + datetime.timedelta(weeks=i),
            weeks_start + datetime.timedelta(weeks=i, days=6),
        )
        for i in range(num_weeks)
    ]


#: Unit-days are sums of floats; less than this is rounding, not work.
UNIT_DAY_EPSILON = 1e-6


def people_load_cell(
    week_start: datetime.date,
    booked: float,
    capacity: float,
    estimated: bool,
    *,
    from_booking: float = 0.0,
    busiest_day_over: bool | None = False,
) -> dict[str, Any]:
    """One person-week as ``/me/people-load/`` serves it: the percent and the over verdict.

    The one place unit-days become a cell, so a load the what-if models is rounded and
    judged exactly as the load it started from.
    """
    pct = round(100 * booked / capacity) if capacity > 0 else None
    return {
        "week_start": week_start.isoformat(),
        "load_pct": pct,
        "overallocated": (
            pct > 100 if pct is not None else _booked_without_capacity(booked, capacity)
        ),
        "includes_estimate": estimated,
        "includes_booking": from_booking > UNIT_DAY_EPSILON,
        "booking_only": from_booking > UNIT_DAY_EPSILON
        and booked - from_booking <= UNIT_DAY_EPSILON,
        "busiest_day_over": busiest_day_over,
        "reason": PEOPLE_LOAD_NO_CAPACITY if pct is None else None,
    }


def person_cells(person: PersonWeeks, weeks: Sequence[datetime.date]) -> list[dict[str, Any]]:
    """Every week of *person* as a :func:`people_load_cell`; *weeks* are their Mondays."""
    return [
        people_load_cell(
            week,
            person.booked[i],
            person.capacity[i],
            person.estimated[i],
            from_booking=person.from_booking[i],
            busiest_day_over=person.busiest_day_over[i],
        )
        for i, week in enumerate(weeks)
    ]


def person_load_row(person: PersonWeeks, cells: list[dict[str, Any]]) -> dict[str, Any]:
    """One person as ``/me/people-load/`` serves them, from their weekly *cells*."""
    res = person.resource
    return {
        "resource_id": str(res.pk),
        "name": res.name,
        "initials": _initials(res.name),
        "resource_kind": res.resource_kind,
        "job_role": res.job_role or "",
        "overallocated": any(c["overallocated"] for c in cells),
        "includes_estimate": any(c["includes_estimate"] for c in cells),
        "peak_load_pct": max(
            (c["load_pct"] for c in cells if c["load_pct"] is not None), default=None
        ),
        "project_count": len(person.days_by_project),
        "cells": cells,
    }


def most_loaded_first(row: Mapping[str, Any]) -> tuple[bool, int, str]:
    """Sort key for :func:`person_load_row` rows: over first, then peak, then name."""
    return (not row["overallocated"], -(row["peak_load_pct"] or 0), row["name"].lower())


def people_weeks(
    project_ids: Sequence[Any],
    week_dates: Sequence[tuple[datetime.date, datetime.date]],
    *,
    access: BaselineAccess,
    span_overrides: Mapping[str, tuple[datetime.date, datetime.date]] | None = None,
    resource_ids: Collection[str] | None = None,
) -> list[PersonWeeks]:
    """Everyone booked on or rostered to *project_ids*, with their unit-days per week.

    The read under :func:`compute_people_load`, which documents the arithmetic and the
    parameters. *project_ids* must not be empty and *week_dates* must be consecutive.
    """
    from trueppm_api.apps.resources.models import ProjectResource

    ids = list(project_ids)
    rows = _project_engine_rows(ids, week_dates[0][0], week_dates[-1][1], span_overrides)
    unit_days, by_project = _unit_days_by_person(rows)

    # The population: everyone booked in the window plus the live roster of every
    # scoped project, so an idle person shows as idle rather than not at all.
    roster_ids = set(
        ProjectResource.objects.active()
        .filter(project_id__in=ids)
        .values_list("resource_id", flat=True)
    )
    people_ids = {str(r) for r in roster_ids} | set(unit_days)
    if resource_ids is not None:
        people_ids &= {str(r) for r in resource_ids}
    return _person_weeks(people_ids, ids, week_dates, unit_days, by_project, rows, access)


def _unit_days_by_person(
    rows_by_project: Mapping[str, Mapping[str, dict[str, Any]]],
) -> tuple[dict[str, dict[str, dict[str, Any]]], dict[str, dict[str, dict[str, float]]]]:
    """Engine rows as unit-days: per person per day, and per person per project per day.

    Each project counts :func:`project_draw` of its booking and its tasks that day.
    ``booking`` is the part the booking adds beyond the tasks.
    """
    # Booked unit-days per person per day, and the projects that booked them.
    # Shaped like an engine row's ``_days`` (``{iso: {"hours": n}}``) so the weekly
    # sum reuses :func:`_sum_week_hours`; the "hours" here are unit-days.
    unit_days: dict[str, dict[str, dict[str, Any]]] = defaultdict(
        lambda: defaultdict(lambda: {"hours": 0.0, "booking": 0.0, "estimated": False})
    )
    by_project: dict[str, dict[str, dict[str, float]]] = defaultdict(dict)
    for pid, rows in rows_by_project.items():
        for rid, row in rows.items():
            hpd = row["hours_per_day"]
            if hpd <= 0:
                continue
            assigned = {iso: day["hours"] / hpd for iso, day in row["_days"].items()}
            booked = row["_booked_days"]
            share = {
                iso: project_draw(booked.get(iso, 0.0), assigned.get(iso, 0.0))
                for iso in {**assigned, **booked}
            }
            for iso, units in share.items():
                unit_days[rid][iso]["hours"] += units
                unit_days[rid][iso]["booking"] += units - assigned.get(iso, 0.0)
            for iso, day in row["_days"].items():
                if day["estimated"]:
                    unit_days[rid][iso]["estimated"] = True
            by_project[rid][pid] = share
    return unit_days, by_project


def _person_weeks(
    people_ids: Collection[str],
    ids: Sequence[Any],
    week_dates: Sequence[tuple[datetime.date, datetime.date]],
    unit_days: Mapping[str, dict[str, dict[str, Any]]],
    by_project: Mapping[str, Mapping[str, Mapping[str, float]]],
    rows_by_project: Mapping[str, Mapping[str, dict[str, Any]]],
    access: BaselineAccess,
) -> list[PersonWeeks]:
    """The live resources among *people_ids*, with their booked and available unit-days."""
    from trueppm_api.apps.resources.capacity import member_baselines, own_capacity
    from trueppm_api.apps.resources.models import Resource

    resources = (
        Resource.objects.filter(pk__in=people_ids, is_deleted=False)
        .select_related("calendar")
        .prefetch_related("calendar__exceptions")
    )

    baselines = member_baselines()
    people: list[PersonWeeks] = []
    for res in resources:
        rid = str(res.pk)
        if res.calendar is not None:
            mask, exc_ranges = res.calendar.working_days, _exception_ranges(res.calendar.exceptions)
        else:
            mask, exc_ranges = _DEFAULT_WORKING_DAYS, []
        may_cap = all(access.allows(pid, res.user_id) for pid in ids)
        profile = own_capacity(res, baselines if may_cap else {})
        working_days = partial(_count_working_days_in_range, mask, exc_ranges)
        days = unit_days.get(rid, {})
        people.append(
            PersonWeeks(
                resource=res,
                booked=[_sum_week_hours(days, ws, we) for ws, we in week_dates],
                capacity=[profile.unit_days(ws, we, working_days) for ws, we in week_dates],
                estimated=_weekly_estimate_flags(days, list(week_dates)),
                from_booking=[_sum_week_hours(days, ws, we, "booking") for ws, we in week_dates],
                busiest_day_over=_weeks_with_a_day_over(
                    {pid: rows[rid] for pid, rows in rows_by_project.items() if rid in rows},
                    week_dates,
                    profile,
                ),
                days_by_project=by_project.get(rid, {}),
            )
        )
    return people


def _weeks_with_a_day_over(
    rows: Mapping[str, dict[str, Any]],
    week_dates: Sequence[tuple[datetime.date, datetime.date]],
    capacity: CapacityProfile,
) -> list[bool]:
    """Per week, whether the booking check's rule puts the person over their capacity.

    *rows* are one person's engine rows by project. The rule is the check's own function
    (:func:`allocation.week_is_over`). The check reads time off from the project's
    calendar when the person has none, and judges a booking over its own dates, so a week
    is read once per calendar and once per booking that covers part of it. Any of them
    over is a week some project's Team tab calls over capacity.
    """
    from trueppm_api.apps.resources.allocation import week_is_over

    draws = [(pid, *draw) for pid, row in rows.items() for draw in row["_draws"]]
    calendars = {(row["_mask"], tuple(row["_exc_ranges"])) for row in rows.values()}
    partial_reads = [
        ((row["_mask"], tuple(row["_exc_ranges"])), start, end)
        for row in rows.values()
        for booked, _units, start, end in row["_draws"]
        if booked
    ]
    out = []
    for week_start, week_end in week_dates:
        drawn = [d for d in draws if d[3] <= week_end and d[4] >= week_start]
        reads = {(calendar, week_start, week_end) for calendar in calendars} | {
            (calendar, max(start, week_start), min(end, week_end))
            for calendar, start, end in partial_reads
            if start <= week_end and end >= week_start
        }
        out.append(
            bool(drawn)
            and any(
                week_is_over(drawn, mask, list(exceptions), (start, end), capacity)
                for (mask, exceptions), start, end in reads
            )
        )
    return out


def compute_people_load(
    project_ids: Sequence[Any],
    weeks_start: datetime.date,
    num_weeks: int,
    *,
    access: BaselineAccess,
    span_overrides: Mapping[str, tuple[datetime.date, datetime.date]] | None = None,
    resource_ids: Collection[str] | None = None,
) -> dict[str, Any]:
    """One person's weekly load summed across *project_ids* (#4777).

    ``access`` is whose availability baselines may cap a figure for this reader
    (ADR-1686). It has no default: the what-if verdict goes to readers of every role, so
    each caller has to say. A person's total spans every project in the scope, so their
    baseline applies only where the reader may see it on all of them.

    ``span_overrides`` and ``resource_ids`` serve the schedule what-if (ADR-1485
    D2): the first applies proposed task spans (see :func:`_project_engine_rows`),
    the second limits the people returned to the moved tasks' resources, so the
    what-if cannot be used as a general load oracle. Both default to "as stored,
    everyone", which is what ``/me/people-load/`` reads.

    The cross-project owner ADR-1314 left open. ``project_ids`` is the caller's
    scope, already narrowed by the view to the projects the viewer has a role in;
    this function never widens it, so a booking on a project outside the scope is
    not counted and no person appears only because of one.

    Per person and ISO week (``weeks_start`` must be a Monday)::

        load_pct = round(100 × booked unit-days ÷ Σ capacity over the working days)

    - **Booked unit-days** come from the daily engine: each project's day hours
      divided by that row's hours per day, so a 10-hour project calendar and an
      8-hour one both count a full-time assignment as one unit-day. Summing hours
      instead would read full-time work on a 10-hour calendar as 125%. They
      include the engine's bare-assignee estimates (module docstring), and a cell
      they reach carries ``includes_estimate: true``. Each project counts the larger of
      those task units and the person's booking on it that day (:func:`project_draw`).
      A cell a booking adds to carries ``includes_booking``, and ``booking_only`` when
      there is no task load in the week at all.
    - **Capacity** is the person's default units (``Resource.max_units``) on each
      working day of their own calendar, Monday to Friday when they have none.
      Calendar exceptions (time off) remove those days. The member's availability
      baseline caps it on the days the baseline covers (#5113), where ``access``
      lets the reader see it. A per-project
      ``units_override`` is a statement about one project, so it does not shrink
      a total across projects.
    - A week with no capacity (all of it time off, or zero units) has
      ``load_pct: null`` and ``reason: "no_capacity"`` rather than a 0% that would
      read as idle. It is over-allocated if anything is booked in it.
    - ``busiest_day_over`` is the booking check's verdict, which judges a week by its
      busiest day. ``load_pct`` averages the week, so the two can differ.

    For one project, a person with their own calendar, no override and no booking reads
    the same weekly figure here as ``aggregate_utilization_weekly`` gives for that
    project; a test pins the agreement.
    """
    week_dates = week_ranges(weeks_start, num_weeks)
    base: dict[str, Any] = {
        "window": {"start": weeks_start.isoformat(), "end": week_dates[-1][1].isoformat()},
        "weeks": [w.isoformat() for w, _ in week_dates],
    }
    ids = list(project_ids)
    if not ids:
        return {**base, "people": [], "over_allocated_count": 0, "reason": PEOPLE_LOAD_NO_PROJECTS}

    people = [
        person_load_row(
            person,
            person_cells(person, [wstart for wstart, _ in week_dates]),
        )
        for person in people_weeks(
            ids,
            week_dates,
            access=access,
            span_overrides=span_overrides,
            resource_ids=resource_ids,
        )
    ]
    # Most loaded first: the question this view answers is "who is over".
    people.sort(key=most_loaded_first)
    return {
        **base,
        "people": people,
        "over_allocated_count": sum(1 for p in people if p["overallocated"]),
        "reason": None if people else PEOPLE_LOAD_NO_PEOPLE,
    }


#: Most tasks one person-week lists. The totals cover every task, listed or not.
PERSON_WEEK_TASK_LIMIT = 200


def _has_load_in_scope(project_ids: Sequence[Any], resource: Any) -> bool:
    """Whether ``/me/people-load/`` could show *resource* for these projects in some range.

    On a live roster, or loaded by a dated task: a row of theirs, or the estimate for a
    task their linked user is assigned to.
    """
    from trueppm_api.apps.projects.models import Task, TaskStatus
    from trueppm_api.apps.resources.models import ProjectResource, TaskResource

    dated = Q(early_start__isnull=False, early_finish__isnull=False, project_id__in=project_ids)
    if (
        ProjectResource.objects.active()
        .filter(project_id__in=project_ids, resource_id=resource.pk)
        .exists()
        or TaskResource.objects.filter(
            resource_id=resource.pk, task__in=Task.objects.filter(dated, is_deleted=False)
        ).exists()
    ):
        return True
    if resource.user_id is None:
        return False
    landing = _estimate_resources({resource.user_id}).get(resource.user_id)
    return (
        landing is not None
        and landing.pk == resource.pk
        # The open set of :func:`_is_bare_assignee_task`, as a query.
        and Task.committed.filter(dated, ~_own_assignment_exists(), assignee_id=resource.user_id)
        .exclude(status=TaskStatus.COMPLETE)
        .exists()
    )


def _booking_in_week(entry: Any, added: float) -> dict[str, Any]:
    """A project's booking as one week's list shows it, from its roster *entry*."""
    return {
        "share_pct": entry.share_pct,
        "start": entry.share_start.isoformat(),
        "end": entry.share_end.isoformat(),
        "added_days": round(max(added, 0.0), 2),
    }


def compute_person_week(
    project_ids: Sequence[Any],
    week_start: datetime.date,
    resource_id: Any,
    *,
    access: BaselineAccess,
) -> dict[str, Any] | None:
    """The projects and tasks behind one :func:`compute_people_load` cell.

    Reads the same engine rows over the same week, so the parts add up to the cell:
    ``booked_days`` is a task's units on each working day it covers, a project's booking
    adds the ``added_days`` its tasks do not use up, and
    ``load_pct = round(100 × Σ booked_days ÷ capacity_days)``. They are unit-days for the
    reason the cell is (a 10-hour and an 8-hour project calendar both count a full-time
    day as one), so hours are not reported: they would not add up across projects.

    ``None`` when the person is not in the population of *project_ids*, whether or not
    they exist, so a caller can answer both the same way. Someone in the population with
    nothing booked that week has an empty ``projects``. ``week_start`` must be a Monday.
    """
    from trueppm_api.apps.projects.models import Project, Task
    from trueppm_api.apps.resources.models import Resource

    ids = list(project_ids)
    rid = str(resource_id)
    resource = Resource.objects.filter(pk=resource_id, is_deleted=False).first() if ids else None
    if resource is None:
        return None
    week = week_ranges(week_start, 1)
    rows = _project_engine_rows(ids, week[0][0], week[0][1], only_resource_ids=[resource.pk])
    unit_days, by_project = _unit_days_by_person(rows)
    if rid not in unit_days and not _has_load_in_scope(ids, resource):
        return None
    people = _person_weeks([rid], ids, week, unit_days, by_project, rows, access)
    if not people:  # deactivated since the read above
        return None
    person = people[0]

    # ``(project_id, days, units, estimated)`` of every task that adds to the week.
    drawn: dict[str, tuple[str, int, float, bool]] = {}
    bookings: dict[str, tuple[Any, float]] = {}
    for pid, share in by_project.get(rid, {}).items():
        row = rows[pid][rid]
        if row["_booked_days"]:
            assigned = sum(day["hours"] for day in row["_days"].values()) / row["hours_per_day"]
            bookings[pid] = (row["_booking"], sum(share.values()) - assigned)
        days = Counter(task_id for day in row["_days"].values() for task_id in day["tasks"])
        for task_id, count in days.items():
            units, estimated = row["_tasks"][task_id]
            if units > 0:
                drawn[task_id] = (pid, count, units, estimated)

    def booked(task_id: str) -> float:
        _pid, count, units, _estimated = drawn[task_id]
        return count * units

    listed = sorted(drawn, key=lambda t: (-booked(t), t))[:PERSON_WEEK_TASK_LIMIT]
    tasks_by_project: dict[str, list[dict[str, Any]]] = defaultdict(list)
    details = (
        # Dated again here: a recalculation can clear a task between the two reads.
        Task.objects.filter(pk__in=listed, early_start__isnull=False, early_finish__isnull=False)
        .annotate(_span_start=Coalesce("scheduled_start", "early_start", output_field=DateField()))
        .values_list("pk", "name", "status", "_span_start", "early_finish")
    )
    for pk, name, status, start, finish in details:
        pid, count, units, estimated = drawn[str(pk)]
        tasks_by_project[pid].append(
            {
                "id": str(pk),
                "name": name,
                "status": status,
                "start": start.isoformat(),
                "finish": cast("datetime.date", finish).isoformat(),
                "units": units,
                "working_days": count,
                "booked_days": round(booked(str(pk)), 2),
                "is_estimate": estimated,
            }
        )
    in_project: dict[str, list[str]] = defaultdict(list)
    for task_id, (pid, *_rest) in drawn.items():
        in_project[pid].append(task_id)
    projects: list[dict[str, Any]] = [
        {
            "id": str(pk),
            "name": name,
            "code": code,
            "booked_days": round(
                sum(booked(t) for t in in_project[str(pk)])
                + (bookings[str(pk)][1] if str(pk) in bookings else 0.0),
                2,
            ),
            "booking": _booking_in_week(*bookings[str(pk)]) if str(pk) in bookings else None,
            "task_count": len(in_project[str(pk)]),
            "tasks": sorted(
                tasks_by_project[str(pk)], key=lambda t: (-t["booked_days"], t["name"].lower())
            ),
        }
        for pk, name, code in Project.objects.filter(pk__in={*in_project, *bookings}).values_list(
            "pk", "name", "code"
        )
    ]
    projects.sort(key=lambda p: (-p["booked_days"], p["name"].lower()))
    return {
        "window": {"start": week[0][0].isoformat(), "end": week[0][1].isoformat()},
        "resource_id": rid,
        "name": person.resource.name,
        "initials": _initials(person.resource.name),
        "resource_kind": person.resource.resource_kind,
        "cell": person_cells(person, [week_start])[0],
        "booked_days": round(person.booked[0], 2),
        "capacity_days": round(person.capacity[0], 2),
        "task_count": len(drawn),
        "projects": projects,
    }
