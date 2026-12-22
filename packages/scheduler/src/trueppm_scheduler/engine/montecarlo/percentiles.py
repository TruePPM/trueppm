"""P50/P80/P95 read off the per-run finish offsets, and the offset-to-date mapping."""

from __future__ import annotations

import math
from collections.abc import (
    Sequence,
)
from datetime import (
    date,
)

import numpy as np

from trueppm_scheduler.engine.montecarlo.index import (
    _MC_DAY_EPS,
    _finish_day_key,
    _raise_mc_index_overrun,
)


def _offset_to_date(
    offset: float, wd_index: Sequence[date], completed_finish_floor: date | None
) -> date:
    """Map a working-day completion offset back to a calendar date.

    An offset past the final index entry raises rather than clamping to it (#4429):
    the index is sized to hold every reachable offset, and a clamp there reported an
    undersized index as a plausible, silently early finish date.

    ``completed_finish_floor`` is the latest verbatim ``early_finish`` across the
    project's completed tasks, which ``schedule()`` keeps unsnapped even on a
    non-working day (ADR-0136 "actuals are truth"). ``schedule().project_finish`` is
    a ``max`` over *every* task's early finish, so the project can never finish
    before that date — flooring here reproduces it exactly, and the working-day
    index (which can only return a working day) cannot (#1929/#1830).

    This replaces the earlier per-offset override map, which keyed the verbatim date
    by its rounded exclusive-EF offset: a *live* task whose completion offset rounded
    to the same key would then be reported on the completed task's weekend date. A
    floor has no such collision — it is a property of the project, not of whichever
    task happened to land on an offset (#2461).
    """
    # EF offsets are exclusive (EF=5 means working days 0..4). Subtract 1 to get the
    # last working day of the task, matching CPM's inclusive EF. A fractional offset
    # is shown on the day it falls in, the ceiling, never the nearest day (#4697):
    # work ending 0.3 into a day has not finished by the day before.
    return _day_to_date(math.ceil(offset - _MC_DAY_EPS) - 1, wd_index, completed_finish_floor)


def _day_to_date(idx: int, wd_index: Sequence[date], completed_finish_floor: date | None) -> date:
    """:func:`_offset_to_date` from the zero-based index of the day the offset falls in."""
    if idx > len(wd_index) - 1:
        _raise_mc_index_overrun()
    if idx < 0 and completed_finish_floor is not None:
        # No column finished inside the index: every task is completed work that
        # ended before its origin (#4430), so the finish is the floor's verbatim date.
        return completed_finish_floor
    idx = max(0, idx)
    resolved = wd_index[idx]
    if completed_finish_floor is not None and completed_finish_floor > resolved:
        return completed_finish_floor
    return resolved


def _shown_rank_bounds(
    shown_day: np.ndarray, position_day: np.ndarray
) -> list[tuple[float, float]]:
    """The two runs P50, P80 and P95 each lie between, ranked by shown day.

    Each bound is a key ``2 x shown day - (1 at the start of that day)``, so keys order
    as readings do: the start of a day, its end, the start of the next. A run is shown
    at the start of its day exactly when that day lies past its working-time position.

    The lower bound is the first run with at least ``q`` percent of ALL runs at or
    before it, the upper one the later of the two ranks ``numpy.percentile``
    interpolates between. Any reading between them therefore has at least that share of
    runs on or before it and less than that share, plus one run, strictly before it.
    Ranks are integer arithmetic, so a share is never lost to rounding.
    """
    n = len(shown_day)
    keys = 2.0 * shown_day - (shown_day > position_day)
    ranks = [((q * n + 99) // 100 - 1, (q * (n - 1) + 99) // 100) for q in (50, 80, 95)]
    ordered = np.partition(keys, sorted({r for pair in ranks for r in pair}))
    return [(float(ordered[lo]), float(ordered[hi])) for lo, hi in ranks]


def _mc_percentiles(
    completion_offsets: np.ndarray,
    shown_offsets: np.ndarray,
    wd_index: Sequence[date],
    finish_floor: date | None,
    floor_at_day_start: bool,
    completed_end_of_day: date | None = None,
    *,
    mixed_calendars: bool = False,
) -> list[tuple[date, bool]]:
    """P50/P80/P95 as ``(shown day, at_day_start)`` from per-run finish offsets (#4204).

    ``completion_offsets`` is each run's **working-time** finish position and
    ``shown_offsets`` the exclusive offset of the day that finish is shown on; they
    differ only where a start-of-day milestone sets the run's shown offset. That is
    either the run's finish, shown one working day past its position, or a milestone
    outranked by work ending later on its shown day, which lifts the offset to the
    whole day without moving the shown day (#4786).

    Percentile convention (documented for the public surface, #826): numpy.percentile
    — linear interpolation between the two nearest ranks — over the FULL run set,
    mapped to a working-day date. When no run sits at ``k`` (the interpolation fell
    between two runs more than a day apart), the reading is ``k`` itself and only the
    runs below it are on or before it: more than ``q x (1 - 1/n)`` percent of them,
    so at 10 runs a P95 can cover only 90% (#4540). An exact midpoint goes to the
    later day through the ceiling in :func:`_finish_day_key`, never half-to-even.

    The position ``k`` is taken over working-time positions, not shown days:
    ordering by shown day ranked the start of a Monday
    after the end of the Friday before it, although neither is later in working time.

    Runs at one position can still be shown on different days — some at the end of a
    Friday, some at the start of the Monday. The percentile is shown on the day its
    rank lands on when runs are ordered by ``(position, shown day)``: the earliest
    shown day of a run at ``k`` on or before which at least that share of ALL runs is
    shown. So when a run sits at ``k`` it is a two-sided quantile of ``distribution``
    — at least PXX% of runs on or before it, and fewer than PXX% (plus one run)
    strictly before it — rather
    than following either the earliest or the latest reading at ``k``. It reads as the
    start of its day when that day lies past ``k``. Every candidate day is the same
    working-time position, so a delta measured in working time does not depend on
    the choice, and with no start-of-day milestone in any run's shown offset it is
    exactly the day the pre-#4204 shown-day ranking reported. An outranked one can
    still differ by a day: the old ranking interpolated over its whole-day offset,
    so a milestone that does not finish the run could pick the day. With no run at
    ``k`` (interpolation between two positions) it is the end of the working day
    before ``k`` — unless a run at an earlier position is shown on a later day, in
    which case it is that run's day.

    That exception exists for mixed calendars (#4691). The reference ruler is the
    union of every calendar's working days, so it can hold a day no run can finish
    on — a Friday when every task works Monday-Thursday — and interpolation can land
    ``k`` on it. A run at a lower position can then be shown *after* ``k``: a
    start-of-day milestone at the end of Thursday is shown at the start of Monday,
    and reporting the end of the Friday in between put the percentile before P50,
    before every date in ``distribution`` and before the CPM finish. Lifting the
    gap reading to the latest day shown by any run below ``k`` keeps it at or after
    every run it ranks above. With one calendar a run is shown at most one working
    day past its position, so that day is never past ``k`` and the reading is
    unchanged. Each percentile is then clamped to at least the one before it, so
    ``p50 <= p80 <= p95`` holds as an invariant of this function rather than of its
    inputs.

    ``mixed_calendars`` says the runs were ranked on a union ruler. Position and shown
    day then disagree by more than an edge: a milestone at the start of the day after a
    two-week closure sits, by position, at the end of the day before it, and ranks ahead
    of work on another calendar that finishes earlier by date. The position ranking
    alone reported such a percentile days away from the same quantile of
    ``distribution``. Each reading is therefore held between the two runs it falls
    between when runs are ranked by the day (and edge of day) they are shown on
    (:func:`_shown_rank_bounds`): at least PXX% of runs are on or before it, and less
    than PXX% plus one run strictly before it, whether or not a run sits at ``k``. With
    one calendar a run is shown at most one working day past its position, that day is
    the same working-time point, and the ranking stays the working-time one.

    Limit: a mixed-calendar reading is a statement about dates, not about working time.
    The reference ruler can hold days a milestone's own calendar skips, so a
    start-of-day run may be shown more than one reference day past its position; the
    reading is still start-of-day, and the API reads it against the project calendar.
    When the two runs a percentile falls between are shown on days further apart, the
    reading can be a day between them that no run finishes on, or that no task works
    (the end of that Friday).

    ``completed_end_of_day`` is the completed floor's date when completed work ends
    there, so the project cannot finish before the end of that day. A start-of-day
    reading on that same date is then lifted to its end, whichever source produced
    it: on mixed calendars a closed milestone at the start of a day can outrank work
    on a calendar that does not work that day, although the work recorded its finish
    on it (#4601). The live milestone floor's own same-day tie is not resolved here
    (#4924); this rule only applies the bound completed work sets.
    """
    n = len(completion_offsets)
    # Every position is keyed by the day it falls in (#4697, :func:`_finish_day_key`).
    shown_rounded = _finish_day_key(shown_offsets)
    rounded_positions = _finish_day_key(completion_offsets)
    out: list[tuple[date, bool]] = []
    unbounded = [(-math.inf, math.inf)] * 3
    bounds = _shown_rank_bounds(shown_rounded, rounded_positions) if mixed_calendars else unbounded
    for q, pct, (earliest, latest) in zip(
        (50, 80, 95),
        np.percentile(completion_offsets, [50, 80, 95]).tolist(),
        bounds,
        strict=True,
    ):
        k = math.ceil(pct - _MC_DAY_EPS)
        at_k = rounded_positions == k
        if at_k.any():
            candidates = np.unique(shown_rounded[at_k])  # ascending
            shown = float(candidates[-1])
            for d in candidates.tolist():
                # Integer arithmetic: at least q% of ALL runs are shown on or before d.
                if int(np.count_nonzero(shown_rounded <= d)) * 100 >= q * n:
                    shown = float(d)
                    break
        else:
            # No run at k. Every run below k ranks before the percentile, so it must
            # not be shown on a later day than the percentile is (#4691).
            below = shown_rounded[rounded_positions < k]
            shown = max(float(k), float(below.max())) if below.size else float(k)
        at_start = shown > k
        key = min(max(2.0 * shown - at_start, earliest), latest)
        shown = float(math.ceil(key / 2))
        at_start = key < 2.0 * shown
        resolved = _offset_to_date(shown, wd_index, None)
        # A shown offset of 0 is no indexed day at all (#4430): only completed work
        # ending before the index origin, so the floor is the reading even though it
        # precedes the index's first day.
        reading = (
            (finish_floor, floor_at_day_start)
            if finish_floor is not None and (finish_floor > resolved or shown <= 0)
            else (resolved, at_start)
        )
        if reading[1] and reading[0] == completed_end_of_day:
            reading = (reading[0], False)
        # The start of a day precedes its end: order by (date, not at_day_start).
        if out and (reading[0], not reading[1]) < (out[-1][0], not out[-1][1]):
            reading = out[-1]
        out.append(reading)
    return out
