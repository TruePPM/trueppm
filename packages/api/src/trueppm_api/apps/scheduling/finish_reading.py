"""Compare two project finishes in working time, not by their shown day (#4178).

``ScheduleResult.project_finish`` and a milestone's ``early_finish`` are *days*,
and the engine chooses which edge of that day a zero-duration milestone sits on
(``Task.milestone_at_day_end``, #4079). After #4173 a milestone that lands just
after non-working time is shown at the **start of the next working day**, while
one that follows work is shown at the **end of its day**. The end of Friday and
the start of the following Monday are the same position in working time, so the
shown finish can jump Friday -> Monday while the working-time finish does not move
at all. Diffing the two shown days as calendar days reports that as a three-day
slip — a phantom.

This module turns a shown finish ``(day, at_day_start)`` into the day whose *end*
is the same position in working time — a start-of-day finish becomes the end of
the last working day before it — and diffs those. A finish whose shown day hops
non-working time without moving in working time therefore gets a delta of zero.
Every delta is still reported in calendar days, so the unit of
``end_date_shift_threshold_days`` and of the activity feed's ``finish +Nd`` does
not change, and a finish that is the end of its day diffs exactly as before.

Why the reading is reconstructed here rather than read from the engine: the engine
computes the project's finish *instant* internally but exposes only the day and the
per-task ``milestone_at_day_end`` flag, and #4178 is scoped to consumers, not to the
engine's public surface.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from datetime import date, timedelta
from types import SimpleNamespace
from typing import Any

#: A shown finish: ``(day, at_day_start)``. ``at_day_start`` True means the finish
#: is the *start* of ``day`` (a start-of-day milestone), False the end of it, and
#: ``None`` that the reading is unknown — a snapshot row written before the reading
#: was recorded (see :func:`finish_shift_days`).
Finish = tuple[date, bool | None]

#: The ``Task`` columns :func:`task_finish_at_day_start` reads. Name them in any
#: ``.only()`` / ``.values()`` that feeds it, or each deferred read is a query.
FINISH_READING_FIELDS: tuple[str, ...] = (
    "is_milestone",
    "milestone_at_day_end",
)


def task_finish_at_day_start(task: Any, *, milestone_at_day_end: bool | None = None) -> bool:
    """Whether a task's ``early_finish`` is the *start* of that day.

    Mirrors the engine's own rule (``trueppm_scheduler.engine._finish_instant``):
    a milestone the engine did not put at the end of its day
    (``milestone_at_day_end`` False) ends at the start of its day, and work always
    ends at the end of its finish day. That holds for a completed milestone too,
    and the flag alone decides it: the engine pins it (``_pinned_placement``) but
    keeps it an instant — with no actuals at the start of its pinned day (#4343);
    with actuals on its recorded day, at the end of it exactly when the last run
    showed it at the end of that day (the ``live_day_end_on`` hand-back, #4525) and
    at the start otherwise; no predecessor is read for that edge (#5017).
    (Before #4433 the engine never flagged a milestone pinned by actuals, and this
    function derived an end-of-day reading from its actuals instead.)

    This is the engine's *forecast* reading. The schedule-variance metrics read a
    recorded ``actual_finish`` as the end of its day on purpose — a variance
    convention shared by ``ProjectTaskSerializer.get_schedule_variance_days``,
    ``program_rollup._schedule_variance_by_project`` and the sprint-close
    milestone slip — and read it through :func:`actual_finish_reading` instead.

    ``milestone_at_day_end`` overrides the task's own flag, for reading a finish
    the task held before a recalculation overwrote it.

    ``task`` is a Django ``Task`` (milestone = ``is_milestone``) or an engine
    ``trueppm_scheduler.Task`` from a ``ScheduleResult``, which has no
    ``is_milestone`` and is a milestone when its ``duration`` is zero.

    A **stored** summary row reads as the end of its day here: its own columns do not
    say otherwise. The edge is its leaves', so a per-row consumer that can meet a
    phase also asks :func:`summaries_at_day_start` (#5442). An engine row from
    ``roll_up_summary`` states the edge itself (``summary_at_day_end``); a scheduler
    older than that field leaves it unset.
    """
    summary_at_day_end = getattr(task, "summary_at_day_end", None)
    if summary_at_day_end is not None:
        return not summary_at_day_end
    if milestone_at_day_end is None:
        milestone_at_day_end = bool(getattr(task, "milestone_at_day_end", False))
    is_milestone = getattr(task, "is_milestone", None)
    if is_milestone is None:
        is_milestone = getattr(task, "duration", None) == timedelta(0)
    return bool(is_milestone) and not milestone_at_day_end


def values_finish_at_day_start(row: Mapping[str, Any]) -> bool | None:
    """:func:`task_finish_at_day_start` for a ``Task`` ``.values()`` row (#4197).

    ``None`` when the row has no ``early_finish`` — there is no finish to read an
    edge of. The row must carry :data:`FINISH_READING_FIELDS`. Used at baseline
    capture, whose task read is a ``.values()`` query.
    """
    if row.get("early_finish") is None:
        return None
    return task_finish_at_day_start(SimpleNamespace(**{f: row[f] for f in FINISH_READING_FIELDS}))


def summaries_at_day_start(rows: Iterable[tuple[Any, date | None, bool | None, Any]]) -> set[Any]:
    """The summary rows of one project whose finish is the *start* of its day (#5442).

    ``rows`` are ``(key, finish, at_day_start, wbs_path)`` for one project's rows, all
    of them or at least every row finishing on a day any of them does. That includes
    rows whose task has left the plan since: a missing leaf cannot vote, and the phase
    it ended would flip to the start of its day. Read a baseline's rows through
    :func:`snapshot_summaries_at_day_start`, which sees to that. A summary's
    finish is one of its leaves', and it is the start of that day only when every leaf
    under it that finishes on the day does so at its start: the rule
    ``trueppm_scheduler.roll_up_summary`` states as ``summary_at_day_end`` and
    :func:`latest_finish` applies to the whole project. Without it a phase closed by a
    start-of-day milestone reads a working day later than the milestone itself, and
    reports a slip the milestone does not have.

    WHY it is read off the stored rows rather than persisted beside them: a baseline
    captured before the edge was known froze its phases as end of day, so the baseline
    side needs this derivation whatever the live side stores. It costs no query when
    the caller already holds the rows, and it also holds on a scheduler release
    without the field.

    Returns the keys of the rows that have another row on the same day inside their
    WBS subtree and read as the start of it. A row without one keeps its own reading.
    """
    by_day: dict[date, list[tuple[Any, bool, str]]] = {}
    for key, finish, at_start, wbs_path in rows:
        if finish is not None and wbs_path:
            by_day.setdefault(finish, []).append((key, bool(at_start), str(wbs_path)))
    found: set[Any] = set()
    for on_day in by_day.values():
        if not any(at_start for _, at_start, _ in on_day):
            continue
        above = {path: _wbs_ancestors(path) for _, _, path in on_day}
        parents = {ancestor for ancestors in above.values() for ancestor in ancestors}
        # Per ancestor path: does every leaf under it that finishes this day do so at
        # its start? A nested summary is a parent, so only leaves vote.
        starts: dict[str, bool] = {}
        for _, at_start, path in on_day:
            if path in parents:
                continue
            for ancestor in above[path]:
                starts[ancestor] = starts.get(ancestor, True) and at_start
        found.update(key for key, _, path in on_day if starts.get(path, False))
    return found


def _wbs_ancestors(path: str) -> list[str]:
    """Every proper ancestor of an ltree path, nearest the root first."""
    parts = path.split(".")
    return [".".join(parts[:i]) for i in range(1, len(parts))]


def live_summaries_at_day_start(project_id: Any) -> set[Any]:
    """:func:`summaries_at_day_start` over a project's stored tasks. One query.

    Only the days a start-of-day milestone finishes on are read: no other day can
    have such a summary.
    """
    return projects_live_summaries_at_day_start([project_id])[project_id]


def projects_live_summaries_at_day_start(project_ids: Iterable[Any]) -> dict[Any, set[Any]]:
    """:func:`live_summaries_at_day_start` for many projects, in the same one query.

    Each project is read on its own: WBS paths repeat between projects. A day that only
    another project's milestone put in the filter adds rows here, never a summary.
    """
    from trueppm_api.apps.projects.models import Task

    out: dict[Any, set[Any]] = {project_id: set() for project_id in project_ids}
    live = Task.objects.filter(
        project_id__in=list(out), is_deleted=False, early_finish__isnull=False
    ).order_by()
    days = live.filter(is_milestone=True, milestone_at_day_end=False).values("early_finish")
    rows: dict[Any, list[tuple[Any, Any, Any, Any]]] = {}
    for row in live.filter(early_finish__in=days).values(
        "id", "project_id", "early_finish", "wbs_path", *FINISH_READING_FIELDS
    ):
        rows.setdefault(row["project_id"], []).append(
            (row["id"], row["early_finish"], values_finish_at_day_start(row), row["wbs_path"])
        )
    for project_id, project_rows in rows.items():
        out[project_id] = summaries_at_day_start(project_rows)
    return out


def snapshot_summaries_at_day_start(
    rows: Iterable[tuple[Any, date | None, bool | None]], paths: Mapping[Any, Any]
) -> set[Any]:
    """:func:`summaries_at_day_start` over one baseline's ``(task_id, finish, at_day_start)``.

    ``paths`` maps a task id to its WBS path and must hold every live task that has a
    row. A task without one has been deleted or purged, so which phase it closed is no
    longer known: a deleted row is left on its old path by a renumber, which is not a
    place it can be read at. When such a leaf finished at the end of a day, no summary
    is re-read on that day and each keeps the edge its capture stored.

    A snapshot row stores no WBS path, so a live task's current one stands in: a leaf
    moved to another phase since the capture is read under its new phase, and either
    phase can then report the wrong edge of a day the leaf finished on. A baseline
    captured before phase edges were stored holds end of day for every phase, so
    removing a leaf that finished at the end of the day a phase's own edge was the start
    of can show that phase a one-day gain it does not have.
    """
    held = list(rows)
    unplaced = {finish for key, finish, at_start in held if not at_start and key not in paths}
    return summaries_at_day_start(
        (key, finish, at_start, paths.get(key))
        for key, finish, at_start in held
        if finish not in unplaced
    )


def baseline_summaries_at_day_start(baseline_id: Any) -> set[Any]:
    """The ``task_id`` of each baselined summary whose finish is the start of its day.

    Two queries (one when no baselined task finishes at the start of a day). A
    snapshot row carries no WBS path, so it is the task's current one if it is live;
    a soft-deleted task is placed like a purged one, because a renumber leaves it on
    its old path, with the limits :func:`snapshot_summaries_at_day_start` states for a
    task moved to another phase or purged since. The rows a capture already stored as
    start of day are not all returned: a caller ORs this with the row's own
    ``finish_at_day_start``.
    """
    return baselines_summaries_at_day_start([baseline_id])[baseline_id]


def baselines_summaries_at_day_start(baseline_ids: Iterable[Any]) -> dict[Any, set[Any]]:
    """:func:`baseline_summaries_at_day_start` for many baselines, in the same two queries."""
    from trueppm_api.apps.projects.models import BaselineTask, Task

    out: dict[Any, set[Any]] = {baseline_id: set() for baseline_id in baseline_ids}
    snapshot = BaselineTask.objects.filter(baseline_id__in=list(out), finish__isnull=False)
    days = snapshot.filter(finish_at_day_start=True).values("finish")
    rows_by_baseline: dict[Any, list[tuple[Any, Any, Any]]] = {}
    for baseline_id, *row in snapshot.filter(finish__in=days).values_list(
        "baseline_id", "task_id", "finish", "finish_at_day_start"
    ):
        rows_by_baseline.setdefault(baseline_id, []).append((row[0], row[1], row[2]))
    if not rows_by_baseline:
        return out
    paths = dict(
        Task.objects.filter(
            id__in=[row[0] for rows in rows_by_baseline.values() for row in rows],
            is_deleted=False,
        ).values_list("id", "wbs_path")
    )
    for baseline_id, rows in rows_by_baseline.items():
        out[baseline_id] = snapshot_summaries_at_day_start(rows, paths)
    return out


def live_work_predecessor_edges() -> Any:
    """Dependency rows whose predecessor is live, non-milestone work (#4460).

    The single predicate behind "has a work predecessor", shared by the batch
    lookup below and the task-list ``Exists`` annotation so they cannot drift.
    """
    from trueppm_api.apps.projects.models import Dependency

    return Dependency.objects.filter(
        is_deleted=False,
        predecessor__is_milestone=False,
        predecessor__is_deleted=False,
    )


def milestones_without_work_predecessor(milestone_ids: Iterable[Any]) -> set[Any]:
    """The subset of ``milestone_ids`` that no live work task precedes (#4460).

    A milestone nothing is scheduled before is a standalone/pinned instant: the
    engine reads it at the START of its day. One that follows work ends at the end
    of its day. "Work" is any non-milestone, non-deleted predecessor.
    """
    ids = list(milestone_ids)
    if not ids:
        return set()
    has_work = set(
        live_work_predecessor_edges()
        .filter(successor_id__in=ids)
        .values_list("successor_id", flat=True)
    )
    return {i for i in ids if i not in has_work}


def actual_finish_reading(
    actual: date, *, is_milestone: bool, has_work_predecessor: bool
) -> Finish:
    """A recorded ``actual_finish`` as a :data:`Finish`, for the variance family (#4460).

    An actual is a recorded day, read as the END of that day (#4197) so hitting a
    start-of-day milestone the Friday before it was baselined counts as on time.
    The one exception is a milestone with no work predecessor: baseline capture
    reads it at the START of its day (#4433), so reading its actual as the end of
    the same day made a milestone hit exactly on its baselined day one working day
    late. Shared by ``ProjectTaskSerializer.get_schedule_variance_days``,
    ``program_rollup._schedule_variance_by_project`` and the sprint-close
    milestone slip so the three cannot drift apart.
    """
    return (actual, is_milestone and not has_work_predecessor)


def latest_finish(rows: Iterable[tuple[date | None, bool, Any]]) -> Finish | None:
    """The project finish, with its reading, from ``(early_finish, at_day_start, wbs_path)`` rows.

    The day is the latest ``early_finish``, exactly as ``project_finish`` is. It is
    the start of that day only when every task finishing that day does so at its
    start. A summary row carries its children's rolled-up finish but not their
    reading, so it is dropped when another row on the same day sits inside its WBS
    subtree — a summary's finish is always one of its leaves', so this loses
    nothing. Returns ``None`` when no row has a finish.
    """
    on_day: list[tuple[bool, str | None]] = []
    day: date | None = None
    for finish, at_start, wbs_path in rows:
        if finish is None:
            continue
        path = str(wbs_path) if wbs_path else None
        if day is None or finish > day:
            day, on_day = finish, [(at_start, path)]
        elif finish == day:
            on_day.append((at_start, path))
    if day is None:
        return None
    # Every proper ancestor of a path on the day: O(rows x depth), so a project
    # whose whole plan finishes on one day does not go quadratic.
    ancestors: set[str] = set()
    for _, p in on_day:
        if p:
            parts = p.split(".")
            ancestors.update(".".join(parts[:i]) for i in range(1, len(parts)))
    leaves = [at_start for at_start, p in on_day if not (p and p in ancestors)]
    return day, bool(leaves) and all(leaves)


def schedule_result_finish(result: Any) -> Finish | None:
    """``ScheduleResult.project_finish`` with its reading.

    A ``ScheduleResult`` holds leaf tasks only (summaries are stripped before the
    pass), so no WBS pruning is needed.
    """
    return latest_finish((t.early_finish, task_finish_at_day_start(t), None) for t in result.tasks)


def working_time_end_day(finish: Finish, calendar: Any) -> date:
    """The day whose end is the same working-time position as ``finish``.

    The end of a day is that day. The start of a day is the end of the last
    working day before it — the start of a Monday is the end of the Friday before
    it. A finish recorded on a non-working day (a task pinned to a Saturday actual
    finish) is kept as recorded: it is a fact the user entered, not a reading the
    engine chose, and it cannot hop a weekend between two recalculations.
    """
    from trueppm_scheduler import previous_working_day

    day, at_day_start = finish
    if not at_day_start:
        return day
    return previous_working_day(day, calendar)


def finish_shift_days(prior: Finish, new: Finish, calendar: Any | None) -> int:
    """Signed calendar-day move of the project finish in working time.

    Positive means the finish moved later. Zero for the Friday-end ->
    Monday-start jump across a weekend that the shown day makes with no move in
    working time (#4178). ``calendar`` is the project's
    composed scheduler ``Calendar``; with ``None`` it falls back to the plain
    shown-day difference.

    An unknown reading (``None``, a row written before the reading was recorded)
    cannot be told apart from either edge of its day. When the two shown days are
    equal the finish is taken as unmoved — otherwise the first comparison after an
    upgrade would read a start-of-day milestone against an assumed end of the same
    day and report a phantom three-day pull-in. When the days differ, the unknown
    side is read as the end of its day, which is how every finish was shown before
    #4079. An install that ran an untagged main image from after #4079 (which could
    already show a start-of-day milestone) but before this field may therefore
    misread that one post-upgrade comparison by up to the weekend or holiday gap.
    """
    unknown = prior[1] is None or new[1] is None
    if calendar is None or (unknown and prior[0] == new[0]):
        return (new[0] - prior[0]).days
    prior_known: Finish = (prior[0], bool(prior[1]))
    new_known: Finish = (new[0], bool(new[1]))
    return (
        working_time_end_day(new_known, calendar) - working_time_end_day(prior_known, calendar)
    ).days


def lazy_finish_shift_days(
    prior: Finish, new: Finish, calendar_for: Callable[[], Any | None] | None
) -> int:
    """:func:`finish_shift_days`, composing the calendar only when a reading needs it.

    The calendar only changes the answer when one side is a known start-of-day
    reading: two end-of-day finishes (or an unknown one, which reads as the end of
    its day or as unmoved) diff as their shown days. So a read path that has no
    calendar in hand — the Monte Carlo history, the ``latest`` fallback, the project
    overview's risk premium (#4204) — pays for composing one only on a project
    whose finish actually is a start-of-day milestone.
    """
    if not prior[1] and not new[1]:
        return (new[0] - prior[0]).days
    return finish_shift_days(prior, new, calendar_for() if calendar_for is not None else None)
