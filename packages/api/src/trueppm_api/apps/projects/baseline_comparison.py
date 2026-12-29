"""Compare two baselines of one project (ADR-1756 Part B, #5609).

A pure read of two frozen ``BaselineTask`` snapshots: no CPM pass, no live dates.
The delta arithmetic, ordering and rollup are the variance read's
(:mod:`.baseline_variance`), with ``to`` standing where the live plan stands there,
so a positive delta means later in ``to`` and swapping the two negates every one.
Working time is decided by the scheduler ``Calendar`` (ADR-0599), and it is the
project's calendar as it is now: a capture froze no holidays.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import Any

from trueppm_api.apps.scheduling.finish_reading import baselines_summaries_at_day_start

from .baseline_variance import (
    baseline_finish_reading,
    finish_delta,
    memoized_count,
    start_delta,
    summary_task_ids,
    variance_rollup,
    variance_sort_key,
)
from .models import (
    Baseline,
    BaselineTask,
    Task,
    format_qualified_ref,
    format_short_id_display,
)

#: The values of a row's ``presence``.
PRESENCE = ("both", "only_in_from", "only_in_to")

#: A finish reading off a snapshot: the day, and whether it is that day's start
#: (``None`` when the capture predates the reading).
_Reading = tuple[date | None, bool | None]


@dataclass(frozen=True)
class Comparison:
    """Every row of the comparison, the one-sided counts, and the rollup."""

    rows: list[dict[str, Any]]
    only_in_from: int
    only_in_to: int
    summary: dict[str, Any]


def _shift(
    before: _Reading, after: _Reading, calendar: Any, count: Callable[[date, date], int]
) -> int | None:
    """:func:`finish_delta` where either side may have an unrecorded reading.

    The variance read only has to allow for it on the baseline side. Here both
    sides are snapshots, so an equal day with either reading unknown is unmoved,
    which also keeps the delta antisymmetric.
    """
    if before[0] == after[0] and before[0] is not None and None in (before[1], after[1]):
        return 0
    return finish_delta(before, (after[0], bool(after[1])), calendar, count)


def baseline_comparison(
    from_baseline: Baseline, to_baseline: Baseline, calendar: Any, *, min_days: int
) -> Comparison:
    """Compare the snapshot of ``to_baseline`` against that of ``from_baseline``.

    Both must belong to the same project. ``min_days`` filters the tasks present on
    both sides as the variance read does (``0`` lists them all); a task on one side
    only is always listed, with null deltas. A constant number of queries.
    """
    snapshots: dict[Any, dict[Any, dict[str, Any]]] = {from_baseline.pk: {}, to_baseline.pk: {}}
    for row in BaselineTask.objects.filter(baseline_id__in=list(snapshots)).values(
        "baseline_id",
        "task_id",
        "task_name",
        "start",
        "finish",
        "finish_at_day_start",
        "duration",
    ):
        snapshots[row["baseline_id"]][row["task_id"]] = dict(row)
    before, after = snapshots[from_baseline.pk], snapshots[to_baseline.pk]
    # Deleted rows included: a snapshot names tasks that have left the plan since.
    tasks = {
        task.pk: task
        for task in Task.objects.filter(project_id=from_baseline.project_id).only(
            "id", "short_id", "name", "is_milestone", "wbs_path", "is_deleted"
        )
    }
    # A deleted row is left on its old path by a renumber, so it is placed only
    # among other deleted rows (a phase deleted with its subtree stays a summary).
    live = [task for task in tasks.values() if not task.is_deleted]
    gone = [task for task in tasks.values() if task.is_deleted]
    summary_ids = summary_task_ids(live) | summary_task_ids(gone)
    at_start = baselines_summaries_at_day_start([from_baseline.pk, to_baseline.pk])
    code = from_baseline.project.code
    count = memoized_count(calendar)

    def reading(baseline: Baseline, row: dict[str, Any]) -> _Reading:
        flag = True if row["task_id"] in at_start[baseline.pk] else row["finish_at_day_start"]
        return row["finish"], flag

    rows: list[dict[str, Any]] = []
    only_in_from = only_in_to = compared = 0
    for task_id in before.keys() | after.keys():
        old, new = before.get(task_id), after.get(task_id)
        task = tasks.get(task_id)
        frozen = new or old
        assert frozen is not None  # the id came from one of the two snapshots
        is_milestone = task.is_milestone if task else frozen["duration"] == 0
        is_summary = str(task_id) in summary_ids
        start_moved = finish_moved = None
        if old is not None and new is not None:
            presence = "both"
            compared += not is_summary
            finish_moved = _shift(
                reading(from_baseline, old), reading(to_baseline, new), calendar, count
            )
            # A milestone is one instant, so its start is read like its finish (#4197).
            if is_milestone:
                start_moved = _shift(
                    (old["start"], old["finish_at_day_start"]),
                    (new["start"], reading(to_baseline, new)[1]),
                    calendar,
                    count,
                )
            else:
                start_moved = start_delta(old["start"], new["start"], calendar, count)
            if min_days and max(abs(start_moved or 0), abs(finish_moved or 0)) < min_days:
                continue
        elif old is not None:
            presence = "only_in_from"
            only_in_from += 1
        else:
            presence = "only_in_to"
            only_in_to += 1
        rows.append(
            {
                "task_id": str(task_id),
                "task_qualified_id": (
                    format_qualified_ref(code, format_short_id_display(task.short_id, "T"))
                    if task
                    else None
                ),
                "task_name": frozen["task_name"],
                "is_milestone": is_milestone,
                "is_summary": is_summary,
                "presence": presence,
                "from_start": old["start"] if old else None,
                "from_finish": old["finish"] if old else None,
                "to_start": new["start"] if new else None,
                "to_finish": new["finish"] if new else None,
                "start_delta_working_days": start_moved,
                "finish_delta_working_days": finish_moved,
            }
        )
    rows.sort(key=variance_sort_key)

    paths = {task.pk: task.wbs_path for task in live}
    finishes = [
        baseline_finish_reading(list(snapshot.values()), paths) if baseline.has_cpm_dates else None
        for baseline, snapshot in ((from_baseline, before), (to_baseline, after))
    ]
    old_finish, new_finish = finishes
    summary = {
        "tasks_compared": compared,
        **variance_rollup(rows, summary_ids, min_days, ("from_finish", "to_finish")),
        "project_finish": {
            "from_finish": old_finish[0] if old_finish else None,
            "to_finish": new_finish[0] if new_finish else None,
            "delta_working_days": (
                _shift(old_finish, new_finish, calendar, count)
                if old_finish and new_finish
                else None
            ),
        },
    }
    return Comparison(rows, only_in_from, only_in_to, summary)
