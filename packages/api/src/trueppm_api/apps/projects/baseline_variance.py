"""Project-wide variance of the current plan against one baseline (ADR-1485 D3, #5129).

A pure read of stored rows: the frozen ``BaselineTask`` snapshot against the
persisted CPM output of the live tasks. Deltas are signed **working** days on the
project's composed calendar, positive when the plan is later than the baseline.
Working time is decided by the scheduler ``Calendar``; nothing here recomputes a
schedule (ADR-0599).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import Any

from trueppm_api.apps.scheduling.finish_reading import (
    Finish,
    baseline_summaries_at_day_start,
    latest_finish,
    summaries_at_day_start,
    task_finish_at_day_start,
    working_time_end_day,
)

from .models import (
    Baseline,
    BaselineTask,
    Task,
    format_qualified_ref,
    format_short_id_display,
)


@dataclass(frozen=True)
class Variance:
    """Every comparable task's row, the counts of what has no counterpart, and the rollup."""

    rows: list[dict[str, Any]]
    added: int
    removed: int
    summary: dict[str, Any]


def memoized_count(calendar: Any) -> Callable[[date, date], int]:
    """Inclusive working-day count, cached: a slipped plan repeats the same date pairs."""
    from trueppm_scheduler import working_day_count

    seen: dict[tuple[date, date], int] = {}

    def count(first: date, last: date) -> int:
        key = (first, last)
        if key not in seen:
            seen[key] = working_day_count(first, last, calendar)
        return seen[key]

    return count


def finish_delta(
    base: tuple[date | None, bool | None],
    current: tuple[date | None, bool],
    calendar: Any,
    count: Callable[[date, date], int],
) -> int | None:
    """Working days from the baseline finish to the current one: ``(base, current]``.

    Both are read as the *end* of a working-time day (#4178), so a milestone shown
    at the start of Monday against the end of Friday has not moved. A snapshot
    that predates the reading (``None``) is taken as unmoved on an equal day, as
    ``finish_shift_days`` does.
    """
    base_day, base_at_start = base
    current_day, current_at_start = current
    if base_day is None or current_day is None:
        return None
    if base_at_start is None and base_day == current_day:
        return 0
    prior: Finish = (base_day, bool(base_at_start))
    new: Finish = (current_day, current_at_start)
    a = working_time_end_day(prior, calendar)
    b = working_time_end_day(new, calendar)
    if b >= a:
        return count(a, b) - int(calendar.is_working_day(a))
    return -(count(b, a) - int(calendar.is_working_day(b)))


def start_delta(
    base: date | None, current: date | None, calendar: Any, count: Callable[[date, date], int]
) -> int | None:
    """Working days from the baseline start to the current one: ``[base, current)``."""
    if base is None or current is None:
        return None
    if current >= base:
        return count(base, current) - int(calendar.is_working_day(current))
    return -(count(current, base) - int(calendar.is_working_day(base)))


def variance_sort_key(row: dict[str, Any]) -> tuple[bool, int, int, str, str]:
    """Latest finish slip first; rows with no finish to compare go last."""
    finish = row["finish_delta_working_days"]
    return (
        finish is None,
        -(finish or 0),
        -(row["start_delta_working_days"] or 0),
        row["task_name"],
        row["task_id"],
    )


def move_size_sort_key(row: dict[str, Any]) -> tuple[int, str, str]:
    """Largest move first, whichever direction and whichever end of the task moved.

    The same quantity ``min_days`` filters on, so a reader that stops after N rows has
    left out only moves no larger than the ones it read.
    """
    return (
        -max(
            abs(row["start_delta_working_days"] or 0),
            abs(row["finish_delta_working_days"] or 0),
        ),
        row["task_name"],
        row["task_id"],
    )


def baseline_variance(baseline: Baseline, calendar: Any, *, min_days: int) -> Variance:
    """Compare the live tasks of ``baseline.project`` with the snapshot.

    A task is listed when the absolute start **or** finish delta is at least
    ``min_days``; ``min_days=0`` lists every task present on both sides,
    including those with no dates to compare. Three queries, whatever the size (when
    ``baseline.project`` is not loaded, one more), plus one when a baselined task
    finishes at the start of its day, and one when a task finishing on the baseline's
    last day has been deleted since.
    """
    snapshot = {
        row["task_id"]: row
        for row in BaselineTask.objects.filter(baseline=baseline).values(
            "task_id", "start", "finish", "finish_at_day_start"
        )
    }
    live = list(
        Task.objects.filter(project_id=baseline.project_id, is_deleted=False).only(
            "id",
            "short_id",
            "name",
            "is_milestone",
            "milestone_at_day_end",
            "scheduled_start",
            "early_start",
            "early_finish",
            "wbs_path",
        )
    )
    count = memoized_count(calendar)
    code = baseline.project.code
    summary_ids = summary_task_ids(live)
    # A phase's edge is its leaves', on both sides (#5442). The baseline side is read
    # off the snapshot too: a capture from before the edge was known froze every phase
    # as end of day, and comparing that with a start of day would report a pull-in. It
    # needs the whole snapshot, not the live tasks' rows: a leaf deleted since still
    # decides where the baselined phase ended.
    live_at_start = summaries_at_day_start(
        (t.pk, t.early_finish, task_finish_at_day_start(t), t.wbs_path) for t in live
    )
    base_at_start = baseline_summaries_at_day_start(baseline.pk)
    rows: list[dict[str, Any]] = []
    added = 0
    for task in live:
        base = snapshot.get(task.pk)
        if base is None:
            added += 1
            continue
        # The SPAN start (ADR-0752), matching what the capture froze (#2623).
        current_start = task.scheduled_start or task.early_start
        current_at_start = task_finish_at_day_start(task) or task.pk in live_at_start
        finish_moved = finish_delta(
            (base["finish"], True if task.pk in base_at_start else base["finish_at_day_start"]),
            (task.early_finish, current_at_start),
            calendar,
            count,
        )
        # A milestone is one instant, so its start is read like its finish (#4197).
        if task.is_milestone:
            start_moved = finish_delta(
                (base["start"], base["finish_at_day_start"]),
                (current_start, current_at_start),
                calendar,
                count,
            )
        else:
            start_moved = start_delta(base["start"], current_start, calendar, count)
        if min_days and max(abs(start_moved or 0), abs(finish_moved or 0)) < min_days:
            continue
        rows.append(
            {
                "task_id": str(task.pk),
                "task_qualified_id": format_qualified_ref(
                    code, format_short_id_display(task.short_id, "T")
                ),
                "task_name": task.name,
                "is_milestone": task.is_milestone,
                "baseline_start": base["start"],
                "baseline_finish": base["finish"],
                "current_start": current_start,
                "current_finish": task.early_finish,
                "start_delta_working_days": start_moved,
                "finish_delta_working_days": finish_moved,
            }
        )
    rows.sort(key=variance_sort_key)
    live_ids = {task.pk for task in live}
    removed = sum(1 for task_id in snapshot if task_id not in live_ids)
    summary = {
        **variance_rollup(rows, summary_ids, min_days),
        "project_finish": _project_finish(baseline, list(snapshot.values()), live, calendar, count),
    }
    return Variance(rows=rows, added=added, removed=removed, summary=summary)


def summary_task_ids(live: list[Task]) -> set[str]:
    """Ids of the live tasks with a live structural child (``task_is_summary``, in memory).

    A summary task's dates are rolled up from its children, so counting it beside
    them would report one slip twice.
    """
    parents = {
        str(task.wbs_path).rsplit(".", 1)[0]
        for task in live
        if task.wbs_path and "." in str(task.wbs_path)
    }
    return {str(task.pk) for task in live if task.wbs_path and str(task.wbs_path) in parents}


def variance_rollup(
    rows: list[dict[str, Any]],
    summary_ids: set[str],
    min_days: int,
    finish_keys: tuple[str, str] = ("baseline_finish", "current_finish"),
) -> dict[str, Any]:
    """Aggregate the leaf rows into the "what moved" counts.

    Summary tasks are left out so a slip is counted once, on the task that
    actually moved. A task *moved* when its start or finish moved by at least
    ``max(min_days, 1)`` working days, so ``min_days=0`` never counts an unmoved
    task. ``top_slip`` is the leaf whose finish slipped most: ``rows`` is already
    latest-finish-slip first, so it is the first slipped leaf.
    """
    threshold = max(min_days, 1)
    moved = later = earlier = slip_total = 0
    top: dict[str, Any] | None = None
    for row in rows:
        if row["task_id"] in summary_ids:
            continue
        start = row["start_delta_working_days"] or 0
        finish = row["finish_delta_working_days"] or 0
        if max(abs(start), abs(finish)) < threshold:
            continue
        moved += 1
        if finish >= threshold:
            later += 1
            slip_total += finish
            if top is None:
                top = {
                    "task_id": row["task_id"],
                    "task_qualified_id": row["task_qualified_id"],
                    "task_name": row["task_name"],
                    **{key: row[key] for key in finish_keys},
                    "finish_delta_working_days": finish,
                }
        elif finish <= -threshold:
            earlier += 1
    return {
        "tasks_moved": moved,
        "tasks_finishing_later": later,
        "tasks_finishing_earlier": earlier,
        "finish_slip_working_days_total": slip_total,
        "top_slip": top,
    }


def baseline_finish_reading(
    snapshot: list[Any], live_paths: dict[Any, Any]
) -> tuple[date, bool | None] | None:
    """The snapshot's project finish, read like the program KPI reads it.

    ``latest_finish`` needs each row's WBS path to drop a summary that shares its
    leaf's end day; a snapshot row carries none, so it is the task's, live or
    soft-deleted (one query, only for a deleted task on that day). A reading
    captured before ``finish_at_day_start`` existed (``None``) makes the day's
    reading unknown, as ``program_rollup._baseline_variance_by_project`` does.
    """
    day = max((row["finish"] for row in snapshot if row["finish"] is not None), default=None)
    if day is None:
        return None
    on_day = [row for row in snapshot if row["finish"] == day]
    paths = dict(live_paths)
    gone = {row["task_id"] for row in on_day if row["task_id"] not in paths}
    if gone:
        paths.update(Task.objects.filter(id__in=gone).values_list("id", "wbs_path"))
    reading = latest_finish(
        (row["finish"], bool(row["finish_at_day_start"]), paths.get(row["task_id"]))
        for row in on_day
    )
    if reading is None:
        return None
    if any(row["finish_at_day_start"] is None for row in on_day):
        return reading[0], None
    return reading


def _project_finish(
    baseline: Baseline,
    snapshot: list[Any],
    live: list[Task],
    calendar: Any,
    count: Callable[[date, date], int],
) -> dict[str, Any]:
    """The project finish (latest task finish) in the baseline and now, and the shift.

    Both sides are read with ``latest_finish``, the reading the program KPI and the
    status update use, so a phase ending on a start-of-day milestone reads at the
    start of that day here too. Every snapshot row counts, including a task deleted
    since, because the baseline's finish is what was committed; every live task
    counts, including one added since. A baseline captured before CPM first ran
    (``has_cpm_dates=False``) has no real projected end, so it is not compared, as
    the program KPI excludes it (#4242).
    """
    current = latest_finish(
        (task.early_finish, task_finish_at_day_start(task), task.wbs_path) for task in live
    )
    base = (
        baseline_finish_reading(snapshot, {task.pk: task.wbs_path for task in live})
        if baseline.has_cpm_dates
        else None
    )
    delta = (
        finish_delta(base, (current[0], bool(current[1])), calendar, count)
        if base is not None and current is not None
        else None
    )
    return {
        "baseline_finish": base[0] if base else None,
        "current_finish": current[0] if current else None,
        "delta_working_days": delta,
    }
