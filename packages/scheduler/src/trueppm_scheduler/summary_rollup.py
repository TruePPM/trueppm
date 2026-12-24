"""Roll a summary task's CPM row up from its leaf results (ADR-0105, #5010).

:func:`~trueppm_scheduler.schedule` schedules leaves only: summary tasks are
grouping nodes, removed by :func:`~trueppm_scheduler.expand_summary_dependencies`
before the pass. A summary's dates and float are therefore *derived* from the
leaves under it, and that derivation is a scheduling rule — which float a summary
reports decides whether a WBS group reads as critical — so it lives beside the
engine that produced the leaf values rather than in each embedder.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import timedelta

from trueppm_scheduler.engine.calendar_math import _is_complete
from trueppm_scheduler.engine.errors import InvalidScheduleInput
from trueppm_scheduler.engine.validate import _is_finite_number, _require_plain_date
from trueppm_scheduler.models import Task, _short_repr

__all__ = ["roll_up_summary"]


def _finishes_at_day_start(row: Task) -> bool:
    """Whether a scheduled row's ``early_finish`` is the *start* of that day.

    Only an instant can be: a milestone, or open work with no remaining work
    (ADR-1474), that the pass did not put at the end of its day. Work ends when its
    last day does. A row that is itself a rolled-up summary states its own edge, so a
    caller may roll up already-rolled phases and get the edge its leaves give.
    """
    if row.summary_at_day_end is not None:
        return not row.summary_at_day_end
    instant = row.duration == timedelta(0) or (row.zero_remaining and not _is_complete(row))
    return instant and not row.milestone_at_day_end


def _check_leaf(leaf: object) -> None:
    """Refuse a leaf that is not a Task with comparable dates and floats (#5470).

    The rule takes ``min`` / ``max`` over these fields, so a ``datetime`` beside a
    ``date`` (or a float beside a ``timedelta``) would raise a bare ``TypeError``.
    """
    if not isinstance(leaf, Task):
        raise InvalidScheduleInput(f"leaves must hold only Task rows, got {_short_repr(leaf)}.")
    for label in ("early_start", "early_finish", "late_start", "late_finish", "scheduled_start"):
        _require_plain_date(getattr(leaf, label), f"leaf {_short_repr(leaf.id)} {label}")
    if leaf.total_float is not None and not isinstance(leaf.total_float, timedelta):
        raise InvalidScheduleInput(
            f"leaf {_short_repr(leaf.id)} total_float must be a timedelta, "
            f"got {_short_repr(leaf.total_float)}."
        )
    # The finish edge and completeness are read from these; a truthy "false" or an int
    # zero duration would pick the wrong edge without raising.
    if not isinstance(leaf.duration, timedelta):
        raise InvalidScheduleInput(
            f"leaf {_short_repr(leaf.id)} duration must be a timedelta, "
            f"got {_short_repr(leaf.duration)}."
        )
    for label in ("is_critical", "milestone_at_day_end", "zero_remaining"):
        if not isinstance(getattr(leaf, label), bool):
            raise InvalidScheduleInput(
                f"leaf {_short_repr(leaf.id)} {label} must be a bool, "
                f"got {_short_repr(getattr(leaf, label))}."
            )
    if leaf.summary_at_day_end is not None and not isinstance(leaf.summary_at_day_end, bool):
        raise InvalidScheduleInput(
            f"leaf {_short_repr(leaf.id)} summary_at_day_end must be a bool or None, "
            f"got {_short_repr(leaf.summary_at_day_end)}."
        )
    if leaf.percent_complete is not None and not _is_finite_number(leaf.percent_complete):
        raise InvalidScheduleInput(
            f"leaf {_short_repr(leaf.id)} percent_complete must be a finite number, "
            f"got {_short_repr(leaf.percent_complete)}."
        )


def roll_up_summary(
    task_id: str, leaves: Iterable[Task], *, name: str | None = None
) -> Task | None:
    """Derive a summary task's scheduled row from its leaves' scheduled rows.

    The rule, field by field:

    - ``early_start`` / ``scheduled_start`` / ``late_start``: the earliest leaf
      value (``scheduled_start`` falls back to ``early_start``, ``late_start`` to
      the rolled ``early_start``, when no leaf carries one).
    - ``early_finish`` / ``late_finish``: the latest leaf value (``late_finish``
      falls back to the rolled ``early_finish``).
    - ``summary_at_day_end``: which edge of its day ``early_finish`` is. ``False``
      (the start) only when every leaf finishing on that day is a milestone at the
      start of it; one leaf ending there makes it ``True``. The dates alone cannot
      say, and a start-of-day finish is the same working-time point as the end of
      the working day before it, so a consumer measuring the summary's slip or its
      working-day length needs the edge. ``milestone_at_day_end`` stays ``False``:
      a summary is not a milestone, whatever its zero duration suggests.
    - ``total_float``: the tightest float among the **incomplete** leaves,
      because a group is only as flexible as its least flexible piece of
      *remaining* work. A completed leaf (``actual_finish`` set, or
      ``percent_complete`` at 100) is left out: :func:`schedule` reports its
      float as zero only because the backward pass pins it to its recorded
      dates, and that zero says nothing about the slack of the open work beside
      it (#5183).
    - ``is_critical``: ``True`` if any incomplete leaf is critical. Taken over the
      same leaves as ``total_float``, so the two cannot contradict each other
      the way a zero float on a non-critical row did.
    - Every leaf complete (no open work): ``total_float`` is zero and
      ``is_critical`` is ``False``, the reading :func:`schedule` gives a
      completed leaf (#1863), so a finished group reads like a finished task.
      Zero is also the value when no open leaf carries a float.
    - ``free_float``: zero. A summary has no successors of its own, so it has no
      slack to report beyond its leaves'.

    Args:
        task_id: The summary task's id, copied to the returned row.
        leaves: The scheduled leaf rows under the summary (for example the
            ``ScheduleResult.tasks`` entries whose ids
            :func:`~trueppm_scheduler.collect_leaves` returns).
        name: The returned row's name; defaults to ``task_id``.

    Returns:
        A zero-duration :class:`Task` carrying the rolled-up values, or ``None``
        when no leaf has both an ``early_start`` and an ``early_finish`` — a
        half-populated row would describe a bar with no span.

    Raises:
        InvalidScheduleInput: ``task_id`` or ``name`` is not a string, ``leaves`` is not an
            iterable of :class:`~trueppm_scheduler.Task`, or a leaf carries a date that
            is not a plain ``date``, a ``duration`` or ``total_float`` that is not a
            ``timedelta``, a non-bool flag, or a ``percent_complete`` that is not a number.
    """
    if not isinstance(task_id, str):
        raise InvalidScheduleInput(f"task_id must be a string, got {_short_repr(task_id)}.")
    if name is not None and not isinstance(name, str):
        raise InvalidScheduleInput(f"name must be a string or None, got {_short_repr(name)}.")
    if isinstance(leaves, str | bytes | Mapping) or not isinstance(leaves, Iterable):
        raise InvalidScheduleInput(
            f"leaves must be an iterable of Task, got {_short_repr(leaves)}."
        )
    leaf_rows = list(leaves)
    for leaf in leaf_rows:
        _check_leaf(leaf)
    es_dates = [t.early_start for t in leaf_rows if t.early_start is not None]
    ef_dates = [t.early_finish for t in leaf_rows if t.early_finish is not None]
    if not es_dates or not ef_dates:
        return None

    ls_dates = [t.late_start for t in leaf_rows if t.late_start is not None]
    lf_dates = [t.late_finish for t in leaf_rows if t.late_finish is not None]
    ss_dates = [t.scheduled_start for t in leaf_rows if t.scheduled_start is not None]
    open_rows = [t for t in leaf_rows if not _is_complete(t)]
    floats = [t.total_float for t in open_rows if t.total_float is not None]

    summary = Task(id=task_id, name=task_id if name is None else name, duration=timedelta(days=0))
    summary.early_start = min(es_dates)
    summary.early_finish = max(ef_dates)
    summary.late_start = min(ls_dates) if ls_dates else summary.early_start
    summary.late_finish = max(lf_dates) if lf_dates else summary.early_finish
    summary.scheduled_start = min(ss_dates) if ss_dates else summary.early_start
    summary.total_float = min(floats) if floats else timedelta(days=0)
    summary.free_float = timedelta(days=0)
    summary.is_critical = any(t.is_critical for t in open_rows)
    summary.summary_at_day_end = not all(
        _finishes_at_day_start(t) for t in leaf_rows if t.early_finish == summary.early_finish
    )
    return summary
