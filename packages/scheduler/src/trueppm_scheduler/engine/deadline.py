"""Deadline ceilings: the late dates and signed float a committed finish imposes (ADR-1763).

``Task.planned_finish`` is a *reporting* ceiling. It never moves an early date; it
lowers the late dates of the task and of everything that feeds it, so ``total_float``
goes negative when the committed date cannot be met.

This runs as a second backward sweep beside :func:`~.backward._backward_pass`, not
inside it. That pass raises every late window to the early one (#3963), which corrects
a coordinate mismatch on non-working days and would erase a real negative span. Every
link inversion is monotone, so the minimum of the two sweeps is what one pass seeded
with both the project finish and the deadlines would give.
"""

from __future__ import annotations

from collections.abc import (
    Callable,
    Iterable,
)
from dataclasses import (
    dataclass,
)
from datetime import (
    date,
    timedelta,
)

from trueppm_scheduler.engine.backward import (
    _append_successor_constraint,
    _late_window,
)
from trueppm_scheduler.engine.calendar_math import (
    _effective_duration_days,
    _finish_from_start,
    _is_complete,
    _prev_working_day,
    _safe_offset,
    _signed_working_days_between,
    _start_from_finish,
)
from trueppm_scheduler.engine.digraph import (
    _DiGraph,
)
from trueppm_scheduler.engine.limits import (
    MAX_PROJECT_SPAN_DAYS,
)
from trueppm_scheduler.engine.milestones import (
    _ONE_DAY,
    _inherits_reading,
    _Instant,
    _late_display,
    _milestone_latest,
    _milestone_link,
    _reads_instant,
    _start_fixed_link,
)
from trueppm_scheduler.engine.summary import (
    collect_leaves,
)
from trueppm_scheduler.models import (
    Calendar,
    Dependency,
    DependencyType,
    Task,
)


@dataclass(frozen=True, slots=True)
class _DeadlineWindow:
    """The latest position of one task that still meets every deadline it feeds.

    For work, ``start`` and ``finish`` are the late start and the inclusive late
    finish. For a milestone both are *instants* (midnights), one per reading: ``start``
    is the latest it may sit on when it reads as the start of a day, ``finish`` when it
    reads as the end of one. The two differ because the same midnight is shown on
    different days (Saturday 00:00 is the end of Friday or the start of Monday), and a
    deadline is met by the day shown (#4183).

    A milestone's window is also kept in its two parts, because they bound different
    points (#4225): ``own`` (its own deadline) bounds the instant it is shown at, and
    ``linked`` (deadlines downstream) the instant its successors measure from, which
    the project-start floor can leave earlier. Each is ``(start, finish)`` as above.
    """

    start: date
    finish: date
    is_instant: bool = False
    own: tuple[date, date] | None = None
    linked: tuple[date, date] | None = None


def _deadline_ceilings(
    tasks: Iterable[Task],
    leaf_tasks: Iterable[Task],
    children_map: dict[str, list[str]] | None,
    start_date: date,
    project_finish: date,
) -> dict[str, date]:
    """The deadline each live leaf task must meet: its own or a tighter ancestor's.

    A summary finishes by a date exactly when every leaf under it does, so its deadline
    is passed down rather than dropped with the summary row. ``tasks`` is the project
    as given, summaries included; ``leaf_tasks`` the network that is scheduled.

    A deadline on or after ``project_finish`` is left out: the finish already bounds
    every late date at least as tightly.

    A deadline further than :data:`MAX_PROJECT_SPAN_DAYS` before the start is read as
    that far before it, so a mistyped year reports an absurd float instead of making
    the whole project unschedulable.
    """
    own = {t.id: t.planned_finish for t in tasks if t.planned_finish is not None}
    if not own:
        return {}
    tightest = dict(own)
    for summary_id in children_map or {}:
        limit = own.get(summary_id)
        if limit is None:
            continue
        for leaf_id in collect_leaves(summary_id, children_map or {}):
            tightest[leaf_id] = min(tightest.get(leaf_id, limit), limit)
    earliest = date.fromordinal(max(1, start_date.toordinal() - MAX_PROJECT_SPAN_DAYS))
    return {
        t.id: max(tightest[t.id], earliest)
        for t in leaf_tasks
        if t.id in tightest and tightest[t.id] < project_finish and not _is_complete(t)
    }


def _deadline_day(deadline: date, cal: Calendar) -> date:
    """The last day ``cal`` works on or before ``deadline``."""
    return _prev_working_day(deadline, cal)


def _held_start(window: _DeadlineWindow, start_ref: date, succ: Task) -> date:
    """``start_ref`` floored at a live milestone successor's recorded ``actual_start``.

    The record holds the milestone on its day whatever a link proposes, so a proposal
    at or before it moves nothing (:func:`~.backward._held_at_actual_start`). It does
    not lift the reference past a deadline the record itself misses.
    """
    if succ.actual_start is None:
        return start_ref
    return max(start_ref, min(succ.actual_start, window.finish))


def _successor_refs(window: _DeadlineWindow, succ: Task, dep: Dependency) -> tuple[date, date]:
    """``(start_ref, finish_ref)`` a successor's window offers one link into it.

    A milestone successor is read as the start of a day after an SS link and as the end
    of one after any other (:func:`~.milestones._milestone_proposal`); a zero-lag link
    out of a milestone, which carries that milestone's reading, is handled by the
    caller. ``dep`` is already the link the milestone sees
    (:func:`~.milestones._milestone_link`).
    """
    if not window.is_instant:
        return window.start, window.finish
    start_ref = window.start if dep.dep_type == DependencyType.SS else window.finish
    return _held_start(window, start_ref, succ), _safe_offset(window.finish, -_ONE_DAY)


def _instant_window(
    node_id: str,
    task: Task,
    g: _DiGraph,
    task_map: dict[str, Task],
    cal: Calendar,
    ceiling: date | None,
    windows: dict[str, _DeadlineWindow],
    cal_for: Callable[[str], Calendar],
) -> _DeadlineWindow | None:
    """The window of a task placed as an instant, or ``None`` when no deadline reaches it."""
    own: tuple[date, date] | None = None
    if ceiling is not None:
        day = _deadline_day(ceiling, cal)
        own = (day, _safe_offset(day, _ONE_DAY))
        shown = task.early_start
        if shown is not None and day < shown <= ceiling:
            # Held and shown on a recorded day this calendar does not work, so a
            # deadline on or after that day is met.
            own = (shown, max(own[1], shown))
    starts: list[date] = []
    ends: list[date] = []
    for succ_id in g.successors(node_id):
        window = windows.get(succ_id)
        if window is None:
            continue
        dep: Dependency = g[node_id][succ_id]["dep"]
        if not _reads_instant(task, dep.dep_type):
            continue
        succ = task_map[succ_id]
        if window.is_instant:
            dep = _milestone_link(dep)
            if _inherits_reading(dep):
                # The same midnight, shown the way this milestone is shown.
                starts.append(_held_start(window, window.start, succ))
                ends.append(window.finish)
                continue
        start_ref, finish_ref = _successor_refs(window, succ, dep)
        latest = _milestone_latest(
            dep.dep_type,
            dep.lag,
            start_ref,
            finish_ref,
            cal,
            None if window.is_instant else cal_for(succ_id),
        )
        starts.append(latest)
        ends.append(latest)
    linked = (min(starts), min(ends)) if ends else None
    parts = [p for p in (own, linked) if p is not None]
    if not parts:
        return None
    start, finish = _by_reading(min(p[0] for p in parts), min(p[1] for p in parts), cal)
    return _DeadlineWindow(start, finish, True, own, linked)


def _by_reading(start: date, end: date, cal: Calendar) -> tuple[date, date]:
    """The latest instants for a start-of-day and an end-of-day reading, made consistent.

    An instant just after non-working time reads as the start of a day whatever link
    proposed it (:func:`~.milestones._start_reading`), so an end-of-day limit there
    steps back to the midnight closing a working day, or to the start-of-day limit.
    """
    start = min(start, end)
    if end > start and not cal.is_working_day(_safe_offset(end, -_ONE_DAY)):
        end = max(start, _safe_offset(_prev_working_day(end, cal), _ONE_DAY))
    return start, end


def _work_window(
    node_id: str,
    task: Task,
    g: _DiGraph,
    cal: Calendar,
    ceiling: date | None,
    task_map: dict[str, Task],
    windows: dict[str, _DeadlineWindow],
    cal_for: Callable[[str], Calendar],
) -> _DeadlineWindow | None:
    """The window of a task with work, or ``None`` when no deadline reaches it."""
    lf_bounds: list[date] = [] if ceiling is None else [_deadline_day(ceiling, cal)]
    ls_bounds: list[date] = []
    for succ_id in g.successors(node_id):
        window = windows.get(succ_id)
        dep: Dependency = g[node_id][succ_id]["dep"]
        if window is None or _start_fixed_link(task, dep):
            continue
        if window.is_instant:
            dep = _milestone_link(dep)
        _append_successor_constraint(
            dep,
            _successor_refs(window, task_map[succ_id], dep),
            (cal, None if window.is_instant else cal_for(succ_id)),
            lf_bounds,
            ls_bounds,
        )
    if not lf_bounds and not ls_bounds:
        return None
    duration_days = _effective_duration_days(task)
    if not lf_bounds:
        start = min(ls_bounds)
        return _DeadlineWindow(start, _finish_from_start(start, duration_days, cal))
    start, finish = _late_window(duration_days, lf_bounds, ls_bounds, cal)
    return _DeadlineWindow(start, finish)


def _deadline_windows(
    task_map: dict[str, Task],
    topo_order: list[str],
    g: _DiGraph,
    ceilings: dict[str, date],
    instants: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
) -> dict[str, _DeadlineWindow]:
    """Every live task's :class:`_DeadlineWindow`, for the tasks a deadline reaches.

    A completed task is out of network logic (ADR-0136): it gets no window and passes
    none upstream, exactly as in the network pass.
    """
    windows: dict[str, _DeadlineWindow] = {}
    if not ceilings:
        return windows
    for node_id in reversed(topo_order):
        task = task_map[node_id]
        if _is_complete(task):
            continue
        cal = cal_for(node_id)
        ceiling = ceilings.get(node_id)
        if node_id in instants:
            window = _instant_window(node_id, task, g, task_map, cal, ceiling, windows, cal_for)
        else:
            window = _work_window(node_id, task, g, cal, ceiling, task_map, windows, cal_for)
        if window is not None:
            windows[node_id] = window
    return windows


def _instant_float(
    window: _DeadlineWindow, shown: _Instant, link: _Instant, cal: Calendar
) -> tuple[int, date | None]:
    """``(days, late_instant)``: a milestone's signed float against its window.

    Its own deadline is measured from the instant it is shown at, deadlines downstream
    from the instant its successors measure from. The two differ only for a milestone
    the project start alone holds (#4225); there, a downstream deadline its links
    already meet asks nothing of it, and ``late_instant`` is ``None`` when the shortfall
    is not a distance from the shown instant.
    """
    days: int | None = None
    late: date | None = None
    if window.own is not None:
        late = window.own[0] if shown[1] else window.own[1]
        days = _signed_working_days_between(shown[0], late, cal)
    if window.linked is not None:
        limit = window.linked[0] if link[1] else window.linked[1]
        linked = _signed_working_days_between(link[0], limit, cal)
        at: date | None = limit
        if link != shown:
            if linked < 0:
                at = None
            else:
                at = max(window.linked[0] if shown[1] else window.linked[1], shown[0])
                linked = _signed_working_days_between(shown[0], at, cal)
        if days is None or linked < days:
            days, late = linked, at
    assert days is not None
    return days, late


def _apply_deadlines(
    task_map: dict[str, Task],
    windows: dict[str, _DeadlineWindow],
    instants: dict[str, _Instant],
    link_instants: dict[str, _Instant],
    project_finish: date,
    cal_for: Callable[[str], Calendar],
) -> None:
    """Lower late dates, floats and criticality to the deadline windows, in place.

    Runs after the network floats are set and only ever lowers them. ``free_float``
    stops at zero: it says how far a task can slip without disturbing a successor, and
    a task that is already late has no such slip to offer.
    """
    for node_id, window in windows.items():
        task = task_map[node_id]
        cal = cal_for(node_id)
        assert task.early_start is not None
        assert task.late_start is not None and task.late_finish is not None
        shown = instants.get(node_id)
        if shown is None:
            days = _signed_working_days_between(task.early_start, window.start, cal)
            task.late_start = min(task.late_start, window.start)
            task.late_finish = min(task.late_finish, window.finish)
        else:
            days, late = _instant_float(window, shown, link_instants.get(node_id, shown), cal)
            if days < task.total_float.days:
                task.late_start = task.late_finish = (
                    _start_from_finish(_safe_offset(task.early_start, -_ONE_DAY), -days, cal)
                    if late is None
                    else _late_display(late, task, shown, cal, project_finish)
                )
        if days >= task.total_float.days:
            continue
        task.total_float = timedelta(days=days)
        task.free_float = min(task.free_float, max(task.total_float, timedelta(0)))
        task.is_critical = days <= 0
